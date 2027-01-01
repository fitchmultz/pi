/**
 * Presentation for the shell tools.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `bash.ts` spreads these into the shell
 * tool definition, so the tool's public shape is unchanged.
 */

import { Container, Spacer, Text } from "@earendil-works/pi-tui/primitives";
import { stripAnsi } from "../../../utils/ansi.ts";
import type { KeybindingHints, ToolRenderers, ToolRenderResultOptions } from "../../extensions/types.ts";
import { CodeHighlighter, type Theme } from "../../theme/code.ts";
import type { BashToolDetails } from "../bash.ts";
import {
	formatExpandMoreHint,
	getTextOutput,
	invalidArgText,
	startToolTimer,
	str,
	toolTimerText,
} from "../render-utils.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../truncate.ts";
import { VisualLinePreview } from "../visual-line-preview.ts";

const BASH_PREVIEW_LINES = 5;
export const BASH_UPDATE_THROTTLE_MS = 100;

class ShellCallText extends Text {
	readonly highlighter = new CodeHighlighter();
}

export function renderShellCommand(
	command: string,
	language: "bash" | "powershell",
	highlighter: CodeHighlighter,
	theme: Theme,
): string {
	if (command.includes("\x1b") || command.includes("\u009b")) {
		// Never mix a grammar's SGR with literal terminal sequences in the source.
		return theme.fg("toolTitle", stripAnsi(command).replaceAll("\x1b", "").replaceAll("\u009b", ""));
	}
	// Highlight.js 11.12's Bash grammar is quadratic on long word runs. Bound the parse, not the display.
	if (command.length > 16_384 || /(?:^|[\r\n])[^\r\n]{2049}/.test(command)) {
		return theme.fg("toolTitle", command);
	}
	return highlighter.highlight(command.replace(/\r\n?/g, "\n"), language).join("\n");
}

function rebuildBashResultRenderComponent(
	component: Container,
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: BashToolDetails;
	},
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
	timerText: string | undefined,
	keyHint: KeybindingHints["keyHint"],
): void {
	component.clear();

	let output = getTextOutput(result, showImages).trim();
	const truncation = result.details?.truncation;
	const fullOutputPath = result.details?.fullOutputPath;
	const fullOutputError = result.details?.fullOutputError;
	// The model's footer names the file or why it could not be saved; the warning below says the same.
	const footerMarker = fullOutputPath ?? fullOutputError;
	if (!options.isPartial && truncation?.truncated && footerMarker && output.endsWith("]")) {
		const footerStart = output.lastIndexOf("\n\n[");
		if (footerStart !== -1 && output.slice(footerStart).includes(footerMarker)) {
			output = output.slice(0, footerStart).trimEnd();
		}
	}

	if (output) {
		const styledOutput = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");

		if (options.expanded) {
			component.addChild(new Text(`\n${styledOutput}`, 0, 0));
		} else {
			component.addChild(new Spacer(1));
			component.addChild(
				new VisualLinePreview({
					text: styledOutput,
					maxVisualLines: BASH_PREVIEW_LINES,
					keep: "end",
					formatHint: (hidden) => formatExpandMoreHint(theme, `${hidden} earlier lines`, keyHint),
				}),
			);
		}
	}

	if (truncation?.truncated || fullOutputPath || fullOutputError) {
		const warnings: string[] = [];
		if (fullOutputPath) {
			warnings.push(`Full output: ${fullOutputPath}`);
		} else if (fullOutputError) {
			warnings.push(`Could not save the full output: ${fullOutputError}`);
		}
		if (truncation?.truncated) {
			if (truncation.truncatedBy === "lines") {
				warnings.push(`Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
			} else {
				warnings.push(
					`Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`,
				);
			}
		}
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
	}

	if (timerText) component.addChild(new Text(`\n${theme.fg("muted", timerText)}`, 0, 0));
}

type ShellRenderers = Required<Pick<ToolRenderers, "renderCall" | "renderResult">>;
const shellResultsByCall = new WeakMap<ShellRenderers["renderCall"], ShellRenderers["renderResult"]>();
const shellRenderers = new WeakSet<ShellRenderers[keyof ShellRenderers]>();

export function isBuiltInShellRenderer(renderer: ShellRenderers[keyof ShellRenderers]): boolean {
	return shellRenderers.has(renderer);
}

export function isBuiltInShellRendering(definition: ToolRenderers): boolean {
	return (
		definition.renderCall !== undefined &&
		definition.renderResult !== undefined &&
		shellResultsByCall.get(definition.renderCall) === definition.renderResult
	);
}

/** Bash and PowerShell share output rendering, but use different prompts and command grammars. */
export function createShellRenderers(prompt: string): ShellRenderers {
	const language = prompt === "PS>" ? "powershell" : "bash";
	const renderers: ShellRenderers = {
		renderCall(args, theme, context) {
			startToolTimer(context);
			const text =
				context.lastComponent instanceof ShellCallText ? context.lastComponent : new ShellCallText("", 0, 0);
			const rawArgs = args as { command?: unknown; timeout?: unknown } | undefined;
			const command = str(rawArgs?.command);
			const timeout = rawArgs?.timeout;
			let display: string;
			if (command === null) {
				display = invalidArgText(theme);
			} else if (command === "") {
				display = theme.fg("toolOutput", "...");
			} else {
				display = renderShellCommand(command, language, text.highlighter, theme);
			}
			const suffix = typeof timeout === "number" && timeout !== 0 ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
			text.setText(`${theme.fg("toolTitle", theme.bold(prompt))} ${display}${suffix}`);
			return text;
		},
		renderResult(result, options, theme, context) {
			const timerText = toolTimerText(context, options.isPartial);
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			rebuildBashResultRenderComponent(
				component,
				result,
				options,
				theme,
				context.showImages,
				timerText,
				context.keyHint,
			);
			return component;
		},
	};
	shellResultsByCall.set(renderers.renderCall, renderers.renderResult);
	shellRenderers.add(renderers.renderCall);
	shellRenderers.add(renderers.renderResult);
	return renderers;
}
