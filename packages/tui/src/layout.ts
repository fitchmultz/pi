import { LRUCache } from "lru-cache";
import type { ScrollView } from "./components/scroll-view.ts";
import { allocateStackSizes, visibleStackEntries } from "./components/stack.ts";
import { hasChildLayout, withDeferredScrollLayout } from "./image-visibility.ts";
import { getLayoutNode } from "./layout-node.ts";
import {
	cropImageLine,
	deferredSixelLine,
	getLayoutImage,
	getMaxImageRows,
	isImageLine,
	type LayoutImage,
} from "./terminal-image.ts";
import { type Component, CURSOR_MARKER, compositeTuiLine, getBoundedRender } from "./tui.ts";
import {
	extractAnsiCode,
	getActiveBackgroundAnsi,
	getGraphemeCellRange,
	sliceByColumn,
	visibleWidth,
} from "./utils.ts";

const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

export interface LayoutRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayoutBox {
	component: Component;
	rect: LayoutRect;
	clip: LayoutRect;
	children: LayoutBox[];
	parent?: LayoutBox;
	lines?: readonly string[];
	lineOffset?: number;
	scrollView?: ScrollView;
	scrollContentLines?: readonly string[];
	paintedScrollbarColumn?: number;
	layer: number;
}

/** Component output by width, as rendered for one layout frame. */
export type LayoutRenderCache = Map<Component, Map<number, readonly string[]>>;

export interface LayoutFrame {
	root: LayoutBox;
	width: number;
	height: number;
	lines: string[];
	sixel: "paint" | "defer";
	/** Includes reservation rows below each visible SIXEL anchor, even when cropped. */
	sixelRows?: Set<number>;
	primaryScrollView?: ScrollView;
	/** Output of every component this frame rendered; pass it to a later frame whose content did not change. */
	renderCache: LayoutRenderCache;
}

export interface ScrollbarGeometry {
	column: number;
	trackTop: number;
	trackHeight: number;
	thumbTop: number;
	thumbHeight: number;
	maxScrollTop: number;
}

interface LayoutContext {
	viewport: { width: number; height: number };
	renderCache: LayoutRenderCache;
	/** Output of an earlier frame with the same content; entries are copied into `renderCache` when used. */
	reusableOutput: LayoutRenderCache | undefined;
	requestRender: () => void;
	primaryScrollView: ScrollView | undefined;
}

function intersect(a: LayoutRect, b: LayoutRect): LayoutRect {
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	const right = Math.min(a.x + a.width, b.x + b.width);
	const bottom = Math.min(a.y + a.height, b.y + b.height);
	return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

function renderCached(context: LayoutContext, component: Component, width: number): readonly string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	let widths = context.renderCache.get(component);
	if (!widths) {
		widths = new Map<number, readonly string[]>();
		context.renderCache.set(component, widths);
	}
	let lines = widths.get(safeWidth);
	if (!lines) {
		lines = context.reusableOutput?.get(component)?.get(safeWidth) ?? component.render(safeWidth);
		widths.set(safeWidth, lines);
	}
	return lines;
}

function measureHeight(context: LayoutContext, component: Component, width: number): number {
	const bounded = getBoundedRender(component);
	if (bounded) return bounded.measureHeight(width);
	const node = getLayoutNode(component);
	if (node?.type !== "vstack") return renderCached(context, component, width).length;
	// Match VStack's intrinsic sizing without asking its children to paint before their final allocation.
	const entries = visibleStackEntries(node.entries, { width, height: Number.MAX_SAFE_INTEGER });
	const heights = entries.map((entry) =>
		entry.basis === "auto" || entry.basis === undefined
			? measureHeight(context, entry.component, width)
			: entry.basis,
	);
	const sizes = allocateStackSizes(entries, heights, undefined, node.gap);
	return sizes.reduce((total, size) => total + size, 0) + Math.max(0, entries.length - 1) * node.gap;
}

function measureWidth(context: LayoutContext, component: Component, width: number): number {
	return renderCached(context, component, width).reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
}

function withParent(box: LayoutBox, parent: LayoutBox): LayoutBox {
	box.parent = parent;
	return box;
}

