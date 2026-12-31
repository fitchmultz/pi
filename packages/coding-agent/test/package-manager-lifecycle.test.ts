import { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { DefaultPackageManager, type ProgressEvent, parsePackageSource } from "../src/core/package-manager.ts";
import type { SettingsManager } from "../src/core/settings-manager.ts";
import { mockPackageMethod, packageMethod, pathEndsWith, usePackageManager } from "./package-manager.test-fixtures.ts";

let tempDir: string;
let agentDir: string;
let settingsManager: SettingsManager;
let packageManager: DefaultPackageManager;
usePackageManager((fixture) => {
	({ tempDir, agentDir, settingsManager, packageManager } = fixture);
});

describe("command spawning", () => {
	it("should preserve argv entries containing spaces", () => {
		const valueWithSpace = "C:\\Users\\A B\\.pi\\npm";
		const output = packageManager[packageMethod.runCommandSync](process.execPath, [
			"-e",
			"console.log(process.argv[1])",
			valueWithSpace,
		]);

		expect(output).toBe(valueWithSpace);
	});
});

describe("settings source normalization", () => {
	it("should store global local packages relative to agent settings base", () => {
		const pkgDir = join(tempDir, "packages", "local-global-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "index.ts"), "export default function() {}");

		const added = packageManager.addSourceToSettings("./packages/local-global-pkg");
		expect(added).toBe(true);

		const settings = settingsManager.getGlobalSettings();
		const rel = relative(agentDir, pkgDir);
		const expected = rel.startsWith(".") ? rel : `./${rel}`;
		expect(settings.packages?.[0]).toBe(expected);
	});

	it("should store project local packages relative to .pi settings base", () => {
		const projectPkgDir = join(tempDir, "project-local-pkg");
		mkdirSync(join(projectPkgDir, "extensions"), { recursive: true });
		writeFileSync(join(projectPkgDir, "extensions", "index.ts"), "export default function() {}");

		const added = packageManager.addSourceToSettings("./project-local-pkg", { local: true });
		expect(added).toBe(true);

		const settings = settingsManager.getProjectSettings();
		const rel = relative(join(tempDir, ".pi"), projectPkgDir);
		const expected = rel.startsWith(".") ? rel : `./${rel}`;
		expect(settings.packages?.[0]).toBe(expected);
	});

	it("should remove local package entries using equivalent path forms", () => {
		const pkgDir = join(tempDir, "remove-local-pkg");
		mkdirSync(join(pkgDir, "extensions"), { recursive: true });
		writeFileSync(join(pkgDir, "extensions", "index.ts"), "export default function() {}");

		packageManager.addSourceToSettings("./remove-local-pkg");
		const removed = packageManager.removeSourceFromSettings(`${pkgDir}/`);
		expect(removed).toBe(true);
		expect(settingsManager.getGlobalSettings().packages ?? []).toHaveLength(0);
	});

	it("should return false when adding the same git source with the same ref", () => {
		const first = packageManager.addSourceToSettings("git:github.com/user/repo@v1");
		expect(first).toBe(true);

		const second = packageManager.addSourceToSettings("git:github.com/user/repo@v1");
		expect(second).toBe(false);
		expect(settingsManager.getGlobalSettings().packages).toEqual(["git:github.com/user/repo@v1"]);
	});

	it("should update the ref when adding the same git source with a different ref", () => {
		packageManager.addSourceToSettings("git:github.com/user/repo@v1");

		const updated = packageManager.addSourceToSettings("git:github.com/user/repo@v2");
		expect(updated).toBe(true);
		expect(settingsManager.getGlobalSettings().packages).toEqual(["git:github.com/user/repo@v2"]);
	});

	it("should preserve package filters when replacing a package source ref", () => {
		settingsManager.setPackages([
			{
				source: "git:github.com/user/repo@v1",
				extensions: ["extensions/main.ts"],
				skills: [],
				prompts: ["prompts/review.md"],
				themes: ["themes/dark.json"],
			},
		]);

		const updated = packageManager.addSourceToSettings("git:github.com/user/repo@v2");
		expect(updated).toBe(true);
		expect(settingsManager.getGlobalSettings().packages).toEqual([
			{
				source: "git:github.com/user/repo@v2",
				extensions: ["extensions/main.ts"],
				skills: [],
				prompts: ["prompts/review.md"],
				themes: ["themes/dark.json"],
			},
		]);
	});
});

// #11264: interactive mode runs installs while the TUI draws on the terminal, so their output is captured.
describe("captured command output", () => {
	const createCapturingManager = () =>
		new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
			commandOutput: "capture",
		});

	it("reports the end of a failing command's output in the error", async () => {
		const script = "process.stdout.write('npm out\\n'); process.stderr.write('npm ERR! broken\\n'); process.exit(3)";

		await expect(
			createCapturingManager()[packageMethod.runCommand](process.execPath, ["-e", script]),
		).rejects.toThrow(/failed with code 3:\nnpm out\nnpm ERR! broken/);
	});

	it("returns when the command exits although a background process still holds its output", async () => {
		const script =
			"require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit', detached: true }).unref()";
		const started = Date.now();

		await createCapturingManager()[packageMethod.runCommand](process.execPath, ["-e", script]);

		expect(Date.now() - started).toBeLessThan(3000);
	});

	it.skipIf(process.platform === "win32")(
		"stops git and ssh from prompting and names the fix when git could not ask for credentials",
		async () => {
			const binDir = join(tempDir, "bin");
			mkdirSync(binDir, { recursive: true });
			const fakeGit = join(binDir, "git");
			writeFileSync(
				fakeGit,
				'#!/bin/sh\necho "prompt=$GIT_TERMINAL_PROMPT ssh=$GIT_SSH_COMMAND"\necho "fatal: could not read Username for \'https://example.com\': terminal prompts disabled" >&2\nexit 128\n',
			);
			chmodSync(fakeGit, 0o755);
			vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
			vi.stubEnv("GIT_SSH_COMMAND", undefined);

			const manager = createCapturingManager();
			const error: unknown = await manager[packageMethod.runCommand]("git", [
				"clone",
				"https://example.com/private.git",
			]).catch((caught: unknown) => caught);

			if (!(error instanceof Error)) {
				throw new Error("Expected a Git credential error");
			}
			expect(error.message).toContain("prompt=0 ssh=ssh -o BatchMode=yes");
			expect(error.message).toContain("Set up a git credential helper or an ssh agent");
		},
	);

	it("announces a package that resolve() installs", async () => {
		settingsManager.setProjectPackages(["npm:new-package"]);
		mockPackageMethod.installParsedSource(packageManager).mockResolvedValue(undefined);
		const events: ProgressEvent[] = [];
		packageManager.setProgressCallback((event) => events.push(event));

		await packageManager.resolve();

		expect(events).toContainEqual({
			type: "start",
			action: "install",
			source: "npm:new-package",
			message: "Installing npm:new-package...",
		});
	});
});

