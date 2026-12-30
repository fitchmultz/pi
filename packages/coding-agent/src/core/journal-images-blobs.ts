import { hash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { MediaContent } from "@earendil-works/pi-ai";
import { getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.ts";
import { isPathWithin, pathsEqual, resolvePath } from "../utils/paths.ts";

export type BlobStore = { kind: "agent" | "external"; dir: string };
export type BlobSource = { kind: "blob"; store: BlobStore; blobRef: string; sha256: string };
export type JournalMedia = Record<string, unknown> & { type: MediaContent["type"] };
export type MissingBlobPolicy = "reject" | "preserve";

export const EXTERNAL_BLOB_THRESHOLD_BYTES = 32 * 1024;
const BLOB_REF = /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/;
const BLOB_EXTENSIONS = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/webp", "webp"],
	["image/gif", "gif"],
	["image/bmp", "bmp"],
]);

/** Resolve the media store using the same storage roots as session discovery. */
export function resolveBlobDir(sessionFile: string, agentDir?: string, customSessionDir?: string): string {
	return resolveJournalBlobStore(sessionFile, agentDir, customSessionDir).dir;
}

export interface ReadJournalImageBlobOptions {
	/** Agent directory containing the shared sessions store. Defaults to Pi's agent directory. */
	agentDir?: string;
	/** Root of a custom session tree. Blob lookup stops at this directory. */
	customSessionDir?: string;
}

/**
 * Read verified base64 media data without opening or modifying the journal or creating directories.
 * Invalid references and missing blobs return undefined. Integrity failures (including symlinks,
 * non-regular files and SHA-256 mismatches) and other filesystem errors throw.
 */
export function readJournalImageBlob(
	sessionFile: string,
	blobRef: string,
	options?: ReadJournalImageBlobOptions,
): string | undefined {
	if (!BLOB_REF.test(blobRef)) {
		return undefined;
	}
	const store = resolveJournalBlobStore(sessionFile, options?.agentDir, options?.customSessionDir);
	const boundary =
		options?.customSessionDir !== undefined && options.customSessionDir !== ""
			? realPathAllowMissing(resolvePath(options.customSessionDir))
			: undefined;
	return readBlob({ kind: "blob", store, blobRef, sha256: blobRef.slice(0, 64) }, boundary)?.toString("base64");
}

/** Locate the write directory and determine whether reads can search for an external journal's source. */
export function resolveJournalBlobStore(sessionFile: string, agentDir?: string, customSessionDir?: string): BlobStore {
	const file = realPathAllowMissing(resolvePath(sessionFile));
	const sessionsDir = realPathAllowMissing(resolvePath(getSessionsDir(agentDir ?? getDefaultAgentDir())));
	if (isPathWithin(sessionsDir, file)) {
		return { kind: "agent", dir: join(sessionsDir, "blobs") };
	}
	if (customSessionDir !== undefined && customSessionDir !== "") {
		const customDir = realPathAllowMissing(resolvePath(customSessionDir));
		if (isPathWithin(customDir, file)) {
			return { kind: "external", dir: join(customDir, "blobs") };
		}
	}
	return { kind: "external", dir: join(dirname(file), "blobs") };
}

function fileErrorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function realPathAllowMissing(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		const parent = dirname(path);
		if (fileErrorCode(error) !== "ENOENT" || parent === path) {
			throw error;
		}
		// A new journal or an as-yet uncreated subdirectory can still sit under an alias.
		return join(realPathAllowMissing(parent), basename(path));
	}
}

export function blobSource(block: JournalMedia, store: BlobStore): BlobSource | undefined {
	const { blobRef } = block;
	if (blobRef === undefined) {
		return undefined;
	}
	if (typeof blobRef !== "string" || !BLOB_REF.test(blobRef) || typeof block.mimeType !== "string") {
		throw new Error(`Invalid session ${block.type} blobRef`);
	}
	return { kind: "blob", store, blobRef, sha256: blobRef.slice(0, 64) };
}

class BlobIntegrityError extends Error {
	constructor(path: string, reason: string) {
		super(`Session media blob integrity check failed (${reason}): ${path}`);
	}
}

function hasBlobDirectory(blobDir: string): boolean {
	const info = lstatSync(blobDir, { throwIfNoEntry: false });
	if (!info) {
		return false;
	}
	if (info.isSymbolicLink()) {
		throw new BlobIntegrityError(blobDir, "blob directory is a symlink");
	}
	if (!info.isDirectory()) {
		throw new BlobIntegrityError(blobDir, "blob directory is not a directory");
	}
	return true;
}

function writeBlob(blobDir: string, blobRef: string, sha256: string, bytes: Buffer): void {
	const path = join(blobDir, blobRef);
	if (hasBlobDirectory(blobDir)) {
		try {
			if (readVerifiedBlobFile(path, sha256, bytes.byteLength)) {
				return;
			}
		} catch (error) {
			// Replace an invalid file or link with the verified incoming bytes, without following the link.
			if (!(error instanceof BlobIntegrityError)) {
				throw error;
			}
		}
	} else {
		mkdirSync(blobDir, { recursive: true, mode: 0o700 });
	}
	if (!hasBlobDirectory(blobDir)) {
		throw new BlobIntegrityError(blobDir, "blob directory disappeared");
	}
	const temp = join(blobDir, `.${sha256}.${randomUUID()}.tmp`);
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, bytes);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (!hasBlobDirectory(blobDir)) {
			throw new BlobIntegrityError(blobDir, "blob directory disappeared");
		}
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

