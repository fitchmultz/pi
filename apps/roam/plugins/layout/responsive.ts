// Responsive 3-tier shell rules (`phone` < 42rem, `tablet` 42rem..72rem, `desktop` >= 72rem) and dual-segment
// foldable posture helpers (`horizontal-viewport-segments: 2`) for the pane layout and app shell.
//
// Pure functions only: zero DOM access so breakpoint and tree-projection behavior is directly unit-tested in Node.

import type { ViewportSegmentsPosture, ViewportTier } from "@earendil-works/pi-roam/v1/web";
import {
	groupsOf,
	keepPanes,
	neighbourOf,
	type PaneDirection,
	type PaneGroup,
	type PaneGroupId,
	type PaneId,
	type PaneNode,
	type PaneSplit,
	zoomedGroup,
} from "./tree.ts";

/** High-level rendering form of `PaneLayout`: single-pane chips on phone, resizable splits from 42rem up. */
export type LayoutForm = "chips" | "split";

/** Resolved responsive shell configuration for the pane layout. */
export type LayoutShell = {
	readonly tier: ViewportTier;
	readonly form: LayoutForm;
	readonly posture: ViewportSegmentsPosture;
	/** Maximum simultaneous side-by-side groups shown without mutating the stored tree (`null` = unlimited). */
	readonly maxColumns: number | null;
	/** Whether top-level 2-pane horizontal splits should align along the hardware fold crease. */
	readonly foldAligned: boolean;
};

/** How the coding app's navigation rail presents itself for a viewport tier, fold posture, and pointer type. */
export type RailPresentation = "drawer" | "sidebar";

/** Minimum viewport width (48rem = 768px) required before docking a sidebar on fine-pointer tablet/narrow desktop screens. */
export const SIDEBAR_DOCK_MIN_REM = 48;

/** Resolves the pane layout's shell configuration from the 3-tier viewport class and viewport-segments posture. */
export function layoutShellFor(tier: ViewportTier, posture: ViewportSegmentsPosture): LayoutShell {
	switch (tier) {
		case "phone":
			return { tier, form: "chips", posture, maxColumns: 1, foldAligned: false };
		case "tablet":
			return {
				tier,
				form: "split",
				posture,
				maxColumns: 2,
				foldAligned: posture === "dual-horizontal",
			};
		case "desktop":
			return {
				tier,
				form: "split",
				posture,
				maxColumns: posture === "dual-horizontal" ? 2 : null,
				foldAligned: posture === "dual-horizontal",
			};
	}
}

/**
 * Resolves whether the app shell renders the navigation rail as a collapsible overlay drawer or a docked sidebar.
 *
 * - `phone` (< 42rem): always a collapsible drawer.
 * - `dual-horizontal` (Chrome 138+ `horizontal-viewport-segments: 2`): always a collapsible overlay drawer so a docked
 *   sidebar can never push panes into the fold crease or collapse the left segment.
 * - `tablet` (42rem..72rem): collapsible drawer below `48rem` (768px, e.g. unfolded Fold 8 at 717px) regardless of
 *   pointer type, and on touch/coarse-pointer tablets, so the full display stays dedicated to the reading canvas and
 *   2-pane split; docked sidebar only on fine-pointer windows `>= 48rem` (`fitsDockedSidebar === true`).
 * - `desktop` (>= 72rem, single segment): docked collapsible sidebar.
 */
export function railPresentationFor(
	tier: ViewportTier,
	posture: ViewportSegmentsPosture,
	coarsePointer: boolean,
	fitsDockedSidebar: boolean = tier === "desktop",
): RailPresentation {
	if (tier === "phone" || posture === "dual-horizontal") {
		return "drawer";
	}
	if (tier === "tablet" && (coarsePointer || !fitsDockedSidebar)) {
		return "drawer";
	}
	return "sidebar";
}

/** Whether `group` has at least one pane supplied by the host in `panes`. */
function groupShows(group: PaneGroup, panes: ReadonlyMap<PaneId, unknown>): boolean {
	return group.tabs.some((tab) => panes.has(tab));
}

/** The active pane `group` shows among `panes`, if any. */
function activePaneIn(group: PaneGroup, panes: ReadonlyMap<PaneId, unknown>): PaneId | undefined {
	if (group.active !== null && panes.has(group.active)) {
		return group.active;
	}
	return group.tabs.find((tab) => panes.has(tab));
}

/**
 * Projects `tree` into a comfortable 2-pane horizontal split when `shell.maxColumns === 2` (`tablet` 42rem..72rem or
 * `dual-horizontal` Fold 8 posture) and the tree currently shows 3 or more groups, without mutating the host's stored
 * tree. Trees with 1 or 2 shown groups, zoomed trees, and desktop single-segment layouts are returned unchanged.
 */
