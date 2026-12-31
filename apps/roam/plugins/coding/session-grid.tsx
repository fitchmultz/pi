// A desktop's sessions in the same Coding frame. The address still names one session and its exact view. Each
// neighbour keeps its own piece, area, and composer. The outer layout owns only their arrangement, per rail root.

import { Button } from "@earendil-works/elanor-react";
import { arr, checkValue, SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	type Command,
	slotOf,
	useCommand,
	useHost,
	useHostedRoute,
	useLinks,
	useMessages,
	useNarrowViewport,
	usePageSlot,
	useWorkspace,
	type ViewRoute,
} from "@earendil-works/pi-roam/v1/web";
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
import { TranscriptColumn } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	Activity,
	type ReactElement,
	type RefObject,
	useCallback,
	useContext,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { type CodingRoute, codingRoute } from "./app-route.ts";
import { paneOfSession as paneOf, sessionOfPane } from "./area-grid.ts";
import { messages } from "./messages.ts";
import { DesktopPane, type PaneControls } from "./pane-header.tsx";
import { CodingApp, codingPlugin } from "./plugin.ts";
import { useReported } from "./session-area.tsx";
import { FrameCommands, RoutedSessionFrame } from "./session-frame.tsx";
import styles from "./session-grid.module.css";
import { equalize, layoutPreset, rememberClosed, reopenClosed, setLayout } from "./session-layout.ts";
import { hostOf } from "./session-list-data.ts";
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

