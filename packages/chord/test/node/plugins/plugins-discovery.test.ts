// Discovery during apply, root listings and stacked root precedence.

import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import type * as Build from "../../../src/node/plugins/build.ts";
import {
	createPlugins,
	type KindDefinition,
	type PluginRoot,
	type Plugins,
	type PluginsError,
	type PluginsOptions,
	type RolloutStep,
} from "../../../src/node/plugins/index.ts";
import { PluginWatcher } from "../../../src/node/plugins/watcher.ts";
import { waitFor } from "../../wait-for.ts";
import { held, heldNpm, NO_NPM, NO_PAGES, replaceLink, WEB, webOf } from "./plugins-fixtures.ts";
import { deaf, holdRead, io, type mockFileReads, type mockFs, reads } from "./plugins-io.ts";
import { settleFileEvents, tempRoot, writeFiles, writePackage, writePlugin } from "./support.ts";

vi.mock("node:fs", async (original) => {
	const { mockFs: wrap } = await vi.importActual<{ mockFs: typeof mockFs }>("./plugins-io.ts");
	return wrap(await original());
});

vi.mock("node:fs/promises", async (original) => {
	const { mockFileReads: wrap } = await vi.importActual<{ mockFileReads: typeof mockFileReads }>("./plugins-io.ts");
	return wrap(await original());
});

