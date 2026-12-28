// A desktop's sessions in the same Coding frame. The address still names one session and its exact view. Each
// neighbour keeps its own piece, area, and composer. The outer layout owns only their arrangement, per rail root.

import { checkValue, SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	slotOf,
	useHost,
	useHostedRoute,
	useLinks,
	useMessages,
	useNarrowViewport,
	usePageSlot,
	useWorkspace,
	type ViewRoute,
} from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import {
	applyPaneEdit,
	closePanes,
	groupOf,
	groupsOf,
	keepPane,
	keepPanes,
	openPending,
	openSplit,
	type PaneEdge,
	type PaneId,
	PaneLayout,
	type PaneNode,
	panesOf,
	paneTree,
	parsePaneTree,
	usePaneShown,
	zoomPane,
} from "@earendil-works/pi-roam/v1/web/layout";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { Activity, type DragEvent, type ReactElement, useContext, useLayoutEffect, useRef, useState } from "react";
import { type CodingRoute, codingRoute } from "./app-route.ts";
import { paneOfSession as paneOf, sessionOfPane } from "./area-grid.ts";
import { messages } from "./messages.ts";
import { CodingApp } from "./plugin.ts";
import { useReported } from "./session-area.tsx";
import { FrameCommands, RoutedSessionFrame } from "./session-frame.tsx";
import styles from "./session-grid.module.css";
import { SessionSplits } from "./session-splits.ts";
import { codingWeb } from "./web-plugin.ts";

type GridProps = { readonly root: WorkspaceId; readonly route: ViewRoute<CodingRoute>; readonly session: SessionId };

/** Phones follow the ordinary session link. They never edit or subscribe to the desktop tree. */
export function SessionGrid(props: GridProps): ReactElement {
	return useNarrowViewport() ? (
		<RoutedSessionFrame key={props.session} route={props.route} session={props.session} />
	) : (
		<Desktop {...props} />
	);
}

const Sessions = codingWeb.pageSlot<PaneNode | null>("session-grid", {
	initial: null,
	stored: {
		version: 1,
		parse(value) {
			const tree = parsePaneTree(value);
			if (tree === undefined) {
				return;
			}
			const ids = panesOf(tree);
			return ids.length > 1 && ids.every((id) => id.length > 0 && checkValue(SessionId, id) === undefined)
				? tree
				: undefined;
		},
	},
});

const Pieces = codingWeb.pageSlot<readonly string[]>("session-piece", {
	initial: [],
	stored: {
		version: 1,
		parse(value) {
			if (!Array.isArray(value)) {
				return;
			}
			const parts: string[] = [];
			for (const part of value as readonly unknown[]) {
				if (typeof part !== "string") {
					return;
				}
				parts.push(part);
			}
			return parts;
		},
	},
});

