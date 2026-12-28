// Viewport-gated lazy activation for scroll-view children.

import type { Component } from "./tui.ts";

// ---- Child-layout protocol ----

/** Symbol for components that expose their child layout for viewport walking. */
export const CHILD_LAYOUT: unique symbol = Symbol("pi.tui.childLayout");

/** Layout information for a component's direct children. */
export interface ChildLayoutNode {
	paddingTop: number;
	children: readonly Component[];
	heights: readonly number[];
}

export interface ChildLayoutComponent extends Component {
	[CHILD_LAYOUT]: () => ChildLayoutNode | undefined;
}

export function hasChildLayout(component: Component): component is ChildLayoutComponent {
	return CHILD_LAYOUT in component && typeof component[CHILD_LAYOUT] === "function";
}

// ---- Viewport activation ----

export interface ViewportActivationOptions {
	/** True when the component overlaps the visible viewport; false for the preload buffer. */
	visible: boolean;
}

/** Components that defer work until they enter (or approach) the viewport. */
export interface ViewportActivatable {
	activateInViewport: (options: ViewportActivationOptions) => void | Promise<void>;
}

export function isViewportActivatable(component: Component): component is Component & ViewportActivatable {
	return "activateInViewport" in component && typeof component.activateInViewport === "function";
}

// ---- Deferred scroll layout flag ----

let deferredScrollDepth = 0;

/** Run `fn` with deferred-scroll-layout active. Nests cleanly. */
export function withDeferredScrollLayout<T>(fn: () => T): T {
	deferredScrollDepth++;
	try {
		return fn();
	} finally {
		deferredScrollDepth--;
	}
}

/** Run `fn` with deferred-scroll-layout suppressed. Used for opaque children inside a deferred scroll. */
export function withoutDeferredScrollLayout<T>(fn: () => T): T {
	const saved = deferredScrollDepth;
	deferredScrollDepth = 0;
	try {
		return fn();
	} finally {
		deferredScrollDepth = saved;
	}
}

export function isDeferredScrollLayout(): boolean {
	return deferredScrollDepth > 0;
}

// ---- Viewport activation walk ----

/**
 * Activate components inside a scroll-view's child tree that overlap the given ranges.
 *
 * Pass 1 (strict visible): walk `[scrollTop, scrollTop + viewportHeight)` and call
 * `activateInViewport({ visible: true })` on every ViewportActivatable.
 *
 * Pass 2 (preload buffer): walk the buffer above and below, calling
 * `activateInViewport({ visible: false })`.
 */
export function activateVisibleScrollComponents(
	root: Component,
	scrollTop: number,
	viewportHeight: number,
	// One viewport covers a page jump (viewport height minus four rows) without encoding more distant images.
	preloadRows = viewportHeight,
): boolean {
	// Pass 1: visible range
	let found = activateRange(root, 0, scrollTop, scrollTop + viewportHeight, true);
	// Pass 2: preload buffer above and below
	const bufferTop = Math.max(0, scrollTop - preloadRows);
	const bufferBottom = scrollTop + viewportHeight + preloadRows;
	if (bufferTop < scrollTop) {
		if (activateRange(root, 0, bufferTop, scrollTop, false)) {
			found = true;
		}
	}
	if (activateRange(root, 0, scrollTop + viewportHeight, bufferBottom, false)) {
		found = true;
	}
	return found;
}

function childOverlapsRange(childY: number, childHeight: number, rangeTop: number, rangeBottom: number): boolean {
	// Zero-height children (e.g. MessageImagesContainer before its files load) sit at a
	// single row. Use point-in-range for them so they are activated when their position
	// falls inside the range, instead of failing the half-open interval check (0 > 0).
	return childHeight === 0
		? childY >= rangeTop && childY < rangeBottom
		: childY + childHeight > rangeTop && childY < rangeBottom;
}

/**
 * Walk `component` starting at `componentY` and activate ViewportActivatable children
 * whose row range overlaps `[rangeTop, rangeBottom)`. Returns whether any activatable
 * component overlapped the range.
 */
function activateRange(
	component: Component,
	componentY: number,
	rangeTop: number,
	rangeBottom: number,
	visible: boolean,
): boolean {
	let found = false;
	if (isViewportActivatable(component)) {
		// The component itself is activatable. We don't know its height without
		// rendering, but it will have been rendered during layout and may have
		// a pending encode. Activate it. The parent walk already checked overlap.
		const pending = component.activateInViewport({ visible });
		if (pending !== undefined) {
			void pending.catch(() => undefined);
		}
		found = true;
	}

	if (!hasChildLayout(component)) {
		return found;
	}
	const layout = component[CHILD_LAYOUT]();
	if (!layout) {
		return found;
	}

	let childY = componentY + layout.paddingTop;
	for (let i = 0; i < layout.children.length; i++) {
		const childHeight = layout.heights[i] ?? 0;
		const overlaps = childOverlapsRange(childY, childHeight, rangeTop, rangeBottom);
		if (overlaps && activateRange(layout.children[i], childY, rangeTop, rangeBottom, visible)) {
			found = true;
		}
		childY += childHeight;
	}
	return found;
}
