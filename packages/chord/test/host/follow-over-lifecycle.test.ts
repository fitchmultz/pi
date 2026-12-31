// Replacement, failure, retry, and detach of observations over a changing source.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { local, str, unknown } from "../../src/contracts/index.ts";
import { applyImmutable } from "../../src/delta/index.ts";
import {
	createHost,
	defineFacet,
	type FollowAttach,
	type FollowObserver,
	type HostError,
} from "../../src/host/index.ts";
import { constant } from "../../src/state/index.ts";
import { changesOf, deferred, delivered, expectCollected, loaded, must, valuesOf, waitLive } from "../support.ts";
import {
	type Count,
	Follower,
	follower,
	Giver,
	Giver2,
	gated,
	overRuntimes,
	Runtime,
	Runtimes,
	replaced,
	View,
} from "./fixtures/follow.ts";
import { hostImplementation } from "./fixtures/host.ts";

describe("over a changing source: failure and retry (decision 131)", () => {
	// The issue's test 3; Opus M2, Fable S3 ("fails the follow when the next harness cannot be observed").
	it("an attachment that rejects fails the member once, the object stays live, and the backoff's retry follows", async () => {
		const { host, errors, give, hold } = await overRuntimes(new Runtime());
		const ref = hold();
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		const b = new Runtime(10);
		b.rejects = new Error("no observation");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		give(b);
		await vi.advanceTimersByTimeAsync(0);
		expect(valuesOf(calls)).toEqual([{ failed: "no observation" }]);
		expect(() => ref.a.value).toThrow("no observation");
		expect(ref.state.value).toEqual({ kind: "live" });
		expect(errors).toMatchObject([{ kind: "follow_failed", object: "app.follower(1)" }]);
		b.rejects = undefined;
		await vi.advanceTimersByTimeAsync(999);
		expect(b.attachments).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		vi.useRealTimers();
		await delivered();
		expect(calls.slice(1)).toEqual([replaced(10)]);
		expect(b.attachments).toBe(2);
		expect(errors).toHaveLength(1);
		await host.close(context);
	});

	it("a failed member attaches again at once on the next value of its source, with no second report", async () => {
		const { host, errors, give, hold } = await overRuntimes(new Runtime());
		const ref = hold();
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		const b = new Runtime(10);
		b.rejects = new Error("no observation");
		give(b);
		await delivered();
		give(new Runtime(20));
		await delivered();
		expect(valuesOf(calls)).toEqual([{ failed: "no observation" }, { n: 20 }]);
		expect(calls[1]).toEqual(replaced(20));
		expect(errors.map((error) => error.kind)).toEqual(["follow_failed"]);
		await host.close(context);
	});

	// Decision 131 (main session); Opus S1, Astra "a genuine end from the still-given harness fails the follower".
	it("a failed end of the runtime still given fails the member, not the object, and its retry attaches again", async () => {
		const a = new Runtime(3);
		const { host, errors, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		a.end({ kind: "failed", error: new Error("session failed") });
		await vi.advanceTimersByTimeAsync(0);
		expect(valuesOf(calls)).toEqual([{ failed: "session failed" }]);
		expect(ref.state.value).toEqual({ kind: "live" });
		expect(errors.map((error) => error.kind)).toEqual(["follow_failed"]);
		await vi.advanceTimersByTimeAsync(1_000);
		vi.useRealTimers();
		await delivered();
		expect(calls.slice(1)).toEqual([replaced(3)]);
		expect([a.attachments, a.detached]).toEqual([2, 1]);
		await host.close(context);
	});

	it("an ended end of the runtime still given keeps the value, the watches open, until the next value attaches", async () => {
		const a = new Runtime(3);
		const { host, errors, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const watch = await ref.a.watch(context);
		const calls = changesOf(watch);
		a.end({ kind: "ended" });
		await delivered();
		expect([calls, ref.a.value, a.detached]).toEqual([[], { n: 3 }, 1]);
		give(new Runtime(4));
		await delivered();
		expect(calls).toEqual([replaced(4)]);
		expect(errors).toEqual([]);
		await watch.stop();
		await host.close(context);
	});

	// Astra, round 1 of this change (M2): a recovery failing before its replacement published showed a healthy member.
	it("a recovery which itself ends failed before its frame flushes is not shown healthy", async () => {
		const a = new Runtime(1),
			b = gated(2);
		const { host, give, hold } = await overRuntimes(a);
		const ref = hold();
		try {
			await waitLive(ref);
			const calls = changesOf(await ref.a.watch(context));
			a.end({ kind: "failed", error: new Error("lost A") });
			await delivered();
			expect(() => ref.a.value).toThrow("lost A");
			give(b.runtime);
			await delivered();
			b.open();
			await Promise.resolve();
			await Promise.resolve();
			b.runtime.end({ kind: "failed", error: new Error("lost B") });
			await delivered();
			expect(b.runtime.observers.size).toBe(0);
			expect(calls.at(-1)?.kind).toBe("failed");
			expect(() => ref.a.value).toThrow("lost");
		} finally {
			await host.close(context);
		}
	});

	// Astra, round 1 of this change (M5): a runtime's end ran the plugin's detach inside the commit.
	it("a failed end inside a batch runs the plugin's detach outside that batch", async () => {
		const Token = local("app.token", { version: 1, params: { id: str() }, members: {} });
		let end: () => void = () => {};
		const { host, errors } = await loaded((h) => {
			h.serve(Token, () => ({}));
			h.serve(Follower, (_, self) => {
				const current = self.writable(1);
				return {
					a: self.follow(current, async (n, observer, ctx) => {
						const ref = await host.get(Token, { id: "one" }, ctx);
						end = () => observer.end({ kind: "failed", error: new Error("lost runtime") });
						return { value: { n }, detach: () => ref.release() };
					}),
				};
			});
		});
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			expect(() => hostImplementation(host).batch.commit(end, context)).not.toThrow();
			await delivered();
			expect(() => ref.a.value).toThrow("lost runtime");
			expect(errors.map((e) => e.kind)).toEqual(["follow_failed"]);
		} finally {
			await host.close(context);
		}
	});
});

describe("over a changing source: withdrawal and release", () => {
	// Astra must 5: a withdrawn harness with no successor stayed reachable from the follower.
	it("withdrawn: the last value stays, nothing is followed, and the withdrawn runtime is collected", async () => {
		const { host, errors, give, hold, weak } = await (async () => {
			const runtime = new Runtime();
			return { ...(await overRuntimes(runtime)), weak: new WeakRef(runtime) };
		})();
		const ref = hold();
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		must(weak.deref()).set(3);
		await delivered();
		give(undefined);
		await delivered();
		await expectCollected(weak);
		expect([valuesOf(calls), ref.a.value, ref.state.value]).toEqual([[{ n: 3 }], { n: 3 }, { kind: "live" }]);
		give(new Runtime(4));
		await delivered();
		expect(calls[1]).toEqual(replaced(4));
		expect(errors).toEqual([]);
		await host.close(context);
	});

	// Astra must 4: a reader dropped during the first attach kept an observer.
	it("released during its first attachment: the attachment is detached once it resolves, no frame follows", async () => {
		const a = gated();
		const { host, hold } = await overRuntimes(a.runtime);
		const ref = hold();
		await delivered();
		ref.release();
		await delivered();
		a.open();
		await delivered();
		expect([a.runtime.attachments, a.runtime.detached, a.runtime.observers.size]).toEqual([1, 1, 0]);
		await host.close(context);
	});

	it("released while it attaches again: the new attachment is detached once it resolves", async () => {
		const a = new Runtime();
		const { host, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const b = gated(10);
		give(b.runtime);
		await delivered();
		ref.release();
		b.open();
		await delivered();
		expect([a.detached, b.runtime.attachments, b.runtime.detached, b.runtime.observers.size]).toEqual([1, 1, 1, 0]);
		await host.close(context);
	});

	// Astra, round 1 of this change (M4): an attachment aborted by the release reported and retried during teardown.
	it("a re-attachment aborted by release neither reports nor retries during teardown", async () => {
		const closing = deferred(),
			finishClose = deferred(),
			attaching = deferred();
		let replace: () => void = () => {},
			count = 0;
		const { host, errors } = await loaded((h) =>
			h.serve(Follower, (_, self) => {
				const source = self.writable(0);
				replace = () => source.set(1);
				self.open(
					async () => 1,
					async () => {
						closing.resolve();
						await finishClose.promise;
					},
				);
				const a = self.follow(source, async (n, _observer, ctx) => {
					if (n === 0) {
						return { value: { n }, detach() {} };
					}
					count++;
					attaching.resolve();
					const signal = must(ctx.abortSignal);
					signal.throwIfAborted();
					return new Promise<never>((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(new Error("attachment aborted")), { once: true });
					});
				});
				return { a };
			}),
		);
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			replace();
			await attaching.promise;
			ref.release();
			await closing.promise;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			await vi.advanceTimersByTimeAsync(60_000);
			vi.useRealTimers();
			expect([count, errors.map((e) => e.kind)]).toEqual([1, []]);
		} finally {
			finishClose.resolve();
			await host.close(context);
		}
	});
});

