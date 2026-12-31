// Adapted state, method, keyed member, and event bindings and their lifetime.

import { describe, expect, it } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context, withCancel } from "../../src/context/index.ts";
import {
	arr,
	type EventSource,
	event,
	evolve,
	int,
	keyed,
	local,
	method,
	nul,
	obj,
	str,
} from "../../src/contracts/index.ts";
import { defineDocument } from "../../src/documents/index.ts";
import { AdaptedMembers } from "../../src/host/adapted.ts";
import { EventNode } from "../../src/host/events.ts";
import { createHost, defineFacet, type FacetHost, type HostError } from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import {
	changesOf,
	delivered,
	expectCollected,
	flushed,
	instancesOf,
	metered,
	rejection,
	valuesOf,
} from "../support.ts";

/** v1: a list of texts, `add` taking a text and returning the count, `clear`, keyed notes of a title. */
const NotesV1 = local("app.notes", {
	version: 1,
	params: {},
	members: {
		items: arr(str()),
		add: method(obj({ text: str() }), int()),
		clear: method(),
		notes: keyed(obj({ title: str() })),
	},
});

/** v2: items carry a tag, `add` takes one and returns an object, `clear` is gone, notes have a body. */
const NotesV2 = evolve(NotesV1, (e) =>
	e
		.state("items", arr(obj({ text: str(), tag: str() })))
		.method("add", obj({ text: str(), tag: str() }), obj({ count: int() }))
		.removeMethod("clear")
		.keyed("notes", obj({ title: str(), body: str() })),
);

const Items = defineDocument("items", {
	schema: obj({ items: arr(obj({ text: str(), tag: str() })) }),
	version: 1,
	initial: () => ({ items: [] }),
});

const Notes = defineDocument("notes", {
	schema: obj({ title: str(), body: str() }),
	version: 1,
	initial: () => ({ title: "", body: "" }),
	keyed: true,
});

/** Serves `NotesV2`, accepting v1 consumers (`clear` replaced, or refused with `refuse`). */
function serveV2(h: FacetHost, refuse = false): void {
	h.serve(
		NotesV2,
		(_, self) => {
			const items = self.document(Items);
			const notes = self.document(Notes);
			return {
				items: self.derive([items], ([value]) => value.items),
				notes,
				add: async ({ text, tag }: { text: string; tag: string }, ctx: Context) => {
					await items.change((draft) => void draft.items.push({ text, tag }), ctx);
					await notes.change(
						text,
						(draft) => {
							draft.title = text;
							draft.body = tag;
						},
						ctx,
					);
					return { count: items.value.items.length };
				},
			};
		},
		{
			accepts: {
				1: {
					state: { items: (current) => current.map(({ text }) => text) },
					methods: {
						add: { args: (old) => ({ text: old.text, tag: "v1" }), result: (current) => current.count },
						clear: refuse ? "refuse" : { call: async () => null },
					},
					keyed: { notes: refuse ? "refuse" : (current) => ({ title: current.title }) },
				},
			},
		},
	);
}

