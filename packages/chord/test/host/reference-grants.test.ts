// Remote reference grants, binding ownership, and stable member handles.

import { describe, expect, expectTypeOf, it } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { arr, bool, evolve, int, local, method, nul, obj, remote, str } from "../../src/contracts/index.ts";
import {
	allow,
	createHost,
	defineFacet,
	deny,
	type FacetHost,
	type Reference,
	type RefState,
} from "../../src/host/index.ts";
import { resolveWatchable } from "../../src/host/reference.ts";
import { jsonPart } from "../../src/link/internal.ts";
import { constant } from "../../src/state/index.ts";
import type { NativeWatchable, Watchable } from "../../src/watch.ts";
import {
	bindHold,
	bindNext,
	changesOf,
	Desk,
	deferred,
	delivered,
	desk,
	EDITOR,
	expectCollected,
	flushed,
	linked,
	must,
	Notes,
	rawProvider,
	Server,
	statesOf,
	type TestPrincipal,
	tickLabel,
	valuesOf,
	waitLive,
} from "../support.ts";
import { waitFor } from "../wait-for.ts";
import type { Counter } from "./fixtures/reference.ts";

describe("remote references", () => {
	it("have the plain members always and the grantable ones while granted; granted is empty before live, the last after the release", async () => {
		const Two = remote("app.two", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { n: int(), m: int() },
			methods: { bump: method() },
			ticks: { counter: { gives: ["n", "bump"] }, export: { label: tickLabel("export") } },
		});
		const Holder = local("app.holder", { version: 1, params: {}, members: { n: int() } });
		const seen: unknown[] = [];
		const owner = { kind: "owner" } as const;
		const host = createHost<typeof owner>({ address: Server(), principal: owner, onError: () => {} });
		const facet = defineFacet<typeof owner>((h) => {
			h.serve(Two, () => ({ n: () => constant(0), m: constant(1), bump: async () => null }), {
				admit: () => constant(allow({ granted: ["export"] })),
			});
			h.serve(Holder, (_, self) => {
				const two = self.get(Two, {});
				seen.push(Object.keys(two).sort());
				// In a factory the dependency is not bound yet: every member is there, nothing granted (slice 15 §1.4).
				seen.push([typeof two.n, typeof two.bump, [...two.granted]]);
				return { n: constant(1) };
			});
		});
		await host.load([{ name: "@test/app", facet }], context);
		expect(seen).toEqual([
			["bump", "granted", "m", "n", "release", "retry", "state"],
			["object", "function", []],
		]);
		const two = await host.get(Two, {}, context);
		expect([two.n, two.bump, [...two.granted], two.m.value]).toEqual([undefined, undefined, ["export"], 1]);
		two.release();
		expect([two.n, two.bump, [...two.granted], two.m.value]).toEqual([undefined, undefined, ["export"], 1]);
	});
});

