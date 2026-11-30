import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs as parseUtilArgs } from "node:util";
import { gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { compressImageLosslessly } from "../utils/image-lossless.ts";
import { type ImageResizeOptions, resizeImage } from "../utils/image-resize.ts";
import { resolvePath } from "../utils/paths.ts";
import {
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
	type SessionManager,
} from "./session-manager.ts";
import { formatSize } from "./tools/truncate.ts";

export type ExportFormat = "html" | "json" | "jsonl";
export type ExportCompression = "none" | "gzip" | "zstd";

export interface ExportTarget {
	format: ExportFormat;
	compression: ExportCompression;
	/** Path with any recognized `.gz`/`.zst` and `.html`/`.json`/`.jsonl` suffixes removed (original case preserved). */
	basePath: string;
}

export interface ExportImageAsset {
	id: string;
	mimeType: string;
	data: string;
	/** Original base64 string reference (reused without decoding unless `--max-size` resizes it). */
	sourceData: string;
	sourceMimeType: string;
}

export interface OptimizedExportEntries {
	entries: SessionEntry[];
	assets: ExportImageAsset[];
	/** Update inline image blocks in `entries` from current `assets` values. */
	syncInlineBlocks: () => void;
	/** Replace inline image blocks in `entries` with `{ type: "image", imageRef, mimeType }`. */
	toRefEntries: () => SessionEntry[];
}

export interface StructuredExportOptions {
	maxSizeBytes?: number;
	createTrailingEntries?: TrailingEntries;
}

type TrailingEntries = (parentId: string | null, timestamp: string) => readonly object[];

interface ImageBlockSlot {
	block: ImageContent;
	assetIndex: number;
}

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

const EXPORT_SHRINK_TIERS: readonly ImageResizeOptions[] = [
	{ maxWidth: 2000, maxHeight: 2000, jpegQuality: 85, maxBytes: 1024 * 1024 },
	{ maxWidth: 1600, maxHeight: 1600, jpegQuality: 80, maxBytes: 512 * 1024 },
	{ maxWidth: 1280, maxHeight: 1280, jpegQuality: 75, maxBytes: 256 * 1024 },
	{ maxWidth: 1024, maxHeight: 1024, jpegQuality: 70, maxBytes: 128 * 1024 },
	{ maxWidth: 800, maxHeight: 800, jpegQuality: 60, maxBytes: 64 * 1024 },
	{ maxWidth: 512, maxHeight: 512, jpegQuality: 50, maxBytes: 24 * 1024 },
];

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

/** Parse a human-readable byte size string (e.g. `10MB`, `10MiB`, `500KB`, `1048576`). */
export function parseByteSize(input: string): number {
	const trimmed = input.trim();
	const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i);
	if (!match) {
		throw new Error(`Invalid --max-size value: "${input}" (expected e.g. 10MB, 5MiB, 500KB, or bytes)`);
	}
	const value = Number(match[1]);
	const unit = (match[2] ?? "b").toLowerCase();
	const multipliers: Record<string, number> = {
		b: 1,
		k: 1024,
		kib: 1024,
		kb: 1000,
		m: 1024 * 1024,
		mib: 1024 * 1024,
		mb: 1000 * 1000,
		g: 1024 * 1024 * 1024,
		gib: 1024 * 1024 * 1024,
		gb: 1000 * 1000 * 1000,
	};
	const bytes = Math.floor(value * multipliers[unit]!);
	if (!Number.isFinite(bytes) || bytes < 1) {
		throw new Error(`Invalid --max-size value: "${input}" (must be at least 1 byte)`);
	}
	return bytes;
}

/**
 * Parse `/export [path] [--max-size <size>]` arguments, supporting quoted paths and `--max-size=<size>`.
 */
