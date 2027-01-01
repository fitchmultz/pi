import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { DefaultPackageManager, type ResolvedPaths } from "../src/core/package-manager.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { ConfigSelectorComponent } from "../src/modes/interactive/components/config-selector.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("config selector", () => {
	let tempDir: string;
	let agentDir: string;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
		tempDir = mkdtempSync(join(tmpdir(), "pi-config-selector-"));
		agentDir = join(tempDir, "agent");
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	const createSettings = () => SettingsManager.create(tempDir, agentDir, { projectTrusted: true });
	const packageManager = (settingsManager: SettingsManager) =>
		new DefaultPackageManager({ settingsManager, cwd: tempDir, agentDir });

	async function openPackageConfig(settings: SettingsManager, scope: "global" | "project") {
		const global = await packageManager(
			SettingsManager.create(tempDir, agentDir, { projectTrusted: false }),
		).resolve();
		const project = await packageManager(settings).resolve();
		return new ConfigSelectorComponent(
			{ global, project },
			settings,
			tempDir,
			agentDir,
			() => {},
			() => {},
			() => {},
			24,
			scope,
		).getResourceList();
	}

	function makePackage(root: string) {
		mkdirSync(join(root, "extensions"), { recursive: true });
		writeFileSync(join(root, "extensions", "bar.ts"), "export default () => {};\n");
	}

	it("reflects global toggles in inherited project checkboxes and override cycling", () => {
		const paths: ResolvedPaths = {
			extensions: [
				{
					path: join(agentDir, "extensions", "test.ts"),
					enabled: true,
					metadata: { source: "auto", scope: "user", origin: "top-level", baseDir: agentDir },
				},
			],
			skills: [],
			prompts: [],
			themes: [],
		};
		const settings = SettingsManager.fromStorage(new InMemorySettingsStorage(), { projectTrusted: true });
		const selector = new ConfigSelectorComponent(
			{ global: paths, project: paths },
			settings,
			tempDir,
			agentDir,
			() => {},
			() => {},
			() => {},
		);
		const list = selector.getResourceList();
		const render = () => stripAnsi(list.render(100).join("\n"));

		list.handleInput(" ");
		list.handleInput("\t");
		expect(render()).toContain("[ ] test.ts  inherited global");
		list.handleInput(" ");
		expect(render()).toContain("[+] test.ts  project load");
		list.handleInput(" ");
		expect(render()).toContain("[-] test.ts  project unload");
		list.handleInput(" ");
		expect(render()).toContain("[ ] test.ts  inherited global");
	});

	// PIF-492
	it.each(["global", "project"] as const)("preserves independent package edits in %s mode", async (scope) => {
		const source = join(tempDir, "a-tools");
		const added = join(tempDir, "z-added.ts");
		const removed = join(tempDir, "z-removed.ts");
		mkdirSync(join(source, "extensions"), { recursive: true });
		for (const path of [join(source, "extensions", "bar.ts"), join(source, "extensions", "foo.ts"), added, removed]) {
			writeFileSync(path, "export default () => {};\n");
		}
		const local = scope === "project";
		const options = { local };
		const initial = packageManager(createSettings());
		await initial.installAndPersist(source);
		await initial.installAndPersist(removed, options);

		const stale = createSettings();
		const staleList = await openPackageConfig(stale, scope);

		const independent = packageManager(createSettings());
		expect(await independent.removeAndPersist(removed, options)).toBe(true);
		await independent.installAndPersist(added, options);
		const fresh = createSettings();
		const freshList = await openPackageConfig(fresh, scope);
		freshList.handleInput("\x1b[B"); // Select foo.ts.
		freshList.handleInput(" ");
		expect(await fresh.flushWrites()).toEqual([]);

		staleList.handleInput(" "); // Toggle bar.ts from the independently opened selector.
		expect(await stale.flushWrites()).toEqual([]);
		const persisted = createSettings();
		const packages = (local ? persisted.getProjectSettings() : persisted.getGlobalSettings()).packages;
		const base = local ? join(tempDir, CONFIG_DIR_NAME) : agentDir;
		const filtered = {
			source: relative(base, source),
			...(local ? { autoload: false } : {}),
			extensions: [`-${join("extensions", "foo.ts")}`, `-${join("extensions", "bar.ts")}`],
		};
		const installed = relative(base, added);
		expect(packages).toEqual(local ? [installed, filtered] : [filtered, installed]);
	});

	// PIF-492
	it.each(["global", "project"] as const)("keeps the %s npm pin updated while config was open", async (scope) => {
		const local = scope === "project";
		const base = local ? join(tempDir, CONFIG_DIR_NAME) : agentDir;
		const pkgDir = join(base, "npm", "node_modules", "pi-tools");
		const manifest = join(pkgDir, "package.json");
		makePackage(pkgDir);
		writeFileSync(manifest, JSON.stringify({ name: "pi-tools", version: "1.0.0" }));

		const initial = createSettings();
		const declaration = { source: "npm:pi-tools@1.0.0", autoload: true, skills: [] };
		if (local) {
			initial.setPackages(["npm:pi-tools@3.0.0"]);
			initial.setProjectPackages([declaration]);
			const globalPkgDir = join(agentDir, "npm", "node_modules", "pi-tools");
			makePackage(globalPkgDir);
			writeFileSync(join(globalPkgDir, "package.json"), JSON.stringify({ name: "pi-tools", version: "3.0.0" }));
		} else {
			initial.setPackages([declaration]);
		}
		expect(await initial.flushWrites()).toEqual([]);

		const stale = createSettings();
		const list = await openPackageConfig(stale, scope);
		const newer = createSettings();
		writeFileSync(manifest, JSON.stringify({ name: "pi-tools", version: "2.0.0" }));
		expect(packageManager(newer).addSourceToSettings("npm:pi-tools@2.0.0", { local })).toBe(true);
		expect(await newer.flushWrites()).toEqual([]);
		list.handleInput(" ");
		expect(await stale.flushWrites()).toEqual([]);

		const saved = createSettings();
		const toggled = {
			...declaration,
			source: "npm:pi-tools@2.0.0",
			extensions: [`-${join("extensions", "bar.ts")}`],
		};
		expect(saved.getGlobalSettings().packages).toEqual(local ? ["npm:pi-tools@3.0.0"] : [toggled]);
		expect(saved.getProjectSettings().packages).toEqual(local ? [toggled] : undefined);
	});

	// PIF-492
	it.each(["git", "local"] as const)("tracks the same package after a concurrent %s alias change", async (kind) => {
		const git = kind === "git";
		const pkgDir = git ? join(agentDir, "git", "github.com", "example", "pi-tools") : join(tempDir, "local-tools");
		const initialSource = git ? "git:github.com/example/pi-tools@v1" : pkgDir;
		const input = git ? "https://github.com/example/pi-tools.git@v2" : pkgDir;
		const savedSource = git ? input : relative(agentDir, pkgDir);
		makePackage(pkgDir);
		const initial = createSettings();
		initial.setPackages([initialSource]);
		expect(await initial.flushWrites()).toEqual([]);

		const stale = createSettings();
		const list = await openPackageConfig(stale, "global");
		const newer = createSettings();
		expect(packageManager(newer).addSourceToSettings(input)).toBe(true);
		expect(await newer.flushWrites()).toEqual([]);
		list.handleInput(" ");
		expect(await stale.flushWrites()).toEqual([]);

		expect(createSettings().getGlobalSettings().packages).toEqual([
			{ source: savedSource, extensions: [`-${join("extensions", "bar.ts")}`] },
		]);
	});

	// PIF-492
	it("keeps identical relative package paths in different settings scopes separate", async () => {
		const source = "./tools";
		makePackage(join(agentDir, source));
		const projectDir = join(tempDir, CONFIG_DIR_NAME);
		makePackage(join(projectDir, source));
		const settings = createSettings();
		settings.setPackages([source]);
		settings.setProjectPackages([source]);
		expect(await settings.flushWrites()).toEqual([]);

		const list = await openPackageConfig(settings, "project");
		list.handleInput(" "); // The inherited user's package sorts before the project's package.
		expect(await settings.flushWrites()).toEqual([]);
		expect(createSettings().getProjectSettings().packages).toEqual([
			source,
			{
				source: relative(projectDir, join(agentDir, source)),
				autoload: false,
				extensions: [`-${join("extensions", "bar.ts")}`],
			},
		]);
	});

	// PIF-492
	it.each([
		{ label: "global package", scope: "global", loose: false },
		{ label: "project-only package", scope: "project", loose: false },
		{ label: "project-only package with a separately configured global extension", scope: "project", loose: true },
	] as const)("does not restore a removed $label", async ({ scope, loose }) => {
		const source = join(tempDir, "tools");
		makePackage(source);
		const initial = createSettings();
		const local = scope === "project";
		await packageManager(initial).installAndPersist(source, { local });
		if (loose) {
			initial.setExtensionPaths([join(source, "extensions", "bar.ts")]);
		}
		expect(await initial.flushWrites()).toEqual([]);

		const stale = createSettings();
		const list = await openPackageConfig(stale, scope);
		expect(stripAnsi(list.render(120).join("\n"))).toContain(`(${local ? "project" : "user"})`);
		expect(await packageManager(createSettings()).removeAndPersist(source, { local })).toBe(true);
		list.handleInput(" ");
		expect(await stale.flushWrites()).toEqual([]);
		const saved = createSettings();
		expect((local ? saved.getProjectSettings() : saved.getGlobalSettings()).packages).toEqual([]);
	});

	// PIF-492
	it("can override an inherited package again after removing its last project filter", async () => {
		const source = join(tempDir, "tools");
		const projectSource = relative(join(tempDir, CONFIG_DIR_NAME), source);
		const rule = `-${join("extensions", "bar.ts")}`;
		const delta = { source: projectSource, autoload: false, extensions: [rule] };
		makePackage(source);
		const settings = createSettings();
		await packageManager(settings).installAndPersist(source);
		settings.setProjectPackages([delta]);
		expect(await settings.flushWrites()).toEqual([]);

		const list = await openPackageConfig(settings, "project");
		const render = () => stripAnsi(list.render(120).join("\n"));
		expect(render()).toContain("(project)");
		expect(render()).toContain("[-] bar.ts  project unload");
		list.handleInput(" "); // Force load.
		list.handleInput(" "); // Inherit.
		expect(await settings.flushWrites()).toEqual([]);
		expect(createSettings().getProjectSettings().packages).toEqual([]);
		expect(render()).toContain("[x] bar.ts  inherited global");
		list.handleInput(" "); // Force unload again without reopening config.
		expect(await settings.flushWrites()).toEqual([]);
		expect(createSettings().getProjectSettings().packages).toEqual([delta]);
	});

	it("keeps the selection when a cursor key leaves the query unchanged", () => {
		const packageRoot = join(tempDir, "pkg");
		const resolvedPaths: ResolvedPaths = {
			extensions: ["tool-a.ts", "tool-b.ts", "other.ts"].map((name) => ({
				path: join(packageRoot, "extensions", name),
				enabled: true,
				metadata: { source: "npm:pi-tools", scope: "user", origin: "package", baseDir: packageRoot },
			})),
			skills: [],
			prompts: [],
			themes: [],
		};
		const selector = new ConfigSelectorComponent(
			{ global: resolvedPaths, project: resolvedPaths },
			SettingsManager.fromStorage(new InMemorySettingsStorage(), { projectTrusted: true }),
			tempDir,
			join(tempDir, "agent"),
			() => {},
			() => {},
			() => {},
		);
		const list = selector.getResourceList();
		const selectedRow = () =>
			stripAnsi(list.render(120).join("\n"))
				.split("\n")
				.find((line) => line.startsWith(">") && line.includes(".ts"));

		for (const char of "tool") {
			list.handleInput(char);
		}
		list.handleInput("\x1b[B");
		expect(selectedRow()).toContain("tool-b");
		list.handleInput("\x1b[D"); // Left
		list.handleInput("\x1b[H"); // Home

		expect(selectedRow()).toContain("tool-b");
	});
});
