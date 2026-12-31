// Following registry values through withdrawal, compose failure, and provider reload.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { createHost, defineFacet } from "../../src/host/index.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { changesOf, deferred, delivered, loaded, must, waitLive } from "../support.ts";
import { Follower, follower, Giver, Giver2, overRuntimes, Runtime, Runtimes, replaced } from "./fixtures/follow.ts";
import { hostImplementation } from "./fixtures/host.ts";

/**
 * A registry that fails without a last good value once its one contributor leaves (its decision 5): the giver's own
 * follow fails it (`failGiver`); with `pause`, the follower's native waits for it before its follow attaches.
 */
async function failingRegistry(pause?: Promise<void>, options: { readyTimeout?: number } = {}) {
	const a = new Runtime(1);
	const started = deferred();
	let failGiver = () => {};
	const { host, errors } = await loaded((h) => {
		h.serve(Runtimes, {
			compose: (table) => {
				if (table.length === 0) {
					throw new Error("giver gone");
				}
				return must(table[0]).value;
			},
		});
		h.serve(Giver, (_, self) => {
			self.contribute(Runtimes, a);
			self.follow(async (observer) => {
				failGiver = () => observer.end({ kind: "failed", error: new Error("giver failed") });
				return { value: 1, detach() {} };
			});
			return {};
		});
		h.serve(Follower, (_, self) => {
			const registry = self.registry(Runtimes);
			if (pause) {
				self.open(
					async () => {
						started.resolve();
						await pause;
						return 0;
					},
					async () => {},
				);
			}
			const view = self.follow(registry, (runtime, observer, ctx) => runtime.attach(observer, ctx));
			return { a: view };
		});
	}, options);
	return { host, errors, a, failGiver: () => failGiver(), started: started.promise };
}

// Astra, round 2 of this change (M2): `over` failing with no last good value threw from Chord's observer and leaked.
describe("over a changing source: a registry with no usable value", () => {
	it("a failed registry with no last good value detaches the unavailable runtime; its calls cannot throw", async () => {
		const { host, a, failGiver } = await failingRegistry();
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			const registry = await host.registry(Runtimes, context);
			failGiver();
			await delivered();
			expect(() => registry.value).toThrow("giver gone");
			expect(() => a.set(9)).not.toThrow();
			expect([a.observers.size, ref.a.value]).toEqual([0, { n: 1 }]);
		} finally {
			await host.close(context);
		}
	});

	it("a registry that loses its value between the dependency check and first attach keeps no ended follow", async () => {
		const gate = deferred();
		const { host, failGiver, started } = await failingRegistry(gate.promise);
		const source = hostImplementation(host).registryRecord(Runtimes.name).value(Runtimes.version);
		try {
			const ref = host.hold(Follower, { id: "1" }, context);
			await started;
			failGiver();
			await delivered();
			gate.resolve();
			await delivered();
			// No usable value is waited for under the activation's deadline, as `undefined` is.
			expect(ref.state.value.kind).toBe("loading");
			ref.release();
			await delivered();
			expect([source.dependents.size, source.watched]).toEqual([0, false]);
		} finally {
			gate.resolve();
			await host.close(context);
		}
	});

	it("attaches again once the registry has a usable value", async () => {
		const { host, a, failGiver } = await failingRegistry();
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			const calls = changesOf(await ref.a.watch(context));
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			failGiver();
			await vi.advanceTimersByTimeAsync(0);
			expect(a.observers.size).toBe(0);
			// The giver's object retries after its backoff and contributes the runtime again.
			await vi.advanceTimersByTimeAsync(1_000);
			vi.useRealTimers();
			await delivered();
			a.set(5);
			await delivered();
			expect([a.observers.size, ref.a.value, calls]).toEqual([
				1,
				{ n: 5 },
				[replaced(1), { kind: "value", value: { n: 5 }, ops: [["s", ["n"], 5]], retired: false }],
			]);
		} finally {
			vi.useRealTimers();
			await host.close(context);
		}
	});
});

