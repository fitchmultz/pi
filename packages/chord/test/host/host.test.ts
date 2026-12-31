// Host startup, shutdown, store ownership, and telemetry at lifecycle boundaries.

import { InMemoryTelemetryContext, type SpanAttributes } from "@earendil-works/pi-telemetry";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withTelemetry } from "../../src/context/index.ts";
import { hostKind, int, local, method, remote, str } from "../../src/contracts/index.ts";
import { broken } from "../../src/data/index.ts";
import { createHost, defineFacet, type HostError, type Self } from "../../src/host/index.ts";
import type { ChordHost } from "../../src/host/internal.ts";
import { memoryLinkPair } from "../../src/link/index.ts";
import { jsonPart } from "../../src/link/internal.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { openNodeSqliteDatabase } from "../../src/sqlite/node.ts";
import { constant } from "../../src/state/index.ts";
import { sqliteBackend } from "../../src/store/backend.ts";
import type { StagedWrite } from "../../src/store/step.ts";
import { type ChordStore, openStore } from "../../src/store/store.ts";
import {
	assertGranted,
	deferred,
	failures,
	fakeTimers,
	faultyStore,
	flushed,
	linked,
	loaded,
	must,
	NOTES_EDITS,
	Notes,
	PlacedNotes,
	RawPeer,
	rejection,
	relayed,
	Server,
	Session,
	serveNotes,
	type TestPrincipal,
	testCodec,
	transported,
} from "../support.ts";
import { Core, Counter, Info, noErrors, Page, Svc, serveGated } from "./fixtures/host.ts";

describe("reference parameter validation", () => {
	fakeTimers();

	it("invalid params at once; a local type not served here: hold waits failed, get rejects at its readyTimeout", async () => {
		const host = createHost<TestPrincipal>({ address: Server(), ...noErrors, principal: { kind: "server" } });
		await host.load(
			[
				{
					name: "@test/app",
					facet: defineFacet<TestPrincipal>((h) => {
						serveNotes(h);
					}),
				},
			],
			context,
		);
		// Malformed params at the runtime boundary, despite the TypeScript contract.
		const invalidParams = { session: 1 };
		const params = { code: "invalid", reason: "params" };
		expect(() => Reflect.apply(host.hold.bind(host), undefined, [Notes, invalidParams, context])).toThrow("params");
		const invalid: unknown = Reflect.apply(host.get.bind(host), undefined, [Notes, invalidParams, context]);
		await expect(invalid).rejects.toMatchObject(params);
		const unserved = { code: "unavailable", message: "app.info is not served here" };
		expect(host.hold(Info, {}, context).state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: unserved },
			retryAt: undefined,
		});
		const got = rejection(host.get(Info, {}, context, { readyTimeout: 5 }));
		await vi.advanceTimersByTimeAsync(5);
		expect(await got).toEqual(unserved);
	});
});