describe("a given member its last grant lacks, at its reference's end (ERNDL-1536)", () => {
	const Two = remote("test.two", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { n: int() },
		ticks: { counter: { gives: ["n"] } },
	});

	/** A reference to `Two` bound without its tick, and the handle of `n` taken before its first binding. */
	async function ungranted() {
		const h = createHost<TestPrincipal>({ address: Server(), principal: { kind: "owner" }, onError: () => {} });
		const facet = defineFacet<TestPrincipal>((host) =>
			host.serve(Two, () => ({ n: () => constant(7) }), { admit: () => constant(allow({})) }),
		);
		await h.load([], context);
		const ref = h.hold(Two, {}, context);
		// Before its first binding every given member is there (slice 15 §1.4).
		const n = must(ref.n);
		await h.reload([{ name: "@test/app", facet }], context);
		await waitLive(ref);
		return { h, ref, n };
	}

	it.each(["previously read", "unread"])(
		"keeps the missing member's own failure after release (%s)",
		async (access) => {
			const { h, ref, n } = await ungranted();
			const notGranted = 'test.two has not granted "n"';
			if (access === "previously read") {
				try {
					const read = () => n.value;
					read();
				} catch {
					/* The released read below asserts the retained error. */
				}
			}
			ref.release();
			expect(() => n.value).toThrow(notGranted);
			expect(ref.n).toBeUndefined();
			await h.close(context);
		},
	);

	// Opus, round 1 (part C recheck): the member's source ended with nothing kept, so what follows it read the end.
	it("its source keeps the not-granted failure after the release, as the reference's reads do", async () => {
		const { h, ref, n } = await ungranted();
		const source = must(resolveWatchable(n));
		expect(() => source.value).toThrow('test.two has not granted "n"');
		ref.release();
		expect(() => n.value).toThrow('test.two has not granted "n"');
		expect(() => source.value).toThrow('test.two has not granted "n"');
		await h.close(context);
	});

	const Leaf = remote("test.leaf", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { n: int() },
		ticks: { counter: { gives: ["n"] } },
	});
	const Reader = local("test.reader", { version: 1, params: {}, members: { plus: int() } });
	const Prefs = local("test.prefs", { version: 1, params: {}, members: { on: bool(), off: method() } });

	/** A reader whose live dependency was granted, then lost, its watched member. */
	async function revoked(exposure: "derive" | "direct") {
		const h = createHost<TestPrincipal>({ address: Server(), principal: { kind: "owner" }, onError: () => {} });
		let dep: Reference<typeof Leaf> | undefined;
		const facet = defineFacet<TestPrincipal>((f) => {
			f.serve(Prefs, (_, self) => {
				const on = self.writable(true);
				return {
					on: self.derive([on], ([value]) => value),
					off: async () => {
						on.set(false);
						return null;
					},
				};
			});
			f.serve(Leaf, () => ({ n: () => constant(7) }), {
				admit: (_, __, self) =>
					self.derive([self.get(Prefs, {}).on], ([on]) => (on ? allow({ granted: ["counter"] }) : allow({}))),
			});
			f.serve(Reader, (_, self) => {
				dep = self.get(Leaf, {});
				const n = must(dep.n);
				return { plus: exposure === "derive" ? self.derive([n], ([value]) => value + 1) : n };
			});
		});
		await h.load([{ name: "@test/app", facet }], context);
		const reader = await h.get(Reader, {}, context);
		const upstream = must(dep);
		const n = must(upstream.n);
		const before = reader.plus.value;
		await (await h.get(Prefs, {}, context)).off(context);
		await waitFor(() => expect(upstream.state.value.kind === "live" && upstream.n === undefined).toBe(true));
		return { h, reader, upstream, n, before };
	}

	it("a live derive over it keeps the not-granted failure when the reference ends", async () => {
		const { h, reader, upstream, n, before } = await revoked("derive");
		try {
			expect(before).toBe(8);
			expect(() => reader.plus.value).toThrow('test.leaf has not granted "n"');
			upstream.release();
			expect(reader.state.value.kind).toBe("live");
			expect(() => n.value).toThrow('test.leaf has not granted "n"');
			expect(() => reader.plus.value).toThrow('test.leaf has not granted "n"');
		} finally {
			await h.close(context);
		}
	});

	// The not-granted error made at the end kept the closed host through its stack's frames.
	it("a released re-exposure of it keeps the not-granted failure but not the closed host (GC)", async () => {
		const { releasedReader, closed } = await (async () => {
			const { h, reader, upstream, before } = await revoked("direct");
			try {
				expect(before).toBe(7);
				upstream.release();
				reader.release();
				return { releasedReader: reader, closed: new WeakRef(h) };
			} finally {
				await h.close(context);
			}
		})();
		await expectCollected(closed);
		expect(() => releasedReader.plus.value).toThrow('test.leaf has not granted "n"');
	});

	// Astra, round 1 (part C recheck): denied on its first admission, it never had a live grant that could lack a member.
	it("a reference never live (denied first) has no last grant: a handle reads the end's error", async () => {
		const h = createHost<TestPrincipal>({ address: Server(), principal: { kind: "owner" }, onError: () => {} });
		const facet = defineFacet<TestPrincipal>((f) =>
			f.serve(Two, () => ({ n: () => constant(7) }), { admit: () => constant(deny("not admitted")) }),
		);
		try {
			await h.load([], context);
			const ref = h.hold(Two, {}, context);
			const n = must(ref.n);
			await h.reload([{ name: "@test/app", facet }], context);
			await waitFor(() => expect(ref.state.value.kind).toBe("failed"));
			expect(() => n.value).toThrow("not admitted");
			ref.release();
			expect(() => n.value).toThrow("test.two: released");
		} finally {
			await h.close(context);
		}
	});
});

