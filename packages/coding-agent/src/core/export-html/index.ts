import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { AgentState } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, formatTruncatedResponseNotice } from "@earendil-works/pi-ai";
import { APP_NAME, getExportTemplateDir } from "../../config.ts";
import { resolvePath } from "../../utils/paths.ts";
import { captureHtmlSession, type HtmlSessionSnapshot } from "../export-html.lazy.ts";
import { materializeJournalEntries } from "../journal-images.ts";
import {
	base64EncodedByteLength,
	countExportStreamBytes,
	type ExportImageAsset,
	exportSessionToDataFile,
	fitExportAssetsToMaxSize,
	isCompressedOrJsonSessionFile,
	MAX_V8_STRING_LENGTH,
	optimizeEntriesImagesLossless,
	parseExportedSessionFileAsync,
	parseExportTarget,
	projectHtmlToolPresentation,
	validateExportDestination,
	writeExportStream,
} from "../session-export.ts";
import { getSessionHeaderCwd, readJournalEntries, type SessionEntry, SessionManager } from "../session-manager.ts";
import { type CollectedSessionUsage, type SessionUsageReport, sessionUsageReport } from "../session-usage.ts";
import { setCodeRenderer } from "../theme/code.ts";
import { syntaxRenderer } from "../theme/highlight.ts";
import { getResolvedThemeColors, getThemeExportColors } from "../theme/theme.ts";
import { isHiddenTranscriptTool } from "../tool-presentation.ts";
import { documentLabel } from "../tools/render-utils.ts";
import type { ToolHtmlRenderer } from "./tool-renderer.ts";

// RPC and headless hosts may never have loaded the interactive theme.
setCodeRenderer(syntaxRenderer);

export type { ToolHtmlRenderer };
export { createToolHtmlRenderer } from "./tool-renderer.ts";

/** Pre-rendered HTML for a custom tool call and result */
interface RenderedToolHtml {
	callHtml?: string;
	resultHtmlCollapsed?: string;
	resultHtmlExpanded?: string;
}

export interface ExportOptions {
	/** Live session snapshot, unavailable for a standalone journal export. */
	sessionUsage?: SessionUsageReport;
	outputPath?: string;
	cwd?: string;
	themeName?: string;
	/** Optional tool renderer for custom tools */
	toolRenderer?: ToolHtmlRenderer;
	/** Optional maximum exported file size in bytes (opt-in progressive image shrink when lossless export exceeds it). */
	maxSizeBytes?: number;
}

/** Parse a color string to RGB values. Supports hex (#RRGGBB) and rgb(r,g,b) formats. */
function parseColor(color: string): { r: number; g: number; b: number } | undefined {
	const hexMatch = color.match(/^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/);
	if (hexMatch) {
		return {
			r: Number.parseInt(hexMatch[1], 16),
			g: Number.parseInt(hexMatch[2], 16),
			b: Number.parseInt(hexMatch[3], 16),
		};
	}
	const rgbMatch = color.match(/^rgb\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/);
	if (rgbMatch) {
		return {
			r: Number.parseInt(rgbMatch[1], 10),
			g: Number.parseInt(rgbMatch[2], 10),
			b: Number.parseInt(rgbMatch[3], 10),
		};
	}
	return undefined;
}

