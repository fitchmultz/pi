// Core hold wire protocol: parts, failed/retired members, notices, reconnects, window folding, hop budget and follows.

import { describe, expect, it, vi } from "vitest";
import { type Context, BACKGROUND_CONTEXT as context } from "../../src/context/index.ts";
import {
	arr,
	bool,
	evolve,
	hostKind,
	int,
	listOf,
	local,
	method,
	obj,
	remote,
	str,
	whileFollowed,
} from "../../src/contracts/index.ts";
import { broken } from "../../src/data/index.ts";
import { decoder } from "../../src/delta/index.ts";
import { type Ctx, createHost, defineFacet, type FacetHost, type Host, type Self } from "../../src/host/index.ts";
import { type Link, memoryLinkPair } from "../../src/link/index.ts";
import { binaryCodec, jsonPart, type Message } from "../../src/link/internal.ts";
import { Hold } from "../../src/remote/hold.ts";
import { constant } from "../../src/state/index.ts";
import { Board, followedWorld, Store, serveFollowed } from "../host/fixtures/followed.ts";
import {
	changesOf,
	delivered,
	fakeTimers,
	flushed,
	forEachCodec,
	linked,
	must,
	partValue,
	RawPeer,
	rawLinked,
	SERVER_ADDRESS,
	Server,
	type TestPrincipal,
	testCodec,
	transported,
	until,
	wireNames,
} from "../support.ts";
import { HALVES, Halves, halves, N, rawServer, sendHold, serveHalves } from "./remote-fixtures.ts";

const Flaky = remote("app.flaky", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { n: int() },
});

function serveFlaky(h: FacetHost<TestPrincipal>, failing: { left: number; broken: boolean }): void {
	h.serve(Flaky, (_, _principal, self) => {
		self.open(
			async () => {
				if (failing.left-- <= 0) {
					return;
				}
				throw failing.broken ? broken(new Error("offline")) : new Error("offline");
			},
			() => {},
		);
		return { n: constant(1) };
	});
}

function secondPeer(server: Host<TestPrincipal>): RawPeer {
	const [a, b] = memoryLinkPair();
	server.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
	return new RawPeer(b);
}

const offline = { code: "unavailable", message: "app.flaky: offline" };

