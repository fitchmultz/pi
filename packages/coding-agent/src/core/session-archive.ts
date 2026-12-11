import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeSync } from "node:fs";
import { gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { resolvePath } from "../utils/paths.ts";
import { parseSessionEntries } from "./journal-entries.ts";
import type { FileEntry, SessionEntry, SessionHeader } from "./session-manager.ts";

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

/** Keep individual fs read/write syscalls well below libuv's 2 GiB INT32_MAX limit. */
const IO_CHUNK_BYTES = 64 * 1024 * 1024;
/** Divisible by 3 so non-final base64 slices never emit mid-stream `=` padding (produces 128 MiB ASCII per slice). */
const BASE64_RAW_CHUNK_BYTES = 96 * 1024 * 1024;
/** Keep whole-buffer UTF-8 string decoding well below V8's ~512 Mi-char MAX_STRING_LENGTH. */
const DIRECT_UTF8_PARSE_MAX_BYTES = 128 * 1024 * 1024;

/** Read an arbitrarily large file (including >2 GiB archives) into a single Buffer. */
export function readBufferSync(filePath: string): Buffer<ArrayBuffer> {
	const size = statSync(filePath).size;
	if (size <= IO_CHUNK_BYTES) {
		return readFileSync(filePath);
	}
	const out = Buffer.allocUnsafe(size);
	const fd = openSync(filePath, "r");
	try {
		let offset = 0;
		while (offset < size) {
			const toRead = Math.min(IO_CHUNK_BYTES, size - offset);
			const bytesRead = readSync(fd, out, offset, toRead, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return offset === size ? out : out.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

/** Write an arbitrarily large byte buffer (including >2 GiB exports) without hitting libuv's 2 GiB writeSync cap. */
export function writeBufferSync(filePath: string, bytes: Uint8Array): void {
	const fd = openSync(filePath, "w");
	try {
		let offset = 0;
		while (offset < bytes.byteLength) {
			const toWrite = Math.min(IO_CHUNK_BYTES, bytes.byteLength - offset);
			const written = writeSync(fd, bytes, offset, toWrite);
			if (written <= 0) {
				throw new Error(`Short write while exporting ${filePath}`);
			}
			offset += written;
		}
	} finally {
		closeSync(fd);
	}
}

/** Exact base64 output byte length for `byteLength` input bytes without allocating a base64 string. */
export function base64EncodedByteLength(byteLength: number): number {
	return Math.ceil(byteLength / 3) * 4;
}

/** Encode an arbitrarily large byte buffer as ASCII base64 bytes without exceeding V8's max string length. */
export function encodeBase64Buffer(bytes: Uint8Array): Buffer {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buf.byteLength === 0) return Buffer.alloc(0);
	if (buf.byteLength <= BASE64_RAW_CHUNK_BYTES) {
		return Buffer.from(buf.toString("base64"), "ascii");
	}
	const chunks: Buffer[] = [];
	for (let offset = 0; offset < buf.byteLength; offset += BASE64_RAW_CHUNK_BYTES) {
		const slice = buf.subarray(offset, Math.min(buf.byteLength, offset + BASE64_RAW_CHUNK_BYTES));
		chunks.push(Buffer.from(slice.toString("base64"), "ascii"));
	}
	return Buffer.concat(chunks);
}

/** Serialize an array of records as newline-delimited UTF-8 JSONL without building one giant JS string. */
export function encodeJsonlBytes(items: readonly object[]): Buffer<ArrayBuffer> {
	const chunks: Buffer[] = [];
	for (const item of items) {
		chunks.push(Buffer.from(`${JSON.stringify(item)}\n`, "utf8"));
	}
	return Buffer.concat(chunks);
}

/**
 * Serialize `{ header, entries, leafId }` as UTF-8 JSON with trailing newline without exceeding
 * V8's max string length when entries contain hundreds of megabytes of inline image data.
 */
export function encodeJsonSessionBytes(payload: {
	header: SessionHeader | null;
	entries: readonly object[];
	leafId: string | null;
}): Buffer {
	const chunks: Buffer[] = [Buffer.from(`{"header":${JSON.stringify(payload.header)},"entries":[`, "utf8")];
	const comma = Buffer.from(",", "utf8");
	for (let i = 0; i < payload.entries.length; i++) {
		if (i > 0) chunks.push(comma);
		chunks.push(Buffer.from(JSON.stringify(payload.entries[i]), "utf8"));
	}
	chunks.push(Buffer.from(`],"leafId":${JSON.stringify(payload.leafId)}}\n`, "utf8"));
	return Buffer.concat(chunks);
}

/** Detect target export format, outer compression, and stripped base path from a file path. */
export function parseExportTarget(filePath?: string): ExportTarget {
	if (!filePath) return { format: "html", compression: "none", basePath: "" };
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
	if (innerLower.endsWith(".jsonl")) return { format: "jsonl", compression, basePath: inner.slice(0, -6) };
	if (innerLower.endsWith(".json")) return { format: "json", compression, basePath: inner.slice(0, -5) };
	if (innerLower.endsWith(".html")) return { format: "html", compression, basePath: inner.slice(0, -5) };
	return { format: "html", compression, basePath: inner };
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
		return zstdDecompressCheck(bytes);
	}
	if (filePath) {
		return parseExportTarget(filePath).compression;
	}
	return "none";
}

function zstdDecompressCheck(_bytes: Buffer): ExportCompression {
	return "zstd";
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
	if (existsSync(filePath)) {
		const fd = openSync(filePath, "r");
		try {
			const head = Buffer.alloc(4);
			const bytesRead = readSync(fd, head, 0, 4, 0);
			if (detectCompressionFromBytesOrPath(head.subarray(0, bytesRead)) !== "none") return true;
		} finally {
			closeSync(fd);
		}
	}
	return false;
}

function isAsciiWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function skipAsciiWhitespace(buf: Buffer, pos: number): number {
	let i = pos;
	if (i === 0 && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
		i = 3;
	}
	while (i < buf.length && isAsciiWhitespace(buf[i]!)) i++;
	return i;
}

function scanJsonValueEnd(buf: Buffer, start: number): number {
	const first = buf[start];
	if (first === undefined) throw new SyntaxError("Unexpected end of JSON input");
	if (first === 0x22) {
		let i = start + 1;
		while (i < buf.length) {
			const b = buf[i]!;
			if (b === 0x5c) {
				i += 2;
				continue;
			}
			if (b === 0x22) return i + 1;
			i++;
		}
		throw new SyntaxError("Unterminated JSON string");
	}
	if (first === 0x7b || first === 0x5b) {
		let depth = 1;
		let inString = false;
		let i = start + 1;
		while (i < buf.length) {
			const b = buf[i]!;
			if (inString) {
				if (b === 0x5c) {
					i += 2;
					continue;
				}
				if (b === 0x22) inString = false;
			} else if (b === 0x22) {
				inString = true;
			} else if (b === 0x7b || b === 0x5b) {
				depth++;
			} else if (b === 0x7d || b === 0x5d) {
				depth--;
				if (depth === 0) return i + 1;
			}
			i++;
		}
		throw new SyntaxError("Unterminated JSON container");
	}
	let i = start;
	while (i < buf.length) {
		const b = buf[i]!;
		if (isAsciiWhitespace(b) || b === 0x2c || b === 0x7d || b === 0x5d) break;
		i++;
	}
	return i;
}

/**
 * Parse a >128 MiB single-object JSON session export (`{ header, entries, leafId? }`) directly
 * from UTF-8 bytes one entry slice at a time so `toString("utf8")` never hits MAX_STRING_LENGTH.
 */
function parseLargeJsonSessionObject(buf: Buffer): FileEntry[] | null {
	let pos = skipAsciiWhitespace(buf, 0);
	if (buf[pos] !== 0x7b) throw new SyntaxError("Expected JSON object");
	pos = skipAsciiWhitespace(buf, pos + 1);

	let hasHeaderKey = false;
	let header: unknown;
	let entries: SessionEntry[] | undefined;

	if (buf[pos] !== 0x7d) {
		for (;;) {
			if (buf[pos] !== 0x22) throw new SyntaxError("Expected JSON object key");
			const keyEnd = scanJsonValueEnd(buf, pos);
			const key = JSON.parse(buf.subarray(pos, keyEnd).toString("utf8")) as string;
			pos = skipAsciiWhitespace(buf, keyEnd);
			if (buf[pos] !== 0x3a) throw new SyntaxError("Expected ':' after JSON key");
			pos = skipAsciiWhitespace(buf, pos + 1);

			if (key === "entries" && buf[pos] === 0x5b) {
				entries = [];
				pos = skipAsciiWhitespace(buf, pos + 1);
				if (buf[pos] !== 0x5d) {
					for (;;) {
						const elemEnd = scanJsonValueEnd(buf, pos);
						entries.push(JSON.parse(buf.subarray(pos, elemEnd).toString("utf8")) as SessionEntry);
						pos = skipAsciiWhitespace(buf, elemEnd);
						if (buf[pos] === 0x2c) {
							pos = skipAsciiWhitespace(buf, pos + 1);
							continue;
						}
						if (buf[pos] === 0x5d) break;
						throw new SyntaxError("Expected ',' or ']' in entries array");
					}
				}
				pos = skipAsciiWhitespace(buf, pos + 1);
			} else {
				const valEnd = scanJsonValueEnd(buf, pos);
				if (key === "header") {
					hasHeaderKey = true;
					header = JSON.parse(buf.subarray(pos, valEnd).toString("utf8"));
				}
				pos = skipAsciiWhitespace(buf, valEnd);
			}

			if (buf[pos] === 0x2c) {
				pos = skipAsciiWhitespace(buf, pos + 1);
				continue;
			}
			if (buf[pos] === 0x7d) break;
			throw new SyntaxError("Expected ',' or '}' in JSON object");
		}
	}

	const afterClose = skipAsciiWhitespace(buf, pos + 1);
	if (afterClose !== buf.length) {
		// Multiple top-level JSON lines (JSONL), not a single JSON document.
		throw new SyntaxError("Trailing content after root JSON object");
	}

	if (
		hasHeaderKey &&
		Array.isArray(entries) &&
		header &&
		typeof header === "object" &&
		(header as { type?: unknown }).type === "session" &&
		typeof (header as { id?: unknown }).id === "string"
	) {
		return [header as SessionHeader, ...entries];
	}
	return null;
}

function parseLargeJsonlSessionBuffer(buf: Buffer): FileEntry[] {
	const entries: FileEntry[] = [];
	let lineStart = 0;
	while (lineStart < buf.length) {
		const nl = buf.indexOf(0x0a, lineStart);
		const lineEnd = nl >= 0 ? nl : buf.length;
		if (lineEnd > lineStart) {
			const line = buf.subarray(lineStart, lineEnd).toString("utf8").trim();
			if (line) {
				try {
					entries.push(JSON.parse(line) as FileEntry);
				} catch {
					// Skip malformed line, matching parseSessionEntries
				}
			}
		}
		lineStart = nl >= 0 ? nl + 1 : buf.length;
	}
	const header = entries[0];
	if (header?.type !== "session" || typeof (header as { id?: unknown }).id !== "string") {
		return [];
	}
	return entries;
}

/**
 * Parse a `.jsonl`, `.json`, `.jsonl.gz`, `.jsonl.zst`, `.json.gz`, or `.json.zst` session file
 * into validated `FileEntry[]` records (session header followed by entries).
 */
export function parseExportedSessionFile(filePath: string): FileEntry[] {
	const resolvedPath = resolvePath(filePath);
	const raw = readBufferSync(resolvedPath);
	const decompressed = decompressExportBytes(raw, resolvedPath);
	const isJsonPath = parseExportTarget(resolvedPath).format === "json";

	if (decompressed.byteLength > DIRECT_UTF8_PARSE_MAX_BYTES) {
		const firstNonWs = skipAsciiWhitespace(decompressed, 0);
		if (firstNonWs >= decompressed.byteLength) return [];

		let jsonParseFailed = false;
		const firstNewline = decompressed.indexOf(0x0a, firstNonWs);
		const hasOnlyTrailingNewline =
			firstNewline < 0 || skipAsciiWhitespace(decompressed, firstNewline) === decompressed.byteLength;
		if (isJsonPath || (hasOnlyTrailingNewline && decompressed[firstNonWs] === 0x7b)) {
			try {
				const parsed = parseLargeJsonSessionObject(decompressed);
				if (parsed) return parsed;
			} catch {
				jsonParseFailed = true;
			}
		}

		const entries = parseLargeJsonlSessionBuffer(decompressed);
		if (entries.length === 0) {
			if (isJsonPath && jsonParseFailed) {
				throw new Error(`Invalid JSON session file: ${resolvedPath}`);
			}
			return [];
		}
		return entries;
	}

	const text = decompressed.toString("utf8");
	const trimmed = text.trim();
	if (!trimmed) return [];

	// Check single-object JSON session export (`{ header, entries, leafId? }`) when the file
	// parses as one JSON document whose root is not a JSONL header line.
	let jsonParseFailed = false;
	if (isJsonPath || (!trimmed.includes("\n") && trimmed.startsWith("{"))) {
		try {
			const parsed = JSON.parse(trimmed) as Record<string, unknown>;
			if (
				parsed &&
				typeof parsed === "object" &&
				"header" in parsed &&
				Array.isArray(parsed.entries) &&
				parsed.header &&
				typeof parsed.header === "object" &&
				(parsed.header as { type?: unknown }).type === "session" &&
				typeof (parsed.header as { id?: unknown }).id === "string"
			) {
				return [parsed.header as SessionHeader, ...(parsed.entries as SessionEntry[])];
			}
			if (parsed && typeof parsed === "object" && parsed.type === "session" && typeof parsed.id === "string") {
				return [parsed as unknown as SessionHeader];
			}
		} catch {
			// Fall through to line-by-line JSONL parsing so `.json`-named JSONL sessions remain readable.
			jsonParseFailed = true;
		}
	}

	const entries = parseSessionEntries(text);
	if (entries.length === 0) return [];
	const header = entries[0];
	if (header?.type !== "session" || typeof (header as { id?: unknown }).id !== "string") {
		if (isJsonPath && jsonParseFailed) {
			throw new Error(`Invalid JSON session file: ${resolvedPath}`);
		}
		return [];
	}
	return entries;
}