describe("load", () => {
	it("runs every setup and activates the types with empty params before it resolves", async () => {
		const factories = { info: vi.fn(() => ({ title: constant("t") })), page: vi.fn() };
		const facet = defineFacet((host) => {
			host.serve(Info, factories.info);
			host.serve(Page, factories.page);
		});
		const host = createHost(noErrors);
		await host.load([{ name: "@app/info", facet }], context);
		expect(factories.info).toHaveBeenCalledTimes(1);
		expect(factories.page).not.toHaveBeenCalled();
		await host.close(context);
	});

	it("leaves out and reports duplicate plugin names and double serves (the later); refuses a second load", async () => {
		const empty = defineFacet(() => {});
		const info = defineFacet((host) => host.serve(Info, () => ({ title: constant("t") })));
		const loaded = async (facets: { readonly name: string; readonly facet: typeof empty }[]) => {
			const host = createHost(noErrors);
			const { failed } = await host.load(facets, context);
			await host.close(context);
			return failed.map(({ plugin, error }) => [plugin, (error as Error).message]);
		};
		const twice = [
			{ name: "a", facet: empty },
			{ name: "a", facet: empty },
		];
		expect(await loaded(twice)).toEqual([["a", 'plugin "a" is loaded twice']]);
		const throwing = defineFacet(() => {
			throw new Error("first failed");
		});
		// The first one's setup failing does not make the second one's name free (Sol).
		const failing = createHost(noErrors);
		const report = await failing.load(
			[
				{ name: "a", facet: throwing },
				{ name: "a", facet: info },
			],
			context,
		);
		expect(report.failed.map(({ plugin, error }) => [plugin, (error as Error).message])).toEqual([
			["a", 'plugin "a": first failed'],
			["a", 'plugin "a" is loaded twice'],
		]);
		expect(failing.hold(Info, {}, context).state.value).toMatchObject({ kind: "failed" });
		await failing.close(context);
		const served = [
			{ name: "a", facet: info },
			{ name: "b", facet: info },
		];
		expect(await loaded(served)).toEqual([["b", 'plugin "b": app.info is served twice (plugin "a")']]);
		const host = createHost(noErrors);
		await host.load([], context);
		await expect(host.load([], context)).rejects.toThrow("load runs once per host");
	});

	it("throws for an invalid plugin name before it changes anything; the host loads afterwards (decision (d))", async () => {
		const empty = defineFacet(() => {});
		const info = defineFacet((h) => h.serve(Info, () => ({ title: constant("t") })));
		const host = createHost(noErrors);
		await expect(
			host.load(
				[
					{ name: "@app/info", facet: info },
					{ name: "tui:core", facet: empty },
				],
				context,
			),
		).rejects.toThrow('"tui:core" is not a valid plugin name');
		// Nothing was staged or published: the same host loads the fixed set.
		expect(await host.load([{ name: "@app/info", facet: info }], context)).toEqual({ failed: [] });
		expect(() => host.reload([{ name: "Bad Name", facet: empty }], context)).toThrow(
			'"Bad Name" is not a valid plugin name',
		);
		// The reload changed nothing: the loaded plugin still serves.
		expect((await host.get(Info, {}, context)).title.value).toBe("t");
		await host.close(context);
	});

	it("is called first: get, hold, registry and a root's ctx.get throw not_ready before it (decision (a))", async () => {
		const Names = defineRegistry<string, readonly string[]>("app.names", { version: 1 });
		const host = createHost(noErrors);
		const fix = "the host has not loaded; call host.load first (a host with nothing to load calls load([]))";
		await expect(host.get(Info, {}, context)).rejects.toMatchObject({
			code: "not_ready",
			message: `app.info: ${fix}`,
		});
		expect(() => host.hold(Info, {}, context)).toThrow(`app.info: ${fix}`);
		await expect(host.registry(Names, context)).rejects.toMatchObject({
			code: "not_ready",
			message: `registry app.names: ${fix}`,
		});
		await expect(host.root((ctx) => ctx.get(Info, {}), context)).rejects.toMatchObject({ code: "not_ready" });
		// A client with nothing to load calls `load([])`: then its requests wait as any does.
		await host.load([], context);
		expect(host.hold(Info, {}, context).state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		await host.close(context);
	});
});

describe("the start barrier", () => {
	fakeTimers();

	it("resolves once every host-lifetime object had its first outcome; a failed one is reported and retried", async () => {
		let attempts = 0;
		const { host, errors } = await loaded((h) => {
			h.serve(Info, () => ({ title: constant("t") }));
			h.serve(Counter, (_, self) => {
				const attempt = ++attempts;
				self.open(
					async () => {
						if (attempt === 1) throw new Error("offline");
						return null;
					},
					() => {},
				);
				return { count: constant(attempt), bump: async () => null };
			});
		});
		expect(failures(errors)).toEqual(["app.counter: transient"]);
		const counter = host.get(Counter, {}, context);
		await vi.advanceTimersByTimeAsync(1000);
		expect((await counter).count.value).toBe(2);
	});

	it("is not held by a hanging open: its attempt is abandoned at readyTimeout", async () => {
		const host = createHost({ ...noErrors, readyTimeout: 100 });
		const facet = defineFacet((h) =>
			h.serve(Info, (_, self) => {
				self.open(
					() => new Promise(() => {}),
					() => {},
				);
				return { title: constant("t") };
			}),
		);
		let done = false;
		void host.load([{ name: "a", facet }], context).then(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(99);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
	});

	it("waits for a local blocker's first outcome: a host object parked on another one here (CodeMode → Harness)", async () => {
		const Harness = local("app.harness", { version: 1, params: {}, members: { n: int() } });
		const CodeMode = local("app.codemode", { version: 1, params: {}, members: { n: int() } });
		const opened = deferred();
		const host = createHost(noErrors);
		const facet = defineFacet((h) => {
			h.serve(Harness, (_, self) => {
				self.open(
					() => opened.promise,
					() => {},
				);
				return { n: constant(1) };
			});
			h.serve(CodeMode, (_, self) => ({ n: self.get(Harness, {}).n }));
		});
		let done = false;
		const loading = host.load([{ name: "@app/core", facet }], context).then(() => {
			done = true;
		});
		await flushed();
		expect(done).toBe(false);
		opened.resolve();
		await loading;
		expect(host.hold(CodeMode, {}, context).state.value).toEqual({ kind: "live" });
	});

	it("ends its pass at a local blocker's own failure: the dependent parked failed { waiting } has its first outcome", async () => {
		const Harness = local("app.harness", { version: 1, params: {}, members: { n: int() } });
		const CodeMode = local("app.codemode", { version: 1, params: {}, members: { n: int() } });
		const { host, errors } = await loaded((h) => {
			h.serve(Harness, (_, self) => {
				self.open(
					async () => {
						throw new Error("offline");
					},
					() => {},
				);
				return { n: constant(1) };
			});
			h.serve(CodeMode, (_, self) => ({ n: self.get(Harness, {}).n }));
		});
		expect(failures(errors)).toEqual(["app.harness: transient"]);
		expect(host.hold(CodeMode, {}, context).state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { message: "waiting for app.harness: app.harness: offline" } },
		});
	});

	it("ends its pass at a remote blocker: a wait on another host is a first outcome", async () => {
		const CodeMode = local("app.codemode", { version: 1, params: {}, members: { n: int() } });
		const host = createHost<TestPrincipal>(noErrors);
		const [a, b] = memoryLinkPair();
		host.connect(a, { principal: { kind: "server" }, codec: testCodec() }, context);
		const parent = new RawPeer(b);
		const facet = defineFacet<TestPrincipal>((h) =>
			h.serve(CodeMode, (_, self) => ({ n: self.get(Notes, { session: "S1" }).count })),
		);
		await host.load([{ name: "@app/codemode", facet }], context);
		expect(await parent.next("hold")).toMatchObject({ type: Notes.name });
		expect(host.hold(CodeMode, {}, context).state.value).toEqual({ kind: "loading" });
	});

	it("is settled by host.close: an object of its cohort that ends before its first outcome settles it as ended", async () => {
		const host = createHost(noErrors);
		const facet = defineFacet((h) =>
			h.serve(Info, (_, self) => {
				self.open(
					() => new Promise(() => {}),
					() => {},
				);
				return { title: constant("t") };
			}),
		);
		let done = false;
		const loading = host.load([{ name: "a", facet }], context).then(() => {
			done = true;
		});
		await flushed();
		expect(done).toBe(false);
		await host.close(context);
		await loading;
		expect(done).toBe(true);
	});

	it.each(["pending", "missing"] as const)(
		"waits for a parked local blocker, with its %s dependency declared first",
		async (first) => {
			const Middle = local("app.middle", { version: 1, params: { id: int() }, members: { n: int() } });
			const Slow = local("app.slow", { version: 1, params: { id: int() }, members: { n: int() } });
			const Missing = local("app.missing", { version: 1, params: {}, members: { n: int() } });
			const gate = deferred();
			const host = createHost(noErrors);
			const facet = defineFacet((h) => {
				h.serve(Slow, (_, self) => {
					self.open(
						() => gate.promise,
						() => {},
					);
					return { n: constant(1) };
				});
				h.serve(Middle, ({ id }, self) => {
					if (first === "missing") self.get(Missing, {});
					const slow = self.get(Slow, { id });
					if (first === "pending") self.get(Missing, {});
					return { n: slow.n };
				});
				h.serve(Core, (_, self) => ({ n: self.get(Middle, { id: 1 }).n }));
			});
			let done = false;
			const loading = host.load([{ name: "@app/core", facet }], context).then(() => {
				done = true;
			});
			await flushed();
			expect(host.hold(Middle, { id: 1 }, context).state.value).toMatchObject({
				kind: "failed",
				cause: { kind: "waiting" },
			});
			expect(done).toBe(false);
			gate.resolve();
			await loading;
			await host.close(context);
		},
	);
});

