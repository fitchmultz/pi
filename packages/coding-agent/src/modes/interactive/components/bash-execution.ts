/**
 * Component for displaying bash command execution with streaming output.
 */

import {
	CHILD_LAYOUT,
	type ChildLayoutNode,
	Container,
	Loader,
	Spacer,
	Text,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { bashTruncationNote } from "../../../core/messages.ts";
import { CodeHighlighter } from "../../../core/theme/code.ts";
import { theme } from "../../../core/theme/theme.ts";
import { formatExpandKeyHint } from "../../../core/tools/render-utils.ts";
import { renderShellCommand } from "../../../core/tools/renderers/bash.ts";
import { DEFAULT_MAX_BYTES, sliceTail, type TruncationResult, truncateTail } from "../../../core/tools/truncate.ts";
import { VisualLinePreview } from "../../../core/tools/visual-line-preview.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { handledMouseTarget } from "./compact-preview.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

// Preview line limit when not expanded (matches tool execution behavior)
const PREVIEW_LINES = 20;
// Keep past the byte budget even when the cut skips a surrogate pair or truncation drops a final newline.
const DISPLAY_TAIL_UNITS = DEFAULT_MAX_BYTES + 3;

export class BashExecutionComponent extends Container {
	private command: string;
	private outputLines: string[] = [];
	private lastNonblankLine = -1;
	private displayTail = "";
	private clippedNonblankPrefix = false;
	private status: "running" | "complete" | "cancelled" | "error" = "running";
	private exitCode: number | undefined = undefined;
	private loader: Loader;
	private truncationResult?: TruncationResult;
	private fullOutputPath?: string;
	private fullOutputError?: string;
	private expanded = false;
	private compactView: boolean;
	// The collapsed compact card. `lines` follow the lines its Texts return, so they change with them: between a
	// fullscreen frame and other callers, as well as for a new width.
	private compactPreview?: {
		width: number;
		components: Text[];
		sources: (readonly string[])[];
		lines: readonly string[];
	};
	private contentContainer: Container;
	private readonly commandHighlighter = new CodeHighlighter();
	private readonly headerText: Text;
	private compactCommand = "";
	/** `dim` marks `!!` commands, whose output is excluded from the model context. */
	private readonly colorKey: "dim" | "bashMode";
	private outputPad: number;

	constructor(command: string, ui: TUI, excludeFromContext = false, outputPad = 1, compactView = false) {
		super();
		this.command = command;
		this.compactView = compactView;
		this.colorKey = excludeFromContext ? "dim" : "bashMode";
		this.outputPad = outputPad;
		this.headerText = new Text("", this.outputPad, 0);
		const borderColor = (str: string) => theme.fg(this.colorKey, str);

		// Add spacer
		this.addChild(new Spacer(1));

		// Top border
		this.addChild(new DynamicBorder(borderColor));

		// Content container (holds dynamic content between borders)
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		this.loader = new Loader(
			ui,
			(spinner) => theme.fg(this.colorKey, spinner),
			(text) => theme.fg("muted", text),
			`Running... (${keyText("app.interrupt")} to cancel)`, // Plain text for loader
		);

		// Bottom border
		this.addChild(new DynamicBorder(borderColor));

		this.updateCommand();
		this.updateDisplay();
	}

	/**
	 * Set whether the output is expanded (shows full output) or collapsed (preview only).
	 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	getActivityStatus(): "running" | "complete" | "cancelled" | "error" {
		return this.status;
	}

	setCompactView(compactView: boolean): void {
		this.compactView = compactView;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (!this.compactView) return super.handleMouse(event);
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.setExpanded(!this.expanded);
		return handledMouseTarget(this, event);
	}

	override render(width: number): readonly string[] {
		if (!this.compactView || this.expanded) return super.render(width);
		const preview = this.compactPreview?.width === width ? this.compactPreview : this.createCompactPreview(width);
		this.compactPreview = preview;
		const sources = preview.components.map((component) => component.render(width));
		if (sources.some((lines, index) => lines !== preview.sources[index])) {
			preview.sources = sources;
			preview.lines = sources.flat();
		}
		return preview.lines;
	}

	override [CHILD_LAYOUT](): ChildLayoutNode | undefined {
		if (this.compactView && !this.expanded && this.compactPreview) {
			return {
				paddingTop: 0,
				children: this.compactPreview.components,
				heights: this.compactPreview.sources.map((lines) => lines.length),
			};
		}
		return super[CHILD_LAYOUT]();
	}

	private createCompactPreview(width: number): NonNullable<BashExecutionComponent["compactPreview"]> {
		const command = this.compactCommand;
		const status =
			this.status === "running"
				? theme.fg("muted", "Running...")
				: this.status === "cancelled"
					? theme.fg("warning", "(cancelled)")
					: this.status === "error"
						? theme.fg("error", `(exit ${this.exitCode})`)
						: "";
		const output = this.outputLines[this.lastNonblankLine] ?? "";
		const detail = [status, output ? theme.fg("muted", output) : ""].filter(Boolean).join(" ");
		const components = (detail ? [command, detail] : [command]).map(
			(line) => new Text(truncateToWidth(line, Math.max(1, width - this.outputPad * 2)), this.outputPad, 0),
		);
		return { width, components, sources: [], lines: [] };
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.headerText.setPaddingX(outputPad);
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateCommand();
		this.updateDisplay();
	}

	private updateCommand(): void {
		const prompt = theme.fg(this.colorKey, theme.bold("$"));
		const command = renderShellCommand(this.command, "bash", this.commandHighlighter, theme);
		const header = `${prompt} ${command}`;
		this.headerText.setText(header);
		// Highlight before folding whitespace so line comments don't color the rest of the preview.
		this.compactCommand = header.replace(/\s+/g, " ");
	}

	appendOutput(chunk: string): void {
		// Strip ANSI codes and normalize line endings
		// Note: binary data is already sanitized in tui-renderer.ts executeBashCommand
		const clean = stripAnsi(chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");

		// Retain all normalized output for getOutput(), and track the compact summary without rescanning it.
		const newLines = clean.split("\n");
		const startLine = Math.max(0, this.outputLines.length - 1);
		const lastNonblank = newLines.findLastIndex((line) => /\S/u.test(line));
		if (lastNonblank >= 0) this.lastNonblankLine = startLine + lastNonblank;
		if (this.outputLines.length > 0) {
			// Append first chunk to last line (incomplete line continuation)
			this.outputLines[startLine] += newLines[0];
			for (let i = 1; i < newLines.length; i++) this.outputLines.push(newLines[i]);
		} else {
			this.outputLines = newLines;
		}

		const output = this.displayTail + clean;
		if (output.length > DISPLAY_TAIL_UNITS * 2) {
			this.displayTail = sliceTail(output, DISPLAY_TAIL_UNITS);
			const cut = output.length - this.displayTail.length;
			const lastNewline = output.lastIndexOf("\n", cut - 1);
			this.clippedNonblankPrefix =
				(lastNewline === -1 && this.clippedNonblankPrefix) || /\S/u.test(output.slice(lastNewline + 1, cut));
		} else {
			this.displayTail = output;
		}
		this.updateDisplay();
	}

	setComplete(
		exitCode: number | undefined,
		cancelled: boolean,
		truncationResult?: TruncationResult,
		fullOutputPath?: string,
		fullOutputError?: string,
	): void {
		this.exitCode = exitCode;
		this.status = cancelled
			? "cancelled"
			: exitCode !== 0 && exitCode !== undefined && exitCode !== null
				? "error"
				: "complete";
		this.truncationResult = truncationResult;
		this.fullOutputPath = fullOutputPath;
		this.fullOutputError = fullOutputError;

		// Stop loader
		this.loader.stop();

		this.updateDisplay();
	}

	private updateDisplay(): void {
		this.compactPreview = undefined;
		// Preserve truncateTail's treatment of overlong nonblank lines followed by blank lines. The marker
		// is outside the byte budget; only the blank-line check can see it.
		const contextTruncation = truncateTail(this.clippedNonblankPrefix ? `x${this.displayTail}` : this.displayTail);

		// Get the lines to potentially display (after context truncation)
		const availableLines = contextTruncation.content ? contextTruncation.content.split("\n") : [];

		// Apply preview truncation based on expanded state
		const previewLogicalLines = availableLines.slice(-PREVIEW_LINES);
		const hiddenLineCount = availableLines.length - previewLogicalLines.length;

		// Rebuild content container
		this.contentContainer.clear();

		// Command header
		this.contentContainer.addChild(this.headerText);

		// Output
		if (availableLines.length > 0) {
			if (this.expanded) {
				// Show all lines
				const displayText = availableLines.map((line) => theme.fg("muted", line)).join("\n");
				this.contentContainer.addChild(new Text(`\n${displayText}`, this.outputPad, 0));
			} else {
				const styledOutput = previewLogicalLines.map((line) => theme.fg("muted", line)).join("\n");
				this.contentContainer.addChild(
					new VisualLinePreview({
						text: `\n${styledOutput}`,
						maxVisualLines: PREVIEW_LINES,
						keep: "end",
						paddingX: this.outputPad,
					}),
				);
			}
		}

		// Loader or status
		if (this.status === "running") {
			this.contentContainer.addChild(this.loader);
		} else {
			const statusParts: string[] = [];

			// Show how many lines are hidden (collapsed preview)
			if (hiddenLineCount > 0) {
				if (this.expanded) {
					statusParts.push(formatExpandKeyHint(theme, keyHint, "to collapse"));
				} else {
					statusParts.push(
						`${theme.fg("muted", `... ${hiddenLineCount} more lines `)}${formatExpandKeyHint(theme, keyHint)}`,
					);
				}
			}

			if (this.status === "cancelled") {
				statusParts.push(theme.fg("warning", "(cancelled)"));
			} else if (this.status === "error") {
				statusParts.push(theme.fg("error", `(exit ${this.exitCode})`));
			}

			// Add truncation warning (context truncation, not preview truncation)
			const wasTruncated = this.truncationResult?.truncated || contextTruncation.truncated;
			if (wasTruncated) {
				statusParts.push(
					theme.fg(
						"warning",
						bashTruncationNote({ fullOutputPath: this.fullOutputPath, fullOutputError: this.fullOutputError }),
					),
				);
			}

			if (statusParts.length > 0) {
				this.contentContainer.addChild(new Text(`\n${statusParts.join("\n")}`, this.outputPad, 0));
			}
		}
	}

	/**
	 * Get the raw output for creating BashExecutionMessage.
	 */
	getOutput(): string {
		return this.outputLines.join("\n");
	}

	/**
	 * Get the command that was executed.
	 */
	getCommand(): string {
		return this.command;
	}
}