forEachCodec(() => {
	describe("the parts of a hold", () => {
		it("are its members, each with its own encoder: the snapshot by member, then the changed members' ops", async () => {
			const { peer, set } = await halves();
			sendHold(peer, 0, Halves);
			expect(HALVES.named(must((await peer.next("bound")).holds[0], "bound.holds[0]").members)).toEqual({
				n: { n: 0 },
				half: 0,
			});
			await set(1);
			const first = HALVES.named(must((await peer.next("state")).holds[0], "state.holds[0]").members);
			expect(first).toEqual({ n: [["s", ["n"], 1]], half: [["r", 0.5]] });
			await set(4);
			const n = decoder();
			n.decode(first.n as unknown[]);
			const second = HALVES.named(must((await peer.next("state")).holds[0], "state.holds[0]").members);
			expect(n.decode(second.n as unknown[])).toEqual([["s", ["n"], 4]]);
		});
	});

	describe("failed members", () => {
		const halfMember = must(HALVES.state.half, "Halves.half");

		it("are listed in the header of the state that carries the failure, never in its part; they recover in the same hold", async () => {
			const { peer, set } = await halves();
			sendHold(peer, 0, Halves);
			sendHold(peer, 1, Halves);
			expect((await peer.next("bound")).holds.map(({ hold }) => hold)).toEqual([0, 1]);
			await set(2);
			const state = await peer.next("state");
			const failed = [{ member: halfMember, error: { kind: "plugin", code: "internal", message: "half threw" } }];
			expect(state.holds.map(({ hold, failed: f }) => ({ hold, failed: f }))).toEqual([
				{ hold: 0, failed },
				{ hold: 1, failed },
			]);
			for (const entry of state.holds) {
				expect(HALVES.named(entry.members)).toEqual({ n: [["s", ["n"], 2]] });
			}
			await set(3);
			const next = await peer.next("state");
			expect(next.holds.map(({ hold, failed: f }) => ({ hold, failed: f }))).toEqual([
				{ hold: 0, failed: [] },
				{ hold: 1, failed: [] },
			]);
			expect(HALVES.named(must(next.holds[0], "next.holds[0]").members).half).toEqual([["r", 1.5]]);
		});

		it("reach a client's watch over the link as one failure call, then the healed value: the watch stays open", async () => {
			const { server, client } = await linked(serveHalves);
			const ref = await client.get(Halves, {}, context);
			const calls = changesOf(await ref.half.watch(context));
			await ref.set(2, context);
			await transported();
			expect(calls).toEqual([{ kind: "failed", error: expect.objectContaining({ message: "half threw" }) }]);
			await ref.set(6, context);
			await transported();
			expect(ref.half.value).toBe(3);
			expect(calls.at(-1)).toEqual({ kind: "value", value: 3, ops: [["r", 3]], retired: false });
			await client.close(context);
			await server.close(context);
		});

		it("are listed in bound for a hold made after the failure", async () => {
			const { peer, set } = await halves();
			sendHold(peer, 0, Halves);
			await peer.next("bound");
			await set(2);
			await peer.next("state");
			sendHold(peer, 1, Halves);
			const bound = must((await peer.next("bound")).holds[0], "bound.holds[0]");
			expect(bound.failed).toEqual([
				{ member: halfMember, error: { kind: "plugin", code: "internal", message: "half threw" } },
			]);
			expect(HALVES.named(bound.members)).toEqual({ n: { n: 2 } });
			await set(4);
			const next = await peer.next("state");
			const hold1 = must(
				next.holds.find(({ hold }) => hold === 1),
				"hold 1",
			);
			expect(HALVES.named(hold1.members).half).toEqual([["r", 2]]);
		});
	});

	describe("transient failures", () => {
		fakeTimers();

		it("a new hold of an object failed transiently is sent the failure at once", async () => {
			const { peer } = await rawLinked((h) => serveFlaky(h, { left: 1, broken: false }));
			sendHold(peer, 0, Flaky);
			const cause = { kind: "transient", error: { kind: "chord", error: offline } };
			expect(await peer.next("failed")).toMatchObject({ hold: 0, cause });
			sendHold(peer, 1, Flaky);
			expect(await peer.next("failed")).toMatchObject({ hold: 1, cause });
		});
	});

	describe("notices of a failed object", () => {
		fakeTimers();

		it("its holds get failed with the rest of its window, loading for each attempt, then bound (race 6)", async () => {
			const { peer } = await rawLinked((h) => serveFlaky(h, { left: 2, broken: false }));
			sendHold(peer, 0, Flaky);
			expect(await peer.next("failed")).toEqual({
				kind: "failed",
				hold: 0,
				cause: { kind: "transient", error: { kind: "chord", error: offline } },
				retryIn: 1_000,
			});
			await vi.advanceTimersByTimeAsync(600);
			sendHold(peer, 1, Flaky);
			expect(await peer.next("failed")).toMatchObject({ hold: 1, retryIn: 400 });
			await vi.advanceTimersByTimeAsync(400);
			await transported();
			expect(peer.kinds()).toEqual(["hello", "loading", "loading", "failed", "failed"]);
			expect((await peer.next("failed")).retryIn).toBe(2_000);
			await vi.advanceTimersByTimeAsync(2_000);
			expect((await peer.next("bound")).holds.map(({ hold }) => hold)).toEqual([0, 1]);
			expect(peer.kinds()).toEqual(["hello", "loading", "loading", "failed", "loading", "loading"]);
		});

		it("a retry from one consumer renews a broken object for every holder: loading, then bound (races 12, 13)", async () => {
			const { server, peer } = await rawLinked((h) => serveFlaky(h, { left: 1, broken: true }));
			const other = secondPeer(server);
			sendHold(peer, 0, Flaky);
			sendHold(other, 0, Flaky);
			const brokenCause = {
				kind: "failed",
				hold: 0,
				cause: { kind: "broken", error: { kind: "chord", error: offline } },
			};
			expect([await peer.next("failed"), await other.next("failed")]).toEqual([brokenCause, brokenCause]);
			peer.send({ kind: "retry", hold: 0, hops: 16 });
			for (const consumer of [peer, other]) {
				expect(await consumer.next("loading")).toEqual({ kind: "loading", hold: 0 });
				expect((await consumer.next("bound")).holds[0]).toMatchObject({ hold: 0 });
			}
		});

		it("a retry skips a transient failure's window for every holder (race 12)", async () => {
			const { server, peer } = await rawLinked((h) => serveFlaky(h, { left: 1, broken: false }));
			const other = secondPeer(server);
			sendHold(peer, 0, Flaky);
			await peer.next("failed");
			sendHold(other, 0, Flaky);
			await other.next("failed");
			other.send({ kind: "retry", hold: 0, hops: 16 });
			for (const consumer of [peer, other]) {
				await consumer.next("loading");
				await consumer.next("bound");
			}
			expect(peer.closed).toBe(false);
		});

		it("a retry of a live or an unknown hold does nothing", async () => {
			const { peer } = await rawLinked((h) => serveFlaky(h, { left: 0, broken: false }));
			sendHold(peer, 0, Flaky);
			await peer.next("bound");
			peer.send({ kind: "retry", hold: 0, hops: 16 });
			peer.send({ kind: "retry", hold: 9, hops: 16 });
			await transported();
			expect([peer.kinds(), peer.closed]).toEqual([["hello"], false]);
		});
	});

	describe("holds that bind to nothing yet (dependency model §1, §3)", () => {
		const Absent = { name: "app.absent", version: 1, fingerprint: "0123456789abcdef" };

		it("a refused hold waits failed { waiting }, counted; a retry re-runs its start (loading, failed); its link's close drops it", async () => {
			const { server, peer } = await rawLinked(() => {});
			sendHold(peer, 0, Absent);
			const failed = await peer.next("failed");
			expect(failed).toMatchObject({ hold: 0, cause: { kind: "waiting" } });
			expect(failed.retryIn).toBeUndefined();
			expect(server.activity.value.references).toBe(1);
			expect(server.references(Halves).value).toEqual([]);
			peer.send({ kind: "retry", hold: 0, hops: 16 });
			expect(await peer.next("loading")).toEqual({ kind: "loading", hold: 0 });
			expect(await peer.next("failed")).toMatchObject({ hold: 0, cause: { kind: "waiting" } });
			peer.close();
			await transported();
			expect(server.activity.value.references).toBe(0);
		});

		it("a hold on an object parked on a failed dependency is told each new cause, then loading, then bound", async () => {
			const Core = local("app.core", { version: 1, params: {}, members: { n: int() } });
			let cores = 0;
			const { peer } = await rawLinked((h) => {
				h.serve(Core, () => {
					if (++cores < 3) {
						throw new Error(`bug ${cores}`);
					}
					return { n: constant(cores) };
				});
				h.serve(Halves, (_, _principal, self) => {
					const core = self.get(Core, {});
					const n = self.document(N);
					return {
						n,
						half: self.derive([core.n], ([c]) => c),
						set: async () => null,
						wait: async () => null,
					};
				});
			});
			sendHold(peer, 0, Halves);
			const waiting = (message: string) => ({
				kind: "failed",
				hold: 0,
				cause: { kind: "waiting", error: { kind: "chord", error: { code: "unavailable", message } } },
			});
			expect(await peer.next("failed")).toEqual(waiting("waiting for app.core: app.core: bug 1"));
			peer.send({ kind: "retry", hold: 0, hops: 16 });
			expect(await peer.next("failed")).toEqual(waiting("waiting for app.core: app.core: bug 2"));
			peer.send({ kind: "retry", hold: 0, hops: 16 });
			await peer.next("loading");
			expect((await peer.next("bound")).holds[0]).toMatchObject({ hold: 0 });
		});
	});

	describe("a reconnecting consumer", () => {
		const Tally = remote("app.tally", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { n: obj({ n: int() }) },
			methods: { bump: method() },
		});
		const Fresh = remote("app.fresh", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { n: obj({ n: int() }) },
			methods: { bump: method() },
		});

		async function served(closing: Promise<void>) {
			const serve = (self: Self) => {
				const doc = self.document(N);
				return {
					n: doc,
					bump: async (ctx: Context) => {
						await doc.change((draft) => {
							draft.n++;
						}, ctx);
						return null;
					},
				};
			};
			return linked((h) => {
				h.serve(Tally, (_, _principal, self) => serve(self), { linger: 60_000 });
				h.serve(Fresh, (_, _principal, self) => {
					self.open(
						async () => null,
						() => closing,
					);
					return serve(self);
				});
			});
		}

		async function reconnect(server: Host<TestPrincipal>, client: Host<TestPrincipal>, link: Link) {
			link.close();
			await transported();
			const [a, b] = memoryLinkPair();
			server.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
			client.connect(b, { principal: { kind: "server" }, codec: testCodec() }, context);
			await transported();
		}

		it("finds a lingering object as it left it: its in-memory documents kept; one without linger is new (race 7)", async () => {
			const { server, client, links } = await served(Promise.resolve());
			const tally = await client.get(Tally, {}, context);
			const fresh = await client.get(Fresh, {}, context);
			await tally.bump(context);
			await fresh.bump(context);
			await reconnect(server, client, links[0]);
			expect([tally.state.value, fresh.state.value]).toEqual([{ kind: "live" }, { kind: "live" }]);
			expect([tally.n.value, fresh.n.value]).toEqual([{ n: 1 }, { n: 0 }]);
		});

		it("re-holds an object whose previous instance still tears down: bound once that ended (race 17)", async () => {
			const closing = Promise.withResolvers<void>();
			const { server, client, links } = await served(closing.promise);
			const fresh = await client.get(Fresh, {}, context);
			await fresh.bump(context);
			await reconnect(server, client, links[0]);
			expect([fresh.state.value, fresh.n.value]).toEqual([{ kind: "loading" }, { n: 1 }]);
			closing.resolve();
			await transported();
			expect([fresh.state.value, fresh.n.value]).toEqual([{ kind: "live" }, { n: 0 }]);
		});
	});
});

