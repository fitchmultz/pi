// The title bar's fold: which of the page's items the bar shows and which fold into ⋯ (target §21 "The chrome").
// Items show in tree order, each where its inert marker lies (`compareDocumentPosition`), not in mount order: a screen
// mounted later sits after its frame's items wherever it mounted. What doesn't fit folds from the end, the deepest and
// last declared first, with trailing phone items folding before the leading items. Each item renders into a
// container of its own; the fold moves the containers (into either row, ⋯'s panel, or a hidden holder while ⋯ is
// closed), so an item keeps its state whether shown or folded. A container is moved only when it is out of place:
// moving the element that has the focus would drop it.
//
// The room: the bar's width less the chrome's end items. A title takes only what the items leave (it drops its icon,
// then itself, as that room shrinks: title-bar.module.css), so it never makes an item fold. Folding only frees room
// when what folds is wider than ⋯: an item alone no wider than ⋯ stays in the row. An item's width is measured while
// it shows; a folded one keeps the width it had.
// Measured again when the bar or the chrome's items change size (a resize, at once, before the frame is drawn), and in
// the next frame when an item's own size changes (measuring and moving the items from inside their own observation
// would leave the observer a loop). A bar not laid out (no width) folds nothing.

import { useLayoutEffect, useRef, useState } from "react";
import type { TitleBarEntry } from "./contract.web.ts";

/**
 * One item: the entry a bar's view gets (its id, its `node` placing it), its marker where it is declared, and the
 * container its content renders into.
 */
export type BarItem = TitleBarEntry & { readonly marker: Element; readonly container: HTMLElement };

/** The bar's elements the fold reads and fills; `null` while not drawn. */
export type FoldElements = {
	readonly header: HTMLElement | null;
	readonly row: HTMLElement | null;
	/** The phone's trailing items beside the chrome's end pieces (which are measured separately). */
	readonly trailing: HTMLElement | null;
	/** Where folded items wait while ⋯ is closed: hidden. */
	readonly holder: HTMLElement | null;
	readonly end: HTMLElement | null;
	/** ⋯'s panel while it is open. */
	readonly panel: HTMLElement | null;
	/** Room beside the pinned phone menu, independent of which row holds the items. */
	readonly span: HTMLElement | null;
};

/** Lays out `items` in the bar's `elements` (see the file's head). Answers how many items are folded. */
export function useFold({
	elements,
	items,
	trailingItems,
}: {
	readonly elements: FoldElements;
	readonly items: readonly BarItem[];
	readonly trailingItems: readonly BarItem[];
}): number {
	const [folded, setFolded] = useState(0);
	// Each container's width when it last showed in the row.
	const widths = useRef(new WeakMap<HTMLElement, number>());
	// The latest layout, for the observer's calls.
	const lay = useRef(() => {});
	lay.current = () => setFolded(layOut(elements, items, trailingItems, widths.current));
	const { header, end, span } = elements;
	useLayoutEffect(() => lay.current());
	useLayoutEffect(() => {
		if (header === null) return;
		let frame = 0;
		const observer = new ResizeObserver((entries) => {
			if (entries.some((entry) => entry.target === header || entry.target === end || entry.target === span))
				lay.current();
			else if (frame === 0)
				frame = requestAnimationFrame(() => {
					frame = 0;
					lay.current();
				});
		});
		for (const element of [header, end, span]) if (element !== null) observer.observe(element);
		for (const item of [...items, ...trailingItems]) observer.observe(item.container);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
		};
	}, [header, end, items, trailingItems, span]);
	return folded;
}