describe("package install failures", () => {
	// #11088
	it("should skip a package source that fails to install and report it", async () => {
		settingsManager.setProjectPackages(["npm:broken-package"]);
		const installParsedSource = mockPackageMethod
			.installParsedSource(packageManager)
			.mockRejectedValue(new Error("npm install broken-package failed with code 1"));

		const result = await packageManager.resolve();

		expect(installParsedSource).toHaveBeenCalledTimes(1);
		expect(result.installFailures).toEqual([
			{
				source: "npm:broken-package",
				scope: "project",
				message: "npm install broken-package failed with code 1",
			},
		]);
		expect(result.extensions).toEqual([]);
	});

	it("should not report install failures for sources that are skipped", async () => {
		settingsManager.setProjectPackages(["npm:missing-package"]);
		const installParsedSource = mockPackageMethod.installParsedSource(packageManager);

		const result = await packageManager.resolve(async () => "skip");

		expect(installParsedSource).not.toHaveBeenCalled();
		expect(result.installFailures).toEqual([]);
	});

	it("should keep a missing source an error when the caller asks for one", async () => {
		settingsManager.setProjectPackages(["npm:missing-package"]);

		await expect(packageManager.resolve(async () => "error")).rejects.toThrow("Missing source: npm:missing-package");
	});
});

