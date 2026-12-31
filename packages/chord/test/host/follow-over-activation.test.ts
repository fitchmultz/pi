// First attachments, supersession, and settlement during activation.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import type { FollowAttach, FollowObserver } from "../../src/host/index.ts";
import { changesOf, deferred, delivered, expectCollected, loaded, must, waitLive } from "../support.ts";
import { type Count, Follower, gated, overRuntimes, Runtime, View } from "./fixtures/follow.ts";

describe("over a changing source: activation (ERNDL-1191)", () => {
	it("waits for a first value while it activates, under the activation's deadline", async () => {
		const { host, errors, give, hold } = await overRuntimes(undefined);
		const ref = hold();
		await delivered();
		expect(ref.state.value.kind).toBe("loading");
		give(new Runtime(5));
		await waitLive(ref);
		expect(ref.a.value).toEqual({ n: 5 });
		expect(errors).toEqual([]);
		await host.close(context);
	});

	// Fable S1; Astra "replacement completing during the first attach is not lost" (round 3: its early calls never show).
	it("replaced while the first attachment attaches: the newest is followed, the first detached once it resolves", async () => {
		const a = gated();
		const { host, errors, give, hold } = await overRuntimes(a.runtime);
		const ref = hold();
		await delivered();
		a.runtime.set(5);
		const b = new Runtime(20);
		give(b);
		await delivered();
		a.open();
		await waitLive(ref);
		expect(ref.a.value).toEqual({ n: 20 });
		b.set(21);
		await delivered();
		expect(ref.a.value).toEqual({ n: 21 });
		expect([a.runtime.attachments, a.runtime.detached, b.attachments]).toEqual([1, 1, 1]);
		expect(errors).toEqual([]);
		await host.close(context);
	});

	// Astra round 2 (1): a superseded first attachment rejecting failed a normal reload's activation.
	it("a superseded first attachment that rejects fails nothing", async () => {
		const a = gated();
		a.runtime.rejects = new Error("session closed");
		const { host, errors, give, hold } = await overRuntimes(a.runtime);
		const ref = hold();
		await delivered();
		give(new Runtime(30));
		a.open();
		await waitLive(ref);
		expect(ref.a.value).toEqual({ n: 30 });
		expect(errors).toEqual([]);
		await host.close(context);
	});

	// Astra, round 1 of this change (M1): a value given between the first wait waking and its attachment was lost.
	it("does not attach a value replaced between the first wait waking and starting the attachment", async () => {
		const { host, give, hold } = await overRuntimes(undefined);
		const ref = hold();
		try {
			await delivered();
			const a = new Runtime(1),
				b = new Runtime(2);
			give(a);
			await Promise.resolve();
			await Promise.resolve();
			give(b);
			await waitLive(ref);
			expect([ref.a.value, b.attachments, a.observers.size]).toEqual([{ n: 2 }, 1, 0]);
		} finally {
			await host.close(context);
		}
	});

	// Astra, round 1 of this change (M1): a stalled first attachment held up a healthy successor until the deadline.
	it("a healthy replacement can activate before a superseded first attachment returns", async () => {
		const a = gated(1),
			b = new Runtime(2);
		const { host, errors, give, hold } = await overRuntimes(a.runtime);
		const ref = hold();
		try {
			await delivered();
			expect(a.runtime.attachments).toBe(1);
			give(b);
			await new Promise((resolve) => {
				setTimeout(resolve, 550);
			}); // readyTimeout is 500ms.
			expect([ref.state.value.kind, b.attachments, errors.map((e) => e.kind)]).toEqual(["live", 1, []]);
		} finally {
			a.open();
			await host.close(context);
		}
	});

	// Astra, round 1 of this change (M4): a failure while the attempt still activates went live as `follow_failed`.
	it("an already attached member failing while another follow still activates fails the activation", async () => {
		const a = new Runtime(1),
			block = gated(2);
		const { host, errors } = await loaded((h) =>
			h.serve(Follower, (_, self) => {
				const current = self.writable(a);
				const view = self.follow(current, (runtime, observer, ctx) => runtime.attach(observer, ctx));
				self.follow(block.runtime.attach);
				return { a: view };
			}),
		);
		try {
			const ref = host.hold(Follower, { id: "1" }, context);
			await delivered();
			expect([ref.state.value.kind, block.runtime.attachments]).toEqual(["loading", 1]);
			a.end({ kind: "failed", error: new Error("lost A") });
			block.open();
			await delivered();
			expect([ref.state.value.kind, errors.map((e) => e.kind)]).toEqual(["failed", ["activation_failed"]]);
		} finally {
			block.open();
			await host.close(context);
		}
	});

	// Astra, round 2 of this change (M4), Opus nit 1: a failed call before the attachment resolved was dropped; Opus,
	// round 3 (M4): kept as a failed member, a derive over it broke the activation for good.
	it.each(["plain", "over"])(
		"a failed call before the first %s attachment resolves fails the activation transient, and its retry attaches",
		async (form) => {
			const lost = new Error("failed while attaching");
			let attaches = 0;
			const { host, errors } = await loaded((h) =>
				h.serve(View, (_, self) => {
					const attach: FollowAttach<Count> = async (observer, ctx) => {
						if (attaches++ === 0) {
							observer.advance({ kind: "failed", error: lost }, ctx);
						}
						return { value: { n: 7 }, detach() {} };
					};
					const a =
						form === "plain"
							? self.follow(attach)
							: self.follow(self.writable(1), (_runtime, observer, ctx) => attach(observer, ctx));
					return { a, sum: self.derive([a], ([x]) => x.n) };
				}),
			);
			try {
				const ref = host.hold(View, {}, context);
				await delivered();
				expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "transient" } });
				expect(errors).toMatchObject([{ kind: "activation_failed", failure: { kind: "transient" } }]);
				ref.retry();
				await waitLive(ref);
				expect([ref.a.value, ref.sum.value, attaches]).toEqual([{ n: 7 }, 7, 2]);
			} finally {
				await host.close(context);
			}
		},
	);
});