function Desktop({ root, session, route }: GridProps) {
	const host = useHost();
	const links = useLinks();
	const { t } = useMessages(messages);
	const [stored, setStored] = usePageSlot(Sessions, root);
	const splits = useContext(SessionSplits);
	const [dragged, drag] = useState<SessionId>();
	const names = useReported<string>();
	const deniedNeighbors = useReported<true>();
	const [over, setOver] = useState<{ readonly pane: PaneId; readonly edge: PaneEdge }>();
	const addressed = paneOf(session);
	const [handoff, setHandoff] = useState<{ from: PaneId; to: PaneId }>();
	const focused = handoff?.from === addressed ? handoff.to : addressed;
	const focusedWorkspace = useWorkspace(sessionOfPane(focused), NO_READ);
	const previous = useRef(focused);
	// A rail pick or Back to an already-open session focuses it in place. A new pick previews a tab in the last
	// group, rather than throwing away a split. Never reopen a closed tab while the replacement address resolves.
	let tree = stored ?? paneTree([focused]);
	const group = groupOf(tree, focused);
	if (stored !== null && group?.active !== focused) {
		const target = groupOf(stored, previous.current) ?? groupsOf(stored)[0];
		tree = openPending(stored, focused, target.paneGroup).tree;
	}
	useLayoutEffect(() => {
		previous.current = focused;
		if (handoff !== undefined && handoff.from !== addressed) {
			setHandoff(undefined);
		}
		if (stored !== null && tree !== stored) {
			setStored(tree);
		}
	}, [addressed, focused, handoff, tree, stored, setStored]);
	useLayoutEffect(() => {
		if (dragged === undefined) {
			setOver(undefined);
		}
	}, [dragged]);
	// A neighbour that is gone or refused is dropped from the layout. The addressed session stays: its own link shows
	// Not available without moving the reader elsewhere.
	useLayoutEffect(() => {
		if (handoff !== undefined) {
			return;
		}
		const gone = [...deniedNeighbors.of.keys()].filter(
			(pane) => pane !== addressed && pane !== focused && groupOf(tree, pane) !== undefined,
		);
		if (gone.length === 0) {
			return;
		}
		const next = keepPanes(tree, (pane) => !gone.includes(pane)) ?? paneTree([focused]);
		for (const pane of gone) {
			slotOf(host, Pieces, sessionOfPane(pane)).remove();
		}
		setStored(panesOf(next).length > 1 ? next : null);
	}, [addressed, deniedNeighbors.of, focused, handoff, host, setStored, tree]);
	const ids = panesOf(tree);
	const multiple = ids.length > 1;
	function visit(pane: PaneId, how: "push" | "replace") {
		const piece = slotOf(host, Pieces, pane).read();
		links[how === "push" ? "open" : "replace"](
			{ kind: "workspace", workspace: sessionOfPane(pane) },
			{ kind: "app", app: CodingApp, piece },
		);
	}
	function split(from: SessionId, at: PaneId, edge: PaneEdge) {
		const pane = paneOf(from);
		const target = groupOf(tree, at);
		if (target === undefined || pane === at) {
			return;
		}
		// An explicit split keeps both tabs, even if one was the group's preview.
		const kept = keepPane(keepPane(zoomPane(tree, null), at), pane);
		setStored(openSplit(kept, pane, target.paneGroup, edge));
		if (pane !== focused) {
			visit(pane, "push");
		}
	}
	useLayoutEffect(() => {
		if (!splits) {
			return;
		}
		splits.current = { session: sessionOfPane(focused), drag, split: (from, edge) => split(from, focused, edge) };
		return () => {
			splits.current = null;
		};
	});
	return (
		<div className={styles.sessions} data-coding-sessions="">
			{multiple &&
				ids.map((pane) => <SessionName key={pane} pane={pane} report={names.set} missing={deniedNeighbors.set} />)}
			{focusedWorkspace.kind === "ready" ? <FrameCommands session={sessionOfPane(focused)} /> : null}
			<PaneLayout
				bareSingle
				extendIntoTitleBar
				focused={focused}
				tree={tree}
				panes={ids.map((pane) => {
					const incoming = dragged !== undefined && paneOf(dragged) !== pane ? dragged : undefined;
					return {
						pane,
						title: names.of.get(pane) ?? t("loading"),
						closable: multiple,
						keepMounted: true,
						content: (
							<section
								aria-label={names.of.get(pane) ?? t("loading")}
								className={styles.session}
								onDragOverCapture={
									incoming === undefined
										? undefined
										: (event) => {
												const edge = edgeAt(event);
												if (edge === undefined) {
													setOver((current) => (current?.pane === pane ? undefined : current));
													return;
												}
												event.preventDefault();
												event.stopPropagation();
												setOver((current) =>
													current?.pane === pane && current.edge === edge ? current : { pane, edge },
												);
											}
								}
								onDragLeave={
									incoming === undefined
										? undefined
										: (event) => {
												if (
													!(event.relatedTarget instanceof Node) ||
													!event.currentTarget.contains(event.relatedTarget)
												) {
													setOver((current) => (current?.pane === pane ? undefined : current));
												}
											}
								}
								onDropCapture={
									incoming === undefined
										? undefined
										: (event) => {
												const edge = edgeAt(event);
												if (edge === undefined) {
													setOver((current) => (current?.pane === pane ? undefined : current));
													return;
												}
												event.preventDefault();
												event.stopPropagation();
												setOver(undefined);
												drag(undefined);
												split(incoming, pane, edge);
											}
								}
							>
								<SessionPane
									session={sessionOfPane(pane)}
									route={pane === addressed ? route : undefined}
									multiple={multiple}
								/>
								{incoming === undefined ? null : (
									<DropEdges over={over?.pane === pane ? over.edge : undefined} />
								)}
							</section>
						),
					};
				})}
				onFocus={(pane, how) => visit(pane, how.by === "press" ? "replace" : "push")}
				onChange={(edit) => {
					if (edit.kind === "activate") {
						return;
					} // The address activates it on arrival.
					const next = applyPaneEdit(tree, edit);
					setStored(next);
					if (edit.kind === "move" && groupOf(next, focused)?.active !== focused) {
						setHandoff({ from: addressed, to: edit.pane });
						visit(edit.pane, "replace");
					}
				}}
				onClose={(closed) => {
					const next = closePanes(tree, closed, focused);
					const remaining = panesOf(next.tree);
					if (remaining.length === 0) {
						setStored(null);
						route.replace({ kind: "start", place: root });
						return;
					}
					if (next.focus !== undefined && next.focus !== focused) {
						setHandoff({ from: addressed, to: next.focus });
						visit(next.focus, "replace");
					}
					setStored(remaining.length > 1 ? next.tree : null);
				}}
			/>
		</div>
	);
}

