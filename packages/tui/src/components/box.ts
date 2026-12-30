import { CHILD_LAYOUT, type ChildLayoutNode } from "../image-visibility.ts";
import {
	type ChildLines,
	type Component,
	dispatchMouseToChildLines,
	RENDERED_CHILD_LINES,
	renderChildLines,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
} from "../tui.ts";
import { paddedLineWidths, truncateToWidth, visibleWidth } from "../utils.ts";

type RenderCache = {
	childLines: ChildLines;
	width: number;
	lines: string[];
	padded?: WeakMap<readonly string[], string[]>;
};

/**
 * Box component - a container that applies padding and background to all children
 */
export class Box implements Component {
	children: Component[] = [];
	private paddingX: number;
	private paddingY: number;
	private bgFn?: (text: string) => string;

	// Cache for rendered output
	private cache?: RenderCache;
	private childLines?: ChildLines;

	constructor(paddingX = 1, paddingY = 1, bgFn?: (text: string) => string) {
		this.paddingX = Number.isFinite(paddingX) ? Math.max(0, Math.floor(paddingX)) : 0;
		this.paddingY = Number.isFinite(paddingY) ? Math.max(0, Math.floor(paddingY)) : 0;
		this.bgFn = bgFn;
	}

	addChild(component: Component): void {
		this.children.push(component);
		this.invalidateCache();
	}

	removeChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index !== -1) {
			this.children.splice(index, 1);
			this.invalidateCache();
		}
	}

	clear(): void {
		this.children = [];
		this.invalidateCache();
	}

	/**
	 * Set the background function and paint the lines again, like Text.setCustomBgFn(). A function whose output changes
	 * without being set again, such as one reading the theme, needs invalidate().
	 */
	setBgFn(bgFn?: (text: string) => string): void {
		this.bgFn = bgFn;
		this.cache = undefined;
	}

	setPaddingX(paddingX: number): void {
		this.paddingX = Number.isFinite(paddingX) ? Math.max(0, Math.floor(paddingX)) : 0;
		this.invalidateCache();
	}

	private getEffectivePaddingX(width: number): number {
		const maxPaddingX = Math.max(0, Math.floor((width - 1) / 2));
		return Math.min(this.paddingX, maxPaddingX);
	}

	private invalidateCache(): void {
		this.cache = undefined;
		this.childLines = undefined;
	}

	invalidate(): void {
		this.invalidateCache();
		for (const child of this.children) {
			child.invalidate?.();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		const safeWidth = Math.max(0, Math.floor(event.width));
		if (safeWidth === 0) return undefined;
		const paddingX = this.getEffectivePaddingX(safeWidth);
		const contentWidth = Math.max(1, safeWidth - paddingX * 2);
		const contentY = event.y - this.paddingY;
		const contentX = event.x - paddingX;
		if (contentY < 0 || contentX < 0 || contentX >= contentWidth) return undefined;

		const layout =
			this.childLines?.width === contentWidth
				? this.childLines
				: renderChildLines(this.children, contentWidth, undefined);
		return dispatchMouseToChildLines(layout, { ...event, x: contentX, y: contentY, width: contentWidth });
	}

	render(width: number): readonly string[] {
		if (this.children.length === 0) {
			this.childLines = undefined;
			return [];
		}

		const safeWidth = Math.max(0, Math.floor(width));
		const paddingX = this.getEffectivePaddingX(safeWidth);
		const contentWidth = Math.max(1, safeWidth - paddingX * 2);

		// Keep the child lines unpadded: unchanged children keep their line array, so the cache check
		// below is one identity comparison. Padding here would create new strings every frame.
		const childLines = renderChildLines(this.children, contentWidth, this.childLines);
		this.childLines = childLines;

		if (childLines.height === 0) {
			return [];
		}

		// Calling bgFn here to detect a theme change cost a string per box per frame, which added up over the tool rows of
		// a long transcript; theme changes invalidate() instead.
		const cache = this.cache;
		if (cache?.childLines === childLines && cache.width === safeWidth) {
			return cache.lines;
		}

		// Apply background and padding
		const leftPad = " ".repeat(paddingX);
		const result: string[] = [];

		// Top padding
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.renderPaddedLine("", safeWidth, 0));
		}

		// A background function can depend on other rows, so repaint the whole styled box on a cache miss.
		const previous = !this.bgFn && cache?.width === safeWidth ? cache : undefined;
		// Padding changes clear the cache. Key by line array so a growing sibling can move a whole
		// block without repainting it. Keep row reuse inside the one block that's still streaming.
		const padded =
			!this.bgFn && this.renderPaddedLine === Box.prototype.renderPaddedLine
				? (previous?.padded ?? new WeakMap<readonly string[], string[]>())
				: undefined;
		// A subclass can distinguish identical rows at different positions. Preserve its original
		// same-position reuse, including when siblings share the same array.
		const positional = !padded && previous ? previous.childLines.joinLines() : undefined;
		const contentStart = result.length;
		const paint = (layout: ChildLines, prior?: ChildLines) => {
			for (let i = 0; i < layout.entries.length; i++) {
				const entry = layout.entries[i]!;
				const old = prior?.entries[i];
				if (entry.kind === "nested") {
					paint(entry.childLines, old?.kind === "nested" ? old.childLines : undefined);
					continue;
				}
				const hit = padded?.get(entry.lines);
				if (hit) {
					for (const line of hit) result.push(line);
					continue;
				}
				const cells = paddedLineWidths.get(entry.lines);
				const used = cells === undefined ? undefined : leftPad.length + cells;
				const oldLines = old?.kind === "lines" ? old.lines : undefined;
				const rows = oldLines && padded?.get(oldLines);
				const start = result.length;
				for (let row = 0; row < entry.lines.length; row++) {
					const line = entry.lines[row]!;
					if (positional && positional[result.length - contentStart] === line) {
						result.push(previous!.lines[result.length]!);
						continue;
					}
					result.push(
						rows && oldLines[row] === line ? rows[row]! : this.renderPaddedLine(leftPad + line, safeWidth, used),
					);
				}
				padded?.set(entry.lines, result.slice(start));
			}
		};
		paint(childLines, previous?.childLines);

		// Bottom padding
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.renderPaddedLine("", safeWidth, 0));
		}

		// Update cache
		this.cache = { childLines, width: safeWidth, lines: result, padded };

		return result;
	}

	[CHILD_LAYOUT](): ChildLayoutNode | undefined {
		return this.childLines?.layout(this.paddingY);
	}

	[RENDERED_CHILD_LINES](): ChildLines | undefined {
		return this.paddingY === 0 ? this.childLines : undefined;
	}

	/** Format one cache miss. Overrides must depend only on the line, width and box styling. */
	protected renderPaddedLine(line: string, width: number, visLen = visibleWidth(line)): string {
		const safeWidth = Math.max(0, Math.floor(width));
		let content = line;
		let contentWidth = visLen;
		if (contentWidth > safeWidth) {
			content = truncateToWidth(line, safeWidth, "");
			contentWidth = visibleWidth(content);
		}
		const padNeeded = Math.max(0, safeWidth - contentWidth);
		const padded = content + " ".repeat(padNeeded);
		// Already padded to width, so apply the background directly instead of measuring the line again.
		const rendered = this.bgFn ? this.bgFn(padded) : padded;
		Number(rendered); // Flatten the new string once, not every cached row on every frame.
		return rendered;
	}
}
