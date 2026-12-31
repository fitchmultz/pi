// Component installs and externally accepted installs, compared with current manifests.

import { readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "../../../src/context/index.ts";
import { ContentReads } from "../../../src/node/files/content-reads.ts";
import { createPlugins, type PluginChoice } from "../../../src/node/plugins/index.ts";
import { PluginWatcher } from "../../../src/node/plugins/watcher.ts";
import { deferred, patchMethod, rejection } from "../../support.ts";
import { waitFor } from "../../wait-for.ts";
import { A, itemPlugin, NO_NPM, NO_PAGES, probed, step, WEB } from "./plugins-fixtures.ts";
import { deaf, holdRead, type mockFileReads, type mockFs, reads } from "./plugins-io.ts";
import {
	gitRepository,
	HOST_PACKAGES,
	kindsOf,
	settleFileEvents,
	tempRoot,
	writeFiles,
	writePackage,
	writePlugin,
} from "./support.ts";

vi.mock("node:fs", async (original) => {
	const { mockFs: wrap } = await vi.importActual<{ mockFs: typeof mockFs }>("./plugins-io.ts");
	return wrap(await original());
});

vi.mock("node:fs/promises", async (original) => {
	const { mockFileReads: wrap } = await vi.importActual<{ mockFileReads: typeof mockFileReads }>("./plugins-io.ts");
	return wrap(await original());
});

describe("installs through the component", () => {
	it("clears the plugin's install mark and dirties it", async () => {
		const root = await tempRoot();
		await itemPlugin(root, "a", "a1");
		const tools = await tempRoot();
		await writeFiles(tools, { "npm.mjs": "process.exit(0);" });
		const reported: unknown[] = [];
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: kindsOf(HOST_PACKAGES),
				install: { npmCommand: [process.execPath, join(tools, "npm.mjs")] },
				onError: (error) => reported.push(error),
			},
			context,
		);
		await settleFileEvents();
		await plugins.build([], context);
		await writeFile(join(root, "a", "package.json"), JSON.stringify({ type: "module", dependencies: {} }));
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value).toMatchObject({ install: ["a"] }));
		await settleFileEvents();
		await plugins.installDependencies("a", context);
		expect(plugins.state.value).toMatchObject({ install: [], dirty: ["a"] });
		expect(reported).toEqual([]);
		plugins.close();
	});

	it("installs a repository's one package.json once: every plugin sharing its install top clears and is dirty", async () => {
		const root = await tempRoot();
		await writeFiles(join(root, "suite"), {
			"package.json": JSON.stringify({ chord: { plugins: ["polls", "stats"] } }),
			"polls/server.ts": "export default { setup: () => {} };",
			"stats/server.ts": "export default { setup: () => {} };",
		});
		await itemPlugin(root, "other", "o1");
		const tools = await tempRoot();
		await writeFiles(tools, {
			"npm.mjs": `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(tools, "runs"))}, process.cwd() + "\\n");`,
		});
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: kindsOf(HOST_PACKAGES),
				install: { npmCommand: [process.execPath, join(tools, "npm.mjs")] },
				onError: () => {},
			},
			context,
		);
		await settleFileEvents();
		await plugins.build([], context);
		await writeFile(
			join(root, "suite", "package.json"),
			JSON.stringify({ dependencies: {}, chord: { plugins: ["polls", "stats"] } }),
		);
		await waitFor(() => expect(plugins.state.value).toMatchObject({ install: ["suite/polls", "suite/stats"] }));
		await plugins.installDependencies("suite/stats", context);
		expect(plugins.state.value).toMatchObject({ install: [], dirty: ["suite/polls", "suite/stats"] });
		expect(readFileSync(join(tools, "runs"), "utf8")).toBe(`${await realpath(join(root, "suite"))}\n`);
		plugins.close();
	});

	it("counts the bytes an install read as installed: the next apply asks no install for them, a later edit asks again", async () => {
		const root = await tempRoot();
		const manifest = { chord: { plugins: ["a", "b"] } };
		await writeFiles(join(root, "suite"), {
			"package.json": JSON.stringify(manifest),
			"a/web.ts": "export default 1;",
			"b/web.ts": "export default 2;",
		});
		await settleFileEvents();
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: WEB,
				install: NO_NPM,
				onError: () => {},
			},
			context,
		);
		await plugins.scripts("web", context);
		await settleFileEvents();
		await writeFile(join(root, "suite", "package.json"), JSON.stringify({ ...manifest, dependencies: {} }));
		await settleFileEvents();
		await waitFor(() => expect(plugins.state.value.install).toEqual(["suite/a", "suite/b"]));
		// macOS FSEvents may deliver the edit again, later: during the install's discovery it would keep the mark.
		await settleFileEvents();
		await plugins.installDependencies("suite/a", context);
		expect(plugins.state.value.install).toEqual([]);
		await plugins.apply([NO_PAGES], context);
		expect(plugins.state.value.install).toEqual([]);
		await writeFile(join(root, "suite", "package.json"), JSON.stringify({ ...manifest, dependencies: { x: "1" } }));
		await plugins.apply([NO_PAGES], context);
		expect(plugins.state.value.install).toEqual(["suite/a", "suite/b"]);
		plugins.close();
	});

	it("clears the mark its own discovery made for the bytes it installed, the event not delivered yet", async () => {
		await deaf(async () => {
			const root = await tempRoot();
			await writeFiles(root, {
				"a/package.json": JSON.stringify({ dependencies: {} }),
				"a/web.ts": "export default 1;",
			});
			const plugins = createPlugins(
				{
					roots: [root],
					kinds: WEB,
					install: NO_NPM,
					onError: () => {},
				},
				context,
			);
			await plugins.scripts("web", context);
			await writeFiles(root, { "a/package.json": JSON.stringify({ dependencies: {}, description: "updated" }) });
			await plugins.installDependencies("a", context);
			expect(plugins.state.value.install).toEqual([]);
			plugins.close();
		});
	});

	it("keeps the mark of an edit made while the install ran", async () => {
		const root = await tempRoot();
		await writeFiles(root, {
			"a/package.json": JSON.stringify({ dependencies: {} }),
			"a/web.ts": "export default 1;",
		});
		const tools = await tempRoot();
		const manifest = join(await realpath(root), "a", "package.json");
		await writeFiles(tools, {
			"npm.mjs": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(manifest)}, '{"dependencies":{"x":"1"}}');`,
		});
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: WEB,
				install: { npmCommand: [process.execPath, join(tools, "npm.mjs")] },
				onError: () => {},
			},
			context,
		);
		await plugins.scripts("web", context);
		await settleFileEvents();
		await plugins.installDependencies("a", context);
		await plugins.apply([NO_PAGES], context);
		expect(plugins.state.value.install).toEqual(["a"]);
		plugins.close();
	});

	it("fails a build that imports a dependency nothing installed, naming it, and marks no install at the start", async () => {
		const root = await tempRoot();
		await writeFiles(root, {
			"a/package.json": JSON.stringify({ dependencies: { "format-probe": "1" } }),
			"a/web.ts": 'export { format } from "format-probe";',
		});
		await settleFileEvents();
		const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
		const [{ built }] = await plugins.scripts("web", context);
		expect(built.kind === "failed" ? built.errors.join(" ") : built).toContain('Could not resolve "format-probe"');
		expect(plugins.state.value.install).toEqual([]);
		plugins.close();
	});

	it("rebuilds every facet that bundled a package from the top an install ran at, a copied file's import too", async () => {
		const root = await tempRoot();
		await writeFiles(root, {
			"consumer/web.ts": 'export { value } from "../producer/contract.ts";',
			"producer/package.json": JSON.stringify({ dependencies: { format: "1" } }),
			"producer/web.ts": "export default 1;",
			"producer/contract.ts": 'export { value } from "format";',
		});
		await writePackage(join(root, "producer"), "format", { "index.js": 'export const value = "version_A";' });
		const install =
			'require("node:fs").writeFileSync("node_modules/format/index.js", \'export const value = "version_B";\')';
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: WEB,
				install: { npmCommand: [process.execPath, "-e", install, "--"] },
				onError: () => {},
			},
			context,
		);
		const consumer = async () => {
			const built = (await plugins.scripts("web", context)).find(({ plugin }) => plugin.name === "consumer")?.built;
			return built?.kind === "script" ? built.source : built?.errors.join("; ");
		};
		expect(await consumer()).toContain("version_A");
		await plugins.installDependencies("producer", context);
		await plugins.apply([NO_PAGES], context);
		expect(await consumer()).toContain("version_B");
		plugins.close();
	});
});

describe("installs made outside the component (acceptInstall)", () => {
	/** An npm that fails: `acceptInstall` never runs it. */
	const FAILING_NPM = { npmCommand: [process.execPath, "-e", "process.exit(1)", "--"] };
	/** A judge accepting every install. */
	const ACCEPT_ALL = async () => true;

	it("credits every plugin sharing a top the judge accepts and dirties them, running no npm", async () => {
		const root = await tempRoot();
		const manifest = { chord: { plugins: ["polls", "stats"] } };
		await writeFiles(join(root, "suite"), {
			"package.json": JSON.stringify(manifest),
			"polls/server.ts": "export default { setup: () => {} };",
			"stats/server.ts": "export default { setup: () => {} };",
		});
		await itemPlugin(root, "other", "o1");
		const reported: unknown[] = [];
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: kindsOf(HOST_PACKAGES),
				install: FAILING_NPM,
				onError: (error) => reported.push(error),
			},
			context,
		);
		await settleFileEvents();
		await plugins.build([], context);
		await writeFile(join(root, "suite", "package.json"), JSON.stringify({ ...manifest, dependencies: {} }));
		await waitFor(() => expect(plugins.state.value).toMatchObject({ install: ["suite/polls", "suite/stats"] }));
		// macOS FSEvents may deliver the edit again, later: during the discovery it would keep the mark.
		await settleFileEvents();
		const asked: { top: string; sharers: string[] }[] = [];
		await plugins.acceptInstall(async (top, sharers) => {
			asked.push({ top, sharers: sharers.map(({ name }) => name) });
			return true;
		}, context);
		expect(asked).toEqual([{ top: join(await realpath(root), "suite"), sharers: ["suite/polls", "suite/stats"] }]);
		expect(plugins.state.value).toMatchObject({ install: [], dirty: ["suite/polls", "suite/stats"] });
		expect(reported).toEqual([]);
		plugins.close();
	});

	it("judges with every sharer, an excluded one too, and leaves a refused top marked", async () => {
		const root = await tempRoot();
		const manifest = { chord: { plugins: ["on", "off"] } };
		await writeFiles(join(root, "suite"), {
			"package.json": JSON.stringify(manifest),
			"on/server.ts": "export default { setup: () => {} };",
			"off/server.ts": "export default { setup: () => {} };",
		});
		await writeFiles(join(root, "other"), {
			"package.json": "{}",
			"server.ts": "export default { setup: () => {} };",
		});
		const exclude: PluginChoice = { kind: "exclude", reason: "off" };
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: kindsOf(HOST_PACKAGES),
				install: FAILING_NPM,
				select: async () => new Map([["suite/off", exclude]]),
				onError: () => {},
			},
			context,
		);
		await settleFileEvents();
		await plugins.build([], context);
		await writeFile(join(root, "suite", "package.json"), JSON.stringify({ ...manifest, dependencies: {} }));
		await waitFor(() => expect(plugins.state.value).toMatchObject({ install: ["suite/on"] }));
		await settleFileEvents();
		const asked: string[][] = [];
		await plugins.acceptInstall(async (_top, sharers) => {
			asked.push(sharers.map(({ name }) => name).sort());
			return false;
		}, context);
		// "other" asks no install: it is not judged.
		expect(asked).toEqual([["suite/off", "suite/on"]]);
		expect(plugins.state.value).toMatchObject({ install: ["suite/on"], dirty: [] });
		plugins.close();
	});

	it("rebuilds every facet that bundled a package from that top, from node_modules as it is now", async () => {
		const root = await tempRoot();
		await writeFiles(root, {
			"consumer/web.ts": 'export { value } from "../producer/contract.ts";',
			"producer/package.json": JSON.stringify({ dependencies: { format: "1" } }),
			"producer/web.ts": 'export { value as default } from "format";',
			"producer/contract.ts": 'export { value } from "format";',
		});
		await writePackage(join(root, "producer"), "format", { "index.js": 'export const value = "version_A";' });
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: WEB,
				install: FAILING_NPM,
				onError: () => {},
			},
			context,
		);
		const sources = async () =>
			(await plugins.scripts("web", context)).map(({ plugin, built }) =>
				built.kind === "script" ? `${plugin.name}: ${built.source}` : built.errors.join("; "),
			);
		expect((await sources()).filter((source) => source.includes("version_A"))).toHaveLength(2);
		// The author's own install: nothing under node_modules is watched, so only `acceptInstall` makes it count.
		await writeFile(join(root, "producer", "package.json"), JSON.stringify({ dependencies: { format: "2" } }));
		await writeFile(
			join(root, "producer", "node_modules", "format", "index.js"),
			'export const value = "version_B";',
		);
		await settleFileEvents();
		await plugins.apply([NO_PAGES], context);
		expect((await sources()).filter((source) => source.includes("version_B"))).toHaveLength(0);
		await plugins.acceptInstall(ACCEPT_ALL, context);
		expect(plugins.state.value.dirty).toEqual(["consumer", "producer"]);
		await plugins.apply([NO_PAGES], context);
		expect((await sources()).filter((source) => source.includes("version_B"))).toHaveLength(2);
		expect(plugins.state.value).toMatchObject({ install: [], dirty: [] });
		plugins.close();
	});

	it("accepts an edit the watcher did not report yet: the discovery's bytes count", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "a", { "web.ts": "export default 1;" }, { dependencies: {} });
			const plugins = createPlugins(
				{
					roots: [root],
					kinds: WEB,
					install: FAILING_NPM,
					onError: () => {},
				},
				context,
			);
			await plugins.scripts("web", context);
			writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: {}, description: "first" }));
			await plugins.acceptInstall(ACCEPT_ALL, context);
			expect(plugins.state.value).toMatchObject({ install: [], dirty: ["a"] });
			plugins.close();
		});
	});

	it("keeps the mark of an edit made while its discovery ran: the bytes it read count, the next apply asks again", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "a", { "web.ts": "export default 1;" }, { dependencies: {} });
			const plugins = createPlugins(
				{
					roots: [root],
					kinds: WEB,
					install: FAILING_NPM,
					onError: () => {},
				},
				context,
			);
			await plugins.scripts("web", context);
			const edited = async (description: string) => {
				writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: {}, description }));
				await plugins.apply([NO_PAGES], context);
				expect(plugins.state.value.install).toEqual(["a"]);
			};
			await edited("first");
			await plugins.acceptInstall(ACCEPT_ALL, context);
			expect(plugins.state.value.install).toEqual([]);
			await edited("second");
			holdRead(join(dir, "package.json"));
			try {
				const accepting = plugins.acceptInstall(ACCEPT_ALL, context);
				await reads.reached.promise;
				writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { x: "1" } }));
				reads.resume.resolve(undefined);
				await accepting;
				await plugins.apply([NO_PAGES], context);
				expect(plugins.state.value.install).toEqual(["a"]);
			} finally {
				reads.resume.resolve(undefined);
				plugins.close();
			}
		});
	});

	it("a second sharer does not accept a later edit of the same top", async () => {
		const root = await tempRoot();
		const file = join(root, "suite", "package.json");
		const manifest = (version: string) => JSON.stringify({ chord: { plugins: ["a", "b"] }, version });
		await writeFiles(join(root, "suite"), {
			"package.json": manifest("1"),
			"a/server.ts": "export default { setup: () => {} };",
			"b/server.ts": "export default { setup: () => {} };",
		});
		let discoveries = 0;
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: kindsOf(HOST_PACKAGES),
				install: FAILING_NPM,
				onError: () => {},
				// The second discovery, acceptInstall's: an edit lands after it read the package.
				select: async () => {
					if (++discoveries === 2) {
						await writeFile(file, manifest("3"));
					}
					return new Map();
				},
			},
			context,
		);
		await settleFileEvents();
		await plugins.build([], context);
		await writeFile(file, manifest("2"));
		await waitFor(() => expect(plugins.state.value.install).toHaveLength(2));
		let judged = 0;
		await plugins.acceptInstall(async () => {
			judged += 1;
			return true;
		}, context);
		expect({ discoveries, judged, install: plugins.state.value.install }).toEqual({
			discoveries: 2,
			judged: 1,
			install: ["suite/a", "suite/b"],
		});
		plugins.close();
	});

	it("a caller's abort while judging one top never starts the next judge", async () => {
		const root = await tempRoot();
		const names = ["one", "two", "three"];
		for (const name of names) {
			await writeFiles(join(root, name), { "package.json": "{}", "server.ts": "export default { setup() {} };" });
		}
		const plugins = createPlugins(
			{ roots: [root], kinds: kindsOf(HOST_PACKAGES), install: FAILING_NPM, onError: () => {} },
			context,
		);
		try {
			await settleFileEvents();
			await plugins.build([], context);
			for (const name of names) {
				await writeFile(join(root, name, "package.json"), '{"version":"2.0.0"}');
			}
			await waitFor(() => expect(plugins.state.value.install).toHaveLength(3));
			await settleFileEvents();
			const controller = new AbortController();
			const second = deferred();
			const resume = Promise.withResolvers<boolean>();
			const asked: string[] = [];
			const accepting = plugins.acceptInstall(
				async (_top, sharers) => {
					asked.push(sharers[0].name);
					if (asked.length === 1) {
						return true;
					}
					second.resolve();
					return resume.promise;
				},
				withAbortSignal(controller.signal, context),
			);
			await second.promise;
			controller.abort(new Error("left"));
			await expect(accepting).rejects.toThrow("left");
			resume.resolve(true);
			// The first top's credit was committed before the abort: it stays.
			await waitFor(() =>
				expect(plugins.state.value.install).toEqual(names.filter((name) => name !== asked[0]).sort()),
			);
			expect(asked).toHaveLength(2);
		} finally {
			plugins.close();
		}
	});
});

describe("installs into a component root", () => {
	it("installs a plugin into one of its roots and marks set; refuses a directory that is no root", async () => {
		const root = await tempRoot();
		const repository = await gitRepository(
			"hello",
			{ "package.json": JSON.stringify({ name: "@bob/hello" }), "worker.ts": "export default { setup: () => {} };" },
			"v1",
		);
		const tools = await tempRoot();
		await writeFiles(tools, { "npm.mjs": "process.exit(0);" });
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: kindsOf(HOST_PACKAGES),
				install: { npmCommand: [process.execPath, join(tools, "npm.mjs")] },
				onError: () => {},
			},
			context,
		);
		await plugins.build([], context);
		expect(await plugins.installPlugin({ kind: "git", git: repository.url, ref: "v1" }, root, context)).toEqual([
			"hello",
		]);
		expect(plugins.state.value).toMatchObject({ set: true });
		const built = await plugins.build([], context);
		expect(Object.keys(built.plugins)).toEqual(["hello"]);
		expect(
			await rejection(plugins.installPlugin({ kind: "git", git: repository.url, ref: "v1" }, tools, context)),
		).toMatchObject({
			message: `plugins.installPlugin: ${tools} is not one of the roots`,
		});
		plugins.close();
	});
});

describe("manifest changes across discovery and installation", () => {
	it("reads a changed package.json again at the next build: a new dependency is accepted (Astra, Sol)", async () => {
		const root = await tempRoot();
		const tools = await tempRoot();
		await writeFiles(tools, { "npm.mjs": "process.exit(0);" });
		const dir = await writePlugin(root, "a", {
			"worker.ts": 'import { label } from "./helper.ts";\nexport default { setup: () => {}, label };',
			"helper.ts": 'export const label = "old";',
		});
		await settleFileEvents();
		const plugins = createPlugins(
			{
				roots: [root],
				kinds: kindsOf(HOST_PACKAGES),
				install: { npmCommand: [process.execPath, join(tools, "npm.mjs")] },
				onError: () => {},
			},
			context,
		);
		await settleFileEvents();
		expect((await plugins.build([], context)).facets.map(({ kind }) => kind)).toEqual(["script"]);
		await writeFiles(dir, {
			"package.json": JSON.stringify({ type: "module", dependencies: { "new-dep": "1.0.0" } }),
		});
		await waitFor(() => expect(plugins.state.value).toMatchObject({ install: ["a"] }));
		await writePackage(dir, "new-dep", { "index.js": 'exports.label = "new";' });
		await writeFiles(dir, { "helper.ts": 'export { label } from "new-dep";' });
		await plugins.installDependencies("a", context);
		expect(plugins.state.value).toMatchObject({ set: false });
		const built = await plugins.build(["a"], context);
		expect(built.facets).toEqual([expect.objectContaining({ kind: "script", plugin: "a" })]);
		expect(plugins.discovery.plugins[0].package?.dependencies).toEqual(["new-dep"]);
		plugins.close();
	});

	it("keeps an install's rebuild when its caller stops waiting after npm succeeded (B-7)", async () => {
		const { plugins, marks } = await probed({ "a/worker.ts": A, "a/package.json": "{}" });
		await plugins.scripts("worker", context);
		const controller = new AbortController();
		patchMethod(
			PluginWatcher.prototype,
			"verify",
			(verify) =>
				function (this: PluginWatcher, ctx) {
					controller.abort(new Error("test: the caller left"));
					return verify.call(this, ctx);
				},
		);
		await expect(plugins.installDependencies("a", withAbortSignal(controller.signal, context))).rejects.toThrow(
			"the caller left",
		);
		expect((await marks()).dirty).toEqual(["a"]);
		plugins.close();
	});

	it("asks for an install from discovery's bytes before any scan saw the edit (B-8)", async () => {
		await deaf(async () => {
			const { plugins, write } = await probed({ "a/worker.ts": A, "a/package.json": "{}" });
			await plugins.scripts("worker", context);
			write("a/package.json", JSON.stringify({ version: "1" }));
			await plugins.build([], context);
			expect(plugins.state.value.install).toEqual(["a"]);
			plugins.close();
		});
	});

	it("counts the manifest an install read as installed, a same-size edit that kept its stamp too (B-8)", async () => {
		const { plugins, at, write } = await probed({ "a/worker.ts": A, "a/package.json": '{"v":0}' });
		const old = () => utimesSync(at("a/package.json"), 1000, 1000);
		old();
		await plugins.scripts("worker", context);
		write("a/package.json", '{"v":1}');
		old();
		await plugins.installDependencies("a", context);
		expect(plugins.state.value.install).toEqual([]);
		plugins.close();
	});

	it("raises set for each of two package.json files edited together, then reverted one at a time (B-9)", async () => {
		const { plugins, write, marks } = await probed({
			"a/worker.ts": A,
			"a/package.json": "{}",
			"b/worker.ts": A,
			"b/package.json": "{}",
		});
		await plugins.scripts("worker", context);
		write("a/package.json", '{"version":"1"}');
		write("b/package.json", '{"version":"1"}');
		expect((await marks()).set).toBe(true);
		await plugins.build([], context);
		expect((await marks()).set).toBe(false);
		write("a/package.json", "{}");
		expect((await marks()).set).toBe(true);
		await plugins.build([], context);
		expect((await marks()).set).toBe(false);
		write("b/package.json", "{}");
		expect((await marks()).set).toBe(true);
		plugins.close();
	});

	it("takes a manifest's bytes from a scan after discovery: a revert clears, a change back during an install asks again", async () => {
		await deaf(async () => {
			const reverted = await probed({ "a/worker.ts": A, "a/package.json": "{}" });
			await reverted.plugins.scripts("worker", context);
			reverted.write("a/package.json", '{"version":"1"}');
			await reverted.plugins.build([], context);
			expect(reverted.plugins.state.value.install).toEqual(["a"]);
			reverted.write("a/package.json", "{}");
			expect((await reverted.marks()).install).toEqual([]);
			reverted.plugins.close();
		});
		const installing = await probed({ "a/worker.ts": A, "a/package.json": "{}" });
		await installing.plugins.scripts("worker", context);
		installing.write("a/package.json", '{"version":"1"}');
		patchMethod(
			PluginWatcher.prototype,
			"installed",
			(installed) =>
				function (this: PluginWatcher, ...args) {
					installing.write("a/package.json", "{}");
					installed.apply(this, args);
				},
		);
		await installing.plugins.installDependencies("a", context);
		expect((await installing.marks()).install).toEqual(["a"]);
		installing.plugins.close();
	});

	it("discards install counters for removed plugins", async () => {
		const { plugins, write, drop } = await probed({});
		const counters: ReadonlyMap<unknown, unknown>[] = [];
		patchMethod(
			PluginWatcher.prototype,
			"installed",
			(install) =>
				function (this: PluginWatcher, top, installed) {
					// Capture only the counter map written by this synchronous install notification.
					const set = vi.spyOn(Map.prototype, "set");
					try {
						install.call(this, top, installed);
						const index = set.mock.calls.findIndex(([key, value]) => key === top && typeof value === "number");
						if (index >= 0) {
							const target: unknown = set.mock.contexts[index];
							if (target instanceof Map) {
								counters.push(target);
							}
						}
					} finally {
						set.mockRestore();
					}
				},
		);
		try {
			for (const name of ["a", "b", "c"]) {
				write(`${name}/worker.ts`, A);
				write(`${name}/package.json`, "{}");
				await plugins.apply([step("worker")], context);
				await plugins.installDependencies(name, context);
				drop(name);
				await plugins.apply([step("worker")], context);
			}
			expect(counters.map(({ size }) => size)).toEqual([0, 0, 0]);
		} finally {
			plugins.close();
		}
	});

	it("follows a linked manifest: an edit of the file it names asks for an install, a retarget raises set", async () => {
		const { plugins, link, write, marks } = await probed({
			"a/worker.ts": A,
			"a/meta.json": "{}",
			"a/two.json": '{"version":"2"}',
		});
		link("a/package.json", "meta.json");
		await plugins.scripts("worker", context);
		expect((await marks()).install).toEqual([]);
		write("a/meta.json", '{"version":"1"}');
		expect((await marks()).install).toEqual(["a"]);
		await plugins.build([], context);
		link("a/package.json", "two.json");
		await marks();
		expect((await marks()).set).toBe(true);
		plugins.close();
	});

	it("asks for an install from a manifest a save left with its old stamp, and from one a scan could not reach", async () => {
		const kept = await probed({ "a/package.json": '{"v":0}', "a/worker.ts": A });
		const old = () => utimesSync(kept.at("a/package.json"), 1000, 1000);
		old();
		await kept.plugins.scripts("worker", context);
		kept.write("a/package.json", '{"v":1}');
		old();
		await kept.plugins.build(["a"], context);
		expect(kept.plugins.state.value.install).toEqual(["a"]);
		kept.plugins.close();
		const unreached = await probed({ "a/package.json": '{"v":0}', "a/worker.ts": A });
		await unreached.plugins.scripts("worker", context);
		const folder = unreached.at("a");
		patchMethod(
			ContentReads.prototype,
			"list",
			(list) =>
				function (this: ContentReads, path, ctx) {
					if (path === folder) {
						return Promise.resolve({
							kind: "unknown",
							error: Object.assign(new Error("test: EMFILE"), { code: "EMFILE" }),
						});
					}
					return list.call(this, path, ctx);
				},
		);
		unreached.write("a/package.json", '{"v":1}');
		await unreached.plugins.build(["a"], context);
		expect(unreached.plugins.state.value.install).toEqual(["a"]);
		unreached.plugins.close();
	});

	it("follows a manifest through a linked directory: nothing to install at the start", async () => {
		const { plugins, link, marks } = await probed({ "a/worker.ts": A, "a/v1/meta.json": "{}" });
		link("a/current", "v1", "dir");
		link("a/package.json", "current/meta.json");
		await plugins.scripts("worker", context);
		expect(plugins.current("worker")?.[0]?.built.kind).toBe("script");
		expect((await marks()).install).toEqual([]);
		plugins.close();
	});

	it("keeps comparing a linked manifest a reread came to: a linked repository's, one retargeted before a build", async () => {
		const outside = await realpath(await tempRoot());
		await writeFiles(outside, { "repo/worker.ts": A, "repo/meta.json": "{}" });
		symlinkSync("meta.json", join(outside, "repo", "package.json"), "file");
		const linked = await probed({});
		symlinkSync(join(outside, "repo"), linked.at("a"), "dir");
		await linked.plugins.scripts("worker", context);
		expect(linked.plugins.current("worker")?.[0]?.built.kind).toBe("script");
		writeFileSync(join(outside, "repo", "meta.json"), '{"version":"1"}');
		await linked.marks();
		expect((await linked.marks()).install).toEqual(["a"]);
		linked.plugins.close();
		await deaf(async () => {
			const retargeted = await probed({ "a/worker.ts": A, "a/meta.json": "{}", "a/two.json": "{}" });
			retargeted.link("a/package.json", "meta.json");
			await retargeted.plugins.scripts("worker", context);
			retargeted.link("a/package.json", "two.json");
			await retargeted.plugins.build(["a"], context);
			await retargeted.marks();
			retargeted.write("a/two.json", '{"version":"1"}');
			await retargeted.marks();
			expect((await retargeted.marks()).install).toEqual(["a"]);
			retargeted.plugins.close();
		});
	});
});