describe("unlisted packages", () => {
	function createGitCheckout(root: string, relPath: string): string {
		const dir = join(root, ...relPath.split("/"));
		mkdirSync(join(dir, ".git"), { recursive: true });
		return dir;
	}

	function createNpmPackage(npmRoot: string, name: string, version = "1.0.0"): string {
		const dir = join(npmRoot, "node_modules", ...name.split("/"));
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
		return dir;
	}

	it("should report only unlisted git and npm packages across user and trusted project scopes", () => {
		settingsManager.setPackages(["git:github.com/owner/configured-repo", "npm:configured-npm"]);
		settingsManager.setProjectPackages(["git:github.com/owner/project-repo"]);

		const userGitRoot = join(agentDir, "git");
		const projectGitRoot = join(tempDir, ".pi", "git");
		const userNpmRoot = join(agentDir, "npm");
		const projectNpmRoot = join(tempDir, ".pi", "npm");

		// Configured packages should not be reported.
		createGitCheckout(userGitRoot, "github.com/owner/configured-repo");
		createGitCheckout(projectGitRoot, "github.com/owner/project-repo");
		createNpmPackage(userNpmRoot, "configured-npm");

		// Non-git metadata directories and transitive npm dependencies should not be reported.
		mkdirSync(join(userGitRoot, "github.com", ".pi", "notes"), { recursive: true });
		createNpmPackage(userNpmRoot, "transitive-dep");

		// Unlisted git checkouts (including SSH host alias, dot-prefixed backup, deep subgroup, and non-standard depth).
		const userLeftoverGit = createGitCheckout(userGitRoot, "github.com/old-owner/leftover-repo");
		const aliasLeftoverGit = createGitCheckout(userGitRoot, "github.com-work/team/alias-repo");
		const backupLeftoverGit = createGitCheckout(userGitRoot, "github.com/owner/.backup-repo");
		const deepLeftoverGit = createGitCheckout(userGitRoot, "gitlab.com/a/b/c/d/e/deep-repo");
		const strayLeftoverGit = createGitCheckout(userGitRoot, "stray-repo");
		const projectLeftoverGit = createGitCheckout(projectGitRoot, "github.com/old-owner/project-leftover");

		// Unlisted npm packages (scoped in user scope via package.json, unscoped in project scope without package.json).
		const userLeftoverNpm = createNpmPackage(userNpmRoot, "@old/leftover-npm");
		writeFileSync(
			join(userNpmRoot, "package.json"),
			JSON.stringify({
				name: "pi-extensions",
				private: true,
				dependencies: {
					"configured-npm": "^1.0.0",
					"@old/leftover-npm": "^1.0.0",
				},
			}),
		);
		const projectLeftoverNpm = createNpmPackage(projectNpmRoot, "project-leftover-npm");

		expect(packageManager.listUnlistedPackages()).toEqual([
			{
				source: "git:github.com-work/team/alias-repo",
				scope: "user",
				type: "git",
				installedPath: aliasLeftoverGit,
			},
			{
				source: "git:github.com/old-owner/leftover-repo",
				scope: "user",
				type: "git",
				installedPath: userLeftoverGit,
			},
			{
				source: "git:github.com/owner/.backup-repo",
				scope: "user",
				type: "git",
				installedPath: backupLeftoverGit,
			},
			{
				source: "git:gitlab.com/a/b/c/d/e/deep-repo",
				scope: "user",
				type: "git",
				installedPath: deepLeftoverGit,
			},
			{
				source: "npm:@old/leftover-npm",
				scope: "user",
				type: "npm",
				installedPath: userLeftoverNpm,
			},
			{
				scope: "user",
				type: "git",
				installedPath: strayLeftoverGit,
			},
			{
				source: "git:github.com/old-owner/project-leftover",
				scope: "project",
				type: "git",
				installedPath: projectLeftoverGit,
			},
			{
				source: "npm:project-leftover-npm",
				scope: "project",
				type: "npm",
				installedPath: projectLeftoverNpm,
			},
		]);
	});

	it("should skip project storage when project is untrusted", () => {
		settingsManager.setProjectTrusted(false);
		createGitCheckout(join(tempDir, ".pi", "git"), "github.com/old-owner/project-leftover");
		createNpmPackage(join(tempDir, ".pi", "npm"), "project-leftover-npm");

		expect(packageManager.listUnlistedPackages()).toEqual([]);
	});

	it("should remove an unlisted git package cleanly and prune empty parents", async () => {
		const leftoverDir = createGitCheckout(join(agentDir, "git"), "github.com/old-owner/leftover-repo");

		const removed = await packageManager.removeAndPersist("git:github.com/old-owner/leftover-repo");
		expect(removed).toBe(true);
		expect(existsSync(leftoverDir)).toBe(false);
		expect(existsSync(join(agentDir, "git", "github.com", "old-owner"))).toBe(false);

		// Removing again when neither in settings nor on disk returns false.
		await expect(packageManager.removeAndPersist("git:github.com/old-owner/leftover-repo")).resolves.toBe(false);
	});

	it("should remove an unlisted npm package cleanly without touching transitive dependencies", async () => {
		const userNpmRoot = join(agentDir, "npm");
		const keptDir = createNpmPackage(userNpmRoot, "configured-npm");
		const leftoverDir = createNpmPackage(userNpmRoot, "@old/leftover-npm");
		const transitiveDir = createNpmPackage(userNpmRoot, "transitive-dep");
		writeFileSync(
			join(userNpmRoot, "package.json"),
			JSON.stringify({
				name: "pi-extensions",
				private: true,
				dependencies: {
					"configured-npm": "^1.0.0",
					"@old/leftover-npm": "^1.0.0",
				},
			}),
		);
		settingsManager.setPackages(["npm:configured-npm"]);

		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (_command, args) => {
			if (args[0] === "uninstall" && args[1] === "@old/leftover-npm") {
				rmSync(leftoverDir, { recursive: true, force: true });
				writeFileSync(
					join(userNpmRoot, "package.json"),
					JSON.stringify({
						name: "pi-extensions",
						private: true,
						dependencies: { "configured-npm": "^1.0.0" },
					}),
				);
			}
		});

		// A transitive dependency is neither configured nor a top-level installed package.
		await expect(packageManager.removeAndPersist("npm:transitive-dep")).resolves.toBe(false);
		expect(runCommandSpy).not.toHaveBeenCalled();
		expect(existsSync(transitiveDir)).toBe(true);

		// Removing the unlisted top-level npm package succeeds cleanly.
		await expect(packageManager.removeAndPersist("npm:@old/leftover-npm")).resolves.toBe(true);
		expect(runCommandSpy).toHaveBeenCalledTimes(1);
		expect(existsSync(leftoverDir)).toBe(false);
		expect(existsSync(keptDir)).toBe(true);

		// Removing it again returns false.
		await expect(packageManager.removeAndPersist("npm:@old/leftover-npm")).resolves.toBe(false);
	});

	it("should not treat a parent directory of another git checkout as an unlisted git package", async () => {
		const nestedCheckout = createGitCheckout(join(agentDir, "git"), "gitlab.com/group/subgroup/repo");
		settingsManager.setPackages(["git:gitlab.com/group/subgroup/repo"]);

		await expect(packageManager.removeAndPersist("git:gitlab.com/group/subgroup")).resolves.toBe(false);
		expect(existsSync(nestedCheckout)).toBe(true);
	});
});

