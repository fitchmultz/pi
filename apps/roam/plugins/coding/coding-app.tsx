// The coding app (`pi.coding.app`, target §20): a global app drawing the rail beside the main area, which follows the
// focus. Its frame keeps the rail's state for its whole life.

import {
	type PathRow,
	PI_WORKSPACE,
	Pi,
	RolePlaces,
	type SessionId,
	sessionOf,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	type AppProps,
	ErrorLine,
	HostedView,
	NotAvailable,
	Settings,
	type SettingsTarget,
	type Target,
	useCommand,
	useHeld,
	useMe,
	useNarrowViewport,
	useSheet,
	useWorkspace,
	type ViewRoute,
} from "@earendil-works/pi-roam/v1/web";
import { useViewOrder, type ViewPick } from "@earendil-works/pi-roam/v1/web/kit";
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AppFrame, BelowTitleRow, Inset } from "./app-frame.tsx";
import { type CodingRoute, INBOX, MAIN } from "./app-route.ts";
import styles from "./coding.module.css";
import { AppCommands } from "./commands.tsx";
import { RailView } from "./contract.web.ts";
import { useInbox, useInboxPage } from "./inbox-data.ts";
import { InboxDeclines } from "./inbox-declines.tsx";
import { InboxView } from "./inbox-view.tsx";
import { RailThingsCommands } from "./pane-commands.tsx";
import { RailCompactTop } from "./rail-compact-top.tsx";
import {
	CanParkProvider,
	CanPinProvider,
	type ListedSessions,
	RailListsProvider,
	RailRootProvider,
	StartPlaceProvider,
	useRailModel,
} from "./rail-data.tsx";
import { RailFoot, type RailFootFrame } from "./rail-foot.tsx";
import { NeedsYou } from "./rail-inbox.tsx";
import { FocusTitle } from "./screen-title.tsx";
import { ReopenEmptyPane, SessionGrid } from "./session-grid.tsx";
import { OpenSessionSplit, SessionSplitAvailable, SessionSplits, type SplitHost } from "./session-splits.ts";
import { codingManage, useRailExit } from "./settings-route.tsx";
import { SplitScreen } from "./split-screen.tsx";
import { Start, StartOpener } from "./start.tsx";

/** What the app reads of Pi at home: its id. */
const INFO = ["info"] as const;

/** The coding app: its frame with the rail and the main area by focus (see the file's head). */
export function CodingAppView({ root, path, focus, route }: AppProps<CodingRoute>) {
	const splits = useRef<SplitHost>(null);
	// Pi's id, for an app named at home (no path): Pi is held by the page's chrome anyway, so no wave of its own; its
	// info is read only there (it changes with Pi's activity).
	const home = root === null && path.length === 0;
	const pi = useWorkspace(home ? PI_WORKSPACE : undefined, INFO);
	const piId = pi.kind === "ready" ? pi.held.data.info.workspace : undefined;
	const railRoot = root ?? path[0]?.workspace ?? piId;
	// Going up to Global can change the rail's root. The return from Settings belongs to the app, not the rail.
	const main = useMainArea(railRoot, path, focus, route);
	// At home with Pi's hold refused or failed: said, never a blank screen.
	if (pi.kind === "unavailable")
		return (
			<BelowTitleRow>
				<NotAvailable />
			</BelowTitleRow>
		);
	if (pi.kind === "failed")
		return (
			<BelowTitleRow>
				<ErrorLine text={pi.error} />
			</BelowTitleRow>
		);
	if (railRoot === undefined || main === null) return null;
	// One rail per root: another root starts it afresh.
	return (
		<SessionSplits.Provider value={splits}>
			<Frame
				closeGlobal={main.closeGlobal}
				closeInbox={main.closeInbox}
				focus={focus}
				key={railRoot}
				path={path}
				railRoot={railRoot}
				route={route}
			>
				{main.content}
			</Frame>
		</SessionSplits.Provider>
	);
}

