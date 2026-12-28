// The coding app's command menu commands (target §21, "Commands and keys"; §20), but the sidebar's and the side panel's
// (`pane-commands.tsx`). The app's frame handles New session, New project…, New Thing…, Settings and Restore project…
// for the place it shows (`AppCommands`, in the main area's scope, so a focus anywhere in the app reaches them). New
// session: the app's start screen with its Where preset to the place shown (the rail's focus; in a session, the place
// it is in; with nothing focused, the rail's root), as the app's own "new session" opens it (the piece `~new/<place>`);
// a place that makes none for the reader says so under Where. Outside the app the page hold (`CodingCommandsHold`) handles
// it at the page level: the app's start at home, whose Where is Global. Cmd+K lists it among the first at an equal
// match (`priority` 1, as Switch session…). New project…: the add sheet on a project's make form at the rail's root,
// only where the reader may make one there, opening the project made (as the rail's "+ New" ⋯ New Project does); the
// sheet opens from the frame's state once the handler ran, after the command menu closed. New Thing…: the add sheet at
// the place New session starts at, only where the reader may make something there, as the rail's "New in <place>…"
// opens it (a session picked: the start screen there; anything else made opens), from the frame's state too; in a
// session it makes at the session's place, as the session's own things come from its composer. Settings: the shown
// place's or thing's Settings face in the app (`~settings`), as the rail's ⚙ opens it. Restore project…: the archived
// projects below Global (the sessions plugin's page over a place, `PlacePage`). A project's screen handles Rename
// project…, Archive project and Delete project… for its project (`ProjectCommands`, in its view's scope), each the
// sessions plugin's page over a place, only where the reader may (`usePlaceActs`: Rename, the parent's Move), and the
// commands on its session defaults (`PlaceDefaultsCommands`). The rail orders projects by name, with no order of the
// person's: no Move up or Move down. A session frame handles Pin session or Unpin session in its view's scope, only for
// a present session below the coding rail's root while its Pinned list and the reader's marks are ready (neither in a
// frame another app places). The list reports readiness through the rail's private context. The mark is on the
// session's row in its parent's children, not inferred from the pages Pinned loaded. Park session and Unpark session
// follow the reader's parked mark the same way; parking unpins and pinning unparks, keeping the two lists mutually
// exclusive. No default keys: Cmd+N and Cmd+, are the browser's own.

import {
	type FacetSelf,
	mayMake,
	type PathRow,
	PI_WORKSPACE,
	type SessionId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	AddIcon,
	AddThing,
	ArchiveIcon,
	type Command,
	command,
	DeleteIcon,
	EditIcon,
	homePath,
	KeepIcon,
	KeepOffIcon,
	navigate,
	SettingsIcon,
	type Target,
	UnarchiveIcon,
	useAction,
	useCommand,
	useHeld,
	useNarrowViewport,
	useWatch,
	useWorkspace,
	type ViewRoute,
	VisibilityIcon,
	VisibilityOffIcon,
} from "@earendil-works/pi-roam/v1/web";
import { PlaceDefaultsCommands, PlacePage, usePlaceActs } from "@earendil-works/pi-roam/v1/web/sessions";
import { useState } from "react";
import { type CodingRoute, SETTINGS } from "./app-route.ts";
import { Project } from "./contract.ts";
import { messages } from "./messages.ts";
import { CodingApp, codingPlugin } from "./plugin.ts";
import { useCanPark, useCanPin, useRailRoot } from "./rail-data.tsx";
import { isParked, isPinned } from "./rail-model.ts";
import { type SessionListDestination, SessionListMove } from "./session-list-move.ts";
import { useNewSession } from "./start.tsx";

/** New session: the app's start screen at the place shown. */
export const NewSession: Command = {
	id: codingPlugin.id("new-session"),
	title: messages.message("newSession"),
	priority: 1,
	icon: AddIcon,
};

/** New project…: the add sheet on a project's make form at the rail's root. */
export const NewProject: Command = {
	id: codingPlugin.id("new-project"),
	title: messages.message("newProject"),
	icon: AddIcon,
};