describe("a runtime's detach", () => {
	/** A runtime whose detach records the receiver it is called with. */
	class Receiving extends Runtime {
		readonly receivers: unknown[] = [];

		override readonly attach: FollowAttach<Count> = async () => {
			const receivers = this.receivers;
			return {
				value: this.value,
				detach: function (this: unknown) {
					receivers.push(this);
				},
			};
		};
	}

	// ERNDL-1289 (D27): at the attempt's end a plain follow called it as a method of its state.
	it("is called on its own at a plain follow's end", async () => {
		const a = new Receiving();
		const { host } = await loaded((h) =>
			h.serve(View, (_, self) => ({ a: self.follow(a.attach), sum: constant(0) })),
		);
		await host.get(View, {}, context);
		await host.close(context);
		expect(a.receivers).toEqual([undefined]);
	});

	it("is called on its own over a changing source, for an attachment let go of and at the end", async () => {
		const a = new Receiving();
		const b = new Receiving(10);
		const { host, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		give(b);
		await delivered();
		expect(a.receivers).toEqual([undefined]);
		ref.release();
		await host.close(context);
		expect(b.receivers).toEqual([undefined]);
	});
});

// Astra, round 7 of this change: every detach of the over form goes through its cleanup, which reports a throw.
describe("over a changing source: a throwing detach on every path", () => {
	it.each(["stale", "release", "replace"])(
		"%s: cleanup is observed exactly once without ending the host process",
		(mode) => {
			const entry = fileURLToPath(new URL("./fixtures/follow-cleanup-paths.ts", import.meta.url));
			const proc = spawnSync(process.execPath, ["--conditions=source", entry, mode], { encoding: "utf8" });
			expect(proc.status, proc.stderr).toBe(0);
			expect(JSON.parse(proc.stdout)).toMatchObject({
				detached: 1,
				reports: ["follow_failed:Error: cleanup failure"],
			});
		},
	);
});

/**
 * Two plugins on one host: the giver opens its runtime as a native and contributes a plain object over it (as p3's
 * harness), its close ending the runtime's observers `failed`; the follower follows over the registry.
 */
async function twoPlugins(log: string[]) {
	const runtimes: Runtime[] = [];
	const giver = (n: number) =>
		defineFacet((h) => {
			h.serve(Runtimes, { compose: (table) => table[0]?.value });
			h.serve(Giver, (_, self) => {
				const native = self.open(
					async () => {
						const runtime = new Runtime(n);
						runtimes.push(runtime);
						log.push(`open ${n}`);
						return runtime;
					},
					async (runtime) => {
						log.push(`close ${runtime.value.n}`);
						runtime.end({ kind: "failed", error: new Error("session closed") });
					},
				);
				const given = {
					attach: (observer: FollowObserver<unknown>, ctx: Context) => native.value.attach(observer, ctx),
				};
				// The contribution only needs the runtime's `attach`.
				self.contribute(Runtimes, given);
				return {};
			});
		});
	const errors: HostError[] = [];
	const host = createHost({ onError: (error) => errors.push(error), readyTimeout: 1_000 });
	// One facet for both loads: only the giver's plugin changes.
	const following = { name: "@test/follower", facet: follower() };
	await host.load([{ name: "@test/giver", facet: giver(0) }, following], context);
	const reload = (n: number) => host.reload([{ name: "@test/giver", facet: giver(n) }, following], context);
	return { host, errors, runtimes, reload };
}

describe("over a changing source: replacement", () => {
	// The issue's test 1; p3: the transcript's swap case.
	it("a replaced source: its holders get one replacement, the object stays live, nothing is reported", async () => {
		const a = new Runtime();
		const { host, errors, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		a.set(1);
		await delivered();
		const b = new Runtime(10);
		give(b);
		await delivered();
		b.set(11);
		await delivered();
		expect(calls).toEqual([
			{ kind: "value", value: { n: 1 }, ops: [["s", ["n"], 1]], retired: false },
			replaced(10),
			{ kind: "value", value: { n: 11 }, ops: [["s", ["n"], 11]], retired: false },
		]);
		expect([a.detached, a.observers.size, b.attachments]).toEqual([1, 0, 1]);
		expect(ref.state.value).toEqual({ kind: "live" });
		expect(errors).toEqual([]);
		await host.close(context);
	});

	// Opus, round 1 of this change (S3): the issue's test 1 as p3 meets it, a reload of the giver's plugin.
	it("a real reload of the giver's plugin (its native closed with a failed end): one replacement, nothing reported", async () => {
		const log: string[] = [];
		const { host, errors, runtimes, reload } = await twoPlugins(log);
		const ref = host.hold(Follower, { id: "1" }, context);
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		must(runtimes[0]).set(1);
		await delivered();
		await reload(10);
		await delivered();
		must(runtimes[1]).set(11);
		await delivered();
		expect(log).toEqual(["open 0", "close 1", "open 10"]);
		expect(calls).toEqual([
			{ kind: "value", value: { n: 1 }, ops: [["s", ["n"], 1]], retired: false },
			replaced(10),
			{ kind: "value", value: { n: 11 }, ops: [["s", ["n"], 11]], retired: false },
		]);
		expect([errors, ref.state.value, must(runtimes[0]).observers.size, must(runtimes[1]).attachments]).toEqual([
			[],
			{ kind: "live" },
			0,
			1,
		]);
		await host.close(context);
	});

	// The issue's test 2; Opus M1, Fable S2, Astra "a new frame before the replacement attachment resolves".
	it("calls while it attaches again are held: one replacement with the newest value, then the later calls", async () => {
		const { host, errors, give, hold } = await overRuntimes(new Runtime());
		const ref = hold();
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		const b = gated(10);
		give(b.runtime);
		await delivered();
		b.runtime.set(11);
		b.runtime.set(12);
		await delivered();
		expect([calls, ref.a.value]).toEqual([[], { n: 0 }]);
		b.open();
		await delivered();
		b.runtime.set(13);
		await delivered();
		expect(calls).toEqual([
			replaced(12),
			{ kind: "value", value: { n: 13 }, ops: [["s", ["n"], 13]], retired: false },
		]);
		expect(errors).toEqual([]);
		await host.close(context);
	});

	// Astra, round 1 of this change (S1): a pending attachment kept every value it was given.
	it("a held attachment retains only the newest snapshot", async () => {
		const b = gated(2);
		const { host, give, hold } = await overRuntimes(new Runtime());
		const ref = hold();
		try {
			await waitLive(ref);
			give(b.runtime);
			await delivered();
			const old: WeakRef<Count>[] = [];
			for (let i = 0; i < 32; i++) {
				b.runtime.set(i);
				old.push(new WeakRef(b.runtime.value));
			}
			b.runtime.set(33);
			expect(b.runtime.attachments).toBe(1);
			await expectCollected(...old);
		} finally {
			b.open();
			await host.close(context);
		}
	});

	// Astra round 1 (3) and round 2 (2); Opus "skips a superseded replacement's successful attachment".
	it.each(["resolves", "rejects"])(
		"an attachment overtaken while it attaches never shows when it %s, and the newest is followed",
		async (outcome) => {
			const { host, errors, give, hold } = await overRuntimes(new Runtime());
			const ref = hold();
			await waitLive(ref);
			const calls = changesOf(await ref.a.watch(context));
			const b = gated(10);
			if (outcome === "rejects") {
				b.runtime.rejects = new Error("session closed");
			}
			give(b.runtime);
			await delivered();
			const c = gated(20);
			give(c.runtime);
			await delivered();
			b.open();
			await delivered();
			expect([calls, ref.a.value]).toEqual([[], { n: 0 }]);
			c.open();
			await delivered();
			expect(calls).toEqual([replaced(20)]);
			expect([b.runtime.observers.size, c.runtime.attachments]).toEqual([0, 1]);
			expect(errors).toEqual([]);
			await host.close(context);
		},
	);

	// Astra, round 1 of this change: counted work of many changes before the attachment starts.
	it("rapid changes before attach starts only attach the newest; writing the same identity does no work", async () => {
		const a = new Runtime(0),
			rest = Array.from({ length: 128 }, (_, i) => new Runtime(1 + i));
		const { host, give, hold } = await overRuntimes(a);
		try {
			const ref = hold();
			await waitLive(ref);
			for (const next of rest) {
				give(next);
			}
			await delivered();
			for (let i = 0; i < 128; i++) {
				give(rest.at(-1));
			}
			await delivered();
			expect([a.detached, rest.reduce((n, r) => n + r.attachments, 0), ref.a.value]).toEqual([1, 1, { n: 128 }]);
		} finally {
			await host.close(context);
		}
	});

	// Opus, round 1 of this change (S1): a registry recovering with the same value attached it again.
	it("a registry that fails and recovers with the same value: no second attachment, no frame", async () => {
		const a = new Runtime(3);
		const control: { fail: boolean; poke?: (n: number) => void } = { fail: false };
		const { host, errors } = await loaded((h) => {
			h.serve(Runtimes, {
				compose: (table) => {
					if (control.fail) {
						throw new Error("compose failed");
					}
					return table.find((entry) => entry.value === a)?.value;
				},
			});
			h.serve(Giver, (_, self) => {
				self.contribute(Runtimes, self.writable<Runtime | undefined>(a));
				return {};
			});
			h.serve(Giver2, (_, self) => {
				const other = self.writable<Runtime | undefined>(undefined);
				self.contribute(Runtimes, other);
				control.poke = (n) => other.set(new Runtime(n));
				return {};
			});
			h.serve(Follower, (_, self) => ({
				a: self.follow(self.registry(Runtimes), (runtime, observer, ctx) => runtime.attach(observer, ctx)),
			}));
		});
		const ref = host.hold(Follower, { id: "1" }, context);
		await waitLive(ref);
		const calls = changesOf(await ref.a.watch(context));
		control.fail = true;
		must(control.poke)(1);
		await delivered();
		control.fail = false;
		must(control.poke)(2);
		await delivered();
		expect([a.attachments, calls, errors.map((error) => error.kind)]).toEqual([1, [], ["registry_failed"]]);
		await host.close(context);
	});

	// Astra "a late end from the old harness cannot end the new one".
	it("a late end and late calls of a replaced runtime's observer change nothing", async () => {
		const a = new Runtime();
		const { host, errors, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const [old] = a.observers;
		give(new Runtime(10));
		await delivered();
		must(old).advance({ kind: "value", value: { n: 99 }, ops: [["s", ["n"], 99]], retired: false }, context);
		must(old).end({ kind: "failed", error: new Error("session closed") });
		await delivered();
		expect([ref.a.value, ref.state.value]).toEqual([{ n: 10 }, { kind: "live" }]);
		expect(errors).toEqual([]);
		await host.close(context);
	});

	it("an end in the batch that replaced its runtime, before the source's call came, changes nothing", async () => {
		const a = new Runtime();
		const { host, errors, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const batch = hostImplementation(host).batch;
		// As Durable's close inside a commit that also withdrew it: the end comes before the registry's frame.
		batch.commit(() => {
			give(new Runtime(10));
			a.end({ kind: "failed", error: new Error("session closed") });
		}, context);
		await delivered();
		expect([ref.a.value, errors]).toEqual([{ n: 10 }, []]);
		await host.close(context);
	});

	// Astra, round 1 of this change (M3): a withdrawn runtime's call in the withdrawal's batch wrote the view.
	it("an old runtime's value call in the withdrawal batch cannot publish after it was withdrawn", async () => {
		const a = new Runtime(1);
		const { host, give, hold } = await overRuntimes(a);
		const ref = hold();
		try {
			await waitLive(ref);
			const calls = changesOf(await ref.a.watch(context));
			const batch = hostImplementation(host).batch;
			batch.commit(() => {
				give(undefined);
				a.set(99);
			}, context);
			await delivered();
			expect([ref.a.value, calls]).toEqual([{ n: 1 }, []]);
		} finally {
			await host.close(context);
		}
	});

	// Astra "an in-flight reader frame over a link folds a replacement and its later frames correctly".
	it("a busy watch gets the replacement and the calls after it folded, which take its value to the newest", async () => {
		const a = new Runtime();
		const { host, give, hold } = await overRuntimes(a);
		const ref = hold();
		await waitLive(ref);
		const watch = await ref.a.watch(context);
		const busy = deferred();
		let mirror: Count = watch.value;
		let first = true;
		watch.start(async (call) => {
			if (call.kind !== "value") {
				return;
			}
			mirror = applyImmutable(mirror, call.ops);
			if (first) {
				first = false;
				await busy.promise;
			}
		});
		a.set(1);
		await delivered();
		const b = new Runtime(10);
		give(b);
		await delivered();
		b.set(11);
		await delivered();
		const c = new Runtime(20);
		give(c);
		await delivered();
		c.set(21);
		await delivered();
		busy.resolve();
		await delivered();
		expect([mirror, ref.a.value]).toEqual([{ n: 21 }, { n: 21 }]);
		await watch.stop();
		await host.close(context);
	});

	// Opus, round 1 of this change (S3): a reload of the follower's plugin while it attaches again.
	it("the follower's plugin reloaded while it attaches again: the old attempt's attachment is detached, the new one follows", async () => {
		const control: { give?: (runtime: Runtime | undefined) => void } = {};
		const giver = defineFacet((h) => {
			h.serve(Runtimes, { compose: (table) => table[0]?.value });
			h.serve(Giver, (_, self) => {
				const given = self.writable<Runtime | undefined>(new Runtime(0));
				self.contribute(Runtimes, given);
				control.give = (runtime) => given.set(runtime);
				return {};
			});
		});
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error), readyTimeout: 1_000 });
		const plugins = [
			{ name: "@test/giver", facet: giver },
			{ name: "@test/follower", facet: follower() },
		];
		await host.load(plugins, context);
		const ref = host.hold(Follower, { id: "1" }, context);
		await waitLive(ref);
		const b = gated(10);
		must(control.give)(b.runtime);
		await delivered();
		const reloading = host.reload([must(plugins[0]), { name: "@test/follower", facet: follower() }], context);
		await delivered();
		b.open();
		await reloading;
		await delivered();
		b.runtime.set(11);
		await delivered();
		expect([errors, ref.a.value, b.runtime.attachments - b.runtime.detached, b.runtime.observers.size]).toEqual([
			[],
			{ n: 11 },
			1,
			1,
		]);
		await host.close(context);
		expect(b.runtime.observers.size).toBe(0);
	});

	// Astra, round 2 of this change (M1): A, B, A in one batch dropped the attachment and no frame came to attach it again.
	it("an intermediate move within a batch never orphans the follow when the batch gives A again", async () => {
		const a = new Runtime(1),
			b = new Runtime(2);
		const { host, errors, give, hold } = await overRuntimes(a);
		try {
			const ref = hold();
			await waitLive(ref);
			hostImplementation(host).batch.commit(() => {
				give(b);
				a.set(99);
				give(a);
			}, context);
			await delivered();
			a.set(7);
			await delivered();
			expect([a.observers.size, ref.a.value, errors]).toEqual([1, { n: 7 }, []]);
		} finally {
			await host.close(context);
		}
	});

	// Astra, round 2 of this change (M3): a held `null` was taken for no held value.
	it("a held null replaces a non-null attachment snapshot, on first attach and on replacement", async () => {
		const Nullable = local("app.nullable", { version: 1, params: { id: str() }, members: { a: unknown() } });
		let replace = () => {};
		const { host } = await loaded((h) =>
			h.serve(Nullable, (_, self) => {
				const given = self.writable(1);
				replace = () => given.set(2);
				return {
					a: self.follow(given, async (n, observer) => {
						observer.advance({ kind: "value", value: null, ops: [["r", null]], retired: false }, context);
						return { value: n, detach() {} };
					}),
				};
			}),
		);
		try {
			const ref = await host.get(Nullable, { id: "1" }, context);
			const initial = ref.a.value;
			const calls = changesOf(await ref.a.watch(context));
			replace();
			await delivered();
			expect([initial, ref.a.value, calls]).toEqual([
				null,
				null,
				[{ kind: "value", value: null, ops: [["r", null]], retired: false }],
			]);
		} finally {
			await host.close(context);
		}
	});

	// Astra, round 2 of this change (M4): a failed call while a replacement attached was dropped.
	it("a failed call while a replacement attaches is held, not discarded", async () => {
		const lost = new Error("lost B");
		let replace = () => {},
			recover = () => {};
		const { host } = await loaded((h) =>
			h.serve(Follower, (_, self) => {
				const s = self.writable(1);
				replace = () => s.set(2);
				return {
					a: self.follow(s, async (n, observer, ctx) => {
						if (n === 2) {
							observer.advance({ kind: "failed", error: lost }, ctx);
						}
						recover = () =>
							observer.advance({ kind: "value", value: { n: 8 }, ops: [["s", ["n"], 8]], retired: false }, ctx);
						return { value: { n }, detach() {} };
					}),
				};
			}),
		);
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			const calls = changesOf(await ref.a.watch(context));
			replace();
			await delivered();
			expect(() => ref.a.value).toThrow(lost);
			recover();
			await delivered();
			expect(calls).toEqual([{ kind: "failed", error: lost }, replaced(8)]);
		} finally {
			await host.close(context);
		}
	});
});