// Astra, round 3 of this change: the first wait for a registry with no usable value is bounded by the deadline (the
// decided expectation), its error naming the registry (Opus, round 3).
describe("over a changing source: the first wait under the deadline", () => {
	it("an unusable registry does not extend the attempt's deadline or leave a dependent afterwards", async () => {
		const gate = deferred();
		const { host, errors, failGiver, started } = await failingRegistry(gate.promise, { readyTimeout: 200 });
		const source = hostImplementation(host).registryRecord(Runtimes.name).value(Runtimes.version);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			const ref = host.hold(Follower, { id: "1" }, context);
			await started;
			failGiver();
			await vi.advanceTimersByTimeAsync(0);
			gate.resolve();
			await vi.advanceTimersByTimeAsync(199);
			expect([ref.state.value.kind, source.dependents.size]).toEqual(["loading", 1]);
			await vi.advanceTimersByTimeAsync(1);
			expect([ref.state.value.kind, source.dependents.size]).toEqual(["failed", 0]);
			expect(errors.find((error) => error.kind === "activation_failed")).toMatchObject({
				failure: {
					error: {
						message:
							"app.follower(1): did not become live within 200 ms (waiting for a value of registry app.runtimes)",
					},
				},
			});
		} finally {
			gate.resolve();
			vi.useRealTimers();
			await host.close(context);
		}
	});

	it("waits for a newly usable value under the same attempt, without an activation failure", async () => {
		const gate = deferred();
		const { host, failGiver, started, a } = await failingRegistry(gate.promise);
		try {
			const ref = host.hold(Follower, { id: "1" }, context);
			await started;
			failGiver();
			await delivered();
			gate.resolve();
			await delivered();
			expect([ref.state.value.kind, a.attachments]).toEqual(["loading", 0]);
			const giver = host.hold(Giver, {}, context);
			giver.retry();
			await waitLive(ref);
			expect([ref.a.value, a.attachments]).toEqual([{ n: 1 }, 1]);
		} finally {
			gate.resolve();
			await host.close(context);
		}
	});
});

// Astra, round 4 of this change (S2): an ended or failed value withdrawn and given again in the next batch.
describe("over a changing source: an idle value withdrawn and given again", () => {
	it.each(["ended", "failed"])(
		"a %s address withdrawn in one batch and given again in the next is observed without waiting for another input",
		async (end) => {
			const a = new Runtime(1);
			const { host, hold, give } = await overRuntimes(a);
			try {
				const ref = hold();
				await waitLive(ref);
				const registry = await host.registry(Runtimes, context);
				const frames: string[] = [];
				const observed = registry.observe(
					{
						advance(call) {
							if (call.kind === "value") {
								frames.push(call.value === undefined ? "absent" : "present");
							}
						},
						end() {},
					},
					context,
				);
				a.end(end === "ended" ? { kind: "ended" } : { kind: "failed", error: new Error("was unavailable") });
				await delivered();
				// Separate commits, not A/undefined/A *inside one commit*; native readers see both.
				give(undefined);
				give(a);
				await delivered();
				a.set(3);
				await delivered();
				observed.detach();
				expect([frames, a.attachments, a.observers.size]).toEqual([["absent", "present"], 2, 1]);
				expect(ref.a.value).toEqual({ n: 3 });
			} finally {
				await host.close(context);
			}
		},
	);
});

// Astra, round 4 of this change: contributions changed while no provider served the registry, read meanwhile.
describe("over a changing source: reads while its registry has no provider", () => {
	it("a contribution changed between unserved reads is the one the restored provider composes, then later contributions still wake it", async () => {
		const a = new Runtime(1),
			b = new Runtime(2),
			c = new Runtime(3),
			d = new Runtime(4);
		let give = (_v: Runtime) => {};
		const consumer = { name: "@test/consumer", facet: follower() };
		const giver = {
			name: "@test/giver",
			facet: defineFacet((h) =>
				h.serve(Giver, (_, self) => {
					const v = self.writable(a);
					self.contribute(Runtimes, v);
					give = (r) => v.set(r);
					return {};
				}),
			),
		};
		const provider = {
			name: "@test/provider",
			facet: defineFacet((h) => h.serve(Runtimes, { compose: (t) => t[0]?.value })),
		};
		const host = createHost({ onError() {} });
		try {
			await host.load([provider, giver, consumer], context);
			const ref = await host.get(Follower, { id: "1" }, context);
			const registry = await host.registry(Runtimes, context);
			const calls = changesOf(await ref.a.watch(context));
			await host.reload([giver, consumer], context);
			await delivered();
			expect(() => registry.value).toThrow("no plugin serves");
			expect([ref.state.value.kind, ref.a.value, a.observers.size]).toEqual(["live", { n: 1 }, 0]);
			give(b);
			expect(() => registry.value).toThrow("no plugin serves");
			give(c);
			expect(() => registry.value).toThrow("no plugin serves");
			await host.reload([giver, consumer, provider], context);
			await delivered();
			expect(registry.value).toBe(c);
			expect(c.observers.size).toBe(1);
			give(d);
			await delivered();
			expect([registry.value === d, ref.a.value, calls, b.attachments]).toEqual([
				true,
				{ n: 4 },
				[replaced(3), replaced(4)],
				0,
			]);
		} finally {
			await host.close(context);
		}
	});
});

