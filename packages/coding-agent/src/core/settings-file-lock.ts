import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	linkSync,
	lstatSync,
	openSync,
	readlinkSync,
	readSync,
	realpathSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { fileErrorCode, resolveFileTarget } from "../utils/atomic-file.ts";

const TOKEN_PREFIX = ".pi-settings-lock-";
const TOKEN_NAME = /^\.pi-settings-lock-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TOKEN_LENGTH = TOKEN_PREFIX.length + 36;
const LEGACY_LEASE_MS = 10_000;
const FILE_CLAIM_PREFIX = "pi-settings-lock-v1\n";
const FILE_CLAIM_LENGTH = FILE_CLAIM_PREFIX.length + TOKEN_LENGTH;

export function resolveSettingsDestination(path: string): string {
	const target = resolveFileTarget(path);
	return join(realpathSync.native(dirname(target)), basename(target));
}

type SettingsLock = { kind: "acquired"; release: () => void } | { kind: "locked"; error: Error };

/** Serialize at the legacy mkdir path without permitting a stale legacy rmdir to remove our claim. */
export function tryAcquireSettingsLock(destination: string): SettingsLock {
	const path = `${destination}.lock`;
	const marker = lstatSync(path, { throwIfNoEntry: false });
	if (marker) {
		if (marker.isDirectory() && Date.now() - marker.mtimeMs > LEGACY_LEASE_MS) {
			return locked(
				destination,
				undefined,
				". An older writer may own this directory. Remove it only if it is empty and the writer has exited.",
			);
		}
		const token = readLockToken(path);
		if (token === undefined) {
			return locked(destination);
		}
		return acquireToken(destination, path, token, { kind: "published" });
	}

	const token = `${TOKEN_PREFIX}${randomUUID()}`;
	const tokenPath = join(dirname(path), token);
	// Create exclusively before SQLite opens the file. After that, only SQLite may open it:
	// on POSIX closing another descriptor in this process can drop SQLite's byte-range locks.
	writeFileSync(tokenPath, "", { flag: "wx" });
	return acquireToken(destination, path, token, { kind: "new" });
}

function locked(destination: string, cause?: unknown, hint = ""): SettingsLock {
	return {
		kind: "locked",
		error: Object.assign(new Error(`Lock file is already being held: ${destination}${hint}`, { cause }), {
			code: "ELOCKED",
		}),
	};
}

function acquireToken(
	destination: string,
	path: string,
	token: string,
	claim: { kind: "new" | "published" },
): SettingsLock {
	const tokenPath = join(dirname(path), token);
	const inode = readGuardInode(tokenPath);
	if (inode === undefined) {
		return locked(destination);
	}
	const url = pathToFileURL(tokenPath);
	// A paused contender must not recreate an inode already cleaned up by an earlier holder.
	url.searchParams.set("mode", "rw");
	// SQLite doesn't accept a non-local URI authority by default. Keep UNC's server
	// and share in the path instead, with an empty URI authority.
	const sqlitePath = url.host === "" ? url.href : `file:////${url.host}${url.pathname}${url.search}`;
	let db: DatabaseSync | undefined;
	let admitted = false;
	try {
		const sqlite = process.getBuiltinModule("node:sqlite");
		db = new sqlite.DatabaseSync(sqlitePath, { timeout: 0 });
		// EXCLUSIVE excludes recoverers, including in this process. The pragma forces a write
		// transaction (SQLite can otherwise silently use read-only); no data is committed.
		db.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE; PRAGMA user_version = 0");
		if (claim.kind === "new") {
			publishClaim(path, token);
		} else if (readLockToken(path) !== token || !sameInode(tokenPath, inode)) {
			return locked(destination);
		}
		const release = releaseClaim(path, token, tokenPath, inode, db);
		admitted = true;
		return { kind: "acquired", release };
	} catch (error) {
		if (
			isSqliteBusy(error) ||
			fileErrorCode(error) === "EEXIST" ||
			(claim.kind === "published" && readLockToken(path) !== token)
		) {
			return locked(destination, error);
		}
		throw error;
	} finally {
		if (!admitted) {
			db?.close();
			if (claim.kind === "new" && readLockToken(path) !== token) {
				removeToken(tokenPath, inode);
			}
		}
	}
}

