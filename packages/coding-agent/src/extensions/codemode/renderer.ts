/**
 * Presentation for the codemode tool.
 *
 * The call shows the script; the result lists the nested tool calls with their status as they
 * run and the cost of its model calls, followed by the script output without the "Script completed"
 * header, and the time the script has been running (`Elapsed`) or took (`Took`), like bash rows.
 * Nested calls are not separate tool rows because they never reach the model as tool calls.
 */

import type { TextContent } from "@earendil-works/pi-ai";
import { Container, Spacer, Text } from "@earendil-works/pi-tui/primitives";
import type {
	BackgroundToolMessageDetails,
	KeybindingHints,
	MessageRenderOptions,
	ToolDefinition,
} from "../../core/extensions/types.ts";
import type { CustomMessage } from "../../core/messages.ts";
import { CodeHighlighter, type Theme } from "../../core/theme/code.ts";
import {
	appendToolOutputPreview,
	formatExpandMoreHint,
	getTextOutput,
	replaceTabs,
	startToolTimer,
	str,
	toolTimerText,
} from "../../core/tools/render-utils.ts";
import { VisualLinePreview } from "../../core/tools/visual-line-preview.ts";
import type { CodemodeNestedCall, CodemodeToolDetails } from "./tool.ts";

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
const OUTPUT_PREVIEW_LINES = 5;
const COLLAPSED_ARGS_CHARS = 80;
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
/** The session prefixes a completion with `Background run <run id> completed.`; the row states it. */
const BACKGROUND_HEADER = /^Background run [^\n]* (?:completed|failed)\.\r?\n/;

/** Renderer state of a codemode row. */
interface CodemodeRenderState {
	// Progress, timer ticks and expanding redraw the call, so the row keeps the script's highlighting.
	scriptHighlighter?: CodeHighlighter;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** Cents for larger amounts, two significant digits for the fractions of a cent classifier calls cost. */
function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

function statusIcon(call: CodemodeNestedCall, theme: Theme): string {
	switch (call.status) {
		case "running":
			return theme.fg("warning", "…");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
	}
}

function formatCall(call: CodemodeNestedCall, theme: Theme, expanded: boolean): string {
	const args =
		!expanded && call.args.length > COLLAPSED_ARGS_CHARS
			? `${call.args.slice(0, COLLAPSED_ARGS_CHARS - 3)}...`
			: call.args;
	const duration = formatDuration(call.durationMs);
	let line = `${statusIcon(call, theme)} ${theme.fg("toolTitle", call.name)}`;
	if (args) line += ` ${theme.fg("muted", args)}`;
	if (duration) line += ` ${theme.fg("dim", duration)}`;
	if (call.cost) line += ` ${theme.fg("dim", formatCost(call.cost))}`;
	if (expanded && call.error) line += `\n    ${theme.fg("error", call.error.split("\n").join("\n    "))}`;
	return line;
}

function callsBlock(
	calls: readonly CodemodeNestedCall[],
	expanded: boolean,
	theme: Theme,
	keyHint: KeybindingHints["keyHint"],
): string | undefined {
	if (calls.length === 0) return undefined;
	const shown = expanded ? calls : calls.slice(-CALL_PREVIEW_COUNT);
	const lines = shown.map((call) => formatCall(call, theme, expanded));
	if (shown.length < calls.length) {
		lines.unshift(formatExpandMoreHint(theme, `${calls.length - shown.length} earlier calls`, keyHint));
	}
	// Collapsed rows hide earlier calls, so the total covers every call.
	const priced = calls.filter((call) => call.cost);
	if (priced.length > 1) {
		const total = priced.reduce((sum, call) => sum + (call.cost ?? 0), 0);
		lines.push(theme.fg("muted", `Model calls: ${formatCost(total)}`));
	}
	return lines.join("\n");
}

export const codemodeRenderers: Pick<
	ToolDefinition<any, CodemodeToolDetails | undefined>,
	"renderCall" | "renderResult"
> = {
	renderCall(args, theme, context) {
		startToolTimer(context);
		// The code includes the `// @options:` line, so options show as part of the script.
		const code = str((args as { code?: unknown } | undefined)?.code);
		const title = theme.fg("toolTitle", theme.bold("codemode"));
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		if (code === null) {
			component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
			return component;
		}
		component.addChild(new Text(title, 0, 0));
		if (code) {
			const state = context.state as CodemodeRenderState;
			state.scriptHighlighter ??= new CodeHighlighter();
			const highlighted = state.scriptHighlighter
				.highlight(replaceTabs(code.replace(/\r/g, "").trimEnd()), "javascript")
				.join("\n");
			component.addChild(
				context.expanded
					? new Text(highlighted, 0, 0)
					: new VisualLinePreview({
							text: highlighted,
							maxVisualLines: CODE_PREVIEW_LINES,
							keep: "start",
							formatHint: (hidden) => formatExpandMoreHint(theme, `${hidden} more lines`, context.keyHint),
						}),
			);
		}
		return component;
	},
	renderResult(result, options, theme, context) {
		const timerText = toolTimerText(context, options.isPartial);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		// Drop the "Script completed\nWall time ...\nOutput:\n" header. Rejected input (invalid options)
		// has no header.
		const [first, ...rest] = result.content;
		const hasHeader = first?.type === "text" && SCRIPT_HEADER.test(first.text);
		const output = options.isPartial
			? ""
			: getTextOutput({ ...result, content: hasHeader ? rest : result.content }, context.showImages).trim();
		// Compact view keeps just the first result row. The script may have caught a nested error.
		if (context.isError && !options.isPartial && !options.expanded && hasHeader) {
			// The script can print the same label. Only trust a unique error with its entire tail intact:
			// truncateOutput can leave a printed label in the head and cut out the real error.
			const parts = output.split(/^Script error:/m, 3);
			const error = parts.length === 2 && !parts[1].includes(" tokens truncated…") ? parts[1].trimStart() : "";
			const reason = error.split("\n", 1)[0] || "Script failed";
			component.addChild(new Spacer(1));
			component.addChild(
				new VisualLinePreview({
					text: theme.fg("error", `✗ ${replaceTabs(reason)}`),
					maxVisualLines: 1,
					keep: "start",
				}),
			);
		}
		const block = callsBlock(result.details?.calls ?? [], options.expanded, theme, context.keyHint);
		if (block) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(block, 0, 0));
		}