describe('a binding moved by a retry alone (decision "References share one wire hold")', () => {
	it("keeps its reference, member handles, state watch and member watch; the sibling it leaves stays failed", async () => {
		const { client, peer } = await rawProvider({ limits: { part: 64 } });
		const a = client.hold(Notes, { session: "S1" }, context);
		const b = client.hold(Notes, { session: "S1" }, context);
		const hold = await bindNext(peer);
		await waitLive(a);
		const member = a.count;
		const states = statesOf(await a.state.watch(context));
		const counts = changesOf(await a.count.watch(context));
		const ops = jsonPart([["r", [{ text: "x".repeat(100) }]]]);
		peer.send({
			kind: "state",
			holds: [{ hold, members: [{ member: must(EDITOR.state.notes), ops }], failed: [], retired: [], fresh: [] }],
		});
		await delivered();
		a.retry();
		const { hold: own } = await peer.next("hold");
		bindHold(peer, own, [{ text: "a" }]);
		await waitLive(a);
		await delivered();
		expect([a.count, a.count.value, b.state.value.kind]).toEqual([member, 1, "failed"]);
		expect(states.map((state) => state.replace(/:.*/, ""))).toEqual(["failed", "loading", "live"]);
		const [failed, ...healed] = valuesOf(counts);
		expect(failed).toHaveProperty("failed", expect.stringContaining("over the wire limit"));
		expect(healed).toEqual([1]);
		a.release();
		b.release();
	});
});

describe("remote reference types (slice 15 §1.4)", () => {
	const Two = remote("app.two", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { n: int(), m: int() },
		methods: { bump: method(), read: method() },
		ticks: { counter: { gives: ["n", "bump"] }, export: { label: tickLabel("export") } },
	});

	it("have the plain members, the grantable ones optional, and granted", () => {
		type Ref = Reference<typeof Two>;
		expectTypeOf<Ref["m"]["value"]>().toEqualTypeOf<number>();
		expectTypeOf<Ref["n"]>().toEqualTypeOf<Watchable<number> | undefined>();
		expectTypeOf<Ref["bump"]>().toEqualTypeOf<((ctx: Context) => Promise<null>) | undefined>();
		expectTypeOf<Ref["read"]>().toEqualTypeOf<(ctx: Context) => Promise<null>>();
		expectTypeOf<Ref["granted"]>().toEqualTypeOf<ReadonlySet<"counter" | "export" | "n" | "bump">>();
		expectTypeOf<keyof Ref>().toEqualTypeOf<
			"n" | "m" | "bump" | "read" | "granted" | "release" | "retry" | "state"
		>();
		expectTypeOf<Reference<typeof Counter>>().not.toHaveProperty("granted");
		expectTypeOf<Ref["state"]>().toEqualTypeOf<NativeWatchable<RefState>>();
		expectTypeOf<Ref["retry"]>().toEqualTypeOf<() => void>();
	});
});

describe("a reference's grant while it waits (review round 1, Astra 5)", () => {
	const Board = remote("test.waiting-board", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { title: str(), history: arr(str()) },
		ticks: { historian: { gives: ["history"] } },
	});
	/** The board's plugin, granting every holder `granted`. */
	const serving = (granted: "historian"[]) =>
		defineFacet((h) =>
			h.serve(Board, () => ({ title: constant("t"), history: () => constant(["a"]) }), {
				admit: () => constant(allow({ granted })),
			}),
		);

	it("keeps its last grant and its members while its provider is removed; a new binding replaces the grant", async () => {
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		await host.load([{ name: "@test/board", facet: serving(["historian"]) }], context);
		const board = await host.get(Board, {}, context);
		expect(board.history?.value).toEqual(["a"]);
		await host.reload([], context);
		await flushed();
		expect(board.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		// Waiting, it keeps its grant with its values: `history` is still there, with its last value.
		expect([...board.granted]).toEqual(["historian", "history"]);
		expect(board.history?.value).toEqual(["a"]);
		await host.reload([{ name: "@test/board", facet: serving([]) }], context);
		await waitLive(board);
		expect([board.granted.size, board.history]).toEqual([0, undefined]);
		await host.close(context);
	});
});

