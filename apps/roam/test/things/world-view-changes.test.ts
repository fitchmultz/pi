// Held views stay current when commits move or remove their rows, and on kind redeclarations.

import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, defineSummary, type KindName, obj } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { partyKey } from "../../src/things/contract.ts";
import type { ViewSpec } from "../../src/things/selection-spec.ts";
import type { View } from "../../src/things/world-view.ts";
import { defined } from "../defined.ts";
import { Board } from "./kinds.ts";
import { probeKinds } from "./world-probe.ts";
import {
	KINDS,
	keyOfRef,
	Pinned,
	PROJECTS,
	ReadAt,
	Session,
	sessionsIn,
	setUp,
	specs,
	testNames,
} from "./world-view-fixture.ts";

await Promise.all([
	describe("a view ordered by places, where a commit reaches a few of its many rows", async () => {
		/** Forty sessions in p0 and two in p1, named apart from their ids: Ada has a role of her own in each. */
		async function many(t: TestContext) {
			const p = await setUp(t);
			await p.write((tx) => {
				// Coding's team is out of it: Ada is present in the sessions alone.
				tx.delete(p.tables.roles, {
					at: ids.workspace("coding"),
					partyKey: partyKey({ kind: "group", group: ids.group("team") }),
				});
				for (let i = 0; i < 42; i++) {
					const id = ids.workspace(`s${i}`);
					sessionsIn(p.put, tx, ids.workspace(i < 40 ? "p0" : "p1"), [id]);
					tx.update(p.tables.workspaces, { workspace: id }, { name: `n${i}`, sort: `n${i}` });
				}
				// Before every id by name, after by none: a row looked for by the wrong one of the two is not found.
				tx.update(p.tables.workspaces, { workspace: ids.workspace("p1") }, { name: "a", sort: "a" });
			});
			const open = (person: string) =>
				p.world.views.open(person, {
					viewer: { kind: "person", person: ids.person(person) },
					rows: { kind: "kinds", kinds: [Session.name] },
					under: ids.workspace("pi"),
					depth: "everything",
					group: "where",
					sort: [{ by: "name", dir: "asc" }],
				});
			/** Whether `view`'s rows are those of one a fresh World opens. */
			const asAnew = (view: View, what: string) => {
				const other = p.fresh();
				const oracle = other.views.open("oracle", view.spec);
				// The ids first: a row left behind of a thing gone has nothing to project.
				assert.deepEqual(view.rows.map(keyOfRef), oracle.rows.map(keyOfRef), what);
				assert.deepEqual(
					view.rows.map((ref) => view.project(ref)),
					oracle.rows.map((ref) => oracle.project(ref)),
					what,
				);
				other.close();
			};
			return { ...p, open, asAnew };
		}
		const ADA = { kind: "person", person: ids.person("ada") } as const;

		await Promise.all([
			it("places the rows below a place holding them anew once the viewer is present there, and once they aren't", async (t) => {
				const { write, put, tables, open, asAnew } = await many(t);
				const view = open("ada");
				assert.equal(view.rows.length, 42);
				await write((tx) => put.role(tx, ids.workspace("p1"), ADA, "viewer"));
				asAnew(view, "p1 by its name");
				await write((tx) => tx.delete(tables.roles, { at: ids.workspace("p1"), partyKey: partyKey(ADA) }));
				asAnew(view, "p1 by its id again");
			}),

			it("takes out the sessions of a place cut before what is below it is cleared, a person's and an owner's", async (t) => {
				const { write, tables, open, asAnew } = await many(t);
				const views = [open("ada"), open("owner")];
				await write((tx) => tx.delete(tables.workspaces, { workspace: ids.workspace("p1") }));
				for (const view of views) {
					assert.equal(view.rows.length, 40, "the two below the cut line are gone");
					asAnew(view, "after the cut");
				}
			}),

			it("finds the last row of a place that left in the commit taking the viewer's presence there: removed, moved", async (t) => {
				for (const [what, how] of [
					["session", "moved"],
					["board", "removed"],
					["board", "moved"],
				] as const) {
					const { world, write, put, tables, open, asAnew } = await many(t);
					await write((tx) => {
						put.line(tx, ids.workspace("p5"), ids.workspace("coding"));
						// First by its name, last by its id.
						tx.update(tables.workspaces, { workspace: ids.workspace("p5") }, { name: "0", sort: "0" });
						put.role(tx, ids.workspace("p5"), ADA, "viewer");
						if (what === "session") {
							sessionsIn(put, tx, ids.workspace("p5"), ["only"]);
						} else {
							put.board(tx, ids.thing("only"), ids.workspace("p5"));
						}
						// Names on both sides of its own.
						for (let i = 0; i < 40; i++) {
							const board = ids.thing(i % 2 === 0 ? `a${i}` : `z${i}`);
							put.board(tx, board, ids.workspace("p0"));
							put.role(tx, board, ADA, "viewer");
						}
					});
					const kinds = [what === "session" ? Session.name : Board.name];
					const list = world.views.open(what, { ...open("ada").spec, rows: { kind: "kinds", kinds } });
					assert.ok(list.rows.some((ref) => keyOfRef(ref).startsWith("only")));
					await write((tx) => {
						tx.delete(tables.roles, { at: ids.workspace("p5"), partyKey: partyKey(ADA) });
						if (what === "session") {
							put.move(tx, ids.workspace("only"), ids.workspace("p2"));
						} else if (how === "removed") {
							tx.delete(tables.places, { thing: ids.thing("only") });
							tx.delete(tables.things, { thing: ids.thing("only") });
						} else {
							tx.update(tables.places, { thing: ids.thing("only") }, { workspace: ids.workspace("p2") });
						}
					});
					asAnew(list, `the last ${what} ${how}`);
				}
			}),

			it("takes out what is deleted in a place the same commit moves out of the list's workspace, and what moves on from it", async (t) => {
				const { world, write, put, tables, asAnew } = await many(t);
				await write((tx) => {
					put.role(tx, ids.workspace("coding"), ADA, "viewer");
					for (let i = 0; i < 40; i++) {
						put.board(tx, ids.thing(`b${i}`), ids.workspace("p0"));
					}
					put.board(tx, ids.thing("deleted"), ids.workspace("p1"));
					put.board(tx, ids.thing("moved on"), ids.workspace("s41"));
				});
				const spec = (sort: ViewSpec["sort"]): ViewSpec => ({
					viewer: ADA,
					rows: { kind: "kinds", kinds: [Board.name] },
					under: ids.workspace("coding"),
					depth: "everything",
					sort,
				});
				const views = [
					world.views.open("by name", spec([{ by: "name", dir: "asc" }])),
					world.views.open("by where", spec([{ by: "where", dir: "asc" }])),
				];
				for (const view of views) {
					assert.equal(view.rows.length, 42);
				}
				await write((tx) => {
					put.move(tx, ids.workspace("p1"), ids.workspace("pi"));
					tx.delete(tables.places, { thing: ids.thing("deleted") });
					tx.delete(tables.things, { thing: ids.thing("deleted") });
					tx.update(tables.places, { thing: ids.thing("moved on") }, { workspace: ids.workspace("pi") });
				});
				for (const view of views) {
					assert.equal(view.rows.length, 40, "the board deleted and the one moved on, out of the place moved");
					asAnew(view, "after the commit");
				}
			}),

			it("takes out the sessions of a place archived with them in one commit, and puts them back", async (t) => {
				const { archive, open, asAnew } = await many(t);
				const views = [open("ada"), open("owner")];
				await archive(ids.workspace("coding"), ids.workspace("p1"), true);
				for (const view of views) {
					assert.equal(view.rows.length, 40, "the two archived with their place are gone");
					asAnew(view, "after the archive");
				}
				await archive(ids.workspace("coding"), ids.workspace("p1"), false);
				for (const view of views) {
					asAnew(view, "after the restore");
				}
			}),
		]);
	}),

	describe("views and what a commit removes or redeclares", async () => {
		await Promise.all([
			it("cutting a view's scope empties it in the cut's commit, as a fresh World builds it", async (t) => {
				const { world, fresh, write, tables } = await setUp(t);
				const spec = defined(specs().get("projects-owner"));
				const live = world.views.open("held", spec);
				const before = live.rows.length;
				let told = 0;
				live.observers.add(() => told++);
				// The container cut (its line gone; the lines below stay until the removal's clear sweeps them).
				await write((tx) => tx.delete(tables.workspaces, { workspace: ids.workspace("coding") }));
				const other = fresh();
				const built = other.views.open("oracle", spec).rows.length;
				other.close();
				assert.deepEqual([before, live.rows.length, built, told], [PROJECTS.length, 0, 0, 1]);
			}),

			it("cutting a leaf takes the things linked there out of every view above it in the cut's commit", async (t) => {
				const { world, fresh, write, tables, put } = await setUp(t);
				await write((tx) => put.board(tx, ids.thing("board"), ids.workspace("p1")));
				const spec: ViewSpec = {
					viewer: { kind: "person", person: ids.person("owner") },
					under: ids.workspace("pi"),
					depth: "everything",
					rows: { kind: "kinds", kinds: [Board.name] },
					sort: [],
				};
				const live = world.views.open("held", spec);
				let told = 0;
				live.observers.add(() => told++);
				const before = live.rows.length;
				await write((tx) => tx.delete(tables.workspaces, { workspace: ids.workspace("p1") }));
				const other = fresh();
				const built = other.views.open("oracle", spec).rows.length;
				other.close();
				assert.deepEqual([before, live.rows.length, built, told], [1, 0, 0, 1]);
			}),

			it("a workspace kinds' change rebuilds the open views with the new catalog", async (t) => {
				const kinds: { -readonly [K in keyof typeof KINDS]: (typeof KINDS)[K] } = { ...KINDS };
				const { world, fresh, write, put } = await setUp(t, kinds);
				await write((tx) => put.line(tx, ids.workspace("s"), ids.workspace("p1"), { kind: Session.name }));
				const spec: ViewSpec = {
					viewer: { kind: "person", person: ids.person("owner") },
					under: ids.workspace("p1"),
					depth: "here",
					rows: { kind: "kinds", kinds: [Session.name] },
					sort: [],
				};
				const live = world.views.open("held", spec);
				const before = live.rows.length;
				// The session kind's plugin gone: the catalog without it.
				kinds.catalog = probeKinds([], [Pinned, ReadAt]).catalog;
				world.catalogChanged([]);
				const other = fresh();
				const built = other.views.open("oracle", spec).rows.length;
				other.close();
				assert.deepEqual([before, live.rows.length, built], [1, 0, 0]);
			}),

			it("a summary's change reaches a view that no longer resolved: the change restoring its field rebuilds it", async (t) => {
				const { world, fresh, write, put, summaries } = await setUp(t);
				await write((tx) => put.line(tx, ids.workspace("s"), ids.workspace("p1"), { kind: Session.name }));
				const spec: ViewSpec = {
					viewer: { kind: "person", person: ids.person("owner") },
					under: ids.workspace("p1"),
					depth: "here",
					rows: { kind: "kinds", kinds: [Session.name] },
					sort: [{ by: "summary", field: "answeredAt", dir: "desc" }],
				};
				const live = world.views.open("held", spec);
				let told = 0;
				live.observers.add(() => told++);
				t.mock.method(console, "error", () => {});
				const before = live.rows.length;
				// The kind declares no summary: `answeredAt` is no field of it, the view holds nothing.
				summaries.judge(Session.name, undefined, context);
				world.views.redeclaredFor([Session.name]);
				const during = live.rows.length;
				summaries.judge(Session.name, Session.info.summary, context);
				world.views.redeclaredFor([Session.name]);
				const other = fresh();
				const built = other.views.open("oracle", spec).rows.length;
				other.close();
				assert.deepEqual([before, during, live.rows.length, built, told], [1, 0, 1, 1, 2]);
			}),

			it("a workspace kind's summary changed, the catalog alike: only the views selecting that kind are rebuilt", async (t) => {
				const kinds: { -readonly [K in keyof typeof KINDS]: (typeof KINDS)[K] } = { ...KINDS };
				const { world, write, put, summaries } = await setUp(t, kinds);
				await write((tx) => {
					for (let i = 0; i < 8; i++) {
						put.line(tx, ids.workspace(`s${i}`), ids.workspace("p1"), { kind: Session.name });
						put.board(tx, ids.thing(`b${i}`), ids.workspace("p1"));
					}
				});
				const spec = (kind: KindName): ViewSpec => ({
					viewer: { kind: "person", person: ids.person("owner") },
					under: ids.workspace("p1"),
					depth: "here",
					rows: { kind: "kinds", kinds: [kind] },
					sort: [],
				});
				const sessions = world.views.open("sessions", spec(Session.name));
				const boards = world.views.open("boards", spec(Board.name));
				const told = [0, 0];
				sessions.observers.add(() => told[0]++);
				boards.observers.add(() => told[1]++);
				const evaluated = boards.counts.evaluated;
				const next = defineSummary({
					...defined(Session.info.summary),
					version: 2,
					migrate: () => ({ answeredAt: ids.epochMs(0) }),
				});
				kinds.catalog = probeKinds(
					[
						testNames.workspace("view-session", {
							leaf: true,
							make: { atLeast: "editor" },
							input: obj({}),
							summary: next,
						}),
					],
					[Pinned, ReadAt],
				).catalog;
				// What the store's workspace kinds' handler does: the summaries judged, the catalog built again.
				world.catalogChanged(summaries.notify(new Map([[Session.name, next]]), context));
				assert.deepEqual([told, boards.counts.evaluated - evaluated], [[1, 0], 0]);
			}),

			it("a view whose mark is no longer declared keeps no copy of it", async (t) => {
				const marks = new Map(KINDS.marks);
				const { world, write, tables, put } = await setUp(t, { ...KINDS, marks });
				await write((tx) => {
					for (let i = 0; i < 32; i++) {
						put.line(tx, ids.workspace(`s${i}`), ids.workspace("p1"), { kind: Session.name });
						tx.put(tables.marks, {
							person: ids.person("owner"),
							row: ids.thing(`s${i}`),
							mark: Pinned.name,
							value: true,
						});
					}
				});
				const view = world.views.open("pinned", {
					viewer: { kind: "person", person: ids.person("owner") },
					under: ids.workspace("p1"),
					depth: "here",
					rows: { kind: "kinds", kinds: [Session.name] },
					where: { op: "mine", mark: Pinned.name, value: true },
					sort: [],
				});
				const before = world.views.held().marks;
				marks.delete(Pinned.name);
				t.mock.method(console, "error", () => {});
				world.views.redeclared();
				assert.deepEqual([before, view.readsMark(Pinned.name), world.views.held().marks], [32, false, 0]);
			}),
		]);
	}),
]);