describe("discovery during an apply with no file events", () => {
	it("ships no edit of a plugin an installed root links to (D26, D210; Astra, round 3, must 3)", async () => {
		await deaf(async () => {
			const dir = await tempRoot();
			const root = join(dir, "shipped", "plugins");
			mkdirSync(root, { recursive: true });
			const outside = await writePlugin(dir, "dev", { "web.ts": 'export default "old_123";' });
			symlinkSync(outside, join(root, "p"), "dir");
			const plugins = createPlugins(
				{
					roots: [{ path: root, installed: true }],
					kinds: WEB,
					onError: () => {},
				},
				context,
			);
			try {
				expect(await webOf(plugins)).toContain("old_123");
				writeFileSync(join(outside, "web.ts"), 'export default "new_456";');
				await plugins.apply([NO_PAGES], context);
				expect(await webOf(plugins)).toContain("old_123");
			} finally {
				plugins.close();
			}
		});
	});

	it("rediscovers a root's plugin link renamed over by another of the same name (Astra, round 3, must 4)", async () => {
		await deaf(async () => {
			const root = await tempRoot();
			const outside = await tempRoot();
			const one = await writePlugin(outside, "one", { "web.ts": 'export default "old_123";' });
			const two = await writePlugin(outside, "two", { "web.ts": 'export default "new_456";' });
			symlinkSync(one, join(root, "plugin"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			try {
				expect(await webOf(plugins)).toContain("old_123");
				symlinkSync(two, join(outside, "link"), "dir");
				replaceLink(join(outside, "link"), join(root, "plugin"));
				await plugins.apply([NO_PAGES], context);
				expect(await webOf(plugins)).toContain("new_456");
			} finally {
				plugins.close();
			}
		});
	});

	it("ships a plugin whose folder was renamed after another plugin came (Astra 2, round 4)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "p", { "web.ts": "export default 1;" });
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name).sort();
			try {
				expect(await names()).toEqual(["p"]);
				await writePlugin(root, "q", { "web.ts": "export default 2;" });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["p", "q"]);
				renameSync(dir, join(root, "renamed"));
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["q", "renamed"]);
			} finally {
				plugins.close();
			}
		});
	});

	it.each(["in the root", "linked into the root"] as const)(
		"ships the plugin a repository %s selects after its chord.plugins changes",
		async (location) => {
			await deaf(async () => {
				const root = await tempRoot();
				const pack = join(location === "in the root" ? root : await tempRoot(), "pack");
				await writePlugin(pack, "one", { "web.ts": "export default 1;" });
				await writePlugin(pack, "two", { "web.ts": "export default 2;" });
				const manifest = join(pack, "package.json");
				const listing = (folder: string) => JSON.stringify({ chord: { plugins: [folder] } });
				writeFileSync(manifest, listing("one"));
				if (location === "linked into the root") {
					symlinkSync(pack, join(root, "pack"), "dir");
				}
				const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
				try {
					const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
					expect(await names()).toEqual(["pack/one"]);
					writeFileSync(manifest, listing("two"));
					await plugins.apply([NO_PAGES], context);
					expect(await names()).toEqual(["pack/two"]);
				} finally {
					plugins.close();
				}
			});
		},
	);

	it.each(["in the root", "linked into the root"] as const)(
		"discovers a plugin %s after its invalid manifest is repaired",
		async (location) => {
			await deaf(async () => {
				const root = await tempRoot();
				const dir = await writePlugin(location === "in the root" ? root : await tempRoot(), "p", {
					"web.ts": "export default 1;",
				});
				if (location === "linked into the root") {
					symlinkSync(dir, join(root, "p"), "dir");
				}
				const manifest = join(dir, "package.json");
				writeFileSync(manifest, "{");
				const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
				try {
					expect(await plugins.scripts("web", context)).toEqual([]);
					writeFileSync(manifest, JSON.stringify({ name: "p", type: "module" }));
					await plugins.apply([NO_PAGES], context);
					expect((await plugins.scripts("web", context)).map(({ plugin }) => plugin.name)).toEqual(["p"]);
				} finally {
					plugins.close();
				}
			});
		},
	);

	it("ships a linked plugin again once its missing facet file is back (Astra 3, round 7)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(await realpath(await tempRoot()), "p", {
				"web.ts": "export default 1;",
			});
			const manifest = join(dir, "web.ts");
			symlinkSync(dir, join(root, "p"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
			try {
				expect(await names()).toEqual(["p"]);
				rmSync(manifest);
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual([]);
				writeFileSync(manifest, "export default 2;");
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["p"]);
			} finally {
				plugins.close();
			}
		});
	});

	it("ships a linked plugin whose directory went and came back with its package.json (D185)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const outside = await realpath(await tempRoot());
			const dir = await writePlugin(outside, "p", { "web.ts": "export default 1;" });
			symlinkSync(dir, join(root, "p"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
			try {
				expect(await names()).toEqual(["p"]);
				rmSync(dir, { recursive: true });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual([]);
				// The link leads nowhere meanwhile; its directory comes back whole.
				await plugins.apply([NO_PAGES], context);
				await writePlugin(outside, "p", { "web.ts": "export default 2;" });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["p"]);
			} finally {
				plugins.close();
			}
		});
	});

	it("keeps a plugin two roots link to as the earlier root's, an installed later root's duplicate aside (Astra 4, round 7)", async () => {
		await deaf(async () => {
			const dir = await realpath(await tempRoot());
			const root = join(dir, "myplugins");
			const installed = join(dir, "shipped", "plugins");
			const plugin = await writePlugin(dir, "p", { "web.ts": "export default 1;" });
			for (const each of [root, installed]) {
				mkdirSync(each, { recursive: true });
				symlinkSync(plugin, join(each, "p"), "dir");
			}
			const plugins = createPlugins(
				{
					roots: [root, { path: installed, installed: true }],
					kinds: WEB,
					onError: () => {},
				},
				context,
			);
			const shipped = async () =>
				(await plugins.scripts("web", context)).map(({ plugin: found }) => [found.name, found.root]);
			try {
				expect(await shipped()).toEqual([["p", root]]);
				writeFileSync(join(plugin, "web.ts"), "export default 2;");
				await plugins.apply([NO_PAGES], context);
				expect(await shipped()).toEqual([["p", root]]);
				expect((await plugins.scripts("web", context))[0].built).toMatchObject({ kind: "script" });
			} finally {
				plugins.close();
			}
		});
	});

	it("ships the plugin a root's link names after the link was unlinked and made again to another package (Astra 2, round 8)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const outside = await realpath(await tempRoot());
			symlinkSync(join(outside, "one"), join(root, "p"), "dir");
			const valid = await writePlugin(outside, "valid", { "web.ts": "export default 1;" });
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
			try {
				expect(await names()).toEqual([]);
				unlinkSync(join(root, "p"));
				symlinkSync(valid, join(root, "p"), "dir");
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["p"]);
			} finally {
				plugins.close();
			}
		});
	});

	it("ships again a plugin a linked package lists in chord.plugins once its folder is back (Astra 3, round 8)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const pack = join(await realpath(await tempRoot()), "package");
			await writePlugin(pack, "sub", { "web.ts": "export default 1;" });
			writeFileSync(join(pack, "package.json"), JSON.stringify({ chord: { plugins: ["sub"] } }));
			symlinkSync(pack, join(root, "pack"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
			try {
				expect(await names()).toEqual(["pack/sub"]);
				rmSync(join(pack, "sub"), { recursive: true });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual([]);
				await writePlugin(pack, "sub", { "web.ts": "export default 2;" });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["pack/sub"]);
			} finally {
				plugins.close();
			}
		});
	});

	it("ships again the plugin of a linked repository (its facet files in src/) once the repository is back (Astra 3, round 8)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const checkout = join(await realpath(await tempRoot()), "checkout");
			await writeFiles(join(checkout, "src"), { "web.ts": "export default 1;" });
			symlinkSync(checkout, join(root, "checkout"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
			try {
				expect(await names()).toEqual(["checkout"]);
				rmSync(checkout, { recursive: true });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual([]);
				await writeFiles(join(checkout, "src"), { "web.ts": "export default 2;" });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["checkout"]);
			} finally {
				plugins.close();
			}
		});
	});

	it("ships a plugin a linked package's chord.plugins glob gains, nothing else changed (D191)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const pack = join(await realpath(await tempRoot()), "package");
			await writePlugin(join(pack, "plugins"), "one", { "web.ts": "export default 1;" });
			writeFileSync(join(pack, "package.json"), JSON.stringify({ chord: { plugins: ["plugins/*"] } }));
			symlinkSync(pack, join(root, "pack"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
			try {
				expect(await names()).toEqual(["pack/plugins/one"]);
				await writePlugin(join(pack, "plugins"), "two", { "web.ts": "export default 2;" });
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["pack/plugins/one", "pack/plugins/two"]);
			} finally {
				plugins.close();
			}
		});
	});

	it("asks for an install for a package.json edited with no event (D191)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "p", { "web.ts": "export default 1;" });
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			try {
				await plugins.scripts("web", context);
				writeFileSync(
					join(dir, "package.json"),
					JSON.stringify({ name: "p", type: "module", dependencies: { marked: "1.0.0" } }),
				);
				await plugins.apply([NO_PAGES], context);
				expect(plugins.state.value).toMatchObject({ install: ["p"] });
			} finally {
				plugins.close();
			}
		});
	});

	it("reads nothing of an installed root at an apply: it is listed once (D191, D26, D210)", async () => {
		await deaf(async () => {
			const dir = await realpath(await tempRoot());
			const installed = join(dir, "shipped", "plugins");
			const root = join(dir, "plugins");
			await writePlugin(installed, "builtin", { "web.ts": "export default 1;" });
			await writePlugin(root, "p", { "web.ts": "export default 2;" });
			const plugins = createPlugins(
				{
					roots: [{ path: installed, installed: true }, root],
					kinds: WEB,
					onError: () => {},
				},
				context,
			);
			try {
				expect((await plugins.scripts("web", context)).map(({ plugin }) => plugin.name)).toEqual(["builtin", "p"]);
				io.touched.length = 0;
				await plugins.apply([NO_PAGES], context);
				expect(io.touched.filter((path) => path.startsWith(installed))).toEqual([]);
				expect(io.touched.some((path) => path.startsWith(root))).toBe(true);
			} finally {
				plugins.close();
			}
		});
	});

	it("reads nothing under node_modules at an apply: a root's plugin linked into node_modules (Astra 4, round 5)", async () => {
		await deaf(async () => {
			const dir = await realpath(await tempRoot());
			const root = join(dir, "plugins");
			const target = await writePlugin(join(dir, "node_modules"), "p", { "web.ts": "export default 1;" });
			mkdirSync(root);
			symlinkSync(target, join(root, "p"), "dir");
			const plugins = createPlugins({ roots: [root], kinds: WEB, onError: () => {} }, context);
			try {
				expect((await plugins.scripts("web", context))[0].built.kind).toBe("script");
				reads.opens.clear();
				await plugins.apply([NO_PAGES], context);
				expect([...reads.opens.keys()].filter((path) => path.startsWith(join(dir, "node_modules")))).toEqual([]);
			} finally {
				plugins.close();
			}
		});
	});
});

