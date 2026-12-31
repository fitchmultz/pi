// Application selection, requiredness, and discovery while scripts or installs are in flight.

import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import { realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "../../../src/context/index.ts";
import { createHost } from "../../../src/host/index.ts";
import {
	createPluginRuntime,
	type Discovery,
	type PluginChoice,
	PluginError,
	type PluginRoot,
	type RolloutStep,
} from "../../../src/node/plugins/index.ts";
import { deferred, flushed, rejection } from "../../support.ts";
import { waitFor } from "../../wait-for.ts";
import {
	crashing,
	held as duringInstall,
	failedNames,
	heldNpm,
	itemPlugin,
	itemSource,
	load,
	marks,
	NO_NPM,
	NO_PAGES,
	namesOf,
	noHosts,
	off,
	reader,
	recordingSteps,
	replaceLink,
	reportOf,
	selecting,
	titled,
	typeOf,
} from "./plugins-fixtures.ts";
import { builds, holdRead, type mockBuild, type mockFileReads, reads } from "./plugins-io.ts";
import { HOST_PACKAGES, tempRoot, writeFiles, writePlugin } from "./support.ts";

vi.mock("node:fs/promises", async (original) => {
	const { mockFileReads: wrap } = await vi.importActual<{ mockFileReads: typeof mockFileReads }>("./plugins-io.ts");
	return wrap(await original());
});

vi.mock("../../../src/node/plugins/build.ts", async (original) => {
	const { mockBuild: wrap } = await vi.importActual<{ mockBuild: typeof mockBuild }>("./plugins-io.ts");
	return wrap(await original());
});

describe("a selection of plugins (ERNDL-1839)", () => {
	it("never builds or evaluates an excluded plugin on any host; a file of it another plugin imports evaluates there", async () => {
		const root = await tempRoot();
		const marker = (kind: string) => `throw new Error("${kind} evaluated");`;
		await writePlugin(root, "a", {
			"contract.ts": 'export const label = "from a";',
			"server.ts": marker("server"),
			"worker.ts": marker("worker"),
			"web.ts": marker("web"),
		});
		await writePlugin(root, "b", {
			"server.ts": [
				'import { constant, defineFacet, local, str } from "@earendil-works/chord";',
				'import { label } from "../a/contract.ts";',
				'const T = local("test.b", { version: 1, params: {}, members: { label: str() } });',
				"export default defineFacet((host) => host.serve(T, () => ({ label: constant(label) })));",
			].join("\n"),
		});
		const { plugins, state } = await selecting([root]);
		state.choices = off("a");
		const count = builds.count;
		const [onServer, onWorker] = [createHost({ onError: () => {} }), createHost({ onError: () => {} })];
		expect((await load(plugins, onServer, "server")).failed).toEqual([]);
		expect((await load(plugins, onWorker, "worker")).failed).toEqual([]);
		expect(await plugins.scripts("web", context)).toEqual([]);
		expect(builds.count - count).toBe(1);
		expect((await onServer.get(typeOf("b"), {}, context)).label.value).toBe("from a");
		expect(plugins.discovery.excluded.map(({ plugin, reason }) => [plugin.name, reason])).toEqual([
			["a", "Turned off"],
		]);
		expect(plugins.discovery.problems).toEqual([]);
		await onServer.close(context);
		await onWorker.close(context);
		plugins.close();
	});

	it("asks select once per discovery with the merged discovery: a name passed once, the shadowed copy apart, problems attributed", async () => {
		const own = await realpath(await tempRoot());
		const shared = await realpath(await tempRoot());
		const other = await realpath(await tempRoot());
		await writePlugin(own, "x", { "server.ts": "export default {};" });
		await writePlugin(shared, "x", { "server.ts": "export default {};" });
		await writePlugin(shared, "y", { "server.ts": "export default {};" });
		await writePlugin(other, "y", { "server.ts": "export default {};" });
		await writeFiles(other, { "bad/package.json": "{ not json", "bad/server.ts": "" });
		const { plugins, asked } = await selecting([
			{ path: own, stack: "owner" },
			{ path: shared, stack: "owner" },
			other,
		]);
		await plugins.build([], context);
		expect(asked).toHaveLength(1);
		const [found] = asked;
		expect(found.plugins.map(({ name, root }) => [name, root])).toEqual([
			["x", own],
			["y", shared],
		]);
		expect(found.shadowed.map(({ plugin, by }) => [plugin.dir, by])).toEqual([[join(shared, "x"), join(own, "x")]]);
		expect(found.problems.map(({ root, entry, claim }) => [root, entry, claim?.name])).toEqual(
			expect.arrayContaining([
				[other, "bad", "bad"],
				[other, "y", undefined],
			]),
		);
		await plugins.apply([NO_PAGES], context);
		expect(asked).toHaveLength(2);
		plugins.close();
	});

	it("fails a discovery when select rejects: the first use rejects with its error and the next asks again; an apply ships nothing", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		let fails = true;
		const failing = new Error("the policy could not be read");
		const { plugins } = await selecting([root], {
			answer: async () => {
				if (fails) {
					throw failing;
				}
				return new Map();
			},
		});
		const host = createHost({ onError: () => {} });
		expect(await rejection(load(plugins, host, "worker"))).toBe(failing);
		fails = false;
		expect((await load(plugins, host, "worker")).failed).toEqual([]);
		await itemPlugin(root, "a", "a2");
		fails = true;
		const { steps, shipped } = recordingSteps();
		expect(await rejection(plugins.apply(steps, context))).toBe(failing);
		expect(await rejection(plugins.applyOnly((name) => name === "a", steps, context))).toBe(failing);
		expect(shipped).toEqual([]);
		fails = false;
		await plugins.apply(steps, context);
		expect(shipped).toEqual([["worker"], ["worker"]]);
		await host.close(context);
		plugins.close();
	});

	it("ends the waits on a select that never settles at the close: the load, an apply queued behind it; its late answer installs nothing", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const held = Promise.withResolvers<ReadonlyMap<string, PluginChoice>>();
		const { plugins, asked } = await selecting([root], { answer: () => held.promise });
		const host = createHost({ onError: () => {} });
		const loading = rejection(load(plugins, host, "worker"));
		const applying = rejection(plugins.apply([NO_PAGES], context));
		await waitFor(() => expect(asked).toHaveLength(1));
		plugins.close();
		expect(String(await loading)).toContain("plugins: the component closed");
		expect(await applying).toBeInstanceOf(Error);
		held.resolve(off("a"));
		await flushed();
		expect(plugins.discovery).toMatchObject({ plugins: [], excluded: [], choices: undefined });
		expect(asked).toHaveLength(1);
		await host.close(context);
	});

	it("runs discoveries in order: a caller that stops waiting leaves its place, the next starts once the one before installed", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const answers: { readonly found: Discovery; readonly release: (choices: Map<string, PluginChoice>) => void }[] =
			[];
		const { plugins } = await selecting([root], {
			answer: (found) => {
				const held = Promise.withResolvers<Map<string, PluginChoice>>();
				answers.push({ found, release: held.resolve });
				return held.promise;
			},
		});
		const first = plugins.build([], context);
		await waitFor(() => expect(answers).toHaveLength(1));
		const controller = new AbortController();
		const second = rejection(plugins.build([], withAbortSignal(controller.signal, context)));
		const third = plugins.build([], context);
		controller.abort(new Error("left"));
		expect(String(await second)).toContain("left");
		await flushed();
		expect(answers).toHaveLength(1);
		const [firstChoices, thirdChoices] = [off("a"), new Map<string, PluginChoice>()];
		answers[0].release(firstChoices);
		expect(Object.keys((await first).plugins)).toEqual([]);
		expect(plugins.discovery.choices).toBe(firstChoices);
		await waitFor(() => expect(answers).toHaveLength(2));
		answers[1].release(thirdChoices);
		expect(Object.keys((await third).plugins)).toEqual(["a"]);
		expect(plugins.discovery.choices).toBe(thirdChoices);
		plugins.close();
	});

	it("installs an install's held answer (on) before an apply's (off) asked after it: the plugin runs on no host", async () => {
		const root = await tempRoot();
		await writePlugin(root, "a", { "worker.ts": itemSource("a", "a1") }, { dependencies: {} });
		// The install's discovery (the second) is held in its select, its answer taken before.
		const held = deferred();
		const holding = deferred();
		const { plugins, state, asked } = await selecting([root], {
			install: NO_NPM,
			answer: async () => {
				const choices = state.choices;
				if (asked.length === 2) {
					holding.resolve();
					await held.promise;
				}
				return choices;
			},
		});
		const host = createHost({ onError: () => {} });
		await load(plugins, host, "worker");
		const installing = plugins.installDependencies("a", context);
		await holding.promise;
		state.choices = off("a");
		const applied = plugins.apply([plugins.step("worker", host)], context);
		await flushed();
		held.resolve();
		await installing;
		const { steps } = await applied;
		expect(reportOf(steps[0].hosts).plugins.removed).toEqual(["a"]);
		expect(plugins.discovery.excluded.map(({ plugin }) => plugin.name)).toEqual(["a"]);
		expect(plugins.current("worker")).toEqual([]);
		expect((await marks(plugins)).dirty).toEqual([]);
		await host.close(context);
		plugins.close();
	});

	it("rejects load for a plugin the app made required, and not for one it made optional in a required root; a worker's runtime alike", async () => {
		const throwing = 'throw new Error("at import");\nexport default {};';
		for (const required of [true, false]) {
			const root = await tempRoot();
			await writePlugin(root, "p", { "worker.ts": throwing });
			await itemPlugin(root, "q", "q1");
			const { plugins, state } = await selecting([{ path: root, required: !required }]);
			state.choices = new Map([["p", { kind: "load", required }]]);
			const hosts = [createHost({ onError: () => {} }), createHost({ onError: () => {} })];
			const loads = [
				load(plugins, hosts[0], "worker"),
				plugins
					.scripts("worker", context)
					.then((scripts) =>
						createPluginRuntime().load(
							hosts[1],
							{ kind: "worker", core: [], scripts, modules: HOST_PACKAGES },
							context,
						),
					),
			];
			for (const loading of loads) {
				if (required) {
					const error = await rejection(loading);
					assert(error instanceof PluginError);
					assert.deepEqual(
						error.required.map(({ plugin }) => plugin),
						["p"],
					);
				} else {
					assert.deepEqual(failedNames(await loading), ["p"]);
				}
			}
			for (const host of hosts) {
				await host.close(context);
			}
			plugins.close();
		}
	});

	it("rejects load for a problem in a required root whatever select answers", async () => {
		const root = await tempRoot();
		await writeFiles(root, { "bad/package.json": "{ not json", "bad/worker.ts": "" });
		await itemPlugin(root, "q", "q1");
		const { plugins, state } = await selecting([{ path: root, required: true }]);
		state.choices = new Map([["q", { kind: "load", required: false }]]);
		const host = createHost({ onError: () => {} });
		const error = await rejection(load(plugins, host, "worker"));
		assert(error instanceof PluginError);
		expect(error.problems.map(({ path }) => path)).toEqual([expect.stringContaining(join(root, "bad"))]);
		await host.close(context);
		plugins.close();
	});

	it("keeps a required plugin's old code at an apply whose build fails: reported, dirty, and a fresh host's load rejects naming it", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "r", "r1");
		const { plugins, state } = await selecting([root]);
		state.choices = new Map([["r", { kind: "load", required: true }]]);
		const host = createHost({ onError: () => {} });
		await load(plugins, host, "worker");
		await writeFiles(join(root, "r"), { "worker.ts": "export default {" });
		const { steps } = await plugins.apply([plugins.step("worker", host)], context);
		expect(failedNames(reportOf(steps[0].hosts))).toEqual(["r"]);
		expect((await host.get(typeOf("r"), {}, context)).label.value).toBe("r1");
		expect((await marks(plugins)).dirty).toEqual(["r"]);
		const fresh = createHost({ onError: () => {} });
		const error = await rejection(load(plugins, fresh, "worker"));
		assert(error instanceof PluginError);
		expect(error.required.map(({ plugin }) => plugin)).toEqual(["r"]);
		await host.close(context);
		await fresh.close(context);
		plugins.close();
	});

	it("rebuilds no reader of an excluded plugin's contract; once its folder goes while off, the reader is latched", async () => {
		const root = await tempRoot();
		await writePlugin(root, "a", { "contract.ts": titled("one"), "worker.ts": "export default {};" });
		await writePlugin(root, "b", { "worker.ts": reader.replace("polls", "a") });
		const { plugins, state } = await selecting([root]);
		await plugins.scripts("worker", context);
		state.choices = off("a");
		const count = builds.count;
		const result = await plugins.apply([noHosts], context);
		expect(builds.count).toBe(count);
		expect(result.stopped).toBeUndefined();
		expect(plugins.current("worker")?.map(({ plugin }) => plugin.name)).toEqual(["b"]);
		expect((await marks(plugins)).dirty).toEqual([]);
		rmSync(join(root, "a"), { recursive: true });
		const latched = await plugins.build([], context);
		expect(latched.facets.map(({ plugin, kind }) => [plugin, kind])).toEqual([["b", "failed"]]);
		plugins.close();
	});

	it("marks a plugin whose requiredness the app changed after its kind's first set dirty; its next build carries the record", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins, state } = await selecting([root]);
		await plugins.scripts("worker", context);
		state.choices = new Map([["a", { kind: "load", required: true }]]);
		await expect(plugins.installDependencies("unknown", context)).rejects.toThrow('no plugin "unknown"');
		expect((await marks(plugins)).dirty).toEqual(["a"]);
		await plugins.apply([noHosts], context);
		expect(plugins.current("worker")?.[0].plugin.required).toBe(true);
		expect((await marks(plugins)).dirty).toEqual([]);
		plugins.close();
	});

	it("credits an excluded plugin sharing the install top of the one installed: chosen again, it asks no install", async () => {
		const root = await tempRoot();
		const manifest = { chord: { plugins: ["a", "b"] } };
		await writeFiles(join(root, "suite"), {
			"package.json": JSON.stringify(manifest),
			"a/worker.ts": "export default {};",
			"b/worker.ts": "export default {};",
		});
		const { plugins, state } = await selecting([root], {
			install: NO_NPM,
		});
		state.choices = off("suite/b");
		await plugins.scripts("worker", context);
		await writeFile(join(root, "suite", "package.json"), JSON.stringify({ ...manifest, dependencies: {} }));
		expect((await marks(plugins)).install).toEqual(["suite/a"]);
		await plugins.installDependencies("suite/a", context);
		state.choices = new Map();
		await plugins.apply([noHosts], context);
		expect((await marks(plugins)).install).toEqual([]);
		plugins.close();
	});

	it("makes a kind's first set again from a discovery published during its builds: excluded, required, turned on (Astra)", async () => {
		const cases = [
			{ how: "excluded", held: "a", from: new Map<string, PluginChoice>(), to: off("a") },
			{
				how: "required",
				held: "a",
				from: new Map<string, PluginChoice>(),
				to: new Map<string, PluginChoice>([["a", { kind: "load", required: true }]]),
			},
			{ how: "turned on", held: "c", from: off("a"), to: new Map<string, PluginChoice>() },
		] as const;
		for (const { how, held: building, from, to } of cases) {
			const root = await realpath(await tempRoot());
			await writePlugin(root, "a", { "worker.ts": "export default {};" });
			await writePlugin(root, "c", { "worker.ts": "export default {};" });
			await writePlugin(root, "b", { "server.ts": "export default {};" }, { dependencies: {} });
			const { plugins, state } = await selecting([root], { install: NO_NPM });
			try {
				state.choices = from;
				await plugins.scripts("server", context);
				// The worker kind's first making waits at a read of `building`'s build.
				holdRead(join(root, building, "worker.ts"));
				const first = plugins.scripts("worker", context);
				await reads.reached.promise;
				state.choices = to;
				// A discovery publishes the new choice while no worker set exists yet.
				await plugins.installDependencies("b", context);
				const server: RolloutStep = {
					name: "server",
					kinds: ["server"],
					reload: async () => {
						reads.resume.resolve(undefined);
						await first;
						return { hosts: [] };
					},
				};
				const applied = await plugins.apply([server, noHosts], context);
				expect(applied.stopped).toBeUndefined();
				const worker = plugins.current("worker");
				expect(namesOf(worker)).toEqual(how === "excluded" ? ["c"] : ["a", "c"]);
				if (how === "required") {
					assert.equal(worker?.find(({ plugin }) => plugin.name === "a")?.plugin.required, true);
				}
				expect((await marks(plugins)).dirty).toEqual([]);
			} finally {
				plugins.close();
			}
		}
	});

	it("builds a plugin a kind's first set, made between two discoveries while the build waited, holds otherwise (Astra)", async () => {
		const quietStep = (kind: string): RolloutStep => ({
			name: kind,
			kinds: [kind],
			reload: async () => ({ hosts: [] }),
		});
		const on = new Map<string, PluginChoice>([["a", { kind: "load", required: true }]]);
		const optional = new Map<string, PluginChoice>([["a", { kind: "load", required: false }]]);
		for (const between of [off("a"), optional]) {
			const root = await tempRoot();
			await writePlugin(root, "a", { "worker.ts": "export default {};" });
			await writePlugin(root, "b", { "web.ts": "export default 1;" }, { dependencies: {} });
			let choice = on;
			let calls = 0;
			const [pause, again] = [deferred(), deferred()];
			const { plugins } = await selecting([root], {
				install: NO_NPM,
				answer: async () => {
					const snapshot = choice;
					calls++;
					if (calls === 2) {
						await pause.promise;
					} else if (calls === 3) {
						await again.promise;
					}
					return snapshot;
				},
			});
			try {
				await plugins.scripts("server", context);
				choice = between;
				// An install's discovery, held in its select, will publish `between`.
				const installing = plugins.installDependencies("b", context);
				await waitFor(() => expect(calls).toBe(2));
				choice = on;
				// The apply reads its marks and, at once, its baseline; its discovery waits behind the install's.
				const marked = vi.spyOn(plugins, "state", "get");
				const applied = plugins.apply([quietStep("server"), noHosts, quietStep("web")], context);
				await waitFor(() => expect(marked).toHaveBeenCalled());
				marked.mockRestore();
				pause.resolve();
				await waitFor(() => expect(calls).toBe(3));
				await installing;
				// The worker kind's first set is made from `between`, before the apply's discovery publishes `on`.
				await plugins.scripts("worker", context);
				again.resolve();
				expect((await applied).stopped).toBeUndefined();
				expect(plugins.discovery.choices).toBe(on);
				const worker = plugins.current("worker")?.map(({ plugin }) => [plugin.name, plugin.required]);
				expect(worker).toEqual([["a", true]]);
				expect((await marks(plugins)).dirty).toEqual([]);
			} finally {
				plugins.close();
			}
		}
	});

	it("drops a facet a kind's first set, made between two discoveries while the build waited, holds of another copy (Astra)", async () => {
		const quietStep = (kind: string): RolloutStep => ({
			name: kind,
			kinds: [kind],
			reload: async () => ({ hosts: [] }),
		});
		const own = await realpath(await tempRoot());
		const shared = await realpath(await tempRoot());
		const save = await realpath(await tempRoot());
		await writePlugin(own, "a", { "web.ts": "export default 1;" });
		await writePlugin(shared, "a", { "worker.ts": "export default {};" });
		await writePlugin(shared, "b", { "web.ts": "export default 1;" }, { dependencies: {} });
		let calls = 0;
		const [pause, again] = [deferred(), deferred()];
		const roots: PluginRoot[] = [
			{ path: own, stack: "owner" },
			{ path: shared, stack: "owner" },
		];
		const { plugins } = await selecting(roots, {
			install: NO_NPM,
			answer: async () => {
				calls++;
				if (calls === 2) {
					await pause.promise;
				} else if (calls === 3) {
					await again.promise;
				}
				return new Map();
			},
		});
		try {
			await plugins.scripts("server", context);
			// Own `a` (web only) away while an install's discovery lists the roots: it finds the shared `a` (worker only).
			await rename(join(own, "a"), join(save, "a"));
			const installing = plugins.installDependencies("b", context);
			await waitFor(() => expect(calls).toBe(2));
			await rename(join(save, "a"), join(own, "a"));
			// The apply reads its marks and, at once, its baseline.
			const marked = vi.spyOn(plugins, "state", "get");
			const applied = plugins.apply([quietStep("server"), noHosts, quietStep("web")], context);
			await waitFor(() => expect(marked).toHaveBeenCalled());
			marked.mockRestore();
			pause.resolve();
			await waitFor(() => expect(calls).toBe(3));
			await installing;
			// The worker kind's first set is made from the install's discovery: the shared `a`'s worker facet.
			expect((await plugins.scripts("worker", context))[0].plugin.root).toBe(shared);
			again.resolve();
			expect((await applied).stopped).toBeUndefined();
			expect(plugins.current("worker")).toEqual([]);
			expect((await marks(plugins)).dirty).toEqual([]);
		} finally {
			plugins.close();
		}
	});

	it("ships a plugin turned on again after its removal's delivery failed, a discovery between: missing from a made kind's set, it is dirty (Opus)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		await writePlugin(root, "b", { "worker.ts": itemSource("b", "b1") }, { dependencies: {} });
		const { plugins, state } = await selecting([root], { install: NO_NPM });
		try {
			await plugins.scripts("worker", context);
			state.choices = off("a");
			await plugins.apply([crashing(["worker"])], context);
			expect(namesOf(plugins.current("worker"))).toEqual(["b"]);
			state.choices = new Map();
			// A discovery before the next apply: `a` chosen, its records matching disk.
			await plugins.installDependencies("b", context);
			expect((await marks(plugins)).dirty).toContain("a");
			await plugins.apply([noHosts], context);
			expect(namesOf(plugins.current("worker"))).toEqual(["a", "b"]);
			expect((await marks(plugins)).dirty).toEqual([]);
		} finally {
			plugins.close();
		}
	});

	it("drops an active discovery's late answer when its caller aborts; the next discovery runs and installs meanwhile (Astra)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const answers: { readonly release: (choices: Map<string, PluginChoice>) => void }[] = [];
		const { plugins } = await selecting([root], {
			answer: () => {
				const held = Promise.withResolvers<Map<string, PluginChoice>>();
				answers.push({ release: held.resolve });
				return held.promise;
			},
		});
		try {
			// The first use's discovery answers at once: later ones are each held in their select.
			const first = plugins.build([], context);
			await waitFor(() => expect(answers).toHaveLength(1));
			answers[0].release(new Map());
			await first;
			const controller = new AbortController();
			const left = rejection(plugins.build([], withAbortSignal(controller.signal, context)));
			await waitFor(() => expect(answers).toHaveLength(2));
			const next = plugins.build([], context);
			controller.abort(new Error("left"));
			expect(String(await left)).toContain("left");
			await waitFor(() => expect(answers).toHaveLength(3));
			const nextChoices = off("a");
			answers[2].release(nextChoices);
			await next;
			expect(plugins.discovery.choices).toBe(nextChoices);
			answers[1].release(new Map());
			await flushed();
			expect(plugins.discovery.choices).toBe(nextChoices);
		} finally {
			plugins.close();
		}
	});

	it("credits the bytes the install's own discovery read, not a later discovery's; a late install of a directory replaced credits nothing there", async () => {
		const npm = await heldNpm();
		const install = npm.install;
		// The package.json edited A to B while npm runs, and a discovery reads B: A's bytes are credited.
		const root = await tempRoot();
		await writePlugin(root, "a", { "worker.ts": "export default {};" }, { dependencies: {} });
		const edited = await selecting([root], { install });
		try {
			await edited.plugins.scripts("worker", context);
			await duringInstall(edited.plugins, "a", npm, async () => {
				await writeFile(
					join(root, "a", "package.json"),
					JSON.stringify({ type: "module", dependencies: { x: "1" } }),
				);
				await edited.plugins.build([], context);
			});
			expect((await marks(edited.plugins)).install).toEqual(["a"]);
		} finally {
			edited.plugins.close();
		}
		// A link flipped from one complete copy to another while the install of the first runs: the second's record stays.
		const linked = await realpath(await tempRoot());
		const copies = await realpath(await tempRoot());
		const [one, two] = [join(copies, "one"), join(copies, "two")];
		await writePlugin(copies, "one", { "worker.ts": "export default {};" }, { version: "1.0.0", dependencies: {} });
		await writePlugin(copies, "two", { "worker.ts": "export default {};" }, { version: "2.0.0", dependencies: {} });
		symlinkSync(one, join(linked, "a"));
		const flipped = await selecting([linked], { install });
		try {
			await flipped.plugins.scripts("worker", context);
			await duringInstall(flipped.plugins, "a", npm, async () => {
				symlinkSync(two, join(linked, "staged"));
				replaceLink(join(linked, "staged"), join(linked, "a"));
				await flipped.plugins.build([], context);
			});
			await flipped.plugins.apply([noHosts], context);
			expect(await marks(flipped.plugins)).toMatchObject({ install: [], dirty: [] });
			expect(flipped.plugins.current("worker")?.[0].plugin.dir).toBe(two);
			await writeFile(
				join(two, "package.json"),
				JSON.stringify({ type: "module", version: "2.0.1", dependencies: {} }),
			);
			expect((await marks(flipped.plugins)).install).toEqual(["a"]);
		} finally {
			flipped.plugins.close();
		}
	});
});