/** Calculate relative luminance of a color (0-1, higher = lighter). */
function getLuminance(r: number, g: number, b: number): number {
	const toLinear = (c: number) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** Adjust color brightness. Factor > 1 lightens, < 1 darkens. */
function adjustBrightness(color: string, factor: number): string {
	const parsed = parseColor(color);
	if (!parsed) return color;
	const adjust = (c: number) => Math.min(255, Math.max(0, Math.round(c * factor)));
	return `rgb(${adjust(parsed.r)}, ${adjust(parsed.g)}, ${adjust(parsed.b)})`;
}

/** Derive export background colors from a base color (e.g., userMessageBg). */
function deriveExportColors(baseColor: string): { pageBg: string; cardBg: string; infoBg: string } {
	const parsed = parseColor(baseColor);
	if (!parsed) {
		return {
			pageBg: "rgb(24, 24, 30)",
			cardBg: "rgb(30, 30, 36)",
			infoBg: "rgb(60, 55, 40)",
		};
	}

	const luminance = getLuminance(parsed.r, parsed.g, parsed.b);
	const isLight = luminance > 0.5;

	if (isLight) {
		return {
			pageBg: adjustBrightness(baseColor, 0.96),
			cardBg: baseColor,
			infoBg: `rgb(${Math.min(255, parsed.r + 10)}, ${Math.min(255, parsed.g + 5)}, ${Math.max(0, parsed.b - 20)})`,
		};
	}
	return {
		pageBg: adjustBrightness(baseColor, 0.7),
		cardBg: adjustBrightness(baseColor, 0.85),
		infoBg: `rgb(${Math.min(255, parsed.r + 20)}, ${Math.min(255, parsed.g + 15)}, ${parsed.b})`,
	};
}

/**
 * Generate CSS custom property declarations from theme colors.
 */
function generateThemeVars(themeName?: string): string {
	const colors = getResolvedThemeColors(themeName);
	const lines: string[] = [];
	for (const [key, value] of Object.entries(colors)) {
		lines.push(`--${key}: ${value};`);
	}

	// Use explicit theme export colors if available, otherwise derive from userMessageBg
	const themeExport = getThemeExportColors(themeName);
	const userMessageBg = colors.userMessageBg || "#343541";
	const derivedColors = deriveExportColors(userMessageBg);

	lines.push(`--exportPageBg: ${themeExport.pageBg ?? derivedColors.pageBg};`);
	lines.push(`--exportCardBg: ${themeExport.cardBg ?? derivedColors.cardBg};`);
	lines.push(`--exportInfoBg: ${themeExport.infoBg ?? derivedColors.infoBg};`);

	return lines.join("\n      ");
}

type HtmlSessionEntry = SessionEntry & { readonly truncatedNotice?: string };

const LEGACY_ZERO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function formatHtmlTruncatedNotice(message: AssistantMessage): string {
	// Legacy JSONL session files loaded from disk may omit `usage`.
	const raw: { readonly usage?: AssistantMessage["usage"] | null } = message;
	return formatTruncatedResponseNotice(
		raw.usage === undefined || raw.usage === null ? { ...message, usage: LEGACY_ZERO_USAGE } : message,
	);
}

interface SessionData extends Omit<HtmlSessionSnapshot, "sessionFile" | "cwd" | "entries"> {
	entries: HtmlSessionEntry[];
	sessionUsage?: SessionUsageReport;
	/** Pre-rendered HTML for custom tool calls/results, keyed by tool call ID */
	renderedTools?: Record<string, RenderedToolHtml>;
}

/**
 * Keep each embedded `<script type="application/json">` payload <= 1/4 of V8's string limit
 * (`buffer.constants.MAX_STRING_LENGTH`, ~128 Mi chars) so both Node and Chromium `Response.json()` /
 * `JSON.parse()` decode each chunk well below V8's single-string ceiling.
 */
const MAX_SCRIPT_UTF8_BYTES = Math.floor(MAX_V8_STRING_LENGTH / 4);
/** Max raw bytes that base64-encode to a single string safely below `MAX_V8_STRING_LENGTH`. */
const MAX_SINGLE_BASE64_RAW_BYTES = Math.floor((MAX_V8_STRING_LENGTH / 4) * 3) - 3;
/** Divisible by 3 so streaming base64 slices concatenate without mid-stream `=` padding. */
const STREAM_BASE64_SLICE_BYTES = 3 * 1024 * 1024;
const COMMA_BUF = Buffer.from(",", "utf8");

function* yieldBase64Chunks(bytes: Buffer): Generator<string> {
	if (bytes.byteLength <= MAX_SINGLE_BASE64_RAW_BYTES) {
		yield bytes.toString("base64");
		return;
	}
	for (let offset = 0; offset < bytes.byteLength; offset += STREAM_BASE64_SLICE_BYTES) {
		yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + STREAM_BASE64_SLICE_BYTES)).toString("base64");
	}
}

