import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import {
	type BinaryReader,
	type DirReader,
	type ExecutionEnv,
	type ExecutionError,
	err,
	type FileChange,
	FileError,
	type FileInfo,
	type FileKind,
	type FileListing,
	type FileSearch,
	type FileSearchOptions,
	type FileWatcher,
	type LineScan,
	type ListFilesOptions,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	StreamDecoder,
	type TextLine,
	type TextLineReader,
	type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { type Connection, type Json, nodePlatform, RemoteError, type RemoteInfo } from "./connection.ts";
import { DaemonCommands } from "./daemon-commands.ts";
import { abortResult, toFileError } from "./errors.ts";
import { openFileSearchOver } from "./file-search.ts";
import { listFilesOver } from "./list-files.ts";
import { RemoteWatcher, type RemoteWatchOptions } from "./watch.ts";

/** Bytes per `pread` request of a binary reader; several are in flight at once. */
const READ_CHUNK = 256 * 1024;
const READ_DEPTH = 8;
/** Node's `writeFile` writes at most this much per call and checks for an abort before each. */
const WRITE_CHUNK = 512 * 1024;
const WRITE_DEPTH = 8;
/** Node's `readFile`: chunk of known-size reads, chunk of unknown-size reads, and the largest file it reads. */
const READ_FILE_CHUNK = 512 * 1024;
const READ_FILE_UNKNOWN_CHUNK = 64 * 1024;
const READ_FILE_MAX = 2 ** 31 - 1;
/** `NodeTextLineReader`'s read size. */
const LINE_CHUNK = 64 * 1024;

export interface RemoteExecutionEnvOptions {
	connection: Connection;
	/** The machine's Node names, from `RemoteExecutionEnv.target(hello)`. */
	os: string;
	arch: string;
	/** The file namespace: equal ids see the same files (`FileSystem.id`), e.g. `pi-env:<env name>`. */
	id: string;
	cwd: string;
	shellPath?: string;
	/** Added to the remote environment of every command that inherits it, like `NodeExecutionEnv`'s `shellEnv`. */
	shellEnv?: Record<string, string>;
	/** How the daemon watches, like `NodeExecutionEnv`'s `watch` option. */
	watch?: RemoteWatchOptions;
}

/** An info record from the daemon. */
type RemoteFileInfo = {
	name: string;
	kind: FileKind | "other";
	size: number;
	mtimeSec: number;
	mtimeNsec: number;
	mode?: number;
};
type RemoteDirEntry = { name: string; raw?: number[]; info?: RemoteFileInfo; error?: Json };
type PlatformPath = typeof posix | typeof win32;

/** Node's path rules of the remote system. */
export async function remotePath(connection: Connection, signal?: AbortSignal): Promise<PlatformPath> {
	return nodePlatform(await connection.info(signal)).platform === "win32" ? win32 : posix;
}

function toInfo(path: string, remote: RemoteFileInfo, paths: PlatformPath, name?: string): Result<FileInfo, FileError> {
	if (remote.kind === "other") return err(new FileError("invalid", "Unsupported file type", path));
	return ok({
		name: name ?? paths.basename(path),
		path,
		kind: remote.kind,
		size: remote.size,
		mtimeMs: remote.mtimeSec * 1000 + remote.mtimeNsec / 1e6,
		...(remote.mode === undefined ? {} : { mode: remote.mode }),
	});
}

function sortPosixEntries(entries: RemoteDirEntry[]): RemoteDirEntry[] {
	// UTF-16 code units have UTF-8 byte order for BMP names without surrogates. Astral characters can
	// sort before U+E000 in UTF-16, and lossy names need their original bytes.
	if (entries.every(({ name, raw }) => raw === undefined && !/[\ud800-\udfff]/.test(name))) {
		return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}
	return entries
		.map((entry) => ({
			entry,
			key: entry.raw === undefined ? Buffer.from(entry.name, "utf8") : Buffer.from(entry.raw),
		}))
		.sort((a, b) => Buffer.compare(a.key, b.key))
		.map(({ entry }) => entry);
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
	if (chunks.length === 1) return chunks[0]!;
	const bytes = new Uint8Array(total);
	let position = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, position);
		position += chunk.length;
	}
	return bytes;
}

