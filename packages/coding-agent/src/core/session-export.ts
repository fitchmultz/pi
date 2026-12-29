import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs as parseUtilArgs } from "node:util";
import type { DocumentAttachment, ImageContent } from "@earendil-works/pi-ai";
import { hasVisibleText } from "@earendil-works/pi-tui/primitives";
import { compressImageLosslessly } from "../utils/image-lossless.ts";
import { type ImageResizeOptions, resizeImage } from "../utils/image-resize.ts";
import { resolvePath } from "../utils/paths.ts";
import {
	base64EncodedByteLength,
	batchJsonChunks,
	compressExportBytes,
	countExportStreamBytes,
	decompressExportBytes,
	type ExportCompression,
	type ExportFormat,
	type ExportTarget,
	encodeJsonlBytes,
	generateJsonlChunks,
	generateJsonSessionChunks,
	isCompressedOrJsonSessionFile,
	MAX_V8_STRING_LENGTH,
	parseExportedSessionFile,
	parseExportedSessionFileAsync,
	parseExportTarget,
	validateExportDestination,
	writeExportStream,
	writeJsonlEntriesSync,
} from "./session-archive.ts";
import {
	type ContextEditableContent,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
	type SessionManager,
} from "./session-manager.ts";
import { formatSize } from "./tools/truncate.ts";

export {
	validateExportDestination,
	base64EncodedByteLength,
	compressExportBytes,
	countExportStreamBytes,
	decompressExportBytes,
	type ExportCompression,
	type ExportFormat,
	type ExportTarget,
	encodeJsonlBytes,
	generateJsonlChunks,
	generateJsonSessionChunks,
	isCompressedOrJsonSessionFile,
	MAX_V8_STRING_LENGTH,
	parseExportedSessionFile,
	parseExportedSessionFileAsync,
	parseExportTarget,
	writeExportStream,
	writeJsonlEntriesSync,
};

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
	/** Project the HTML viewer's image references and document labels without changing archive entries. */
	toHtmlEntries: (documentLabel: (document: DocumentAttachment) => string) => SessionEntry[];
}

export interface StructuredExportOptions {
	cwd?: string;
	maxSizeBytes?: number;
	createTrailingEntries?: TrailingEntries;
	/** Source file to protect when the session was loaded into memory. */
	sourcePath?: string;
}

type TrailingEntries = (parentId: string | null, timestamp: string) => readonly object[];

interface ImageBlockSlot {
	block: ImageContent;
	assetIndex: number;
}

/** Remove hidden calls from the viewer's copy and link through results without losing branch ancestry. */
export function projectHtmlToolPresentation(
	entries: readonly SessionEntry[],
	leafId: string | null,
	isHiddenTool: (name: string) => boolean,
): { entries: SessionEntry[]; leafId: string | null } {
	const removed = new Map<string | null, string | null>();
	const visible: SessionEntry[] = [];
	const resolveParent = (id: string | null) => (removed.has(id) ? (removed.get(id) ?? null) : id);

	for (const entry of entries) {
		const parentId = resolveParent(entry.parentId);
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "toolResult" && isHiddenTool(message.toolName)) {
				removed.set(entry.id, parentId);
				continue;
			}
			if (message.role === "assistant") {
				const content = message.content.filter((block) => block.type !== "toolCall" || !isHiddenTool(block.name));
				if (content.length !== message.content.length) {
					visible.push({ ...entry, parentId, message: { ...message, content } });
					continue;
				}
			}
			if (message.role === "system") {
				const toolsAdded = message.toolsAdded?.filter((tool) => !isHiddenTool(tool.name));
				const toolsRemoved = message.toolsRemoved?.filter((tool) => !isHiddenTool(tool.name));
				if (
					toolsAdded?.length !== message.toolsAdded?.length ||
					toolsRemoved?.length !== message.toolsRemoved?.length
				) {
					visible.push({ ...entry, parentId, message: { ...message, toolsAdded, toolsRemoved } });
					continue;
				}
			}
		}
		visible.push(parentId === entry.parentId ? entry : { ...entry, parentId });
	}
	return { entries: visible, leafId: resolveParent(leafId) };
}