const Retiring = remote("app.retiring", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: { doc: obj({ n: int() }), big: bool(), t: int() },
	methods: { set: method(int()), retire: method() },
});

const RETIRING = wireNames(Retiring);
const retiringDoc = must(RETIRING.state.doc, "Retiring.doc");
const retiringBig = must(RETIRING.state.big, "Retiring.big");
const retiringT = must(RETIRING.state.t, "Retiring.t");
const retiredAll = [retiringDoc, retiringBig, retiringT].sort((a, b) => a - b);

async function retiring() {
	const { server, peer } = await rawServer(
		(h) =>
			h.serve(Retiring, (_, _principal, self) => {
				const doc = self.document(N);
				return {
					doc,
					big: self.derive([doc], ([{ n }]) => n > 10),
					t: self.derive([doc], ([{ n }]) => {
						if (n < 0) {
							throw new Error(`failed ${n}`);
						}
						return n;
					}),
					set: async (n, ctx) => {
						await doc.change((draft) => {
							draft.n = n;
						}, ctx);
						return null;
					},
					retire: async (ctx) => {
						await doc.retire(ctx);
						return null;
					},
				};
			}),
		{ ack: false },
	);
	const call = (methodName: "set" | "retire", args?: number) =>
		server.root(
			async (ctx) => {
				const object = await ctx.get(Retiring, {});
				await (methodName === "set" ? object.set(must(args, "args"), ctx) : object.retire(ctx));
			},
			context,
			{ principal: { kind: "owner" } },
		);
	sendHold(peer, 0, Retiring);
	await peer.next("bound");
	peer.ack();
	return { peer, call };
}

forEachCodec(() => {
	describe('retired members (decision "One retirement mechanism")', () => {
		it("are listed in the state that carries the retirement, a derive whose value stayed without ops", async () => {
			const { peer, call } = await retiring();
			await call("set", 1);
			expect(must((await peer.next("state")).holds[0], "state.holds[0]").retired).toEqual([]);
			peer.ack();
			await call("retire");
			const retired = must((await peer.next("state")).holds[0], "state.holds[0]");
			expect(RETIRING.named(retired.members)).toEqual({ doc: [["r", { n: 0 }]], t: [["r", 0]] });
			expect(retired.retired.toSorted((a, b) => a - b)).toEqual(retiredAll);
		});

		it("are kept while the window is full and sent once with the folded ops", async () => {
			const { peer, call } = await retiring();
			await call("set", 1);
			await call("set", 2);
			await peer.next("state");
			await peer.next("state");
			await call("retire");
			await call("set", 4);
			await transported();
			expect(peer.kinds().filter((kind) => kind === "state")).toEqual([]);
			peer.ack();
			const pending = must((await peer.next("state")).holds[0], "state.holds[0]");
			expect(RETIRING.named(pending.members)).toEqual({
				doc: [
					["r", { n: 0 }],
					["s", ["n"], 4],
				],
				t: [["r", 4]],
			});
			expect(pending.retired.toSorted((a, b) => a - b)).toEqual(retiredAll);
			peer.ack();
			peer.ack();
			await call("set", 5);
			expect(must((await peer.next("state")).holds[0], "state.holds[0]").retired).toEqual([]);
		});

		it("of a member failed again before its entry leaves wait for its next value, never with its failure", async () => {
			const { peer, call } = await retiring();
			await call("set", 1);
			await call("set", 2);
			await peer.next("state");
			await peer.next("state");
			await call("set", -1);
			await call("retire");
			await call("set", -3);
			peer.ack();
			const failed = must((await peer.next("state")).holds[0], "state.holds[0]");
			expect(failed.failed).toEqual([
				{ member: retiringT, error: { kind: "plugin", code: "internal", message: "failed -3" } },
			]);
			expect(Object.keys(RETIRING.named(failed.members))).toEqual(["doc"]);
			expect(failed.retired.toSorted((a, b) => a - b)).toEqual([retiringDoc, retiringBig].sort((a, b) => a - b));
			peer.ack();
			peer.ack();
			await call("set", 5);
			const healed = must((await peer.next("state")).holds[0], "state.holds[0]");
			expect(RETIRING.named(healed.members).t).toEqual([["r", 5]]);
			expect(healed.retired).toEqual([retiringT]);
		});
	});

	describe("failures while the window is full", () => {
		it("fold per member: 1000 failing commits leave one failure entry, the member's ops dropped; bounded", async () => {
			const { peer, call } = await retiring();
			await call("set", 1);
			await call("set", 2);
			await peer.next("state");
			await peer.next("state");
			await call("set", -1);
			await call("set", 3);
			for (let n = 1; n <= 1000; n++) {
				await call("set", -1000 - n);
			}
			peer.ack();
			const pending = must((await peer.next("state")).holds[0], "state.holds[0]");
			expect(pending.failed).toEqual([
				{ member: retiringT, error: { kind: "plugin", code: "internal", message: "failed -1001" } },
			]);
			expect(Object.keys(RETIRING.named(pending.members))).not.toContain("t");
			expect(peer.codec.encode({ kind: "state", holds: [pending] }).byteLength).toBeLessThan(200);
		});

		it("are replaced by a value that follows them: the value as a root replacement, no failure", async () => {
			const { peer, call } = await retiring();
			await call("set", 1);
			await call("set", 2);
			await peer.next("state");
			await peer.next("state");
			await call("set", -1);
			await call("set", 3);
			peer.ack();
			const pending = must((await peer.next("state")).holds[0], "state.holds[0]");
			expect(pending.failed).toEqual([]);
			expect(RETIRING.named(pending.members).t).toEqual([["r", 3]]);
		});
	});
});