describe("a reference's grant (review round 2, Sol 1 and 4)", () => {
	it("a first denial removes the grantable members it showed while it loaded", async () => {
		const fixture = await desk();
		const { client, server } = fixture;
		await fixture.admit("none");
		const held = client.hold(Desk, {}, context);
		// Loading: every grantable member is there, its calls park until the binding decides.
		expect(typeof held.write).toBe("function");
		await waitFor(() => expect(held.state.value).toMatchObject({ kind: "failed", cause: { kind: "denied" } }));
		expect([[...held.granted], held.write]).toEqual([[], undefined]);
		await client.close(context);
		await server.close(context);
	});

	it("an older consumer on the same host is granted only the names its version declares", async () => {
		const V1 = remote("test.versions", {
			version: 1,
			params: {},
			hostAddress: Server,
			methods: { first: method() },
			ticks: { one: { gives: ["first"] } },
		});
		const V2 = evolve(V1, (e) => e.addMethod("second", nul(), nul()).addTick("two", { gives: ["second"] }));
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(V2, () => ({ first: async () => null, second: async () => null }), {
				admit: () => constant(allow({ granted: ["one", "two"] })),
				accepts: { 1: {} },
			}),
		);
		await host.load([{ name: "test", facet }], context);
		const older = await host.get(V1, {}, context);
		expect([...older.granted]).toEqual(["one", "first"]);
		await host.close(context);
	});

	it("an older consumer on the same host reads renamed and split ticks back; a current one's grant is the target's set (D153 Q1)", async () => {
		const V1 = remote("test.versions-ticks", {
			version: 1,
			params: {},
			hostAddress: Server,
			methods: { a: method(), c: method(), e: method() },
			ticks: { ace: { gives: ["a", "c", "e"] }, export: {} },
		});
		const V2 = evolve(V1, (e) =>
			e.renameTick("export", "download").splitTick("ace", { ac: { gives: ["a", "c"] }, only_e: { gives: ["e"] } }),
		);
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const run = async () => null;
		const granted: { value: ("ac" | "only_e" | "download")[] } = { value: ["ac", "only_e", "download"] };
		const facet = defineFacet((h) =>
			h.serve(V2, () => ({ a: run, c: run, e: run }), {
				admit: () => constant(allow({ granted: granted.value })),
				accepts: { 1: {} },
			}),
		);
		await host.load([{ name: "test", facet }], context);
		const [current, other, older] = [
			await host.get(V2, {}, context),
			await host.get(V2, {}, context),
			await host.get(V1, {}, context),
		];
		expect([[...current.granted].sort(), [...older.granted].sort()]).toEqual([
			["a", "ac", "c", "download", "e", "only_e"],
			["a", "ace", "c", "e", "export"],
		]);
		expect([current.granted === other.granted, older.granted === current.granted]).toEqual([true, false]);
		current.release();
		other.release();
		older.release();
		// Granted only part of the split: the older version has no `ace`, but the members granted by name.
		granted.value = ["ac"];
		const narrow = await host.get(V1, {}, context);
		expect([...narrow.granted].sort()).toEqual(["a", "c"]);
		await host.close(context);
	});

	// Found by the review of round 2 (Opus S1): decision 10's restart half. An older consumer that binds while a
	// restart's old attempt drains a call reads its names back through that attempt's history (`grantedFor` through the
	// instance shown); through the live attempt alone it would get the current version's names. It binds once the
	// successor's admission ran (review of round 3: a signal, not a count of turns).
	it("an older consumer bound while a restart's old attempt drains reads renamed ticks back through it", async () => {
		const V1 = remote("test.restart-ticks", {
			version: 1,
			params: {},
			hostAddress: Server,
			state: { list: arr(str()) },
			methods: { wait: method() },
			ticks: { read: { gives: ["list"] }, export: {} },
		});
		const V2 = evolve(V1, (e) => e.renameTick("export", "download"));
		const gate = Promise.withResolvers<null>();
		const admitting = deferred();
		const facet = (successor: boolean) =>
			defineFacet((h) =>
				h.serve(V2, () => ({ list: () => constant(["a"]), wait: () => gate.promise }), {
					// The successor's admission runs while the old attempt drains (design §6: only its factory waits for the
					// teardown); staging records the derive without running it, so this signals the successor's own attempt.
					admit: (_params, _principal, self) =>
						self.derive([], () => {
							if (successor) {
								admitting.resolve();
							}
							return allow({ granted: ["read", "download"] });
						}),
					accepts: { 1: {} },
				}),
			);
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		await host.load([{ name: "test", facet: facet(false) }], context);
		const current = await host.get(V2, {}, context);
		const running = current.wait(context);
		const reloading = host.reload([{ name: "test", facet: facet(true) }], context);
		await admitting.promise;
		const older = await host.get(V1, {}, context);
		expect([...older.granted].sort()).toEqual(["export", "list", "read"]);
		gate.resolve(null);
		await running;
		await reloading;
		older.release();
		current.release();
		await host.close(context);
	});

	it("keeps its last grant while a replacement provider loads; the grant it binds live with replaces it", async () => {
		const Counter = remote("test.counter", {
			version: 1,
			params: {},
			hostAddress: Server,
			state: { number: str() },
			ticks: { counting: { gives: ["number"] } },
		});
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const gate = deferred();
		const started = deferred();
		const granting = defineFacet((h) =>
			h.serve(Counter, () => ({ number: () => constant("one") }), {
				admit: () => constant(allow({ granted: ["counting"] })),
			}),
		);
		// The replacement grants nothing, and opens a native that waits for the gate.
		const replacement = defineFacet((h) =>
			h.serve(
				Counter,
				(_params, _principal, _admitted, self) => {
					self.open(
						async () => {
							started.resolve();
							await gate.promise;
						},
						() => {},
					);
					return { number: () => constant("two") };
				},
				{ admit: () => constant(allow({})) },
			),
		);
		await host.load([{ name: "test", facet: granting }], context);
		const ref = await host.get(Counter, {}, context);
		await host.reload([], context);
		expect([...ref.granted]).toEqual(["counting", "number"]);
		await host.reload([{ name: "test", facet: replacement }], context);
		await started.promise;
		expect([ref.state.value.kind, [...ref.granted], ref.number?.value]).toEqual([
			"loading",
			["counting", "number"],
			"one",
		]);
		gate.resolve();
		await waitFor(() => expect(ref.state.value.kind).toBe("live"));
		expect([[...ref.granted], ref.number]).toEqual([[], undefined]);
		await host.close(context);
	});
});