const EXPORT_SHRINK_TIERS: readonly ImageResizeOptions[] = [
	{ maxWidth: 2000, maxHeight: 2000, jpegQuality: 85, maxBytes: 1024 * 1024 },
	{ maxWidth: 1600, maxHeight: 1600, jpegQuality: 80, maxBytes: 512 * 1024 },
	{ maxWidth: 1280, maxHeight: 1280, jpegQuality: 75, maxBytes: 256 * 1024 },
	{ maxWidth: 1024, maxHeight: 1024, jpegQuality: 70, maxBytes: 128 * 1024 },
	{ maxWidth: 800, maxHeight: 800, jpegQuality: 60, maxBytes: 64 * 1024 },
	{ maxWidth: 512, maxHeight: 512, jpegQuality: 50, maxBytes: 24 * 1024 },
];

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

function hashImageKey(mimeType: string, data: string): string {
	return createHash("sha256").update(mimeType).update("\0").update(data).digest("hex");
}

type ContentArray = Exclude<ContextEditableContent, string>;

function hasExportMedia(content: ContextEditableContent, includeDocuments: boolean): content is ContentArray {
	return (
		Array.isArray(content) &&
		content.some((part) => part.type === "image" || (includeDocuments && part.type === "document"))
	);
}

function isContentBearingMessage(
	message: Extract<SessionEntry, { type: "message" }>["message"],
): message is Extract<typeof message, { role: "user" | "toolResult" | "custom" }> {
	return message.role === "user" || message.role === "toolResult" || message.role === "custom";
}

function mapEntryMedia(
	entry: SessionEntry,
	transform: <T extends ContentArray>(content: T) => T,
	includeDocuments = false,
): SessionEntry {
	if (
		entry.type === "message" &&
		isContentBearingMessage(entry.message) &&
		hasExportMedia(entry.message.content, includeDocuments)
	) {
		return {
			...entry,
			message: {
				...entry.message,
				content: transform(entry.message.content),
			} as typeof entry.message,
		};
	}
	if (entry.type === "custom_message" && hasExportMedia(entry.content, includeDocuments)) {
		return {
			...entry,
			content: transform(entry.content),
		};
	}
	if (
		entry.type === "context_edit" &&
		entry.replacement &&
		hasExportMedia(entry.replacement.content, includeDocuments)
	) {
		return {
			...entry,
			replacement: {
				...entry.replacement,
				content: transform(entry.replacement.content),
			},
		};
	}
	return entry;
}

/**
 * Losslessly optimize legacy PNG images in a cloned entry array (without mutating inputs) and
 * deduplicate identical images by SHA-256 across the session.
 */
export async function optimizeEntriesImagesLossless(entries: readonly SessionEntry[]): Promise<OptimizedExportEntries> {
	const slots: ImageBlockSlot[] = [];
	const preDedupByHash = new Map<string, number>();
	const rawAssets: Array<{ mimeType: string; data: string }> = [];

	const cloneContent = <T extends ContentArray>(content: T): T =>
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
		}) as T;

	const clonedEntries = entries.map((entry) => mapEntryMedia(entry, cloneContent));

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

	const toHtmlEntries = (documentLabel: (document: DocumentAttachment) => string): SessionEntry[] => {
		const blockToRef = new Map<ImageContent, { imageRef: string; mimeType: string }>();
		for (const slot of slots) {
			const asset = assets[slot.assetIndex]!;
			blockToRef.set(slot.block, { imageRef: asset.id, mimeType: asset.mimeType });
		}
		const mapContent = <T extends ContentArray>(content: T): T =>
			content.map((part) => {
				if (part.type === "document") return { type: "document", label: documentLabel(part) };
				if (part.type !== "image") return part;
				const ref = blockToRef.get(part);
				return ref
					? ({ type: "image", imageRef: ref.imageRef, mimeType: ref.mimeType } as unknown as ImageContent)
					: part;
			}) as T;

		return clonedEntries.map((entry) => {
			// The standalone viewer can't import pi-tui. Filter its copy, never the journal or JSON exports.
			if (entry.type === "message" && entry.message.role === "assistant") {
				const content = entry.message.content.filter((block) => {
					if (block.type === "text") return hasVisibleText(block.text);
					if (block.type === "thinking") return hasVisibleText(block.thinking);
					return true;
				});
				if (content.length === entry.message.content.length) return entry;
				return { ...entry, message: { ...entry.message, content } };
			}
			return mapEntryMedia(entry, mapContent, true);
		});
	};

	return { entries: clonedEntries, assets, syncInlineBlocks, toHtmlEntries };
}

