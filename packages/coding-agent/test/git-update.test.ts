/**
 * Tests for git-based extension updates, specifically handling force-push scenarios.
 *
 * These tests verify that DefaultPackageManager.update() handles:
 * - Normal git updates (no force-push)
 * - Force-pushed remotes after a complete history rewrite
 */

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, {
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { clearExtensionCache, loadExtensions } from "../src/core/extensions/loader.ts";
import { findStaleSources } from "../src/core/loaded-sources.ts";
import { DefaultPackageManager, getGitUpdateMarkerPath, parsePackageSource } from "../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { resolveGitPackagePath } from "../src/index.ts";
import { handlePackageCommand } from "../src/package-manager-cli.ts";
import type { GitSource } from "../src/utils/git.ts";
import * as gitCheckout from "../src/utils/git-checkout.ts";
import { allowNetwork } from "./test-network-env.ts";

// Helper to run git commands in a directory
function git(args: string[], cwd: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf-8",
	});
	if (result.status !== 0) {
		throw new Error(`Command failed: git ${args.join(" ")}\n${result.stderr}`);
	}
	return result.stdout.trim();
}

function initGitRepo(repoDir: string): void {
	git(["init", "--initial-branch=main"], repoDir);
	git(["config", "--local", "user.email", "test@test.com"], repoDir);
	git(["config", "--local", "user.name", "Test"], repoDir);
}

// Helper to create a commit with a file
function createCommit(repoDir: string, filename: string, content: string, message: string): string {
	writeFileSync(join(repoDir, filename), content);
	git(["add", filename], repoDir);
	git(["commit", "-m", message], repoDir);
	return git(["rev-parse", "HEAD"], repoDir);
}

// Helper to get current commit hash
function getCurrentCommit(repoDir: string): string {
	return git(["rev-parse", "HEAD"], repoDir);
}

// Helper to get file content
function getFileContent(repoDir: string, filename: string): string {
	return readFileSync(join(repoDir, filename), "utf-8");
}

interface PackageManagerPathInternals {
	getGitInstallPath(source: GitSource, scope: "temporary"): string;
}

