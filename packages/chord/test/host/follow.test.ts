// Direct follows, their declaration rules and the memory they keep.

import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { ChordError } from "../../src/data/index.ts";
import { FollowSource } from "../../src/host/follow.ts";
import { followOver } from "../../src/host/follow-over.ts";
import { defineFacet, type FollowAttachment, type FollowObserver } from "../../src/host/index.ts";
import type { JsonValue } from "../../src/json.ts";
import { Batch } from "../../src/state/batch.ts";
import { constant } from "../../src/state/index.ts";
import { WritableSource } from "../../src/state/internal.ts";
import { chordMetrics } from "../../src/telemetry.ts";
import type { NativeWatchable, Watchable } from "../../src/watch.ts";
import {
	changesOf,
	deferred,
	delivered,
	expectCollected,
	instancesOf,
	loaded,
	metered,
	must,
	valuesOf,
	waitLive,
} from "../support.ts";
import {
	type Count,
	Follower,
	Giver,
	overRuntimes,
	Runtime,
	Runtimes,
	replaced,
	served,
	View,
} from "./fixtures/follow.ts";

describe("calls", () => {
	it("inside a running batch: one frame per commit, and a derive over two views computes once with both", async () => {
		const { view, a, b, batch, computes } = await served();
		const calls = changesOf(await view.a.watch(context));
		const sums = changesOf(await view.sum.watch(context));
		const before = computes();
		batch.commit(() => {
			a.set(1);
			a.set(2);
			b.set(10);
		}, context);
		await delivered();
		expect(calls).toEqual([
			{
				kind: "value",
				value: { n: 2 },
				ops: [
					["s", ["n"], 1],
					["s", ["n"], 2],
				],
				retired: false,
			},
		]);
		expect(valuesOf(sums)).toEqual([12]);
		expect(computes() - before).toBe(1);
	});

	it("outside any batch: queued and applied in one batch on the next microtask", async () => {
		const { view, a, b, computes } = await served();
		const sums = changesOf(await view.sum.watch(context));
		const before = computes();
		a.set(1);
		b.set(2);
		expect(view.a.value).toEqual({ n: 0 });
		await delivered();
		expect(view.a.value).toEqual({ n: 1 });
		expect(valuesOf(sums)).toEqual([3]);
		expect(computes() - before).toBe(1);
	});

	it("before the attachment resolved: applied in order on its value", async () => {
		const a = new Runtime();
		const gate = deferred();
		a.gate = gate.promise;
		const serving = served(a);
		await delivered();
		a.set(5);
		a.set(6);
		gate.resolve();
		const { view } = await serving;
		expect(view.a.value).toEqual({ n: 6 });
	});

	it("a failed call fails the member until the next value, which replaces it whole (decision 140)", async () => {
		const { host, view, a } = await served();
		const calls = changesOf(await view.a.watch(context));
		for (const observer of a.observers) observer.advance({ kind: "failed", error: new Error("lost") }, context);
		await delivered();
		expect(() => view.a.value).toThrow("lost");
		a.set(4);
		await delivered();
		expect(calls).toEqual([{ kind: "failed", error: new Error("lost") }, replaced(4)]);
		expect(view.state.value).toEqual({ kind: "live" });
		await host.close(context);
	});
});

describe("types", () => {
	// ERNDL-1289 (D27): Chord keeps only `detach` and calls it on its own, so a runtime's detach needs no receiver.
	it("types an attachment's detach as called on its own", () => {
		expectTypeOf<FollowAttachment<Count>["detach"]>().toEqualTypeOf<(this: void) => void>();
	});

	it("infers the value type from the attachment, without a type argument", async () => {
		const runtime = new Runtime();
		// A runtime's own observe, as Durable's `observeConversation` is: typed by its value, not by Chord's observer.
		const observe = (observer: FollowObserver<Count>) => runtime.attach(observer, context);
		await loaded((h) =>
			h.serve(View, (_, self) => {
				const a = self.follow((observer) => observe(observer));
				expectTypeOf(a).toEqualTypeOf<Watchable<Count>>();
				return { a, sum: self.derive([a], ([x]) => x.n) };
			}),
		);
	});
});