describe("startup across hosts (dependency model §6)", () => {
	// Timers never advance: nothing here may wait for a deadline.
	fakeTimers();

	/** On the server, waiting for a worker's `Agent`. */
	const Bootstrap = local("app.bootstrap", { version: 1, params: {}, members: { n: int() } });
	/** On worker S1, waiting for the server's `Catalog`. */
	const Agent = remote("app.agent", {
		version: 1,
		params: { session: str() },
		hostAddress: ({ session }) => Session({ id: session }),
		state: { n: int() },
	});
	const Catalog = remote("app.catalog", {
		version: 1,
		params: {},
		hostAddress: () => Server(),
		state: { n: int() },
	});

	it("starts two hosts that would have deadlocked (Sol's probe): an acyclic graph needs no timeout", async () => {
		const { server, errors } = await relayed({
			server: (h) => {
				h.serve(Bootstrap, (_, self) => ({ n: self.get(Agent, { session: "S1" }).n }));
				h.serve(Catalog, () => ({ n: constant(7) }));
			},
			worker: (h) => {
				// The worker's own host object waits for the server's catalog during the worker's load.
				h.serve(Agent, (_params, _principal, self) => ({ n: self.get(Catalog, {}).n }));
			},
		});
		await transported();
		await transported();
		const bootstrap = server.hold(Bootstrap, {}, context);
		expect(bootstrap.state.value).toEqual({ kind: "live" });
		expect(bootstrap.n.value).toBe(7);
		expect([errors.server, errors.worker]).toEqual([[], []]);
	});

	it("places a hold arriving before the publication here, not over the parent", async () => {
		const worker = createHost<TestPrincipal>({
			address: Session({ id: "S1" }),
			principal: { kind: "worker", session: "S1" },
			...noErrors,
		});
		const [a, b] = memoryLinkPair();
		worker.connect(a, { principal: { kind: "server" }, codec: testCodec() }, context);
		const parent = new RawPeer(b);
		const [c, d] = memoryLinkPair();
		worker.accept(c, { principal: { kind: "owner" }, codec: testCodec() }, context);
		const child = new RawPeer(d);
		child.send({
			kind: "hold",
			hold: 0,
			type: PlacedNotes.name,
			version: PlacedNotes.version,
			fingerprint: PlacedNotes.fingerprint,
			params: jsonPart({ session: "S1" }),
			address: { kind: "session", params: { id: "S1" } },
		});
		await transported();
		await worker.load(
			[{ name: "@test/w", facet: defineFacet<TestPrincipal>((h) => serveNotes(h, PlacedNotes)) }],
			context,
		);
		expect((await child.next("bound")).holds[0]).toMatchObject({ hold: 0 });
		expect(parent.kinds()).toEqual(["hello"]);
	});

	it("wakes a parked chain over three hosts in order, its causes passed on (tab → worker → server)", async () => {
		const Chat = remote("app.chat", {
			version: 1,
			params: { session: str() },
			hostAddress: ({ session }) => Session({ id: session }),
			state: { n: int() },
		});
		const order: string[] = [];
		let catalogs = 0;
		const { tab } = await relayed({
			server: (h) =>
				h.serve(Catalog, (_params, _principal, self) => {
					const attempt = ++catalogs;
					self.open(
						async () => {
							if (attempt === 1) throw new Error("offline");
						},
						() => {},
					);
					self.onLive(async () => void order.push("catalog"));
					return { n: constant(attempt) };
				}),
			worker: (h) =>
				h.serve(Chat, (_params, _principal, self) => {
					const catalog = self.get(Catalog, {});
					self.onLive(async () => void order.push("chat"));
					return { n: catalog.n };
				}),
		});
		const view = tab.hold(Chat, { session: "S1" }, context);
		for (let round = 0; round < 5; round++) await transported();
		expect(view.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { message: "waiting for app.catalog: app.catalog: offline" } },
			retryAt: undefined,
		});
		// The catalog's own backoff (1 s) is the only timer: it retries, and the chain goes on in order.
		await vi.advanceTimersByTimeAsync(1_000);
		for (let round = 0; round < 5; round++) await transported();
		expect(view.state.value).toEqual({ kind: "live" });
		expect(order).toEqual(["catalog", "chat"]);
		expect(view.n.value).toBe(2);
	});
});