describe("an older consumer of a provider's accepted version", () => {
	it("reads state mapped, with diffs per commit; its calls are mapped, including a removed method", async () => {
		const { telemetry, counts } = await metered();
		const host = createHost({ telemetry, onError: () => {} });
		await host.load([{ name: "@test/app", facet: defineFacet((h) => serveV2(h)) }], context);
		const old = await host.get(NotesV1, {}, context);
		const items = changesOf(await old.items.watch(context));
		expect(await old.add({ text: "a" }, context)).toBe(1);
		expect(await old.add({ text: "b" }, context)).toBe(2);
		await delivered();
		expect(items).toEqual([
			{ kind: "value", value: ["a"], ops: [["p", [], 0, 0, ["a"]]], retired: false },
			{ kind: "value", value: ["a", "b"], ops: [["p", [], 1, 0, ["b"]]], retired: false },
		]);
		// Once for the watch's first value, then once per commit: never per consumer or per read.
		expect(counts()["chord.contract.adapts"]).toBe(3);
		expect(old.items.value).toEqual(["a", "b"]);
		expect(counts()["chord.contract.adapts"]).toBe(3);
		expect(await old.clear(context)).toBeNull();
		await host.close(context);
	});

	it("is refused a binding whose member the provider refuses: it waits contract_mismatch", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: defineFacet((h) => serveV2(h, true)) }], context);
		const old = host.hold(NotesV1, {}, context);
		await flushed();
		expect(old.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { code: "contract_mismatch" } },
		});
		expect(await rejection(old.clear(context))).toMatchObject({ code: "contract_mismatch" });
		await host.close(context);
	});

	it("reads keyed members mapped per key: get, watch and a factory's at(key)", async () => {
		const View = local("app.view", { version: 1, params: { key: str() }, members: { title: str() } });
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@test/app", facet: defineFacet((h) => serveV2(h)) },
				{
					name: "@test/view",
					facet: defineFacet((h) =>
						h.serve(View, ({ key }, self) => {
							const note = self.get(NotesV1, {}).notes.at(key);
							return { title: self.derive([note], ([value]) => value.title) };
						}),
					),
				},
			],
			context,
		);
		const old = await host.get(NotesV1, {}, context);
		await old.add({ text: "a" }, context);
		expect(await old.notes.get("a", context)).toEqual({ title: "a" });
		const watch = (await old.notes.watch("a", context))!;
		expect(watch.value).toEqual({ title: "a" });
		const view = await host.get(View, { key: "a" }, context);
		expect(view.title.value).toBe("a");
		await host.close(context);
	});
});

describe("adapted members' lifetime (fix round 1)", () => {
	const adapted = instancesOf(AdaptedMembers, "member");

	it("drops an older version's adapted members when its last consumer leaves, while the object lives on", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: defineFacet((h) => serveV2(h)) }], context);
		const current = await host.get(NotesV2, {}, context);
		const from = adapted.length;
		const old = await host.get(NotesV1, {}, context);
		expect(old.items.value).toEqual([]);
		expect(adapted.length).toBeGreaterThan(from);
		// The older version's: those of the version shown stay while the object lives (the mappings read them).
		const older = adapted.slice(from).filter((ref) => ref.deref()?.version === 1);
		expect(older.length).toBeGreaterThan(0);
		old.release();
		await flushed();
		await expectCollected(...older);
		expect(current.state.value).toEqual({ kind: "live" });
		await host.close(context);
	});
});

describe("an older version's key at its reference's end (ERNDL-1536)", () => {
	// Astra, round 1: the end released the at(key) pin first, whose last-holder release read the key again after the
	// release had dropped the version's mapping.
	it("releasing the last v1 binding keeps the adapted key's last value for its live derive", async () => {
		const View = local("test.adapted-key", { version: 1, params: { key: str() }, members: { title: str() } });
		const host = createHost({ onError: () => {} });
		let release!: () => void;
		const facet = defineFacet((h) => {
			serveV2(h);
			h.serve(View, ({ key }, self) => {
				const dep = self.get(NotesV1, {});
				release = dep.release;
				const pin = dep.notes.at(key);
				return { title: self.derive([pin], ([value]) => value.title) };
			});
		});
		await host.load([{ name: "@test/app", facet }], context);
		try {
			const current = await host.get(NotesV2, {}, context);
			await current.add({ text: "a", tag: "tag" }, context);
			const view = await host.get(View, { key: "a" }, context);
			expect(view.title.value).toBe("a");
			release();
			expect([view.state.value.kind, view.title.value]).toEqual(["live", "a"]);
		} finally {
			await host.close(context);
		}
	});
});

describe('an older consumer keeps nothing of its instance\'s mapping (decision "References are the only indirection")', () => {
	const mappings = instancesOf(AdaptedMembers, "member");

	it("lets an ended instance's mapping derives go while the older reference waits with an open watch", async () => {
		const M1 = local("app.mapped.gc", { version: 1, params: {}, members: { n: int() } });
		const M2 = evolve(M1, (e) => e.state("n", obj({ value: int() })));
		const facet = defineFacet((h) =>
			h.serve(M2, () => ({ n: constant({ value: 4 }) }), { accepts: { 1: { state: { n: (v) => v.value } } } }),
		);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/mapped", facet }], context);
		const from = mappings.length;
		const old = await host.get(M1, {}, context);
		const calls = changesOf(await old.n.watch(context));
		const used = mappings.slice(from);
		expect(used.length).toBeGreaterThan(0);
		await host.reload([], context);
		await delivered();
		// Its last mapped value and the failure once; the instance's mapping went with it.
		expect([old.n.value, valuesOf(calls)]).toEqual([4, [{ failed: "app.mapped.gc is not served here" }]]);
		await expectCollected(...used);
		old.release();
		await host.close(context);
	});
});