describe("Command and source failures", () => {
	it("preserves the headline when captured command output exceeds 12 KB without splitting contiguous output", async () => {
		const manager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
			commandOutput: "capture",
		});
		await expect(
			manager[packageMethod.runCommand](process.execPath, [
				"-e",
				'process.stderr.write("a".repeat(3990) + "STRADDLE_MARKER" + "b".repeat(6000)); process.exit(1);',
			]),
		).rejects.toThrow(/STRADDLE_MARKER/);
		await expect(
			manager[packageMethod.runCommand](process.execPath, [
				"-e",
				'process.stderr.write("HEADLINE_MARKER\\n" + "x".repeat(20000) + "\\nTAIL_MARKER\\n"); process.exit(1);',
			]),
		).rejects.toThrow(/HEADLINE_MARKER[\s\S]*\.\.\. \[truncated\] \.\.\.[\s\S]*TAIL_MARKER/);
	});

	it("should emit progress events on install attempt", async () => {
		const events: ProgressEvent[] = [];
		packageManager.setProgressCallback((event) => events.push(event));
		mockPackageMethod.runCommand(packageManager).mockRejectedValue(new Error("simulated npm install failure"));

		await expect(packageManager.install("npm:nonexistent-package@1.0.0")).rejects.toThrow(
			"simulated npm install failure",
		);

		expect(events.some((e) => e.type === "start" && e.action === "install")).toBe(true);
		expect(events.some((e) => e.type === "error")).toBe(true);
	});

	it("should recognize github URLs without git: prefix", async () => {
		const events: ProgressEvent[] = [];
		packageManager.setProgressCallback((event) => events.push(event));
		const runCommand = mockPackageMethod
			.runCommand(packageManager)
			.mockRejectedValue(new Error("simulated git clone failure"));
		const source = "https://github.com/nonexistent/repo";

		await expect(packageManager.install(source)).rejects.toThrow("simulated git clone failure");

		expect(runCommand).toHaveBeenCalledWith("git", ["clone", source, expect.any(String) as unknown]);
		expect(events.some((e) => e.type === "start" && e.action === "install")).toBe(true);
	});

	it("should suggest npm source prefixes for update lookups", async () => {
		settingsManager.setProjectPackages(["npm:example"]);

		await expect(packageManager.update("example")).rejects.toThrow(
			"No matching package found for example. Did you mean npm:example?",
		);
	});

	it("should suggest git source prefixes for update lookups", async () => {
		settingsManager.setProjectPackages(["git:github.com/example/repo"]);

		await expect(packageManager.update("github.com/example/repo")).rejects.toThrow(
			"No matching package found for github.com/example/repo. Did you mean git:github.com/example/repo?",
		);
	});

	it("should skip installing missing package sources when offline", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		settingsManager.setProjectPackages(["npm:missing-package", "git:github.com/example/missing-repo"]);

		const installParsedSourceSpy = mockPackageMethod.installParsedSource(packageManager);

		const result = await packageManager.resolve();
		const allResources = [...result.extensions, ...result.skills, ...result.prompts, ...result.themes];
		expect(allResources.some((r) => r.metadata.origin === "package")).toBe(false);
		expect(installParsedSourceSpy).not.toHaveBeenCalled();
	});

	it("should skip refreshing temporary git sources when offline", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const gitSource = "git:github.com/example/repo";
		const parsedGitSource = parsePackageSource(gitSource);
		if (parsedGitSource.type !== "git") {
			throw new Error("Expected a Git source");
		}
		const installedPath = packageManager[packageMethod.getGitInstallPath](parsedGitSource, "temporary");

		mkdirSync(join(installedPath, "extensions"), { recursive: true });
		writeFileSync(join(installedPath, "extensions", "index.ts"), "export default function() {};");

		const refreshTemporaryGitSourceSpy = mockPackageMethod.refreshTemporaryGitSource(packageManager);

		const result = await packageManager.resolveExtensionSources([gitSource], { temporary: true });
		expect(result.extensions.some((r) => pathEndsWith(r.path, "extensions/index.ts") && r.enabled)).toBe(true);
		expect(refreshTemporaryGitSourceSpy).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")(
		"stops ssh from prompting for a passphrase while checking git packages for updates",
		async () => {
			const parsed = parsePackageSource("git:github.com/example/repo");
			if (parsed.type !== "git") {
				throw new Error("Expected git source");
			}
			mkdirSync(packageManager[packageMethod.getGitInstallPath](parsed, "project"), { recursive: true });
			settingsManager.setProjectPackages(["git:github.com/example/repo"]);

			const binDir = join(tempDir, "bin");
			const envLog = join(tempDir, "ls-remote-env");
			mkdirSync(binDir, { recursive: true });
			writeFileSync(
				join(binDir, "git"),
				`#!/bin/sh\ncase "$1" in\n  ls-remote) echo "prompt=$GIT_TERMINAL_PROMPT ssh=$GIT_SSH_COMMAND" > "${envLog}"; printf '%s\\tHEAD\\n' ${"b".repeat(40)} ;;\n  rev-parse) [ "$2" = HEAD ] && echo ${"a".repeat(40)} || exit 128 ;;\nesac\n`,
			);
			chmodSync(join(binDir, "git"), 0o755);
			vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
			vi.stubEnv("GIT_SSH_COMMAND", undefined);

			const updates = await packageManager.checkForAvailableUpdates();

			expect(updates.map((update) => update.source)).toEqual(["git:github.com/example/repo"]);
			expect(readFileSync(envLog, "utf-8").trim()).toBe("prompt=0 ssh=ssh -o BatchMode=yes");
		},
	);

	it("should wait for close before resolving captured stdout", async () => {
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const stdio: [null, PassThrough, PassThrough, undefined, undefined] = [
			null,
			stdout,
			stderr,
			undefined,
			undefined,
		];
		const child = Object.assign(new ChildProcess(), { stdin: null, stdout, stderr, stdio });
		packageManager[packageMethod.spawnCaptureCommand] = () => child;

		let settled = false;
		const capturePromise = packageManager[packageMethod.runCommandCapture]("git", ["rev-parse", "HEAD"]).then(
			(value) => {
				settled = true;
				return value;
			},
		);

		child.emit("exit", 0, null);
		await Promise.resolve();
		expect(settled).toBe(false);

		child.stdout.write("abc123\n");
		child.stdout.end();
		child.emit("close", 0, null);

		await expect(capturePromise).resolves.toBe("abc123");
	});
});