function translateBox(box: LayoutBox, deltaY: number): void {
	box.rect.y += deltaY;
	for (const child of box.children) translateBox(child, deltaY);
}

function updateClips(box: LayoutBox, parentClip: LayoutRect): void {
	box.clip = intersect(parentClip, box.rect);
	for (const child of box.children) updateClips(child, box.clip);
}

function layoutComponent(
	context: LayoutContext,
	component: Component,
	x: number,
	y: number,
	width: number,
	height: number | undefined,
	clip: LayoutRect,
): LayoutBox {
	const safeWidth = Math.max(1, Math.floor(width));
	const node = getLayoutNode(component);
	if (!node) {
		const bounded = height === undefined ? undefined : getBoundedRender(component);
		const lines =
			bounded && height !== undefined
				? bounded.render(safeWidth, Math.max(0, Math.floor(height)))
				: renderCached(context, component, safeWidth);
		const allocatedHeight = height === undefined ? lines.length : Math.max(0, Math.floor(height));
		let lineOffset = 0;
		if (lines.length > allocatedHeight && allocatedHeight > 0) {
			const cursorLine = lines.findIndex((line) => line.includes(CURSOR_MARKER));
			if (cursorLine >= allocatedHeight) lineOffset = cursorLine - allocatedHeight + 1;
		}
		return {
			component,
			rect: { x, y, width: safeWidth, height: allocatedHeight },
			clip: intersect(clip, { x, y, width: safeWidth, height: allocatedHeight }),
			children: [],
			lines,
			lineOffset,
			layer: 0,
		};
	}

	if (node.type === "scroll") {
		const previousScrollTop = node.state.scrollTop;
		const contentWidth = node.state.getContentWidth(safeWidth);
		// Wrap the scroll child's layout in a deferred context only when the child
		// participates in the CHILD_LAYOUT protocol; opaque components passed directly
		// to ScrollView (e.g. anonymous render-only components in tests) keep eager
		// rendering so their images encode synchronously with no regressions.
		const layoutChild = () =>
			layoutComponent(context, node.component, x, y - previousScrollTop, contentWidth, undefined, clip);
		const childBox = hasChildLayout(node.component) ? withDeferredScrollLayout(layoutChild) : layoutChild();
		const contentHeight = childBox.rect.height;
		const viewportHeight = height === undefined ? contentHeight : Math.max(0, Math.floor(height));
		node.state.updateLayout(contentHeight, viewportHeight, context.requestRender, contentWidth);
		translateBox(childBox, previousScrollTop - node.state.scrollTop);
		const scrollView = node.state as ScrollView;
		if (node.state.primary || !context.primaryScrollView) context.primaryScrollView = scrollView;
		const rect = { x, y, width: safeWidth, height: viewportHeight };
		const childClip = intersect(clip, rect);
		const box: LayoutBox = {
			component,
			rect,
			clip: childClip,
			children: [childBox],
			scrollView,
			scrollContentLines: renderCached(context, node.component, contentWidth),
			layer: 0,
		};
		childBox.parent = box;
		updateClips(childBox, childClip);
		return box;
	}

	const entries = visibleStackEntries(node.entries, context.viewport);
	const gapTotal = Math.max(0, entries.length - 1) * node.gap;
	if (node.type === "vstack") {
		const intrinsicHeights = entries.map((entry) =>
			typeof entry.basis === "number" ? entry.basis : measureHeight(context, entry.component, safeWidth),
		);
		const sizes = allocateStackSizes(entries, intrinsicHeights, height, node.gap);
		const naturalHeight = sizes.reduce((sum, size) => sum + size, 0) + gapTotal;
		const allocatedHeight = height === undefined ? naturalHeight : Math.max(0, Math.floor(height));
		const rect = { x, y, width: safeWidth, height: allocatedHeight };
		const box: LayoutBox = {
			component,
			rect,
			clip: intersect(clip, rect),
			children: [],
			layer: 0,
		};
		let childY = y;
		for (let index = 0; index < entries.length; index++) {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, x, childY, safeWidth, sizes[index]!, box.clip),
					box,
				),
			);
			childY += sizes[index]! + node.gap;
		}
		return box;
	}

	const intrinsicWidths = entries.map((entry) =>
		typeof entry.basis === "number" ? entry.basis : measureWidth(context, entry.component, safeWidth),
	);
	const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, node.gap);
	const intrinsicHeights = entries.map((entry, index) =>
		measureHeight(context, entry.component, Math.max(1, widths[index]!)),
	);
	const allocatedHeight =
		height === undefined
			? intrinsicHeights.reduce((max, childHeight) => Math.max(max, childHeight), 0)
			: Math.max(0, height);
	const rect = { x, y, width: safeWidth, height: allocatedHeight };
	const box: LayoutBox = {
		component,
		rect,
		clip: intersect(clip, rect),
		children: [],
		layer: 0,
	};
	let childX = x;
	for (let index = 0; index < entries.length; index++) {
		const naturalChildHeight = intrinsicHeights[index]!;
		const childHeight = node.align === "stretch" ? allocatedHeight : Math.min(allocatedHeight, naturalChildHeight);
		let childY = y;
		if (node.align === "center") childY += Math.floor((allocatedHeight - childHeight) / 2);
		else if (node.align === "end") childY += allocatedHeight - childHeight;
		const childWidth = widths[index]!;
		if (childWidth === 0) {
			box.children.push({
				component: entries[index]!.component,
				rect: { x: childX, y: childY, width: 0, height: childHeight },
				clip: { x: childX, y: childY, width: 0, height: 0 },
				children: [],
				parent: box,
				layer: 0,
			});
		} else {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, childX, childY, childWidth, childHeight, box.clip),
					box,
				),
			);
		}
		childX += childWidth + node.gap;
	}
	return box;
}