// Astra, round 3 of this change (M1): an attachment settling in the turn its source changed, before the reconciliation.
describe("over a changing source: settling in the turn its source changed", () => {
	it.each(["resolve", "reject"])(
		"a superseded %s cannot finish the activation while the actual current source is still attaching",
		async (outcome) => {
			const first = Promise.withResolvers<{ value: Count; detach: () => void }>(),
				second = Promise.withResolvers<{ value: Count; detach: () => void }>();
			let give = (_n: number) => {},
				starts = 0;
			const { host, errors } = await loaded((h) =>
				h.serve(Follower, (_, self) => {
					const s = self.writable(1);
					give = (n) => s.set(n);
					return {
						a: self.follow(s, (n) => {
							starts++;
							return n === 1 ? first.promise : second.promise;
						}),
					};
				}),
			);
			try {
				const ref = host.hold(Follower, { id: "1" }, context);
				await delivered();
				expect(starts).toBe(1);
				// A's promise queues Chord's await reaction; the source has changed before that reaction runs.
				if (outcome === "resolve") {
					first.resolve({ value: { n: 1 }, detach() {} });
				} else {
					first.reject(new Error("A closed"));
				}
				give(2);
				await delivered();
				const whilePending = [ref.state.value.kind, errors.map((e) => e.kind)];
				second.resolve({ value: { n: 2 }, detach() {} });
				await delivered();
				expect(whilePending).toEqual(["loading", []]);
				expect([ref.state.value.kind, ref.a.value]).toEqual(["live", { n: 2 }]);
			} finally {
				await host.close(context);
			}
		},
	);

	it.each(["resolve", "reject"])(
		"a superseded live re-attach's %s cannot publish or report after its withdrawal",
		async (outcome) => {
			const b = Promise.withResolvers<{ value: Count; detach: () => void }>();
			let give = (_n: number | undefined) => {},
				starts = 0;
			const { host, errors } = await loaded((h) =>
				h.serve(Follower, (_, self) => {
					const s = self.writable<number | undefined>(1);
					give = (n) => s.set(n);
					return {
						a: self.follow(s, (n) => {
							starts++;
							return n === 2 ? b.promise : Promise.resolve({ value: { n }, detach() {} });
						}),
					};
				}),
			);
			try {
				const ref = await host.get(Follower, { id: "1" }, context);
				const calls = changesOf(await ref.a.watch(context));
				give(2);
				await delivered();
				expect(starts).toBe(2);
				if (outcome === "resolve") {
					b.resolve({ value: { n: 2 }, detach() {} });
				} else {
					b.reject(new Error("withdrawn B"));
				}
				give(undefined);
				await delivered();
				expect([calls, errors.map((e) => e.kind)]).toEqual([[], []]);
				expect(ref.a.value).toEqual({ n: 1 });
			} finally {
				await host.close(context);
			}
		},
	);
});

