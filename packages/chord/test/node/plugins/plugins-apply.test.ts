// Apply serialization, cancellation and overlapping builds across component entry points.

import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay, setImmediate as immediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "../../../src/context/index.ts";
import { createPlugins, type Plugins, type RolloutStep } from "../../../src/node/plugins/index.ts";
import { PluginWatcher } from "../../../src/node/plugins/watcher.ts";
import { deferred, patchMethod, rejection } from "../../support.ts";
import { waitFor } from "../../wait-for.ts";
import {
	component,
	itemPlugin,
	itemSource,
	NO_PAGES,
	noHosts,
	reader,
	readerComponent,
	readerOf,
	recordingSteps,
	showsOf,
	titled,
	WEB,
	webOf,
} from "./plugins-fixtures.ts";
import {
	builds,
	deaf,
	holdRead,
	io,
	type mockBuild,
	type mockFileReads,
	type mockFs,
	reads,
	statGate,
} from "./plugins-io.ts";
import { HOST_PACKAGES, kindsOf, settleFileEvents, tempRoot, writePlugin } from "./support.ts";

vi.mock("node:fs", async (original) => {
	const { mockFs: wrap } = await vi.importActual<{ mockFs: typeof mockFs }>("./plugins-io.ts");
	return wrap(await original());
});

vi.mock("node:fs/promises", async (original) => {
	const { mockFileReads: wrap } = await vi.importActual<{ mockFileReads: typeof mockFileReads }>("./plugins-io.ts");
	return wrap(await original());
});

vi.mock("../../../src/node/plugins/build.ts", async (original) => {
	const { mockBuild: wrap } = await vi.importActual<{ mockBuild: typeof mockBuild }>("./plugins-io.ts");
	return wrap(await original());
});

describe("apply (round 2 of the perf pass, ERNDL-1060)", () => {
	/** A step that waits for `held` once it began (`began` resolves), then reloads no host. */
	const heldStep = (began: () => void, held: Promise<void>): RolloutStep => ({
		name: "held",
		kinds: ["worker"],
		reload: async () => {
			began();
			await held;
			return { hosts: [] };
		},
	});

	it("builds and rolls out one apply at a time: a call starts its verify and build once the previous apply ended", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins } = await component(root);
		const began = deferred();
		const held = deferred();
		const first = plugins.apply([heldStep(began.resolve, held.promise)], context);
		await began.promise;
		// Its turn starts with its verify, then its build.
		// This file runs in its own module graph without `restoreMocks`: the spy on the prototype is undone here.
		const verify = vi.spyOn(PluginWatcher.prototype, "verify");
		try {
			const second = plugins.apply([], context);
			await immediate();
			expect(verify).not.toHaveBeenCalled();
			held.resolve();
			expect((await first).stopped).toBeUndefined();
			expect((await second).stopped).toBeUndefined();
			expect(verify).toHaveBeenCalledTimes(1);
		} finally {
			verify.mockRestore();
			held.resolve();
			plugins.close();
		}
	});

	it("lets a queued caller stop waiting (Astra): its apply builds nothing, the next one waits for the first", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins } = await component(root);
		const began = deferred();
		const held = deferred();
		const first = plugins.apply([heldStep(began.resolve, held.promise)], context);
		await began.promise;
		// Its turn starts with its verify, then its build.
		const verify = vi.spyOn(PluginWatcher.prototype, "verify");
		try {
			const controller = new AbortController();
			const second = plugins.apply([], withAbortSignal(controller.signal, context));
			controller.abort(new Error("the caller left"));
			expect(await rejection(second)).toMatchObject({ message: "the caller left" });
			const third = plugins.apply([], context);
			await immediate();
			expect(verify).not.toHaveBeenCalled();
			held.resolve();
			await first;
			expect((await third).stopped).toBeUndefined();
			expect(verify).toHaveBeenCalledTimes(1);
		} finally {
			verify.mockRestore();
			plugins.close();
		}
	});
});

