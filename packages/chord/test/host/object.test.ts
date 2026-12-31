// Object identity, activation, and old work draining across reloads.

import { describe, expect, it, vi } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context, withoutAbortSignal } from "../../src/context/index.ts";
import { arr, evolve, int, local, method, obj, str } from "../../src/contracts/index.ts";
import { broken, ChordError } from "../../src/data/index.ts";
import { defineDocument, type SingletonHandle } from "../../src/documents/index.ts";
import { CALL_CHAIN } from "../../src/host/call-chain.ts";
import {
	type Ctx,
	createHost,
	defineFacet,
	type FacetHost,
	type Host,
	type HostError,
	type Reference,
	type Self,
	type StoreSelf,
	untilAborted,
} from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { defineJob } from "../../src/jobs/index.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { constant, type Watchable } from "../../src/state/index.ts";
import { query } from "../../src/store/query.ts";
import { defineTable } from "../../src/store/table.ts";
import {
	changesOf,
	deferred,
	delivered,
	expectCollected,
	failLive,
	fakeTimers,
	flushed,
	holdNextCommit,
	instancesOf,
	loaded,
	memoryStore,
	metered,
	must,
	rejection,
	restartable,
	StoreRestartable,
	storeRestartable,
	valuesOf,
} from "../support.ts";
import {
	COUNTER,
	Core,
	flaky,
	List,
	Page,
	Pure,
	reloadApp,
	Store,
	Svc,
	servePure,
	serveStore,
} from "./fixtures/object.ts";

describe("identity and lifetime", () => {
	it("one object per params key; a params type lives from its first get to its last release", async () => {
		const factory = vi.fn(({ id }: { id: number }, self: Self) => {
			const store = self.get(Store, {});
			return {
				label: self.derive([store.count], ([count]) => `${id}: ${count}`),
				slow: async () => null,
			};
		});
		const { host } = await loaded((h) => {
			h.serve(Store, (_, self) => serveStore(self));
			h.serve(Page, factory);
		});
		const [a, b, c] = await Promise.all([
			host.get(Page, { id: 1 }, context),
			host.get(Page, { id: 1 }, context),
			host.get(Page, { id: 2 }, context),
		]);
		expect(factory).toHaveBeenCalledTimes(2);
		const watch = await a.label.watch(context);
		a.release();
		expect(b.label.value).toBe("1: 0");
		b.release();
		expect(await watch.closed).toEqual({ kind: "ended" });
		const again = await host.get(Page, { id: 1 }, context);
		expect(factory).toHaveBeenCalledTimes(3);
		expect([again.label.value, c.label.value]).toEqual(["1: 0", "2: 0"]);
	});

	it("keeps a type with empty params across releases", async () => {
		const factory = vi.fn((_: object, self: Self) => serveStore(self));
		const { host } = await loaded((h) => h.serve(Store, factory));
		const first = await host.get(Store, {}, context);
		await first.add({ text: "milk" }, context);
		first.release();
		const second = await host.get(Store, {}, context);
		expect(second.count.value).toBe(1);
		expect(factory).toHaveBeenCalledTimes(1);
	});

	it("drops an ended object's documents and detaches its derives from other objects' members", async () => {
		const telemetry = await metered();
		const { host } = await loaded(
			(h) => {
				h.serve(Store, (_, self) => serveStore(self));
				h.serve(Page, ({ id }, self) => ({
					label: self.derive([self.get(Store, {}).count], ([count]) => `${id}: ${count}`),
					slow: async () => null,
				}));
			},
			{ telemetry: telemetry.telemetry },
		);
		const store = await host.get(Store, {}, context);
		const page = await host.get(Page, { id: 1 }, context);
		const watch = await page.label.watch(context);
		page.release();
		expect(await watch.closed).toEqual({ kind: "ended" });
		const before = telemetry.counts()["chord.derive.computes"];
		await store.add({ text: "x" }, context);
		expect(telemetry.counts()["chord.derive.computes"]).toBe(before);
	});
});

describe('calls for a reference (decision "References share one wire hold")', () => {
	it("run as the reference's binding's caller; a local object keeps no replica counts", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const Who = local("app.who", { version: 1, params: {}, members: { who: method(str(), str()) } });
		const owner = { kind: "owner" } as const;
		const host = createHost<typeof owner>({ principal: owner, onError: () => {} });
		await host.load(
			[
				{
					name: "@test/who",
					facet: defineFacet<typeof owner>((h) =>
						h.serve(Who, () => ({
							who: async (_, ctx) => ctx.principal?.kind ?? "none",
						})),
					),
				},
			],
			context,
		);
		const who = await host.get(Who, {}, context);
		expect(await who.who("?", context)).toBe("owner");
		const object = attempted.map((ref) => ref.deref()).find((each) => each?.label === "app.who")!;
		expect(object.generationOf()).toBeUndefined();
		await host.close(context);
	});
});

