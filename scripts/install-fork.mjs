#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
	renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { findPackageJSON } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateModelDataDirectory } from "../packages/ai/scripts/model-data.ts";
import { forkNpmEnvironment, removeForkNpmLogs } from "../packages/coding-agent/src/utils/fork-npm-cache.ts";
import { claimForkReleaseStore, lockForkSelector } from "../packages/coding-agent/src/utils/fork-release-store.ts";
import { getTermuxBash } from "../packages/coding-agent/src/utils/termux.ts";
import { codingAgentName, smokeTestCodingAgent } from "./coding-agent-smoke.mjs";
import { wireConsumer } from "./local-package-install.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";

const receiptFile = "fork-release.json";
const restartWorker = "dist/bundle/cli-worker.js";
const termuxCompilerModule = "github.com/microsoft/TypeScript/tsc";
const termuxCompilerBuildArgs = ["build", "-mod=readonly", "-buildvcs=false", "-trimpath", "-tags=noembed"];
const termuxCompilerTarget = "./cmd/tsc";

function run(command, args, options = {}) {
	console.log(`$ ${[command, ...args].join(" ")}`);
	const result = spawnSync(command, args, { encoding: "utf8", stdio: "inherit", ...options });
	if (result.status !== 0) {
		throw new Error(`Command failed: ${command} ${args.join(" ")}\n${result.stderr ?? ""}${result.error?.message ?? ""}`);
	}
	return result.stdout?.trim() ?? "";
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function resolveBuildTools() {
	// Resolve before HOME isolation. In particular, never invoke a mise/asdf shim there.
	const node = realpathSync(process.execPath);
	// Some managers replace even bin/npm with a shell wrapper. Use npm's JS entry.
	const npm = realpathSync(join(dirname(node), "../lib/node_modules/npm/bin/npm-cli.js"));
	const path = `${dirname(node)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
	const npmVersion = run(node, [npm, "--version"], { stdio: "pipe" });
	return { node, npm, path, npmVersion };
}

export function isolatedEnvironment(home, tools, cacheDir) {
	mkdirSync(join(home, "tmp"), { recursive: true });
	const npmGlobalConfig = join(home, "npm-globalconfig");
	writeFileSync(npmGlobalConfig, "");
	return {
		PATH: tools.path,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: join(home, "tmp"),
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_CACHE_HOME: join(home, "cache"),
		XDG_DATA_HOME: join(home, "data"),
		PI_CODING_AGENT_DIR: join(home, "agent"),
		PI_OFFLINE: "1",
		HUSKY: "0",
		JITI_FS_CACHE: "0",
		...forkNpmEnvironment(cacheDir),
		npm_config_userconfig: join(home, ".npmrc"),
		npm_config_globalconfig: npmGlobalConfig,
		...(process.platform === "android" ? {
			PREFIX: process.env.PREFIX,
			LD_PRELOAD: process.env.LD_PRELOAD,
			npm_config_script_shell: getTermuxBash(),
		} : {}),
	};
}

function ensurePrivateDirectory(path) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stats = lstatSync(path);
	if (!stats.isDirectory() || (stats.mode & 0o077) !== 0) {
		throw new Error(`Expected private directory ${path}; set its permissions to 700 or choose another --cache-dir.`);
	}
}

function readGoVersion(env, cwd) {
	const result = spawnSync("go", ["env", "GOVERSION"], { cwd, env, encoding: "utf8" });
	if (result.error || result.status !== 0) return undefined;
	const version = result.stdout?.trim();
	return version || undefined;
}

function termuxCompilerCacheSpec({ version, gitHead, goEnv }) {
	const specHash = createHash("sha256").update(JSON.stringify({
		version,
		gitHead,
		module: termuxCompilerModule,
		goos: goEnv.GOOS,
		goarch: goEnv.GOARCH,
		cgoEnabled: goEnv.CGO_ENABLED,
		buildArgs: termuxCompilerBuildArgs,
		target: termuxCompilerTarget,
	})).digest("hex").slice(0, 16);
	return `${gitHead.slice(0, 12)}-${specHash}-`;
}

function termuxCompilerCacheKey(specPrefix, goVersion) {
	if (!goVersion) return undefined;
	const goHash = createHash("sha256").update(goVersion).digest("hex").slice(0, 12);
	return `${specPrefix}${goHash}`;
}

function cachedCompilerBinary(compilerCacheRoot, entry) {
	const entryDir = join(compilerCacheRoot, entry);
	try {
		if (!lstatSync(entryDir).isDirectory()) return undefined;
		const candidate = join(entryDir, "tsc");
		return lstatSync(candidate).isFile() ? candidate : undefined;
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
		throw error;
	}
}

function findCachedTermuxCompiler(compilerCacheRoot, specPrefix, cacheKey) {
	if (cacheKey) return cachedCompilerBinary(compilerCacheRoot, cacheKey);
	// When Go is unavailable, reuse a cached compiler built for the same pinned source, target, and recipe.
	const pattern = new RegExp(`^${specPrefix}[a-f0-9]{12}$`);
	for (const entry of readdirSync(compilerCacheRoot).sort()) {
		if (!pattern.test(entry)) continue;
		const candidate = cachedCompilerBinary(compilerCacheRoot, entry);
		if (candidate) return candidate;
	}
	return undefined;
}

function replaceFileAtomically(sourcePath, destinationPath, mode) {
	const temporary = join(dirname(destinationPath), `.${basename(destinationPath)}.${randomUUID()}.tmp`);
	try {
		copyFileSync(sourcePath, temporary);
		chmodSync(temporary, mode);
		renameSync(temporary, destinationPath);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function saveCachedTermuxCompiler(compilerCacheRoot, cacheKey, binary) {
	const entryDir = join(compilerCacheRoot, cacheKey);
	try {
		ensurePrivateDirectory(entryDir);
		replaceFileAtomically(binary, join(entryDir, "tsc"), 0o755);
	} catch (error) {
		console.warn(`Could not save cached Termux compiler at ${entryDir}: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	let entries;
	try {
		entries = readdirSync(compilerCacheRoot);
	} catch (error) {
		console.warn(`Could not list Termux compiler cache at ${compilerCacheRoot}: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	for (const entry of entries) {
		if (entry === cacheKey) continue;
		const oldEntry = join(compilerCacheRoot, entry);
		try {
			rmSync(oldEntry, { recursive: true, force: true });
		} catch (error) {
			console.warn(`Could not remove old Termux compiler cache entry ${oldEntry}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

export function installBuildDependencies(source, tools, env, cacheDir) {
	run(tools.node, [tools.npm, "ci", "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund"], { cwd: source, env });
	// TypeScript ships an Android arm64 compiler, but no Android x64 package.
	if (process.platform === "android" && process.arch === "x64") prepareTermuxCompiler(source, tools, env, cacheDir);
}

export function prepareTermuxCompiler(source, tools, env, cacheDir) {
	const name = `@typescript/typescript-linux-${process.arch}`;
	const key = `node_modules/${name}`;
	const locked = JSON.parse(readFileSync(join(source, "package-lock.json"), "utf8")).packages[key];
	if (!locked?.version || !locked.integrity) throw new Error(`Missing locked compiler: ${name}`);
	const directory = join(source, "node_modules/.termux-compiler");
	mkdirSync(directory, { recursive: true });
	const optionalDependencies = { [name]: locked.version };
	writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true, optionalDependencies }));
	writeFileSync(join(directory, "package-lock.json"), JSON.stringify({
		lockfileVersion: 3, requires: true,
		packages: { "": { optionalDependencies }, [key]: locked },
	}));
	run(tools.node, [tools.npm, "ci", "--ignore-scripts", "--os=linux", "--include=optional", "--no-audit", "--no-fund"], {
		cwd: directory, env,
	});
	const binary = join(directory, key, "lib/tsc");
	const probe = spawnSync(binary, ["--version"], { env, encoding: "utf8" });
	let cacheTarget;
	if (probe.stderr?.startsWith("SIGSYS:") && probe.stderr.includes("fanotifyAvailable")) {
		const { gitHead } = JSON.parse(readFileSync(join(directory, key, "package.json"), "utf8"));
		if (!/^[a-f0-9]{40}$/.test(gitHead ?? "")) throw new Error("Missing pinned TypeScript source commit");
		const goEnv = {
			...env,
			GOOS: process.platform,
			GOARCH: process.arch === "x64" ? "amd64" : process.arch,
			CGO_ENABLED: process.platform === "android" && process.arch === "x64" ? "1" : "0",
			GOTOOLCHAIN: "local", GOWORK: "off", GOFLAGS: "-modcacherw",
			GOPATH: join(directory, "go"), GOCACHE: join(directory, "go-cache"),
		};
		const compilerCacheRoot = cacheDir ? join(resolve(cacheDir), "termux-compiler") : undefined;
		let cachedBinary;
		if (compilerCacheRoot) {
			ensurePrivateDirectory(compilerCacheRoot);
			const specPrefix = termuxCompilerCacheSpec({ version: locked.version, gitHead, goEnv });
			const cacheKey = termuxCompilerCacheKey(specPrefix, readGoVersion(goEnv, directory));
			cachedBinary = findCachedTermuxCompiler(compilerCacheRoot, specPrefix, cacheKey);
			if (!cachedBinary && cacheKey) cacheTarget = { compilerCacheRoot, cacheKey };
		}
		if (cachedBinary) {
			console.log("Android blocked the compiler's fanotify probe; reusing cached Termux compiler.");
			replaceFileAtomically(cachedBinary, binary, 0o755);
		} else {
			console.log("Android blocked the compiler's fanotify probe; rebuilding the pinned source (requires Go >=1.27).");
			const downloaded = JSON.parse(run("go", ["mod", "download", "-json", `${termuxCompilerModule}@${gitHead}`], {
				cwd: directory, env: goEnv, stdio: "pipe",
			}));
			if (downloaded.Origin?.Hash !== gitHead || !downloaded.Sum || !downloaded.Dir) {
				throw new Error("Downloaded TypeScript source does not match the pinned commit");
			}
			// The Android build skips fanotify in the compiler itself.
			const compiled = join(directory, "tsc");
			run("go", [...termuxCompilerBuildArgs, "-o", compiled, termuxCompilerTarget], {
				cwd: downloaded.Dir, env: goEnv,
			});
			renameSync(compiled, binary);
		}
	}
	const version = run(binary, ["--version"], { env, stdio: "pipe" });
	if (version !== `Version ${locked.version}`) throw new Error(`Unexpected compiler version: ${version}`);
	if (cacheTarget) saveCachedTermuxCompiler(cacheTarget.compilerCacheRoot, cacheTarget.cacheKey, binary);
	replaceSymlink(binary, join(source, "node_modules/.bin/tsc"));
}

function packageNameFromLockPath(lockPath) {
	const marker = "node_modules/";
	const index = lockPath.lastIndexOf(marker);
	if (index === -1) return undefined;
	const parts = lockPath.slice(index + marker.length).split("/");
	return parts[0]?.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}

// Install the upstream runtime lock, replacing only the locally built packages.
export function installFrozenConsumer(directory, artifactSet, lockDirectory, tools, env) {
	mkdirSync(directory, { recursive: true });
	copyFileSync(join(lockDirectory, "package.json"), join(directory, "package.json"));
	const manifest = wireConsumer({ artifactSet, consumerDirectory: directory, packageNames: [codingAgentName] });
	const artifacts = new Map(artifactSet.packages.map((pkg) => [pkg.name, pkg]));
	const lock = JSON.parse(readFileSync(join(lockDirectory, "package-lock.json"), "utf8"));
	lock.packages[""].dependencies = manifest.dependencies;
	for (const [path, entry] of Object.entries(lock.packages)) {
		const name = packageNameFromLockPath(path);
		const artifact = artifacts.get(name);
		if (!artifact) continue;
		entry.resolved = manifest.overrides[name];
		entry.integrity = artifact.integrity;
	}
	writeFileSync(join(directory, "package-lock.json"), `${JSON.stringify(lock, null, "\t")}\n`);
	run(tools.node, [tools.npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: directory, env });
}

export async function smokeTestFork(directory, source, tools, env) {
	const cli = join(packagePath(directory), "dist/bundle/cli.js");
	const check = async (args, options = {}) => {
		console.log(`$ ${[tools.node, ...args].join(" ")}`);
		const child = spawn(tools.node, args, { cwd: env.HOME, env, stdio: "inherit", ...options });
		const [code, signal] = await once(child, "close");
		if (code !== 0) throw new Error(`Command failed (${signal ?? code}): ${args.join(" ")}`);
	};
	// The background and restart tests create private homes and the SDK smoke uses
	// its own temporary entry and HOME. Only --help uses the installer home directly.
	const checks = [
		() => check([cli, "--help"]),
		() => check([join(source, "scripts/smoke-test-background-command-bundle.mjs"), cli]),
		() => check([join(source, "node_modules/vitest/vitest.mjs"), "run", "test/restart-tui.test.ts", "--maxWorkers=1"], {
			cwd: join(source, "packages/coding-agent"),
			env: { ...env, PI_TEST_CLI: cli },
		}),
		// Start the other children before running the synchronous SDK smoke.
		() => smokeTestCodingAgent(directory, tools.node),
	];
	if (process.platform === "android") {
		for (const runCheck of checks) await runCheck();
		return;
	}
	// Never remove a failed candidate or release its lock while another smoke still uses it.
	const results = await Promise.allSettled(checks.map(async (runCheck) => runCheck()));
	for (const result of results) if (result.status === "rejected") throw result.reason;
}

export function releaseIdentity(receipt) {
	return `${receipt.commit}-${receipt.catalogSha256.slice(0, 16)}-node${receipt.node}-${receipt.platform}-${receipt.arch}`;
}

function releasePath(releases, identity) {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(identity)) throw new Error("Expected a release identity, not a path");
	return join(resolve(releases), identity);
}

