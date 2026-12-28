import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as config from "../src/config.ts";
import { PACKAGE_NAME, VERSION } from "../src/config.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { handlePackageCommand } from "../src/package-manager-cli.ts";
import * as childProcess from "../src/utils/child-process.ts";
import { lockForkSelector } from "../src/utils/fork-release-store.ts";
import { runForkUpdate } from "../src/utils/fork-update.ts";

const platforms = ["darwin", "linux", "android"];

interface InstallerInvocation {
	script: string;
	args: string[];
	commit: string;
	env: NodeJS.ProcessEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireDefined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`Expected ${label}`);
	}
	return value;
}

function serverPort(server: Server): number {
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("Expected TCP server address");
	}
	return address.port;
}

function parseInstallerInvocation(line: string): InstallerInvocation {
	const parsed: unknown = JSON.parse(line);
	if (
		!isRecord(parsed) ||
		typeof parsed.script !== "string" ||
		!Array.isArray(parsed.args) ||
		!parsed.args.every((arg): arg is string => typeof arg === "string") ||
		typeof parsed.commit !== "string" ||
		!isRecord(parsed.env)
	) {
		throw new Error(`Invalid installer invocation line: ${line}`);
	}
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(parsed.env)) {
		if (typeof value === "string" || value === undefined) {
			env[key] = value;
		}
	}
	return { script: parsed.script, args: parsed.args, commit: parsed.commit, env };
}

function assertLsRemoteEnv(env: NodeJS.ProcessEnv | undefined, tempRoot: string, platform: string): void {
	const actual = requireDefined(env, "ls-remote env");
	const expected: Array<[string, string | undefined]> = [
		["HOME", join(tempRoot, "home")],
		["USERPROFILE", join(tempRoot, "home")],
		["TMPDIR", join(tempRoot, "home", "tmp")],
		["GIT_CONFIG_NOSYSTEM", "1"],
		["GIT_CONFIG_GLOBAL", "/dev/null"],
		["GIT_TERMINAL_PROMPT", "0"],
		["GIT_CEILING_DIRECTORIES", tempRoot],
		["ANTHROPIC_API_KEY", undefined],
		["PI_RESTART_SOCKET", undefined],
		["PI_PACKAGE_DIR", undefined],
		["NODE_OPTIONS", undefined],
		["NPM_CONFIG_GLOBALCONFIG", undefined],
		["PREFIX", platform === "android" ? process.env.PREFIX : undefined],
		["LD_PRELOAD", platform === "android" ? process.env.LD_PRELOAD : undefined],
	];
	for (const [key, value] of expected) {
		assert.equal(actual[key], value);
	}
}

