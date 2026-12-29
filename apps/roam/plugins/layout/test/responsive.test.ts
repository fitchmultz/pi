// Pure unit tests for the pane layout's 3-tier responsive shell (`phone` / `tablet` / `desktop`), comfortable
// 2-pane tablet projection, `usePaneShown` omission tracking, passive fold/projected dividers, directional focus
// alignment on projected trees, and rail presentation (`responsive.ts`).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	isFoldAlignedSplit,
	isPassiveDivider,
	layoutShellFor,
	projectedNeighbourOf,
	projectTreeForShell,
	railPresentationFor,
	shownActivePanes,
} from "../responsive.ts";
import { groupsOf, type PaneId, type PaneNode, type PaneSplit, panesOf, paneTree, parsePaneTree } from "../tree.ts";

/** Parses a fixture pane tree through `parsePaneTree` (the real trust boundary) without unsafe casts. */
function fixtureTree(raw: unknown): PaneNode {
	const parsed = parsePaneTree(raw);
	assert.ok(parsed !== undefined, "valid fixture pane tree");
	return parsed;
}

function fixtureSplit(raw: unknown): PaneSplit {
	const parsed = fixtureTree(raw);
	assert.equal(parsed.kind, "split");
	return parsed;
}

const TWO_COLUMNS = fixtureSplit({
	kind: "split",
	direction: "row",
	children: [
		{ kind: "group", paneGroup: "g1", tabs: ["p1"], active: "p1", pending: null },
		{ kind: "group", paneGroup: "g2", tabs: ["p2"], active: "p2", pending: null },
	],
	sizes: [0.35, 0.65],
});

const THREE_COLUMNS = fixtureSplit({
	kind: "split",
	direction: "row",
	children: [
		{ kind: "group", paneGroup: "g1", tabs: ["p1"], active: "p1", pending: null },
		{ kind: "group", paneGroup: "g2", tabs: ["p2"], active: "p2", pending: null },
		{ kind: "group", paneGroup: "g3", tabs: ["p3"], active: "p3", pending: null },
	],
	sizes: [0.33, 0.34, 0.33],
});

const GRID_2X2 = fixtureSplit({
	kind: "split",
	direction: "column",
	children: [
		{
			kind: "split",
			direction: "row",
			children: [
				{ kind: "group", paneGroup: "g1", tabs: ["p1"], active: "p1", pending: null },
				{ kind: "group", paneGroup: "g2", tabs: ["p2"], active: "p2", pending: null },
			],
			sizes: [0.5, 0.5],
		},
		{
			kind: "split",
			direction: "row",
			children: [
				{ kind: "group", paneGroup: "g3", tabs: ["p3"], active: "p3", pending: null },
				{ kind: "group", paneGroup: "g4", tabs: ["p4"], active: "p4", pending: null },
			],
			sizes: [0.5, 0.5],
		},
	],
	sizes: [0.5, 0.5],
});

function required<T>(value: T | undefined, label: string): T {
	assert.ok(value !== undefined, label);
	return value;
}

const gridPanes = panesOf(GRID_2X2);
const P1 = required(gridPanes.at(0), "p1");
const P2 = required(gridPanes.at(1), "p2");
const P3 = required(gridPanes.at(2), "p3");
const P4 = required(gridPanes.at(3), "p4");

const gridGroups = groupsOf(GRID_2X2);
const G1 = required(gridGroups.at(0), "g1").paneGroup;
const G2 = required(gridGroups.at(1), "g2").paneGroup;
const G3 = required(gridGroups.at(2), "g3").paneGroup;
const G4 = required(gridGroups.at(3), "g4").paneGroup;

function panesMap(ids: readonly PaneId[]): ReadonlyMap<PaneId, true> {
	return new Map(ids.map((id) => [id, true] as const));
}

