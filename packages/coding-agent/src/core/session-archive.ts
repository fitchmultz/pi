import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { resolvePath } from "../utils/paths.ts";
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
		return "zstd";
	}
	if (filePath) {
		return parseExportTarget(filePath).compression;
	}
	return "none";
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

/**
 * Parse a `.jsonl`, `.json`, `.jsonl.gz`, `.jsonl.zst`, `.json.gz`, or `.json.zst` session file
 * into validated `FileEntry[]` records (session header followed by entries).
 */
export function parseExportedSessionFile(filePath: string): FileEntry[] {
	const resolvedPath = resolvePath(filePath);
	const raw = readFileSync(resolvedPath);
	const text = decompressExportBytes(raw, resolvedPath).toString("utf8");
	const trimmed = text.trim();
	if (!trimmed) return [];

	// Check single-object JSON session export (`{ header, entries, leafId? }`) when the file
	// parses as one JSON document whose root is not a JSONL header line.
	const isJsonPath = parseExportTarget(resolvedPath).format === "json";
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

	const entries: FileEntry[] = [];
	for (const line of text.split("\n")) {
		const lineTrimmed = line.trim();
		if (!lineTrimmed) continue;
		try {
			entries.push(JSON.parse(lineTrimmed) as FileEntry);
		} catch {
			// Skip malformed lines to match loadEntriesFromFile().
		}
	}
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