describe("activation", () => {
	it("an absent address fails the activation transient; a failed activation detaches what attached", async () => {
		const a = new Runtime();
		const b = new Runtime();
		b.absent = true;
		const { host, errors } = await loaded((h) =>
			h.serve(View, (_, self) => ({ a: self.follow(a.attach), sum: self.derive([self.follow(b.attach)], () => 0) })),
		);
		await expect(host.get(View, {}, context, { readyTimeout: 50 })).rejects.toThrow("followed address is absent");
		expect(errors.find((error) => error.kind === "activation_failed")).toMatchObject({
			failure: { kind: "transient" },
		});
		await delivered();
		expect([a.attachments, a.detached]).toEqual([1, 1]);
		await host.close(context);
	});

	// Astra, ERNDL-1797 review round 1: a use before the attachment is an activation-order error, not a first failure a
	// watch waits through (an opener awaiting it would wait for its own activation).
	it("a watch asked for before it attached (in a native's open) rejects `not_ready` at once", async () => {
		const runtime = new Runtime(3);
		let early: Promise<unknown> | undefined;
		const { host } = await loaded((h) =>
			h.serve(View, (_, self) => {
				const a = self.follow(runtime.attach);
				self.open(
					async () => {
						early = a.watch(context).then(
							() => "opened",
							(error: ChordError) => error.code,
						);
						return null;
					},
					async () => {},
				);
				return { a, sum: constant(0) };
			}),
		);
		const view = await host.get(View, {}, context);
		expect(await early).toBe("not_ready");
		expect((await view.a.watch(context)).value).toEqual({ n: 3 });
		await host.close(context);
	});
});

describe("ends (R4)", () => {
	it("failed: the live object fails transient once, reported, and its retry attaches again", async () => {
		const { host, errors, view, a, b } = await served();
		a.end({ kind: "failed", error: new ChordError({ code: "unavailable", message: "session failed" }) });
		b.end({ kind: "failed", error: new ChordError({ code: "unavailable", message: "session failed" }) });
		expect(view.state.value).toMatchObject({ kind: "failed", cause: { kind: "transient" } });
		expect((view.state.value as { retryAt?: number }).retryAt).toBeGreaterThan(0);
		expect(errors.filter((error) => error.kind === "object_failed")).toHaveLength(1);
		expect(view.a.value).toEqual({ n: 0 });
		await delivered();
		view.retry();
		await delivered();
		await delivered();
		expect(view.state.value).toEqual({ kind: "live" });
		expect([a.attachments, a.detached, b.attachments]).toEqual([2, 1, 2]);
		a.set(3);
		await delivered();
		expect(view.a.value).toEqual({ n: 3 });
		await host.close(context);
	});

	it("ended: final; a queued retirement reaches the watch first, the value stays, a new watch ends at once", async () => {
		const { host, errors, view, a } = await served();
		const watch = await view.a.watch(context);
		const calls = changesOf(watch);
		a.set(4, true);
		a.end({ kind: "ended" });
		expect(await watch.closed).toEqual({ kind: "ended" });
		expect(calls).toMatchObject([{ kind: "value", value: { n: 4 }, retired: true }]);
		expect(view.a.value).toEqual({ n: 4 });
		const late = await view.a.watch(context);
		expect(late.value).toEqual({ n: 4 });
		expect(await late.closed).toEqual({ kind: "ended" });
		expect(errors).toEqual([]);
		expect(view.state.value).toEqual({ kind: "live" });
		await host.close(context);
	});
});