describe("apply sweeps and close boundaries", () => {
	/** Whether plugin `name`'s current worker script shows `label`. */
	const shows = (plugins: Plugins, name: string, label: string) => {
		const built = plugins.current("worker")?.find(({ plugin }) => plugin.name === name)?.built;
		return built?.kind === "script" && built.source.includes(JSON.stringify(label));
	};

	it("builds a plugin file saved just before the apply, with no event-loop turn between (Astra, round 2, must 1)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins } = await component(root);
		await plugins.scripts("worker", context);
		await plugins.apply([noHosts], context);
		writeFileSync(join(root, "a", "worker.ts"), itemSource("a", "a2"));
		const rolled = await plugins.apply([noHosts], context);
		expect(rolled.stopped).toBeUndefined();
		expect(shows(plugins, "a", "a2")).toBe(true);
		plugins.close();
	});

	it("rebuilds a plugin whose .txt file (esbuild's default loader) changed with no event: the sweep reads it", async () => {
		await deaf(async () => {
			const root = await tempRoot();
			await writePlugin(root, "a", {
				"web.ts": 'import message from "./message.txt";\nexport const shown = message;',
				"message.txt": "first_message",
			});
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const code = async () => {
				const built = (await plugins.scripts("web", context))[0].built;
				return built.kind === "script" ? built.source : built.errors.join("; ");
			};
			expect(await code()).toContain("first_message");
			await writeFile(join(root, "a", "message.txt"), "other_message");
			await plugins.apply([NO_PAGES], context);
			expect(await code()).toContain("other_message");
			plugins.close();
		});
	});

	it("answers a base file saved just before the apply, with no event-loop turn between", async () => {
		const root = await tempRoot();
		const base = await realpath(await tempRoot());
		const file = join(base, "api.ts");
		await writeFile(file, "export const v = 1;");
		await settleFileEvents();
		const plugins = createPlugins(
			{ roots: [root], base: [base], kinds: kindsOf(HOST_PACKAGES), onError: () => {} },
			context,
		);
		await settleFileEvents();
		expect((await plugins.apply([noHosts], context)).restartNeeded).toEqual([]);
		writeFileSync(file, "export const v = 2;");
		expect((await plugins.apply([noHosts], context)).restartNeeded).toEqual([file]);
		plugins.close();
	});

	it("answers once its rollout ran, also when its caller aborted during the last step (round 2, should 1)", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const { plugins } = await component(root);
		const controller = new AbortController();
		const leaving: RolloutStep = {
			name: "workers",
			kinds: ["worker"],
			reload: async () => {
				controller.abort(new Error("the caller left"));
				return { hosts: [] };
			},
		};
		const rolled = await plugins.apply([leaving], withAbortSignal(controller.signal, context));
		expect(rolled).toMatchObject({ stopped: undefined, restartNeeded: [] });
		plugins.close();
	});

	it("rebuilds a facet whose shared input another facet already read anew (Astra, round 3, must 2)", async () => {
		await deaf(async () => {
			const root = await tempRoot();
			const dir = await writePlugin(root, "a", {
				"web.ts": 'export { v as default } from "./common.ts";',
				"worker.ts": 'export { v as default } from "./common.ts";',
				"common.ts": 'export const v = "old_123";',
			});
			const plugins = createPlugins(
				{
					roots: [root],
					kinds: {
						web: { platform: "browser", hostPackages: [] },
						worker: { platform: "node", hostPackages: [] },
					},
					onError: () => {},
				},
				context,
			);
			try {
				expect(await webOf(plugins)).toContain("old_123");
				writeFileSync(join(dir, "common.ts"), 'export const v = "new_456";');
				const worker = (await plugins.scripts("worker", context)).at(0)?.built;
				assert(worker?.kind === "script");
				expect(worker.source).toContain("new_456");
				await plugins.apply([{ ...NO_PAGES, kinds: ["web", "worker"] }], context);
				expect(await webOf(plugins)).toContain("new_456");
			} finally {
				plugins.close();
			}
		});
	});

	it("runs no rollout step once closed while its build ran (Astra, round 3, must 5)", async () => {
		const root = await realpath(await tempRoot());
		const dir = await writePlugin(root, "a", { "web.ts": "export default 1;" });
		const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
		await plugins.scripts("web", context);
		await writeFile(join(dir, "web.ts"), "export default 2;");
		let ran = 0;
		const counting: RolloutStep = {
			...NO_PAGES,
			reload: async () => {
				ran++;
				return { hosts: [] };
			},
		};
		holdRead(join(dir, "web.ts"));
		try {
			const applied = rejection(plugins.apply([counting], context));
			await reads.reached.promise;
			plugins.close();
			reads.resume.resolve(undefined);
			assert((await applied) instanceof Error);
			expect(ran).toBe(0);
		} finally {
			reads.resume.resolve(undefined);
			plugins.close();
		}
	});

	it("runs no rollout step once closed while its sweep looked (Astra, round 3, must 5)", async () => {
		const root = await realpath(await tempRoot());
		await writePlugin(root, "a", { "web.ts": "export default 1;" });
		const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
		await plugins.scripts("web", context);
		const gate = statGate(root);
		let ran = 0;
		const counting: RolloutStep = {
			...NO_PAGES,
			reload: async () => {
				ran++;
				return { hosts: [] };
			},
		};
		try {
			const applied = rejection(plugins.apply([counting], context));
			await gate.entered;
			plugins.close();
			assert((await Promise.race([applied, delay(150, "held")])) instanceof Error);
			gate.release();
			await delay(50);
			expect(ran).toBe(0);
		} finally {
			gate.release();
			plugins.close();
		}
	});

	it("rebuilds at the next apply a file saved during a slow first build, after the build read it (Opus, Astra 3, round 4)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "p", {
				"web.ts": 'export { v as default } from "./data.ts";',
				"data.ts": 'export const v = "old_123";',
			});
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			holdRead(join(dir, "data.ts"));
			try {
				const first = webOf(plugins);
				await reads.reached.promise;
				writeFileSync(join(dir, "data.ts"), 'export const v = "new_456";');
				reads.resume.resolve(undefined);
				expect(await first).toContain("old_123");
				await plugins.apply([NO_PAGES], context);
				expect(await webOf(plugins)).toContain("new_456");
			} finally {
				reads.resume.resolve(undefined);
				plugins.close();
			}
		});
	});

	it("takes a package.json saved while discovery read it for a change: the hash is of the bytes parsed (Astra 2, round 4)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "p", { "web.ts": "export default 1;" });
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			holdRead(join(dir, "package.json"));
			try {
				const first = plugins.scripts("web", context);
				await reads.reached.promise;
				writeFileSync(
					join(dir, "package.json"),
					JSON.stringify({ type: "module", dependencies: { marked: "1.0.0" } }),
				);
				reads.resume.resolve(undefined);
				expect((await first)[0].plugin.package?.dependencies).toEqual([]);
				await plugins.apply([NO_PAGES], context);
				// The plugin builds as before (its package's folder is the same): only its record and install mark change.
				expect(plugins.discovery.plugins[0].package?.dependencies).toEqual(["marked"]);
				expect(plugins.state.value.install).toEqual(["p"]);
			} finally {
				reads.resume.resolve(undefined);
				plugins.close();
			}
		});
	});

	it("starts no build once closed while its discovery ran (round 4)", async () => {
		const root = await realpath(await tempRoot());
		await writePlugin(root, "a", { "web.ts": "export default 1;" });
		await settleFileEvents();
		const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
		await plugins.scripts("web", context);
		await settleFileEvents();
		const added = await writePlugin(root, "b", { "web.ts": "export default 2;" });
		await waitFor(() => expect(plugins.state.value).toMatchObject({ set: true }));
		holdRead(join(added, "package.json"));
		try {
			const applied = rejection(plugins.apply([NO_PAGES], context));
			await reads.reached.promise;
			plugins.close();
			reads.resume.resolve(undefined);
			assert((await applied) instanceof Error);
			expect(reads.counts.get(join(added, "web.ts")) ?? 0).toBe(0);
		} finally {
			reads.resume.resolve(undefined);
			plugins.close();
		}
	});

	it("registers nothing from a build that ends after the close (Astra 6, round 4)", async () => {
		const root = await realpath(await tempRoot());
		const dir = await writePlugin(root, "p", {
			"web.ts": 'export { v as default } from "./data.ts";',
			"data.ts": "export const v = 1;",
		});
		const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
		// The component's marks are its watcher's.
		const watcher = plugins.state;
		assert(watcher instanceof PluginWatcher);
		holdRead(join(dir, "data.ts"));
		try {
			const applied = rejection(plugins.apply([NO_PAGES], context));
			await reads.reached.promise;
			plugins.close();
			expect(watcher.tracked).toBe(0);
			reads.resume.resolve(undefined);
			assert((await applied) instanceof Error);
			expect(watcher.tracked).toBe(0);
		} finally {
			reads.resume.resolve(undefined);
			plugins.close();
		}
	});

	it("reads a plugin file that is also a new base source once per apply (Astra 6, round 5)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const plugins = createPlugins(
				{
					roots: [root],
					base: [root],
					kinds: WEB,
					onError: () => {},
				},
				context,
			);
			try {
				const dir = await writePlugin(root, "p", { "web.ts": "export default 1;" });
				const file = join(dir, "web.ts");
				// Older than the racy window: a scan between the clear and the apply's verify (a new watch's) reads it not.
				const old = new Date(Date.now() - 3_600_000);
				utimesSync(file, old, old);
				await plugins.scripts("web", context);
				reads.opens.clear();
				expect((await plugins.apply([NO_PAGES], context)).restartNeeded).toContain(file);
				expect(reads.opens.get(file)).toBe(1);
			} finally {
				plugins.close();
			}
		});
	});

	it("holds nothing from a discovery that ends after the close: a linked plugin's tree is not watched (Astra 5, round 5)", async () => {
		const root = await realpath(await tempRoot());
		// Linked from outside the root: a discovery that knows it watches its directory as a tree of its own.
		const dir = await writePlugin(await realpath(await tempRoot()), "p", {
			"web.ts": "export default 1;",
		});
		symlinkSync(dir, join(root, "p"), "dir");
		const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
		// The component's marks are its watcher's.
		const watcher = plugins.state;
		assert(watcher instanceof PluginWatcher);
		holdRead(join(dir, "package.json"));
		try {
			const applied = rejection(plugins.apply([NO_PAGES], context));
			await reads.reached.promise;
			plugins.close();
			expect(watcher.tracked).toBe(0);
			reads.resume.resolve(undefined);
			assert((await applied) instanceof Error);
			expect(watcher.tracked).toBe(0);
		} finally {
			reads.resume.resolve(undefined);
			plugins.close();
		}
	});

	it("takes a descriptor of the watcher's limiter for every discovery call: none while eight are held (Astra T256)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const base = await realpath(await tempRoot());
			await writePlugin(root, "p", { "web.ts": "export default 1;" });
			const files = Array.from({ length: 8 }, (_, index) => join(base, `${index}.ts`));
			for (const file of files) {
				writeFileSync(file, "x");
			}
			const plugins = createPlugins({ roots: [root], base: files, kinds: WEB, onError: () => {} }, context);
			let gates: ReturnType<typeof statGate>[] = [];
			try {
				await plugins.scripts("web", context);
				await plugins.changedBase(context);
				// The base files' stats of the next verify hold the limiter's eight descriptors.
				gates = files.map(statGate);
				const answer = plugins.changedBase(context);
				await Promise.all(gates.map(({ entered }) => entered));
				io.touched.length = 0;
				const built = plugins.build([], context);
				await delay(120);
				expect(io.touched.filter((path) => path.startsWith(root))).toEqual([]);
				for (const gate of gates) {
					gate.release();
				}
				await Promise.all([answer, built]);
				expect(io.touched.some((path) => path.startsWith(root))).toBe(true);
			} finally {
				for (const gate of gates) {
					gate.release();
				}
				plugins.close();
			}
		});
	});

	it.each(["apply", "build"] as const)(
		"rejects a %s closed during discovery and starts no more filesystem calls",
		async (operation) => {
			await deaf(async () => {
				const root = await realpath(await tempRoot());
				const dir = await writePlugin(root, "p", { "web.ts": "export default 1;" });
				await writePlugin(root, "q", { "web.ts": "export default 2;" });
				const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
				try {
					await plugins.scripts("web", context);
					holdRead(join(dir, "package.json"));
					const waiting = rejection(
						operation === "apply" ? plugins.apply([NO_PAGES], context) : plugins.build([], context),
					);
					await reads.reached.promise;
					plugins.close();
					expect(String(await waiting)).toContain("plugins: the component closed");
					io.touched.length = 0;
					reads.resume.resolve(undefined);
					await delay(50);
					expect(io.touched).toEqual([]);
				} finally {
					reads.resume.resolve(undefined);
					plugins.close();
				}
			});
		},
	);
});

