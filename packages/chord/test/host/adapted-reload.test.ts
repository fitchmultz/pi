// Adapted state and watches across reload, refusal, removal, and rollback.

import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { evolve, int, local, obj } from "../../src/contracts/index.ts";
import { createHost, defineFacet } from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import { changesOf, delivered, expectCollected, flushed, valuesOf } from "../support.ts";

describe("reload: adapted members follow the provider's topology (fix round 1)", () => {
	it("maps existing local watches when the consumer's current version becomes an accepted older one", async () => {
		const V1 = local("sol.state", { version: 1, params: {}, members: { x: int() } });
		const V2 = evolve(V1, (e) => e.state("x", obj({ n: int() })));
		const host = createHost({ onError: () => {} });
		try {
			await host.load(
				[{ name: "@sol/state", facet: defineFacet((h) => h.serve(V1, () => ({ x: constant(1) }))) }],
				context,
			);
			const old = await host.get(V1, {}, context);
			const calls = changesOf(await old.x.watch(context));
			await host.reload(
				[
					{
						name: "@sol/state",
						facet: defineFacet((h) =>
							h.serve(V2, () => ({ x: constant({ n: 7 }) }), {
								accepts: { 1: { state: { x: (value) => value.n } } },
							}),
						),
					},
				],
				context,
			);
			(await host.get(V2, {}, context)).release();
			await delivered();
			expect(valuesOf(calls)).toEqual([7]);
		} finally {
			await host.close(context);
		}
	});

	it("rebuilds an existing adapted member's dependencies when a later provider removes that member", async () => {
		const V1 = local("sol.removed-member", { version: 1, params: {}, members: { x: int() } });
		const V2 = evolve(V1, (e) => e.state("x", obj({ n: int() })));
		const V3 = evolve(V2, (e) => e.removeState("x").addState("y", int()));
		const host = createHost({ onError: () => {} });
		try {
			await host.load(
				[
					{
						name: "@sol/state",
						facet: defineFacet((h) =>
							h.serve(V2, () => ({ x: constant({ n: 2 }) }), {
								accepts: { 1: { state: { x: (value) => value.n } } },
							}),
						),
					},
				],
				context,
			);
			const old = await host.get(V1, {}, context);
			expect(old.x.value).toBe(2);
			await host.reload(
				[
					{
						name: "@sol/state",
						facet: defineFacet((h) =>
							h.serve(V3, () => ({ y: constant(7) }), {
								accepts: {
									1: { state: { x: (state) => state.y } },
									2: { state: { x: (state) => ({ n: state.y }) } },
								},
							}),
						),
					},
				],
				context,
			);
			(await host.get(V3, {}, context)).release();
			expect(old.state.value.kind).toBe("live");
			expect(old.x.value).toBe(7);
		} finally {
			await host.close(context);
		}
	});
});