function encodeSessionBatch(jsonBuf: Buffer): { attrs: string; payload: Buffer } {
	const gzipBuf = gzipSync(jsonBuf);
	const useGzip = base64EncodedByteLength(gzipBuf.byteLength) < base64EncodedByteLength(jsonBuf.byteLength);
	return {
		attrs: useGzip ? ' data-encoding="gzip"' : "",
		payload: useGzip ? gzipBuf : jsonBuf,
	};
}

function buildPrimarySessionJsonBuffer(
	sessionData: SessionData,
	entryBufs: readonly Buffer[],
	renderedToolBufs: readonly Buffer[],
	includeEmptyRenderedToolsObject: boolean,
): Buffer {
	const parts: Buffer[] = [Buffer.from(`{"header":${JSON.stringify(sessionData.header)},"entries":[`, "utf8")];
	for (let i = 0; i < entryBufs.length; i++) {
		if (i > 0) parts.push(COMMA_BUF);
		parts.push(entryBufs[i]!);
	}
	parts.push(Buffer.from(`],"leafId":${JSON.stringify(sessionData.leafId)}`, "utf8"));
	if (sessionData.sessionUsage !== undefined) {
		parts.push(Buffer.from(`,"sessionUsage":${JSON.stringify(sessionData.sessionUsage)}`, "utf8"));
	}
	if (sessionData.systemPrompt !== undefined) {
		parts.push(Buffer.from(`,"systemPrompt":${JSON.stringify(sessionData.systemPrompt)}`, "utf8"));
	}
	if (sessionData.tools !== undefined) {
		parts.push(Buffer.from(`,"tools":${JSON.stringify(sessionData.tools)}`, "utf8"));
	}
	if (renderedToolBufs.length > 0 || includeEmptyRenderedToolsObject) {
		parts.push(Buffer.from(`,"renderedTools":{`, "utf8"));
		for (let i = 0; i < renderedToolBufs.length; i++) {
			if (i > 0) parts.push(COMMA_BUF);
			parts.push(renderedToolBufs[i]!);
		}
		parts.push(Buffer.from("}", "utf8"));
	}
	parts.push(Buffer.from("}", "utf8"));
	return Buffer.concat(parts);
}

function buildOverflowSessionJsonBuffer(entryBufs: readonly Buffer[], renderedToolBufs: readonly Buffer[]): Buffer {
	const parts: Buffer[] = [Buffer.from('{"entries":[', "utf8")];
	for (let i = 0; i < entryBufs.length; i++) {
		if (i > 0) parts.push(COMMA_BUF);
		parts.push(entryBufs[i]!);
	}
	parts.push(Buffer.from("]", "utf8"));
	if (renderedToolBufs.length > 0) {
		parts.push(Buffer.from(',"renderedTools":{', "utf8"));
		for (let i = 0; i < renderedToolBufs.length; i++) {
			if (i > 0) parts.push(COMMA_BUF);
			parts.push(renderedToolBufs[i]!);
		}
		parts.push(Buffer.from("}", "utf8"));
	}
	parts.push(Buffer.from("}", "utf8"));
	return Buffer.concat(parts);
}

function* generateSessionImageScriptChunks(assets: readonly ExportImageAsset[]): Generator<string> {
	if (assets.length === 0) {
		yield "{}</script>";
		return;
	}
	let currentEntries: string[] = [];
	let currentChars = 2; // `{}`
	let scriptIndex = 0;
	const emitCurrent = (): string => {
		const prefix =
			scriptIndex === 0 ? "" : `\n  <script data-session-images="${scriptIndex}" type="application/json">`;
		scriptIndex++;
		return `${prefix}{${currentEntries.join(",")}}</script>`;
	};
	for (const asset of assets) {
		// Escape `<` so no malformed MIME string can close the `<script>` tag.
		const serializedEntry = `${JSON.stringify(asset.id)}:${JSON.stringify({
			mimeType: asset.mimeType,
			data: asset.data,
		}).replace(/</g, "\\u003c")}`;
		const addedChars = (currentEntries.length > 0 ? 1 : 0) + serializedEntry.length;
		if (currentEntries.length > 0 && currentChars + addedChars > MAX_SCRIPT_UTF8_BYTES) {
			yield emitCurrent();
			currentEntries = [];
			currentChars = 2;
		}
		currentEntries.push(serializedEntry);
		currentChars += (currentEntries.length > 1 ? 1 : 0) + serializedEntry.length;
	}
	if (currentEntries.length > 0) {
		yield emitCurrent();
	}
}

