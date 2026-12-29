// The page's viewport form (target §18): a 3-tier responsive shell (`phone` < 48rem, `tablet` 48rem..72rem,
// `desktop` >= 72rem), the compatibility `useNarrowViewport()` predicate (< 48rem), and progressive-enhancement
// detection for the Chrome 138+ CSS Viewport Segments API (`horizontal-viewport-segments: 2`). The viewport needs no
// measuring: its media queries answer synchronously before the first render, and nothing is drawn by a guess.

import { useSyncExternalStore } from "react";

/** The three responsive viewport tiers: phone (< 48rem), tablet / unfolded foldable (48rem..72rem), desktop (>= 72rem). */
export type ViewportTier = "phone" | "tablet" | "desktop";

/** Whether the viewport is a single continuous surface or split horizontally across two hardware segments (e.g. Fold 8). */
export type ViewportSegmentsPosture = "single" | "dual-horizontal";

/** Breakpoint thresholds in CSS media-query `rem` units (48rem = 768px, 72rem = 1152px at initial 16px basis). */
export const VIEWPORT_BREAKPOINTS = {
	tabletRem: 48,
	desktopRem: 72,
} as const;

/** Canonical media query strings for the 3-tier responsive shell, pointer coarseness, and Viewport Segments posture. */
export const VIEWPORT_QUERIES = {
	phone: "(width < 48rem)",
	desktop: "(width >= 72rem)",
	dualHorizontalSegments: "(horizontal-viewport-segments: 2)",
	coarsePointer: "(pointer: coarse)",
} as const;

/** CSS media queries always resolve `rem` against the browser's initial 16px font size, never the page's root scale. */
const MEDIA_QUERY_REM_PX = 16;

/** Derives the 3-tier viewport class from the `(width < 48rem)` and `(width >= 72rem)` query matches. */
export function viewportTierFromMatches(narrow: boolean, desktop: boolean): ViewportTier {
	if (narrow) return "phone";
	return desktop ? "desktop" : "tablet";
}

/**
 * Classifies a viewport width in CSS pixels against the 48rem / 72rem media-query boundaries (`rem` in CSS media
 * queries always uses the browser's initial 16px basis, matching `useViewportTier()` even when text size scales).
 */
export function viewportTierForWidth(widthPx: number): ViewportTier {
	const rem = widthPx / MEDIA_QUERY_REM_PX;
	if (rem < VIEWPORT_BREAKPOINTS.tabletRem) return "phone";
	if (rem < VIEWPORT_BREAKPOINTS.desktopRem) return "tablet";
	return "desktop";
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

/** Whether the primary pointing device is coarse (touch on phones, tablets, and unfolded foldables). */
export function useCoarsePointer(): boolean {
	return useSyncExternalStore(subscribeCoarsePointer, isCoarsePointer);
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

/** Whether the primary pointing device is coarse now. */
function isCoarsePointer(): boolean {
	return coarsePointerQuery().matches;
}

/** Subscribes `changed` to coarse-pointer capability changes. */
function subscribeCoarsePointer(changed: () => void): () => void {
	const pointer = coarsePointerQuery();
	pointer.addEventListener("change", changed);
	return () => pointer.removeEventListener("change", changed);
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

/** The page's one query for coarse-pointer touch input, made on first use. */
let coarsePointerMedia: MediaQueryList | undefined;

function coarsePointerQuery(): MediaQueryList {
	coarsePointerMedia ??= matchMedia(VIEWPORT_QUERIES.coarsePointer);
	return coarsePointerMedia;
}