// Astra, round 4 of this change (S1): the reader's registry version not served, then served again.
describe("over a changing source: its registry version served again", () => {
	it("a table change while this reader's version is not served cannot hide its compatible provider returning", async () => {
		const a = new Runtime(1),
			b = new Runtime(2);
		const V2 = defineRegistry<Runtime | undefined, Runtime | undefined>(Runtimes.name, { version: 2 });
		let give = (_r: Runtime) => {};
		const consumer = { name: "@test/consumer", facet: follower() };
		const giver = {
			name: "@test/giver",
			facet: defineFacet((h) =>
				h.serve(Giver, (_, self) => {
					const v = self.writable(a);
					give = (r) => v.set(r);
					self.contribute(Runtimes, v);
					return {};
				}),
			),
		};
		const v1 = {
			name: "@test/provider",
			facet: defineFacet((h) => h.serve(Runtimes, { compose: (t) => t[0]?.value })),
		};
		const v2 = { name: "@test/provider", facet: defineFacet((h) => h.serve(V2, { compose: () => undefined })) };
		const host = createHost({ onError() {} });
		try {
			await host.load([giver, consumer, v1], context);
			const ref = await host.get(Follower, { id: "1" }, context);
			const registry = await host.registry(Runtimes, context);
			const calls = changesOf(await ref.a.watch(context));
			await host.reload([giver, consumer, v2], context);
			await delivered();
			expect(() => registry.value).toThrow("version 1 is not served");
			expect(a.observers.size).toBe(0);
			give(b);
			await delivered();
			expect(() => registry.value).toThrow("version 1 is not served");
			await host.reload([giver, consumer, v1], context);
			await delivered();
			expect(registry.value).toBe(b);
			expect([ref.a.value, b.observers.size, calls]).toEqual([{ n: 2 }, 1, [replaced(2)]]);
		} finally {
			await host.close(context);
		}
	});
});

// Astra, round 5 of this change (S4): a committed withdrawal with no last good value wakes an idle member.
describe("over a changing source: an idle value and a registry with no last good value", () => {
	it.each(["ended", "failed"])(
		"a %s idle runtime is woken when a separate contributor restores the same value after an unusable commit",
		async (end) => {
			const runtime = new Runtime(1);
			let remove = () => {},
				restore = () => {};
			const { host } = await loaded((h) => {
				h.serve(Runtimes, {
					compose: (table) => {
						const current = table.find((each) => each.value !== undefined)?.value;
						if (current === undefined) {
							throw new Error("no usable contribution");
						}
						return current;
					},
				});
				h.serve(Giver, (_, self) => {
					self.contribute(Runtimes, runtime);
					self.follow(async (observer) => {
						remove = () => observer.end({ kind: "failed", error: new Error("giver left") });
						return { value: 1, detach() {} };
					});
					return {};
				});
				h.serve(Giver2, (_, self) => {
					const next = self.writable<Runtime | undefined>(undefined);
					self.contribute(Runtimes, next);
					restore = () => next.set(runtime);
					return {};
				});
				h.serve(Follower, (_, self) => ({ a: self.follow(self.registry(Runtimes), (r, o, c) => r.attach(o, c)) }));
			});
			try {
				const ref = await host.get(Follower, { id: "1" }, context),
					registry = await host.registry(Runtimes, context);
				runtime.end(end === "ended" ? { kind: "ended" } : { kind: "failed", error: new Error("retry later") });
				await delivered();
				remove();
				expect(() => registry.value).toThrow("no usable contribution");
				restore();
				expect(registry.value).toBe(runtime);
				await delivered();
				runtime.set(2);
				await delivered();
				expect([runtime.attachments, runtime.observers.size]).toEqual([2, 1]);
				expect(ref.a.value).toEqual({ n: 2 });
			} finally {
				await host.close(context);
			}
		},
	);
});