/** The app's frame, once its rail's root is known. */
function Frame({
	children,
	closeGlobal,
	closeInbox,
	railRoot,
	path,
	focus,
	route,
}: {
	readonly children: ReactNode;
	readonly closeGlobal: (() => void) | undefined;
	readonly closeInbox: (() => void) | undefined;
	readonly railRoot: WorkspaceId;
	readonly path: readonly PathRow[];
	readonly focus: Target | null;
	readonly route: ViewRoute<CodingRoute>;
}) {
	const openStart = useCallback((place: WorkspaceId) => route.go({ kind: "start", place }), [route]);
	// The phone drawer's sheet: the frame draws it, the rail's Archive and Delete… of the shown session close it.
	const drawer = useSheet();
	// Where the start composer makes its session while it shows: the rail selects it.
	const [startPlace, setStartPlace] = useState<WorkspaceId>();
	const [pins, setPins] = useState<ListedSessions>();
	const [parked, setParked] = useState<ListedSessions>();
	const routedInbox = route.value.kind === "inbox";
	const model = useRailModel(railRoot, path, routedInbox ? null : focus, startPlace, pins, parked, drawer.close);
	const view = useMemo(() => <RailView model={model} />, [model]);
	const compact = useMemo(() => <RailCompactTop model={model} />, [model]);
	const rail = (
		<RailListsProvider parked={parked} pinned={pins} reportParked={setParked} reportPinned={setPins}>
			{view}
		</RailListsProvider>
	);
	const me = useMe();
	const person = me?.kind === "person" ? me.person : undefined;
	const inbox = useInbox(person);
	const waiting = useInboxPage(
		inbox.load,
		"waiting",
		inbox.hold.kind === "ready" && inbox.connected && (routedInbox || inbox.count !== 0) ? "waiting" : undefined,
	);
	const narrow = useNarrowViewport();
	const canSplit =
		!narrow &&
		focus?.kind === "workspace" &&
		path.at(-1)?.kind === SessionWorkspace.name &&
		(route.value.kind === "main" ||
			route.value.kind === "side" ||
			route.value.kind === "thing" ||
			route.value.kind === "message");
	const splits = useContext(SessionSplits);
	useCommand(OpenSessionSplit, canSplit ? (session) => splits?.current?.split(session, "right") : undefined);
	const landing = usePhoneLanding(
		focus === null && route.value.kind === "main" && route.inner.length === 0 ? railRoot : undefined,
		narrow,
	);
	const { thingsShown, showThings } = model;
	const footInbox = useMemo(
		() => (person === undefined ? undefined : { count: inbox.count, open: () => route.go(INBOX), close: closeInbox }),
		[person, inbox.count, closeInbox, route],
	);
	const foot = useCallback(
		(frame: RailFootFrame) => (
			<RailFoot closeGlobal={closeGlobal} frame={frame} inbox={footInbox} show={showThings} shown={thingsShown} />
		),
		[closeGlobal, footInbox, thingsShown, showThings],
	);
	return (
		<RailRootProvider value={railRoot}>
			<StartOpener.Provider value={openStart}>
				<StartPlaceProvider value={setStartPlace}>
					<SessionSplitAvailable value={canSplit}>
						<NeedsYou focus={focus?.workspace} inbox={inbox} root={railRoot} route={route} waiting={waiting}>
							<InboxDeclines inbox={inbox} />
							<AppFrame compact={compact} drawer={drawer} foot={foot} landing={landing} rail={rail}>
								<AppCommands focus={focus} path={path} railRoot={railRoot} route={route} />
								<RailThingsCommands show={showThings} shown={thingsShown} />
								{routedInbox ? (
									<Inset>
										{person === undefined ? (
											<NotAvailable />
										) : (
											<InboxView
												back={() => route.replace(INBOX)}
												inbox={inbox}
												key={person}
												request={route.value.request}
												waiting={waiting}
											/>
										)}
									</Inset>
								) : landing === "screen" ? (
									<CanPinProvider value={pins !== undefined}>
										<CanParkProvider value={parked !== undefined}>{children}</CanParkProvider>
									</CanPinProvider>
								) : null}
							</AppFrame>
						</NeedsYou>
					</SessionSplitAvailable>
				</StartPlaceProvider>
			</StartOpener.Provider>
		</RailRootProvider>
	);
}

