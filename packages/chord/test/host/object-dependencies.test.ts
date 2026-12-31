// Object dependency parking, retry propagation, and cycle detection across hosts.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import { int, local, remote, str } from "../../src/contracts/index.ts";
import { Attempt } from "../../src/host/attempt.ts";
import type { Self } from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { jsonPart, type Message } from "../../src/link/internal.ts";
import { constant } from "../../src/state/index.ts";
import {
	expectCollected,
	failures,
	fakeTimers,
	flushed,
	instancesOf,
	loaded,
	metered,
	must,
	RawPeer,
	rawWorkers,
	rejection,
	relayed,
	SERVER_ADDRESS,
	Server,
	Session,
	statesOf,
	testCodec,
	transported,
} from "../support.ts";
import { Core, flaky, Svc } from "./fixtures/object.ts";

describe("parked on dependencies (dependency model §3)", () => {
	fakeTimers();
	const View = local("app.view", { version: 1, params: { id: int() }, members: { n: int() } });

	/** A view over `Type`'s `n`, and the times of its attempts. */
	function view(Type: typeof Svc | typeof Core) {
		const times: number[] = [];
		const factory = ({ id }: { id: number }, self: Self) => {
			times.push(Date.now());
			return { n: Type === Core ? self.get(Core, {}).n : self.get(Svc, { id }).n };
		};
		return { times, factory };
	}

	it("parks a dependent of a failed dependency failed { waiting } naming it, with no timer; it goes on when the dependency is live", async () => {
		const core = flaky((attempt) => attempt === 1);
		const viewer = view(Core);
		const { host, errors } = await loaded((h) => {
			h.serve(Core, core.factory);
			h.serve(View, viewer.factory);
		});
		await vi.advanceTimersByTimeAsync(500);
		const held = host.hold(View, { id: 1 }, context);
		const got = host.get(View, { id: 1 }, context);
		await flushed();
		expect(held.state.value).toMatchObject({
			kind: "failed",
			cause: {
				kind: "waiting",
				error: { message: "waiting for app.core: app.core: offline" },
			},
			retryAt: undefined,
		});
		// A parked attempt is no failure of its own: nothing is reported for the view.
		expect(failures(errors)).toEqual(["app.core: transient"]);
		// The core's own backoff retries it at 1 s; the view goes on then, its factory not run again.
		await vi.advanceTimersByTimeAsync(500);
		expect((await got).n.value).toBe(2);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(viewer.times).toEqual([500]);
		held.release();
	});

	it("keeps its references while parked; a getter rejects with the waiting cause at its deadline; releasing ends the wait", async () => {
		const svc = flaky(() => true);
		const viewer = view(Svc);
		const { host } = await loaded((h) => {
			h.serve(Svc, svc.factory);
			h.serve(View, viewer.factory);
		});
		const got = rejection(host.get(View, { id: 1 }, context, { readyTimeout: 1500 }));
		await vi.advanceTimersByTimeAsync(1500);
		expect(await got).toEqual({
			code: "unavailable",
			message: "waiting for app.svc(1): app.svc(1): offline",
		});
		await vi.advanceTimersByTimeAsync(10_000);
		// Held by the parked view, the dependency was retried at 1 s; released with it at 1.5 s, it is not any more.
		expect(svc.times).toEqual([0, 1000]);
		expect(viewer.times).toEqual([0]);
	});

	it("shows every change of a dependency: loading, failed, a new cause, loading again, live", async () => {
		let cores = 0;
		const viewer = view(Core);
		const { host } = await loaded((h) => {
			h.serve(Core, (_, self) => {
				const attempt = ++cores;
				self.open(
					async () => {
						if (attempt < 3) {
							throw new Error(`offline ${attempt}`);
						}
					},
					() => {},
				);
				return { n: constant(attempt) };
			});
			h.serve(View, viewer.factory);
		});
		const held = host.hold(View, { id: 1 }, context);
		await flushed();
		expect(held.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { message: "waiting for app.core: app.core: offline 1" } },
		});
		const states = statesOf(await held.state.watch(context));
		await vi.advanceTimersByTimeAsync(10_000);
		// The core's retries at 1 s and 3 s: each attempt shows as loading, each failure as a new cause.
		expect(states).toEqual(["loading", "failed: waiting for app.core: app.core: offline 2", "loading", "live"]);
		expect(viewer.times).toEqual([0]);
		held.release();
	});

	it("passes a retry on to its broken dependency, once through a diamond", async () => {
		const Top = local("app.top", { version: 1, params: {}, members: { n: int() } });
		const Left = local("app.left", { version: 1, params: { id: int() }, members: { n: int() } });
		let cores = 0;
		const { host } = await loaded((h) => {
			h.serve(Core, () => {
				if (++cores === 1) {
					throw new Error("bug");
				}
				return { n: constant(cores) };
			});
			h.serve(Left, (_, self) => ({ n: self.get(Core, {}).n }));
			h.serve(Top, (_, self) => {
				const a = self.get(Left, { id: 1 }).n;
				const b = self.get(Left, { id: 2 }).n;
				return { n: self.derive([a, b], ([x, y]) => x + y) };
			});
		});
		const top = host.hold(Top, {}, context);
		await flushed();
		expect(top.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { message: "waiting for app.left(1): app.core: bug" } },
		});
		await vi.advanceTimersByTimeAsync(60_000);
		// A broken dependency is not retried by any timer.
		expect(cores).toBe(1);
		top.retry();
		await flushed();
		expect(cores).toBe(2);
		expect(top.state.value).toEqual({ kind: "live" });
		expect(top.n.value).toBe(4);
		top.release();
	});

	it("walks a diamond on one host once: a shared parked dependency passes a retry on once (audit A5)", async () => {
		const Top = local("app.top", { version: 1, params: {}, members: { n: int() } });
		const Left = local("app.left", { version: 1, params: { id: int() }, members: { n: int() } });
		const Mid = local("app.mid", { version: 1, params: {}, members: { n: int() } });
		let cores = 0;
		const { host } = await loaded((h) => {
			h.serve(Core, () => {
				if (++cores === 1) {
					throw new Error("bug");
				}
				return { n: constant(cores) };
			});
			h.serve(Mid, (_, self) => ({ n: self.get(Core, {}).n }));
			h.serve(Left, (_, self) => ({ n: self.get(Mid, {}).n }));
			h.serve(Top, (_, self) => {
				const a = self.get(Left, { id: 1 }).n;
				const b = self.get(Left, { id: 2 }).n;
				return { n: self.derive([a, b], ([x, y]) => x + y) };
			});
		});
		const top = host.hold(Top, {}, context);
		await flushed();
		const passed = vi.spyOn(Attempt.prototype, "retryDependencies");
		try {
			top.retry();
			// Top, both lefts, and the shared mid once (its second visit through the other left is ignored).
			expect(passed).toHaveBeenCalledTimes(4);
		} finally {
			passed.mockRestore();
		}
		await flushed();
		expect([cores, top.n.value]).toEqual([2, 4]);
		top.release();
	});

	it("fails every object of a cycle broken; none is retried", async () => {
		const Ping = local("app.ping", { version: 1, params: {}, members: { n: int() } });
		const Pong = local("app.pong", { version: 1, params: {}, members: { n: int() } });
		const factories = { ping: vi.fn<() => void>(), pong: vi.fn<() => void>() };
		const { host, errors } = await loaded((h) => {
			h.serve(Ping, (_, self) => {
				factories.ping();
				return { n: self.get(Pong, {}).n };
			});
			h.serve(Pong, (_, self) => {
				factories.pong();
				return { n: self.get(Ping, {}).n };
			});
		});
		expect(failures(errors).sort()).toEqual(["app.ping: broken", "app.pong: broken"]);
		await vi.advanceTimersByTimeAsync(120_000);
		expect([factories.ping.mock.calls.length, factories.pong.mock.calls.length]).toEqual([1, 1]);
		expect(await rejection(host.get(Pong, {}, context))).toEqual({
			code: "invalid",
			reason: "cycle",
			message: "dependency cycle: app.ping → app.pong → app.ping",
		});
	});
});

