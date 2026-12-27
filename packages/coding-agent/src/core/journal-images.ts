import { hash, randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import type { DocumentOptions, MediaContent, VideoOptions } from "@earendil-works/pi-ai";
import { getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.ts";
import { isPathWithin, pathsEqual, resolvePath } from "../utils/paths.ts";
import type { FileEntry, SessionEntry } from "./session-manager.ts";

type BlobStore = { kind: "agent" | "external"; dir: string };
export type Journal = { path: string; dev: bigint; ino: bigint; blobStore: BlobStore };
type Span = { offset: number; length: number; crc: number; encoding: "base64-text" | "json" };
type BlobSource = { kind: "blob"; store: BlobStore; blobRef: string; sha256: string };
type MediaSource = ({ kind: "span"; journal: Journal } & Span) | BlobSource;
type MediaRecord = { sources: (MediaSource | undefined)[]; hydrated?: WeakRef<SessionEntry> };
type JournalMedia = {
	type: MediaContent["type"];
	mimeType: string;
	filename?: string;
	options?: VideoOptions | DocumentOptions;
	durationSec?: number;
	pageCount?: number;
	width?: number;
	height?: number;
	resolution?: string;
	data?: string;
	blobRef?: unknown;
};
type OpenJournal = { fd: number; dev: bigint; ino: bigint; size: bigint };
type MissingBlobPolicy = "reject" | "preserve";

export const EXTERNAL_BLOB_THRESHOLD_BYTES = 32 * 1024;
const BLOB_REF = /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/;
const MEDIA_LABELS: Record<MediaContent["type"], string> = {
	image: "Image",
	audio: "Audio",
	video: "Video",
	document: "Document",
};
const BLOB_EXTENSIONS = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/webp", "webp"],
	["image/gif", "gif"],
	["image/bmp", "bmp"],
]);

// Neither the manager nor a metadata-only transcript reader owns the hydrated media strings.
const records = new WeakMap<SessionEntry, MediaRecord>();
// Model context holds messages/blocks, not journal entries. Reuse their payload and message identity across GC.
const hydratedOwners = new WeakMap<MediaContent, SessionEntry>();
const DATA_KEY = Buffer.from('"data"', "latin1");
const PREPARSE_NONCE = randomBytes(16).toString("hex");
const MIN_PREPARSE_LINE_BYTES = 320;
const MIN_PREPARSE_MEDIA_BYTES = 256;
// Signed 32-bit mask for `0x80808080`: detects high-bit bytes (`>= 0x80`) and underflow from `< 0x20`.
const SWAR_NON_PRINTABLE_MASK = -2139062144;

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
	if (!BLOB_REF.test(blobRef)) return undefined;
	const store = resolveJournalBlobStore(sessionFile, options?.agentDir, options?.customSessionDir);
	const boundary = options?.customSessionDir ? realPathAllowMissing(resolvePath(options.customSessionDir)) : undefined;
	return readBlob({ kind: "blob", store, blobRef, sha256: blobRef.slice(0, 64) }, boundary)?.toString("base64");
}

/** Locate the write directory and determine whether reads can search for an external journal's source. */
export function resolveJournalBlobStore(sessionFile: string, agentDir?: string, customSessionDir?: string): BlobStore {
	const file = realPathAllowMissing(resolvePath(sessionFile));
	const sessionsDir = realPathAllowMissing(resolvePath(getSessionsDir(agentDir ?? getDefaultAgentDir())));
	if (isPathWithin(sessionsDir, file)) return { kind: "agent", dir: join(sessionsDir, "blobs") };
	if (customSessionDir) {
		const customDir = realPathAllowMissing(resolvePath(customSessionDir));
		if (isPathWithin(customDir, file)) return { kind: "external", dir: join(customDir, "blobs") };
	}
	return { kind: "external", dir: join(dirname(file), "blobs") };
}

function realPathAllowMissing(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		const parent = dirname(path);
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
		// A new journal or an as-yet uncreated subdirectory can still sit under an alias.
		return join(realPathAllowMissing(parent), basename(path));
	}
}

/** Return whether an entry carries disk-backed deferred media. */
export function hasDeferredJournalImages(entry: FileEntry): boolean {
	return Boolean(entry && typeof entry === "object" && entry.type !== "session" && records.has(entry));
}