interface ScrollbarRow {
	column: number;
	totalWidth: number;
	before: string;
	after: string;
	background: string;
	paddingBefore: string;
}

// The glyph can change on any frame, but slicing and styling the underlying row only depends on its
// text and the scrollbar geometry. Bound the cache like the visible-width cache in utils.ts.
const scrollbarRows = new LRUCache<string, ScrollbarRow>({ max: 512 });

function getScrollbarRow(line: string, column: number, totalWidth: number): ScrollbarRow {
	const cached = scrollbarRows.get(line);
	if (cached?.column === column && cached.totalWidth === totalWidth) return cached;

	const graphemeRange = getGraphemeCellRange(line, column);
	const start = graphemeRange?.start ?? column;
	const end = graphemeRange?.end ?? column + 1;
	const before = sliceByColumn(line, 0, start, true);
	const target = sliceByColumn(line, start, end - start, true);
	const after = sliceByColumn(line, end, Math.max(0, totalWidth - end), true);

	let targetPrefix = "";
	let targetIndex = 0;
	while (targetIndex < target.length) {
		const ansi = extractAnsiCode(target, targetIndex);
		if (!ansi) break;
		targetPrefix += ansi.code;
		targetIndex += ansi.length;
	}
	const row = {
		column,
		totalWidth,
		before: `${before}${" ".repeat(Math.max(0, start - visibleWidth(before)))}\x1b[0m\x1b]8;;\x07`,
		after: " ".repeat(Math.max(0, end - column - 1)) + after,
		background: targetPrefix ? getActiveBackgroundAnsi(targetPrefix) : "",
		paddingBefore: " ".repeat(Math.max(0, column - start)),
	};
	scrollbarRows.set(line, row);
	return row;
}

export function getScrollbarGeometry(box: LayoutBox, includeHiddenAuto = false): ScrollbarGeometry | undefined {
	if (!box.scrollView || box.rect.width <= 0 || box.rect.height <= 0) return undefined;

	const contentHeight = box.children[0]?.rect.height ?? box.scrollContentLines?.length ?? 0;
	const trackHeight = box.rect.height;
	const canRevealHiddenAuto = includeHiddenAuto && box.scrollView.scrollbar === "auto" && contentHeight > trackHeight;
	if (!box.scrollView.isScrollbarVisible && !canRevealHiddenAuto) return undefined;

	const minThumbHeight = Math.min(2, trackHeight);
	const thumbHeight = Math.max(
		minThumbHeight,
		Math.min(trackHeight, Math.round((trackHeight * trackHeight) / contentHeight)),
	);
	const maxScrollTop = Math.max(0, contentHeight - trackHeight);
	const maxThumbTop = trackHeight - thumbHeight;
	const thumbOffset = maxScrollTop === 0 ? 0 : Math.round((box.scrollView.scrollTop / maxScrollTop) * maxThumbTop);
	const column = box.rect.x + box.rect.width - 1;
	if (column < box.clip.x || column >= box.clip.x + box.clip.width) return undefined;

	return {
		column,
		trackTop: box.rect.y,
		trackHeight,
		thumbTop: box.rect.y + thumbOffset,
		thumbHeight,
		maxScrollTop,
	};
}

