// Immutable layout operations over the same PaneNode the session grid already stores.

import {
	activatePane,
	groupOf,
	groupsOf,
	keepPane,
	openSplit,
	type PaneGroup,
	type PaneId,
	type PaneNode,
	type PaneSplit,
	panesOf,
	paneTree,
	zoomPane,
} from "@earendil-works/pi-roam/v1/web/layout";

export type LayoutPreset = "single" | "columns" | "grid";

/** Match the arrangement of groups, independently of the divider positions. */
export function layoutPreset(tree: PaneNode): LayoutPreset | undefined {
	if (tree.kind === "group") {
		return "single";
	}
	if (isPair(tree, "row")) {
		return "columns";
	}
	if (tree.children.length !== 2) {
		return undefined;
	}
	const across = tree.direction === "row" ? "column" : "row";
	if (tree.children.every((child) => isPair(child, across))) {
		return "grid";
	}
	// With three sessions, the Grid preset has two above one full-width pane.
	const [top, bottom] = tree.children;
	return tree.direction === "column" && isPair(top, "row") && bottom.kind === "group" ? "grid" : undefined;
}

function isPair(tree: PaneNode, direction: PaneSplit["direction"]): boolean {
	return (
		tree.kind === "split" &&
		tree.direction === direction &&
		tree.children.length === 2 &&
		tree.children.every((child) => child.kind === "group")
	);
}

/** Equalize every divider, keeping the tabs, focus and pane identities as they are. */
export function equalize(tree: PaneNode): PaneNode {
	if (tree.kind === "group") {
		return tree;
	}
	return { ...tree, children: tree.children.map(equalize), sizes: tree.children.map(() => 1 / tree.children.length) };
}

/** Show up to four groups. All remaining tabs stay open, with the focused one still active. */
export function setLayout(tree: PaneNode, focused: PaneId, preset: LayoutPreset): PaneNode {
	const panes = panesOf(tree);
	if (preset === "single" || panes.length <= 1) {
		const group = groupOf(tree, focused) ?? groupsOf(tree)[0];
		const { zoomed: _zoomed, ...kept } = group;
		return { ...kept, tabs: panes, active: focused, pending: null };
	}
	// Prefer the focused and visible sessions as anchors without moving their panes ahead of their neighbours.
	const active = groupsOf(tree).flatMap((group) => (group.active === null ? [] : [group.active]));
	const chosen = new Set([...new Set([focused, ...active, ...panes])].slice(0, preset === "columns" ? 2 : 4));
	const anchors = panes.filter((pane) => chosen.has(pane));
	const lead = paneTree(anchors.slice(0, 1));
	let created: PaneNode = lead;
	// Every insertion immediately follows the lead, so build the other groups from the end.
	for (const pane of anchors.slice(1).reverse()) {
		created = openSplit(created, pane, lead.paneGroup, "right");
	}
	// The tabs between two anchors stay with the first, preserving the full order of panes.
	let start = 0;
	const groups: PaneGroup[] = [];
	for (const group of groupsOf(created)) {
		const next = anchors.at(groups.length + 1);
		const end = next === undefined ? panes.length : panes.indexOf(next, start);
		groups.push({ ...group, tabs: panes.slice(start, end) });
		start = end;
	}
	const top = layoutRow(groups.slice(0, 2));
	const below = groups.slice(2);
	return below.length === 0
		? top
		: {
				kind: "split",
				direction: "column",
				children: [top, ...(below.length === 1 ? below : [layoutRow(below)])],
				sizes: [0.5, 0.5],
			};
}

function layoutRow(children: readonly PaneGroup[]): PaneNode {
	return { kind: "split", direction: "row", children, sizes: children.map(() => 1 / children.length) };
}

export function rememberClosed(stack: readonly PaneId[], closed: readonly PaneId[]): readonly PaneId[] {
	return [...stack.filter((pane) => !closed.includes(pane)), ...closed];
}

/** Reopen the newest closed pane that isn't already open, without disturbing the current layout. */
export function reopenClosed(
	tree: PaneNode,
	focused: PaneId,
	stack: readonly PaneId[],
): { readonly tree: PaneNode; readonly pane: PaneId; readonly stack: readonly PaneId[] } | undefined {
	const pane = stack.findLast((closed) => groupOf(tree, closed) === undefined);
	const group = groupOf(tree, focused);
	if (pane === undefined || group === undefined) {
		return;
	}
	const reopened = openSplit(keepPane(zoomPane(tree, null), focused), pane, group.paneGroup, "right");
	return { tree: activatePane(reopened, pane), pane, stack: stack.slice(0, stack.lastIndexOf(pane)) };
}