/** Missing blobs may appear after a sync; their placeholder messages must not enter a projection cache. */
export function hasUnresolvedJournalMedia(entry: SessionEntry): boolean {
	const record = records.get(entry);
	return record !== undefined && !record.hydrated?.deref();
}

/** Retain media sources when structural branch normalization changes only entry metadata. */
export function retainDeferredJournalImages(entry: SessionEntry, copy: SessionEntry): void {
	const record = records.get(entry);
	if (record) records.set(copy, { sources: record.sources });
}

/** Verify two deferred entries reference the same blobs or byte spans. */
export function sameDeferredJournalImages(actual: SessionEntry, expected: SessionEntry): boolean {
	const actualRec = records.get(actual);
	const expectedRec = records.get(expected);
	if (!actualRec || !expectedRec || actualRec.sources.length !== expectedRec.sources.length) return false;
	return actualRec.sources.every((a, index) => {
		const b = expectedRec.sources[index];
		if (!a || !b) return a === b;
		if (a.kind === "blob") {
			return b.kind === "blob" && a.blobRef === b.blobRef && pathsEqual(a.store.dir, b.store.dir);
		}
		return (
			b.kind === "span" &&
			a.journal.dev === b.journal.dev &&
			a.journal.ino === b.journal.ino &&
			a.offset === b.offset &&
			a.length === b.length &&
			a.crc === b.crc &&
			a.encoding === b.encoding
		);
	});
}

/** Visit complete physical JSONL records, with offsets in bytes on the descriptor actually read. */
export function visitJournalLines(
	path: string,
	blobStore: BlobStore,
	visit: (bytes: Buffer, offset: number, journal: Journal) => void,
	onChunk?: (chunk: Buffer) => void,
): Journal & { size: bigint } {
	const fd = openSync(path, "r");
	try {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		const journal = { path, blobStore, dev, ino };
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		let pending = Buffer.alloc(0);
		let used = 0;
		let totalRead = 0n;
		const accumulate = (part: Buffer) => {
			if (used + part.length > pending.length) {
				const next = Buffer.allocUnsafe(Math.max(used + part.length, pending.length * 2));
				pending.copy(next, 0, 0, used);
				pending = next;
			}
			part.copy(pending, used);
			used += part.length;
		};
		let offset = 0;
		while (true) {
			const size = readSync(fd, buffer, 0, buffer.length, null);
			if (!size) break;
			totalRead += BigInt(size);
			const chunk = buffer.subarray(0, size);
			onChunk?.(chunk);
			let start = 0;
			for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
				const tail = chunk.subarray(start, end);
				if (used) accumulate(tail);
				const line = used ? pending.subarray(0, used) : tail;
				visit(line, offset, journal);
				offset += line.length + 1;
				used = 0;
				start = end + 1;
			}
			if (start < size) accumulate(chunk.subarray(start));
		}
		if (used) visit(pending.subarray(0, used), offset, journal);
		return { ...journal, size: totalRead };
	} finally {
		closeSync(fd);
	}
}

function journalContent(entry: FileEntry): readonly { type: string }[] | undefined {
	const content =
		entry.type === "custom_message"
			? entry.content
			: entry.type === "context_edit"
				? entry.replacement?.content
				: entry.type === "message" &&
						(entry.message?.role === "user" ||
							entry.message?.role === "toolResult" ||
							entry.message?.role === "custom")
					? entry.message.content
					: undefined;
	// Journal records are not schema-validated. Leave unknown block shapes alone.
	// On disk the media block has blobRef instead of data. The reference is validated before use.
	return Array.isArray(content) ? content : undefined;
}

function isMediaBlock(part: { type: string }): part is JournalMedia {
	return part?.type === "image" || part?.type === "audio" || part?.type === "video" || part?.type === "document";
}

/** Text-only appends need neither a blob store nor byte spans. */
export function hasJournalMedia(entry: FileEntry): boolean {
	return journalContent(entry)?.some(isMediaBlock) ?? false;
}

function mediaBlocks(entry: FileEntry): JournalMedia[] {
	return journalContent(entry)?.filter(isMediaBlock) ?? [];
}