describe("reload: adapted members publish one coherent frame (fix round 1)", () => {
	it("does not publish the new mapping applied to the old attempt's state", async () => {
		const V1 = local("astra.atomic", { version: 1, params: {}, members: { n: int() } });
		const V2 = evolve(V1, (e) => e.state("n", int()));
		const facet = (n: number, factor: number) =>
			defineFacet((h) =>
				h.serve(V2, () => ({ n: constant(n) }), { accepts: { 1: { state: { n: (v) => v * factor } } } }),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@astra/atomic", facet: facet(2, 2) }], context);
		const old = await host.get(V1, {}, context);
		const watch = await old.n.watch(context);
		const changes = changesOf(watch);
		await delivered();
		expect(old.n.value).toBe(4);
		await host.reload([{ name: "@astra/atomic", facet: facet(3, 3) }], context);
		await flushed();
		await delivered();
		const values = changes.map((call) => (call.kind === "value" ? call.value : "failed"));
		await watch.stop();
		old.release();
		await host.close(context);
		expect(values).toEqual([9]);
	});

	it("never computes a new accepted-version mapping over the old provider shape", async () => {
		const V1 = local("sol.mapping-publication", { version: 1, params: {}, members: { x: int() } });
		const V2 = evolve(V1, (e) => e.state("x", obj({ n: int() })));
		const V3 = evolve(V2, (e) => e.state("x", obj({ wrapped: obj({ n: int() }) })));
		const host = createHost({ onError: () => {} });
		try {
			await host.load(
				[
					{
						name: "@sol/state",
						facet: defineFacet((h) =>
							h.serve(V2, () => ({ x: constant({ n: 2 }) }), {
								accepts: { 1: { state: { x: (value) => value.n } } },
							}),
						),
					},
				],
				context,
			);
			const old = await host.get(V1, {}, context);
			const calls = changesOf(await old.x.watch(context));
			await host.reload(
				[
					{
						name: "@sol/state",
						facet: defineFacet((h) =>
							h.serve(V3, () => ({ x: constant({ wrapped: { n: 7 } }) }), {
								accepts: {
									1: { state: { x: (value) => value.wrapped.n } },
									2: { state: { x: (value) => value.wrapped } },
								},
							}),
						),
					},
				],
				context,
			);
			(await host.get(V3, {}, context)).release();
			await delivered();
			expect(valuesOf(calls)).toEqual([7]);
		} finally {
			await host.close(context);
		}
	});
});

describe("reload: an older consumer across a removal (fix round 1)", () => {
	it("keeps an older watch open and heals it after the type is served again", async () => {
		const V1 = local("sol.older-removal", { version: 1, params: {}, members: { x: int() } });
		const V2 = evolve(V1, (e) => e.state("x", obj({ n: int() })));
		const facet = (n: number) =>
			defineFacet((h) =>
				h.serve(V2, () => ({ x: constant({ n }) }), { accepts: { 1: { state: { x: (value) => value.n } } } }),
			);
		const host = createHost({ onError: () => {} });
		try {
			await host.load([{ name: "@sol/older", facet: facet(1) }], context);
			const old = await host.get(V1, {}, context);
			const watch = await old.x.watch(context);
			const calls = changesOf(watch);
			await host.reload([], context);
			await host.reload([{ name: "@sol/older", facet: facet(7) }], context);
			(await host.get(V2, {}, context)).release();
			await delivered();
			// The removal's failure once, then the re-served value, whole.
			expect(valuesOf(calls)).toEqual([{ failed: "sol.older-removal is not served here" }, 7]);
		} finally {
			await host.close(context);
		}
	});
});

describe("reload: a version refusal keeps the waiting reference's last values (fix round 2)", () => {
	const V1 = local("app.version.return", { version: 1, params: {}, members: { n: int() } });
	const V2 = evolve(V1, (e) => e.state("n", obj({ value: int() })));
	const accepted = (value: number) =>
		defineFacet((h) =>
			h.serve(V2, () => ({ n: constant({ value }) }), { accepts: { 1: { state: { n: (v) => v.value } } } }),
		);
	const refused = defineFacet((h) => h.serve(V2, () => ({ n: constant({ value: 2 }) })));

	it("keeps an older watch open while its version is refused and heals it when it is accepted again (Astra)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/version", facet: accepted(4) }], context);
		const old = await host.get(V1, {}, context);
		const watch = await old.n.watch(context);
		const calls = changesOf(watch);
		let closed = false;
		watch.closed
			.then(() => {
				closed = true;
			})
			.catch(() => {});
		await host.reload([{ name: "@app/version", facet: refused }], context);
		await delivered();
		expect(old.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		// Its last mapped value, read directly too.
		expect([watch.value, old.n.value]).toEqual([4, 4]);
		await host.reload([{ name: "@app/version", facet: accepted(9) }], context);
		await delivered();
		expect({ closed, watch: watch.value, read: old.n.value, last: valuesOf(calls).at(-1) }).toEqual({
			closed: false,
			watch: 9,
			read: 9,
			last: 9,
		});
		old.release();
		await host.close(context);
	});

	it("heals a watch of the previous current version once a later provider accepts it (Sol)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/version", facet: defineFacet((h) => h.serve(V1, () => ({ n: constant(1) }))) }],
			context,
		);
		const old = await host.get(V1, {}, context);
		const calls = changesOf(await old.n.watch(context));
		await host.reload([{ name: "@app/version", facet: refused }], context);
		(await host.get(V2, {}, context)).release();
		expect(old.state.value.kind).toBe("failed");
		await host.reload([{ name: "@app/version", facet: accepted(3) }], context);
		(await host.get(V2, {}, context)).release();
		await delivered();
		expect(old.state.value.kind).toBe("live");
		expect(valuesOf(calls).at(-1)).toBe(3);
		old.release();
		await host.close(context);
	});
});