const IMAGES_PLACEHOLDER_SENTINEL = Symbol("export-images");

/**
 * Stream HTML document chunks lazily one session-data batch at a time so uncapped exports
 * never retain all base64-encoded batches in memory simultaneously.
 */
function* generateHtmlDocumentParts(
	sessionData: SessionData,
	themeName?: string,
): Generator<string | typeof IMAGES_PLACEHOLDER_SENTINEL> {
	const templateDir = getExportTemplateDir();
	const template = readFileSync(join(templateDir, "template.html"), "utf-8");
	const templateCss = readFileSync(join(templateDir, "template.css"), "utf-8");
	const templateJs = readFileSync(join(templateDir, "template.js"), "utf-8");
	const markedJs = readFileSync(join(templateDir, "vendor", "marked.min.js"), "utf-8");
	const markedCjkFriendlyJs = readFileSync(join(templateDir, "vendor", "marked-cjk-friendly.min.js"), "utf-8");
	const hljsJs = readFileSync(join(templateDir, "vendor", "highlight.min.js"), "utf-8");

	const themeVars = generateThemeVars(themeName);
	const colors = getResolvedThemeColors(themeName);
	const themeExport = getThemeExportColors(themeName);
	const derivedExportColors = deriveExportColors(colors.userMessageBg || "#343541");
	const bodyBg = themeExport.pageBg ?? derivedExportColors.pageBg;
	const containerBg = themeExport.cardBg ?? derivedExportColors.cardBg;
	const infoBg = themeExport.infoBg ?? derivedExportColors.infoBg;

	const renderedEntries = sessionData.renderedTools ? Object.entries(sessionData.renderedTools) : [];
	const hasEmptyRenderedTools = sessionData.renderedTools !== undefined && renderedEntries.length === 0;
	let metaBytes =
		128 +
		Buffer.byteLength(JSON.stringify(sessionData.header), "utf8") +
		Buffer.byteLength(JSON.stringify(sessionData.leafId), "utf8");
	if (sessionData.systemPrompt !== undefined) metaBytes += Buffer.byteLength(sessionData.systemPrompt, "utf8") + 32;
	if (sessionData.tools !== undefined) metaBytes += Buffer.byteLength(JSON.stringify(sessionData.tools), "utf8") + 16;
	if (sessionData.sessionUsage !== undefined)
		metaBytes += Buffer.byteLength(JSON.stringify(sessionData.sessionUsage), "utf8") + 16;

	let entryIdx = 0;
	let rtIdx = 0;
	let pendingEntryBuf: Buffer | undefined;
	let pendingRtBuf: Buffer | undefined;

	const takeBatch = (initialOverhead: number): { entries: Buffer[]; renderedTools: Buffer[] } => {
		let used = initialOverhead;
		const batchEntries: Buffer[] = [];
		const batchRt: Buffer[] = [];
		while (entryIdx < sessionData.entries.length) {
			const next = pendingEntryBuf ?? Buffer.from(JSON.stringify(sessionData.entries[entryIdx]!), "utf8");
			if ((batchEntries.length > 0 || batchRt.length > 0) && used + next.byteLength + 1 > MAX_SCRIPT_UTF8_BYTES) {
				pendingEntryBuf = next;
				break;
			}
			pendingEntryBuf = undefined;
			batchEntries.push(next);
			used += next.byteLength + 1;
			entryIdx++;
		}
		while (rtIdx < renderedEntries.length) {
			const [id, html] = renderedEntries[rtIdx]!;
			const next = pendingRtBuf ?? Buffer.from(`${JSON.stringify(id)}:${JSON.stringify(html)}`, "utf8");
			if ((batchEntries.length > 0 || batchRt.length > 0) && used + next.byteLength + 1 > MAX_SCRIPT_UTF8_BYTES) {
				pendingRtBuf = next;
				break;
			}
			pendingRtBuf = undefined;
			batchRt.push(next);
			used += next.byteLength + 1;
			rtIdx++;
		}
		return { entries: batchEntries, renderedTools: batchRt };
	};

	const firstBatch = takeBatch(metaBytes);
	const primaryData = encodeSessionBatch(
		buildPrimarySessionJsonBuffer(sessionData, firstBatch.entries, firstBatch.renderedTools, hasEmptyRenderedTools),
	);

	// Every value is passed through a function: a replacement string expands "$$" and "$&", which the
	// viewer script ("$${totalCost...}") and highlight.js contain, so they would be inserted changed.
	const css = templateCss
		.replace("{{THEME_VARS}}", () => themeVars)
		.replace("{{BODY_BG}}", () => bodyBg)
		.replace("{{CONTAINER_BG}}", () => containerBg)
		.replace("{{INFO_BG}}", () => infoBg);

	const shell = template
		.replace("{{CSS}}", () => css)
		.replace("{{JS}}", () => templateJs)
		.replace("{{SESSION_DATA_ATTRS}}", () => primaryData.attrs)
		.replace("{{MARKED_JS}}", () => markedJs)
		.replace("{{MARKED_CJK_FRIENDLY_JS}}", () => markedCjkFriendlyJs)
		.replace("{{HIGHLIGHT_JS}}", () => hljsJs);

	const dataMarker = "{{SESSION_DATA}}</script>";
	const imagesMarker = "{{SESSION_IMAGES}}</script>";
	const dataPos = shell.indexOf(dataMarker);
	const imagesPos = shell.indexOf(imagesMarker, dataPos >= 0 ? dataPos + dataMarker.length : 0);
	if (dataPos < 0 || imagesPos < 0) {
		throw new Error("Export template is missing {{SESSION_DATA}} or {{SESSION_IMAGES}} script markers");
	}

	yield shell.slice(0, dataPos);
	yield* yieldBase64Chunks(primaryData.payload);
	yield "</script>";

	let chunkIndex = 1;
	while (entryIdx < sessionData.entries.length || rtIdx < renderedEntries.length) {
		const nextBatch = takeBatch(64);
		const encoded = encodeSessionBatch(buildOverflowSessionJsonBuffer(nextBatch.entries, nextBatch.renderedTools));
		yield `\n  <script data-session-data-chunk="${chunkIndex}" type="application/json"${encoded.attrs}>`;
		yield* yieldBase64Chunks(encoded.payload);
		yield "</script>";
		chunkIndex++;
	}

	yield shell.slice(dataPos + dataMarker.length, imagesPos);
	yield IMAGES_PLACEHOLDER_SENTINEL;
	yield shell.slice(imagesPos + imagesMarker.length);
}