describe("a reference's grant is its own binding's (review round 2, granttest F4)", () => {
	const Flagged = remote("test.flagged", {
		version: 1,
		params: {},
		hostAddress: Server,
		state: { s0: str() },
		ticks: { f0: { label: tickLabel("f0") }, reader: { gives: ["s0"] } },
	});
	const serveFlagged = (h: FacetHost<TestPrincipal>): void =>
		h.serve(Flagged, () => ({ s0: () => constant("s0") }), {
			admit: () => constant(allow({ granted: ["f0", "reader"] })),
		});

	it("one made while its link is down joins the shared hold without its grant (F4a)", async () => {
		const { server, client, links } = await linked(serveFlagged);
		const first = client.hold(Flagged, {}, context);
		await waitLive(first);
		expect([...first.granted]).toEqual(["f0", "reader", "s0"]);
		links[1].close();
		await waitFor(() => expect(first.state.value.kind).toBe("loading"));
		const second = client.hold(Flagged, {}, context);
		expect([second.state.value.kind, [...second.granted]]).toEqual(["loading", []]);
		await client.close(context);
		await server.close(context);
	});

	it("one on the provider's host refused at its version has none of the object's grant (F4b)", async () => {
		const Tick = obj({ y: int() });
		const V1 = remote("test.ticks", {
			version: 1,
			params: {},
			hostAddress: Server,
			state: { s1: str() },
			events: { e0: Tick },
			ticks: { reader: { gives: ["s1"] } },
		});
		const V2 = evolve(V1, (e) => e.event("e0", obj({ y: str() })));
		const host = createHost({ address: Server(), principal: { kind: "server" }, onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(V2, (_p, _principal, _admitted, self) => ({ s1: () => constant("s1"), e0: self.events() }), {
				admit: () => constant(allow({ granted: ["reader"] })),
				accepts: { 1: { events: { e0: "refuse" } } },
			}),
		);
		await host.load([{ name: "test", facet }], context);
		const current = await host.get(V2, {}, context);
		const older = host.hold(V1, {}, context);
		await waitFor(() => expect(older.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } }));
		expect([[...current.granted], [...older.granted]]).toEqual([["reader", "s1"], []]);
		await host.close(context);
	});
});
