import assert from "node:assert/strict";
import { mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DefaultPackageManager, type ProgressEvent, parsePackageSource } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { mockPackageMethod, packageMethod, pathEndsWith, usePackageManager } from "./package-manager.test-fixtures.ts";

let tempDir: string;
let agentDir: string;
let settingsManager: SettingsManager;
let packageManager: DefaultPackageManager;
usePackageManager((fixture) => {
	({ tempDir, agentDir, settingsManager, packageManager } = fixture);
});

describe("npm packages", () => {
	it("should use npmCommand argv for npm installs without automatic audit", async () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["mise", "exec", "node@20", "--", "npm"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.install("npm:@scope/pkg");

		expect(runCommandSpy).toHaveBeenCalledWith(
			"mise",
			[
				"exec",
				"node@20",
				"--",
				"npm",
				"install",
				"@scope/pkg",
				"--prefix",
				realpathSync(join(agentDir, "npm")),
				"--legacy-peer-deps",
				"--no-audit",
				"--no-fund",
			],
			undefined,
		);
	});

	it("should pass legacy peer deps when uninstalling npm packages", async () => {
		mkdirSync(join(agentDir, "npm"), { recursive: true });
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.remove("npm:@scope/pkg");

		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			[
				"uninstall",
				"@scope/pkg",
				"--prefix",
				realpathSync(join(agentDir, "npm")),
				"--legacy-peer-deps",
				"--no-audit",
				"--no-fund",
			],
			undefined,
		);
	});

	// Regression test for #11358: npm writes nested package-lock.json entries for a symlinked --prefix
	it("should pass the real path as --prefix when the agent dir is a symlink", async () => {
		const realAgentDir = join(tempDir, "dotfiles", "agent");
		mkdirSync(realAgentDir, { recursive: true });
		const linkedAgentDir = join(tempDir, "linked-agent");
		symlinkSync(realAgentDir, linkedAgentDir, "dir");
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir: linkedAgentDir,
			settingsManager,
		});
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);
		const realNpmRoot = join(realpathSync(realAgentDir), "npm");

		await packageManager.install("npm:@scope/pkg");
		await packageManager.remove("npm:@scope/pkg");

		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			["install", "@scope/pkg", "--prefix", realNpmRoot, "--legacy-peer-deps", "--no-audit", "--no-fund"],
			undefined,
		);
		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			["uninstall", "@scope/pkg", "--prefix", realNpmRoot, "--legacy-peer-deps", "--no-audit", "--no-fund"],
			undefined,
		);
	});

	it("should use bun --cwd for npm package installs", async () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["mise", "exec", "bun@1", "--", "bun"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.install("npm:@scope/pkg");

		expect(runCommandSpy).toHaveBeenCalledWith(
			"mise",
			[
				"exec",
				"bun@1",
				"--",
				"bun",
				"install",
				"@scope/pkg",
				"--cwd",
				realpathSync(join(agentDir, "npm")),
				"--omit=peer",
			],
			undefined,
		);
	});

	it("should use npmCommand argv for npm root lookup and invalidate cached root when npmCommand changes", () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["mise", "exec", "node@20", "--", "npm"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const root20 = join(tempDir, "node20", "lib", "node_modules");
		const root22 = join(tempDir, "node22", "lib", "node_modules");
		mkdirSync(join(root20, "@scope", "pkg"), { recursive: true });

		const runCommandSyncSpy = mockPackageMethod.runCommandSync(packageManager).mockImplementation((command, args) => {
			if (command !== "mise") {
				throw new Error(`unexpected command ${command}`);
			}
			if (args[1] === "node@20") {
				return root20;
			}
			if (args[1] === "node@22") {
				return root22;
			}
			throw new Error(`unexpected args ${args.join(" ")}`);
		});

		expect(packageManager.getInstalledPath("npm:@scope/pkg", "user")).toBe(join(root20, "@scope", "pkg"));
		expect(runCommandSyncSpy).toHaveBeenNthCalledWith(1, "mise", ["exec", "node@20", "--", "npm", "root", "-g"]);

		settingsManager.setNpmCommand(["mise", "exec", "node@22", "--", "npm"]);

		expect(packageManager.getInstalledPath("npm:@scope/pkg", "user")).toBeUndefined();
		expect(runCommandSyncSpy).toHaveBeenNthCalledWith(2, "mise", ["exec", "node@22", "--", "npm", "root", "-g"]);
	});

	it("should install user npm packages into the pi-managed npm root", async () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["pnpm"],
			packages: ["npm:pnpm-pkg"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const packagePath = join(agentDir, "npm", "node_modules", "pnpm-pkg");
		mockPackageMethod.runCommandSync(packageManager).mockImplementation(() => {
			throw new Error("legacy lookup unavailable");
		});
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, args) => {
			expect(command).toBe("pnpm");
			expect(args).toEqual([
				"install",
				"pnpm-pkg",
				"--prefix",
				realpathSync(join(agentDir, "npm")),
				"--config.auto-install-peers=false",
				"--config.strict-peer-dependencies=false",
				"--config.strict-dep-builds=false",
			]);
			mkdirSync(join(packagePath, "extensions"), { recursive: true });
			writeFileSync(join(packagePath, "package.json"), JSON.stringify({ name: "pnpm-pkg", version: "1.0.0" }));
			writeFileSync(join(packagePath, "extensions", "index.ts"), "export default function() {};");
		});

		const first = await packageManager.resolve();
		const second = await packageManager.resolve();

		expect(first.extensions.some((r) => r.path === join(packagePath, "extensions", "index.ts") && r.enabled)).toBe(
			true,
		);
		expect(second.extensions.some((r) => r.path === join(packagePath, "extensions", "index.ts") && r.enabled)).toBe(
			true,
		);
		expect(runCommandSpy).toHaveBeenCalledTimes(1);
		expect(packageManager.getInstalledPath("npm:pnpm-pkg", "user")).toBe(packagePath);
	});

	it("should load legacy pnpm global package paths from pnpm list output", async () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["pnpm"],
			packages: ["npm:pnpm-pkg"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const pnpmRoot = join(tempDir, "pnpm", "global", "v11");
		const packagePath = join(pnpmRoot, "20-hash", "node_modules", "pnpm-pkg");
		mkdirSync(join(packagePath, "extensions"), { recursive: true });
		writeFileSync(join(packagePath, "package.json"), JSON.stringify({ name: "pnpm-pkg", version: "1.0.0" }));
		writeFileSync(join(packagePath, "extensions", "index.ts"), "export default function() {};");

		mockPackageMethod.runCommandSync(packageManager).mockImplementation((command, args) => {
			if (command !== "pnpm") {
				throw new Error(`unexpected command ${command}`);
			}
			if (args.join(" ") === "list -g --depth 0 --json") {
				return JSON.stringify([
					{
						path: pnpmRoot,
						dependencies: { "pnpm-pkg": { version: "1.0.0", path: packagePath } },
					},
				]);
			}
			throw new Error(`unexpected args ${args.join(" ")}`);
		});
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		const result = await packageManager.resolve();

		expect(result.extensions.some((r) => r.path === join(packagePath, "extensions", "index.ts") && r.enabled)).toBe(
			true,
		);
		expect(runCommandSpy).not.toHaveBeenCalled();
		expect(packageManager.getInstalledPath("npm:pnpm-pkg", "user")).toBe(packagePath);
	});

	it("should resolve wrapped pnpm global package paths from pnpm list output", () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["mise", "exec", "node@20", "--", "pnpm"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const pnpmRoot = join(tempDir, "pnpm", "global", "v11");
		const packagePath = join(pnpmRoot, "20-hash", "node_modules", "pnpm-pkg");
		mkdirSync(packagePath, { recursive: true });

		mockPackageMethod.runCommandSync(packageManager).mockImplementation((command, args) => {
			expect(command).toBe("mise");
			if (args.join(" ") === "exec node@20 -- pnpm list -g --depth 0 --json") {
				return JSON.stringify([{ path: pnpmRoot, dependencies: { "pnpm-pkg": { path: packagePath } } }]);
			}
			throw new Error(`unexpected args ${args.join(" ")}`);
		});

		expect(packageManager.getInstalledPath("npm:pnpm-pkg", "user")).toBe(packagePath);
	});

	it("should ignore malformed legacy pnpm global package lists", () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["pnpm"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		mockPackageMethod.runCommandSync(packageManager).mockReturnValue("not json");

		expect(packageManager.getInstalledPath("npm:pnpm-pkg", "user")).toBeUndefined();
	});

	it("should update npm range packages using the configured spec", async () => {
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedPath, { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		settingsManager.setProjectPackages(["npm:example@^1.0.0"]);

		const runCommandCaptureSpy = mockPackageMethod
			.runCommandCapture(packageManager)
			.mockResolvedValue('["1.0.0","1.2.0"]');
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async () => {
			writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.2.0" }));
		});

		const events: ProgressEvent[] = [];
		packageManager.setProgressCallback((event) => events.push(event));
		await packageManager.update("npm:example");

		// The result is a separate event, so each start still has exactly one complete.
		expect(events.map((event) => [event.type, event.source, event.message])).toEqual([
			["start", "npm:example@^1.0.0", "Updating npm:example@^1.0.0..."],
			["complete", "npm:example@^1.0.0", undefined],
			["result", "npm:example@^1.0.0", "npm:example@^1.0.0 (project) 1.0.0 -> 1.2.0"],
		]);

		expect(runCommandCaptureSpy).toHaveBeenCalledWith(
			"npm",
			["view", "example@^1.0.0", "version", "--json"],
			expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) as unknown }),
		);
		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			[
				"install",
				"example@^1.0.0",
				"--prefix",
				realpathSync(join(tempDir, ".pi", "npm")),
				"--legacy-peer-deps",
				"--no-audit",
				"--no-fund",
			],
			undefined,
		);
	});

	it("should skip project npm update when installed version matches latest", async () => {
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedPath, { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.3.1" }));
		settingsManager.setProjectPackages(["npm:example@^1.0.0"]);

		const runCommandCaptureSpy = mockPackageMethod
			.runCommandCapture(packageManager)
			.mockResolvedValue('["1.0.0","1.3.1","1.0.2"]');
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		const updated: string[] = [];
		packageManager.setProgressCallback((event) => {
			if (event.type === "result" && event.action === "update" && event.message !== undefined) {
				updated.push(event.message);
			}
		});
		await packageManager.update("npm:example");

		expect(updated).toEqual([]);

		expect(runCommandCaptureSpy).toHaveBeenCalledWith(
			"npm",
			["view", "example@^1.0.0", "version", "--json"],
			expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) as unknown }),
		);
		expect(runCommandSpy).not.toHaveBeenCalled();
	});

	it("should skip npm updates when the installed version is newer than the registry version", async () => {
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedPath, { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "2.0.0" }));
		settingsManager.setProjectPackages(["npm:example"]);

		const runCommandCaptureSpy = mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.9.0"');
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.update("npm:example");

		expect(runCommandCaptureSpy).toHaveBeenCalledWith(
			"npm",
			["view", "example", "version", "--json"],
			expect.objectContaining({ cwd: tempDir, timeoutMs: expect.any(Number) as unknown }),
		);
		expect(runCommandSpy).not.toHaveBeenCalled();
	});

	it("should migrate legacy user npm installs into the managed npm root during update", async () => {
		const legacyRoot = join(tempDir, "legacy-global", "node_modules");
		const legacyPath = join(legacyRoot, "legacy-pkg");
		const managedPath = join(agentDir, "npm", "node_modules", "legacy-pkg");
		mkdirSync(legacyPath, { recursive: true });
		writeFileSync(join(legacyPath, "package.json"), JSON.stringify({ name: "legacy-pkg", version: "1.0.0" }));
		settingsManager.setPackages(["npm:legacy-pkg"]);

		mockPackageMethod.getGlobalNpmRoot(packageManager).mockReturnValue(legacyRoot);
		const runCommandCaptureSpy = mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.0.0"');
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, args) => {
			expect(command).toBe("npm");
			expect(args).toEqual([
				"install",
				"legacy-pkg@latest",
				"--prefix",
				realpathSync(join(agentDir, "npm")),
				"--legacy-peer-deps",
				"--no-audit",
				"--no-fund",
			]);
			mkdirSync(managedPath, { recursive: true });
			writeFileSync(join(managedPath, "package.json"), JSON.stringify({ name: "legacy-pkg", version: "1.0.0" }));
		});

		expect(packageManager.getInstalledPath("npm:legacy-pkg", "user")).toBe(legacyPath);

		await packageManager.update("npm:legacy-pkg");

		expect(runCommandCaptureSpy).not.toHaveBeenCalled();
		expect(runCommandSpy).toHaveBeenCalledTimes(1);
		expect(packageManager.getInstalledPath("npm:legacy-pkg", "user")).toBe(managedPath);
	});

	it("should batch npm updates per scope and run git updates in parallel while skipping pinned npm and current packages", async () => {
		const userOldPath = join(agentDir, "npm", "node_modules", "user-old");
		const userCurrentPath = join(agentDir, "npm", "node_modules", "user-current");
		const userUnknownPath = join(agentDir, "npm", "node_modules", "user-unknown");
		const projectOldPath = join(tempDir, ".pi", "npm", "node_modules", "project-old");
		const projectCurrentPath = join(tempDir, ".pi", "npm", "node_modules", "project-current");
		const installPaths = [userOldPath, userCurrentPath, userUnknownPath, projectOldPath, projectCurrentPath];
		for (const installPath of installPaths) {
			mkdirSync(installPath, { recursive: true });
		}
		writeFileSync(join(userOldPath, "package.json"), JSON.stringify({ name: "user-old", version: "1.0.0" }));
		writeFileSync(join(userCurrentPath, "package.json"), JSON.stringify({ name: "user-current", version: "1.0.0" }));
		writeFileSync(join(userUnknownPath, "package.json"), JSON.stringify({ name: "user-unknown", version: "1.0.0" }));
		writeFileSync(join(projectOldPath, "package.json"), JSON.stringify({ name: "project-old", version: "1.0.0" }));
		writeFileSync(
			join(projectCurrentPath, "package.json"),
			JSON.stringify({ name: "project-current", version: "1.0.0" }),
		);

		settingsManager.setPackages([
			"npm:user-old",
			"npm:user-current",
			"npm:user-unknown",
			"npm:user-pinned@1.0.0",
			"git:github.com/example/user-repo-a",
			"git:github.com/example/user-repo-b",
			"git:github.com/example/user-repo-pinned@v1",
		]);
		settingsManager.setProjectPackages([
			"npm:project-old",
			"npm:project-current",
			"npm:project-missing",
			"git:github.com/example/project-repo-a",
		]);

		const runCommandCaptureSpy = mockPackageMethod
			.runCommandCapture(packageManager)
			.mockImplementation(async (_command, args) => {
				if (args[0] !== "view") {
					throw new Error(`Unexpected runCommandCapture args: ${args.join(" ")}`);
				}
				switch (args[1]) {
					case "user-old":
					case "project-old":
						return '"2.0.0"';
					case "user-current":
					case "project-current":
						return '"1.0.0"';
					case "user-unknown":
						throw new Error("registry unavailable");
					default:
						throw new Error(`Unexpected package lookup: ${args[1]}`);
				}
			});

		let activeNpmUpdates = 0;
		let maxConcurrentNpmUpdates = 0;
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, args) => {
			if (command !== "npm") {
				throw new Error(`Unexpected runCommand call: ${command} ${args.join(" ")}`);
			}
			activeNpmUpdates += 1;
			maxConcurrentNpmUpdates = Math.max(maxConcurrentNpmUpdates, activeNpmUpdates);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 20);
			});
			activeNpmUpdates -= 1;
		});

		let activeGitUpdates = 0;
		let maxConcurrentGitUpdates = 0;
		const updateGitSpy = mockPackageMethod.updateGit(packageManager).mockImplementation(async () => {
			activeGitUpdates += 1;
			maxConcurrentGitUpdates = Math.max(maxConcurrentGitUpdates, activeGitUpdates);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 20);
			});
			activeGitUpdates -= 1;
		});

		await packageManager.update();

		expect(runCommandCaptureSpy).toHaveBeenCalledTimes(5);
		expect(runCommandSpy).toHaveBeenCalledTimes(2);
		expect(runCommandSpy).toHaveBeenNthCalledWith(
			1,
			"npm",
			[
				"install",
				"user-old@latest",
				"user-unknown@latest",
				"--prefix",
				realpathSync(join(agentDir, "npm")),
				"--legacy-peer-deps",
				"--no-audit",
				"--no-fund",
			],
			undefined,
		);
		expect(runCommandSpy).toHaveBeenNthCalledWith(
			2,
			"npm",
			[
				"install",
				"project-old@latest",
				"project-missing@latest",
				"--prefix",
				realpathSync(join(tempDir, ".pi", "npm")),
				"--legacy-peer-deps",
				"--no-audit",
				"--no-fund",
			],
			undefined,
		);
		expect(updateGitSpy).toHaveBeenCalledTimes(4);
		expect(maxConcurrentNpmUpdates).toBeGreaterThan(1);
		expect(maxConcurrentGitUpdates).toBeGreaterThan(1);
	});

	it("should not install or check autoload-disabled project deltas over user packages", async () => {
		const userPath = join(agentDir, "npm", "node_modules", "pi-tools");
		mkdirSync(userPath, { recursive: true });
		writeFileSync(join(userPath, "package.json"), JSON.stringify({ name: "pi-tools", version: "1.0.0" }));
		settingsManager.setPackages(["npm:pi-tools@1.0.0"]);
		settingsManager.setProjectPackages([
			{ source: "npm:pi-tools", autoload: false, extensions: ["-extensions/foo.ts"] },
		]);
		mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.2.3"');
		mockPackageMethod.runCommand(packageManager).mockRejectedValue(new Error("unexpected install"));

		await packageManager.update();
		await packageManager.update("npm:pi-tools");

		// A stale project copy from earlier versions must not trigger an update notice.
		const projectPath = join(tempDir, ".pi", "npm", "node_modules", "pi-tools");
		mkdirSync(projectPath, { recursive: true });
		writeFileSync(join(projectPath, "package.json"), JSON.stringify({ name: "pi-tools", version: "1.0.0" }));
		expect(await packageManager.checkForAvailableUpdates()).toEqual([]);
	});

	it("should update autoload-disabled project packages without a user package", async () => {
		settingsManager.setProjectPackages([{ source: "npm:pi-tools", autoload: false }]);
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.update();

		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			expect.arrayContaining(["pi-tools@latest", realpathSync(join(tempDir, ".pi", "npm"))]),
			undefined,
		);
	});

	it("should warn when an npm update leaves the installed version unchanged", async () => {
		const stalePath = join(agentDir, "npm", "node_modules", "stale-pkg");
		const freshPath = join(agentDir, "npm", "node_modules", "fresh-pkg");
		mkdirSync(stalePath, { recursive: true });
		mkdirSync(freshPath, { recursive: true });
		writeFileSync(join(stalePath, "package.json"), JSON.stringify({ name: "stale-pkg", version: "1.0.0" }));
		writeFileSync(join(freshPath, "package.json"), JSON.stringify({ name: "fresh-pkg", version: "1.0.0" }));
		settingsManager.setPackages(["npm:stale-pkg", "npm:fresh-pkg"]);

		mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.0.1"');
		mockPackageMethod.runCommand(packageManager).mockImplementation(async () => {
			// Simulate npm resolving stale metadata for stale-pkg only.
			writeFileSync(join(freshPath, "package.json"), JSON.stringify({ name: "fresh-pkg", version: "1.0.1" }));
		});

		const events: ProgressEvent[] = [];
		packageManager.setProgressCallback((event) => events.push(event));

		await packageManager.update();

		const warnings = events.filter((event) => event.type === "progress");
		expect(warnings).toHaveLength(1);
		expect(warnings[0].source).toBe("npm:stale-pkg");
		expect(warnings[0].message).toContain("is still 1.0.0");
		expect(warnings[0].message).toContain("1.0.1");
	});

	it("should refresh unpinned temporary npm sources when a newer version exists", async () => {
		const source = "npm:example";
		const parsed = parsePackageSource(source);
		if (parsed.type !== "npm") {
			throw new Error("Expected npm source");
		}
		const installedPath = packageManager[packageMethod.getNpmInstallPath](parsed, "temporary");
		mkdirSync(join(installedPath, "extensions"), { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		writeFileSync(join(installedPath, "extensions", "index.ts"), "export default function() {};");

		mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.1.0"');
		const runNpmCommandSpy = mockPackageMethod
			.runNpmCommand(packageManager)
			.mockRejectedValue(new Error("network down"));

		const result = await packageManager.resolveExtensionSources([source], { temporary: true });
		expect(runNpmCommandSpy).toHaveBeenCalledTimes(1);
		expect(runNpmCommandSpy.mock.calls[0][0]).toContain("example@latest");
		// A failed refresh keeps loading the cached install.
		expect(result.extensions.some((r) => pathEndsWith(r.path, "extensions/index.ts") && r.enabled)).toBe(true);
	});

	it("should not refresh temporary npm sources when already up to date or pinned", async () => {
		for (const source of ["npm:example", "npm:example@1.0.0"]) {
			const parsed = parsePackageSource(source);
			if (parsed.type !== "npm") {
				throw new Error("Expected npm source");
			}
			const installedPath = packageManager[packageMethod.getNpmInstallPath](parsed, "temporary");
			mkdirSync(installedPath, { recursive: true });
			writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		}

		const runCommandCaptureSpy = mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.0.0"');
		const runNpmCommandSpy = mockPackageMethod.runNpmCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.resolveExtensionSources(["npm:example"], { temporary: true });
		await packageManager.resolveExtensionSources(["npm:example@1.0.0"], { temporary: true });
		expect(runCommandCaptureSpy).toHaveBeenCalledTimes(1);
		expect(runNpmCommandSpy).not.toHaveBeenCalled();
	});

	it("should not run npm view during resolve for installed unpinned packages", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(join(installedPath, "extensions"), { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		writeFileSync(join(installedPath, "extensions", "index.ts"), "export default function() {};");
		settingsManager.setProjectPackages(["npm:example@^1.0.0"]);

		const runCommandCaptureSpy = mockPackageMethod.runCommandCapture(packageManager);

		const result = await packageManager.resolve();
		expect(result.extensions.some((r) => pathEndsWith(r.path, "extensions/index.ts") && r.enabled)).toBe(true);
		expect(runCommandCaptureSpy).not.toHaveBeenCalled();
	});

	it("should reinstall pinned npm packages when installed version does not match", async () => {
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedPath, { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		settingsManager.setProjectPackages(["npm:example@2.0.0"]);

		const installParsedSourceSpy = mockPackageMethod.installParsedSource(packageManager).mockResolvedValue(undefined);

		await packageManager.resolve();
		expect(installParsedSourceSpy).toHaveBeenCalledTimes(1);
	});

	it("does not check installed packages for updates when offline", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedPath, { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		settingsManager.setProjectPackages(["npm:example"]);
		const runCommandCaptureSpy = mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"2.0.0"');

		const updates = await packageManager.checkForAvailableUpdates();
		expect(updates).toEqual([]);
		expect(runCommandCaptureSpy).not.toHaveBeenCalled();
	});

	it("should report updates for installed unpinned npm packages", async () => {
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedPath, { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		settingsManager.setProjectPackages(["npm:example"]);

		mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.2.3"');

		const updates = await packageManager.checkForAvailableUpdates();
		expect(updates).toEqual([
			{
				source: "npm:example",
				displayName: "example",
				type: "npm",
				scope: "project",
			},
		]);
	});

	it("should not report npm updates when the installed version is newer than the registry version", async () => {
		const installedPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedPath, { recursive: true });
		writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: "example", version: "2.0.0" }));
		settingsManager.setProjectPackages(["npm:example"]);

		mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.9.0"');

		const updates = await packageManager.checkForAvailableUpdates();
		expect(updates).toEqual([]);
	});

	// https://github.com/earendil-works/pi/issues/8417

	it("should skip pinned packages when checking for updates", async () => {
		const installedNpmPath = join(tempDir, ".pi", "npm", "node_modules", "example");
		mkdirSync(installedNpmPath, { recursive: true });
		writeFileSync(join(installedNpmPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		const installedGitPath = join(tempDir, ".pi", "git", "github.com", "example", "repo");
		mkdirSync(installedGitPath, { recursive: true });

		settingsManager.setProjectPackages(["npm:example@1.0.0", "git:github.com/example/repo@v1"]);

		const runCommandCaptureSpy = mockPackageMethod.runCommandCapture(packageManager);
		const gitUpdateSpy = mockPackageMethod.gitHasAvailableUpdate(packageManager);

		const updates = await packageManager.checkForAvailableUpdates();
		expect(updates).toEqual([]);
		expect(runCommandCaptureSpy).not.toHaveBeenCalled();
		expect(gitUpdateSpy).not.toHaveBeenCalled();
	});

	it("should use npmCommand argv for npm update checks", async () => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["mise", "exec", "node@20", "--", "npm"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const runCommandCaptureSpy = mockPackageMethod.runCommandCapture(packageManager).mockResolvedValue('"1.2.3"');

		const latest = await packageManager[packageMethod.getLatestNpmVersion]("@scope/pkg");
		expect(latest).toBe("1.2.3");
		expect(runCommandCaptureSpy).toHaveBeenCalledWith(
			"mise",
			["exec", "node@20", "--", "npm", "view", "@scope/pkg", "version", "--json"],
			expect.objectContaining({ cwd: tempDir }),
		);
	});
});

describe("temporary install paths", () => {
	it("should place temporary npm packages under the agent temp extension folder", () => {
		const source = parsePackageSource("npm:left-pad");
		if (source.type !== "npm") {
			throw new Error("Expected npm source");
		}

		const installPath = packageManager[packageMethod.getNpmInstallPath](source, "temporary");
		const tempRoot = join(agentDir, "tmp", "extensions");

		expect(pathEndsWith(installPath, "node_modules/left-pad")).toBe(true);
		expect(relative(tempRoot, installPath).startsWith("..")).toBe(false);
		expect(installPath.startsWith(join(tmpdir(), "pi-extensions"))).toBe(false);
		if (process.platform !== "win32") {
			assert.equal(statSync(tempRoot).mode & 0o777, 0o700);
		}
	});
});
