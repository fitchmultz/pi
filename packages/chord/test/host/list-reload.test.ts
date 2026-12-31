// List windows across reloads, rebinding, and host-data changes.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { int, listOf, local, method, obj, queries, str } from "../../src/contracts/index.ts";
import { createHost, defineFacet } from "../../src/host/index.ts";
import { defineColumns } from "../../src/store/column-set.ts";
import { eq, exists } from "../../src/store/expression.ts";
import { host as hostColumn } from "../../src/store/host-column.ts";
import { query } from "../../src/store/query.ts";
import { Read } from "../../src/store/read.ts";
import type { KeyedChange } from "../../src/store/skip.ts";
import type { StagedWrite } from "../../src/store/step.ts";
import { defineTable } from "../../src/store/table.ts";
import {
	changesOf,
	deferred,
	delivered,
	expectCollected,
	flushed,
	following,
	memoryStore,
	must,
	patchMethod,
	Session,
} from "../support.ts";
import {
	hosted,
	ids,
	nextCommitQueued,
	type Probe,
	type StoreProbe,
	screenPlugin,
	storePlugin,
} from "./fixtures/list.ts";

describe("arguments that follow a value", () => {
	// Round 3 (Astra 3): a switch's first load was dropped for a commit's run waiting for adoption; the commit was
	// refused, and the list stayed on the old arguments.
	it("switch to the new rows when a commit beside the first load is refused", async () => {
		const { rows, screen, store, close } = await hosted(2, 6);
		await rows.write([{ put: { id: 99, group: "b", touched: 9 } }], context);
		const loading = deferred();
		const load = deferred();
		let first = true;
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					const run = await fetch.apply(this, args);
					if (!first || this.what.kind !== "window" || args[2].kind === "step") {
						return run;
					}
					first = false;
					loading.resolve();
					await load.promise;
					return run;
				},
		);
		const commit = store.commit.bind(store);
		const staged = deferred();
		const refuse = deferred();
		const refused: StagedWrite = {
			order: "write",
			apply: async () => {
				staged.resolve();
				await refuse.promise;
				throw new Error("CHECK constraint failed: refused beside the first load");
			},
		};
		try {
			await screen.show("b", context);
			await loading.promise;
			store.commit = (writes, fence, ctx) => {
				store.commit = commit;
				return commit([...writes, refused], fence, ctx);
			};
			const touched = rows.touch({ id: 99, at: 10 }, context).then(
				() => undefined,
				(error: unknown) => error,
			);
			await flushed();
			load.resolve();
			await staged.promise;
			await flushed();
			refuse.resolve();
			expect(await touched).toBeInstanceOf(Error);
			await flushed();
			expect(ids(screen.list.value)).toEqual([99]);
		} finally {
			load.resolve();
			refuse.resolve();
			store.commit = commit;
			await close();
		}
	});

	it('switch in one frame to a first page of the other rows (decision "A list is its query\'s rows through one end")', async () => {
		const { rows, screen, close } = await hosted(2, 5);
		await rows.write(
			[6, 7, 8].map((id) => ({ put: { id, group: "b", touched: id } })),
			context,
		);
		await screen.more(context);
		const watch = await screen.list.watch(context);
		const calls = changesOf(watch);
		await screen.show("b", context);
		await flushed();
		await delivered();
		// Other arguments: a first page, whatever the list had loaded of the old ones.
		expect(calls).toHaveLength(1);
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[8, 7], true]);
		await watch.stop();
		await close();
	});
});