describe("retries", () => {
	fakeTimers();

	it("retry a transient failure after 1 s, doubling up to 60 s, and start over after a success", async () => {
		const { times, factory } = flaky((attempt) => attempt <= 8 || attempt === 10);
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const got = host.get(Svc, { id: 1 }, context, { readyTimeout: 1_000_000 });
		await vi.advanceTimersByTimeAsync(183_000);
		(await got).release();
		expect(times).toEqual([0, 1000, 3000, 7000, 15000, 31000, 63000, 123000, 183000]);
		// The success deleted the backoff: a new object tries at once and waits 1 s after its failure.
		const again = host.get(Svc, { id: 1 }, context);
		await vi.advanceTimersByTimeAsync(1000);
		expect((await again).n.value).toBe(11);
		expect(times.slice(9)).toEqual([183000, 184000]);
	});

	it("share one attempt among concurrent gets", async () => {
		const { times, factory } = flaky(() => false);
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const refs = await Promise.all([1, 2, 3].map(() => host.get(Svc, { id: 1 }, context)));
		expect([times, refs.map(({ n }) => n.value)]).toEqual([[0], [1, 1, 1]]);
	});

	it("never retry a broken failure; a new object after its end tries at once", async () => {
		const bug = vi.fn(() => {
			throw new Error("bug");
		});
		const { host } = await loaded((h) => {
			h.serve(Svc, bug);
			h.serve(Core, bug);
		});
		expect(await rejection(host.get(Svc, { id: 1 }, context))).toEqual({
			code: "unavailable",
			message: "app.svc(1): bug",
		});
		await vi.advanceTimersByTimeAsync(120_000);
		expect(bug).toHaveBeenCalledTimes(2);
		expect(await rejection(host.get(Core, {}, context))).toEqual({ code: "unavailable", message: "app.core: bug" });
		await expect(host.get(Svc, { id: 1 }, context)).rejects.toThrow("bug");
		expect(bug).toHaveBeenCalledTimes(3);
	});

	it("end a failed object with its last reference; its backoff entry expires on its own", async () => {
		const { times, factory } = flaky(() => true);
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const first = rejection(host.get(Svc, { id: 1 }, context, { readyTimeout: 500 }));
		await vi.advanceTimersByTimeAsync(500);
		expect(await first).toEqual({ code: "unavailable", message: "app.svc(1): offline" });
		await vi.advanceTimersByTimeAsync(4500);
		expect([times, vi.getTimerCount()]).toEqual([[0], 0]);
		// The entry expired: a new object tries at once and its window starts over at 1 s.
		const second = rejection(host.get(Svc, { id: 1 }, context, { readyTimeout: 1500 }));
		await vi.advanceTimersByTimeAsync(1500);
		await second;
		expect(times).toEqual([0, 5000, 6000]);
	});

	it("make a get right after a failure wait for the scheduled retry", async () => {
		const { times, factory } = flaky((attempt) => attempt === 1);
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const first = rejection(host.get(Svc, { id: 1 }, context, { readyTimeout: 500 }));
		await vi.advanceTimersByTimeAsync(500);
		await first;
		const second = host.get(Svc, { id: 1 }, context);
		await vi.advanceTimersByTimeAsync(499);
		expect(times).toEqual([0]);
		await vi.advanceTimersByTimeAsync(1);
		expect((await second).n.value).toBe(2);
		expect(times).toEqual([0, 1000]);
	});

	it("start a new instance only after the previous one closed", async () => {
		const closing = Promise.withResolvers<void>();
		const factory = vi.fn((_: { id: number }, self: Self) => {
			self.open(
				async () => null,
				() => closing.promise,
			);
			return { n: constant(factory.mock.calls.length) };
		});
		const { host } = await loaded((h) => h.serve(Svc, factory));
		(await host.get(Svc, { id: 1 }, context)).release();
		const again = host.get(Svc, { id: 1 }, context);
		await flushed();
		expect(factory).toHaveBeenCalledTimes(1);
		closing.resolve();
		expect((await again).n.value).toBe(2);
	});
});

describe("ref.retry()", () => {
	fakeTimers();

	it("skips a transient failure's backoff window: an attempt now", async () => {
		const { times, factory } = flaky((attempt) => attempt === 1);
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const svc = host.hold(Svc, { id: 1 }, context);
		await flushed();
		expect(svc.state.value.kind).toBe("failed");
		vi.advanceTimersByTime(200);
		svc.retry();
		await flushed();
		expect([times, svc.state.value, svc.n.value]).toEqual([[0, 200], { kind: "live" }, 2]);
	});

	it("starts an object waiting for its identity's backoff window at once", async () => {
		const { times, factory } = flaky((attempt) => attempt === 1);
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const first = host.hold(Svc, { id: 1 }, context);
		await flushed();
		// The failed object ends with its reference; its identity's window (1 s) still runs.
		first.release();
		vi.advanceTimersByTime(100);
		const second = host.hold(Svc, { id: 1 }, context);
		await flushed();
		expect([times, second.state.value]).toEqual([[0], { kind: "loading" }]);
		second.retry();
		await flushed();
		expect([times, second.state.value]).toEqual([[0, 100], { kind: "live" }]);
	});

	it("is ignored while an attempt runs and once live (race 11)", async () => {
		const gate = Promise.withResolvers<void>();
		const { times, factory } = flaky((attempt) => attempt === 1, gate.promise);
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const svc = host.hold(Svc, { id: 1 }, context);
		await flushed();
		svc.retry();
		svc.retry();
		await flushed();
		expect(times).toEqual([0, 0]);
		gate.resolve();
		await flushed();
		svc.retry();
		await vi.advanceTimersByTimeAsync(5_000);
		expect([times, svc.state.value]).toEqual([[0, 0], { kind: "live" }]);
	});

	it("renews a broken object for every reference (race 13)", async () => {
		let fixed = false;
		const factory = vi.fn((_: { id: number }, self: Self) => {
			self.open(
				async () => {
					if (!fixed) throw broken(new Error("no configuration"));
				},
				() => {},
			);
			return { n: constant(1) };
		});
		const { host } = await loaded((h) => h.serve(Svc, factory));
		const one = host.hold(Svc, { id: 1 }, context);
		const two = host.hold(Svc, { id: 1 }, context);
		await vi.advanceTimersByTimeAsync(120_000);
		expect([one.state.value.kind, two.state.value.kind, factory.mock.calls.length]).toEqual(["failed", "failed", 1]);
		fixed = true;
		one.retry();
		expect(two.state.value).toEqual({ kind: "loading" });
		await flushed();
		expect([one.state.value, two.state.value]).toEqual([{ kind: "live" }, { kind: "live" }]);
	});
});

