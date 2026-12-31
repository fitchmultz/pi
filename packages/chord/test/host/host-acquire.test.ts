// Object and registry acquisition, cancellation, and get deadlines.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withCancel } from "../../src/context/index.ts";
import { int, local, method, str } from "../../src/contracts/index.ts";
import { broken } from "../../src/data/index.ts";
import { createHost, defineFacet, type FacetHost } from "../../src/host/index.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { constant } from "../../src/state/index.ts";
import { deferred, fakeTimers, flushed, loaded, metered, Notes, rejection, type TestPrincipal } from "../support.ts";
import { Info, noErrors, Page, Svc, serveGated } from "./fixtures/host.ts";

describe("get", () => {
	it("waits for a contract mismatch until its readyTimeout, then rejects with the cause", async () => {
		const { host } = await loaded((h) => h.serve(Info, () => ({ title: constant("t") })));
		const quick = { readyTimeout: 5 };
		const InfoV2 = local("app.info", { version: 2, params: {}, members: { title: str() } });
		const Changed = local("app.info", { version: 1, params: {}, members: { title: int() } });
		expect(await rejection(host.get(InfoV2, {}, context, quick))).toMatchObject({ code: "contract_mismatch" });
		expect(await rejection(host.get(Changed, {}, context, quick))).toMatchObject({ code: "contract_mismatch" });
		const Same = local("app.info", { version: 1, params: {}, members: { title: str() } });
		expect((await host.get(Same, {}, context)).title.value).toBe("t");
	});
});

describe("deadlines of gets", () => {
	fakeTimers();

	it("reject with unavailable while no attempt has failed (the last failure: see attempt.test.ts)", async () => {
		const gate = deferred();
		const { host } = await loaded((h) => serveGated(h, gate.promise, []));
		const waiting = rejection(host.get(Svc, { id: 1 }, context, { readyTimeout: 500 }));
		await vi.advanceTimersByTimeAsync(500);
		expect(await waiting).toEqual({ code: "unavailable", message: "app.svc(1): did not become live within 500 ms" });
	});

	it("are per getter: the first to pass releases only its own reference, the attempt goes on for the other", async () => {
		const gate = deferred();
		const closes: string[] = [];
		const { host } = await loaded((h) => serveGated(h, gate.promise, closes), { readyTimeout: 10_000 });
		const early = rejection(host.get(Svc, { id: 1 }, context, { readyTimeout: 100 }));
		const late = host.get(Svc, { id: 1 }, context, { readyTimeout: 1000 });
		await vi.advanceTimersByTimeAsync(100);
		expect(await early).toMatchObject({ code: "unavailable" });
		gate.resolve();
		expect((await late).n.value).toBe(1);
		expect(closes).toEqual([]);
	});
});

describe("getters", () => {
	it("one cancelled while another waits for the same object: the other gets it, the object lives", async () => {
		const { context: cancellable, cancel } = withCancel(context);
		let activations = 0;
		const factory = () => {
			activations++;
			cancel(new Error("cancelled"));
			return { id: constant(1) };
		};
		const { host } = await loaded((h) => h.serve(Page, factory));
		const [cancelled, kept] = await Promise.allSettled([
			host.get(Page, { id: 1 }, cancellable),
			host.get(Page, { id: 1 }, context),
		]);
		expect(cancelled).toMatchObject({ status: "rejected", reason: new Error("cancelled") });
		expect(kept.status === "fulfilled" && kept.value.id.value).toBe(1);
		await host.get(Page, { id: 1 }, context);
		expect(activations).toBe(1);
	});
});