function mediaMetadata({
	type,
	mimeType,
	filename,
	options,
	durationSec,
	pageCount,
	width,
	height,
	resolution,
}: JournalMedia) {
	return {
		type,
		mimeType,
		...(type === "document" && { filename }),
		...(type === "document" && pageCount !== undefined && { pageCount }),
		...(type === "image" && width !== undefined && height !== undefined && { width, height }),
		...((type === "image" || type === "document") && resolution !== undefined && { resolution }),
		...((type === "audio" || type === "video") && durationSec !== undefined && { durationSec }),
		...((type === "video" || type === "document") && options !== undefined && { options }),
	};
}

function blobSource(block: JournalMedia, store: BlobStore): BlobSource | undefined {
	const { blobRef } = block;
	if (blobRef === undefined) return undefined;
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
	if (!info) return false;
	if (info.isSymbolicLink()) throw new BlobIntegrityError(blobDir, "blob directory is a symlink");
	if (!info.isDirectory()) throw new BlobIntegrityError(blobDir, "blob directory is not a directory");
	return true;
}

function writeBlob(blobDir: string, blobRef: string, sha256: string, bytes: Buffer): void {
	const path = join(blobDir, blobRef);
	if (hasBlobDirectory(blobDir)) {
		try {
			if (readVerifiedBlobFile(path, sha256, bytes.byteLength)) return;
		} catch (error) {
			// Replace an invalid file or link with the verified incoming bytes, without following the link.
			if (!(error instanceof BlobIntegrityError)) throw error;
		}
	} else {
		mkdirSync(blobDir, { recursive: true, mode: 0o700 });
	}
	if (!hasBlobDirectory(blobDir)) throw new BlobIntegrityError(blobDir, "blob directory disappeared");
	const temp = join(blobDir, `.${sha256}.${randomUUID()}.tmp`);
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, bytes);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (!hasBlobDirectory(blobDir)) throw new BlobIntegrityError(blobDir, "blob directory disappeared");
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

function readVerifiedBlobFile(path: string, sha256: string, expectedSize?: number): Buffer | undefined {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry) return undefined;
	if (entry.isSymbolicLink()) throw new BlobIntegrityError(path, "blob file is a symlink");
	if (!entry.isFile()) throw new BlobIntegrityError(path, "blob file is not a regular file");
	if (expectedSize !== undefined && entry.size !== expectedSize) return undefined;
	let fd: number;
	try {
		// Do not follow a link swapped in after lstat or block on a swapped-in FIFO.
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw new BlobIntegrityError(path, "blob file is a symlink");
		throw error;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new BlobIntegrityError(path, "blob file is not a regular file");
		if (expectedSize !== undefined && stat.size !== expectedSize) return undefined;
		const bytes = readFileSync(fd);
		if (hash("sha256", bytes, "hex") !== sha256) throw new BlobIntegrityError(path, "SHA-256 mismatch");
		return bytes;
	} finally {
		closeSync(fd);
	}
}

function readBlob({ store, blobRef, sha256 }: BlobSource, sessionRoot?: string): Buffer | undefined {
	if (hasBlobDirectory(store.dir)) {
		const bytes = readVerifiedBlobFile(join(store.dir, blobRef), sha256);
		if (bytes) return bytes;
	}
	if (store.kind === "agent") return undefined;

	// Match the session finder's boundary: the known session root, otherwise home or the filesystem root.
	const boundary = sessionRoot ?? realPathAllowMissing(resolvePath(homedir()));
	let directory = dirname(store.dir);
	while (!pathsEqual(directory, boundary)) {
		const parent = dirname(directory);
		if (parent === directory || (!sessionRoot && parent === dirname(parent))) break;
		directory = parent;
		const blobDir = join(directory, "blobs");
		if (!hasBlobDirectory(blobDir)) continue;
		const bytes = readVerifiedBlobFile(join(blobDir, blobRef), sha256);
		if (bytes) return bytes;
	}
	return undefined;
}

function copyBlob(source: BlobSource, blobDir: string, missing: MissingBlobPolicy = "reject"): void {
	const bytes = readBlob(source);
	if (bytes) writeBlob(blobDir, source.blobRef, source.sha256, bytes);
	else if (missing === "reject") {
		throw new Error(`Cannot copy session media: missing blob ${source.blobRef} from ${source.store.dir}`);
	}
}