describe('a load whose setup throws (decision "Per plugin at startup and reload")', () => {
	it("leaves that plugin out and reports it; the others publish, the host and its links stay open", async () => {
		const host = createHost<TestPrincipal>({ principal: { kind: "server" }, onError: () => {} });
		const [a, b] = memoryLinkPair();
		const [c, d] = memoryLinkPair();
		host.accept(a, { principal: { kind: "owner" }, codec: testCodec() }, context);
		host.connect(c, { principal: { kind: "server" }, codec: testCodec() }, context);
		const child = new RawPeer(b);
		const parent = new RawPeer(d);
		const broken = defineFacet<TestPrincipal>(() => {
			throw new Error("setup threw");
		});
		const report = await host.load(
			[
				{ name: "@test/broken", facet: broken },
				{
					name: "@test/app",
					facet: defineFacet<TestPrincipal>((h) => h.serve(Info, () => ({ title: constant("t") }))),
				},
			],
			context,
		);
		expect(report.failed).toEqual([
			{ plugin: "@test/broken", error: expect.objectContaining({ message: 'plugin "@test/broken": setup threw' }) },
		]);
		await transported();
		expect([child.closed, parent.closed]).toEqual([false, false]);
		expect((await host.get(Info, {}, context)).title.value).toBe("t");
		await host.close(context);
	});
});