function* generateHtmlDocumentChunks(
	sessionData: SessionData,
	assets: readonly ExportImageAsset[],
	themeName?: string,
): Generator<string> {
	for (const part of generateHtmlDocumentParts(sessionData, themeName)) {
		if (part === IMAGES_PLACEHOLDER_SENTINEL) {
			yield* generateSessionImageScriptChunks(assets);
		} else {
			yield part;
		}
	}
}

/**
 * Capture the invariant prefix/suffix of an HTML export once for `--max-size` resize probes,
 * keeping uncapped exports completely lazy/streaming without pinning all encoded batches.
 */
function captureHtmlLayoutForResizeProbes(
	sessionData: SessionData,
	themeName?: string,
): { beforeImages: string[]; afterImages: string } {
	const beforeImages: string[] = [];
	const afterImages: string[] = [];
	let seenImages = false;
	for (const part of generateHtmlDocumentParts(sessionData, themeName)) {
		if (part === IMAGES_PLACEHOLDER_SENTINEL) {
			seenImages = true;
		} else if (seenImages) {
			afterImages.push(part);
		} else {
			beforeImages.push(part);
		}
	}
	return { beforeImages, afterImages: afterImages.join("") };
}

async function writeHtmlExportFile(
	sessionData: SessionData,
	outputPath: string,
	options: ExportOptions,
	sourcePath: string,
): Promise<void> {
	const target = parseExportTarget(outputPath);
	const isHiddenTool = (name: string) =>
		isHiddenTranscriptTool(name) || options.toolRenderer?.isHiddenTool?.(name) === true;
	const visible = projectHtmlToolPresentation(sessionData.entries, sessionData.leafId, isHiddenTool);
	// Strip document payloads and source locations before rendering tools or packing the viewer data.
	const optimized = await optimizeEntriesImagesLossless(visible.entries);
	let hasDocuments = false;
	const entries: HtmlSessionEntry[] = optimized
		.toHtmlEntries(({ filename, options }) => {
			hasDocuments = true;
			return documentLabel(filename, options);
		})
		.map((entry) =>
			entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "length"
				? { ...entry, truncatedNotice: formatHtmlTruncatedNotice(entry.message) }
				: entry,
		);
	const refSessionData: SessionData = {
		...sessionData,
		leafId: visible.leafId,
		tools: sessionData.tools?.filter((tool) => !isHiddenTool(tool.name)),
		entries,
	};
	if (options.toolRenderer) {
		const renderedTools = preRenderCustomTools(visible.entries, options.toolRenderer, hasDocuments);
		if (Object.keys(renderedTools).length) refSessionData.renderedTools = renderedTools;
	}

	let chunks: Iterable<string>;
	if (options.maxSizeBytes !== undefined) {
		const layout = captureHtmlLayoutForResizeProbes(refSessionData, options.themeName);
		const createCachedChunks = function* (): Generator<string> {
			yield* layout.beforeImages;
			yield* generateSessionImageScriptChunks(optimized.assets);
			yield layout.afterImages;
		};
		await fitExportAssetsToMaxSize(optimized.assets, options.maxSizeBytes, () =>
			countExportStreamBytes(createCachedChunks(), target.compression),
		);
		chunks = createCachedChunks();
	} else {
		chunks = generateHtmlDocumentChunks(refSessionData, optimized.assets, options.themeName);
	}

	const dir = dirname(outputPath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	await writeExportStream(outputPath, chunks, target.compression, { sourcePath, label: "HTML" });
}

/** Tools rendered directly by the HTML template (not pre-rendered via TUI→ANSI→HTML pipeline) */
const TEMPLATE_RENDERED_TOOLS = new Set(["bash", "read", "write", "edit", "ls"]);

/**
 * Pre-render custom tools to HTML using their TUI renderers.
 */
function preRenderCustomTools(
	entries: SessionEntry[],
	toolRenderer: ToolHtmlRenderer,
	hasDocuments: boolean,
): Record<string, RenderedToolHtml> {
	const renderedTools: Record<string, RenderedToolHtml> = {};

	// A call's renderer reads its saved result, which follows the call in the entries.
	const savedResults = new Map<string, { isError: boolean; durationMs?: number }>();
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "toolResult") {
			const msg = entry.message;
			savedResults.set(msg.toolCallId, { isError: msg.isError || false, durationMs: msg.durationMs });
		}
	}

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;

		// Find tool calls in assistant messages
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "toolCall" && !TEMPLATE_RENDERED_TOOLS.has(block.name)) {
					const callHtml = toolRenderer.renderCall(
						block.id,
						block.name,
						block.arguments,
						savedResults.get(block.id),
					);
					if (callHtml) {
						renderedTools[block.id] = { callHtml };
					}
				}
			}
		}

		// Find tool results
		if (msg.role === "toolResult" && msg.toolCallId) {
			const toolName = msg.toolName || "";
			// Only render if we have a pre-rendered call OR it's not template-rendered
			const existing = renderedTools[msg.toolCallId];
			if (existing || !TEMPLATE_RENDERED_TOOLS.has(toolName)) {
				const rendered = toolRenderer.renderResult(
					msg.toolCallId,
					toolName,
					// The template owns document labels, including for tools with custom renderers.
					hasDocuments ? msg.content.filter((part) => part.type !== "document") : msg.content,
					msg.details,
					msg.isError || false,
					msg.durationMs,
				);
				if (rendered) {
					renderedTools[msg.toolCallId] = {
						...existing,
						resultHtmlCollapsed: rendered.collapsed,
						resultHtmlExpanded: rendered.expanded,
					};
				}
			}
		}
	}

	return renderedTools;
}