describe("reload", () => {
	it("of the list's plugin keeps the end: the rows it had, one value, no first-page collapse", async () => {
		const probe: Probe = { factories: 0 };
		const { rows, screen, host, plugins, close } = await hosted(3, 10, probe);
		await screen.more(context);
		await screen.more(context);
		expect(ids(screen.list.value)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2]);
		await host.reload([plugins.store, screenPlugin(3, probe)], context);
		await flushed();
		// The first activation, staging's recording run, and the successor.
		expect(probe.factories).toBe(3);
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[10, 9, 8, 7, 6, 5, 4, 3, 2], true]);
		// A write into a reopened range is one update.
		await rows.touch({ id: 5, at: 500 }, context);
		expect(ids(screen.list.value)).toEqual([5, 10, 9, 8, 7, 6, 4, 3, 2]);
		await close();
	});

	it("of the store's plugin does not restart the list: the same rows send nothing, a new order starts again", async () => {
		const probe: Probe = { factories: 0 };
		const { screen, host, plugins, close } = await hosted(3, 10, probe);
		await screen.more(context);
		const watch = await screen.list.watch(context);
		const calls = changesOf(watch);
		await host.reload([storePlugin(), plugins.screen], context);
		await flushed();
		await delivered();
		expect(probe.factories).toBe(1);
		expect(calls).toHaveLength(0);
		expect(ids(screen.list.value)).toEqual([10, 9, 8, 7, 6, 5]);
		// The new builder orders the other way: the bookmarks are of another order, the list starts again.
		await host.reload([storePlugin("asc"), plugins.screen], context);
		await flushed();
		await delivered();
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[1, 2, 3], true]);
		await watch.stop();
		await close();
	});

	it("a more called while the store's successor opens waits for it: nothing is read through the retired query, and nothing of it stays", async () => {
		// Code review round 2 (Astra B2, Sol B1), through the public reload: the successor waits in its native's open,
		// after the old attempt's reads retired. `more` used the old tiling: its closed query registered a read of the
		// old code's statement, which stayed in the store's index after the screen was released.
		const old: StoreProbe = { queries: [] };
		const { screen, host, store, plugins, close } = await hosted(2, 4, undefined, old);
		expect(ids(screen.list.value)).toEqual([4, 3]);
		const [opening, opened] = [deferred(), deferred()];
		const next = storePlugin("desc", {
			declare: (self) => {
				self.open(
					async () => {
						opening.resolve();
						await opened.promise;
						return null;
					},
					() => {},
				);
			},
		});
		const reloaded = host.reload([next, plugins.screen], context);
		await opening.promise;
		const registered = (): number => store.reads.on("app.rows:rows")?.size ?? 0;
		expect(registered(), "the old provider's reads retired").toBe(0);
		let completed = false;
		const more = screen.more(context).then(() => {
			completed = true;
			return null;
		});
		await delivered();
		expect({ completed, registered: registered() }).toEqual({ completed: false, registered: 0 });
		opened.resolve();
		await reloaded;
		await more;
		await flushed();
		// Loaded behind the successor's pages, with its statement.
		expect([ids(screen.list.value), screen.list.value.moreAfter]).toEqual([[4, 3, 2, 1], false]);
		expect(registered()).toBeGreaterThan(0);
		// Nothing keeps the old code's query while the screen still shows the list.
		await expectCollected(must(old.queries)[0]);
		screen.release();
		await flushed();
		expect(registered()).toBe(0);
		await close();
	});
});