async function flush(): Promise<void> {
	for (let i = 0; i < 100; i++) {
		await Promise.resolve();
	}
}

const Missing = local("app.missing", { version: 1, params: {}, members: { n: int() } });

describe("retries across links: the hop budget (audit A5)", () => {
	it.each([1, 9, 50])(
		"quiesce after %i concurrent Retries round a waiting ring across hosts: each stops at its budget, no attempt started",
		async (operations) => {
			type P = { kind: "server" } | { kind: "worker" };
			const RetryServer = hostKind("app.retry-server");
			const RetryWorker = hostKind("app.retry-worker");
			const LocalA = local("app.a", { version: 1, params: {}, members: { n: int() } });
			const LocalB = local("app.b", { version: 1, params: {}, members: { n: int() } });
			const RemoteA = remote("app.remote-a", {
				version: 1,
				params: {},
				hostAddress: () => RetryServer(),
				state: { n: int() },
			});
			const RemoteB = remote("app.remote-b", {
				version: 1,
				params: {},
				hostAddress: () => RetryWorker(),
				state: { n: int() },
			});
			const hops: number[] = [];
			let factories = 0;
			const count = (link: Link): Link => ({
				send: (bytes) => {
					const message = binaryCodec.decode(bytes);
					if (message.kind === "retry") {
						hops.push(message.hops);
					}
					link.send(bytes);
				},
				onMessage: (listener) => link.onMessage(listener),
				onClose: (listener) => link.onClose(listener),
				close: () => link.close(),
			});
			const [down, up] = memoryLinkPair();
			const server = createHost<P>({ address: RetryServer(), principal: { kind: "server" }, onError: () => {} });
			const worker = createHost<P>({ address: RetryWorker(), principal: { kind: "worker" }, onError: () => {} });
			server.route(
				RetryWorker,
				{
					authorize: () => true,
					resolve: async () => ({ link: count(down), principal: { kind: "worker" }, trusted: true }),
				},
				context,
			);
			worker.connect(count(up), { principal: { kind: "server" }, trusted: true }, context);
			try {
				const left = server.load(
					[
						{
							name: "@test/a",
							facet: defineFacet<P>((h) => {
								h.serve(LocalA, (_, self) => {
									factories++;
									return { n: self.get(RemoteB, {}).n };
								});
								h.serve(RemoteA, (_, _principal, self) => {
									factories++;
									return { n: self.get(LocalA, {}).n };
								});
							}),
						},
					],
					context,
				);
				const right = worker.load(
					[
						{
							name: "@test/b",
							facet: defineFacet<P>((h) => {
								h.serve(LocalB, (_, self) => {
									factories++;
									self.get(Missing, {});
									return { n: self.get(RemoteA, {}).n };
								});
								h.serve(RemoteB, (_, _principal, self) => {
									factories++;
									return { n: self.get(LocalB, {}).n };
								});
							}),
						},
					],
					context,
				);
				await Promise.all([left, right]);
				await flush();
				const a = server.hold(LocalA, {}, context);
				expect(a.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
				const made = factories;
				for (let i = 0; i < operations; i++) {
					a.retry();
				}
				await flush();
				const lap = Array.from({ length: 16 }, (_, i) => 16 - i);
				expect(hops.toSorted((x, y) => y - x)).toEqual(lap.flatMap((hop) => Array<number>(operations).fill(hop)));
				await flush();
				expect(hops).toHaveLength(16 * operations);
				expect(factories).toBe(made);
			} finally {
				await server.close(context);
				await worker.close(context);
			}
		},
	);
});

describe("followed members over a link (ERNDL-1242)", () => {
	it("an unwatched followed member runs nothing and sends nothing over writes; the runs are the watched holders' only", async () => {
		const writes = async (agentHolds: boolean) => {
			const world = await followedWorld();
			const reader = await world.client("reader");
			const agent = await world.client("agent");
			const read = await reader.host.get(Board, { board: "b" }, context);
			await read.list.watch(context);
			const held = agentHolds ? await agent.host.get(Board, { board: "b" }, context) : undefined;
			await transported();
			const before = { runs: world.runs(), bytes: agent.bytes() };
			const store = await world.server.get(Store, {}, context);
			for (let id = 1; id <= 5; id++) {
				await store.add({ board: "b", id, author: "x" }, context);
			}
			await transported();
			const seen = {
				runs: world.runs() - before.runs,
				bytes: agent.bytes() - before.bytes,
				rows: read.list.value.rows,
			};
			if (held !== undefined) {
				expect(() => held.list.value).toThrow("a followed member has a value only while something follows it");
				expect(held.title.value).toBe("b");
				expect(await held.add(6, context)).toBeNull();
			}
			expect(agent.sent.filter((kind) => kind === "follow")).toEqual([]);
			await world.close();
			return seen;
		};
		const alone = await writes(false);
		const beside = await writes(true);
		expect(beside).toEqual(alone);
		expect([beside.bytes, beside.rows.length]).toEqual([0, 5]);
	});

	it("watching again gives the current value in one frame; unwatching and watching in one turn sends nothing", async () => {
		const world = await followedWorld();
		const client = await world.client("reader");
		const board = await client.host.get(Board, { board: "b" }, context);
		const store = await world.server.get(Store, {}, context);
		await store.add({ board: "b", id: 1, author: "ann" }, context);
		const first = await board.list.watch(context);
		expect(first.value.rows.map(({ id, name }) => [id, name])).toEqual([[1, "ANN"]]);
		await first.stop();
		await transported();
		expect(client.sent.filter((kind) => kind === "follow")).toEqual(["follow", "follow"]);
		await store.add({ board: "b", id: 2, author: "ben" }, context);
		const again = await board.list.watch(context);
		expect(again.value.rows.map(({ id }) => id)).toEqual([2, 1]);
		await transported();
		const runs = world.runs();
		const stopping = again.stop();
		const flipped = board.list.watch(context);
		await stopping;
		const calls = changesOf(await flipped);
		await transported();
		expect(client.sent.filter((kind) => kind === "follow")).toEqual(["follow", "follow", "follow"]);
		expect(world.runs()).toBe(runs);
		expect(calls).toEqual([]);
		await world.close();
	});

	it.each([
		["full", true],
		["free", false],
	])(
		"a restart while the link's window is %s keeps the rows a following holder loaded: one frame, no failure call",
		async (_window, full) => {
			const world = await followedWorld();
			const store = await world.server.get(Store, {}, context);
			for (let id = 1; id <= 5; id++) {
				await store.add({ board: "b", id, author: "ann" }, context);
			}
			const host = createHost<TestPrincipal>({ onError: () => {} });
			await host.load([], context);
			const codec = testCodec();
			const [toClient, toServer] = memoryLinkPair();
			const send = toServer.send.bind(toServer);
			let holding = false;
			const held: Uint8Array[] = [];
			toServer.send = (message: Uint8Array) => {
				if (holding && codec.decode(message).kind === "ack") {
					held.push(message);
				} else {
					send(message);
				}
			};
			world.server.accept(toClient, { principal: { kind: "guest", session: "x" }, codec }, context);
			host.connect(toServer, { principal: { kind: "server" }, codec }, context);
			const board = await host.get(Board, { board: "b" }, context);
			const watch = await board.list.watch(context);
			const calls: string[] = [];
			watch.start(async (call) => {
				calls.push(call.kind);
			});
			await board.more(context);
			await until(() => board.list.value.rows.length === 4);
			holding = full;
			await store.add({ board: "b", id: 6, author: "ann" }, context);
			await store.add({ board: "b", id: 7, author: "ann" }, context);
			await transported();
			await world.server.reload(
				[{ name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)) }],
				context,
			);
			holding = false;
			for (const message of held.splice(0)) {
				send(message);
			}
			await until(() => board.list.value.rows.length === 6);
			await transported();
			expect(board.list.value.rows.map(({ id }) => id)).toEqual([7, 6, 5, 4, 3, 2]);
			expect(calls).not.toContain("failed");
			await host.close(context);
			await world.close();
		},
	);

	it.each([
		["holds the object first", true],
		["creates the object", false],
	])(
		"a consumer of a version where the member is plain gets it in its bound and stays subscribed without a follow (§27): it %s",
		async (_case, joins) => {
			const Row = obj({ id: int(), at: int(), author: str() });
			const V1 = remote("app.older", {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: { notes: obj({ rows: arr(Row), moreAfter: bool() }) },
			});
			const V2 = evolve(V1, (e) => e.state("notes", listOf(Row)));
			const world = await followedWorld();
			await world.server.reload(
				[
					{ name: "@test/followed", facet: defineFacet<TestPrincipal>((h) => serveFollowed(h, world.probe)) },
					{
						name: "@test/older",
						facet: defineFacet<TestPrincipal>((h) =>
							h.serve(
								V2,
								(_params, _principal, self) => ({
									notes: self.list("notes", [[self.get(Store, {}).notes.of, { board: "b" }]], { first: 2 })
										.value,
								}),
								{ accepts: { 1: { state: { notes: (notes) => notes } } } },
							),
						),
					},
				],
				context,
			);
			const store = await world.server.get(Store, {}, context);
			await store.add({ board: "b", id: 1, author: "ann" }, context);
			const [a, b] = memoryLinkPair();
			world.server.accept(a, { principal: { kind: "guest", session: "s" }, codec: testCodec() }, context);
			const peer = new RawPeer(b);
			await peer.next("hello");
			if (joins) {
				sendHold(peer, 0, V2);
				expect(must((await peer.next("bound")).holds[0], "first.holds[0]").members).toEqual([]);
				await flushed();
			}
			sendHold(peer, 1, V1);
			const boundHold = must((await peer.next("bound")).holds[0], "bound.holds[0]");
			expect(boundHold.failed).toEqual([]);
			expect(partValue(must(boundHold.members[0], "boundHold.members[0]").value)).toMatchObject({
				rows: [{ id: 1 }],
			});
			await store.add({ board: "b", id: 2, author: "ann" }, context);
			const state = await peer.next("state");
			expect(state.holds.map(({ hold, members }) => [hold, members.map(({ member }) => member)])).toEqual([
				[1, [0]],
			]);
			expect(peer.kinds()).not.toContain("follow");
			peer.close();
			await world.close();
		},
	);

	it("a hold names what its consumer follows, and a new link's hold names it again: watched members come back live", async () => {
		const world = await followedWorld();
		const client = await world.client("reader");
		const board = await client.host.get(Board, { board: "b" }, context);
		const store = await world.server.get(Store, {}, context);
		const watch = await board.list.watch(context);
		const frames = changesOf(watch);
		client.drop();
		await transported();
		await store.add({ board: "b", id: 1, author: "ann" }, context);
		client.reconnect();
		await until(() => board.state.value.kind === "live" && frames.length > 0);
		await delivered();
		expect(board.list.value.rows.map(({ id }) => id)).toEqual([1]);
		await store.add({ board: "b", id: 2, author: "ann" }, context);
		await until(() => board.list.value.rows.length === 2);
		await world.close();
	});
});