/**
 * Export session to HTML using SessionManager and AgentState.
 * Used by TUI's /export command.
 */
export async function exportSessionToHtml(
	sm: SessionManager,
	state?: AgentState,
	options?: ExportOptions | string,
): Promise<string> {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : options || {};
	return exportHtmlSnapshot(captureHtmlSession(sm, state), opts, opts.sessionUsage);
}

/** Export exactly the captured journal, reconciling any external contribution with its entries. */
export async function exportHtmlSnapshot(
	snapshot: HtmlSessionSnapshot,
	opts: Omit<ExportOptions, "sessionUsage">,
	collected?: CollectedSessionUsage,
): Promise<string> {
	const { sessionFile, cwd, ...data } = snapshot;
	if (!sessionFile) {
		throw new Error("Cannot export in-memory session to HTML");
	}
	if (!existsSync(sessionFile)) {
		throw new Error("Nothing to export yet - start a conversation first");
	}

	// A journal entry may have arrived after the caller collected external usage.
	const entries = materializeJournalEntries(data.entries);
	const sessionData: SessionData = {
		...data,
		sessionUsage: collected && sessionUsageReport(entries, collected),
		entries,
	};

	const baseDir = opts.cwd ?? cwd;
	const sessionBasename = basename(sessionFile, ".jsonl");
	const outputPath = resolvePath(opts.outputPath ?? `${APP_NAME}-session-${sessionBasename}.html`, baseDir);

	validateExportDestination(sessionFile, outputPath, "HTML");
	await writeHtmlExportFile(sessionData, outputPath, opts, sessionFile);
	return outputPath;
}