describe("linger", () => {
	fakeTimers();
	const Tally = local("app.tally", { version: 1, params: { id: int() }, members: { n: int(), bump: method() } });
	const N = defineDocument("n", { schema: obj({ n: int() }), version: 1, initial: () => ({ n: 0 }) });

	/** Serves `Tally` with `linger`: a document, a derive that fails at 2, a native whose closes `closes` records. */
	async function tallies(linger: number, open: () => Promise<void> = async () => {}) {
		const closes: string[] = [];
		const factory = vi.fn(({ id }: { id: number }, self: Self) => {
			const doc = self.document(N);
			self.open(open, (_, reason) => void closes.push(`${id} ${reason.kind}`));
			return {
				n: self.derive([doc], ([{ n }]) => {
					if (n === 2) throw new Error("two");
					return n;
				}),
				bump: async (ctx: Context) => {
					await doc.change((draft) => {
						draft.n++;
					}, ctx);
					return null;
				},
			};
		});
		const { host } = await loaded((h) => h.serve(Tally, factory, { linger }));
		return { host, factory, closes };
	}

	it("keeps a live object live for linger after its last release: a get within it reuses it, with its documents", async () => {
		const { host, factory, closes } = await tallies(500);
		const first = await host.get(Tally, { id: 1 }, context);
		await first.bump(context);
		first.release();
		await vi.advanceTimersByTimeAsync(499);
		const second = await host.get(Tally, { id: 1 }, context);
		expect([second.n.value, factory.mock.calls.length, closes]).toEqual([1, 1, []]);
		second.release();
		await vi.advanceTimersByTimeAsync(500);
		expect(closes).toEqual(["1 end"]);
		expect((await host.get(Tally, { id: 1 }, context)).n.value).toBe(0);
		expect(factory).toHaveBeenCalledTimes(2);
	});

	it("a reuse cancels the expiry: the holder count decides, a later release starts a new window (race 8)", async () => {
		const { host, closes } = await tallies(500);
		(await host.get(Tally, { id: 1 }, context)).release();
		await vi.advanceTimersByTimeAsync(499);
		const held = await host.get(Tally, { id: 1 }, context);
		await vi.advanceTimersByTimeAsync(5_000);
		held.release();
		await vi.advanceTimersByTimeAsync(499);
		expect(closes).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(closes).toEqual(["1 end"]);
	});

	it("only a live object lingers: an activating or failed one ends with its last reference (race 9)", async () => {
		const gate = Promise.withResolvers<void>();
		const activating = await tallies(500, () => gate.promise);
		const opening = activating.host.hold(Tally, { id: 1 }, context);
		await flushed();
		opening.release();
		gate.resolve();
		await flushed();
		// Its open's late value was closed at once.
		expect(activating.closes).toEqual(["1 end"]);
		const failing = await tallies(500, async () => {
			throw broken(new Error("no configuration"));
		});
		const failed = failing.host.hold(Tally, { id: 1 }, context);
		await flushed();
		failed.release();
		failing.host.hold(Tally, { id: 1 }, context);
		await flushed();
		expect(failing.factory).toHaveBeenCalledTimes(2);
	});

	it("a failed state member does not end a lingering object", async () => {
		const { host, factory, closes } = await tallies(500);
		const tally = await host.get(Tally, { id: 1 }, context);
		await tally.bump(context);
		await tally.bump(context);
		expect(() => tally.n.value).toThrow("two");
		tally.release();
		await vi.advanceTimersByTimeAsync(400);
		await host.get(Tally, { id: 1 }, context);
		expect([factory.mock.calls.length, closes]).toEqual([1, []]);
	});

	it("host.close ends a lingering object at once", async () => {
		const { host, closes } = await tallies(60_000);
		(await host.get(Tally, { id: 1 }, context)).release();
		await host.close(context);
		expect([closes, vi.getTimerCount()]).toEqual([["1 close"], 0]);
	});

	it("a lingering object is collected after its expiry", async () => {
		const refs: WeakRef<object>[] = [];
		const { host } = await loaded((h) =>
			h.serve(
				Svc,
				({ id }, self) => {
					refs.push(new WeakRef(self));
					return { n: constant(id) };
				},
				{ linger: 100 },
			),
		);
		(await host.get(Svc, { id: 1 }, context)).release();
		await vi.advanceTimersByTimeAsync(100);
		vi.useRealTimers();
		await expectCollected(...refs);
	});
});

describe("a failed activation's cleanup (audit)", () => {
	it("closes the natives that opened before it releases its references: a close may use them", async () => {
		const Dependent = local("app.dependent", { version: 1, params: { id: int() }, members: { n: int() } });
		const seen: unknown[] = [];
		const { host, errors } = await loaded((h) => {
			h.serve(Core, () => ({ n: constant(5) }));
			h.serve(Dependent, (_, self) => {
				const core = self.get(Core, {});
				self.open(
					async () => null,
					() => {
						try {
							seen.push(core.n.value);
						} catch (error) {
							seen.push(String(error));
						}
					},
				);
				self.open(
					async () => {
						throw broken(new Error("open failed"));
					},
					() => {},
				);
				return { n: core.n };
			});
		});
		await expect(host.get(Dependent, { id: 1 }, context)).rejects.toThrow("open failed");
		await flushed();
		expect(errors.find(({ kind }) => kind === "activation_failed")).toMatchObject({ failure: { kind: "broken" } });
		expect(seen).toEqual([5]);
		await host.close(context);
	});
});

