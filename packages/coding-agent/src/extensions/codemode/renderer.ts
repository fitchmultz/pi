import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
import { parseStreamingJson } from "@earendil-works/pi-ai/utils/json-parse";
import { Container, replaceControlCharacters, Spacer, Text } from "@earendil-works/pi-tui/primitives";
import type {
	BackgroundToolMessageDetails,
	KeybindingHints,
	MessageRenderOptions,
	ToolRenderContext,
	ToolRenderers,
	ToolRenderResultOptions,
} from "../../core/extensions/types.ts";
import type { CustomMessage } from "../../core/messages.ts";
import { CodeHighlighter, type Theme } from "../../core/theme/code.ts";
import {
	appendToolOutputPreview,
	formatExpandMoreHint,
	formatReadLineRange,
	getTextOutput,
	replaceTabs,
	shortenPath,
	startToolTimer,
	str,
	toolTimerText,
} from "../../core/tools/render-utils.ts";
import { VisualLinePreview } from "../../core/tools/visual-line-preview.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import type { CodemodeNestedCall, CodemodeToolDetails } from "./tool.ts";

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
const OUTPUT_PREVIEW_LINES = 5;
const SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time ([\d.]+) seconds\nOutput:\n/;
const BACKGROUND_HEADER = /^Background run [^\n]* (?:completed|failed)\.\r?\n/;
const CALL_STATUS = {
	running: { icon: "…", label: "running", color: "warning" },
	ok: { icon: "✓", label: "ok", color: "success" },
	error: { icon: "✗", label: "failed", color: "error" },
	cancelled: { icon: "⊘", label: "cancelled", color: "muted" },
} as const;

/** Shared between the call and result of the same tool row. */
interface CodemodeRenderState {
	scriptHighlighter?: CodeHighlighter;
	title?: Text;
	preview?: string;
}

function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

function title(theme: Theme): string {
	return theme.fg("toolTitle", theme.bold("codemode"));
}

function appendLabel(text: string, label: string, theme: Theme): string {
	return label === "" ? text : `${text}${theme.fg("muted", " · ")}${label}`;
}

function callSummary(calls: readonly CodemodeNestedCall[], theme: Theme): string {
	const names = new Set<string>();
	const counts: Record<CodemodeNestedCall["status"], number> = { running: 0, ok: 0, error: 0, cancelled: 0 };
	for (const call of calls) {
		names.add(call.name);
		counts[call.status]++;
	}
	const statuses = (["running", "error", "cancelled", "ok"] as const).flatMap((status) => {
		const { color, label } = CALL_STATUS[status];
		return counts[status] === 0 ? [] : [theme.fg(color, `${counts[status]} ${label}`)];
	});
	return appendLabel(theme.fg("accent", [...names].join(", ")), statuses.join(", "), theme);
}

function sourcePreview(code: string): string {
	const line =
		code
			.trimStart()
			.replace(/^\/\/ @options:[^\n]*(?:\n|$)/, "")
			.trimStart()
			.split("\n", 1)[0] ?? "";
	return argString(line.replace(/^\/\/\s*/, "")).trim();
}

function argString(value: unknown): string {
	return typeof value === "string" ? replaceControlCharacters(stripAnsi(value)) : "";
}

/** `execute.ts` records JSON prefixes, suffixed with `...` if cut, or a plain model ID. */
function callArguments(call: CodemodeNestedCall, expanded: boolean, theme: Theme): { summary: string; body: string } {
	const raw = call.args.trim();
	if (!raw.startsWith("{") && !raw.startsWith("[")) {
		return { summary: argString(raw), body: "" };
	}
	const cut = raw.endsWith("...");
	const parsed: unknown = parseStreamingJson(cut ? raw.slice(0, -3) : raw);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { summary: "…", body: "" };
	}
	const { command, action, path, file_path, ...rest } = parsed as Record<string, unknown>;
	const commandLines = typeof command === "string" ? replaceTabs(stripAnsi(command)).trimStart().split("\n") : [];
	const [first, ...remaining] = commandLines;
	const target = shortenPath(argString(file_path ?? path));
	const range = call.name === "read" ? formatReadLineRange(rest.offset, rest.limit) : "";
	const fields = [
		argString(first),
		argString(action),
		target === "" ? "" : theme.fg("accent", target) + theme.fg("warning", range),
	];
	for (const [key, value] of Object.entries(rest)) {
		if (value == null || (range !== "" && (key === "limit" || key === "offset"))) continue;
		if (typeof value === "object") {
			// A repaired prefix can invent closing brackets. Never present it as a complete value.
			if (expanded && !cut) fields.push(`${argString(key)}=${argString(JSON.stringify(value))}`);
		} else {
			fields.push(`${argString(key)}=${argString(String(value))}`);
		}
	}
	const body = expanded ? remaining.map(argString).join("\n") : "";
	if (body === "" && (cut || remaining.length > 0)) fields.push("…");
	return {
		summary: fields.filter((field) => field !== "").join(" "),
		body: cut && body !== "" ? `${body}…` : body,
	};
}