describe("close", () => {
	it("ends every object, the last to go live first, and rejects new calls", async () => {
		const Outer = local("app.outer", { version: 1, params: {}, members: { title: str() } });
		const { host } = await loaded((h) => {
			h.serve(Info, () => ({ title: constant("info") }));
			h.serve(Outer, (_, self) => ({ title: self.get(Info, {}).title }));
		});
		const ends: string[] = [];
		const outer = await host.get(Outer, {}, context);
		const info = await host.get(Info, {}, context);
		void (await outer.title.watch(context)).closed.then(() => ends.push("outer"));
		void (await info.title.watch(context)).closed.then(() => ends.push("info"));
		await host.close(context);
		expect(ends).toEqual(["outer", "info"]);
		expect(await rejection(host.get(Info, {}, context))).toEqual({
			code: "released",
			reason: "closed",
			message: "the host is closed",
		});
		// Its references keep their last state (their objects ended with the host).
		expect([info.title.value, outer.title.value]).toEqual(["info", "info"]);
		expect(info.state.value).toMatchObject({ kind: "ended", error: { message: "app.info: ended" } });
	});

	it("ends every object at once: calls fail released before any close ran", async () => {
		const closing = deferred();
		const { host } = await loaded((h) =>
			h.serve(Counter, (_, self) => {
				self.open(
					async () => null,
					() => closing.promise,
				);
				return { count: constant(1), bump: async () => null };
			}),
		);
		const counter = await host.get(Counter, {}, context);
		const closed = host.close(context);
		expect(await rejection(counter.bump(context))).toEqual({
			code: "released",
			reason: "ended",
			message: "app.counter: ended",
		});
		closing.resolve();
		await closed;
	});

	it("aborts a pending open and does not wait for it; its late value is closed with close", async () => {
		const gate = deferred();
		const closes: string[] = [];
		const { host } = await loaded((h) => serveGated(h, gate.promise, closes));
		const got = rejection(host.get(Svc, { id: 1 }, context));
		await flushed();
		await host.close(context);
		expect(await got).toEqual({ code: "released", reason: "ended", message: "app.svc(1): ended" });
		gate.resolve();
		await flushed();
		expect(closes).toEqual(["svc 1 close"]);
	});

	it("joins an ending running in the background", async () => {
		const closing = deferred();
		const { host } = await loaded((h) =>
			h.serve(Svc, ({ id }, self) => {
				self.open(
					async () => null,
					() => closing.promise,
				);
				return { n: constant(id) };
			}),
		);
		(await host.get(Svc, { id: 1 }, context)).release();
		let closed = false;
		const close = host.close(context).then(() => {
			closed = true;
		});
		await flushed();
		expect(closed).toBe(false);
		closing.resolve();
		await close;
	});

	it("closes object by object, a dependent before its dependencies", async () => {
		const View = local("app.view", { version: 1, params: { id: int() }, members: { n: int() } });
		const events: string[] = [];
		/** A native whose close records when it starts and, a turn later, when it ends. */
		const open = (self: Self, name: string): void => {
			self.open(
				async () => null,
				async () => {
					events.push(`${name} closing`);
					await flushed();
					events.push(`${name} closed`);
				},
			);
		};
		const { host } = await loaded((h) => {
			h.serve(Svc, ({ id }, self) => {
				open(self, `svc ${id}`);
				return { n: constant(id) };
			});
			h.serve(View, ({ id }, self) => {
				open(self, `view ${id}`);
				return { n: self.get(Svc, { id }).n };
			});
		});
		await host.get(View, { id: 1 }, context);
		await host.get(View, { id: 2 }, context);
		await host.close(context);
		expect(events).toEqual([
			"view 2 closing",
			"view 2 closed",
			"svc 2 closing",
			"svc 2 closed",
			"view 1 closing",
			"view 1 closed",
			"svc 1 closing",
			"svc 1 closed",
		]);
	});
});

