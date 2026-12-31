// References follow state members through watches, explicit leases, or declared follow sets.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context, withCancel } from "../../src/context/index.ts";
import { event, evolve, int, local, method, remote, str, whileFollowed } from "../../src/contracts/index.ts";
import { createHost, defineFacet, type FacetHost, type Reference } from "../../src/host/index.ts";
import { Binding, followMembers, resolveWatchable } from "../../src/host/reference.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { constant } from "../../src/state/index.ts";
import { Source } from "../../src/state/internal.ts";
import type { Watchable } from "../../src/watch.ts";
import {
	delivered,
	expectCollected,
	flushed,
	loaded,
	must,
	patchMethod,
	Server,
	type TestPrincipal,
	testCodec,
	transported,
	until,
} from "../support.ts";
import { Board, Store as FollowedStore, followedWorld, serveFollowed } from "./fixtures/followed.ts";
import { holdReferenceReads } from "./fixtures/reference.ts";

describe("a reference's followed member (ERNDL-1242)", () => {
	const Panel = local("app.panel", { version: 1, params: {}, members: { shown: whileFollowed(int()), plain: int() } });

	it("has a value only while something follows it through the reference, even over a value the object always has", async () => {
		const { host } = await loaded((h) => h.serve(Panel, () => ({ shown: constant(1), plain: constant(2) })));
		const panel = await host.get(Panel, {}, context);
		expect(panel.plain.value).toBe(2);
		expect(() => panel.shown.value).toThrow("shown: a followed member has a value only while something follows it");
		const watch = await panel.shown.watch(context);
		expect([watch.value, panel.shown.value]).toEqual([1, 1]);
		await watch.stop();
		expect(() => panel.shown.value).toThrow("a followed member has a value only while something follows it");
		await host.close(context);
	});

	it("marks the derives over it when following gives it a value: a derive that found none computes, without a write", async () => {
		const Outer = local("app.outer", { version: 1, params: {}, members: { next: whileFollowed(int()) } });
		const { host } = await loaded((h) => {
			h.serve(Panel, () => ({ shown: constant(7), plain: constant(2) }));
			h.serve(Outer, (_params, self) => ({ next: self.derive([self.get(Panel, {}).shown], ([n]) => n + 1) }));
		});
		const outer = await host.get(Outer, {}, context);
		const watch = await outer.next.watch(context);
		expect(watch.value).toBe(8);
		await watch.stop();
		// Unfollowed, the derive lost its input again: the next watch computes anew.
		expect((await outer.next.watch(context)).value).toBe(8);
		await host.close(context);
	});

	it("keeps no last value of a failed member once nothing follows it: its next watch waits for the derive to heal", async () => {
		const Failing = local("app.failing", {
			version: 1,
			params: {},
			members: { shown: whileFollowed(int()), fail: method(), heal: method() },
		});
		const { host } = await loaded((h) =>
			h.serve(Failing, (_params, self) => {
				const failing = self.writable(false);
				return {
					shown: self.derive([failing], ([fails]) => {
						if (fails) {
							throw new Error("shown failed");
						}
						return 1;
					}),
					fail: async () => {
						failing.set(true);
						return null;
					},
					heal: async () => {
						failing.set(false);
						return null;
					},
				};
			}),
		);
		const failing = await host.get(Failing, {}, context);
		const watch = await failing.shown.watch(context);
		expect(watch.value).toBe(1);
		await failing.fail(context);
		await watch.stop();
		// Followed again, its watch has no last good value to open at: it waits through the failure (ERNDL-1797)...
		let opened = false;
		const again = failing.shown.watch(context).then((next) => {
			opened = true;
			return next;
		});
		await delivered();
		expect(opened).toBe(false);
		expect(() => failing.shown.value).toThrow("shown failed");
		// ...and opens at the value the derive computes once it heals.
		await failing.heal(context);
		expect((await again).value).toBe(1);
		await host.close(context);
	});

	it("becoming followed by a reload keeps an older reference's member followed: its value stays and follows writes", async () => {
		const V1 = remote("app.older", { version: 1, params: {}, hostAddress: () => Server(), state: { n: int() } });
		const V2 = evolve(V1, (e) => e.state("n", whileFollowed(int())));
		const world = await followedWorld();
		const provider = {
			name: "@test/followed",
			facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)),
		};
		await world.server.reload(
			[
				provider,
				{
					name: "@test/older",
					facet: defineFacet<TestPrincipal>((h) =>
						h.serve(V1, (_params, _principal, self) => ({
							n: self.count(self.get(FollowedStore, {}).notes.of, { board: "b" }),
						})),
					),
				},
			],
			context,
		);
		const store = await world.server.get(FollowedStore, {}, context);
		await store.add({ board: "b", id: 1, author: "x" }, context);
		const older = await world.server.get(V1, {}, context);
		await flushed();
		expect(older.n.value).toBe(1);
		await world.server.reload(
			[
				provider,
				{
					name: "@test/older",
					facet: defineFacet<TestPrincipal>((h) =>
						h.serve(
							V2,
							(_params, _principal, self) => ({
								n: self.count(self.get(FollowedStore, {}).notes.of, { board: "b" }),
							}),
							{
								accepts: { 1: { state: { n: (n) => n } } },
							},
						),
					),
				},
			],
			context,
		);
		await flushed();
		expect(older.n.value).toBe(1);
		await store.add({ board: "b", id: 2, author: "x" }, context);
		await flushed();
		expect(older.n.value).toBe(2);
		await world.close();
	});

	it.each([
		["shows it loading", "state"],
		["holds a dependent's plain derive back", "dependent"],
		["lets go of the member when its getter is cancelled", "cancel"],
	] as const)("of an older contract, while its first read is held, %s", async (_case, mode) => {
		const V1 = local("app.implied", { version: 1, params: {}, members: { n: int() } });
		const V2 = evolve(V1, (e) => e.state("n", whileFollowed(int())));
		// With params: not an object of the host's life (one with empty params would hold V1 from the start).
		const Summary = local("app.summary", { version: 1, params: { s: str() }, members: { n: int() } });
		const world = await followedWorld();
		let count: Watchable<number> | undefined;
		await world.server.reload(
			[
				{ name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)) },
				{
					name: "@test/implied",
					facet: defineFacet<TestPrincipal>((h) => {
						h.serve(
							V2,
							(_params, self) => {
								const n = self.count(self.get(FollowedStore, {}).notes.of, { board: "b" });
								count = n;
								return { n };
							},
							{ accepts: { 1: { state: { n: (n) => n } } } },
						);
						h.serve(Summary, (_params, self) => ({ n: self.derive([self.get(V1, {}).n], ([n]) => n + 1) }));
					}),
				},
			],
			context,
		);
		await world.server.get(FollowedStore, {}, context);
		// A holder of the current version: the object is live, its count paused.
		const current = await world.server.get(V2, {}, context);
		const read = holdReferenceReads("all");
		const observed: unknown[] = [];
		try {
			if (mode === "state") {
				const older = world.server.hold(V1, {}, context);
				await read.entered;
				await flushed();
				observed.push(older.state.value.kind);
				read.letGo();
				await until(() => older.state.value.kind === "live");
				observed.push(older.n.value);
				older.release();
			} else if (mode === "dependent") {
				let seen = "waiting";
				const getting = world.server.get(Summary, { s: "1" }, context).then((summary) => {
					seen = String(summary.n.value);
					return summary;
				});
				await read.entered;
				await flushed();
				observed.push(seen);
				read.letGo();
				await getting;
				observed.push(seen);
			} else {
				const cancel = withCancel(context);
				const getting = world.server.get(V1, {}, cancel.context).catch(() => undefined);
				await read.entered;
				cancel.cancel();
				await getting;
				await flushed();
				const source = resolveWatchable(count);
				observed.push(source instanceof Source ? source.followers : undefined);
			}
			expect(observed).toEqual({ state: ["loading", 0], dependent: ["waiting", "1"], cancel: [0] }[mode]);
		} finally {
			read.letGo();
			await flushed();
			current.release();
			await world.close();
		}
	});

	it.each([
		["before", "before"],
		["after", "after"],
	] as const)(
		"of an older contract gets its events once hydrated, its listener taken %s it is live",
		async (_case, when) => {
			const V1 = local("app.pinged", { version: 1, params: {}, members: { n: int(), ping: event(int()) } });
			const V2 = evolve(V1, (e) => e.state("n", whileFollowed(int())));
			const world = await followedWorld();
			let emitter: { emit: (value: number) => void } | undefined;
			await world.server.reload(
				[
					{ name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)) },
					{
						name: "@test/pinged",
						facet: defineFacet<TestPrincipal>((h) =>
							h.serve(
								V2,
								(_params, self) => {
									const ping = self.events<number>();
									emitter = ping;
									return { n: self.count(self.get(FollowedStore, {}).notes.of, { board: "b" }), ping };
								},
								{ accepts: { 1: { state: { n: (n) => n } } } },
							),
						),
					},
				],
				context,
			);
			await world.server.get(FollowedStore, {}, context);
			const current = await world.server.get(V2, {}, context);
			const read = holdReferenceReads("all");
			try {
				const older = world.server.hold(V1, {}, context);
				await read.entered;
				expect(older.state.value.kind).toBe("loading");
				const seen: number[] = [];
				const control: number[] = [];
				await current.ping.on(({ value }) => {
					control.push(value);
				}, context);
				const listen = () =>
					older.ping.on(({ value }) => {
						seen.push(value);
					}, context);
				if (when === "before") {
					await listen();
				}
				// Before it is live: no event of its binding.
				must(emitter).emit(1);
				await flushed();
				read.letGo();
				await until(() => older.state.value.kind === "live");
				if (when === "after") {
					await listen();
				}
				must(emitter).emit(2);
				await flushed();
				expect([control, seen]).toEqual([[1, 2], [2]]);
				older.release();
			} finally {
				read.letGo();
				current.release();
				await world.close();
			}
		},
	);

	it("of an older contract that has it plain is followed for the reference's life: hydrated once it has a value", async () => {
		const V1 = remote("app.older", { version: 1, params: {}, hostAddress: () => Server(), state: { n: int() } });
		const V2 = evolve(V1, (e) => e.state("n", whileFollowed(int())));
		const world = await followedWorld();
		const counter = defineFacet<TestPrincipal>((h) =>
			h.serve(
				V2,
				(_params, _principal, self) => ({ n: self.count(self.get(FollowedStore, {}).notes.of, { board: "b" }) }),
				{
					accepts: { 1: { state: { n: (n) => n } } },
				},
			),
		);
		await world.server.reload(
			[
				{ name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)) },
				{ name: "@test/older", facet: counter },
			],
			context,
		);
		await (await world.server.get(FollowedStore, {}, context)).add({ board: "b", id: 1, author: "x" }, context);
		// A holder of the current version first: the object is live and its count paused (nothing follows it).
		const current = await world.server.get(V2, {}, context);
		await flushed();
		expect(() => current.n.value).toThrow("a followed member has a value only while something follows it");
		// The older version has it plain: its reference is hydrated once the count ran for it, and it stays followed.
		const older = await world.server.get(V1, {}, context);
		expect(older.n.value).toBe(1);
		await (await world.server.get(FollowedStore, {}, context)).add({ board: "b", id: 2, author: "x" }, context);
		await flushed();
		expect(older.n.value).toBe(2);
		await world.close();
	});
});

