// Reload publication and rollout, including fault containment of its fates and steps.

import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal, withCancel } from "../../src/context/index.ts";
import { evolve, int, local, obj, remote, str } from "../../src/contracts/index.ts";
import { ChordHost } from "../../src/host/host.ts";
import { createHost, defineFacet, type FacetHost, type HostError, type Reference } from "../../src/host/index.ts";
import { ChordObject } from "../../src/host/object.ts";
import { Binding } from "../../src/host/reference.ts";
import { UnboundClock } from "../../src/host/unbound-clock.ts";
import { crossedReport, uncrossedReport } from "../../src/node/workers/index.ts";
import { defineRegistry } from "../../src/registries/index.ts";
import { RegistryRecord } from "../../src/registries/record.ts";
import { Hold } from "../../src/remote/hold.ts";
import { constant } from "../../src/state/index.ts";
import {
	flushed,
	linked,
	must,
	PlacedNotes,
	rejection,
	relayed,
	Server,
	Session,
	serveNotes,
	statesOf,
	type TestPrincipal,
	transported,
} from "../support.ts";
import { Core, Counter, hostImplementation, Info, infoFacet, noErrors, Page } from "./fixtures/host.ts";

describe("reload: the API (slice 7b §1)", () => {
	it("throws before load resolved and rejects released/closed after close", async () => {
		const host = createHost(noErrors);
		expect(() => host.reload([], context)).toThrow("reload runs after load");
		await host.load([], context);
		await host.close(context);
		expect(await rejection(host.reload([], context))).toMatchObject({ code: "released", reason: "closed" });
	});

	it("reports plugins added, changed and removed; the same facet object is unchanged and untouched", async () => {
		const core = infoFacet("core");
		const host = createHost(noErrors);
		const kept = defineFacet((h) => h.serve(Counter, () => ({ count: constant(1), bump: async () => null })));
		await host.load(
			[
				{ name: "@app/core", facet: kept },
				{ name: "@app/info", facet: core },
			],
			context,
		);
		const counter = await host.get(Counter, {}, context);
		const report = await host.reload(
			[
				{ name: "@app/core", facet: kept },
				{ name: "@app/page", facet: defineFacet((h) => h.serve(Page, ({ id }) => ({ id: constant(id) }))) },
			],
			context,
		);
		expect(report.plugins).toEqual({ added: ["@app/page"], changed: [], removed: ["@app/info"] });
		expect(report.objects).toEqual([{ object: "app.info", kind: "ended" }]);
		// Untouched: the same reference stays live on the same object.
		expect(counter.state.value).toEqual({ kind: "live" });
		expect((await host.get(Page, { id: 3 }, context)).id.value).toBe(3);
		await host.close(context);
	});

	it("runs reloads one after another", async () => {
		const host = createHost(noErrors);
		await host.load([{ name: "@app/info", facet: infoFacet("a") }], context);
		const order: string[] = [];
		const first = host.reload([{ name: "@app/info", facet: infoFacet("b") }], context).then(() => order.push("b"));
		const second = host.reload([{ name: "@app/info", facet: infoFacet("c") }], context).then(() => order.push("c"));
		await Promise.all([first, second]);
		expect(order).toEqual(["b", "c"]);
		expect((await host.get(Info, {}, context)).title.value).toBe("c");
		await host.close(context);
	});

	it("an abort before the commit rejects aborted and changes nothing", async () => {
		const host = createHost(noErrors);
		await host.load([{ name: "@app/info", facet: infoFacet("a") }], context);
		const { context: aborted, cancel } = withCancel(context);
		cancel(new Error("stop"));
		expect(await rejection(host.reload([{ name: "@app/info", facet: infoFacet("b") }], aborted))).toMatchObject({
			code: "aborted",
		});
		expect((await host.get(Info, {}, context)).title.value).toBe("a");
		await host.close(context);
	});

	it("an abort after the commit rejects aborted naming what the commit applied, which stands", async () => {
		const host = createHost(noErrors);
		await host.load(
			[
				{ name: "@app/info", facet: infoFacet("a") },
				{ name: "@app/gone", facet: defineFacet(() => {}) },
			],
			context,
		);
		const info = await host.get(Info, {}, context);
		const { context: aborting, cancel } = withCancel(context);
		// The abort lands right after the commit (its publication batch), while the reload waits for its report.
		const { batch } = hostImplementation(host);
		const commit = batch.commit.bind(batch);
		const hook = vi.spyOn(batch, "commit").mockImplementation((adopt, ctx) => {
			commit(adopt, ctx);
			if (ctx === aborting) {
				cancel(new Error("stop"));
			}
		});
		const reloading = host.reload(
			[
				{ name: "@app/info", facet: infoFacet("b") },
				{ name: "@app/new", facet: defineFacet(() => {}) },
			],
			aborting,
		);
		const error = await rejection(reloading);
		hook.mockRestore();
		expect(error).toMatchObject({
			code: "aborted",
			details: { committed: { added: ["@app/new"], changed: ["@app/info"], removed: ["@app/gone"], failed: [] } },
		});
		await flushed();
		expect(info.title.value).toBe("b");
		await host.close(context);
	});

	it("reports a setup's or a factory's throw as failed, naming the plugin, which stays on its old code", async () => {
		const host = createHost(noErrors);
		await host.load([{ name: "@app/info", facet: infoFacet("a") }], context);
		const info = await host.get(Info, {}, context);
		const throwing = defineFacet(() => {
			throw new Error("setup threw");
		});
		const failedOf = async (facets: { readonly name: string; readonly facet: typeof throwing }[]) => {
			const report = await host.reload(facets, context);
			return report.failed.map(({ plugin, error }) => [plugin, error instanceof Error ? error.message : error]);
		};
		expect(await failedOf([{ name: "@app/info", facet: throwing }])).toEqual([
			["@app/info", 'plugin "@app/info": setup threw'],
		]);
		const factoryThrows = defineFacet((h) =>
			h.serve(Info, () => {
				throw new Error("factory threw");
			}),
		);
		expect(await failedOf([{ name: "@app/info", facet: factoryThrows }])).toEqual([
			["@app/info", 'plugin "@app/info", app.info: factory threw'],
		]);
		// A type another plugin serves already fails the plugin with new code; an added one is left out.
		const twice = [
			{ name: "@app/info", facet: infoFacet("b") },
			{ name: "@app/other", facet: infoFacet("c") },
		];
		const report = await host.reload(twice, context);
		expect(report.plugins).toEqual({ added: [], changed: ["@app/info"], removed: [] });
		expect(
			report.failed.map(({ plugin, error }) => [plugin, error instanceof Error ? error.message : error]),
		).toEqual([["@app/other", 'plugin "@app/other": app.info is served twice (plugin "@app/info")']]);
		// Restarted: the new attempt goes live once the old one ended.
		await flushed();
		expect(info.title.value).toBe("b");
		expect(info.state.value).toEqual({ kind: "live" });
		await host.close(context);
	});
});