describe("reload: watches of one version across a rollback (fix round 2)", () => {
	it("keeps both generations of v1 watches after v1 to v2 to v1 to v2 (Sol)", async () => {
		const V1 = local("app.rollback", { version: 1, params: {}, members: { x: int() } });
		const V2 = evolve(V1, (e) => e.state("x", obj({ n: int() })));
		const v1 = (n: number) => defineFacet((h) => h.serve(V1, () => ({ x: constant(n) })));
		const v2 = (n: number) =>
			defineFacet((h) =>
				h.serve(V2, () => ({ x: constant({ n }) }), { accepts: { 1: { state: { x: (value) => value.n } } } }),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/rollback", facet: v1(1) }], context);
		const first = await host.get(V1, {}, context);
		const firstCalls = changesOf(await first.x.watch(context));
		await host.reload([{ name: "@app/rollback", facet: v2(2) }], context);
		(await host.get(V2, {}, context)).release();
		await host.reload([{ name: "@app/rollback", facet: v1(3) }], context);
		const second = await host.get(V1, {}, context);
		const secondCalls = changesOf(await second.x.watch(context));
		await host.reload([{ name: "@app/rollback", facet: v2(4) }], context);
		(await host.get(V2, {}, context)).release();
		await delivered();
		expect(valuesOf(firstCalls)).toEqual([2, 3, 4]);
		expect(valuesOf(secondCalls)).toEqual([4]);
		expect(second.x.value).toBe(4);
		first.release();
		second.release();
		await host.close(context);
	});
});

describe("reload: an older consumer's reads while its type is removed (fix round 2)", () => {
	const V1 = local("app.removed.value", { version: 1, params: {}, members: { n: int(), gone: int() } });
	const V2 = evolve(V1, (e) => e.state("n", obj({ value: int() })).removeState("gone"));
	const facet = defineFacet((h) =>
		h.serve(V2, () => ({ n: constant({ value: 5 }) }), {
			accepts: { 1: { state: { n: (v) => v.value, gone: (state) => state.n.value + 1 } } },
		}),
	);

	it("reads its last mapped value, not the provider's raw shape, a member read before or not (Astra)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/removed", facet }], context);
		const old = await host.get(V1, {}, context);
		expect(old.n.value).toBe(5);
		await host.reload([], context);
		// `gone` was never read before the removal: the current version has no such member.
		expect({ n: old.n.value, gone: old.gone.value }).toEqual({ n: 5, gone: 6 });
		old.release();
		await host.close(context);
	});
});

describe("reload: an older consumer's first read during a parked restart (fix round 2)", () => {
	it("maps with the provider whose attempt is shown until the new one goes live (Sol)", async () => {
		const V1 = local("app.lazy", { version: 1, params: {}, members: { x: int() } });
		const V2 = evolve(V1, (e) => e.state("x", obj({ n: int() })));
		const Missing = local("app.lazy.missing", { version: 1, params: {}, members: {} });
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/lazy", facet: defineFacet((h) => h.serve(V1, () => ({ x: constant(1) }))) }],
			context,
		);
		const old = await host.get(V1, {}, context);
		// Nothing read before the reload: the first read comes while the new attempt parks on a missing dependency.
		const v2 = defineFacet((h) =>
			h.serve(
				V2,
				(_, self) => {
					self.get(Missing, {});
					return { x: constant({ n: 7 }) };
				},
				{ accepts: { 1: { state: { x: (value) => value.n } } } },
			),
		);
		await host.reload([{ name: "@app/lazy", facet: v2 }], context);
		await delivered();
		expect(old.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		expect(old.x.value).toBe(1);
		const calls = changesOf(await old.x.watch(context));
		await host.reload(
			[
				{ name: "@app/lazy", facet: v2 },
				{ name: "@app/missing", facet: defineFacet((h) => h.serve(Missing, () => ({}))) },
			],
			context,
		);
		await delivered();
		expect(old.state.value).toEqual({ kind: "live" });
		expect([old.x.value, valuesOf(calls).at(-1)]).toEqual([7, 7]);
		old.release();
		await host.close(context);
	});
});

