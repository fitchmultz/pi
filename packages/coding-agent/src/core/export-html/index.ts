import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { AgentState } from "@earendil-works/pi-agent-core";
import { APP_NAME, getExportTemplateDir } from "../../config.ts";
import { getResolvedThemeColors, getThemeExportColors } from "../../modes/interactive/theme/theme.ts";
import { resolvePath } from "../../utils/paths.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import {
	assertNotSameFile,
	base64EncodedByteLength,
	compressExportBytes,
	type ExportImageAsset,
	encodeBase64Buffer,
	exportSessionToDataFile,
	fitExportAssetsToMaxSize,
	isCompressedOrJsonSessionFile,
	optimizeEntriesImagesLossless,
	parseExportedSessionFile,
	parseExportTarget,
	writeBufferSync,
} from "../session-export.ts";
import type { SessionEntry, SessionHeader } from "../session-manager.ts";
import { SessionManager } from "../session-manager.ts";
import type { ToolHtmlRenderer } from "./tool-renderer.ts";

export type { ToolHtmlRenderer };

/** Pre-rendered HTML for a custom tool call and result */
interface RenderedToolHtml {
	callHtml?: string;
	resultHtmlCollapsed?: string;
	resultHtmlExpanded?: string;
}

export interface ExportOptions {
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

interface SessionData {
	header: ReturnType<SessionManager["getHeader"]>;
	entries: ReturnType<SessionManager["getEntries"]>;
	leafId: string | null;
	systemPrompt?: string;
	tools?: Array<Pick<ToolDefinition, "name" | "description" | "parameters">>;
	/** Pre-rendered HTML for custom tool calls/results, keyed by tool call ID */
	renderedTools?: Record<string, RenderedToolHtml>;
}

/** Keep each embedded `<script type="application/json">` payload <= 128 Mi chars (1/4 of V8's string limit in Node & Chromium). */
const MAX_SCRIPT_JSON_CHARS = 128 * 1024 * 1024;
/** Keep each decompressed `#session-data` / `data-session-data-chunk` UTF-8 JSON batch <= 192 MiB for browser `Response.text()` + `JSON.parse()`. */
const MAX_SESSION_DATA_UTF8_BYTES = 192 * 1024 * 1024;

const COMMA_BUF = Buffer.from(",", "utf8");

function encodeSessionBatch(jsonBuf: Buffer): { attrs: string; base64Buf: Buffer } {
	const gzipBuf = gzipSync(jsonBuf);
	const useGzip = base64EncodedByteLength(gzipBuf.byteLength) < base64EncodedByteLength(jsonBuf.byteLength);
	return {
		attrs: useGzip ? ' data-encoding="gzip"' : "",
		base64Buf: encodeBase64Buffer(useGzip ? gzipBuf : jsonBuf),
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

function buildSessionDataPayload(sessionData: SessionData): {
	primaryAttrs: string;
	primaryBase64Buf: Buffer;
	extraScriptBufs: Buffer[];
} {
	const entryBufs = sessionData.entries.map((entry) => Buffer.from(JSON.stringify(entry), "utf8"));
	const renderedEntries = sessionData.renderedTools ? Object.entries(sessionData.renderedTools) : [];
	const renderedToolBufs = renderedEntries.map(([id, html]) =>
		Buffer.from(`${JSON.stringify(id)}:${JSON.stringify(html)}`, "utf8"),
	);
	const hasEmptyRenderedTools = sessionData.renderedTools !== undefined && renderedToolBufs.length === 0;

	let metaBytes =
		128 +
		Buffer.byteLength(JSON.stringify(sessionData.header), "utf8") +
		Buffer.byteLength(JSON.stringify(sessionData.leafId), "utf8");
	if (sessionData.systemPrompt !== undefined) metaBytes += Buffer.byteLength(sessionData.systemPrompt, "utf8") + 32;
	if (sessionData.tools !== undefined) metaBytes += Buffer.byteLength(JSON.stringify(sessionData.tools), "utf8") + 16;

	const totalEntryBytes = entryBufs.reduce((sum, b) => sum + b.byteLength + 1, 0);
	const totalRenderedBytes = renderedToolBufs.reduce((sum, b) => sum + b.byteLength + 1, 0);

	if (metaBytes + totalEntryBytes + totalRenderedBytes <= MAX_SESSION_DATA_UTF8_BYTES) {
		const jsonBuf = buildPrimarySessionJsonBuffer(sessionData, entryBufs, renderedToolBufs, hasEmptyRenderedTools);
		const primary = encodeSessionBatch(jsonBuf);
		return { primaryAttrs: primary.attrs, primaryBase64Buf: primary.base64Buf, extraScriptBufs: [] };
	}

	let entryIdx = 0;
	let rtIdx = 0;
	const takeBatch = (initialOverhead: number): { entries: Buffer[]; renderedTools: Buffer[] } => {
		let used = initialOverhead;
		const batchEntries: Buffer[] = [];
		const batchRt: Buffer[] = [];
		while (entryIdx < entryBufs.length) {
			const next = entryBufs[entryIdx]!;
			if (
				(batchEntries.length > 0 || batchRt.length > 0) &&
				used + next.byteLength + 1 > MAX_SESSION_DATA_UTF8_BYTES
			) {
				break;
			}
			batchEntries.push(next);
			used += next.byteLength + 1;
			entryIdx++;
		}
		while (rtIdx < renderedToolBufs.length) {
			const next = renderedToolBufs[rtIdx]!;
			if (
				(batchEntries.length > 0 || batchRt.length > 0) &&
				used + next.byteLength + 1 > MAX_SESSION_DATA_UTF8_BYTES
			) {
				break;
			}
			batchRt.push(next);
			used += next.byteLength + 1;
			rtIdx++;
		}
		return { entries: batchEntries, renderedTools: batchRt };
	};

	const first = takeBatch(metaBytes);
	const primary = encodeSessionBatch(
		buildPrimarySessionJsonBuffer(sessionData, first.entries, first.renderedTools, hasEmptyRenderedTools),
	);
	const extraScriptBufs: Buffer[] = [];
	let chunkIndex = 1;
	while (entryIdx < entryBufs.length || rtIdx < renderedToolBufs.length) {
		const nextBatch = takeBatch(64);
		const encoded = encodeSessionBatch(buildOverflowSessionJsonBuffer(nextBatch.entries, nextBatch.renderedTools));
		extraScriptBufs.push(
			Buffer.from(
				`\n  <script data-session-data-chunk="${chunkIndex}" type="application/json"${encoded.attrs}>`,
				"utf8",
			),
			encoded.base64Buf,
			Buffer.from("</script>", "utf8"),
		);
		chunkIndex++;
	}
	return { primaryAttrs: primary.attrs, primaryBase64Buf: primary.base64Buf, extraScriptBufs };
}

function buildSessionImagesPayload(assets: readonly ExportImageAsset[]): {
	primaryJsonBuf: Buffer;
	extraScriptBufs: Buffer[];
} {
	if (assets.length === 0) {
		return { primaryJsonBuf: Buffer.from("{}", "utf8"), extraScriptBufs: [] };
	}

	const jsonChunks: Buffer[] = [];
	let currentEntries: string[] = [];
	let currentChars = 2; // `{}`

	for (const asset of assets) {
		// Escape `<` so no malformed MIME string can close the `<script>` tag.
		const serializedEntry = `${JSON.stringify(asset.id)}:${JSON.stringify({
			mimeType: asset.mimeType,
			data: asset.data,
		}).replace(/</g, "\\u003c")}`;
		const addedChars = (currentEntries.length > 0 ? 1 : 0) + serializedEntry.length;
		if (currentEntries.length > 0 && currentChars + addedChars > MAX_SCRIPT_JSON_CHARS) {
			jsonChunks.push(Buffer.from(`{${currentEntries.join(",")}}`, "utf8"));
			currentEntries = [];
			currentChars = 2;
		}
		currentEntries.push(serializedEntry);
		currentChars += (currentEntries.length > 1 ? 1 : 0) + serializedEntry.length;
	}
	if (currentEntries.length > 0) {
		jsonChunks.push(Buffer.from(`{${currentEntries.join(",")}}`, "utf8"));
	}

	const extraScriptBufs: Buffer[] = [];
	for (let i = 1; i < jsonChunks.length; i++) {
		extraScriptBufs.push(
			Buffer.from(`\n  <script data-session-images="${i}" type="application/json">`, "utf8"),
			jsonChunks[i]!,
			Buffer.from("</script>", "utf8"),
		);
	}
	return { primaryJsonBuf: jsonChunks[0]!, extraScriptBufs };
}

/**
 * Core HTML generation logic shared by both export functions.
 * Assembles UTF-8 `Buffer` chunks directly so sessions exceeding V8's ~512 Mi-char string limit
 * (e.g. hundreds of MB or multiple GB of screenshots) export and load cleanly in both Node and browsers.
 */
function renderHtmlDocumentBytes(
	sessionData: SessionData,
	assets: readonly ExportImageAsset[],
	themeName?: string,
): Buffer {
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

	const dataPayload = buildSessionDataPayload(sessionData);
	const imagesPayload = buildSessionImagesPayload(assets);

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
		.replace("{{SESSION_DATA_ATTRS}}", () => dataPayload.primaryAttrs)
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

	const beforeData = shell.slice(0, dataPos);
	const betweenScripts = shell.slice(dataPos + dataMarker.length, imagesPos);
	const afterImages = shell.slice(imagesPos + imagesMarker.length);
	const closeScript = Buffer.from("</script>", "utf8");

	return Buffer.concat([
		Buffer.from(beforeData, "utf8"),
		dataPayload.primaryBase64Buf,
		closeScript,
		...dataPayload.extraScriptBufs,
		Buffer.from(betweenScripts, "utf8"),
		imagesPayload.primaryJsonBuf,
		closeScript,
		...imagesPayload.extraScriptBufs,
		Buffer.from(afterImages, "utf8"),
	]);
}

async function buildHtmlExportBytes(
	sessionData: SessionData,
	outputPath: string,
	options: ExportOptions,
): Promise<Buffer> {
	const target = parseExportTarget(outputPath);
	const optimized = await optimizeEntriesImagesLossless(sessionData.entries);
	const renderBytes = (): Buffer => {
		const refEntries = optimized.toRefEntries();
		const htmlBytes = renderHtmlDocumentBytes(
			{ ...sessionData, entries: refEntries },
			optimized.assets,
			options.themeName,
		);
		return compressExportBytes(htmlBytes, target.compression);
	};

	if (options.maxSizeBytes !== undefined) {
		return fitExportAssetsToMaxSize(optimized.assets, options.maxSizeBytes, renderBytes);
	}
	return renderBytes();
}

/** Tools rendered directly by the HTML template (not pre-rendered via TUI→ANSI→HTML pipeline) */
const TEMPLATE_RENDERED_TOOLS = new Set(["bash", "read", "write", "edit", "ls"]);

/**
 * Pre-render custom tools to HTML using their TUI renderers.
 */
function preRenderCustomTools(
	entries: SessionEntry[],
	toolRenderer: ToolHtmlRenderer,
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
					msg.content,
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

	const sessionFile = sm.getSessionFile();
	if (!sessionFile) {
		throw new Error("Cannot export in-memory session to HTML");
	}
	if (!existsSync(sessionFile)) {
		throw new Error("Nothing to export yet - start a conversation first");
	}

	const entries = sm.getEntries();

	// Pre-render custom tools if a tool renderer is provided
	let renderedTools: Record<string, RenderedToolHtml> | undefined;
	if (opts.toolRenderer) {
		renderedTools = preRenderCustomTools(entries, opts.toolRenderer);
		// Only include if we actually rendered something
		if (Object.keys(renderedTools).length === 0) {
			renderedTools = undefined;
		}
	}

	const sessionData: SessionData = {
		header: sm.getHeader(),
		entries,
		leafId: sm.getLeafId(),
		systemPrompt: state?.systemPrompt,
		tools: state?.tools?.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
		renderedTools,
	};

	const baseDir = opts.cwd ?? sm.getCwd();
	const sessionBasename = basename(sessionFile, ".jsonl");
	const outputPath = resolvePath(opts.outputPath ?? `${APP_NAME}-session-${sessionBasename}.html`, baseDir);

	assertNotSameFile(sessionFile, outputPath, "HTML");
	const bytes = await buildHtmlExportBytes(sessionData, outputPath, opts);
	const dir = dirname(outputPath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeBufferSync(outputPath, bytes);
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

	let sm: SessionManager;
	if (isCompressedOrJsonSessionFile(resolvedInputPath)) {
		const parsed = parseExportedSessionFile(resolvedInputPath);
		const header = parsed.find((entry): entry is SessionHeader => entry.type === "session");
		if (!header) {
			throw new Error(`Invalid or empty session file: ${resolvedInputPath}`);
		}
		sm = SessionManager.inMemory(header.cwd || process.cwd(), undefined, parsed);
	} else {
		sm = SessionManager.open(resolvedInputPath, opts.sessionDir);
	}

	const inputBasename = basename(parseExportTarget(resolvedInputPath).basePath);
	const outputPath = resolvePath(opts.outputPath ?? `${APP_NAME}-session-${inputBasename}.html`, baseDir);

	const target = parseExportTarget(outputPath);
	if (target.format === "json" || target.format === "jsonl") {
		assertNotSameFile(resolvedInputPath, outputPath, target.format === "json" ? "JSON" : "JSONL");
		return exportSessionToDataFile(sm, outputPath, { cwd: baseDir, maxSizeBytes: opts.maxSizeBytes });
	}

	const sessionData: SessionData = {
		header: sm.getHeader(),
		entries: sm.getEntries(),
		leafId: sm.getLeafId(),
		systemPrompt: undefined,
		tools: undefined,
	};

	assertNotSameFile(resolvedInputPath, outputPath, "HTML");
	const bytes = await buildHtmlExportBytes(sessionData, outputPath, opts);
	const dir = dirname(outputPath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeBufferSync(outputPath, bytes);
	return outputPath;
}