describe("an instance's mapping detaches only what it made (final review)", () => {
	it("keeps an unchanged member, the instance's own derive, when the last older reference leaves (Astra)", async () => {
		const D1 = local("app.shared-derive", { version: 1, params: {}, members: { n: int(), set: method(int()) } });
		const D2 = evolve(D1, (e) => e.addState("extra", int()));
		const Counter = defineDocument("counter", { version: 1, schema: obj({ n: int() }), initial: () => ({ n: 1 }) });
		const facet = defineFacet((h) =>
			h.serve(
				D2,
				(_, self) => {
					const counter = self.document(Counter);
					const set = async (n: number, ctx: Context) => {
						await counter.change((draft) => {
							draft.n = n;
						}, ctx);
						return null;
					};
					return { n: self.derive([counter], ([c]) => c.n * 2), extra: constant(0), set };
				},
				{ accepts: { 1: {} } },
			),
		);
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@app/derive", facet }], context);
		const newer = await host.get(D2, {}, context);
		const older = await host.get(D1, {}, context);
		// v1 reads `n` unchanged: the instance's own derive, not a mapping.
		expect(older.n.value).toBe(2);
		const calls = changesOf(await newer.n.watch(context));
		older.release();
		await newer.set(3, context);
		await delivered();
		expect([newer.n.value, valuesOf(calls)]).toEqual([6, [6]]);
		newer.release();
		await host.close(context);
	});
});