describe("cycle checks", () => {
	it("stay linear on shared dependencies (a layered graph, every object depending on the whole next layer)", async () => {
		const Layer = local("app.layer", {
			version: 1,
			params: { layer: int(), index: int() },
			members: { depth: int() },
		});
		const layers = 28;
		const { host } = await loaded((h) =>
			h.serve(Layer, ({ layer }, self) => {
				if (layer === layers) {
					return { depth: constant(0) };
				}
				const next = [0, 1].map((index) => self.get(Layer, { layer: layer + 1, index }).depth);
				return { depth: self.derive(next, ([a]) => a + 1) };
			}),
		);
		const telemetry = await metered();
		const top = await host.get(Layer, { layer: 0, index: 0 }, telemetry.context);
		expect(top.depth.value).toBe(layers);
		// 55 objects, 2 waits each: a search per wait visits at most every object once (an exponential one 2^28 chains).
		expect(telemetry.counts()["chord.cycle.visits"]).toBeLessThanOrEqual(2 * 55 * 55);
	});
});

/** On the server: its activation holds `Far` on the session's worker. */
const Near = remote("app.near", {
	version: 1,
	params: { session: str() },
	hostAddress: () => Server(),
	state: { n: int() },
});

/** On the session's worker: its activation holds `Near` back on the server, or, with `local`, `Middle`. */
const Far = remote("app.far", {
	version: 1,
	params: { session: str() },
	hostAddress: ({ session }) => Session({ id: session }),
	state: { n: int() },
});