describe("a live object failing (slice 6a §1.4)", () => {
	it("fails broken: calls reject with the cause, one object_failed report, natives close, then references go", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const events: string[] = [];
		let list: Watchable<unknown> | undefined;
		const { reference, fail, errors } = await restartable(
			attempted,
			(_, self) => {
				list = self.document(List);
				const core = self.get(Core, {});
				self.open(
					async () => null,
					() => {
						events.push(`close sees core ${core.n.value}`);
					},
				);
			},
			{ serve: (h) => h.serve(Core, () => ({ n: constant(1) })) },
		);
		const states: string[] = [];
		(await reference.state.watch(context)).start(async (call) => {
			if (call.kind === "value") states.push(call.value.kind);
		});
		fail();
		const touched = rejection(reference.touch(context));
		expect(await touched).toMatchObject({ code: "unavailable", message: "boom" });
		expect(errors).toEqual([expect.objectContaining({ kind: "object_failed", object: "app.restartable(1)" })]);
		// A failure of the sealed attempt is ignored.
		fail();
		await flushed();
		expect(events).toEqual(["close sees core 1"]);
		expect(errors.length).toBe(1);
		expect(list!.value).toEqual({ items: [] });
		await delivered();
		expect(states).toEqual(["failed"]);
	});

	it("keeps its state members' last values for same-host reads; a live dependent's derive over them stays live", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const Viewer = local("app.count-viewer", { version: 1, params: {}, members: { tens: int() } });
		let store: Self | undefined;
		const { host, errors } = await loaded((h) => {
			h.serve(Store, (_, self) => {
				store = self;
				return serveStore(self);
			});
			h.serve(Viewer, (_, self) => ({ tens: self.derive([self.get(Store, {}).count], ([n]) => n * 10) }));
		});
		const ref = await host.get(Store, {}, context);
		await ref.add({ text: "a" }, context);
		const viewer = await host.get(Viewer, {}, context);
		const tens = changesOf(await viewer.tens.watch(context));
		// A change committed in the turn of the failure: the frozen member computes it.
		await ref.add({ text: "b" }, context);
		failLive(attempted, store!, new ChordError({ code: "unavailable", message: "boom" }));
		expect(ref.count.value).toBe(2);
		expect(await rejection(ref.add({ text: "c" }, context))).toMatchObject({ message: "boom" });
		expect(viewer.state.value).toEqual({ kind: "live" });
		expect(viewer.tens.value).toBe(20);
		await delivered();
		expect(valuesOf(tens)).toEqual([20]);
		expect(errors.map(({ kind }) => kind)).toEqual(["object_failed"]);
		// A retry takes the new attempt's members.
		ref.retry();
		(await host.get(Store, {}, context)).release();
		expect(ref.count.value).toBe(2);
		await host.close(context);
	});

	it("lets a commit admitted before the failure adopt and publish once, derives and dependents included", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const Counter = defineDocument("counter", { ...COUNTER, persist: true, checkpointWhen: () => false });
		const Doubled = local("app.doubled", { version: 1, params: {}, members: { double: int() } });
		const Viewer = local("app.double-viewer", { version: 1, params: {}, members: { tens: int() } });
		const store = await memoryStore();
		let self: Self | undefined;
		let counter: SingletonHandle<{ n: number }> | undefined;
		const { host } = await loaded(
			(h) => {
				h.serve(Doubled, (_, s) => {
					self = s;
					counter = s.document(Counter);
					return { double: s.derive([counter], ([c]) => c.n * 2) };
				});
				h.serve(Viewer, (_, s) => ({ tens: s.derive([s.get(Doubled, {}).double], ([n]) => n * 10) }));
			},
			{ store },
		);
		const ref = await host.get(Doubled, {}, context);
		const viewer = await host.get(Viewer, {}, context);
		const doubles = changesOf(await ref.double.watch(context));
		const tens = changesOf(await viewer.tens.watch(context));
		const held = holdNextCommit(store);
		const change = counter!.change((draft) => {
			draft.n = 1;
		}, context);
		await held.entered;
		failLive(attempted, self!, new ChordError({ code: "unavailable", message: "boom" }));
		held.release();
		await change;
		await delivered();
		expect(ref.state.value.kind).toBe("failed");
		expect([counter!.value, ref.double.value, viewer.tens.value]).toEqual([{ n: 1 }, 2, 20]);
		// The admitted commit publishes once; then the reference's member holds it (the failure once). A derive over it
		// keeps its last value.
		expect(valuesOf(doubles)).toEqual([2, { failed: "boom" }]);
		expect(valuesOf(tens)).toEqual([20]);
		await host.close(context);
		await store.close(context);
	});

	it("starts a retry's factory only once a commit admitted before the failure adopted", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const V1 = defineDocument("counter", { ...COUNTER, persist: true, checkpointWhen: () => false });
		const V2 = defineDocument("counter", {
			schema: obj({ m: int() }),
			version: 2,
			initial: () => ({ m: 0 }),
			migrate: (old) => ({ m: (old as { n: number }).n }),
			persist: true,
			checkpointWhen: () => false,
		});
		const store = await memoryStore();
		const counters: SingletonHandle<{ n: number } | { m: number }>[] = [];
		const { host, reference, attempts } = await storeRestartable(
			attempted,
			(attempt, self) => void counters.push(self.document(attempt === 1 ? V1 : V2)),
			{ store, closeTimeout: 5 },
		);
		const v1 = counters[0] as SingletonHandle<{ n: number }>;
		await v1.change((draft) => {
			draft.n = 1;
		}, context);
		const held = holdNextCommit(store);
		const change = v1.change((draft) => {
			draft.n = 2;
		}, context);
		await held.entered;
		failLive(attempted, attempts[0]!, new ChordError({ code: "unavailable", message: "boom" }));
		// Past the drain: only the admitted step holds the retry.
		await new Promise((resolve) => setTimeout(resolve, 20));
		reference.retry();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(counters).toHaveLength(1);
		held.release();
		await change;
		(await host.get(StoreRestartable, {}, context)).release();
		expect(counters[1]!.value).toEqual({ m: 2 });
		await host.close(context);
		await store.close(context);
	});

	it("is recovered by ref.retry(): a new attempt, the documents as they were", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const lists: SingletonHandle<{ items: string[] }>[] = [];
		const { restart } = await restartable(attempted, (_, self) => {
			lists.push(self.document(List));
		});
		await lists[0]!.change((draft) => void draft.items.push("a"), context);
		await restart();
		expect(lists[1]!.value).toEqual({ items: ["a"] });
	});
});

describe("a live failure: an older version's mapping follows the admitted commits (final review)", () => {
	it("stops an older reference after its instance's admitted final commit published (Astra, G1)", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const V1 = local("app.admitted", { version: 1, params: {}, members: { n: int() } });
		const V2 = evolve(V1, (e) => e.state("n", obj({ n: int() })));
		const State = defineDocument("state", {
			version: 1,
			schema: obj({ n: int() }),
			initial: () => ({ n: 0 }),
			persist: true,
			checkpointWhen: () => false,
		});
		const store = await memoryStore();
		let own: SingletonHandle<{ n: number }> | undefined;
		let self: StoreSelf | undefined;
		const facet = defineFacet((h) =>
			h.serve(
				V2,
				(_, declared) => {
					self = declared;
					own = declared.document(State);
					return { n: own };
				},
				{ accepts: { 1: { state: { n: (value) => value.n } } } },
			),
		);
		const host = createHost({ store, onError: () => {} });
		await host.load([{ name: "@app/admitted", facet }], context);
		const old = await host.get(V1, {}, context);
		const current = await host.get(V2, {}, context);
		const calls = changesOf(await old.n.watch(context));
		// A commit admitted before the failure: v1's mapping and v2's member both get it, then the failure.
		const held = holdNextCommit(store);
		const change = own!.change((draft) => {
			draft.n = 5;
		}, context);
		await held.entered;
		failLive(attempted, self!, new ChordError({ code: "unavailable", message: "boom" }));
		held.release();
		await change;
		await delivered();
		expect({ old: old.n.value, current: current.n.value, calls: valuesOf(calls) }).toEqual({
			old: 5,
			current: { n: 5 },
			calls: [5, { failed: "boom" }],
		});
		old.release();
		current.release();
		await host.close(context);
		await store.close(context);
	});
});