/** Copy the media blobs referenced by a copied journal before admitting that journal in its new root. */
export function copyJournalImageBlobs(path: string, sourceStore: BlobStore, targetBlobDir: string): void {
	if (pathsEqual(sourceStore.dir, targetBlobDir)) return;
	const copied = new Set<string>();
	visitJournalLines(path, sourceStore, (bytes, offset, journal) => {
		let entry: FileEntry | undefined;
		try {
			entry = parseDeferredJournalLine(bytes, offset, journal, (line) => line.toString("utf8"));
		} catch (error) {
			if (error instanceof SyntaxError) return;
			throw error;
		}
		if (!entry || entry.type === "session") return;
		for (const source of records.get(entry)?.sources ?? []) {
			if (source?.kind !== "blob" || copied.has(source.blobRef)) continue;
			copyBlob(source, targetBlobDir);
			copied.add(source.blobRef);
		}
	});
}

/** Build the wire representation without mutating an entry or hydrating same-store blob references. */
export function prepareJournalEntry(entry: SessionEntry, blobDir: string, missing?: MissingBlobPolicy): SessionEntry;
export function prepareJournalEntry(entry: FileEntry, blobDir: string, missing?: MissingBlobPolicy): FileEntry;
export function prepareJournalEntry(entry: FileEntry, blobDir: string, missing?: MissingBlobPolicy): FileEntry {
	if (entry.type === "session") return entry;
	const blocks = mediaBlocks(entry);
	if (!blocks.length) return entry;
	const sources = records.get(entry)?.sources;
	const parts = new Map<object, JournalMedia>();
	let handle: OpenJournal | undefined;
	try {
		for (const [index, block] of blocks.entries()) {
			const source = sources?.[index];
			if (source?.kind === "blob") {
				if (!pathsEqual(source.store.dir, blobDir)) copyBlob(source, blobDir, missing);
				parts.set(block, { ...mediaMetadata(block), blobRef: source.blobRef });
				continue;
			}
			let data = block.data;
			if (source?.kind === "span") {
				handle ??= openJournal(source.journal);
				data = readSpan(source, handle);
			}
			// Even tiny videos and documents use blobs. Preserve noncanonical data verbatim.
			const alwaysExternal = block.type === "video" || block.type === "document";
			if (
				data !== undefined &&
				(alwaysExternal || data.length > EXTERNAL_BLOB_THRESHOLD_BYTES) &&
				typeof block.mimeType === "string"
			) {
				const bytes = Buffer.from(data, "base64");
				if (
					(alwaysExternal || bytes.byteLength > EXTERNAL_BLOB_THRESHOLD_BYTES) &&
					bytes.toString("base64") === data
				) {
					const sha256 = hash("sha256", bytes, "hex");
					const blobRef = `${sha256}.${BLOB_EXTENSIONS.get(block.mimeType) ?? "bin"}`;
					writeBlob(blobDir, blobRef, sha256, bytes);
					parts.set(block, { ...mediaMetadata(block), blobRef });
					continue;
				}
			}
			if (source?.kind === "span") parts.set(block, { ...block, data });
		}
	} finally {
		if (handle) closeSync(handle.fd);
	}
	return parts.size ? cloneEntryContent(entry, (part) => parts.get(part) ?? part) : entry;
}

function isJsonWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function hasEvenPrecedingBackslashes(bytes: Buffer, index: number): boolean {
	let count = 0;
	for (let pos = index - 1; pos >= 0 && bytes[pos] === 0x5c; pos--) count++;
	return (count & 1) === 0;
}

/**
 * Check that `[start, end)` (already bounded before the next `"` by `indexOf(0x22)`) contains only
 * unescaped JSON-legal ASCII (`0x20..0x7f` without `\`), so `latin1` decoding matches `JSON.parse` verbatim.
 */
function isUnescapedPrintableAscii(bytes: Buffer, start: number, end: number): boolean {
	if (bytes.subarray(start, end).indexOf(0x5c) !== -1) return false;
	let pos = start;
	const align = (4 - ((bytes.byteOffset + start) & 3)) & 3;
	const headEnd = Math.min(end, start + align);
	while (pos < headEnd) {
		const byte = bytes[pos++]!;
		if (byte < 0x20 || byte >= 0x80) return false;
	}
	// Round down to complete 16-byte groups; the byte loop handles the tail.
	const words = ((end - pos) >>> 2) & ~3;
	if (words > 0) {
		const i32 = new Int32Array(bytes.buffer, bytes.byteOffset + pos, words);
		// A high bit in any word or subtraction rejects the whole 16-byte group.
		// Test the four independent lanes together to avoid branching on every word.
		for (let i = 0; i < words; i += 4) {
			const a = i32[i]!;
			const b = i32[i + 1]!;
			const c = i32[i + 2]!;
			const d = i32[i + 3]!;
			const high = a | b | c | d;
			const low = (a - 0x20202020) | (b - 0x20202020) | (c - 0x20202020) | (d - 0x20202020);
			if (((high | low) & SWAR_NON_PRINTABLE_MASK) !== 0) return false;
		}
		pos += words * 4;
	}
	while (pos < end) {
		const byte = bytes[pos++]!;
		if (byte < 0x20 || byte >= 0x80) return false;
	}
	return true;
}