describe("DefaultPackageManager git update", () => {
	let tempDir: string;
	let remoteDir: string; // Simulates the "remote" repository
	let agentDir: string; // The agent directory where extensions are installed
	let installedDir: string; // The installed extension directory
	let settingsManager: SettingsManager;
	let packageManager: DefaultPackageManager;

	// Git source that maps to our installed directory structure.
	// Must use "git:" prefix so parsePackageSource() treats it as a git source
	// (bare "github.com/..." is not recognized as a git URL).
	const gitSource = "git:github.com/test/extension";

	beforeEach(() => {
		allowNetwork();
		tempDir = join(tmpdir(), `git-update-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		remoteDir = join(tempDir, "remote");
		agentDir = join(tempDir, "agent");

		// This matches the path structure: agentDir/git/<host>/<path>
		installedDir = join(agentDir, "git", "github.com", "test", "extension");

		mkdirSync(agentDir, { recursive: true });

		settingsManager = SettingsManager.inMemory();
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		clearExtensionCache();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	/** Sets up a "remote" repository and clones it to the installed directory. */
	function setupRemoteAndInstall(): void {
		// Create "remote" repository
		mkdirSync(remoteDir, { recursive: true });
		initGitRepo(remoteDir);
		createCommit(remoteDir, "extension.ts", "// v1", "Initial commit");

		// Clone to installed directory (simulating what install() does)
		mkdirSync(join(agentDir, "git", "github.com", "test"), { recursive: true });
		git(["clone", remoteDir, installedDir], tempDir);
		git(["config", "--local", "user.email", "test@test.com"], installedDir);
		git(["config", "--local", "user.name", "Test"], installedDir);

		// Add to global packages so update() processes this source
		settingsManager.setPackages([gitSource]);
	}

	describe("update notifications", () => {
		it("queries the checkout once and checks the tracked origin branch afresh", async () => {
			setupRemoteAndInstall();
			git(["branch", "release/stable"], remoteDir);
			git(["fetch", "origin"], installedDir);
			git(["branch", "--set-upstream-to=origin/release/stable"], installedDir);
			createCommit(remoteDir, "extension.ts", "// v2", "Advance only the default branch");

			const trace = join(tempDir, "git.trace");
			vi.stubEnv("GIT_TRACE2_EVENT", trace);
			expect(await packageManager.checkForAvailableUpdates()).toEqual([]);
			expect(readFileSync(trace, "utf8").match(/"event":"start".*"rev-parse"/g)).toHaveLength(1);

			git(["branch", "-f", "release/stable", "main"], remoteDir);
			expect(await packageManager.checkForAvailableUpdates()).toMatchObject([{ source: gitSource }]);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v1");
		});

		it.each(["detached", "unset", "other remote", "deleted remote branch"])(
			"checks origin HEAD when the upstream is %s",
			async (state) => {
				setupRemoteAndInstall();
				if (state === "detached") {
					git(["checkout", "--detach"], installedDir);
				} else if (state === "unset") {
					git(["branch", "--unset-upstream"], installedDir);
				} else {
					const remote = state === "other remote" ? "mirror" : "origin";
					if (remote === "mirror") git(["remote", "add", remote, remoteDir], installedDir);
					git(["branch", "stable"], remoteDir);
					git(["fetch", remote], installedDir);
					git(["branch", `--set-upstream-to=${remote}/stable`], installedDir);
					if (remote === "origin") git(["branch", "-d", "stable"], remoteDir);
				}
				expect(await packageManager.checkForAvailableUpdates()).toEqual([]);
				createCommit(remoteDir, "extension.ts", "// v2", "Advance origin HEAD");
				expect(await packageManager.checkForAvailableUpdates()).toMatchObject([{ source: gitSource }]);
			},
		);
	});

	describe("normal updates (no force-push)", () => {
		it("updates only requested sources in four workers and reports failures after healthy siblings finish", async () => {
			setupRemoteAndInstall();
			const root = dirname(installedDir);
			const names = ["broken", "one", "two", "three", "four", "five", "unrequested", "unlisted"];
			const sources = names.map((name) => `git:github.com/test/${name}`);
			for (const name of names) git(["clone", remoteDir, join(root, name)], tempDir);
			git(["remote", "set-url", "origin", join(tempDir, "missing")], join(root, "broken"));
			const old = getCurrentCommit(remoteDir);
			const next = createCommit(remoteDir, "extension.ts", "// v2", "Advance all clones");
			vi.stubEnv(ENV_AGENT_DIR, agentDir);
			vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
			const settings = JSON.stringify({ packages: [gitSource, ...sources.slice(0, -1)] });
			writeFileSync(join(agentDir, "settings.json"), settings);
			const scan = vi.spyOn(DefaultPackageManager.prototype, "listUnlistedPackages");
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const progress = DefaultPackageManager.prototype.setProgressCallback;
			let active = 0;
			let peak = 0;
			vi.spyOn(DefaultPackageManager.prototype, "setProgressCallback").mockImplementation(function (
				this: DefaultPackageManager,
				callback,
			) {
				progress.call(this, (event) => {
					if (event.type === "start") peak = Math.max(peak, ++active);
					if (event.type === "complete" || event.type === "error") active--;
					callback?.(event);
				});
			});
			const exitCode = process.exitCode;
			try {
				await handlePackageCommand([
					"update",
					"--no-approve",
					sources[0],
					`${sources[1]}@${old}`,
					...sources.slice(2, 6),
					"npm:missing",
				]);
				expect(process.exitCode).toBe(1);
				expect(peak).toBe(4);
				expect(active).toBe(0);
				expect(scan).toHaveBeenCalledOnce();
				expect(error.mock.calls.flat().join("\n")).toContain(sources[0]);
				expect(error.mock.calls.flat().join("\n")).toContain("No matching package found for npm:missing");
				for (const name of names.slice(1, 6)) {
					expect(getCurrentCommit(join(root, name))).toBe(next);
					expect(log.mock.calls.flat().join("\n")).toContain(
						`git:github.com/test/${name} ${old.slice(0, 7)} -> ${next.slice(0, 7)}`,
					);
				}
				for (const name of ["extension", "unrequested", "unlisted", "broken"]) {
					expect(getCurrentCommit(join(root, name))).toBe(old);
				}
				expect(getFileContent(agentDir, "settings.json")).toBe(settings);
				process.exitCode = undefined;
				log.mockClear();
				scan.mockClear();
				await handlePackageCommand(["update", "--no-approve", ...sources.slice(1, 4)]);
				expect(process.exitCode).toBeUndefined();
				expect(scan).toHaveBeenCalledOnce();
				for (const source of sources.slice(1, 4)) {
					expect(log.mock.calls.flat().join("\n")).toContain(`${source} unchanged`);
				}
			} finally {
				process.exitCode = exitCode;
			}
		});

		it("waits for an overlapping Git writer before updating the checkout", async () => {
			setupRemoteAndInstall();
			const next = createCommit(remoteDir, "extension.ts", "// next", "Update");
			const release = await lockfile.lock(getGitUpdateMarkerPath(installedDir), { realpath: false });
			const results = await Promise.allSettled([
				packageManager.update(gitSource),
				new Promise<void>((resolve) => setTimeout(resolve, 100)).then(() => release()),
			]);
			expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
			expect(getCurrentCommit(installedDir)).toBe(next);
		});

		it("should skip reset, clean, and install when already up to date", async () => {
			mkdirSync(remoteDir, { recursive: true });
			initGitRepo(remoteDir);
			writeFileSync(join(remoteDir, "package.json"), JSON.stringify({ name: "test-extension", version: "1.0.0" }));
			createCommit(remoteDir, "extension.ts", "// v1", "Initial commit");

			mkdirSync(join(agentDir, "git", "github.com", "test"), { recursive: true });
			git(["clone", remoteDir, installedDir], tempDir);
			settingsManager.setPackages([gitSource]);

			const executedCommands: string[] = [];
			const managerWithInternals = packageManager as unknown as {
				runCommand: (command: string, args: string[], options?: { cwd?: string }) => Promise<void>;
			};
			managerWithInternals.runCommand = async (command, args, options) => {
				executedCommands.push(`${command} ${args.join(" ")}`);
				if (command === "npm") {
					return;
				}
				const result = spawnSync(command, args, {
					cwd: options?.cwd,
					encoding: "utf-8",
				});
				if (result.status !== 0) {
					throw new Error(`Command failed: ${command} ${args.join(" ")}\n${result.stderr}`);
				}
			};

			const updated: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "result" && event.action === "update" && event.message) updated.push(event.message);
			});
			const inode = statSync(installedDir).ino;
			await packageManager.update();

			expect(statSync(installedDir).ino).toBe(inode);
			expect(updated).toEqual([]);
			expect(executedCommands.filter((command) => command.includes(" fetch "))).toEqual([
				"git -c maintenance.autoDetach=false -c gc.autoDetach=false fetch --prune --no-tags origin +refs/heads/main:refs/remotes/origin/main",
			]);
			expect(executedCommands).not.toContain("git reset --hard @{upstream}");
			expect(executedCommands).not.toContain("git reset --hard origin/HEAD");
			expect(executedCommands).not.toContain("git clean -fdx");
			expect(executedCommands).not.toContain("npm install");
		});

		it("should update to latest commit when remote has new commits", async () => {
			setupRemoteAndInstall();
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v1");
			const oldCommit = getCurrentCommit(installedDir);

			// Add a new commit to remote
			const newCommit = createCommit(remoteDir, "extension.ts", "// v2", "Second commit");

			// Update via package manager (no args = uses settings)
			const updated: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "result" && event.action === "update" && event.message) updated.push(event.message);
			});
			await packageManager.update();

			// Verify update succeeded
			expect(updated).toEqual([`${gitSource} ${oldCommit.slice(0, 7)} -> ${newCommit.slice(0, 7)}`]);
			expect(getCurrentCommit(installedDir)).toBe(newCommit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v2");
		});
	});

	describe.skipIf(process.platform === "win32")("managed Git selectors (PEA-252)", () => {
		function setupFreshRemote() {
			vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
			vi.stubEnv("GIT_CONFIG_COUNT", "1");
			vi.stubEnv("GIT_CONFIG_KEY_0", `url.${remoteDir}.insteadOf`);
			vi.stubEnv("GIT_CONFIG_VALUE_0", "https://github.com/test/extension");
			vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
			mkdirSync(remoteDir);
			initGitRepo(remoteDir);
		}

		async function installFresh() {
			setupFreshRemote();
			mkdirSync(join(remoteDir, "extensions"));
			createCommit(remoteDir, "late.mjs", "export default 'first';", "Add lazy import");
			createCommit(
				remoteDir,
				"extensions/index.js",
				`module.exports = pi => pi.registerCommand("first", {
				handler: async () => (await import("../late.mjs")).default
			});`,
				"Register command",
			);
			await packageManager.installAndPersist(gitSource);
			expect(gitCheckout.selectedGitCheckout(installedDir)).toBeDefined();
		}

		it.each(["branch", "commit"])("finishes fetch maintenance before staging a %s update (PIF-449)", async (kind) => {
			await installFresh();
			// Make even this tiny fetch pack loose objects, with detachment explicitly enabled.
			git(["config", "maintenance.loose-objects.enabled", "true"], installedDir);
			git(["config", "maintenance.loose-objects.auto", "-1"], installedDir);
			git(["config", "maintenance.autoDetach", "true"], installedDir);
			const next = createCommit(remoteDir, "late.mjs", "export default 'next';", "Update");
			const source = kind === "commit" ? `${gitSource}@${next}` : gitSource;
			settingsManager.setPackages([source]);
			const trace = join(tempDir, "git.trace");
			vi.stubEnv("GIT_TRACE2_EVENT", trace);

			await packageManager.update(source);

			expect(getCurrentCommit(installedDir)).toBe(next);
			expect(git(["count-objects", "-v"], installedDir)).toMatch(/^in-pack: [1-9]/m);
			expect(readFileSync(trace, "utf8")).not.toMatch(/"event":"start".*"maintenance","run".*"--detach"/);
			expect(git(["config", "--local", "maintenance.autoDetach"], installedDir)).toBe("true");
		});

		it("keeps absolute build links valid and retires generated extension entries across releases", async () => {
			setupFreshRemote();
			settingsManager.setPackages([gitSource]);
			createCommit(remoteDir, ".gitignore", "extensions/\ngenerated.cjs\n", "Ignore generated files");
			createCommit(
				remoteDir,
				"package.json",
				JSON.stringify({ name: "extension", version: "1.0.0", scripts: { prepare: "node prepare.cjs" } }),
				"Install prepare hook",
			);
			const build = (name: string) =>
				createCommit(
					remoteDir,
					"prepare.cjs",
					`const fs = require("node:fs");
fs.mkdirSync("extensions", { recursive: true });
fs.writeFileSync("generated.cjs", "module.exports = '${name}'");
fs.symlinkSync(require("node:path").resolve("generated.cjs"), "extensions/${name}.js");
require("./extensions/${name}.js");`,
					`Generate ${name}`,
				);
			build("legacy");
			await packageManager.update(gitSource);
			const old = realpathSync(installedDir);
			expect(getFileContent(installedDir, "extensions/legacy.js")).toContain("legacy");
			build("current");
			await packageManager.update();
			expect(getFileContent(installedDir, "extensions/current.js")).toContain("current");
			expect(existsSync(join(installedDir, "extensions/legacy.js"))).toBe(false);
			const resources = await packageManager.resolve();
			expect(resources.extensions.map((entry) => entry.path)).toEqual([join(installedDir, "extensions/current.js")]);
			expect(getFileContent(old, "extensions/legacy.js")).toContain("legacy");
		});

		it("resolves a worker path from the owner alone without pruning an unstamped checkout (PIF-450)", async () => {
			await installFresh();
			const first = realpathSync(installedDir);
			const live = join(dirname(first), basename(installedDir));
			createCommit(remoteDir, "extensions/index.js", "// updated", "Update worker");
			await packageManager.update();
			expect(realpathSync(installedDir)).not.toBe(first);
			rmSync(join(`${first}.state`, "stamp"));

			expect(resolveGitPackagePath(join(first, "extensions/index.js"))).toBe(join(live, "extensions/index.js"));

			await packageManager.removeAndPersist(gitSource);
			expect(existsSync(first)).toBe(true);
			expect([...gitCheckout.gitCheckoutOwnersToPrune(dirname(first))]).toEqual([]);
		});

		it("resolves a pinned worker path through updates, but stays pinned after removal", async () => {
			await installFresh();
			const first = realpathSync(installedDir);
			const live = join(dirname(first), basename(installedDir));
			const entry = join(live, "extensions/index.js");
			const pinned = gitCheckout.pinGitImport(entry);
			expect(resolveGitPackagePath(first)).toBe(live);
			expect(resolveGitPackagePath(pinned)).toBe(entry);
			expect(resolveGitPackagePath(entry)).toBe(entry);

			createCommit(remoteDir, "extensions/index.js", "// updated", "Update worker");
			await packageManager.update();
			expect(realpathSync(installedDir)).not.toBe(first);
			expect(resolveGitPackagePath(pinned)).toBe(entry);
			expect(readFileSync(resolveGitPackagePath(pinned), "utf8")).toBe("// updated");

			await packageManager.removeAndPersist(gitSource);
			expect(existsSync(pinned)).toBe(true);
			expect(resolveGitPackagePath(pinned)).toBe(pinned);
			symlinkSync(remoteDir, live);
			expect(resolveGitPackagePath(pinned)).toBe(pinned);
		});

		it("tracks the public path for list, stale detection and reload while protecting lazy imports", async () => {
			await installFresh();
			const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager });
			await loader.reload();
			const loaded = loader.getExtensions();
			expect(loaded.errors).toEqual([]);
			const command = loaded.extensions[0]?.commands.get("first");
			expect(command).toBeDefined();
			const first = realpathSync(installedDir);
			const commit = createCommit(
				remoteDir,
				"extensions/index.js",
				`module.exports = pi => pi.registerCommand("second", { handler: async () => {} });`,
				"Replace command",
			);
			await packageManager.update();
			expect(await findStaleSources(loaded.extensions)).toMatchObject([{ path: installedDir, current: { commit } }]);
			await loader.reload();
			expect(loader.getExtensions().errors).toEqual([]);
			expect(loader.getExtensions().extensions[0]?.commands.has("second")).toBe(true);
			expect(await findStaleSources(loader.getExtensions().extensions)).toEqual([]);
			for (const label of ["third", "fourth"]) {
				createCommit(remoteDir, "late.mjs", `export default '${label}';`, label);
				await packageManager.update(gitSource);
			}
			expect(await Reflect.apply(command!.handler, undefined, [])).toBe("first");
			expect(packageManager.getInstalledPath(gitSource, "user")).toBe(installedDir);
			expect(packageManager.listUnlistedPackages()).toEqual([]);
			settingsManager.setPackages([]);
			expect(packageManager.listUnlistedPackages()).toMatchObject([
				{ installedPath: installedDir, source: gitSource },
			]);
			expect(await packageManager.removeAndPersist(gitSource)).toBe(true);
			expect(existsSync(installedDir)).toBe(false);
			expect(existsSync(first)).toBe(true);
		});

		it("ignores a skill-only selector swap but detects a changed lazy import (PIF-450)", async () => {
			await installFresh();
			const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager });
			await loader.reload();
			const { extensions, errors } = loader.getExtensions();
			expect(errors).toEqual([]);
			expect(extensions).toHaveLength(1);
			const first = realpathSync(installedDir);
			mkdirSync(join(remoteDir, "skills"));
			const docs = createCommit(remoteDir, "skills/SKILL.md", "# Updated guidance", "Update skill");
			await packageManager.update();
			expect(realpathSync(installedDir)).not.toBe(first);
			expect(getCurrentCommit(installedDir)).toBe(docs);
			expect(await findStaleSources(extensions)).toEqual([]);

			const next = createCommit(remoteDir, "late.mjs", "export default 'next';", "Update helper");
			await packageManager.update();
			expect(await findStaleSources(extensions)).toMatchObject([
				{ path: installedDir, loaded: { commit: getCurrentCommit(first) }, current: { commit: next } },
			]);
		});

		it("materializes initialized submodules on a revision switch without activating new ones", async () => {
			await installFresh();
			const dependency = join(tempDir, "dependency");
			mkdirSync(dependency);
			initGitRepo(dependency);
			createCommit(dependency, "entry.js", "module.exports = 42;", "Add dependency");
			git(["submodule", "add", dependency, "vendor"], remoteDir);
			git(["commit", "-m", "Reference dependency"], remoteDir);
			await packageManager.update();
			const entry = join(installedDir, "vendor/entry.js");
			expect(existsSync(entry)).toBe(false);
			git(["submodule", "update", "--init", "vendor"], installedDir);
			expect(existsSync(entry)).toBe(true);
			createCommit(remoteDir, "other.js", "// unrelated", "Update parent");
			await packageManager.update();
			expect(readFileSync(entry, "utf8")).toBe("module.exports = 42;");

			const previous = realpathSync(installedDir);
			const next = createCommit(dependency, "entry.js", "module.exports = 43;", "Advance dependency");
			git(["update-index", "--cacheinfo", `160000,${next},vendor`], remoteDir);
			git(["commit", "-m", "Advance gitlink"], remoteDir);
			// The parent ref is fetched even when the submodule remote is down.
			renameSync(dependency, `${dependency}.offline`);
			await expect(packageManager.update()).rejects.toThrow();
			expect(realpathSync(installedDir)).toBe(previous);
			expect(readFileSync(entry, "utf8")).toBe("module.exports = 42;");
			renameSync(`${dependency}.offline`, dependency);
			await packageManager.update();
			expect(readFileSync(entry, "utf8")).toBe("module.exports = 43;");
		});

		it("re-resolves an entry selected just before an update and pins the version it imports", async () => {
			await installFresh();
			const entry = join(installedDir, "extensions/index.js");
			const first = realpathSync(entry);
			const firstPin = join(`${realpathSync(installedDir)}.state`, String(process.pid));
			createCommit(remoteDir, "late.mjs", "export default 'second';", "second");
			await packageManager.update();
			const second = realpathSync(installedDir);
			// Schedule publication between resolving the public path and registering the reader.
			const resolve = vi.spyOn(realpathSync, "native").mockReturnValueOnce(first);
			const imports = await Promise.all([loadExtensions([entry], tempDir), loadExtensions([entry], tempDir)]);
			expect(resolve).toHaveBeenNthCalledWith(1, entry);
			resolve.mockRestore();
			expect(existsSync(firstPin)).toBe(false);
			expect(existsSync(join(`${second}.state`, String(process.pid)))).toBe(true);
			for (const label of ["third", "fourth"]) {
				createCommit(remoteDir, "late.mjs", `export default '${label}';`, label);
				await packageManager.update();
			}
			expect(existsSync(first)).toBe(false);
			for (const result of imports) {
				expect(result.errors).toEqual([]);
				const command = result.extensions[0]!.commands.get("first")!;
				expect(await Reflect.apply(command.handler, undefined, [])).toBe("second");
			}
		});

		it("does not import a path resolved just before its package was removed", async () => {
			await installFresh();
			const entry = join(installedDir, "extensions/index.js");
			const first = realpathSync(entry);
			await packageManager.removeAndPersist(gitSource);
			vi.spyOn(realpathSync, "native").mockReturnValueOnce(first);
			expect(() => gitCheckout.pinGitImport(entry)).toThrow(/ENOENT/);
			mkdirSync(dirname(installedDir), { recursive: true });
			symlinkSync(dirname(dirname(first)), installedDir);
			expect(() => gitCheckout.pinGitImport(entry)).toThrow(/ENOENT/);
		});

		it("keeps the main reader pinned after a worker sharing its PID exits", async () => {
			await installFresh();
			const entry = join(installedDir, "extensions/index.js");
			const script = join(tempDir, "reader.mjs");
			const helper = new URL("../src/utils/git-checkout.ts", import.meta.url).href;
			writeFileSync(
				script,
				`
				import { parentPort } from "node:worker_threads";
				import { pinGitImport } from ${JSON.stringify(helper)};
				pinGitImport(${JSON.stringify(entry)});
				parentPort.once("message", () => parentPort.close());
				parentPort.postMessage("ready");
			`,
			);
			const worker = new Worker(script, { execArgv: [] });
			try {
				await once(worker, "message");
				const pinned = gitCheckout.pinGitImport(entry);
				const exit = once(worker, "exit");
				worker.postMessage("done");
				await exit;
				await packageManager.removeAndPersist(gitSource);
				expect(existsSync(pinned)).toBe(true);
			} finally {
				await worker.terminate();
			}
		});

		it("retires an edited checkout without treating saved work as a pending uninstall", async () => {
			await installFresh();
			const dir = realpathSync(installedDir);
			const state = `${dir}.state`;
			writeFileSync(join(dir, ".local"), "keep");
			writeFileSync(join(state, "unrelated"), "keep");
			expect(await packageManager.removeAndPersist(gitSource)).toBe(true);
			expect([...gitCheckout.ownedGitCheckouts(installedDir)]).toEqual([]);
			expect(await packageManager.removeAndPersist(gitSource)).toBe(false);
			expect(getFileContent(dir, ".local")).toBe("keep");
			expect(readdirSync(state)).toEqual(["unrelated"]);
		});

		it("finishes a deferred uninstall after the last reader exits", async () => {
			await installFresh();
			const dir = realpathSync(installedDir);
			const pin = join(`${dir}.state`, String(process.pid));
			mkdirSync(pin);
			const warnings: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "progress" && event.action === "remove" && event.message) warnings.push(event.message);
			});
			expect(await packageManager.removeAndPersist(gitSource)).toBe(true);
			expect(existsSync(installedDir)).toBe(false);
			expect(existsSync(dir)).toBe(true);
			expect(warnings).toEqual([expect.stringContaining("retry")]);
			rmSync(pin, { recursive: true });
			expect(await packageManager.removeAndPersist(gitSource)).toBe(true);
			expect(existsSync(dir)).toBe(false);
			expect(existsSync(`${dir}.state`)).toBe(false);
			expect(await packageManager.removeAndPersist(gitSource)).toBe(false);
			expect(warnings).toHaveLength(1);
		});

		it("finishes a retired package on update only after its last reader exits (PIF-450)", async () => {
			await installFresh();
			const dir = realpathSync(installedDir);
			const helper = new URL("../src/utils/git-checkout.ts", import.meta.url).href;
			const reader = spawn(process.execPath, [
				"--input-type=module",
				"-e",
				`
					import { pinGitImport } from ${JSON.stringify(helper)};
					pinGitImport(${JSON.stringify(join(installedDir, "extensions/index.js"))});
					process.stdin.resume();
					console.log("ready");
				`,
			]);
			const exited = once(reader, "exit");
			const pin = join(`${dir}.state`, String(reader.pid));
			try {
				await once(reader.stdout, "data");
				expect(existsSync(join(pin, "start"))).toBe(true);
				expect(await packageManager.removeAndPersist(gitSource)).toBe(true);
				expect(packageManager.listConfiguredPackages()).toEqual([]);
				expect(existsSync(installedDir)).toBe(false);
				await packageManager.update();
				expect(existsSync(dir)).toBe(true);
				expect(existsSync(pin)).toBe(true);
			} finally {
				reader.kill("SIGKILL"); // Leave the real PID/start-time pin behind.
				await exited;
			}
			expect(existsSync(pin)).toBe(true);
			await packageManager.update();
			expect(existsSync(dir)).toBe(false);
			expect(existsSync(`${dir}.state`)).toBe(false);
		});

		it("follows the configured Git root but not symlinked children while pruning (PIF-450)", async () => {
			await installFresh();
			const root = join(agentDir, "git");
			const dir = realpathSync(installedDir);
			const pin = join(`${dir}.state`, String(process.pid));
			mkdirSync(pin);
			await packageManager.removeAndPersist(gitSource);
			rmdirSync(pin);
			const host = join(root, "github.com");
			const outside = join(tempDir, "external");
			renameSync(host, outside);
			symlinkSync(outside, host);
			await packageManager.update();
			expect(existsSync(dir)).toBe(true);
			rmSync(host);
			renameSync(outside, host);
			renameSync(root, outside);
			symlinkSync(outside, root);
			await packageManager.update();
			expect(existsSync(dir)).toBe(false);
		});

		it("tolerates the last package's parent disappearing during enumeration (PIF-450)", () => {
			const parent = join(agentDir, "git");
			mkdirSync(parent);
			const read = fs.readdirSync;
			const spy = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
				rmdirSync(parent);
				return read(parent, { withFileTypes: true, encoding: "buffer" });
			});
			syncBuiltinESMExports();
			try {
				expect([...gitCheckout.gitCheckoutOwnersToPrune(parent)]).toEqual([]);
				expect(existsSync(parent)).toBe(false);
			} finally {
				spy.mockRestore();
				syncBuiltinESMExports();
			}
		});

		it("skips busy owners and saves edits left by retired readers (PIF-450)", async () => {
			await installFresh();
			const dir = realpathSync(installedDir);
			const state = `${dir}.state`;
			const pin = join(state, String(process.pid));
			mkdirSync(pin);
			await packageManager.removeAndPersist(gitSource);
			writeFileSync(join(dir, "local.ts"), "keep");
			rmSync(pin, { recursive: true });
			const release = await lockfile.lock(getGitUpdateMarkerPath(installedDir), { realpath: false });
			try {
				await packageManager.update();
				expect(existsSync(join(state, "owner"))).toBe(true);
			} finally {
				await release();
			}
			await packageManager.update();
			expect(existsSync(join(state, "owner"))).toBe(false);
			expect(getFileContent(dir, "local.ts")).toBe("keep");
		});

		it("prunes pins predating the live process that reused the reader PID", async (t) => {
			if (spawnSync("ps", ["-p", String(process.pid), "-o", "lstart="]).status !== 0) t.skip();
			await installFresh();
			const dir = realpathSync(installedDir);
			const state = `${dir}.state`;
			const pin = join(state, String(process.pid));
			writeFileSync(pin, "");
			gitCheckout.pinGitImport(join(dir, "extensions/index.js"));
			expect(Number(readFileSync(join(pin, "start"), "utf8"))).toBeGreaterThan(1);
			await packageManager.removeAndPersist(gitSource);
			expect(existsSync(dir)).toBe(true);
			// The old reader died without running its exit hook, and this PID now has another start time.
			writeFileSync(join(pin, "start"), "1");
			const legacy = join(state, `${process.pid}-123`);
			mkdirSync(legacy);
			utimesSync(legacy, 1, 1);
			await packageManager.removeAndPersist(gitSource);
			expect(existsSync(dir)).toBe(false);
			expect(existsSync(state)).toBe(false);
		});

		it("prunes generations with only Finder metadata but retains ignored local edits", async () => {
			await installFresh();
			const first = realpathSync(installedDir);
			writeFileSync(join(first, ".git/info/exclude"), ".local\n");
			writeFileSync(join(first, ".local"), "keep");
			const releases: string[] = [];
			for (const label of ["v2", "v3", "v4"]) {
				createCommit(remoteDir, "late.mjs", label, label);
				await packageManager.update();
				releases.push(realpathSync(installedDir));
				if (label === "v2") {
					writeFileSync(join(installedDir, ".DS_Store"), "Finder");
					writeFileSync(join(installedDir, "extensions", ".DS_Store"), "Finder");
				}
				expect(existsSync(join(installedDir, ".local"))).toBe(false);
			}
			// Both are past the rollback window: only the real ignored edit protects its generation.
			expect(existsSync(first)).toBe(true);
			expect(readdirSync(`${first}.state`)).toEqual([]);
			expect(getFileContent(first, ".local")).toBe("keep");
			expect(existsSync(releases[0])).toBe(false);
			expect(releases.slice(1).every((path) => existsSync(path))).toBe(true);
			expect(resolveGitPackagePath(join(first, "late.mjs"))).toBe(join(first, "late.mjs"));
			await packageManager.removeAndPersist(gitSource);
			expect(releases.some((path) => existsSync(path))).toBe(false);
			expect(getFileContent(first, ".local")).toBe("keep");
			expect(packageManager.listUnlistedPackages()).toEqual([]);
			expect(await packageManager.removeAndPersist(gitSource)).toBe(false);
		});

		it("releases import pins at exit, ignores dead readers and never pins an unrelated path", async () => {
			await installFresh();
			const dir = realpathSync(installedDir);
			const state = `${dir}.state`;
			const helper = new URL("../src/utils/git-checkout.ts", import.meta.url).href;
			const child = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
				import { pinGitImport } from ${JSON.stringify(helper)};
				import { pinGitImport as pinAgain } from ${JSON.stringify(`${helper}?copy`)};
				import fs, { mkdirSync, statSync, writeFileSync } from "node:fs";
				import { syncBuiltinESMExports } from "node:module";
				import { atomicWriteFileSync } from ${JSON.stringify(new URL("../src/utils/atomic-file.ts", import.meta.url).href)};
				let syncs = 0;
				const sync = fs.fsyncSync;
				fs.fsyncSync = fd => { syncs++; sync(fd); };
				syncBuiltinESMExports();
				import { strict as assert } from "node:assert";
				const pin = ${JSON.stringify(state)} + "/" + process.pid;
				const marker = pin + "/start";
				const entry = ${JSON.stringify(join(dir, "extensions/index.js"))};
				mkdirSync(pin);
				writeFileSync(marker, "1");
				const stale = statSync(marker).ino;
				pinGitImport(entry);
				assert.equal(syncs, 0);
				atomicWriteFileSync(${JSON.stringify(join(tempDir, "durable"))}, "durable");
				assert.equal(syncs, process.platform === "win32" ? 1 : 2);
				const fresh = statSync(marker);
				assert.notEqual(fresh.ino, stale);
				pinAgain(entry);
				assert.equal(statSync(marker).ino, fresh.ino);
			`,
				],
				{ encoding: "utf8" },
			);
			expect(child.status, child.stderr).toBe(0);
			const pin = join(state, String(child.pid));
			expect(existsSync(pin)).toBe(false);
			mkdirSync(pin); // A process that died without running its exit hook.
			const unrelated = join(tempDir, ".pi-git-abcdef");
			mkdirSync(unrelated);
			writeFileSync(join(unrelated, "extension.js"), "// local");
			mkdirSync(`${unrelated}.state`);
			writeFileSync(`${unrelated}.state/owner`, "other");
			gitCheckout.pinGitImport(join(unrelated, "extension.js"));
			expect(resolveGitPackagePath(unrelated)).toBe(unrelated);
			expect(readdirSync(`${unrelated}.state`)).toEqual(["owner"]);
			await packageManager.removeAndPersist(gitSource);
			expect(existsSync(dir)).toBe(false);
			expect(existsSync(state)).toBe(false);
		});

		it("pins bare generation directories and paths with nested .pi-git-* segments", async () => {
			await installFresh();
			const gen1 = realpathSync(installedDir);
			const gen1Pin = join(`${gen1}.state`, String(process.pid));
			expect(existsSync(gen1Pin)).toBe(false);
			expect(gitCheckout.pinGitImport(installedDir)).toBe(gen1);
			expect(existsSync(gen1Pin)).toBe(true);

			// Fresh generation with nested .pi-git-* directory and file inside the managed checkout.
			mkdirSync(join(remoteDir, "sub", ".pi-git-fake01"), { recursive: true });
			createCommit(remoteDir, "sub/.pi-git-fake01/index.js", "module.exports = 1;", "Add nested .pi-git-* dir");
			createCommit(remoteDir, "sub/.pi-git-notes.txt", "notes", "Add nested .pi-git-* file");
			await packageManager.update();
			const gen2 = realpathSync(installedDir);
			const gen2Pin = join(`${gen2}.state`, String(process.pid));
			expect(existsSync(gen2Pin)).toBe(false);
			expect(gitCheckout.pinGitImport(join(installedDir, "sub/.pi-git-fake01/index.js"))).toBe(
				join(gen2, "sub/.pi-git-fake01/index.js"),
			);
			expect(existsSync(gen2Pin)).toBe(true);

			createCommit(remoteDir, "sub/.pi-git-notes.txt", "notes v2", "Update nested .pi-git-* file");
			await packageManager.update();
			const gen3 = realpathSync(installedDir);
			const gen3Pin = join(`${gen3}.state`, String(process.pid));
			expect(existsSync(gen3Pin)).toBe(false);
			expect(gitCheckout.pinGitImport(join(installedDir, "sub/.pi-git-notes.txt"))).toBe(
				join(gen3, "sub/.pi-git-notes.txt"),
			);
			expect(existsSync(gen3Pin)).toBe(true);
		});

		it("re-resolves and pins a virtual import entry across a concurrent checkout swap", async () => {
			await installFresh();
			const gen1 = realpathSync(installedDir);
			createCommit(remoteDir, "late.mjs", "export default 'second';", "Advance to second generation");
			await packageManager.update();
			const gen2 = realpathSync(installedDir);
			const virtualEntry = join(installedDir, "extensions", "virtual-entry.ts");
			const realNative = realpathSync.native;
			let simulatedSwap = false;
			const spy = vi.spyOn(realpathSync, "native").mockImplementation((target) => {
				if (!simulatedSwap && String(target) === dirname(virtualEntry)) {
					simulatedSwap = true;
					return join(gen1, "extensions");
				}
				return realNative(target);
			});
			try {
				const pinned = gitCheckout.pinGitImport(virtualEntry);
				expect(simulatedSwap).toBe(true);
				expect(pinned).toBe(join(gen2, "extensions", "virtual-entry.ts"));
				expect(existsSync(join(`${gen1}.state`, String(process.pid)))).toBe(false);
				expect(existsSync(join(`${gen2}.state`, String(process.pid)))).toBe(true);
			} finally {
				spy.mockRestore();
			}
		});

		it("caches git ls-files failure across multiple .DS_Store files while still hashing them", async () => {
			await installFresh();
			const gen1 = realpathSync(installedDir);
			// Pin gen1 across updates so it remains owned until we explicitly prune it.
			const pin1 = join(`${gen1}.state`, String(process.pid));
			mkdirSync(pin1);
			createCommit(remoteDir, "late.mjs", "export default 'v2';", "v2");
			await packageManager.update();
			const gen2 = realpathSync(installedDir);
			createCommit(remoteDir, "late.mjs", "export default 'v3';", "v3");
			await packageManager.update();
			rmSync(pin1, { recursive: true });

			// Add multiple .DS_Store files to gen1.
			writeFileSync(join(gen1, ".DS_Store"), "finder-root");
			writeFileSync(join(gen1, "extensions", ".DS_Store"), "finder-sub1");
			mkdirSync(join(gen1, "nested"), { recursive: true });
			writeFileSync(join(gen1, "nested", ".DS_Store"), "finder-sub2");

			// Shadow git with a wrapper that fails `ls-files` and logs every invocation.
			const shimDir = join(tempDir, "git-shim");
			const logFile = join(tempDir, "ls-files.log");
			mkdirSync(shimDir, { recursive: true });
			const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
			const shimGit = join(shimDir, "git");
			writeFileSync(
				shimGit,
				`#!/bin/sh
case " $* " in
  *" ls-files "*)
    printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
    exit 1
    ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`,
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", `${shimDir}:${process.env.PATH ?? ""}`);

			const retained: string[] = [];
			await gitCheckout.pruneGitCheckouts(installedDir, gen2, (path) => retained.push(path));

			const calls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
			expect(calls).toHaveLength(1);
			expect(calls[0]).toContain("--no-optional-locks");
			// Because git ls-files failed, .DS_Store files were still hashed and gen1 was retained as edited.
			expect(retained.map((path) => realpathSync(path))).toEqual([gen1]);
			expect(existsSync(gen1)).toBe(true);
		});

		it.each(["configured", "unlisted"])("preserves pins and rollback on %s installs (PIF-450)", async (kind) => {
			await installFresh();
			const gen1 = realpathSync(installedDir);
			// Pin gen1 so updates to gen2 and gen3 defer its removal.
			const pin1 = join(`${gen1}.state`, String(process.pid));
			mkdirSync(pin1);

			createCommit(remoteDir, "late.mjs", "v2", "v2");
			await packageManager.update();
			const gen2 = realpathSync(installedDir);

			createCommit(remoteDir, "late.mjs", "v3", "v3");
			await packageManager.update();
			const gen3 = realpathSync(installedDir);

			expect(existsSync(gen1)).toBe(true);
			expect(existsSync(gen2)).toBe(true);
			expect(existsSync(gen3)).toBe(true);

			if (kind === "unlisted") packageManager.removeSourceFromSettings(gitSource);
			// While gen1 is still pinned, an up-to-date update keeps gen1, gen2 (rollback), and gen3 (selected).
			await packageManager.update();
			expect(existsSync(gen1)).toBe(true);
			expect(existsSync(gen2)).toBe(true);
			expect(existsSync(gen3)).toBe(true);

			// Once gen1's pin is released, an up-to-date update prunes gen1 while preserving gen2 and gen3.
			rmSync(pin1, { recursive: true });
			await packageManager.update();
			expect(existsSync(gen1)).toBe(false);
			expect(existsSync(`${gen1}.state`)).toBe(false);
			expect(existsSync(gen2)).toBe(true);
			expect(realpathSync(installedDir)).toBe(gen3);
		});

		it.skipIf(spawnSync("lsof", ["-v"]).error)(
			"prunes redundant worktree registrations but protects live worktrees and private commits",
			async () => {
				await installFresh();
				const dirs = ["empty1", "stale1", "copied", "linked", "unique", "nolink"].map((name) =>
					join(dirname(installedDir), `.pi-git-${name}`),
				);
				const [empty, stale, copied, live, unique, noLink] = dirs;
				for (const dir of dirs) git(["clone", remoteDir, dir], tempDir);
				mkdirSync(join(empty, ".git/worktrees"));
				for (const dir of [stale, live, unique, noLink]) {
					const tree = join(tempDir, basename(dir));
					git(["worktree", "add", "--detach", tree], dir);
					if (dir === unique) {
						git(["config", "user.email", "test@test.com"], tree);
						git(["config", "user.name", "Test"], tree);
						createCommit(tree, "unpublished", "keep", "Only on detached HEAD");
					}
					if (dir === noLink) rmSync(join(tree, ".git"));
					else if (dir !== live) rmSync(tree, { recursive: true });
				}
				cpSync(join(live, ".git/worktrees"), join(copied, ".git/worktrees"), { recursive: true });
				for (const dir of dirs) utimesSync(dir, 1, 1);
				await packageManager.update();
				for (const dir of [empty, stale, copied]) expect(existsSync(dir), dir).toBe(false);
				for (const dir of [live, unique, noLink]) expect(existsSync(dir), dir).toBe(true);
			},
		);

		it.skipIf(spawnSync("lsof", ["-v"]).error)(
			"preserves staged work for git worktree repair after the main checkout moves",
			async () => {
				await installFresh();
				const original = join(tempDir, "original");
				const moved = join(dirname(installedDir), ".pi-git-broken");
				const tree = join(tempDir, "linked-tree");
				git(["clone", remoteDir, original], tempDir);
				git(["worktree", "add", "--detach", tree], original);
				writeFileSync(join(tree, "late.mjs"), "// staged only");
				git(["add", "late.mjs"], tree);
				writeFileSync(join(tree, "late.mjs"), "// working tree");
				renameSync(original, moved);
				utimesSync(moved, 1, 1);
				await packageManager.update();
				expect(existsSync(moved)).toBe(true);
				git(["worktree", "repair"], moved);
				expect(git(["show", ":late.mjs"], tree)).toBe("// staged only");
				expect(getFileContent(tree, "late.mjs")).toBe("// working tree");
			},
		);

		it.skipIf(spawnSync("lsof", ["-v"]).error)(
			"prunes a project-ignored dist build, not an unignored dist directory",
			async () => {
				await installFresh();
				const local = join(dirname(installedDir), ".pi-git-source");
				git(["clone", remoteDir, local], tempDir);
				createCommit(remoteDir, ".gitignore", "dist/\n", "Ignore build output");
				const built = join(dirname(installedDir), ".pi-git-build1");
				git(["clone", remoteDir, built], tempDir);
				for (const dir of [local, built]) {
					mkdirSync(join(dir, "dist"));
					writeFileSync(join(dir, "dist/index.js"), "// output");
					utimesSync(dir, 1, 1);
				}
				await packageManager.update();
				expect(existsSync(built)).toBe(false);
				expect(getFileContent(local, "dist/index.js")).toBe("// output");
			},
		);

		it.skipIf(spawnSync("lsof", ["-v"]).error)(
			"prunes only old abandoned staging clones, preserving selectors, state, open files and local work",
			async () => {
				await installFresh();
				const root = dirname(installedDir);
				const dirs = ["orphan", "active", "linked", "pinned", "edited", "recent", "commit", "output"].map((name) =>
					join(root, `.pi-git-${name}`),
				);
				const [orphan, active, linked, pinned, edited, recent, committed, output] = dirs;
				for (const dir of dirs) git(["clone", remoteDir, dir], tempDir);
				git(["config", "user.email", "test@test.com"], committed);
				git(["config", "user.name", "Test"], committed);
				createCommit(committed, "local", "unpublished", "Keep my local commit");
				symlinkSync(basename(linked), join(root, "other"));
				mkdirSync(`${pinned}.state`);
				writeFileSync(join(edited, ".git/info/exclude"), ".local\n");
				writeFileSync(join(edited, ".local"), "keep");
				// Older Pi removed the sidecar when saving an edited checkout, even for ignored dist files.
				writeFileSync(join(output, ".git/info/exclude"), "dist/\n");
				mkdirSync(join(output, "dist"));
				writeFileSync(join(output, "dist/index.js"), "// local edit");
				expect(git(["status", "--porcelain", "--ignored=matching"], output)).toBe("!! dist/");
				for (const dir of dirs) if (dir !== recent) utimesSync(dir, 1, 1);
				const fd = openSync(join(active, "late.mjs"), "r");
				try {
					await packageManager.update();
					expect(existsSync(orphan)).toBe(false);
					for (const dir of dirs.slice(1)) expect(existsSync(dir), dir).toBe(true);
					expect(getFileContent(edited, ".local")).toBe("keep");
				} finally {
					closeSync(fd);
				}
				await packageManager.update();
				expect(existsSync(active)).toBe(false);
				expect(getFileContent(committed, "local")).toBe("unpublished");
				expect(getFileContent(output, "dist/index.js")).toBe("// local edit");
			},
		);
	});

	describe.runIf(gitCheckout.supportsGitExchange())("atomic Git activation (PEA-252)", () => {
		function savedFiles(): string {
			return join(
				dirname(installedDir),
				readdirSync(dirname(installedDir)).find((name) => name.endsWith(".original.local"))!,
			);
		}

		it("removes ignored outputs outside dist during physical checkout migration", async () => {
			setupRemoteAndInstall();
			mkdirSync(join(installedDir, "extensions"));
			writeFileSync(join(installedDir, "extensions/legacy.js"), "// gone");
			writeFileSync(join(installedDir, ".git/info/exclude"), "extensions/\n");
			createCommit(remoteDir, "extension.ts", "// next", "Retire generated extension");
			await packageManager.update();
			expect(existsSync(join(installedDir, "extensions/legacy.js"))).toBe(false);
		});

		it("does not create a local backup for a project's ignored dist build alone", async () => {
			setupRemoteAndInstall();
			createCommit(remoteDir, ".gitignore", "dist/\n", "Ignore build output");
			git(["pull", "--ff-only"], installedDir);
			mkdirSync(join(installedDir, "dist"));
			writeFileSync(join(installedDir, "dist/index.js"), "// built");
			createCommit(remoteDir, "extension.ts", "// next", "Advance");
			await packageManager.update();
			expect(gitCheckout.selectedGitCheckout(installedDir)).toBeDefined();
			expect(readdirSync(dirname(installedDir)).some((name) => name.endsWith(".original.local"))).toBe(false);
		});

		it("saves re-included dist files during physical checkout migration", async () => {
			setupRemoteAndInstall();
			createCommit(remoteDir, ".gitignore", "dist/*\n!dist/local.js\n!dist/\n", "Keep local sources");
			git(["pull", "--ff-only"], installedDir);
			mkdirSync(join(installedDir, "dist"));
			writeFileSync(join(installedDir, "dist/local.js"), "// keep");
			expect(git(["status", "--porcelain", "--ignored=matching"], installedDir)).toBe("?? dist/");
			createCommit(remoteDir, "extension.ts", "// next", "Advance");
			await packageManager.update();
			const saved = savedFiles();
			await packageManager.removeAndPersist(gitSource);
			await packageManager.update();
			expect(getFileContent(saved, "dist/local.js")).toBe("// keep");
		});

		it("builds from the target commit and keeps tracked local changes after uninstall", async () => {
			setupRemoteAndInstall();
			const progress: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "progress") progress.push(event.source);
			});
			writeFileSync(join(installedDir, "extension.ts"), "// staged");
			git(["add", "extension.ts"], installedDir);
			writeFileSync(join(installedDir, "extension.ts"), "// working");
			const target = createCommit(remoteDir, "other.js", "// new", "Update another file");
			await packageManager.update();
			expect(getCurrentCommit(installedDir)).toBe(target);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v1");
			expect(git(["status", "--porcelain"], installedDir)).toBe("");
			await packageManager.removeAndPersist(gitSource);
			const saved = progress.find((path) => path.endsWith(".original"))!;
			expect(saved).toBeDefined();
			expect(git(["show", ":extension.ts"], saved)).toBe("// staged");
			expect(getFileContent(saved, "extension.ts")).toBe("// working");
		});

		function setupLiveInstall() {
			setupRemoteAndInstall();
			for (const file of ["dist/agent/shell.js", "node_modules/dep/index.js"]) {
				mkdirSync(dirname(join(installedDir, file)), { recursive: true });
				writeFileSync(join(installedDir, file), "old");
			}
			writeFileSync(join(installedDir, ".env"), "private");
			writeFileSync(join(installedDir, ".git/info/exclude"), ".env\ndist/\nnode_modules/\n");
		}

		it.each(["targeted", "bulk"])("keeps both live imports available through a real %s prepare", async (kind) => {
			setupLiveInstall();
			const prepare = `
const fs = require("node:fs");
const path = require("node:path");
const live = ${JSON.stringify(installedDir)};
for (const file of ["dist/agent/shell.js", "node_modules/dep/index.js"]) {
	if (fs.readFileSync(path.join(live, file), "utf8") !== "old") throw Error("live package changed");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "new");
}
`;
			createCommit(remoteDir, "prepare.cjs", prepare, "Build extension");
			const next = createCommit(
				remoteDir,
				"package.json",
				JSON.stringify({ name: "extension", version: "1.0.0", scripts: { prepare: "node prepare.cjs" } }),
				"Prepare on install",
			);
			const inode = statSync(installedDir).ino;
			await packageManager.update(kind === "targeted" ? gitSource : undefined);
			expect(getCurrentCommit(installedDir)).toBe(next);
			expect(statSync(installedDir).ino).not.toBe(inode);
			expect(getFileContent(installedDir, "dist/agent/shell.js")).toBe("new");
			expect(getFileContent(installedDir, "node_modules/dep/index.js")).toBe("new");
			expect(getFileContent(savedFiles(), ".env")).toBe("private");
			expect(packageManager.listUnlistedPackages()).toEqual([]);
		});

		it("keeps the last working checkout when prepare fails", async () => {
			setupLiveInstall();
			const old = getCurrentCommit(installedDir);
			createCommit(
				remoteDir,
				"package.json",
				JSON.stringify({ name: "extension", version: "1.0.0", scripts: { prepare: "exit 1" } }),
				"Broken build",
			);
			await expect(packageManager.update()).rejects.toThrow();
			expect(getCurrentCommit(installedDir)).toBe(old);
			expect(getFileContent(installedDir, "dist/agent/shell.js")).toBe("old");
			expect(getFileContent(installedDir, "node_modules/dep/index.js")).toBe("old");
			expect(readdirSync(dirname(installedDir))).toEqual(["extension"]);
		});

		it("accepts a newly tracked build output and saves the ignored original outside the install", async () => {
			setupLiveInstall();
			mkdirSync(join(remoteDir, "dist/agent"), { recursive: true });
			createCommit(remoteDir, "dist/agent/shell.js", "tracked", "Ship built shell");
			const stage = gitCheckout.stageGitCheckout;
			vi.spyOn(gitCheckout, "stageGitCheckout").mockImplementationOnce((live, prepare, ...rest) =>
				stage(
					live,
					async (candidate) => {
						expect(readdirSync(candidate)).toEqual([".git"]);
						await prepare(candidate);
					},
					...rest,
				),
			);
			await packageManager.update();
			expect(getFileContent(installedDir, "dist/agent/shell.js")).toBe("tracked");
			expect(getFileContent(savedFiles(), "dist/agent/shell.js")).toBe("old");
			expect(getFileContent(savedFiles(), ".env")).toBe("private");
		});

		it("preserves edits made during preparation and leaves incomplete repairs retryable", async () => {
			setupLiveInstall();
			const marker = join(dirname(installedDir), ".extension.pi-update-incomplete");
			writeFileSync(marker, "");
			const stage = gitCheckout.stageGitCheckout;
			vi.spyOn(gitCheckout, "stageGitCheckout").mockImplementationOnce((live, prepare, ...rest) =>
				stage(
					live,
					async (candidate) => {
						await prepare(candidate);
						writeFileSync(join(live, ".env"), "edited");
					},
					...rest,
				),
			);
			await expect(packageManager.update()).rejects.toThrow("changed during update");
			expect(existsSync(marker)).toBe(true);
			expect(getFileContent(installedDir, ".env")).toBe("edited");
			await packageManager.update();
			expect(existsSync(marker)).toBe(false);
			expect(getFileContent(savedFiles(), ".env")).toBe("edited");
		});
	});

	describe("git clean failures on platforms without exchange", () => {
		beforeEach(() => {
			vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
		});
		// https://github.com/earendil-works/pi/issues/11597
		it("should install dependencies and retry the clean later when git clean fails", async () => {
			setupRemoteAndInstall();
			const newCommit = createCommit(
				remoteDir,
				"package.json",
				JSON.stringify({ name: "test-extension", version: "1.0.0" }),
				"Add package.json",
			);

			const executedCommands: string[] = [];
			let failClean = true;
			const managerWithInternals = packageManager as unknown as {
				runCommand: (command: string, args: string[], options?: { cwd?: string }) => Promise<void>;
			};
			managerWithInternals.runCommand = async (command, args, options) => {
				const commandLine = `${command} ${args.join(" ")}`;
				executedCommands.push(commandLine);
				if (command === "npm") return;
				if (commandLine === "git clean -fdx" && failClean) {
					throw new Error("git clean -fdx failed with code 1");
				}
				const result = spawnSync(command, args, { cwd: options?.cwd, encoding: "utf-8" });
				if (result.status !== 0) {
					throw new Error(`Command failed: ${commandLine}\n${result.stderr}`);
				}
			};
			const progressMessages: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "progress" && event.message) progressMessages.push(event.message);
			});
			const markerPath = join(agentDir, "git", "github.com", "test", ".extension.pi-update-incomplete");

			await packageManager.update();

			expect(getCurrentCommit(installedDir)).toBe(newCommit);
			expect(executedCommands).toContain("git clean -fdx");
			expect(executedCommands.some((command) => command.startsWith("npm install"))).toBe(true);
			expect(progressMessages.some((message) => message.includes("Could not remove all untracked files"))).toBe(
				true,
			);
			expect(existsSync(markerPath)).toBe(true);

			failClean = false;
			executedCommands.length = 0;
			await packageManager.update();

			expect(executedCommands).toContain("git clean -fdx");
			expect(existsSync(markerPath)).toBe(false);
		});
	});

	describe("force-push scenarios", () => {
		it("should handle complete history rewrite", async () => {
			setupRemoteAndInstall();

			// Remote gets several commits
			createCommit(remoteDir, "extension.ts", "// v2", "v2");
			createCommit(remoteDir, "extension.ts", "// v3", "v3");

			await packageManager.update();
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v3");

			// Maintainer force-pushes completely different history
			git(["reset", "--hard", "HEAD~2"], remoteDir);
			createCommit(remoteDir, "extension.ts", "// rewrite-a", "Rewrite A");
			const finalCommit = createCommit(remoteDir, "extension.ts", "// rewrite-b", "Rewrite B");

			// Should handle this gracefully
			await packageManager.update();

			expect(getCurrentCommit(installedDir)).toBe(finalCommit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// rewrite-b");
		});
	});

	describe("pinned sources", () => {
		it("should checkout the configured pinned git ref during full and targeted updates", async () => {
			mkdirSync(remoteDir, { recursive: true });
			initGitRepo(remoteDir);
			const v1Commit = createCommit(remoteDir, "extension.ts", "// v1", "Initial commit");
			git(["tag", "v1"], remoteDir);
			const v2Commit = createCommit(remoteDir, "extension.ts", "// v2", "Second commit");
			git(["tag", "v2"], remoteDir);

			mkdirSync(join(agentDir, "git", "github.com", "test"), { recursive: true });
			git(["clone", remoteDir, installedDir], tempDir);
			git(["checkout", "v1"], installedDir);
			expect(getCurrentCommit(installedDir)).toBe(v1Commit);

			const pinnedSource = `${gitSource}@v2`;
			settingsManager.setPackages([pinnedSource]);

			await packageManager.update();

			expect(getCurrentCommit(installedDir)).toBe(v2Commit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v2");

			git(["checkout", "v1"], installedDir);

			await packageManager.update(pinnedSource);

			expect(getCurrentCommit(installedDir)).toBe(v2Commit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v2");
		});
	});

	describe("temporary git sources", () => {
		it("should refresh cached temporary git sources when resolving", async () => {
			const managerWithPaths = packageManager as unknown as PackageManagerPathInternals;
			const parsed = parsePackageSource(gitSource);
			if (parsed.type !== "git") throw new Error(`Not a Git source: ${gitSource}`);
			const cachedDir = managerWithPaths.getGitInstallPath(parsed, "temporary");
			setupRemoteAndInstall();
			git(["clone", remoteDir, cachedDir], tempDir);
			createCommit(remoteDir, "extension.ts", "// fresh", "Update cached extension");
			await packageManager.resolveExtensionSources([gitSource], { temporary: true });
			expect(getFileContent(cachedDir, "extension.ts")).toBe("// fresh");
		});
	});
});