describe("restart", () => {
	// Round 5 (Astra 1): one declaration exposed by two members took the name of the last one checked; when the
	// provider stopped sharing it, the unchanged member's query lost its end, and the other member's took it.
	it("keeps an unchanged member's end when another member stops sharing its declaration", async () => {
		const { screen, host, plugins, close } = await hosted(2, 8, undefined, { aliased: true });
		await screen.more(context);
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		await host.reload([storePlugin(), plugins.screen], context);
		await flushed();
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		await close();
	});

	it("into the other member of a shared declaration that the provider splits, opens a first page", async () => {
		const { rows, screen, host, close } = await hosted(2, 2, undefined, { aliased: true });
		expect(screen.list.value.moreAfter).toBe(false);
		await rows.write(
			Array.from({ length: 100 }, (_, at) => ({ put: { id: 10 + at, group: "b", touched: 10 + at } })),
			context,
		);
		await host.reload([storePlugin(), screenPlugin(2, undefined, "other.ofGroup")], context);
		await flushed();
		expect([screen.list.value.rows.length, screen.list.value.moreAfter]).toEqual([2, true]);
		await close();
	});

	// Round 5 (Astra 1): member `rows` with query "of.Group" and member "rows.of" with query "Group" joined to one name.
	it("into a member and query whose names join to the same text opens a first page", async () => {
		const { rows, screen, host, plugins, close } = await hosted(2, 2, undefined, undefined, "rows/of.Group");
		expect(screen.list.value.moreAfter).toBe(false);
		await rows.write(
			Array.from({ length: 100 }, (_, at) => ({ put: { id: 10 + at, group: "b", touched: 10 + at } })),
			context,
		);
		await host.reload([plugins.store, screenPlugin(2, undefined, "rows.of/Group")], context);
		await flushed();
		expect([screen.list.value.rows.length, screen.list.value.moreAfter]).toEqual([2, true]);
		await close();
	});
	// Round 4 (Astra 1): a named query's identity was the number of its `self.queries` call; a provider that declared
	// its members in another order gave the same query another identity (and another query its identity).
	it("of a provider that declares its queries members in another order keeps the end of the same query", async () => {
		const { screen, host, plugins, close } = await hosted(2, 8);
		await screen.more(context);
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		await host.reload([storePlugin(undefined, { swapped: true }), plugins.screen], context);
		await flushed();
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		await close();
	});

	it("into another member's query, the provider declaring its members in another order, opens a first page", async () => {
		const { rows, screen, host, close } = await hosted(2, 2);
		expect(screen.list.value.moreAfter).toBe(false);
		await rows.write(
			Array.from({ length: 100 }, (_, at) => ({ put: { id: 10 + at, group: "b", touched: 10 + at } })),
			context,
		);
		await host.reload(
			[storePlugin(undefined, { swapped: true }), screenPlugin(2, undefined, "other.ofGroup")],
			context,
		);
		await flushed();
		expect([screen.list.value.rows.length, screen.list.value.moreAfter]).toEqual([2, true]);
		await close();
	});

	// Round 3 (Astra 5): two members' queries of one name, table and order shared an identity (owner and name).
	it("into another member's query of the same name opens a first page", async () => {
		const { rows, screen, host, plugins, close } = await hosted(2, 2);
		expect(screen.list.value.moreAfter).toBe(false);
		await rows.write(
			Array.from({ length: 100 }, (_, at) => ({ put: { id: 10 + at, group: "b", touched: 10 + at } })),
			context,
		);
		await host.reload([plugins.store, screenPlugin(2, undefined, "other.ofGroup")], context);
		await flushed();
		expect([screen.list.value.rows.length, screen.list.value.moreAfter]).toEqual([2, true]);
		await close();
	});

	// Round 3 (Astra, restore.ts): the first run of a window opened from a kept end fails; the next one restores it.
	it("whose first run through the kept end fails restores the end with the next run", async () => {
		const { rows, screen, host, plugins, close } = await hosted(2, 8);
		await screen.more(context);
		expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		const failed = deferred();
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					if (this.what.kind !== "window" || this.what.from.kind !== "end") {
						return fetch.apply(this, args);
					}
					Read.prototype.fetch = fetch;
					failed.resolve();
					return { kind: "failed", error: new Error("the restoring statement") };
				},
		);
		try {
			const reloaded = host.reload([plugins.store, screenPlugin(2)], context);
			await failed.promise;
			await flushed();
			await rows.touch({ id: 8, at: 9 }, context);
			await reloaded;
			await flushed();
			expect(ids(screen.list.value)).toEqual([8, 7, 6, 5]);
		} finally {
			await close();
		}
	});

	// Round 3 (Astra 1): a provider's retirement closed the window's query without aborting its load, whose late
	// failure stopped the store.
	it("of the provider aborts the window's load running then: its late failure is no failure of the store", async () => {
		const { screen, host, plugins, store, close } = await hosted(2, 6);
		const began = deferred();
		const release = deferred();
		const retire = store.reads.retire.bind(store.reads);
		let gated = false;
		let signal: AbortSignal | undefined;
		let atRetire: boolean | undefined;
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					const run = await fetch.apply(this, args);
					if (gated || this.what.kind !== "window") {
						return run;
					}
					gated = true;
					signal = args[1].abortSignal;
					began.resolve();
					await release.promise;
					throw new Error("a late failure of the retired provider's statement");
				},
		);
		store.reads.retire = (owner) => {
			retire(owner);
			if (atRetire !== undefined) {
				return;
			}
			atRetire = signal?.aborted;
			release.resolve();
		};
		try {
			await screen.show("b", context);
			await began.promise;
			await host.reload([storePlugin(), plugins.screen], context).catch((error: unknown) => error);
			await flushed();
			expect(atRetire).toBe(true);
			expect(() => store.assertUsable()).not.toThrow();
		} finally {
			release.resolve();
			store.reads.retire = retire;
			await close();
		}
	});
	// Round 2 (Astra 5): a successor reading another named query of the same table, order and arguments got the
	// depth of the old one (every row) instead of a first page.
	it("into another named query opens a first page", async () => {
		const { rows, screen, host, plugins, close } = await hosted(2, 2);
		expect(screen.list.value.moreAfter).toBe(false);
		await rows.write(
			Array.from({ length: 100 }, (_, at) => ({ put: { id: 10 + at, group: "b", touched: 10 + at } })),
			context,
		);
		await host.reload([plugins.store, screenPlugin(2, undefined, "ofOther")], context);
		await flushed();
		expect([screen.list.value.rows.length, screen.list.value.moreAfter]).toEqual([2, true]);
		await close();
	});
});

