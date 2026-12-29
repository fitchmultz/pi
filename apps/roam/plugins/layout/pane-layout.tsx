// The pane layout (`PaneLayout`, the layout plugin's component; target §21): the host's panes, placed by its tree.
// Its form follows the 3-tier viewport shell (known before the first render): single-pane chips on `phone` (< 42rem),
// a comfortable 2-pane split on `tablet` / unfolded Fold 8 (42rem..72rem), and the full split grid on `desktop`
// (>= 72rem), with progressive-enhancement fold-crease alignment under Chrome 138+ `@media (horizontal-viewport-segments: 2)`.
// Each layout's own id (`data-pane-layout`) scopes its drops to its own groups.

import { useNarrowViewport, useViewportSegmentsPosture, useViewportTier } from "@earendil-works/pi-roam/v1/web";
import { type RefObject, useEffect, useId, useLayoutEffect, useRef } from "react";
import type { PaneLayoutProps } from "./contract.web.ts";
import { PaneChips } from "./pane-chips.tsx";
import { bodyOf, usePaneCommands } from "./pane-commands.tsx";
import styles from "./pane-layout.module.css";
import { PaneSplits } from "./pane-splits.tsx";
import { layoutShellFor } from "./responsive.ts";
import { groupOf, type PaneId, zoomedGroup } from "./tree.ts";

/** The layout: 3-tier responsive shell (`phone` chips, `tablet` 2-pane split, `desktop` full split grid). */
export function PaneLayout(props: PaneLayoutProps) {
	const id = useId();
	const root = useRef<HTMLDivElement>(null);
	const narrow = useNarrowViewport();
	const tier = useViewportTier();
	const posture = useViewportSegmentsPosture();
	const shell = layoutShellFor(tier, posture);
	useFoldInlineStart(root, shell.foldAligned);
	usePaneCommands(root, props, shell);
	useFocusFollows(root, props.focused);
	const { tree, focused, onChange } = props;
	const zoomed = zoomedGroup(tree);
	// The focus moved to a pane of another group of this tree: the zoom ends.
	const leftZoom = zoomed !== undefined && focused !== undefined && !zoomed.tabs.includes(focused);
	const inTree = focused !== undefined && groupOf(tree, focused) !== undefined;
	useEffect(() => {
		if (leftZoom && inTree) onChange({ kind: "zoom", pane: null });
	}, [leftZoom, inTree, onChange]);
	return (
		<div
			className={styles.layout}
			data-form={narrow ? "chips" : "split"}
			data-pane-layout={id}
			data-viewport-segments={shell.posture}
			data-viewport-tier={shell.tier}
			ref={root}
		>
			{narrow ? <PaneChips {...props} root={root} /> : <PaneSplits {...props} root={root} shell={shell} />}
		</div>
	);
}

/**
 * Publishes the top-level layout's viewport left offset as `--fold-layout-inline-start` while dual horizontal
 * viewport segments are active, so fold-aligned splits account for any docked sidebar beside the layout.
 */
function useFoldInlineStart(root: RefObject<HTMLDivElement | null>, active: boolean): void {
	useLayoutEffect(() => {
		const element = root.current;
		if (!active || element === null || element.closest("[data-pane-body]") !== null) return;
		const update = () => {
			const left = Math.max(0, Math.round(element.getBoundingClientRect().left));
			const value = `${left}px`;
			if (element.style.getPropertyValue("--fold-layout-inline-start") !== value) {
				element.style.setProperty("--fold-layout-inline-start", value);
			}
		};
		const observer = new ResizeObserver(update);
		observer.observe(element);
		update();
		return () => {
			observer.disconnect();
			element.style.removeProperty("--fold-layout-inline-start");
		};
	}, [root, active]);
}

/**
 * Moves the DOM's focus to the body of `focused` once the host focuses another pane, where the DOM's focus is on nothing
 * or in another pane's body of the layout at `root` (see the file's head); the new pane's body may come in a later
 * render, so the move waits for it while that pane stays focused.
 */
function useFocusFollows(root: RefObject<HTMLDivElement | null>, focused: PaneId | undefined): void {
	const followed = useRef(focused);
	useLayoutEffect(() => {
		const element = root.current;
		if (focused === followed.current || focused === undefined || element === null) return;
		const body = bodyOf(element, focused);
		if (body === undefined) return;
		followed.current = focused;
		const at = document.activeElement;
		const pane = at === null ? null : at.closest("[data-pane-body]");
		const nothing = at === null || at === document.body;
		const another = pane !== null && pane !== body && pane.closest("[data-pane-layout]") === element;
		if (nothing || another) body.focus({ preventScroll: true });
	});
}