/**
 * Progressively shrink the largest unique images in `assets` from their clean originals until
 * `await measureBytes() <= maxSizeBytes`. Only invoked when `--max-size` is explicitly set.
 */
export async function fitExportAssetsToMaxSize(
	assets: readonly ExportImageAsset[],
	maxSizeBytes: number,
	measureBytes: () => Promise<number>,
): Promise<void> {
	let currentBytes = await measureBytes();
	if (currentBytes <= maxSizeBytes) return;

	if (assets.length === 0) {
		throw new Error(
			`Cannot fit export within ${formatSize(maxSizeBytes)}: minimum size is ${formatSize(currentBytes)} (no images to resize).`,
		);
	}

	// Fast-fail before running any image encoder if text/wrapper overhead alone already exceeds maxSizeBytes.
	const savedAssets = assets.map((asset) => ({ data: asset.data, mimeType: asset.mimeType }));
	for (const asset of assets) {
		asset.data = "";
	}
	const textOnlyBytes = await measureBytes();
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
	const minTierBase64Bytes = EXPORT_SHRINK_TIERS[EXPORT_SHRINK_TIERS.length - 1]!.maxBytes ?? 24 * 1024;
	const failedMaxBytes = new Map<number, number>();

	const measureBytesPerBase64Char = (): number => {
		const totalBase64Bytes = assets.reduce((sum, asset) => sum + asset.data.length, 0);
		// Measure actual output bytes per base64 character (~1.0 uncompressed, ~0.75 for .gz/.zst)
		// so both uncompressed and compressed exports convert output-byte caps to base64 targets accurately.
		return totalBase64Bytes > 0 ? Math.max(0.1, (currentBytes - textOnlyBytes) / totalBase64Bytes) : 1;
	};

	// Proportional pass first so near-cap budgets preserve high resolution (up to 4096px / q90,
	// overriding resizeImage's 2000px / q80 ingest default) while sub-24 KiB per-image budgets
	// still shrink directly to their feasible target instead of stopping at the 24 KiB tier floor.
	// A 0.95 headroom absorbs minor container/compression framing shifts after resize.
	const runProportionalPass = async (): Promise<boolean> => {
		const bytesPerBase64Char = measureBytesPerBase64Char();
		const fairShareBase64Bytes = Math.floor((imageBudgetBytes / bytesPerBase64Char / assets.length) * 0.95);
		const indices = assets.map((asset, index) => ({ index, len: asset.data.length })).sort((a, b) => b.len - a.len);

		for (const { index } of indices) {
			const asset = assets[index]!;
			const excessBytes = currentBytes - maxSizeBytes;
			const singleTrimBase64Bytes = Math.floor((asset.data.length - excessBytes / bytesPerBase64Char) * 0.95);
			const targetBase64Bytes = Math.max(singleTrimBase64Bytes, fairShareBase64Bytes);
			if (
				targetBase64Bytes < 1 ||
				asset.data.length <= targetBase64Bytes ||
				targetBase64Bytes <= (failedMaxBytes.get(index) ?? 0)
			) {
				continue;
			}
			const resizeOptions: ImageResizeOptions =
				targetBase64Bytes >= minTierBase64Bytes
					? { maxWidth: 4096, maxHeight: 4096, jpegQuality: 90, maxBytes: targetBase64Bytes }
					: { maxWidth: 512, maxHeight: 512, jpegQuality: 50, maxBytes: targetBase64Bytes };
			const resized = await resizeImage(
				Buffer.from(asset.sourceData, "base64"),
				asset.sourceMimeType,
				resizeOptions,
			).catch(() => null);
			if (!resized) {
				failedMaxBytes.set(index, Math.max(failedMaxBytes.get(index) ?? 0, targetBase64Bytes));
				continue;
			}
			if (resized.data.length >= asset.data.length) {
				continue;
			}
			asset.data = resized.data;
			asset.mimeType = resized.mimeType;

			currentBytes = await measureBytes();
			if (currentBytes <= maxSizeBytes) return true;
		}
		return false;
	};

	if (await runProportionalPass()) return;

	const tierBytesPerBase64Char = measureBytesPerBase64Char();
	for (const tier of EXPORT_SHRINK_TIERS) {
		if (
			(tier.maxBytes ?? 0) * tierBytesPerBase64Char > imageBudgetBytes &&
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

			currentBytes = await measureBytes();
			if (currentBytes <= maxSizeBytes) return;
		}
	}

	// Re-run with the updated output-to-base64 ratio in case container compression shifted after
	// converting lossless images to JPEG (e.g. .gz/.zst ratio rises on JPEG payloads).
	if (await runProportionalPass()) return;

	throw new Error(
		`Cannot fit export within ${formatSize(maxSizeBytes)}: minimum achievable size after resizing images is ${formatSize(currentBytes)}.`,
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
	const entries = sessionManager.getNormalizedBranch();
	const parentId = entries.length > 0 ? entries[entries.length - 1]!.id : null;
	const trailing = createTrailingEntries?.(parentId, timestamp) ?? [];
	return { header, entries, trailing };
}

/** Serialize the current branch and optional export-only entries as UTF-8 JSONL bytes (large-session safe). */
export function serializeSessionBranchBytes(
	sessionManager: SessionManager,
	createTrailingEntries?: TrailingEntries,
): Buffer<ArrayBuffer> {
	const { header, entries, trailing } = buildBranchExportData(sessionManager, createTrailingEntries);
	return encodeJsonlBytes([header, ...entries, ...trailing]);
}

/** Serialize the current branch and optional export-only entries as JSONL text. */
export function serializeSessionBranch(
	sessionManager: SessionManager,
	createTrailingEntries?: TrailingEntries,
): string {
	return serializeSessionBranchBytes(sessionManager, createTrailingEntries).toString("utf8");
}

/** Write the current session branch and optional export-only entries as JSONL (or `.jsonl.gz`/`.jsonl.zst`). */
export function exportSessionToJsonl(
	sessionManager: SessionManager,
	outputPath?: string,
	createTrailingEntries?: TrailingEntries,
	cwd?: string,
): string {
	const filePath = resolvePath(
		outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
		cwd ?? sessionManager.getCwd(),
	);
	const sourcePath = sessionManager.getSessionFile();
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const target = parseExportTarget(filePath);
	const { header, entries, trailing } = buildBranchExportData(sessionManager, createTrailingEntries);
	writeJsonlEntriesSync(filePath, [header, ...entries, ...trailing], target.compression, sourcePath);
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
	const filePath = resolvePath(outputPath, options?.cwd ?? sessionManager.getCwd());
	const target = parseExportTarget(filePath);
	const formatLabel = target.format === "json" ? "JSON" : "JSONL";
	const sourcePath = sessionManager.getSessionFile() ?? options?.sourcePath;
	validateExportDestination(sourcePath, filePath, formatLabel);

	const { header, entries, trailing } = buildBranchExportData(sessionManager, options?.createTrailingEntries);
	const optimized = await optimizeEntriesImagesLossless(entries);
	const leafId = optimized.entries.length > 0 ? optimized.entries[optimized.entries.length - 1]!.id : null;

	const createChunks = (): Generator<string> => {
		optimized.syncInlineBlocks();
		const allEntries: readonly object[] =
			trailing.length > 0 ? [...optimized.entries, ...trailing] : optimized.entries;
		const chunks =
			target.format === "json"
				? generateJsonSessionChunks({ header, entries: allEntries, leafId })
				: generateJsonlChunks([header, ...allEntries]);
		return target.compression === "none" ? chunks : batchJsonChunks(chunks);
	};

	if (options?.maxSizeBytes !== undefined) {
		await fitExportAssetsToMaxSize(optimized.assets, options.maxSizeBytes, () =>
			countExportStreamBytes(createChunks(), target.compression),
		);
	}

	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	await writeExportStream(filePath, createChunks(), target.compression, { sourcePath, label: formatLabel });
	return filePath;
}