export function parseExportCommandArgs(text: string): { outputPath?: string; maxSizeBytes?: number } {
	if (text === "/export") return {};
	if (!text.startsWith("/export ")) return {};
	const rest = text.slice("/export ".length).trim();
	if (!rest) return {};

	const tokens: string[] = [];
	let i = 0;
	while (i < rest.length) {
		while (i < rest.length && /\s/.test(rest[i]!)) i++;
		if (i >= rest.length) break;
		const ch = rest[i]!;
		if (ch === '"' || ch === "'") {
			const close = rest.indexOf(ch, i + 1);
			if (close < 0) {
				throw new Error("Unterminated quote in /export arguments");
			}
			tokens.push(rest.slice(i + 1, close));
			i = close + 1;
		} else {
			let end = i;
			while (end < rest.length && !/\s/.test(rest[end]!)) end++;
			tokens.push(rest.slice(i, end));
			i = end;
		}
	}

	const { values, positionals } = parseUtilArgs({
		args: tokens,
		strict: true,
		allowPositionals: true,
		options: {
			"max-size": { type: "string" },
		},
	});
	if (positionals.length > 1) {
		throw new Error(`Unexpected extra /export argument: ${positionals[1]}`);
	}
	const outputPath = positionals[0];
	const maxSizeBytes = values["max-size"] !== undefined ? parseByteSize(values["max-size"]) : undefined;
	return { outputPath, maxSizeBytes };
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

/** Throw if `outputPath` points to the same file on disk as `sourcePath`. */
export function assertNotSameFile(sourcePath: string | undefined, outputPath: string, label: string): void {
	if (!sourcePath || !existsSync(sourcePath)) return;
	const input = statSync(sourcePath);
	const output = statSync(outputPath, { throwIfNoEntry: false });
	if (
		resolve(sourcePath) === resolve(outputPath) ||
		(output && input.dev === output.dev && input.ino === output.ino)
	) {
		throw new Error(`Cannot export ${label} over the session journal`);
	}
}

function hashImageKey(mimeType: string, data: string): string {
	return createHash("sha256").update(mimeType).update("\0").update(data).digest("hex");
}

function hasImageBlock(content: unknown): content is Array<TextContent | ImageContent> {
	return Array.isArray(content) && content.some((part) => part && typeof part === "object" && part.type === "image");
}

function isContentBearingMessage(
	message: Extract<SessionEntry, { type: "message" }>["message"],
): message is Extract<typeof message, { role: "user" | "toolResult" | "custom" }> {
	return message.role === "user" || message.role === "toolResult" || message.role === "custom";
}

/**
 * Losslessly optimize legacy PNG images in a cloned entry array (without mutating inputs) and
 * deduplicate identical images by SHA-256 across the session.
 */
export async function optimizeEntriesImagesLossless(entries: readonly SessionEntry[]): Promise<OptimizedExportEntries> {
	const clonedEntries: SessionEntry[] = [];
	const slots: ImageBlockSlot[] = [];
	const preDedupByHash = new Map<string, number>();
	const rawAssets: Array<{ mimeType: string; data: string }> = [];

	const cloneContent = (content: Array<TextContent | ImageContent>): Array<TextContent | ImageContent> =>
		content.map((part) => {
			if (part.type !== "image") return part;
			const block: ImageContent = { ...part };
			const key = hashImageKey(block.mimeType, block.data);
			let index = preDedupByHash.get(key);
			if (index === undefined) {
				index = rawAssets.length;
				preDedupByHash.set(key, index);
				rawAssets.push({ mimeType: block.mimeType, data: block.data });
			}
			slots.push({ block, assetIndex: index });
			return block;
		});

	for (const entry of entries) {
		if (entry.type === "message" && isContentBearingMessage(entry.message) && hasImageBlock(entry.message.content)) {
			clonedEntries.push({
				...entry,
				message: {
					...entry.message,
					content: cloneContent(entry.message.content),
				} as typeof entry.message,
			});
		} else if (entry.type === "custom_message" && hasImageBlock(entry.content)) {
			clonedEntries.push({
				...entry,
				content: cloneContent(entry.content),
			});
		} else {
			clonedEntries.push(entry);
		}
	}

	// Run lossless PNG -> WebP compression once per unique image, then deduplicate again on final bytes.
	const assets: ExportImageAsset[] = [];
	const postDedupByHash = new Map<string, number>();
	const remapIndex = new Map<number, number>();

	for (let i = 0; i < rawAssets.length; i++) {
		const raw = rawAssets[i]!;
		let mimeType = raw.mimeType;
		let data = raw.data;
		if (mimeType === "image/png") {
			const compressed = await compressImageLosslessly(Buffer.from(raw.data, "base64"), mimeType);
			if (compressed.compressed) {
				mimeType = compressed.mimeType;
				data = Buffer.from(compressed.bytes).toString("base64");
			}
		}
		const finalKey = hashImageKey(mimeType, data);
		let finalIndex = postDedupByHash.get(finalKey);
		if (finalIndex === undefined) {
			finalIndex = assets.length;
			postDedupByHash.set(finalKey, finalIndex);
			assets.push({
				id: `i${finalIndex}`,
				mimeType,
				data,
				sourceData: raw.data,
				sourceMimeType: raw.mimeType,
			});
		}
		remapIndex.set(i, finalIndex);
	}

	for (const slot of slots) {
		slot.assetIndex = remapIndex.get(slot.assetIndex)!;
	}

	const syncInlineBlocks = (): void => {
		for (const slot of slots) {
			const asset = assets[slot.assetIndex]!;
			slot.block.data = asset.data;
			slot.block.mimeType = asset.mimeType;
		}
	};
	syncInlineBlocks();

	const toRefEntries = (): SessionEntry[] => {
		const blockToRef = new Map<ImageContent, { imageRef: string; mimeType: string }>();
		for (const slot of slots) {
			const asset = assets[slot.assetIndex]!;
			blockToRef.set(slot.block, { imageRef: asset.id, mimeType: asset.mimeType });
		}
		const mapContent = (content: Array<TextContent | ImageContent>) =>
			content.map((part) => {
				if (part.type !== "image") return part;
				const ref = blockToRef.get(part);
				return ref
					? ({ type: "image", imageRef: ref.imageRef, mimeType: ref.mimeType } as unknown as ImageContent)
					: part;
			});

		return clonedEntries.map((entry) => {
			if (
				entry.type === "message" &&
				isContentBearingMessage(entry.message) &&
				hasImageBlock(entry.message.content)
			) {
				return {
					...entry,
					message: {
						...entry.message,
						content: mapContent(entry.message.content),
					} as typeof entry.message,
				};
			}
			if (entry.type === "custom_message" && hasImageBlock(entry.content)) {
				return {
					...entry,
					content: mapContent(entry.content),
				};
			}
			return entry;
		});
	};

	return { entries: clonedEntries, assets, syncInlineBlocks, toRefEntries };
}

/**
 * Progressively shrink the largest unique images in `assets` from their clean originals until
 * `renderBytes().byteLength <= maxSizeBytes`. Only invoked when `--max-size` is explicitly set.
 */
export async function fitExportAssetsToMaxSize(
	assets: readonly ExportImageAsset[],
	maxSizeBytes: number,
	renderBytes: () => Buffer,
): Promise<Buffer> {
	let output = renderBytes();
	if (output.byteLength <= maxSizeBytes) return output;

	if (assets.length === 0) {
		throw new Error(
			`Cannot fit export within ${formatSize(maxSizeBytes)}: minimum size is ${formatSize(output.byteLength)} (no images to resize).`,
		);
	}

	// Fast-fail before running any image encoder if text/wrapper overhead alone already exceeds maxSizeBytes.
	const savedAssets = assets.map((asset) => ({ data: asset.data, mimeType: asset.mimeType }));
	for (const asset of assets) {
		asset.data = "";
	}
	const textOnlyBytes = renderBytes().byteLength;
	for (let i = 0; i < assets.length; i++) {
		assets[i]!.data = savedAssets[i]!.data;
		assets[i]!.mimeType = savedAssets[i]!.mimeType;
	}
	if (textOnlyBytes > maxSizeBytes) {
		throw new Error(
			`Cannot fit export within ${formatSize(maxSizeBytes)}: non-image content alone requires ${formatSize(textOnlyBytes)}.`,
		);
	}

	const imageBudgetBytes = maxSizeBytes - textOnlyBytes;
	const totalBase64Bytes = assets.reduce((sum, asset) => sum + asset.data.length, 0);
	// Measure actual output bytes per base64 character (~1.0 uncompressed, ~0.75 for .gz/.zst)
	// so both uncompressed and compressed exports convert output-byte caps to base64 targets accurately.
	const bytesPerBase64Char =
		totalBase64Bytes > 0 ? Math.max(0.1, (output.byteLength - textOnlyBytes) / totalBase64Bytes) : 1;
	const minTierBase64Bytes = EXPORT_SHRINK_TIERS[EXPORT_SHRINK_TIERS.length - 1]!.maxBytes ?? 24 * 1024;

	// Proportional gentle pass first so near-cap budgets preserve high resolution (up to 4096px / q90,
	// overriding resizeImage's 2000px / q80 ingest default) instead of immediately dropping to fixed
	// small tiers. A 0.95 headroom absorbs minor container/compression framing shifts after resize.
	const proportionalIndices = assets
		.map((asset, index) => ({ index, len: asset.data.length }))
		.sort((a, b) => b.len - a.len);
	const fairShareBase64Bytes = Math.floor((imageBudgetBytes / bytesPerBase64Char / assets.length) * 0.95);
	for (const { index } of proportionalIndices) {
		const asset = assets[index]!;
		const excessBytes = output.byteLength - maxSizeBytes;
		const singleTrimBase64Bytes = Math.floor((asset.data.length - excessBytes / bytesPerBase64Char) * 0.95);
		const targetBase64Bytes = Math.max(singleTrimBase64Bytes, fairShareBase64Bytes);
		if (targetBase64Bytes < minTierBase64Bytes || asset.data.length <= targetBase64Bytes) {
			continue;
		}
		const resized = await resizeImage(Buffer.from(asset.sourceData, "base64"), asset.sourceMimeType, {
			maxWidth: 4096,
			maxHeight: 4096,
			jpegQuality: 90,
			maxBytes: targetBase64Bytes,
		}).catch(() => null);
		if (!resized || resized.data.length >= asset.data.length) {
			continue;
		}
		asset.data = resized.data;
		asset.mimeType = resized.mimeType;

		output = renderBytes();
		if (output.byteLength <= maxSizeBytes) return output;
	}

	for (const tier of EXPORT_SHRINK_TIERS) {
		if (
			(tier.maxBytes ?? 0) * bytesPerBase64Char > imageBudgetBytes &&
			tier !== EXPORT_SHRINK_TIERS[EXPORT_SHRINK_TIERS.length - 1]
		) {
			continue;
		}
		const indices = assets.map((asset, index) => ({ index, len: asset.data.length })).sort((a, b) => b.len - a.len);

		for (const { index } of indices) {
			const asset = assets[index]!;
			if (asset.data.length <= (tier.maxBytes ?? Number.MAX_SAFE_INTEGER)) {
				continue;
			}
			const resized = await resizeImage(Buffer.from(asset.sourceData, "base64"), asset.sourceMimeType, tier).catch(
				() => null,
			);
			if (!resized || resized.data.length >= asset.data.length) {
				continue;
			}
			asset.data = resized.data;
			asset.mimeType = resized.mimeType;

			output = renderBytes();
			if (output.byteLength <= maxSizeBytes) return output;
		}
	}

	throw new Error(
		`Cannot fit export within ${formatSize(maxSizeBytes)}: minimum achievable size after resizing images is ${formatSize(output.byteLength)}.`,
	);
}

function buildBranchExportData(
	sessionManager: SessionManager,
	createTrailingEntries?: TrailingEntries,
): { header: SessionHeader; entries: SessionEntry[]; trailing: readonly object[] } {
	const timestamp = new Date().toISOString();
	const existingHeader = sessionManager.getHeader();
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: sessionManager.getSessionId(),
		timestamp,
		cwd: sessionManager.getCwd(),
		...(existingHeader?.parentSession !== undefined ? { parentSession: existingHeader.parentSession } : {}),
		...(existingHeader?.cacheSessionId !== undefined ? { cacheSessionId: existingHeader.cacheSessionId } : {}),
	};
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (const entry of sessionManager.getBranch()) {
		entries.push({ ...entry, parentId });
		parentId = entry.id;
	}
	const trailing = createTrailingEntries?.(parentId, timestamp) ?? [];
	return { header, entries, trailing };
}