/**
 * Read `length` bytes from `offset` as consecutive reads of at most `chunk` bytes, several in flight. Ends early at
 * the end of the file. A short read continues from where it ended, as sequential reads would. `aborted` is checked
 * after each read; `undefined` means aborted.
 */
async function readRange(
	read: (offset: number, length: number) => Promise<Uint8Array>,
	offset: number,
	length: number,
	chunk: number,
	aborted: () => boolean,
): Promise<{ chunks: Uint8Array[]; total: number } | undefined> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	let next = offset;
	const inFlight: { length: number; bytes: Promise<Uint8Array> }[] = [];
	while (total < length) {
		while (inFlight.length < READ_DEPTH && next < offset + length) {
			const size = Math.min(offset + length - next, chunk);
			const bytes = read(next, size);
			bytes.catch(() => {});
			inFlight.push({ length: size, bytes });
			next += size;
		}
		const head = inFlight.shift()!;
		const bytes = await head.bytes;
		if (aborted()) return undefined;
		if (bytes.length === 0) break;
		chunks.push(bytes);
		total += bytes.length;
		if (bytes.length < head.length) {
			// Reads already in flight assumed a full read; continue right after this one.
			inFlight.length = 0;
			next = offset + total;
		}
	}
	return { chunks, total };
}

/** A daemon handle: valid only in the session that opened it. */
class Handle {
	readonly env: RemoteExecutionEnv;
	readonly id: number;
	readonly session: number;
	readonly path: string;

	constructor(env: RemoteExecutionEnv, id: number, session: number, path: string) {
		this.env = env;
		this.id = id;
		this.session = session;
		this.path = path;
	}

	request(op: string, json: Json = {}, options: { signal?: AbortSignal | undefined; payload?: Uint8Array } = {}) {
		return this.env.connection.request(op, { ...json, handle: this.id }, { ...options, session: this.session });
	}

	async pread(offset: number | undefined, length: number, signal: AbortSignal | undefined): Promise<Uint8Array> {
		return (await this.request("pread", { ...(offset === undefined ? {} : { offset }), length }, { signal })).payload;
	}

	async close(signal: AbortSignal | undefined): Promise<void> {
		// A session-bound request still sends close when already aborted, but never waits indefinitely.
		const closed = this.request("close", {}, { signal }).catch(() => undefined);
		if (!signal?.aborted) await closed;
	}
}

class RemoteBinaryReader implements BinaryReader {
	readonly #handle: Handle;
	#closed = false;

	constructor(handle: Handle) {
		this.#handle = handle;
	}

