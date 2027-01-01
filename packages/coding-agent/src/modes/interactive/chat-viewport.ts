import {
	type Component,
	ScrollView,
	type ScrollViewOptions,
	type ScrollViewScrollbar,
	VStack,
} from "@earendil-works/pi-tui";

export interface ChatViewportOptions {
	readonly document: Component;
	readonly pendingSummary?: Component;
	readonly pendingMessages: Component;
	readonly status: Component;
	readonly editor: Component;
	readonly footer: Component;
	readonly widgetsAbove?: Component;
	readonly widgetsBelow?: Component;
	readonly scrollbar?: ScrollViewScrollbar;
	readonly scrollbarTrackStyle?: (text: string) => string;
	readonly scrollbarThumbStyle?: (text: string) => string;
	readonly onBeforeScrollUp?: ScrollViewOptions["onBeforeScrollUp"];
	readonly onBeforeScrollToStart?: ScrollViewOptions["onBeforeScrollToStart"];
}

export interface ChatViewport {
	readonly root: Component;
	readonly transcript: ScrollView;
}

/** Shared fullscreen transcript and fixed input-dock layout. */
export function createChatViewport(options: ChatViewportOptions): ChatViewport {
	const transcript = new ScrollView(options.document, {
		follow: "end",
		primary: true,
		overscroll: "chain",
		scrollbar: options.scrollbar ?? "auto",
		...(options.scrollbarTrackStyle === undefined ? {} : { scrollbarTrackStyle: options.scrollbarTrackStyle }),
		...(options.scrollbarThumbStyle === undefined ? {} : { scrollbarThumbStyle: options.scrollbarThumbStyle }),
		...(options.onBeforeScrollUp === undefined ? {} : { onBeforeScrollUp: options.onBeforeScrollUp }),
		...(options.onBeforeScrollToStart === undefined ? {} : { onBeforeScrollToStart: options.onBeforeScrollToStart }),
	});
	// Pinned pendingSummary (shrink: 0) keeps queue modes, counts, and the edit/stop key visible
	// while pendingMessages (shrink: 10) clips overflow previews first before shrinking editor chrome.
	const dock = new VStack([
		...(options.pendingSummary === undefined ? [] : [{ component: options.pendingSummary, shrink: 0 }]),
		{ component: options.pendingMessages, shrink: 10, minSize: 0 },
		{ component: options.status, shrink: 0 },
		...(options.widgetsAbove === undefined ? [] : [{ component: options.widgetsAbove, shrink: 1, minSize: 0 }]),
		{ component: options.editor, shrink: 1, minSize: 3 },
		...(options.widgetsBelow === undefined ? [] : [{ component: options.widgetsBelow, shrink: 1, minSize: 0 }]),
		{ component: options.footer, shrink: 0 },
	]);
	return {
		transcript,
		root: new VStack([
			{ component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]),
	};
}