const ClosedPanes = codingWeb.pageSlot<readonly SessionId[]>("closed-panes", {
	initial: [],
	stored: { version: 1, schema: arr(SessionId) },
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

export const ReopenPane: Command = { id: codingPlugin.id("reopen-pane"), title: messages.message("reopenPane") };

/** The last close leaves no grid to host Layout. Offer the same recovery on Start itself. */
export function ReopenEmptyPane({ root }: { readonly root: WorkspaceId }): ReactElement | null {
	return useNarrowViewport() ? null : <EmptyPaneRecovery root={root} />;
}

function EmptyPaneRecovery({ root }: { readonly root: WorkspaceId }) {
	const host = useHost();
	const links = useLinks();
	const { t } = useMessages(messages);
	const [stack, setStack] = usePageSlot(ClosedPanes, root);
	const last = stack.at(-1);
	const reopen =
		last === undefined
			? undefined
			: () => {
					setStack(stack.slice(0, -1));
					links.open(
						{ kind: "workspace", workspace: last },
						{ kind: "app", app: CodingApp, piece: slotOf(host, Pieces, last).read() },
					);
				};
	useCommand(ReopenPane, reopen);
	return reopen === undefined ? null : (
		<TranscriptColumn>
			<Button
				className={styles.reopenEmpty}
				data-coding-reopen-empty=""
				density="compact"
				hierarchy="tertiary"
				onClick={reopen}
			>
				{t("reopenPane")}
			</Button>
		</TranscriptColumn>
	);
}

function useHandoffFocus(addressed: PaneId) {
	const [handoff, setHandoff] = useState<{ readonly from: PaneId; readonly to: PaneId }>();
	const activeHandoff = handoff?.from === addressed ? handoff : undefined;
	if (handoff !== undefined && activeHandoff === undefined) {
		setHandoff(undefined);
	}
	return { focused: activeHandoff?.to ?? addressed, activeHandoff, setHandoff };
}

function Desktop({ root, session, route }: GridProps) {
	const host = useHost();
	const links = useLinks();
	const { t } = useMessages(messages);
	const [stored, setStored] = usePageSlot(Sessions, root);
	const [closedPanes, setClosedPanes] = usePageSlot(ClosedPanes, root);
	const splitsRef = useContext(SessionSplits);
	const latestSplit = useRef<typeof split>(null);
	// Native dragover can arrive before React commits the state from dragstart. Only the preview needs state.
	const dragged = useRef<SessionId | undefined>(undefined);
	const [over, setOver] = useState<DragOverState>();
	const drag = useCallback((next: SessionId | undefined) => {
		dragged.current = next;
		setOver(undefined);
	}, []);
	const names = useReported<string>();
	const deniedNeighbors = useReported<true>();
	const addressed = paneOf(session);
	const { focused, activeHandoff, setHandoff } = useHandoffFocus(addressed);
	const focusedWorkspace = useWorkspace(sessionOfPane(focused), NO_READ);
	const [lastActive, setLastActive] = useState(focused);
	// A rail pick or Back to an already-open session focuses it in place. A new pick previews a tab in the last
	// group, rather than throwing away a split. Never reopen a closed tab while the replacement address resolves.
	let tree = stored ?? paneTree([focused]);
	const group = groupOf(tree, focused);
	if (stored !== null && group?.active !== focused) {
		const target = groupOf(stored, lastActive) ?? groupsOf(stored)[0];
		tree = openPending(stored, focused, target.paneGroup).tree;
	} else if (lastActive !== focused) {
		setLastActive(focused);
	}
	useLayoutEffect(() => {
		if (stored !== null && tree !== stored) {
			setStored(tree);
		}
	}, [stored, tree, setStored]);
	// A neighbour that is gone or refused is dropped from the layout. The addressed session stays: its own link shows
	// Not available without moving the reader elsewhere.
	useLayoutEffect(() => {
		if (activeHandoff !== undefined) {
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
	}, [activeHandoff, addressed, deniedNeighbors.of, focused, host, setStored, tree]);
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
	function close(closed: readonly PaneId[]) {
		const next = closePanes(tree, closed, focused);
		const remaining = panesOf(next.tree);
		setClosedPanes((stack) => rememberClosed(stack.map(paneOf), closed).map(sessionOfPane));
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
	}
	const groupCount = groupsOf(tree).length;
	const selectedLayout = layoutPreset(tree);
	const reopen = closedPanes.some((closed) => groupOf(tree, paneOf(closed)) === undefined)
		? (pane: PaneId) => {
				const next = reopenClosed(tree, pane, closedPanes.map(paneOf));
				if (next === undefined) {
					return;
				}
				setStored(next.tree);
				setClosedPanes(next.stack.map(sessionOfPane));
				visit(next.pane, "push");
			}
		: undefined;
	useCommand(ReopenPane, reopen === undefined ? undefined : () => reopen(focused));
	function paneControls(pane: PaneId): PaneControls {
		return {
			root,
			reserveTitleRow: !multiple,
			preset: selectedLayout,
			canEqualize: groupCount > 1,
			paneCount: ids.length,
			close: () => close([pane]),
			split: (other) => latestSplit.current?.(other, pane, "right"),
			layout: (preset) => {
				if (!multiple) {
					return;
				}
				const next = setLayout(tree, pane, preset);
				setStored(next);
				if (groupOf(next, focused)?.active !== focused) {
					setHandoff({ from: addressed, to: pane });
					visit(pane, "replace");
				}
			},
			equalize: () => setStored(multiple ? equalize(tree) : null),
			reopen: reopen === undefined ? undefined : () => reopen(pane),
		};
	}
	useLayoutEffect(() => {
		// A picker can finish making a session after other panes have changed.
		latestSplit.current = split;
		if (splitsRef !== null) {
			splitsRef.current = {
				session: sessionOfPane(focused),
				drag,
				split: (from, edge) => split(from, focused, edge),
			};
		}
		return () => {
			latestSplit.current = null;
			if (splitsRef !== null) {
				splitsRef.current = null;
			}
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
				panes={ids.map((pane) => ({
					pane,
					title: names.of.get(pane) ?? t("loading"),
					closable: multiple,
					keepMounted: true,
					content: (
						<SessionPaneDropTarget
							pane={pane}
							label={names.of.get(pane) ?? t("loading")}
							dragged={dragged}
							overEdge={over?.pane === pane ? over.edge : undefined}
							onOverChange={setOver}
							onDrop={(from, targetPane, edge) => {
								drag(undefined);
								if (edge !== undefined) {
									split(from, targetPane, edge);
								}
							}}
						>
							<SessionPane
								controls={paneControls(pane)}
								session={sessionOfPane(pane)}
								route={pane === addressed ? route : undefined}
								multiple={multiple}
							/>
						</SessionPaneDropTarget>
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
				onClose={close}
			/>
		</div>
	);
}

type DragOverState = { readonly pane: PaneId; readonly edge: PaneEdge };

function SessionPaneDropTarget({
	pane,
	label,
	dragged,
	overEdge,
	onOverChange,
	onDrop,
	children,
}: {
	readonly pane: PaneId;
	readonly label: string;
	readonly dragged: RefObject<SessionId | undefined>;
	readonly overEdge: PaneEdge | undefined;
	readonly onOverChange: (
		update: DragOverState | undefined | ((current: DragOverState | undefined) => DragOverState | undefined),
	) => void;
	readonly onDrop: (from: SessionId, targetPane: PaneId, edge: PaneEdge | undefined) => void;
	readonly children: ReactElement;
}) {
	const sectionRef = useRef<HTMLElement>(null);
	const handleDrop = useEffectEvent((from: SessionId, edge: PaneEdge | undefined) => {
		onDrop(from, pane, edge);
	});
	useLayoutEffect(() => {
		const element = sectionRef.current;
		if (element === null) {
			return;
		}
		const doc = element.ownerDocument;
		const controller = new AbortController();
		const clearIfPane = () => {
			onOverChange((current) => (current?.pane === pane ? undefined : current));
		};
		const handleDrag = (event: DragEvent) => {
			const incoming = dragged.current;
			if (incoming === undefined || !(event.target instanceof Node) || !element.contains(event.target)) {
				return;
			}
			const edge = paneOf(incoming) === pane ? undefined : edgeAt(event, element);
			if (event.type === "drop") {
				if (edge !== undefined) {
					event.preventDefault();
					// Drop must be intercepted before React's root capture listener inserts a mention.
					event.stopPropagation();
				}
				handleDrop(incoming, edge);
				return;
			}
			if (edge === undefined) {
				clearIfPane();
				return;
			}
			// Let the transcript see that this dragover was claimed, so it can clear its mention preview.
			event.preventDefault();
			if (event.dataTransfer !== null) {
				event.dataTransfer.dropEffect = "copy";
			}
			onOverChange((current) => (current?.pane === pane && current.edge === edge ? current : { pane, edge }));
		};
		const capture = { capture: true, signal: controller.signal };
		doc.addEventListener("dragover", handleDrag, capture);
		doc.addEventListener("drop", handleDrag, capture);
		element.addEventListener(
			"dragleave",
			(event) => {
				if (
					dragged.current !== undefined &&
					(!(event.relatedTarget instanceof Node) || !element.contains(event.relatedTarget))
				) {
					clearIfPane();
				}
			},
			{ signal: controller.signal },
		);
		return () => controller.abort();
	}, [dragged, onOverChange, pane]);
	return (
		<section ref={sectionRef} aria-label={label} className={styles.session}>
			{children}
			{overEdge === undefined ? null : <div className={styles.edges} data-over={overEdge} aria-hidden="true" />}
		</section>
	);
}

/** Retain the last view while another session has the address. A nested tab can take the focus in one move. */
function SessionPane({
	controls,
	session,
	route,
	multiple,
}: {
	readonly controls: PaneControls;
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
			<DesktopPane value={controls}>
				<RoutedSessionFrame
					hostCommands
					session={session}
					route={route ?? local}
					split={multiple ? true : undefined}
				/>
			</DesktopPane>
		</Activity>
	);
}

const INFO = ["info", "activity"] as const;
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
	const fallback = workspace.kind === "loading" ? t("loading") : t("notAvailable");
	const name = workspace.kind === "ready" ? workspace.held.data.info.name : fallback;
	const machine = workspace.kind === "ready" ? hostOf(workspace.held.data.activity.summary) : undefined;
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
function edgeAt(event: DragEvent, container: HTMLElement): PaneEdge | undefined {
	const target = event.target;
	if (target instanceof Element && target.closest("[data-composer]") !== null) {
		return undefined;
	}
	const rect = container.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) {
		return undefined;
	}
	const x = (event.clientX - rect.left) / rect.width;
	const y = (event.clientY - rect.top) / rect.height;
	const edges: readonly (readonly [PaneEdge, number])[] = [
		["left", x],
		["right", 1 - x],
		["top", y],
		["bottom", 1 - y],
	];
	let nearest: PaneEdge | undefined;
	let distance = 0.25;
	for (const [edge, toEdge] of edges) {
		if (toEdge < distance) {
			nearest = edge;
			distance = toEdge;
		}
	}
	return nearest;
}