function releaseClaim(
	path: string,
	token: string,
	tokenPath: string,
	inode: BigIntStats,
	db: DatabaseSync,
): () => void {
	return () => {
		let unpublished = false;
		try {
			// Keep exclusion through unpublication. Unlike rmdir on a lease, unlink here
			// cannot remove a legacy directory, and no other writer can replace our claim.
			if (readLockToken(path) === token) {
				unlinkSync(path);
			}
			unpublished = true;
		} finally {
			db.close();
			// If removal failed, keep a recoverable claim rather than a dangling marker.
			if (unpublished) {
				removeToken(tokenPath, inode);
			}
		}
	};
}

function isSqliteBusy(error: unknown): boolean {
	// SQLite primary result code 5 is SQLITE_BUSY.
	return (
		typeof error === "object" &&
		error !== null &&
		"errcode" in error &&
		typeof error.errcode === "number" &&
		(error.errcode & 0xff) === 5
	);
}

function readLockToken(path: string): string | undefined {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined) {
		return;
	}
	try {
		let token: string | undefined;
		if (stat.isSymbolicLink()) {
			token = readlinkSync(path);
		} else if (stat.isFile() && stat.size === FILE_CLAIM_LENGTH) {
			token = readFileClaim(path);
		}
		return token?.length === TOKEN_LENGTH && TOKEN_NAME.test(token) ? token : undefined;
	} catch (error) {
		const code = fileErrorCode(error);
		if (code !== "ENOENT" && code !== "EINVAL" && code !== "EISDIR" && code !== "ELOOP") {
			throw error;
		}
	}
}

function readFileClaim(path: string): string | undefined {
	// Windows' fallback can also be seen by WSL. Don't follow a replacement symlink
	// or block on a replacement FIFO between lstat and open on POSIX.
	const flags =
		process.platform === "win32"
			? constants.O_RDONLY
			: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
	const fd = openSync(path, flags);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size !== FILE_CLAIM_LENGTH) {
			return;
		}
		const content = Buffer.alloc(FILE_CLAIM_LENGTH);
		if (readSync(fd, content) === content.length) {
			const claim = content.toString("utf8");
			return claim.startsWith(FILE_CLAIM_PREFIX) ? claim.slice(FILE_CLAIM_PREFIX.length) : undefined;
		}
	} finally {
		closeSync(fd);
	}
}

function publishClaim(path: string, token: string): void {
	try {
		symlinkSync(token, path, "file");
	} catch (error) {
		const code = fileErrorCode(error);
		if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
			throw error;
		}
		// NTFS supports atomic hardlink publication even when the account cannot create symlinks.
		const temporary = join(dirname(path), `${token}.claim`);
		writeFileSync(temporary, FILE_CLAIM_PREFIX + token, { flag: "wx" });
		try {
			linkSync(temporary, path);
		} finally {
			unlinkSync(temporary);
		}
	}
}

function sameInode(path: string, inode: BigIntStats): boolean {
	const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return current?.dev === inode.dev && current.ino === inode.ino;
}

function readGuardInode(path: string): BigIntStats | undefined {
	// The claim is untrusted filesystem input. Never follow a symlink or use an arbitrary file as a guard.
	const inode = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return inode?.isFile() === true && inode.nlink === 1n && inode.size === 0n ? inode : undefined;
}

function removeToken(path: string, inode: BigIntStats): void {
	if (!sameInode(path, inode)) {
		return;
	}
	try {
		unlinkSync(path);
	} catch (error) {
		const code = fileErrorCode(error);
		// On Windows a losing contender may still have the token open, but it can no
		// longer win admission once the claim is gone. Don't report a false save failure.
		if (code !== "ENOENT" && !(process.platform === "win32" && (code === "EPERM" || code === "EBUSY"))) {
			throw error;
		}
	}
}