describe("followMembers: a lease on followed members by name (ERNDL-1476)", () => {
	const Panel = local("app.named", {
		version: 1,
		params: {},
		members: { shown: whileFollowed(int()), other: whileFollowed(int()), plain: int() },
	});
	const NOT_FOLLOWED = "a followed member has a value only while something follows it";
	const serve = (h: FacetHost) =>
		h.serve(Panel, () => ({ shown: constant(1), other: constant(3), plain: constant(2) }));

	it("follows the named members until the lease ends, the others not", async () => {
		const { host } = await loaded(serve);
		const panel = await host.get(Panel, {}, context);
		const stop = followMembers(panel, ["shown"]);
		expect(panel.shown.value).toBe(1);
		expect(() => panel.other.value).toThrow(NOT_FOLLOWED);
		stop();
		expect(() => panel.shown.value).toThrow(NOT_FOLLOWED);
		// Once: a second call takes no follower the lease no longer has.
		stop();
		await host.close(context);
	});

	it('"all" follows every followed member of the contract', async () => {
		const { host } = await loaded(serve);
		const panel = await host.get(Panel, {}, context);
		const stop = followMembers(panel, "all");
		expect([panel.shown.value, panel.other.value]).toEqual([1, 3]);
		stop();
		await host.close(context);
	});

	it("two leases of one member: the member stays followed until the last ends", async () => {
		const { host } = await loaded(serve);
		const panel = await host.get(Panel, {}, context);
		const first = followMembers(panel, ["shown"]);
		const second = followMembers(panel, ["shown"]);
		first();
		expect(panel.shown.value).toBe(1);
		second();
		expect(() => panel.shown.value).toThrow(NOT_FOLLOWED);
		await host.close(context);
	});

	it("over a link: taken in the hold's turn, it leaves with the hold; the reference live with the member", async () => {
		const world = await followedWorld();
		const client = await world.client("reader");
		const store = await world.server.get(FollowedStore, {}, context);
		await store.add({ board: "b", id: 1, author: "ann" }, context);
		await transported();
		const before = client.sent.length;
		const board = client.host.hold(Board, { board: "b" }, context);
		const stop = followMembers(board, ["list"]);
		const rows: unknown[] = [];
		const states = await board.state.watch(context);
		states.start(async (call) => {
			if (call.kind === "value" && call.value.kind === "live") {
				rows.push(board.list.value.rows.map(({ id }) => id));
			}
		});
		await transported();
		// One wave: the follow went right behind the hold, before any answer was acknowledged.
		expect(client.sent.slice(before, before + 2)).toEqual(["hold", "follow"]);
		expect(rows).toEqual([[1]]);
		stop();
		await states.stop();
		await world.close();
	});

	it("over a link: the lease outlives the watches; a watch opened again starts at the value, no message", async () => {
		const world = await followedWorld();
		const client = await world.client("reader");
		const board = await client.host.get(Board, { board: "b" }, context);
		const store = await world.server.get(FollowedStore, {}, context);
		const stop = followMembers(board, ["list"]);
		const first = await board.list.watch(context);
		await first.stop();
		await store.add({ board: "b", id: 1, author: "ann" }, context);
		await until(() => board.list.value.rows.length === 1);
		const before = client.sent.length;
		const again = await board.list.watch(context);
		expect(again.value.rows.map(({ id }) => id)).toEqual([1]);
		await again.stop();
		await transported();
		expect(client.sent.slice(before)).toEqual([]);
		stop();
		await transported();
		expect(client.sent.slice(before)).toEqual(["follow"]);
		expect(() => board.list.value).toThrow(NOT_FOLLOWED);
		await world.close();
	});

	it("refuses a name that is no followed member, and a released reference", async () => {
		const { host } = await loaded(serve);
		const panel = await host.get(Panel, {}, context);
		expect(() => followMembers(panel, ["plain"])).toThrow(
			expect.objectContaining({ code: "invalid", reason: "member" }),
		);
		panel.release();
		expect(() => followMembers(panel, ["shown"])).toThrow(expect.objectContaining({ code: "released" }));
		await host.close(context);
	});

	it("a local reference leased in the turn of its hold is live with the member", async () => {
		const { host } = await loaded(serve);
		const panel = host.hold(Panel, {}, context);
		const stop = followMembers(panel, ["shown"]);
		await until(() => panel.state.value.kind === "live");
		expect(panel.shown.value).toBe(1);
		panel.release();
		// The release ended it: its end afterwards changes nothing.
		expect(() => stop()).not.toThrow();
		await host.close(context);
	});

	it("a lease kept after its reference's release holds no reference alive; its call then is harmless (GC)", async () => {
		const { host } = await loaded(serve);
		const kept: (() => void)[] = [];
		const ref = await (async () => {
			const panel = await host.get(Panel, {}, context);
			kept.push(followMembers(panel, ["shown"]));
			panel.release();
			return new WeakRef(panel);
		})();
		await expectCollected(ref);
		expect(() => kept[0]()).not.toThrow();
		await host.close(context);
	});

	it("a stopped lease its caller keeps holds no reference alive (GC)", async () => {
		const { host } = await loaded(serve);
		const kept: (() => void)[] = [];
		const ref = await (async () => {
			const panel = await host.get(Panel, {}, context);
			const stop = followMembers(panel, "all");
			stop();
			kept.push(stop);
			panel.release();
			return new WeakRef(panel);
		})();
		await expectCollected(ref);
		expect(kept).toHaveLength(1);
		await host.close(context);
	});
});