/** Places the items (see the file's head) and answers how many folded. */
function layOut(
	elements: FoldElements,
	items: readonly BarItem[],
	trailingItems: readonly BarItem[],
	widths: WeakMap<HTMLElement, number>,
): number {
	const { header, row, holder, panel, trailing } = elements;
	if (header === null || row === null || holder === null) return 0;
	// An item whose marker left the document is unmounting (its removal may commit with a layout of the items before).
	const sorted = [...items, ...trailingItems].filter((item) => item.marker.isConnected).sort(byTreeOrder);
	const atEnd = new Set(trailingItems);
	if (trailing !== null) sorted.sort((a, b) => Number(atEnd.has(a)) - Number(atEnd.has(b)));
	// A container never measured shows in the row first, to be measured.
	for (const item of sorted)
		if (!widths.has(item.container)) (atEnd.has(item) ? (trailing ?? row) : row).append(item.container);
	for (const item of sorted)
		if (item.container.parentElement === row || item.container.parentElement === trailing)
			widths.set(item.container, item.container.getBoundingClientRect().width);
	const sizes = sorted.map((item) => widths.get(item.container) ?? 0);
	const gap = trailing === null ? gapOf(row) : Math.max(gapOf(row), gapOf(trailing));
	const more = moreWidth(header);
	const { span } = elements;
	if (span !== null && elements.end !== null) {
		// If not even the statuses and ⋯ fit beside the pinned menu, give the ordinary fold the row below.
		const room = span.getBoundingClientRect();
		const end = elements.end.getBoundingClientRect();
		const needed = Math.min(more, itemsWidth(sizes, gap) - gap);
		header.toggleAttribute(
			"data-second-row",
			end.width + Math.max(0, needed) > room.width || end.height > room.height,
		);
	} else header.removeAttribute("data-second-row");
	const shown = header.clientWidth === 0 ? sorted.length : shownCount(sizes, roomOf(elements, header), gap, more);
	const place = (parent: HTMLElement, visible: readonly BarItem[]) => {
		if (parent !== row || trailing === null) reorder(parent, visible);
		else {
			reorder(
				row,
				visible.filter((item) => !atEnd.has(item)),
			);
			reorder(
				trailing,
				visible.filter((item) => atEnd.has(item)),
			);
		}
	};
	place(row, sorted.slice(0, shown));
	place(panel ?? holder, sorted.slice(shown));
	return sorted.length - shown;
}

/** Orders two items by where their markers lie in the document. */
function byTreeOrder(a: BarItem, b: BarItem): number {
	if (a.marker === b.marker) return 0;
	return a.marker.compareDocumentPosition(b.marker) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}

/** Puts `items`' containers first in `parent`, in order, moving only those out of place. */
function reorder(parent: HTMLElement, items: readonly BarItem[]): void {
	items.forEach((item, at) => {
		const there = parent.children[at] ?? null;
		if (there !== item.container) parent.insertBefore(item.container, there);
	});
}

/**
 * How many of the items of `widths` show in `room` (px), `gap` apart: all when they fit, else as many as fit with ⋯
 * (`more` wide, a gap before it) after them; all, too, when what would fold is no wider than ⋯, which would take its
 * place and free nothing. An item of no width (empty) takes no gap either.
 */
export function shownCount(widths: readonly number[], room: number, gap: number, more: number): number {
	const taken = (count: number) => itemsWidth(widths.slice(0, count), gap);
	const all = taken(widths.length);
	if (all - gap <= room) return widths.length;
	let count = widths.length;
	while (count > 0 && taken(count) + more > room) count -= 1;
	return all - taken(count) - gap <= more ? widths.length : count;
}

/** The items' width, including a trailing gap for ⋯. */
function itemsWidth(widths: readonly number[], gap: number): number {
	return widths.reduce((sum, width) => (width === 0 ? sum : sum + width + gap), 0);
}

/** The room (px) the items have: the bar's content box less the end items and their gap. */
function roomOf(elements: FoldElements, header: HTMLElement): number {
	const style = getComputedStyle(header);
	const gap = Number.parseFloat(style.columnGap) || 0;
	let room = header.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
	const { end } = elements;
	if (end !== null && end.getClientRects().length > 0) room -= end.getBoundingClientRect().width + gap;
	return room;
}

/** The gap (px) between the row's items: its slot's (the row lays its items out as the slot's own). */
function gapOf(row: HTMLElement): number {
	const slot = row.parentElement;
	return slot === null ? 0 : Number.parseFloat(getComputedStyle(slot).columnGap) || 0;
}

/** The room ⋯ takes in the row, also while hidden. None in the host's separate left slot. */
function moreWidth(header: HTMLElement): number {
	const more = header.querySelector('[data-title-bar-slot="items"] [data-title-bar-more]');
	return more === null ? 0 : Number.parseFloat(getComputedStyle(more).inlineSize) || 0;
}