describe("discovery follows the sweep's rules (D207, D210; ERNDL-1294 round 10)", () => {
	/** The component over `roots` (web facets only), what it reported, and the names its web set ships. */
	const over = (roots: readonly PluginRoot[], kinds: Readonly<Record<string, KindDefinition>> = WEB) => {
		const reported: PluginsError[] = [];
		const plugins = createPlugins({ roots, kinds, onError: (error) => reported.push(error) }, context);
		const names = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin.name);
		return { plugins, reported, names };
	};

	/** The paths of the `compare_failed` reports among `reported`. */
	const unread = (reported: readonly PluginsError[]) =>
		reported.flatMap((error) => (error.kind === "compare_failed" ? [error.paths] : []));

	it("keeps a root's last complete listing when its discovery finds no descriptor, reporting the path once (Astra T114)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const manifest = join(await writePlugin(root, "p", { "web.ts": "export default 1;" }), "package.json");
			const gone = await writePlugin(root, "q", { "web.ts": "export default 2;" });
			const { plugins, reported, names } = over([root]);
			try {
				expect(await names()).toEqual(["p", "q"]);
				// `q` went too, but the root's listing has no answer: it keeps its last complete one, whole.
				rmSync(gone, { recursive: true });
				io.unavailable.add(`readFile ${manifest}`);
				const during = await plugins.apply([NO_PAGES], context);
				expect(during.stopped).toBeUndefined();
				expect(await names()).toEqual(["p", "q"]);
				expect(unread(reported)).toEqual([[manifest]]);
				io.unavailable.clear();
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["p"]);
				expect(unread(reported)).toEqual([[manifest]]);
			} finally {
				io.unavailable.clear();
				plugins.close();
			}
		});
	});

	it("keeps the set mark when a root's listing found no descriptor, until a discovery reads every root (Astra, round 10)", async () => {
		const dir = await realpath(await tempRoot());
		const [shipped, user] = [join(dir, "shipped"), join(dir, "user")];
		await writePlugin(shipped, "core", { "web.ts": "export default 0;" });
		mkdirSync(user);
		await settleFileEvents();
		const { plugins, reported, names } = over([{ path: shipped, required: true, installed: true }, user]);
		try {
			expect(await names()).toEqual(["core"]);
			await settleFileEvents();
			writeFileSync(join(user, "draft.web.ts"), "export default 1;");
			await settleFileEvents();
			await waitFor(() => expect(plugins.state.value.set).toBe(true));
			io.unavailable.add(`readdir ${user}`);
			await plugins.apply([NO_PAGES], context);
			expect(unread(reported)).toContainEqual([user]);
			expect(await names()).toEqual(["core"]);
			expect(plugins.state.value.set).toBe(true);
			io.unavailable.clear();
			await plugins.apply([NO_PAGES], context);
			expect(await names()).toEqual(["core", "draft"]);
			expect(plugins.state.value.set).toBe(false);
		} finally {
			io.unavailable.clear();
			plugins.close();
		}
	});

	it("takes no call that found no descriptor for a missing entry: a stat, a real path (D207)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "p", { "web.ts": "export default 1;" });
			const { plugins, reported, names } = over([root]);
			try {
				expect(await names()).toEqual(["p"]);
				for (const call of [`stat ${dir}`, `realpath ${root}`]) {
					io.unavailable.add(call);
					await plugins.apply([NO_PAGES], context);
					io.unavailable.clear();
					expect(await names()).toEqual(["p"]);
				}
				expect(unread(reported)).toEqual([[dir], [root]]);
			} finally {
				io.unavailable.clear();
				plugins.close();
			}
		});
	});

	it("fails a first discovery whose installed root found no descriptor, and lists it whole at the next use (Astra T356)", async () => {
		await deaf(async () => {
			const installed = join(await realpath(await tempRoot()), "shipped");
			const manifest = join(await writePlugin(installed, "p", { "web.ts": "export default 1;" }), "package.json");
			const { plugins, names } = over([{ path: installed, installed: true }]);
			try {
				io.unavailable.add(`readFile ${manifest}`);
				await expect(names()).rejects.toMatchObject({ code: "EMFILE" });
				io.unavailable.clear();
				await plugins.apply([NO_PAGES], context);
				expect(await names()).toEqual(["p"]);
			} finally {
				io.unavailable.clear();
				plugins.close();
			}
		});
	});

	for (const linkedFirst of [true, false]) {
		it(`rebuilds a plugin another root wins, its files unchanged: ${linkedFirst ? "the first root loses it" : "the first root gains it"} (Astra T158)`, async () => {
			await deaf(async () => {
				const dir = await realpath(await tempRoot());
				const [own, user] = [join(dir, "own"), join(dir, "user")];
				const shared = await writePlugin(dir, "p", { "web.ts": 'export default "v1";' });
				mkdirSync(own);
				mkdirSync(user);
				symlinkSync(shared, join(user, "p"), "dir");
				if (linkedFirst) {
					symlinkSync(shared, join(own, "p"), "dir");
				}
				const { plugins } = over([{ path: own, required: true }, user]);
				const shipped = async () => (await plugins.scripts("web", context)).map(({ plugin }) => plugin);
				try {
					expect((await shipped())[0]).toMatchObject({ root: linkedFirst ? own : user, required: linkedFirst });
					if (linkedFirst) {
						unlinkSync(join(own, "p"));
					} else {
						symlinkSync(shared, join(own, "p"), "dir");
					}
					const rolled = await plugins.apply([NO_PAGES], context);
					expect(rolled.stopped).toBeUndefined();
					expect((await shipped())[0]).toMatchObject({
						dir: shared,
						root: linkedFirst ? user : own,
						required: !linkedFirst,
					});
					writeFileSync(join(shared, "web.ts"), 'export default "v2";');
					await plugins.apply([NO_PAGES], context);
					const built = (await plugins.scripts("web", context))[0].built;
					expect(built.kind === "script" && built.source.includes('"v2"')).toBe(true);
				} finally {
					plugins.close();
				}
			});
		});
	}

	it("lets go of what a plugin's facet held once an installed root wins it (D207)", async () => {
		await deaf(async () => {
			const dir = await realpath(await tempRoot());
			const [user, installed] = [join(dir, "user"), join(dir, "shipped")];
			const shipped = await writePlugin(installed, "p", { "web.ts": 'export default "v1";' });
			mkdirSync(user);
			symlinkSync(shipped, join(user, "p"), "dir");
			const { plugins } = over([user, { path: installed, installed: true }]);
			// The component's marks are its watcher's.
			const watcher = plugins.state;
			assert(watcher instanceof PluginWatcher);
			const file = join(shipped, "web.ts");
			try {
				await plugins.scripts("web", context);
				unlinkSync(join(user, "p"));
				await plugins.apply([NO_PAGES], context);
				expect((await plugins.scripts("web", context))[0].plugin.root).toBe(installed);
				const tracked = watcher.tracked;
				reads.opens.clear();
				await plugins.apply([NO_PAGES], context);
				expect(reads.opens.get(file)).toBeUndefined();
				expect(watcher.tracked).toBe(tracked);
			} finally {
				plugins.close();
			}
		});
	});

	it("drops the install mark of a directory plugin replaced by a single-file plugin of its name (Astra T99)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "p", { "web.ts": "export default 1;" });
			const { plugins } = over([root]);
			try {
				await plugins.scripts("web", context);
				writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", dependencies: { marked: "1.0.0" } }));
				await plugins.apply([NO_PAGES], context);
				expect(plugins.state.value).toMatchObject({ install: ["p"] });
				rmSync(dir, { recursive: true });
				writeFileSync(join(root, "p.web.ts"), 'export default "single";');
				await plugins.apply([NO_PAGES], context);
				expect((await plugins.scripts("web", context))[0].plugin.layout).toBe("file");
				expect(plugins.state.value).toMatchObject({ install: [] });
			} finally {
				plugins.close();
			}
		});
	});

	it("lists the roots once for first uses of several kinds at once (Astra T297)", async () => {
		await deaf(async () => {
			const root = await realpath(await tempRoot());
			const dir = await writePlugin(root, "p", { "web.ts": "export default 1;", "worker.ts": "" });
			const { plugins } = over([root], {
				web: { platform: "browser", hostPackages: [] },
				worker: { platform: "node", hostPackages: [] },
			});
			try {
				holdRead(join(dir, "package.json"));
				io.calls.length = 0;
				const web = plugins.scripts("web", context);
				await reads.reached.promise;
				const worker = plugins.scripts("worker", context);
				reads.resume.resolve(undefined);
				await Promise.all([web, worker]);
				// One discovery: one real path of the root (the file watcher's scans take none).
				expect(io.calls.filter((call) => call === `realpath ${root}`)).toHaveLength(1);
			} finally {
				reads.resume.resolve(undefined);
				plugins.close();
			}
		});
	});

	it("compares two discoveries by name in linear work: no scan of the earlier plugins per plugin (Astra T403)", async () => {
		const counts: number[] = [];
		await deaf(async () => {
			for (const size of [16, 32]) {
				const root = await realpath(await tempRoot());
				for (let index = 0; index < size; index++) {
					await writePlugin(root, `p${index}`, { "web.ts": "export default 1;" });
				}
				const { plugins } = over([root]);
				try {
					await plugins.scripts("web", context);
					let count = 0;
					for (const plugin of plugins.discovery.plugins) {
						const { name } = plugin;
						Object.defineProperty(plugin, "name", {
							get: () => {
								count++;
								return name;
							},
						});
					}
					expect((await plugins.build([], context)).facets).toEqual([]);
					counts.push(count);
				} finally {
					plugins.close();
				}
			}
		});
		// The same few reads of each earlier plugin's name per build at both sizes (the build's own comparison, and what
		// still runs): linear, no scan per plugin.
		expect(counts[1]).toBe(counts[0] * 2);
		expect(counts[0]).toBeLessThanOrEqual(16 * 2);
	});
});