/** Serialize the current branch and optional export-only entries as JSONL. */
export function serializeSessionBranch(
	sessionManager: SessionManager,
	createTrailingEntries?: TrailingEntries,
): string {
	const { header, entries, trailing } = buildBranchExportData(sessionManager, createTrailingEntries);
	const all: object[] = [header, ...entries, ...trailing];
	return `${all.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

/** Write the current session branch and optional export-only entries as JSONL (or `.jsonl.gz`/`.jsonl.zst`). */
export function exportSessionToJsonl(
	sessionManager: SessionManager,
	outputPath?: string,
	createTrailingEntries?: TrailingEntries,
): string {
	const filePath = resolvePath(
		outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
		process.cwd(),
	);
	assertNotSameFile(sessionManager.getSessionFile(), filePath, "JSONL");
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const target = parseExportTarget(filePath);
	const bytes = compressExportBytes(
		Buffer.from(serializeSessionBranch(sessionManager, createTrailingEntries), "utf8"),
		target.compression,
	);
	writeFileSync(filePath, bytes);
	return filePath;
}

/**
 * Export the current session branch to `.json`, `.jsonl`, `.json.gz`, `.json.zst`, `.jsonl.gz`,
 * or `.jsonl.zst` with lossless legacy-PNG optimization and opt-in `--max-size`.
 */
export async function exportSessionToDataFile(
	sessionManager: SessionManager,
	outputPath: string,
	options?: StructuredExportOptions,
): Promise<string> {
	const filePath = resolvePath(outputPath, process.cwd());
	const target = parseExportTarget(filePath);
	const formatLabel = target.format === "json" ? "JSON" : "JSONL";
	assertNotSameFile(sessionManager.getSessionFile(), filePath, formatLabel);

	const { header, entries, trailing } = buildBranchExportData(sessionManager, options?.createTrailingEntries);
	const optimized = await optimizeEntriesImagesLossless(entries);
	const leafId = optimized.entries.length > 0 ? optimized.entries[optimized.entries.length - 1]!.id : null;

	const renderBytes = (): Buffer => {
		optimized.syncInlineBlocks();
		const text =
			target.format === "json"
				? `${JSON.stringify({ header, entries: [...optimized.entries, ...trailing], leafId })}\n`
				: `${[header, ...optimized.entries, ...trailing].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
		return compressExportBytes(Buffer.from(text, "utf8"), target.compression);
	};

	const bytes =
		options?.maxSizeBytes !== undefined
			? await fitExportAssetsToMaxSize(optimized.assets, options.maxSizeBytes, renderBytes)
			: renderBytes();

	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(filePath, bytes);
	return filePath;
}