function formatCall(call: CodemodeNestedCall, expanded: boolean, theme: Theme): string {
	const { icon, color } = CALL_STATUS[call.status];
	const { summary, body } = callArguments(call, expanded, theme);
	const duration = call.durationMs;
	const timing =
		duration === undefined ? "" : duration < 1000 ? `${Math.round(duration)}ms` : `${(duration / 1000).toFixed(1)}s`;
	const tokens = [
		theme.fg(color, icon),
		theme.fg("toolTitle", call.name),
		summary === "" ? "" : theme.fg("toolOutput", summary),
		timing === "" ? "" : theme.fg("dim", timing),
		call.cost ? theme.fg("dim", formatCost(call.cost)) : "",
	];
	const lines = [tokens.filter((token) => token !== "").join(" ")];
	if (expanded && body !== "") {
		for (const line of body.split("\n")) lines.push(`    ${theme.fg("toolOutput", line)}`);
	}
	if (call.error) {
		const error = replaceTabs(stripAnsi(call.error)).split("\n");
		if (expanded) {
			for (const line of error) lines.push(`    ${theme.fg("error", argString(line))}`);
		} else if (summary === "") {
			lines[0] = `${lines[0]} ${theme.fg("error", argString(error[0]))}`;
		}
	}
	return lines.join("\n");
}

function appendCalls(
	component: Container,
	calls: readonly CodemodeNestedCall[],
	expanded: boolean,
	isPartial: boolean,
	theme: Theme,
	keyHint: KeybindingHints["keyHint"],
): void {
	if (calls.length === 0) return;
	component.addChild(new Spacer(1));
	if (expanded) {
		component.addChild(new Text(theme.fg("muted", `Calls (${calls.length})`), 0, 0));
		component.addChild(new Text(calls.map((call) => formatCall(call, true, theme)).join("\n"), 0, 0));
	} else {
		// Compact view keeps the first result row. Show active work or a caught failure there,
		// even when the call falls outside the recent tail.
		const priority =
			calls.findLast((call) => call.status === (isPartial ? "running" : "error")) ??
			calls.findLast((call) => call.status === "error" || call.status === "cancelled");
		const recent = calls.slice(-CALL_PREVIEW_COUNT);
		const shown =
			priority === undefined
				? recent
				: [priority, ...recent.filter((call) => call !== priority).slice(1 - CALL_PREVIEW_COUNT)];
		for (const call of shown) {
			component.addChild(
				new VisualLinePreview({ text: formatCall(call, false, theme), maxVisualLines: 1, keep: "start" }),
			);
		}
		if (shown.length < calls.length) {
			component.addChild(
				new Text(formatExpandMoreHint(theme, `${calls.length - shown.length} more calls`, keyHint), 0, 0),
			);
		}
	}
	const priced = calls.filter((call) => (call.cost ?? 0) !== 0);
	if (priced.length > 1) {
		const total = priced.reduce((sum, call) => sum + (call.cost ?? 0), 0);
		component.addChild(new Text(theme.fg("muted", `Model calls: ${formatCost(total)}`), 0, 0));
	}
}

function appendError(component: Container, preview: string | undefined, theme: Theme): void {
	const reason = getTextOutput({ content: [{ type: "text", text: preview }] }, false).trim();
	component.addChild(new Spacer(1));
	component.addChild(
		new VisualLinePreview({
			text: theme.fg("error", `✗ ${replaceTabs(reason) || "Script failed"}`),
			maxVisualLines: 1,
			keep: "start",
		}),
	);
}

function appendOutput(
	component: Container,
	output: string,
	options: Parameters<typeof appendToolOutputPreview>[2],
	showHeading: boolean,
): void {
	appendToolOutputPreview(
		component,
		output !== "" && options.expanded && showHeading ? `Output\n${output}` : output,
		options,
	);
}