describe("a hold's follows (ERNDL-1242)", () => {
	const Feed = remote("app.feed", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { items: whileFollowed(int()), title: int() },
	});

	const hold = (follows?: { members: number[]; n: number }): Message => ({
		kind: "hold",
		hold: 0,
		type: Feed.name,
		version: Feed.version,
		fingerprint: Feed.fingerprint,
		params: jsonPart({}),
		address: SERVER_ADDRESS,
		...(follows === undefined ? {} : { follows }),
	});
	const serve = (h: FacetHost<TestPrincipal>) => h.serve(Feed, () => ({ items: constant(1), title: constant(2) }));

	it("a follow naming no followed member of its version is a protocol error: the link closes", async () => {
		const { peer, errors } = await rawLinked(serve);
		peer.send(hold());
		const boundHold = must((await peer.next("bound")).holds[0], "bound.holds[0]");
		expect(boundHold.members.map(({ member }) => member)).toEqual([1]);
		expect(boundHold.follows ?? 0).toBe(0);
		peer.send({ kind: "follow", hold: 0, members: [0], n: 1 });
		const stateHold = must((await peer.next("state")).holds[0], "state.holds[0]");
		expect(stateHold).toMatchObject({ members: [{ member: 0 }], fresh: [{ member: 0, n: 1 }] });
		expect(partValue(must(stateHold.members[0], "stateHold.members[0]").ops)).toEqual([["r", 1]]);
		peer.send({ kind: "follow", hold: 0, members: [1], n: 2 });
		await transported();
		expect(peer.closed).toBe(true);
		expect(errors.map((error) => error.kind)).toContain("protocol_error");
	});

	it.each([
		["a hold's own follows", [hold({ members: [1], n: 1 })], "hold 0: follows 1: no followed member"],
		["a follow sent before the bind", [hold(), { kind: "follow", hold: 0, members: [1], n: 1 }], undefined],
	] as readonly [string, readonly Message[], string | undefined][])(
		"checks %s where it arrives: one naming a plain member is a protocol error",
		async (_what, messages, messageText) => {
			const { peer, errors } = await rawLinked(serve, { readyTimeout: 1_000 });
			for (const msg of messages) {
				peer.send(msg);
			}
			await transported();
			expect(peer.closed).toBe(true);
			expect(errors.map((error) => error.kind)).toEqual(["protocol_error"]);
			if (messageText !== undefined) {
				expect(errors).toEqual([
					expect.objectContaining({
						kind: "protocol_error",
						error: expect.objectContaining({ message: messageText }),
					}),
				]);
			}
		},
	);

	it("a bound echoes the follow set it applied before its snapshot, and carries the followed member", async () => {
		const { peer } = await rawLinked(serve);
		peer.send(hold({ members: [0], n: 4 }));
		const bound = await peer.next("bound");
		expect(bound.holds[0]).toMatchObject({ follows: 4, members: [{ member: 0 }, { member: 1 }] });
	});

	it("costs O(members) to start a wide follow of failed members: its list inspections grow with the members", async () => {
		const inspections = async (width: number): Promise<number> => {
			const names = Array.from({ length: width }, (_, at) => `f${String(at).padStart(3, "0")}`);
			const Wide = remote(`app.failing${width}`, {
				version: 1,
				params: {},
				hostAddress: () => Server(),
				state: Object.fromEntries(names.map((name) => [name, whileFollowed(int())])),
			});
			let fail = (): void => {};
			const { server, peer } = await rawLinked((h) =>
				h.serve(Wide, (_params, _principal, self) => {
					const failing = self.writable(false);
					fail = () => {
						failing.set(true);
					};
					const shared = self.derive([failing], ([fails]) => {
						if (fails) {
							throw new Error("upstream failed");
						}
						return 0;
					});
					return Object.fromEntries(names.map((name) => [name, shared]));
				}),
			);
			sendHold(peer, 0, Wide);
			await peer.next("bound");
			fail();
			await flushed();
			const counted = countingInspections();
			try {
				peer.send({ kind: "follow", hold: 0, members: names.map((_name, at) => at), n: 1 });
				const stateHold = must((await peer.next("state")).holds[0], "state.holds[0]");
				expect([stateHold.failed.length, stateHold.fresh.length]).toEqual([width, width]);
				return counted.count();
			} finally {
				counted.restore();
				await server.close(context);
			}
		};
		const narrow = await inspections(48);
		const wide = await inspections(96);
		expect(wide, `${narrow} inspections at 48 members, ${wide} at 96`).toBeLessThanOrEqual(2 * narrow + 96);
	});

	it("an unfollow drops the member's ops waiting for a slot: the next state carries none of them", async () => {
		const Counter = remote("app.counter", {
			version: 1,
			params: {},
			hostAddress: () => Server(),
			state: { n: whileFollowed(int()), title: int() },
			methods: { bump: method() },
		});
		const { server, peer } = await rawServer(
			(h) =>
				h.serve(Counter, (_params, _principal, self) => {
					const count = self.writable(0);
					return {
						n: self.derive([count], ([value]) => value),
						title: constant(1),
						bump: async () => {
							count.set(count.value + 1);
							return null;
						},
					};
				}),
			{ ack: false },
		);
		peer.send({
			kind: "hold",
			hold: 0,
			type: Counter.name,
			version: Counter.version,
			fingerprint: Counter.fingerprint,
			params: jsonPart({}),
			address: SERVER_ADDRESS,
			follows: { members: [0], n: 1 },
		});
		await peer.next("bound");
		const bump = async (ctx: Ctx<TestPrincipal>) => (await ctx.get(Counter, {})).bump(ctx);
		for (let commit = 0; commit < 3; commit++) {
			await server.root(bump, context, { principal: { kind: "owner" } });
		}
		await peer.next("state");
		peer.send({ kind: "follow", hold: 0, members: [], n: 2 });
		await transported();
		peer.ack();
		peer.ack();
		await transported();
		expect(peer.kinds()).toEqual([]);
		await server.close(context);
	});
});