await describe("layout responsive shell", async () => {
	await describe("layoutShellFor", async () => {
		await it("maps phone, tablet, and desktop tiers across single and dual-horizontal postures", () => {
			assert.deepEqual(layoutShellFor("phone", "single"), {
				tier: "phone",
				form: "chips",
				posture: "single",
				maxColumns: 1,
				foldAligned: false,
			});
			assert.deepEqual(layoutShellFor("tablet", "single"), {
				tier: "tablet",
				form: "split",
				posture: "single",
				maxColumns: 2,
				foldAligned: false,
			});
			assert.deepEqual(layoutShellFor("tablet", "dual-horizontal"), {
				tier: "tablet",
				form: "split",
				posture: "dual-horizontal",
				maxColumns: 2,
				foldAligned: true,
			});
			assert.deepEqual(layoutShellFor("desktop", "single"), {
				tier: "desktop",
				form: "split",
				posture: "single",
				maxColumns: null,
				foldAligned: false,
			});
			assert.deepEqual(layoutShellFor("desktop", "dual-horizontal"), {
				tier: "desktop",
				form: "split",
				posture: "dual-horizontal",
				maxColumns: 2,
				foldAligned: true,
			});
		});
	});

	await describe("railPresentationFor", async () => {
		await it("uses a collapsible drawer on phone, touch tablet, and dual-horizontal foldables, and a docked sidebar on fine-pointer single-segment screens", () => {
			assert.equal(railPresentationFor("phone", "single", true), "drawer");
			assert.equal(railPresentationFor("phone", "single", false), "drawer");
			assert.equal(railPresentationFor("tablet", "single", true), "drawer"); // unfolded Fold 8 / touch tablet
			assert.equal(railPresentationFor("tablet", "dual-horizontal", false), "drawer"); // dual-segment emulator/posture
			assert.equal(railPresentationFor("tablet", "dual-horizontal", true), "drawer"); // Fold 8 dual-segment
			assert.equal(railPresentationFor("desktop", "dual-horizontal", false), "drawer"); // large dual-segment foldable
			assert.equal(railPresentationFor("tablet", "single", false), "sidebar"); // narrow mouse desktop window
			assert.equal(railPresentationFor("desktop", "single", false), "sidebar");
			assert.equal(railPresentationFor("desktop", "single", true), "sidebar");
		});
	});

	await describe("projectTreeForShell", async () => {
		await it("returns desktop single-segment, single-group, and 2-group trees unchanged", () => {
			const single = paneTree([P1, P2]);
			const tablet = layoutShellFor("tablet", "single");
			const desktop = layoutShellFor("desktop", "single");
			assert.equal(projectTreeForShell(single, panesMap([P1, P2]), P1, tablet), single);
			assert.equal(projectTreeForShell(TWO_COLUMNS, panesMap([P1, P2]), P1, tablet), TWO_COLUMNS);
			assert.equal(projectTreeForShell(THREE_COLUMNS, panesMap([P1, P2, P3]), P2, desktop), THREE_COLUMNS);
			assert.equal(projectTreeForShell(GRID_2X2, panesMap([P1, P2, P3, P4]), P3, desktop), GRID_2X2);
		});

		await it("projects 3-column and 2x2 desktop trees into a 2-pane split centered on the focused group on tablet without mutating the source tree", () => {
			const tablet = layoutShellFor("tablet", "single");
			const allThree = panesMap([P1, P2, P3]);

			const onFirst = projectTreeForShell(THREE_COLUMNS, allThree, P1, tablet);
			assert.equal(onFirst.kind, "split");
			assert.equal(onFirst.direction, "row");
			assert.deepEqual(
				groupsOf(onFirst).map((each) => each.paneGroup),
				[G1, G2],
			);

			const onMiddle = projectTreeForShell(THREE_COLUMNS, allThree, P2, tablet);
			assert.deepEqual(
				groupsOf(onMiddle).map((each) => each.paneGroup),
				[G2, G3],
			);

			const onLast = projectTreeForShell(THREE_COLUMNS, allThree, P3, tablet);
			assert.deepEqual(
				groupsOf(onLast).map((each) => each.paneGroup),
				[G2, G3],
			);

			// Original desktop tree stays intact with all 3 groups.
			assert.deepEqual(
				groupsOf(THREE_COLUMNS).map((each) => each.paneGroup),
				[G1, G2, G3],
			);

			// 2x2 grid projects to a clean 2-pane row on dual-horizontal fold posture; directional focus matches screen.
			const dual = layoutShellFor("tablet", "dual-horizontal");
			const allFour = panesMap([P1, P2, P3, P4]);
			const projectedGrid = projectTreeForShell(GRID_2X2, allFour, P4, dual);
			assert.equal(projectedGrid.kind, "split");
			assert.equal(projectedGrid.direction, "row");
			assert.deepEqual(
				groupsOf(projectedGrid).map((each) => each.paneGroup),
				[G3, G4],
			);
			assert.equal(projectedNeighbourOf(GRID_2X2, projectedGrid, projectedGrid, allFour, P4, "left")?.paneGroup, G3);
			assert.equal(projectedNeighbourOf(GRID_2X2, projectedGrid, projectedGrid, allFour, P4, "up"), undefined);
		});

		await it("walks keyboard focus back and forth across projected groups (A -> B -> Left returns to A)", () => {
			const tablet = layoutShellFor("tablet", "single");
			const allThree = panesMap([P1, P2, P3]);

			// Start on A (P1): visible pair is [G1, G2], Right reaches B (G2).
			const visibleAtA = projectTreeForShell(THREE_COLUMNS, allThree, P1, tablet);
			assert.equal(projectedNeighbourOf(THREE_COLUMNS, visibleAtA, visibleAtA, allThree, P1, "left"), undefined);
			const nextB = projectedNeighbourOf(THREE_COLUMNS, visibleAtA, visibleAtA, allThree, P1, "right");
			assert.equal(nextB?.paneGroup, G2);

			// Move to B (P2): visible pair shifts to [G2, G3], yet Left STILL returns to A (G1) and Right reaches C (G3).
			const visibleAtB = projectTreeForShell(THREE_COLUMNS, allThree, P2, tablet);
			assert.deepEqual(
				groupsOf(visibleAtB).map((each) => each.paneGroup),
				[G2, G3],
			);
			const backToA = projectedNeighbourOf(THREE_COLUMNS, visibleAtB, visibleAtB, allThree, P2, "left");
			assert.equal(backToA?.paneGroup, G1);
			const nextC = projectedNeighbourOf(THREE_COLUMNS, visibleAtB, visibleAtB, allThree, P2, "right");
			assert.equal(nextC?.paneGroup, G3);

			// Move to C (P3): Left returns to B (G2), Right is undefined, Up/Down are undefined.
			const visibleAtC = projectTreeForShell(THREE_COLUMNS, allThree, P3, tablet);
			assert.equal(projectedNeighbourOf(THREE_COLUMNS, visibleAtC, visibleAtC, allThree, P3, "left")?.paneGroup, G2);
			assert.equal(projectedNeighbourOf(THREE_COLUMNS, visibleAtC, visibleAtC, allThree, P3, "right"), undefined);
			assert.equal(projectedNeighbourOf(THREE_COLUMNS, visibleAtC, visibleAtC, allThree, P3, "up"), undefined);
			assert.equal(projectedNeighbourOf(THREE_COLUMNS, visibleAtC, visibleAtC, allThree, P3, "down"), undefined);
		});

		await it("prunes hidden active tabs in projected neighbours via keepPanes", () => {
			const tablet = layoutShellFor("tablet", "single");
			const treeWithHiddenActive = fixtureSplit({
				kind: "split",
				direction: "row",
				children: [
					{ kind: "group", paneGroup: "g1", tabs: ["hidden", "p1"], active: "hidden", pending: null },
					{ kind: "group", paneGroup: "g2", tabs: ["p2"], active: "p2", pending: null },
					{ kind: "group", paneGroup: "g3", tabs: ["p3"], active: "p3", pending: null },
				],
				sizes: [0.33, 0.34, 0.33],
			});
			const visiblePanes = panesMap([P1, P2, P3]);
			const visibleAtB = projectTreeForShell(treeWithHiddenActive, visiblePanes, P2, tablet);
			const leftGroup = projectedNeighbourOf(treeWithHiddenActive, visibleAtB, visibleAtB, visiblePanes, P2, "left");
			assert.ok(leftGroup !== undefined, "expected pruned left group");
			assert.equal(leftGroup.paneGroup, G1);
			assert.deepEqual(leftGroup.tabs, [P1]);
			assert.equal(leftGroup.active, P1, "hidden active tab replaced by first retained visible tab");
		});

		await it("preserves zoomed trees and ignores hidden groups when counting visible panes", () => {
			const tablet = layoutShellFor("tablet", "single");
			const zoomedTree = fixtureTree({
				kind: "split",
				direction: "row",
				children: [
					{ kind: "group", paneGroup: "g1", tabs: ["p1"], active: "p1", pending: null, zoomed: true },
					{ kind: "group", paneGroup: "g2", tabs: ["p2"], active: "p2", pending: null },
					{ kind: "group", paneGroup: "g3", tabs: ["p3"], active: "p3", pending: null },
				],
				sizes: [0.33, 0.34, 0.33],
			});
			assert.equal(projectTreeForShell(zoomedTree, panesMap([P1, P2, P3]), P1, tablet), zoomedTree);

			// With P3 not supplied by host (hidden), only 2 groups actually show -> original tree kept verbatim.
			assert.equal(projectTreeForShell(THREE_COLUMNS, panesMap([P1, P2]), P1, tablet), THREE_COLUMNS);
		});
	});

	await describe("shownActivePanes", async () => {
		await it("reports projected-out groups as not shown and updates cleanly across focus changes", () => {
			const tablet = layoutShellFor("tablet", "single");
			const allThree = panesMap([P1, P2, P3]);

			const visibleOnP1 = projectTreeForShell(THREE_COLUMNS, allThree, P1, tablet);
			const shownOnP1 = new Set(shownActivePanes(THREE_COLUMNS, visibleOnP1, allThree));
			assert.equal(shownOnP1.has(P1), true);
			assert.equal(shownOnP1.has(P2), true);
			assert.equal(shownOnP1.has(P3), false, "omitted group reports usePaneShown() === false");

			const visibleOnP3 = projectTreeForShell(THREE_COLUMNS, allThree, P3, tablet);
			const shownOnP3 = new Set(shownActivePanes(THREE_COLUMNS, visibleOnP3, allThree));
			assert.equal(shownOnP3.has(P1), false, "newly omitted group transitions to usePaneShown() === false");
			assert.equal(shownOnP3.has(P2), true);
			assert.equal(shownOnP3.has(P3), true, "newly focused group transitions to usePaneShown() === true");

			// Zoomed group overrides projected visibility so only the zoomed group's active pane is shown.
			const zoomedTree = fixtureTree({
				kind: "split",
				direction: "row",
				children: [
					{ kind: "group", paneGroup: "g1", tabs: ["p1"], active: "p1", pending: null, zoomed: true },
					{ kind: "group", paneGroup: "g2", tabs: ["p2"], active: "p2", pending: null },
					{ kind: "group", paneGroup: "g3", tabs: ["p3"], active: "p3", pending: null },
				],
				sizes: [0.33, 0.34, 0.33],
			});
			assert.deepEqual(shownActivePanes(zoomedTree, zoomedTree, allThree), [P1]);
		});
	});

	await describe("isFoldAlignedSplit and isPassiveDivider", async () => {
		await it("matches only unzoomed top-level 2-pane horizontal splits for fold alignment", () => {
			assert.equal(isFoldAlignedSplit([], TWO_COLUMNS, 2, undefined), true);
			assert.equal(isFoldAlignedSplit([0], TWO_COLUMNS, 2, undefined), false);
			assert.equal(isFoldAlignedSplit([], THREE_COLUMNS, 3, undefined), false);
			assert.equal(isFoldAlignedSplit([], TWO_COLUMNS, 2, G1), false);
			assert.equal(isFoldAlignedSplit([], GRID_2X2, 2, undefined), false);
		});

		await it("marks top-level fold-hinge and projected synthetic dividers passive while keeping normal dividers interactive", () => {
			// Normal single-segment 2-pane split (desktop or tablet): interactive.
			assert.equal(isPassiveDivider([], TWO_COLUMNS, 2, undefined, false, false), false);
			// Fold-aligned dual-segment split: passive hinge gutter.
			assert.equal(isPassiveDivider([], TWO_COLUMNS, 2, undefined, true, false), true);
			// Projected synthetic 2-pane split (tablet projecting 3+ groups): passive so desktop proportions stay untouched.
			assert.equal(isPassiveDivider([], TWO_COLUMNS, 2, undefined, false, true), true);
			// Nested splits remain interactive.
			assert.equal(isPassiveDivider([0], TWO_COLUMNS, 2, undefined, true, true), false);
			// Zoomed trees have no active passive split divider.
			assert.equal(isPassiveDivider([], TWO_COLUMNS, 2, G1, true, true), false);
		});
	});
});