// Astra, round 4 of this change (M1-M3): the first attachment folds its calls until it settles (the last decides, a
// cancelled attach crashes nothing), and a detach that ends the attempt starts no successor.
describe("over a changing source: the first attachment's calls and the attempt's seal", () => {
	it("a synchronous failed call from an attach that honors cancellation cannot terminate the host", () => {
		const entry = fileURLToPath(new URL("./fixtures/follow-cancelled-attach.ts", import.meta.url));
		const child = spawnSync(process.execPath, ["--conditions=source", "--unhandled-rejections=strict", entry], {
			encoding: "utf8",
		});
		expect(child.status, child.stderr).toBe(0);
		expect(child.stdout).toContain("observed state and error reports: failed");
	});
	it.each(["plain", "over"])(
		"a %s attach whose early failure recovers before resolution activates from the final good value",
		async (form) => {
			const { host, errors } = await loaded((h) =>
				h.serve(View, (_, self) => {
					const attach: FollowAttach<Count> = async (observer, ctx) => {
						observer.advance({ kind: "failed", error: new Error("brief failure") }, ctx);
						observer.advance({ kind: "value", value: { n: 8 }, ops: [["r", { n: 8 }]], retired: false }, ctx);
						return { value: { n: 7 }, detach() {} };
					};
					const a =
						form === "plain"
							? self.follow(attach)
							: self.follow(self.writable(0), (_runtime, obs, ctx) => attach(obs, ctx));
					return { a, sum: self.derive([a], ([x]) => x.n) };
				}),
			);
			try {
				const ref = host.hold(View, {}, context);
				await delivered();
				expect([ref.state.value.kind, errors.map((e) => e.kind)]).toEqual(["live", []]);
				expect([ref.a.value, ref.sum.value]).toEqual([{ n: 8 }, 8]);
			} finally {
				await host.close(context);
			}
		},
	);

	it.each(["plain", "over"])(
		"a %s attach ending with a failed call fails activation transient without a derive",
		async (form) => {
			const { host, errors } = await loaded((h) =>
				h.serve(Follower, (_, self) => {
					const attach: FollowAttach<Count> = async (observer, ctx) => {
						observer.advance({ kind: "failed", error: new Error("failed before return") }, ctx);
						return { value: { n: 7 }, detach() {} };
					};
					return {
						a:
							form === "plain"
								? self.follow(attach)
								: self.follow(self.writable(1), (_runtime, obs, ctx) => attach(obs, ctx)),
					};
				}),
			);
			try {
				const ref = host.hold(Follower, { id: "1" }, context);
				await delivered();
				expect(ref.state.value).toMatchObject({ kind: "failed", cause: { kind: "transient" } });
				expect(errors).toMatchObject([{ kind: "activation_failed", failure: { kind: "transient" } }]);
			} finally {
				await host.close(context);
			}
		},
	);

	it("a settled observation's detach can release the last holder without starting the successor on an aborted attempt", async () => {
		let release = () => {},
			replace = () => {};
		const calls: [number, boolean][] = [];
		const { host, errors } = await loaded((h) =>
			h.serve(Follower, (_, self) => {
				const s = self.writable(1);
				replace = () => s.set(2);
				return {
					a: self.follow(s, async (n, _observer, ctx) => {
						calls.push([n, must(ctx.abortSignal).aborted]);
						return {
							value: { n },
							detach() {
								if (n === 1) {
									release();
								}
							},
						};
					}),
				};
			}),
		);
		try {
			const ref = await host.get(Follower, { id: "1" }, context);
			release = () => ref.release();
			replace();
			await delivered();
			expect([calls, errors]).toEqual([[[1, false]], []]);
		} finally {
			await host.close(context);
		}
	});
});