describe("current sets (slice 10 D11)", () => {
	it("scripts(kind): built on first use; a build changes no set; a rollout applies it right before a step of its kind", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		await writePlugin(root, "b", { "server.ts": "export default { setup: () => {} };" });
		const { plugins } = await component(root);
		const digests = async () =>
			(await plugins.scripts("worker", context)).map(({ plugin, built }) => [
				plugin.name,
				built.kind === "script" ? built.digest.slice(0, 8) : built.kind,
			]);
		const first = await digests();
		expect(first.map(([name]) => name)).toEqual(["a"]);
		await itemPlugin(root, "a", "a2");
		const built = await plugins.build(["a"], context);
		expect(await digests()).toEqual(first);
		const rejecting: RolloutStep = {
			name: "server",
			kinds: ["server"],
			reload: async () => {
				throw new Error("closed");
			},
		};
		const shipped: RolloutStep = { name: "workers", kinds: ["worker"], reload: async () => ({ hosts: [] }) };
		await plugins.rollout([rejecting, shipped], built, context);
		expect(await digests()).toEqual(first);
		await plugins.rollout([shipped], built, context);
		expect(await digests()).not.toEqual(first);
		plugins.close();
	});

	it("first uses at once share one making: each facet is built once, not once per caller (Astra S4)", async () => {
		const root = await tempRoot();
		for (const dir of ["a", "b", "c"]) {
			await itemPlugin(root, dir, dir);
		}
		const { plugins } = await component(root);
		const before = builds.count;
		// A server's start resuming eight working sessions: each worker's start asks for the worker set at once.
		const sets = await Promise.all(Array.from({ length: 8 }, () => plugins.scripts("worker", context)));
		expect(builds.count - before).toBe(3);
		for (const set of sets) {
			expect(set.map(({ built }) => built)).toEqual(sets[0].map(({ built }) => built));
		}
		plugins.close();
	});

	it("forgets a first making that failed: the next use makes the set again", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a");
		const { plugins } = await component(root);
		builds.fail = true;
		await expect(plugins.scripts("worker", context)).rejects.toThrow("the build service is gone");
		expect((await plugins.scripts("worker", context)).map(({ plugin }) => plugin.name)).toEqual(["a"]);
		plugins.close();
	});

	// Opus S5 and Astra S1, review round 3 of ERNDL-954: the making ran in the first caller's context, so one start going
	// away failed every start waiting for the same first build, and a waiter going away kept its abort listener.
	it.each(["first", "second"] as const)(
		"aborting the %s first-use caller leaves the other caller and its abort listener alone",
		async (position) => {
			const root = await tempRoot();
			await itemPlugin(root, "a", "a");
			const { plugins } = await component(root);
			try {
				const gone = new AbortController();
				const staying = new AbortController();
				const waiting = withAbortSignal(gone.signal, context);
				const healthy = withAbortSignal(staying.signal, context);
				const [one, two] =
					position === "first"
						? [plugins.scripts("worker", waiting), plugins.scripts("worker", healthy)]
						: [plugins.scripts("worker", healthy), plugins.scripts("worker", waiting)];
				gone.abort(new Error("the hold ended"));
				const [left, stayed] = position === "first" ? [one, two] : [two, one];
				await expect(left).rejects.toThrow("the hold ended");
				expect((await stayed).map(({ plugin }) => plugin.name)).toEqual(["a"]);
				expect(getEventListeners(staying.signal, "abort")).toEqual([]);
			} finally {
				plugins.close();
			}
		},
	);

	// ERNDL-954: with discovery and the builds done already, the making had nothing left to check its abort at.
	it.each(["cold", "cached"] as const)("closing during a %s first use publishes no current set", async (build) => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a");
		const { plugins } = await component(root);
		if (build === "cached") {
			await plugins.build([], context);
		}
		const making = plugins.scripts("worker", context);
		plugins.close();
		await expect(making).rejects.toThrow("plugins: the component closed");
		expect(plugins.current("worker")).toBeUndefined();
	});
});

