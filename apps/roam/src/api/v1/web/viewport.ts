// The page's viewport form (target §18): a 3-tier responsive shell (`phone` < 48rem, `tablet` 48rem..72rem,
// `desktop` >= 72rem), the compatibility `useNarrowViewport()` predicate (< 48rem), and progressive-enhancement
// detection for the Chrome 138+ CSS Viewport Segments API (`horizontal-viewport-segments: 2`). The viewport needs no
// measuring: its media queries answer synchronously before the first render, and nothing is drawn by a guess.

import { useSyncExternalStore } from "react";

/** The three responsive viewport tiers: phone (< 48rem), tablet / unfolded foldable (48rem..72rem), desktop (>= 72rem). */
export type ViewportTier = "phone" | "tablet" | "desktop";

/** Whether the viewport is a single continuous surface or split horizontally across two hardware segments (e.g. Fold 8). */
export type ViewportSegmentsPosture = "single" | "dual-horizontal";

/** Breakpoint thresholds in root `rem` units (48rem = 768px, 72rem = 1152px at default 16px root text size). */
export const VIEWPORT_BREAKPOINTS = {
	tabletRem: 48,
	desktopRem: 72,
} as const;

/** Canonical media query strings for the 3-tier responsive shell and Chrome 138 Viewport Segments posture. */
export const VIEWPORT_QUERIES = {
	phone: "(width < 48rem)",
	desktop: "(width >= 72rem)",
	dualHorizontalSegments: "(horizontal-viewport-segments: 2)",
} as const;

/** A single viewport segment rectangle, matching the geometry exposed by `window.viewport.segments`. */
export type ViewportSegmentRect = {
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
};

/** Dual-segment horizontal fold geometry: segment widths, hinge gap, right segment offset, and normalized shares. */
export type FoldSplitGeometry = {
	readonly leftWidth: number;
	readonly hingeWidth: number;
	readonly rightLeft: number;
	readonly rightWidth: number;
	readonly totalWidth: number;
	readonly leftShare: number;
	readonly rightShare: number;
};

/** Derives the 3-tier viewport class from the `(width < 48rem)` and `(width >= 72rem)` query matches. */
export function viewportTierFromMatches(narrow: boolean, desktop: boolean): ViewportTier {
	if (narrow) return "phone";
	return desktop ? "desktop" : "tablet";
}

/** Classifies a viewport width in CSS pixels against the 48rem / 72rem tier boundaries. */
export function viewportTierForWidth(widthPx: number, rootFontSizePx = 16): ViewportTier {
	const fontSize = Number.isFinite(rootFontSizePx) && rootFontSizePx > 0 ? rootFontSizePx : 16;
	const rem = widthPx / fontSize;
	if (rem < VIEWPORT_BREAKPOINTS.tabletRem) return "phone";
	if (rem < VIEWPORT_BREAKPOINTS.desktopRem) return "tablet";
	return "desktop";
}

/**
 * Computes side-by-side dual-segment fold geometry from two horizontally arranged viewport segments. Returns
 * `undefined` when there are not exactly two valid non-overlapping horizontal segments.
 */
export function foldSplitGeometry(segments: readonly ViewportSegmentRect[]): FoldSplitGeometry | undefined {
	if (segments.length !== 2) return undefined;
	const [first, second] = segments;
	if (first === undefined || second === undefined) return undefined;
	const ordered = first.left <= second.left ? ([first, second] as const) : ([second, first] as const);
	const [leftSeg, rightSeg] = ordered;
	if (leftSeg.width <= 0 || rightSeg.width <= 0 || leftSeg.height <= 0 || rightSeg.height <= 0) return undefined;
	const leftRight = leftSeg.left + leftSeg.width;
	// Two segments stacked vertically share the same horizontal span rather than lying side by side.
	if (rightSeg.left < leftRight) return undefined;
	const hingeWidth = rightSeg.left - leftRight;
	const totalWidth = rightSeg.left + rightSeg.width - leftSeg.left;
	if (totalWidth <= 0) return undefined;
	const contentWidth = leftSeg.width + rightSeg.width;
	return {
		leftWidth: leftSeg.width,
		hingeWidth,
		rightLeft: rightSeg.left,
		rightWidth: rightSeg.width,
		totalWidth,
		leftShare: leftSeg.width / contentWidth,
		rightShare: rightSeg.width / contentWidth,
	};
}

/** Whether the viewport is narrower than 48rem now, following it as it crosses. */
export function useNarrowViewport(): boolean {
	return useSyncExternalStore(subscribe, isNarrow);
}

/** The active 3-tier viewport class (`phone` < 48rem, `tablet` 48rem..72rem, `desktop` >= 72rem). */
export function useViewportTier(): ViewportTier {
	return useSyncExternalStore(subscribeTier, currentTier);
}

/**
 * Whether the viewport currently has two horizontal hardware segments (`(horizontal-viewport-segments: 2)` in
 * Chrome 138+). Gracefully returns `"single"` in browsers without Viewport Segments API support.
 */
export function useViewportSegmentsPosture(): ViewportSegmentsPosture {
	return useSyncExternalStore(subscribeSegments, currentSegmentsPosture);
}

/** Below 48rem of the viewport. */
const NARROW = "(width < 48rem)";

/** Whether the viewport is narrow now. */
function isNarrow(): boolean {
	return narrowQuery().matches;
}

/** Subscribes `changed` to the viewport crossing 48rem. */
function subscribe(changed: () => void): () => void {
	const list = narrowQuery();
	list.addEventListener("change", changed);
	return () => list.removeEventListener("change", changed);
}

/** The current 3-tier viewport class. */
function currentTier(): ViewportTier {
	return viewportTierFromMatches(narrowQuery().matches, desktopQuery().matches);
}

/** Subscribes `changed` to the viewport crossing 48rem or 72rem. */
function subscribeTier(changed: () => void): () => void {
	const narrow = narrowQuery();
	const desktop = desktopQuery();
	narrow.addEventListener("change", changed);
	desktop.addEventListener("change", changed);
	return () => {
		narrow.removeEventListener("change", changed);
		desktop.removeEventListener("change", changed);
	};
}

/** The current viewport segments posture. */
function currentSegmentsPosture(): ViewportSegmentsPosture {
	return dualHorizontalSegmentsQuery().matches ? "dual-horizontal" : "single";
}

/** Subscribes `changed` to dual horizontal viewport segment posture changes. */
function subscribeSegments(changed: () => void): () => void {
	const segments = dualHorizontalSegmentsQuery();
	segments.addEventListener("change", changed);
	return () => segments.removeEventListener("change", changed);
}

/**
 * The page's one query for 48rem, made on first use (never at import: `/v1/web` is imported in Node too), so a render
 * reads it without making another and every subscriber listens on the same one.
 */
let query: MediaQueryList | undefined;

/** The page's query, made at its first use. */
function narrowQuery(): MediaQueryList {
	query ??= matchMedia(NARROW);
	return query;
}

/** The page's one query for 72rem, made on first use. */
let desktopMedia: MediaQueryList | undefined;

function desktopQuery(): MediaQueryList {
	desktopMedia ??= matchMedia(VIEWPORT_QUERIES.desktop);
	return desktopMedia;
}

/** The page's one query for dual horizontal viewport segments, made on first use. */
let dualSegmentsMedia: MediaQueryList | undefined;

function dualHorizontalSegmentsQuery(): MediaQueryList {
	dualSegmentsMedia ??= matchMedia(VIEWPORT_QUERIES.dualHorizontalSegments);
	return dualSegmentsMedia;
}
