import { randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export function fileErrorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

/** Private capability files cannot follow links or expose contents to another user. */
export function assertPrivateFilePath(path: string): void {
	if (!process.getuid) {
		throw new Error("Working-session capability files require POSIX ownership checks");
	}
	if (!isAbsolute(path) || realpathSync(dirname(path)) !== resolve(dirname(path))) {
		throw new Error("Working-session paths must be absolute with a real parent directory");
	}
	const parent = lstatSync(dirname(path));
	if (!parent.isDirectory()) {
		throw new Error("Working-session parent must be a directory");
	}
	const existing = lstatSync(path, { throwIfNoEntry: false });
	if (existing && !existing.isFile()) {
		throw new Error("Working-session destination must be a regular file");
	}
	assertOwnership(parent, existing, process.getuid());
}

function assertOwnership(parent: Stats, existing: Stats | undefined, uid: number): void {
	if (parent.uid !== uid || (parent.mode & 0o022) !== 0) {
		throw new Error("Working-session directory must be owned by this user and not writable by others");
	}
	if (existing && (existing.uid !== parent.uid || (existing.mode & 0o077) !== 0)) {
		throw new Error("Working-session destination must be a private regular file owned by this user");
	}
}

/** Resolve existing or dangling file symlinks without creating their targets. */
export function resolveFileTarget(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		if (fileErrorCode(error) !== "ENOENT") {
			throw error;
		}
	}
	// Follow dangling symlinks too, without replacing the link itself.
	let target: string;
	try {
		target = readlinkSync(path);
	} catch (error) {
		const code = fileErrorCode(error);
		if (code === "ENOENT" || code === "EINVAL") {
			return path;
		}
		throw error;
	}
	return resolveFileTarget(resolve(dirname(path), target));
}

function copyOwnership(fd: number, existing: Stats): void {
	const created = fstatSync(fd);
	if (created.uid === existing.uid && created.gid === existing.gid) {
		return;
	}
	try {
		fchownSync(fd, existing.uid, existing.gid);
	} catch (error) {
		if (fileErrorCode(error) !== "EPERM") {
			throw error;
		}
	}
}

const IGNORED_DIR_FSYNC_ERRORS: ReadonlySet<string> = new Set([
	"EINVAL",
	"EBADF",
	"EPERM",
	"EISDIR",
	"ENOSYS",
	"EACCES",
	"EROFS",
]);

function isIgnoredDirFsyncError(error: unknown): boolean {
	const code = fileErrorCode(error);
	return typeof code === "string" && IGNORED_DIR_FSYNC_ERRORS.has(code);
}

function fsyncDirectorySync(directory: string): void {
	if (process.platform === "win32") {
		return;
	}
	let dirFd: number;
	try {
		dirFd = openSync(directory, constants.O_RDONLY);
	} catch (error) {
		if (isIgnoredDirFsyncError(error)) {
			return;
		}
		throw error;
	}
	try {
		fsyncSync(dirFd);
	} catch (error) {
		if (!isIgnoredDirFsyncError(error)) {
			throw error;
		}
	} finally {
		closeSync(dirFd);
	}
}

function writeDurableFileSync(
	destination: string,
	content: string | ((fd: number) => void),
	mode: number,
	existing: Stats | undefined,
	fsync: boolean,
): void {
	const temporary = `${destination}.${randomUUID()}.tmp`;
	const fd = openSync(temporary, "wx", 0o600);
	try {
		try {
			if (existing) {
				copyOwnership(fd, existing);
			}
			// ponytail: ACLs, xattrs and security labels are not replicated; add platform-specific copying if required.
			if (typeof content === "string") {
				writeFileSync(fd, content, "utf8");
			} else {
				content(fd);
			}
			// Writing or changing ownership can clear special mode bits.
			fchmodSync(fd, mode);
			if (fsync) {
				fsyncSync(fd);
			}
		} finally {
			closeSync(fd);
		}
		renameSync(temporary, destination);
	} finally {
		rmSync(temporary, { force: true });
	}
	if (fsync) {
		fsyncDirectorySync(dirname(destination));
	}
}

/**
 * Atomically writes a private file at the literal path without resolving symlinks or inheriting existing modes.
 * Syncs both the temporary file and parent directory by default.
 */
export function atomicWritePrivateFileSync(
	path: string,
	content: string | ((fd: number) => void),
	mode = 0o600,
	{ fsync = true }: { fsync?: boolean } = {},
): void {
	writeDurableFileSync(path, content, mode, undefined, fsync);
}

/** Sync before publication by default. Only transient process pins can skip durability. */
export function atomicWriteFileSync(
	path: string,
	content: string | ((fd: number) => void),
	createMode = 0o600,
	{ fsync = true }: { fsync?: boolean } = {},
): void {
	const destination = resolveFileTarget(path);
	const existing = statSync(destination, { throwIfNoEntry: false });
	if (existing) {
		accessSync(destination, constants.W_OK);
	}
	writeDurableFileSync(destination, content, existing ? existing.mode & 0o7777 : createMode, existing, fsync);
}
