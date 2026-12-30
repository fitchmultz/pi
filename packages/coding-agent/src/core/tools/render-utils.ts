import { pathToFileURL } from "node:url";
import type { DocumentOptions, InputContent, VideoContent } from "@earendil-works/pi-ai";
import { documentFilename } from "@earendil-works/pi-ai/utils/document";
import {
	type Container,
	getCapabilities,
	getImageDimensions,
	hyperlink,
	imageFallback,
	Spacer,
	Text,
} from "@earendil-works/pi-tui/primitives";
import { stripAnsi } from "../../utils/ansi.ts";
import { resolvePath, shortenHomePath } from "../../utils/paths.ts";
import { sanitizeBinaryOutput } from "../../utils/shell.ts";
import type { KeybindingHints, ToolRenderContext } from "../extensions/types.ts";
import { journalImagePreviews } from "../journal-image-preview.ts";
import type { Theme } from "../theme/theme.ts";
import { VisualLinePreview } from "./visual-line-preview.ts";

export function shortenPath(path: unknown): string {
	if (typeof path !== "string") return "";
	return shortenHomePath(path);
}

export function linkPath(styledText: string, rawPath: string, cwd: string): string {
	if (!getCapabilities().hyperlinks) return styledText;
	const absolutePath = resolvePath(rawPath, cwd);
	return hyperlink(styledText, pathToFileURL(absolutePath).href);
}

export function str(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value == null) return "";
	return null;
}