describe("roots in a stack: specificity (ERNDL-1839)", () => {
	const KINDS = {
		server: { platform: "node", hostPackages: [] },
		worker: { platform: "node", hostPackages: [] },
	} as const;
	const facet = (label: string) => `export default { setup() { return ${JSON.stringify(label)}; } };`;
	const stopsAtServer: RolloutStep = {
		name: "server",
		kinds: ["server"],
		reload: async () => {
			throw new Error("stopped");
		},
	};
	const quiet = (kinds: readonly string[]): RolloutStep => ({
		name: kinds.join(),
		kinds,
		reload: async () => ({ hosts: [] }),
	});

	/** The component over two roots of the stack "owner" (the Pi's own first), what it reported; `install`: its npm. */
	const stacked = async (install?: PluginsOptions["install"]) => {
		const own = await realpath(await tempRoot());
		const shared = await realpath(await tempRoot());
		await settleFileEvents();
		const reported: PluginsError[] = [];
		const roots: PluginRoot[] = [
			{ path: own, stack: "owner" },
			{ path: shared, stack: "owner" },
		];
		const plugins = createPlugins(
			{
				roots,
				kinds: KINDS,
				...(install === undefined ? {} : { install }),
				onError: (error) => reported.push(error),
			},
			context,
		);
		return { own, shared, plugins, reported };
	};

	/** A discovery that builds nothing (its plugin is unknown): a scoped apply of another plugin, as far as `a` goes. */
	const discoverOnly = (plugins: Plugins) =>
		expect(plugins.installDependencies("unknown", context)).rejects.toThrow('no plugin "unknown"');

	/** The files `script`'s build read. */
	const inputsOf = (script: { readonly built: Build.BuiltFacet } | undefined) =>
		script?.built.kind === "script" ? script.built.inputs.map(({ file }) => file) : [];

	it("pairs a kind's first set with the build of the copy that wins now, after a rollout stopped before it: both ways (R4-1)", async () => {
		for (const way of ["own arrives", "own goes"] as const) {
			const { own, shared, plugins } = await stacked();
			try {
				await writeFiles(join(shared, "a"), { "worker.ts": facet("shared") });
				if (way === "own goes") {
					await writeFiles(join(own, "a"), { "worker.ts": facet("own") });
				}
				await settleFileEvents();
				// Builds `a`'s worker facet; the rollout stops before the worker set is made.
				const stopped = await plugins.apply([stopsAtServer, quiet(["worker"])], context);
				expect(stopped.stopped?.step).toBe("server");
				expect(plugins.current("worker")).toBeUndefined();
				if (way === "own arrives") {
					await writeFiles(join(own, "a"), { "worker.ts": facet("own") });
				} else {
					rmSync(join(own, "a"), { recursive: true });
				}
				await settleFileEvents();
				await discoverOnly(plugins);
				const winner = join(way === "own arrives" ? own : shared, "a");
				const [script] = await plugins.scripts("worker", context);
				expect(script.plugin.dir).toBe(winner);
				expect(inputsOf(script)).toEqual([join(winner, "worker.ts")]);
				await plugins.apply([quiet(["server", "worker"])], context);
				expect(inputsOf(plugins.current("worker")?.[0])).toEqual([join(winner, "worker.ts")]);
				expect(plugins.state.value.dirty).toEqual([]);
			} finally {
				plugins.close();
			}
		}
	});

	it("keeps a copy from a shadowed linked plugin the root's own: own arrives, goes, then the shared folder goes", async () => {
		const { own, shared, plugins } = await stacked();
		const elsewhere = await realpath(await tempRoot());
		try {
			await writeFiles(join(elsewhere, "a"), {
				"contract.ts": 'export const label = "one";',
				"server.ts": facet("a"),
			});
			symlinkSync(join(elsewhere, "a"), join(shared, "a"));
			await writeFiles(join(shared, "b"), {
				"server.ts": 'import { label } from "../a/contract.ts";\nexport default { setup() { return label; } };',
			});
			await settleFileEvents();
			const steps = [quiet(["server"])];
			await plugins.scripts("server", context);
			const dirty = async () => {
				await plugins.changedBase(context);
				return plugins.state.value.dirty;
			};
			const editContract = async (label: string) => {
				await writeFile(join(elsewhere, "a", "contract.ts"), `export const label = "${label}";`);
				expect(await dirty()).toContain("b");
				await plugins.apply(steps, context);
				expect(await dirty()).toEqual([]);
			};
			// Own `a` arrives: the shared one is shadowed, and `b`'s copy of its contract stays legal in a fresh build.
			await writeFiles(join(own, "a"), { "server.ts": facet("own") });
			await plugins.apply(steps, context);
			expect(plugins.discovery.shadowed.map(({ plugin }) => plugin.dir)).toEqual([join(elsewhere, "a")]);
			const fresh = await plugins.build(["b"], context);
			expect(fresh.facets.map(({ plugin, kind }) => [plugin, kind])).toEqual([["b", "script"]]);
			await editContract("two");
			// Own `a` goes: the shared one wins and is built.
			rmSync(join(own, "a"), { recursive: true });
			const back = await plugins.apply(steps, context);
			expect(back.stopped).toBeUndefined();
			expect(plugins.current("server")?.find(({ plugin }) => plugin.name === "a")?.plugin.dir).toBe(
				join(elsewhere, "a"),
			);
			await editContract("three");
			// The shared folder goes: `b` read a file of a plugin directory gone, and is latched as a reader.
			unlinkSync(join(shared, "a"));
			const latched = await plugins.build([], context);
			expect(latched.removed).toEqual(["a"]);
			expect(latched.facets.map(({ plugin, kind }) => [plugin, kind])).toEqual([["b", "failed"]]);
		} finally {
			plugins.close();
		}
	});

	it("asks for no install when another copy wins the name, packaged or not, both ways; nor when it comes and goes again (R4-2)", async () => {
		for (const packaged of ["own", "shared"] as const) {
			const { own, shared, plugins } = await stacked();
			try {
				const copy = (root: string, label: string) =>
					root === (packaged === "own" ? own : shared)
						? writePlugin(root, "a", { "server.ts": facet(label) }, { version: label })
						: writeFiles(join(root, "a"), { "server.ts": facet(label) });
				await copy(own, "1.0.0");
				await copy(shared, "2.0.0");
				await settleFileEvents();
				const marks = async () => {
					await plugins.apply([quiet(["server"])], context);
					return plugins.state.value;
				};
				expect(await marks()).toMatchObject({ dirty: [], install: [] });
				rmSync(join(own, "a"), { recursive: true });
				expect(await marks()).toMatchObject({ dirty: [], install: [] });
				expect(plugins.current("server")?.[0].plugin.dir).toBe(join(shared, "a"));
				await copy(own, "3.0.0");
				expect(await marks()).toMatchObject({ dirty: [], install: [] });
				rmSync(join(own, "a"), { recursive: true });
				expect(await marks()).toMatchObject({ dirty: [], install: [] });
			} finally {
				plugins.close();
			}
		}
	});

	it("builds a plugin whose winner a discovery queued before the build's own published (Opus S1, Astra M1)", async () => {
		const { own, shared, plugins } = await stacked(NO_NPM);
		try {
			await writeFiles(join(shared, "x"), { "server.ts": facet("shared") });
			const y = await writePlugin(shared, "y", { "server.ts": facet("y") }, { dependencies: {} });
			await plugins.scripts("server", context);
			await writeFiles(join(own, "x"), { "server.ts": facet("own") });
			await settleFileEvents();
			// An install's discovery, held at a read of `y`'s package.json, finds own `x`.
			holdRead(join(y, "package.json"));
			const installing = plugins.installDependencies("y", context);
			await reads.reached.promise;
			// A build called now (as an apply does once it read its marks) compares with the discovery as of its call.
			const building = plugins.build([], context);
			reads.resume.resolve(undefined);
			await installing;
			const built = await building;
			expect(built.plugins.x.dir).toBe(join(own, "x"));
			expect(built.facets.map(({ plugin }) => plugin)).toContain("x");
		} finally {
			plugins.close();
		}
	});

	it("latches no copy that won a name while an install of the other copy ran, nor a build started after it (Astra)", async () => {
		const npm = await heldNpm();
		const { own, shared, plugins } = await stacked(npm.install);
		try {
			await writePlugin(
				shared,
				"x",
				{ "server.ts": facet("shared"), "contract.ts": 'export { msg } from "dep";' },
				{ dependencies: { dep: "1.0.0" } },
			);
			await writePackage(join(shared, "x"), "dep", { "index.js": 'exports.msg = "hi";' });
			// `y` has a worker facet only, which bundles `dep` through `x`'s contract: no worker set exists yet.
			await writeFiles(join(shared, "y"), {
				"worker.ts": 'import { msg } from "../x/contract.ts";\nexport default { setup() { return msg; } };',
			});
			await plugins.scripts("server", context);
			await held(plugins, "x", npm, async () => {
				// Own `x` wins and is applied while the shared copy's install runs.
				await writePlugin(own, "x", { "server.ts": facet("own") }, { dependencies: {} });
				await plugins.apply([quiet(["server"])], context);
				expect(plugins.state.value).toMatchObject({ dirty: [], install: [] });
			});
			expect(plugins.state.value).toMatchObject({ dirty: [], install: [] });
			// The worker kind's first set builds `y` after the install: nothing in it is stale.
			const [script] = await plugins.scripts("worker", context);
			expect(script.built.kind === "script" ? script.built.tops : []).toEqual([join(shared, "x")]);
			await plugins.changedBase(context);
			expect(plugins.state.value).toMatchObject({ dirty: [], install: [] });
		} finally {
			plugins.close();
		}
	});

	it("removes only the selected name a broken repository of a root with only claims; the shared sibling keeps running (Astra)", async () => {
		const own = await realpath(await tempRoot());
		const shared = await realpath(await tempRoot());
		const listing = JSON.stringify({ chord: { plugins: ["a", "b"] } });
		await writeFiles(own, { "suite/package.json": listing, "suite/a/server.ts": facet("own a") });
		await writeFiles(shared, {
			"suite/package.json": listing,
			"suite/a/server.ts": facet("shared a"),
			"suite/b/server.ts": facet("shared b"),
		});
		await settleFileEvents();
		const roots: PluginRoot[] = [
			{ path: own, stack: "owner", only: ["suite/a"] },
			{ path: shared, stack: "owner" },
		];
		const plugins = createPlugins({ roots, kinds: KINDS, onError: () => {} }, context);
		try {
			const named = (scripts: readonly { readonly plugin: { readonly name: string; readonly dir: string } }[]) =>
				scripts.map(({ plugin }) => [plugin.name, plugin.dir]);
			expect(named(await plugins.scripts("server", context))).toEqual([
				["suite/a", join(own, "suite", "a")],
				["suite/b", join(shared, "suite", "b")],
			]);
			await writeFile(join(own, "suite", "package.json"), "{");
			const shipped: string[][] = [];
			const step: RolloutStep = {
				name: "server",
				kinds: ["server"],
				reload: async (built) => {
					shipped.push([...built.removed]);
					return { hosts: [] };
				},
			};
			await plugins.apply([step], context);
			expect(shipped).toEqual([["suite/a"]]);
			expect(plugins.current("server")?.map(({ plugin }) => [plugin.name, plugin.dir])).toEqual([
				["suite/b", join(shared, "suite", "b")],
			]);
		} finally {
			plugins.close();
		}
	});

	it("loads no shared copy of a selected repository whose listing turns empty (Astra)", async () => {
		const own = await realpath(await tempRoot());
		const shared = await realpath(await tempRoot());
		await writeFiles(own, {
			"suite/package.json": JSON.stringify({ chord: { plugins: ["."] } }),
			"suite/server.ts": facet("own"),
		});
		await writeFiles(shared, { "suite/server.ts": facet("shared") });
		await settleFileEvents();
		const roots: PluginRoot[] = [
			{ path: own, stack: "owner", only: ["suite"] },
			{ path: shared, stack: "owner" },
		];
		const plugins = createPlugins({ roots, kinds: KINDS, onError: () => {} }, context);
		try {
			expect((await plugins.scripts("server", context))[0].plugin.root).toBe(own);
			await writeFiles(own, { "suite/package.json": JSON.stringify({ chord: { plugins: [] } }) });
			expect((await plugins.apply([quiet(["server"])], context)).stopped).toBeUndefined();
			expect(plugins.current("server")).toEqual([]);
		} finally {
			plugins.close();
		}
	});

	it("keeps a root's stack with its last complete listing when its discovery finds no descriptor", async () => {
		await deaf(async () => {
			const { own, shared, plugins, reported } = await stacked();
			try {
				const manifest = join(await writePlugin(own, "a", { "server.ts": facet("own") }), "package.json");
				await writePlugin(shared, "a", { "server.ts": facet("shared") });
				await plugins.scripts("server", context);
				io.unavailable.add(`readFile ${manifest}`);
				await plugins.apply([quiet(["server"])], context);
				expect(reported.map(({ kind }) => kind)).toEqual(["compare_failed"]);
				expect(plugins.discovery.shadowed.map(({ plugin, by }) => [plugin.dir, by])).toEqual([
					[join(shared, "a"), join(own, "a")],
				]);
				expect(plugins.discovery.problems).toEqual([]);
			} finally {
				io.unavailable.clear();
				plugins.close();
			}
		});
	});
});