describe("ends during activation and in one batch (review regressions)", () => {
	it("an end before the attachment resolved keeps the attachment's value on the source", async () => {
		const source = new FollowSource(
			async (observer) => {
				observer.end({ kind: "ended" });
				return { value: { n: 7 }, detach() {} };
			},
			{ label: "early end", context, ended() {} },
			new Batch(() => {}, undefined),
		);
		await source.attach(context);
		expect(source.value).toEqual({ n: 7 });
	});

	it.each([
		["ended", { kind: "ended" } as const],
		["failed", { kind: "failed", error: new Error("early failure") } as const],
	])("an %s end before the attachment resolved fails the activation transient", async (_, end) => {
		const a = new Runtime();
		const gate = deferred();
		a.gate = gate.promise;
		// Loading activates the object (local, empty params): its follow attaches meanwhile.
		const loading = loaded((h) =>
			h.serve(View, (_, self) => {
				const left = self.follow(a.attach);
				return { a: left, sum: self.derive([left], ([x]) => x.n) };
			}),
		);
		await delivered();
		a.end(end);
		gate.resolve();
		const { host, errors } = await loading;
		await delivered();
		expect(errors.find((error) => error.kind === "activation_failed")).toMatchObject({
			failure: { kind: "transient" },
		});
		await host.close(context);
		expect(a.detached).toBe(a.attachments);
	});

	it("an end while the object activates (after its sources attached) fails the activation transient", async () => {
		const a = new Runtime();
		let ended = false;
		const { host, errors } = await loaded((h) =>
			h.serve(View, (_, self) => {
				const left = self.follow(a.attach);
				// The activation computes the derives after the follows attached: the runtime ends then.
				const sum = self.derive([left], ([x]) => {
					if (!ended) {
						ended = true;
						a.end({ kind: "ended" });
					}
					return x.n;
				});
				return { a: left, sum };
			}),
		);
		await expect(host.get(View, {}, context, { readyTimeout: 50 })).rejects.toThrow();
		expect(ended).toBe(true);
		expect(errors.find((error) => error.kind === "activation_failed")).toMatchObject({
			failure: { kind: "transient" },
		});
		await host.close(context);
	});

	it("a retirement and an end inside one batch: the watch gets the retirement, then ends", async () => {
		const batch = new Batch(() => {}, undefined);
		let observer: FollowObserver<unknown> | undefined;
		const source = new FollowSource(
			async (attached) => {
				observer = attached;
				return { value: { n: 7 }, detach() {} };
			},
			{ label: "retirement", context, ended() {} },
			batch,
		);
		await source.attach(context);
		const watch = await source.watch(context);
		const calls = changesOf(watch);
		batch.commit(() => {
			must(observer).advance({ kind: "value", value: { n: 7 }, ops: [], retired: true }, context);
			must(observer).end({ kind: "ended" });
		}, context);
		expect(await watch.closed).toEqual({ kind: "ended" });
		expect(calls).toEqual([{ kind: "value", value: { n: 7 }, ops: [], retired: true }]);
	});

	it("a call and an end outside a batch with nothing watching: a later watch opens at the value and ends", async () => {
		let observer: FollowObserver<unknown> | undefined;
		const source = new FollowSource(
			async (attached) => {
				observer = attached;
				return { value: { n: 0 }, detach() {} };
			},
			{ label: "unwatched", context, ended() {} },
			new Batch(() => {}, undefined),
		);
		await source.attach(context);
		must(observer).advance({ kind: "value", value: { n: 1 }, ops: [["s", ["n"], 1]], retired: true }, context);
		must(observer).end({ kind: "ended" });
		await delivered();
		const watch = await source.watch(context);
		expect(watch.value).toEqual({ n: 1 });
		expect(await watch.closed).toEqual({ kind: "ended" });
		source.detach();
	});

	it("an end outside a batch after calls of two views: the views of one commit are delivered together", async () => {
		const { host, view, a, b, computes } = await served();
		const sums = changesOf(await view.sum.watch(context));
		const before = computes();
		a.set(1, true);
		b.set(2);
		a.end({ kind: "ended" });
		await delivered();
		expect(valuesOf(sums)).toEqual([3]);
		expect(computes() - before).toBe(1);
		await host.close(context);
	});
});