describe("a hold's declared follow set (ERNDL-1476)", () => {
	const Panel = remote("app.declared", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { rows: whileFollowed(int()), label: str() },
	});

	/**
	 * A client of a server serving `Panel` (`rows` 7), over a memory link whose client-to-server frames past the first
	 * `hold` are held back while `holdBack` says so (an ordered link that delivers the hold before the frames behind it,
	 * which the server answers first); `sent` the kinds the client sent.
	 */
	async function world() {
		const server = createHost<TestPrincipal>({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		await server.load(
			[
				{
					name: "@test/app",
					facet: defineFacet<TestPrincipal>((h) =>
						h.serve(Panel, () => ({ rows: constant(7), label: constant("panel") })),
					),
				},
			],
			context,
		);
		const client = createHost<TestPrincipal>({ onError: () => {} });
		await client.load([], context);
		const [toClient, toServer] = memoryLinkPair();
		const codec = testCodec();
		const sent: string[] = [];
		const queued: Uint8Array[] = [];
		const gate = { holdBack: false };
		const up = toServer.send.bind(toServer);
		toServer.send = (message: Uint8Array) => {
			const kind = codec.decode(message).kind;
			sent.push(kind);
			if (gate.holdBack && kind !== "hold") {
				queued.push(message);
			} else {
				up(message);
			}
		};
		const release = () => {
			gate.holdBack = false;
			for (const message of queued.splice(0)) {
				up(message);
			}
		};
		server.accept(toClient, { principal: { kind: "owner" }, codec }, context);
		client.connect(toServer, { principal: { kind: "server" }, codec }, context);
		const close = async () => {
			release();
			await client.close(context);
			await server.close(context);
		};
		return { client, sent, gate, release, close };
	}

	/** The values a reference shows each time it goes live, `rows` or the error a read throws. */
	async function livesOf(ref: Reference<typeof Panel>): Promise<unknown[]> {
		const lives: unknown[] = [];
		const states = await ref.state.watch(context);
		const read = () => {
			try {
				return ref.rows.value;
			} catch (error) {
				return error instanceof Error ? error.message : error;
			}
		};
		if (states.value.kind === "live") {
			lives.push(read());
		}
		states.start(async (call) => {
			if (call.kind === "value" && call.value.kind === "live") {
				lives.push(read());
			}
		});
		return lives;
	}

	it("travels in the hold: the first live state carries the member, also when frames behind the hold wait", async () => {
		const w = await world();
		w.gate.holdBack = true;
		const ref = w.client.hold(Panel, {}, context, { follow: ["rows"] });
		const lives = await livesOf(ref);
		await until(() => lives.length > 0);
		expect(lives).toEqual([7]);
		expect(w.sent.filter((kind) => kind === "follow")).toEqual([]);
		ref.release();
		await w.close();
	});

	it("joining a live shared hold: the joiner is live only with its member, the first holder stays live", async () => {
		const w = await world();
		const first = await w.client.get(Panel, {}, context);
		const firstLives = await livesOf(first);
		const joiner = w.client.hold(Panel, {}, context, { follow: ["rows"] });
		expect(joiner.state.value.kind).toBe("loading");
		const lives = await livesOf(joiner);
		await until(() => lives.length > 0);
		expect(lives).toEqual([7]);
		// One follow for the shared hold (the joiner's), and the first holder never left live (seen live once, at the start).
		expect(w.sent.filter((kind) => kind === "follow")).toEqual(["follow"]);
		expect([first.state.value.kind, firstLives.length]).toEqual(["live", 1]);
		first.release();
		joiner.release();
		await w.close();
	});

	it("a getter resolves with the member; a local hold is live with it", async () => {
		const w = await world();
		const got = await w.client.get(Panel, {}, context, { follow: "all" });
		expect(got.rows.value).toBe(7);
		got.release();
		await w.close();
		const Local = local("app.declared-local", { version: 1, params: {}, members: { shown: whileFollowed(int()) } });
		const { host } = await loaded((h) => h.serve(Local, () => ({ shown: constant(3) })));
		const held = host.hold(Local, {}, context, { follow: ["shown"] });
		await until(() => held.state.value.kind === "live");
		expect(held.shown.value).toBe(3);
		await host.close(context);
	});

	it("refuses a name that is no followed member at once, holding nothing", async () => {
		const w = await world();
		expect(() => {
			Reflect.apply(w.client.hold.bind(w.client), undefined, [Panel, {}, context, { follow: ["label"] }]);
		}).toThrow(expect.objectContaining({ code: "invalid", reason: "member" }));
		await transported();
		expect(w.sent.filter((kind) => kind === "hold")).toEqual([]);
		await w.close();
	});

	it("is the reference's for its life: its watches closing let go of nothing, its release of everything but the last value", async () => {
		const w = await world();
		const ref = await w.client.get(Panel, {}, context, { follow: ["rows"] });
		const watch = await ref.rows.watch(context);
		await watch.stop();
		await transported();
		expect(ref.rows.value).toBe(7);
		expect(w.sent.filter((kind) => kind === "follow")).toEqual([]);
		ref.release();
		// Followed when it ended: its last value stays readable; nothing follows it any more.
		expect(ref.rows.value).toBe(7);
		expect(() => followMembers(ref, ["rows"])).toThrow("released");
		await w.close();
	});

	it("a followed member not followed through its reference when it ends keeps no value: its read throws the end", async () => {
		const w = await world();
		// Another reference sharing the hold follows it: the replica has a value, which is not this reference's.
		const other = await w.client.get(Panel, {}, context, { follow: ["rows"] });
		const ref = await w.client.get(Panel, {}, context);
		ref.release();
		expect(() => ref.rows.value).toThrow("released");
		expect(other.rows.value).toBe(7);
		other.release();
		await w.close();
	});

	it("over a link, the provider's bound carries a member whose outcome comes later: no fresh start", async () => {
		const w = await followedWorld();
		// Another link of the same reader holds the board live without its list: the list's reader starts with the hold.
		const other = await (await w.client("reader")).host.get(Board, { board: "a" }, context);
		const c = await w.client("reader");
		const ref = c.host.hold(Board, { board: "a" }, context, { follow: ["list"] });
		await until(() => ref.state.value.kind === "live");
		expect(ref.list.value.rows).toEqual([]);
		await transported();
		// One `bound` and nothing after it: the hold waited for the list's first outcome (a live query behind it).
		expect(c.received.filter((kind) => kind === "bound" || kind === "state")).toEqual(["bound"]);
		ref.release();
		other.release();
		await w.close();
	});

	it("on the object's host, a holder is live only once a member whose reader starts with it has one", async () => {
		const w = await followedWorld();
		const other = await w.server.get(Board, { board: "a" }, context);
		const ref = w.server.hold(Board, { board: "a" }, context, { follow: ["list"] });
		const firstLive: unknown[] = [];
		const states = await ref.state.watch(context);
		const read = () => {
			try {
				return ref.list.value.rows;
			} catch (error) {
				return error instanceof Error ? error.message : error;
			}
		};
		if (states.value.kind === "live") {
			firstLive.push(read());
		}
		states.start(async (call) => {
			if (call.kind === "value" && call.value.kind === "live" && firstLive.length === 0) {
				firstLive.push(read());
			}
		});
		await until(() => firstLive.length > 0);
		expect(firstLive).toEqual([[]]);
		ref.release();
		other.release();
		await w.close();
	});

	it("a member not granted counts as its first outcome, beside a granted one that has its value", async () => {
		const w = await followedWorld();
		const c = await w.client("reader");
		const ref = await c.host.get(Board, { board: "a" }, context, { follow: ["list", "mine"], readyTimeout: 1500 });
		expect(ref.state.value.kind).toBe("live");
		expect(ref.mine).toBeUndefined();
		expect(ref.list.value.rows).toEqual([]);
		ref.release();
		await w.close();
	});

	const Counted = local("app.declared-counted", { version: 1, params: {}, members: { rows: whileFollowed(int()) } });

	it("a member that failed counts as its first outcome: a joiner of a live object is live with it", async () => {
		let set!: (n: number) => void;
		const { host } = await loaded((h) =>
			h.serve(Counted, (_params, self) => {
				const n = self.writable(0);
				set = (value) => n.set(value);
				return {
					rows: self.derive([n], ([value]) => {
						if (value !== 0) {
							throw new Error("member failed");
						}
						return value;
					}),
				};
			}),
		);
		const first = await host.get(Counted, {}, context);
		set(1);
		const joiner = await host.get(Counted, {}, context, { follow: "all", readyTimeout: 1500 });
		expect(joiner.state.value.kind).toBe("live");
		expect(() => joiner.rows.value).toThrow("member failed");
		set(0);
		expect(joiner.rows.value).toBe(0);
		expect(first.state.value.kind).toBe("live");
		first.release();
		joiner.release();
		await host.close(context);
	});

	// Astra, round 3, should 4: each state read after hydration asked each declared member again, computing it.
	it.each(["declared follow", "lease"])(
		"state reads do not compute a followed member after hydration (%s)",
		async (follow) => {
			let computes = 0;
			let set!: (n: number) => void;
			const { host } = await loaded((h) =>
				h.serve(Counted, (_params, self) => {
					const n = self.writable(0);
					set = (value) => n.set(value);
					return {
						rows: self.derive([n], ([value]) => {
							computes += 1;
							return value;
						}),
					};
				}),
			);
			const ref = await host.get(Counted, {}, context, follow === "declared follow" ? { follow: ["rows"] } : {});
			const stop = follow === "lease" ? followMembers(ref, ["rows"]) : undefined;
			expect(ref.rows.value).toBe(0);
			const before = computes;
			set(1);
			expect(ref.state.value.kind).toBe("live");
			set(2);
			expect(ref.state.value.kind).toBe("live");
			expect(computes - before).toBe(0);
			expect(ref.rows.value).toBe(2);
			stop?.();
			ref.release();
			await host.close(context);
		},
	);

	// Astra, round 2, must 1: placing the hold read the reference's own state again through its member, 680 calls deep.
	it("placing a hold with a constant declared member reads no state of its own again", async () => {
		const { host } = await loaded((h) => h.serve(Counted, () => ({ rows: constant(7) })));
		let depth = 0;
		let deepest = 0;
		patchMethod(
			Binding.prototype,
			"none",
			(none) =>
				function (this: Binding) {
					depth += 1;
					deepest = Math.max(deepest, depth);
					try {
						return none.call(this);
					} finally {
						depth -= 1;
					}
				},
		);
		try {
			const ref = await host.get(Counted, {}, context, { follow: ["rows"] });
			expect(ref.rows.value).toBe(7);
			expect(deepest).toBeLessThanOrEqual(1);
			ref.release();
		} finally {
			await host.close(context);
		}
	});

	// Opus, round 2, nit 4: the declared follow set is per-binding state: collected with its reference.
	it("a released reference held with a follow set is collected while another holder keeps the object (GC)", async () => {
		const { host } = await loaded((h) => h.serve(Counted, () => ({ rows: constant(7) })));
		const keeper = await host.get(Counted, {}, context);
		const ref = await (async () => {
			const declared = await host.get(Counted, {}, context, { follow: ["rows"] });
			expect(declared.rows.value).toBe(7);
			declared.release();
			return new WeakRef(declared);
		})();
		await expectCollected(ref);
		keeper.release();
		await host.close(context);
	});

	// Astra, round 2, must 2: a kept ended reference held with a declared follow set kept its closed host.
	it("a kept released reference held with a declared follow set keeps no closed host (GC)", async () => {
		const { ref: ended, host: closed } = await (async () => {
			const { host } = await loaded((h) => h.serve(Counted, () => ({ rows: constant(7) })));
			const ref = await host.get(Counted, {}, context, { follow: ["rows"] });
			ref.release();
			await host.close(context);
			return { ref, host: new WeakRef(host) };
		})();
		await expectCollected(closed);
		expect(ended.state.value.kind).toBe("ended");
	});
});