describe("acquiring: hold and get", () => {
	fakeTimers();

	/** Serves `Svc`, whose open throws `offline` (broken when `failing.broken`) while `failing.left` is above 0. */
	function serveFlaky(h: FacetHost, failing: { left: number; broken: boolean }): void {
		h.serve(Svc, ({ id }, self) => {
			self.open(
				async () => {
					if (failing.left-- <= 0) {
						return;
					}
					throw failing.broken ? broken(new Error("offline")) : new Error("offline");
				},
				() => {},
			);
			return { n: constant(id) };
		});
	}

	const offline = { code: "unavailable", message: "app.svc(1): offline" };

	it("through transient failures: hold is failed with retryAt, then loading; get waits, then rejects with the last cause", async () => {
		const { host } = await loaded((h) => serveFlaky(h, { left: 5, broken: false }));
		const held = host.hold(Svc, { id: 1 }, context);
		const got = rejection(host.get(Svc, { id: 1 }, context, { readyTimeout: 1_500 }));
		await flushed();
		expect(held.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "transient", error: offline },
			retryAt: 1_000,
		});
		await vi.advanceTimersByTimeAsync(1_000);
		await flushed();
		expect(held.state.value).toMatchObject({ kind: "failed", retryAt: 3_000 });
		await vi.advanceTimersByTimeAsync(500);
		expect(await got).toEqual(offline);
		// The getter released only its own reference: the hold follows the object's retries.
		await vi.advanceTimersByTimeAsync(1_500);
		expect(held.state.value).toMatchObject({ kind: "failed", retryAt: 7_000 });
	});

	it("a broken failure: hold is failed without retryAt; get releases its reference and rejects at once", async () => {
		const { host } = await loaded((h) => serveFlaky(h, { left: 1, broken: true }));
		const held = host.hold(Svc, { id: 1 }, context);
		expect(await rejection(host.get(Svc, { id: 1 }, context))).toEqual(offline);
		expect(held.state.value).toMatchObject({ kind: "failed", cause: { kind: "broken" }, retryAt: undefined });
	});

	it("a cancelled context: no effect on a hold; a get releases its reference and rejects", async () => {
		const gate = deferred();
		const closes: string[] = [];
		const { host } = await loaded((h) => serveGated(h, gate.promise, closes));
		const { context: cancellable, cancel } = withCancel(context);
		const held = host.hold(Svc, { id: 1 }, cancellable);
		const got = host.get(Svc, { id: 2 }, cancellable);
		cancel(new Error("user cancelled"));
		await expect(got).rejects.toThrow("user cancelled");
		gate.resolve();
		await flushed();
		expect(held.state.value).toEqual({ kind: "live" });
		// The getter's object ended with its only reference: its late value was closed.
		expect(closes).toEqual(["svc 2 end"]);
	});

	it("host.close: queued calls reject released, references go released, their watches end (race 10)", async () => {
		const gate = deferred();
		const { host } = await loaded((h) => serveGated(h, gate.promise, []));
		const here = host.hold(Svc, { id: 1 }, context);
		const remoteHost = createHost<TestPrincipal>(noErrors);
		await remoteHost.load([], context);
		const remote = remoteHost.hold(Notes, { session: "S1" }, context);
		const call = remote.wait(context);
		const watches = [await here.state.watch(context), await remote.state.watch(context)];
		await Promise.all([host.close(context), remoteHost.close(context)]);
		expect(await rejection(call)).toEqual({ code: "released", reason: "closed", message: "the host is closed" });
		expect([here.state.value, remote.state.value]).toMatchObject([{ kind: "ended" }, { kind: "ended" }]);
		expect(await Promise.all(watches.map(({ closed }) => closed))).toEqual([{ kind: "ended" }, { kind: "ended" }]);
	});
});

describe("host.registry and the host's close (fix round 1)", () => {
	const Absent = defineRegistry<number, number>("app.absent", { version: 1 });

	it("ends a waiting host.registry at the close with released/closed, its deadline timer with it (Sol 5, Astra 5)", async () => {
		const host = createHost(noErrors);
		await host.load([], context);
		const waiting = rejection(host.registry(Absent, context, { readyTimeout: 60_000 }));
		await flushed();
		await host.close(context);
		expect(await waiting).toMatchObject({ code: "released", reason: "closed" });
	});
});

