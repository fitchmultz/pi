// Counted work and retained references in the World's views.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	defineSummary,
	foldName,
	int,
	obj,
	opt,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { partyKey } from "../../src/things/contract.ts";
import type { ViewSpec } from "../../src/things/selection-spec.ts";
import { isThing, type View } from "../../src/things/world-view.ts";
import { defined } from "../defined.ts";
import { collected } from "../until.ts";
import { Board } from "./kinds.ts";
import { probeKinds } from "./world-probe.ts";
import {
	keyOfRef,
	Pinned,
	PROJECTS,
	RECENT_MS,
	ReadAt,
	relevant,
	Session,
	sessionsIn,
	setUp,
	specs,
	testNames,
} from "./world-view-fixture.ts";

await Promise.all([
	describe("what a view's upkeep costs", async () => {
		await Promise.all([
			it("an activity report re-checks the row in the views that can hold it only, and a mark only its person's", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				await write((tx) => {
					put.line(tx, ids.workspace("s0"), ids.workspace("p1"), { kind: Session.name });
					put.role(tx, ids.workspace("s0"), { kind: "person", person: ids.person("ada") }, "editor");
				});
				const views = [...specs()].map(([id, spec]) => world.views.open(id, spec));
				const told = new Map<View, number>();
				for (const view of views) {
					view.observers.add(() => told.set(view, (told.get(view) ?? 0) + 1));
				}
				await write((tx) =>
					tx.update(tables.workspaces, { workspace: ids.workspace("s0") }, { touchedAt: ids.epochMs(5000) }),
				);
				// Only views whose scope holds s0 and that hold it: Ada's project view and newest, the team's and the owner's.
				for (const [view, n] of told) {
					assert.ok(n > 0 && (view.spec.under === "p1" || view.spec.depth !== "here"), view.id);
				}
				told.clear();
				await write((tx) =>
					tx.put(tables.marks, {
						person: ids.person("ada"),
						row: ids.thing("s0"),
						mark: Pinned.name,
						value: true,
					}),
				);
				// Rows carry every mark their viewer has: each of Ada's views holding s0, and no one else's.
				assert.deepEqual([...told.keys()].map((view) => view.id).sort(), [
					"all-ada",
					"newest-ada",
					"places-ada",
					"project-ada",
				]);
				assert.equal(world.views.held().views, views.length);
			}),

			it("a list leaving out what is in leaves checks nothing for a board in a session: its facts, a role on it", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				const ada = { kind: "person", person: ids.person("ada") } as const;
				await write((tx) => {
					put.line(tx, ids.workspace("s0"), ids.workspace("p1"), { kind: Session.name });
					put.board(tx, ids.thing("inside"), ids.workspace("s0"));
					put.board(tx, ids.thing("beside"), ids.workspace("p1"));
				});
				const boards = (depth: "below" | "everything") =>
					world.views.open(depth, {
						viewer: ada,
						rows: { kind: "kinds", kinds: [Board.name] },
						under: ids.workspace("coding"),
						depth,
						sort: [{ by: "name", dir: "asc" }],
					});
				const lists = [boards("below"), boards("everything")];
				const before = lists.map((view) => view.counts.evaluated);
				const checked = () => lists.map((view, i) => view.counts.evaluated - before[i]);
				await write((tx) =>
					tx.update(tables.things, { thing: ids.thing("inside") }, { touchedAt: ids.epochMs(5000) }),
				);
				assert.deepEqual(checked(), [0, 1], "a board in a session active");
				await write((tx) => put.role(tx, ids.thing("inside"), ada, "none"));
				assert.deepEqual(checked(), [0, 2], "a role on a board in a session");
				const star = (thing: string) => ({
					person: ada.person,
					row: ids.thing(thing),
					mark: Pinned.name,
					value: true,
				});
				await write((tx) => tx.put(tables.marks, star("inside")));
				assert.deepEqual(checked(), [0, 3], "a mark on a board in a session");
				await write((tx) => put.role(tx, ids.thing("beside"), ada, "none"));
				assert.deepEqual(checked(), [1, 4], "a role on one beside it");
			}),

			it("a children list loses the crumb toward a board moved in the commit that took the viewer's role on it", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				// Someone with a role on nothing else.
				const dee = { kind: "person", person: ids.person("dee") } as const;
				await write((tx) => {
					put.line(tx, ids.workspace("s1"), ids.workspace("p1"), { kind: Session.name });
					put.line(tx, ids.workspace("s2"), ids.workspace("p2"), { kind: Session.name });
					put.board(tx, ids.thing("board"), ids.workspace("s1"));
					put.role(tx, ids.thing("board"), dee, "viewer");
				});
				const list = defined(
					await world.attachChildren(
						{ workspace: ids.workspace("coding"), viewer: dee },
						{ advance: () => {}, end: () => {} },
					),
				);
				const crumbs = () => list.value.map((ref) => String(list.project(ref).row));
				assert.deepEqual(crumbs(), ["p1"], "the crumb toward the board");
				await write((tx) => {
					tx.update(tables.places, { thing: ids.thing("board") }, { workspace: ids.workspace("s2") });
					tx.delete(tables.roles, { at: ids.thing("board"), partyKey: partyKey(dee) });
				});
				assert.deepEqual(crumbs(), [], "none without the role");
				list.detach();
			}),

			it("a view a commit reaches whole is built again inside that commit, however commits chain", async (t) => {
				const { world, write, put, tables, fresh } = await setUp(t);
				const view = world.views.open("sidebar-ada", relevant(ids.person("ada"), ids.workspace("coding")));
				await write((tx) => {
					put.line(tx, ids.workspace("s0"), ids.workspace("coding"), { kind: Session.name });
					put.role(tx, ids.workspace("s0"), { kind: "person", person: ids.person("ada") }, "editor");
					tx.update(tables.workspaces, { workspace: ids.workspace("s0") }, { touchedAt: ids.epochMs(10) });
				});
				assert.deepEqual(view.rows.map(keyOfRef), ["s0"]);
				// The team taken out of Coding and put back makes Coding's views stale; commits chained on microtasks follow.
				for (let i = 0; i < 20; i++) {
					await write((tx) =>
						tx.delete(tables.roles, {
							at: ids.workspace("coding"),
							partyKey: partyKey({ kind: "group", group: ids.group("team") }),
						}),
					);
					await write((tx) =>
						tx.update(tables.workspaces, { workspace: ids.workspace("s0") }, { touchedAt: ids.epochMs(20 + i) }),
					);
					const other = fresh();
					assert.deepEqual(view.rows, other.views.open("sidebar-ada", view.spec).rows, `round ${i}`);
					other.close();
					await write((tx) =>
						put.role(tx, ids.workspace("coding"), { kind: "group", group: ids.group("team") }, "editor"),
					);
				}
				assert.deepEqual(view.rows.map(keyOfRef), ["s0"]);
			}),

			it("a comparison allocates nothing: a change of one row decorates it alone and reads no mark from the cache", async (t) => {
				const { world, write, put, tables, caches } = await setUp(t);
				const n = 512;
				await write((tx) => {
					for (let i = 0; i < n; i++) {
						put.line(tx, ids.workspace(`s${i}`), ids.workspace("p1"), { kind: Session.name });
						put.role(tx, ids.workspace(`s${i}`), { kind: "person", person: ids.person("ada") }, "editor");
						tx.update(
							tables.workspaces,
							{ workspace: ids.workspace(`s${i}`) },
							{ touchedAt: ids.epochMs(100 + i) },
						);
						if (i % 3 === 0) {
							tx.put(tables.marks, {
								person: ids.person("ada"),
								row: ids.thing(`s${i}`),
								mark: Pinned.name,
								value: true,
							});
						}
					}
				});
				const view = world.views.open("project-ada", relevant(ids.person("ada"), ids.workspace("p1")));
				assert.equal(view.rows.length, n);
				const { decorated, compared } = view.counts;
				const marks = [t.mock.method(caches.marks, "get"), t.mock.method(caches.marks, "index")];
				await write((tx) =>
					tx.update(tables.workspaces, { workspace: ids.workspace("s7") }, { touchedAt: ids.epochMs(10_000) }),
				);
				// The updated session is now first among the unpinned rows.
				assert.equal(keyOfRef(view.rows[Math.ceil(n / 3)]), "s7");
				// Found where it was (one order), its order now compared with that (one), placed anew (one).
				assert.ok(view.counts.decorated - decorated <= 3, `${view.counts.decorated - decorated} decorated`);
				assert.ok(
					view.counts.compared - compared <= 3 * Math.ceil(Math.log2(n + 1)),
					`${view.counts.compared - compared}`,
				);
				assert.deepEqual(
					marks.map((spy) => spy.mock.callCount()),
					[0, 0],
				);
			}),

			it("a mass change settles in one pass over the view, a small one row by row (k log2 n against n)", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				const n = 400;
				await write((tx) => {
					for (let i = 0; i < n; i++) {
						put.line(tx, ids.workspace(`s${i}`), ids.workspace("p1"), { kind: Session.name });
						put.role(tx, ids.workspace(`s${i}`), { kind: "person", person: ids.person("ada") }, "editor");
						tx.update(
							tables.workspaces,
							{ workspace: ids.workspace(`s${i}`) },
							{ touchedAt: ids.epochMs(100 + i) },
						);
					}
				});
				const view = world.views.open("project-ada", relevant(ids.person("ada"), ids.workspace("p1")));
				// Three touched: 3 * log2(401) < 400, row by row.
				await write((tx) => {
					for (const i of [1, 2, 3]) {
						tx.update(
							tables.workspaces,
							{ workspace: ids.workspace(`s${i}`) },
							{ touchedAt: ids.epochMs(5000 + i) },
						);
					}
				});
				assert.equal(view.counts.passes, 0);
				// 300 touched (an archive's batch, the team taken out): one pass, about a comparison a row, not 300 searches.
				const { compared } = view.counts;
				await write((tx) => {
					for (let i = 0; i < 300; i++) {
						tx.delete(tables.workspaces, { workspace: ids.workspace(`s${i}`) });
					}
				});
				assert.equal(view.counts.passes, 1);
				assert.equal(view.rows.length, n - 300);
				assert.ok(view.counts.compared - compared <= n, `${view.counts.compared - compared} comparisons`);
			}),

			it("a row written below its kind's summary in use is read in that shape, migrated once per record", async (t) => {
				const { world, write, put, tables, summaries } = await setUp(t);
				let migrations = 0;
				const NextSummary = defineSummary({
					version: 2,
					schema: obj({ answeredAt: opt(int()) }),
					fields: ["answeredAt"],
					migrate: (old) => {
						migrations++;
						assert.ok(
							typeof old === "object" &&
								old !== null &&
								"answeredAt" in old &&
								typeof old.answeredAt === "number",
						);
						return { answeredAt: old.answeredAt * 10 };
					},
				});
				await write((tx) => {
					for (const [id, answeredAt] of [
						["old", 50],
						["new", 10],
					] as const) {
						put.line(tx, ids.workspace(id), ids.workspace("p1"), { kind: Session.name });
						put.role(tx, ids.workspace(id), { kind: "person", person: ids.person("ada") }, "editor");
						tx.update(
							tables.workspaces,
							{ workspace: ids.workspace(id) },
							{ summary: { answeredAt }, summaryVersion: id === "new" ? 2 : 1 },
						);
					}
				});
				summaries.judge(Session.name, NextSummary, context);
				const view = world.views.open("answered", {
					viewer: { kind: "person", person: ids.person("ada") },
					rows: { kind: "kinds", kinds: [Session.name] },
					under: ids.workspace("p1"),
					depth: "here",
					sort: [{ by: "summary", field: "answeredAt", dir: "desc" }],
				});
				// "old" (50 at version 1) reads as 500 at version 2.
				assert.deepEqual(view.rows.map(keyOfRef), ["old", "new"]);
				assert.deepEqual(
					view.rows.map((ref) => view.project(ref).summary),
					[{ answeredAt: ids.epochMs(500) }, { answeredAt: ids.epochMs(10) }],
				);
				const once = migrations;
				view.project(view.rows[0]);
				assert.equal(migrations, once);
				// Written again in the shape in use, it is read as written.
				await write((tx) =>
					tx.update(
						tables.workspaces,
						{ workspace: ids.workspace("old") },
						{ summary: { answeredAt: ids.epochMs(5) }, summaryVersion: 2 },
					),
				);
				assert.deepEqual(view.rows.map(keyOfRef), ["new", "old"]);
			}),

			it("a migrated summary is held per record and declaration: a changed row and a new declaration let it go", async (t) => {
				const { write, put, tables, summaries, caches } = await setUp(t);
				const NextSummary = () =>
					defineSummary({
						version: 2,
						schema: obj({ answeredAt: opt(int()) }),
						fields: ["answeredAt"],
						migrate: (old) => {
							assert.ok(
								typeof old === "object" &&
									old !== null &&
									"answeredAt" in old &&
									typeof old.answeredAt === "number",
							);
							return { answeredAt: old.answeredAt };
						},
					});
				await write((tx) => {
					put.line(tx, ids.workspace("s"), ids.workspace("p1"), { kind: Session.name });
					tx.update(
						tables.workspaces,
						{ workspace: ids.workspace("s") },
						{ summary: { answeredAt: ids.epochMs(1) }, summaryVersion: 1 },
					);
				});
				const declared = (() => {
					const next = NextSummary();
					summaries.judge(Session.name, next, context);
					return new WeakRef(next);
				})();
				const record = (() => {
					const line = defined(caches.workspaces.get({ workspace: ids.workspace("s") }));
					assert.deepEqual(summaries.summaryOf(line, context), { answeredAt: ids.epochMs(1) });
					return new WeakRef(line);
				})();
				// The row changed, the declaration still in use: the old record's memo goes with it.
				await write((tx) =>
					tx.update(tables.workspaces, { workspace: ids.workspace("s") }, { name: "renamed", sort: "renamed" }),
				);
				assert.ok(await collected([record]), "a changed row's record is held by its migrated summary");
				assert.ok(declared.deref() !== undefined);
				// Another declaration of the same shape (a reloaded plugin's): the one before goes, with its memo.
				summaries.judge(Session.name, NextSummary(), context);
				assert.ok(await collected([declared]), "a declaration no longer in use is held");
			}),

			it("views opened and closed leave nothing held: no viewer, party file, mark copy or path name, the views collected", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				await write((tx) => {
					put.line(tx, ids.workspace("s0"), ids.workspace("p1"), { kind: Session.name });
					put.role(tx, ids.workspace("s0"), { kind: "person", person: ids.person("ada") }, "editor");
					tx.put(tables.marks, {
						person: ids.person("ada"),
						row: ids.thing("s0"),
						mark: Pinned.name,
						value: true,
					});
				});
				const refs: WeakRef<View>[] = [];
				// Opened and closed in a function of their own: nothing of the test's frame keeps them.
				const round = (n: number) => {
					for (const [id, spec] of specs()) {
						refs.push(new WeakRef(world.views.open(`${id}-${n}`, spec)));
					}
					assert.ok(world.views.held().viewers > 0 && world.views.held().marks > 0);
					for (const ref of refs.slice(-specs().size)) {
						world.views.close(defined(ref.deref()));
					}
					assert.deepEqual(world.views.held(), {
						views: 0,
						viewers: 0,
						parties: 0,
						marks: 0,
						paths: 0,
						expiring: 0,
					});
				};
				for (let n = 0; n < 3; n++) {
					round(n);
				}
				assert.ok(await collected(refs), "a closed view is still held");
			}),
		]);
	}),

	describe("views, counted", async () => {
		await Promise.all([
			...(
				[
					[16, false],
					[32, false],
					[32, true],
				] as const
			).map(([n, held]) =>
				it(`${n} lines made at once (place names held: ${held}) walk no subtree for their names`, async (t) => {
					const { world, caches, put, write } = await setUp(t);
					if (held) {
						await write((tx) =>
							put.line(tx, ids.workspace("other-session"), ids.workspace("p2"), { kind: Session.name }),
						);
					}
					world.views.open("other", {
						viewer: { kind: "person", person: ids.person("owner") },
						under: ids.workspace("p2"),
						depth: "here",
						rows: { kind: "kinds", kinds: [Session.name] },
						sort: [],
						...(held ? { group: "where" as const } : {}),
					});
					assert.equal(world.views.held().paths > 0, held);
					// Every row read through index `under` (a subtree's lines).
					const under = caches.workspaces.index("under");
					const get = under.get.bind(under);
					let visited = 0;
					t.mock.method(under, "get", (...args: Parameters<typeof get>) => {
						const rows = get(...args);
						visited += rows.size;
						return rows;
					});
					// A chain of `n` lines, each below the one before, in one commit (a nested subtree put back).
					await write((tx) => {
						let parent = ids.workspace("p1");
						for (let i = 0; i < n; i++) {
							put.line(tx, ids.workspace(`d${i}`), parent);
							parent = ids.workspace(`d${i}`);
						}
					});
					assert.equal(visited, 0);
				}),
			),

			it("a summary changed asks each view's spec whether it selects the kind: no walk of the kinds per view", async (t) => {
				const extras = Array.from({ length: 64 }, (_, i) =>
					testNames.workspace(`extra-${i}`, { leaf: true, make: { atLeast: "editor" }, input: obj({}) }),
				);
				const kinds = probeKinds([Session, ...extras], [Pinned, ReadAt]);
				let visited = 0;
				const listed = kinds.catalog.kinds;
				const counted = new Proxy(listed, {
					get: (target, key): unknown => {
						if (key !== Symbol.iterator) {
							return Reflect.get(target, key);
						}
						return function* () {
							for (const kind of target) {
								visited++;
								yield kind;
							}
						};
					},
				});
				const { world, summaries } = await setUp(t, { ...kinds, catalog: { ...kinds.catalog, kinds: counted } });
				for (const [i, kind] of extras.slice(0, 32).entries()) {
					world.views.open(`v${i}`, {
						viewer: { kind: "person", person: ids.person("owner") },
						under: ids.workspace("p1"),
						depth: "here",
						rows: { kind: "kinds", kinds: [kind.name] },
						sort: [],
					});
				}
				visited = 0;
				const next = defineSummary({
					...defined(Session.info.summary),
					version: 2,
					migrate: () => ({ answeredAt: ids.epochMs(0) }),
				});
				world.views.redeclaredFor(summaries.notify(new Map([[Session.name, next]]), context));
				assert.equal(visited, 0);
			}),

			// The kept-end order (a row carries its order as fields): a key compares as its projected id does, `<thing>@<workspace>` for a link.
			it("orders rows of equal fields by their ids, code unit by code unit", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				await write((tx) => {
					for (const thing of ["t1-", "t10", "t1"]) {
						put.board(tx, ids.thing(thing), ids.workspace("p1"));
						tx.update(tables.things, { thing: ids.thing(thing) }, { name: "same" });
					}
				});
				const view = world.views.open("same", {
					...defined(specs().get("everything")),
					depth: "everything",
					group: undefined,
					rows: { kind: "kinds", kinds: [Board.name] },
				});
				// A prefix first, then '-' before '0'.
				assert.deepEqual(
					view.rows.map((ref) => view.project(ref).row),
					["t1", "t1-", "t10"],
				);
				// More placed by a settle's search (no build): "t1-a" after "t1-", "t1@" last ('@' after '0').
				await write((tx) => {
					for (const thing of ["t1@", "t1-a"]) {
						put.board(tx, ids.thing(thing), ids.workspace("p1"));
						tx.update(tables.things, { thing: ids.thing(thing) }, { name: "same" });
					}
				});
				assert.deepEqual(
					view.rows.map((ref) => view.project(ref).row),
					["t1", "t1-", "t1-a", "t10", "t1@"],
				);
			}),

			// The place key per viewer (round 4, Opus S2): a person's comparisons read their memoized key of a container.
			it("a comparison over a person's view grouped by place builds no place key: a row changed reads the memo", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				await write((tx) => {
					for (let i = 0; i < 64; i++) {
						put.line(tx, ids.workspace(`s${i}`), PROJECTS[i % 4], { kind: Session.name });
					}
				});
				const view = world.views.open("places-cy", defined(specs().get("places-cy")));
				assert.equal(view.rows.length, 64);
				const pathNames = t.mock.method(world.views, "pathNames");
				const { compared } = view.counts;
				await write((tx) =>
					tx.update(
						tables.workspaces,
						{ workspace: ids.workspace("s9") },
						{ name: "zz", sort: "zz", touchedAt: ids.epochMs(1) },
					),
				);
				assert.ok(view.counts.compared - compared >= 6, `${view.counts.compared - compared} comparisons`);
				assert.equal(pathNames.mock.callCount(), 0);
				// Last in its place's group (p1), by its new name.
				const p1 = view.rows.filter((ref) => !isThing(ref) && ref.parent === "p1");
				assert.equal(keyOfRef(defined(p1.at(-1))), "s9");
			}),

			it("names a container in a person's place key only while they are present there, and tells of it no other way", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				await write((tx) => {
					put.line(tx, ids.workspace("s0"), ids.workspace("p1"), { kind: Session.name });
					put.role(tx, ids.workspace("s0"), { kind: "person", person: ids.person("cy") }, "editor");
					tx.update(
						tables.workspaces,
						{ workspace: ids.workspace("p1") },
						{ name: "Project One", sort: foldName("Project One") },
					);
				});
				const view = world.views.open("places-cy", defined(specs().get("places-cy")));
				const key = () => view.project(defined(view.rows.find((ref) => keyOfRef(ref) === "s0"))).g;
				assert.equal(key(), ["coding", "project one"].join("\u0001"));
				// Cy's None row at p1 (she comes from Pi): present in s0 alone (her own row there), which stands in Coding now.
				await write((tx) =>
					put.role(tx, ids.workspace("p1"), { kind: "person", person: ids.person("cy") }, "none"),
				);
				assert.equal(key(), "coding");
				assert.ok(world.views.held().paths > 0);
			}),

			it("a comparison builds no lookup key: things in leaves, grouped by place, read their places by one reused key", async (t) => {
				const { world, write, put, tables, caches } = await setUp(t);
				await write((tx) => {
					for (let i = 0; i < 128; i++) {
						put.line(tx, ids.workspace(`leaf${i}`), ids.workspace("pi"), { kind: Session.name });
						put.board(tx, ids.thing(`b${i}`), ids.workspace(`leaf${i}`));
					}
				});
				const view = world.views.open("everything", {
					...defined(specs().get("everything")),
					depth: "everything",
					rows: { kind: "kinds", kinds: [Board.name] },
				});
				assert.equal(view.rows.length, 128);
				const keys = new Set<object>();
				const get = caches.workspaces.get.bind(caches.workspaces);
				t.mock.method(caches.workspaces, "get", (key: { readonly workspace: WorkspaceId }) => {
					if (key.workspace.startsWith("leaf")) {
						keys.add(key);
					}
					return get(key);
				});
				const { compared } = view.counts;
				await write((tx) => tx.update(tables.things, { thing: ids.thing("b7") }, { name: "b7-renamed" }));
				const comparisons = view.counts.compared - compared;
				// The flush's and the evaluation's own reads of the changed row's place (a few, once each), the comparisons'
				// one reused key, and the role walk's (who is present where: `AccessRules`' reused key): no key made per
				// comparison.
				assert.ok(comparisons >= 7 && keys.size <= 5, `${keys.size} keys for ${comparisons} comparisons`);
			}),

			it("an empty view filled by many rows at once is one sorted batch, and every comparison is counted", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				const view = world.views.open("project-ada", relevant(ids.person("ada"), ids.workspace("p1")));
				await write((tx) =>
					sessionsIn(
						put,
						tx,
						ids.workspace("p1"),
						Array.from({ length: 512 }, (_, i) => `s${511 - i}`),
					),
				);
				assert.equal(view.rows.length, 0);
				const { passes, sorted } = view.counts;
				await write((tx) => {
					for (let i = 0; i < 512; i++) {
						tx.put(tables.marks, {
							person: ids.person("ada"),
							row: ids.thing(`s${i}`),
							mark: Pinned.name,
							value: true,
						});
					}
				});
				assert.equal(view.rows.length, 512);
				// One pass: the 512 sorted once (about n log2 n comparisons, counted), no splice per row.
				assert.equal(view.counts.passes - passes, 1);
				const sorting = view.counts.sorted - sorted;
				assert.ok(sorting > 512 && sorting < 512 * 12, `${sorting} sorted`);
			}),

			it("an `and` plans through one of its conditions: 2 of 512 evaluated", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				await write((tx) => {
					sessionsIn(
						put,
						tx,
						ids.workspace("p1"),
						Array.from({ length: 512 }, (_, i) => `s${i}`),
					);
					for (const id of ["s3", "s300"]) {
						tx.update(
							tables.workspaces,
							{ workspace: ids.workspace(id) },
							{ attention: "working", summary: { answeredAt: ids.epochMs(7) }, summaryVersion: 1 },
						);
					}
				});
				const view = world.views.open("busy", {
					viewer: { kind: "person", person: ids.person("ada") },
					rows: { kind: "kinds", kinds: [Session.name] },
					under: ids.workspace("p1"),
					depth: "here",
					where: {
						op: "and",
						conditions: [
							// Answered after 0 (the clock at its start).
							{ op: "within", field: "summary.answeredAt", ms: RECENT_MS },
							{ op: "attention", values: ["working"] },
						],
					},
					sort: [{ by: "name", dir: "asc" }],
				});
				assert.deepEqual(view.rows.map(keyOfRef), ["s3", "s300"]);
				assert.equal(view.counts.evaluated, 2);
			}),

			it("a presence change at a child of a view's scope re-checks its row, and builds nothing again", async (t) => {
				const { world, write, put } = await setUp(t);
				const view = world.views.open("projects-ada", defined(specs().get("projects-ada")));
				const { evaluated } = view.counts;
				await write((tx) =>
					put.role(tx, ids.workspace("p2"), { kind: "person", person: ids.person("ada") }, "editor"),
				);
				assert.equal(view.counts.evaluated - evaluated, 1);
			}),

			it("a move rebuilds the views at and below it, reaches those above its two places by their rows, no other", async (t) => {
				const { world, write, put } = await setUp(t);
				await write((tx) => {
					put.line(tx, ids.workspace("s1"), ids.workspace("p0"), { kind: Session.name });
					put.line(tx, ids.workspace("s2"), ids.workspace("p3"), { kind: Session.name });
					put.role(tx, ids.workspace("coding"), { kind: "person", person: ids.person("ada") }, "editor");
				});
				const views = new Map<string, View>();
				const told = new Map<string, number>();
				const open = (id: string, spec: ViewSpec) => {
					const view = world.views.open(id, spec);
					views.set(id, view);
					told.set(id, 0);
					view.observers.add(() => told.set(id, defined(told.get(id)) + 1));
				};
				const sessionView = (under: WorkspaceId, depth: ViewSpec["depth"] = "here"): ViewSpec => ({
					viewer: { kind: "person", person: ids.person("ada") },
					rows: { kind: "kinds", kinds: [Session.name] },
					under,
					depth,
					sort: [{ by: "name", dir: "asc" }],
				});
				open("old-parent", sessionView(ids.workspace("p0")));
				open("new-parent", sessionView(ids.workspace("p1")));
				open("elsewhere", sessionView(ids.workspace("p3")));
				open("coding", sessionView(ids.workspace("coding"), "below"));
				const evaluated = defined(views.get("elsewhere")).counts.evaluated;
				await write((tx) => put.move(tx, ids.workspace("s1"), ids.workspace("p1")));
				assert.deepEqual(
					defined(views.get("old-parent")).rows.map(keyOfRef),
					[],
					"the view at the old parent loses the moved session",
				);
				assert.deepEqual(defined(views.get("new-parent")).rows.map(keyOfRef), ["s1"]);
				assert.deepEqual(defined(views.get("coding")).rows.map(keyOfRef).sort(), ["s1", "s2"]);
				assert.ok(defined(told.get("old-parent")) > 0 && defined(told.get("new-parent")) > 0);
				// The view of the other project is neither told nor evaluated anything.
				assert.equal(told.get("elsewhere"), 0);
				assert.equal(defined(views.get("elsewhere")).counts.evaluated, evaluated);
			}),

			it("a folder holding others renamed rebuilds the views ordering by places over or under it, no other (page audit)", async (t) => {
				const { world, write, put, tables } = await setUp(t);
				await write((tx) => {
					put.line(tx, ids.workspace("f0"), ids.workspace("p0"));
					put.line(tx, ids.workspace("s0"), ids.workspace("f0"), { kind: Session.name });
					put.line(tx, ids.workspace("s3"), ids.workspace("p3"), { kind: Session.name });
				});
				const views = new Map<string, View>();
				const told = new Map<string, number>();
				const open = (id: string, under: WorkspaceId) => {
					const view = world.views.open(id, {
						viewer: { kind: "person", person: ids.person("cy") },
						rows: { kind: "kinds", kinds: [Session.name] },
						under,
						depth: "below",
						sort: [{ by: "name", dir: "asc" }],
						group: "where",
					});
					views.set(id, view);
					told.set(id, 0);
					view.observers.add(() => told.set(id, defined(told.get(id)) + 1));
				};
				open("above", ids.workspace("coding"));
				open("at", ids.workspace("f0"));
				open("elsewhere", ids.workspace("p3"));
				const evaluated = new Map([...views].map(([id, view]) => [id, view.counts.evaluated]));
				await write((tx) =>
					tx.update(tables.workspaces, { workspace: ids.workspace("p0") }, { name: "zz", sort: "zz" }),
				);
				// The views whose rows' place keys hold the renamed name are built again.
				assert.ok(
					defined(views.get("above")).counts.evaluated > defined(evaluated.get("above")),
					"the view above is built again",
				);
				assert.deepEqual(
					defined(views.get("above")).rows.map(keyOfRef),
					["s3", "s0"],
					"ordered by the new place name",
				);
				assert.ok(
					defined(views.get("at")).counts.evaluated > defined(evaluated.get("at")),
					"the view below is built again",
				);
				// One in a subtree the rename doesn't reach is neither told nor evaluated anything.
				assert.equal(told.get("elsewhere"), 0, "the view in another subtree is told nothing");
				assert.equal(defined(views.get("elsewhere")).counts.evaluated, evaluated.get("elsewhere"));
			}),

			it("a World closed leaves no feed of its views on caches that outlive it: its views and itself collected", async (t) => {
				const { fresh } = await setUp(t);
				const worlds: WeakRef<object>[] = [];
				const round = () => {
					const other = fresh();
					other.views.open("one", relevant(ids.person("ada"), ids.workspace("p1")));
					worlds.push(new WeakRef(other));
					other.close();
				};
				for (let i = 0; i < 8; i++) {
					round();
				}
				assert.ok(await collected(worlds), "a closed World is still held by the caches' feeds");
			}),
		]);
	}),

	describe("a move's reach (Astra, ERNDL-1343 round 1)", async () => {
		await it("reaches a session-only view above once, reading none of the moved session's links", async (t) => {
			const { world, write, put } = await setUp(t);
			await write((tx) => {
				put.line(tx, ids.workspace("s"), ids.workspace("p0"), { kind: Session.name });
				for (let i = 0; i < 32; i++) {
					put.board(tx, ids.thing(`b${i}`), ids.workspace("s"));
				}
			});
			const v = world.views.open("sessionsOnly", defined(specs().get("newest-owner")));
			const selects = t.mock.method(v, "selects");
			await write((tx) => put.move(tx, ids.workspace("s"), ids.workspace("p1")));
			assert.ok(v.rows.some((ref) => keyOfRef(ref) === "s"));
			assert.equal(
				selects.mock.calls.filter(({ arguments: args }) => args[0] === "thing").length,
				0,
				"a sessions-only view reads no boards",
			);
		});
	}),
]);