function paintScrollbar(box: LayoutBox, frame: LayoutFrame): void {
	const geometry = getScrollbarGeometry(box);
	if (!geometry || !box.scrollView) return;
	box.paintedScrollbarColumn = geometry.column;
	const { lines: screen, width: totalWidth } = frame;

	for (let offset = 0; offset < geometry.trackHeight; offset++) {
		const row = geometry.trackTop + offset;
		if (row < box.clip.y || row >= box.clip.y + box.clip.height || row < 0 || row >= screen.length) continue;
		// tmux 3.8a can flush two spaces beside a SIXEL as CR + EL, erasing the outer terminal's
		// whole image row. Unreleased tmux 264e749 forwards only the spaces.
		if (frame.sixelRows?.has(row)) continue;
		const isThumb = row >= geometry.thumbTop && row < geometry.thumbTop + geometry.thumbHeight;
		const replacement = isThumb
			? box.scrollView.scrollbarThumbStyle(box.scrollView.isScrollbarActive ? "█" : "┃")
			: box.scrollView.scrollbarTrackStyle("│");
		const line = screen[row] ?? "";
		if (isImageLine(line)) continue;
		const { before, after, background, paddingBefore } = getScrollbarRow(line, geometry.column, totalWidth);
		screen[row] =
			`${before}${box.scrollView.scrollbar === "always" ? "" : background}${paddingBefore}${replacement}${after}`;
	}
}

function visibleImageLine(frame: LayoutFrame, clip: LayoutRect, image: LayoutImage, anchor: number): string {
	const { line, rows } = image;
	const top = Math.max(clip.y, anchor);
	const bottom = Math.min(clip.y + clip.height, anchor + rows);
	if (image.kind === "sixel") {
		frame.sixelRows ??= new Set();
		for (let row = top; row < bottom; row++) frame.sixelRows.add(row);
		if (frame.sixel === "defer") return deferredSixelLine(image);
	}
	return bottom - top < rows ? cropImageLine(line, top - anchor, bottom - top) : line;
}

function paintBox(box: LayoutBox, frame: LayoutFrame, scrollbars: LayoutBox[]): void {
	const { lines: screen, width: totalWidth } = frame;
	if (box.lines) {
		const offset = box.lineOffset ?? 0;
		const firstRow = Math.max(box.rect.y, box.clip.y, 0);
		const lastRow = Math.min(box.rect.y + box.rect.height, box.clip.y + box.clip.height, screen.length);
		for (let row = firstRow; row < lastRow; row++) {
			const index = offset + row - box.rect.y;
			const sourceLine = box.lines[index];
			if (sourceLine === undefined) continue;
			const image = getLayoutImage(box.lines, index);
			const line = (image ? visibleImageLine(frame, box.clip, image, row) : sourceLine).replace(
				OSC133_ZONE_PREFIX,
				"",
			);
			// Fast path: a full-width box painting onto an untouched row can use the
			// source line reference directly. Compositing here would rebuild the row
			// string through ANSI/grapheme segmentation every frame; padding is
			// unnecessary because rows are written with erase-line and the final
			// width clamp still truncates over-wide lines.
			if (box.rect.x === 0 && box.rect.width >= totalWidth && (isImageLine(line) || !screen[row])) {
				screen[row] = line;
			} else {
				screen[row] = compositeTuiLine(screen[row] ?? "", line, box.rect.x, box.rect.width, totalWidth);
			}
		}
	}
	for (const child of box.children) paintBox(child, frame, scrollbars);

	if (box.scrollView && box.scrollContentLines && box.scrollView.scrollTop > 0 && box.clip.height > 0) {
		// Find the nearest image line above the viewport. Placeholder rows below an
		// image line may contain padding, borders, or side-by-side text, so the search
		// is bounded by the tallest registered image instead of by row content.
		const scrollTop = box.scrollView.scrollTop;
		const minRow = Math.max(0, scrollTop - getMaxImageRows());
		for (let imageRow = scrollTop - 1; imageRow >= minRow; imageRow--) {
			const image = getLayoutImage(box.scrollContentLines, imageRow);
			if (!image) continue;
			const anchor = box.rect.y + imageRow - scrollTop;
			if (anchor + image.rows > box.clip.y && box.rect.x === 0 && box.rect.width >= totalWidth) {
				screen[box.clip.y] = visibleImageLine(frame, box.clip, image, anchor);
			}
			break;
		}
	}

	if (box.scrollView?.isScrollbarVisible) scrollbars.push(box);
}