describe('fresh starts and the window (decision "Answers go past the window")', () => {
	const boardHold = (
		hold: number,
		board: string,
		follows?: { members: number[]; n: number },
	): Extract<Message, { kind: "hold" }> => ({
		kind: "hold",
		hold,
		type: Board.name,
		version: Board.version,
		fingerprint: Board.fingerprint,
		params: jsonPart({ board }),
		address: SERVER_ADDRESS,
		...(follows === undefined ? {} : { follows }),
	});

	const LIST = { members: [0], n: 1 };

	async function slowGuest(world: Awaited<ReturnType<typeof followedWorld>>): Promise<RawPeer> {
		const [a, b] = memoryLinkPair();
		world.server.accept(a, { principal: { kind: "guest", session: "x" }, codec: testCodec() }, context);
		const peer = new RawPeer(b, { ack: false });
		await peer.next("hello");
		return peer;
	}

	async function setupRebindingBoard(initialFollows?: { members: number[]; n: number }) {
		const world = await followedWorld();
		const store = await world.server.get(Store, {}, context);
		await store.add({ board: "b", id: 1, author: "ann" }, context);
		const [a, b] = memoryLinkPair();
		world.server.connect(a, { principal: { kind: "server" }, codec: testCodec() }, context);
		const parent = new RawPeer(b, { ack: false });
		const tabHold = {
			...boardHold(0, "b", initialFollows),
			origin: 1,
			principal: { kind: "guest", session: "x" } as const,
		};
		parent.send(tabHold);
		const firstBound = await parent.next("bound");
		const [c, d] = memoryLinkPair();
		world.server.accept(c, { principal: { kind: "guest", session: "x" }, codec: testCodec() }, context);
		const other = new RawPeer(d);
		other.send(boardHold(0, "b"));
		await other.next("bound");
		parent.send({ kind: "release", origin: 1, hold: 0 });
		parent.send({ kind: "ping" });
		await parent.next("pong");
		return { world, parent, tabHold, firstBound };
	}

	it("holds a cold list followed after its bound under the window: it runs at once, rows at the next slot", async () => {
		const world = await followedWorld();
		const store = await world.server.get(Store, {}, context);
		await store.add({ board: "a", id: 27, author: "ann" }, context);
		const peer = await slowGuest(world);
		for (const [hold, board] of ["a", "b"].entries()) {
			peer.send(boardHold(hold, board));
			const bound = await peer.next("bound");
			expect(must(bound.holds[0], "bound.holds[0]").members.map(({ member }) => member)).not.toContain(0);
		}
		const before = world.runs();
		peer.send({ kind: "follow", hold: 0, members: [0], n: 1 });
		await transported();
		expect(world.runs()).toBeGreaterThan(before);
		expect(peer.kinds()).toEqual([]);
		peer.ack();
		const stateHold = must((await peer.next("state")).holds[0], "state.holds[0]");
		expect(stateHold.fresh).toEqual([{ member: 0, n: 1 }]);
		expect(partValue(must(stateHold.members[0], "stateHold.members[0]").ops)).toMatchObject([
			["r", { rows: [{ id: 27, author: "ann" }] }],
		]);
		await transported();
		expect(peer.kinds()).toEqual([]);
		await world.close();
	});

	it("carries a page's rows in its first bounds: three boards held with their follows, every list in its bound, no ack", async () => {
		const world = await followedWorld();
		const store = await world.server.get(Store, {}, context);
		for (const [id, board] of ["a", "b", "c"].entries()) {
			await store.add({ board, id, author: "ann" }, context);
		}
		const peer = await slowGuest(world);
		for (const [hold, board] of ["a", "b", "c"].entries()) {
			peer.send(boardHold(hold, board, LIST));
			const bound = await peer.next("bound");
			const list = must(bound.holds[0], "bound.holds[0]").members.find(({ member }) => member === 0);
			expect(partValue(must(list, "list member").value)).toMatchObject({ rows: [{ id: hold }] });
		}
		await transported();
		expect(peer.kinds()).toEqual([]);
		await world.close();
	});

	it("keeps a rebinding's fresh start under the window: the named list in its bound, a later follow waits", async () => {
		const { world, parent, tabHold, firstBound } = await setupRebindingBoard(LIST);
		expect(must(firstBound.holds[0], "firstBound.holds[0]").members.map(({ member }) => member)).toContain(0);
		parent.send({ ...tabHold, rebind: true });
		const again = await parent.next("bound");
		expect(must(again.holds[0], "again.holds[0]").members.map(({ member }) => member)).toContain(0);
		parent.send({ kind: "follow", origin: 1, hold: 0, members: [0, 2], n: 2 });
		await transported();
		expect(parent.kinds()).not.toContain("state");
		parent.ack(1);
		expect(must((await parent.next("state")).holds[0], "state.holds[0]").fresh.map(({ n }) => n)).toEqual([2]);
		await world.close();
	});

	it.each([
		["before", true],
		["after", false],
	])(
		"lets a follow newly naming the list %s a rebinding's snapshot wait under the window: one rule, its rows at the ack",
		async (_when, before) => {
			const { world, parent, tabHold } = await setupRebindingBoard();
			parent.send({ ...tabHold, rebind: true });
			const follow = () => {
				parent.send({ kind: "follow", origin: 1, hold: 0, members: [0], n: 1 });
			};
			if (before) {
				follow();
			}
			const again = await parent.next("bound");
			if (!before) {
				follow();
			}
			expect(must(again.holds[0], "again.holds[0]").members.map(({ member }) => member)).not.toContain(0);
			await transported();
			const fresh = () =>
				parent.received.flatMap((message) =>
					message.kind === "state" ? message.holds.flatMap(({ fresh: f }) => f) : [],
				);
			expect(fresh()).toEqual([]);
			parent.ack(1);
			await transported();
			expect(fresh()).toEqual([{ member: 0, n: 1 }]);
			await world.close();
		},
	);

	it("a hold joining a live board, its list paused, has the rows in its bound; a later follow waits", async () => {
		const world = await followedWorld();
		const store = await world.server.get(Store, {}, context);
		await store.add({ board: "b", id: 1, author: "ann" }, context);
		const peer = await slowGuest(world);
		for (const [hold, board] of ["b", "c"].entries()) {
			peer.send(boardHold(hold, board));
			await peer.next("bound");
		}
		peer.send(boardHold(2, "b", LIST));
		const bound = await peer.next("bound");
		expect(bound.holds.map(({ hold, members }) => [hold, members.map(({ member }) => member)])).toEqual([
			[2, [0, 2]],
		]);
		peer.send({ kind: "follow", hold: 2, members: [0, 2], n: 2 });
		await transported();
		expect(peer.kinds()).toEqual([]);
		peer.ack();
		await transported();
		expect(peer.kinds()).toEqual([]);
		peer.ack();
		const rows = await peer.next("state");
		expect(rows.holds.map(({ hold, fresh }) => [hold, fresh.map(({ n }) => n)])).toEqual([[2, [2]]]);
		await world.close();
	});
});