describe("reload: a restart's old attempt (rules 1-4)", () => {
	it("ends with its object: a reload removing the type while it drains rejects its running call released at once", async () => {
		const gate = deferred();
		const { host } = await loaded((h) => servePure(h, "v1", 1, [gate.promise]));
		const pure = await host.get(Pure, {}, context);
		let settled = false;
		const old = rejection(pure.bump(context)).finally(() => {
			settled = true;
		});
		await flushed();
		await reloadApp(host, (h) => servePure(h, "v2", 10));
		await host.reload([], context);
		await flushed();
		// Rejected by the removal, as a live object's running call is: not once its handler gets past the gate.
		expect(settled).toBe(true);
		expect(await old).toMatchObject({ code: "released" });
		gate.resolve();
		await host.close(context);
	});

	it("old work writes a document whose version the reload raises; the new code migrates what it wrote", async () => {
		const V1 = defineDocument("doc", COUNTER);
		const V2 = defineDocument("doc", {
			schema: obj({ n: int(), unit: str() }),
			version: 2,
			initial: () => ({ n: 0, unit: "" }),
			migrate: (old) => ({ n: old.n as number, unit: "pcs" }),
		});
		const gate = deferred();
		const serve = (h: FacetHost, definition: typeof V1 | typeof V2, gates: Promise<void>[]) =>
			h.serve(Pure, (_, self) => {
				const doc = self.document(definition);
				return {
					n: self.derive([doc], ([d]) => d.n),
					label: self.derive([doc], ([d]) => JSON.stringify(d)),
					bump: async (ctx: Context) => {
						await gates.shift();
						await doc.change((draft) => {
							draft.n += 1;
						}, ctx);
						return doc.value.n;
					},
				};
			});
		const { host } = await loaded((h) => serve(h, V1, [Promise.resolve(), gate.promise]));
		const pure = await host.get(Pure, {}, context);
		await pure.bump(context);
		const old = pure.bump(context);
		await flushed();
		await reloadApp(host, (h) => serve(h, V2, []));
		await flushed();
		// The new factory has not run: the old attempt's documents are as the old code declared them.
		expect(pure.label.value).toBe('{"n":1}');
		gate.resolve();
		expect(await old).toBe(2);
		await flushed();
		expect(pure.label.value).toBe('{"n":2,"unit":"pcs"}');
		expect(await pure.bump(context)).toBe(3);
		await host.close(context);
	});

	it("binds the new attempt's requests before releasing the old one's: a dependency held only by it never ends", async () => {
		const Dep = local("app.dep", {
			version: 1,
			params: { id: int() },
			members: { n: int(), set: method(obj({ n: int() })) },
		});
		const dep = defineFacet((h) =>
			h.serve(Dep, (_, self) => {
				const doc = self.document(defineDocument("dep", COUNTER));
				return {
					n: self.derive([doc], ([d]) => d.n),
					set: async ({ n }: { n: number }, ctx: Context) => {
						await doc.change((draft) => {
							draft.n = n;
						}, ctx);
						return null;
					},
				};
			}),
		);
		const app = (label: string) =>
			defineFacet((h) =>
				h.serve(Pure, (_, self) => {
					const held = self.get(Dep, { id: 1 });
					return {
						n: self.derive([held.n], ([n]) => n),
						label: constant(label),
						bump: async (ctx: Context) => {
							await held.set({ n: 7 }, ctx);
							return 7;
						},
					};
				}),
			);
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@test/app", facet: app("v1") },
				{ name: "@test/dep", facet: dep },
			],
			context,
		);
		const pure = await host.get(Pure, {}, context);
		await pure.bump(context);
		await host.reload(
			[
				{ name: "@test/app", facet: app("v2") },
				{ name: "@test/dep", facet: dep },
			],
			context,
		);
		await flushed();
		// The dependency's in-memory document is still there: its object never ended in between.
		expect(pure.label.value).toBe("v2");
		expect(pure.n.value).toBe(7);
		await host.close(context);
	});

	it("re-binds members by name (one frame from the last value) and rebuilds internal derives", async () => {
		const { host } = await loaded((h) => servePure(h, "v1", 1));
		const pure = await host.get(Pure, {}, context);
		const label = changesOf(await pure.label.watch(context));
		const n = changesOf(await pure.n.watch(context));
		await pure.bump(context);
		await reloadApp(host, (h) => servePure(h, "v2", 1));
		await delivered();
		expect(label).toEqual([{ kind: "value", value: "v2", ops: [["r", "v2"]], retired: false }]);
		// Its derive over the same document gave the same value: no frame besides the commit's.
		expect(valuesOf(n)).toEqual([1]);
		await host.close(context);
	});

	it("stops its routines at once; their calls drain before the new ones start", async () => {
		const events: string[] = [];
		const release = deferred();
		const serve = (h: FacetHost, label: string) =>
			h.serve(Pure, (_, self) => {
				self.onLive(async (ctx) => {
					events.push(`${label} started`);
					await untilAborted(ctx);
					if (label === "v1") {
						await release.promise;
					}
					events.push(`${label} stopped`);
				});
				return { n: constant(0), label: constant(label), bump: async () => 0 };
			});
		const { host } = await loaded((h) => serve(h, "v1"));
		await host.get(Pure, {}, context);
		await flushed();
		await reloadApp(host, (h) => serve(h, "v2"));
		await flushed();
		expect(events).toEqual(["v1 started"]);
		release.resolve();
		await flushed();
		expect(events).toEqual(["v1 started", "v1 stopped", "v2 started"]);
		await host.close(context);
	});

	it("starts a writable at its new initial value and replaces the contributions in one batch", async () => {
		const Tools = defineRegistry<string[], string[]>("app.tools", { version: 1 });
		const compositions: string[][] = [];
		const registry = defineFacet((h) =>
			h.serve(Tools, {
				compose: (table) => {
					const value = table.flatMap((entry) => entry.value);
					compositions.push(value);
					return value;
				},
			}),
		);
		const app = (tool: string) =>
			defineFacet((h) =>
				h.serve(Pure, (_, own) => {
					const tools = own.writable([tool]);
					own.contribute(Tools, tools);
					return { n: constant(0), label: constant(tool), bump: async () => tools.value.length };
				}),
			);
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@test/app", facet: app("a") },
				{ name: "@test/tools", facet: registry },
			],
			context,
		);
		const tools = await host.registry(Tools, context);
		expect(tools.value).toEqual(["a"]);
		compositions.length = 0;
		await host.reload(
			[
				{ name: "@test/app", facet: app("b") },
				{ name: "@test/tools", facet: registry },
			],
			context,
		);
		await flushed();
		expect(tools.value).toEqual(["b"]);
		// One composition with the new table, never one without a contribution in between.
		expect(compositions).toEqual([["b"]]);
		await host.close(context);
	});

	it("keeps the contributions of an old attempt without natives past its seal, until its successor is live (F-c)", async () => {
		const Tools = defineRegistry<string[], string[]>("app.tools", { version: 1 });
		const registry = defineFacet((h) =>
			h.serve(Tools, { compose: (table) => table.flatMap((entry) => entry.value) }),
		);
		const opened = deferred();
		const app = (tool: string, opening?: Promise<void>) =>
			defineFacet((h) =>
				h.serve(Pure, (_, self) => {
					// Only the new code opens a native (the old attempt has none: F-c), once `opening` resolves; its attempt goes
					// live then.
					if (opening !== undefined) {
						self.open(
							async () => await opening,
							() => {},
						);
					}
					self.contribute(Tools, [tool]);
					return { n: constant(0), label: constant(tool), bump: async () => 0 };
				}),
			);
		const host = createHost({ onError: () => {} });
		await host.load(
			[
				{ name: "@test/app", facet: app("a") },
				{ name: "@test/tools", facet: registry },
			],
			context,
		);
		const pure = await host.get(Pure, {}, context);
		const tools = await host.registry(Tools, context);
		expect(tools.value).toEqual(["a"]);
		await host.reload(
			[
				{ name: "@test/app", facet: app("b", opened.promise) },
				{ name: "@test/tools", facet: registry },
			],
			context,
		);
		await flushed();
		// The old attempt drained and ended (no longer shown live); its successor opens: readers still see its contribution.
		expect(pure.state.value).toEqual({ kind: "loading" });
		expect(tools.value).toEqual(["a"]);
		opened.resolve();
		await flushed();
		expect(tools.value).toEqual(["b"]);
		await host.close(context);
	});
});