function openBlob(path: string): number | undefined {
	try {
		// Do not follow a link swapped in after lstat or block on a swapped-in FIFO.
		return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		const code = fileErrorCode(error);
		if (code === "ENOENT") {
			return undefined;
		}
		if (code === "ELOOP") {
			throw new BlobIntegrityError(path, "blob file is a symlink");
		}
		throw error;
	}
}

function checkBlobFile(path: string, stat: { isFile: () => boolean }): void {
	if (!stat.isFile()) {
		throw new BlobIntegrityError(path, "blob file is not a regular file");
	}
}

function readVerifiedBlobFile(path: string, sha256: string, expectedSize?: number): Buffer | undefined {
	return visitBlobFile(
		path,
		(fd) => {
			const bytes = readFileSync(fd);
			if (hash("sha256", bytes, "hex") !== sha256) {
				throw new BlobIntegrityError(path, "SHA-256 mismatch");
			}
			return bytes;
		},
		expectedSize,
	);
}

function visitBlobFile<T>(path: string, visit: (fd: number, size: number) => T, expectedSize?: number): T | undefined {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry) {
		return undefined;
	}
	if (entry.isSymbolicLink()) {
		throw new BlobIntegrityError(path, "blob file is a symlink");
	}
	checkBlobFile(path, entry);
	if (expectedSize !== undefined && entry.size !== expectedSize) {
		return undefined;
	}
	const fd = openBlob(path);
	if (fd === undefined) {
		return undefined;
	}
	try {
		const stat = fstatSync(fd);
		checkBlobFile(path, stat);
		if (expectedSize !== undefined && stat.size !== expectedSize) {
			return undefined;
		}
		return visit(fd, stat.size);
	} finally {
		closeSync(fd);
	}
}

export function readBlob({ store, blobRef, sha256 }: BlobSource, sessionRoot?: string): Buffer | undefined {
	return findBlob({ store, blobRef }, (path) => readVerifiedBlobFile(path, sha256), sessionRoot);
}

/** Visit a regular blob without hashing its body. Only used for a terminal text preview. */
export function inspectBlob<T>(source: BlobSource, visit: (fd: number, size: number) => T): T | undefined {
	return findBlob(source, (path) => visitBlobFile(path, visit));
}

function findBlob<T>(
	{ store, blobRef }: Pick<BlobSource, "store" | "blobRef">,
	visit: (path: string) => T | undefined,
	sessionRoot?: string,
): T | undefined {
	const fromDirectory = (dir: string) => (hasBlobDirectory(dir) ? visit(join(dir, blobRef)) : undefined);
	const local = fromDirectory(store.dir);
	if (local !== undefined || store.kind === "agent") {
		return local;
	}

	// Match the session finder's boundary: the known session root, otherwise home or the filesystem root.
	const boundary = sessionRoot ?? realPathAllowMissing(resolvePath(homedir()));
	let directory = dirname(store.dir);
	while (!pathsEqual(directory, boundary)) {
		const parent = dirname(directory);
		if (parent === directory || ((sessionRoot === undefined || sessionRoot === "") && parent === dirname(parent))) {
			break;
		}
		directory = parent;
		const found = fromDirectory(join(directory, "blobs"));
		if (found !== undefined) {
			return found;
		}
	}
	return undefined;
}

export function copyBlob(source: BlobSource, blobDir: string, missing: MissingBlobPolicy = "reject"): void {
	const bytes = readBlob(source);
	if (bytes) {
		writeBlob(blobDir, source.blobRef, source.sha256, bytes);
	} else if (missing === "reject") {
		throw new Error(`Cannot copy session media: missing blob ${source.blobRef} from ${source.store.dir}`);
	}
}

/** Even tiny videos and documents use blobs. Preserve noncanonical data verbatim. */
export function storeMediaBlob(block: JournalMedia, data: unknown, blobDir: string): string | undefined {
	const alwaysExternal = block.type === "video" || block.type === "document";
	if (
		typeof data !== "string" ||
		(!alwaysExternal && data.length <= EXTERNAL_BLOB_THRESHOLD_BYTES) ||
		typeof block.mimeType !== "string"
	) {
		return undefined;
	}
	const bytes = Buffer.from(data, "base64");
	if ((!alwaysExternal && bytes.byteLength <= EXTERNAL_BLOB_THRESHOLD_BYTES) || bytes.toString("base64") !== data) {
		return undefined;
	}
	const sha256 = hash("sha256", bytes, "hex");
	const blobRef = `${sha256}.${BLOB_EXTENSIONS.get(block.mimeType) ?? "bin"}`;
	writeBlob(blobDir, blobRef, sha256, bytes);
	return blobRef;
}