describe("close, its order and its races", () => {
	it("returns one closing to every caller: a second close waits for the first", async () => {
		const closing = deferred();
		const { host } = await loaded((h) =>
			h.serve(Counter, (_, self) => {
				self.open(
					async () => null,
					() => closing.promise,
				);
				return { count: constant(1), bump: async () => null };
			}),
		);
		const first = host.close(context);
		let second = false;
		void host.close(context).then(() => {
			second = true;
		});
		await flushed();
		expect(second).toBe(false);
		closing.resolve();
		await first;
		await flushed();
		expect(second).toBe(true);
	});

	it("tears down what a failed dependent holds with close, and waits for it", async () => {
		const Pair = local("app.pair", { version: 1, params: { id: int() }, members: { n: int() } });
		const closing = deferred();
		const closes: string[] = [];
		const { host } = await loaded((h) => {
			h.serve(Svc, ({ id }, self) => {
				self.open(
					async () => null,
					async (_value, reason) => {
						closes.push(`svc ${reason.kind}`);
						await closing.promise;
					},
				);
				return { n: constant(id) };
			});
			h.serve(Core, (_, self) => {
				self.open(
					async () => {
						throw new Error("offline");
					},
					() => {},
				);
				return { n: constant(0) };
			});
			h.serve(Pair, ({ id }, self) => ({
				n: self.derive([self.get(Svc, { id }).n, self.get(Core, {}).n], ([n]) => n),
			}));
		});
		// The pair fails on the core (R18) and keeps its references: svc(1), live before the pair, held by it alone.
		const svc = await host.get(Svc, { id: 1 }, context);
		void host.get(Pair, { id: 1 }, context).catch(() => {});
		await flushed();
		svc.release();
		let closed = false;
		const close = host.close(context).then(() => {
			closed = true;
		});
		await flushed();
		expect([closes, closed]).toEqual([["svc close"], false]);
		closing.resolve();
		await close;
	});

	it("goes on when onError throws: failures are still classified, teardowns still finish", async () => {
		const host = createHost({
			onError: () => {
				throw new Error("onError threw");
			},
		});
		const facet = defineFacet((h) =>
			h.serve(Svc, ({ id }, self) => {
				self.open(
					async () => {
						if (id === 2) throw broken(new Error("no config"));
						return null;
					},
					() => {
						throw new Error("close threw");
					},
				);
				return { n: constant(id) };
			}),
		);
		await host.load([{ name: "a", facet }], context);
		// The background end reports its throwing close; the next instance waits for that teardown.
		(await host.get(Svc, { id: 1 }, context)).release();
		expect((await host.get(Svc, { id: 1 }, context)).n.value).toBe(1);
		expect(await rejection(host.get(Svc, { id: 2 }, context))).toEqual({
			code: "unavailable",
			message: "app.svc(2): no config",
		});
	});

	describe("with a backoff window running", () => {
		fakeTimers();

		it("ends an object waiting for its window and clears every timer", async () => {
			const { host } = await loaded((h) =>
				h.serve(Svc, (_, self) => {
					self.open(
						async () => {
							throw new Error("offline");
						},
						() => {},
					);
					return { n: constant(0) };
				}),
			);
			const first = rejection(host.get(Svc, { id: 1 }, context, { readyTimeout: 100 }));
			await vi.advanceTimersByTimeAsync(100);
			await first;
			const waiting = rejection(host.get(Svc, { id: 1 }, context));
			await flushed();
			await host.close(context);
			expect(await waiting).toEqual({ code: "released", reason: "ended", message: "app.svc(1): ended" });
			expect(vi.getTimerCount()).toBe(0);
		});
	});
});