export const codemodeRenderers: {
	renderCall: NonNullable<ToolRenderers["renderCall"]>;
	renderResult: (
		result: AgentToolResult<CodemodeToolDetails | undefined>,
		options: ToolRenderResultOptions,
		theme: Theme,
		context: ToolRenderContext,
	) => Container;
} = {
	renderCall(args, theme, context) {
		startToolTimer(context);
		const code = str((args as { code?: unknown } | undefined)?.code);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const state = context.state as CodemodeRenderState;
		state.preview = code === null ? "[invalid arg]" : sourcePreview(code);
		const preview = context.expanded ? "" : state.preview;
		state.title ??= new Text("", 0, 0);
		state.title.setText(
			appendLabel(title(theme), preview === "" ? "" : theme.fg(code === null ? "error" : "accent", preview), theme),
		);
		component.addChild(state.title);
		if (!code) return component;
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
		return component;
	},
	renderResult(result, options, theme, context) {
		const { expanded, isPartial } = options;
		const timer = toolTimerText(context, isPartial);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const { title: titleText, preview = "" } = context.state as CodemodeRenderState;
		const calls = result.details?.calls ?? [];
		if (!expanded && titleText !== undefined) {
			let header = title(theme);
			if (context.isError) header += ` ${theme.fg("error", "failed")}`;
			const label =
				calls.length > 0
					? callSummary(calls, theme)
					: appendLabel("", preview === "" ? "" : theme.fg("accent", preview), theme);
			header += calls.length > 0 ? ` ${label}` : label;
			titleText.setText(appendLabel(header, timer === undefined ? "" : theme.fg("muted", timer), theme));
		}

		const [first, ...rest] = result.content;
		const hasHeader = first?.type === "text" && SCRIPT_HEADER.exec(first.text)?.[0] === first.text;
		const output = isPartial
			? ""
			: getTextOutput({ content: hasHeader ? rest : result.content }, context.showImages).trim();
		if (context.isError && !isPartial && !expanded && hasHeader) {
			appendError(component, result.details?.errorPreview, theme);
		}
		appendCalls(component, calls, expanded, isPartial, theme, context.keyHint);
		appendOutput(
			component,
			output,
			{
				expanded,
				isError: context.isError,
				maxVisualLines: OUTPUT_PREVIEW_LINES,
				fullOutputPath: result.details?.fullOutputPath,
				theme,
				keyHint: context.keyHint,
			},
			hasHeader || calls.length > 0,
		);
		if (timer && (expanded || titleText === undefined)) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(theme.fg("muted", timer), 0, 0));
		}
		return component;
	},
};

export function codemodeBackgroundMessageRenderer(
	message: CustomMessage<BackgroundToolMessageDetails<CodemodeToolDetails>>,
	options: MessageRenderOptions,
	theme: Theme,
): Container {
	const component = new Container();
	const details = message.details;
	const isError = details?.isError ?? false;
	const calls = details?.resultDetails?.calls ?? [];
	const outcome = isError ? theme.fg("error", "failed") : theme.fg("success", "completed");
	const runId = details?.runId ? ` ${theme.fg("dim", details.runId)}` : "";
	const blocks =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const text = blocks
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("")
		.replace(BACKGROUND_HEADER, "");
	const header = SCRIPT_HEADER.exec(text);
	let heading = `${title(theme)} ${theme.fg("muted", "background")} ${outcome}${runId}`;
	if (!options.expanded && calls.length > 0) heading = appendLabel(heading, callSummary(calls, theme), theme);
	if (header?.[1] !== undefined) heading = appendLabel(heading, theme.fg("muted", `${header[1]}s`), theme);
	component.addChild(new Text(heading, 0, 0));
	if (isError && !options.expanded && header !== null) {
		appendError(component, details?.resultDetails?.errorPreview, theme);
	}
	appendCalls(component, calls, options.expanded, false, theme, options.keyHint);
	appendOutput(
		component,
		text.slice(header?.[0].length ?? 0).trim(),
		{
			expanded: options.expanded,
			isError,
			maxVisualLines: OUTPUT_PREVIEW_LINES,
			fullOutputPath: details?.resultDetails?.fullOutputPath,
			theme,
			keyHint: options.keyHint,
		},
		header !== null || calls.length > 0,
	);
	return component;
}
