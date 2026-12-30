// The coding frame: keeps the main area mounted across desktop and phone layouts.
// The rail stays mounted at both widths (collapsed, the sidebar only hides it; closed, the drawer keeps it, hidden and
// inert), so what it holds, its folds and its scroll position wait for its return and reopening sends nothing. The
// phone's bare root can show that same rail in place of the main screen. Elsewhere the drawer is a sheet, so Back
// closes it before leaving the screen. A phone's title bar item opens the rail (in a
// shared bar, before the host's switcher); on a desktop the sidebar's collapse control is in its foot. While the
// rail is out of view (a phone, a collapsed sidebar) the main area's screens name themselves in the title bar
// (`RailHidden`, `screen-title.tsx`); the expanded rail selects what shows, so the bar names nothing then.
// With `extendIntoTitleBar`, the chrome's items sit at the row's end if it grants the request. A session's
// tabs go up into the row where they have room. Other screens leave it empty (`TitleRowSpacer`). In a browser the
// rail starts at the top if the row is free across its width. In a native window the entire app starts below the bar.

import { Drawer, IconButton, Sidebar } from "@earendil-works/elanor-react";
import { bool } from "@earendil-works/pi-roam/v1";
import {
	CloseIcon,
	createPortal,
	DockToRightIcon,
	MenuIcon,
	type Sheet,
	useCoarsePointer,
	useMessages,
	usePageSlot,
	useViewportSegmentsPosture,
	useViewportTier,
} from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem, TitleBarTitle, useSharedPhoneBar, useTitleRow } from "@earendil-works/pi-roam/v1/web/chrome";
import { CommandScopeMark } from "@earendil-works/pi-roam/v1/web/kit";
import { railPresentationFor } from "@earendil-works/pi-roam/v1/web/layout";
import {
	type CSSProperties,
	createContext,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
} from "react";
import styles from "./coding.module.css";
import { RailOpenItem } from "./contract.web.ts";
import { useDrawerSwipe } from "./drawer-swipe.ts";
import { messages } from "./messages.ts";
import { SidebarCommands } from "./pane-commands.tsx";
import type { RailFootProps } from "./rail-foot.tsx";
import { SharedNavigation } from "./rail-inbox.tsx";
import { useRailWidth } from "./rail-width.ts";
import { codingWeb } from "./web-plugin.ts";

/**
 * Whether the person collapsed the desktop's sidebar, on this device: a stored page slot of its own, apart from the
 * rail's things switch, since how wide a window is belongs to the device.
 */
const Collapsed = codingWeb.pageSlot("sidebar-collapsed", {
	initial: false,
	stored: { version: 1, schema: bool() },
});

/** A drawer action returning to the previous screen closes the drawer's sheet first. */
const hidden = { kind: "hidden" } as const;
const home = { kind: "home" } as const;
const expandedSidebar = { kind: "sidebar", collapsed: false } as const;
export const RailDisplay = createContext<RailFootProps["frame"] | typeof hidden | typeof home>(expandedSidebar);

/**
 * Why the main area shows without the rail beside it: an overlay drawer or a collapsed sidebar. The rail
 * normally names what shows; a screen may name itself in the title bar in its absence.
 */
export const RailHidden = createContext<"drawer" | "collapsed" | null>(null);

/** Minimum viewport width (48rem = 768px) before docking the sidebar beside a tablet split. */
const SIDEBAR_DOCK_QUERY = "(width >= 48rem)";

let sidebarDockMedia: MediaQueryList | undefined;

function sidebarDockQuery(): MediaQueryList {
	sidebarDockMedia ??= matchMedia(SIDEBAR_DOCK_QUERY);
	return sidebarDockMedia;
}

function subscribeSidebarDock(changed: () => void): () => void {
	const list = sidebarDockQuery();
	list.addEventListener("change", changed);
	return () => list.removeEventListener("change", changed);
}

function fitsSidebarDock(): boolean {
	return sidebarDockQuery().matches;
}

function useFitsDockedSidebar(): boolean {
	return useSyncExternalStore(subscribeSidebarDock, fitsSidebarDock);
}

