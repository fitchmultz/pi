import {
	accessSync,
	constants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { satisfies } from "semver";
import { getForkRelease, getPackageDir, isBunRuntime, PACKAGE_NAME } from "../config.ts";
import { fileErrorCode } from "./atomic-file.ts";
import { spawnProcess, spawnProcessSync, waitForChildProcess } from "./child-process.ts";
import { forkNpmEnvironment, removeForkNpmLogs } from "./fork-npm-cache.ts";
import { claimForkReleaseStore, lockForkSelector } from "./fork-release-store.ts";
import { getTermuxBash } from "./termux.ts";

const FORK_REMOTE_URL = "https://github.com/fitchmultz/pi.git";
const FORK_MAIN_REF = "refs/heads/main";

export interface ForkUpdateOptions {
	force?: boolean;
}

function parseLsRemoteCommit(output: string, ref: string): string {
	for (const line of output.split(/\r?\n/)) {
		const [commit, remoteRef] = line.split("\t");
		if (remoteRef === ref && /^[0-9a-f]{40}$/.test(commit)) {
			return commit;
		}
	}
	throw new Error(`Could not resolve ${ref} commit from ${FORK_REMOTE_URL}`);
}

const capture = (command: string, args: string[], cwd?: string, env = process.env): string => {
	const result = spawnProcessSync(command, args, { cwd, env, encoding: "utf8", timeout: 30_000 });
	if (result.error || result.status !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
	}
	return result.stdout.trim();
};

function checkRuntime(): boolean {
	const { platform, arch } = process;
	const termux = platform === "android";
	const supported =
		platform === "darwin"
			? arch === "arm64"
			: (platform === "linux" || termux) && (arch === "arm64" || arch === "x64");
	if (!supported) {
		throw new Error("pi update --fork supports Apple Silicon macOS and Linux/Termux on arm64 or x64 only.");
	}
	if (isBunRuntime || !satisfies(process.versions.node, "^22.23.5 || ^24.22.3 || >=26.13.1")) {
		throw new Error(
			"pi update --fork requires patched Node.js 22.23.5+ (22.x), 24.22.3+ (24.x), or >=26.13.1 with npm installed alongside Node (not Bun). Update Node.js first, then retry.",
		);
	}
	return termux;
}

function updatePaths(termux: boolean) {
	const bash = termux ? getTermuxBash() : "bash";
	const node = realpathSync(process.execPath);
	const npm = join(dirname(node), "../lib/node_modules/npm/bin/npm-cli.js");
	try {
		accessSync(npm, constants.R_OK);
	} catch {
		throw new Error(`pi update --fork requires npm installed alongside Node: ${npm}`);
	}
	const globalRoot = termux
		? join(homedir(), ".local/share/npm-global/lib/node_modules")
		: capture(node, [npm, "root", "-g"]);
	if (!isAbsolute(globalRoot) || !globalRoot.endsWith("/lib/node_modules")) {
		throw new Error(`Unsupported npm global layout: ${globalRoot}`);
	}
	const selector = join(globalRoot, PACKAGE_NAME);
	const releases = join(homedir(), ".local/share/pi-fork/releases");
	const cacheDir = join(homedir(), ".cache/pi-fork");
	const bin = termux ? join(homedir(), ".local/bin/pi") : resolve(globalRoot, "../../bin/pi");
	const validateSelector = (): void => {
		try {
			if (!lstatSync(selector).isSymbolicLink()) {
				throw new Error(
					"the package must already be an immutable fork selector symlink; ordinary npm directories are not migrated",
				);
			}
			if (realpathSync(selector) !== realpathSync(getPackageDir())) {
				throw new Error("the package selector does not select this running Pi installation");
			}
			if (resolve(dirname(bin), readlinkSync(bin)) !== join(selector, "dist/bundle/cli.js")) {
				throw new Error(`${bin} must point through the package selector to dist/bundle/cli.js`);
			}
			accessSync(dirname(selector), constants.W_OK);
			try {
				if (!lstatSync(`${selector}.previous`).isSymbolicLink()) {
					throw new Error("the .previous backup is not a symlink");
				}
			} catch (error) {
				if (fileErrorCode(error) !== "ENOENT") {
					throw error;
				}
			}
		} catch (error) {
			throw new Error(
				`Cannot safely update ${selector}: ${error instanceof Error ? error.message : String(error)}. Initial setup: https://github.com/fitchmultz/pi/blob/main/packages/coding-agent/docs/quickstart.md#fork-installation (the installation was not changed).`,
				{ cause: error },
			);
		}
	};
	return { bash, node, npm, selector, releases, cacheDir, validateSelector };
}

function createBuildDirectory(temporary: string, node: string, termux: boolean) {
	const home = join(temporary, "home");
	const source = join(temporary, "source");
	mkdirSync(join(home, "tmp"), { recursive: true });
	mkdirSync(source);
	// Do not expose real settings, credentials, Git hooks/config, or npm lifecycle hooks to the build.
	const gitEnv: NodeJS.ProcessEnv = {
		PATH: `${dirname(node)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: join(home, "tmp"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CEILING_DIRECTORIES: temporary,
		...(termux ? { PREFIX: process.env.PREFIX, LD_PRELOAD: process.env.LD_PRELOAD } : {}),
	};
	return { home, source, gitEnv };
}

function currentRelease(source: string, gitEnv: NodeJS.ProcessEnv, force: boolean | undefined): boolean {
	const installed = getForkRelease();
	if (force === true) {
		return false;
	}
	const runtimeMatches =
		installed !== undefined &&
		installed.node === process.versions.node &&
		installed.platform === process.platform &&
		installed.arch === process.arch;
	if (runtimeMatches) {
		const remoteCommit = parseLsRemoteCommit(
			capture("git", ["ls-remote", FORK_REMOTE_URL, FORK_MAIN_REF], source, gitEnv),
			FORK_MAIN_REF,
		);
		if (remoteCommit === installed.commit) {
			console.log(
				`fitchmultz/pi main is already up to date (${installed.commit}, Node ${installed.node} ${installed.platform}/${installed.arch}). Pass --force to rebuild.`,
			);
			return true;
		}
	}
	return false;
}

async function fetchCommit(
	gitCache: string,
	env: NodeJS.ProcessEnv,
	run: (command: string, args: string[], cwd?: string) => Promise<void>,
) {
	// Git reuses local configuration and hooks when reinitializing an existing repository.
	const existing = lstatSync(gitCache, { throwIfNoEntry: false });
	if (!existing) {
		mkdirSync(gitCache, { mode: 0o700 });
	} else if (!existing.isDirectory() || existing.uid !== process.getuid?.() || (existing.mode & 0o077) !== 0) {
		throw new Error(
			`The Git cache must be a private directory you own, not a symlink. Remove only ${gitCache} and retry.`,
		);
	}
	await run("git", ["init", "--bare", "--quiet"], gitCache);
	await run(
		"git",
		["fetch", "--no-tags", "--depth=1", FORK_REMOTE_URL, `+${FORK_MAIN_REF}:${FORK_MAIN_REF}`],
		gitCache,
	);
	const commit = capture("git", ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], gitCache, env);
	if (!/^[0-9a-f]{40}$/.test(commit)) {
		throw new Error(`Invalid fork main commit: ${commit}`);
	}
	return commit;
}

/** Bootstrap a pinned fork checkout; the fork installer owns validation and atomic selection. */
export async function runForkUpdate(options: ForkUpdateOptions = {}): Promise<void> {
	const termux = checkRuntime();
	const { bash, node, npm, selector, releases, cacheDir, validateSelector } = updatePaths(termux);
	validateSelector();
	for (const [command, args] of [
		["git", ["--version"]],
		[bash, ["--version"]],
		["tar", ["--version"]],
		["gzip", ["--version"]],
		["tmux", ["-V"]],
	] as const) {
		capture(command, [...args]);
	}

	let releaseLock: (() => Promise<void>) | undefined = await lockForkSelector(selector);
	let temporary: string | undefined;
	let pruneWorktrees: (() => void) | undefined;
	try {
		validateSelector();
		claimForkReleaseStore(releases, selector);
		temporary = mkdtempSync(join(tmpdir(), "pi-fork-update-"));
		const { home, source, gitEnv } = createBuildDirectory(temporary, node, termux);
		if (currentRelease(source, gitEnv, options.force)) {
			return;
		}
		const npmEnvironment = forkNpmEnvironment(cacheDir);
		const npmGlobalConfig = join(home, "npm-globalconfig");
		writeFileSync(npmGlobalConfig, "");
		const env: NodeJS.ProcessEnv = {
			...gitEnv,
			XDG_CONFIG_HOME: join(home, "config"),
			XDG_CACHE_HOME: join(home, "cache"),
			XDG_DATA_HOME: join(home, "data"),
			PI_CODING_AGENT_DIR: join(home, "agent"),
			HUSKY: "0",
			...npmEnvironment,
			npm_config_userconfig: join(home, ".npmrc"),
			npm_config_globalconfig: npmGlobalConfig,
			...(termux ? { npm_config_script_shell: bash } : {}),
		};
		const run = async (command: string, args: string[], cwd = source): Promise<void> => {
			console.log(`$ ${[command, ...args].join(" ")}`);
			const code = await waitForChildProcess(spawnProcess(command, args, { cwd, env, stdio: "inherit" }));
			if (code !== 0) {
				throw new Error(`${command} ${args.join(" ")} exited with code ${code ?? "unknown"}`);
			}
		};
		// Keep a ref for Git to negotiate the next fetch, but never reuse a build directory.
		const gitCache = join(cacheDir, "source.git");
		const commit = await fetchCommit(gitCache, env, run);
		console.log(`Installing fitchmultz/pi main at ${commit}`);
		pruneWorktrees = () => {
			try {
				capture("git", ["worktree", "prune"], gitCache, gitEnv);
			} catch (error) {
				console.warn(`Warning: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		await run("git", ["worktree", "add", "--detach", source, commit], gitCache);
		// Only the installer needs dependencies here. It installs the full build toolchain in the archive.
		await run(node, [npm, "ci", "--workspaces=false", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
		await run(node, [npm, "run", "hydrate:model-data"]);
		removeForkNpmLogs(npmEnvironment.npm_config_logs_dir);
		// The installer revalidates and locks all release mutations itself. Hand off
		// ownership rather than allowing a child to bypass the shared selector lock.
		await releaseLock();
		releaseLock = undefined;
		const installer = join(source, "scripts/install-fork.mjs");
		const location = ["--selector", selector, "--releases", releases];
		await run(node, [
			installer,
			"--ref",
			commit,
			...location,
			"--cache-dir",
			cacheDir,
			// Upstream catalog changes (provider renames, model pruning) are routine.
			// Never block the update on them; the installer prints every removed ID.
			// ponytail: no updater-level consent gate by owner decision. Malformed or
			// empty catalogs still fail closed in the installer.
			"--accept-model-removals",
		]);
		console.log(`Fork commit ${commit} is active. Rollback selector (when available): ${selector}.previous`);
		try {
			await run(node, [installer, "--prune", "--keep", "5", ...location]);
		} catch (error) {
			console.warn(
				`Warning: the update succeeded, but old-release cleanup failed: ${error instanceof Error ? error.message : String(error)}. From the fork checkout, retry cleanup with: node scripts/install-fork.mjs --prune --keep 5 --selector '${selector.replaceAll("'", "'\\''")}'`,
			);
		}
		console.log(
			"Running sessions are unchanged. Fully relaunch pi, or use pi restart from a selector-following session and verify the loaded runtime.",
		);
	} finally {
		try {
			if (temporary !== undefined) {
				rmSync(temporary, { recursive: true, force: true });
			}
			pruneWorktrees?.();
		} finally {
			await releaseLock?.();
		}
	}
}