/** On the server, held by `Far`: its activation holds `Hub` on its own host (a cycle closed on one host). */
const Middle = remote("app.middle", {
	version: 1,
	params: { session: str() },
	hostAddress: () => Server(),
	state: { n: int() },
});

/** On the server, a local type (no principal in its identity): its activation holds `Far` as the host. */
const Hub = local("app.hub", { version: 1, params: { session: str() }, members: { n: int() } });

/** `Loop({ here, there })` lives on `here`'s worker and holds `Loop({ here: there, there: here })`. */
const Loop = remote("app.loop", {
	version: 1,
	params: { here: str(), there: str() },
	hostAddress: ({ here }) => Session({ id: here }),
	state: { n: int() },
});

/** A tab, a server and its workers over trusted route links, serving the cycle types (`Far` holds `back`). */
async function cyclic(back: "near" | "middle" = "near", trusted = true) {
	return relayed({
		trusted,
		server: (h) => {
			h.serve(Near, ({ session }, _principal, self) => ({ n: self.get(Far, { session }).n }));
			h.serve(Middle, ({ session }, _principal, self) => ({ n: self.get(Hub, { session }).n }));
			h.serve(Hub, ({ session }, self) => ({ n: self.get(Far, { session }).n }));
		},
		worker: (h) => {
			h.serve(Far, ({ session }, _principal, self) => ({
				n: back === "near" ? self.get(Near, { session }).n : self.get(Middle, { session }).n,
			}));
			h.serve(Loop, ({ here, there }, _principal, self) => ({ n: self.get(Loop, { here: there, there: here }).n }));
		},
	});
}