/**
 * Export session file to HTML, JSON, or JSONL (optionally `.gz` / `.zst` compressed,
 * standalone without AgentState).
 * Used by CLI for exporting arbitrary session files.
 */
export async function exportFromFile(
	inputPath: string,
	options?: (ExportOptions & { sessionDir?: string }) | string,
): Promise<string> {
	const opts = typeof options === "string" ? { outputPath: options } : options || {};
	const baseDir = opts.cwd ?? process.cwd();
	const resolvedInputPath = resolvePath(inputPath, baseDir);

	if (!existsSync(resolvedInputPath)) {
		throw new Error(`File not found: ${resolvedInputPath}`);
	}

	// Opening a writable session would initialize empty files and rewrite legacy journals before export.
	const parsed = isCompressedOrJsonSessionFile(resolvedInputPath)
		? await parseExportedSessionFileAsync(resolvedInputPath)
		: readJournalEntries(resolvedInputPath, "defer", undefined, opts.sessionDir);
	const header = parsed[0];
	if (header?.type !== "session") {
		throw new Error(`Invalid or empty session file: ${resolvedInputPath}`);
	}
	const sm = SessionManager.inMemory(getSessionHeaderCwd(header), undefined, parsed);

	const inputBasename = basename(parseExportTarget(resolvedInputPath).basePath);
	const outputPath = resolvePath(opts.outputPath ?? `${APP_NAME}-session-${inputBasename}.html`, baseDir);

	const target = parseExportTarget(outputPath);
	if (target.format === "json" || target.format === "jsonl") {
		return exportSessionToDataFile(sm, outputPath, {
			cwd: baseDir,
			maxSizeBytes: opts.maxSizeBytes,
			sourcePath: resolvedInputPath,
		});
	}

	const sessionData: SessionData = {
		header: sm.getHeader(),
		entries: sm.getEntries(),
		leafId: sm.getLeafId(),
		systemPrompt: undefined,
		tools: undefined,
	};

	validateExportDestination(resolvedInputPath, outputPath, "HTML");
	await writeHtmlExportFile(sessionData, outputPath, opts, resolvedInputPath);
	return outputPath;
}
