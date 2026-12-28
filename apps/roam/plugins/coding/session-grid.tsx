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
	openPending,
	type PaneEdge,
	type PaneId,
	PaneLayout,
	type PaneNode,
	panesOf,
	paneTree,
	parsePaneTree,
	splitPane,
	zoomPane,
} from "@earendil-works/pi-roam/v1/web/layout";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactElement, useContext, useLayoutEffect, useRef, useState } from "react";
import { type CodingRoute, codingRoute } from "./app-route.ts";
import { paneOfSession as paneOf, sessionOfPane } from "./area-grid.ts";
import { messages } from "./messages.ts";
import { CodingApp } from "./plugin.ts";
import { useReported } from "./session-area.tsx";
import { RoutedSessionFrame } from "./session-frame.tsx";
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

const Pieces = codingWeb.pageSlot<readonly string[]>("session-piece", { initial: [] });

function Desktop({ root, session, route }: GridProps) {
	const host = useHost();
	const links = useLinks();
	const { t } = useMessages(messages);
	const [stored, setStored] = usePageSlot(Sessions, root);
	const splits = useContext(SessionSplits);
	const [dragged, drag] = useState<SessionId>();
	const names = useReported<string>();
	const addressed = paneOf(session);
	const [handoff, setHandoff] = useState<{ from: PaneId; to: PaneId }>();
	const focused = handoff?.from === addressed ? handoff.to : addressed;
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
		const opened =
			groupOf(kept, pane) === undefined ? keepPane(openPending(kept, pane, target.paneGroup).tree, pane) : kept;
		setStored(splitPane(opened, pane, target.paneGroup, edge));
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
			{multiple && ids.map((pane) => <SessionName key={pane} pane={pane} report={names.set} />)}
			<PaneLayout
				bareSingle
				extendIntoTitleBar
				focused={focused}
				tree={tree}
				panes={ids.map((pane) => ({
					pane,
					title: names.of.get(pane) ?? t("loading"),
					closable: multiple,
					keepMounted: true,
					content: (
						<div className={styles.session}>
							<SessionPane
								session={sessionOfPane(pane)}
								route={pane === addressed ? route : undefined}
								multiple={multiple}
							/>
							{dragged !== undefined && paneOf(dragged) !== pane && (
								<DropEdges
									drop={(edge) => {
										drag(undefined);
										split(dragged, pane, edge);
									}}
								/>
							)}
						</div>
					),
				}))}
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
					if (next.focus !== undefined && next.focus !== focused) {
						setHandoff({ from: addressed, to: next.focus });
						visit(next.focus, "replace");
					}
					setStored(panesOf(next.tree).length > 1 ? next.tree : null);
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
	return <RoutedSessionFrame session={session} route={route ?? local} split={multiple ? true : undefined} />;
}

const INFO = ["info"] as const;

function SessionName({
	pane,
	report,
}: {
	readonly pane: PaneId;
	readonly report: (pane: PaneId, title: string | undefined) => void;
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
	return null;
}

/** Only the edges take the rail's drag. The middle still accepts a session mention in the composer. */
function DropEdges({ drop }: { readonly drop: (edge: PaneEdge) => void }) {
	const [over, setOver] = useState<PaneEdge>();
	return (
		<div className={styles.edges} data-over={over}>
			{(["left", "right", "top", "bottom"] as const).map((edge) => (
				<div
					key={edge}
					data-edge={edge}
					aria-hidden="true"
					onDragOver={(event) => {
						event.preventDefault();
						setOver(edge);
					}}
					onDragLeave={() => setOver(undefined)}
					onDrop={(event) => {
						event.preventDefault();
						drop(edge);
					}}
				/>
			))}
		</div>
	);
}