// Round 10 (Astra): a binding change or a ready table registers the displayed window's read anew while another target
// is pending (its join's table held): the old window keeps making the list's value, and its new registration must keep
// the queued load's place (the window carry), or the next commit's run takes the page early. D88 concerns the new window
// only; this is the old, still displayed one.
describe("a displayed window registered anew while another target waits", () => {
	const SetA = defineColumns("survivor.a", { columns: { id: int() }, key: ["id"] });
	const SetB = defineColumns("survivor.b", { columns: { id: int() }, key: ["id"] });
	const TableA = defineTable("survivor-a", { version: 1, columns: { id: int() }, key: ["id"], exposes: SetA });
	const TableB = defineTable("survivor-b", { version: 1, columns: { id: int() }, key: ["id"], exposes: SetB });
	const Data = defineTable("survivor-data", {
		version: 1,
		columns: { id: int(), title: str(), touched: int() },
		key: ["id"],
	});
	const Entry = obj({ id: int(), title: str() });
	const Owner = local("survivor.owner", {
		version: 1,
		params: {},
		members: {
			rows: queries(Entry, { of: obj({ team: str() }) }),
			seed: method(int()),
			rename: method(obj({ id: int(), title: str() })),
		},
	});
	const View = local("survivor.view", {
		version: 1,
		params: { view: str() },
		members: { list: listOf(Entry), more: method(), show: method(str()) },
	});
	const facet = defineFacet((h) => {
		h.serve(Owner, (_, self) => {
			const data = self.table(Data);
			const [a, b] = [self.table(TableA), self.table(TableB)];
			return {
				rows: self.queries(
					data,
					{ map: (row) => ({ id: row.id, title: row.title }) },
					{
						// Team "t" joins table A's set, team "u" table B's.
						of: ({ team }: { team: string }) =>
							query(Data)
								.where((r) => exists(team === "t" ? SetA : SetB, { id: r.id }))
								.orderBy((r) => r.touched, "desc"),
					},
				),
				seed: async (count, ctx) => {
					await self.tx(async (tx) => {
						for (let id = 1; id <= count; id++) {
							tx.put(data, { id, title: "old", touched: id });
							tx.put(a, { id });
							tx.put(b, { id });
						}
					}, ctx);
					return null;
				},
				rename: async ({ id, title }, ctx) => {
					await self.tx(async (tx) => tx.update(data, { id }, { title }), ctx);
					return null;
				},
			};
		});
		h.serve(View, (_, self) => {
			const team = self.writable("t");
			const args = self.derive([team], ([name]) => ({ team: name }));
			const list = self.list("rows", [[self.get(Owner, {}).rows.of, args]], { first: 2 });
			return {
				list: list.value,
				more: (ctx) => list.more(ctx),
				show: async (name) => {
					team.set(name);
					return null;
				},
			};
		});
	});

	it("keeps the queued page out of a commit's run of its new registration", async () => {
		const store = await memoryStore();
		const host = createHost({ store, onError: () => {} });
		await host.load([{ name: "@test/survivor", facet }], context);
		const owner = await host.get(Owner, {}, context);
		await owner.seed(8, context);
		const view = await following(await host.get(View, { view: "v" }, context), "list");
		const shown = () => view.list.value.rows.map((row) => `${row.id}/${row.title}`);
		expect(shown()).toEqual(["8/old", "7/old"]);
		const [a, b] = [must(store.reads.get(SetA.name)).table, must(store.reads.get(SetB.name)).table];
		const first = store.export(context);
		const second = store.export(context);
		try {
			await first.next();
			// C: a rename of a shown row; then a barrier export; then a `more`, its load queued behind the barrier.
			const queued = nextCommitQueued(store);
			const renamed = owner.rename({ id: 8, title: "renamed" }, context);
			await queued;
			const barrier = second.next();
			await flushed();
			const more = view.more(context);
			await flushed();
			// Team "u"'s window waits: its join's table is held (a migration). Team "t"'s window stays displayed.
			store.reads.hold(b);
			await view.show("u", context);
			await flushed();
			expect(shown()).toEqual(["8/old", "7/old"]);
			// Table A ready again: the displayed window's read is registered anew (its rebound leaves it: "u" is pending).
			store.reads.hold(a);
			store.reads.ready(a);
			await first.return?.(undefined);
			await barrier;
			await renamed;
			// C ran on the new registration: the rename shows, the page waits behind the barrier for its load.
			expect(shown()).toEqual(["8/renamed", "7/old"]);
			await second.return?.(undefined);
			store.reads.ready(b);
			await more;
		} finally {
			store.reads.ready(a);
			store.reads.ready(b);
			await first.return?.(undefined);
			await second.return?.(undefined);
			await host.close(context);
			await store.close(context);
		}
	});
});