describe("reload: a stuck routine call past the drain", () => {
	fakeTimers();

	it("an old routine call stuck past the reload drain bound: drain_timeout, the old attempt sealed, its commit refused", async () => {
		const stuck = deferred();
		let late: Promise<unknown> | undefined;
		const errors: HostError[] = [];
		const serve = (h: FacetHost, label: string) =>
			h.serve(Pure, (_, self) => {
				const doc = self.document(defineDocument("pure", COUNTER));
				self.onLive(async (ctx) => {
					if (label !== "v1") {
						return;
					}
					await stuck.promise;
					late = rejection(
						self.tx(async (tx) => {
							(await tx.draft(doc)).n = 99;
						}, ctx),
					);
				});
				return { n: self.derive([doc], ([d]) => d.n), label: constant(label), bump: async () => 0 };
			});
		const host = createHost({ closeTimeout: 1_000, onError: (error) => errors.push(error) });
		await host.load([{ name: "@test/app", facet: defineFacet((h) => serve(h, "v1")) }], context);
		const pure = await host.get(Pure, {}, context);
		await reloadApp(host, (h) => serve(h, "v2"));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(errors.map(({ kind }) => kind)).toContain("drain_timeout");
		stuck.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(await late).toMatchObject({ code: "released" });
		expect(pure.n.value).toBe(0);
		await host.close(context);
	});
});

/** The provider of the old-work shapes: `work` reaches back into the plugin after its gate; `x` answers at once. */
const Provider = local("app.provider", {
	version: 1,
	params: {},
	members: { work: method(undefined, str()), x: method(undefined, str()) },
});

/** `Provider` raised by a reload: a new member, `accepts` keeping version 1. */
const ProviderV2 = evolve(Provider, (e) => e.addState("extra", str()));

/** The dependent of the old-work shapes: it holds the provider; `ping` may call it back. */
const Dependent = local("app.dependent", {
	version: 1,
	params: {},
	members: { ping: method(undefined, str()), slow: method(undefined, str()) },
});

/** `Dependent` raised by a reload: a new member, `accepts` keeping version 1. */
const DependentV2 = evolve(Dependent, (e) => e.addState("extra", str()));

/** A third object the shapes create or chain through: it holds the provider. */
const Third = local("app.third", { version: 1, params: { id: str() }, members: { ping: method(undefined, str()) } });

/** How a shape's plugin behaves: what `work` does after its gate, what `ping` does, which contracts the reload raises. */
type Shape = {
	readonly work: (ctx: Ctx, code: string) => Promise<string>;
	readonly ping?: (provider: Reference<typeof Provider>, ctx: Ctx, code: string) => Promise<string>;
	readonly slow?: (provider: Reference<typeof Provider>, ctx: Ctx, code: string) => Promise<string>;
	readonly raise?: "provider" | "both";
};

/** The shape's plugin at `code` (`v1`, then `v2` for the reload); `work` and `slow` first await `gates.shift()`. */
function shapePlugin(code: string, shape: Shape, gates: Promise<void>[]) {
	const raised = code !== "v1";
	const P = raised && shape.raise !== undefined ? ProviderV2 : Provider;
	const D = raised && shape.raise === "both" ? DependentV2 : Dependent;
	const extra = P === ProviderV2 ? { extra: constant("x") } : {};
	return defineFacet((h) => {
		h.serve(
			P as typeof Provider,
			() => ({
				...extra,
				work: async (ctx: Ctx) => {
					await gates.shift();
					return shape.work(ctx, code);
				},
				x: async () => `${code} x`,
			}),
			P === ProviderV2 ? { accepts: { 1: {} } } : {},
		);
		h.serve(
			D as typeof Dependent,
			(_, self) => {
				const provider = self.get(P as typeof Provider, {});
				return {
					...(D === DependentV2 ? { extra: constant("x") } : {}),
					ping: async (ctx: Ctx) => (shape.ping === undefined ? `${code} ping` : shape.ping(provider, ctx, code)),
					slow: async (ctx: Ctx) => {
						await gates.shift();
						return shape.slow === undefined ? `${code} slow` : shape.slow(provider, ctx, code);
					},
				};
			},
			D === DependentV2 ? { accepts: { 1: {} } } : {},
		);
		h.serve(Third, (_, self) => {
			self.get(P as typeof Provider, {});
			return { ping: async () => `${code} third` };
		});
	});
}

/**
 * Loads the shape, starts the provider's `work` (held at a gate), reloads to `v2` and opens the gate: resolves with
 * `work`'s answer (or its error's message).
 */
async function runShape(shape: Shape): Promise<string> {
	const gates: Promise<void>[] = [];
	const gate = deferred();
	const host = createHost({ onError: () => {} });
	await host.load([{ name: "@test/app", facet: shapePlugin("v1", shape, gates) }], context);
	const provider = await host.get(Provider, {}, context);
	await host.get(Dependent, {}, context);
	gates.push(gate.promise);
	const work = provider.work(context).catch((error: Error) => `rejected: ${error.message}`);
	await flushed();
	await host.reload([{ name: "@test/app", facet: shapePlugin("v2", shape, gates) }], context);
	gate.resolve();
	const answer = await work;
	await host.close(context);
	return answer;
}

