// Rollout order, delivery accounting, pending removals, and retry marks.

import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import type { ReloadReport } from "../../../src/host/index.ts";
import type { RolloutHost, RolloutStep } from "../../../src/node/plugins/index.ts";
import { PluginWatcher } from "../../../src/node/plugins/watcher.ts";
import { expectCollected, patchMethod } from "../../support.ts";
import { waitFor } from "../../wait-for.ts";
import {
	A,
	B,
	component,
	itemPlugin,
	noHosts,
	probed,
	reader,
	readerComponent,
	step,
	stoppingStep,
	titled,
} from "./plugins-fixtures.ts";
import { settleFileEvents, tempRoot, writePlugin } from "./support.ts";

describe("rollout", () => {
	/** A step recording its name into `order`, answering `report` for one host (or `hosts`), or rejecting with `error`. */
	const recordedStep = (
		name: string,
		order: string[],
		outcome: { report?: ReloadReport; hosts?: readonly RolloutHost[]; error?: Error },
		kinds: readonly string[] = ["worker"],
	): RolloutStep => ({
		name,
		kinds,
		reload: async () => {
			order.push(name);
			if (outcome.error !== undefined) {
				throw outcome.error;
			}
			return { hosts: outcome.hosts ?? [{ kind: "reloaded", host: name, report: outcome.report ?? report([]) }] };
		},
	});
	const report = (failed: readonly string[]): ReloadReport => ({
		plugins: { added: [], changed: [], removed: [] },
		failed: failed.map((plugin) => ({ plugin, error: new Error("x") })),
		objects: [],
	});

	it("runs the steps in order, clears the marks of plugins applied on every step, keeps a plugin failed on any", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		await itemPlugin(root, "b", "b1");
		const { plugins } = await component(root);
		await plugins.scripts("worker", context);
		await writeFile(join(root, "a", "worker.ts"), "// a\n");
		await writeFile(join(root, "b", "worker.ts"), "// b\n");
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["a", "b"] }));
		const built = await plugins.build(["a", "b"], context);
		const order: string[] = [];
		const result = await plugins.rollout(
			[
				recordedStep("server", order, { report: report([]) }),
				recordedStep("worker", order, { report: report(["b"]) }),
			],
			built,
			context,
		);
		expect([order, result.stopped, result.steps.map(({ name }) => name)]).toEqual([
			["server", "worker"],
			undefined,
			["server", "worker"],
		]);
		expect(plugins.state.value).toMatchObject({ dirty: ["b"] });
		plugins.close();
	});

	it("counts a host's error as the step's built plugins failing there; a host stopped cleanly dirties nothing (D12)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		await itemPlugin(root, "b", "b1");
		const { plugins } = await component(root);
		await plugins.scripts("worker", context);
		await writeFile(join(root, "a", "worker.ts"), "// a\n");
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["a"] }));
		const stopped: RolloutHost[] = [{ kind: "stopped", host: "session|S1" }];
		await plugins.rollout(
			[recordedStep("workers", [], { hosts: stopped })],
			await plugins.build(["a"], context),
			context,
		);
		expect(plugins.state.value).toMatchObject({ dirty: [] });
		await writeFile(join(root, "a", "worker.ts"), "// a again\n");
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["a"] }));
		const crashed: RolloutHost[] = [
			{ kind: "reloaded", host: "session|S1", report: report([]) },
			{ kind: "failed", host: "session|S2", error: new Error("crashed") },
		];
		await plugins.rollout(
			[recordedStep("workers", [], { hosts: crashed })],
			await plugins.build(["a"], context),
			context,
		);
		expect(plugins.state.value).toMatchObject({ dirty: ["a"] });
		plugins.close();
	});

	it("keeps dirty a plugin whose built kind no step shipped", async () => {
		const root = await tempRoot();
		await writePlugin(root, "a", { "worker.ts": "export default { setup: () => {} };", "server.ts": "" });
		const { plugins } = await component(root);
		await plugins.scripts("worker", context);
		await plugins.scripts("server", context);
		await writeFile(join(root, "a", "worker.ts"), "export default { setup: () => {} }; // edited\n");
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["a"] }));
		const built = await plugins.build(["a"], context);
		await plugins.rollout([recordedStep("worker", [], { report: report([]) })], built, context);
		expect(plugins.state.value).toMatchObject({ dirty: ["a"] });
		await plugins.rollout(
			[
				recordedStep("worker", [], { report: report([]) }),
				recordedStep("server", [], { report: report([]) }, ["server"]),
			],
			built,
			context,
		);
		expect(plugins.state.value).toMatchObject({ dirty: [] });
		plugins.close();
	});

	it("stops at a step that rejects, clearing no mark; a change during the build keeps its mark", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins } = await component(root);
		await plugins.scripts("worker", context);
		await writeFile(join(root, "a", "worker.ts"), "// 1\n");
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ dirty: ["a"] }));
		const built = await plugins.build(["a"], context);
		const order: string[] = [];
		const stopped = await plugins.rollout(
			[
				recordedStep("server", order, { error: new Error("closed") }),
				recordedStep("worker", order, { report: report([]) }),
			],
			built,
			context,
		);
		expect(order).toEqual(["server"]);
		expect(stopped.stopped).toMatchObject({ step: "server", error: { message: "closed" } });
		expect(plugins.state.value).toMatchObject({ dirty: ["a"] });
		// Saved again after the build: applied, the mark stays (the build did not include the new content).
		const later = await plugins.build(["a"], context);
		await writeFile(join(root, "a", "worker.ts"), "// 2\n");
		await settleFileEvents();
		await waitFor(async () => {
			await plugins.rollout([recordedStep("server", [], { report: report([]) })], later, context);
			expect(plugins.state.value).toMatchObject({ dirty: ["a"] });
		});
		plugins.close();
	});
});

