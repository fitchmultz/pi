// Errors that survive an attempt or plugin generation without retaining its code.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { int, local, method } from "../../src/contracts/index.ts";
import type { FailureCause, Principal } from "../../src/data/index.ts";
import { Attempt } from "../../src/host/attempt.ts";
import { createHost, defineFacet, type Facet, type Host, type HostError } from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import { LoadedFacets, type SetEntry } from "../../src/surfaces/index.ts";
import { deferred, expectCollected, failures, flushed, loaded, must } from "../support.ts";

describe("what a host keeps of a failure past its call (hot swap)", () => {
	const Store = local("gc.store", { version: 1, params: {}, members: { n: int() } });
	const Waiter = local("gc.waiter", { version: 1, params: {}, members: { n: int() } });
	const Other = local("gc.other", { version: 1, params: {}, members: { n: int() } });
	const waiter = defineFacet((h) => h.serve(Waiter, (_, self) => ({ n: self.get(Store, {}).n })));

	/** A plugin of the set: its facet, the same object while its digest is the same. */
	function entry(name: string, digest: string, facet: Facet<Principal>): SetEntry {
		return { name, digest, dir: undefined, prepare: () => ({ kind: "facet", facet, digest }) };
	}

	/** `@gc/other`'s facet of generation `generation`, and a weak reference to what only its code keeps. */
	function other(generation: number): { readonly facet: Facet<Principal>; readonly code: WeakRef<object> } {
		const token = { generation };
		const facet = defineFacet((h) => h.serve(Other, () => ({ n: constant(token.generation) })));
		return { facet, code: new WeakRef(token) };
	}

	/**
	 * Loads `@gc/store` (`store`), `@gc/waiter` (whose host-lifetime object gets the store at load) and `@gc/other`
	 * through `LoadedFacets`, every frame captured (as a host started deeper, under an app's own start, captures them):
	 * an error made during the load and kept would keep the load's frames, and with them every facet it loaded. Then
	 * reloads `@gc/other` to its next generation; its first must be collected while the app keeps what `onError` got
	 * (the reports it returns).
	 */
	async function otherCollected(
		store: Facet<Principal>,
		loadedThen: (host: Host) => Promise<void>,
	): Promise<readonly HostError[]> {
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		const limit = Error.stackTraceLimit;
		Error.stackTraceLimit = Number.POSITIVE_INFINITY;
		const first = async (): Promise<{ readonly facets: LoadedFacets; readonly code: WeakRef<object> }> => {
			const { facet, code } = other(0);
			const sets = [
				entry("@gc/store", "s", store),
				entry("@gc/waiter", "w", waiter),
				entry("@gc/other", "0", facet),
			];
			const { loaded: facets } = await LoadedFacets.load(host, [], sets, context);
			return { facets, code };
		};
		try {
			const { facets, code } = await first().finally(() => {
				Error.stackTraceLimit = limit;
			});
			await loadedThen(host);
			const next = other(1);
			const sets = [
				entry("@gc/store", "s", store),
				entry("@gc/waiter", "w", waiter),
				entry("@gc/other", "1", next.facet),
			];
			await facets.reload(host, sets, context);
			await flushed();
			await expectCollected(code);
			return errors;
		} finally {
			await host.close(context);
		}
	}

	it("a check that parked at load and went on keeps no cause", async () => {
		const gate = deferred();
		const slow = defineFacet((h) =>
			h.serve(Store, (_, self) => {
				self.open(
					() => gate.promise,
					() => {},
				);
				return { n: constant(1) };
			}),
		);
		setTimeout(() => gate.resolve(), 0);
		// The waiter parks on the slow store at load (its first check's cause: "gc.store is loading"), then goes live.
		const errors = await otherCollected(slow, async (host) => {
			const waiting = await host.get(Waiter, {}, context);
			expect(waiting.n.value).toBe(1);
			waiting.release();
		});
		expect(errors).toEqual([]);
	});

	it("a failed state and its report keep their errors' stacks as text, causes included", async () => {
		const broken = defineFacet((h) =>
			h.serve(Store, () => {
				throw new Error("no store configured");
			}),
		);
		// The store fails broken at load and the waiter stays parked on it: both keep the factory's error (the waiter
		// as its cause), and onError got the failure.
		const errors = await otherCollected(broken, async (host) => {
			const waiting = host.hold(Waiter, {}, context);
			await flushed();
			expect(waiting.state.value).toMatchObject({
				kind: "failed",
				cause: { kind: "waiting", error: { message: "waiting for gc.store: gc.store: no store configured" } },
			});
			waiting.release();
		});
		expect(failures(errors)).toEqual(["gc.store: broken"]);
	});

	it("a parked attempt's first check keeps its cause only while it parks", async () => {
		const A = local("gc.a", { version: 1, params: {}, members: { n: int() } });
		const B = local("gc.b", { version: 1, params: {}, members: { n: int() } });
		let checked: (() => Promise<FailureCause | undefined>) | undefined;
		const a = {
			name: "@gc/a",
			facet: defineFacet((h) =>
				h.serve(A, (_, self) => {
					// The attempt itself: what a reload's report asks.
					if (!(self instanceof Attempt)) {
						throw new Error("expected an attempt during activation");
					}
					checked = () => self.checked;
					return { n: self.get(B, {}).n };
				}),
			),
		};
		const b = { name: "@gc/b", facet: defineFacet((h) => h.serve(B, () => ({ n: constant(1) }))) };
		const host = createHost({ onError: () => {} });
		await host.load([a], context);
		await flushed();
		expect((await must(checked)())?.kind).toBe("waiting");
		await host.reload([a, b], context);
		const ref = await host.get(A, {}, context);
		expect(ref.n.value).toBe(1);
		// Its park is over: the check keeps no cause (it would keep its error for the attempt's life).
		expect(await must(checked)()).toBeUndefined();
		ref.release();
		await host.close(context);
	});

	it("an error onError gets is the original, its stack (and its causes') made text: an app keeping it keeps no frames", async () => {
		const R = local("gc.routine", { version: 1, params: {}, members: { n: int() } });
		let thrown: Error | undefined;
		let code: WeakRef<object> | undefined;
		const { host, errors } = await loaded((h) =>
			h.serve(R, (_, self) => {
				self.onLive(async () => {
					const token = { t: 1 };
					code = new WeakRef(token);
					const fail = (): never => {
						thrown = new Error(`routine ${token.t}`, { cause: new Error("below") });
						throw thrown;
					};
					fail();
				});
				return { n: constant(1) };
			}),
		);
		const ref = await host.get(R, {}, context);
		await vi.waitFor(() => expect(errors.some(({ kind }) => kind === "routine_failed")).toBe(true));
		const report = must(errors.find(({ kind }) => kind === "routine_failed"));
		if (report.kind !== "routine_failed") {
			throw new Error("expected a routine failure");
		}
		expect(report.error).toBe(thrown);
		thrown = undefined;
		await expectCollected(must(code));
		ref.release();
		await host.close(context);
	});

	it.each(["load", "reload"] as const)(
		"a %s report keeps an inert copy of a setup's error: the rejected facet's code is collected",
		async (step) => {
			const host = createHost({ onError: () => {} });
			if (step === "reload") {
				await host.load([], context);
			}
			const { report, code } = await (async () => {
				const token = { generation: 0 };
				class SetupError extends Error {
					get generation(): number {
						return token.generation;
					}
				}
				const facet = defineFacet(() => {
					throw new SetupError("no setup", { cause: () => token.generation });
				});
				const outcome = await host[step]([{ name: "@gc/bad", facet }], context);
				return { report: outcome, code: new WeakRef(token) };
			})();
			await expectCollected(code);
			const { error } = must(report.failed[0]);
			expect(report.failed).toHaveLength(1);
			expect(error).toMatchObject({ message: 'plugin "@gc/bad": no setup', cause: { message: "no setup" } });
			await host.close(context);
		},
	);

	/** An error whose enumerable `diagnostic` is a getter that throws: copying it must not run it. */
	function unreadable(): Error {
		return Object.defineProperty(new Error("setup failed"), "diagnostic", {
			enumerable: true,
			get() {
				throw new Error("resource closed");
			},
		});
	}

	it("a setup's error with a throwing accessor: the load reports it and loads the rest", async () => {
		const Good = local("gc.good", { version: 1, params: {}, members: { n: int() } });
		const host = createHost({ onError: () => {} });
		const report = await host.load(
			[
				{
					name: "@gc/bad",
					facet: defineFacet(() => {
						throw unreadable();
					}),
				},
				{ name: "@gc/good", facet: defineFacet((h) => h.serve(Good, () => ({ n: constant(1) }))) },
			],
			context,
		);
		expect(must(report.failed[0]).error).toHaveProperty("message", expect.stringMatching(/setup failed$/));
		expect((await host.get(Good, {}, context)).n.value).toBe(1);
		await host.close(context);
	});

	it("a factory's error with a throwing accessor: the activation fails broken and the load goes on", async () => {
		const Bad = local("gc.bad", { version: 1, params: {}, members: { n: int() } });
		const { host, errors } = await loaded((h) =>
			h.serve(Bad, () => {
				throw unreadable();
			}),
		);
		expect(failures(errors)).toEqual(["gc.bad: broken"]);
		await host.close(context);
	});

	it("a call failing with an aggregate whose entry is a getter that throws: the caller gets that aggregate", async () => {
		const Run = local("gc.aggregate", { version: 1, params: {}, members: { go: method() } });
		let runs = 0;
		const aggregate = new AggregateError([new Error("child")], "no result");
		Object.defineProperty(aggregate.errors, 0, {
			get() {
				runs++;
				throw new Error("resource closed");
			},
		});
		const { host } = await loaded((h) =>
			h.serve(Run, () => ({
				go: async () => {
					throw aggregate;
				},
			})),
		);
		const ref = await host.get(Run, {}, context);
		expect([await ref.go(context).catch((error: unknown) => error), runs]).toEqual([aggregate, 0]);
		ref.release();
		await host.close(context);
	});

	it("a plugin name given twice in a reload: the report keeps a copy, the retired generation is collected", async () => {
		const Same = local("gc.same", { version: 1, params: {}, members: { n: int() } });
		const host = createHost({ onError: () => {} });
		await host.load([], context);
		const { report, code } = await (async () => {
			const token = { generation: 0 };
			const plugin = {
				name: "@gc/same",
				facet: defineFacet((h) => h.serve(Same, () => ({ n: constant(token.generation) }))),
			};
			return { report: await host.reload([plugin, plugin], context), code: new WeakRef(token) };
		})();
		expect(report.failed.map(({ plugin }) => plugin)).toEqual(["@gc/same"]);
		await host.reload([], context);
		await expectCollected(code);
		await host.close(context);
	});

	it("a call's rejection is the error itself, its stack and its cause's made text: a caller keeping it keeps no frames", async () => {
		const Run = local("gc.run", { version: 1, params: {}, members: { run: method() } });
		const host = createHost({ onError: () => {} });
		const { error, code } = await (async () => {
			const token = { generation: 0 };
			const facet = defineFacet((h) =>
				h.serve(Run, () => ({
					run: async () => {
						throw new Error(`bad ${token.generation}`, { cause: new Error("why") });
					},
				})),
			);
			await host.load([{ name: "@gc/run", facet }], context);
			const ref = await host.get(Run, {}, context);
			const outcome = await ref.run(context).catch((thrown: unknown) => thrown);
			ref.release();
			return { error: outcome, code: new WeakRef(token) };
		})();
		await host.reload([], context);
		await expectCollected(code);
		expect(error).toHaveProperty("message", "bad 0");
		await host.close(context);
	});

	it("a factory's error 10,000 causes deep, looping through an aggregate: the load reports it and goes on", async () => {
		const Deep = local("gc.deep", { version: 1, params: {}, members: { n: int() } });
		const root = new Error("head");
		let deep = root;
		for (let i = 0; i < 10_000; i++) {
			deep = new Error("wrapped", { cause: deep });
		}
		root.cause = new AggregateError([root, deep], "both");
		const { host, errors } = await loaded((h) =>
			h.serve(Deep, () => {
				throw deep;
			}),
		);
		expect(failures(errors)).toEqual(["gc.deep: broken"]);
		await host.close(context);
	});
});
