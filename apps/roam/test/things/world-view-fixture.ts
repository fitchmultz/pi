// Test kinds, view specifications, and an independent World for each view case.

import type { TestContext } from "node:test";
import {
	bool,
	defineSummary,
	int,
	obj,
	opt,
	type PersonId,
	plugin,
	type Tx,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { managedByKey, sourceKey } from "../../src/things/contract.ts";
import type { ViewSpec } from "../../src/things/selection-spec.ts";
import { isThing, type Ref } from "../../src/things/world-view.ts";
import { Board, TestArea } from "./kinds.ts";
import { probe, probeKinds } from "./world-probe.ts";

export const testNames = plugin("test");

export const Session = testNames.workspace("view-session", {
	leaf: true,
	make: { atLeast: "editor" },
	input: obj({}),
	summary: defineSummary({ version: 1, schema: obj({ answeredAt: opt(int()) }), fields: ["answeredAt"] }),
});
export const Pinned = testNames.mark("pinned", bool(), false);
export const ReadAt = testNames.mark("read-at", int(), 0);
export const KINDS = probeKinds([Session], [Pinned, ReadAt]);

export const PERSONS = ["ada", "bo", "cy", "owner"].map(ids.person);
export const PROJECTS = ["p0", "p1", "p2", "p3"].map(ids.workspace);

/** The probe clock's start: the time windows are measured from it. */
export const START = 1000;

/** How long a session stays in the sidebar's recent window after its last activity: at the start, every row after 0. */
export const RECENT_MS = START - 1;

/** The sidebar's relevant sessions right in `under` (recent, busy, pinned or unread), pinned first, then newest. */
export function relevant(person: PersonId, under: WorkspaceId): ViewSpec {
	return {
		viewer: { kind: "person", person },
		rows: { kind: "kinds", kinds: [Session.name] },
		under,
		depth: "here",
		where: {
			op: "or",
			conditions: [
				{ op: "within", field: "touchedAt", ms: RECENT_MS },
				{ op: "attention", values: ["working", "needs-you", "failed"] },
				{ op: "mine", mark: Pinned.name, value: true },
				{ op: "before", mark: ReadAt.name, field: "touchedAt" },
			],
		},
		sort: [
			{ by: "mark", mark: Pinned.name, dir: "desc" },
			{ by: "touchedAt", dir: "desc" },
		],
	};
}

/** Every view the run keeps open, by id. */
export function specs(): Map<string, ViewSpec> {
	const all = new Map<string, ViewSpec>();
	for (const person of PERSONS) {
		all.set(`sidebar-${person}`, relevant(person, ids.workspace("coding")));
		all.set(`project-${person}`, relevant(person, ids.workspace("p1")));
		all.set(`projects-${person}`, {
			viewer: { kind: "person", person },
			rows: { kind: "kinds", kinds: [TestArea.name] },
			under: ids.workspace("coding"),
			depth: "here",
			sort: [{ by: "name", dir: "asc" }],
		});
		// Grouped by where they are, named only where the person is present (their place key: the folded names of the workspaces they are present in).
		all.set(`places-${person}`, {
			viewer: { kind: "person", person },
			rows: { kind: "kinds", kinds: [Session.name] },
			under: ids.workspace("pi"),
			depth: "everything",
			group: "where",
			sort: [{ by: "name", dir: "asc" }],
		});
		all.set(`newest-${person}`, {
			viewer: { kind: "person", person },
			rows: { kind: "kinds", kinds: [Session.name] },
			under: ids.workspace("pi"),
			depth: "below",
			sort: [
				{ by: "summary", field: "answeredAt", dir: "desc" },
				{ by: "touchedAt", dir: "desc" },
			],
		});
		// The things they may see, with the workspaces and alone, by activity, by place and in one place.
		all.set(`all-${person}`, {
			viewer: { kind: "person", person },
			rows: { kind: "all" },
			under: ids.workspace("pi"),
			depth: "everything",
			sort: [{ by: "touchedAt", dir: "desc" }],
		});
		all.set(`boards-${person}`, {
			viewer: { kind: "person", person },
			rows: { kind: "kinds", kinds: [Board.name] },
			under: ids.workspace("coding"),
			depth: "everything",
			sort: [{ by: "where", dir: "asc" }],
		});
		all.set(`here-${person}`, {
			viewer: { kind: "person", person },
			rows: { kind: "kinds", kinds: [Board.name] },
			under: ids.workspace("p1"),
			depth: "here",
			sort: [{ by: "name", dir: "asc" }],
		});
		// Rows time takes out, beside those a lost role does.
		all.set(`recent-${person}`, {
			viewer: { kind: "person", person },
			rows: { kind: "kinds", kinds: [Board.name] },
			under: ids.workspace("pi"),
			depth: "everything",
			where: { op: "within", field: "touchedAt", ms: RECENT_MS },
			sort: [{ by: "touchedAt", dir: "desc" }],
		});
	}
	all.set("team-boards", {
		viewer: { kind: "group", group: ids.group("team") },
		rows: { kind: "kinds", kinds: [Board.name] },
		under: ids.workspace("pi"),
		depth: "below",
		group: "where",
		sort: [{ by: "name", dir: "asc" }],
	});
	all.set("team-projects", {
		viewer: { kind: "group", group: ids.group("team") },
		rows: { kind: "kinds", kinds: [Session.name] },
		under: ids.workspace("coding"),
		depth: "below",
		sort: [{ by: "name", dir: "asc" }],
	});
	all.set("team-newest", {
		viewer: { kind: "group", group: ids.group("team") },
		rows: { kind: "kinds", kinds: [Session.name] },
		under: ids.workspace("pi"),
		depth: "everything",
		sort: [{ by: "touchedAt", dir: "desc" }],
	});
	all.set("everything", {
		viewer: { kind: "person", person: ids.person("owner") },
		rows: { kind: "all" },
		under: ids.workspace("pi"),
		depth: "below",
		group: "where",
		sort: [{ by: "name", dir: "asc" }],
	});
	return all;
}

/** The key of a row a view holds. */
export const keyOfRef = (ref: Ref): string => (isThing(ref) ? `${ref.thing}@${ref.workspace}` : ref.workspace);

/** A world: Pi › Coding › four projects, four persons (one the owner), the team group (Ada, Bo) put into Coding. */
export async function setUp(t: TestContext, kinds = KINDS): ReturnType<typeof probe> {
	const p = await probe(t, kinds, START);
	const { write, put, tables } = p;
	await write((tx) => {
		put.line(tx, ids.workspace("pi"));
		put.line(tx, ids.workspace("coding"), ids.workspace("pi"));
		for (const project of PROJECTS) {
			put.line(tx, project, ids.workspace("coding"));
		}
		for (const person of PERSONS) {
			tx.put(tables.persons, {
				person,
				name: person,
				owner: person === "owner" ? 1 : 0,
				madeBy: { kind: "plugin", plugin: ids.plugin("test.maker") },
				madeByKey: sourceKey({ kind: "plugin", plugin: ids.plugin("test.maker") }),
			});
		}
		// The owner's Admin row at Pi, as the store writes it with the owner flag.
		put.role(tx, ids.workspace("pi"), { kind: "person", person: ids.person("owner") }, "admin");
		tx.put(tables.groups, {
			group: ids.group("team"),
			name: "Team",
			managedBy: { kind: "people" },
			managedByKey: managedByKey({ kind: "people" }),
		});
		for (const person of ["ada", "bo"]) {
			tx.put(tables.groupMembers, {
				group: ids.group("team"),
				person: ids.person(person),
				source: { kind: "manual" },
				sourceKey: sourceKey({ kind: "manual" }),
				byKey: sourceKey({ kind: "manual" }),
			});
		}
		put.role(tx, ids.workspace("coding"), { kind: "group", group: ids.group("team") }, "editor");
		put.role(tx, ids.workspace("pi"), { kind: "person", person: ids.person("cy") }, "editor");
	});
	return p;
}

/** Sessions `idList` right in `under`, each with Ada put in. */
export function sessionsIn(
	put: Awaited<ReturnType<typeof setUp>>["put"],
	tx: Tx,
	under: WorkspaceId,
	idList: readonly string[],
): void {
	for (const id of idList) {
		put.line(tx, ids.workspace(id), under, { kind: Session.name });
		put.role(tx, ids.workspace(id), { kind: "person", person: ids.person("ada") }, "editor");
	}
}