		appendToolOutputPreview(component, output, {
			expanded: options.expanded,
			isError: context.isError,
			maxVisualLines: OUTPUT_PREVIEW_LINES,
			fullOutputPath: result.details?.fullOutputPath,
			theme,
			keyHint: context.keyHint,
		});
		if (timerText) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(theme.fg("muted", timerText), 0, 0));
		}
		return component;
	},
};

/** The completion message of a background script: the run, its nested calls, and the script output. */
export function codemodeBackgroundMessageRenderer(
	message: CustomMessage<BackgroundToolMessageDetails<CodemodeToolDetails>>,
	options: MessageRenderOptions,
	theme: Theme,
): Container {
	const component = new Container();
	const details = message.details;
	const outcome = details?.isError ? theme.fg("error", "failed") : theme.fg("success", "completed");
	const runId = details?.runId ? ` ${theme.fg("dim", details.runId)}` : "";
	component.addChild(
		new Text(
			`${theme.fg("toolTitle", theme.bold("codemode"))} ${theme.fg("muted", "background")} ${outcome}${runId}`,
			0,
			0,
		),
	);

	const block = callsBlock(details?.resultDetails?.calls ?? [], options.expanded, theme, options.keyHint);
	if (block) {
		component.addChild(new Spacer(1));
		component.addChild(new Text(block, 0, 0));
	}

	const blocks =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const texts = blocks.filter((block): block is TextContent => block.type === "text").map((block) => block.text);
	// The run header repeats the title line; the script's own header keeps its wall time. Result blocks
	// follow each other directly, their own newlines included.
	const output = replaceTabs(texts.join("").replace(BACKGROUND_HEADER, "")).trim();
	appendToolOutputPreview(component, output, {
		expanded: options.expanded,
		isError: details?.isError,
		maxVisualLines: OUTPUT_PREVIEW_LINES,
		theme,
		keyHint: options.keyHint,
	});
	return component;
}