describe("racing file reads", () => {
	it("keeps a save of a file a build reads for the first time, made before the build ends: the next apply takes it", async () => {
		const a = await tempRoot();
		const polls = await writePlugin(a, "polls", { "contract.ts": titled("VALUE_FIRST") });
		const dir = await writePlugin(a, "reader", { "worker.ts": 'export default "no contract yet";' });
		const { plugins, shows } = await readerComponent(a);
		await plugins.scripts("worker", context);
		await writeFile(join(dir, "worker.ts"), reader);
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.dirty).toEqual(["reader"]));
		holdRead(join(await realpath(polls), "contract.ts"));
		try {
			const first = plugins.apply([noHosts], context);
			await reads.reached.promise;
			// Saved after the build read the contract, before it said what it read: the next apply's verify reads it, the
			// first apply's record naming it.
			await writeFile(join(polls, "contract.ts"), titled("VALUE_SECOND"));
			await settleFileEvents();
			const next = plugins.apply([noHosts], context);
			reads.resume.resolve(undefined);
			await Promise.all([first, next]);
		} finally {
			reads.resume.resolve(undefined);
		}
		expect(shows()).toBe("VALUE_SECOND");
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});
});

describe("builds that overlap, discoveries during builds, replaced directories (ERNDL-1292 round 2, D122)", () => {
	it("marks a first-use build that copied a file of a plugin a discovery during it removed", async () => {
		const a = await tempRoot();
		const polls = await writePlugin(a, "polls", {
			"contract.ts": titled("VALUE_OLD"),
			"server.ts": "export default 1;",
		});
		const dir = await writePlugin(a, "reader", { "worker.ts": reader });
		const { plugins, shows } = await readerComponent(a);
		holdRead(join(await realpath(dir), "worker.ts"));
		try {
			const loading = plugins.scripts("worker", context);
			await reads.reached.promise;
			// The plugin goes, its contract file stays (a file of the root): no file the reader read changes.
			await rm(join(polls, "server.ts"));
			await settleFileEvents();
			await waitFor(() => expect(plugins.state.value.set).toBe(true));
			const applying = plugins.apply([noHosts], context);
			await waitFor(() => expect(plugins.discovery.plugins.map(({ name }) => name)).not.toContain("polls"));
			reads.resume.resolve(undefined);
			await Promise.all([loading, applying]);
		} finally {
			reads.resume.resolve(undefined);
		}
		// Built against the discovery that still had polls: its copy is of a plugin the app no longer has, so it builds
		// again, now copying the root's file.
		expect(shows()).toBe("VALUE_OLD");
		expect(plugins.state.value.dirty).toEqual(["reader"]);
		await plugins.apply([noHosts], context);
		expect(shows()).toBe("VALUE_OLD");
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});

	it("never lets a late first-use build replace the record of a newer build of the same facet", async () => {
		const a = await tempRoot();
		const old = await writePlugin(a, "old", { "contract.ts": titled("VALUE_OLD") });
		const fresh = await writePlugin(a, "new", { "contract.ts": titled("VALUE_NEW") });
		const dir = await writePlugin(a, "reader", { "worker.ts": readerOf("old") });
		const { plugins, shows } = await readerComponent(a);
		const newContract = join(await realpath(fresh), "contract.ts");
		const registered = deferred();
		patchMethod(
			PluginWatcher.prototype,
			"built",
			(real) =>
				async function (this: PluginWatcher, plugin, built, start, ctx) {
					const outcome = await real.call(this, plugin, built, start, ctx);
					if (built.kind === "script" && built.copied.includes(newContract)) {
						registered.resolve();
					}
					return outcome;
				},
		);
		holdRead(join(await realpath(old), "contract.ts"));
		try {
			const loading = plugins.scripts("worker", context);
			await reads.reached.promise;
			await writeFile(join(dir, "worker.ts"), readerOf("new"));
			await settleFileEvents();
			// The kind's first set is not made yet, so nothing of it runs and nothing is dirty: the reader is built by name.
			const rolled = plugins.build(["reader"], context).then((built) => plugins.rollout([noHosts], built, context));
			await registered.promise;
			reads.resume.resolve(undefined);
			await Promise.all([rolled, loading]);
		} finally {
			reads.resume.resolve(undefined);
		}
		expect(shows()).toBe("VALUE_NEW");
		expect(plugins.state.value.dirty).toEqual([]);
		await writeFile(join(fresh, "contract.ts"), titled("VALUE_NEWER"));
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.dirty).toEqual(["reader"]));
		await plugins.apply([noHosts], context);
		expect(shows()).toBe("VALUE_NEWER");
		plugins.close();
	});

	it("never lets a late build of a plugin discovery forgot record what it read", async () => {
		const a = await tempRoot();
		const polls = await writePlugin(a, "polls", { "contract.ts": titled("VALUE_OLD") });
		const dir = await writePlugin(a, "reader", { "worker.ts": reader });
		const { plugins } = await readerComponent(a);
		holdRead(join(await realpath(polls), "contract.ts"));
		try {
			const loading = plugins.scripts("worker", context);
			await reads.reached.promise;
			await rm(join(dir, "worker.ts"));
			await settleFileEvents();
			await waitFor(() => expect(plugins.state.value.set).toBe(true));
			const applying = plugins.apply([noHosts], context);
			await waitFor(() => expect(plugins.discovery.plugins.map(({ name }) => name)).not.toContain("reader"));
			reads.resume.resolve(undefined);
			await Promise.all([loading, applying]);
		} finally {
			reads.resume.resolve(undefined);
		}
		expect(plugins.current("worker")).toEqual([]);
		await writeFile(join(polls, "contract.ts"), titled("VALUE_NEW"));
		await settleFileEvents();
		await plugins.changedBase(context);
		expect(plugins.state.value.dirty).toEqual([]);
		await plugins.apply([noHosts], context);
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});

	it("gives a new reader's failed first build a retry mark: the file it lacked appears, the next apply builds it", async () => {
		const a = await tempRoot();
		const { plugins, shows } = await readerComponent(a);
		await plugins.scripts("worker", context);
		await writePlugin(a, "reader", { "worker.ts": reader });
		await waitFor(() => expect(plugins.state.value.set).toBe(true));
		await settleFileEvents();
		await plugins.apply([noHosts], context);
		expect(shows()).toMatch(/^worker\.ts:1:23: Could not resolve "\.\.\/polls\/contract\.ts"/);
		expect(plugins.state.value.dirty).toEqual(["reader"]);
		await writePlugin(a, "polls", { "contract.ts": titled("VALUE_PLUGIN") });
		await waitFor(() => expect(plugins.state.value.set).toBe(true));
		await settleFileEvents();
		await plugins.apply([noHosts], context);
		expect(shows()).toBe("VALUE_PLUGIN");
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});

	it("never lets apply ship its build of a facet a worker's first use built anew meanwhile, nor leave it clean", async () => {
		const a = await tempRoot();
		const polls = await writePlugin(a, "polls", { "contract.ts": titled("VALUE_SECOND"), "other.ts": titled("A") });
		await writePlugin(a, "reader", {
			"worker.ts": reader,
			"server.ts": readerOf("polls").replace("contract", "other"),
		});
		const { plugins, shows } = await readerComponent(a);
		const steps: readonly RolloutStep[] = [noHosts, { ...noHosts, name: "servers", kinds: ["server"] }];
		// The server started; no worker yet, so no worker facet was built. An edit of what its server facet read makes
		// the reader dirty.
		await plugins.scripts("server", context);
		await writeFile(join(polls, "other.ts"), titled("B"));
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.dirty).toContain("reader"));
		holdRead(join(await realpath(polls), "contract.ts"));
		try {
			// The apply builds both facets of the reader; its worker facet's read of the contract (the only one) is held.
			const applying = plugins.apply(steps, context);
			await reads.reached.promise;
			await writeFile(join(polls, "contract.ts"), titled("VALUE_THIRD"));
			await settleFileEvents();
			// The first worker: its build of the reader is newer than the apply's.
			await plugins.scripts("worker", context);
			expect(shows()).toBe("VALUE_THIRD");
			reads.resume.resolve(undefined);
			await applying;
		} finally {
			reads.resume.resolve(undefined);
		}
		expect(shows()).toBe("VALUE_THIRD");
		expect(plugins.state.value.dirty).toContain("reader");
		await settleFileEvents();
		await plugins.apply(steps, context);
		expect(shows()).toBe("VALUE_THIRD");
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});

	it("ships a plugin's facet a newer build left alone and leaves out the one it replaced, keeping the plugin dirty", async () => {
		const b = await tempRoot();
		const dir = await writePlugin(b, "reader", {
			"server.ts": 'export default "VALUE_FIRST";',
			"worker.ts": 'export default "VALUE_OLD";',
		});
		const { plugins } = await component(b);
		const { steps, shipped } = recordingSteps();
		await plugins.scripts("server", context);
		await writeFile(join(dir, "server.ts"), 'export default "VALUE_NEW_SERVER";');
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.dirty).toContain("reader"));
		holdRead(join(await realpath(dir), "worker.ts"));
		try {
			const applying = plugins.apply(steps, context);
			await reads.reached.promise;
			await writeFile(join(dir, "worker.ts"), 'export default "VALUE_NEW_WORKER";');
			// The first worker: its build of the reader's worker facet is newer than the apply's.
			await plugins.scripts("worker", context);
			reads.resume.resolve(undefined);
			await applying;
		} finally {
			reads.resume.resolve(undefined);
		}
		expect(shipped).toEqual([["server"], ["server"]]);
		expect([showsOf(plugins, "server"), showsOf(plugins, "worker")]).toEqual([
			"VALUE_NEW_SERVER",
			"VALUE_NEW_WORKER",
		]);
		expect(plugins.state.value.dirty).toEqual(["reader"]);
		// macOS FSEvents may deliver the worker's edit again, later: during the apply it would keep the mark.
		await settleFileEvents();
		await plugins.apply(steps, context);
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});

	it.each(["completed", "stopped"] as const)(
		"retries a new plugin whose facets a newer build replaced after a %s rollout",
		async (outcome) => {
			const a = await tempRoot();
			const stage = await tempRoot();
			const dir = await writePlugin(stage, "reader", {
				"server.ts": 'export default "VALUE_SERVER";',
				"worker.ts": 'export default "VALUE_WORKER";',
			});
			const { plugins } = await component(a);
			const { steps, shipped } = recordingSteps();
			// Both sets exist: a new plugin's scripts reach them only through a rollout.
			await plugins.scripts("server", context);
			await plugins.scripts("worker", context);
			await rename(dir, join(a, "reader"));
			await settleFileEvents();
			await waitFor(() => expect(plugins.state.value.set).toBe(true));
			expect(plugins.state.value.dirty).toEqual([]);
			holdRead(join(await realpath(a), "reader", "worker.ts"));
			try {
				const [server, worker] = steps;
				const applying = plugins.apply(
					outcome === "completed"
						? steps
						: [
								server,
								{
									...worker,
									reload: async (built, ctx) => {
										await worker.reload(built, ctx);
										throw new Error("worker step unavailable");
									},
								},
							],
					context,
				);
				await reads.reached.promise;
				// A newer build of both facets, never rolled out.
				const newer = await plugins.build(["reader"], context);
				expect(newer.facets.map(({ kind }) => kind)).toEqual(["script", "script"]);
				reads.resume.resolve(undefined);
				expect((await applying).stopped?.step).toBe(outcome === "stopped" ? "worker" : undefined);
			} finally {
				reads.resume.resolve(undefined);
			}
			expect(shipped).toEqual([[], []]);
			expect(plugins.state.value.dirty).toEqual(["reader"]);
			await plugins.apply(steps, context);
			expect([showsOf(plugins, "server"), showsOf(plugins, "worker")]).toEqual(["VALUE_SERVER", "VALUE_WORKER"]);
			expect(plugins.state.value.dirty).toEqual([]);
			plugins.close();
		},
	);

	it("retires the records and builds of a facet whose file went, keeping its plugin's other facets'", async () => {
		const a = await tempRoot();
		const polls = await writePlugin(a, "polls", { "contract.ts": titled("VALUE_FIRST") });
		const dir = await writePlugin(a, "reader", {
			"server.ts": 'export default "unrelated";',
			"worker.ts": reader,
		});
		const { plugins } = await readerComponent(a);
		const steps: readonly RolloutStep[] = [noHosts, { ...noHosts, name: "servers", kinds: ["server"] }];
		holdRead(join(await realpath(polls), "contract.ts"));
		try {
			const loading = plugins.scripts("worker", context);
			await reads.reached.promise;
			await rm(join(dir, "worker.ts"));
			await settleFileEvents();
			await waitFor(() => expect(plugins.state.value.set).toBe(true));
			const applying = plugins.apply(steps, context);
			await waitFor(() =>
				expect(plugins.discovery.plugins.find(({ name }) => name === "reader")?.facets.worker).toBeUndefined(),
			);
			reads.resume.resolve(undefined);
			await Promise.all([loading, applying]);
		} finally {
			reads.resume.resolve(undefined);
		}
		expect(plugins.current("worker")).toEqual([]);
		expect(plugins.state.value.dirty).toEqual([]);
		// No discovered facet reads polls now: its next edit rebuilds nothing.
		await writeFile(join(polls, "contract.ts"), titled("VALUE_SECOND"));
		await settleFileEvents();
		await plugins.changedBase(context);
		expect(plugins.state.value.dirty).toEqual([]);
		const built = await plugins.build(plugins.state.value.dirty, context);
		expect(built.facets.map(({ plugin, facet }) => `${plugin}/${facet}`)).toEqual([]);
		plugins.close();
	});

	it("rebuilds the readers of a plugin directory replaced in place (moved aside, another moved in)", async () => {
		const a = await tempRoot();
		const stage = await tempRoot();
		const polls = await writePlugin(a, "polls", { "contract.ts": titled("VALUE_FIRST") });
		const next = await writePlugin(stage, "next", { "contract.ts": titled("VALUE_SECOND") });
		await writePlugin(a, "reader", { "worker.ts": reader });
		const { plugins, shows } = await readerComponent(a);
		await plugins.scripts("worker", context);
		expect(shows()).toBe("VALUE_FIRST");
		// Windows refuses to rename a directory while a scan has it or a file in it open (files/README.md): a retry
		// succeeds, as for any tool.
		await waitFor(() => rename(polls, join(stage, "old")));
		await waitFor(() => rename(next, polls));
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.dirty).toContain("reader"));
		await plugins.apply([noHosts], context);
		expect(shows()).toBe("VALUE_SECOND");
		expect(plugins.state.value.dirty).toEqual([]);
		plugins.close();
	});
});
