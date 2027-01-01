import {
	AltScreenSearchComponent,
	AltScreenSearchIndex,
	type AltScreenSearchMatch,
	getAltScreenSearchMatchKey,
} from "./alt-screen-search.ts";
import { AltScreenFlashContainer } from "./components/alt-screen-flash.ts";
import { Box } from "./components/box.ts";
import { ScrollView } from "./components/scroll-view.ts";
import {
	flushPendingImageEncodings,
	hasImageTranscoder,
	hasPendingImageEncodings,
	hasSixelEncoder,
} from "./image-encoding.ts";
import {
	activateVisibleScrollComponents,
	CHILD_LAYOUT,
	type ChildLayoutComponent,
	hasChildLayout,
	isViewportActivatable,
	withDeferredScrollLayout,
} from "./image-visibility.ts";
import { getKeybindings } from "./keybindings.ts";
import { isKeyRelease } from "./keys.ts";
import { type CachedKittyImage, deleteKittyUnicodeImages, prepareKittyUnicodeUploads } from "./kitty-unicode.ts";
import {
	getLayoutBoxesAt,
	getScrollbarGeometry,
	getScrollViewBox,
	getScrollViewsAt,
	type LayoutBox,
	type LayoutFrame,
	type LayoutRenderCache,
	renderLayoutFrame,
	type ScrollbarGeometry,
} from "./layout.ts";
import { getLayoutNode } from "./layout-node.ts";
import {
	copySelectionSource,
	displayedSelectionLine,
	renderForSelectionReader,
	type SelectionColumns,
} from "./selection-source.ts";
import type { Terminal } from "./terminal.ts";
import {
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	getCapabilities,
	getCellImageSequence,
	getImageLineExtent,
	getKittyImagePlacement,
	getSixelImageMetadata,
	type ImageLineExtent,
	type ImageProtocol,
	isAutoDetectedCapabilities,
	isImageLine,
	isSixelImageLine,
	isTmuxDisplayClient,
	isTmuxEnvironment,
	iTermSupportsKitty,
	probeTmuxCapabilitiesAsync,
	refreshCapabilities,
	setCapabilities,
	sixelFallbackLine,
	stripImageSequences,
	type TerminalCapabilities,
	type TmuxCapabilities,
	type TmuxClientCapabilities,
	takeStartupTmuxSnapshot,
} from "./terminal-image.ts";
import {
	type Component,
	Container,
	CURSOR_MARKER,
	compositeTuiLine,
	dispatchMouseEvent,
	type OverlayHandle,
	retargetMouseEvent,
	TuiBase,
	type TuiMouseButton,
	type TuiMouseDispatchResult,
	type TuiMouseDispatchTarget,
	type TuiMouseEvent,
	type TuiStopOptions,
	VIEWPORT_TUI,
	type ViewportTUI,
} from "./tui.ts";
import {
	AnsiScanner,
	getGraphemeCellRange,
	getOsc8LinkAtColumn,
	getWordSegmenter,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "./utils.ts";
import { WheelScrollAccelerator, type WheelScrollLines } from "./wheel-scroll.ts";

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const DISABLE_AUTOWRAP = "\x1b[?7l";
const ENABLE_AUTOWRAP = "\x1b[?7h";
const ENABLE_BUTTON_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
const ENABLE_ALL_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l";
const ENABLE_FOCUS_REPORTING = "\x1b[?1004h";
const DISABLE_FOCUS_REPORTING = "\x1b[?1004l";
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const BEGIN_SYNCHRONIZED_OUTPUT = "\x1b[?2026h";
const END_SYNCHRONIZED_OUTPUT = "\x1b[?2026l";
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;
const PAGE_SCROLL_OVERLAP = 4;
const ALT_WHEEL_SCROLL_MULTIPLIER = 5;
// Sized for downscaled display PNGs (Image.render replaces displayDimensions after resize):
// at 60-100 cells each image is ~0.64-1.78 MiB decoded RGBA and ~0.21-0.55 MiB base64 (~41-114 MiB decoded / ~15-48 MiB tx for 64 images).
export const MAX_CACHED_OFFSCREEN_KITTY_IMAGES = 64;
export const MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES = 64 * 1024 * 1024;
export const MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES = 128 * 1024 * 1024;
const TMUX_CLIENT_POLL_INTERVAL_MS = 2000;
const DOUBLE_CLICK_INTERVAL_MS = 500;
const COPY_ERROR_FLASH_DURATION_MS = 5000;
// Regular mode delegates double-click selection to the terminal emulator. Fullscreen owns mouse selection,
// so it uses iTerm2's default "characters considered part of a word" set:
// https://github.com/gnachman/iTerm2/blob/7f4ff739721f95d0b93003d8701c4523a7edf261/sources/Settings/iTermPreferences.m#L743
const TERMINAL_WORD_SELECTION_JOINERS = new Set(["/", "-", "+", "\\", "~", "_", "."]);
const wordSegmenter = getWordSegmenter();

type ScrollbackTrim = (viewportHeight: number) => "trimmed" | "defer" | "unchanged";

interface SelectionPoint {
	row: number;
	col: number;
	scrollView?: ScrollView;
	/** Whether this point lies between terminal cells rather than on a cell. */
	boundary?: boolean;
}

interface SelectionRange {
	start: SelectionPoint;
	end: SelectionPoint;
}

interface ClickTarget {
	timestamp: number;
	count: number;
	row: number;
	scrollView?: ScrollView;
	wordStart: number;
	wordEnd: number;
}

interface SgrMouseEvent {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

interface WheelEvent {
	direction: -1 | 1;
	x: number;
	y: number;
	button: number;
}

/**
 * The pointer gesture in progress until its release. The text selection that a selection gesture drags out is
 * separate state, so it stays after the release.
 */
type PointerGesture = NoGesture | ComponentGesture | ScrollbarGesture | SelectionGesture;

interface NoGesture {
	readonly kind: "none";
}

/** A component that handled the press, or captured the pointer, receives every event until the release. */
interface ComponentGesture {
	readonly kind: "component";
	target: TuiMouseDispatchTarget;
	/** The press position until the pointer moves; a release there also clicks the target. */
	clickPoint: { x: number; y: number } | undefined;
}

/** A dragged scrollbar thumb follows the pointer until the release, even over an overlay opened meanwhile. */
interface ScrollbarGesture {
	readonly kind: "scrollbar";
	readonly scrollView: ScrollView;
	readonly grabOffset: number;
}

/** A primary-button press that drags out the text selection. */
interface SelectionGesture {
	readonly kind: "selection";
	/** The double- or triple-clicked word or line, which dragging extends by whole words or lines. */
	readonly unit: { granularity: "word" | "line"; range: SelectionRange } | undefined;
	/** The press cell until the pointer leaves it, independent of the clamped selection coordinates. */
	clickPoint: { x: number; y: number } | undefined;
	/** The OSC 8 link under the press, opened by a release without a drag. */
	pressedUrl: string | undefined;
	/** Scrolls the selection's view while the pointer is held past its top or bottom edge. */
	autoScroll: SelectionAutoScroll | undefined;
}

interface SelectionAutoScroll {
	readonly timer: NodeJS.Timeout;
	direction: -1 | 1;
	pointer: { x: number; y: number };
}

const NO_GESTURE: NoGesture = { kind: "none" };

interface ScrollbarTarget {
	scrollView: ScrollView;
	geometry: ScrollbarGeometry;
}

interface ScrollToEndIndicatorRect {
	row: number;
	column: number;
	width: number;
}

type SearchSelectionMode = "query" | "retain" | "next" | "previous";

interface ActiveSearch {
	component: AltScreenSearchComponent;
	index: AltScreenSearchIndex;
	overlay?: OverlayHandle;
	query: string;
	matches: AltScreenSearchMatch[];
	selectedIndex: number;
	selectedKey?: string;
	anchorRow: number;
	selectionMode: SearchSelectionMode;
}

interface SearchHighlightRange {
	startCol: number;
	endCol: number;
	current: boolean;
}

interface TmuxClientTracking {
	knownTmuxClients?: Set<string>;
	/** Whether the latest tmux snapshot reported an active, focused display viewer for this pane. */
	hasActiveViewer?: boolean;
	/** Rate-limits input-triggered wakeup probes while detached (e.g. `tmux send-keys` bursts). */
	lastInputWakeupAt?: number;
	inFlight: boolean;
	queued: boolean;
	pendingRefresh: boolean;
	retryOnVisibleFocus: boolean;
	/** Suppress Sixel painting until an in-flight focus/resize capability probe finishes. */
	deferSixel: boolean;
	/** Async startup snapshot returned by `probeTmuxCapabilities` in `beforeTerminalStart()`. */
	initialSnapshot?: Promise<boolean | TmuxCapabilities>;
	timer?: ReturnType<typeof setInterval>;
}

export type AsyncTmuxCapabilityProbe = () => boolean | TmuxCapabilities | Promise<boolean | TmuxCapabilities>;

/** Zero-based terminal cells. Rows are inclusive and may extend above or below the viewport. */
export interface TranscriptSelectionRange {
	startRow: number;
	startCol: number;
	endRow: number;
	/** Exclusive column on the last row. */
	endCol: number;
}

export interface TranscriptSelection {
	displayed: string;
	source: string;
}

export interface TuiAltScreenOptions {
	/**
	 * Logical lines moved for each mouse-wheel event (default: 1). `"auto"` accelerates fast wheel
	 * spins on terminals that send one event per notch. Alt+wheel moves five times as far.
	 */
	wheelScrollLines?: WheelScrollLines;
	/** Wait this long after scrolling before painting Sixel pixels (default: 100 ms; 0 paints immediately). */
	sixelScrollSettleMs?: number;
	/** Capture mouse events for viewport scrolling and application-owned text selection. */
	mouse?: boolean;
	/** Override tmux capability probing for dynamic capability refresh (sync or async). */
	probeTmuxCapabilities?: AsyncTmuxCapabilityProbe;
	/** Style a non-current transcript search match. */
	searchMatchStyle?: (text: string) => string;
	/** Style the current transcript search match. */
	searchCurrentMatchStyle?: (text: string) => string;
	/** Style a transcript search navigation button. */
	searchNavigationButtonStyle?: (text: string, hovered: boolean) => string;
	/**
	 * Render a clickable jump-to-end label. It is centered on the last row of a follow-end
	 * primary scroll view while that view is scrolled away from its end.
	 */
	scrollToEndIndicator?: () => string;
	/**
	 * Center the jump-to-end label on the first row of existing chrome outside the scroll view,
	 * shifting it to the right when needed to leave a gap after existing content.
	 * When supplied, the indicator never falls back to painting over the scroll view.
	 */
	scrollToEndIndicatorChrome?: { component: () => Component; render: (availableWidth: number) => string };
	/** Open an OSC 8 hyperlink activated with a primary-button click. */
	openUrl?: (url: string) => void;
	/** Handle an unmodified secondary-button press for clipboard paste. Currently enabled on Windows only. */
	onRightClickPaste?: () => void;
	/** Automatically copy selected text to the clipboard on mouse release (default: true). */
	copyOnSelect?: boolean;
	/**
	 * Copy selected text to the system clipboard. Return `true` on success, an error message to
	 * display on failure, or `false` for a generic error. When omitted, the selection is copied
	 * via an OSC 52 write.
	 */
	copySelection?: (text: string) => Promise<boolean | string>;
	/**
	 * Materialize one older chunk above the primary scroll view when backward prompt navigation
	 * passes the top of the currently mounted rows. Return `true` if older rows were prepended.
	 */
	onHydrateOlderContent?: () => boolean;
	/** Refill a formerly full live viewport a page at a time while rows grow and space remains. */
	onViewportUnderflow?: (height: number) => boolean;
	/**
	 * Materialize all remaining older content above the primary scroll view before full-document
	 * operations such as transcript search or jumping to the top.
	 */
	onEnsureFullContent?: () => void;
}

/**
 * Whether an event belongs to the primary button, the one that selects text. A release that names no
 * button (code 3) counts, because it may be the primary button's.
 */
function isPrimaryButtonEvent(event: SgrMouseEvent): boolean {
	const button = event.button & 3;
	return button === 0 || (event.release && button === 3);
}

// Terminals that forward the right-click to mouse-tracking apps and also paste
// the clipboard themselves. pi's synthetic paste would duplicate their paste.
const RIGHT_CLICK_PASTING_TERMINALS = new Set(["vscode", "tabby"]);

function terminalPastesOnRightClick(): boolean {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase();
	return termProgram !== undefined && RIGHT_CLICK_PASTING_TERMINALS.has(termProgram);
}

// Missing text cells and explicit unstyled spaces have the same screen contents.
function imageCellSlice(line: string, start: number, columns: number): string {
	const text = line.replace(/\x1b\[0m\x1b\]8;;\x07$/, "");
	return sliceByColumn(text + " ".repeat(start + columns), start, columns, true);
}

function paintColumns(line: string, row: number, start: number, end: number): string {
	const slice = sliceByColumn(isImageLine(line) ? stripImageSequences(line) : line, start, end - start, true);
	return `\x1b[${row + 1};${start + 1}H${slice}\x1b[0m\x1b]8;;\x07${" ".repeat(Math.max(0, end - start - visibleWidth(slice)))}`;
}

function clearRow(row: number): string {
	return `\x1b[${row + 1};1H\x1b[2K`;
}

function isImageTrackedTmuxClient(client: TmuxClientCapabilities): boolean {
	// PocketMux fills missing images from the binary cache; non-display clients never render frames.
	return (
		isTmuxDisplayClient(client) &&
		Boolean(client.name && client.created) &&
		!/^(?:xterm\.js|pocketmux)/i.test(client.termtype)
	);
}

function collectTrackedNativeTmuxClients(snapshot: boolean | TmuxCapabilities): Set<string> {
	const clients = new Set<string>();
	if (typeof snapshot === "boolean") return clients;
	for (const client of snapshot.clients ?? []) {
		if (isImageTrackedTmuxClient(client)) clients.add(`${client.name}\t${client.created}`);
	}
	return clients;
}

function hasActiveTmuxViewer(snapshot: boolean | TmuxCapabilities): boolean {
	if (typeof snapshot === "boolean") return true;
	if (snapshot.windowActiveClients === 0 || snapshot.paneActive === false) return false;
	if (snapshot.clients === undefined) return true;
	const displayClients = snapshot.clients.filter(isTmuxDisplayClient);
	if (displayClients.length === 0) return false;
	// tmux initializes attached display clients with `focused` (even when focus-events is off)
	// and drops it only when the outer terminal reports focus-out.
	const hasClientFlags = displayClients.some((client) => client.flags.length > 0);
	if (hasClientFlags && !displayClients.some((client) => client.flags.includes("focused"))) {
		return false;
	}
	return true;
}

/** Alternate-screen TUI with a scrollable, application-owned viewport. */
export class TuiAltScreen extends TuiBase implements ViewportTUI {
	readonly mode = "fullscreen" as const;
	readonly [VIEWPORT_TUI] = true as const;
	private previousScreen: string[] = [];
	private selectionScreen: string[] = [];
	private previousScreenWidth = 0;
	private previousScreenHeight = 0;
	private previousScrollTop = 0;
	private previousCursor?: { position: { row: number; col: number } | null; visible: boolean };
	private layoutRoot: Component | undefined;
	private currentLayout: LayoutFrame | undefined;
	private readonly implicitDocument: ChildLayoutComponent;
	private readonly implicitScrollView: ScrollView;
	private readonly flashes: AltScreenFlashContainer;
	private altScreenActive = false;
	private imageProtocol: ImageProtocol = null;
	private readonly sixelScrollSettleMs: number;
	private sixelScrollTimer?: NodeJS.Timeout;
	private suppressSixelOnStop = false;
	private kittyPlaceholders = false;
	private tmuxPassthrough = false;
	private tmuxPassthroughAll = false;
	private reportFocus = false;
	private terminalFocusState: "unknown" | "focused" | "unfocused" = "unknown";
	private hasActiveImages = false;
	private visiblePaneUploadRetries?: Set<number>;
	private readonly probeTmuxCapabilities?: AsyncTmuxCapabilityProbe;
	private tmuxClientTracking?: TmuxClientTracking;
	private savedCapabilities?: TerminalCapabilities;
	private readonly uploadedKittyImages = new Map<number, CachedKittyImage>();
	private selectionAnchor?: SelectionPoint;
	private selectionFocus?: SelectionPoint;
	private completedSelectionText?: string;
	private lastClick?: ClickTarget;
	private gesture: PointerGesture = NO_GESTURE;
	private scrollbarHover?: ScrollView;
	private scrollToEndIndicatorRect?: ScrollToEndIndicatorRect;
	private activeSearch?: ActiveSearch;
	private lastComponentClick?: {
		timestamp: number;
		count: number;
		component: Component;
		x: number;
		y: number;
	};
	private readonly wheelScroll: WheelScrollAccelerator;
	private readonly mouseEnabled: boolean;
	private readonly searchMatchStyle: (text: string) => string;
	private readonly searchCurrentMatchStyle: (text: string) => string;
	private readonly searchNavigationButtonStyle: (text: string, hovered: boolean) => string;
	private readonly scrollToEndIndicator?: () => string;
	private readonly scrollToEndIndicatorChrome?: TuiAltScreenOptions["scrollToEndIndicatorChrome"];
	private readonly openUrl?: (url: string) => void;
	private readonly onRightClickPaste?: () => void;
	private copyOnSelect: boolean;
	private readonly copySelection?: (text: string) => Promise<boolean | string>;
	private readonly onHydrateOlderContent?: () => boolean;
	private readonly onViewportUnderflow?: (height: number) => boolean;
	private readonly onEnsureFullContent?: () => void;
	private pendingScrollbackTrim?: ScrollbackTrim;

	constructor(
		terminal: Terminal,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		options: TuiAltScreenOptions = {},
	) {
		super(terminal, showHardwareCursor, logDirectory);
		this.implicitDocument = {
			render: (width) => super.render(width),
			handleMouse: (event) => super.handleMouse(event),
			invalidate: () => {
				for (const child of this.children) child.invalidate();
			},
			// Expose the Container's child layout so the scroll-view deferred-layout
			// gate recognises it and Image components can defer their encoding.
			[CHILD_LAYOUT]: () => super[CHILD_LAYOUT](),
		};
		this.implicitScrollView = new ScrollView(this.implicitDocument, { follow: "end", primary: true });
		this.flashes = new AltScreenFlashContainer(() => this.requestRender());
		// 100 ms matches Nielsen's perceptual immediacy threshold and outlasts typical 16–67 ms scroll bursts.
		this.sixelScrollSettleMs = options.sixelScrollSettleMs ?? 100;
		this.wheelScroll = new WheelScrollAccelerator(options.wheelScrollLines ?? 1);
		this.mouseEnabled = options.mouse ?? true;
		this.probeTmuxCapabilities = options.probeTmuxCapabilities;
		this.searchMatchStyle = options.searchMatchStyle ?? ((text) => `\x1b[4m${text}\x1b[24m`);
		this.searchCurrentMatchStyle = options.searchCurrentMatchStyle ?? ((text) => `\x1b[1;7m${text}\x1b[22;27m`);
		this.searchNavigationButtonStyle = options.searchNavigationButtonStyle ?? ((text) => text);
		this.scrollToEndIndicator = options.scrollToEndIndicator;
		this.scrollToEndIndicatorChrome = options.scrollToEndIndicatorChrome;
		this.openUrl = options.openUrl;
		this.onRightClickPaste = options.onRightClickPaste;
		this.copyOnSelect = options.copyOnSelect ?? true;
		this.copySelection = options.copySelection;
		this.onHydrateOlderContent = options.onHydrateOlderContent;
		this.onViewportUnderflow = options.onViewportUnderflow;
		this.onEnsureFullContent = options.onEnsureFullContent;
		this.addInputListener((data) => this.handleViewportInput(data));
	}

	get viewportTop(): number {
		return this.getPrimaryScrollView().scrollTop;
	}

	get isFollowingOutput(): boolean {
		return this.getPrimaryScrollView().isFollowingEnd;
	}

	/** A host may defer older rows only while no reader or gesture depends on document coordinates. */
	get canDeferScrollback(): boolean {
		// A forced repaint drops currentLayout. Its fallback implicit view does not know the reader's scroll position.
		return (
			!!this.currentLayout?.primaryScrollView?.isFollowingEnd &&
			!this.activeSearch &&
			this.gesture.kind === "none" &&
			!this.getSelectionBounds()
		);
	}

	setWheelScrollLines(lines: WheelScrollLines): void {
		this.wheelScroll.setLines(lines);
	}

	getCopyOnSelect(): boolean {
		return this.copyOnSelect;
	}

	setCopyOnSelect(enabled: boolean): void {
		this.copyOnSelect = enabled;
	}

	/** Whether the fullscreen viewport has a non-empty active text selection. */
	hasActiveSelection(): boolean {
		return this.getActiveSelectionText() !== undefined;
	}

	/** Source selected in this view at mouse release, even if later frames rewrap or replace its rows. */
	getCompletedSelectionText(view: ScrollView): string | undefined {
		return this.selectionAnchor?.scrollView === view ? this.completedSelectionText : undefined;
	}

	/** Resolve terminal cells against the mounted transcript without rendering, selecting, or copying. */
	getTranscriptSelection(view: ScrollView, range: TranscriptSelectionRange): TranscriptSelection | undefined {
		const layout = this.currentLayout;
		if (!layout) return undefined;
		const box = getScrollViewBox(layout, view);
		if (!box?.clip.height || !box.clip.width) return undefined;
		// Scrolling updates view.scrollTop immediately, and a prepend also replaces box.scrollContentLines.
		// The child's position and this frame's render cache still describe what the terminal shows.
		const content = box.children[0]!;
		const lines = layout.renderCache.get(content.component)?.get(content.rect.width);
		if (!lines) return undefined;
		const { startRow, startCol, endRow, endCol } = range;
		const first = startRow - content.rect.y;
		const last = endRow - content.rect.y;
		if (
			![startRow, startCol, endRow, endCol].every(Number.isSafeInteger) ||
			first < 0 ||
			last >= lines.length ||
			first > last ||
			startCol < 0 ||
			startCol >= layout.width ||
			endCol < 0 ||
			endCol > layout.width ||
			(first === last && startCol >= endCol)
		)
			return undefined;

		const left = box.clip.x;
		const right = left + box.clip.width;
		const displayRight = box.paintedScrollbarColumn ?? right;
		const selection: SelectionColumns[] = [];
		const displayed: string[] = [];
		for (let row = first; row <= last; row++) {
			const start = (row === first ? Math.max(left, startCol) : left) - box.rect.x;
			const end = (row === last ? Math.min(displayRight, endCol) : displayRight) - box.rect.x;
			// Restore content covered by the scrollbar when the selection continues on the next row.
			selection.push({ row, start, end: row < last && start < end ? right - box.rect.x : end });
			displayed.push(displayedSelectionLine(lines[row]!, start, end).replace(/[ \t]+$/, ""));
		}
		return {
			displayed: displayed.join("\n").trimEnd(),
			source: copySelectionSource(lines, selection),
		};
	}

	/** Copy the active fullscreen text selection, if any, using the configured selection clipboard path. */
	async copyActiveSelectionToClipboard(): Promise<boolean> {
		const text = this.getActiveSelectionText();
		if (!text) return false;
		return this.copyTextToClipboard(text);
	}

	/** Drop the text selection and multi-click history, e.g. before the host replaces the transcript. */
	resetTextSelection(): void {
		this.clearTextSelection();
		this.lastClick = undefined;
	}

	/** The lines of the last rendered frame, one per terminal row, as written to the terminal. */
	getScreenLines(): string[] {
		return [...this.previousScreen];
	}

	get lastRenderWidth(): number {
		return this.previousScreenWidth;
	}

	setLayoutRoot(component: Component | undefined): void {
		if (this.layoutRoot === component) return;
		this.layoutRoot = component;
		this.currentLayout = undefined;
		this.requestRender();
	}

	override render(width: number): readonly string[] {
		return this.layoutRoot?.render(width) ?? super.render(width);
	}

	protected override getMountedRoots(): readonly Component[] {
		return this.layoutRoot ? [this.layoutRoot] : this.children;
	}

	private getPrimaryScrollView(): ScrollView {
		return this.currentLayout?.primaryScrollView ?? this.implicitScrollView;
	}

	private canRefreshTmuxCapabilities(): boolean {
		return isTmuxEnvironment() && isAutoDetectedCapabilities();
	}

	private shouldTrackTmuxClients(): boolean {
		return this.canRefreshTmuxCapabilities() || (this.tmuxPassthrough && this.tmuxPassthroughAll);
	}

	private shouldPollTmuxClients(): boolean {
		const tracking = this.tmuxClientTracking;
		if (!tracking || this.terminalFocusState === "unfocused") return false;
		if (tracking.deferSixel) return true;
		return this.hasActiveImages && tracking.hasActiveViewer !== false;
	}

	private applyCapabilities(
		capabilities: TerminalCapabilities,
		startClientTracking: boolean,
		initialTracking?: {
			initialSnapshot?: Promise<boolean | TmuxCapabilities>;
			knownTmuxClients?: Set<string>;
			hasActiveViewer?: boolean;
		},
	): void {
		this.imageProtocol = capabilities.images;
		this.kittyPlaceholders = this.imageProtocol === "kitty" && capabilities.kittyPlaceholders === true;
		this.tmuxPassthrough = this.kittyPlaceholders && capabilities.tmuxPassthrough === true;
		this.tmuxPassthroughAll = this.tmuxPassthrough && capabilities.tmuxPassthroughAll === true;
		if (this.imageProtocol !== "sixel") {
			clearTimeout(this.sixelScrollTimer);
			this.sixelScrollTimer = undefined;
		}
		this.visiblePaneUploadRetries = this.tmuxPassthrough ? (this.visiblePaneUploadRetries ?? new Set()) : undefined;
		if (this.shouldTrackTmuxClients()) {
			if (!this.tmuxClientTracking) {
				const initialSnapshot = initialTracking?.initialSnapshot;
				const knownTmuxClients = initialTracking?.knownTmuxClients;
				this.tmuxClientTracking = {
					hasActiveViewer: initialTracking?.hasActiveViewer,
					inFlight: false,
					queued: false,
					pendingRefresh: false,
					retryOnVisibleFocus: false,
					deferSixel: false,
					...(initialSnapshot ? { initialSnapshot } : {}),
					...(knownTmuxClients ? { knownTmuxClients } : {}),
				};
				if (startClientTracking && !knownTmuxClients) {
					this.scheduleTmuxClientRefresh({
						seedOnly: !initialSnapshot,
						deferSixel: Boolean(initialSnapshot && this.imageProtocol === "sixel"),
					});
				}
			}
			if (startClientTracking) this.syncTmuxClientPoll();
		} else {
			this.stopTmuxClientPoll();
			this.tmuxClientTracking = undefined;
		}
	}

	protected override handleTerminalResize(): void {
		if (this.tmuxClientTracking && this.canRefreshTmuxCapabilities()) {
			this.scheduleTmuxClientRefresh({ deferSixel: this.imageProtocol === "sixel" });
		} else {
			this.refreshTerminalCapabilities(false);
		}
		this.queryCellSize();
		this.requestRender();
	}

	protected override onCapabilitiesChanged(capabilities: TerminalCapabilities): void {
		this.uploadedKittyImages.clear();
		this.applyCapabilities(capabilities, this.altScreenActive);
		this.invalidate();
		this.requestRender(true);
	}

	protected override beforeTerminalStart(): void {
		this.endGesture();
		this.stopScrollbarHover();
		this.flashes.dispose();
		this.altScreenActive = true;
		let capabilities: TerminalCapabilities;
		let initialTracking:
			| {
					initialSnapshot?: Promise<boolean | TmuxCapabilities>;
					knownTmuxClients?: Set<string>;
					hasActiveViewer?: boolean;
			  }
			| undefined;
		if (this.canRefreshTmuxCapabilities()) {
			const initial = this.probeTmuxCapabilities?.() ?? takeStartupTmuxSnapshot() ?? probeTmuxCapabilitiesAsync();
			if (initial instanceof Promise) {
				initialTracking = { initialSnapshot: initial };
				capabilities = refreshCapabilities({
					force: true,
					tmuxProbe: () => ({ hyperlinks: false, sixel: false, clients: [] }),
				}).capabilities;
			} else {
				initialTracking = {
					knownTmuxClients: collectTrackedNativeTmuxClients(initial),
					hasActiveViewer: hasActiveTmuxViewer(initial),
				};
				capabilities = refreshCapabilities({ force: true, tmuxProbe: () => initial }).capabilities;
			}
		} else {
			capabilities = getCapabilities();
		}
		this.terminalFocusState = "unknown";
		this.hasActiveImages = false;
		this.suppressSixelOnStop = false;
		this.visiblePaneUploadRetries = undefined;
		this.stopTmuxClientPoll();
		this.tmuxClientTracking = undefined;
		this.applyCapabilities(capabilities, true, initialTracking);
		this.uploadedKittyImages.clear();
		if (capabilities.images === "iterm2" && !isTmuxEnvironment()) {
			// OSC 1337 placements cannot be cropped. Prefer native Kitty graphics when available.
			this.savedCapabilities = capabilities;
			this.imageProtocol = iTermSupportsKitty() ? "kitty" : "sixel";
			setCapabilities({ ...capabilities, images: this.imageProtocol });
			this.invalidate();
		}
		this.resetTextSelection();
		this.lastComponentClick = undefined;
		this.resetRenderState();
		const term = process.env.TERM?.toLowerCase() ?? "";
		// Multiplexers can lag when every pointer movement is forwarded. Button-motion
		// tracking preserves clicks, wheel events, selections, and scrollbar dragging.
		const mouseSequence =
			process.env.TMUX !== undefined ||
			process.env.ZELLIJ !== undefined ||
			process.env.STY !== undefined ||
			term.startsWith("tmux") ||
			term.startsWith("screen")
				? ENABLE_BUTTON_MOTION_MOUSE
				: ENABLE_ALL_MOTION_MOUSE;
		// A focus change in tmux can attach a different outer client with different image capabilities or cell size.
		this.reportFocus = this.mouseEnabled || this.tmuxPassthrough || isTmuxEnvironment();
		const inputModes = (this.mouseEnabled ? mouseSequence : "") + (this.reportFocus ? ENABLE_FOCUS_REPORTING : "");
		this.terminal.write(`${ENTER_ALT_SCREEN}${DISABLE_AUTOWRAP}${inputModes}\x1b[2J\x1b[H\x1b[?25l`);
	}

	protected override beforeTerminalStop(_options: TuiStopOptions): void {
		this.suppressSixelOnStop = this.tmuxClientTracking?.deferSixel === true;
		this.stopTmuxClientPoll();
		this.tmuxClientTracking = undefined;
		clearTimeout(this.sixelScrollTimer);
		this.sixelScrollTimer = undefined;
		this.closeSearch();
		this.endGesture();
		this.stopScrollbarHover();
		this.flashes.dispose();
		if (!this.altScreenActive) return;
		this.terminal.write(
			`${BEGIN_SYNCHRONIZED_OUTPUT}${this.deleteKittyImages()}${this.disableInputModes()}${ENABLE_AUTOWRAP}${END_SYNCHRONIZED_OUTPUT}`,
		);
		this.uploadedKittyImages.clear();
	}

	protected override afterTerminalStop(options: TuiStopOptions): void {
		const suppressSixel = this.suppressSixelOnStop;
		this.suppressSixelOnStop = false;
		if (!this.altScreenActive) return;
		this.altScreenActive = false;
		if (this.savedCapabilities && this.imageProtocol === "kitty") {
			// The transcript is on the main screen, where iTerm2 inline images follow scrollback.
			setCapabilities(this.savedCapabilities);
			this.invalidate();
		}
		if (options.preserveScreen) {
			this.terminal.write(`${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`);
		} else {
			const width = Math.max(1, this.terminal.columns);
			// Render like a frame, so components reuse their cached lines; applyLineResets removes the markers.
			const documentLines = this.resolveFakeCursors(renderForSelectionReader(() => this.render(width))).map(
				(line) => {
					const cleaned = line.replace(OSC133_ZONE_PREFIX, "");
					return suppressSixel && isSixelImageLine(cleaned) ? sixelFallbackLine(cleaned) : cleaned;
				},
			);
			const documentOutput = this.applyLineResets(
				documentLines.map((line) => line.replaceAll(CURSOR_MARKER, "")),
			).map((line) =>
				isImageLine(line) || visibleWidth(line) <= width ? line : sliceByColumn(line, 0, width, true),
			);
			let buffer = `${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}${DISABLE_AUTOWRAP}`;
			if (this.kittyPlaceholders) buffer += prepareKittyUnicodeUploads(documentOutput, new Map(), new Set());
			const maxSpan = Math.max(1, this.terminal.rows);
			for (let row = 0; row < documentOutput.length; row++) {
				if (row > 0) buffer += "\r\n";
				const line = documentOutput[row] ?? "";
				const sixelMeta = getSixelImageMetadata(line);
				if (sixelMeta && sixelMeta.rows > 1) {
					let totalSpan = 1;
					const totalLimit = Math.min(sixelMeta.rows, documentOutput.length - row);
					while (totalSpan < totalLimit && !isImageLine(documentOutput[row + totalSpan] ?? "")) {
						totalSpan++;
					}
					const predrawSpan = Math.min(totalSpan, maxSpan);
					// Draw covered reservation rows (including Box padding/backgrounds or side text) before the
					// Sixel payload so multi-row placements are never erased by later EL2 clears or padding spaces.
					buffer += "\r\x1b[2K";
					for (let offset = 1; offset < predrawSpan; offset++) {
						buffer += `\r\n\r\x1b[2K${documentOutput[row + offset] ?? ""}`;
					}
					if (predrawSpan > 1) buffer += `\x1b[${predrawSpan - 1}A`;
					buffer += `\r\x1b7${line}\x1b8`;
					if (predrawSpan > 1) buffer += `\x1b[${predrawSpan - 1}B`;
					// For placements taller than the terminal height, advance past remaining covered rows without
					// emitting EL2 clears or padded spaces that would overwrite the lower Sixel raster bands.
					for (let offset = predrawSpan; offset < totalSpan; offset++) {
						buffer += "\r\n";
					}
					row += totalSpan - 1;
				} else if (sixelMeta) {
					buffer += `\r\x1b[2K\x1b7${line}\x1b8`;
				} else {
					buffer += `\r\x1b[2K${line}`;
				}
			}
			buffer += `\x1b[0m${ENABLE_AUTOWRAP}\r\n\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`;
			this.terminal.write(buffer);
		}
		if (this.savedCapabilities) {
			setCapabilities(this.savedCapabilities);
			this.savedCapabilities = undefined;
		}
	}

	protected override getExitRestorePrefix(): string {
		const prefix = super.getExitRestorePrefix();
		if (!this.altScreenActive) return prefix;
		return `${END_SYNCHRONIZED_OUTPUT}${this.disableInputModes()}${ENABLE_AUTOWRAP}${prefix}`;
	}

	private disableInputModes(): string {
		return (this.reportFocus ? DISABLE_FOCUS_REPORTING : "") + (this.mouseEnabled ? DISABLE_MOUSE : "");
	}

	private applyTmuxCapabilitiesSnapshot(snapshot: boolean | TmuxCapabilities): boolean {
		const { capabilities, changed, cellDimensionsChanged } = refreshCapabilities({
			force: true,
			tmuxProbe: () => snapshot,
		});
		if (changed) {
			this.onCapabilitiesChanged(capabilities);
			return true;
		}
		if (cellDimensionsChanged) {
			this.invalidate();
			this.requestRender();
		}
		return false;
	}

	private scheduleTmuxClientRefresh(
		options: { retryVisibleFocus?: boolean; seedOnly?: boolean; deferSixel?: boolean } = {},
	): void {
		const tracking = this.tmuxClientTracking;
		if (!tracking) return;
		if (options.retryVisibleFocus) tracking.retryOnVisibleFocus = true;
		if (options.deferSixel) {
			tracking.deferSixel = true;
			this.syncTmuxClientPoll();
		}
		if (!options.seedOnly) tracking.pendingRefresh = true;
		if (tracking.inFlight) {
			tracking.queued = true;
			return;
		}
		tracking.inFlight = true;
		void this.drainTmuxClientRefresh(tracking);
	}

	private async drainTmuxClientRefresh(tracking: TmuxClientTracking): Promise<void> {
		try {
			while (this.tmuxClientTracking === tracking) {
				tracking.queued = false;
				const initialSnapshot = tracking.initialSnapshot;
				tracking.initialSnapshot = undefined;
				const isSeed = !initialSnapshot && tracking.knownTmuxClients === undefined && !tracking.pendingRefresh;
				tracking.pendingRefresh = false;
				const retryVisibleFocus = tracking.retryOnVisibleFocus;
				tracking.retryOnVisibleFocus = false;

				let snapshot: boolean | TmuxCapabilities | undefined;
				let failed = false;
				try {
					snapshot = await (initialSnapshot ??
						(this.probeTmuxCapabilities ? this.probeTmuxCapabilities() : probeTmuxCapabilitiesAsync()));
				} catch {
					failed = true;
				}

				if (this.tmuxClientTracking !== tracking) return;
				// A newer focus/resize/poll arrived while this snapshot was in flight: drop the stale snapshot and re-probe.
				if (tracking.queued) {
					if (retryVisibleFocus) tracking.retryOnVisibleFocus = true;
					continue;
				}
				// Keep SIXEL suppressed across failed probes until a fresh snapshot confirms client capabilities.
				if (failed || snapshot === undefined) break;

				const clients = collectTrackedNativeTmuxClients(snapshot);
				const activeViewer = hasActiveTmuxViewer(snapshot);
				tracking.hasActiveViewer = activeViewer;
				if (activeViewer) tracking.lastInputWakeupAt = undefined;
				const wasDeferringSixel = tracking.deferSixel;
				let capabilitiesChanged = false;
				if (!isSeed && this.canRefreshTmuxCapabilities()) {
					tracking.deferSixel = false;
					capabilitiesChanged = this.applyTmuxCapabilitiesSnapshot(snapshot);
				}
				if (!capabilitiesChanged) this.syncTmuxClientPoll();
				const known = tracking.knownTmuxClients;
				tracking.knownTmuxClients = clients;
				if (capabilitiesChanged) break;
				if (wasDeferringSixel && !tracking.deferSixel && this.imageProtocol === "sixel") {
					this.requestViewRender();
				}
				if (retryVisibleFocus && this.tmuxPassthrough && !this.tmuxPassthroughAll) {
					this.retryVisiblePaneUploads();
				} else if (known && this.tmuxPassthrough && this.tmuxPassthroughAll) {
					for (const client of clients) {
						if (known.has(client)) continue;
						this.retryVisiblePaneUploads();
						break;
					}
				}
				if (!tracking.queued) break;
			}
		} finally {
			if (this.tmuxClientTracking === tracking) {
				tracking.inFlight = false;
				if (tracking.queued) {
					tracking.inFlight = true;
					void this.drainTmuxClientRefresh(tracking);
				}
			}
		}
	}

	private syncTmuxClientPoll(): void {
		const tracking = this.tmuxClientTracking;
		if (!tracking || !this.shouldPollTmuxClients()) {
			this.stopTmuxClientPoll();
			return;
		}
		if (tracking.timer) return;
		// tmux suppresses focus-in when another client already holds pane focus; poll lightly while active.
		const timer = setInterval(() => {
			if (this.tmuxClientTracking !== tracking) {
				clearInterval(timer);
				if (tracking.timer === timer) tracking.timer = undefined;
				return;
			}
			if (!tracking.inFlight) this.scheduleTmuxClientRefresh();
		}, TMUX_CLIENT_POLL_INTERVAL_MS);
		tracking.timer = timer;
		timer.unref();
	}

	private stopTmuxClientPoll(): void {
		const tracking = this.tmuxClientTracking;
		if (!tracking?.timer) return;
		clearInterval(tracking.timer);
		tracking.timer = undefined;
	}

	private retryVisiblePaneUploads(): void {
		const retries = this.visiblePaneUploadRetries;
		if (!retries || !this.uploadedKittyImages.size) return;
		for (const id of this.uploadedKittyImages.keys()) retries.add(id);
		this.requestViewRender();
	}

	protected override getExitRestoreSuffix(): string {
		// Kitty keyboard flags are per screen, so the terminal pops them before the alternate screen is left.
		return `${super.getExitRestoreSuffix()}${this.altScreenActive ? `${EXIT_ALT_SCREEN}\x1b[?25h` : ""}`;
	}

	private deleteKittyImages(): string {
		if (this.kittyPlaceholders) {
			return deleteKittyUnicodeImages(this.uploadedKittyImages.keys(), this.tmuxPassthrough);
		}
		return this.imageProtocol === "kitty" ? deleteAllKittyImages() : "";
	}

	private prepareKittyScreen(screen: string[]): { lines: string[]; commands: string; visible: boolean } {
		const visibleImageIds = new Set<number>();
		let commands = this.kittyPlaceholders
			? prepareKittyUnicodeUploads(screen, this.uploadedKittyImages, visibleImageIds, this.visiblePaneUploadRetries)
			: "";
		const lines = this.kittyPlaceholders
			? screen
			: screen.map((line) => {
					const placement = getKittyImagePlacement(line);
					if (!placement) return line;
					visibleImageIds.add(placement.imageId);

					const cachedImage = this.uploadedKittyImages.get(placement.imageId);
					const nextCachedImage = {
						transmissionGeneration: placement.transmissionGeneration,
						transmissionBytes: placement.transmissionBytes,
						estimatedDecodedBytes: placement.estimatedDecodedBytes,
						deletion: deleteKittyImage(placement.imageId),
					};
					if (cachedImage) this.uploadedKittyImages.delete(placement.imageId);
					this.uploadedKittyImages.set(placement.imageId, nextCachedImage);

					return cachedImage?.transmissionGeneration === placement.transmissionGeneration
						? placement.replacementLine
						: line;
				});

		let cachedOffscreenImageCount = 0;
		let cachedOffscreenTransmissionBytes = 0;
		let cachedOffscreenDecodedBytes = 0;
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (visibleImageIds.has(imageId)) continue;
			cachedOffscreenImageCount += 1;
			cachedOffscreenTransmissionBytes += cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes += cachedImage.estimatedDecodedBytes;
		}

		const evictedPlaceholderIds: number[] = [];
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (
				cachedOffscreenImageCount <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES &&
				cachedOffscreenTransmissionBytes <= MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES &&
				cachedOffscreenDecodedBytes <= MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES
			) {
				break;
			}
			if (visibleImageIds.has(imageId)) continue;
			if (this.kittyPlaceholders) evictedPlaceholderIds.push(imageId);
			else commands += cachedImage.deletion;
			this.uploadedKittyImages.delete(imageId);
			this.visiblePaneUploadRetries?.delete(imageId);
			cachedOffscreenImageCount -= 1;
			cachedOffscreenTransmissionBytes -= cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes -= cachedImage.estimatedDecodedBytes;
		}
		if (evictedPlaceholderIds.length > 0) {
			commands += deleteKittyUnicodeImages(evictedPlaceholderIds, this.tmuxPassthrough);
		}
		return { lines, commands, visible: visibleImageIds.size > 0 };
	}

	protected override resetRenderState(): void {
		// After a tmux reattach the new outer terminal may not have the old uploads.
		if (this.kittyPlaceholders) this.uploadedKittyImages.clear();
		this.visiblePaneUploadRetries?.clear();
		this.syncTmuxClientPoll();
		this.previousScreen = [];
		this.selectionScreen = [];
		this.previousScreenWidth = 0;
		this.previousScreenHeight = 0;
		this.previousCursor = undefined;
		this.currentLayout = undefined;
	}

	protected override hideTerminalCursor(): void {
		super.hideTerminalCursor();
		this.previousCursor = undefined;
	}

	/** Prepend older rows without moving the reader or the active selection. */
	prependScrollViewContent(scrollView: ScrollView, mutateContent: () => void): number {
		return Math.max(0, this.mutateScrollViewPrefix(scrollView, mutateContent));
	}

	/** Coalesce prefix eviction until the reader is back at the end and no interaction needs the old rows. */
	scheduleScrollbackTrim(trim: ScrollbackTrim): void {
		this.pendingScrollbackTrim = trim;
	}

	private shiftScrollAnchors(scrollView: ScrollView, delta: number): void {
		if (delta > 0) {
			if (this.selectionAnchor?.scrollView === scrollView) this.selectionAnchor.row += delta;
			if (this.selectionFocus?.scrollView === scrollView) this.selectionFocus.row += delta;
			if (this.lastClick?.scrollView === scrollView) this.lastClick.row += delta;
			if (this.gesture.kind === "selection" && this.gesture.unit) {
				if (this.gesture.unit.range.start.scrollView === scrollView) {
					this.gesture.unit.range.start.row += delta;
				}
				if (this.gesture.unit.range.end.scrollView === scrollView) {
					this.gesture.unit.range.end.row += delta;
				}
			}
		}
		if (this.activeSearch && scrollView === this.getPrimaryScrollView()) {
			this.activeSearch.anchorRow = Math.max(0, this.activeSearch.anchorRow + delta);
		}
	}

	/** Measure both frames in the selection reader context so warm text and Markdown caches stay valid. */
	private mutateScrollViewPrefix(scrollView: ScrollView, mutateContent: () => void): number {
		if (!this.currentLayout || scrollView.viewportHeight <= 0 || scrollView.contentWidth <= 0) {
			mutateContent();
			return 0;
		}
		return renderForSelectionReader(() => {
			const beforeLines = scrollView.renderDocumentLines();
			mutateContent();
			// The current layout's render cache still holds the old rows, so the next frame must not reuse it.
			this.contentChanged = true;
			const nextLines = scrollView.renderDocumentLines();
			const delta = nextLines.length - beforeLines.length;
			scrollView.prependContentRows(Math.max(0, delta), nextLines.length);
			if (delta < 0 && !scrollView.isFollowingEnd) {
				scrollView.scrollTo(scrollView.scrollTop + delta, { disableFollow: true });
			}
			this.shiftScrollAnchors(scrollView, delta);
			const box = this.currentLayout ? getScrollViewBox(this.currentLayout, scrollView) : undefined;
			if (box) {
				box.scrollContentLines = nextLines;
				if (box.children[0]) {
					box.children[0].rect = { ...box.children[0].rect, height: nextLines.length };
				}
			}
			return delta;
		});
	}

	private deferSixelWhileScrolling(): void {
		if (this.imageProtocol !== "sixel" || this.sixelScrollSettleMs <= 0) return;
		if (this.sixelScrollTimer) {
			this.sixelScrollTimer.refresh();
			return;
		}
		this.sixelScrollTimer = setTimeout(() => {
			this.sixelScrollTimer = undefined;
			this.requestViewRender();
		}, this.sixelScrollSettleMs).unref();
	}

	scrollBy(lines: number): void {
		if (this.getPrimaryScrollView().scrollBy(lines) !== lines) this.deferSixelWhileScrolling();
		this.requestViewRender();
	}

	scrollToTop(): void {
		this.onEnsureFullContent?.();
		const view = this.getPrimaryScrollView();
		const before = view.scrollTop;
		view.scrollToStart();
		if (view.scrollTop !== before) this.deferSixelWhileScrolling();
		this.requestViewRender();
	}

	scrollToBottom(): void {
		const view = this.getPrimaryScrollView();
		const before = view.scrollTop;
		view.scrollToEnd();
		if (view.scrollTop !== before) this.deferSixelWhileScrolling();
		this.requestViewRender();
	}

	private scrollToPrompt(direction: -1 | 1): void {
		if (!this.currentLayout) return;
		const scrollView = this.getPrimaryScrollView();
		let lines = getScrollViewBox(this.currentLayout, scrollView)?.scrollContentLines;
		if (!lines) return;

		let searchFrom = scrollView.scrollTop + direction;
		while (true) {
			for (let row = searchFrom; row >= 0 && row < lines.length; row += direction) {
				if (!OSC133_PROMPT_START.test(lines[row] ?? "")) continue;
				if (row !== scrollView.scrollTop) this.deferSixelWhileScrolling();
				scrollView.scrollTo(row);
				this.requestViewRender();
				return;
			}
			if (direction !== -1 || !this.onHydrateOlderContent) return;
			const previousLength = lines.length;
			if (!this.onHydrateOlderContent()) return;
			const nextLines = getScrollViewBox(this.currentLayout, scrollView)?.scrollContentLines;
			if (!nextLines || nextLines.length <= previousLength) return;
			searchFrom = nextLines.length - previousLength - 1;
			lines = nextLines;
		}
	}

	private toggleSearch(): void {
		if (this.activeSearch) {
			this.closeSearch();
			return;
		}
		this.onEnsureFullContent?.();
		const component = new AltScreenSearchComponent(
			(query) => this.updateSearchQuery(query),
			this.searchNavigationButtonStyle,
		);
		const search: ActiveSearch = {
			component,
			index: new AltScreenSearchIndex(),
			query: "",
			matches: [],
			selectedIndex: -1,
			anchorRow: this.getPrimaryScrollView().scrollTop,
			selectionMode: "query",
		};
		this.activeSearch = search;
		search.overlay = this.showOverlay(component, {
			anchor: "top-right",
			width: "40%",
			minWidth: 32,
			margin: 1,
		});
	}

	private closeSearch(): void {
		const search = this.activeSearch;
		if (!search) return;
		this.activeSearch = undefined;
		search.overlay?.hide();
		this.requestRender();
	}

	private updateSearchQuery(query: string): void {
		const search = this.activeSearch;
		if (!search || query === search.query) return;
		const selected = search.matches[search.selectedIndex];
		search.anchorRow = selected?.segments[0]?.row ?? this.getPrimaryScrollView().scrollTop;
		search.query = query;
		search.selectionMode = "query";
		search.component.setResult(-1, 0);
		this.requestRender();
	}

	private navigateSearch(direction: -1 | 1): void {
		const search = this.activeSearch;
		if (!search?.query) return;
		search.selectionMode = direction < 0 ? "previous" : "next";
		this.requestRender();
	}

	private getSearchNavigationDirectionAt(x: number, y: number): -1 | 1 | undefined {
		const search = this.activeSearch;
		const bounds = search?.overlay?.getBounds();
		if (!search || !bounds) return undefined;
		if (x < bounds.col || x >= bounds.col + bounds.width || y < bounds.row || y >= bounds.row + bounds.height) {
			return undefined;
		}
		return search.component.getNavigationDirectionAt(y - bounds.row, x - bounds.col);
	}

	private handleSearchMouseEvent(event: SgrMouseEvent): boolean {
		const search = this.activeSearch;
		if (!search) return false;
		const direction = this.getSearchNavigationDirectionAt(event.x, event.y);
		if (search.component.setHoveredNavigationDirection(direction)) this.requestRender();
		if (direction === undefined || event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) {
			return false;
		}
		this.navigateSearch(direction);
		return true;
	}

	private refreshSearch(layout: LayoutFrame): boolean {
		const search = this.activeSearch;
		if (!search) return false;
		const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
		const box = getScrollViewBox(layout, scrollView);
		const lines = box?.scrollContentLines;
		if (!lines || !search.query.trim()) {
			search.matches = [];
			search.selectedIndex = -1;
			search.selectedKey = undefined;
			search.selectionMode = "retain";
			search.component.setResult(-1, 0);
			return false;
		}

		const shouldRevealSelection = search.selectionMode !== "retain";
		const result = search.index.search(lines, search.query);
		const matches = result.matches;
		search.matches = matches;
		if (!result.changed && search.selectionMode === "retain") return false;

		const exactIndex = result.changed
			? search.selectedKey
				? matches.findIndex((match) => getAltScreenSearchMatchKey(match) === search.selectedKey)
				: -1
			: search.selectedIndex;
		let selectedIndex = -1;
		if (matches.length > 0) {
			if (search.selectionMode === "query") {
				let low = 0;
				let high = matches.length;
				while (low < high) {
					const middle = low + Math.floor((high - low) / 2);
					if ((matches[middle]!.segments[0]?.row ?? 0) < search.anchorRow) low = middle + 1;
					else high = middle;
				}
				selectedIndex = low < matches.length ? low : 0;
			} else if (search.selectionMode === "next") {
				const baseIndex = exactIndex >= 0 ? exactIndex : Math.min(search.selectedIndex, matches.length - 1);
				selectedIndex = baseIndex < 0 ? 0 : (baseIndex + 1) % matches.length;
			} else if (search.selectionMode === "previous") {
				const baseIndex = exactIndex >= 0 ? exactIndex : Math.min(search.selectedIndex, matches.length - 1);
				selectedIndex = baseIndex < 0 ? matches.length - 1 : (baseIndex - 1 + matches.length) % matches.length;
			} else {
				selectedIndex =
					exactIndex >= 0 ? exactIndex : Math.min(Math.max(0, search.selectedIndex), matches.length - 1);
			}
		}

		search.selectedIndex = selectedIndex;
		search.selectedKey = selectedIndex >= 0 ? getAltScreenSearchMatchKey(matches[selectedIndex]!) : undefined;
		search.selectionMode = "retain";
		search.component.setResult(selectedIndex, matches.length);
		if (!shouldRevealSelection) return false;

		const selected = matches[selectedIndex];
		const firstSegment = selected?.segments[0];
		const lastSegment = selected?.segments[selected.segments.length - 1];
		if (!box || !firstSegment || !lastSegment || scrollView.viewportHeight <= 0) return false;
		const before = scrollView.scrollTop;
		const visibleBottom = before + scrollView.viewportHeight - 1;
		let target = before;
		if (firstSegment.row < before || lastSegment.row > visibleBottom) {
			target = firstSegment.row - Math.floor(scrollView.viewportHeight / 3);
		}
		scrollView.scrollTo(target, { disableFollow: true });
		return scrollView.scrollTop !== before;
	}

	/** Show a transient message in the alternate-screen flash stack. */
	flash(message: string, durationMs?: number): void {
		this.flashes.flash(message, durationMs);
	}

	/** Focused overlays and components that capture viewport input receive viewport keys instead of the transcript. */
	private shouldDeferViewportInput(): boolean {
		if (this.getFocusedComponent()?.capturesViewportInput) return true;
		return this.isOverlayFocused() && this.activeSearch?.overlay?.isFocused() !== true;
	}

	private handleViewportInput(data: string): { consume?: boolean } | undefined {
		if (data === FOCUS_OUT) {
			this.terminalFocusState = "unfocused";
			this.syncTmuxClientPoll();
			// Losing focus cancels the active gesture. A selection still being dragged is dropped, repainting only
			// if it was visible; a completed selection stays.
			if (this.gesture.kind === "selection") {
				const visible = this.getSelectionBounds() !== undefined;
				this.clearTextSelection();
				if (visible) this.requestRender();
			} else {
				this.endGesture();
			}
			this.stopScrollbarHover();
			if (this.activeSearch?.component.setHoveredNavigationDirection(undefined)) this.requestRender();
			this.lastComponentClick = undefined;
			this.lastClick = undefined;
			return { consume: true };
		}
		if (data === FOCUS_IN) {
			const wasFocused = this.terminalFocusState === "focused";
			this.terminalFocusState = "focused";
			if (!wasFocused || this.tmuxClientTracking?.hasActiveViewer === false) {
				// A replacement client can keep the same grid and never trigger a resize.
				if (isTmuxEnvironment()) this.queryCellSize();
				if (this.tmuxClientTracking) {
					this.scheduleTmuxClientRefresh({
						retryVisibleFocus: this.tmuxPassthrough && !this.tmuxPassthroughAll,
						deferSixel: this.imageProtocol === "sixel",
					});
				} else if (this.tmuxPassthrough && !this.tmuxPassthroughAll) {
					// Visible-pane passthrough does not acknowledge which writes reached the outer terminal.
					this.retryVisiblePaneUploads();
				}
			}
			this.syncTmuxClientPoll();
			return { consume: true };
		}

		// User input while polling is paused (e.g. reattached at the same grid size with focus-events off)
		// proves an active client is interacting with this pane; re-probe immediately with a burst cooldown.
		if (
			this.tmuxClientTracking &&
			this.tmuxClientTracking.hasActiveViewer === false &&
			!this.tmuxClientTracking.inFlight &&
			this.terminalFocusState !== "unfocused"
		) {
			const now = Date.now();
			if (
				this.tmuxClientTracking.lastInputWakeupAt === undefined ||
				now - this.tmuxClientTracking.lastInputWakeupAt >= TMUX_CLIENT_POLL_INTERVAL_MS
			) {
				this.tmuxClientTracking.lastInputWakeupAt = now;
				this.scheduleTmuxClientRefresh({
					retryVisibleFocus: this.tmuxPassthrough && !this.tmuxPassthroughAll,
					deferSixel: this.imageProtocol === "sixel",
				});
			}
		}

		const wheelEvent = this.parseWheelEvent(data);
		if (wheelEvent) {
			const lines = this.wheelScroll.next(wheelEvent.direction, performance.now());
			// SGR mouse button codes use bit 3 (value 8) for the Alt modifier.
			const wheelDelta =
				wheelEvent.direction * ((wheelEvent.button & 8) !== 0 ? lines * ALT_WHEEL_SCROLL_MULTIPLIER : lines);
			const event = this.createMouseEvent("wheel", wheelEvent.button, wheelEvent.x, wheelEvent.y, { wheelDelta });
			const overlay = this.dispatchMouseToOverlay(event);
			const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(event));
			if (result) {
				if (this.applyMouseDispatchResult(event, result)) this.requestRender();
				return { consume: true };
			}
			this.routeWheel(wheelEvent, wheelDelta);
			return { consume: true };
		}
		const mouseEvent = this.parseSgrMouseEvent(data);
		if (mouseEvent) {
			this.handleMouseEvent(mouseEvent);
			return { consume: true };
		}
		if (this.isMouseSequence(data)) return { consume: true };

		const keybindings = getKeybindings();
		const isRelease = isKeyRelease(data);
		if (keybindings.matches(data, "tui.altScreen.search")) {
			if (!isRelease) this.toggleSearch();
			return { consume: true };
		}
		if (this.activeSearch?.overlay?.isFocused()) {
			if (keybindings.matches(data, "tui.altScreen.searchNext")) {
				if (!isRelease) this.navigateSearch(1);
				return { consume: true };
			}
			if (keybindings.matches(data, "tui.altScreen.searchPrevious")) {
				if (!isRelease) this.navigateSearch(-1);
				return { consume: true };
			}
			if (keybindings.matches(data, "tui.altScreen.searchClose")) {
				if (!isRelease) this.closeSearch();
				return { consume: true };
			}
		}
		if (this.shouldDeferViewportInput()) return undefined;
		if (keybindings.matches(data, "tui.altScreen.pageUp")) {
			if (!isRelease) {
				this.scrollBy(-Math.max(1, this.getPrimaryScrollView().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.pageDown")) {
			if (!isRelease) {
				this.scrollBy(Math.max(1, this.getPrimaryScrollView().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageUp")) {
			if (!isRelease) this.scrollBy(-Math.max(1, Math.floor(this.getPrimaryScrollView().viewportHeight / 2)));
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageDown")) {
			if (!isRelease) this.scrollBy(Math.max(1, Math.floor(this.getPrimaryScrollView().viewportHeight / 2)));
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.lineUp")) {
			if (!isRelease) this.scrollBy(-1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.lineDown")) {
			if (!isRelease) this.scrollBy(1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.previousPrompt")) {
			if (!isRelease) this.scrollToPrompt(-1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.nextPrompt")) {
			if (!isRelease) this.scrollToPrompt(1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.top")) {
			if (!isRelease) this.scrollToTop();
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.bottom")) {
			if (!isRelease) this.scrollToBottom();
			return { consume: true };
		}
		return undefined;
	}

	private decodeMouseButton(button: number): TuiMouseButton {
		switch (button & 3) {
			case 0:
				return "left";
			case 1:
				return "middle";
			case 2:
				return "right";
			default:
				return "none";
		}
	}

	private createMouseEvent(
		type: TuiMouseEvent["type"],
		button: number,
		x: number,
		y: number,
		extra: Partial<Pick<TuiMouseEvent, "wheelDelta" | "clickCount">> = {},
	): TuiMouseEvent {
		return {
			type,
			button: type === "wheel" ? "none" : this.decodeMouseButton(button),
			x,
			y,
			screenX: x,
			screenY: y,
			width: Math.max(1, this.terminal.columns),
			height: Math.max(1, this.terminal.rows),
			shift: (button & 4) !== 0,
			alt: (button & 8) !== 0,
			ctrl: (button & 16) !== 0,
			...(extra.wheelDelta === undefined ? {} : { wheelDelta: extra.wheelDelta }),
			...(extra.clickCount === undefined ? {} : { clickCount: extra.clickCount }),
		};
	}

	private dispatchMouseToLayout(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		if (!this.currentLayout) return undefined;
		const visited = new Set<Component>();
		const boxes = getLayoutBoxesAt(this.currentLayout, event.screenX, event.screenY);
		for (const box of boxes) {
			if (visited.has(box.component)) continue;
			if (getLayoutNode(box.component) && box.component.handleMouse === Container.prototype.handleMouse) continue;
			visited.add(box.component);
			const result = dispatchMouseEvent(box.component, {
				...event,
				x: event.screenX - box.rect.x,
				y: event.screenY - box.rect.y,
				width: box.rect.width,
				height: box.rect.height,
			});
			if (result) return result;
		}
		return undefined;
	}

	private applyMouseDispatchResult(event: TuiMouseEvent, result: TuiMouseDispatchResult): boolean {
		const focusTarget = this.resolveMouseFocusTarget(result.focusTarget ?? result.target.component);
		const focusChanged = result.focus === true && this.getFocusedComponent() !== focusTarget;
		if (result.focus) this.setFocus(focusTarget);
		if (result.capture) this.captureMouse(result.target);
		return (
			result.render ??
			(focusChanged ||
				event.type === "press" ||
				event.type === "click" ||
				event.type === "drag" ||
				event.type === "wheel")
		);
	}

	private dispatchMouseToTarget(
		event: TuiMouseEvent,
		target: TuiMouseDispatchTarget,
	): TuiMouseDispatchResult | undefined {
		return dispatchMouseEvent(target.component, retargetMouseEvent(event, target));
	}

	private getComponentClickCount(target: TuiMouseDispatchTarget, x: number, y: number): number {
		const now = Date.now();
		const previous = this.lastComponentClick;
		const count =
			previous &&
			now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
			previous.component === target.component &&
			previous.x === x &&
			previous.y === y
				? (previous.count % 3) + 1
				: 1;
		this.lastComponentClick = { timestamp: now, count, component: target.component, x, y };
		return count;
	}

	/** Clears the text selection and ends the gesture that was dragging it out. */
	private clearTextSelection(): void {
		if (this.gesture.kind === "selection") this.endGesture();
		this.selectionAnchor = undefined;
		this.selectionFocus = undefined;
		this.completedSelectionText = undefined;
	}

	/** Starts `gesture`, ending the previous one. */
	private startGesture(gesture: ComponentGesture | ScrollbarGesture | SelectionGesture): void {
		this.endGesture();
		this.gesture = gesture;
	}

	/** Ends the active gesture and stops its auto-scroll. The text selection stays. */
	private endGesture(): void {
		if (this.gesture.kind === "selection") this.stopSelectionAutoScroll(this.gesture);
		this.gesture = NO_GESTURE;
	}

	/** Routes later pointer events to a component that asked to capture them, until a release. */
	private captureMouse(target: TuiMouseDispatchTarget): void {
		if (this.gesture.kind === "component") this.gesture.target = target;
		else this.startGesture({ kind: "component", target, clickPoint: undefined });
	}

	private handleMouseEvent(raw: SgrMouseEvent): void {
		const isMotion = (raw.button & 32) !== 0;
		const type: TuiMouseEvent["type"] = raw.release
			? "release"
			: isMotion
				? this.decodeMouseButton(raw.button) === "none"
					? "move"
					: "drag"
				: "press";
		const event = this.createMouseEvent(type, raw.button, raw.x, raw.y);

		// Component and scrollbar gestures receive every event until their release, wherever the pointer is,
		// so an overlay that opens during the drag cannot take the release. A text selection lets components
		// under the pointer handle its events first. One of them may take the primary button's release, so
		// that release ends the selection gesture here.
		const gesture = this.gesture;
		if (gesture.kind === "component") {
			this.continueComponentGesture(gesture, event, raw);
			return;
		}
		if (gesture.kind === "scrollbar") {
			this.continueScrollbarDrag(gesture, raw);
			return;
		}
		if (gesture.kind === "selection" && raw.release && isPrimaryButtonEvent(raw)) this.endGesture();

		if (this.handleSearchMouseEvent(raw)) return;

		const overlay = this.dispatchMouseToOverlay(event);
		if (!overlay.hit) {
			if (this.handleScrollToEndIndicatorMouseEvent(raw)) return;
			if (this.startScrollbarDrag(raw)) return;
			this.updateScrollbarHover(raw.x, raw.y);
		} else {
			this.stopScrollbarHover();
		}

		const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(event));
		if (result) {
			const render = this.applyMouseDispatchResult(event, result);
			if (type === "press") {
				this.clearTextSelection();
				this.startGesture({ kind: "component", target: result.target, clickPoint: { x: raw.x, y: raw.y } });
			}
			if (render) this.requestRender();
			return;
		}

		if (this.handleRightClickPaste(raw)) return;
		this.handleSelectionMouseEvent(raw, gesture);
	}

	/** Sends an event to the component that owns the gesture; a release where it was pressed also clicks it. */
	private continueComponentGesture(gesture: ComponentGesture, event: TuiMouseEvent, raw: SgrMouseEvent): void {
		const target = gesture.target;
		if (gesture.clickPoint && (raw.x !== gesture.clickPoint.x || raw.y !== gesture.clickPoint.y)) {
			gesture.clickPoint = undefined;
			this.lastComponentClick = undefined;
		}
		let render = false;
		const targetResult = this.dispatchMouseToTarget(event, target);
		if (targetResult) render = this.applyMouseDispatchResult(event, targetResult);
		if (raw.release) {
			if (gesture.clickPoint) {
				const clickEvent = this.createMouseEvent("click", raw.button, raw.x, raw.y, {
					clickCount: this.getComponentClickCount(target, raw.x, raw.y),
				});
				const clickResult = this.dispatchMouseToTarget(clickEvent, target);
				if (clickResult) render = this.applyMouseDispatchResult(clickEvent, clickResult) || render;
			}
			this.endGesture();
		}
		if (render) this.requestRender();
	}

	private parseWheelEvent(data: string): WheelEvent | undefined {
		const sgr = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(data);
		if (sgr) {
			const button = Number.parseInt(sgr[1], 10);
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: Number.parseInt(sgr[2], 10) - 1,
				y: Number.parseInt(sgr[3], 10) - 1,
				button,
			};
		}
		if (data.length === 6 && data.startsWith("\x1b[M")) {
			const button = data.charCodeAt(3) - 32;
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: data.charCodeAt(4) - 33,
				y: data.charCodeAt(5) - 33,
				button,
			};
		}
		return undefined;
	}

	private routeWheel(event: WheelEvent, delta: number): void {
		let remaining = delta;
		let contained = false;
		const seen = new Set<ScrollView>();
		for (const scrollView of this.currentLayout ? getScrollViewsAt(this.currentLayout, event.x, event.y) : []) {
			seen.add(scrollView);
			remaining = scrollView.scrollBy(remaining);
			if (remaining === 0) break;
			if (scrollView.overscroll === "contain") {
				contained = true;
				break;
			}
		}
		const primary = this.getPrimaryScrollView();
		if (remaining !== 0 && !contained && !seen.has(primary)) remaining = primary.scrollBy(remaining);
		if (remaining !== delta) this.deferSixelWhileScrolling();
		this.updateScrollbarHover(event.x, event.y);
		// Scrolling moves the viewport only. Reusing the previous component output keeps a wheel
		// frame O(viewport); re-rendering a long transcript on every wheel event saturated a core.
		this.requestViewRender();
	}

	private parseSgrMouseEvent(data: string): SgrMouseEvent | undefined {
		const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
		if (!match) return undefined;
		const button = Number.parseInt(match[1], 10);
		if ((button & 64) !== 0) return undefined;
		return {
			button,
			x: Number.parseInt(match[2], 10) - 1,
			y: Number.parseInt(match[3], 10) - 1,
			release: match[4] === "m",
		};
	}

	private handleRightClickPaste(event: SgrMouseEvent): boolean {
		if (
			!this.onRightClickPaste ||
			process.platform !== "win32" ||
			terminalPastesOnRightClick() ||
			event.release ||
			event.button !== 2
		) {
			return false;
		}
		try {
			this.onRightClickPaste();
		} catch {
			// Clipboard paste is best-effort.
		}
		return true;
	}

	private handleScrollToEndIndicatorMouseEvent(event: SgrMouseEvent): boolean {
		const rect = this.scrollToEndIndicatorRect;
		if (!rect || event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
		if (event.y !== rect.row || event.x < rect.column || event.x >= rect.column + rect.width) return false;
		this.scrollToBottom();
		return true;
	}

	private getScrollbarTargetAt(x: number, y: number, includeHiddenAuto = false): ScrollbarTarget | undefined {
		if (this.hasOverlay() || !this.currentLayout || this.currentLayout.sixelRows?.has(y)) return undefined;
		for (const scrollView of getScrollViewsAt(this.currentLayout, x, y)) {
			const box = getScrollViewBox(this.currentLayout, scrollView);
			const geometry = box ? getScrollbarGeometry(box, includeHiddenAuto) : undefined;
			if (
				geometry &&
				x === geometry.column &&
				y >= geometry.trackTop &&
				y < geometry.trackTop + geometry.trackHeight
			) {
				return { scrollView, geometry };
			}
		}
		return undefined;
	}

	private setScrollbarHover(scrollView: ScrollView | undefined): void {
		if (scrollView === this.scrollbarHover) return;
		this.scrollbarHover?.setScrollbarActive(false);
		this.scrollbarHover = scrollView;
		this.scrollbarHover?.setScrollbarActive(true);
	}

	private updateScrollbarHover(x: number, y: number): void {
		this.setScrollbarHover(this.getScrollbarTargetAt(x, y, true)?.scrollView);
	}

	private stopScrollbarHover(): void {
		this.setScrollbarHover(undefined);
	}

	private scrollScrollbarToPointer(
		scrollView: ScrollView,
		geometry: ScrollbarGeometry,
		pointerY: number,
		grabOffset: number,
	): void {
		const maxThumbOffset = geometry.trackHeight - geometry.thumbHeight;
		const thumbOffset = Math.max(0, Math.min(maxThumbOffset, pointerY - geometry.trackTop - grabOffset));
		const scrollTop = maxThumbOffset === 0 ? 0 : Math.round((thumbOffset / maxThumbOffset) * geometry.maxScrollTop);
		if (scrollTop === 0 && scrollView === this.getPrimaryScrollView()) {
			this.onEnsureFullContent?.();
		}
		if (scrollView.scrollTop !== scrollTop) this.deferSixelWhileScrolling();
		scrollView.scrollTo(scrollTop);
	}

	/** Moves a dragged scrollbar thumb with the pointer; the release ends the drag and refreshes hover. */
	private continueScrollbarDrag(gesture: ScrollbarGesture, event: SgrMouseEvent): void {
		if (event.release) {
			this.endGesture();
			this.updateScrollbarHover(event.x, event.y);
			return;
		}
		const box = this.currentLayout ? getScrollViewBox(this.currentLayout, gesture.scrollView) : undefined;
		const geometry = box ? getScrollbarGeometry(box) : undefined;
		if (geometry) this.scrollScrollbarToPointer(gesture.scrollView, geometry, event.y, gesture.grabOffset);
	}

	/** Starts a scrollbar drag for a primary-button press on a scrollbar; returns whether it did. */
	private startScrollbarDrag(event: SgrMouseEvent): boolean {
		if (event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
		const target = this.getScrollbarTargetAt(event.x, event.y);
		if (!target) return false;
		this.resetTextSelection();
		this.setScrollbarHover(target.scrollView);
		const onThumb =
			event.y >= target.geometry.thumbTop && event.y < target.geometry.thumbTop + target.geometry.thumbHeight;
		const grabOffset = onThumb ? event.y - target.geometry.thumbTop : Math.floor(target.geometry.thumbHeight / 2);
		if (!onThumb) this.scrollScrollbarToPointer(target.scrollView, target.geometry, event.y, grabOffset);
		this.startGesture({ kind: "scrollbar", scrollView: target.scrollView, grabOffset });
		return true;
	}

	private getScrollSelectionPoint(scrollView: ScrollView, x: number, y: number): SelectionPoint | undefined {
		if (!this.currentLayout) return undefined;
		const box = getScrollViewBox(this.currentLayout, scrollView);
		if (!box || box.rect.height <= 0 || box.clip.height <= 0) return undefined;
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			this.terminal.rows - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		if (visibleBottom < visibleTop) return undefined;
		const pointerRow = Math.max(visibleTop, Math.min(visibleBottom, y));
		const maxContentRow = Math.max(0, (box.scrollContentLines?.length ?? 1) - 1);
		return {
			row: Math.max(0, Math.min(maxContentRow, scrollView.scrollTop + pointerRow - box.rect.y)),
			col: Math.max(0, Math.min(box.rect.width - 1, x - box.rect.x)),
			scrollView,
		};
	}

	private getSelectionPoint(event: SgrMouseEvent, scrollView?: ScrollView): SelectionPoint {
		if (scrollView) {
			const point = this.getScrollSelectionPoint(scrollView, event.x, event.y);
			if (point) return point;
		}
		return {
			row: Math.max(0, Math.min(this.terminal.rows - 1, event.y)),
			col: Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
		};
	}

	private getSelectionSourceLine(point: SelectionPoint): string {
		if (point.scrollView && this.currentLayout) {
			const lines = getScrollViewBox(this.currentLayout, point.scrollView)?.scrollContentLines;
			if (lines) return lines[point.row] ?? "";
		}
		return this.previousScreen[point.row] ?? "";
	}

	private getWordSelection(point: SelectionPoint): SelectionRange | undefined {
		const line = stripTerminalSequences(this.getSelectionSourceLine(point));
		const segments: Array<{ start: number; end: number; selectable: boolean; joiner: boolean }> = [];
		let start = 0;
		for (const segment of wordSegmenter.segment(line)) {
			const end = start + visibleWidth(segment.segment);
			const joiner = TERMINAL_WORD_SELECTION_JOINERS.has(segment.segment);
			segments.push({ start, end, selectable: segment.isWordLike === true || joiner, joiner });
			start = end;
		}
		const clickedSegmentIndex = segments.findIndex(
			(segment) => point.col >= segment.start && point.col < segment.end,
		);
		if (clickedSegmentIndex < 0) return undefined;

		const canJoin = (
			left: { selectable: boolean; joiner: boolean },
			right: { selectable: boolean; joiner: boolean },
		): boolean => left.selectable && right.selectable && (left.joiner || right.joiner);
		let selectionStart = segments[clickedSegmentIndex].start;
		let selectionEnd = segments[clickedSegmentIndex].end;
		for (let index = clickedSegmentIndex; index > 0 && canJoin(segments[index - 1], segments[index]); index--) {
			selectionStart = segments[index - 1].start;
		}
		for (
			let index = clickedSegmentIndex;
			index < segments.length - 1 && canJoin(segments[index], segments[index + 1]);
			index++
		) {
			selectionEnd = segments[index + 1].end;
		}
		return {
			start: { ...point, col: selectionStart },
			end: { ...point, col: selectionEnd, boundary: true },
		};
	}

	private getLineSelection(point: SelectionPoint): SelectionRange {
		return {
			start: { ...point, col: 0 },
			end: { ...point, col: visibleWidth(this.getSelectionSourceLine(point)), boundary: true },
		};
	}

	private updateSelectionFocus(gesture: SelectionGesture, point: SelectionPoint): void {
		const unit = gesture.unit;
		if (!unit) {
			this.selectionFocus = point;
			return;
		}
		const range = unit.granularity === "word" ? this.getWordSelection(point) : this.getLineSelection(point);
		if (!range) return;
		const initial = unit.range;
		const targetBeforeInitial =
			range.start.row < initial.start.row ||
			(range.start.row === initial.start.row && range.start.col < initial.start.col);
		if (targetBeforeInitial) {
			this.selectionAnchor = initial.end;
			this.selectionFocus = range.start;
		} else {
			this.selectionAnchor = initial.start;
			this.selectionFocus = range.end;
		}
	}

	private getClickCount(point: SelectionPoint, word: SelectionRange | undefined): number {
		const now = Date.now();
		const previous = this.lastClick;
		const count =
			word &&
			previous &&
			now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
			previous.row === point.row &&
			previous.scrollView === point.scrollView &&
			previous.wordStart === word.start.col &&
			previous.wordEnd === word.end.col
				? (previous.count % 3) + 1
				: 1;
		this.lastClick = word
			? {
					timestamp: now,
					count,
					row: point.row,
					scrollView: point.scrollView,
					wordStart: word.start.col,
					wordEnd: word.end.col,
				}
			: undefined;
		return count;
	}

	private updateSelectionAutoScroll(gesture: SelectionGesture, event: SgrMouseEvent): void {
		const scrollView = this.selectionAnchor?.scrollView;
		if (!scrollView || !this.currentLayout) {
			this.stopSelectionAutoScroll(gesture);
			return;
		}
		const box = getScrollViewBox(this.currentLayout, scrollView);
		if (!box || box.rect.height <= 0 || box.clip.height <= 0) {
			this.stopSelectionAutoScroll(gesture);
			return;
		}
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			this.terminal.rows - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		const direction = event.y <= visibleTop ? -1 : event.y >= visibleBottom ? 1 : 0;
		if (direction === 0) {
			this.stopSelectionAutoScroll(gesture);
			return;
		}
		const pointer = { x: event.x, y: event.y };
		if (gesture.autoScroll) {
			gesture.autoScroll.direction = direction;
			gesture.autoScroll.pointer = pointer;
			return;
		}
		const autoScroll: SelectionAutoScroll = {
			timer: setInterval(() => this.autoScrollSelection(gesture, autoScroll), 50),
			direction,
			pointer,
		};
		autoScroll.timer.unref();
		gesture.autoScroll = autoScroll;
	}

	private autoScrollSelection(gesture: SelectionGesture, autoScroll: SelectionAutoScroll): void {
		const scrollView = this.selectionAnchor?.scrollView;
		if (!scrollView) {
			this.stopSelectionAutoScroll(gesture);
			return;
		}
		const remaining = scrollView.scrollBy(autoScroll.direction);
		if (remaining === autoScroll.direction) {
			this.stopSelectionAutoScroll(gesture);
			return;
		}
		this.deferSixelWhileScrolling();
		const point = this.getScrollSelectionPoint(scrollView, autoScroll.pointer.x, autoScroll.pointer.y);
		if (point) this.updateSelectionFocus(gesture, point);
		// Selection is painted onto the screen after layout, so it needs no new component output.
		this.requestViewRender();
	}

	private stopSelectionAutoScroll(gesture: SelectionGesture): void {
		if (!gesture.autoScroll) return;
		clearInterval(gesture.autoScroll.timer);
		gesture.autoScroll = undefined;
	}

	/**
	 * Starts, extends or completes a text selection for an event no component handled. `gesture` is the one
	 * the event arrived in; the primary button's release has already ended it.
	 */
	private handleSelectionMouseEvent(event: SgrMouseEvent, gesture: NoGesture | SelectionGesture): void {
		if (!isPrimaryButtonEvent(event)) return;
		const anchorScrollView = this.selectionAnchor?.scrollView;
		const point = this.getSelectionPoint(event, anchorScrollView);
		const atPressCell =
			gesture.kind === "selection" && gesture.clickPoint?.x === event.x && gesture.clickPoint.y === event.y;
		if (event.release) {
			if (gesture.kind !== "selection" || !this.selectionAnchor) return;
			if (!atPressCell) this.lastClick = undefined;
			this.updateSelectionFocus(gesture, point);
			const isClick =
				atPressCell &&
				this.selectionAnchor.scrollView === point.scrollView &&
				this.selectionAnchor.row === point.row &&
				this.selectionAnchor.col === point.col;
			const clickedUrl = isClick ? gesture.pressedUrl : undefined;
			if (clickedUrl && this.openUrl) {
				this.clearTextSelection();
				try {
					this.openUrl(clickedUrl);
				} catch {
					// URL activation is best-effort.
				}
				this.requestRender();
				return;
			}
			if (isClick) {
				const clickEvent = this.createMouseEvent("click", event.button, event.x, event.y, {
					clickCount: this.lastClick?.count ?? 1,
				});
				const overlay = this.dispatchMouseToOverlay(clickEvent);
				const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(clickEvent));
				if (result) {
					const render = this.applyMouseDispatchResult(clickEvent, result);
					// A click consumed by a control must not start a double-click word selection.
					this.resetTextSelection();
					if (render) this.requestRender();
					return;
				}
			}
			this.completedSelectionText = this.getActiveSelectionText();
			if (this.copyOnSelect && this.completedSelectionText)
				void this.copyTextToClipboard(this.completedSelectionText);
			this.requestRender();
			return;
		}
		if ((event.button & 32) !== 0) {
			if (gesture.kind !== "selection" || !this.selectionAnchor) return;
			if (atPressCell) return;
			gesture.clickPoint = undefined;
			gesture.pressedUrl = undefined;
			this.lastClick = undefined;
			this.updateSelectionFocus(gesture, point);
			this.updateSelectionAutoScroll(gesture, event);
			this.requestRender();
			return;
		}
		const scrollView =
			!this.hasOverlay() && this.currentLayout
				? getScrollViewsAt(this.currentLayout, event.x, event.y)[0]
				: undefined;
		const anchor = this.getSelectionPoint(event, scrollView);
		const word = this.getWordSelection(anchor);
		const clickCount = this.getClickCount(anchor, word);
		const range = clickCount === 2 ? word : clickCount === 3 ? this.getLineSelection(anchor) : undefined;
		this.startGesture({
			kind: "selection",
			unit: range ? { granularity: clickCount === 2 ? "word" : "line", range } : undefined,
			clickPoint: event,
			pressedUrl:
				range || getCapabilities().inlineUrls
					? undefined
					: getOsc8LinkAtColumn(
							this.previousScreen[Math.max(0, Math.min(this.terminal.rows - 1, event.y))] ?? "",
							Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
						),
			autoScroll: undefined,
		});
		this.selectionAnchor = range?.start ?? anchor;
		this.selectionFocus = range?.end ?? anchor;
		this.completedSelectionText = undefined;
		this.requestRender();
	}

	private getSelectionBounds(): { start: SelectionPoint; end: SelectionPoint } | undefined {
		if (!this.selectionAnchor || !this.selectionFocus) return undefined;
		if (this.selectionAnchor.scrollView !== this.selectionFocus.scrollView) return undefined;
		const anchorBeforeFocus =
			this.selectionAnchor.row < this.selectionFocus.row ||
			(this.selectionAnchor.row === this.selectionFocus.row && this.selectionAnchor.col < this.selectionFocus.col);
		if (
			this.selectionAnchor.row === this.selectionFocus.row &&
			this.selectionAnchor.col === this.selectionFocus.col
		) {
			return undefined;
		}
		return anchorBeforeFocus
			? { start: this.selectionAnchor, end: this.selectionFocus }
			: { start: this.selectionFocus, end: this.selectionAnchor };
	}

	private getSelectionColumns(
		line: string,
		row: number,
		selection: { start: SelectionPoint; end: SelectionPoint },
		minColumn = 0,
		maxColumn = visibleWidth(line),
	): { start: number; end: number } {
		const lineWidth = visibleWidth(line);
		let start = Math.max(0, minColumn);
		let end = Math.min(lineWidth, maxColumn);
		if (row === selection.start.row) {
			start = getGraphemeCellRange(line, selection.start.col)?.start ?? Math.min(selection.start.col, lineWidth);
		}
		if (row === selection.end.row) {
			end = selection.end.boundary
				? Math.min(selection.end.col, lineWidth)
				: (getGraphemeCellRange(line, selection.end.col)?.end ?? Math.min(selection.end.col + 1, lineWidth));
		}
		return { start: Math.max(minColumn, start), end: Math.min(maxColumn, end) };
	}

	private getActiveSelectionText(): string | undefined {
		if (this.completedSelectionText !== undefined) return this.completedSelectionText;
		const selection = this.getSelectionBounds();
		if (!selection) return undefined;
		let sourceLines: readonly string[] = this.selectionScreen;
		if (selection.start.scrollView) {
			if (!this.currentLayout) return undefined;
			const box = getScrollViewBox(this.currentLayout, selection.start.scrollView);
			if (!box?.scrollContentLines) return undefined;
			sourceLines = box.scrollContentLines;
		}
		const selected: SelectionColumns[] = [];
		for (let row = selection.start.row; row <= selection.end.row; row++) {
			const line = sourceLines[row] ?? "";
			const columns = this.getSelectionColumns(line, row, selection);
			selected.push({ row, ...columns });
		}
		const text = copySelectionSource(sourceLines, selected);
		return text.length === 0 ? undefined : text;
	}

	private async copyTextToClipboard(text: string): Promise<boolean> {
		// Prefer an injected clipboard implementation (native clipboard + platform tools with a
		// verified success path) when the host app provides one. A bare OSC 52 write can show
		// "Copied!" while leaving the system clipboard untouched (e.g. macOS Terminal.app, tmux
		// without OSC 52 clipboard passthrough), so only report success when it actually copies.
		if (this.copySelection) {
			const result = await this.copySelection(text);
			const ok = result === true;
			this.flash(
				ok ? "Copied!" : typeof result === "string" ? result : "Copy failed",
				ok ? undefined : COPY_ERROR_FLASH_DURATION_MS,
			);
			return ok;
		}
		this.terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
		this.flash("Copied!");
		return true;
	}

	private applySearchTextHighlight(text: string, current: boolean): string {
		const style = current ? this.searchCurrentMatchStyle : this.searchMatchStyle;
		let result = "";
		const scanner = new AnsiScanner(text);
		let plainStart = 0;
		for (let index = scanner.find(0); index < text.length; index = scanner.find(plainStart)) {
			if (index > plainStart) result += style(text.slice(plainStart, index));
			plainStart = index + scanner.length;
			result += text.slice(index, plainStart);
		}
		if (plainStart < text.length) result += style(text.slice(plainStart));
		return result;
	}

	private applySearchHighlights(screen: string[], layout: LayoutFrame): string[] {
		const search = this.activeSearch;
		if (!search || search.selectedIndex < 0 || search.matches.length === 0) return screen;
		const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
		const box = getScrollViewBox(layout, scrollView);
		if (!box) return screen;

		const rangesByRow = new Map<number, SearchHighlightRange[]>();
		const scrollbarColumn = getScrollbarGeometry(box)?.column;
		const minRow = Math.max(0, box.rect.y, box.clip.y);
		const maxRow = Math.min(screen.length, box.rect.y + box.rect.height, box.clip.y + box.clip.height);
		const minColumn = Math.max(0, box.rect.x, box.clip.x);
		const maxColumn = Math.min(
			this.terminal.columns,
			box.rect.x + box.rect.width,
			box.clip.x + box.clip.width,
			scrollbarColumn ?? Number.POSITIVE_INFINITY,
		);
		const minContentRow = scrollView.scrollTop + minRow - box.rect.y;
		const maxContentRow = scrollView.scrollTop + maxRow - box.rect.y - 1;
		let low = 0;
		let high = search.matches.length;
		while (low < high) {
			const middle = low + Math.floor((high - low) / 2);
			const match = search.matches[middle]!;
			const lastRow = match.segments[match.segments.length - 1]?.row ?? -1;
			if (lastRow < minContentRow) low = middle + 1;
			else high = middle;
		}
		for (let matchIndex = low; matchIndex < search.matches.length; matchIndex++) {
			const match = search.matches[matchIndex]!;
			if ((match.segments[0]?.row ?? 0) > maxContentRow) break;
			for (const segment of match.segments) {
				const row = box.rect.y + segment.row - scrollView.scrollTop;
				if (row < minRow || row >= maxRow) continue;
				const startCol = Math.max(minColumn, box.rect.x + segment.startCol);
				const endCol = Math.min(maxColumn, box.rect.x + segment.endCol);
				if (endCol <= startCol) continue;
				const ranges = rangesByRow.get(row) ?? [];
				ranges.push({ startCol, endCol, current: matchIndex === search.selectedIndex });
				rangesByRow.set(row, ranges);
			}
		}

		const result = [...screen];
		for (const [row, ranges] of rangesByRow) {
			let line = result[row] ?? "";
			if (isImageLine(line)) continue;
			const lineWidth = visibleWidth(line);
			for (const range of ranges.sort((a, b) => b.startCol - a.startCol)) {
				const startCol = Math.min(range.startCol, lineWidth);
				const endCol = Math.min(range.endCol, lineWidth);
				if (endCol <= startCol) continue;
				const before = sliceByColumn(line, 0, startCol, true);
				const highlighted = sliceByColumn(line, startCol, endCol - startCol, true);
				const after = sliceByColumn(line, endCol, Math.max(0, lineWidth - endCol), true);
				line = `${before}${this.applySearchTextHighlight(highlighted, range.current)}${after}`;
			}
			result[row] = line;
		}
		return result;
	}

	private applySelectionHighlight(text: string): string {
		let result = "\x1b[7m";
		const scanner = new AnsiScanner(text);
		let start = 0;
		for (let index = scanner.find(0); index < text.length; index = scanner.find(start)) {
			const end = index + scanner.length;
			result += text.slice(start, end);
			if (text[end - 1] === "m") result += "\x1b[7m";
			start = end;
		}
		return `${result}${text.slice(start)}\x1b[27m`;
	}

	private applySelection(screen: string[], layout = this.currentLayout): string[] {
		const selection = this.getSelectionBounds();
		if (!selection) return screen;
		let screenSelection = selection;
		let minRow = 0;
		let maxRow = screen.length - 1;
		let minColumn = 0;
		let maxColumn = this.terminal.columns;
		if (selection.start.scrollView) {
			if (!layout) return screen;
			const box = getScrollViewBox(layout, selection.start.scrollView);
			if (!box) return screen;
			minRow = Math.max(0, box.rect.y, box.clip.y);
			maxRow = Math.min(screen.length - 1, box.rect.y + box.rect.height - 1, box.clip.y + box.clip.height - 1);
			minColumn = Math.max(0, box.rect.x, box.clip.x);
			maxColumn = Math.min(this.terminal.columns, box.rect.x + box.rect.width, box.clip.x + box.clip.width);
			screenSelection = {
				start: {
					...selection.start,
					row: box.rect.y + selection.start.row - selection.start.scrollView.scrollTop,
					col: box.rect.x + selection.start.col,
				},
				end: {
					...selection.end,
					row: box.rect.y + selection.end.row - selection.start.scrollView.scrollTop,
					col: box.rect.x + selection.end.col,
				},
			};
		}
		return screen.map((line, row) => {
			if (
				row < minRow ||
				row > maxRow ||
				row < screenSelection.start.row ||
				row > screenSelection.end.row ||
				isImageLine(line)
			) {
				return line;
			}
			const lineWidth = visibleWidth(line);
			const columns = this.getSelectionColumns(line, row, screenSelection, minColumn, maxColumn);
			if (columns.end <= columns.start) return line;
			const before = sliceByColumn(line, 0, columns.start, true);
			const selected = sliceByColumn(line, columns.start, columns.end - columns.start, true);
			const after = sliceByColumn(line, columns.end, Math.max(0, lineWidth - columns.end), true);
			return `${before}${this.applySelectionHighlight(selected)}${after}`;
		});
	}

	private isMouseSequence(data: string): boolean {
		return /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(data) || (data.length === 6 && data.startsWith("\x1b[M"));
	}

	private compositeScrollToEndIndicator(screen: string[], layout: LayoutFrame, width: number): string[] {
		this.scrollToEndIndicatorRect = undefined;
		const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
		if (!scrollView.followEnd || scrollView.isFollowingEnd) return screen;
		const chromeIndicator = this.scrollToEndIndicatorChrome;
		if (chromeIndicator) {
			const chrome = chromeIndicator.component();
			const findChrome = (box: LayoutBox): LayoutBox | undefined => {
				if (box.scrollView) return undefined;
				if (box.component === chrome) return box;
				for (const child of box.children) {
					const match = findChrome(child);
					if (match) return match;
				}
			};
			const box = findChrome(layout.root);
			if (!box || !box.clip.height || !box.clip.width || box.rect.y !== box.clip.y) return screen;
			const row = box.rect.y;
			const line = screen[row] ?? "";
			if (layout.sixelRows?.has(row) || isImageLine(line) || line.includes(CURSOR_MARKER)) return screen;
			const { x: left, width: clipWidth } = box.clip;
			const occupied = visibleWidth(line);
			const firstFree = Math.max(left, occupied ? occupied + 1 : 0);
			const available = left + clipWidth - firstFree;
			if (available <= 0) return screen;
			const text = truncateToWidth(chromeIndicator.render(available), available, "");
			const textWidth = visibleWidth(text);
			if (textWidth === 0) return screen;
			const column = Math.max(firstFree, left + Math.floor((clipWidth - textWidth) / 2));
			const result = [...screen];
			result[row] = compositeTuiLine(line, text, column, textWidth, width);
			this.scrollToEndIndicatorRect = { row, column, width: textWidth };
			return result;
		}
		if (!this.scrollToEndIndicator) return screen;
		const box = getScrollViewBox(layout, scrollView);
		if (!box || box.clip.width <= 0 || box.clip.height <= 0) return screen;
		const { clip } = box;
		const scrollbarColumn = getScrollbarGeometry(box)?.column;
		const label = truncateToWidth(this.scrollToEndIndicator(), clip.width, "");
		const labelWidth = visibleWidth(label);
		const column = clip.x + Math.floor((clip.width - labelWidth) / 2);
		const rightEdge = scrollbarColumn ?? clip.x + clip.width;
		const availableWidth = Math.max(0, rightEdge - column);
		const text = truncateToWidth(label, availableWidth, "");
		const textWidth = visibleWidth(text);
		if (textWidth === 0) return screen;
		// Anchor Jump near the bottom. Only slice the last two text rows, regardless of viewport height.
		const bottom = clip.y + clip.height - 1;
		const selection = this.getSelectionBounds();
		let row: number | undefined;
		for (const y of [bottom, bottom - 1, bottom + 1, bottom - 2]) {
			const line = screen[y];
			if (y < clip.y || line === undefined || layout.sixelRows?.has(y) || isImageLine(line)) continue;
			const contentRow = scrollView.scrollTop + y - box.rect.y;
			if (
				selection?.start.scrollView === scrollView &&
				contentRow >= selection.start.row &&
				contentRow <= selection.end.row
			)
				continue;
			if (y === bottom || y === bottom - 1) {
				row ??= y;
				if (stripTerminalSequences(sliceByColumn(line, column, textWidth)).trim()) continue;
			} else {
				// A separator can have a trailing scrollbar, but never borrow the editor's row.
				if (line.includes(CURSOR_MARKER)) continue;
				const firstText = stripTerminalSequences(line).search(/\S/);
				if (firstText !== -1 && (y > bottom || firstText !== scrollbarColumn)) continue;
			}
			row = y;
			break;
		}
		if (row === undefined) return screen;
		const result = [...screen];
		result[row] = compositeTuiLine(result[row] ?? "", text, column, textWidth, width);
		this.scrollToEndIndicatorRect = { row, column, width: textWidth };
		return result;
	}

	private compositeFlashes(screen: string[], layout: LayoutFrame): string[] {
		const { width, height, sixelRows } = layout;
		const flashLines = this.flashes.render(width);
		if (flashLines.length === 0) return screen;
		const result = [...screen];
		while (result.length < height) result.push("");
		let index = Math.max(0, flashLines.length - height + (sixelRows?.size ?? 0));
		for (let row = 0; row < height && index < flashLines.length; row++) {
			if (sixelRows?.has(row)) continue;
			const line = flashLines[index++]!;
			const flashWidth = visibleWidth(line);
			if (flashWidth === 0) continue;
			result[row] = compositeTuiLine(result[row] ?? "", line, width - flashWidth, flashWidth, width);
		}
		return result;
	}

	protected override doRender(): void {
		// Selection reads the sources of the rendered lines (getActiveSelectionText); applyLineResets removes their
		// markers before output.
		renderForSelectionReader(() => this.renderFrame());
	}

	/** Walk every scroll-view box in `layout` and activate images in the visible + preload ranges. */
	private activateScrollViewImages(layout: LayoutFrame): boolean {
		let found = false;
		const visit = (box: LayoutBox): void => {
			if (box.scrollView) {
				// The scroll view's child is the content component.
				const childBox = box.children[0];
				if (childBox) {
					if (
						activateVisibleScrollComponents(
							childBox.component,
							box.scrollView.scrollTop,
							box.scrollView.viewportHeight,
						)
					) {
						found = true;
					}
				}
			}
			for (const child of box.children) visit(child);
		};
		visit(layout.root);
		return found;
	}

	private containsSmallComponent(root: Component, target: Component, budget = { remaining: 64 }): boolean {
		if (budget.remaining <= 0) return false;
		budget.remaining--;
		if (root === target) return true;
		if (!(root instanceof Container)) return false;
		for (const child of root.children) {
			if (this.containsSmallComponent(child, target, budget)) return true;
		}
		return false;
	}

	private buildReusableOutputForDirty(
		layout: LayoutFrame,
		dirty: ReadonlySet<Component>,
	): LayoutRenderCache | undefined {
		const invalidated = new Set<Component>();
		for (const target of dirty) {
			const visit = (box: LayoutBox): boolean => {
				let childMatched = false;
				for (const child of box.children) {
					if (visit(child)) childMatched = true;
				}
				const leafMatched =
					box.children.length === 0 &&
					!box.parent?.scrollView &&
					this.containsSmallComponent(box.component, target);
				if (childMatched || leafMatched || box.component === target) {
					invalidated.add(box.component);
					return true;
				}
				return false;
			};
			if (!visit(layout.root) && !this.hasVisibleOverlayComponent(target)) {
				return undefined;
			}
		}
		const reusable: LayoutRenderCache = new Map();
		for (const [component, widths] of layout.renderCache) {
			if (!invalidated.has(component)) reusable.set(component, widths);
		}
		return reusable;
	}

	/**
	 * Mount the full document, activate every deferred image/component across all scroll views and await any in-flight
	 * async loads and PNG or Sixel encodings. Call before `stop()` when printing the full
	 * document on exit with deferred image loads or an async image encoder registered.
	 */
	async flushDeferredImages(extraRoot?: Component, { transcriptExit = false } = {}): Promise<void> {
		if (!transcriptExit) this.onEnsureFullContent?.();
		const loads: Promise<void>[] = [];
		const visited = new Set<Component>();
		const visitComponent = (component: Component): void => {
			if (visited.has(component)) return;
			visited.add(component);
			if (isViewportActivatable(component)) {
				const pending = component.activateInViewport({ visible: true });
				if (pending) loads.push(pending);
			}
			if (hasChildLayout(component)) {
				const layout = component[CHILD_LAYOUT]();
				if (layout) layout.children.forEach(visitComponent);
			}
			if (component instanceof Container || component instanceof Box) component.children.forEach(visitComponent);
		};
		const visitLayout = (box: LayoutBox): void => {
			visitComponent(box.component);
			for (const child of box.children) visitLayout(child);
		};
		if (!transcriptExit && this.currentLayout) visitLayout(this.currentLayout.root);
		for (const child of this.children) visitComponent(child);
		if (extraRoot) visitComponent(extraRoot);
		if (loads.length > 0) await Promise.all(loads);
		// The main-screen exit renderer starts encodes during its actual render. A tree walk cannot
		// find all images: a component can keep one private or construct it lazily in render().
		if (!transcriptExit && (hasImageTranscoder() || hasSixelEncoder())) {
			const width = Math.max(1, this.terminal.columns);
			if (this.children.length > 0) this.render(width);
			if (this.currentLayout) {
				const renderScrollRoots = (box: LayoutBox): void => {
					if (box.scrollView && box.children[0]) {
						box.children[0].component.render(Math.max(1, box.scrollView.getContentWidth(box.rect.width)));
					}
					for (const child of box.children) renderScrollRoots(child);
				};
				renderScrollRoots(this.currentLayout.root);
			}
			if (extraRoot) extraRoot.render(width);
		}
		if (hasPendingImageEncodings()) await flushPendingImageEncodings();
	}

	/** Refill at the current width without remeasuring the anchor or painting between pages. */
	private refillLiveViewport(layout: LayoutFrame): boolean {
		const view = layout.primaryScrollView;
		const fill = this.onViewportUnderflow;
		if (!fill || !view?.isFollowingEnd || view.scrollTop !== 0 || this.currentLayout?.primaryScrollView !== view)
			return false;
		const before = getScrollViewBox(this.currentLayout, view);
		if (!before || before.rect.height <= 0 || (before.children[0]?.rect.height ?? 0) < before.rect.height)
			return false;
		const initial = getScrollViewBox(layout, view)?.children[0]?.rect.height;
		if (initial === undefined || initial >= view.viewportHeight) return false;

		return withDeferredScrollLayout(() => {
			let changed = false;
			let rows = initial;
			while (rows < view.viewportHeight && fill(view.viewportHeight)) {
				changed = true;
				const next = view.renderDocumentLines().length;
				// Collapsed activity can stay one row even when more entries are mounted.
				if (next <= rows) break;
				rows = next;
			}
			if (rows > initial) this.shiftScrollAnchors(view, rows - initial);
			return changed;
		});
	}

	/** Move a stable full-width text viewport and leave only the repairs in changedRows. */
	private scrollTextRows(layout: LayoutFrame, screen: readonly string[], changedRows: boolean[]): string {
		const view = layout.primaryScrollView;
		if (!this.terminal.supportsInsertDeleteLines || !view || view !== this.currentLayout?.primaryScrollView)
			return "";
		// Layouts share the mutable ScrollView, so compare with the last painted offset.
		const delta = view.scrollTop - this.previousScrollTop;
		if (!delta) return "";
		const before = getScrollViewBox(this.currentLayout, view)?.clip;
		const after = getScrollViewBox(layout, view)?.clip;
		if (
			!before ||
			!after ||
			before.width !== layout.width ||
			after.width !== layout.width ||
			before.y !== after.y ||
			before.height !== after.height ||
			Math.abs(delta) >= after.height ||
			screen.some(isImageLine) ||
			this.previousScreen.some(isImageLine)
		)
			return "";

		// IL/DL never append to tmux history, even with alternate-screen off. Keep
		// the shift and repairs in the same synchronized write to avoid blank rows.
		// tmux marks the entire region dirty, including any unchanged rows.
		let top = after.y;
		let end = top + after.height;
		while (top < end && !changedRows[top]) top++;
		while (end > top && !changedRows[end - 1]) end--;
		if (Math.abs(delta) >= end - top) return "";
		const move = `\x1b[0m\x1b[${top + 1};${end}r\x1b[${top + 1};1H\x1b[${Math.abs(delta)}${delta > 0 ? "M" : "L"}\x1b[r`;
		const repairs: boolean[] = [];
		let saved = 0;
		for (let row = top; row < end; row++) {
			const source = row + delta;
			const repair = source < top || source >= end || screen[row] !== this.previousScreen[source];
			repairs.push(repair);
			if (repair && changedRows[row]) continue;
			const bytes = Buffer.byteLength(screen[row]!) + clearRow(row).length;
			// Charge the move for each extra dirty row as well as any repair it needs.
			if (!changedRows[row]) saved -= repair ? 2 * bytes : bytes;
			else saved += bytes;
		}
		if (saved <= move.length) return "";
		for (let row = top; row < end; row++) changedRows[row] = repairs[row - top]!;
		return move;
	}

	private renderFrame(): void {
		if (this.stopped || !this.altScreenActive) return;
		const width = Math.max(1, this.terminal.columns);
		const height = Math.max(1, this.terminal.rows);
		const root = this.layoutRoot ?? this.implicitScrollView;
		const sixel = this.sixelScrollTimer || this.tmuxClientTracking?.deferSixel ? "defer" : "paint";
		const layout = (cache?: LayoutRenderCache) =>
			renderLayoutFrame(root, width, height, () => this.requestViewRender(), cache, sixel);
		const dirty = this.dirtyComponents;
		this.dirtyComponents = undefined;
		const unchanged = this.unchangedOnInput;
		const widths = unchanged && this.currentLayout?.renderCache.get(unchanged);
		const reusableOutput = unchanged
			? widths
				? new Map([[unchanged, widths]])
				: undefined
			: this.contentChanged
				? undefined
				: dirty && this.currentLayout
					? this.buildReusableOutputForDirty(this.currentLayout, dirty)
					: this.currentLayout?.renderCache;
		this.contentChanged = false;
		let nextLayout = layout(reusableOutput);
		if (this.refreshSearch(nextLayout)) {
			nextLayout = layout(nextLayout.renderCache);
		}
		if (this.refillLiveViewport(nextLayout)) {
			nextLayout = layout();
		}
		// Decide against this frame's wrapping and viewport, including a resize on the way to the end.
		const view = nextLayout.primaryScrollView;
		if (
			this.pendingScrollbackTrim &&
			view?.isFollowingEnd &&
			view.viewportHeight > 0 &&
			!this.activeSearch &&
			this.gesture.kind === "none" &&
			!this.getSelectionBounds()
		) {
			const result = this.pendingScrollbackTrim(view.viewportHeight);
			if (result !== "defer") this.pendingScrollbackTrim = undefined;
			if (result === "trimmed") {
				this.resetTextSelection();
				nextLayout = layout();
			}
		}
		// Activate visible images that deferred their encoding/persistence during the
		// deferred-scroll-layout pass. Walk every scroll view in the layout tree.
		const hasScrollImages = this.activateScrollViewImages(nextLayout);
		// Resolve fake cursors before highlighting and compositing, which only track SGR codes
		let screen = this.resolveFakeCursors(nextLayout.lines.map((line) => line.replace(OSC133_ZONE_PREFIX, "")));
		screen = this.applySearchHighlights(screen, nextLayout);
		screen = this.compositeScrollToEndIndicator(screen, nextLayout, width);
		screen = this.compositeOverlays(screen, width, height, sixel);
		if (screen.length > height) screen = screen.slice(screen.length - height);
		screen = this.applySelection(screen, nextLayout);
		screen = this.compositeFlashes(screen, nextLayout);

		const cursorPos = this.extractCursorPosition(screen, height);
		if (cursorPos) cursorPos.col = Math.min(width, cursorPos.col);
		this.selectionScreen = [...screen];
		screen = this.applyLineResets(screen).map((line) => {
			if (isImageLine(line) || visibleWidth(line) <= width) return line;
			return sliceByColumn(line, 0, width, true);
		});

		const fullRedraw =
			this.previousScreen.length === 0 || this.previousScreenWidth !== width || this.previousScreenHeight !== height;
		const changedRows = screen.map((line, row) => line !== this.previousScreen[row]);
		const protectedRows = new Map<number, ImageLineExtent[]>();
		// Components can emit iTerm2 inline commands even when the active encoder is Sixel.
		// Inline placements need ED 2 when removed; Sixel pixels only need their rows cleared.
		const inlineImagesChanged = screen.some(
			(line, row) =>
				changedRows[row] &&
				(line.includes("\x1b]1337;File=") || this.previousScreen[row]?.includes("\x1b]1337;File=")),
		);
		let imagesNeedRedraw = inlineImagesChanged;
		if (!fullRedraw && changedRows.some(Boolean)) {
			const cellImages = this.imageProtocol === "sixel" || this.imageProtocol === "kitty";
			for (let row = 0; row < screen.length && !imagesNeedRedraw; row++) {
				const line = screen[row]!;
				const previous = this.previousScreen[row] ?? "";
				const extent = cellImages ? getImageLineExtent(line) : undefined;
				if (changedRows[row] && (isImageLine(line) || isImageLine(previous))) {
					const previousExtent = getImageLineExtent(previous);
					if (
						!extent ||
						!previousExtent ||
						extent.startCol !== previousExtent.startCol ||
						extent.endCol !== previousExtent.endCol ||
						extent.lastRow !== previousExtent.lastRow ||
						getCellImageSequence(line) !== getCellImageSequence(previous)
					) {
						imagesNeedRedraw = true;
						break;
					}
				}
				if (!extent) continue;
				const columns = Math.min(width, extent.endCol) - extent.startCol;
				for (let y = row; y <= row + extent.lastRow && y < height; y++) {
					if (!changedRows[y]) continue;
					if (
						imageCellSlice(screen[y]!, extent.startCol, columns) !==
						imageCellSlice(this.previousScreen[y] ?? "", extent.startCol, columns)
					) {
						imagesNeedRedraw = true;
						break;
					}
					const spans = protectedRows.get(y);
					if (spans) spans.push(extent);
					else protectedRows.set(y, [extent]);
				}
			}
		}
		const redrawImages = fullRedraw || imagesNeedRedraw;
		const hadUploadedKittyImages = this.uploadedKittyImages.size > 0;
		const preparedKittyScreen =
			(redrawImages || this.kittyPlaceholders) && this.imageProtocol === "kitty"
				? this.prepareKittyScreen(screen)
				: { lines: screen, commands: "", visible: false };
		const hadActiveImages = this.hasActiveImages;
		// Offscreen uploads may outlive the last visible or preloaded image indefinitely.
		this.hasActiveImages =
			hasScrollImages ||
			preparedKittyScreen.visible ||
			this.hasVisibleActivatableOverlay() ||
			screen.some(isImageLine);
		if (this.hasActiveImages !== hadActiveImages) {
			if (
				this.hasActiveImages &&
				this.tmuxClientTracking &&
				((!fullRedraw && this.canRefreshTmuxCapabilities()) || hadUploadedKittyImages) &&
				!this.tmuxClientTracking.inFlight
			) {
				this.scheduleTmuxClientRefresh({ deferSixel: this.imageProtocol === "sixel" });
			}
			this.syncTmuxClientPoll();
		}

		let buffer = "";
		if (fullRedraw) {
			this.fullRedrawCount += 1;
			if (this.imageProtocol === "kitty" && hadUploadedKittyImages && !this.kittyPlaceholders) {
				// Kitty frees image data without placements on ED 2, which would break placement-only reuse.
				// Every row is cleared with EL 2 below, so keep the uploads and skip the screen clear.
				buffer += deleteAllKittyPlacements();
			} else if (!this.kittyPlaceholders) {
				buffer += `${this.deleteKittyImages()}\x1b[2J`;
			}
		} else if (imagesNeedRedraw) {
			// Never emit ED 2 on Kitty screens: Kitty frees uploaded image data on ED 2, breaking placement-only reuse.
			if (this.imageProtocol === "iterm2" || (inlineImagesChanged && this.imageProtocol !== "kitty")) {
				buffer += "\x1b[2J";
			} else if (this.imageProtocol === "kitty") {
				buffer += deleteAllKittyPlacements();
			}
		}
		buffer += preparedKittyScreen.commands;

		// Sixel and some Kitty terminals store images in the cells they cover (tmux, iTerm2, WezTerm, Orca),
		// so clearing or writing a covered row erases that part of the image. Draw placements after every clear
		// and text write so nothing later intersects them. Terminals that keep images on a separate layer
		// (Kitty, Ghostty) render the same result; text-only frames keep the interleaved output.
		const drawImagesLast =
			redrawImages && (this.imageProtocol === "kitty" || this.imageProtocol === "sixel") && screen.some(isImageLine);
		const flushBeforeImages =
			drawImagesLast && this.imageProtocol === "sixel" && isTmuxEnvironment() && screen.some(isSixelImageLine);
		if (drawImagesLast) {
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && screen[row] === this.previousScreen[row]) continue;
				buffer += clearRow(row);
			}
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && screen[row] === this.previousScreen[row]) continue;
				if (isImageLine(preparedKittyScreen.lines[row] ?? "")) continue;
				buffer += `\x1b[${row + 1};1H${preparedKittyScreen.lines[row] ?? ""}`;
			}
			// tmux 3.8a can forward SIXEL before pending erases when one synchronized frame
			// spans multiple PTY reads. Flush text first, as tmux 264e749 does itself.
			if (flushBeforeImages) buffer += END_SYNCHRONIZED_OUTPUT;
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && screen[row] === this.previousScreen[row]) continue;
				if (!isImageLine(preparedKittyScreen.lines[row] ?? "")) continue;
				buffer += `\x1b[${row + 1};1H${preparedKittyScreen.lines[row] ?? ""}`;
			}
		} else {
			if (!redrawImages) buffer += this.scrollTextRows(nextLayout, screen, changedRows);
			for (let row = 0; row < height; row++) {
				if (!redrawImages && !changedRows[row]) continue;
				const line = preparedKittyScreen.lines[row] ?? "";
				const spans = !redrawImages && protectedRows.get(row);
				if (!spans) {
					buffer += clearRow(row) + line;
					continue;
				}
				// EL 2 would erase the unchanged pixels. Repaint only the gaps outside their placements.
				let column = 0;
				for (const span of spans.sort((a, b) => a.startCol - b.startCol)) {
					if (column < span.startCol) buffer += paintColumns(line, row, column, span.startCol);
					column = Math.max(column, span.endCol);
				}
				if (column < width) buffer += paintColumns(line, row, column, width);
			}
		}

		const cursorVisible = cursorPos !== null && this.getShowHardwareCursor();
		const previousCursor = this.previousCursor;
		if (
			buffer ||
			previousCursor?.visible !== cursorVisible ||
			previousCursor.position?.row !== cursorPos?.row ||
			previousCursor.position?.col !== cursorPos?.col
		) {
			if (cursorPos) buffer += `\x1b[${cursorPos.row + 1};${cursorPos.col + 1}H`;
			buffer += cursorVisible ? "\x1b[?25h" : "\x1b[?25l";
			if (!flushBeforeImages) buffer += END_SYNCHRONIZED_OUTPUT;
			this.terminal.write(BEGIN_SYNCHRONIZED_OUTPUT + buffer);
			this.previousCursor = { position: cursorPos, visible: cursorVisible };
		}

		this.previousScreen = screen;
		this.previousScreenWidth = width;
		this.previousScreenHeight = height;
		this.previousScrollTop = nextLayout.primaryScrollView?.scrollTop ?? 0;
		this.currentLayout = nextLayout;
	}
}