/**
 * Lay out and paint one frame.
 *
 * `reusableOutput` is an earlier frame's `renderCache`; its output is used instead of calling
 * `render()`. Pass it only when no component changed since that frame, e.g. when only a scroll
 * position moved: the frame then costs O(viewport) instead of re-rendering the whole scrollable
 * document. Each frame keeps only the output it used, so reuse never accumulates across frames.
 */
export function renderLayoutFrame(
	root: Component,
	width: number,
	height: number,
	requestRender: () => void,
	reusableOutput?: LayoutRenderCache,
	sixel: LayoutFrame["sixel"] = "paint",
): LayoutFrame {
	const safeWidth = Math.max(1, Math.floor(width));
	const safeHeight = Math.max(1, Math.floor(height));
	const renderCache: LayoutRenderCache = new Map();
	const context: LayoutContext = {
		viewport: { width: safeWidth, height: safeHeight },
		renderCache,
		reusableOutput,
		requestRender,
		primaryScrollView: undefined,
	};
	const rootBox = layoutComponent(context, root, 0, 0, safeWidth, safeHeight, {
		x: 0,
		y: 0,
		width: safeWidth,
		height: safeHeight,
	});
	const frame: LayoutFrame = {
		root: rootBox,
		width: safeWidth,
		height: safeHeight,
		lines: Array.from({ length: safeHeight }, () => ""),
		sixel,
		...(context.primaryScrollView === undefined ? {} : { primaryScrollView: context.primaryScrollView }),
		renderCache,
	};
	// An image in a later sibling can cover the same terminal rows as an earlier scrollbar.
	const scrollbars: LayoutBox[] = [];
	paintBox(rootBox, frame, scrollbars);
	for (const box of scrollbars) paintScrollbar(box, frame);
	return frame;
}

function containsPoint(rect: LayoutRect, x: number, y: number): boolean {
	return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

/** Return the visual hit path from the deepest component to the layout root. */
export function getLayoutBoxesAt(frame: LayoutFrame, x: number, y: number): LayoutBox[] {
	const result: Array<{ box: LayoutBox; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) return;
		result.push({ box, depth });
		for (const child of box.children) visit(child, depth + 1);
	};
	visit(frame.root, 0);
	result.sort((a, b) => b.box.layer - a.box.layer || b.depth - a.depth);
	return result.map(({ box }) => box);
}

export function getScrollViewBox(frame: LayoutFrame, scrollView: ScrollView): LayoutBox | undefined {
	const visit = (box: LayoutBox): LayoutBox | undefined => {
		if (box.scrollView === scrollView) return box;
		for (const child of box.children) {
			const match = visit(child);
			if (match) return match;
		}
		return undefined;
	};
	return visit(frame.root);
}

export function getScrollViewsAt(frame: LayoutFrame, x: number, y: number): ScrollView[] {
	const result: Array<{ scrollView: ScrollView; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) return;
		if (box.scrollView && containsPoint(box.rect, x, y)) result.push({ scrollView: box.scrollView, depth });
		for (const child of box.children) visit(child, depth + 1);
	};
	visit(frame.root, 0);
	result.sort((a, b) => b.depth - a.depth);
	return result.map((entry) => entry.scrollView);
}