/**
 * The rail already reads the root's children. Only a root with projects but no direct sessions needs to look
 * below the folds. Decide once per visit: another session arriving must not interrupt a draft or the first Send.
 * Readers who can't start sessions still see those they can read: Start is only for a root with no sessions.
 * Desktop shows Start at the root; widening and narrowing keep that Start for the visit, until navigation leaves it.
 */
function usePhoneLanding(root: WorkspaceId | undefined, narrow: boolean) {
	const [choice, choose] = useState<{ readonly root: WorkspaceId; readonly landing: "rail" | "screen" }>();
	const visited = root !== undefined && choice?.root === root ? choice.landing : undefined;
	const deciding = narrow && root !== undefined && visited === undefined;
	const top = useWorkspace(deciding ? root : undefined, ["children"]);
	const rows = top.kind === "ready" ? top.held.data.children.rows : [];
	const direct = rows.some((row) => row.kind === SessionWorkspace.name);
	const below = !direct && rows.some((row) => !row.leaf);
	const sessions = useHeld(
		RolePlaces,
		deciding && below && root !== undefined
			? { under: root, kind: SessionWorkspace.name, containers: false, makes: "", activity: false }
			: undefined,
		["list"],
	);
	if (root === undefined) {
		if (choice !== undefined) choose(undefined);
		return "screen";
	}
	if (!narrow) {
		if (visited !== "screen") choose({ root, landing: "screen" });
		return "screen";
	}
	if (visited !== undefined) return visited;
	if (top.kind === "loading" || (below && sessions.kind === "loading")) return "loading";
	const landing = direct || (sessions.kind === "ready" && sessions.held.data.list.rows.length > 0) ? "rail" : "screen";
	choose({ root, landing });
	return landing;
}

/** The main area's screen for the current route. The frame draws Inbox itself, from the rail's data. */
function useMainArea(
	root: WorkspaceId | undefined,
	path: readonly PathRow[],
	focus: Target | null,
	route: ViewRoute<CodingRoute>,
) {
	const last = path.at(-1);
	const kind = route.value.kind;
	const narrow = useNarrowViewport();
	// A session that opens with Coding is the app root. An exact route still addresses the session in the path.
	const session =
		last?.kind === SessionWorkspace.name &&
		(focus?.kind === "workspace" || (kind === "message" && focus === null && last.workspace === root))
			? sessionOf(last.workspace)
			: undefined;
	// `~side` and `~thing` name a view of a session's area: anything else has none, so the address falls back to the
	// main area in place.
	const straySide = (kind === "side" || kind === "thing") && session === undefined;
	useEffect(() => {
		if (straySide) route.replace(MAIN);
	}, [straySide, route]);
	const hosted = focus !== null && kind !== "start" && kind !== "inbox" && session === undefined;
	const pick = useViewOrder(hosted ? focus : undefined, { where: "tab" });
	const close = useRailExit(focus, path.at(-1)?.workspace, route, hosted ? pick : undefined);
	if (root === undefined) return null;
	if (kind === "inbox") return { closeGlobal: undefined, closeInbox: close, content: null };
	if (
		(kind === "settings" || pick.kind === "settings") &&
		(focus === null || focus.kind === "workspace" || focus.kind === "thing")
	) {
		const target = focus ?? { kind: "workspace", workspace: root };
		// At home the path is empty and the app's root is Pi.
		const atGlobal = path.length === 0 || last?.kind === Pi.name;
		const detail = atGlobal && !narrow && kind === "settings" && target.kind === "thing" ? target : undefined;
		const overview = detail === undefined ? target : { kind: "workspace" as const, workspace: detail.workspace };
		return {
			closeGlobal: atGlobal && overview.kind === "workspace" ? close : undefined,
			closeInbox: undefined,
			content: <SettingsScreen detail={detail} overview={overview} />,
		};
	}
	return {
		closeGlobal: undefined,
		closeInbox: undefined,
		content: <OrdinaryArea root={root} focus={focus} route={route} session={session} pick={pick} />,
	};
}