describe.each(platforms)("fork update bootstrap on %s", (platform) => {
	const originalPlatform = process.platform;
	const originalArch = process.arch;
	let root: string;
	let selector: string;
	let bin: string;
	let oldPackage: string;
	let source: string;
	let gitCache: string;
	let expectedCommit: string;
	let temporarySource: string | undefined;
	let failInstall: boolean;
	let failPrune: boolean;
	let realNpm: boolean;
	let npmOutput: string;
	let lsRemote: number;
	let lsRemoteTempRoot: string | undefined;
	let fetched: number;
	let originalExitCode: typeof process.exitCode;
	let invocationsFile: string;
	const git = (args: string[]) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
	const expectNoWorktrees = () => {
		const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: gitCache, encoding: "utf8" });
		expect(list.trim()).toBe(`worktree ${realpathSync(gitCache)}\nbare`);
	};
	const readInvocations = (): InstallerInvocation[] =>
		readFileSync(invocationsFile, "utf8").trim().split("\n").map(parseInstallerInvocation);

	beforeEach(() => {
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		if (platform === "darwin") {
			Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
		}
		originalExitCode = process.exitCode;
		process.exitCode = undefined;
		root = mkdtempSync(join(tmpdir(), "pi-fork-bootstrap-test-"));
		const globalRoot = join(
			root,
			platform === "android"
				? "real-home/.local/share/npm-global/lib/node_modules"
				: "custom prefix/lib/node_modules",
		);
		selector = join(globalRoot, PACKAGE_NAME);
		oldPackage = join(root, "old-package");
		mkdirSync(dirname(selector), { recursive: true });
		mkdirSync(oldPackage);
		symlinkSync(oldPackage, selector);
		bin = join(root, platform === "android" ? "real-home/.local/bin/pi" : "custom prefix/bin/pi");
		mkdirSync(dirname(bin), { recursive: true });
		symlinkSync(join(selector, "dist/bundle/cli.js"), bin);
		vi.stubEnv("PI_PACKAGE_DIR", oldPackage);
		vi.stubEnv("HOME", join(root, "real-home"));
		vi.stubEnv("ANTHROPIC_API_KEY", "must-not-leak");
		vi.stubEnv("PI_RESTART_SOCKET", "must-not-leak");
		vi.stubEnv("NODE_OPTIONS", "");
		vi.stubEnv("NPM_CONFIG_GLOBALCONFIG", join(root, "ambient-npmrc"));
		const prefix = join(root, "termux prefix");
		vi.stubEnv("PREFIX", prefix);
		mkdirSync(join(prefix, "bin"), { recursive: true });
		symlinkSync(
			execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).trim(),
			join(prefix, "bin/bash"),
		);
		// An empty preload avoids loading a real Android library on the host.
		vi.stubEnv("LD_PRELOAD", "");
		vi.spyOn(console, "log").mockImplementation(() => {
			// Silence test stdout.
		});
		vi.spyOn(console, "error").mockImplementation(() => {
			// Silence test stderr.
		});
		vi.spyOn(console, "warn").mockImplementation(() => {
			// Silence test warnings.
		});
		temporarySource = undefined;
		failInstall = false;
		failPrune = false;
		realNpm = false;
		npmOutput = "";
		lsRemote = 0;
		lsRemoteTempRoot = undefined;
		fetched = 0;
		invocationsFile = join(root, "installer-invocations.jsonl");

		source = join(root, "remote");
		gitCache = join(root, "real-home/.cache/pi-fork/source.git");
		mkdirSync(join(source, "scripts"), { recursive: true });
		writeFileSync(join(source, "marker"), "pinned main");
		writeFileSync(
			join(source, "package.json"),
			JSON.stringify({ private: true, scripts: { "hydrate:model-data": "node hydrate.cjs" } }),
		);
		writeFileSync(join(source, "hydrate.cjs"), "require('node:fs').writeFileSync('hydrated', 'ready');");
		// Observe the bootstrap boundary. Installer validation, atomic activation and
		// retention safeguards are exercised by scripts/install-fork.test.mjs.
		writeFileSync(
			join(source, "scripts/install-fork.mjs"),
			`
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(), 'HEAD');
assert.equal(readFileSync('marker', 'utf8'), execFileSync('git', ['show', 'HEAD:marker'], { encoding: 'utf8' }));
assert.equal(readFileSync('hydrated', 'utf8'), 'ready');
assert.equal(readFileSync(process.env.npm_config_globalconfig, 'utf8'), '');
assert.equal(process.env.NPM_CONFIG_GLOBALCONFIG, undefined);
assert.equal(process.env.npm_config_globalconfig, process.env.HOME + '/npm-globalconfig');
assert.equal(existsSync(${JSON.stringify(`${selector}.lock`)}), false, 'installer must acquire its own mutation lock');
if (!args.includes('--prune')) assert.equal(args[args.indexOf('--ref') + 1], commit);
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({ script: process.argv[1], args, commit, env: process.env }) + '\\n');
`,
		);
		git(["init", "--quiet", "--initial-branch=main"]);
		git(["add", "."]);
		git([
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--quiet",
			"-m",
			"fixture",
		]);
		expectedCommit = git(["rev-parse", "HEAD"]);
		vi.spyOn(childProcess, "spawnProcessSync").mockImplementation((command, args, options) => {
			if (command === "git" && args[0] === "ls-remote") {
				lsRemote++;
				lsRemoteTempRoot = dirname(String(options.cwd));
				assert.deepEqual(args, ["ls-remote", "https://github.com/fitchmultz/pi.git", "refs/heads/main"]);
				assert.equal(
					existsSync(`${selector}.lock`),
					true,
					"the update must hold the shared lock during remote check",
				);
				assertLsRemoteEnv(options.env, lsRemoteTempRoot, platform);
				return spawnSync(command, ["ls-remote", source, "refs/heads/main"], options);
			}
			if (args.includes("root") && args.includes("-g")) {
				return spawnSync(process.execPath, ["-e", `console.log(${JSON.stringify(globalRoot)})`], options);
			}
			// Missing prerequisites have their own case; CI need not have tmux installed.
			if (command === "tmux") {
				return spawnSync(process.execPath, ["--version"], options);
			}
			return spawnSync(command, args, options);
		});
		vi.spyOn(childProcess, "spawnProcess").mockImplementation((command, args, options) => {
			if (options.cwd !== undefined) {
				temporarySource = String(options.cwd);
			}
			if (command === "git" && args[0] === "fetch") {
				fetched++;
				const remote = "https://github.com/fitchmultz/pi.git";
				assert.deepEqual(args, ["fetch", "--no-tags", "--depth=1", remote, "+refs/heads/main:refs/heads/main"]);
				assert.equal(
					existsSync(`${selector}.lock`),
					true,
					"the update must hold the shared lock until the installer hand-off",
				);
				const localArgs = args.map((arg) => (arg === remote ? source : arg));
				return spawn(command, localArgs, {
					...options,
					env: { ...options.env, GIT_TRACE_PACKET: join(root, "fetch.trace") },
				});
			}
			if (args[0]?.endsWith("npm-cli.js")) {
				if (args[1] === "ci") {
					assert.deepEqual(args.slice(1), [
						"ci",
						"--workspaces=false",
						"--omit=dev",
						"--ignore-scripts",
						"--no-audit",
						"--no-fund",
					]);
					assert.equal(existsSync(join(requireDefined(temporarySource, "temporarySource"), "hydrated")), false);
					if (realNpm) {
						const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
						for (const stream of [child.stdout, child.stderr]) {
							stream.on("data", (chunk: unknown) => {
								npmOutput += String(chunk);
							});
						}
						return child;
					}
					return spawn(process.execPath, ["-e", "process.exit(0)"], options);
				}
				assert.deepEqual(args.slice(1), ["run", "hydrate:model-data"]);
				// Advance remote main after fetch; use the fetched commit, not moving main.
				writeFileSync(join(source, "marker"), `newer main ${fetched}`);
				git([
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.com",
					"-c",
					"core.hooksPath=/dev/null",
					"commit",
					"-am",
					"advance",
					"--quiet",
				]);
				// #284: real npm must launch its configured shell, not bypass it with Node.
				return spawn(command, args, options);
			}
			if (failInstall && args[0]?.endsWith("install-fork.mjs")) {
				return spawn(process.execPath, ["-e", "process.exit(23)"], options);
			}
			if (failPrune && args.includes("--prune")) {
				return spawn(process.execPath, ["-e", "process.exit(42)"], options);
			}
			return spawn(command, args, options);
		});
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		process.exitCode = originalExitCode;
		rmSync(root, { recursive: true, force: true });
	});

	it.skipIf(platform !== originalPlatform).each([
		{ name: "default", args: [] },
		{ name: "--self", args: ["--self"] },
		{ name: "self", args: ["self"] },
		{ name: "pi", args: ["pi"] },
		{ name: "--all", args: ["--all"] },
	])("updates the installed fork through $name when upstream's version is unchanged", async ({ args }) => {
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: "0".repeat(40),
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
		});
		vi.stubEnv("PI_OFFLINE", "");
		const upstream = vi.fn<typeof fetch>(async () => Response.json({ packageName: PACKAGE_NAME, version: VERSION }));
		vi.stubGlobal("fetch", upstream);
		const updateExtensions = vi.spyOn(DefaultPackageManager.prototype, "update").mockResolvedValue();

		await handlePackageCommand(["update", ...args]);

		expect(process.exitCode).toBeUndefined();
		expect(lsRemote).toBe(1);
		expect(fetched).toBe(1);
		expect(readInvocations()[0].commit).toBe(expectedCommit);
		expect(upstream).not.toHaveBeenCalled();
		expect(updateExtensions).toHaveBeenCalledTimes(args.includes("--all") ? 1 : 0);
	});

	it.each([
		{ name: "--fork", args: ["--fork"] },
		{ name: "default", args: [] },
		{ name: "--all", args: ["--all"] },
	])("skips cloning and building on $name when installed commit and runtime match remote main", async ({ args }) => {
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: expectedCommit,
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
		});
		const updateExtensions = vi.spyOn(DefaultPackageManager.prototype, "update").mockResolvedValue();

		await handlePackageCommand(["update", ...args]);

		expect(process.exitCode).toBeUndefined();
		expect(lsRemote).toBe(1);
		expect(fetched).toBe(0);
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
		expect(existsSync(invocationsFile)).toBe(false);
		expect(existsSync(join(root, "real-home/.cache/pi-fork"))).toBe(false);
		expect(existsSync(requireDefined(lsRemoteTempRoot, "lsRemoteTempRoot"))).toBe(false);
		expect(existsSync(`${selector}.lock`)).toBe(false);
		expect(console.log).toHaveBeenCalledWith(
			expect.stringContaining(`fitchmultz/pi main is already up to date (${expectedCommit}`),
		);
		expect(updateExtensions).toHaveBeenCalledTimes(args.includes("--all") ? 1 : 0);
	});

	it.each([
		{ field: "node", getOverride: () => ({ node: "24.22.0" }) },
		{ field: "platform", getOverride: () => ({ platform: platform === "linux" ? "darwin" : "linux" }) },
		{ field: "arch", getOverride: () => ({ arch: process.arch === "arm64" ? "x64" : "arm64" }) },
	])("rebuilds on matching commit when installed $field differs from active runtime", async ({ getOverride }) => {
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: expectedCommit,
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
			...getOverride(),
		});

		await handlePackageCommand(["update", "--fork"]);

		expect(process.exitCode).toBeUndefined();
		expect(lsRemote).toBe(0);
		expect(fetched).toBe(1);
		expect(readInvocations()[0].commit).toBe(expectedCommit);
	});

	it.each([
		{ name: "--fork --force", args: ["--fork", "--force"] },
		{ name: "default --force", args: ["--force"] },
		{ name: "--all --force", args: ["--all", "--force"] },
	])("rebuilds on $name even when installed commit and runtime match remote main", async ({ args }) => {
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: expectedCommit,
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
		});
		const updateExtensions = vi.spyOn(DefaultPackageManager.prototype, "update").mockResolvedValue();

		await handlePackageCommand(["update", ...args]);

		expect(process.exitCode).toBeUndefined();
		expect(lsRemote).toBe(0);
		expect(fetched).toBe(1);
		expect(readInvocations()[0].commit).toBe(expectedCommit);
		expect(updateExtensions).toHaveBeenCalledTimes(args.includes("--all") ? 1 : 0);
	});

	it("fails cleanly without cloning when remote main resolution returns no commit", async () => {
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: expectedCommit,
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
		});
		const baseImpl = requireDefined(
			vi.mocked(childProcess.spawnProcessSync).getMockImplementation(),
			"spawnProcessSync mock",
		);
		vi.mocked(childProcess.spawnProcessSync).mockImplementation((command, args, options) => {
			if (command === "git" && args[0] === "ls-remote") {
				lsRemoteTempRoot = dirname(String(options.cwd));
				return spawnSync(process.execPath, ["-e", "process.exit(0)"], options);
			}
			return baseImpl(command, args, options);
		});

		await handlePackageCommand(["update", "--fork"]);

		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Could not resolve refs/heads/main commit"));
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
		expect(existsSync(requireDefined(lsRemoteTempRoot, "lsRemoteTempRoot"))).toBe(false);
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	it("fails cleanly without cloning when git ls-remote exits non-zero", async () => {
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: expectedCommit,
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
		});
		const baseImpl = requireDefined(
			vi.mocked(childProcess.spawnProcessSync).getMockImplementation(),
			"spawnProcessSync mock",
		);
		vi.mocked(childProcess.spawnProcessSync).mockImplementation((command, args, options) => {
			if (command === "git" && args[0] === "ls-remote") {
				lsRemoteTempRoot = dirname(String(options.cwd));
				return spawnSync(
					process.execPath,
					["-e", "process.stderr.write('fatal: network error\\n'); process.exit(128)"],
					options,
				);
			}
			return baseImpl(command, args, options);
		});

		await handlePackageCommand(["update", "--fork"]);

		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(
			expect.stringMatching(/git ls-remote .* failed:.*fatal: network error/),
		);
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
		expect(existsSync(invocationsFile)).toBe(false);
		expect(existsSync(requireDefined(lsRemoteTempRoot, "lsRemoteTempRoot"))).toBe(false);
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	it("ignores an enclosing repository git config when TMPDIR is inside a Git checkout", async () => {
		const enclosingRepo = join(root, "enclosing-repo");
		const badRemote = join(root, "bad-remote");
		const nestedTmp = join(enclosingRepo, "nested-tmp");
		mkdirSync(enclosingRepo);
		mkdirSync(badRemote);
		mkdirSync(nestedTmp);

		const gitIn = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		gitIn(badRemote, ["init", "--quiet", "--initial-branch=main"]);
		writeFileSync(join(badRemote, "marker"), "wrong remote");
		gitIn(badRemote, ["add", "."]);
		gitIn(badRemote, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--quiet",
			"-m",
			"bad-fixture",
		]);
		gitIn(enclosingRepo, ["init", "--quiet", "--initial-branch=main"]);
		// Without GIT_CEILING_DIRECTORIES, git ls-remote in source traverses up and rewrites source to badRemote.
		gitIn(enclosingRepo, ["config", `url.${badRemote}.insteadOf`, source]);

		vi.stubEnv("TMPDIR", nestedTmp);
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: expectedCommit,
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
		});

		await handlePackageCommand(["update", "--fork"]);

		expect(process.exitCode).toBeUndefined();
		expect(lsRemote).toBe(1);
		expect(fetched).toBe(0);
		expect(lsRemoteTempRoot?.startsWith(nestedTmp)).toBe(true);
		expect(existsSync(requireDefined(lsRemoteTempRoot, "lsRemoteTempRoot"))).toBe(false);
		expect(existsSync(`${selector}.lock`)).toBe(false);

		await handlePackageCommand(["update", "--fork", "--force"]);

		expect(process.exitCode).toBeUndefined();
		expect(fetched).toBe(1);
		expect(readInvocations()[0].commit).toBe(expectedCommit);
		expect(temporarySource?.startsWith(nestedTmp)).toBe(true);
		expect(existsSync(requireDefined(temporarySource, "temporarySource"))).toBe(false);
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	it("fails fast before cloning on an invalid receipt even with --force", async () => {
		const forkTmp = join(root, "fork-tmp");
		mkdirSync(forkTmp);
		vi.stubEnv("TMPDIR", forkTmp);
		vi.stubEnv("PI_SELF_UPDATE_COMMAND", "");
		const receiptError =
			"Invalid fork release receipt: /path/to/fork-release.json. Repair or delete it, then run pi update --fork.";
		const getForkReleaseSpy = vi.spyOn(config, "getForkRelease").mockImplementation(() => {
			throw new Error(receiptError);
		});

		for (const args of [[], ["--fork"], ["--fork", "--force"]]) {
			process.exitCode = undefined;
			vi.mocked(console.error).mockClear();

			await handlePackageCommand(["update", ...args]);

			expect(process.exitCode).toBe(1);
			expect(console.error).toHaveBeenCalledWith(expect.stringContaining(receiptError));
			expect(lsRemote).toBe(0);
			expect(fetched).toBe(0);
			expect(childProcess.spawnProcess).not.toHaveBeenCalled();
			expect(existsSync(invocationsFile)).toBe(false);
			expect(readdirSync(forkTmp)).toEqual([]);
			expect(existsSync(`${selector}.lock`)).toBe(false);
		}
		expect(getForkReleaseSpy).toHaveBeenCalledTimes(3);
	});

	it("builds without ls-remote when the active release has no receipt", async () => {
		const forkTmp = join(root, "fork-tmp");
		mkdirSync(forkTmp);
		vi.stubEnv("TMPDIR", forkTmp);
		const getForkReleaseSpy = vi.spyOn(config, "getForkRelease").mockReturnValue(undefined);

		await handlePackageCommand(["update", "--fork"]);

		expect(process.exitCode).toBeUndefined();
		expect(getForkReleaseSpy).toHaveBeenCalledTimes(1);
		expect(lsRemote).toBe(0);
		expect(fetched).toBe(1);
		expect(readInvocations()[0].commit).toBe(expectedCommit);
		expect(readdirSync(forkTmp)).toEqual([]);
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	const setupCustomSelfUpdateMocks = () => {
		vi.spyOn(config, "getForkRelease").mockReturnValue({
			commit: expectedCommit,
			catalogSha256: "catalog",
			archiveSha256: "archive",
			node: process.versions.node,
			npm: "11.19.1",
			platform,
			arch: process.arch,
			validated: true,
			ownerSelector: selector,
		});
		const customMarkerFile = join(root, "custom-updater.json");
		const customUpdaterScript = join(root, "custom-updater.cjs");
		writeFileSync(
			customUpdaterScript,
			`require("node:fs").writeFileSync(${JSON.stringify(customMarkerFile)}, JSON.stringify(process.argv.slice(2)));`,
		);
		vi.stubEnv("PI_OFFLINE", "");
		vi.stubEnv("PI_SELF_UPDATE_COMMAND", "custom-self-update upgrade {installSpec}");
		const upstream = vi.fn<typeof fetch>(async () => Response.json({ packageName: PACKAGE_NAME, version: VERSION }));
		vi.stubGlobal("fetch", upstream);
		const updateExtensions = vi.spyOn(DefaultPackageManager.prototype, "update").mockResolvedValue();
		const baseSync = requireDefined(
			vi.mocked(childProcess.spawnProcessSync).getMockImplementation(),
			"spawnProcessSync mock",
		);
		vi.mocked(childProcess.spawnProcessSync).mockImplementation((command, cmdArgs, options) => {
			if (command === config.APP_NAME && cmdArgs[0] === "--version") {
				return spawnSync(process.execPath, ["-e", `console.log(${JSON.stringify(VERSION)})`], options);
			}
			return baseSync(command, cmdArgs, options);
		});
		const baseSpawn = requireDefined(
			vi.mocked(childProcess.spawnProcess).getMockImplementation(),
			"spawnProcess mock",
		);
		vi.mocked(childProcess.spawnProcess).mockImplementation((command, cmdArgs, options) => {
			if (command === "custom-self-update") {
				return spawn(process.execPath, [customUpdaterScript, ...cmdArgs], options);
			}
			return baseSpawn(command, cmdArgs, options);
		});
		return { customMarkerFile, upstream, updateExtensions };
	};

	it("routes --fork --force to fork update when PI_SELF_UPDATE_COMMAND is set on a fork install", async () => {
		const { customMarkerFile, upstream, updateExtensions } = setupCustomSelfUpdateMocks();
		await handlePackageCommand(["update", "--fork", "--force"]);
		expect(process.exitCode).toBeUndefined();
		expect(fetched).toBe(1);
		expect(readInvocations()[0].commit).toBe(expectedCommit);
		expect(existsSync(customMarkerFile)).toBe(false);
		expect(upstream).not.toHaveBeenCalled();
		expect(updateExtensions).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "--force", args: ["--force"] },
		{ name: "--all --force", args: ["--all", "--force"] },
	])("routes $name to custom updater when PI_SELF_UPDATE_COMMAND is set on a fork install", async ({ args }) => {
		const { customMarkerFile, upstream, updateExtensions } = setupCustomSelfUpdateMocks();
		await handlePackageCommand(["update", ...args]);
		expect(process.exitCode).toBeUndefined();
		expect(lsRemote).toBe(0);
		expect(fetched).toBe(0);
		expect(existsSync(invocationsFile)).toBe(false);
		expect(upstream).toHaveBeenCalledOnce();
		expect(JSON.parse(readFileSync(customMarkerFile, "utf8"))).toEqual(["upgrade", `${PACKAGE_NAME}@${VERSION}`]);
		expect(updateExtensions).toHaveBeenCalledTimes(args.includes("--all") ? 1 : 0);
	});

	it.each(["22.23.4", "24.22.2", "25.9.0", "26.13.0"])(
		"rejects unpatched Node %s before downloading or changing selection",
		async (version) => {
			const originalNode = process.versions.node;
			try {
				Object.defineProperty(process.versions, "node", { value: version, configurable: true });
				await expect(runForkUpdate()).rejects.toThrow(/requires patched Node.js/);
				expect(childProcess.spawnProcessSync).not.toHaveBeenCalled();
				expect(childProcess.spawnProcess).not.toHaveBeenCalled();
				expect(readlinkSync(selector)).toBe(oldPackage);
			} finally {
				Object.defineProperty(process.versions, "node", { value: originalNode, configurable: true });
			}
		},
	);

	it("routes --fork without settings writes, pins fetched main, isolates the build, prunes and cleans up", async () => {
		expect(await handlePackageCommand(["update", "--fork"])).toBe(true);
		expect(process.exitCode).toBeUndefined();
		const [observed, prune, ...extra] = readInvocations();
		const location = ["--selector", selector, "--releases", join(root, "real-home/.local/share/pi-fork/releases")];
		const cacheDir = join(root, "real-home/.cache/pi-fork");
		expect(observed.commit).toBe(expectedCommit);
		expect(observed.args).toEqual([
			"--ref",
			expectedCommit,
			...location,
			"--cache-dir",
			cacheDir,
			"--accept-model-removals",
		]);
		expect(prune).toEqual({ ...observed, args: ["--prune", "--keep", "5", ...location] });
		expect(extra).toEqual([]);
		expect(readdirSync(join(cacheDir, "npm-logs"))).toEqual([]);
		expect(observed.env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(observed.env.PI_RESTART_SOCKET).toBeUndefined();
		expect(observed.env.PI_PACKAGE_DIR).toBeUndefined();
		expect(observed.env.HOME).not.toBe(process.env.HOME);
		expect(observed.env.TMPDIR).toBe(join(requireDefined(observed.env.HOME, "observed.env.HOME"), "tmp"));
		expect(observed.env.PREFIX).toBe(platform === "android" ? process.env.PREFIX : undefined);
		expect(observed.env.LD_PRELOAD ?? "").toBe(platform === "android" ? process.env.LD_PRELOAD : "");
		expect(observed.env.npm_config_script_shell).toBe(
			platform === "android" ? join(requireDefined(process.env.PREFIX, "PREFIX"), "bin/bash") : undefined,
		);
		expect(fetched).toBe(1);
		expect(readFileSync(join(root, "real-home/.local/share/pi-fork/releases/.owner-selector"), "utf8")).toBe(
			`${join(realpathSync(dirname(selector)), basename(selector))}\n`,
		);
		expect(existsSync(requireDefined(temporarySource, "temporarySource"))).toBe(false);
		expect(existsSync(`${selector}.lock`)).toBe(false);
		expect(existsSync(join(requireDefined(process.env.HOME, "HOME"), ".pi"))).toBe(false);
		expect(console.warn).not.toHaveBeenCalled();
	});

	it.skipIf(platform !== originalPlatform).each(["shared", "symlink", "other owner"])(
		"rejects an unsafe Git cache before Git can read its config (%s)",
		async (kind) => {
			mkdirSync(dirname(gitCache), { recursive: true });
			const directory = kind === "symlink" ? join(root, "target") : gitCache;
			mkdirSync(directory, { mode: 0o700 });
			if (kind === "symlink") {
				symlinkSync(directory, gitCache);
			}
			if (kind === "shared") {
				chmodSync(directory, 0o770);
			}
			if (kind === "other owner") {
				vi.spyOn(process, "getuid").mockReturnValue(statSync(directory).uid + 1);
			}

			await expect(runForkUpdate({ force: true })).rejects.toThrow(`Remove only ${gitCache}`);
			expect(childProcess.spawnProcess).not.toHaveBeenCalled();
			expect(readdirSync(gitCache)).toEqual([]);
			expect(statSync(directory).mode & 0o777).toBe(kind === "shared" ? 0o770 : 0o700);
			expect(existsSync(`${selector}.lock`)).toBe(false);
		},
	);

	it("offers the previous commit on the next fetch and builds each main in a fresh worktree", async () => {
		await runForkUpdate({ force: true });
		expectNoWorktrees();
		const nextCommit = git(["rev-parse", "HEAD"]);
		await runForkUpdate({ force: true });

		expect(readFileSync(join(root, "fetch.trace"), "utf8")).toContain(`have ${expectedCommit}`);
		const [first, , second] = readInvocations();
		expect([first.commit, second.commit]).toEqual([expectedCommit, nextCommit]);
		expect(first.script).not.toBe(second.script);
		expect(existsSync(first.script)).toBe(false);
		expect(existsSync(second.script)).toBe(false);
		expectNoWorktrees();
	});

	it.skipIf(platform !== originalPlatform).each([false, true])(
		"warns on Git cleanup failure without changing the update result (installer failed: %s)",
		async (failed) => {
			failInstall = failed;
			const base = requireDefined(
				vi.mocked(childProcess.spawnProcessSync).getMockImplementation(),
				"spawnProcessSync mock",
			);
			vi.mocked(childProcess.spawnProcessSync).mockImplementation((command, args, options) => {
				if (command === "git" && args[0] === "worktree" && args[1] === "prune") {
					return spawnSync(command, [...args, "--invalid-option"], options);
				}
				return base(command, args, options);
			});

			await handlePackageCommand(["update", "--fork"]);

			expect(process.exitCode).toBe(failed ? 1 : undefined);
			expect(
				vi.mocked(console.error).mock.calls.some((call) => String(call[0]).includes("exited with code 23")),
			).toBe(failed);
			expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("git worktree prune failed"));
			expect(existsSync(requireDefined(temporarySource, "temporarySource"))).toBe(false);
			expect(existsSync(`${selector}.lock`)).toBe(false);
		},
	);

	it("reports installer failure without success or pruning, leaves the selector and cleans up", async () => {
		failInstall = true;
		await handlePackageCommand(["update", "--fork"]);
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("exited with code 23"));
		expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Fork commit"));
		expect(existsSync(invocationsFile)).toBe(false);
		expect(readlinkSync(selector)).toBe(oldPackage);
		expect(existsSync(requireDefined(temporarySource, "temporarySource"))).toBe(false);
		expectNoWorktrees();
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	// #285: a failed npm ci must leave npm's printed debug log readable, even while another
	// process using the shared cache runs more than npm's default ten logged commands, and a
	// retry must reuse the locked package it already downloaded.
	it.runIf(platform === process.platform)(
		"keeps npm's failure log private and reuses cached locked packages across failed updates",
		async () => {
			const cacheDir = join(root, "real-home/.cache/pi-fork");
			const packageRoot = join(root, "registry");
			mkdirSync(join(packageRoot, "package"), { recursive: true });
			writeFileSync(
				join(packageRoot, "package/package.json"),
				JSON.stringify({ name: "available", version: "1.0.0" }),
			);
			execFileSync("tar", ["-czf", join(packageRoot, "available.tgz"), "-C", packageRoot, "package"]);
			const archive = readFileSync(join(packageRoot, "available.tgz"));
			const requests: string[] = [];
			const missingReleased = Promise.withResolvers<undefined>();
			const firstMissingRequest = Promise.withResolvers<undefined>();
			const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
				requests.push(request.url ?? "");
				if (request.url === "/available.tgz") {
					response.end(archive);
					return;
				}
				if (requests.filter((url) => url === "/missing.tgz").length === 1) {
					firstMissingRequest.resolve(undefined);
					await missingReleased.promise;
				}
				response.writeHead(404);
				response.end();
			};
			const server = createServer((request, response) => {
				void handleRequest(request, response).catch((error: unknown) => {
					response.writeHead(500);
					response.end(error instanceof Error ? error.message : String(error));
				});
			});
			await new Promise<void>((resolve) => {
				server.listen(0, "127.0.0.1", resolve);
			});
			let update: Promise<boolean> | undefined;
			try {
				const registry = `http://127.0.0.1:${serverPort(server)}`;
				const integrity = (data: string | Buffer) => `sha512-${createHash("sha512").update(data).digest("base64")}`;
				const dependencies = { available: "1.0.0", missing: "1.0.0" };
				writeFileSync(
					join(source, "package.json"),
					JSON.stringify({ name: "fixture", version: "1.0.0", dependencies }),
				);
				// The fixture uses local tarball URLs, which npm 12 blocks by default.
				writeFileSync(join(source, ".npmrc"), "allow-remote=all\n");
				writeFileSync(
					join(source, "package-lock.json"),
					JSON.stringify({
						name: "fixture",
						version: "1.0.0",
						lockfileVersion: 3,
						requires: true,
						packages: {
							"": { name: "fixture", version: "1.0.0", dependencies },
							"node_modules/available": {
								version: "1.0.0",
								resolved: `${registry}/available.tgz`,
								integrity: integrity(archive),
							},
							"node_modules/missing": {
								version: "1.0.0",
								resolved: `${registry}/missing.tgz`,
								integrity: integrity("unavailable"),
							},
						},
					}),
				);
				git(["add", ".npmrc", "package.json", "package-lock.json"]);
				git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "locked"]);
				const ambientCaches = [join(root, "ambient-npm-cache"), join(root, "ambient-userconfig-cache")];
				writeFileSync(join(root, "ambient-userconfig"), `cache=${ambientCaches[1]}\n`);
				vi.stubEnv("NPM_CONFIG_CACHE", ambientCaches[0]);
				vi.stubEnv("NPM_CONFIG_USERCONFIG", join(root, "ambient-userconfig"));
				realNpm = true;

				const npm = join(dirname(realpathSync(process.execPath)), "../lib/node_modules/npm/bin/npm-cli.js");
				for (const file of ["other-userconfig", "other-globalconfig"]) {
					writeFileSync(join(root, file), "");
				}
				const otherNpmUser = {
					PATH: process.env.PATH,
					HOME: root,
					npm_config_cache: join(cacheDir, "npm-cache"),
					npm_config_userconfig: join(root, "other-userconfig"),
					npm_config_globalconfig: join(root, "other-globalconfig"),
					npm_config_update_notifier: "false",
				};
				const failedLogs: string[] = [];
				for (const attempt of [1, 2]) {
					npmOutput = "";
					process.exitCode = undefined;
					update = handlePackageCommand(["update", "--fork"]);
					if (attempt === 1) {
						await firstMissingRequest.promise;
						for (let i = 0; i < 12; i++) {
							await promisify(execFile)(process.execPath, [npm, "config", "get", "cache"], {
								cwd: root,
								env: otherNpmUser,
							});
						}
						missingReleased.resolve(undefined);
					}
					await update;
					expect(process.exitCode).toBe(1);
					expectNoWorktrees();
					failedLogs.push(
						/A complete log of this run can be found in:\s*(?:npm ERR!\s*)?(\S+)/i.exec(npmOutput)?.[1] ??
							"not printed",
					);
				}
				const mode = (path: string) => (existsSync(path) ? statSync(path).mode & 0o777 : "missing");
				expect({
					logs: failedLogs.map((log) => ({ kept: existsSync(log), directoryMode: mode(dirname(log)) })),
					cacheDirMode: mode(cacheDir),
					downloads: requests.filter((url) => url === "/available.tgz").length,
					missingRequests: requests.filter((url) => url === "/missing.tgz").length,
					ambientCaches: ambientCaches.filter((path) => existsSync(path)),
					selector: readlinkSync(selector),
					temporaryRemoved: !existsSync(requireDefined(temporarySource, "temporarySource")),
				}).toEqual({
					logs: [
						{ kept: true, directoryMode: 0o700 },
						{ kept: true, directoryMode: 0o700 },
					],
					cacheDirMode: 0o700,
					downloads: 1,
					missingRequests: 2,
					ambientCaches: [],
					selector: oldPackage,
					temporaryRemoved: true,
				});
				expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/npm-cli\.js ci .*exited with code 1/));
			} finally {
				missingReleased.resolve(undefined);
				await update;
				server.closeAllConnections();
				await new Promise<void>((resolve) => {
					server.close(() => {
						resolve();
					});
				});
			}
		},
		60_000,
	);

	it("keeps a successful update when pruning fails, warns and cleans up", async () => {
		failPrune = true;
		await handlePackageCommand(["update", "--fork"]);
		expect(process.exitCode).toBeUndefined();
		expect(console.error).not.toHaveBeenCalled();
		expect(readInvocations().map(({ args }) => args[0])).toEqual(["--ref"]);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`Fork commit ${expectedCommit} is active`));
		expect(console.warn).toHaveBeenCalledWith(
			expect.stringMatching(
				/update succeeded.*cleanup.*exited with code 42.*retry cleanup with: node scripts\/install-fork\.mjs --prune --keep 5 --selector /,
			),
		);
		expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`--selector '${selector}'`));
		expect(existsSync(requireDefined(temporarySource, "temporarySource"))).toBe(false);
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	it("revalidates selection after acquiring the shared mutation lock", async () => {
		const acquire = lockfile.lock.bind(lockfile);
		vi.spyOn(lockfile, "lock").mockImplementation(async (path, options) => {
			const release = await acquire(path, options);
			rmSync(selector);
			symlinkSync(root, selector);
			return release;
		});
		await expect(runForkUpdate()).rejects.toThrow("does not select this running Pi installation");
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	it("waits for the installer to release the selector before fetching or claiming the store", async () => {
		const release = await lockForkSelector(selector);
		const holdAndCheck = async () => {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 100);
			});
			try {
				expect(childProcess.spawnProcess).not.toHaveBeenCalled();
				expect(readlinkSync(selector)).toBe(oldPackage);
				expect(existsSync(join(root, "real-home/.local/share/pi-fork/releases/.owner-selector"))).toBe(false);
			} finally {
				await release();
			}
		};
		const [update, held] = await Promise.allSettled([runForkUpdate(), holdAndCheck()]);
		if (held.status === "rejected") {
			throw held.reason instanceof Error ? held.reason : new Error(String(held.reason));
		}
		if (update.status === "rejected") {
			throw update.reason instanceof Error ? update.reason : new Error(String(update.reason));
		}
		expect(childProcess.spawnProcess).toHaveBeenCalled();
	});

	it("refuses a store owned by another selector before fetching or changing the installation", async () => {
		const releases = join(root, "real-home/.local/share/pi-fork/releases");
		mkdirSync(releases, { recursive: true });
		const owner = join(root, "other-selector");
		writeFileSync(join(releases, ".owner-selector"), `${owner}\n`);
		await expect(runForkUpdate()).rejects.toThrow(/owned by selector .*Use a separate release store/);
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
		expect(readlinkSync(selector)).toBe(oldPackage);
		expect(readFileSync(join(releases, ".owner-selector"), "utf8")).toBe(`${owner}\n`);
		expect(existsSync(`${selector}.lock`)).toBe(false);
	});

	it.each([
		["--self"],
		["--all"],
		["--extensions"],
		["--models"],
		["pi"],
		["self"],
		["npm:example"],
		["--extension", "npm:example"],
	])("rejects --fork combined with %s before running commands", async (...target) => {
		await handlePackageCommand(["update", "--fork", ...target]);
		expect(process.exitCode).toBe(1);
		expect(childProcess.spawnProcessSync).not.toHaveBeenCalled();
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
	});

	it("documents the limited support in help without downloads", async () => {
		await handlePackageCommand(["update", "--fork", "--help"]);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("ordinary npm directories"));
		expect(console.log).toHaveBeenCalledWith(
			expect.stringContaining("Apple Silicon macOS and Linux/Termux on arm64 or x64"),
		);
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
	});

	it.each(["directory", "other-runtime", "bin-bypass", "backup-file"])(
		"refuses unsafe %s layout before fetch",
		async (layout) => {
			if (layout === "directory") {
				rmSync(selector);
				mkdirSync(selector);
			} else if (layout === "other-runtime") {
				vi.stubEnv("PI_PACKAGE_DIR", root);
			} else if (layout === "bin-bypass") {
				rmSync(bin);
				symlinkSync(join(oldPackage, "dist/bundle/cli.js"), bin);
			} else {
				writeFileSync(`${selector}.previous`, "unrelated");
			}
			await expect(runForkUpdate()).rejects.toThrow(/Cannot safely update.*Initial setup:/);
			expect(childProcess.spawnProcess).not.toHaveBeenCalled();
			expect(existsSync(invocationsFile)).toBe(false);
		},
	);

	it.skipIf(platform !== "android")(
		"rejects missing native Bash before downloading or changing selection",
		async () => {
			rmSync(join(requireDefined(process.env.PREFIX, "PREFIX"), "bin/bash"));
			await expect(runForkUpdate()).rejects.toThrow(/Termux requires executable Bash at .*pkg install bash/);
			expect(childProcess.spawnProcess).not.toHaveBeenCalled();
			expect(readlinkSync(selector)).toBe(oldPackage);
			expect(existsSync(`${selector}.lock`)).toBe(false);
		},
	);

	it("fails missing prerequisites before downloads", async () => {
		vi.mocked(childProcess.spawnProcessSync).mockImplementation((command, _args, options) => {
			if (command === "git") {
				return spawnSync("/no-such-pi-test-git", [], options);
			}
			return spawnSync(
				process.execPath,
				["-e", `console.log(${JSON.stringify(dirname(dirname(selector)))})`],
				options,
			);
		});
		await expect(runForkUpdate()).rejects.toThrow(/git --version failed:.*ENOENT/);
		expect(childProcess.spawnProcess).not.toHaveBeenCalled();
	});
});

it.each([
	["win32", "arm64"],
	["darwin", "x64"],
] as const)("rejects %s/%s before invoking any subprocess", async (platform, arch) => {
	const originalPlatform = process.platform;
	const originalArch = process.arch;
	const spy = vi.spyOn(childProcess, "spawnProcessSync");
	try {
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		Object.defineProperty(process, "arch", { value: arch, configurable: true });
		await expect(runForkUpdate()).rejects.toThrow(/pi update --fork supports/);
		expect(spy).not.toHaveBeenCalled();
	} finally {
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
		spy.mockRestore();
	}
});