describe("pending changes after partial delivery", () => {
	it("keeps a plugin dirty after a rollout that stopped once a step shipped its build, a revert to what ran before too (B-1)", async () => {
		const { plugins, write, marks, shows } = await probed({ "a/worker.ts": A });
		await plugins.scripts("worker", context);
		write("a/worker.ts", B);
		const result = await plugins.apply([step("worker"), stoppingStep("worker", "again")], context);
		expect(result.stopped?.step).toBe("again");
		expect(shows()).toEqual({ a: "VALUE_B" });
		write("a/worker.ts", A);
		expect((await marks()).dirty).toEqual(["a"]);
		plugins.close();
	});

	it("keeps a plugin dirty after a copy of its build was rolled out: what runs of it is not known (B-1)", async () => {
		const { plugins, write, marks, shows } = await probed({ "a/worker.ts": A });
		await plugins.scripts("worker", context);
		write("a/worker.ts", B);
		const built = await plugins.build(["a"], context);
		await plugins.rollout([step("worker")], structuredClone(built), context);
		expect(shows()).toEqual({ a: "VALUE_B" });
		write("a/worker.ts", A);
		expect((await marks()).dirty).toEqual(["a"]);
		plugins.close();
	});

	it("lists a removed plugin as dirty while a kind's set still holds it, and ships its removal at the next apply (B-2)", async () => {
		const { plugins, drop, marks, shows } = await probed({ "a/server.ts": A, "a/worker.ts": A });
		await plugins.scripts("worker", context);
		await plugins.scripts("server", context);
		drop("a");
		expect((await plugins.apply([stoppingStep("server"), step("worker")], context)).stopped?.step).toBe("server");
		expect((await marks()).dirty).toEqual(["a"]);
		await plugins.apply([step("server"), step("worker")], context);
		expect([shows("server"), shows("worker")]).toEqual([{}, {}]);
		expect((await marks()).dirty).toEqual([]);
		plugins.close();
	});

	it("ships the removal of a plugin an install's discovery found gone at the next apply (B-2)", async () => {
		const { plugins, drop, shows } = await probed({ "a/worker.ts": A, "b/worker.ts": A, "b/package.json": "{}" });
		await plugins.scripts("worker", context);
		drop("a");
		await plugins.installDependencies("b", context);
		await plugins.apply([step("worker")], context);
		expect(shows()).toEqual({ b: "VALUE_A" });
		plugins.close();
	});

	it("keeps another kind's install rebuild and failed build through a kind's first set (B-3)", async () => {
		const installed = await probed({ "a/package.json": "{}", "a/server.ts": A, "a/worker.ts": A });
		await installed.plugins.scripts("server", context);
		await installed.plugins.installDependencies("a", context);
		expect((await installed.marks()).dirty).toEqual(["a"]);
		await installed.plugins.scripts("worker", context);
		expect((await installed.marks()).dirty).toEqual(["a"]);
		installed.plugins.close();
		const failing = await probed({ "a/server.ts": "this is not valid", "a/worker.ts": A });
		await failing.plugins.scripts("server", context);
		expect((await failing.marks()).dirty).toEqual(["a"]);
		await failing.plugins.scripts("worker", context);
		expect((await failing.marks()).dirty).toEqual(["a"]);
		failing.plugins.close();
	});

	it("keeps its marks at the close and lets go of every build start's layout (should)", async () => {
		const { plugins } = await probed({ "a/worker.ts": A });
		let layout: WeakRef<object> | undefined;
		patchMethod(
			PluginWatcher.prototype,
			"building",
			(building) =>
				async function (this: PluginWatcher, plugin, ctx) {
					const start = await building.call(this, plugin, ctx);
					layout = new WeakRef(start.layout);
					return start;
				},
		);
		await plugins.scripts("worker", context);
		await plugins.build([], context);
		plugins.close();
		expect(plugins.state.value.dirty).toEqual([]);
		assert(layout !== undefined);
		await expectCollected(layout);
		expect(plugins.current("worker")).toHaveLength(1);
	});

	it("keeps a removal its only kind's set dropped dirty when the step stops, names it removed until delivered, then forgets it", async () => {
		const { plugins, drop, marks } = await probed({ "a/worker.ts": A });
		await plugins.scripts("worker", context);
		const watcher = plugins.state;
		assert(watcher instanceof PluginWatcher);
		const tracked = watcher.tracked;
		drop("a");
		const stopping: RolloutStep = {
			...step("worker"),
			reload: async () => {
				throw new Error("test: the step stopped");
			},
		};
		expect((await plugins.apply([stopping], context)).stopped).toBeDefined();
		expect((await marks()).dirty).toEqual(["a"]);
		const next = await plugins.build([], context);
		expect(next.removed).toEqual(["a"]);
		await plugins.rollout([step("worker")], next, context);
		expect((await marks()).dirty).toEqual([]);
		expect(watcher.tracked).toBeLessThan(tracked);
		plugins.close();
	});

	it("keeps a removal a host failed to take dirty and named removed by the next build", async () => {
		const { plugins, drop, marks } = await probed({ "a/worker.ts": A });
		await plugins.scripts("worker", context);
		drop("a");
		const failing: RolloutStep = {
			...step("worker"),
			reload: async () => ({ hosts: [{ kind: "failed", host: "w1", error: new Error("test: delivery failed") }] }),
		};
		await plugins.apply([failing], context);
		expect((await marks()).dirty).toEqual(["a"]);
		expect((await plugins.build([], context)).removed).toEqual(["a"]);
		plugins.close();
	});

	it("builds a reader of a plugin directory an install's discovery found gone, though no one names it", async () => {
		const { plugins, drop, marks } = await probed({
			"polls/server.ts": A,
			"polls/sub/contract.ts": B,
			"reader/worker.ts": 'export { default } from "../polls/sub/contract.ts";',
			"other/worker.ts": A,
			"other/package.json": "{}",
		});
		await plugins.scripts("server", context);
		await plugins.scripts("worker", context);
		drop("polls/server.ts");
		await plugins.installDependencies("other", context);
		await marks();
		const next = await plugins.build([], context);
		expect(next.removed).toEqual(["polls"]);
		expect(next.facets.map(({ plugin }) => plugin)).toContain("reader");
		plugins.close();
	});

	it("collects an old discovery after scripts that copied nothing leave the current set", async () => {
		const { plugins, write, drop } = await probed({ "keep/worker.ts": A });
		try {
			await plugins.apply([step("worker")], context);
			const old = new WeakRef(plugins.discovery);
			drop("keep");
			write("other/worker.ts", A);
			await plugins.apply([step("worker")], context);
			write("third/worker.ts", A);
			await plugins.apply([step("worker")], context);
			expect(plugins.current("worker")?.map(({ plugin }) => plugin.name)).toEqual(["other", "third"]);
			await expectCollected(old);
		} finally {
			plugins.close();
		}
	});

	/** A step of `kind` whose hosts answer as `hosts` gives. */
	const hosts = (kind: string, given: readonly RolloutHost[]): RolloutStep => ({
		...step(kind),
		reload: async () => ({ hosts: given }),
	});
	const failing: RolloutHost = { kind: "failed", host: "w1", error: new Error("test: delivery failed") };

	const report: ReloadReport = { plugins: { added: [], changed: [], removed: [] }, failed: [], objects: [] };
	const fine: RolloutHost = { kind: "reloaded", host: "w2", report };

	it("keeps the removal of a plugin that never ran everywhere pending when its delivery fails", async () => {
		const { plugins, write, at, marks } = await probed({});
		await plugins.scripts("worker", context);
		write("a/worker.ts", A);
		const added: ReloadReport = { plugins: { added: ["a"], changed: [], removed: [] }, failed: [], objects: [] };
		const loaded: RolloutHost = { kind: "reloaded", host: "w2", report: added };
		await plugins.apply([hosts("worker", [loaded]), hosts("worker", [failing])], context);
		expect((await marks()).dirty).toEqual(["a"]);
		rmSync(at("a"), { recursive: true });
		await plugins.apply([hosts("worker", [failing, { kind: "stopped", host: "w2" }])], context);
		expect((await marks()).dirty).toEqual(["a"]);
		expect((await plugins.build([], context)).removed).toEqual(["a"]);
		plugins.close();
	});

	it("keeps nothing pending for a plugin no host ever took: its removal is no change once shipped", async () => {
		const { plugins, write, at, marks } = await probed({});
		await plugins.scripts("worker", context);
		write("a/worker.ts", A);
		await plugins.apply([hosts("worker", [failing])], context);
		expect((await marks()).dirty).toEqual(["a"]);
		rmSync(at("a"), { recursive: true });
		await plugins.apply([hosts("worker", [failing])], context);
		expect((await marks()).dirty).toEqual([]);
		expect((await plugins.build([], context)).removed).toEqual([]);
		plugins.close();
	});

	it("keeps the removal of one facet a host took pending while its delivery fails, the plugin still discovered", async () => {
		const { plugins, write, at, marks } = await probed({});
		await plugins.scripts("worker", context);
		await plugins.scripts("server", context);
		write("a/worker.ts", A);
		write("a/server.ts", A);
		await plugins.apply([step("server"), hosts("worker", [fine]), hosts("worker", [failing])], context);
		expect((await marks()).dirty).toEqual(["a"]);
		rmSync(at("a/worker.ts"));
		await plugins.apply([step("server"), hosts("worker", [failing, { kind: "stopped", host: "w2" }])], context);
		expect((await marks()).dirty).toEqual(["a"]);
		expect(Object.keys((await plugins.build(["a"], context)).plugins)).toEqual(["a"]);
		plugins.close();
	});

	it("keeps no facet no host took, though a later step stopped the rollout", async () => {
		const { plugins, write, at, marks } = await probed({});
		await plugins.scripts("worker", context);
		await plugins.scripts("server", context);
		write("a/worker.ts", A);
		const stopping: RolloutStep = {
			...step("server"),
			reload: async () => {
				throw new Error("test: the step stopped");
			},
		};
		expect((await plugins.apply([hosts("worker", [failing]), stopping], context)).stopped).toBeDefined();
		rmSync(at("a"), { recursive: true });
		await plugins.apply([step("server"), hosts("worker", [failing])], context);
		expect((await marks()).dirty).toEqual([]);
		expect((await plugins.build([], context)).removed).toEqual([]);
		plugins.close();
	});

	it("forgets a superseded facet that was removed before any host took it", async () => {
		const superseded = await probed({});
		await superseded.plugins.scripts("worker", context);
		await superseded.plugins.scripts("server", context);
		superseded.write("a/worker.ts", A);
		let shipped = -1;
		await superseded.plugins.apply(
			[
				{
					...step("server"),
					reload: async () => {
						await superseded.plugins.build(["a"], context);
						return { hosts: [] };
					},
				},
				{
					...step("worker"),
					reload: async (built) => {
						shipped = built.facets.length;
						return { hosts: [fine] };
					},
				},
			],
			context,
		);
		expect(shipped).toBe(0);
		rmSync(superseded.at("a"), { recursive: true });
		await superseded.plugins.apply([hosts("worker", [failing])], context);
		expect((await superseded.marks()).dirty).toEqual([]);
		superseded.plugins.close();
	});

	it("reads each host's failures once, whatever the plugins shipped", async () => {
		const { plugins, write } = await probed({});
		await plugins.scripts("worker", context);
		let reads = 0;
		const failures = Array.from({ length: 20 }, (_, index) => {
			write(`p${index}/worker.ts`, A);
			return {
				get plugin() {
					reads++;
					return `p${index}`;
				},
				error: new Error("test: failed"),
			};
		});
		const failingAll: RolloutHost = { kind: "reloaded", host: "w1", report: { ...report, failed: failures } };
		await plugins.apply([hosts("worker", [failingAll])], context);
		expect(reads).toBeLessThanOrEqual(2 * failures.length);
		plugins.close();
	});

	it("keeps nothing pending for a failed build that never had a script, whichever way its rollout went", async () => {
		const stopping: RolloutStep = {
			...step("worker"),
			reload: async () => {
				throw new Error("test: the step stopped");
			},
		};
		const serverFailing: RolloutStep = {
			...step("server"),
			reload: async () => ({ hosts: [{ kind: "failed", host: "s1", error: new Error("test: delivery failed") }] }),
		};
		for (const steps of [[stopping], [step("worker"), serverFailing], [step("worker")]]) {
			const { plugins, at, marks } = await probed({});
			await plugins.scripts("worker", context);
			await plugins.scripts("server", context);
			mkdirSync(at("a"), { recursive: true });
			writeFileSync(at("a/worker.ts"), "this is not valid");
			if (steps.length > 1) {
				writeFileSync(at("a/server.ts"), A);
			}
			await plugins.apply(steps, context);
			expect(plugins.current("worker")?.[0]?.built.kind).toBe("failed");
			rmSync(at("a"), { recursive: true });
			await plugins.apply([hosts("worker", [failing]), step("server")], context);
			expect((await marks()).dirty).toEqual([]);
			expect((await plugins.build([], context)).removed).toEqual([]);
			plugins.close();
		}
	});
});

describe("build failures without a running host", () => {
	it("keeps a failed reader dirty where no host reported its failure (a step without running hosts)", async () => {
		const a = await tempRoot();
		const polls = await writePlugin(a, "polls", { "contract.ts": titled("VALUE_FIRST") });
		await writePlugin(a, "reader", { "worker.ts": reader });
		const { plugins } = await readerComponent(a);
		await plugins.scripts("worker", context);
		rmSync(polls, { recursive: true });
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.dirty).toEqual(["reader"]));
		const built = await plugins.build(plugins.state.value.dirty, context);
		expect(built.facets.map(({ plugin, kind }) => [plugin, kind])).toEqual([["reader", "failed"]]);
		const rolled = await plugins.rollout([noHosts], built, context);
		expect(rolled.steps).toEqual([{ name: "workers", hosts: [] }]);
		expect(plugins.state.value.dirty).toEqual(["reader"]);
		plugins.close();
	});
});