function findNextQuotedDataField(
	bytes: Buffer,
	from: number,
): { quoteStart: number; valueStart: number; valueEnd: number; quoteEnd: number } | undefined {
	let pos = from;
	while (pos <= bytes.length - DATA_KEY.length) {
		pos = bytes.indexOf(DATA_KEY, pos);
		if (pos < 0) return undefined;
		if (!hasEvenPrecedingBackslashes(bytes, pos)) {
			pos += DATA_KEY.length;
			continue;
		}
		let cursor = pos + DATA_KEY.length;
		while (cursor < bytes.length && isJsonWhitespace(bytes[cursor]!)) cursor++;
		if (cursor >= bytes.length || bytes[cursor] !== 0x3a) {
			pos += DATA_KEY.length;
			continue;
		}
		cursor++;
		while (cursor < bytes.length && isJsonWhitespace(bytes[cursor]!)) cursor++;
		if (cursor >= bytes.length || bytes[cursor] !== 0x22) {
			pos += DATA_KEY.length;
			continue;
		}
		const quoteStart = cursor;
		const valueStart = cursor + 1;
		// Scan past any escaped quotes inside JSON-escaped `"data"` values.
		let search = valueStart;
		while (search < bytes.length) {
			const quoteEnd = bytes.indexOf(0x22, search);
			if (quoteEnd < 0) return undefined;
			if (hasEvenPrecedingBackslashes(bytes, quoteEnd)) {
				return { quoteStart, valueStart, valueEnd: quoteEnd, quoteEnd: quoteEnd + 1 };
			}
			search = quoteEnd + 1;
		}
		return undefined;
	}
	return undefined;
}

function findDataFieldSpan(bytes: Buffer, literal: Buffer, from: number): number {
	let pos = from;
	while (pos <= bytes.length - literal.length) {
		pos = bytes.indexOf(literal, pos);
		if (pos < 0) return -1;
		let j = pos - 1;
		while (j >= 0 && isJsonWhitespace(bytes[j]!)) j--;
		if (j >= 0 && bytes[j] === 0x3a) {
			j--;
			while (j >= 0 && isJsonWhitespace(bytes[j]!)) j--;
			if (j >= 5 && bytes.subarray(j - 5, j + 1).equals(DATA_KEY) && hasEvenPrecedingBackslashes(bytes, j - 5)) {
				return pos;
			}
		}
		pos += 1;
	}
	return -1;
}

/**
 * Parse one journal line while splicing unescaped ASCII `"data"` payloads out before `JSON.parse`,
 * avoiding multi-megabyte V8 string/object allocations for historical base64 media. Falls back to
 * full `JSON.parse` + `deferJournalImages` whenever any `"data"` field is non-media, escaped, or short.
 * Listing has no backing journal: it only needs text and metadata, never byte spans or checksums.
 */
