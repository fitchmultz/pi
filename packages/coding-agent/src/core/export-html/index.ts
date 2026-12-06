import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { AgentState } from "@earendil-works/pi-agent-core";
import { APP_NAME, getExportTemplateDir } from "../../config.ts";
import { getResolvedThemeColors, getThemeExportColors } from "../../modes/interactive/theme/theme.ts";
import { resolvePath } from "../../utils/paths.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import {
	assertNotSameFile,
	compressExportBytes,
	type ExportImageAsset,
	exportSessionToDataFile,
	fitExportAssetsToMaxSize,
	isCompressedOrJsonSessionFile,
	optimizeEntriesImagesLossless,
	parseExportedSessionFile,
	parseExportTarget,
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

/**
 * Core HTML generation logic shared by both export functions.
 */
function renderHtmlDocument(sessionData: SessionData, assets: readonly ExportImageAsset[], themeName?: string): string {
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

	const jsonBuf = Buffer.from(JSON.stringify(sessionData), "utf8");
	const plainBase64 = jsonBuf.toString("base64");
	const gzipBase64 = gzipSync(jsonBuf).toString("base64");
	const useGzip = gzipBase64.length < plainBase64.length;
	const sessionDataAttrs = useGzip ? ' data-encoding="gzip"' : "";
	const sessionDataBase64 = useGzip ? gzipBase64 : plainBase64;

	const imageTable: Record<string, { mimeType: string; data: string }> = {};
	for (const asset of assets) {
		imageTable[asset.id] = { mimeType: asset.mimeType, data: asset.data };
	}
	// Escape `<` so no malformed MIME string can close the `<script>` tag.
	const sessionImagesJson = JSON.stringify(imageTable).replace(/</g, "\\u003c");

	// Every value is passed through a function: a replacement string expands "$$" and "$&", which the
	// viewer script ("$${totalCost...}") and highlight.js contain, so they would be inserted changed.

	// Build the CSS with theme variables injected
	const css = templateCss
		.replace("{{THEME_VARS}}", () => themeVars)
		.replace("{{BODY_BG}}", () => bodyBg)
		.replace("{{CONTAINER_BG}}", () => containerBg)
		.replace("{{INFO_BG}}", () => infoBg);

	return template
		.replace("{{CSS}}", () => css)
		.replace("{{JS}}", () => templateJs)
		.replace("{{SESSION_DATA_ATTRS}}", () => sessionDataAttrs)
		.replace("{{SESSION_DATA}}", () => sessionDataBase64)
		.replace("{{SESSION_IMAGES}}", () => sessionImagesJson)
		.replace("{{MARKED_JS}}", () => markedJs)
		.replace("{{MARKED_CJK_FRIENDLY_JS}}", () => markedCjkFriendlyJs)
		.replace("{{HIGHLIGHT_JS}}", () => hljsJs);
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
		const html = renderHtmlDocument({ ...sessionData, entries: refEntries }, optimized.assets, options.themeName);
		return compressExportBytes(Buffer.from(html, "utf8"), target.compression);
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
	writeFileSync(outputPath, bytes);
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
	writeFileSync(outputPath, bytes);
	return outputPath;
}
