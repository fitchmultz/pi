import { type Component, stripSelectionMetadata, Text, truncateToWidth } from "@earendil-works/pi-tui/primitives";

export interface VisualTruncateResult {
	visualLines: readonly string[];
	skippedCount: number;
}

/**
 * Return a styled visual-line snapshot. Its Text is discarded, so inside a fullscreen frame the lines are detached
 * from that Text's selection source. Retained components use Text directly to keep the source alive.
 */
export function truncateToVisualLines(
	text: string,
	maxVisualLines: number,
	width: number,
	paddingX = 0,
	keep: "start" | "end" = "end",
): VisualTruncateResult {
	const allLines = new Text(text, paddingX, 0).render(width).map(stripSelectionMetadata);
	const skippedCount = Math.max(0, allLines.length - maxVisualLines);
	if (skippedCount === 0) {
		return { visualLines: allLines, skippedCount };
	}
	const visualLines = keep === "start" ? allLines.slice(0, maxVisualLines) : allLines.slice(-maxVisualLines);
	return { visualLines, skippedCount };
}

export interface VisualLinePreviewOptions {
	/** Styled text; may contain newlines. */
	text: string;
	maxVisualLines: number;
	/** Which visual lines to keep. The hint goes before kept end lines and after kept start lines. */
	keep: "start" | "end";
	paddingX?: number;
	/** Styled hint line for the given number of hidden visual lines, or undefined to omit a hint line. */
	formatHint?: (hidden: number) => string;
}

/**
 * Collapsed tool output limited to a number of visual lines, like bash output. Limiting logical
 * lines instead lets a single long line (such as minified JSON) wrap across the whole screen.
 * Caches its lines, since it renders on every frame for every result in the transcript. The cache follows the
 * Text's own lines, so it changes whenever they do: for a new width, and between a fullscreen frame and other callers.
 */
export class VisualLinePreview implements Component {
	private readonly options: VisualLinePreviewOptions;
	private readonly text: Text;
	private cachedSource: readonly string[] | undefined;
	private cachedLines: readonly string[] = [];

	constructor(options: VisualLinePreviewOptions) {
		this.options = options;
		this.text = new Text(options.text, options.paddingX ?? 0, 0);
	}

	render(width: number): readonly string[] {
		const { maxVisualLines, keep, formatHint } = this.options;
		const { lines: source, total } = this.text.renderPrefix(width, keep === "start" ? maxVisualLines : Infinity);
		if (source !== this.cachedSource) {
			const skippedCount = Math.max(0, total - maxVisualLines);
			const lines = skippedCount > 0 && keep === "end" ? source.slice(-maxVisualLines) : source;
			if (skippedCount > 0 && formatHint) {
				const hint = truncateToWidth(formatHint(skippedCount), width, "...");
				this.cachedLines = keep === "start" ? [...lines, hint] : [hint, ...lines];
			} else {
				this.cachedLines = lines;
			}
			this.cachedSource = source;
		}
		return this.cachedLines;
	}

	invalidate(): void {
		this.text.invalidate();
		this.cachedSource = undefined;
	}
}