export function parseDeferredJournalLine(
	bytes: Buffer,
	offset: number,
	journal: Journal | undefined,
	decodeUtf8: (slice: Buffer) => string,
): FileEntry | undefined {
	if (bytes.length >= MIN_PREPARSE_LINE_BYTES) {
		const firstDataKey = bytes.indexOf(DATA_KEY);
		if (firstDataKey >= 0) {
			const candidates: Array<{
				valueStart: number;
				valueEnd: number;
				token: string;
				tokenBytes: Buffer;
			}> = [];
			let cursor = firstDataKey;
			while (cursor < bytes.length) {
				const field = findNextQuotedDataField(bytes, cursor);
				if (!field) break;
				const length = field.valueEnd - field.valueStart;
				if (
					length >= MIN_PREPARSE_MEDIA_BYTES &&
					isUnescapedPrintableAscii(bytes, field.valueStart, field.valueEnd)
				) {
					const token = `__pi_img_${PREPARSE_NONCE}_${candidates.length}__`;
					candidates.push({
						valueStart: field.valueStart,
						valueEnd: field.valueEnd,
						token,
						tokenBytes: Buffer.from(token, "latin1"),
					});
				}
				cursor = field.quoteEnd;
			}

			if (candidates.length > 0) {
				let strippedLength = bytes.length;
				for (const candidate of candidates) {
					strippedLength -= candidate.valueEnd - candidate.valueStart - candidate.tokenBytes.length;
				}
				const stripped = Buffer.allocUnsafe(strippedLength);
				let srcPos = 0;
				let dstPos = 0;
				for (const candidate of candidates) {
					const prefixLen = candidate.valueStart - srcPos;
					bytes.copy(stripped, dstPos, srcPos, candidate.valueStart);
					dstPos += prefixLen;
					candidate.tokenBytes.copy(stripped, dstPos);
					dstPos += candidate.tokenBytes.length;
					srcPos = candidate.valueEnd;
				}
				bytes.copy(stripped, dstPos, srcPos, bytes.length);

				const strippedText = decodeUtf8(stripped);
				if (!strippedText.trim()) return undefined;
				const parsed = JSON.parse(strippedText) as FileEntry;
				if (parsed && typeof parsed === "object" && parsed.type !== "session") {
					// Listing reads message text and activity, never data. A record can mix
					// large inline media with small, escaped or already externalized blocks.
					if (!journal) return parsed;
					const blocks = mediaBlocks(parsed);
					if (
						blocks.length === candidates.length &&
						blocks.every((block, idx) => block.blobRef === undefined && block.data === candidates[idx]!.token)
					) {
						const spans: Span[] = new Array(candidates.length);
						for (let idx = 0; idx < candidates.length; idx++) {
							const { valueStart, valueEnd } = candidates[idx]!;
							blocks[idx]!.data = "";
							spans[idx] = {
								offset: offset + valueStart,
								length: valueEnd - valueStart,
								encoding: "base64-text",
								crc: crc32(bytes.subarray(valueStart, valueEnd)),
							};
						}
						records.set(parsed, { sources: spans.map((span) => ({ kind: "span", journal, ...span })) });
						return parsed;
					}
				}
			}
		}
	}

	const text = decodeUtf8(bytes);
	if (!text.trim()) return undefined;
	const parsed = JSON.parse(text) as FileEntry;
	return journal && parsed && typeof parsed === "object" && parsed.type !== "session"
		? deferJournalImages(parsed, bytes, offset, journal)
		: parsed;
}

/** Make a detached metadata view of a media record, leaving the input (including SDK-owned objects) alone. */
export function deferJournalImages(entry: SessionEntry, bytes: Buffer, offset: number, journal: Journal): SessionEntry {
	const blocks = mediaBlocks(entry);
	if (!blocks.length) return entry;
	const blobs = blocks.map((block) => blobSource(block, journal.blobStore));
	const inline = blocks.flatMap((block, index) =>
		!blobs[index] && typeof block.data === "string" ? [block.data] : [],
	);
	const spans = findInlineSpans(inline, bytes, offset);
	let spanIndex = 0;
	const sources = blocks.map((block, index): MediaSource | undefined => {
		const blob = blobs[index];
		if (blob) return blob;
		const span = typeof block.data === "string" ? spans?.[spanIndex++] : undefined;
		return span ? { kind: "span", journal, ...span } : undefined;
	});
	try {
		return withDeferredMedia(entry, blocks, sources);
	} catch {
		// A live SDK entry may have non-cloneable properties outside its media. Preserve the
		// existing inline fallback, but bind external refs to the JSON that was actually written.
		if (!blobs.some(Boolean)) return entry;
		return deferJournalImages(JSON.parse(bytes.toString("utf8")) as SessionEntry, bytes, offset, journal);
	}
}

/** Normalize blob references when inline media strings have already been parsed and should stay in memory. */
export function deferJournalBlobs(entry: SessionEntry, store: BlobStore): SessionEntry {
	const blocks = mediaBlocks(entry);
	return withDeferredMedia(
		entry,
		blocks,
		blocks.map((block) => blobSource(block, store)),
	);
}

