import { isRenderingForSelectionReader, SelectionSource, SourceText } from "../selection-source.ts";
import type { Component } from "../tui.ts";
import {
	applyBackgroundToLine,
	flattenLines,
	prepareTextPrefix,
	stripTerminalSequences,
	visibleWidth,
	wrapTextWithAnsi,
} from "../utils.ts";

/**
 * Text component - displays multi-line text with word wrapping
 */
export class Text implements Component {
	private text: string;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private customBgFn?: (text: string) => string;

	private cached?: {
		width: number;
		limit: number;
		forSelectionReader: boolean;
		prefix?: ReturnType<typeof prepareTextPrefix>;
		lines: string[];
		total: number;
	};
	// Source of the last render for a selection reader. Other renders leave it alone: that frame may still be selected.
	private selectionSource?: SelectionSource;

	constructor(text: string = "", paddingX: number = 1, paddingY: number = 1, customBgFn?: (text: string) => string) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.customBgFn = customBgFn;
	}

	setText(text: string): void {
		// Renderers often set the same text on every update; keep the wrapped lines then.
		if (text === this.text) return;
		this.text = text;
		this.cached = undefined;
	}

	setCustomBgFn(customBgFn?: (text: string) => string): void {
		this.customBgFn = customBgFn;
		this.cached = undefined;
	}

	setPaddingX(paddingX: number): void {
		this.paddingX = paddingX;
		this.invalidate();
	}

	invalidate(): void {
		this.cached = undefined;
	}

	render(width: number): readonly string[] {
		return this.renderPrefix(width, Infinity).lines;
	}

	/** Render the first `limit` rows and count all rows, retaining the full source for selection. */
	renderPrefix(width: number, limit: number): { readonly lines: readonly string[]; readonly total: number } {
		const forSelectionReader = isRenderingForSelectionReader();
		const cached = this.cached;
		if (cached?.width === width && cached.limit === limit && cached.forSelectionReader === forSelectionReader) {
			return cached;
		}

		// Don't render anything if there's no actual text
		if (!this.text || this.text.trim() === "") {
			if (forSelectionReader) this.selectionSource = undefined;
			this.cached = { width, limit, forSelectionReader, lines: [], total: 0 };
			return this.cached;
		}

		// Reduce margins when necessary so content and padding fit within the available width.
		const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - paddingX * 2);

		let prefix: ReturnType<typeof prepareTextPrefix> | undefined;
		let wrappedLines: string[];
		let total: number;
		if (limit >= 0 && limit < Infinity) {
			// A selection reader's source markers must never reach plain render callers.
			if (cached?.forSelectionReader === forSelectionReader) prefix = cached.prefix;
			prefix ??= prepareTextPrefix(this.prepareText(forSelectionReader));
			({ lines: wrappedLines, total } = prefix(contentWidth, limit));
		} else {
			wrappedLines = wrapTextWithAnsi(this.prepareText(forSelectionReader), contentWidth);
			total = wrappedLines.length;
		}

		// Add margins and background to each line
		const leftMargin = " ".repeat(paddingX);
		const rightMargin = " ".repeat(paddingX);
		const contentLines: string[] = [];

		for (const line of wrappedLines) {
			// Add margins
			const lineWithMargins = leftMargin + line + rightMargin;

			// Apply background if specified (this also pads to full width)
			if (this.customBgFn) {
				contentLines.push(applyBackgroundToLine(lineWithMargins, width, this.customBgFn));
			} else {
				// No background - just pad to width with spaces
				const visibleLen = visibleWidth(lineWithMargins);
				const paddingNeeded = Math.max(0, width - visibleLen);
				contentLines.push(lineWithMargins + " ".repeat(paddingNeeded));
			}
		}

		// Add top/bottom padding (empty lines)
		const emptyLine = " ".repeat(width);
		const emptyLines: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			const line = this.customBgFn ? applyBackgroundToLine(emptyLine, width, this.customBgFn) : emptyLine;
			emptyLines.push(line);
		}

		const padded = [...emptyLines, ...contentLines, ...emptyLines];
		const lines = padded.length > limit ? padded.slice(0, limit) : padded;
		const selectionSource = forSelectionReader ? this.selectionSource : undefined;
		const result = selectionSource?.wrap(lines) ?? lines;
		flattenLines(result);

		this.cached = { width, limit, forSelectionReader, prefix, lines: result, total: total + emptyLines.length * 2 };
		return this.cached;
	}

	private prepareText(forSelectionReader: boolean): string {
		const normalized = this.text.replace(/\r\n?/g, "\n").replace(/\t/g, "   ");
		if (!forSelectionReader) return normalized;
		this.selectionSource = new SelectionSource(stripTerminalSequences(this.text));
		return this.selectionSource.annotate(
			normalized,
			new SourceText(this.selectionSource.text).replace(/\r\n?/g, "\n").replace(/\t/g, "   "),
		);
	}
}