describe("the host's store", () => {
	/** A store on `:memory:`, as Chord's layers see it. */
	async function memoryStore(): Promise<ChordStore> {
		return await openStore(sqliteBackend(await openNodeSqliteDatabase(":memory:")), context);
	}

	it("belongs to one open host at a time (rule 7)", async () => {
		const store = await memoryStore();
		const first = createHost({ store, onError: () => {} });
		expect(() => createHost({ store, onError: () => {} })).toThrow("store: already attached to an open host");
		await first.close(context);
		await createHost({ store, onError: () => {} }).close(context);
		await store.close(context);
	});

	it("reports storage_failed once and closes the host; the app still closes the store", async () => {
		const { store, fail } = await faultyStore();
		const errors: HostError[] = [];
		const host = createHost({ store, onError: (error) => errors.push(error) });
		await host.load([], context);
		const write: StagedWrite = { order: "write", apply: async () => [] };
		const fence = { admit: () => true, adopt: () => {} };
		// A failed `COMMIT`: an unknown outcome (D4).
		fail("COMMIT");
		await expect(store.commit([write], fence, context)).rejects.toMatchObject({ reason: "storage_failed" });
		await expect(store.commit([write], fence, context)).rejects.toMatchObject({ reason: "storage_failed" });
		// The host closed itself; the app's own close returns that closing.
		expect((host as ChordHost).closing).toBe(true);
		await host.close(context);
		expect(errors.map(({ kind }) => kind)).toEqual(["storage_failed"]);
		await store.close(context);
	});
});

describe("who a span was for (principalAttributes)", () => {
	const Echo = local("app.echo", { version: 1, params: {}, members: { echo: method(str(), str()) } });

	/** A host acting as `{ kind: "user", id: "u1", name: "Ada" }` serving `Echo`, recording to `telemetry`. */
	async function host(
		telemetry: InMemoryTelemetryContext,
		principalAttributes?: (p: { kind: string }) => Readonly<SpanAttributes>,
	) {
		const made = createHost({
			principal: { kind: "user", id: "u1", name: "Ada" },
			telemetry,
			...(principalAttributes === undefined ? {} : { principalAttributes }),
			onError: () => {},
		});
		await made.load(
			[{ name: "@test/echo", facet: defineFacet((h) => h.serve(Echo, () => ({ echo: async (text) => text }))) }],
			context,
		);
		const echo = await made.get(Echo, {}, context);
		await telemetry.startSpan({ name: "work" }, (span) => echo.echo("hi", withTelemetry(span, context)));
		return must(telemetry.getSpans().find(({ name }) => name === "chord.method")).attributes;
	}

	it("records a method's principal key as `chord.principal` by default", async () => {
		expect(await host(new InMemoryTelemetryContext())).toMatchObject({
			"chord.principal": '{"id":"u1","kind":"user","name":"Ada"}',
		});
	});

	it("records the hook's attributes in its place, called once per recorded span", async () => {
		const hook = vi.fn((principal: { kind: string }) => ({ "chord.principal": principal.kind, "user.name": "Ada" }));
		const attributes = await host(new InMemoryTelemetryContext(), hook);
		expect(attributes).toMatchObject({ "chord.principal": "user", "user.name": "Ada" });
		expect(hook).toHaveBeenCalledTimes(1);
	});

	it("records nothing of the principal when the hook returns {}", async () => {
		const attributes = await host(new InMemoryTelemetryContext(), () => ({}));
		expect(Object.keys(attributes).filter((key) => key === "chord.principal" || key === "user.name")).toEqual([]);
		expect(attributes).toMatchObject({ "principal.kind": "user" });
	});

	it("never calls the hook when nothing records (the NOOP adapter)", async () => {
		const hook = vi.fn(() => ({ "chord.principal": "x" }));
		const silent = createHost({ principal: { kind: "user" }, principalAttributes: hook, onError: () => {} });
		await silent.load(
			[{ name: "@test/echo", facet: defineFacet((h) => h.serve(Echo, () => ({ echo: async (text) => text }))) }],
			context,
		);
		await (await silent.get(Echo, {}, context)).echo("hi", context);
		expect(hook).not.toHaveBeenCalled();
	});

	it("records a call span's principal: whom its reference acts for", async () => {
		const Greeter = remote("app.greeter", {
			version: 1,
			params: {},
			hostAddress: () => hostKind("server")(),
			methods: { greet: method(str(), str()) },
		});
		const server = createHost<{ kind: string; id?: string }>({
			address: hostKind("server")(),
			principal: { kind: "server" },
			onError: () => {},
		});
		await server.load(
			[
				{
					name: "@test/greeter",
					facet: defineFacet((h) => h.serve(Greeter, () => ({ greet: async (name) => `hi ${name}` }))),
				},
			],
			context,
		);
		const telemetry = new InMemoryTelemetryContext();
		const client = createHost<{ kind: string; id?: string }>({
			principal: { kind: "user", id: "u1" },
			telemetry,
			principalAttributes: (principal) => ({ "chord.principal": `${principal.kind}:${principal.id}` }),
			onError: () => {},
		});
		await client.load([], context);
		const [a, b] = memoryLinkPair();
		server.accept(a, { principal: { kind: "user", id: "u1" } }, context);
		client.connect(b, { principal: { kind: "server" } }, context);
		const greeter = await client.get(Greeter, {}, context);
		await telemetry.startSpan({ name: "click" }, (span) => greeter.greet("Ada", withTelemetry(span, context)));
		const call = must(telemetry.getSpans().find(({ name }) => name === "chord.call"));
		expect(call.attributes).toMatchObject({ "chord.principal": "user:u1" });
	});
});