function packagePath(directory) {
	return join(directory, "node_modules", codingAgentName);
}

function readVerifiedRelease(directory) {
	const receipt = JSON.parse(readFileSync(join(directory, receiptFile), "utf8"));
	if (receipt.validated !== true || releaseIdentity(receipt) !== basename(directory)) {
		throw new Error(`Not a validated fork release: ${directory}`);
	}
	const pkg = packagePath(directory);
	const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
	if (manifest.name !== codingAgentName || !existsSync(join(pkg, restartWorker))) {
		throw new Error(`Missing installed coding-agent/restart worker: ${pkg}`);
	}
	return { receipt, directory, packageDir: pkg };
}

function selectorTarget(selector) {
	try {
		if (!lstatSync(selector).isSymbolicLink()) throw new Error(`Refusing to replace a non-symlink: ${selector}`);
		return resolve(dirname(selector), readlinkSync(selector));
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
}

function replaceSymlink(target, selector) {
	const temporary = `${selector}.${randomUUID()}.tmp`;
	try {
		symlinkSync(target, temporary);
		renameSync(temporary, selector);
	} finally {
		rmSync(temporary, { force: true });
	}
}

async function withMutationLock(releases, selector, action) {
	mkdirSync(dirname(selector), { recursive: true });
	const release = await lockForkSelector(selector);
	try {
		selectorTarget(selector);
		selectorTarget(`${selector}.previous`);
		const ownerSelector = claimForkReleaseStore(releases, selector);
		return await action(ownerSelector);
	} finally {
		await release();
	}
}

function readCatalogIds(packageDir, catalogSha256) {
	// Resolve the installed dependency without loading providers, credentials or remote catalogs.
	const manifest = findPackageJSON("@earendil-works/pi-ai/models", realpathSync(join(packageDir, "package.json")));
	if (!manifest) throw new Error(`Missing installed pi-ai catalog: ${packageDir}`);
	const data = join(dirname(manifest), "dist/providers/data");
	if (catalogSha256 && sha256(join(data, ".manifest.json")) !== catalogSha256) {
		throw new Error(`Installed catalog does not match its release receipt: ${packageDir}`);
	}
	const structure = Object.create(null);
	const ids = new Set();
	for (const file of readdirSync(data).filter((file) => file.endsWith(".json") && file !== ".manifest.json").sort()) {
		const provider = file.slice(0, -5);
		const groups = JSON.parse(readFileSync(join(data, file), "utf8"));
		if (!groups || typeof groups !== "object" || Array.isArray(groups)) throw new Error(`Invalid catalog: ${file}`);
		structure[provider] = Object.create(null);
		for (const [api, values] of Object.entries(groups)) {
			if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error(`Invalid catalog API group: ${file}/${api}`);
			for (const [key, model] of Object.entries(values)) {
				structure[provider][key] = api;
				ids.add(JSON.stringify([provider, model?.id]));
			}
		}
	}
	if (!Object.keys(structure).length) throw new Error(`Empty installed catalog: ${packageDir}`);
	validateModelDataDirectory(structure, data);
	return ids;
}

export function activateRelease(releases, identity, selector, options = {}) {
	return withMutationLock(releases, selector, () => activateLockedRelease(releases, identity, selector, options));
}

function activateLockedRelease(releases, identity, selector, { rollback = false, acceptModelRemovals = false } = {}) {
	const release = readVerifiedRelease(releasePath(releases, identity));
	const previous = selectorTarget(selector);
	if (previous === release.packageDir) return { ...release, previous, changed: false };
	if (!rollback) {
		const candidateIds = readCatalogIds(release.packageDir, release.receipt.catalogSha256);
		if (previous) {
			const selectedDirectory = resolve(previous, "../../..");
			const selectedReceipt = existsSync(join(selectedDirectory, receiptFile)) ? readVerifiedRelease(selectedDirectory).receipt : undefined;
			const selectedIds = readCatalogIds(previous, selectedReceipt?.catalogSha256);
			const lost = [...selectedIds].filter((id) => !candidateIds.has(id)).sort()
				.map((id) => JSON.parse(id).join("/"));
			if (lost.length) {
				const details = `Model IDs removed from the selected catalog (${lost.length}):\n${lost.map((id) => `  ${id}`).join("\n")}`;
				if (!acceptModelRemovals) {
					const command = ["node", "scripts/install-fork.mjs", "--activate", identity,
						"--accept-model-removals", "--releases", resolve(releases), "--selector", resolve(selector)]
						.map((arg) => `'${arg.replaceAll("'", "'\"'\"'")}'`).join(" ");
					throw new Error(`${details}\nRefusing activation; validated release remains staged: ${identity}\nReview the removals, then run from a fork checkout:\n  ${command}\nUse --rollback for explicit recovery.`);
				}
				console.warn(`Accepted intentional model removals (--accept-model-removals):\n${details}`);
			}
		}
	} else {
		console.warn("Explicit rollback: catalog downgrade check skipped.");
	}
	mkdirSync(dirname(selector), { recursive: true });
	// Record the rollback target before selecting: an interruption between the two renames then
	// leaves the old selection in place rather than a new selection with a stale .previous.
	if (previous) {
		selectorTarget(`${selector}.previous`); // Never overwrite an unrelated real file.
		replaceSymlink(previous, `${selector}.previous`);
	}
	replaceSymlink(release.packageDir, selector);
	return { ...release, previous, changed: true };
}

// lsof sees open files, mapped native modules and working directories; ps sees concrete command paths.
// config.ts keeps the fork receipt open for CLI/SDK hosts, even when their argv hides the release.
// ponytail: pre-pin runtimes can still be invisible; restart them before relying on pruning.
function liveProcessPaths() {
	const capture = (command, args) => run(command, args, { stdio: "pipe", maxBuffer: Infinity });
	// Without -ww, procps truncates command lines to COLUMNS even when piped.
	return `${capture("lsof", ["-Fn"])}\n${capture("ps", ["-axww", "-o", "args="])}`;
}

function resolvedLink(link) {
	try {
		return realpathSync(link);
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
}

export function pruneReleases({ releases, selector, keep }, livePaths = liveProcessPaths) {
	return withMutationLock(releases, selector, (ownerSelector) => {
		const selected = [selector, `${selector}.previous`].map(resolvedLink);
		const live = livePaths();
		const mentioned = (path) => new RegExp(`${path.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?:[/\\s]|$)`, "m").test(live);
		const validated = [];
		for (const identity of readdirSync(releases)) {
			const directory = join(releases, identity);
			let receipt;
			try {
				receipt = readVerifiedRelease(directory).receipt;
			} catch {
				continue; // Legacy releases and installations still in progress have no valid receipt.
			}
			validated.push({ directory, ownerSelector: receipt.ownerSelector, validatedAt: statSync(join(directory, receiptFile)).mtimeMs });
		}
		validated.sort((a, b) => b.validatedAt - a.validatedAt);
		const removed = [];
		for (const { directory, ownerSelector: releaseOwner } of validated.slice(keep)) {
			if (releaseOwner !== ownerSelector) continue; // Pre-adoption releases have unknown ownership.
			const real = realpathSync(directory);
			if (selected.some((path) => path === real || path?.startsWith(`${real}/`)) || mentioned(directory) || mentioned(real)) {
				continue;
			}
			rmSync(directory, { recursive: true, force: true });
			removed.push(basename(directory));
		}
		return { kept: validated.length - removed.length, removed };
	});
}

// The callback builds/installs/tests only a NEW candidate. The receipt is written
// last, and is the only reusable success marker. Existing releases are never modified.
export async function installRelease({ releases, receipt, selector, stage = false, acceptModelRemovals = false }, installAndValidate) {
	return withMutationLock(releases, selector, async (ownerSelector) => {
		const identity = releaseIdentity(receipt);
		const directory = releasePath(releases, identity);
		mkdirSync(resolve(releases), { recursive: true });
		let created = false;
		try {
			mkdirSync(directory);
			created = true;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			const existing = readVerifiedRelease(directory).receipt;
			for (const key of ["commit", "catalogSha256", "archiveSha256", "node", "platform", "arch"]) {
				if (existing[key] !== receipt[key]) throw new Error(`Existing release has a different ${key}: ${directory}`);
			}
		}
		if (created) {
			try {
				await installAndValidate(directory);
				writeFileSync(join(directory, receiptFile), `${JSON.stringify({ ...receipt, validated: true, ownerSelector }, null, 2)}\n`, { flag: "wx" });
				readVerifiedRelease(directory);
			} catch (error) {
				// This invocation owns this unselected, incomplete directory, not an active release.
				rmSync(directory, { recursive: true, force: true });
				throw error;
			}
		}
		return stage ? { ...readVerifiedRelease(directory), reused: !created, changed: false }
			: { ...activateLockedRelease(releases, identity, selector, { acceptModelRemovals }), reused: !created };
	});
}

function printUsage() {
	console.log(`Usage: node scripts/install-fork.mjs [--ref <commit>] [--source-archive <file>] [--stage]
       node scripts/install-fork.mjs --activate <identity> [--accept-model-removals]
       node scripts/install-fork.mjs --rollback <identity>
       node scripts/install-fork.mjs --prune --keep <count>

Builds an exact local commit (default HEAD) with the checkout's ALREADY hydrated
model-data snapshot using create-source-archive.sh and build:offline. An optional
--source-archive with its adjacent source.commit reuses an already frozen input.
No fetch or model generation. npm may download frozen dependencies. Requires macOS,
Linux or Termux, Node 22.23.5+ (22.x), 24.22.3+ (24.x), or >=26.13.1 with npm
installed alongside it, Git, bash, tar, gzip, and tmux. Termux x64 needs Go >=1.27
and clang when Android blocks the compiler's fanotify probe and no cache matches.

--source-archive <file> Use a frozen source archive and adjacent source.commit
--stage                 Build/install/validate without changing the selector
--activate <identity>   Select an existing validated release, without rebuilding
--rollback <identity>   Explicit recovery: select a validated release without the catalog downgrade check
--accept-model-removals Accept intentional model-ID losses during install/activation;
                        removed provider/model IDs are still printed (not valid with stage/prune/rollback)
--prune --keep <count>  Delete validated releases older than the newest <count>,
                        except legacy, selected, .previous and visibly running ones
--releases <directory>  Default: ~/.local/share/pi-fork/releases
--selector <symlink>    Default: ~/.local/share/npm-global/lib/node_modules/${codingAgentName}
--cache-dir <directory> Private cache state shared by builds. Default: ~/.cache/pi-fork
                        npm-cache/ holds integrity-checked packages; npm-logs/<attempt>/
                        keeps a failed build's npm debug logs; termux-compiler/<key>/tsc
                        caches a rebuilt Termux x64 compiler. Remove any of them
                        when no update or installation is running.
-h, --help              Show this help

Examples: node scripts/install-fork.mjs --ref HEAD --stage
          node scripts/install-fork.mjs --activate <identity> --accept-model-removals
          node scripts/install-fork.mjs --rollback <identity>
Exit codes: 0 success, 1 failure (including refused catalog losses; selector/.previous unchanged).
Normal selection compares frozen installed provider/model IDs under the shared lock.
Missing/invalid catalogs fail closed; no fresh generation or remote catalog refresh.

Selection atomically replaces only the package symlink; its old target is kept
at <selector>.previous. Existing releases and user settings/auth/sessions are
never edited. Running sessions keep their runtime until restarted.
All release mutations share <selector>.lock. Concurrent operations fail; an
abandoned lock must be removed only after confirming its updater/installer stopped.
Each store records one canonical owning selector in .owner-selector, adopting
unowned existing stores without removing releases. Other selectors must use their
own --releases directory; all mutations, including staging and pruning, refuse them.
Only newly installed releases are stamped with ownership and eligible for pruning.
Legacy releases without the matching owner stamp are kept until removed by hand.
`);
}

export async function main(args = process.argv.slice(2), repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")) {
	const options = {
		ref: "HEAD", stage: false, prune: false,
		releases: join(homedir(), ".local/share/pi-fork/releases"),
		"cache-dir": join(homedir(), ".cache/pi-fork"),
		selector: join(homedir(), ".local/share/npm-global/lib/node_modules", codingAgentName),
	};
	let selection;
	let rollback = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--help" || arg === "-h") { printUsage(); return; }
		if (arg === "--stage") { options.stage = true; continue; }
		if (arg === "--prune") { options.prune = true; continue; }
		if (arg === "--accept-model-removals") { options.acceptModelRemovals = true; continue; }
		if (!["--ref", "--source-archive", "--releases", "--selector", "--cache-dir", "--activate", "--rollback", "--keep"].includes(arg)) throw new Error(`Unknown option: ${arg}`);
		const value = args[++i];
		if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
		if (arg === "--activate" || arg === "--rollback") {
			if (selection) throw new Error("Choose only one activation operation");
			selection = value;
			rollback = arg === "--rollback";
		} else options[arg.slice(2)] = value;
	}
	options.releases = resolve(options.releases);
	options.selector = resolve(options.selector);
	if (options.acceptModelRemovals && (options.stage || options.prune || rollback)) {
		throw new Error("--accept-model-removals cannot combine with --stage, --prune or --rollback");
	}
	if (options.prune !== (options.keep !== undefined)) throw new Error("Use --prune with --keep <count>");
	if (options.prune) {
		if (selection || options.stage || args.includes("--ref") || options["source-archive"]) {
			throw new Error("--prune cannot combine with installation or activation");
		}
		if (!/^\d+$/.test(options.keep)) throw new Error("--keep requires a non-negative integer");
		const result = await pruneReleases({ ...options, keep: Number(options.keep) });
		console.log(JSON.stringify(result, null, 2));
		return result;
	}
	if (selection && (options.stage || args.includes("--ref") || options["source-archive"])) {
		throw new Error("Activation cannot combine with --stage, --ref or --source-archive");
	}
	if (selection) {
		const result = await activateRelease(options.releases, selection, options.selector, { rollback, acceptModelRemovals: options.acceptModelRemovals });
		console.log(JSON.stringify(result, null, 2));
		return result;
	}
	const tools = resolveBuildTools();
	const cacheDir = resolve(options["cache-dir"]);
	const root = mkdtempSync(join(tmpdir(), "pi-fork-install-"));
	try {
		const env = isolatedEnvironment(join(root, "home"), tools, cacheDir);
		const git = (args) => run("git", args, { cwd: repoRoot, env, stdio: "pipe" });
		const commit = git(["rev-parse", "--verify", "--end-of-options", `${options.ref}^{commit}`]);
		const version = JSON.parse(git(["show", `${commit}:packages/coding-agent/package.json`])).version;
		const archive = join(root, "source.tar.gz");
		if (options["source-archive"]) {
			const input = resolve(options["source-archive"]);
			const archiveCommit = readFileSync(join(dirname(input), "source.commit"), "utf8").trim();
			if (archiveCommit !== commit) throw new Error(`Source archive commit ${archiveCommit} does not match selected commit ${commit}`);
			copyFileSync(input, archive);
		} else {
			run("bash", [join(repoRoot, "scripts/create-source-archive.sh"), "--version", version, "--ref", commit, "--out", archive], { cwd: repoRoot, env });
		}
		run("tar", ["-xzf", archive, "-C", root], { env });
		const source = join(root, `pi-${version}`);
		if (options["source-archive"]) {
			// Use Git's tree comparison without touching the checkout or its real index.
			const sourceEnv = { ...env, GIT_INDEX_FILE: join(root, "source.index"), GIT_WORK_TREE: source };
			const sourceGit = (args) => run("git", args, { cwd: repoRoot, env: sourceEnv, stdio: "pipe" });
			sourceGit(["read-tree", commit]);
			try {
				sourceGit(["diff", "--quiet", "--no-ext-diff", commit, "--"]);
				if (sourceGit(["ls-files", "--others", "--", ":(exclude)packages/ai/src/providers/data"])) {
					throw new Error("Unexpected source files");
				}
			} catch {
				throw new Error(`Source archive differs from selected commit ${commit}`);
			}
		}
		run(tools.node, [join(source, "packages/ai/scripts/check-model-data.ts")], { cwd: source, env });
		const receipt = {
			commit,
			catalogSha256: sha256(join(source, "packages/ai/src/providers/data/.manifest.json")),
			archiveSha256: sha256(archive),
			node: process.versions.node, npm: tools.npmVersion, platform: process.platform, arch: process.arch,
		};
		const result = await installRelease({ ...options, receipt }, async (directory) => {
			copyFileSync(archive, join(directory, "source.tar.gz"));
			writeFileSync(join(directory, "source.commit"), `${commit}\n`);
			run("tmux", ["-V"], { env }); // Missing tmux must fail, not silently skip the acceptance tests.
			installBuildDependencies(source, tools, env, cacheDir);
			run(tools.node, [tools.npm, "run", "build:offline"], { cwd: source, env });
			const artifactSet = produceArtifactSet({
				repoRoot: source, outDir: join(directory, "artifacts"), build: false,
				source: { commit, dirty: false }, npmOptions: { node: tools.node, npm: tools.npm, env },
			});
			installFrozenConsumer(directory, artifactSet, join(source, "packages/coding-agent/install-lock"), tools, env);
			await smokeTestFork(directory, source, tools, env);
		});
		removeForkNpmLogs(env.npm_config_logs_dir);
		console.log(JSON.stringify(result, null, 2));
		return result;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
