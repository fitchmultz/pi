import { constants as bufferConstants } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	createReadStream,
	createWriteStream,
	existsSync,
	linkSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { chmod, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable, type Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	createGunzip,
	createGzip,
	createZstdCompress,
	createZstdDecompress,
	gunzipSync,
	gzipSync,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import { resolvePath } from "../utils/paths.ts";
import { isJournalRecord, JournalEntryDecoder, parseSessionEntries } from "./journal-entries.ts";
import type { FileEntry, SessionHeader } from "./session-manager.ts";

export type ExportFormat = "html" | "json" | "jsonl";
export type ExportCompression = "none" | "gzip" | "zstd";

export interface ExportTarget {
	format: ExportFormat;
	compression: ExportCompression;
	/** Path with any recognized `.gz`/`.zst` and `.html`/`.json`/`.jsonl` suffixes removed (original case preserved). */
	basePath: string;
}

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

/** Exact V8 single-string length limit exposed by Node's `node:buffer` constants. */
export const MAX_V8_STRING_LENGTH = bufferConstants.MAX_STRING_LENGTH;

/** Exact base64 output byte length for `byteLength` input bytes without allocating a base64 string. */
export function base64EncodedByteLength(byteLength: number): number {
	return Math.ceil(byteLength / 3) * 4;
}

/** Detect target export format, outer compression, and stripped base path from a file path. */
export function parseExportTarget(filePath?: string): ExportTarget {
	if (filePath === undefined || filePath === "") {
		return { format: "html", compression: "none", basePath: "" };
	}
	const lower = filePath.toLowerCase();
	let compression: ExportCompression = "none";
	let inner = filePath;
	if (lower.endsWith(".gz")) {
		compression = "gzip";
		inner = filePath.slice(0, -3);
	} else if (lower.endsWith(".zst")) {
		compression = "zstd";
		inner = filePath.slice(0, -4);
	}

	const innerLower = inner.toLowerCase();
	if (innerLower.endsWith(".jsonl")) {
		return { format: "jsonl", compression, basePath: inner.slice(0, -6) };
	}
	if (innerLower.endsWith(".json")) {
		return { format: "json", compression, basePath: inner.slice(0, -5) };
	}
	if (innerLower.endsWith(".html")) {
		return { format: "html", compression, basePath: inner.slice(0, -5) };
	}
	return { format: "html", compression, basePath: inner };
}

function createExportCompressor(compression: ExportCompression): Transform | undefined {
	switch (compression) {
		case "none":
			return undefined;
		case "gzip":
			return createGzip();
		case "zstd":
			return createZstdCompress();
	}
}

function createExportDecompressor(compression: ExportCompression): Transform | undefined {
	switch (compression) {
		case "none":
			return undefined;
		case "gzip":
			return createGunzip();
		case "zstd":
			return createZstdDecompress();
	}
}

function detectCompressionFromBytesOrPath(bytes: Buffer, filePath?: string): ExportCompression {
	if (bytes.length >= 2 && bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1) {
		return "gzip";
	}
	if (
		bytes.length >= 4 &&
		bytes[0] === ZSTD_MAGIC[0] &&
		bytes[1] === ZSTD_MAGIC[1] &&
		bytes[2] === ZSTD_MAGIC[2] &&
		bytes[3] === ZSTD_MAGIC[3]
	) {
		return "zstd";
	}
	return parseExportTarget(filePath).compression;
}

function detectFileCompression(filePath: string): ExportCompression {
	if (existsSync(filePath)) {
		const fd = openSync(filePath, "r");
		try {
			const head = Buffer.alloc(4);
			const bytesRead = readSync(fd, head, 0, 4, 0);
			const fromMagic = detectCompressionFromBytesOrPath(head.subarray(0, bytesRead));
			if (fromMagic !== "none") {
				return fromMagic;
			}
		} finally {
			closeSync(fd);
		}
	}
	return parseExportTarget(filePath).compression;
}

/** Compress export bytes with Node's native `zlib` when `.gz` or `.zst` was requested. */
export function compressExportBytes(bytes: Buffer | Uint8Array, compression: ExportCompression): Buffer {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	switch (compression) {
		case "none":
			return buf;
		case "gzip":
			return gzipSync(buf);
		case "zstd":
			return zstdCompressSync(buf);
	}
}

/** Decompress gzip or zstd bytes detected by magic header or filename suffix. */
export function decompressExportBytes(bytes: Buffer, filePath?: string): Buffer {
	switch (detectCompressionFromBytesOrPath(bytes, filePath)) {
		case "none":
			return bytes;
		case "gzip":
			return gunzipSync(bytes);
		case "zstd":
			return zstdDecompressSync(bytes);
	}
}

/** True when a session file needs decompression or JSON-to-JSONL normalization on read/import. */
export function isCompressedOrJsonSessionFile(filePath: string): boolean {
	const target = parseExportTarget(filePath);
	if (target.compression !== "none" || target.format === "json") {
		return true;
	}
	return detectFileCompression(filePath) !== "none";
}

/** Yield JSONL lines one record at a time without concatenating the whole session into one string. */
export function* generateJsonlChunks(items: readonly object[]): Generator<string> {
	for (const item of items) {
		yield `${JSON.stringify(item)}\n`;
	}
}

/**
 * Yield `{ header, entries, leafId }` as a single JSON object with trailing newline.
 * Rejects exports that would exceed V8's single-string `JSON.parse` ceiling so `.json` files
 * stay parseable by standard JSON readers (directing oversized sessions to `.jsonl` / `.html`).
 */
export function* generateJsonSessionChunks(payload: {
	header: SessionHeader | null;
	entries: readonly object[];
	leafId: string | null;
}): Generator<string> {
	let totalChars = 0;
	const emit = (chunk: string): string => {
		totalChars += chunk.length;
		if (totalChars > MAX_V8_STRING_LENGTH) {
			throw new Error(
				`Session exceeds single-string JSON limit (${MAX_V8_STRING_LENGTH} chars); export as .jsonl, .jsonl.gz, .jsonl.zst, or .html instead.`,
			);
		}
		return chunk;
	};
	yield emit(`{"header":${JSON.stringify(payload.header)},"entries":[`);
	for (let i = 0; i < payload.entries.length; i++) {
		if (i > 0) {
			yield emit(",");
		}
		yield emit(JSON.stringify(payload.entries[i]));
	}
	yield emit(`],"leafId":${JSON.stringify(payload.leafId)}}\n`);
}

/** Amortize async compressor writes without splitting records or joining an oversized JSONL line. */
export function* batchJsonChunks(chunks: Iterable<string>): Generator<string> {
	const batchChars = 128 * 1024;
	let batch = "";
	for (const chunk of chunks) {
		if (batch !== "" && batch.length + chunk.length > batchChars) {
			yield batch;
			batch = "";
		}
		if (chunk.length >= batchChars) {
			yield chunk;
		} else {
			batch += chunk;
		}
	}
	if (batch !== "") {
		yield batch;
	}
}

/** Serialize an array of records as newline-delimited UTF-8 JSONL bytes without building one giant JS string. */
export function encodeJsonlBytes(items: readonly object[]): Buffer<ArrayBuffer> {
	const chunks: Buffer[] = [];
	for (const line of generateJsonlChunks(items)) {
		chunks.push(Buffer.from(line, "utf8"));
	}
	return Buffer.concat(chunks);
}

/** Write JSONL records synchronously line-by-line (or compressed) without exceeding MAX_STRING_LENGTH. */
export function writeJsonlEntriesSync(
	outputPath: string,
	items: readonly object[],
	compression: ExportCompression,
	sourcePath?: string,
): void {
	validateExportDestination(sourcePath, outputPath, "JSONL");
	if (compression === "none") {
		const fd = openSync(outputPath, "w");
		try {
			// writeFileSync(fd, ...) loops internally on short writes (unlike raw writeSync).
			for (const line of generateJsonlChunks(items)) {
				writeFileSync(fd, line, "utf8");
			}
		} finally {
			closeSync(fd);
		}
		return;
	}
	writeFileSync(outputPath, compressExportBytes(encodeJsonlBytes(items), compression));
}

function destinationEntry(outputPath: string): Stats | undefined {
	const entry = lstatSync(outputPath, { throwIfNoEntry: false });
	if (entry?.isSymbolicLink() === true) {
		throw new Error(`Export destination is a symlink; name the intended file explicitly: ${outputPath}`);
	}
	if (entry && !entry.isFile()) {
		throw new Error(`Export destination is not a regular file: ${outputPath}`);
	}
	return entry;
}

/** Only regular files other than the source journal may be replaced. */
export function validateExportDestination(
	sourcePath: string | undefined,
	outputPath: string,
	label: string,
): Stats | undefined {
	const entry = destinationEntry(outputPath);
	if (sourcePath === undefined || sourcePath === "") {
		return entry;
	}
	const input = statSync(sourcePath, { throwIfNoEntry: false });
	if (
		resolvePath(sourcePath) === resolvePath(outputPath) ||
		(entry && input?.dev === entry.dev && input.ino === entry.ino)
	) {
		throw new Error(`Cannot export ${label} over the session journal`);
	}
	return entry;
}

function checkOutputDirectory(outputPath: string, parent: string): void {
	let currentParent: string;
	try {
		currentParent = realpathSync.native(dirname(outputPath));
	} catch (error) {
		throw new Error(`Output directory changed or is unavailable; retry: ${outputPath}`, { cause: error });
	}
	if (currentParent !== parent) {
		throw new Error(`Output directory changed or is unavailable; retry: ${outputPath}`);
	}
}

async function removeStagedExport(tempPath: string): Promise<void> {
	try {
		await rm(tempPath, { force: true });
	} catch (cleanupError) {
		console.error(
			`Warning: Could not remove temporary export file ${tempPath}: ${
				cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
			}`,
		);
	}
}

function existingExportMode(
	sourcePath: string | undefined,
	destination: string,
	label: string,
	mode: number | undefined,
): number | undefined {
	const entry = validateExportDestination(sourcePath, destination, label);
	return process.platform !== "win32" && mode === undefined && entry ? entry.mode & 0o777 : undefined;
}

/**
 * Stream chunks through optional gzip/zstd compression to `outputPath`.
 * Stage output in a sibling file before publishing it. Exclusive creation uses a hard link
 * so an existing destination is never overwritten and a failed stream is never visible there.
 * Filesystems without hard links fail rather than publish a potentially partial import.
 */
export async function writeExportStream(
	outputPath: string,
	chunks: Iterable<string | Buffer> | AsyncIterable<string | Buffer>,
	compression: ExportCompression = "none",
	{
		flags,
		mode,
		sourcePath,
		label = "session",
	}: { flags?: string; mode?: number; sourcePath?: string; label?: string } = {},
): Promise<void> {
	const writeTo = async (targetPath: string, sinkOptions?: { flags?: string; mode?: number }): Promise<void> => {
		const source = Readable.from(chunks);
		const compressor = createExportCompressor(compression);
		const sink = createWriteStream(targetPath, sinkOptions);
		if (compressor) {
			await pipeline(source, compressor, sink);
		} else {
			await pipeline(source, sink);
		}
	};

	const exclusive = flags?.includes("x") ?? false;
	const parent = await realpath(dirname(outputPath));
	const destination = join(parent, basename(outputPath));
	const existingMode = exclusive ? undefined : existingExportMode(sourcePath, destination, label, mode);

	const tempPath = join(dirname(destination), `.pi-export-${process.pid}-${randomUUID()}.tmp`);
	try {
		await writeTo(tempPath, { flags: "wx", mode: mode ?? 0o600 });
		if (existingMode !== undefined) {
			await chmod(tempPath, existingMode);
		}
		checkOutputDirectory(outputPath, parent);
		if (exclusive) {
			linkSync(tempPath, destination);
		} else {
			validateExportDestination(sourcePath, destination, label);
			renameSync(tempPath, destination);
		}
	} finally {
		await removeStagedExport(tempPath);
	}
}

/** Count exact byte length of streamed export chunks after optional compression without retaining output in memory. */
export async function countExportStreamBytes(
	chunks: Iterable<string | Buffer> | AsyncIterable<string | Buffer>,
	compression: ExportCompression = "none",
): Promise<number> {
	let totalBytes = 0;
	const counter = new Writable({
		write(chunk: Buffer | string, encoding, callback) {
			totalBytes += typeof chunk === "string" ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
			callback();
		},
	});
	const source = Readable.from(chunks);
	const compressor = createExportCompressor(compression);
	if (compressor) {
		await pipeline(source, compressor, counter);
	} else {
		await pipeline(source, counter);
	}
	return totalBytes;
}

function isSessionHeader(value: unknown): value is SessionHeader {
	return isJournalRecord(value) && value.type === "session" && typeof value.id === "string";
}

function sessionRecords(entries: FileEntry[]): FileEntry[] {
	return isSessionHeader(entries[0]) ? entries : [];
}

/** A JSON export may also arrive as the sole record in a JSONL stream. */
function unpackJsonSession(value: unknown): FileEntry[] | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return;
	}
	if (!("header" in value) || !("entries" in value)) {
		return;
	}
	const { header, entries } = value;
	if (isSessionHeader(header) && Array.isArray(entries) && entries.every(isJournalRecord)) {
		return [header, ...entries];
	}
}