describe('events of an older consumer (decision "Events: fire-and-forget members")', () => {
	const Sample = obj({ y: int() });

	/** v1: one event member; v2 adds a sample time to its values and a second member. */
	const TickerV1 = local("app.ticker", { version: 1, params: {}, members: { ticks: event(Sample) } });

	const TickerV2 = evolve(TickerV1, (e) => e.event("ticks", obj({ y: int(), t: int() })).addEvent("extra", Sample));

	/** Serves v2 accepting v1 with `ticks` mapped by `mapping` (counted in `calls`), or refused; its sources in `sources`. */
	async function ticker(mapping: ((current: { y: number; t: number }) => { y: number }) | "refuse") {
		const sources: EventSource<{ y: number; t: number }>[] = [];
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		const facet = defineFacet((h) =>
			h.serve(
				TickerV2,
				(_, self) => {
					const ticks = self.events<{ y: number; t: number }>();
					sources.push(ticks);
					return { ticks, extra: self.events() };
				},
				{ accepts: { 1: { events: { ticks: mapping } } } },
			),
		);
		await host.load([{ name: "@test/app", facet }], context);
		return { host, errors, emit: (y: number) => sources.at(-1)!.emit({ y, t: y * 10 }) };
	}

	it("get each value mapped by their version's mapping, once per emit for all of them", async () => {
		let calls = 0;
		const { host, emit } = await ticker(({ y }) => {
			calls++;
			return { y };
		});
		const seen: unknown[] = [];
		for (let reference = 0; reference < 3; reference++) {
			const old = await host.get(TickerV1, {}, context);
			await old.ticks.on(({ value }) => void seen.push(value), context);
		}
		const current = await host.get(TickerV2, {}, context);
		await current.ticks.on(({ value }) => void seen.push(value), context);
		emit(1);
		await flushed();
		expect(seen).toEqual([{ y: 1 }, { y: 1 }, { y: 1 }, { y: 1, t: 10 }]);
		expect(calls).toBe(1);
	});

	it("drop an emit only for their version when the mapping throws, reported once per failure episode, tried again next", async () => {
		const { host, emit, errors } = await ticker(({ y }) => {
			if (y < 0) throw new Error(`no ${y}`);
			return { y };
		});
		const old: unknown[] = [];
		const current: unknown[] = [];
		await (await host.get(TickerV1, {}, context)).ticks.on(({ value }) => void old.push(value.y), context);
		await (await host.get(TickerV2, {}, context)).ticks.on(({ value }) => void current.push(value.y), context);
		for (const y of [-1, -2, 3, -4]) {
			emit(y);
			await flushed();
		}
		expect(old).toEqual([3]);
		expect(current).toEqual([-1, -2, 3, -4]);
		expect(errors).toMatchObject([
			{
				kind: "event_mapping_failed",
				object: "app.ticker",
				member: "ticks",
				version: 1,
				error: { message: "no -1" },
			},
			{ kind: "event_mapping_failed", member: "ticks", version: 1, error: { message: "no -4" } },
		]);
	});

	it("are refused their binding when the provider refuses a changed event member", async () => {
		const { host } = await ticker("refuse");
		expect(await rejection(host.get(TickerV1, {}, context, { readyTimeout: 20 }))).toMatchObject({
			code: "contract_mismatch",
		});
		expect((await host.get(TickerV2, {}, context)).ticks).toBeDefined();
	});

	it("bind with a removed event member and receive none of it, the unchanged ones as they are", async () => {
		const PulseV1 = local("app.pulse", {
			version: 1,
			params: {},
			members: { beat: event(Sample), old: event(Sample) },
		});
		const PulseV2 = evolve(PulseV1, (e) => e.removeEvent("old"));
		const beats: EventSource<{ y: number }>[] = [];
		const host = createHost({ onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(
				PulseV2,
				(_, self) => {
					const beat = self.events<{ y: number }>();
					beats.push(beat);
					return { beat };
				},
				{ accepts: { 1: {} } },
			),
		);
		await host.load([{ name: "@test/app", facet }], context);
		const older = await host.get(PulseV1, {}, context);
		const seen: string[] = [];
		await older.beat.on(({ value }) => void seen.push(`beat ${value.y}`), context);
		await older.old.on(({ value }) => void seen.push(`old ${value.y}`), context);
		beats.at(-1)!.emit({ y: 1 });
		await flushed();
		expect(seen).toEqual(["beat 1"]);
		expect(older.state.value).toEqual({ kind: "live" });
	});

	it("keep no mapping once their version's last reference left (GC)", async () => {
		const { host, emit } = await ticker(({ y }) => ({ y }));
		const made = clearedNodes.length;
		const old = await host.get(TickerV1, {}, context);
		await old.ticks.on(() => {}, context);
		emit(1);
		await flushed();
		old.release();
		await flushed();
		const dropped = clearedNodes.slice(made);
		expect(dropped.length).toBeGreaterThan(0);
		await expectCollected(...dropped);
		emit(2);
		await flushed();
	});
});

describe("replacement call context", () => {
	it("passes its call's context on: the current method runs with the handler's", async () => {
		const ClockV1 = local("app.clock", { version: 1, params: {}, members: { legacy: method(str(), str()) } });
		const ClockV2 = evolve(ClockV1, (e) => e.removeMethod("legacy").addMethod("now", nul(), str()));
		const host = createHost({ onError: () => {} });
		const facet = defineFacet((h) =>
			h.serve(ClockV2, () => ({ now: async (ctx) => ctx.trace("now", {}, async () => "ok") }), {
				accepts: {
					1: {
						methods: {
							legacy: {
								call: (mode, ctx, current) => {
									if (mode === "direct") return current.now(ctx);
									// Never called: a context of its own would lack the handler's `trace`.
									// @ts-expect-error: `current`'s methods take the call's own context
									return current.now(withCancel(ctx).context);
								},
							},
						},
					},
				},
			}),
		);
		await host.load([{ name: "@test/clock", facet }], context);
		const old = await host.get(ClockV1, {}, context);
		expect(await old.legacy("direct", context)).toBe("ok");
		await host.close(context);
	});
});

/** Every event node cleared in this file (a mapping dropped, an instance ended), weakly. */
const clearedNodes = instancesOf(EventNode, "clear");
