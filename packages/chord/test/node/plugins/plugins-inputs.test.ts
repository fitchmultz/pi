// Changes in copied inputs, linked resolutions and watched test folders.

import assert from "node:assert/strict";
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import { ContentReads } from "../../../src/node/files/content-reads.ts";
import { createPlugins, type RolloutStep } from "../../../src/node/plugins/index.ts";
import { PluginWatcher } from "../../../src/node/plugins/watcher.ts";
import { changesOf, deferred, delivered, patchMethod } from "../../support.ts";
import { A, B, NO_PAGES, probed, replaceLink, step, WEB } from "./plugins-fixtures.ts";
import { deaf, io, type mockFileReads, type mockFs } from "./plugins-io.ts";
import { kindsOf, tempRoot, writeFiles, writePackage, writePlugin } from "./support.ts";

vi.mock("node:fs", async (original) => {
	const { mockFs: wrap } = await vi.importActual<{ mockFs: typeof mockFs }>("./plugins-io.ts");
	return wrap(await original());
});

vi.mock("node:fs/promises", async (original) => {
	const { mockFileReads: wrap } = await vi.importActual<{ mockFileReads: typeof mockFileReads }>("./plugins-io.ts");
	return wrap(await original());
});

describe("what keeps a copied file's readers current (ERNDL-1292 round 1, D113)", () => {
	for (const reached of ["a directory's index", "a forwarder's import"]) {
		it(`rebuilds a reader on apply when a linked directory it reached ${reached} through is retargeted (no event)`, async () => {
			await deaf(async () => {
				const root = await tempRoot();
				const forwarder = reached === "a forwarder's import";
				const versions = ["A", "B"].flatMap(
					(version) =>
						[
							[
								`shared/${version}/${forwarder ? "foo.ts" : "index.ts"}`,
								forwarder ? 'export { x } from "./value.ts";' : `export const x = "version_${version}";`,
							],
							[`shared/${version}/value.ts`, `export const x = "version_${version}";`],
						] as const,
				);
				await writeFiles(root, {
					"package.json": JSON.stringify({ chord: { plugins: ["a"] } }),
					"a/web.ts": `export { x } from "${forwarder ? "../shared/current/foo.ts" : "../shared/current"}";`,
					...Object.fromEntries(versions),
				});
				symlinkSync("A", join(root, "shared", "current"), "dir");
				const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
				const code = async () => {
					const built = (await plugins.scripts("web", context))[0].built;
					return built.kind === "script" ? built.source : built.errors.join("; ");
				};
				expect(await code()).toContain("version_A");
				symlinkSync("B", join(root, "shared", "next"), "dir");
				replaceLink(join(root, "shared", "next"), join(root, "shared", "current"));
				await plugins.apply([NO_PAGES], context);
				expect(await code()).toContain("version_B");
				plugins.close();
			});
		});
	}

	it("rebuilds a reader on apply when a linked file it forwards through points elsewhere, the same bytes (no event)", async () => {
		await deaf(async () => {
			const root = await tempRoot();
			const forward = 'export { x } from "./value.ts";';
			await writeFiles(root, {
				"package.json": JSON.stringify({ chord: { plugins: ["a"] } }),
				"a/web.ts": 'export { x } from "../shared/current.ts";',
				"shared/A/forward.ts": forward,
				"shared/B/forward.ts": forward,
				"shared/A/value.ts": 'export const x = "version_A";',
				"shared/B/value.ts": 'export const x = "version_B";',
			});
			symlinkSync("A/forward.ts", join(root, "shared", "current.ts"));
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const code = async () => {
				const built = (await plugins.scripts("web", context))[0].built;
				return built.kind === "script" ? built.source : built.errors.join("; ");
			};
			expect(await code()).toContain("version_A");
			symlinkSync("B/forward.ts", join(root, "shared", "next.ts"));
			renameSync(join(root, "shared", "next.ts"), join(root, "shared", "current.ts"));
			await plugins.apply([NO_PAGES], context);
			expect(await code()).toContain("version_B");
			plugins.close();
		});
	});

	it("rebuilds a reader on apply when a linked directory whose same file imports a package points elsewhere (no event)", async () => {
		await deaf(async () => {
			const root = await tempRoot();
			const forward = 'export { x } from "format";';
			const manifest = JSON.stringify({ dependencies: { format: "1" } });
			await writeFiles(root, {
				"package.json": JSON.stringify({ chord: { plugins: ["a"] } }),
				"a/web.ts": 'export { x } from "../shared/current/foo.ts";',
				"shared/A/foo.ts": forward,
				"shared/B/foo.ts": forward,
				"shared/A/package.json": manifest,
				"shared/B/package.json": manifest,
			});
			for (const version of ["A", "B"]) {
				await writePackage(join(root, "shared", version), "format", {
					"index.js": `export const x = "version_${version}";`,
				});
			}
			symlinkSync("A", join(root, "shared", "current"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const code = async () => {
				const built = (await plugins.scripts("web", context))[0].built;
				return built.kind === "script" ? built.source : built.errors.join("; ");
			};
			expect(await code()).toContain("version_A");
			symlinkSync("B", join(root, "shared", "next"), "dir");
			replaceLink(join(root, "shared", "next"), join(root, "shared", "current"));
			await plugins.apply([NO_PAGES], context);
			expect(await code()).toContain("version_B");
			plugins.close();
		});
	});

	for (const imported of ["../shared/current.ts", "../shared/current"]) {
		it(`rebuilds a reader on apply when a linked file it imports as "${imported}" is retargeted`, async () => {
			const root = await tempRoot();
			await writeFiles(root, {
				"package.json": JSON.stringify({ chord: { plugins: ["reader"] } }),
				"reader/web.ts": `export { v } from "${imported}";`,
				"shared/v1.ts": 'export const v = "version_A";',
				"shared/v2.ts": 'export const v = "version_B";',
			});
			symlinkSync("v1.ts", join(root, "shared", "current.ts"));
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const built = async () => (await plugins.scripts("web", context))[0].built;
			const code = async () => {
				const facet = await built();
				return facet.kind === "script" ? facet.source : facet.errors.join("; ");
			};
			expect(await code()).toContain("version_A");
			// The link the import resolved through, as the resolution selected it (with its extension).
			const first = await built();
			expect(first.kind === "script" ? first.links : first).toEqual([
				join(await realpath(root), "shared", "current.ts"),
			]);
			symlinkSync("v2.ts", join(root, "shared", "next.ts"));
			renameSync(join(root, "shared", "next.ts"), join(root, "shared", "current.ts"));
			await plugins.apply([NO_PAGES], context);
			expect(await code()).toContain("version_B");
			plugins.close();
		});
	}
});

describe("resolving and comparing build inputs", () => {
	it("latches a reader whose build copied a file of a plugin directory gone before it first runs (B-4)", async () => {
		const { plugins, drop, marks, shows } = await probed({
			"polls/server.ts": A,
			"polls/sub/contract.ts": B,
			"reader/worker.ts": 'export { default } from "../polls/sub/contract.ts";',
		});
		await plugins.scripts("server", context);
		expect((await plugins.build(["reader"], context)).facets[0]?.kind).toBe("script");
		drop("polls/server.ts");
		const removal = await plugins.build([], context);
		expect(removal.removed).toEqual(["polls"]);
		// The worker's first set takes the reader's build made before polls went.
		await plugins.rollout([step("server"), step("worker")], removal, context);
		expect(shows()).toEqual({ reader: "VALUE_B" });
		expect((await marks()).dirty).toEqual(["reader"]);
		expect((await plugins.build([], context)).facets.map(({ plugin }) => plugin)).toEqual(["reader"]);
		plugins.close();
	});

	it("latches a reader whose build bundled a package from a top installed before it runs (B-4)", async () => {
		const { plugins, write, marks, shows } = await probed({
			"producer/package.json": JSON.stringify({ dependencies: { lib: "1" } }),
			"producer/node_modules/lib/index.js": A,
			"producer/node_modules/lib/package.json": JSON.stringify({ name: "lib", main: "index.js" }),
			"producer/worker.ts": A,
			"producer/contract.ts": 'export { default } from "lib";',
			"reader/worker.ts": A,
		});
		await plugins.scripts("worker", context);
		write("reader/worker.ts", 'export { default } from "../producer/contract.ts";');
		const installing: RolloutStep = {
			...step("worker"),
			reload: async (built) => {
				expect(built.facets.map((facet) => (facet.kind === "script" ? facet.tops.length : -1))).toEqual([1]);
				write("producer/node_modules/lib/index.js", B);
				await plugins.installDependencies("producer", context);
				return { hosts: [] };
			},
		};
		await plugins.apply([installing], context);
		expect(shows().reader).toBe("VALUE_A");
		expect((await marks()).dirty).toEqual(["producer", "reader"]);
		plugins.close();
	});

	it("builds again for a facet file that is a link retargeted (B-5)", async () => {
		const { plugins, link, shows } = await probed({ "a/one.ts": A, "a/two.ts": B });
		link("a/worker.ts", "one.ts");
		await plugins.scripts("worker", context);
		expect(shows()).toEqual({ a: "VALUE_A" });
		link("a/worker.ts", "two.ts");
		await plugins.apply([step("worker")], context);
		expect(shows()).toEqual({ a: "VALUE_B" });
		plugins.close();
	});

	it("never blesses a resolution changed during a build and undone before its rollout: a link, a directory listing (B-5)", async () => {
		await deaf(async () => {
			const linked = await probed({
				"reader/worker.ts": 'export { default } from "../shared/foo.ts";',
				"shared/a.ts": A,
				"shared/b.ts": B,
			});
			linked.link("shared/foo.ts", "a.ts");
			await linked.plugins.scripts("worker", context);
			linked.link("shared/foo.ts", "b.ts");
			const built = await linked.plugins.build(["reader"], context);
			linked.link("shared/foo.ts", "a.ts");
			await linked.plugins.rollout([step("worker")], built, context);
			expect(linked.shows()).toEqual({ reader: "VALUE_B" });
			expect((await linked.marks()).dirty).toEqual(["reader"]);
			linked.plugins.close();
			const indexed = await probed({
				"reader/worker.ts": 'export { default } from "../shared/foo";',
				"shared/foo/index.ts": B,
				"shared/foo.ts": A,
			});
			await indexed.plugins.scripts("worker", context);
			indexed.drop("shared/foo.ts");
			const index = await indexed.plugins.build(["reader"], context);
			indexed.write("shared/foo.ts", A);
			await indexed.plugins.rollout([step("worker")], index, context);
			expect(indexed.shows()).toEqual({ reader: "VALUE_B" });
			expect((await indexed.marks()).dirty).toEqual(["reader"]);
			indexed.plugins.close();
		});
	});

	it("never blesses an index an apply's build took while a file beside it was gone, back before the rollout (B-5)", async () => {
		await deaf(async () => {
			const { plugins, write, drop, marks, shows } = await probed({
				"reader/worker.ts": 'export { default } from "../shared/foo";',
				"shared/foo/index.ts": B,
				"shared/foo.ts": A,
			});
			await plugins.scripts("worker", context);
			write("reader/worker.ts", 'export { default } from "../shared/foo"; // edited');
			patchMethod(
				PluginWatcher.prototype,
				"building",
				(building) =>
					async function (this: PluginWatcher, plugin, ctx) {
						const start = await building.call(this, plugin, ctx);
						drop("shared/foo.ts");
						return start;
					},
			);
			const restoring: RolloutStep = {
				...step("worker"),
				reload: async () => {
					write("shared/foo.ts", A);
					return { hosts: [] };
				},
			};
			expect((await plugins.apply([restoring], context)).stopped).toBeUndefined();
			expect(shows()).toEqual({ reader: "VALUE_B" });
			expect((await marks()).dirty).toEqual(["reader"]);
			plugins.close();
		});
	});

	it("tracks the folder of a plugin discovered by a build: an asset added after its rollout marks it (B-6)", async () => {
		const { plugins, write, marks } = await probed({});
		await plugins.scripts("worker", context);
		write("a/worker.ts", A);
		await plugins.rollout([step("worker")], await plugins.build([], context), context);
		await marks();
		await plugins.build([], context);
		write("a/logo.png", "png");
		expect((await marks()).dirty).toEqual(["a"]);
		plugins.close();
	});

	it("raises set for a plugin added in a repository linked into the root from outside it (B-9)", async () => {
		const outside = await realpath(await tempRoot());
		await writeFiles(outside, {
			"suite/package.json": JSON.stringify({ chord: { plugins: ["*"] } }),
			"suite/a/worker.ts": A,
		});
		const { plugins, at, marks, shows } = await probed({});
		symlinkSync(join(outside, "suite"), at("suite"), "dir");
		await plugins.scripts("worker", context);
		expect(Object.keys(shows())).toEqual(["suite/a"]);
		await writeFiles(join(outside, "suite"), { "b/worker.ts": B });
		expect((await marks()).set).toBe(true);
		plugins.close();
	});

	it("names no base change for a directory named like a source file (should)", async () => {
		const base = await realpath(await tempRoot());
		mkdirSync(join(base, "abc.ts"));
		const { plugins, marks } = await probed({}, { base: [base] });
		expect((await marks()).base).toEqual([]);
		plugins.close();
	});

	it("publishes nothing for a discovery that changes no mark, the first follower's value the baseline (should)", async () => {
		const { plugins } = await probed({ "a/worker.ts": A });
		await plugins.scripts("worker", context);
		const calls = changesOf(await plugins.state.watch(context));
		await delivered();
		const seen = calls.length;
		await plugins.build([], context);
		await delivered();
		expect(calls.length).toBe(seen);
		plugins.close();
	});

	it("never blesses a link restored during the build though scans saw both of its switches", async () => {
		const { plugins, link, marks, shows } = await probed({
			"reader/worker.ts": 'export { default } from "../shared/foo.ts";',
			"shared/a.ts": A,
			"shared/b.ts": B,
		});
		link("shared/foo.ts", "a.ts");
		await plugins.scripts("worker", context);
		patchMethod(
			PluginWatcher.prototype,
			"building",
			(building) =>
				async function (this: PluginWatcher, plugin, ctx) {
					const start = await building.call(this, plugin, ctx);
					link("shared/foo.ts", "b.ts");
					expect((await marks()).dirty).toEqual(["reader"]);
					return start;
				},
		);
		patchMethod(
			PluginWatcher.prototype,
			"built",
			(built) =>
				async function (this: PluginWatcher, ...args) {
					link("shared/foo.ts", "a.ts");
					expect((await marks()).dirty).toEqual([]);
					return built.apply(this, args);
				},
		);
		await plugins.rollout([step("worker")], await plugins.build(["reader"], context), context);
		expect(shows()).toEqual({ reader: "VALUE_B" });
		expect((await marks()).dirty).toEqual(["reader"]);
		plugins.close();
	});

	it("keeps a plugin linked into node_modules clean: nothing there is watched, so nothing of it is unseen", async () => {
		const outside = await realpath(await tempRoot());
		await writeFiles(outside, { "node_modules/a/worker.ts": A });
		const { plugins, at, marks } = await probed({});
		symlinkSync(join(outside, "node_modules", "a"), at("a"), "dir");
		await plugins.scripts("worker", context);
		expect(plugins.current("worker")?.[0]?.built.kind).toBe("script");
		await plugins.apply([step("worker")], context);
		expect((await marks()).dirty).toEqual([]);
		plugins.close();
	});

	it("builds again when the inner link of a chain a facet file or a relative import goes through is retargeted", async () => {
		for (const through of ["facet", "import"] as const) {
			const { plugins, link, shows } = await probed({
				"a/v1.ts": A,
				"a/v2.ts": B,
				...(through === "facet" ? {} : { "a/worker.ts": 'export { default } from "./first.ts";' }),
			});
			link("a/current.ts", "v1.ts");
			link(through === "facet" ? "a/worker.ts" : "a/first.ts", "current.ts");
			await plugins.scripts("worker", context);
			expect(shows()).toEqual({ a: "VALUE_A" });
			link("a/current.ts", "v2.ts");
			await plugins.apply([step("worker")], context);
			expect(shows()).toEqual({ a: "VALUE_B" });
			plugins.close();
		}
	});

	it("records the link esbuild's resolution went through and builds again when it is retargeted", async () => {
		for (const [specifier, chosen, first, second] of [
			["./chosen.ts", "chosen.ts", "chosen.js", "two.js"],
			["./chosen", "chosen.ts", "chosen.js", "two.js"],
			["./chosen", "chosen/index.ts", "chosen/index.js", "chosen/two.js"],
			["./chosen.js", "chosen.ts", "first.ts", "second.ts"],
			["./chosen.mjs", "chosen.mts", "first.mts", "second.mts"],
			["./chosen", "chosen.ts", "first.js", "two.js"],
		] as const) {
			const { plugins, at, link, marks } = await probed({
				"a/worker.ts": `export { default } from "${specifier}";`,
				[`a/${first}`]: A,
				[`a/${second}`]: B,
			});
			link(`a/${chosen}`, basename(first));
			await plugins.scripts("worker", context);
			const built = plugins.current("worker")?.[0]?.built;
			assert(built?.kind === "script");
			expect(built.source).toContain("VALUE_A");
			expect(built.links).toEqual([at(`a/${chosen}`)]);
			link(`a/${chosen}`, basename(second));
			expect((await marks()).dirty).toEqual(["a"]);
			await plugins.apply([step("worker")], context);
			const current = plugins.current("worker")?.[0]?.built;
			assert(current?.kind === "script");
			expect(current.source).toContain("VALUE_B");
			plugins.close();
		}
	});
});

describe("one scan for a start: rescans of parts, ignored names and test folders, compared with disk", () => {
	/** A component over `root` with its worker set made (every plugin built and running), and its marks after a verify. */
	async function started(root: string) {
		const plugins = createPlugins({ roots: [root], kinds: kindsOf({}), onError: () => {} }, context);
		await plugins.scripts("worker", context);
		const dirty = async () => {
			await plugins.changedBase(context);
			return plugins.state.value.dirty;
		};
		return { plugins, dirty };
	}

	/** A worker facet reading `v` from `path`. */
	const reading = (path: string) => `import { v } from "${path}";\nexport default { setup: () => v };`;

	it("marks a plugin whose folder gained a directory another plugin's build listed alone first", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", { "worker.ts": "export default {};" });
		await writePlugin(root, "b", { "worker.ts": "export default {};" });
		io.deaf = true;
		const { plugins, dirty } = await started(root);
		try {
			expect(await dirty()).toEqual([]);
			await writeFiles(p, { "lib/new.ts": 'export const v = "one";' });
			await writeFile(join(root, "b", "worker.ts"), reading("../p/lib/new.ts"));
			await plugins.build(["b"], context);
			expect(await dirty()).toContain("p");
		} finally {
			io.deaf = false;
			plugins.close();
		}
	});

	it("marks a plugin whose copied file's folder went again after a build read it back, watching or not", async () => {
		const root = await realpath(await tempRoot());
		await writePlugin(root, "p", { "worker.ts": reading("../lib/dir/n.ts") });
		const lib = join(root, "lib");
		const put = () => writeFiles(root, { "lib/dir/n.ts": 'export const v = "one";' });
		await put();
		io.exhausted = true;
		const { plugins, dirty } = await started(root);
		io.exhausted = false;
		try {
			expect(await dirty()).toEqual([]);
			await rm(lib, { recursive: true });
			expect(await dirty()).toEqual(["p"]);
			await put();
			expect((await plugins.build(["p"], context)).facets[0]?.kind).toBe("script");
			await rm(lib, { recursive: true });
			expect(await dirty()).toEqual(["p"]);
		} finally {
			plugins.close();
		}
	});

	it("starts clean with a node_modules folder in a plugin: no scan names it", async () => {
		const root = await realpath(await tempRoot());
		await writePlugin(root, "p", { "worker.ts": "export default {};", "node_modules/lib/index.js": "1" });
		const { plugins, dirty } = await started(root);
		try {
			expect(await dirty()).toEqual([]);
		} finally {
			plugins.close();
		}
	});

	it("watches a test folder a facet reads from: a file resolution now prefers there marks it", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", {
			"worker.ts": reading("./test/fixture"),
			"test/fixture/index.ts": 'export const v = "one";',
		});
		const { plugins, dirty } = await started(root);
		try {
			expect(await dirty()).toEqual([]);
			await writeFile(join(p, "test", "fixture.ts"), 'export const v = "two";');
			expect(await dirty()).toEqual(["p"]);
		} finally {
			plugins.close();
		}
	});

	it("leaves a plugin's other facet clean when one of its facets starts reading from its test folder", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", {
			"worker.ts": reading("./test/fixture"),
			"test/fixture/index.ts": 'export const v = "one";',
			"server.ts": "export default {};",
		});
		const plugins = createPlugins({ roots: [root], kinds: kindsOf({}), onError: () => {} }, context);
		const dirty = async () => {
			await plugins.changedBase(context);
			return plugins.state.value.dirty;
		};
		try {
			await plugins.scripts("server", context);
			expect(await dirty()).toEqual([]);
			await plugins.scripts("worker", context);
			expect(await dirty()).toEqual([]);
			await writeFile(join(p, "test", "fixture.ts"), 'export const v = "two";');
			expect(await dirty()).toEqual(["p"]);
		} finally {
			plugins.close();
		}
	});

	it("leaves a plugin copying another's contract clean when that other's facet starts reading from its test folder", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", {
			"worker.ts": reading("./test/fixture"),
			"test/fixture/index.ts": 'export const v = "one";',
			"server.ts": "export default {};",
			"contract.ts": 'export const v = "one";',
		});
		await writePlugin(root, "b", { "server.ts": reading("../p/contract.ts") });
		const plugins = createPlugins({ roots: [root], kinds: kindsOf({}), onError: () => {} }, context);
		const dirty = async () => {
			await plugins.changedBase(context);
			return plugins.state.value.dirty;
		};
		try {
			await plugins.scripts("server", context);
			expect(await dirty()).toEqual([]);
			await plugins.scripts("worker", context);
			expect(await dirty()).toEqual([]);
			await writeFile(join(p, "test", "fixture.ts"), 'export const v = "two";');
			expect(await dirty()).toEqual(["p"]);
		} finally {
			plugins.close();
		}
	});

	/**
	 * A component over an installed root with `polls` and a source root with `mine`, whose worker and server facets copy
	 * polls' contract, a file of a folder nothing watches before a facet that copied it runs; its marks after a verify.
	 */
	async function copying() {
		const app = await realpath(await tempRoot());
		await writeFiles(app, {
			"package.json": JSON.stringify({
				name: "@acme/app",
				exports: { "./v3/*": { source: "./plugins/*/contract.ts", default: "./dist/*.js" } },
			}),
			"plugins/polls/contract.ts": 'export const v = "one";',
			"plugins/polls/worker.ts": "export default {};",
		});
		const user = await realpath(await tempRoot());
		const facet = reading("@acme/app/v3/polls");
		await writePlugin(user, "mine", { "worker.ts": facet, "server.ts": facet });
		const plugins = createPlugins(
			{
				roots: [{ path: join(app, "plugins"), installed: true }, user],
				api: { name: "@acme/app", versions: ["v3"], files: { dir: app, modules: [], conditions: ["source"] } },
				kinds: kindsOf({}),
				onError: () => {},
			},
			context,
		);
		const dirty = async () => {
			await plugins.changedBase(context);
			return plugins.state.value.dirty;
		};
		return { plugins, contract: join(app, "plugins", "polls", "contract.ts"), dirty };
	}

	/**
	 * Ends the first build of the server's facet once `watched` resolved and the folder of `contract`, not listed as that
	 * build started, is; `read` resolves once the build read its files.
	 */
	function endsOnceListed(contract: string, watched: Promise<unknown>) {
		const read = deferred();
		let first = true;
		patchMethod(
			PluginWatcher.prototype,
			"built",
			(real) =>
				async function (this: PluginWatcher, plugin, built, start, ctx) {
					if (built.facet === "server" && first) {
						first = false;
						assert.equal(start.layout.names.get(dirname(contract)), undefined);
						read.resolve();
						await watched;
						await this.verify(ctx);
						assert((await this.building(plugin, ctx)).layout.names.has(dirname(contract)));
					}
					return real.call(this, plugin, built, start, ctx);
				},
		);
		return read.promise;
	}

	it("starts clean when a folder a facet copied from is first watched, for another facet, while it builds", async () => {
		const { plugins, contract, dirty } = await copying();
		const watched = deferred();
		const read = endsOnceListed(contract, watched.promise);
		try {
			const server = plugins.scripts("server", context);
			await read;
			await plugins.scripts("worker", context);
			watched.resolve();
			await server;
			expect(await dirty()).toEqual([]);
			// The folder is part of what the server's facet compares: a name that comes there marks it.
			await writeFile(join(dirname(contract), "more.ts"), "");
			expect(await dirty()).toEqual(["mine"]);
		} finally {
			plugins.close();
		}
	});

	it("leaves nothing to apply after an apply that makes the first sets of two kinds, one after the other", async () => {
		const { plugins, contract, dirty } = await copying();
		const listing = endsOnceListed(contract, Promise.resolve());
		const first = (kind: string): RolloutStep => ({
			name: kind,
			kinds: [kind],
			reload: async () => {
				await plugins.scripts(kind, context);
				return { hosts: [] };
			},
		});
		try {
			// As at a server's start: the plugins are discovered, and nothing of these two kinds runs yet.
			await plugins.scripts("web", context);
			await plugins.apply([first("worker"), first("server")], context);
			await listing;
			expect(await dirty()).toEqual([]);
			await writeFile(contract, 'export const v = "two";');
			expect(await dirty()).toEqual(["mine"]);
		} finally {
			plugins.close();
		}
	});

	it("starts clean when another plugin's build reading a test folder ends while the folder's owner builds", async () => {
		const root = await realpath(await tempRoot());
		await writePlugin(root, "p", {
			"worker.ts": "export default {};",
			"test/fixture/index.ts": 'export const v = "one";',
		});
		await writePlugin(root, "b", { "worker.ts": reading("../p/test/fixture") });
		// Orders the builds' ends: the reader's first (it lists the folder), then the owner's.
		const listed = deferred();
		patchMethod(
			PluginWatcher.prototype,
			"built",
			(real) =>
				async function (this: PluginWatcher, plugin, built, start, ctx) {
					if (plugin.name === "p") {
						await listed.promise;
					}
					const outcome = await real.call(this, plugin, built, start, ctx);
					if (plugin.name === "b") {
						listed.resolve();
					}
					return outcome;
				},
		);
		const { plugins, dirty } = await started(root);
		try {
			expect(await dirty()).toEqual([]);
		} finally {
			plugins.close();
		}
	});

	it("starts clean when a second facet reading a test folder starts while the first one's unskip still lists it", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", {
			"worker.ts": reading("./test/fixture"),
			"server.ts": reading("./test/fixture"),
			"test/fixture/index.ts": 'export const v = "one";',
		});
		const tests = join(p, "test");
		// The first reader's listing of the unskipped folder held until the second reader's build has started.
		const entered = deferred();
		const second = deferred();
		let lists = 0;
		patchMethod(
			ContentReads.prototype,
			"list",
			(list) =>
				async function (this: ContentReads, path, ctx) {
					if (path === tests && ++lists === 2) {
						entered.resolve();
						await second.promise;
					}
					return list.call(this, path, ctx);
				},
		);
		patchMethod(
			PluginWatcher.prototype,
			"building",
			(building) =>
				async function (this: PluginWatcher, plugin, ctx) {
					if (lists >= 2) {
						second.resolve();
					}
					return building.call(this, plugin, ctx);
				},
		);
		const plugins = createPlugins({ roots: [root], kinds: kindsOf({}), onError: () => {} }, context);
		try {
			const server = plugins.scripts("server", context);
			await entered.promise;
			const worker = plugins.scripts("worker", context);
			for (const scripts of await Promise.all([server, worker])) {
				expect(scripts[0].built.kind).toBe("script");
			}
			await plugins.changedBase(context);
			expect(plugins.state.value.dirty).toEqual([]);
		} finally {
			second.resolve();
			plugins.close();
		}
	});

	it("starts clean with a test folder that is a link itself, and marks it retargeted", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", {
			"worker.ts": reading("./test/fixture.ts"),
			"a/fixture.ts": 'export const v = "one";',
			"b/fixture.ts": 'export const v = "two";',
		});
		symlinkSync("a", join(p, "test"), "dir");
		const { plugins, dirty } = await started(root);
		try {
			expect(await dirty()).toEqual([]);
			await rm(join(p, "test"));
			symlinkSync("b", join(p, "test"), "dir");
			expect(await dirty()).toEqual(["p"]);
		} finally {
			plugins.close();
		}
	});

	it("starts clean with two plugins reading one test folder at once; an edit there marks its importers only", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", {
			"worker.ts": reading("./test/fixture"),
			"test/fixture/index.ts": 'export const v = "one";',
		});
		await writePlugin(root, "b", { "worker.ts": reading("../p/test/fixture") });
		const q = await writePlugin(root, "q", { "worker.ts": "export default {};", "test/q.test.ts": "" });
		const { plugins, dirty } = await started(root);
		try {
			expect(await dirty()).toEqual([]);
			// A file added to the test folder: a listing both importers compare (`b` an index file's parent), `q` none.
			await writeFile(join(p, "test", "notes.md"), "");
			expect(await dirty()).toEqual(["b", "p"]);
			await rm(join(p, "test", "notes.md"));
			expect(await dirty()).toEqual([]);
			await writeFile(join(p, "test", "fixture", "index.ts"), 'export const v = "two";');
			expect(await dirty()).toEqual(["b", "p"]);
			await writeFile(join(p, "test", "fixture", "index.ts"), 'export const v = "one";');
			await writeFile(join(q, "test", "q.test.ts"), "edited");
			expect(await dirty()).toEqual([]);
		} finally {
			plugins.close();
		}
	});

	it("starts clean with a facet reading through a link in its test folder, and marks the link retargeted", async () => {
		const root = await realpath(await tempRoot());
		const p = await writePlugin(root, "p", {
			"worker.ts": reading("./test/fixture.ts"),
			"test/a.ts": 'export const v = "one";',
			"test/b.ts": 'export const v = "two";',
		});
		symlinkSync("a.ts", join(p, "test", "fixture.ts"));
		const { plugins, dirty } = await started(root);
		try {
			expect(await dirty()).toEqual([]);
			await rm(join(p, "test", "fixture.ts"));
			symlinkSync("b.ts", join(p, "test", "fixture.ts"));
			expect(await dirty()).toEqual(["p"]);
		} finally {
			plugins.close();
		}
	});
});