/** The frame: the rail and the main area by the viewport. */
export function AppFrame({
	drawer: sheet,
	landing,
	rail,
	compact,
	foot,
	children,
}: {
	/** The phone drawer's sheet (`rail`), the app's frame's: the rail's Archive of the shown session closes it too. */
	readonly drawer: Sheet;
	readonly landing: "rail" | "screen" | "loading";
	readonly rail: ReactNode;
	/** What the collapsed sidebar shows at its top in the rail's place (`rail-compact-top.tsx`). */
	readonly compact: ReactNode;
	/** The rail's foot gets the drawer's close action or the sidebar's collapsed state. */
	readonly foot: (frame: RailFootProps["frame"]) => ReactNode;
	readonly children: ReactNode;
}) {
	const tier = useViewportTier();
	const posture = useViewportSegmentsPosture();
	const coarse = useCoarsePointer();
	const fitsDockedSidebar = useFitsDockedSidebar();
	const railMode = railPresentationFor(tier, posture, coarse, fitsDockedSidebar);
	const usesDrawer = railMode === "drawer";
	// While deciding whether the root has sessions, the rail shell shows (never a blank phone screen); Start takes its
	// place when there are none.
	const atHome = landing !== "screen";
	const hasDrawer = usesDrawer && landing === "screen";
	// Like a title bar item moved into overflow: move the scroller, not the tree in it. In particular, don't
	// reacquire the lists, drop contributed sections' state or jump to the first row on each session pick.
	const scroller = useMemo(() => {
		if (!usesDrawer) return null;
		const element = document.createElement("div");
		element.className = styles.railScroll;
		element.dataset.codingRailScroll = "";
		return element;
	}, [usesDrawer]);
	const place = useCallback(
		(slot: HTMLDivElement | null) => {
			if (scroller === null || slot === null) return;
			// Unmounting a slot takes what is still in it; a slot that already moved the scroller to the other one
			// leaves it there. Reattaching it to the same slot would reset its scroll (StrictMode replays refs).
			if (scroller.parentElement !== slot) slot.append(scroller);
		},
		[scroller],
	);
	const [collapsed, setCollapsed] = usePageSlot(Collapsed);
	const { t } = useMessages(messages);
	const drawerOpen = sheet.isOpen("rail");
	const drawer = useMemo(() => ({ kind: "drawer" as const, close: sheet.close }), [sheet.close]);
	// Widened past the drawer's form (a rotation, a resize) with the drawer open: it closes through its sheet, so no
	// invisible sheet keeps a history entry for Back to spend.
	useEffect(() => {
		if (!usesDrawer && drawerOpen) sheet.close();
	}, [usesDrawer, drawerOpen, sheet]);
	const { open } = sheet;
	const openDrawer = useCallback(() => open("rail"), [open]);
	const shared = useSharedPhoneBar();
	const belowBar = shared ? styles.belowBar : undefined;
	const main = useRef<HTMLElement>(null);
	const swipe = useDrawerSwipe({
		side: "start",
		within: main,
		enabled: hasDrawer,
		open: drawerOpen,
		onOpen: openDrawer,
	});
	// Opening the drawer (☰ or a swipe) takes the focus from the main area: a field there keeping it (the
	// composer) leaves a phone's text caret handle floating over the drawer. Closing it gives the focus nothing back.
	const opening = drawerOpen || swipe.swiping;
	// On Back the root is visible immediately. The drawer is still hidden when its open commits, so wait
	// for its first layout. A hidden rail has no scroll range and must not overwrite the saved position.
	const position = useRef(0);
	useLayoutEffect(() => {
		if (scroller === null || !(atHome || opening)) return;
		const remember = () => {
			position.current = scroller.scrollTop;
		};
		const restore = () => {
			if (!scroller.clientHeight) return;
			observer.disconnect();
			scroller.scrollTop = position.current;
			scroller.addEventListener("scroll", remember);
		};
		const observer = new ResizeObserver(restore);
		observer.observe(scroller);
		restore();
		return () => {
			observer.disconnect();
			scroller.removeEventListener("scroll", remember);
		};
	}, [scroller, atHome, opening]);
	useEffect(() => {
		const focused = document.activeElement;
		// The page's focused element: the browser's, typed only as an `Element`.
		if (opening && focused instanceof HTMLElement && main.current?.contains(focused)) focused.blur();
	}, [opening]);
	// DockToRight is the same glyph as on the desktop sidebar: its narrow panel is on the physical left.
	const button = useMemo(
		() =>
			hasDrawer ? (
				<IconButton
					aria-label={t("openRail")}
					className={shared ? undefined : styles.railOpen}
					data-coding-rail-open=""
					density={shared ? "default" : "compact"}
					hierarchy="tertiary"
					onClick={openDrawer}
				>
					{shared ? <DockToRightIcon /> : <MenuIcon />}
				</IconButton>
			) : null,
		[hasDrawer, openDrawer, shared, t],
	);
	// One tree for every form, the main area at the same place in it: a viewport crossing tier boundaries keeps what
	// the main area shows mounted (a session's frame and its side pane's sheet, which moves to the desktop's pane).
	return (
		<div
			className={styles.app}
			data-coding-app={tier}
			data-rail-mode={railMode}
			data-viewport-segments={posture}
			data-viewport-tier={tier}
		>
			<SidebarCommands
				collapsed={collapsed}
				drawerOpen={drawerOpen || !hasDrawer}
				narrow={usesDrawer}
				openDrawer={openDrawer}
				setCollapsed={setCollapsed}
			/>
			{usesDrawer ? null : (
				<DesktopSidebar
					collapsed={collapsed}
					compact={compact}
					foot={foot}
					rail={rail}
					setCollapsed={setCollapsed}
				/>
			)}
			{shared ? (
				<SharedNavigation rail={button} />
			) : hasDrawer ? (
				<TitleBarItem id={RailOpenItem}>{button}</TitleBarItem>
			) : null}
			<main className={styles.main} data-narrow={usesDrawer ? "" : undefined} ref={main}>
				{atHome ? (
					<div className={styles.railHome} data-coding-rail-home="">
						<TitleBarTitle title={<span className={styles.railTitle}>{t("rail")}</span>} />
						<div className={styles.railSlot} ref={place} />
						<RailDisplay.Provider value={home}>{foot(drawer)}</RailDisplay.Provider>
					</div>
				) : null}
				<RailHidden.Provider value={usesDrawer ? "drawer" : collapsed ? "collapsed" : null}>
					{children}
				</RailHidden.Provider>
			</main>
			{scroller !== null ? (
				<Drawer.Root
					onOpenChange={(open) => (open ? undefined : sheet.close())}
					open={opening}
					swipeDirection="left"
				>
					<Drawer.Portal keepMounted>
						<Drawer.Backdrop
							className={belowBar ? `${styles.drawerBackdrop} ${belowBar}` : styles.drawerBackdrop}
							ref={swipe.backdrop}
						/>
						<Drawer.Viewport className={belowBar}>
							<Drawer.Popup
								className={styles.drawer}
								// The drawer while open; kept, hidden while closed (`data-coding-drawer-kept` either way).
								data-coding-drawer={opening ? "" : undefined}
								data-coding-drawer-kept=""
								// Opened by a swipe, the focus stays where it was (the swipe dropped the keyboard's): a
								// focus moved after a touch with no click would draw the popup's focus halo.
								initialFocus={swipe.swiping ? false : undefined}
								ref={swipe.popup}
							>
								{/* Marked with the frame's command scope: the rail it shows is the app's (target §21). */}
								<CommandScopeMark>
									<div className={styles.drawerHead}>
										<Drawer.Title className={styles.drawerTitle}>{t("rail")}</Drawer.Title>
										<IconButton
											aria-label={t("close")}
											className={styles.drawerClose}
											data-coding-drawer-close=""
											hierarchy="tertiary"
											onClick={sheet.close}
										>
											<CloseIcon />
										</IconButton>
									</div>
									{atHome ? null : <div className={styles.railSlot} ref={place} />}
									{atHome ? null : foot(drawer)}
									{createPortal(
										<RailDisplay.Provider value={atHome ? home : drawerOpen ? drawer : hidden}>
											{rail}
										</RailDisplay.Provider>,
										scroller,
									)}
								</CommandScopeMark>
							</Drawer.Popup>
						</Drawer.Viewport>
					</Drawer.Portal>
				</Drawer.Root>
			) : null}
		</div>
	);
}

