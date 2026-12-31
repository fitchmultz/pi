import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DefaultPackageManager, parsePackageSource } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import * as gitCheckout from "../src/utils/git-checkout.ts";
import { mockPackageMethod, packageMethod, pathEndsWith, usePackageManager } from "./package-manager.test-fixtures.ts";

let tempDir: string;
let agentDir: string;
let settingsManager: SettingsManager;
let packageManager: DefaultPackageManager;
usePackageManager((fixture) => {
	({ tempDir, agentDir, settingsManager, packageManager } = fixture);
});

describe("Git package installation and updates", () => {
	it("should install git package dependencies without auto-installing peers or auditing", async () => {
		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, args) => {
			if (command === "git" && args[0] === "clone") {
				assert.equal(existsSync(targetDir), false);
				writeFileSync(join(args[2], "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
			}
		});

		await packageManager.install(source);

		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--no-package-lock"],
			{
				cwd: runCommandSpy.mock.calls[0]?.[1][2],
			},
		);
	});

	it.each(["current", "missing", "out-of-sync"])(
		"keeps a Git checkout clean when the npm lockfile is %s",
		async (lockfile) => {
			const source = "git:github.com/user/repo";
			const repo = join(tempDir, "repo");
			mkdirSync(repo);
			const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
			const commit = (message: string) => {
				git(repo, "add", "--all");
				git(repo, "-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", "commit", "-qm", message);
			};
			git(repo, "init", "-q", "-b", "main");
			writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
			const manifest = { name: "repo", version: "1.0.0", dependencies: { dep: "file:./dep" } };
			writeFileSync(join(repo, "package.json"), JSON.stringify(manifest));
			mkdirSync(join(repo, "dep"));
			writeFileSync(join(repo, "dep", "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
			if (lockfile !== "missing") {
				const packages =
					lockfile === "current"
						? {
								"": manifest,
								dep: { version: "1.0.0" },
								"node_modules/dep": { resolved: "dep", link: true },
							}
						: { "": { name: "repo", version: "1.0.0" } };
				writeFileSync(
					join(repo, "package-lock.json"),
					JSON.stringify({ name: "repo", version: "1.0.0", lockfileVersion: 3, requires: true, packages }),
				);
			}
			commit("Initial package");

			packageManager = new DefaultPackageManager({
				cwd: tempDir,
				agentDir,
				settingsManager,
				commandOutput: "capture",
			});
			const run = packageManager[packageMethod.runCommand].bind(packageManager);
			const commands = mockPackageMethod
				.runCommand(packageManager)
				.mockImplementation((command, args, options) =>
					command === "git" && args[0] === "clone"
						? run(command, ["clone", repo, args[2]], options)
						: run(command, args, options),
				);
			await packageManager.installAndPersist(source);
			const checkout = packageManager.getInstalledPath(source, "user");
			if (checkout === undefined) {
				throw new Error("Expected installed checkout");
			}
			const expectClean = () => {
				expect(existsSync(join(checkout, "node_modules", "dep", "package.json"))).toBe(true);
				if (lockfile === "missing") {
					assert.equal(existsSync(join(checkout, "package-lock.json")), false);
				} else {
					assert.deepEqual(
						readFileSync(join(checkout, "package-lock.json")),
						readFileSync(join(repo, "package-lock.json")),
					);
				}
				expect(git(checkout, "status", "--porcelain")).toBe("");
				const npmArgs = commands.mock.calls.filter(([command]) => command === "npm").map(([, args]) => args);
				expect(npmArgs.map(([action]) => action)).toEqual(
					{ current: ["ci"], missing: ["install"], "out-of-sync": ["ci", "install"] }[lockfile],
				);
				expect(npmArgs.at(-1)?.includes("--no-package-lock")).toBe(lockfile !== "current");
			};
			expectClean();

			writeFileSync(join(repo, "README.md"), "Updated package\n");
			commit("Update package");
			commands.mockClear();
			await packageManager.update(source);
			expect(git(checkout, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
			expectClean();

			if (lockfile === "current") {
				writeFileSync(join(checkout, "package-lock.json"), "old Pi modified this lockfile");
				writeFileSync(join(checkout, "README.md"), "local edit\n");
				rmSync(join(checkout, "node_modules"), { recursive: true });
				commands.mockClear();
				await packageManager.update(source);
				assert.deepEqual(
					readFileSync(join(checkout, "package-lock.json")),
					readFileSync(join(repo, "package-lock.json")),
				);
				assert.equal(readFileSync(join(checkout, "README.md"), "utf8"), "local edit\n");
				assert.equal(existsSync(join(checkout, "node_modules", "dep", "package.json")), true);
			}
		},
	);

	it("propagates non-lockfile failures from locked git installs instead of bypassing the lockfile", async () => {
		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, argv) => {
			if (command === "git" && argv[0] === "clone") {
				assert.equal(existsSync(targetDir), false);
				writeFileSync(join(argv[2], "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
				writeFileSync(join(argv[2], "package-lock.json"), "{}");
				return;
			}
			if (command === "npm" && argv[0] === "ci") {
				throw new Error("npm ci failed with code 1:\nnpm error code E404\nnpm error 404 Not Found");
			}
		});

		await expect(packageManager.install(source)).rejects.toThrow("code E404");
		const npmCalls = runCommandSpy.mock.calls.filter(([command]) => command === "npm");
		expect(npmCalls).toHaveLength(1);
		expect(npmCalls[0]?.[1][0]).toBe("ci");
	});

	it("falls back on npm 11 shrinkwrap-worded lockfile mismatch errors without modifying the lockfile", async () => {
		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, argv) => {
			if (command === "git" && argv[0] === "clone") {
				assert.equal(existsSync(targetDir), false);
				writeFileSync(join(argv[2], "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
				writeFileSync(join(argv[2], "package-lock.json"), "{}");
				return;
			}
			if (command === "npm" && argv[0] === "ci") {
				throw new Error(
					"npm ci failed with code 1:\nnpm error code EUSAGE\nnpm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
				);
			}
		});

		await packageManager.install(source);
		const npmCalls = runCommandSpy.mock.calls.filter(([command]) => command === "npm");
		expect(npmCalls.map(([, args]) => args[0])).toEqual(["ci", "install"]);
		expect(npmCalls[1]?.[1]).toContain("--no-package-lock");
	});

	it.each(["clone", "install"])("removes the staging checkout when %s fails", async (failure) => {
		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		let stagingPath: string | undefined;
		mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, args) => {
			if (command === "git" && args[0] === "clone") {
				stagingPath = args[2];
				writeFileSync(join(stagingPath, "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
				if (failure === "clone") {
					throw new Error("clone failed");
				}
				return;
			}
			if (command === "npm" && args[0] === "install" && failure === "install") {
				throw new Error("install failed");
			}
			throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
		});

		await expect(packageManager.install(source)).rejects.toThrow(`${failure} failed`);
		assert.ok(stagingPath !== undefined, "expected git to create a staging checkout");
		expect(existsSync(stagingPath)).toBe(false);
		expect(existsSync(targetDir)).toBe(false);
	});

	const fetchConfig = ["-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false"];

	it("should reconcile an existing git checkout to a pinned ref during install on platforms without exchange", async () => {
		vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
		const source = "git:github.com/user/repo@v2";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
		mockPackageMethod.runCommandCapture(packageManager).mockImplementation(async (_command, args) => {
			if (args[0] === "rev-parse" && args[1] === "HEAD") {
				return "old-head";
			}
			if (args[0] === "rev-parse" && args[1] === "FETCH_HEAD^{commit}") {
				return "new-head";
			}
			throw new Error(`Unexpected runCommandCapture args: ${args.join(" ")}`);
		});
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.install(source);

		expect(runCommandSpy).toHaveBeenCalledWith("git", [...fetchConfig, "fetch", "origin", "v2"], {
			cwd: targetDir,
		});
		expect(runCommandSpy).toHaveBeenCalledWith("git", ["reset", "--hard", "FETCH_HEAD^{commit}"], {
			cwd: targetDir,
		});
		expect(runCommandSpy).toHaveBeenCalledWith("git", ["clean", "-fdx"], { cwd: targetDir });
		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--no-package-lock"],
			{
				cwd: targetDir,
			},
		);
	});

	it("should reconcile an existing git checkout to its update target when installing without a ref on platforms without exchange", async () => {
		vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		const fetchArgs = ["fetch", "--prune", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"];
		mkdirSync(targetDir, { recursive: true });
		mockPackageMethod.getLocalGitUpdateTarget(packageManager).mockResolvedValue({
			ref: "origin/HEAD",
			head: "new-head",
			fetchArgs,
		});
		mockPackageMethod.runCommandCapture(packageManager).mockImplementation(async (_command, args) => {
			if (args[0] === "rev-parse" && args[1] === "HEAD") {
				return "old-head";
			}
			if (args[0] === "rev-parse" && args[1] === "origin/HEAD^{commit}") {
				return "new-head";
			}
			throw new Error(`Unexpected runCommandCapture args: ${args.join(" ")}`);
		});
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.install(source);

		expect(runCommandSpy).toHaveBeenCalledWith("git", [...fetchConfig, ...fetchArgs], { cwd: targetDir });
		expect(runCommandSpy).toHaveBeenCalledWith("git", ["reset", "--hard", "origin/HEAD^{commit}"], {
			cwd: targetDir,
		});
		expect(runCommandSpy).toHaveBeenCalledWith("git", ["clean", "-fdx"], { cwd: targetDir });
	});

	it("should detect pnpm through a corepack wrapper without a separator", async () => {
		// Regression for #9863.
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["corepack", "pnpm"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, args) => {
			if (command === "git" && args[0] === "clone") {
				assert.equal(existsSync(targetDir), false);
				writeFileSync(join(args[2], "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
			}
		});

		await packageManager.install(source);

		expect(runCommandSpy).toHaveBeenCalledWith(
			"corepack",
			[
				"pnpm",
				"install",
				"--prod",
				"--config.auto-install-peers=false",
				"--config.strict-peer-dependencies=false",
				"--config.strict-dep-builds=false",
				"--no-lockfile",
			],
			{ cwd: runCommandSpy.mock.calls[0]?.[1][2] },
		);
	});

	it.each(["bun.lock", "bun.lockb"])("should fall back without saving if bun rejects %s", async (lockfile) => {
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["bun"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		const args = ["install", "--omit=dev", "--omit=peer"];
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (command, argv) => {
			if (command === "git" && argv[0] === "clone") {
				assert.equal(existsSync(targetDir), false);
				writeFileSync(join(argv[2], "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
				writeFileSync(join(argv[2], lockfile), "");
			}
			if (argv.includes("--frozen-lockfile")) {
				throw new Error("error: lockfile had changes, but lockfile is frozen");
			}
		});

		await packageManager.install(source);

		expect(runCommandSpy).toHaveBeenNthCalledWith(2, "bun", [...args, "--frozen-lockfile"], {
			cwd: runCommandSpy.mock.calls[0]?.[1][2],
			captureOutput: true,
		});
		expect(runCommandSpy).toHaveBeenNthCalledWith(3, "bun", [...args, "--no-save"], {
			cwd: runCommandSpy.mock.calls[0]?.[1][2],
		});
	});

	it("should update git package dependencies without auto-installing peers or auditing on platforms without exchange", async () => {
		vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
		const source = "git:github.com/user/repo";
		const targetDir = join(tempDir, ".pi", "git", "github.com", "user", "repo");
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
		settingsManager.setProjectPackages([source]);

		mockPackageMethod.runCommandCapture(packageManager).mockImplementation(async (_command, args) => {
			if (args[0] === "rev-parse" && args[1] === "--abbrev-ref" && args[2] === "@{upstream}") {
				return "origin/main";
			}
			if (args[0] === "rev-parse" && (args[1] === "@{upstream}" || args[1] === "@{upstream}^{commit}")) {
				return "remote-head";
			}
			if (args[0] === "rev-parse" && args[1] === "HEAD") {
				return "local-head";
			}
			throw new Error(`Unexpected runCommandCapture args: ${args.join(" ")}`);
		});
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.update(source);

		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--no-package-lock"],
			{
				cwd: targetDir,
			},
		);
	});

	it.each(["missing dependencies", "incomplete install"])(
		"should repair %s on platforms without exchange when the git checkout is already current",
		async (reason) => {
			vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
			const source = "git:github.com/user/repo";
			const targetDir = join(agentDir, "git", "github.com", "user", "repo");
			const fetchArgs = ["fetch", "--prune", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"];
			mkdirSync(targetDir, { recursive: true });
			writeFileSync(
				join(targetDir, "package.json"),
				JSON.stringify({ name: "repo", version: "1.0.0", dependencies: { dependency: "1.0.0" } }),
			);
			settingsManager.setPackages([source]);
			mockPackageMethod.getLocalGitUpdateTarget(packageManager).mockResolvedValue({
				ref: "@{upstream}",
				head: "current-head",
				fetchArgs,
			});
			mockPackageMethod
				.runCommandCapture(packageManager)
				.mockImplementation(async (_command, args) => (args[0] === "diff" ? "" : "current-head"));
			const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);
			const markerPath = join(agentDir, "git", "github.com", "user", ".repo.pi-update-incomplete");
			if (reason === "incomplete install") {
				mkdirSync(join(targetDir, "node_modules", "dependency"), { recursive: true });
				writeFileSync(markerPath, "");
			}

			await packageManager.update(source);

			expect(runCommandSpy).toHaveBeenCalledWith(
				"npm",
				["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--no-package-lock"],
				{
					cwd: targetDir,
				},
			);
			expect(runCommandSpy.mock.calls.filter(([command, args]) => command === "git" && args[0] === "clean")).toEqual(
				reason === "incomplete install" ? [["git", ["clean", "-fdx"], { cwd: targetDir }]] : [],
			);
			expect(existsSync(markerPath)).toBe(false);
		},
	);

	// https://github.com/earendil-works/pi/issues/11597
	it("should install git package dependencies when cleaning fails on platforms without exchange", async () => {
		vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
		const source = "git:github.com/user/repo";
		const targetDir = join(agentDir, "git", "github.com", "user", "repo");
		const fetchArgs = ["fetch", "--prune", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"];
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(
			join(targetDir, "package.json"),
			JSON.stringify({ name: "repo", version: "1.0.0", dependencies: { dependency: "1.0.0" } }),
		);
		settingsManager.setPackages([source]);
		mockPackageMethod.getLocalGitUpdateTarget(packageManager).mockResolvedValue({
			ref: "@{upstream}",
			head: "new-head",
			fetchArgs,
		});
		mockPackageMethod
			.runCommandCapture(packageManager)
			.mockImplementation(async (_command, args) => (args[1] === "HEAD" ? "old-head" : "new-head"));
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockImplementation(async (_command, args) => {
			if (args[0] === "clean") {
				throw new Error("simulated clean failure");
			}
		});

		await packageManager.update(source);

		expect(runCommandSpy).toHaveBeenCalledWith(
			"npm",
			["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--no-package-lock"],
			{
				cwd: targetDir,
			},
		);
	});

	it("should disable peer installation through wrapped pnpm when updating git dependencies on platforms without exchange", async () => {
		vi.spyOn(gitCheckout, "supportsGitExchange").mockReturnValue(false);
		settingsManager = SettingsManager.inMemory({
			npmCommand: ["mise", "exec", "node@20", "--", "pnpm"],
		});
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});

		const source = "git:github.com/user/repo";
		const targetDir = join(tempDir, ".pi", "git", "github.com", "user", "repo");
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, "package.json"), JSON.stringify({ name: "repo", version: "1.0.0" }));
		writeFileSync(join(targetDir, "pnpm-lock.yaml"), "");
		settingsManager.setProjectPackages([source]);

		mockPackageMethod.runCommandCapture(packageManager).mockImplementation(async (_command, args) => {
			if (args[0] === "rev-parse" && args[1] === "--abbrev-ref" && args[2] === "@{upstream}") {
				return "origin/main";
			}
			if (args[0] === "rev-parse" && (args[1] === "@{upstream}" || args[1] === "@{upstream}^{commit}")) {
				return "remote-head";
			}
			if (args[0] === "rev-parse" && args[1] === "HEAD") {
				return "local-head";
			}
			throw new Error(`Unexpected runCommandCapture args: ${args.join(" ")}`);
		});
		const runCommandSpy = mockPackageMethod.runCommand(packageManager).mockResolvedValue(undefined);

		await packageManager.update(source);

		expect(runCommandSpy).toHaveBeenCalledWith(
			"mise",
			[
				"exec",
				"node@20",
				"--",
				"pnpm",
				"install",
				"--prod",
				"--config.auto-install-peers=false",
				"--config.strict-peer-dependencies=false",
				"--config.strict-dep-builds=false",
				"--frozen-lockfile",
			],
			{ cwd: targetDir, captureOutput: true },
		);
	});

	// https://github.com/earendil-works/pi/issues/9982
	it("should load a new checkout when a pinned temporary git source changes ref", async () => {
		const oldSource = "git:github.com/example/repo@aaaaaaa";
		const newSource = "git:github.com/example/repo@bbbbbbb";
		const oldParsed = parsePackageSource(oldSource);
		const newParsed = parsePackageSource(newSource);
		if (oldParsed.type !== "git" || newParsed.type !== "git") {
			throw new Error("Expected git sources");
		}

		const oldPath = packageManager[packageMethod.getGitInstallPath](oldParsed, "temporary");
		mkdirSync(join(oldPath, "extensions"), { recursive: true });
		writeFileSync(join(oldPath, "extensions", "old.ts"), "export default function() {};");

		const installParsedSourceSpy = mockPackageMethod
			.installParsedSource(packageManager)
			.mockImplementation(async () => {
				const newPath = packageManager[packageMethod.getGitInstallPath](newParsed, "temporary");
				mkdirSync(join(newPath, "extensions"), { recursive: true });
				writeFileSync(join(newPath, "extensions", "new.ts"), "export default function() {};");
			});

		const result = await packageManager.resolveExtensionSources([newSource], { temporary: true });
		expect(installParsedSourceSpy).toHaveBeenCalledTimes(1);
		expect(result.extensions.some((r) => pathEndsWith(r.path, "extensions/new.ts") && r.enabled)).toBe(true);
		expect(result.extensions.some((r) => pathEndsWith(r.path, "extensions/old.ts"))).toBe(false);
	});

	// https://github.com/earendil-works/pi/issues/11375
	it("should refresh temporary git sources with a branch ref", async () => {
		const source = "git:github.com/example/repo@main";
		const parsed = parsePackageSource(source);
		if (parsed.type !== "git") {
			throw new Error("Expected git source");
		}
		const installedPath = packageManager[packageMethod.getGitInstallPath](parsed, "temporary");
		mkdirSync(join(installedPath, "extensions"), { recursive: true });
		writeFileSync(join(installedPath, "extensions", "index.ts"), "export default function() {};");

		const updateGitSpy = mockPackageMethod.updateGit(packageManager).mockResolvedValue(undefined);

		const result = await packageManager.resolveExtensionSources([source], { temporary: true });
		expect(updateGitSpy).toHaveBeenCalledTimes(1);
		expect(updateGitSpy.mock.calls[0][0]).toMatchObject({ ref: "main" });
		expect(result.extensions.some((r) => pathEndsWith(r.path, "extensions/index.ts") && r.enabled)).toBe(true);
	});

	it("should not refresh temporary git sources pinned to the checked-out commit", async () => {
		const source = "git:github.com/example/repo@abc1234";
		const parsed = parsePackageSource(source);
		if (parsed.type !== "git") {
			throw new Error("Expected git source");
		}
		mkdirSync(packageManager[packageMethod.getGitInstallPath](parsed, "temporary"), { recursive: true });

		mockPackageMethod
			.runCommandCapture(packageManager)
			.mockResolvedValue("ABC1234def5678901234567890123456789012345\n");
		const updateGitSpy = mockPackageMethod.updateGit(packageManager).mockResolvedValue(undefined);

		await packageManager.resolveExtensionSources([source], { temporary: true });
		expect(updateGitSpy).not.toHaveBeenCalled();
	});
});

describe("git install paths", () => {
	it("should reject paths outside git install roots", () => {
		const traversalSource = {
			type: "git" as const,
			repo: "git@evil.example:../../victim/repo",
			host: "evil.example",
			path: "../../victim/repo",
			pinned: false,
		};

		for (const scope of ["user", "project", "temporary"] as const) {
			expect(() => packageManager[packageMethod.getGitInstallPath](traversalSource, scope)).toThrow(
				"outside package install root",
			);
		}
	});
});