describe('the cost of follows (decision "Answers go past the window", linear cost)', () => {
	it("inspects O(N) for two follows of N members on a hold not yet bound: nothing compares a set with the last (Opus's round-5 case)", async () => {
		const { server, peer } = await rawLinked((h) => serveFollowed(h, { boards: 0, mine: 0 }));
		peer.send({
			kind: "hold",
			hold: 0,
			type: Board.name,
			version: 9,
			fingerprint: Board.fingerprint,
			params: jsonPart({ board: "b" }),
			address: SERVER_ADDRESS,
		});
		await peer.next("failed");
		const width = 10_000;
		const first = Array.from({ length: width }, (_, index) => index);
		const second = first.map((index) => index + width);
		const counted = countingInspections();
		try {
			peer.send({ kind: "follow", hold: 0, members: first, n: 1 });
			peer.send({ kind: "follow", hold: 0, members: second, n: 2 });
			await transported();
			expect(counted.count()).toBeLessThanOrEqual(2 * width);
		} finally {
			counted.restore();
		}
		expect(peer.closed).toBe(false);
		await server.close(context);
	});

	it("reads none of the previous set when a follow adds a member on a hold waiting to rebind (Astra's round-5 case)", async () => {
		const state = Object.fromEntries("abcdefgh".split("").map((name) => [name, whileFollowed(int())]));
		const Eight = remote("test.eight", { version: 1, params: {}, hostAddress: () => Server(), state });
		const { server, peer } = await rawLinked(
			(h) => h.serve(Eight, () => Object.fromEntries("abcdefgh".split("").map((name, at) => [name, constant(at)]))),
			{ ack: false },
		);
		const eight = {
			kind: "hold",
			type: Eight.name,
			version: Eight.version,
			fingerprint: Eight.fingerprint,
			params: jsonPart({}),
			address: SERVER_ADDRESS,
		} as const;
		for (const hold of [1, 2]) {
			peer.send({ ...eight, hold });
			await peer.next("bound");
		}
		let reads = 0;
		let counting = false;
		const follow = Hold.prototype.follow;
		Hold.prototype.follow = function (this: Hold, members: readonly number[], n: number) {
			const watched =
				n === 1
					? new Proxy(members, {
							get(target, key, receiver) {
								if (counting && typeof key === "string" && /^\d+$/.test(key)) {
									reads++;
								}
								return Reflect.get(target, key, receiver);
							},
						})
					: members;
			counting = n === 2;
			try {
				return follow.call(this, watched, n);
			} finally {
				counting = false;
			}
		};
		try {
			peer.send({ ...eight, hold: 3, rebind: true });
			peer.send({ kind: "follow", hold: 3, members: [0, 1, 2, 3, 4, 5, 6], n: 1 });
			peer.send({ kind: "follow", hold: 3, members: [0, 1, 2, 3, 4, 5, 6, 7], n: 2 });
			await transported();
			expect(peer.closed).toBe(false);
			expect(reads).toBe(0);
		} finally {
			Hold.prototype.follow = follow;
		}
		await server.close(context);
	});
});

function countingInspections(): { count(): number; restore(): void } {
	let inspected = 0;
	const prototype = Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const originals = new Map<string, (...args: unknown[]) => unknown>();
	for (const name of ["find", "findIndex", "some", "every", "filter"]) {
		const original = must(prototype[name], name);
		originals.set(name, original);
		prototype[name] = function (this: unknown[], callback: unknown, thisArg: unknown) {
			const counted = (...args: unknown[]) => {
				inspected++;
				return (callback as (...args: unknown[]) => unknown).apply(thisArg, args);
			};
			return original.call(this, counted);
		};
	}
	for (const name of ["includes", "indexOf"]) {
		const original = must(prototype[name], name);
		originals.set(name, original);
		prototype[name] = function (this: unknown[], ...args: unknown[]) {
			const found = original.apply(this, args) as number | boolean;
			inspected += typeof found === "number" && found >= 0 ? found + 1 : this.length;
			return found;
		};
	}
	return {
		count: () => inspected,
		restore: () => {
			for (const [name, original] of originals) {
				prototype[name] = original;
			}
		},
	};
}