/** Global's list keeps its face and scroll position when a thing's Settings opens beside it. */
function SettingsScreen({
	overview,
	detail,
}: {
	readonly overview: SettingsTarget;
	readonly detail: Extract<SettingsTarget, { kind: "thing" }> | undefined;
}) {
	return (
		<Inset>
			<SplitScreen
				data-coding-hosted=""
				data-coding-place-settings={overview.kind === "workspace" ? overview.workspace : undefined}
				key={overview.kind === "workspace" ? overview.workspace : overview.thing}
				detail={
					detail && (
						<div
							className={styles.hosted}
							data-coding-hosted-settings=""
							data-coding-settings-detail={detail.thing}
							key={detail.thing}
						>
							<Settings manage={codingManage(detail)} target={detail} />
						</div>
					)
				}
			>
				<div className={styles.hosted} data-coding-hosted-settings={detail === undefined ? "" : undefined}>
					<Settings manage={codingManage(overview)} target={overview} />
				</div>
			</SplitScreen>
		</Inset>
	);
}

function OrdinaryArea({
	root,
	focus,
	route,
	session,
	pick,
}: {
	readonly root: WorkspaceId;
	readonly focus: Target | null;
	readonly route: ViewRoute<CodingRoute>;
	readonly session: SessionId | undefined;
	readonly pick: ViewPick;
}) {
	// A message destination that no longer names a session must say so at the requested address.
	if (route.value.kind === "message" && session === undefined)
		return (
			<BelowTitleRow>
				<NotAvailable />
			</BelowTitleRow>
		);
	// The start screen asked for ("New session" anywhere in the app), with its Where preset; else the app's own start.
	if (route.value.kind === "start")
		return (
			<BelowTitleRow>
				<Start key={route.value.place} place={route.value.place} recovery={<ReopenEmptyPane root={root} />} />
			</BelowTitleRow>
		);
	// A session draws in the app's own frame.
	if (session !== undefined) return <SessionGrid root={root} route={route} session={session} />;
	if (focus === null)
		return (
			<BelowTitleRow>
				<Start place={root} recovery={<ReopenEmptyPane root={root} />} />
			</BelowTitleRow>
		);
	return (
		<Inset>
			<HostedFocus pick={pick} route={route} target={focus} />
		</Inset>
	);
}

/** The focus's ordinary view in the main area, named in the title bar while the rail is out of view. */
function HostedFocus({
	target,
	route,
	pick,
}: {
	readonly target: Target;
	readonly route: ViewRoute<CodingRoute>;
	readonly pick: ViewPick;
}) {
	const title = <FocusTitle target={target} />;
	if (pick.kind === "loading") return <div className={styles.screen}>{title}</div>;
	if (pick.kind !== "view")
		return (
			<div className={styles.screen} data-coding-hosted="">
				{title}
				{pick.kind === "failed" ? <ErrorLine text={pick.error} /> : <NotAvailable />}
			</div>
		);
	return (
		<div className={`${styles.screen} ${styles.hostedFocus}`} data-coding-hosted="">
			{title}
			<div className={`${styles.hosted} ${styles.hostedView}`} data-coding-hosted-view="">
				<HostedView
					onPiece={(piece, how) => {
						if (route.value.kind !== "main") return;
						if (how === "push") route.go(MAIN, piece);
						else route.replace(MAIN, piece);
					}}
					piece={route.value.kind === "main" ? route.inner : []}
					target={target}
					view={pick.shown.entry.id}
				/>
			</div>
		</div>
	);
}