describe('reload: old work finishes on old code (decision "Reload restarts every affected object")', () => {
	it("a provider's running call reaches its dependent through ctx.get while both restart: no stall", async () => {
		const answer = await runShape({
			work: async (ctx, code) => `${code} work -> ${await (await ctx.get(Dependent, {})).ping(ctx)}`,
		});
		// The dependent's new attempt binds the provider's open old attempt (rule 5) and goes live.
		expect(answer).toBe("v1 work -> v2 ping");
	});

	it("re-entry: work → dependent → the provider again runs on the provider's old attempt", async () => {
		const answer = await runShape({
			work: async (ctx, code) => `${code} work -> ${await (await ctx.get(Dependent, {})).ping(ctx)}`,
			ping: async (provider, ctx, code) => `${code} ping -> ${await provider.x(ctx)}`,
		});
		expect(answer).toBe("v1 work -> v2 ping -> v1 x");
	});

	it("self re-entry: work → ctx.get of its own object runs on its old attempt", async () => {
		const answer = await runShape({
			work: async (ctx, code) => `${code} work -> ${await (await ctx.get(Provider, {})).x(ctx)}`,
		});
		expect(answer).toBe("v1 work -> v1 x");
	});

	it("mutual drains: the provider's call reaches the dependent while the dependent's call reaches the provider", async () => {
		const gates: Promise<void>[] = [];
		const shape: Shape = {
			work: async (ctx, code) => `${code} work -> ${await (await ctx.get(Dependent, {})).ping(ctx)}`,
			slow: async (provider, ctx, code) => `${code} slow -> ${await provider.x(ctx)}`,
		};
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: shapePlugin("v1", shape, gates) }], context);
		const provider = await host.get(Provider, {}, context);
		const dependent = await host.get(Dependent, {}, context);
		const first = deferred();
		const second = deferred();
		gates.push(first.promise, second.promise);
		const work = provider.work(context);
		const slow = dependent.slow(context);
		await flushed();
		await host.reload([{ name: "@test/app", facet: shapePlugin("v2", shape, gates) }], context);
		second.resolve();
		first.resolve();
		expect(await slow).toBe("v1 slow -> v1 x");
		expect(await work).toMatch(/^v1 work -> v[12] ping$/);
		await host.close(context);
	});

	it.each(["provider", "both"] as const)(
		"old work keeps the dependent's old attempt when the reload raises %s",
		async (raise) => {
			const answer = await runShape({
				raise,
				work: async (ctx, code) => `${code} work -> ${await (await ctx.get(Dependent, {})).ping(ctx)}`,
			});
			// The dependent's successor waits for the provider's, even when it still accepts old work's version.
			expect(answer).toBe("v1 work -> v1 ping");
		},
	);

	it("old work asking for a version the new code dropped, with no old attempt serving it, fails at once", async () => {
		const Dropped = local("app.dropped", { version: 1, params: {}, members: { ping: method(undefined, str()) } });
		const Raised = local("app.dropped", {
			version: 2,
			params: {},
			members: { ping: method(undefined, str()), n: int() },
		});
		const app = (code: string, gate: Promise<void>) =>
			defineFacet((h) => {
				h.serve(Provider, () => ({
					work: async (ctx: Ctx) => {
						await gate;
						return (await ctx.get(Dropped, {})).ping(ctx);
					},
					x: async () => code,
				}));
				if (code === "v1") {
					h.serve(Dropped, () => ({ ping: async () => "v1 ping" }));
				} else {
					h.serve(Raised, () => ({ ping: async () => "v2 ping", n: constant(0) }));
				}
			});
		const gate = deferred();
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: app("v1", gate.promise) }], context);
		const provider = await host.get(Provider, {}, context);
		const work = rejection(provider.work(context));
		await flushed();
		await host.reload([{ name: "@test/app", facet: app("v2", gate.promise) }], context);
		gate.resolve();
		// No object of the dropped version is open: old work never waits for a code update (rule 2).
		expect(await work).toMatchObject({ code: "contract_mismatch" });
		await host.close(context);
	});

	it("old work creating an object that did not exist: it starts on the new code and binds the provider's open old attempt", async () => {
		const answer = await runShape({
			work: async (ctx, code) => `${code} work -> ${await (await ctx.get(Third, { id: "fresh" })).ping(ctx)}`,
		});
		expect(answer).toBe("v1 work -> v2 third");
	});

	it("an object old work creates: its opener's calls are old work during its first activation; then it keeps no chain", async () => {
		const Fresh = local("app.fresh", {
			version: 1,
			params: { id: str() },
			members: { ping: method(undefined, str()) },
		});
		let host: Host | undefined;
		let opening: Context | undefined;
		const app = (code: string, gate: Promise<void>) =>
			defineFacet((h) => {
				h.serve(Provider, () => ({
					work: async (ctx: Ctx) => {
						await gate;
						return `${code} work -> ${await (await ctx.get(Fresh, { id: "a" })).ping(ctx)}`;
					},
					x: async () => `${code} x`,
				}));
				h.serve(Fresh, (_, self) => {
					let answer = "none";
					self.open(
						async (context) => {
							opening = context;
							answer = await must(host).root(async (root) => (await root.get(Provider, {})).x(root), context);
						},
						() => {},
					);
					return { ping: async () => `${code} fresh -> ${answer}` };
				});
			});
		const gate = deferred();
		host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: app("v1", gate.promise) }], context);
		const provider = await host.get(Provider, {}, context);
		const work = provider.work(context);
		await flushed();
		await host.reload([{ name: "@test/app", facet: app("v2", gate.promise) }], context);
		gate.resolve();
		// Fresh starts on the new code; its opener's call is the work's (old work), so it runs on the provider's old
		// attempt, which waits for the work's drain (rule 2; as new work it would close a reload cycle).
		expect(await work).toBe("v1 work -> v2 fresh -> v1 x");
		// Live now: its contexts keep nothing of the work's call chain (nor the work's attempt and code).
		expect(must(opening).value(CALL_CHAIN)).toBeUndefined();
		await host.close(context);
	});

	it("a root given the method's ctx (without its signal) is old work; one without it is new work", async () => {
		let host: Host | undefined;
		const viaRoot = (scope: (ctx: Ctx) => Context): Shape => ({
			work: async (ctx, code) => {
				const answer = await must(host).root(async (root) => (await root.get(Provider, {})).x(root), scope(ctx));
				return `${code} work -> ${answer}`;
			},
		});
		const run = async (shape: Shape) => {
			const gates: Promise<void>[] = [];
			const gate = deferred();
			host = createHost({ reloadDrainTimeout: 300, onError: () => {} });
			await host.load([{ name: "@test/app", facet: shapePlugin("v1", shape, gates) }], context);
			const provider = await host.get(Provider, {}, context);
			gates.push(gate.promise);
			const work = provider.work(context).catch((error: Error) => `rejected: ${error.message}`);
			await flushed();
			await host.reload([{ name: "@test/app", facet: shapePlugin("v2", shape, gates) }], context);
			gate.resolve();
			const answer = await work;
			await host.close(context);
			return answer;
		};
		expect(await run(viaRoot((ctx) => withoutAbortSignal(ctx)))).toBe("v1 work -> v1 x");
		// Without the ctx the root's call is new work: it waits for the provider's new attempt, which waits for this
		// call's drain, until the reload drain bound cuts the call.
		expect(await run(viaRoot(() => context))).toMatch(/^rejected: .*replaced by a reload/);
	});

	it("a call routed to an old attempt after its drain began joins the drain: it is not cut at the seal", async () => {
		const gates: Promise<void>[] = [];
		const long = deferred();
		const shape: Shape = {
			raise: "provider",
			work: async (ctx, code) => `${code} work -> ${await (await ctx.get(Dependent, {})).slow(ctx)}`,
		};
		const host = createHost({ onError: () => {} });
		await host.load([{ name: "@test/app", facet: shapePlugin("v1", shape, gates) }], context);
		const provider = await host.get(Provider, {}, context);
		await host.get(Dependent, {}, context);
		const gate = deferred();
		gates.push(gate.promise, long.promise);
		const work = provider.work(context);
		await flushed();
		await host.reload([{ name: "@test/app", facet: shapePlugin("v2", shape, gates) }], context);
		gate.resolve();
		// The dependent's old attempt runs the routed `slow` while its successor waits for the provider's.
		await new Promise((resolve) => setTimeout(resolve, 50));
		long.resolve();
		expect(await work).toBe("v1 work -> v1 slow");
		await host.close(context);
	});

	it("old work starts a job, writes documents and tables and reads a live query on the old code; the new factory runs after", async () => {
		const store = await memoryStore();
		const opened: string[] = [];
		const latch = deferred();
		const Notes1 = defineDocument("notes", {
			schema: obj({ list: arr(str()) }),
			version: 1,
			initial: () => ({ list: [] }),
			persist: true,
			checkpointWhen: () => true,
		});
		const Notes2 = defineDocument("notes", {
			schema: obj({ list: arr(str()), count: int() }),
			version: 2,
			initial: () => ({ list: [], count: 0 }),
			migrate: (old) => ({ list: old.list as string[], count: (old.list as string[]).length }),
			persist: true,
			checkpointWhen: () => true,
		});
		const Job1 = defineJob("app.job", { version: 1, args: obj({ text: str() }), result: str() });
		const Job2 = defineJob("app.job", {
			version: 2,
			args: obj({ text: str(), priority: int() }),
			result: str(),
			accepts: { 1: { args: (old: { text: string }) => ({ ...old, priority: 0 }), result: (result) => result } },
		});
		const Items = defineTable("items", { version: 1, columns: { id: int(), text: str() }, key: ["id"] });
		const Store = local("app.store", {
			version: 1,
			params: {},
			members: {
				rows: arr(obj({ id: int(), text: str() })),
				work: method(undefined, str()),
				read: method(undefined, str()),
			},
		});
		const v1 = defineFacet((h) =>
			h.serve(Store, (_, self) => {
				self.open(
					async () => {
						opened.push("v1");
					},
					() => {},
				);
				const notes = self.document(Notes1);
				const job = self.job(Job1, { run: async ({ text }) => `v1 ran ${text}` });
				const items = self.table(Items);
				const rows = self.query(
					items,
					query(Items).orderBy((item) => item.id, "desc"),
					10,
				);
				return {
					rows,
					work: async (ctx: Ctx) => {
						await latch.promise;
						await notes.change((draft) => {
							draft.list.push("old");
						}, ctx);
						await self.tx(async (tx) => tx.put(items, { id: 1, text: "old" }), ctx);
						const outcome = await (await job.start({ text: "a" }, ctx)).outcome(ctx);
						const result = outcome.kind === "done" ? outcome.result : outcome.error.kind;
						return `v1: ${notes.value.list.join(",")} | ${JSON.stringify(rows.value)} | ${result}`;
					},
					read: async () => `v1: ${JSON.stringify(notes.value)}`,
				};
			}),
		);
		const v2 = defineFacet((h) =>
			h.serve(Store, (_, self) => {
				self.open(
					async () => {
						opened.push("v2");
					},
					() => {},
				);
				const notes = self.document(Notes2);
				self.job(Job2, { run: async ({ text, priority }) => `v2 ran ${text} ${priority}` });
				const items = self.table(Items);
				return {
					rows: self.query(
						items,
						query(Items).orderBy((item) => item.id, "desc"),
						10,
					),
					work: async () => "v2",
					read: async () => `v2: ${JSON.stringify(notes.value)}`,
				};
			}),
		);
		const host = createHost({ store, onError: () => {} });
		await host.load([{ name: "@test/app", facet: v1 }], context);
		const reference = await host.get(Store, {}, context);
		const working = reference.work(context);
		await flushed();
		await host.reload([{ name: "@test/app", facet: v2 }], context);
		await flushed();
		expect(opened).toEqual(["v1"]);
		latch.resolve();
		expect(await working).toBe('v1: old | [{"id":1,"text":"old"}] | v1 ran a');
		expect(await reference.read(context)).toBe('v2: {"list":["old"],"count":1}');
		expect(opened).toEqual(["v1", "v2"]);
		await host.close(context);
		await store.close(context);
	});
});