// Astra, round 5 of this change (S4, controls): a failure that keeps the last good value is no withdrawal.
describe("over a changing source: an idle value and a registry failing with its last good value", () => {
	it.each(["ended", "failed"])(
		"does not wake the idle %s observation on a failure that kept its input",
		async (end) => {
			const runtime = new Runtime(1);
			let give = (_r: Runtime | undefined) => {};
			const { host } = await loaded((h) => {
				h.serve(Runtimes, {
					compose: (table) => {
						const r = table[0]?.value;
						if (r === undefined) {
							throw new Error("last good stays");
						}
						return r;
					},
				});
				h.serve(Giver, (_, self) => {
					const value = self.writable<Runtime | undefined>(runtime);
					give = (r) => value.set(r);
					self.contribute(Runtimes, value);
					return {};
				});
				h.serve(Follower, (_, self) => ({ a: self.follow(self.registry(Runtimes), (r, o, c) => r.attach(o, c)) }));
			});
			try {
				await host.get(Follower, { id: "1" }, context);
				const registry = await host.registry(Runtimes, context);
				runtime.end(end === "ended" ? { kind: "ended" } : { kind: "failed", error: new Error("not available") });
				await delivered();
				give(undefined);
				expect(registry.value).toBe(runtime);
				give(runtime);
				await delivered();
				expect([runtime.attachments, runtime.observers.size]).toEqual([1, 0]);
			} finally {
				await host.close(context);
			}
		},
	);
});

// Astra, round 6 of this change: an idle value reads the committed value on the batch of its source's host.
describe("over a changing source: an idle value and its source's batch", () => {
	it.each(["ended", "failed"])(
		"a registry from another in-process host wakes an idle %s observation on a committed withdrawal and reoffer",
		async (end) => {
			const runtime = new Runtime(1);
			const source = await overRuntimes(runtime);
			const registry = await source.host.registry(Runtimes, context);
			const { host } = await loaded((h) =>
				h.serve(Follower, (_, self) => ({ a: self.follow(registry, (r, o, c) => r.attach(o, c)) })),
			);
			try {
				const ref = await host.get(Follower, { id: "1" }, context);
				runtime.end(
					end === "ended" ? { kind: "ended" } : { kind: "failed", error: new Error("ended before withdrawal") },
				);
				await delivered();
				source.give(undefined);
				source.give(runtime);
				await delivered();
				runtime.set(2);
				await delivered();
				expect([runtime.attachments, runtime.observers.size]).toEqual([2, 1]);
				expect(ref.a.value).toEqual({ n: 2 });
			} finally {
				await host.close(context);
				await source.host.close(context);
			}
		},
	);
	it.each(["ended", "failed"])(
		"re-offering %s in a second deferred commit wakes it, but one commit ending at A does not",
		async (end) => {
			const runtime = new Runtime(1);
			const { host, hold, give } = await overRuntimes(runtime);
			try {
				const ref = hold();
				await waitLive(ref);
				const batch = hostImplementation(host).batch;
				runtime.end(
					end === "ended" ? { kind: "ended" } : { kind: "failed", error: new Error("ended before withdrawal") },
				);
				await delivered();
				batch.commit(() => {
					give(undefined);
					give(runtime);
				}, context);
				await delivered();
				expect([runtime.attachments, runtime.observers.size]).toEqual([1, 0]);
				batch.commit(() => {
					give(undefined);
					batch.flushing(() => give(runtime));
				}, context);
				await delivered();
				runtime.set(2);
				await delivered();
				expect([runtime.attachments, runtime.observers.size, ref.a.value]).toEqual([2, 1, { n: 2 }]);
			} finally {
				await host.close(context);
			}
		},
	);
});
