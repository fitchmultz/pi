// Demand and the lifetime of reads behind followed members, including reloads.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { arr, int, local, method, obj, queries, str, whileFollowed } from "../../src/contracts/index.ts";
import { ChordError } from "../../src/data/index.ts";
import { createHost, defineFacet } from "../../src/host/index.ts";
import { OwnQuery } from "../../src/host/named-query.ts";
import { Reader } from "../../src/host/query-reader.ts";
import { query } from "../../src/store/query.ts";
import { Read } from "../../src/store/read.ts";
import { defineTable } from "../../src/store/table.ts";
import {
	deferred,
	flushed,
	memoryStore,
	metered,
	must,
	patchMethod,
	type TestPrincipal,
	transported,
} from "../support.ts";
import {
	Board as FollowedBoard,
	Store as FollowedStore,
	followedWorld,
	serveFollowed,
	upstreamFailure,
} from "./fixtures/followed.ts";

describe("what an attempt follows (ERNDL-1242)", () => {
	/** Lets the queued pause checks run. */
	const settled = () =>
		new Promise<void>((resolve) => {
			setTimeout(resolve, 0);
		});
	const notesReads = (world: Awaited<ReturnType<typeof followedWorld>>) =>
		world.store.reads.on("followed.store:notes")?.size ?? 0;

	it("builds a grantable followed member only for a caller granted it, whose reads open only once it is followed", async () => {
		const world = await followedWorld();
		const reader = await world.client("reader");
		const writer = await world.client("writer");
		const read = await reader.host.get(FollowedBoard, { board: "b" }, context);
		expect([read.mine, world.probe.mine]).toEqual([undefined, 0]);
		const written = await writer.host.get(FollowedBoard, { board: "b" }, context);
		await transported();
		// Built for the writer (granted), its list declared and not read: a write-only caller opens no read.
		expect([world.probe.mine, notesReads(world)]).toEqual([1, 0]);
		await written.add(1, context);
		const mine = await must(written.mine).watch(context);
		expect(mine.value.rows.map(({ id }) => id)).toEqual([1]);
		expect(notesReads(world)).toBeGreaterThan(0);
		await world.close();
	});

	it("has the same members and grants watched or not, and a call on an unwatched reference works", async () => {
		const world = await followedWorld();
		const writer = await world.client("writer");
		const board = await writer.host.get(FollowedBoard, { board: "b" }, context);
		const before = [...board.granted];
		expect(await board.add(1, context)).toBeNull();
		const watch = await board.list.watch(context);
		expect([...board.granted]).toEqual(before);
		expect(watch.value.rows.map(({ id }) => id)).toEqual([1]);
		await watch.stop();
		await transported();
		expect([...board.granted]).toEqual(before);
		expect(await board.add(2, context)).toBeNull();
		await world.close();
	});

	it("keeps a reader only a method reads (through a derive's value) running for the object's life", async () => {
		const Counter = local("app.counter", { version: 1, params: {}, members: { total: method(undefined, int()) } });
		const world = await followedWorld();
		await world.server.reload(
			[
				{ name: "@test/followed", facet: defineFacet((h) => serveFollowed(h, world.probe)) },
				{
					name: "@test/counter",
					facet: defineFacet((h) =>
						h.serve(Counter, (_params, self) => {
							const notes = self.liveQuery(self.get(FollowedStore, {}).notes.of, { board: "b" }, { first: 10 });
							const total = self.derive([notes], ([{ rows }]) => rows.length);
							return { total: async () => total.value };
						}),
					),
				},
			],
			context,
		);
		await (await world.server.get(FollowedStore, {}, context)).add({ board: "b", id: 1, author: "x" }, context);
		const counter = await world.server.get(Counter, {}, context);
		await settled();
		expect(await counter.total(context)).toBe(1);
		await world.close();
	});

	it("follows nothing for an object without followed members: its readers read for its life, never armed", async () => {
		const Plain = local("app.plain", { version: 1, params: {}, members: { count: int() } });
		const world = await followedWorld();
		const sources: { notes?: object; count?: object } = {};
		await world.server.reload(
			[
				{ name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)) },
				{
					name: "@test/plain",
					facet: defineFacet<TestPrincipal>((h) =>
						h.serve(Plain, (_params, self) => {
							const notes = self.liveQuery(self.get(FollowedStore, {}).notes.of, { board: "b" }, { first: 10 });
							sources.notes = notes;
							const count = self.derive([notes], ([{ rows }]) => rows.length);
							sources.count = count;
							return { count };
						}),
					),
				},
			],
			context,
		);
		const plain = await world.server.get(Plain, {}, context);
		await settled();
		// The object follows neither its plain member nor the reader behind it: no demand bookkeeping at all.
		expect([Reflect.get(must(sources.count), "followers"), Reflect.get(must(sources.notes), "followers")]).toEqual([
			0, 0,
		]);
		await (await world.server.get(FollowedStore, {}, context)).add({ board: "b", id: 1, author: "x" }, context);
		expect(plain.count.value).toBe(1);
		await world.close();
	});

	it("pauses its own self.query that only followed members read: no load at activation, read when followed", async () => {
		const Items = defineTable("own_items", { version: 1, columns: { id: int() }, key: ["id"] });
		const Own = local("app.own", {
			version: 1,
			params: {},
			members: { rows: whileFollowed(arr(obj({ id: int() }))), add: method(int()) },
		});
		const store = await memoryStore();
		const meter = await metered();
		const host = createHost({ store, telemetry: meter.telemetry, onError: () => {} });
		await host.load(
			[
				{
					name: "@test/own",
					facet: defineFacet((h) =>
						h.serve(Own, (_params, self) => {
							const items = self.table(Items);
							return {
								rows: self.query(items, query(Items), 10),
								add: async (id, ctx) => {
									await self.tx(async (tx) => tx.put(items, { id }), ctx);
									return null;
								},
							};
						}),
					),
				},
			],
			context,
		);
		const own = await host.get(Own, {}, context);
		const reads = () => store.reads.on("app.own:own_items")?.size ?? 0;
		await settled();
		// Not loaded at activation: no run at all, and no read in the store's index.
		expect([meter.counts()["chord.query.runs"] ?? 0, reads()]).toEqual([0, 0]);
		await own.add(1, context);
		const watch = await own.rows.watch(context);
		expect([watch.value, reads()]).toEqual([[{ id: 1 }], 1]);
		await own.add(2, context);
		await flushed();
		expect(own.rows.value).toEqual([{ id: 1 }, { id: 2 }]);
		await watch.stop();
		await settled();
		expect(reads()).toBe(0);
		expect(() => own.rows.value).toThrow("a followed member has a value only while something follows it");
		await host.close(context);
		await store.close(context);
	});
});