describe("a failed member's kept error (hot swap)", () => {
	it("keeps its error's stack as text: the code that made it is collected while the member stays failed", async () => {
		const { host, view, a } = await served();
		const code = (() => {
			const token = { message: "lost" };
			const fail = (): Error => new Error(token.message, { cause: new Error(`${token.message} below`) });
			for (const observer of a.observers) observer.advance({ kind: "failed", error: fail() }, context);
			return new WeakRef(token);
		})();
		await delivered();
		expect(() => view.a.value).toThrow("lost");
		await expectCollected(code);
		expect(() => view.a.value).toThrow("lost");
		await host.close(context);
	});
});

describe("GC", () => {
	const followed = instancesOf(FollowSource, "attach");

	beforeEach(() => {
		followed.length = 0;
	});

	it("a source its runtime ended is still detached at the object's end, then collected", async () => {
		const a = new Runtime();
		const { host, b } = await served(a);
		a.end({ kind: "ended" });
		await delivered();
		expect([a.detached, b.observers.size]).toEqual([0, 1]);
		await host.close(context);
		expect([a.detached, b.observers.size, followed.length]).toEqual([1, 0, 2]);
		await expectCollected(...followed.splice(0));
	});

	it("an ended object's source over a changing source is collected, unsubscribed, its retry dropped", async () => {
		const a = new Runtime();
		const { host, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const b = new Runtime();
		b.rejects = new Error("no observation");
		give(b);
		await delivered();
		await ref.release();
		await delivered();
		await expectCollected(...followed.splice(0));
		expect([a.observers.size, b.attachments]).toEqual([0, 1]);
		await host.close(context);
	});

	// ERNDL-1289 (D27): the source kept a closure over the whole attachment, and with it the first value.
	it("a live source keeps no first value once a call replaced it", async () => {
		const a = new Runtime();
		const first = new WeakRef(a.value);
		const { host } = await loaded((h) =>
			h.serve(View, (_, self) => ({ a: self.follow(a.attach), sum: constant(0) })),
		);
		const view = await host.get(View, {}, context);
		a.set(1);
		await delivered();
		expect(view.a.value).toEqual({ n: 1 });
		await expectCollected(first);
		await host.close(context);
	});

	// ERNDL-1289 (D27): a follow over a changing source kept its current attachment whole, and with it its first value.
	it("a source over a changing source keeps no first value of its attachments once a call replaced it", async () => {
		const a = new Runtime();
		const firstOfA = new WeakRef(a.value);
		const { host, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		a.set(1);
		await delivered();
		await expectCollected(firstOfA);
		const b = new Runtime(10);
		const firstOfB = new WeakRef(b.value);
		give(b);
		await delivered();
		b.set(11);
		await delivered();
		expect(ref.a.value).toEqual({ n: 11 });
		await expectCollected(firstOfB);
		await host.close(context);
	});
});

describe("a failure before the attachment resolved (hot swap)", () => {
	/** A failure call made by a closure over its own code (a runtime's), sent to `observer`; a weak reference to the code. */
	function failTo(observer: FollowObserver<JsonValue>): WeakRef<object> {
		const code = { message: "transient" };
		const make = (): Error => new Error(code.message);
		observer.advance({ kind: "failed", error: make() }, context);
		return new WeakRef(code);
	}

	it("a followed source keeps it as an inert copy while it attaches", async () => {
		const gate = Promise.withResolvers<{ readonly value: JsonValue; detach(): void }>();
		let observer: FollowObserver<JsonValue> | undefined;
		const source = new FollowSource(
			(given) => {
				observer = given;
				return gate.promise;
			},
			{ label: "pending", context, ended() {} },
			new Batch(() => {}, undefined),
		);
		const attaching = source.attach(context).catch(() => {});
		await delivered();
		const code = failTo(must(observer));
		await expectCollected(code);
		gate.resolve({ value: 1, detach() {} });
		await attaching;
		source.detach();
	});

	it("a source followed over a changing one keeps it as an inert copy while it attaches again", async () => {
		const batch = new Batch(() => {}, undefined);
		const over = new WritableSource<unknown>(1, { context, assertUsable() {} }, batch);
		const gate = Promise.withResolvers<{ readonly value: JsonValue; detach(): void }>();
		let observer: FollowObserver<JsonValue> | undefined;
		const owner = {
			label: "pending",
			context,
			metrics: chordMetrics(undefined),
			live: () => true,
			report() {},
			waiting() {},
		};
		const attach = followOver(
			over,
			(n, given) => {
				if (n === 1) return Promise.resolve({ value: 1, detach() {} });
				observer = given;
				return gate.promise;
			},
			owner,
		);
		const attached = await attach({ advance() {}, end() {} }, context);
		over.set(2);
		await delivered();
		const code = failTo(must(observer));
		await expectCollected(code);
		gate.resolve({ value: 2, detach() {} });
		await delivered();
		attached?.detach();
	});
});

describe("over a changing source: declaration and counts", () => {
	it("follows registry values and writables only: another source breaks the factory", async () => {
		const { host } = await loaded((h) =>
			h.serve(View, (_, self) => {
				const a = self.follow(new Runtime().attach);
				const sum = self.derive([a], ([x]) => x.n);
				self.follow(sum as unknown as NativeWatchable<Runtime>, (runtime, observer, ctx) =>
					runtime.attach(observer, ctx),
				);
				return { a, sum };
			}),
		);
		await expect(host.get(View, {}, context)).rejects.toThrow("follows registry values and writables");
		await host.close(context);
	});

	it("counts its attachments: one per new value it attached to, one per retry", async () => {
		const { telemetry } = await metered();
		const control: { give?: (runtime: Runtime | undefined) => void } = {};
		const { host } = await loaded(
			(h) => {
				h.serve(Runtimes, { compose: (table) => table[0]?.value });
				h.serve(Giver, (_, self) => {
					const given = self.writable<Runtime | undefined>(new Runtime());
					self.contribute(Runtimes, given);
					control.give = (runtime) => given.set(runtime);
					return {};
				});
				h.serve(Follower, (_, self) => ({
					a: self.follow(self.registry(Runtimes), (runtime, observer, ctx) => runtime.attach(observer, ctx)),
				}));
			},
			{ telemetry },
		);
		const ref = host.hold(Follower, { id: "1" }, context);
		await waitLive(ref);
		const b = new Runtime(1);
		b.rejects = new Error("no observation");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		control.give!(b);
		await vi.advanceTimersByTimeAsync(0);
		b.rejects = undefined;
		await vi.advanceTimersByTimeAsync(1_000);
		vi.useRealTimers();
		const attaches = telemetry.getMetrics().filter((metric) => metric.name === "chord.follow.attaches");
		const by = (reason: string) =>
			attaches.filter((metric) => metric.attributes?.reason === reason).reduce((n, metric) => n + metric.value, 0);
		expect([by("value"), by("retry"), b.attachments]).toEqual([2, 1, 2]);
		await host.close(context);
	});

	// Astra, round 2 of this change (S1): staging took a factory's derive for a writable.
	it("staging a follow over a factory's derive rejects the reload, preserving working code", async () => {
		const { host } = await loaded((h) =>
			h.serve(View, (_, self) => {
				const a = self.follow(new Runtime(7).attach);
				return { a, sum: self.derive([a], ([x]) => x.n) };
			}),
		);
		try {
			const ref = await host.get(View, {}, context);
			const result = await host.reload(
				[
					{
						name: "@test/app",
						facet: defineFacet((h) =>
							h.serve(View, (_, self) => {
								const a = self.follow(new Runtime().attach);
								const sum = self.derive([a], ([x]) => x.n);
								self.follow(sum, async (n) => ({ value: n, detach() {} }));
								return { a, sum };
							}),
						),
					},
				],
				context,
			);
			await delivered();
			expect(result.failed).toMatchObject([
				{
					plugin: "@test/app",
					error: { message: expect.stringContaining("follows registry values and writables") },
				},
			]);
			expect([result.plugins.changed, ref.state.value.kind, ref.sum.value]).toEqual([[], "live", 7]);
		} finally {
			await host.close(context);
		}
	});
});