describe("reload: the commit (slice 7b §3)", () => {
	it("serves added types, drops removed ones and their presence lists, and wakes requests per name", async () => {
		const host = new ChordHost(noErrors);
		await host.load([{ name: "@app/info", facet: infoFacet("a") }], context);
		const page = host.hold(Page, { id: 1 }, context);
		const other = host.hold(Core, {}, context);
		await flushed();
		expect(page.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		const presence = host.references(Info);
		const otherStates = statesOf(await other.state.watch(context));
		await host.reload(
			[
				{ name: "@app/info", facet: infoFacet("a") },
				{ name: "@app/page", facet: defineFacet((h) => h.serve(Page, ({ id }) => ({ id: constant(id) }))) },
			],
			context,
		);
		await flushed();
		expect(page.state.value).toEqual({ kind: "live" });
		expect(page.id.value).toBe(1);
		// Not a name the reload serves: still waiting, not checked again.
		expect(other.state.value).toMatchObject({ kind: "failed", cause: { kind: "waiting" } });
		expect(otherStates).toEqual([]);
		await host.reload(
			[{ name: "@app/page", facet: defineFacet((h) => h.serve(Page, ({ id }) => ({ id: constant(id) }))) }],
			context,
		);
		expect(host.references(Info)).not.toBe(presence);
		await host.close(context);
	});

	it("replaces a reloaded registry's provider and its plugin's contributions; a removed provider's readers wait", async () => {
		const Names = defineRegistry<string, string>("app.names", { version: 1 });
		const provider = (separator: string) =>
			defineFacet((h, self) => {
				h.serve(Names, { compose: (table) => table.map(({ value }) => value).join(separator) });
				self.contribute(Names, "own");
			});
		const contributor = (name: string) => defineFacet((_h, self) => self.contribute(Names, name));
		const host = createHost(noErrors);
		await host.load(
			[
				{ name: "@app/names", facet: provider(",") },
				{ name: "@app/x", facet: contributor("x") },
			],
			context,
		);
		const names = await host.registry(Names, context);
		expect(names.value).toBe("own,x");
		await host.reload(
			[
				{ name: "@app/names", facet: provider("+") },
				{ name: "@app/x", facet: contributor("y") },
			],
			context,
		);
		expect(names.value).toBe("own+y");
		await host.reload([{ name: "@app/x", facet: contributor("z") }], context);
		expect(() => names.value).toThrow("no plugin serves it here");
		await host.reload(
			[
				{ name: "@app/names", facet: provider(";") },
				{ name: "@app/x", facet: contributor("z") },
			],
			context,
		);
		expect(names.value).toBe("own;z");
		await host.close(context);
	});
});

/** A worker's title per session (v1: a string). */
const Title = remote("app.title", {
	version: 1,
	params: { session: str() },
	hostAddress: ({ session }) => Session({ id: session }),
	state: { title: str() },
});

/** `Title` v2: an object; v1 consumers map back through `accepts`. */
const TitleV2 = evolve(Title, (e) => e.state("title", obj({ text: str() })));

describe("reload across hosts, in the app's order (slice 7b §11)", () => {
	it("server, then worker, then tab: an old tab is mapped, then waits for its version, then reloads its own code", async () => {
		const serveV1 = (h: FacetHost<TestPrincipal>) => h.serve(Title, () => ({ title: constant("one") }));
		const serveV2 = (text: string, accept: boolean) => (h: FacetHost<TestPrincipal>) =>
			h.serve(
				TitleV2,
				() => ({ title: constant({ text }) }),
				accept ? { accepts: { 1: { state: { title: (current) => current.text } } } } : {},
			);
		const workerSet = (setup: (h: FacetHost<TestPrincipal>) => void) => [
			{
				name: "@test/worker",
				facet: defineFacet<TestPrincipal>((h) => {
					serveNotes(h, PlacedNotes);
					setup(h);
				}),
			},
		];
		const { tab, server, workers } = await relayed({ worker: serveV1 });
		const old = tab.hold(Title, { session: "S1" }, context);
		await transported();
		expect(old.title.value).toBe("one");
		const worker = must(workers.get("session|S1"));
		// The server installs first: nothing of Title changes there.
		await server.reload([{ name: "@test/server", facet: defineFacet<TestPrincipal>(() => {}) }], context);
		// The worker installs v2 accepting v1: the old tab is mapped.
		await worker.reload(workerSet(serveV2("two", true)), context);
		await transported();
		expect(old.state.value).toEqual({ kind: "live" });
		expect(old.title.value).toBe("two");
		// A worker install without the adapter: the old tab waits for its version (a remote failure is its reads' error).
		await worker.reload(workerSet(serveV2("three", false)), context);
		await transported();
		expect(old.state.value).toMatchObject({
			kind: "failed",
			cause: { kind: "waiting", error: { code: "contract_mismatch" } },
		});
		// The tab reloads its own code: its new hold (v2) binds; the old one is released.
		const fresh = tab.hold(TitleV2, { session: "S1" }, context);
		old.release();
		await transported();
		expect(fresh.title.value).toEqual({ text: "three" });
		await server.close(context);
	});
});

describe("reload: an abort while staging (fix round 1)", () => {
	it("does not commit when the context is aborted by the synchronous setup", async () => {
		const T = local("astra.cancel", { version: 1, params: {}, members: { n: int() } });
		const host = createHost({ onError: () => {} });
		const original = defineFacet((h) => h.serve(T, () => ({ n: constant(1) })));
		await host.load([{ name: "@astra/cancel", facet: original }], context);
		const ref = await host.get(T, {}, context);
		const abort = new AbortController();
		const changed = defineFacet((h) => {
			abort.abort();
			h.serve(T, () => ({ n: constant(2) }));
		});
		await host
			.reload([{ name: "@astra/cancel", facet: changed }], withAbortSignal(abort.signal, context))
			.catch(() => {});
		await flushed();
		const actual = ref.n.value;
		ref.release();
		await host.close(context);
		expect(actual).toBe(1);
	});
});

/** Three objects of one plugin, each showing the code that built it: a fault injected into one fate leaves the others. */
const Trio = ["app.first", "app.second", "app.third"].map((name) =>
	local(name, { version: 1, params: {}, members: { code: str() } }),
);

/** A plugin serving the trio as code `code`. */
function trioFacet(code: string) {
	return defineFacet((h) => {
		for (const Type of Trio) {
			h.serve(Type, () => ({ code: constant(code) }));
		}
	});
}

/** A prototype method captured before it is replaced, invoked with the original receiver. */
function originalMethod<T, K extends keyof T>(prototype: T, key: K): T[K] {
	return prototype[key];
}

/** The `ChordObject` methods a test injects a fault into. */
type Faulty = "reload" | "startSuccessor" | "unbindSets";

/**
 * Makes `method` of `ChordObject` throw `message` for the object labelled `label` (a fault in Chord itself), the first
 * `times` times; the other objects run it as they are. Restore it with the returned spy.
 */
function injectFault(method: Faulty, label: string, message: string, times = Number.POSITIVE_INFINITY) {
	let left = times;
	const check = (object: ChordObject): void => {
		if (object.label === label && left > 0) {
			left -= 1;
			throw new Error(message);
		}
	};
	if (method === "reload") {
		const reload = originalMethod(ChordObject.prototype, method);
		return vi.spyOn(ChordObject.prototype, method).mockImplementation(function (this: ChordObject, served, requests) {
			check(this);
			return reload.call(this, served, requests);
		});
	}
	const run = originalMethod(ChordObject.prototype, method);
	return vi.spyOn(ChordObject.prototype, method).mockImplementation(function (this: ChordObject) {
		check(this);
		run.call(this);
	});
}

/**
 * Loads the trio at `v1`, holds each, and reloads it to `v2` while `method` of `ChordObject` throws for `app.second`:
 * the report, the host's errors and the references.
 */
async function reloadWithFault(method: "reload" | "startSuccessor") {
	const errors: HostError[] = [];
	const host = createHost({ onError: (error) => errors.push(error) });
	await host.load([{ name: "@app/trio", facet: trioFacet("v1") }], context);
	const refs = await Promise.all(Trio.map((Type) => host.get(Type, {}, context)));
	const fault = injectFault(method, "app.second", "a fault in Chord");
	try {
		const report = await host.reload([{ name: "@app/trio", facet: trioFacet("v2") }], context);
		return { host, errors, refs, report };
	} finally {
		fault.mockRestore();
	}
}

describe("reload: a fate's start is contained", () => {
	for (const method of ["reload", "startSuccessor"] as const) {
		it(`a throw in one fate's start (${method}) leaves every other fate's object live; that object's holders bind its next object`, async () => {
			const { host, errors, refs, report } = await reloadWithFault(method);
			expect(report.objects).toEqual([
				{ object: "app.first", kind: "restarted" },
				{ object: "app.second", kind: "ended" },
				{ object: "app.third", kind: "restarted" },
			]);
			expect(errors).toMatchObject([
				{
					kind: "object_failed",
					object: "app.second",
					failure: { kind: "broken", error: { message: "app.second: a fault in Chord" } },
				},
			]);
			await flushed();
			for (const ref of refs) {
				expect(ref.state.value).toEqual({ kind: "live" });
				expect(ref.code.value).toBe("v2");
			}
			await host.close(context);
		});
	}

	it("a throw in an end fate is reported, not run again: the other fates start", async () => {
		const Kept = local("app.kept", { version: 1, params: {}, members: { code: str() } });
		const Gone = local("app.gone", { version: 1, params: {}, members: { code: str() } });
		const plugin = (code: string) =>
			defineFacet((h) => {
				h.serve(Kept, () => ({ code: constant(code) }));
				if (code === "v1") {
					h.serve(Gone, () => ({ code: constant(code) }));
				}
			});
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load([{ name: "@app/x", facet: plugin("v1") }], context);
		const kept = await host.get(Kept, {}, context);
		// Every time: a removal run again would throw outside any containment.
		const fault = injectFault("unbindSets", "app.gone", "failed unbinding app.gone");
		try {
			const report = await host.reload([{ name: "@app/x", facet: plugin("v2") }], context);
			expect(report.objects).toEqual([
				{ object: "app.kept", kind: "restarted" },
				{ object: "app.gone", kind: "ended" },
			]);
			await flushed();
			expect(kept.code.value).toBe("v2");
			expect(errors.map(({ kind }) => kind)).toEqual(["object_failed"]);
		} finally {
			fault.mockRestore();
		}
		await host.close(context);
	});

	it("a throw telling a restart's holders still closes the old native once, before the new one opens", async () => {
		const Native = local("app.native", { version: 1, params: {}, members: { code: str() } });
		const trace: string[] = [];
		const plugin = (code: string) =>
			defineFacet((h) =>
				h.serve(Native, (_, self) => {
					self.open(
						async () => {
							trace.push(`open ${code}`);
						},
						() => {
							trace.push(`close ${code}`);
						},
					);
					return { code: constant(code) };
				}),
			);
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load([{ name: "@app/x", facet: plugin("v1") }], context);
		const native = await host.get(Native, {}, context);
		const fault = vi.spyOn(Binding.prototype, "moved").mockImplementationOnce(() => {
			throw new Error("a fault telling a holder");
		});
		try {
			const report = await host.reload([{ name: "@app/x", facet: plugin("v2") }], context);
			expect(report.objects).toEqual([{ object: "app.native", kind: "ended" }]);
			expect(errors.map(({ kind }) => kind)).toEqual(["object_failed"]);
			await flushed();
			expect(native.code.value).toBe("v2");
			expect(trace).toEqual(["open v1", "close v1", "open v2"]);
		} finally {
			fault.mockRestore();
		}
		await host.close(context);
	});

	it("a restart removed before its successor started lets go of the old attempt's references", async () => {
		const Dep = local("app.dep", { version: 1, params: { id: str() }, members: { code: str() } });
		const Consumer = local("app.consumer", { version: 1, params: {}, members: { code: str() } });
		const trace: string[] = [];
		const dep = defineFacet((h) =>
			h.serve(Dep, ({ id }, self) => {
				self.open(
					async () => {
						trace.push("open");
					},
					() => {
						trace.push("close");
					},
				);
				return { code: constant(id) };
			}),
		);
		// Only `v1` holds the dependency: its last holder is the old attempt.
		const consumer = (code: string) =>
			defineFacet((h) =>
				h.serve(Consumer, (_, self) => {
					if (code === "v1") {
						self.get(Dep, { id: "only" });
					}
					return { code: constant(code) };
				}),
			);
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load(
			[
				{ name: "@app/dep", facet: dep },
				{ name: "@app/consumer", facet: consumer("v1") },
			],
			context,
		);
		const ref = await host.get(Consumer, {}, context);
		const fault = injectFault("startSuccessor", "app.consumer", "a fault in Chord", 1);
		try {
			const report = await host.reload(
				[
					{ name: "@app/dep", facet: dep },
					{ name: "@app/consumer", facet: consumer("v2") },
				],
				context,
			);
			expect(report.objects).toEqual([{ object: "app.consumer", kind: "ended" }]);
			expect(errors.map(({ kind }) => kind)).toEqual(["object_failed"]);
			await flushed();
			expect(ref.code.value).toBe("v2");
			expect(trace).toEqual(["open", "close"]);
		} finally {
			fault.mockRestore();
		}
		await host.close(context);
	});

	it("a hold over a link rebinds the next object after a contained throw; the report crosses to the workers", async () => {
		const Linked = remote("app.linked", {
			version: 1,
			params: { id: str() },
			hostAddress: () => Server(),
			state: { code: str() },
		});
		const serve = (code: string) => (h: FacetHost<TestPrincipal>) =>
			h.serve(Linked, () => ({ code: constant(code) }));
		const { server, client, errors } = await linked(serve("one"));
		const ref = await client.get(Linked, { id: "x" }, context);
		const fault = injectFault("startSuccessor", "app.linked(x)", "a fault in Chord", 1);
		try {
			const report = await server.reload(
				[{ name: "@test/app", facet: defineFacet<TestPrincipal>(serve("two")) }],
				context,
			);
			expect(report.objects).toMatchObject([{ kind: "ended" }]);
			expect(uncrossedReport(structuredClone(crossedReport(report)))).toEqual(report);
			await transported();
			expect(ref.state.value).toEqual({ kind: "live" });
			expect(ref.code.value).toBe("two");
			expect(errors.server.map(({ kind }) => kind)).toContain("object_failed");
		} finally {
			fault.mockRestore();
		}
		await client.close(context);
		await server.close(context);
	});
});

describe("reload: the steps after its commit are contained", () => {
	const First = local("app.first-new", { version: 1, params: {}, members: { code: str() } });
	const Second = local("app.second-new", { version: 1, params: {}, members: { code: str() } });

	/** A plugin serving `First` and `Second`, both host-lifetime (empty params). */
	const added = defineFacet((h) => {
		h.serve(First, () => ({ code: constant("first") }));
		h.serve(Second, () => ({ code: constant("second") }));
	});

	/** What `onError` got after the reload, by kind and name. */
	function steps(errors: readonly HostError[]) {
		return errors.flatMap((error) => (error.kind === "reload_step_failed" ? [`${error.step} ${error.name}`] : []));
	}

	it("a throw reporting one undeclared registry: the reload resolves and the other registries are reported", async () => {
		const A = defineRegistry<string, string>("app.reg-a", { version: 1 });
		const B = defineRegistry<string, string>("app.reg-b", { version: 1 });
		const provider = defineFacet((h) => {
			h.serve(A, { compose: (table) => table.map(({ value }) => value).join() });
			h.serve(B, { compose: (table) => table.map(({ value }) => value).join() });
		});
		const contributor = defineFacet((_h, self) => {
			self.contribute(A, "a");
			self.contribute(B, "b");
		});
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load(
			[
				{ name: "@app/reg", facet: provider },
				{ name: "@app/contrib", facet: contributor },
			],
			context,
		);
		const original = originalMethod(RegistryRecord.prototype, "reportUndeclared");
		const fault = vi.spyOn(RegistryRecord.prototype, "reportUndeclared").mockImplementation(function (
			this: RegistryRecord,
		) {
			if (this.name === "app.reg-a") {
				throw new Error("a fault in Chord");
			}
			original.call(this);
		});
		try {
			// The provider goes: both registries keep contributions and have none.
			const report = await host.reload(
				[
					{ name: "@app/contrib", facet: contributor },
					{ name: "@app/added", facet: added },
				],
				context,
			);
			expect(report.plugins.removed).toEqual(["@app/reg"]);
		} finally {
			fault.mockRestore();
		}
		expect(steps(errors)).toEqual(["undeclared app.reg-a"]);
		expect(errors.filter(({ kind }) => kind === "registry_undeclared")).toMatchObject([{ registry: "app.reg-b" }]);
		// The steps after it ran: the new host-lifetime objects started.
		expect((await host.get(First, {}, context)).code.value).toBe("first");
		await host.close(context);
	});

	it("a throw starting one new host-lifetime object: the reload resolves, it reports object_failed as a contained fate, the others start, it starts afresh when asked", async () => {
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load([], context);
		const original = originalMethod(ChordObject.prototype, "attempt");
		const fault = vi.spyOn(ChordObject.prototype, "attempt").mockImplementation(function (this: ChordObject) {
			if (this.label === "app.first-new") {
				throw new Error("a fault in Chord");
			}
			return original.call(this);
		});
		try {
			await host.reload([{ name: "@app/added", facet: added }], context);
		} finally {
			fault.mockRestore();
		}
		expect(steps(errors)).toEqual([]);
		expect(errors).toMatchObject([
			{
				kind: "object_failed",
				object: "app.first-new",
				failure: { kind: "broken", error: { message: "app.first-new: a fault in Chord" } },
			},
		]);
		expect((await host.get(Second, {}, context)).code.value).toBe("second");
		// Removed after the throw: the next request starts it on the new code.
		expect((await host.get(First, {}, context)).code.value).toBe("first");
		await host.close(context);
	});

	it("a throw waking one waiting request: the reload resolves, the other requests bind, that one ends with the fault", async () => {
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load([], context);
		// Both wait for types nobody serves yet.
		const first = host.hold(First, {}, context);
		const second = host.hold(Second, {}, context);
		await flushed();
		const original = originalMethod(Binding.prototype, "wake");
		const fault = vi.spyOn(Binding.prototype, "wake").mockImplementation(function (this: Binding) {
			if (this.contract.name === "app.first-new") {
				throw new Error("a fault in Chord");
			}
			original.call(this);
		});
		try {
			await host.reload([{ name: "@app/added", facet: added }], context);
		} finally {
			fault.mockRestore();
		}
		expect(steps(errors)).toEqual(["wake app.first-new"]);
		await flushed();
		expect(second.state.value).toEqual({ kind: "live" });
		// Out of the index, it would wait for no one: it ends, its holder told the fault.
		expect(first.state.value).toMatchObject({ kind: "ended", error: { message: "app.first-new: a fault in Chord" } });
		second.release();
		await host.close(context);
	});
});

describe("reload: what a contained step after its commit leaves", () => {
	const A = local("test.a", { version: 1, params: {}, members: { v: str() } });
	const B = local("test.b", { version: 1, params: {}, members: { v: str() } });
	const bundle = [
		{
			name: "@app/added",
			facet: defineFacet((h) => {
				h.serve(A, () => ({ v: constant("A") }));
				h.serve(B, () => ({ v: constant("B") }));
			}),
		},
	];

	it("a recovery that throws is reported once, and the other requests for the name are woken once", async () => {
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load([], context);
		const [a, b, c] = [host.hold(A, {}, context), host.hold(B, {}, context), host.hold(B, {}, context)];
		const wake = originalMethod(Binding.prototype, "wake");
		const end = originalMethod(Binding.prototype, "wakeFailed");
		const woken: string[] = [];
		const faults = [
			vi.spyOn(Binding.prototype, "wake").mockImplementation(function (this: Binding) {
				woken.push(this.contract.name);
				if (this.contract.name === "test.a") {
					throw new Error("wake");
				}
				wake.call(this);
			}),
			vi.spyOn(Binding.prototype, "wakeFailed").mockImplementationOnce(function (this: Binding, error) {
				end.call(this, error);
				throw new Error("recovery");
			}),
		];
		try {
			await host.reload(bundle, context);
			// A second publication of the same names wakes nobody again: they were woken out of the index.
			await host.reload(bundle, context);
			await flushed();
			expect(woken).toEqual(["test.a", "test.b", "test.b"]);
			expect(
				errors.map((error) => (error.kind === "reload_step_failed" ? error.error.message : error.kind)),
			).toEqual(["test.a: wake", "test.a: recovery"]);
			expect([a, b, c].map((ref) => ref.state.value.kind)).toEqual(["ended", "live", "live"]);
		} finally {
			for (const fault of faults) {
				fault.mockRestore();
			}
			for (const ref of [a, b, c]) {
				ref.release();
			}
			await host.close(context);
		}
	});

	it("a request whose wait could not leave the clock ends without blocking the next request or reporting unbound_long", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 });
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load([], context);
		const a = host.hold(A, {}, context);
		const b = host.hold(B, {}, context);
		const fault = vi.spyOn(UnboundClock.prototype, "stop").mockImplementationOnce(() => {
			throw new Error("a fault taking the wait off the clock");
		});
		try {
			expect((await host.reload(bundle, context)).plugins.added).toEqual(["@app/added"]);
			expect(b.state.value.kind).toBe("live");
			expect(a.state.value).toMatchObject({
				kind: "ended",
				error: { message: "test.a: a fault taking the wait off the clock" },
			});
			// Past the 5 s after which a wait is reported: the ended request's wait left the clock.
			await vi.advanceTimersByTimeAsync(5_000);
			expect(errors.map(({ kind }) => kind)).toEqual(["reload_step_failed"]);
		} finally {
			fault.mockRestore();
			await host.close(context);
			vi.useRealTimers();
		}
	});

	it("a local reference whose wake threw after it bound lets go of its object: it ends, and presence lists it no more", async () => {
		const host = createHost({ onError: () => {} });
		await host.load([], context);
		const presence = host.references(A);
		const a = host.hold(A, {}, context);
		const wake = originalMethod(Binding.prototype, "wake");
		const fault = vi.spyOn(Binding.prototype, "wake").mockImplementationOnce(function (this: Binding) {
			wake.call(this);
			throw new Error("a fault after its bind");
		});
		try {
			await host.reload(bundle, context);
			await flushed();
			expect(a.state.value).toMatchObject({ kind: "ended", error: { message: "test.a: a fault after its bind" } });
			expect(presence.value).toHaveLength(0);
		} finally {
			fault.mockRestore();
			await host.close(context);
		}
	});

	it("a hold over a link whose wake threw after it took its object lets go of it and sends gone once", async () => {
		const Linked = remote("test.remote", {
			version: 1,
			params: { id: str() },
			hostAddress: () => Server(),
			state: { v: str() },
		});
		const { server, client } = await linked(() => {});
		const presence = server.references(Linked);
		const ref = client.hold(Linked, { id: "x" }, context);
		await transported();
		expect(ref.state.value.kind).toBe("failed");
		// The hold's start counts it on its object, then a fault.
		const hold = originalMethod(ChordObject.prototype, "hold");
		const fault = vi.spyOn(ChordObject.prototype, "hold").mockImplementation(function (this: ChordObject, holder) {
			hold.call(this, holder);
			if (holder instanceof Hold) {
				throw new Error("a fault taking the hold");
			}
		});
		try {
			await server.reload(
				[
					{
						name: "@test/app",
						facet: defineFacet<TestPrincipal>((h) => h.serve(Linked, () => ({ v: constant("r") }))),
					},
				],
				context,
			);
			await transported();
			expect(ref.state.value).toMatchObject({
				kind: "ended",
				error: { message: "test.remote: a fault taking the hold" },
			});
			expect(presence.value).toHaveLength(0);
		} finally {
			fault.mockRestore();
			await client.close(context);
			await server.close(context);
		}
	});

	it("a throw removing an object whose first attempt threw is reported apart: the first attempt's fault still reaches the caller", async () => {
		const errors: HostError[] = [];
		const host = createHost({ onError: (error) => errors.push(error) });
		await host.load([], context);
		const faults = [
			vi.spyOn(ChordObject.prototype, "attempt").mockImplementationOnce(() => {
				throw new Error("a fault in its first attempt");
			}),
			vi.spyOn(ChordObject.prototype, "unbindSets").mockImplementationOnce(() => {
				throw new Error("a fault removing it");
			}),
		];
		try {
			await host.reload(bundle, context);
			const failed = errors.flatMap((error) =>
				error.kind === "object_failed" ? [error.failure.error.message] : [],
			);
			// The removal's fault first, then the first attempt's, which the eager start reports as its own.
			expect(failed).toEqual(["test.a: a fault removing it", "test.a: a fault in its first attempt"]);
		} finally {
			for (const fault of faults) {
				fault.mockRestore();
			}
			await host.close(context);
		}
	});

	it("an onError that closes the host on a start's fault: the reload starts no object the close would not tear down", async () => {
		const trace: string[] = [];
		let closing: Promise<void> | undefined;
		const host = createHost({
			onError: (error) => {
				if (error.kind === "object_failed") {
					closing = host.close(context);
				}
			},
		});
		await host.load([], context);
		const facet = defineFacet((h) => {
			h.serve(A, () => ({ v: constant("A") }));
			h.serve(B, (_, self) => {
				self.open(
					async () => {
						trace.push("open");
					},
					async () => {
						trace.push("close");
					},
				);
				return { v: constant("B") };
			});
		});
		const fault = vi.spyOn(ChordObject.prototype, "attempt").mockImplementationOnce(() => {
			throw new Error("a fault starting A");
		});
		try {
			await host.reload([{ name: "@app/added", facet }], context);
			await closing;
			await flushed();
			expect(trace).toEqual([]);
		} finally {
			fault.mockRestore();
			await host.close(context);
		}
	});

	it("a new host-lifetime object first started by a restart's readiness, whose first attempt threw, starts afresh when asked", async () => {
		const host = createHost({ onError: () => {} });
		await host.load(
			[{ name: "@app/core", facet: defineFacet((h) => h.serve(B, () => ({ v: constant("old") }))) }],
			context,
		);
		const attempt = originalMethod(ChordObject.prototype, "attempt");
		let injected = 0;
		const fault = vi.spyOn(ChordObject.prototype, "attempt").mockImplementation(function (this: ChordObject) {
			if (this.label === "test.a" && injected++ === 0) {
				throw new Error("a fault starting A");
			}
			return attempt.call(this);
		});
		try {
			// B restarts needing the new A: its readiness binds A first, and A's first attempt throws there.
			await host.reload(
				[
					{
						name: "@app/core",
						facet: defineFacet((h) => {
							h.serve(B, (_, self) => ({ v: self.get(A, {}).v }));
							h.serve(A, () => ({ v: constant("new") }));
						}),
					},
				],
				context,
			);
			expect(injected).toBeGreaterThan(0);
			const a = await host.get(A, {}, context);
			expect(a.v.value).toBe("new");
			a.release();
		} finally {
			fault.mockRestore();
			await host.close(context);
		}
	});

	it("a reload asked for in onError runs after this one; a holder it made binds the new object", async () => {
		let queued: Promise<unknown> | undefined;
		let held: Reference<typeof A> | undefined;
		const second = [{ name: "@app/added", facet: defineFacet((h) => h.serve(A, () => ({ v: constant("new") }))) }];
		const host = createHost({
			onError: (error) => {
				if (error.kind !== "object_failed") {
					return;
				}
				held = host.hold(A, {}, context);
				queued = host.reload(second, context);
			},
		});
		await host.load([], context);
		const fault = vi.spyOn(ChordObject.prototype, "attempt").mockImplementationOnce(() => {
			throw new Error("the first object never starts");
		});
		try {
			await host.reload(bundle, context);
			await queued;
			await flushed();
			expect(held?.state.value).toEqual({ kind: "live" });
			expect(held?.v.value).toBe("new");
		} finally {
			fault.mockRestore();
			held?.release();
			await host.close(context);
		}
	});
});
