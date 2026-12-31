// Scoped applies, including pending changes and delivery to live workers.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "../../../src/context/index.ts";
import { ChordHost } from "../../../src/host/host.ts";
import { createHost } from "../../../src/host/index.ts";
import {
	createPluginRuntime,
	type PluginRoot,
	type Plugins,
	type RolloutStep,
} from "../../../src/node/plugins/index.ts";
import { deferred, flushed } from "../../support.ts";
import {
	crashing,
	itemPlugin,
	itemSource,
	load,
	marks,
	NO_NPM,
	namesOf,
	off,
	reportOf,
	selecting,
	typeOf,
} from "./plugins-fixtures.ts";
import { HOST_PACKAGES, tempRoot, writeFiles, writePlugin } from "./support.ts";

describe("scoped applies (ERNDL-1839)", () => {
	it("removes a running plugin excluded at a scoped apply on every host and adds it back, another plugin's edit pending", async () => {
		const root = await tempRoot();
		await writePlugin(root, "a", {
			"server.ts": itemSource("a", "a1"),
			"worker.ts": itemSource("a", "a1"),
			"web.ts": "export default 1;",
		});
		await itemPlugin(root, "b", "b1");
		const { plugins, state } = await selecting([root]);
		const [onServer, onWorker] = [createHost({ onError: () => {} }), createHost({ onError: () => {} })];
		await load(plugins, onServer, "server");
		await load(plugins, onWorker, "worker");
		await plugins.scripts("web", context);
		const pages: string[][] = [];
		const web: RolloutStep = {
			name: "web",
			kinds: ["web"],
			reload: async () => {
				pages.push((plugins.current("web") ?? []).map(({ plugin }) => plugin.name));
				return { hosts: [] };
			},
		};
		const steps = [plugins.step("server", onServer), plugins.step("worker", onWorker), web];
		const onlyA = (name: string) => name === "a";
		await itemPlugin(root, "b", "b2");
		state.choices = off("a");
		const removed = await plugins.applyOnly(onlyA, steps, context);
		expect(removed.steps.slice(0, 2).map(({ hosts }) => reportOf(hosts).plugins.removed)).toEqual([["a"], ["a"]]);
		expect(pages).toEqual([[]]);
		expect((await marks(plugins)).dirty).toEqual(["b"]);
		state.choices = new Map();
		const added = await plugins.applyOnly(onlyA, steps, context);
		expect(added.steps.slice(0, 2).map(({ hosts }) => reportOf(hosts).plugins.added)).toEqual([["a"], ["a"]]);
		expect(pages).toEqual([[], ["a"]]);
		expect((await onServer.get(typeOf("a"), {}, context)).label.value).toBe("a1");
		expect((await onWorker.get(typeOf("b"), {}, context)).label.value).toBe("b1");
		expect((await marks(plugins)).dirty).toEqual(["b"]);
		await plugins.apply(steps, context);
		expect((await onWorker.get(typeOf("b"), {}, context)).label.value).toBe("b2");
		expect((await marks(plugins)).dirty).toEqual([]);
		await onServer.close(context);
		await onWorker.close(context);
		plugins.close();
	});

	/** A step of `kinds` with no host, whose builds' plugins are recorded in `shipped`. */
	const recorded = (kinds: readonly string[], shipped: string[][] = []): RolloutStep => ({
		name: kinds.join(),
		kinds,
		reload: async (built) => {
			shipped.push([
				...new Set(built.facets.map(({ plugin }) => plugin)),
				...built.removed.map((name) => `-${name}`),
			]);
			return { hosts: [] };
		},
	});
	it("keeps other edits, a new plugin and a deleted one pending at a scoped apply; the next apply ships them", async () => {
		const root = await tempRoot();
		for (const dir of ["a", "b", "d"]) {
			await itemPlugin(root, dir, `${dir}1`);
		}
		const { plugins, state } = await selecting([root]);
		await plugins.scripts("worker", context);
		await itemPlugin(root, "b", "b2");
		await itemPlugin(root, "e", "e1");
		rmSync(join(root, "d"), { recursive: true });
		state.choices = off("a");
		const shipped: string[][] = [];
		await plugins.applyOnly((name) => name === "a", [recorded(["worker"], shipped)], context);
		expect(shipped).toEqual([["-a"]]);
		expect((await marks(plugins)).dirty).toEqual(["b", "d", "e"]);
		await plugins.apply([recorded(["worker"], shipped)], context);
		expect(shipped[1].sort()).toEqual(["-d", "b", "e"]);
		expect(namesOf(plugins.current("worker"))).toEqual(["b", "e"]);
		expect((await marks(plugins)).dirty).toEqual([]);
		plugins.close();
	});

	it("makes a kind's first set at a scoped apply's step from every chosen plugin of it, one added since included (the limit)", async () => {
		const root = await tempRoot();
		await writePlugin(root, "s", { "server.ts": "export default {};" });
		const { plugins } = await selecting([root]);
		await plugins.scripts("server", context);
		await itemPlugin(root, "w", "w1");
		await writeFiles(join(root, "s"), { "server.ts": "export default { edited: true };" });
		const shipped: string[][] = [];
		await plugins.applyOnly(
			(name) => name === "s",
			[recorded(["server"], shipped), recorded(["worker"], shipped)],
			context,
		);
		expect(shipped).toEqual([["s"], ["s"]]);
		expect(namesOf(plugins.current("worker"))).toEqual(["w"]);
		expect((await marks(plugins)).dirty).toEqual([]);
		await plugins.apply([recorded(["server"], shipped), recorded(["worker"], shipped)], context);
		expect(shipped.slice(2)).toEqual([[], []]);
		plugins.close();
	});

	it("removes at a scoped apply a removal whose delivery failed: no set holds it, it stays dirty until then", async () => {
		const root = await tempRoot();
		for (const dir of ["a", "b"]) {
			await itemPlugin(root, dir, `${dir}1`);
		}
		const { plugins } = await selecting([root]);
		await plugins.scripts("worker", context);
		rmSync(join(root, "a"), { recursive: true });
		const onlyA = (name: string) => name === "a";
		await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
		expect(namesOf(plugins.current("worker"))).toEqual(["b"]);
		expect((await marks(plugins)).dirty).toEqual(["a"]);
		const shipped: string[][] = [];
		await plugins.applyOnly(onlyA, [recorded(["worker"], shipped)], context);
		expect(shipped).toEqual([["-a"]]);
		expect((await marks(plugins)).dirty).toEqual([]);
		plugins.close();
	});

	it("ships a plugin turned on again after its removal's delivery failed, a scoped apply of another between: by its own scoped apply or a full one", async () => {
		for (const how of ["scoped", "full"] as const) {
			const root = await tempRoot();
			for (const dir of ["a", "b"]) {
				await itemPlugin(root, dir, `${dir}1`);
			}
			const { plugins, state } = await selecting([root]);
			await plugins.scripts("worker", context);
			state.choices = off("a");
			await plugins.applyOnly((name) => name === "a", [crashing(["worker"])], context);
			expect(namesOf(plugins.current("worker"))).toEqual(["b"]);
			state.choices = new Map();
			await itemPlugin(root, "b", "b2");
			await plugins.applyOnly((name) => name === "b", [recorded(["worker"])], context);
			expect((await marks(plugins)).dirty).toEqual(["a"]);
			const steps = [recorded(["worker"])];
			if (how === "scoped") {
				await plugins.applyOnly((name) => name === "a", steps, context);
			} else {
				await plugins.apply(steps, context);
			}
			expect(namesOf(plugins.current("worker"))).toEqual(["a", "b"]);
			expect(namesOf(await plugins.scripts("worker", context))).toEqual(["a", "b"]);
			expect((await marks(plugins)).dirty).toEqual([]);
			plugins.close();
		}
	});

	it("keeps dirty a plugin whose facet of a made kind it no longer has while that kind's set still holds it (Astra)", async () => {
		const root = await tempRoot();
		await writeFiles(root, { "a/worker.ts": "not valid", "b/worker.ts": "export default {};" });
		const { plugins } = await selecting([root]);
		try {
			// `a`'s worker build fails: the set holds it, no record of it runs.
			await plugins.scripts("worker", context);
			rmSync(join(root, "a", "worker.ts"));
			await writeFiles(root, { "a/web.ts": "export default 1;" });
			const steps = [recorded(["worker"]), recorded(["web"])];
			// An unrelated scoped apply makes the web kind's first set, with `a`'s new facet.
			await plugins.applyOnly((name) => name === "b", steps, context);
			const dirty = (await marks(plugins)).dirty;
			await plugins.apply(steps, context);
			expect([dirty, namesOf(plugins.current("worker"))]).toEqual([["a"], ["b"]]);
		} finally {
			plugins.close();
		}
	});

	/** A worker host on a real runtime over `plugins`' worker set, and its step: each reload takes the complete set. */
	const liveWorker = async (plugins: Plugins) => {
		const runtime = createPluginRuntime();
		const host = createHost({ onError: () => {} });
		const scripts = await plugins.scripts("worker", context);
		await runtime.load(host, { kind: "worker", scripts, modules: HOST_PACKAGES, core: [] }, context);
		const removed: string[][] = [];
		const step: RolloutStep = {
			name: "worker",
			kinds: ["worker"],
			reload: async (built) => {
				removed.push([...built.removed]);
				const current = plugins.current("worker");
				assert(current !== undefined);
				const report = await runtime.reload(host, current, context);
				return { hosts: [{ kind: "reloaded", host: "w1", report }] };
			},
		};
		return { runtime, host, step, removed };
	};
	const workerFacet = 'import { defineFacet } from "@earendil-works/chord";\nexport default defineFacet(() => {});';

	it("names a plugin a host took beyond a scoped apply's build: its failed removal stays dirty and is delivered again (Astra)", async () => {
		const root = await tempRoot();
		await writeFiles(root, { "b/worker.ts": workerFacet });
		const { plugins, state } = await selecting([root]);
		const { runtime, host, step, removed } = await liveWorker(plugins);
		try {
			const [onlyA, onlyB] = [(name: string) => name === "a", (name: string) => name === "b"];
			await writeFiles(root, { "a/worker.ts": workerFacet });
			// `a` joins the worker set, but no host takes it.
			await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
			await writeFiles(root, { "b/worker.ts": `${workerFacet}\n` });
			// Only `b` is built; the host reloads the complete set, `a` with it.
			await plugins.applyOnly(onlyB, [step], context);
			expect(runtime.runs(host).has("a")).toBe(true);
			state.choices = off("a");
			// The removal of `a` reaches no host: it still runs on w1.
			await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
			const dirty = (await marks(plugins)).dirty;
			await plugins.applyOnly(onlyA, [step], context);
			expect([dirty, removed.at(-1)]).toEqual([["a"], ["a"]]);
			expect(runtime.runs(host).has("a")).toBe(false);
		} finally {
			await host.close(context);
			plugins.close();
		}
	});

	it("names a plugin a host took though a concurrent discovery superseded its build: excluded, required, another copy (Astra)", async () => {
		const ways = ["excluded", "required", "another copy"] as const;
		for (const way of ways) {
			const own = await realpath(await tempRoot());
			const shared = await realpath(await tempRoot());
			await writePlugin(shared, "b", { "worker.ts": workerFacet }, { dependencies: {} });
			const roots: PluginRoot[] = [
				{ path: own, stack: "owner" },
				{ path: shared, stack: "owner" },
			];
			const { plugins, state } = await selecting(roots, { install: NO_NPM });
			const { runtime, host, step, removed } = await liveWorker(plugins);
			try {
				const onlyA = (name: string) => name === "a";
				await writeFiles(shared, { "a/worker.ts": itemSource("a", "old") });
				// `a` joins the worker set, but no host takes it.
				await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
				await writeFiles(shared, { "a/worker.ts": itemSource("a", "new") });
				// While the scoped apply of `a` runs, a discovery drops its new build: the worker step ships no facet of
				// `a`, and its host takes the old one with the complete set.
				const server: RolloutStep = {
					name: "server",
					kinds: ["server"],
					reload: async () => {
						if (way === "excluded") {
							state.choices = off("a");
						} else if (way === "required") {
							state.choices = new Map([["a", { kind: "load", required: true }]]);
						} else {
							await writeFiles(own, { "a/worker.ts": itemSource("a", "own") });
						}
						await plugins.installDependencies("b", context);
						return { hosts: [] };
					},
				};
				const pass = await plugins.applyOnly(onlyA, [server, step], context);
				expect([way, reportOf(pass.steps[1].hosts).plugins.added]).toEqual([way, ["a"]]);
				expect((await host.get(typeOf("a"), {}, context)).label.value).toBe("old");
				// Its removal reaches no host: w1 still runs it.
				state.choices = off("a");
				await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
				expect(runtime.runs(host).has("a")).toBe(true);
				const dirty = (await marks(plugins)).dirty.filter(onlyA);
				await plugins.applyOnly(onlyA, [step], context);
				expect([way, dirty, removed.at(-1)]).toEqual([way, ["a"], ["a"]]);
			} finally {
				await host.close(context);
				plugins.close();
			}
		}
	});

	it("counts what a step that threw gave its host as possibly running: its own step or plugins.step after the commit (Astra)", async () => {
		const [onlyA, onlyB] = [(name: string) => name === "a", (name: string) => name === "b"];
		/** `b` and a never-taken `a` in the worker set, a worker host, and a step reloading it; then `b` edited. */
		const setUp = async (live: boolean) => {
			const root = await tempRoot();
			await writeFiles(root, { "b/worker.ts": workerFacet });
			const { plugins, state } = await selecting([root]);
			const worker = live ? await liveWorker(plugins) : undefined;
			const host = worker?.host ?? createHost({ onError: () => {} });
			if (worker === undefined) {
				await load(plugins, host, "worker");
			}
			const step = worker?.step ?? plugins.step("worker", host);
			await writeFiles(root, { "a/worker.ts": workerFacet });
			await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
			await writeFiles(root, { "b/worker.ts": `${workerFacet}\n` });
			return { plugins, state, host, step, runtime: worker?.runtime };
		};
		for (const how of ["own step", "plugins.step"] as const) {
			const { plugins, state, host, step, runtime } = await setUp(how === "own step");
			try {
				let stop: Awaited<ReturnType<Plugins["apply"]>>["stopped"];
				if (how === "own step") {
					// The host took the complete set, `a` with it, then the step threw.
					const throwing: RolloutStep = {
						...step,
						reload: async (built, ctx) => {
							await step.reload(built, ctx);
							throw new Error("test: step stopped");
						},
					};
					stop = (await plugins.applyOnly(onlyB, [throwing], context)).stopped;
					assert.equal(runtime?.runs(host).has("a"), true);
				} else {
					// The host's reload is aborted right after its commit (its publication batch).
					assert(host instanceof ChordHost);
					const { batch } = host;
					const commit = batch.commit.bind(batch);
					const controller = new AbortController();
					const aborting = withAbortSignal(controller.signal, context);
					const hook = vi.spyOn(batch, "commit").mockImplementation((adopt, ctx) => {
						commit(adopt, ctx);
						if (ctx === aborting) {
							controller.abort();
						}
					});
					try {
						stop = (await plugins.applyOnly(onlyB, [step], aborting)).stopped;
					} finally {
						hook.mockRestore();
					}
				}
				expect(stop).toMatchObject(
					how === "own step" ? { step: "worker" } : { error: { details: { committed: { added: ["a"] } } } },
				);
				state.choices = off("a");
				await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
				// `b`, shipped by the step that threw, stays dirty too: what runs of it is not known.
				const dirty = (await marks(plugins)).dirty.filter(onlyA);
				const retried = await plugins.applyOnly(onlyA, [step], context);
				expect([how, dirty, reportOf(retried.steps[0].hosts).plugins.removed]).toEqual([how, ["a"], ["a"]]);
			} finally {
				await host.close(context);
				plugins.close();
			}
		}
	});

	it("pairs a direct reload's report with the scripts it passed, another reload changing the set meanwhile (Astra)", async () => {
		const root = await tempRoot();
		await writeFiles(root, { "b/worker.ts": workerFacet });
		const { plugins } = await selecting([root]);
		const [one, two] = [createHost({ onError: () => {} }), createHost({ onError: () => {} })];
		try {
			await load(plugins, one, "worker");
			await load(plugins, two, "worker");
			await writeFiles(root, { "a/worker.ts": workerFacet });
			await plugins.applyOnly((name) => name === "a", [crashing(["worker"])], context);
			const empty = await plugins.build([], context);
			rmSync(join(root, "a"), { recursive: true });
			const remove = await plugins.build([], context);
			expect(remove.removed).toEqual(["a"]);
			const [first] = await Promise.all([plugins.reload(one, empty, context), plugins.reload(two, remove, context)]);
			expect(first.plugins.added).toEqual(["a"]);
			// `a` runs on `one` now: its removal is still to deliver there.
			expect((await marks(plugins)).dirty).toEqual(["a"]);
		} finally {
			await one.close(context);
			await two.close(context);
			plugins.close();
		}
	});

	it("names a plugin a new host loaded from the current set though no host had taken it: a failed removal stays dirty", async () => {
		const root = await tempRoot();
		await writeFiles(root, { "b/worker.ts": workerFacet });
		const { plugins, state } = await selecting([root]);
		const late = createHost({ onError: () => {} });
		try {
			await plugins.scripts("worker", context);
			const onlyA = (name: string) => name === "a";
			await writeFiles(root, { "a/worker.ts": itemSource("a", "old") });
			await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
			// A new host loads the current set: `a` with it.
			await load(plugins, late, "worker");
			expect((await late.get(typeOf("a"), {}, context)).label.value).toBe("old");
			state.choices = off("a");
			await plugins.applyOnly(onlyA, [crashing(["worker"])], context);
			expect((await marks(plugins)).dirty).toEqual(["a"]);
			const applied = await plugins.applyOnly(onlyA, [plugins.step("worker", late)], context);
			expect(reportOf(applied.steps[0].hosts).plugins.removed).toEqual(["a"]);
		} finally {
			await late.close(context);
			plugins.close();
		}
	});

	it("drops a facet moved to another kind from a live host's set though only a scoped apply of another ran between (Astra)", async () => {
		const root = await tempRoot();
		await writeFiles(root, { "b/worker.ts": workerFacet });
		const { plugins } = await selecting([root]);
		const { runtime, host, step } = await liveWorker(plugins);
		try {
			const onlyB = (name: string) => name === "b";
			await writeFiles(root, { "a/worker.ts": workerFacet });
			await plugins.applyOnly((name) => name === "a", [crashing(["worker"])], context);
			await writeFiles(root, { "b/worker.ts": `${workerFacet}\n` });
			await plugins.applyOnly(onlyB, [step], context);
			expect(runtime.runs(host).has("a")).toBe(true);
			// `a` moves from worker to web; a scoped apply of `b` makes the web kind's first set.
			rmSync(join(root, "a", "worker.ts"));
			await writeFiles(root, { "a/web.ts": "export default 1;" });
			const steps = [step, recorded(["web"])];
			await plugins.applyOnly(onlyB, steps, context);
			const dirty = (await marks(plugins)).dirty;
			await plugins.apply(steps, context);
			expect([dirty, runtime.runs(host).has("a"), namesOf(plugins.current("worker"))]).toEqual([
				["a"],
				false,
				["b"],
			]);
		} finally {
			await host.close(context);
			plugins.close();
		}
	});

	it("replaces a name another root wins now only at a scoped apply taking it; until then the old code runs, dirty", async () => {
		const first = await realpath(await tempRoot());
		const second = await realpath(await tempRoot());
		await itemPlugin(first, "x", "first");
		await itemPlugin(second, "x", "second");
		await itemPlugin(first, "y", "y1");
		// A Pi's own root over the shared one, as Pi Roam stacks them: the own `x` goes, the shared one wins.
		const { plugins } = await selecting([
			{ path: first, stack: "owner" },
			{ path: second, stack: "owner" },
		]);
		await plugins.scripts("worker", context);
		rmSync(join(first, "x"), { recursive: true });
		const dirOfX = () => plugins.current("worker")?.find(({ plugin }) => plugin.name === "x")?.plugin.dir;
		await plugins.applyOnly((name) => name === "y", [recorded(["worker"])], context);
		expect(dirOfX()).toBe(join(first, "x"));
		expect((await marks(plugins)).dirty).toEqual(["x"]);
		await plugins.applyOnly((name) => name === "x", [recorded(["worker"])], context);
		expect(dirOfX()).toBe(join(second, "x"));
		expect((await marks(plugins)).dirty).toEqual([]);
		plugins.close();
	});

	it("queues a scoped apply with the applies: after the one in flight, before the next", async () => {
		const root = await tempRoot();
		for (const dir of ["a", "b"]) {
			await itemPlugin(root, dir, `${dir}1`);
		}
		const { plugins } = await selecting([root]);
		await plugins.scripts("worker", context);
		const order: string[] = [];
		const held = deferred();
		const holding = deferred();
		const step = (name: string, wait?: Promise<void>): RolloutStep => ({
			name,
			kinds: ["worker"],
			reload: async () => {
				order.push(`${name} start`);
				holding.resolve();
				await wait;
				order.push(`${name} end`);
				return { hosts: [] };
			},
		});
		const first = plugins.apply([step("first", held.promise)], context);
		await holding.promise;
		const scoped = plugins.applyOnly((name) => name === "a", [step("scoped")], context);
		const last = plugins.apply([step("last")], context);
		await flushed();
		held.resolve();
		await Promise.all([first, scoped, last]);
		expect(order).toEqual(["first start", "first end", "scoped start", "scoped end", "last start", "last end"]);
		plugins.close();
	});
});