describe("reload: references keep last values through refusal and rollback", () => {
	it("reads an older member never read before at its last mapped value after a refusal (Astra)", async () => {
		const State1 = local("app.waiting.state", { version: 1, params: {}, members: { n: int() } });
		const State2 = evolve(State1, (e) => e.state("n", obj({ value: int() })));
		const serve = (value: number, accepts: boolean) =>
			defineFacet((h) =>
				h.serve(
					State2,
					() => ({ n: constant({ value }) }),
					accepts ? { accepts: { 1: { state: { n: (v) => v.value } } } } : {},
				),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/state", facet: serve(4, true) }], context);
		const old = await host.get(State1, {}, context);
		await host.reload([{ name: "@app/state", facet: serve(9, false) }], context);
		await flushed();
		expect(old.n.value).toBe(4);
		old.release();
		await host.close(context);
	});

	it("follows a newer consumer through two rollbacks, its last value kept while refused (Sol)", async () => {
		const X1 = local("app.waiting.rollback", { version: 1, params: {}, members: { x: int() } });
		const X2 = evolve(X1, (e) => e.state("x", obj({ n: int() })));
		const v1 = (n: number) => defineFacet((h) => h.serve(X1, () => ({ x: constant(n) })));
		const v2 = (n: number) =>
			defineFacet((h) =>
				h.serve(X2, () => ({ x: constant({ n }) }), { accepts: { 1: { state: { x: (value) => value.n } } } }),
			);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/rollback", facet: v2(1) }], context);
		const held = await host.get(X2, {}, context);
		const calls = changesOf(await held.x.watch(context));
		for (const [back, ahead] of [
			[2, 3],
			[4, 5],
		] as const) {
			// A v1 provider cannot serve the v2 consumer: it waits with its source, then takes it back.
			await host.reload([{ name: "@app/rollback", facet: v1(back) }], context);
			await delivered();
			expect(held.state.value.kind).toBe("failed");
			await host.reload([{ name: "@app/rollback", facet: v2(ahead) }], context);
			(await host.get(X2, {}, context)).release();
			await delivered();
		}
		// Each refusal's failure once, then each return's value, whole.
		const refused = { failed: "app.waiting.rollback v2 is not served here" };
		expect([held.x.value, valuesOf(calls)]).toEqual([{ n: 5 }, [refused, { n: 3 }, refused, { n: 5 }]]);
		held.release();
		await host.close(context);
	});
});

describe("reload: a released reference's last values go with it while another version waits (fix round 4)", () => {
	it("drops a removed version's mapped value when its last request leaves while another version waits (Astra)", async () => {
		const H1 = local("app.waiting.versions", {
			version: 1,
			params: { id: int() },
			members: { n: obj({ mapped: int() }) },
		});
		const H2 = evolve(H1, (e) => e.state("n", obj({ raw: int() })));
		const facet = defineFacet((h) =>
			h.serve(H2, () => ({ n: constant({ raw: 7 }) }), {
				accepts: { 1: { state: { n: (v) => ({ mapped: v.raw }) } } },
			}),
		);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/versions", facet }], context);
		const newer = await host.get(H2, { id: 1 }, context);
		// Both versions wait with their last values; v1's reference is released, v2's stays. The released reference is
		// not kept here: the last state it keeps goes with it, and the host keeps nothing of that version.
		const mapped = await (async () => {
			const older = await host.get(H1, { id: 1 }, context);
			const value = new WeakRef(older.n.value);
			await host.reload([], context);
			older.release();
			return value;
		})();
		await flushed();
		await expectCollected(mapped);
		expect(newer.n.value).toEqual({ raw: 7 });
		newer.release();
		await host.close(context);
	});

	it("drops a refused version's snapshot when its last request leaves while an older one waits (Sol)", async () => {
		const G1 = local("app.waiting.chain", { version: 1, params: {}, members: { x: obj({ n: int() }) } });
		const G2 = evolve(G1, (e) => e.state("x", obj({ n: int() })));
		const G3 = evolve(G2, (e) => e.state("x", obj({ n: int() })));
		const serve = (contract: typeof G1 | typeof G2 | typeof G3, n: number) =>
			defineFacet((h) => h.serve(contract, () => ({ x: constant({ n }) })));
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/chain", facet: serve(G1, 1) }], context);
		const first = await host.get(G1, {}, context);
		await host.reload([{ name: "@app/chain", facet: serve(G2, 2) }], context);
		// v3 accepts neither: both wait; v2's last request leaves (its reference is not kept here), v1's stays.
		const snapshot = await (async () => {
			const second = await host.get(G2, {}, context);
			const value = new WeakRef(second.x.value);
			await host.reload([{ name: "@app/chain", facet: serve(G3, 3) }], context);
			(await host.get(G3, {}, context)).release();
			second.release();
			return value;
		})();
		await delivered();
		expect(first.state.value.kind).toBe("failed");
		await expectCollected(snapshot);
		first.release();
		await host.close(context);
	});
});

describe("reload: a reference that never had values reads none during a parked restart (fix round 4)", () => {
	it("has a newer reference read nothing during a parked restart, its watch waiting, then the new instance's values (Sol)", async () => {
		const N1 = local("app.unshown", { version: 1, params: {}, members: { x: int() } });
		const N2 = evolve(N1, (e) => e.state("x", obj({ n: int() })));
		const Missing = local("app.unshown.missing", { version: 1, params: {}, members: {} });
		const v2 = defineFacet((h) =>
			h.serve(
				N2,
				(_, self) => {
					self.get(Missing, {});
					return { x: constant({ n: 7 }) };
				},
				{ accepts: { 1: { state: { x: (value) => value.n } } } },
			),
		);
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/unshown", facet: defineFacet((h) => h.serve(N1, () => ({ x: constant(1) }))) }],
			context,
		);
		const old = await host.get(N1, {}, context);
		await host.reload([{ name: "@app/unshown", facet: v2 }], context);
		const newer = host.hold(N2, {}, context);
		expect(newer.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		// The restart parks: the shown values are v1's; a v2 reference never had values, never v1's shape: its read throws
		// the parked restart's failure.
		expect(old.x.value).toBe(1);
		expect(() => newer.x.value).toThrow(expect.objectContaining({ code: "unavailable" }));
		// A watch waits for its first values through the failure (Opus G3).
		const waiting = newer.x.watch(context);
		await host.reload(
			[
				{ name: "@app/unshown", facet: v2 },
				{ name: "@app/missing", facet: defineFacet((h) => h.serve(Missing, () => ({}))) },
			],
			context,
		);
		await delivered();
		expect(newer.state.value).toEqual({ kind: "live" });
		expect([newer.x.value, old.x.value]).toEqual([{ n: 7 }, 7]);
		expect([(await waiting).value, (await newer.x.watch(context)).value]).toEqual([{ n: 7 }, { n: 7 }]);
		newer.release();
		old.release();
		await host.close(context);
	});
});

describe("reload: a reference reads its last value while its version's return parks (fix round 5)", () => {
	it("reads the last value its surviving watch shows after v2 to v1 to a parked v2 (Sol)", async () => {
		const R1 = local("app.return", { version: 1, params: {}, members: { x: int() } });
		const R2 = evolve(R1, (e) => e.state("x", obj({ n: int() })));
		const Missing = local("app.return.missing", { version: 1, params: {}, members: {} });
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/return", facet: defineFacet((h) => h.serve(R2, () => ({ x: constant({ n: 7 }) }))) }],
			context,
		);
		const ref = await host.get(R2, {}, context);
		const watch = await ref.x.watch(context);
		watch.start(async () => {});
		// A v1 provider cannot serve v2: the reference waits with its last value.
		await host.reload(
			[{ name: "@app/return", facet: defineFacet((h) => h.serve(R1, () => ({ x: constant(1) }))) }],
			context,
		);
		expect(ref.x.value).toEqual({ n: 7 });
		// v2 is served again but its restart parks: the sources taken back are v2's own, shown before.
		const parked = defineFacet((h) =>
			h.serve(R2, (_, self) => {
				self.get(Missing, {});
				return { x: constant({ n: 9 }) };
			}),
		);
		await host.reload([{ name: "@app/return", facet: parked }], context);
		await delivered();
		expect([watch.value, ref.x.value, (await ref.x.watch(context)).value]).toEqual([{ n: 7 }, { n: 7 }, { n: 7 }]);
		ref.release();
		await host.close(context);
	});
});