/** Width changes redraw only the desktop sidebar and its splitter, not the main area. */
function DesktopSidebar({
	rail,
	compact,
	foot,
	collapsed,
	setCollapsed,
}: {
	readonly rail: ReactNode;
	readonly compact: ReactNode;
	readonly foot: (frame: RailFootProps["frame"]) => ReactNode;
	readonly collapsed: boolean;
	readonly setCollapsed: (collapsed: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const sidebar = useRef<HTMLElement>(null);
	const width = useRailWidth(sidebar);
	const row = useTitleRow();
	// The chrome's slots sit on the right even in RTL, and a plugin's items can reach the rail on the left too.
	// Follow the rail's actual width (text scaling can change it without a render) and the row's regions.
	useLayoutEffect(() => {
		const element = sidebar.current;
		if (element === null || row === null) return;
		const place = () => {
			const { left, right } = element.getBoundingClientRect();
			const free = row.free().some((span) => span.left <= left && right <= span.right);
			element.toggleAttribute("data-row-free", free);
		};
		const observer = new ResizeObserver(place);
		observer.observe(element, { box: "border-box" });
		const unwatch = row.watch(place);
		place();
		return () => {
			unwatch();
			observer.disconnect();
			element.removeAttribute("data-row-free");
		};
	}, [row]);
	return (
		<>
			<Sidebar.Root
				className={styles.sidebar}
				collapsed={collapsed}
				onCollapsedChange={setCollapsed}
				render={<aside aria-label={t("rail")} data-coding-sidebar="" ref={sidebar} />}
				style={width.width === undefined ? undefined : ({ "--rail-width": `${width.width}px` } as CSSProperties)}
			>
				<TitleRowSpacer />
				{collapsed ? compact : null}
				{/* Collapsed, the rail stays mounted and only hidden (`.railContent`), so it keeps its holds, folds and
					    scroll position for its return. */}
				<div className={styles.railContent}>
					<Sidebar.Content data-coding-rail-scroll="">
						<RailDisplay.Provider value={collapsed ? hidden : expandedSidebar}>{rail}</RailDisplay.Provider>
					</Sidebar.Content>
				</div>
				<Sidebar.Footer>{foot({ kind: "sidebar", collapsed })}</Sidebar.Footer>
			</Sidebar.Root>
			{collapsed ? null : (
				// biome-ignore lint/a11y/useSemanticElements: a focusable separator is the ARIA pattern for a splitter; <hr> takes no focus.
				<div
					aria-label={t("resizeRail")}
					aria-orientation="vertical"
					aria-valuemin={0}
					aria-valuenow={width.measured}
					className={styles.splitter}
					data-coding-splitter=""
					onKeyDown={width.onKeyDown}
					onPointerDown={width.onPointerDown}
					role="separator"
					tabIndex={0}
				/>
			)}
		</>
	);
}

/** A screen of the main area: below the window's title row, inset from the frame's edges as the chrome insets a view. */
export function Inset({ children }: { readonly children: ReactNode }) {
	return (
		<BelowTitleRow>
			<div className={styles.inset}>{children}</div>
		</BelowTitleRow>
	);
}

/**
 * Keeps the window's title row clear without adding a screen inset. Start and loading or error states keep
 * their own spacing; `Inset` adds the app's padding for other screens.
 */
export function BelowTitleRow({ children }: { readonly children: ReactNode }) {
	return (
		<div className={styles.belowTitleRow}>
			<TitleRowSpacer />
			{children}
		</div>
	);
}

/**
 * Empty space for dragging the window above a screen or the rail. It needs its own element since `--app-region`
 * inherits: marking the screen would make its content drag. Under a separate bar the spacer has no height.
 */
function TitleRowSpacer() {
	return <div className={styles.titleRow} data-coding-title-row="" />;
}