/** After attestation, keep the saved entry's metadata while deferring its verified journal media. */
export function deferAttestedJournalImages(entry: SessionEntry, verified: SessionEntry): SessionEntry {
	const record = records.get(verified);
	if (!record) return entry;
	const blocks = mediaBlocks(entry);
	// A saved inline snapshot may already show missing media as text.
	return blocks.length === record.sources.length ? withDeferredMedia(entry, blocks, record.sources) : verified;
}

function withDeferredMedia(
	entry: SessionEntry,
	blocks: JournalMedia[],
	sources: (MediaSource | undefined)[],
): SessionEntry {
	if (!sources.some(Boolean)) return entry;
	const previews = new Map<object, JournalMedia>();
	for (const [index, block] of blocks.entries()) {
		const source = sources[index];
		if (source?.kind === "blob") previews.set(block, { ...mediaMetadata(block), data: "" });
		else if (source?.kind === "span") previews.set(block, { ...block, data: "" });
	}
	const preview = cloneEntryContent(entry, (part) => previews.get(part) ?? part);
	// Other parsed strings (including IDs and text) may be V8 slices of the entire media-bearing line.
	const detached = structuredClone(preview);
	records.set(detached, { sources });
	return detached;
}

function findInlineSpans(inline: string[], bytes: Buffer, offset: number): Span[] | undefined {
	let cursor = 0;
	const fastSpans: Span[] = [];
	let useParsedFallback = false;
	for (const data of inline) {
		if (/^[a-zA-Z0-9+/=]+$/.test(data)) {
			let matched = false;
			let search = cursor;
			while (search < bytes.length) {
				const field = findNextQuotedDataField(bytes, search);
				if (!field) break;
				const length = field.valueEnd - field.valueStart;
				if (
					length === data.length &&
					isUnescapedPrintableAscii(bytes, field.valueStart, field.valueEnd) &&
					bytes.toString("latin1", field.valueStart, field.valueEnd) === data
				) {
					cursor = field.quoteEnd;
					fastSpans.push({
						offset: offset + field.valueStart,
						length,
						encoding: "base64-text",
						crc: crc32(bytes.subarray(field.valueStart, field.valueEnd)),
					});
					matched = true;
					break;
				}
				search = field.quoteEnd;
			}
			if (matched) continue;
		}
		useParsedFallback = true;
		break;
	}

	let spans: Span[] | undefined = fastSpans;
	if (useParsedFallback) {
		// Hand-written JSON can escape base64 characters (e.g. "\\/"), including mixed escaped/plain duplicates.
		// Resolve all blocks from one monotonic JSON.parse source cursor so fast-path and fallback cannot desync.
		const parsedDataSources: Array<{ value: string; source: Buffer }> = [];
		JSON.parse(bytes.toString("utf8"), (key, value, context?: { source?: string }) => {
			if (key === "data" && typeof value === "string" && context?.source) {
				parsedDataSources.push({ value, source: Buffer.from(context.source) });
			}
			return value;
		});
		const resolved: Span[] = [];
		let pos = 0;
		let srcIdx = 0;
		for (const data of inline) {
			let literal: Buffer | undefined;
			for (let i = srcIdx; i < parsedDataSources.length; i++) {
				if (parsedDataSources[i]!.value === data) {
					literal = parsedDataSources[i]!.source;
					srcIdx = i + 1;
					break;
				}
			}
			if (!literal) {
				spans = undefined;
				break;
			}
			const index = findDataFieldSpan(bytes, literal, pos);
			if (index < 0) {
				spans = undefined;
				break;
			}
			pos = index + literal.length;
			resolved.push({
				offset: offset + index,
				length: literal.length,
				encoding: "json",
				crc: crc32(bytes.subarray(index, index + literal.length)),
			});
		}
		if (spans !== undefined) spans = resolved;
	}
	// Span location is best-effort: keep any exotic valid inline data in memory rather than failing open().
	return spans;
}

function cloneEntryContent(entry: SessionEntry, mapPart: (part: object) => unknown): SessionEntry {
	// Only the wire projection omits media data in favor of a blob reference.
	const mapParts = <T extends unknown[]>(parts: T): T =>
		parts.map((part) => (part && typeof part === "object" ? mapPart(part) : part)) as T;
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (
				(message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") ||
				!Array.isArray(message.content)
			)
				return entry;
			return { ...entry, message: { ...message, content: mapParts(message.content) } as typeof message };
		}
		case "custom_message":
			if (!Array.isArray(entry.content)) return entry;
			return { ...entry, content: mapParts(entry.content) };
		case "context_edit":
			if (!Array.isArray(entry.replacement?.content)) return entry;
			return { ...entry, replacement: { ...entry.replacement, content: mapParts(entry.replacement.content) } };
		default:
			return entry;
	}
}