function parseLineNumber(value: unknown): number | undefined {
	if (typeof value === "string" && value.trim() !== "") value = Number(value);
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Format finite numbers or numeric strings as a read line range, omitting malformed ranges. */
export function formatReadLineRange(offset: unknown, limit: unknown): string {
	// Strict schemas represent omitted optional arguments as null.
	if (offset == null && limit == null) return "";
	const start = offset == null ? 1 : parseLineNumber(offset);
	if (start === undefined) return "";
	if (limit == null) return `:${start}`;
	const count = parseLineNumber(limit);
	if (count === undefined) return "";
	const end = start + count - 1;
	return `:${start}${end ? `-${end}` : ""}`;
}

export function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

export function normalizeDisplayText(text: string): string {
	return text.replace(/\r/g, "");
}

/** Name an attachment without displaying its source path, provider URI, or contents. */
export function documentLabel(filename: string, options?: DocumentOptions): string {
	const name = stripAnsi(documentFilename(filename)).replace(/\p{Cc}/gu, "");
	const { startPage = 1, endPage } = options ?? {};
	if (endPage === undefined)
		return options?.startPage === undefined ? `[Document: ${name}]` : `[Document: ${name}, from page ${startPage}]`;
	const pages = endPage === startPage ? `page ${startPage}` : `pages ${startPage}–${endPage}`;
	return `[Document: ${name}, ${pages}]`;
}

/** Tool previews can also receive partial content from a streaming tool. */
export type ToolOutputBlock =
	| VideoContent
	| { type: string; text?: string; data?: string; mimeType?: string; filename?: string; options?: DocumentOptions };

export function getTextOutput(result: { content: ToolOutputBlock[] } | undefined, showImages: boolean): string {
	if (!result) return "";

	const textBlocks: string[] = [];
	for (const part of result.content) {
		if (part.type === "text") textBlocks.push(part.text ?? "");
		else if (part.type === "document") textBlocks.push(documentLabel(part.filename ?? "", part.options));
		else if (part.type === "video") textBlocks.push(`[Video: ${part.mimeType ?? "video/unknown"}]`);
		else if (part.type === "audio") textBlocks.push(`[Audio: ${part.mimeType ?? "audio/unknown"}]`);
	}
	const imageBlocks = result.content.filter((c) => c.type === "image");

	let output = textBlocks.map((text) => sanitizeBinaryOutput(stripAnsi(text)).replace(/\r/g, "")).join("\n");

	const caps = getCapabilities();
	if (imageBlocks.length > 0 && (!caps.images || !showImages)) {
		const imageIndicators = imageBlocks
			.map((img) => {
				const mimeType = img.mimeType ?? "image/unknown";
				const dims =
					journalImagePreviews.get(img)?.dimensions ?? (img.data ? getImageDimensions(img.data, mimeType) : null);
				return imageFallback(mimeType, dims ?? undefined);
			})
			.join("\n");
		output = output ? `${output}\n${imageIndicators}` : imageIndicators;
	}

	return output;
}

export type ToolRenderResultLike<TDetails> = {
	content: InputContent[];
	details: TDetails;
};

const COLLAPSED_ARGS_CHARS = 100;

/** Parenthesized expand/collapse key hint: `(ctrl+o to expand)`. */
export function formatExpandKeyHint(theme: Theme, keyHint: KeybindingHints["keyHint"], action = "to expand"): string {
	return `${theme.fg("muted", "(")}${keyHint("app.tools.expand", action)}${theme.fg("muted", ")")}`;
}

/** Ellipsis line for hidden rows or items: `... (5 more lines, ctrl+o to expand)`. */
export function formatExpandMoreHint(theme: Theme, summary: string, keyHint: KeybindingHints["keyHint"]): string {
	return `${theme.fg("muted", `... (${summary},`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** Append styled tool output to `component`, showing all lines when expanded or a visual-line preview otherwise. */
export function appendToolOutputPreview(
	component: Container,
	output: string,
	options: {
		expanded: boolean;
		isError?: boolean;
		maxVisualLines: number;
		fullOutputPath?: string;
		theme: Theme;
		keyHint: KeybindingHints["keyHint"];
	},
): void {
	if (!output) return;
	const color = options.isError ? "error" : "toolOutput";
	const styled = replaceTabs(output)
		.split("\n")
		.map((line) => options.theme.fg(color, line))
		.join("\n");
	component.addChild(new Spacer(1));
	if (options.expanded) {
		component.addChild(new Text(styled, 0, 0));
		return;
	}
	component.addChild(
		new VisualLinePreview({
			text: styled,
			maxVisualLines: options.maxVisualLines,
			keep: "start",
			formatHint: (hidden) => formatExpandMoreHint(options.theme, `${hidden} more lines`, options.keyHint),
		}),
	);
	if (options.fullOutputPath) {
		component.addChild(new Text(options.theme.fg("muted", `Full output: ${options.fullOutputPath}`), 0, 0));
	}
}

/**
 * Generic tool call header: the title followed by the arguments. Collapsed, they are `key=value`
 * pairs on the title line, cut to {@link COLLAPSED_ARGS_CHARS}; cut arguments are followed by a row
 * that names the expand key. Expanded, each is a `key: value` line below the title, with strings
 * shown raw and continuation lines indented.
 */
export function formatToolCallWithArgs(
	title: string,
	args: unknown,
	theme: Theme,
	context: Pick<ToolRenderContext, "expanded" | "keyHint">,
): string {
	const header = theme.fg("toolTitle", theme.bold(title));
	if (args == null) return header;
	const entries =
		typeof args === "object" && !Array.isArray(args)
			? Object.entries(args)
			: ([["args", args]] as [string, unknown][]);
	if (entries.length === 0) return header;
	if (context.expanded) {
		const lines = entries.map(([key, value]) => {
			const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			return `  ${key}: ${replaceTabs(text).replace(/\r/g, "").split("\n").join("\n    ")}`;
		});
		return `${header}\n${theme.fg("muted", lines.join("\n"))}`;
	}
	const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");
	if (pairs.length <= COLLAPSED_ARGS_CHARS) return `${header} ${theme.fg("muted", pairs)}`;
	const preview = `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...`;
	return `${header} ${theme.fg("muted", preview)}\n${formatExpandKeyHint(theme, context.keyHint)}`;
}

/** Duration as `4.2s` below a minute, then `1m 30s` and `2h 3m 4s`. */
export function formatToolDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;

	const totalSeconds = Math.floor(seconds);
	const minutes = Math.floor(totalSeconds / 60);
	const remainder = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${remainder}s`;

	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

/** Renderer state of {@link startToolTimer} and {@link toolTimerText}, kept in `ToolRenderContext.state`. */
interface ToolTimerState {
	startedAt?: number;
	endedAt?: number;
	interval?: ReturnType<typeof setInterval>;
}

/** Start the row's clock once execution starts. Call from `renderCall`. */
export function startToolTimer(context: ToolRenderContext<ToolTimerState>): void {
	const state = context.state;
	if (context.executionStarted && state.startedAt === undefined) {
		state.startedAt = Date.now();
		state.endedAt = undefined;
	}
}

/** Clear any running elapsed-time interval stored in `ToolRenderContext.state`. */
export function disposeToolTimer(state: Record<string, unknown> | undefined): void {
	if (!state) return;
	const timerState = state as ToolTimerState;
	if (timerState.interval) {
		clearInterval(timerState.interval);
		timerState.interval = undefined;
	}
}

/**
 * The row's timing line, from `renderResult`: `Elapsed 4.2s` while the result is partial, redrawn
 * every second, and `Took 4.2s` once it is final. Undefined when the row has no start time and no
 * recorded duration.
 */
export function toolTimerText(context: ToolRenderContext<ToolTimerState>, isPartial: boolean): string | undefined {
	const state = context.state;
	if (state.startedAt !== undefined && isPartial && !state.interval) {
		state.interval = setInterval(() => context.invalidate(), 1000).unref();
	}
	if (!isPartial || context.isError) {
		state.endedAt ??= Date.now();
		if (state.interval) {
			clearInterval(state.interval);
			state.interval = undefined;
		}
	}
	// A final result's recorded duration wins: it is monotonic and survives reloads. The renderer's own clock is the
	// fallback for live progress and for results stored without one.
	if (!isPartial && context.durationMs !== undefined) return `Took ${formatToolDuration(context.durationMs)}`;
	if (state.startedAt === undefined) return undefined;
	const endTime = state.endedAt ?? Date.now();
	return `${isPartial ? "Elapsed" : "Took"} ${formatToolDuration(endTime - state.startedAt)}`;
}

export function invalidArgText(theme: Theme): string {
	return theme.fg("error", "[invalid arg]");
}

export function renderToolPath(
	rawPath: string | null,
	theme: Theme,
	cwd: string,
	options?: { emptyFallback?: string },
): string {
	if (rawPath === null) return invalidArgText(theme);
	const value = rawPath || options?.emptyFallback;
	if (!value) return theme.fg("toolOutput", "...");
	return linkPath(theme.fg("accent", shortenPath(value)), value, cwd);
}