// Astra, round 3 of this change (M3, S1): the old observation is detached before the next attaches, and one its
// runtime ended stays ended until another value.
describe("over a changing source: the old observation", () => {
	it("releases a settled observation before its replacement needs the observation slot", async () => {
		let occupied = false,
			give = (_n: number) => {};
		const log: string[] = [];
		const { host, errors } = await loaded((h) =>
			h.serve(Follower, (_, self) => {
				const s = self.writable(1);
				give = (n) => s.set(n);
				return {
					a: self.follow(s, async (n) => {
						log.push(`attach ${n}`);
						if (occupied) {
							throw new Error("observation still in use");
						}
						occupied = true;
						return {
							value: { n },
							detach() {
								occupied = false;
								log.push(`detach ${n}`);
							},
						};
					}),
				};
			}),
		);
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			const calls = changesOf(await ref.a.watch(context));
			give(2);
			await delivered();
			expect([log, errors.map((e) => e.kind), calls]).toEqual([
				["attach 1", "detach 1", "attach 2"],
				[],
				[replaced(2)],
			]);
		} finally {
			await host.close(context);
		}
	});

	it("a registry recomposing to the same value does not restart an ended observation", async () => {
		const a = new Runtime(1);
		let poke = () => {};
		const { host } = await loaded((h) => {
			h.serve(Runtimes, { compose: () => a });
			h.serve(Giver, (_, self) => {
				const other = self.writable(a);
				self.contribute(Runtimes, other);
				poke = () => other.set(new Runtime(2));
				return {};
			});
			h.serve(Follower, (_, self) => ({
				a: self.follow(self.registry(Runtimes), (r, observer, ctx) => r.attach(observer, ctx)),
			}));
		});
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			const calls = changesOf(await ref.a.watch(context));
			a.end({ kind: "ended" });
			await delivered();
			poke();
			await delivered();
			expect([a.attachments, a.observers.size, calls]).toEqual([1, 0, []]);
		} finally {
			await host.close(context);
		}
	});
});