export function projectTreeForShell(
	tree: PaneNode,
	panes: ReadonlyMap<PaneId, unknown>,
	focused: PaneId | undefined,
	shell: LayoutShell,
): PaneNode {
	if (shell.maxColumns !== 2 || tree.kind === "group") {
		return tree;
	}
	const zoomed = zoomedGroup(tree);
	if (zoomed !== undefined && groupShows(zoomed, panes)) {
		return tree;
	}
	const shownGroups = groupsOf(tree).filter((group) => groupShows(group, panes));
	if (shownGroups.length <= 2) {
		return tree;
	}
	const focusedIndex =
		focused === undefined
			? 0
			: Math.max(
					0,
					shownGroups.findIndex((group) => group.tabs.includes(focused)),
				);
	const neighbourIndex = focusedIndex + 1 < shownGroups.length ? focusedIndex + 1 : focusedIndex - 1;
	const firstIndex = Math.min(focusedIndex, neighbourIndex);
	const secondIndex = Math.max(focusedIndex, neighbourIndex);
	const firstGroup = shownGroups.at(firstIndex);
	const secondGroup = shownGroups.at(secondIndex);
	if (firstGroup === undefined || secondGroup === undefined) {
		return tree;
	}
	return {
		kind: "split",
		direction: "row",
		children: [firstGroup, secondGroup],
		sizes: [0.5, 0.5],
	};
}

/**
 * Returns the active panes currently shown on screen for `visibleTree`, respecting a zoomed group in `tree`.
 * Projected-out groups stay mounted in `tree` for state retention but are excluded here so `usePaneShown()` reports
 * `false` for omitted groups.
 */
export function shownActivePanes(
	tree: PaneNode,
	visibleTree: PaneNode,
	panes: ReadonlyMap<PaneId, unknown>,
): readonly PaneId[] {
	const zoomed = zoomedGroup(tree);
	if (zoomed !== undefined) {
		const active = activePaneIn(zoomed, panes);
		if (active !== undefined) {
			return [active];
		}
	}
	return groupsOf(visibleTree).flatMap((group) => {
		const active = activePaneIn(group, panes);
		return active === undefined ? [] : [active];
	});
}

/**
 * Whether a rendered `PaneSplit` is the top-level 2-pane horizontal split eligible for CSS Viewport Segments
 * fold-crease alignment (`@media (horizontal-viewport-segments: 2)`).
 */
export function isFoldAlignedSplit(
	path: readonly number[],
	split: PaneSplit,
	shownCount: number,
	zoomed: PaneGroupId | undefined,
): boolean {
	return path.length === 0 && split.direction === "row" && shownCount === 2 && zoomed === undefined;
}

/**
 * Whether a divider in `split` must render as a passive (non-interactive) gutter rather than a draggable splitter:
 * - on a fold-aligned split in dual-segment posture (the hardware crease fixes the boundary), or
 * - on the top-level synthetic split produced by `projectTreeForShell` for a 3+ group tree (so dragging/arrow-keys
 *   cannot invisibly mutate stored desktop proportions).
 */
export function isPassiveDivider(
	path: readonly number[],
	split: PaneSplit,
	shownCount: number,
	zoomed: PaneGroupId | undefined,
	foldAligned: boolean,
	projected: boolean,
): boolean {
	if (path.length !== 0 || zoomed !== undefined) {
		return false;
	}
	if (projected) {
		return true;
	}
	return foldAligned && isFoldAlignedSplit(path, split, shownCount, zoomed);
}

/**
 * Resolves the directional neighbour for `focused` under `shell`:
 * - When `visibleTree === tree` (not projected), delegates directly to `neighbourOf(drawn, focused, direction)`.
 * - When `visibleTree !== tree` (3+ groups projected into a 2-pane horizontal strip), Left/Right step through adjacent
 *   shown groups in the full ordered list (`focusedIndex - 1` / `focusedIndex + 1`) so keyboard focus can walk back and
 *   forth across every group (`A <-> B <-> C`) while shifting the visible pair, and Up/Down return `undefined`.
 */
export function projectedNeighbourOf(
	tree: PaneNode,
	visibleTree: PaneNode,
	drawn: PaneNode,
	panes: ReadonlyMap<PaneId, unknown>,
	focused: PaneId,
	direction: PaneDirection,
): PaneGroup | undefined {
	if (visibleTree === tree) {
		return neighbourOf(drawn, focused, direction);
	}
	if (direction === "up" || direction === "down") {
		return undefined;
	}
	const pruned = keepPanes(tree, (pane) => panes.has(pane));
	if (pruned === null) {
		return undefined;
	}
	const shownGroups = groupsOf(pruned);
	const focusedIndex = shownGroups.findIndex((group) => group.tabs.includes(focused));
	if (focusedIndex === -1) {
		return undefined;
	}
	const targetIndex = direction === "left" ? focusedIndex - 1 : focusedIndex + 1;
	return targetIndex >= 0 && targetIndex < shownGroups.length ? shownGroups.at(targetIndex) : undefined;
}