	get #path(): string {
		return this.#handle.path;
	}

	#closedResult<T>(): Result<T, FileError> | undefined {
		return this.#closed ? err(new FileError("invalid", "Binary reader is closed", this.#path)) : undefined;
	}

	async info(context: Context): Promise<Result<FileInfo, FileError>> {
		const early = abortResult<FileInfo>(context.abortSignal, this.#path) ?? this.#closedResult<FileInfo>();
		if (early) return early;
		try {
			const { json } = await this.#handle.request("fstat", {}, { signal: context.abortSignal });
			return toInfo(
				this.#path,
				json as unknown as RemoteFileInfo,
				await remotePath(this.#handle.env.connection, context.abortSignal),
			);
		} catch (error) {
			return err(toFileError(error, this.#path));
		}
	}

	async read(offset: number, length: number, context: Context): Promise<Result<Uint8Array, FileError>> {
		const early = abortResult<Uint8Array>(context.abortSignal, this.#path) ?? this.#closedResult<Uint8Array>();
		if (early) return early;
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
			return err(new FileError("invalid", "Offset and length must be non-negative safe integers", this.#path));
		}
		try {
			const read = await readRange(
				(at, size) => this.#handle.pread(at, size, context.abortSignal),
				offset,
				length,
				READ_CHUNK,
				() => context.abortSignal?.aborted === true,
			);
			if (read === undefined) return err(new FileError("aborted", "aborted", this.#path));
			return ok(concat(read.chunks, read.total));
		} catch (error) {
			return err(toFileError(error, this.#path));
		}
	}

	async scanLines(
		options: { startLine: number; endLine?: number },
		context: Context,
	): Promise<Result<LineScan, FileError>> {
		const early = abortResult<LineScan>(context.abortSignal, this.#path) ?? this.#closedResult<LineScan>();
		if (early) return early;
		const { startLine, endLine } = options;
		if (
			!Number.isSafeInteger(startLine) ||
			startLine < 0 ||
			(endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine <= startLine))
		) {
			return err(new FileError("invalid", "Invalid line range", this.#path));
		}
		try {
			const { json } = await this.#handle.request(
				"scanLines",
				{ startLine, ...(endLine === undefined ? {} : { endLine }) },
				context.abortSignal ? { signal: context.abortSignal } : {},
			);
			return ok(json as unknown as LineScan);
		} catch (error) {
			return err(toFileError(error, this.#path));
		}
	}

	async close(context: Context): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.#handle.close(context.abortSignal);
	}
}

class RemoteDirReader implements DirReader {
	readonly #handle: Handle;
	#done = false;
	#closed = false;

	constructor(handle: Handle) {
		this.#handle = handle;
	}

	async next(
		maxEntries: number,
		context: Context,
	): Promise<Result<{ entries: FileInfo[]; done: boolean }, FileError>> {
		const path = this.#handle.path;
		const aborted = abortResult<{ entries: FileInfo[]; done: boolean }>(context.abortSignal, path);
		if (aborted) return aborted;
		if (this.#closed) return err(new FileError("invalid", "Directory reader is closed", path));
		if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
			return err(new FileError("invalid", "maxEntries must be a positive safe integer", path));
		}
		const entries: FileInfo[] = [];
		try {
			const paths = await remotePath(this.#handle.env.connection, context.abortSignal);
			// Like `NodeDirReader`, count only entries that are part of the listing.
			while (!this.#done && entries.length < maxEntries) {
				const { json } = await this.#handle.request(
					"readdir",
					{ max: maxEntries - entries.length },
					{ signal: context.abortSignal },
				);
				const loopAbort = abortResult<{ entries: FileInfo[]; done: boolean }>(context.abortSignal, path);
				if (loopAbort) return loopAbort;
				for (const entry of json.entries as RemoteDirEntry[]) {
					const entryPath = paths.resolve(path, entry.name);
					if (entry.error !== undefined) {
						// Removed between enumeration and lstat: not part of the listing any more.
						if (entry.error.code === "ENOENT") continue;
						return err(toFileError(new RemoteError(entry.error), entryPath));
					}
					const info = toInfo(entryPath, entry.info!, paths);
					if (info.ok) entries.push(info.value);
				}
				this.#done = json.done === true;
			}
			return ok({ entries, done: this.#done });
		} catch (error) {
			return err(toFileError(error, path));
		}
	}

	async close(context: Context): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.#handle.close(context.abortSignal);
	}
}

/** `NodeTextLineReader`: positional reads of a file opened like `open(path, "r")`. */
class RemoteTextLineReader implements TextLineReader {
	readonly #handle: Handle;
	readonly #decoder = new StreamDecoder();
	#offset = 0;
	#buffered = "";
	#ended = false;
	#closed = false;

	constructor(handle: Handle) {
		this.#handle = handle;
	}

	async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
		const path = this.#handle.path;
		const aborted = abortResult<TextLine | undefined>(context.abortSignal, path);
		if (aborted) return aborted;
		if (this.#closed) return err(new FileError("invalid", "Text line reader is closed", path));
		try {
			let newline = this.#buffered.indexOf("\n");
			while (newline === -1 && !this.#ended) {
				const bytes = await this.#handle.pread(this.#offset, LINE_CHUNK, context.abortSignal);
				const afterReadAbort = abortResult<TextLine | undefined>(context.abortSignal, path);
				if (afterReadAbort) return afterReadAbort;
				this.#offset += bytes.length;
				this.#ended = bytes.length === 0;
				const text = this.#ended ? this.#decoder.decode() : this.#decoder.decode(bytes);
				// Only the new text is scanned, so a line longer than one read is not rescanned per read.
				const found = text.indexOf("\n");
				if (found !== -1) newline = this.#buffered.length + found;
				this.#buffered += text;
			}
			if (newline !== -1) {
				const text = this.#buffered.slice(0, newline);
				this.#buffered = this.#buffered.slice(newline + 1);
				return ok({ text, terminated: true });
			}
			if (this.#buffered.length === 0) return ok(undefined);
			const text = this.#buffered;
			this.#buffered = "";
			return ok({ text, terminated: false });
		} catch (error) {
			return err(toFileError(error, path));
		}
	}

	async close(context: Context): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#buffered = "";
		await this.#handle.close(context.abortSignal);
	}
}

/**
 * An `ExecutionEnv` on another machine, reached through a pi-env daemon. Results match `NodeExecutionEnv` running on
 * that machine: the daemon performs the system calls, and this class applies Node's path, error, and result rules.
 */
export class RemoteExecutionEnv implements ExecutionEnv {
	readonly os: string;
	readonly arch: string;
	readonly id: string;
	cwd: string;
	readonly connection: Connection;
	readonly #watchOptions: RemoteWatchOptions;
	readonly #commands: DaemonCommands;

	/** The target from a daemon's `hello`, using Node's names rather than Rust's. */
	static target(info: Pick<RemoteInfo, "os" | "arch">): Pick<ExecutionEnv, "os" | "arch"> {
		const { platform, arch } = nodePlatform(info);
		return { os: platform, arch };
	}

	constructor(options: RemoteExecutionEnvOptions) {
		this.os = options.os;
		this.arch = options.arch;
		this.id = options.id;
		this.cwd = options.cwd;
		this.connection = options.connection;
		this.#commands = new DaemonCommands(options.connection, options);
		this.#watchOptions = options.watch ?? {};
	}

	/**
	 * Node's `resolvePath` on the remote system, with its home directory and working directories. It connects first;
	 * aborting `signal` stops waiting for that.
	 */
	async #resolve(path: string, signal: AbortSignal | undefined): Promise<string> {
		const info = await this.connection.info(signal);
		const windows = nodePlatform(info).platform === "win32";
		const paths = windows ? win32 : posix;
		let normalized = path;
		if (normalized === "~") {
			normalized = info.home;
		} else if (normalized.startsWith("~/") || (windows && normalized.startsWith("~\\"))) {
			normalized = paths.join(info.home, normalized.slice(2));
		} else if (normalized.startsWith("file://")) {
			try {
				normalized = fileURLToPath(normalized, { windows });
			} catch {
				// Keep malformed URLs as ordinary paths, as Node does.
			}
		}
		if (paths.isAbsolute(normalized)) return paths.resolve(normalized);
		if (windows) {
			// A drive-relative path on another drive: Node on Windows resolves it against that drive's working directory
			// (`=D:`), else its own working directory if on that drive, else the drive's root.
			const drive = /^([a-zA-Z]:)(?![\\/])/.exec(normalized)?.[1];
			if (drive !== undefined && drive.toLowerCase() !== this.cwd.slice(0, 2).toLowerCase()) {
				let base = info.driveCwds[drive.toUpperCase()] ?? info.cwd;
				if (base.slice(0, 2).toLowerCase() !== drive.toLowerCase() && base[2] === "\\") base = `${drive}\\`;
				return win32.resolve(base, normalized);
			}
		}
		return paths.resolve(this.cwd, normalized);
	}

	async #fileOp<T>(
		path: string,
		context: Context,
		run: (resolved: string) => Promise<T>,
		check: "before" | "both" = "before",
	): Promise<Result<T, FileError>> {
		let resolved: string;
		try {
			resolved = await this.#resolve(path, context.abortSignal);
		} catch (error) {
			return err(toFileError(error, path));
		}
		const aborted = abortResult<T>(context.abortSignal, resolved);
		if (aborted) return aborted;
		try {
			const value = await run(resolved);
			if (check === "both") {
				const after = abortResult<T>(context.abortSignal, resolved);
				if (after) return after;
			}
			return ok(value);
		} catch (error) {
			return err(toFileError(error, resolved));
		}
	}

	async #open(resolved: string, json: Json, signal: AbortSignal | undefined): Promise<{ handle: Handle; json: Json }> {
		const reply = await this.connection.request("open", { path: resolved, ...json }, { signal });
		return { handle: new Handle(this, reply.json.handle as number, reply.session, resolved), json: reply.json };
	}

	async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
		try {
			return ok(await this.#resolve(path, context.abortSignal));
		} catch (error) {
			return err(toFileError(error, path));
		}
	}

	async joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
		try {
			return ok((await remotePath(this.connection, context.abortSignal)).join(...parts));
		} catch (error) {
			return err(toFileError(error));
		}
	}

	/** Node's `readFile`, with or without UTF-8 decoding, over a file opened like `open(path, "r")`. */
	async #readFile(path: string, encoding: boolean, context: Context): Promise<Result<Uint8Array | string, FileError>> {
		const signal = context.abortSignal;
		const read = async (resolved: string) => {
			const { handle, json } = await this.#open(resolved, { mode: "read" }, signal);
			const aborted = () => signal?.aborted === true;
			const abort = () => new FileError("aborted", "The operation was aborted", resolved);
			try {
				if (json.statError !== undefined) throw new RemoteError(json.statError as Json);
				if (aborted()) throw abort();
				const stat = json.stat as RemoteFileInfo;
				const size = stat.kind === "file" ? stat.size : 0;
				if (size > READ_FILE_MAX) {
					throw new FileError("unknown", `File size (${size}) is greater than 2 GiB`, resolved);
				}
				if (size === 0) {
					// Unknown size: sequential reads until the end, as for FIFOs and devices.
					const decoder = new StringDecoder("utf8");
					const chunks: Uint8Array[] = [];
					let total = 0;
					let text = "";
					while (true) {
						if (aborted()) throw abort();
						const bytes = await handle.pread(undefined, READ_FILE_UNKNOWN_CHUNK, signal);
						if (bytes.length === 0) break;
						total += bytes.length;
						if (encoding) text += decoder.write(bytes);
						else chunks.push(bytes);
					}
					if (!encoding) return Buffer.concat(chunks, total);
					return total === 0 ? "" : text + decoder.end();
				}
				if (!encoding) {
					// A single read of the whole size, or reads of 512 KiB until the size or the end of the file.
					if (size <= READ_FILE_CHUNK) {
						const bytes = await handle.pread(0, size, signal);
						return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
					}
					const read = await readRange(
						(at, length) => handle.pread(at, length, signal),
						0,
						size,
						READ_FILE_CHUNK,
						aborted,
					);
					if (read === undefined) throw abort();
					return Buffer.concat(read.chunks, read.total);
				}
				// Decoding: reads of min(size, 512 KiB) until the size, a short read, or the end of the file.
				const length = Math.min(size, READ_FILE_CHUNK);
				const decoder = new StringDecoder("utf8");
				let text = "";
				let total = 0;
				let first = true;
				const inFlight: Promise<Uint8Array>[] = [];
				let next = 0;
				while (true) {
					// Only read beyond the known size if a consumed full chunk shows that the file grew.
					while (inFlight.length < READ_DEPTH && (next < size || inFlight.length === 0)) {
						const bytes = handle.pread(next, length, signal);
						bytes.catch(() => {});
						inFlight.push(bytes);
						next += length;
					}
					const bytes = await inFlight.shift()!;
					if (aborted()) throw abort();
					total += bytes.length;
					if (bytes.length === 0 || total === size || bytes.length !== length) {
						return first
							? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8")
							: text + decoder.end(bytes);
					}
					text += decoder.write(bytes);
					first = false;
				}
			} finally {
				await handle.close(signal);
			}
		};
		return this.#fileOp(path, context, read, "both");
	}

	async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
		return (await this.#readFile(path, true, context)) as Result<string, FileError>;
	}

	async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
		return (await this.#readFile(path, false, context)) as Result<Uint8Array, FileError>;
	}

	async openBinaryReader(
		path: string,
		options: { noFollow?: boolean } | undefined,
		context: Context,
	): Promise<Result<BinaryReader, FileError>> {
		const opened = await this.#fileOp(path, context, async (resolved) => {
			return (await this.#open(resolved, { noFollow: options?.noFollow === true }, context.abortSignal)).handle;
		});
		if (!opened.ok) return opened;
		const aborted = abortResult<BinaryReader>(context.abortSignal, opened.value.path);
		if (aborted) {
			await opened.value.close(context.abortSignal);
			return aborted;
		}
		return ok(new RemoteBinaryReader(opened.value));
	}

	async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
		const opened = await this.#fileOp(path, context, async (resolved) => {
			return (await this.#open(resolved, { mode: "read" }, context.abortSignal)).handle;
		});
		if (!opened.ok) return opened;
		const aborted = abortResult<TextLineReader>(context.abortSignal, opened.value.path);
		if (aborted) {
			await opened.value.close(context.abortSignal);
			return aborted;
		}
		return ok(new RemoteTextLineReader(opened.value));
	}

	async readTextLines(
		path: string,
		options: { maxLines?: number } | undefined,
		context: Context,
	): Promise<Result<string[], FileError>> {
		if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
		const opened = await this.openTextLineReader(path, context);
		if (!opened.ok) return opened;
		const lines: string[] = [];
		try {
			while (options?.maxLines === undefined || lines.length < options.maxLines) {
				const line = await opened.value.readLine(context);
				if (!line.ok) return line;
				if (line.value === undefined) break;
				lines.push(line.value.text);
			}
			return ok(lines);
		} finally {
			await opened.value.close(context);
		}
	}

	/**
	 * Staged writes can abort between chunks. Once sent, direct writes and a staged `commit` wait for the daemon's
	 * result: returning early would race an overwrite, tear an appended record, or report cancellation before a commit
	 * that still publishes. Content of
	 * one chunk goes in one request, which the daemon writes only once it has all of it. Larger content of `writeFile`
	 * is staged (feature `stagedWrite`): the daemon keeps the chunks and writes the file at `commit`, so a connection
	 * lost or a write aborted midway leaves the file as it was. Otherwise, and for `appendFile`, the first request
	 * creates parents, opens, and writes the first chunk; later chunks go to the same open file.
	 */
	async #write(path: string, content: string | Uint8Array, append: boolean, context: Context) {
		const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
		return this.#fileOp(
			path,
			context,
			async (resolved) => {
				if (bytes.length <= WRITE_CHUNK) {
					await this.connection.request("write", { path: resolved, append }, { payload: bytes });
					return;
				}
				const stage =
					!append &&
					((await this.connection.info(context.abortSignal)).features?.includes("stagedWrite") ?? false);
				if (context.abortSignal?.aborted) throw new FileError("aborted", "The operation was aborted", resolved);
				const signal = stage ? context.abortSignal : undefined;
				const reply = await this.connection.request(
					"write",
					stage ? { path: resolved, stage, size: bytes.length } : { path: resolved, append, keep: true },
					{ payload: bytes.subarray(0, WRITE_CHUNK), signal },
				);
				const handle = new Handle(this, reply.json.handle as number, reply.session, resolved);
				const inFlight: Promise<unknown>[] = [];
				let committed = false;
				try {
					for (let offset = WRITE_CHUNK; offset < bytes.length; offset += WRITE_CHUNK) {
						if (signal?.aborted) {
							// A chunk that failed before this check fails the write, as it would have in sequence.
							const failed = (await Promise.allSettled(inFlight)).find((result) => result.status === "rejected");
							if (failed !== undefined) throw failed.reason;
							throw new FileError("aborted", "The operation was aborted", resolved);
						}
						const payload = bytes.subarray(offset, offset + WRITE_CHUNK);
						// Staged chunks carry their offset, so the daemon may place them in any order.
						const written = stage
							? handle.request("stageChunk", { offset }, { payload, signal })
							: handle.request("writeChunk", {}, { payload });
						written.catch(() => {});
						inFlight.push(written);
						if (inFlight.length >= WRITE_DEPTH) await inFlight.shift();
					}
					// The first failure. Unstaged, the daemon refuses later chunks, so the file has no gaps; staged, the
					// write ends before `commit` and the file stays as it was.
					for (const written of inFlight) await written;
					if (stage) {
						if (signal?.aborted) throw new FileError("aborted", "The operation was aborted", resolved);
						// The daemon drops the handle at `commit`, also when the write fails.
						committed = true;
						// Once sent, the commit publishes whether or not the caller aborted; wait for its result.
						await handle.request("commit", {});
					}
				} finally {
					await Promise.allSettled(inFlight);
					if (!committed) await handle.close(context.abortSignal);
				}
			},
			append ? "both" : "before",
		);
	}

	writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.#write(path, content, false, context);
	}

	appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.#write(path, content, true, context);
	}

	async truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
		return this.#fileOp(
			path,
			context,
			async (resolved) => {
				if (!Number.isSafeInteger(size) || size < 0) {
					throw new FileError("invalid", "File size must be a non-negative safe integer", resolved);
				}
				await this.connection.request("truncate", { path: resolved, size });
			},
			"both",
		);
	}

	flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
		return this.#fileOp(
			path,
			context,
			async (resolved) => {
				await this.connection.request("fsync", { path: resolved });
			},
			"both",
		);
	}

	/** Through the daemon; `not_supported` with a daemon released before `flushDir`. */
	flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
		return this.#fileOp(
			path,
			context,
			async (resolved) => {
				// Inside `#fileOp`: an abort or a failed connection while asking is a `FileError` too.
				if (!(await this.connection.info(context.abortSignal)).features?.includes("fsyncdir")) {
					throw new FileError(
						"not_supported",
						"The pi-env daemon does not flush directories; update it",
						resolved,
					);
				}
				await this.connection.request("fsyncdir", { path: resolved });
			},
			"both",
		);
	}

	async renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
		let source: string;
		let destination: string;
		try {
			source = await this.#resolve(sourcePath, context.abortSignal);
			destination = await this.#resolve(destinationPath, context.abortSignal);
		} catch (error) {
			return err(toFileError(error, sourcePath));
		}
		const aborted = abortResult<void>(context.abortSignal, destination);
		if (aborted) return aborted;
		try {
			await this.connection.request("rename", { path: source, to: destination });
			return ok(undefined);
		} catch (error) {
			return err(toFileError(error, source));
		}
	}

	async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
		const result = await this.#fileOp(path, context, async (resolved) => {
			const { json } = await this.connection.request("lstat", { path: resolved }, { signal: context.abortSignal });
			return toInfo(
				resolved,
				json as unknown as RemoteFileInfo,
				await remotePath(this.connection, context.abortSignal),
			);
		});
		return result.ok ? result.value : result;
	}

	listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
		return this.#fileOp(path, context, async (resolved) => {
			const { handle } = await this.#openDir(resolved, context.abortSignal);
			const entries: RemoteDirEntry[] = [];
			try {
				for (let done = false; !done; ) {
					if (context.abortSignal?.aborted) throw new FileError("aborted", "aborted", resolved);
					const { json } = await handle.request("readdir", { max: 1000 }, { signal: context.abortSignal });
					entries.push(...(json.entries as RemoteDirEntry[]));
					done = json.done === true;
				}
			} finally {
				await handle.close(context.abortSignal);
			}
			// Like `NodeExecutionEnv.listDir`, leave out entries removed between enumeration and lstat; any other entry error
			// fails the listing. libuv sorts names by their bytes on POSIX; on Windows it keeps the file system's order, which
			// the daemon reports.
			const paths = await remotePath(this.connection, context.abortSignal);
			const ordered = paths === posix ? sortPosixEntries(entries) : entries;
			const prefix = resolved === "/" ? "/" : `${resolved}/`;
			const infos: FileInfo[] = [];
			for (const entry of ordered) {
				if (context.abortSignal?.aborted) throw new FileError("aborted", "aborted", resolved);
				const { name } = entry;
				const child = paths === posix && name !== "" && name !== "." && name !== ".." && !name.includes("/");
				const entryPath = child ? prefix + name : paths.resolve(resolved, name);
				if (entry.error !== undefined) {
					if (entry.error.code === "ENOENT") continue;
					throw toFileError(new RemoteError(entry.error), entryPath);
				}
				const info = toInfo(entryPath, entry.info!, paths, child ? name : undefined);
				if (info.ok) infos.push(info.value);
			}
			return infos;
		});
	}

	/** Through the daemon; `not_supported` with a daemon released before `listFiles`. */
	async listFiles(
		path: string,
		options: ListFilesOptions | undefined,
		context: Context,
	): Promise<Result<FileListing, FileError>> {
		let resolved: string;
		try {
			resolved = await this.#resolve(path, context.abortSignal);
		} catch (error) {
			return err(toFileError(error, path));
		}
		return listFilesOver(this.connection, resolved, options, context);
	}

	/** Through the daemon; `not_supported` with a daemon released before `searchOpen`. */
	async openFileSearch(
		path: string,
		options: FileSearchOptions | undefined,
		context: Context,
	): Promise<Result<FileSearch, FileError>> {
		let resolved: string;
		try {
			resolved = await this.#resolve(path, context.abortSignal);
		} catch (error) {
			return err(toFileError(error, path));
		}
		return openFileSearchOver(this.connection, resolved, options, context);
	}

	async #openDir(resolved: string, signal: AbortSignal | undefined): Promise<{ handle: Handle }> {
		const reply = await this.connection.request("opendir", { path: resolved }, { signal });
		return { handle: new Handle(this, reply.json.handle as number, reply.session, resolved) };
	}

	async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
		const opened = await this.#fileOp(
			path,
			context,
			async (resolved) => (await this.#openDir(resolved, context.abortSignal)).handle,
		);
		if (!opened.ok) return opened;
		const aborted = abortResult<DirReader>(context.abortSignal, opened.value.path);
		if (aborted) {
			await opened.value.close(context.abortSignal);
			return aborted;
		}
		return ok(new RemoteDirReader(opened.value));
	}

	canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
		return this.#fileOp(path, context, async (resolved) => {
			const { json } = await this.connection.request(
				"realpath",
				{ path: resolved },
				{ signal: context.abortSignal },
			);
			return json.path as string;
		});
	}

	async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
		const result = await this.fileInfo(path, context);
		if (result.ok) return ok(true);
		if (result.error.code === "not_found") return ok(false);
		return err(result.error);
	}

	createDir(
		path: string,
		options: { recursive?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.#fileOp(path, context, async (resolved) => {
			await this.connection.request("mkdir", { path: resolved, recursive: options?.recursive ?? true });
		});
	}

	remove(
		path: string,
		options: { recursive?: boolean; force?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.#fileOp(path, context, async (resolved) => {
			await this.connection.request("rm", {
				path: resolved,
				recursive: options?.recursive ?? false,
				force: options?.force ?? false,
			});
		});
	}

	async #createTempDir(
		prefix: string | undefined,
		context: Context,
	): Promise<Result<{ path: string; paths: PlatformPath }, FileError>> {
		const aborted = abortResult<{ path: string; paths: PlatformPath }>(context.abortSignal);
		if (aborted) return aborted;
		try {
			const info = await this.connection.info(context.abortSignal);
			const paths = nodePlatform(info).platform === "win32" ? win32 : posix;
			const { json } = await this.connection.request("mkdtemp", { path: paths.join(info.tmpdir, prefix ?? "tmp-") });
			return ok({ path: json.path as string, paths });
		} catch (error) {
			return err(toFileError(error));
		}
	}

	async createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
		const created = await this.#createTempDir(prefix, context);
		return created.ok ? ok(created.value.path) : created;
	}

	async createTempFile(
		options: { prefix?: string; suffix?: string } | undefined,
		context: Context,
	): Promise<Result<string, FileError>> {
		const dir = await this.#createTempDir("tmp-", context);
		if (!dir.ok) return dir;
		const filePath = dir.value.paths.join(
			dir.value.path,
			`${options?.prefix ?? ""}${randomUUID()}${options?.suffix ?? ""}`,
		);
		try {
			// Node's `writeFile(filePath, "")`, which does not create parents.
			await this.connection.request(
				"write",
				{ path: filePath, append: false, parents: false },
				{ payload: new Uint8Array(0) },
			);
			return ok(filePath);
		} catch (error) {
			return err(toFileError(error, filePath));
		}
	}

	async watch(
		targets: readonly WatchTarget[],
		onChange: (change: FileChange) => void,
		context: Context,
	): Promise<Result<FileWatcher, FileError>> {
		const aborted = abortResult<FileWatcher>(context.abortSignal);
		if (aborted) return aborted;
		try {
			const resolved = await Promise.all(
				targets.map(async (target) => ({ ...target, path: await this.#resolve(target.path, context.abortSignal) })),
			);
			const afterResolve = abortResult<FileWatcher>(context.abortSignal);
			if (afterResolve) return afterResolve;
			const watcher = await RemoteWatcher.open(this.connection, resolved, onChange, this.#watchOptions);
			const afterOpen = abortResult<FileWatcher>(context.abortSignal);
			if (afterOpen) {
				await watcher.stop(context);
				return afterOpen;
			}
			return ok(watcher);
		} catch (error) {
			return err(toFileError(error));
		}
	}

	async exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		const cwd = options?.cwd;
		return this.#commands.exec(
			command,
			options,
			async (signal) => (cwd ? this.#resolve(cwd, signal) : this.cwd),
			context,
		);
	}

	async cleanup(_context: Context): Promise<void> {
		this.#commands.cleanup();
	}
}

export type { RemoteInfo };