/** New Thing…: the add sheet at the place shown. */
export const NewThing: Command = {
	id: codingPlugin.id("new-thing"),
	title: messages.message("newAny"),
	icon: AddIcon,
};

/** Pin session: add the session shown to the reader's pins. */
export const PinSession: Command = {
	id: codingPlugin.id("pin-session"),
	title: messages.message("pinSession"),
	icon: KeepIcon,
};

/** Unpin session: remove the session shown from the reader's pins. */
export const UnpinSession: Command = {
	id: codingPlugin.id("unpin-session"),
	title: messages.message("unpinSession"),
	icon: KeepOffIcon,
};

/** Park session: hide the session shown from the active rail and quiet its owner's alerts. */
export const ParkSession: Command = {
	id: codingPlugin.id("park-session"),
	title: messages.message("parkSession"),
	icon: VisibilityOffIcon,
};

/** Unpark session: return the session shown to the active rail and restore live attention. */
export const UnparkSession: Command = {
	id: codingPlugin.id("unpark-session"),
	title: messages.message("unparkSession"),
	icon: VisibilityIcon,
};

/** Settings: the shown place's or thing's Settings face. */
export const OpenPlaceSettings: Command = {
	id: codingPlugin.id("settings"),
	title: messages.message("openSettings"),
	icon: SettingsIcon,
};

/** Rename project…: a page whose query is the new name. */
export const RenameProject: Command = {
	id: codingPlugin.id("rename-project"),
	title: messages.message("renameProject"),
	icon: EditIcon,
};

/** Archive project: a page of its one choice. */
export const ArchiveProject: Command = {
	id: codingPlugin.id("archive-project"),
	title: messages.message("archiveProject"),
	icon: ArchiveIcon,
};

/** Delete project…: a page of its one choice, then the confirm. */
export const DeleteProject: Command = {
	id: codingPlugin.id("delete-project"),
	title: messages.message("deleteProject"),
	icon: DeleteIcon,
};

/** Restore project…: a page of the archived projects below Global. */
export const RestoreProject: Command = {
	id: codingPlugin.id("restore-project"),
	title: messages.message("restoreProject"),
	icon: UnarchiveIcon,
};

/** Declares the coding app's commands (see the file's head) from its web facet. */
export function codingCommands(self: FacetSelf): void {
	for (const each of [
		NewSession,
		NewProject,
		NewThing,
		PinSession,
		UnpinSession,
		ParkSession,
		UnparkSession,
		OpenPlaceSettings,
		RenameProject,
		ArchiveProject,
		DeleteProject,
		RestoreProject,
	])
		command(self, each);
}

/** What New project… and New Thing… read of the rail's root and the place shown: what the reader may make there. */
const MAKES = ["makes"] as const;

/** The add sheet's start for New project…: the project's make form. */
const MAKE_PROJECT = { kind: Project.name } as const;

/** Where the add sheet opened from a command makes, and on which form (none: the place's whole list). */
type Adding = { readonly workspace: WorkspaceId; readonly start: typeof MAKE_PROJECT | undefined };

