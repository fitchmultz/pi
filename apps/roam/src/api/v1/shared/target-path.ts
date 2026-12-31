// Pure address formatting for Pi Roam targets (`/w/<path>[/t|p|g/<id>][/settings][/-/<piece>]`).
// Shared by `/v1/web` (`web/route.ts`) and `/v1/testing` so Node server/worker tests reach `targetPath` without
// loading browser-only history or DOM declarations.

import type { GroupId, PersonId, ThingId, ViewId, WorkspaceId } from "./ids.ts";

/**
 * What is displayed: a workspace, or a thing, a person or a group as seen from a workspace (a thing's ticks are per
 * place, so a thing is always named with one). Ids only: the address carries the workspace's path beside it.
 */
export type Target =
	| { readonly kind: "workspace"; readonly workspace: WorkspaceId }
	| { readonly kind: "thing"; readonly workspace: WorkspaceId; readonly thing: ThingId }
	| { readonly kind: "person"; readonly workspace: WorkspaceId; readonly person: PersonId }
	| { readonly kind: "group"; readonly workspace: WorkspaceId; readonly group: GroupId };

/**
 * How a target shows: its Settings face (`/settings`: the base's, where no app draws it), or what the address names to
 * draw the main area: an app (`?app=`: the one the path's Opens with gives, a move from an app, or the switcher's view
 * of this place in another app), a view (`?view=`: no app), or nothing yet (the page host resolves it, in place).
 */
export type Face =
	| {
			readonly kind: "settings";
			/**
			 * The app a link to it was made in that draws no Settings face of its own (`?from=`, kept from the arrival):
			 * its way up goes back to that app instead.
			 */
			readonly from?: ViewId;
	  }
	| { readonly kind: "app"; readonly app: ViewId }
	| { readonly kind: "view"; readonly view: ViewId }
	| { readonly kind: "none" };

/** The segment after which the piece of what draws the main area starts. */
export const PIECE = "-";

/** Marks group ids that need an extra escape so the HTTP router's one decode leaves a single safe segment. */
export const ESCAPED_GROUP = "~";

const NONE: Face = { kind: "none" };

/**
 * The address of `target` at `path` (every workspace id from Pi down to `target.workspace`) in `face` (its Settings
 * face, an app, a view, or nothing named) with `piece` after it.
 */
export function targetPath(
	path: readonly WorkspaceId[],
	target: Target,
	face: Face = NONE,
	piece: readonly string[] = [],
): string {
	const segments = ["w", ...path, ...targetSegments(target)];
	if (face.kind === "settings") {
		segments.push("settings");
	}
	if (piece.length > 0) {
		segments.push(PIECE, ...piece);
	}
	return withChoice(pathOf(segments), face);
}

/** The segments after a path that name `target` inside its workspace. */
export function targetSegments(target: Target): string[] {
	switch (target.kind) {
		case "workspace":
			return [];
		case "thing":
			return ["t", target.thing];
		case "person":
			return ["p", target.person];
		case "group":
			return ["g", groupSegment(target.group)];
	}
}

/** A group id's segment before the URL's own encoding. Synced ids can contain path separators. */
function groupSegment(group: GroupId): string {
	return /[/\\]/.test(group) || group.includes("\0") || group.startsWith(ESCAPED_GROUP)
		? ESCAPED_GROUP + encodeURIComponent(group)
		: group;
}

/** `path` with the query `face` names: `?app=`, `?view=`, or none (nothing named, or the Settings face). */
export function withChoice(path: string, face: Face): string {
	switch (face.kind) {
		// A view's or an app's id holds only characters a query value carries as they are (`VIEW_ID_PATTERN`).
		case "app":
			return `${path}?app=${face.app}`;
		case "view":
			return `${path}?view=${face.view}`;
		case "settings":
			return face.from === undefined ? path : `${path}?from=${face.from}`;
		case "none":
			return path;
	}
}

/**
 * `segments` as a path, each encoded but for `:`, which a segment carries as it is (a composed key, readable): no name
 * or id holds another character to keep. Throws for a segment `""`, `.` or `..`, which no address carries back (the
 * parser drops an empty one, the browser resolves the dots): a piece's `format` broke its contract (`RouteShape`).
 */
export function pathOf(segments: readonly string[]): string {
	return `/${segmentsText(segments).join("/")}`;
}

/** `segments` as written in an address (see `pathOf`), the same in a path and in the modal route's value. */
export function segmentsText(segments: readonly string[]): string[] {
	const bad = segments.find((segment) => segment === "" || segment === "." || segment === "..");
	if (bad !== undefined) {
		throw new Error(`an address segment can't be "${bad}": ${segments.join("/")}`);
	}
	return segments.map((segment) => encodeURIComponent(segment).replaceAll("%3A", ":"));
}