function parseJsonSessionText(text: string, resolvedPath: string, isJsonPath: boolean): FileEntry[] {
	const trimmed = text.trim();
	if (trimmed === "") {
		return [];
	}

	let jsonParseFailed = false;
	if (isJsonPath || (!trimmed.includes("\n") && trimmed.startsWith("{"))) {
		try {
			const session = unpackJsonSession(JSON.parse(trimmed));
			if (session) {
				return session;
			}
		} catch {
			jsonParseFailed = true;
		}
	}

	const entries = parseSessionEntries(text);
	if (entries.length === 0) {
		if (isJsonPath && jsonParseFailed) {
			throw new Error(`Invalid JSON session file: ${resolvedPath}`);
		}
		return [];
	}
	return sessionRecords(entries);
}

async function readJsonSession(input: Readable, resolvedPath: string): Promise<FileEntry[]> {
	const decoder = new TextDecoder("utf-8");
	const parts: string[] = [];
	let totalChars = 0;
	const pushText = (piece: string): void => {
		if (piece === "") {
			return;
		}
		totalChars += piece.length;
		if (totalChars > MAX_V8_STRING_LENGTH) {
			throw new Error(
				`JSON session file exceeds single-string limit (${MAX_V8_STRING_LENGTH} chars): ${resolvedPath}`,
			);
		}
		parts.push(piece);
	};
	for await (const chunk of input) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		pushText(decoder.decode(buf, { stream: true }));
	}
	pushText(decoder.decode());
	return parseJsonSessionText(parts.join(""), resolvedPath, true);
}