describe("cycles across hosts (Q5)", () => {
	it("refuse a hold whose chain names the activation it would bind: server → worker → server", async () => {
		const { tab, errors } = await cyclic();
		const error = await rejection(tab.get(Near, { session: "S1" }, context));
		// The worker's hold back acts as the worker (upward boundary): it meets the cycle one turn later, at that
		// principal's `Near`.
		const message = "dependency cycle: app.near(S1) → … → app.near(S1)";
		expect(error).toEqual({ code: "invalid", reason: "cycle", message });
		// Proposal: every object on the cycle fails broken with the same error, none transient (nothing retries it).
		const failed = new Set(failures([...errors.server, ...errors.worker]));
		expect([...failed].sort()).toEqual(["app.far(S1): broken", "app.near(S1): broken"]);
	});

	it("find a cycle closed on one host through another: server → worker → server, then a local get", async () => {
		const { server } = await cyclic("middle");
		const error = await rejection(server.get(Hub, { session: "S1" }, context));
		expect(error).toEqual({
			code: "invalid",
			reason: "cycle",
			message: "dependency cycle: app.hub(S1) → … → app.middle(S1) → app.hub(S1)",
		});
	});

	it("carry the chain through a relay (race 7): worker → server → worker → server → worker", async () => {
		const { tab, errors } = await cyclic();
		const error = await rejection(tab.get(Loop, { here: "S1", there: "S2" }, context));
		expect(error).toMatchObject({ code: "invalid", reason: "cycle" });
		expect([...new Set(failures(errors.worker))].sort()).toEqual([
			"app.loop(S1|S2): broken",
			"app.loop(S2|S1): broken",
		]);
	});

	it("drop the chain from holds arriving on untrusted links, and send none for holds made outside an activation", async () => {
		const workers: RawPeer[] = [];
		const relay = await relayed({ resolve: rawWorkers(workers) });
		const [a, b] = memoryLinkPair();
		relay.server.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
		const tab = new RawPeer(b);
		const forged = "0190f5a2-7c3e-7d4a-9b1c-2d3e4f5a6b7c";
		tab.send({ ...farHold(0), chain: [forged] });
		await transported();
		await transported();
		const held = await workers[0].next("hold");
		expect(held.chain).toBeUndefined();
		relay.tab.hold(Far, { session: "S1" }, context);
		expect((await workers[0].next("hold")).chain).toBeUndefined();
	});

	it("never match a restarted object: its new instance has a new id (race 8)", async () => {
		// The raw worker holds `Near` on the server itself (as the worker), whose activation holds `Far` back with its
		// chain. The raw worker never binds `Far`.
		const { worker } = await nearBehindRawWorker();
		const chainOf = async () => must((await worker.next("hold")).chain);
		worker.send(nearHold(0));
		const [old] = await chainOf();
		// Released: that instance ends. The next hold makes a new instance with a new id.
		worker.send({ kind: "release", hold: 0 });
		worker.send(nearHold(1));
		const [renewed] = await chainOf();
		expect(renewed).not.toBe(old);
		// A hold naming the old instance binds to the new one (it is pending there); one naming the new one is a cycle.
		worker.send({ ...nearHold(2), chain: [old] });
		worker.send({ ...nearHold(3), chain: [renewed] });
		const failed = await worker.next("failed");
		expect(failed).toMatchObject({
			hold: 3,
			cause: { kind: "broken", error: { kind: "chord", error: { reason: "cycle" } } },
		});
		await transported();
		expect(worker.received.filter((message) => message.kind === "failed")).toEqual([]);
	});

	it("keep the last 32 entries of a longer chain: the oldest is dropped (a longer cycle goes undetected)", async () => {
		const { worker } = await nearBehindRawWorker();
		const forged = Array.from(
			{ length: 32 },
			(_, index) => `0190f5a2-7c3e-7d4a-9b1c-${String(index).padStart(12, "0")}`,
		);
		worker.send({ ...nearHold(0), chain: forged });
		const { chain } = await worker.next("hold");
		expect(chain).toHaveLength(32);
		expect(must(chain).slice(0, 31)).toEqual(forged.slice(1));
		expect(forged).not.toContain(must(chain)[31]);
	});

	it("miss a cycle entering an activation that started already (documented limitation): both wait, transient", async () => {
		const { relay, worker } = await nearBehindRawWorker();
		// The server's `Near` activates for the tab and holds `Far` with its chain.
		const getting = rejection(relay.tab.get(Near, { session: "S1" }, context, { readyTimeout: 100 }));
		const { chain } = await worker.next("hold");
		// The worker's own activation, started at the same moment, holds that `Near` back with a chain of its own.
		worker.send({ ...nearHold(0), chain: ["0190f5a2-7c3e-7d4a-9b1c-000000000001"] });
		await transported();
		expect(chain).toHaveLength(1);
		expect(worker.received.filter((message) => message.kind === "failed")).toEqual([]);
		expect(await getting).toMatchObject({ code: "unavailable" });
	});

	it("keep no object, and so no chain, once released (GC)", async () => {
		const attempted = instancesOf(ChordObject, "attempt");
		const refs = await (async () => {
			const made = attempted.length;
			const { tab, server } = await cyclic();
			await rejection(tab.get(Near, { session: "S1" }, context));
			await transported();
			const cycle = attempted.slice(made);
			expect(cycle.length).toBeGreaterThanOrEqual(4);
			await tab.close(context);
			await server.close(context);
			return cycle;
		})();
		await expectCollected(...refs);
	});
});

/**
 * A server serving `Near` (its activation holds `Far`) and a raw worker for S1 over a trusted route link, made by a
 * first hold of `Far` and with that hold taken.
 */
async function nearBehindRawWorker() {
	const workers: RawPeer[] = [];
	const relay = await relayed({
		resolve: rawWorkers(workers, { trusted: true }),
		server: (h) => h.serve(Near, ({ session }, _principal, self) => ({ n: self.get(Far, { session }).n })),
	});
	relay.tab.hold(Far, { session: "S1" }, context);
	const worker = await (async () => {
		for (let tries = 0; workers.at(0) === undefined && tries < 10; tries++) {
			await transported();
		}
		return must(workers.at(0), "raw worker");
	})();
	await worker.next("hold");
	return { relay, worker };
}

/** A hold of `Far` for S1, as a tab sends it. */
function farHold(hold: number): Extract<Message, { kind: "hold" }> {
	const { name: type, version, fingerprint } = Far;
	const address = { kind: "session", params: { id: "S1" } };
	return { kind: "hold", hold, type, version, fingerprint, params: jsonPart({ session: "S1" }), address };
}

/** A hold of `Near` for S1, as a worker sends it to the server. */
function nearHold(hold: number): Extract<Message, { kind: "hold" }> {
	const { name: type, version, fingerprint } = Near;
	return {
		kind: "hold",
		hold,
		type,
		version,
		fingerprint,
		params: jsonPart({ session: "S1" }),
		address: SERVER_ADDRESS,
	};
}