describe("reload: one rule for reads and watches across a new object (fix round 6)", () => {
	const Type = local("app.successor", { version: 1, params: {}, members: { x: int() } });
	const Missing = local("app.successor.missing", { version: 1, params: {}, members: {} });

	it("reads the last value its watch shows while the re-served object parks (Sol)", async () => {
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/successor", facet: defineFacet((h) => h.serve(Type, () => ({ x: constant(7) }))) }],
			context,
		);
		const ref = await host.get(Type, {}, context);
		const watch = await ref.x.watch(context);
		watch.start(async () => {});
		await host.reload([], context);
		expect(ref.x.value).toBe(7);
		// Re-served: a new object, which parks before any instance of it went live: the reference keeps its last value.
		const parked = defineFacet((h) =>
			h.serve(Type, (_, self) => {
				self.get(Missing, {});
				return { x: constant(9) };
			}),
		);
		await host.reload([{ name: "@app/successor", facet: parked }], context);
		await delivered();
		expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		expect([watch.value, ref.x.value]).toEqual([7, 7]);
		ref.release();
		await host.close(context);
	});

	it("opens a new watch at its last value while the re-served object's native opens (Sol)", async () => {
		const gate = Promise.withResolvers<number>();
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/successor", facet: defineFacet((h) => h.serve(Type, () => ({ x: constant(7) }))) }],
			context,
		);
		const ref = await host.get(Type, {}, context);
		await host.reload([], context);
		const opening = defineFacet((h) =>
			h.serve(Type, (_, self) => {
				self.open(
					async () => gate.promise,
					() => {},
				);
				return { x: constant(9) };
			}),
		);
		const reloading = host.reload([{ name: "@app/successor", facet: opening }], context);
		await delivered();
		expect(ref.state.value.kind).toBe("loading");
		expect(ref.x.value).toBe(7);
		// At once, not after hydration: the source of its version exists.
		const watch = await ref.x.watch(context);
		expect(watch.value).toBe(7);
		const calls = changesOf(watch);
		gate.resolve(1);
		await reloading;
		await delivered();
		expect(valuesOf(calls).at(-1)).toBe(9);
		ref.release();
		await host.close(context);
	});
});