/** Retain the last view while another session has the address. A nested tab can take the focus in one move. */
function SessionPane({
	session,
	route,
	multiple,
}: {
	readonly session: SessionId;
	readonly route: ViewRoute<CodingRoute> | undefined;
	readonly multiple: boolean;
}) {
	const links = useLinks();
	const [piece, setPiece] = usePageSlot(Pieces, session);
	useLayoutEffect(() => {
		if (route !== undefined) {
			setPiece([...codingRoute.format(route.value), ...route.inner]);
		}
	}, [route, setPiece]);
	const local = useHostedRoute(codingRoute, piece, (next, how) => {
		setPiece(next);
		if (how === "push") {
			links.open({ kind: "workspace", workspace: session }, { kind: "app", app: CodingApp, piece: next });
		}
	});
	const shown = usePaneShown();
	return (
		<Activity mode={shown ? "visible" : "hidden"}>
			<RoutedSessionFrame
				hostCommands
				session={session}
				route={route ?? local}
				split={multiple ? true : undefined}
			/>
		</Activity>
	);
}

const INFO = ["info"] as const;
const NO_READ = [] as const;

function SessionName({
	pane,
	report,
	missing,
}: {
	readonly pane: PaneId;
	readonly report: (pane: PaneId, title: string | undefined) => void;
	readonly missing: (pane: PaneId, value: true | undefined) => void;
}) {
	const session = sessionOfPane(pane);
	const { t } = useMessages(messages);
	const workspace = useWorkspace(session, INFO);
	const location = useConversationLocation(session, undefined);
	const machines = useMachines(session);
	const chosen = location.kind === "ready" ? location.chosen : null;
	const machine =
		machines.kind === "ready" ? machines.rows.find((row) => row.machine === chosen?.machine)?.name : undefined;
	const fallback = workspace.kind === "loading" ? t("loading") : t("notAvailable");
	const name = workspace.kind === "ready" ? workspace.held.data.info.name : fallback;
	const title = machine === undefined ? name : t("sessionOn", name, machine);
	useLayoutEffect(() => {
		report(pane, title);
	}, [pane, title, report]);
	useLayoutEffect(() => () => report(pane, undefined), [pane, report]);
	const unavailable = workspace.kind === "unavailable";
	useLayoutEffect(() => {
		missing(pane, unavailable ? true : undefined);
	}, [missing, pane, unavailable]);
	useLayoutEffect(() => () => missing(pane, undefined), [missing, pane]);
	return null;
}

/** The edge of the pane under a rail drag that would receive it; none in the middle or over the composer. */
function edgeAt(event: DragEvent<HTMLElement>): PaneEdge | undefined {
	const target = event.target;
	if (target instanceof Element && target.closest("[data-composer]") !== null) {
		return undefined;
	}
	const rect = event.currentTarget.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) {
		return undefined;
	}
	const x = (event.clientX - rect.left) / rect.width;
	const y = (event.clientY - rect.top) / rect.height;
	if (x < 0.25) {
		return "left";
	}
	if (x > 0.75) {
		return "right";
	}
	if (y < 0.25) {
		return "top";
	}
	if (y > 0.75) {
		return "bottom";
	}
	return undefined;
}

/** Only the edges take the rail's drag. The middle and the composer still accept a session mention. */
function DropEdges({ over }: { readonly over: PaneEdge | undefined }) {
	return <div className={styles.edges} data-over={over} aria-hidden="true" />;
}