describe("what a restarted attempt follows (ERNDL-1242)", () => {
	it.each([
		["its own self.query", "own"],
		["a named query", "named"],
		["a count whose arguments read another count", "chain"],
	] as const)(
		"lets a restart's activation go once its last follower left, its read behind %s",
		async (_case, kind) => {
			const Counter = local("app.screen", {
				version: 1,
				params: {},
				members: { n: whileFollowed(int()), which: method(undefined, str()) },
			});
			const Items = defineTable("screen_items", { version: 1, columns: { id: int() }, key: ["id"] });
			const world = await followedWorld();
			const provider = {
				name: "@test/followed",
				facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)),
			};
			const screen = (board: string) => ({
				name: "@test/screen",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Counter, (_params, self) => {
						if (kind === "own") {
							const rows = self.query(self.table(Items), query(Items), 10);
							return { n: self.derive([rows], ([found]) => found.length), which: async () => board };
						}
						const notes = self.get(FollowedStore, {}).notes;
						if (kind === "named") {
							return { n: self.count(notes.of, { board }), which: async () => board };
						}
						const inner = self.count(notes.of, { board });
						const args = self.derive([inner], ([size]) => ({ board: `${board}${size}` }));
						return { n: self.count(notes.of, args), which: async () => board };
					}),
				),
			});
			await world.server.reload([provider, screen("a")], context);
			await world.server.get(FollowedStore, {}, context);
			const counter = await world.server.get(Counter, {}, context);
			const watch = await counter.n.watch(context);
			expect(watch.value).toBe(0);
			// The successor's first read is held in flight while its holder follows the count.
			const hold = holdFetches();
			try {
				const reload = world.server.reload([provider, screen("b")], context);
				await hold.entered;
				let which = "waiting";
				const call = counter.which(context).then((value) => {
					which = value;
					return value;
				});
				await flushed();
				expect(which).toBe("waiting");
				await watch.stop();
				await expect(call).resolves.toBe("b");
				await expect(counter.which(context)).resolves.toBe("b");
				hold.release();
				await reload;
			} finally {
				hold.release();
				await world.close();
			}
		},
	);

	/**
	 * A pair of followed counts `a` and `b`, both watched, that `restart` restarts (each reader reads board `<name><revision>`):
	 * the boards its readers' builders are asked for, in order.
	 */
	const watchedPair = async () => {
		const Pair = local("app.pair", {
			version: 1,
			params: {},
			members: { a: whileFollowed(int()), b: whileFollowed(int()), revision: method(undefined, str()) },
		});
		const world = await followedWorld();
		const provider = {
			name: "@test/followed",
			facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)),
		};
		const pair = (revision: string) => ({
			name: "@test/pair",
			facet: defineFacet<TestPrincipal>((h) =>
				h.serve(Pair, (_params, self) => {
					const notes = self.get(FollowedStore, {}).notes.of;
					return {
						a: self.count(notes, { board: `a${revision}` }),
						b: self.count(notes, { board: `b${revision}` }),
						revision: async () => revision,
					};
				}),
			),
		});
		await world.server.reload([provider, pair("1")], context);
		await world.server.get(FollowedStore, {}, context);
		const ref = await world.server.get(Pair, {}, context);
		const a = await ref.a.watch(context);
		const b = await ref.b.watch(context);
		const asked: string[] = [];
		patchMethod(
			OwnQuery.prototype,
			"target",
			(target) =>
				function (this: OwnQuery, args, ctx) {
					if (typeof args !== "object" || args === null || !("board" in args) || typeof args.board !== "string") {
						throw new Error("expected a board argument");
					}
					asked.push(args.board);
					return target.call(this, args, ctx);
				},
		);
		return {
			ref,
			a,
			b,
			asked,
			restart: () => world.server.reload([provider, pair("2")], context),
			close: () => world.close(),
		};
	};

	/** Holds store reads after fetch until the test releases them. */
	function holdFetches() {
		const entered = deferred();
		const held = deferred();
		patchMethod(
			Read.prototype,
			"fetch",
			(fetch) =>
				async function (this: Read, ...args) {
					const result = await fetch.apply(this, args);
					entered.resolve();
					await held.promise;
					return result;
				},
		);
		return { entered: entered.promise, release: held.resolve };
	}

	it("lets a restart's reader step open no reader its holders let go of meanwhile: a superseded check stops", async () => {
		const pair = await watchedPair();
		const hold = holdFetches();
		try {
			const reload = pair.restart();
			await hold.entered;
			expect(pair.asked).toEqual(["a2"]);
			// Its holder lets go of b while a's read is held: the check that waits on a must not go on to b.
			await pair.b.stop();
			await flushed();
			hold.release();
			await reload;
			await flushed();
			expect(await pair.ref.revision(context)).toBe("2");
			expect(pair.asked).toEqual(["a2"]);
			await pair.a.stop();
		} finally {
			hold.release();
			await pair.close();
		}
	});

	it.each(Array.from({ length: 12 }, (_, k) => k))(
		"lets a restart's reader step open no reader its holders let go of meanwhile, whatever the microtask of the drop: %i after the read's release",
		async (k) => {
			// Opus, review round 4: the check was given up on only when the drop reached its await, a few microtasks after
			// it; a read resolving in between opened b after its holder let go of it.
			const pair = await watchedPair();
			const hold = holdFetches();
			try {
				const reload = pair.restart();
				await hold.entered;
				expect(pair.asked).toEqual(["a2"]);
				hold.release();
				for (let at = 0; at < k; at++) {
					await Promise.resolve();
				}
				pair.asked.push("drop");
				await pair.b.stop();
				await reload;
				await flushed();
				expect(await pair.ref.revision(context)).toBe("2");
				// b may open before its holder let go of it, never after.
				const opened = pair.asked.indexOf("b2");
				expect(opened === -1 || opened < pair.asked.indexOf("drop"), JSON.stringify(pair.asked)).toBe(true);
				await pair.a.stop();
			} finally {
				hold.release();
				await pair.close();
			}
		},
	);

	it("lets a restart's reader step open no reader its holders let go of in the turn the open before it returns", async () => {
		// Astra, review round 4: a's open returns in the turn b's holder lets go of b.
		const pair = await watchedPair();
		const entered = deferred();
		const held = deferred();
		let first = true;
		patchMethod(
			Reader.prototype,
			"open",
			(open) =>
				async function (this: Reader, ...args) {
					const holds = first;
					first = false;
					const opened = await open.apply(this, args);
					if (holds) {
						entered.resolve();
						await held.promise;
					}
					return opened;
				},
		);
		try {
			const reload = pair.restart();
			await entered.promise;
			expect(pair.asked).toEqual(["a2"]);
			const stopped = pair.b.stop();
			held.resolve();
			await stopped;
			await reload;
			await flushed();
			expect(await pair.ref.revision(context)).toBe("2");
			expect(pair.asked).toEqual(["a2"]);
			await pair.a.stop();
		} finally {
			held.resolve();
			await pair.close();
		}
	});

	it.each([
		["a plain error", "error"],
		["Chord's own not_ready", "not_ready"],
	] as const)(
		"breaks a restart whose still-followed reader's live provider builder throws %s",
		async (_case, thrown) => {
			const Rows = defineTable("restart_rows", { version: 1, columns: { id: int() }, key: ["id"] });
			const Provider = local("app.provider", {
				version: 1,
				params: {},
				members: { rows: queries(obj({ id: int() }), { all: obj({}) }) },
			});
			const Counter = local("app.counted", {
				version: 1,
				params: {},
				members: { n: whileFollowed(int()), revision: method(undefined, str()) },
			});
			const world = await followedWorld();
			const probe = { failing: false };
			const provider = {
				name: "@test/provider",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Provider, (_params, self) => ({
						rows: self.queries(
							self.table(Rows),
							{ map: (row) => ({ id: row.id }), reads: ["id"] },
							{
								all: (_args: Record<string, never>) => {
									if (!probe.failing) {
										return query(Rows);
									}
									if (thrown === "error") {
										throw new Error("the builder failed");
									}
									throw new ChordError({ code: "not_ready", message: "the builder failed" });
								},
							},
						),
					})),
				),
			};
			const counter = (revision: string) => ({
				name: "@test/counter",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Counter, (_params, self) => ({
						n: self.count(self.get(Provider, {}).rows.all, {}),
						revision: async () => revision,
					})),
				),
			});
			await world.server.reload([provider, counter("a")], context);
			await world.server.get(Provider, {}, context);
			const ref = await world.server.get(Counter, {}, context);
			expect((await ref.n.watch(context)).value).toBe(0);
			probe.failing = true;
			// The provider is unchanged and live: its builder's throw is the reader's own code, by where it happened.
			await world.server.reload([provider, counter("b")], context);
			await flushed();
			expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" } });
			await world.close();
		},
	);

	it.each([
		["its first value", undefined],
		["a first failure, a plain error", "plain"],
		["a first failure, Chord's not_ready", "not_ready"],
		["a first failure, Chord's unavailable", "unavailable"],
	] as const)(
		"waits at a restart for %s of a followed member its reader's arguments read through a reference",
		async (_case, failure) => {
			// Astra, review rounds 4 and 5: the successor's reader opened while the arguments' followed member (of another
			// live object, never followed before) was loading, and broke as if they read a followed source or a native; a
			// first failure of that member broke it by the error's class instead of waiting for it (a dependency's failure).
			const Size = local("app.size", { version: 1, params: { board: str() }, members: { n: whileFollowed(int()) } });
			const Counter = local("app.sized", {
				version: 1,
				params: {},
				members: { n: whileFollowed(int()), revision: method(undefined, str()) },
			});
			const world = await followedWorld();
			const provider = {
				name: "@test/provider",
				facet: defineFacet<TestPrincipal>((h) => {
					serveFollowed(h, world.probe);
					h.serve(Size, ({ board }, self) => {
						const count = self.count(self.get(FollowedStore, {}).notes.of, { board });
						if (failure === undefined) {
							return { n: count };
						}
						return {
							n: self.derive([count], ([n]) => {
								if (board === "new" && n === 0) {
									throw upstreamFailure(failure);
								}
								return n;
							}),
						};
					});
				}),
			};
			const counter = (revision: string) => ({
				name: "@test/counter",
				facet: defineFacet<TestPrincipal>((h) =>
					h.serve(Counter, (_params, self) => {
						const size = self.get(Size, { board: revision });
						const args = self.derive([size.n], ([n]) => ({ board: `out${n}` }));
						return { n: self.count(self.get(FollowedStore, {}).notes.of, args), revision: async () => revision };
					}),
				),
			});
			await world.server.reload([provider, counter("old")], context);
			const store = await world.server.get(FollowedStore, {}, context);
			// The successor's Size is live, its count followed by nobody.
			const live = await world.server.get(Size, { board: "new" }, context);
			const ref = await world.server.get(Counter, {}, context);
			const watch = await ref.n.watch(context);
			expect(watch.value).toBe(0);
			const hold = holdFetches();
			try {
				const reload = world.server.reload([provider, counter("new")], context);
				await hold.entered;
				await flushed();
				// While the member loads, the successor shows loading: no failure.
				expect(ref.state.value).toEqual({ kind: "loading" });
				hold.release();
				await reload;
				await flushed();
				expect(ref.state.value).toMatchObject(
					failure === undefined ? { kind: "live" } : { kind: "failed", cause: { kind: "waiting" } },
				);
				if (failure !== undefined) {
					// The upstream heals: the arguments move, and the parked successor goes on.
					await store.add({ board: "new", id: 1, author: "1" }, context);
					await flushed();
				}
				expect(ref.state.value).toEqual({ kind: "live" });
				expect(await ref.revision(context)).toBe("new");
				expect(ref.n.value).toBe(0);
				await watch.stop();
				live.release();
			} finally {
				hold.release();
				await world.close();
			}
		},
	);
});