describe("host.usableRegistry: the synchronous read (ERNDL-1744)", () => {
	const Sum = defineRegistry<number, number>("app.sum", { version: 1 });
	const SumV2 = defineRegistry<number, number>("app.sum", { version: 2 });
	const Absent = defineRegistry<number, number>("app.absent", { version: 1 });
	/** A host-lifetime contributor of `Sum` whose contribution `set` changes. */
	const Term = local("app.term", { version: 1, params: {}, members: { set: method(int()) } });
	/** `Sum`'s provider: the sum of its table; a negative entry makes `compose` throw. */
	const summing = defineFacet((h) => {
		h.serve(Sum, {
			compose: (table) => {
				if (table.some(({ value }) => value < 0)) {
					throw new Error("negative");
				}
				return table.reduce((sum, { value }) => sum + value, 0);
			},
		});
	});
	const term = (initial: number) =>
		defineFacet((h) =>
			h.serve(Term, (_params, self) => {
				const value = self.writable(initial);
				self.contribute(Sum, value);
				return {
					set: async (next) => {
						value.set(next);
						return null;
					},
				};
			}),
		);

	/**
	 * Expects the synchronous read of `R` and `host.registry` to agree now: the same value object when it is usable,
	 * else `undefined` and a rejection (its wait ends at a short deadline).
	 */
	async function agrees(host: ReturnType<typeof createHost>, R: typeof Sum): Promise<unknown> {
		const now = host.usableRegistry(R);
		const waited = host.registry(R, context, { readyTimeout: 20 });
		if (now === undefined) {
			await waited.then(
				() => {
					throw new Error("an unusable registry resolved");
				},
				() => undefined,
			);
			return undefined;
		}
		expect(await waited).toBe(now);
		return now.value;
	}

	it("answers nothing before the publication, also before load and inside a setup", async () => {
		const host = createHost(noErrors);
		expect(host.usableRegistry(Sum)).toBeUndefined();
		await expect(host.registry(Sum, context)).rejects.toMatchObject({ code: "not_ready" });
		const inSetup: unknown[] = [];
		await host.load(
			[
				{ name: "@app/sum", facet: summing },
				{
					name: "@app/probe",
					facet: defineFacet(() => {
						inSetup.push(host.usableRegistry(Sum));
					}),
				},
			],
			context,
		);
		expect(inSetup).toEqual([undefined]);
		expect(host.usableRegistry(Sum)?.value).toBe(0);
		await host.close(context);
	});

	it("agrees with host.registry: served, not served, a version not served, a first compose that threw", async () => {
		const host = createHost(noErrors);
		await host.load(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: term(2) },
			],
			context,
		);
		expect(await agrees(host, Sum)).toBe(2);
		expect(await agrees(host, Absent)).toBeUndefined();
		// A reader newer than the provider: `contract_mismatch`, no value.
		expect(await agrees(host, SumV2)).toBeUndefined();
		await host.close(context);
		// A facet's contribution is in the publication's first `compose`, which throws: no last good value.
		const constantTerm = (value: number) => defineFacet((_h, self) => self.contribute(Sum, value));
		const failing = createHost(noErrors);
		await failing.load(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: constantTerm(-1) },
			],
			context,
		);
		expect(await agrees(failing, Sum)).toBeUndefined();
		// It heals: the read answers the value at once.
		await failing.reload(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: constantTerm(5) },
			],
			context,
		);
		expect(await agrees(failing, Sum)).toBe(5);
		await failing.close(context);
	});

	it("keeps the last good value through a throwing compose, as host.registry does", async () => {
		const host = createHost(noErrors);
		await host.load(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: term(3) },
			],
			context,
		);
		expect(await agrees(host, Sum)).toBe(3);
		await (await host.get(Term, {}, context)).set(-1, context);
		expect(await agrees(host, Sum)).toBe(3);
		await host.close(context);
	});

	it("follows a reload: recomposed, removed (nothing), served again; nothing after close", async () => {
		const host = createHost(noErrors);
		await host.load(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: term(1) },
			],
			context,
		);
		const first = host.usableRegistry(Sum);
		expect(first?.value).toBe(1);
		await host.reload(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: term(4) },
			],
			context,
		);
		await flushed();
		// The same value object, at the new composition.
		expect(host.usableRegistry(Sum)).toBe(first);
		expect(await agrees(host, Sum)).toBe(4);
		await host.reload([{ name: "@app/term", facet: term(4) }], context);
		expect(await agrees(host, Sum)).toBeUndefined();
		await host.reload(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: term(4) },
			],
			context,
		);
		expect(await agrees(host, Sum)).toBe(4);
		// From the close's start, while its teardowns still run, as `host.registry` rejects then.
		const closing = host.close(context);
		expect(host.usableRegistry(Sum)).toBeUndefined();
		await closing;
		expect(host.usableRegistry(Sum)).toBeUndefined();
		await expect(host.registry(Sum, context)).rejects.toMatchObject({ code: "released", reason: "closed" });
	});

	it("composes nothing more for reads of an unchanged registry (cost)", async () => {
		const meter = await metered();
		const host = createHost({ ...noErrors, telemetry: meter.telemetry });
		await host.load(
			[
				{ name: "@app/sum", facet: summing },
				{ name: "@app/term", facet: term(1) },
			],
			context,
		);
		const value = host.usableRegistry(Sum);
		const composes = meter.counts()["chord.registry.composes"];
		for (let index = 0; index < 100; index++) {
			expect(host.usableRegistry(Sum)).toBe(value);
		}
		expect(meter.counts()["chord.registry.composes"]).toBe(composes);
		await host.close(context);
	});
});

describe("reload: registries' older readers (slice 7b §3)", () => {
	it("a reader of an older version follows the new provider's accepts[old].value; one it no longer serves waits", async () => {
		const NamesV1 = defineRegistry<string, string>("app.names", { version: 1 });
		const NamesV2 = defineRegistry<string, string[]>("app.names", { version: 2 });
		const provider = (map: ((names: string[]) => string) | undefined) =>
			defineFacet((h, self) => {
				h.serve(NamesV2, {
					compose: (table) => table.map(({ value }) => value),
					...(map === undefined ? {} : { accepts: { 1: { value: map } } }),
				});
				self.contribute(NamesV2, "a");
			});
		const host = createHost(noErrors);
		await host.load([{ name: "@app/names", facet: provider((names) => names.join(",")) }], context);
		const old = await host.registry(NamesV1, context);
		expect(old.value).toBe("a");
		await host.reload([{ name: "@app/names", facet: provider((names) => `${names.join("+")}!`) }], context);
		expect(old.value).toBe("a!");
		await host.reload([{ name: "@app/names", facet: provider(undefined) }], context);
		expect(() => old.value).toThrow("version 1 is not served here");
		await host.close(context);
	});
});