describe("reload: an older version only a pending provider maps has no values yet (fix round 7)", () => {
	const A1 = local("app.pending.accept", { version: 1, params: {}, members: { x: int() } });
	const A2 = evolve(A1, (e) => e.state("x", obj({ n: int() })));
	const A3 = evolve(A2, (e) => e.state("x", obj({ wrapped: obj({ n: int() }) })));

	/** v2 shown (no accepts for v1), a reload to v3 (accepting v1 and v2) gated on a native; a new v1 hold, loading. */
	async function pending() {
		const gate = Promise.withResolvers<number>();
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/accept", facet: defineFacet((h) => h.serve(A2, () => ({ x: constant({ n: 2 }) }))) }],
			context,
		);
		const v3 = defineFacet((h) =>
			h.serve(
				A3,
				(_, self) => {
					self.open(
						async () => gate.promise,
						() => {},
					);
					return { x: constant({ wrapped: { n: 7 } }) };
				},
				{
					accepts: {
						1: { state: { x: (value) => value.wrapped.n } },
						2: { state: { x: (value) => value.wrapped } },
					},
				},
			),
		);
		const reloading = host.reload([{ name: "@app/accept", facet: v3 }], context);
		await delivered();
		return { host, ref: host.hold(A1, {}, context), gate, reloading };
	}

	it("has no readable value and opens no watch until the accepting provider is live", async () => {
		const { host, ref, gate, reloading } = await pending();
		expect(ref.state.value.kind).toBe("loading");
		expect(() => ref.x.value).toThrow(expect.objectContaining({ code: "not_ready" }));
		let opened = false;
		const opening = ref.x.watch(context).then((watch) => {
			opened = true;
			return watch;
		});
		await delivered();
		expect(opened).toBe(false);
		gate.resolve(1);
		await reloading;
		expect([(await opening).value, ref.x.value]).toEqual([7, 7]);
		ref.release();
		await host.close(context);
	});
});