describe("the host's spans (slice 9)", () => {
	it("traces load under its caller's span: plugins given and left out; host-lifetime activations link to it", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const host = createHost({ telemetry, onError: () => {} });
		const ok = defineFacet((h) => h.serve(Info, () => ({ title: constant("t") })));
		const failing = defineFacet(() => {
			throw new Error("setup");
		});
		await telemetry.startSpan({ name: "start" }, (span) =>
			host.load(
				[
					{ name: "@test/ok", facet: ok },
					{ name: "@test/failing", facet: failing },
				],
				withTelemetry(span, context),
			),
		);
		const spans = telemetry.getSpans();
		const load = must(spans.find(({ name }) => name === "chord.load"));
		expect(load.parentId).toBe(must(spans.find(({ name }) => name === "start")).id);
		expect(load.attributes).toEqual({ "chord.host": "client", plugins: 2, failed: 1 });
		const activation = must(spans.find(({ name }) => name === "chord.activate"));
		expect(activation.links.map(({ context: carrier }) => carrier)).toEqual([load.context]);
	});

	it("traces a reload with one event per object's fate", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const host = createHost({ telemetry, onError: () => {} });
		const facet = (title: string) => defineFacet((h) => h.serve(Info, () => ({ title: constant(title) })));
		await host.load([{ name: "@test/app", facet: facet("a") }], context);
		await telemetry.startSpan({ name: "apply" }, (span) =>
			host.reload([{ name: "@test/app", facet: facet("b") }], withTelemetry(span, context)),
		);
		const reload = must(telemetry.getSpans().find(({ name }) => name === "chord.reload"));
		expect(reload.attributes).toEqual({
			"chord.host": "client",
			plugins: 1,
			added: 0,
			changed: 1,
			removed: 0,
			failed: 0,
			fates: 1,
		});
		expect(reload.events).toEqual([
			{ name: "chord.reload.fate", attributes: { object: "app.info", fate: "restarted" } },
		]);
	});

	it("counts the cost counters of its links' and roots' work on its adapter, under contexts without a span (review L6)", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const { server, client } = await linked((h) => void serveNotes(h), { telemetry });
		const notes = await client.get(Notes, { session: "S1" }, context);
		assertGranted(notes, NOTES_EDITS);
		await notes.add({ text: "a" }, context);
		await server.root(async (ctx) => (await ctx.get(Notes, { session: "S1" })).release(), context);
		const counted = new Set(telemetry.getMetrics().map(({ name }) => name));
		expect(counted).toContain("chord.link.checks");
		expect(counted).toContain("chord.data.validations");
		expect(counted).toContain("chord.link.encodes");
	});

	it("records a revocation's count after it under the caller's span", async () => {
		const telemetry = new InMemoryTelemetryContext();
		const host = createHost<TestPrincipal, string>({
			address: Server(),
			principal: { kind: "server" },
			telemetry,
			revokedBy: (principal) => (principal.kind === "guest" ? [principal.session] : []),
			onError: () => {},
		});
		await host.load([], context);
		const [a] = memoryLinkPair();
		host.accept(a, { principal: { kind: "guest", session: "S1" } }, context);
		await telemetry.startSpan({ name: "admin" }, (span) => host.revoke("S1", withTelemetry(span, context)));
		const revoke = must(telemetry.getSpans().find(({ name }) => name === "chord.revoke"));
		expect(revoke.attributes).toEqual({ "chord.host": "server", count: 1 });
		host.revoke("S1", context);
		expect(telemetry.getSpans().filter(({ name }) => name === "chord.revoke")).toHaveLength(1);
	});
});