describe("reload: the reload drain bound", () => {
	fakeTimers();

	it.each([
		{ closeTimeout: 5_000, reloadDrainTimeout: 2_000, deadline: 2_000 },
		{ closeTimeout: 1_000, reloadDrainTimeout: 5_000, deadline: 1_000 },
	])(
		"cuts an old call after $deadline ms and serves the new code",
		async ({ closeTimeout, reloadDrainTimeout, deadline }) => {
			const stuck = deferred();
			const { host, errors } = await loaded((h) => servePure(h, "v1", 1, [stuck.promise]), {
				closeTimeout,
				reloadDrainTimeout,
			});
			const pure = await host.get(Pure, {}, context);
			const old = rejection(pure.bump(context));
			await vi.advanceTimersByTimeAsync(0);
			await reloadApp(host, (h) => servePure(h, "v2", 10));
			await vi.advanceTimersByTimeAsync(deadline - 1);
			expect(errors.map(({ kind }) => kind)).not.toContain("drain_timeout");
			await vi.advanceTimersByTimeAsync(1);
			expect(errors.map(({ kind }) => kind)).toContain("drain_timeout");
			expect(await old).toMatchObject({ code: "released" });
			await vi.advanceTimersByTimeAsync(0);
			expect(pure.label.value).toBe("v2");
			stuck.resolve();
			await host.close(context);
		},
	);
});

describe("reload: two reloads in a row", () => {
	it("the second does not wait for the first's old call, which finishes on its old code; the last code serves", async () => {
		const gate = deferred();
		const { host, errors } = await loaded((h) => servePure(h, "v1", 1, [gate.promise]), { closeTimeout: 60_000 });
		const pure = await host.get(Pure, {}, context);
		const old = pure.bump(context);
		await flushed();
		await reloadApp(host, (h) => servePure(h, "v2", 10));
		let resolved = false;
		const second = reloadApp(host, (h) => servePure(h, "v3", 100)).then(() => {
			resolved = true;
		});
		await flushed();
		// Its report does not wait for the old attempt's drain: resolved within a few turns.
		expect(resolved).toBe(true);
		await second;
		// The old attempt still runs v1's call: the reference sees it live meanwhile.
		expect(pure.label.value).toBe("v1");
		gate.resolve();
		expect(await old).toBe(1);
		expect(await pure.bump(context)).toBe(101);
		expect(pure.label.value).toBe("v3");
		expect(errors).toEqual([]);
		await host.close(context);
	});
});
