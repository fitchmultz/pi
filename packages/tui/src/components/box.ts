import { CHILD_LAYOUT, type ChildLayoutNode } from "../image-visibility.ts";
import {
	type ChildLines,
	type Component,
	dispatchMouseToChildLines,
	renderChildLines,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
} from "../tui.ts";
import { flattenLines, visibleWidth } from "../utils.ts";

type RenderCache = {
	childLines: readonly string[];
	width: number;
	bgSample: string | undefined;
	lines: string[];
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
		this.paddingX = paddingX;
		this.paddingY = paddingY;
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

	setBgFn(bgFn?: (text: string) => string): void {
		this.bgFn = bgFn;
		// Don't invalidate here - we'll detect bgFn changes by sampling output
	}

	setPaddingX(paddingX: number): void {
		this.paddingX = paddingX;
		this.invalidateCache();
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
		const contentWidth = Math.max(1, event.width - this.paddingX * 2);
		const contentY = event.y - this.paddingY;
		const contentX = event.x - this.paddingX;
		if (contentY < 0 || contentX < 0 || contentX >= contentWidth) return undefined;

		const layout =
			this.childLines?.width === contentWidth
				? this.childLines
				: renderChildLines(this.children, contentWidth, undefined);
		return dispatchMouseToChildLines(layout, { ...event, x: contentX, y: contentY, width: contentWidth });
	}

	render(width: number): readonly string[] {
		if (this.children.length === 0) {
			return [];
		}

		const contentWidth = Math.max(1, width - this.paddingX * 2);
		const leftPad = " ".repeat(this.paddingX);

		// Keep the child lines unpadded: unchanged children keep their line array, so the cache check
		// below is one identity comparison. Padding here would create new strings every frame.
		this.childLines = renderChildLines(this.children, contentWidth, this.childLines);
		const childLines = this.childLines.lines;

		if (childLines.length === 0) {
			return [];
		}

		// Check if bgFn output changed by sampling
		const bgSample = this.bgFn ? this.bgFn("test") : undefined;

		// Check cache validity
		const cache = this.cache;
		if (cache?.childLines === childLines && cache.width === width && cache.bgSample === bgSample) {
			return cache.lines;
		}

		// Apply background and padding
		const result: string[] = [];

		// Top padding
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.renderPaddedLine("", width));
		}

		// A styled callback can change content despite an unchanged sample. Keep its full-frame behavior.
		const rowCache = !this.bgFn && cache?.width === width && cache.bgSample === bgSample ? cache : undefined;

		// Content: unchanged rows at the same index already have the correct padding.
		for (let i = 0; i < childLines.length; i++) {
			const line = childLines[i]!;
			result.push(
				rowCache && rowCache.childLines[i] === line
					? rowCache.lines[result.length]!
					: this.renderPaddedLine(leftPad + line, width),
			);
		}

		// Bottom padding
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.renderPaddedLine("", width));
		}

		// Update cache
		flattenLines(result);
		this.cache = { childLines, width, bgSample, lines: result };

		return result;
	}

	[CHILD_LAYOUT](): ChildLayoutNode | undefined {
		if (!this.childLines) return undefined;
		return {
			paddingTop: this.paddingY,
			children: this.childLines.children,
			heights: this.childLines.parts.map((p) => p.length),
		};
	}

	/** Format one cache miss. Overrides must depend only on the line, width and box styling. */
	protected renderPaddedLine(line: string, width: number): string {
		const visLen = visibleWidth(line);
		const padNeeded = Math.max(0, width - visLen);
		const padded = line + " ".repeat(padNeeded);
		// Already padded to width, so apply the background directly instead of measuring the line again.
		return this.bgFn ? this.bgFn(padded) : padded;
	}
}