function readSpanBytes(span: Extract<MediaSource, { kind: "span" }>, handle: OpenJournal): Buffer {
	const { journal } = span;
	const changed = () => new Error(`Session journal changed; cannot read historical media: ${journal.path}`);
	if (handle.dev !== journal.dev || handle.ino !== journal.ino || BigInt(span.offset + span.length) > handle.size) {
		throw changed();
	}
	const bytes = Buffer.allocUnsafe(span.length);
	for (let pos = 0; pos < span.length; ) {
		const read = readSync(handle.fd, bytes, pos, span.length - pos, span.offset + pos);
		if (!read) throw changed();
		pos += read;
	}
	// dev/ino and size alone cannot distinguish same-length in-place rewrites.
	if (crc32(bytes) !== span.crc) throw changed();
	return bytes;
}

function readSpan(span: Extract<MediaSource, { kind: "span" }>, handle: OpenJournal): string {
	const bytes = readSpanBytes(span, handle);
	return span.encoding === "base64-text" ? bytes.toString("latin1") : JSON.parse(bytes.toString("utf8"));
}

function openJournal(journal: Journal): OpenJournal {
	const fd = openSync(journal.path, "r");
	try {
		const { dev, ino, size } = fstatSync(fd, { bigint: true });
		return { fd, dev, ino, size };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** Return ordinary, complete JSON. A consumer holding a hydrated entry sees stable object identity. */
export function materializeJournalEntry(entry: SessionEntry): SessionEntry {
	if (!records.has(entry)) return entry;
	return materializeJournalEntries([entry])[0]!;
}

function withJournalHandles<T>(read: (handleFor: (journal: Journal) => OpenJournal) => T): T {
	const handles = new Map<string, OpenJournal>();
	try {
		return read((journal) => {
			let handle = handles.get(journal.path);
			if (!handle) {
				handle = openJournal(journal);
				handles.set(journal.path, handle);
			}
			return handle;
		});
	} finally {
		for (const handle of handles.values()) closeSync(handle.fd);
	}
}

/** Check uncached media on a traversed path without cloning entries or encoding unused payloads. */
export function verifyJournalEntriesIntegrity(entries: readonly SessionEntry[]): void {
	withJournalHandles((handleFor) => {
		for (const entry of entries) {
			const record = records.get(entry);
			if (!record || record.hydrated?.deref()) continue;
			for (const source of record.sources) {
				if (source?.kind === "span") readSpanBytes(source, handleFor(source.journal));
				else if (source?.kind === "blob") readBlob(source);
			}
		}
	});
}

/** Materialize a batch of entries while reusing at most one open descriptor per backing journal file. */
export function materializeJournalEntries(entries: readonly SessionEntry[]): SessionEntry[] {
	return withJournalHandles((handleFor) => entries.map((entry) => materializeEntry(entry, handleFor)));
}

function materializeEntry(entry: SessionEntry, handleFor: (journal: Journal) => OpenJournal): SessionEntry {
	const record = records.get(entry);
	if (!record) return entry;
	const cached = record.hydrated?.deref();
	if (cached) return cached;
	const copy = structuredClone(entry);
	const missing = new Map<object, string>();
	const blocks = mediaBlocks(copy);
	for (const [index, source] of record.sources.entries()) {
		if (!source) continue;
		const block = blocks[index]!;
		if (source.kind === "span") {
			block.data = readSpan(source, handleFor(source.journal));
		} else {
			const bytes = readBlob(source);
			if (bytes) block.data = bytes.toString("base64");
			else {
				missing.set(block, `[${MEDIA_LABELS[block.type]} unavailable: missing blob ${source.blobRef}]`);
			}
		}
	}
	// A sync can supply a missing blob after the journal has already been opened.
	if (missing.size) {
		return cloneEntryContent(copy, (part) => {
			const text = missing.get(part);
			return text === undefined ? part : { type: "text", text };
		});
	}
	for (const block of blocks) {
		if (typeof block.data === "string") hydratedOwners.set(block as MediaContent, copy);
	}
	record.hydrated = new WeakRef(copy);
	return copy;
}
