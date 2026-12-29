// The desktop session grid accepts rail drags and the equivalent row menu actions. Only the grid reads its layout;
// changing a split does not redraw the rail, and other screens have no split actions.

import { SessionId, sessionOf } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type Command, ViewAgendaIcon, ViewColumn2Icon } from "@earendil-works/pi-roam/v1/web";
import { createContext, type RefObject, useContext, useMemo } from "react";
import type { RailAction, RailRow } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { codingPlugin } from "./plugin.ts";

export type SplitHost = {
	readonly session: SessionId;
	readonly drag: (session: SessionId | undefined) => void;
	readonly split: (session: SessionId, edge: "right" | "bottom") => void;
};

export const SessionSplits = createContext<RefObject<SplitHost | null> | null>(null);
export const SessionSplitAvailable = createContext(false);

/** The menu can invoke the focused desktop grid without reaching through its overlay. */
export const OpenSessionSplit: Command<SessionId> = {
	id: codingPlugin.id("open-session-split"),
	title: messages.message("splitRight"),
	icon: ViewColumn2Icon,
	args: SessionId,
};

/** Both Pinned and project rows use the same session identity. */
export function rowSession(row: RailRow): SessionId | undefined {
	return row.kind === "workspace" && row.presence.kind === "present" && row.workspaceKind === SessionWorkspace.name
		? sessionOf(row.workspace)
		: undefined;
}

/** The menu model asks which actions apply when the menu opens, not when the rail mounts. */
export function useSplitActions(actions: readonly RailAction[]): readonly RailAction[] {
	const host = useContext(SessionSplits);
	return useMemo(() => {
		if (host === null) {
			return actions;
		}
		const action = (edge: "right" | "bottom"): RailAction => {
			return {
				id: codingPlugin.id(`split-${edge}`),
				title: messages.message(edge === "right" ? "splitRight" : "splitBelow"),
				icon: edge === "right" ? ViewColumn2Icon : ViewAgendaIcon,
				order: 11,
				appliesTo: (row) => {
					const session = rowSession(row);
					return session !== undefined && host.current !== null && session !== host.current.session;
				},
				run: (row) => {
					const session = rowSession(row);
					if (session !== undefined) {
						host.current?.split(session, edge);
					}
					return Promise.resolve();
				},
			};
		};
		return [...actions, action("right"), action("bottom")];
	}, [actions, host]);
}