/** The app frame's handlers for the place it shows (see the file's head). */
export function AppCommands({
	railRoot,
	path,
	focus,
	route,
}: {
	readonly railRoot: WorkspaceId;
	readonly path: readonly PathRow[];
	readonly focus: Target | null;
	readonly route: ViewRoute<CodingRoute>;
}) {
	// The place a new session is made in: the nearest row of the path that is no session, else the rail's root.
	const place = path.findLast((row) => row.kind !== SessionWorkspace.name)?.workspace ?? railRoot;
	const settled = focus === null || focus.kind === "workspace" || focus.kind === "thing";
	const session = focus?.kind === "workspace" && path.at(-1)?.kind === SessionWorkspace.name;
	const top = useWorkspace(railRoot, MAKES);
	const here = useWorkspace(place, MAKES);
	const newSession = useNewSession();
	// The add sheet's place stays where the command opened it while the app moves on under it.
	const [adding, setAdding] = useState<Adding>();
	useCommand(NewSession, () => route.go({ kind: "start", place }));
	useCommand(
		NewProject,
		top.kind === "ready" && mayMake(top.held.data.makes, Project)
			? () => setAdding({ workspace: railRoot, start: MAKE_PROJECT })
			: undefined,
	);
	useCommand(
		NewThing,
		here.kind === "ready" && here.held.data.makes.length > 0
			? () => setAdding({ workspace: place, start: undefined })
			: undefined,
	);
	useCommand(OpenPlaceSettings, settled && !session ? () => route.go(SETTINGS) : undefined);
	useCommand(RestoreProject, () => ({ page: <PlacePage action="restore" kind={Project.name} /> }));
	return adding === undefined ? null : (
		<AddThing
			instead={newSession}
			onAdded={() => setAdding(undefined)}
			onClose={() => setAdding(undefined)}
			opens
			start={adding.start}
			workspace={adding.workspace}
		/>
	);
}

/** Outside the app, New session starts at home. */
export function CodingCommandsHold() {
	const narrow = useNarrowViewport();
	const pi = useWorkspace(narrow ? PI_WORKSPACE : undefined, INFO);
	useCommand(
		NewSession,
		!narrow
			? () => navigate(homePath([], CodingApp))
			: pi.kind === "ready"
				? () => navigate(homePath(["~new", pi.held.data.info.workspace], CodingApp))
				: undefined,
	);
	return null;
}

const INFO = ["info"] as const;
const NO_READ = [] as const;

/** The session frame's handlers for the reader's pin (see the file's head). */
export function SessionPinCommands({ session }: { readonly session: SessionId }) {
	const root = useRailRoot();
	const canPin = useCanPin(root !== undefined && session !== root);
	const canPark = useCanPark(root !== undefined && session !== root);
	const canList = canPin || canPark;
	const own = useWorkspace(canList ? session : undefined, INFO);
	const info = own.kind === "ready" ? own.held.data.info : undefined;
	// A read would follow `children` as long as anyone holds the parent; the watch ends with the frame.
	const parent = useWorkspace(info?.parent ?? undefined, NO_READ);
	const children = useWatch(parent.kind === "ready" ? parent.held.plain.children : undefined);
	const row = children?.rows.find((child) => child.workspace === session);
	const hold = useHeld(SessionListMove, canList ? {} : undefined, NO_READ);
	const marks = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction(marks);
	const pinned = row?.presence.kind === "present" ? isPinned(row) : undefined;
	const parked = row?.presence.kind === "present" ? isParked(row) : undefined;
	const run =
		marks === undefined || action.pending
			? undefined
			: (to: SessionListDestination) => () =>
					action.run(async (ctx) => {
						await marks.move({ session, to }, ctx);
					});
	useCommand(PinSession, canPin && pinned === false ? run?.("pinned") : undefined);
	useCommand(UnpinSession, canPin && pinned === true ? run?.("active") : undefined);
	useCommand(ParkSession, canPark && parked === false ? run?.("parked") : undefined);
	useCommand(UnparkSession, canPark && parked === true ? run?.("active") : undefined);
	return null;
}

/** A project screen's handlers for its project (see the file's head). */
export function ProjectCommands({ project }: { readonly project: WorkspaceId }) {
	const acts = usePlaceActs(project);
	useCommand(
		RenameProject,
		acts?.rename ? () => ({ page: <PlacePage action="rename" place={acts.workspace} /> }) : undefined,
	);
	useCommand(
		ArchiveProject,
		acts?.move ? () => ({ page: <PlacePage action="archive" place={acts.workspace} /> }) : undefined,
	);
	useCommand(
		DeleteProject,
		acts?.move ? () => ({ page: <PlacePage action="delete" place={acts.workspace} /> }) : undefined,
	);
	return <PlaceDefaultsCommands place={project} />;
}