function parseJournalLine(line: string, decoder: JournalEntryDecoder): FileEntry | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		if (isJournalRecord(parsed)) {
			return decoder.hydrate(parsed);
		}
	} catch {
		// Skip malformed lines, matching parseSessionEntries.
	}
}

async function readJournalEntries(input: Readable): Promise<FileEntry[]> {
	const entries: FileEntry[] = [];
	const decoder = new JournalEntryDecoder();
	const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const rawLine of rl) {
			const line = rawLine.trim();
			if (line === "") {
				continue;
			}
			const entry = parseJournalLine(line, decoder);
			if (entry) {
				entries.push(entry);
			}
		}
	} finally {
		rl.close();
	}

	return entries;
}

/**
 * Stream-parse a `.jsonl`, `.json`, `.jsonl.gz`, `.jsonl.zst`, `.json.gz`, or `.json.zst` session file
 * into validated `FileEntry[]` records without loading multi-hundred-MiB or >2 GiB JSONL files into one string.
 */
export async function parseExportedSessionFileAsync(filePath: string): Promise<FileEntry[]> {
	const resolvedPath = resolvePath(filePath);
	const compression = detectFileCompression(resolvedPath);
	const isJsonPath = parseExportTarget(resolvedPath).format === "json";

	const rawStream = createReadStream(resolvedPath);
	const decompressor = createExportDecompressor(compression);
	const input = decompressor ? rawStream.compose<Readable>(decompressor) : rawStream;
	if (isJsonPath) {
		return readJsonSession(input, resolvedPath);
	}
	const entries = await readJournalEntries(input);
	if (entries.length === 1) {
		const session = unpackJsonSession(entries[0]);
		if (session) {
			return session;
		}
	}

	return sessionRecords(entries);
}

/**
 * Synchronously parse a `.jsonl`, `.json`, `.jsonl.gz`, `.jsonl.zst`, `.json.gz`, or `.json.zst` session file
 * into validated `FileEntry[]` records (session header followed by entries).
 */
export function parseExportedSessionFile(filePath: string): FileEntry[] {
	const resolvedPath = resolvePath(filePath);
	const raw = readFileSync(resolvedPath);
	const decompressed = decompressExportBytes(raw, resolvedPath);
	const isJsonPath = parseExportTarget(resolvedPath).format === "json";
	return parseJsonSessionText(decompressed.toString("utf8"), resolvedPath, isJsonPath);
}