describe("host data", () => {
	const Labels = defineTable("labels", {
		version: 1,
		columns: { session: hostColumn(Session), label: str() },
		key: ["session", "label"],
	});
	const LabelStore = local("app.labels", {
		version: 1,
		params: {},
		members: { labels: queries(str(), { of: obj({ id: str() }) }), add: method(str()) },
	});
	const LabelView = local("app.label-view", {
		version: 1,
		params: { view: str() },
		members: { list: listOf(str()), show: method(str()) },
	});

	/** A host whose sessions have labels, and a screen listing one session's (`show` switches it). */
	async function labelled() {
		const store = await memoryStore();
		const h = createHost({ store, onError: () => {} });
		const facet = defineFacet((f) => {
			f.serve(LabelStore, (_, self) => {
				const table = self.table(Labels);
				return {
					labels: self.queries(
						table,
						{ map: (row) => row.label },
						{ of: ({ id }: { id: string }) => query(Labels).where((r) => eq(r.session, Session({ id }))) },
					),
					add: async (id, ctx) => {
						await self.tx(async (tx) => tx.put(table, { session: Session({ id }), label: "one" }), ctx);
						return null;
					},
				};
			});
			f.serve(LabelView, (_, self) => {
				const shown = self.writable("s0");
				const args = self.derive([shown], ([id]) => ({ id }));
				const list = self.list("labels", [[self.get(LabelStore, {}).labels.of, args]], { first: 2 });
				return {
					list: list.value,
					show: async (id) => {
						shown.set(id);
						return null;
					},
				};
			});
		});
		await h.load([{ name: "@test/labels", facet }], context);
		const labels = await h.get(LabelStore, {}, context);
		await labels.add("s1", context);
		const view = await following(await h.get(LabelView, { view: "v" }, context), "list");
		const close = async () => {
			await h.close(context);
			await store.close(context);
		};
		return { store, h, view, close };
	}

	// Round 7 (Astra M2): the delete chose its reads when it was queued; a list switched to the session while the delete
	// waited behind an export opened its first page outside the queue and kept the deleted row.
	it("a host data delete queued behind an export also runs a list that switched to its rows meanwhile", async () => {
		const { store, h, view, close } = await labelled();
		const parts = store.export(context);
		const commit = store.commit.bind(store);
		const queued = deferred();
		try {
			await parts.next();
			store.commit = (...args) => {
				store.commit = commit;
				const committed = commit(...args);
				queued.resolve();
				return committed;
			};
			const deletion = h.deleteHostData(Session({ id: "s1" }), context);
			await queued.promise;
			await view.show("s1", context);
			await flushed();
			expect(view.list.value.rows).toEqual(["one"]);
			await parts.return?.(undefined);
			expect(await deletion).toMatchObject({ rows: 1 });
			await flushed();
			expect(view.list.value.rows).toEqual([]);
		} finally {
			store.commit = commit;
			await parts.return?.(undefined);
			await close();
		}
	});

	// Round 8 (Astra M3): a refused import left its whole run of the list as the window's tentative run: the rows it
	// imported stayed filed under the list (a candidate of every write of them) and retained, until another run.
	it("a refused host data import lets go of its runs: the rows it would have imported are not filed under the list", async () => {
		const { store, h, view, close } = await labelled();
		try {
			const archive = [];
			for await (const part of h.exportHostData(Session({ id: "s1" }), context)) {
				archive.push(part);
			}
			const [read] = [...must(store.reads.on("app.labels:labels"))];
			const into = Session({ id: "s0" });
			const seq = store.lastSeq;
			// The commit's last statement fails after its writes and reads ran: the transaction rolls back, the store goes on.
			await store.maintain((db) =>
				db.exec(
					"CREATE TEMP TRIGGER refuse BEFORE UPDATE OF last_seq ON chord_meta BEGIN SELECT RAISE(ABORT, 'refused'); END",
				),
			);
			await expect(h.importHostData(archive, context, { address: into })).rejects.toThrow(/refused/);
			await store.maintain((db) => db.exec("DROP TRIGGER refuse"));
			expect([store.lastSeq, view.list.value.rows]).toEqual([seq, []]);
			const table = "app.labels:labels";
			const change: KeyedChange = {
				table,
				kind: "delete" as const,
				key: { session: into.key, label: "one" },
				assigned: undefined,
			};
			await store.commit(
				[
					{
						order: "write",
						apply: async (step) => {
							const candidates = await store.reads.candidates([table], [change], step);
							expect(candidates.has(read)).toBe(false);
							return [];
						},
					},
				],
				{ admit: () => true, adopt: () => {} },
				context,
			);
			expect(read.kept()?.map((keys) => Array.from(keys.keys()))).toEqual([[]]);
		} finally {
			await close();
		}
	});
});