// Astra, round 5 of this change (M1, S3): the first attachment's failure is decided where the runtime's attachment
// settles, in both forms; before it only the last call is kept.
describe("over a changing source: the first runtime's settlement", () => {
	it.each([
		["plain", "before"],
		["over", "before"],
		["plain", "after"],
		["over", "after"],
	] as const)("%s: a failure %s settlement is not healed while still activating", async (form, timing) => {
		const ready = deferred();
		const attached = Promise.withResolvers<{ value: Count; detach: () => void }>();
		let send: FollowObserver<unknown> | undefined;
		const { host, errors } = await loaded((h) =>
			h.serve(Follower, (_, self) => {
				const attach: FollowAttach<Count> = (observer) => {
					send = observer;
					ready.resolve();
					return attached.promise;
				};
				return {
					a:
						form === "plain"
							? self.follow(attach)
							: self.follow(self.writable(1), (_runtime, o, c) => attach(o, c)),
				};
			}),
		);
		try {
			const ref = host.hold(Follower, { id: "1" }, context);
			await ready.promise;
			const observer = must(send);
			const failure = { kind: "failed", error: new Error(`failed ${timing} settlement`) } as const;
			if (timing === "before") {
				observer.advance(failure, context);
			}
			attached.resolve({ value: { n: 7 }, detach() {} });
			// In either form Chord's reaction to the plugin's promise was enqueued first.
			queueMicrotask(() => {
				if (timing === "after") {
					observer.advance(failure, context);
				}
				observer.advance({ kind: "value", value: { n: 8 }, ops: [["r", { n: 8 }]], retired: false }, context);
			});
			await delivered();
			expect([ref.state.value, errors]).toMatchObject([
				{ kind: "failed", cause: { kind: "transient" } },
				[{ kind: "activation_failed" }],
			]);
		} finally {
			await host.close(context);
		}
	});
	it.each(["plain", "over"])(
		"%s: a pending initial attach folds superseded failure and value payloads instead of retaining its whole history",
		async (form) => {
			const ready = deferred(),
				gate = deferred();
			let send: FollowObserver<unknown> | undefined;
			const { host } = await loaded((h) =>
				h.serve(Follower, (_, self) => {
					const attach: FollowAttach<Count> = async (observer) => {
						send = observer;
						ready.resolve();
						await gate.promise;
						return { value: { n: 0 }, detach() {} };
					};
					return {
						a:
							form === "plain"
								? self.follow(attach)
								: self.follow(self.writable(1), (_runtime, o, c) => attach(o, c)),
					};
				}),
			);
			try {
				const ref = host.hold(Follower, { id: "1" }, context);
				await ready.promise;
				const stale: Array<WeakRef<object>> = [];
				const emit = (n: number) => {
					const error = new Error("superseded"),
						value = { n };
					stale.push(new WeakRef(error), new WeakRef(value));
					must(send).advance({ kind: "failed", error }, context);
					must(send).advance({ kind: "value", value, ops: [["r", value]], retired: false }, context);
				};
				for (let i = 0; i < 16; i++) {
					emit(i);
				}
				must(send).advance({ kind: "value", value: { n: 17 }, ops: [["r", { n: 17 }]], retired: false }, context);
				await expectCollected(...stale);
				gate.resolve();
				await waitLive(ref);
				expect(ref.a.value).toEqual({ n: 17 });
			} finally {
				gate.resolve();
				await host.close(context);
			}
		},
	);
});

// Astra, round 5 of this change (S2): a discarded first attachment's cleanup changes no error.
describe("over a changing source: a failed first attachment's cleanup", () => {
	it.each(["plain", "over"])(
		"%s: a cleanup end cannot replace the activation error selected at settlement",
		async (form) => {
			const original = new Error("failed while attaching"),
				cleanup = new Error("ended while cleaning up");
			let detached = 0;
			const { host, errors } = await loaded((h) =>
				h.serve(Follower, (_, self) => {
					const attach: FollowAttach<Count> = async (o, c) => {
						o.advance({ kind: "failed", error: original }, c);
						return {
							value: { n: 0 },
							detach() {
								detached++;
								o.end({ kind: "failed", error: cleanup });
							},
						};
					};
					return {
						a:
							form === "plain"
								? self.follow(attach)
								: self.follow(self.writable(1), (_runtime, o, c) => attach(o, c)),
					};
				}),
			);
			try {
				const ref = host.hold(Follower, { id: "1" }, context);
				await delivered();
				expect(ref.state.value).toMatchObject({
					kind: "failed",
					cause: { kind: "transient", error: { cause: original } },
				});
				expect(errors).toHaveLength(1);
				expect(detached).toBe(1);
			} finally {
				await host.close(context);
			}
		},
	);
});

// Astra, round 6 of this change: the cleanup of a failed first attachment runs inside the activation, after the
// follow is over for good.
describe("over a changing source: the cleanup of a failed first attachment", () => {
	it("rejecting the first attachment cannot start a successor from its own cleanup", async () => {
		const starts: number[] = [];
		const ends: number[] = [];
		const { host, errors } = await loaded((h) =>
			h.serve(Follower, (_, self) => {
				const s = self.writable(1);
				return {
					a: self.follow(s, async (n, o, c) => {
						starts.push(n);
						if (n === 1) {
							o.advance({ kind: "failed", error: new Error("A failed") }, c);
						}
						return {
							value: { n },
							detach() {
								ends.push(n);
								if (n === 1) {
									s.set(2);
								}
							},
						};
					}),
				};
			}),
		);
		try {
			const ref = host.hold(Follower, { id: "1" }, context);
			await delivered();
			expect([ref.state.value, errors]).toMatchObject([
				{ kind: "failed", cause: { kind: "transient" } },
				[{ kind: "activation_failed" }],
			]);
			expect([starts, ends]).toEqual([[1], [1]]);
		} finally {
			await host.close(context);
		}
	});
	it.each(["plain", "over"])(
		"%s: a rejected first attachment cannot turn an exception from its cleanup into an uncaught host error",
		(form) => {
			const entry = fileURLToPath(new URL("./fixtures/follow-throwing-cleanup.ts", import.meta.url));
			const proc = spawnSync(process.execPath, ["--conditions=source", entry, form], { encoding: "utf8" });
			expect(proc.status, proc.stderr).toBe(0);
			expect(proc.stdout).toContain("state=failed");
		},
	);
});
