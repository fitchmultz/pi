#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { findPackageJSON } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { validateModelDataDirectory } from "../packages/ai/scripts/model-data.ts";
import { forkNpmEnvironment, removeForkNpmLogs } from "../packages/coding-agent/src/utils/fork-npm-cache.ts";
import { claimForkReleaseStore, lockForkSelector } from "../packages/coding-agent/src/utils/fork-release-store.ts";
import { getTermuxBash } from "../packages/coding-agent/src/utils/termux.ts";
import { codingAgentName } from "./coding-agent-smoke.mjs";
import {
	errorCode,
	installBuildDependencies,
	isRecord,
	readJson,
	replaceSymlink,
	resolveBuildTools,
	run,
} from "./install-fork-build.mjs";
import { smokeTestFork, withInstallSignals } from "./install-fork-smoke.mjs";
import { wireConsumer } from "./local-package-install.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";

const receiptFile = "fork-release.json";
const restartWorker = "dist/bundle/cli-worker.js";

/**
 * @import { BuildTools } from "./install-fork-build.mjs"
 * @typedef {{commit: string, catalogSha256: string, node: string, platform: string, arch: string}} ReleaseIdentity
 * @typedef {ReleaseIdentity & {archiveSha256: string, npm: string}} Receipt
 * @typedef {{rollback?: boolean, acceptModelRemovals?: boolean}} Activation
 * @typedef {{releases: string, selector: string}} Store
 */

/** @param {string} path */
function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * @param {string} home
 * @param {Pick<BuildTools, 'path'>} tools
 * @param {string} cacheDir
 */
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
		...(process.platform === "android"
			? {
					PREFIX: process.env["PREFIX"],
					LD_PRELOAD: process.env["LD_PRELOAD"],
					npm_config_script_shell: getTermuxBash(),
				}
			: {}),
	};
}

/** @param {string} lockPath */
function packageNameFromLockPath(lockPath) {
	const marker = "node_modules/";
	const index = lockPath.lastIndexOf(marker);
	if (index === -1) {
		return;
	}
	const parts = lockPath.slice(index + marker.length).split("/");
	const [scope, name] = parts;
	return scope?.startsWith("@") === true && name !== undefined ? `${scope}/${name}` : scope;
}

/** @param {unknown} artifactSet */
function artifactIntegrity(artifactSet) {
	if (!isRecord(artifactSet) || !Array.isArray(artifactSet["packages"])) {
		throw new Error("Missing package artifacts");
	}
	/** @type {Map<string, string>} */
	const artifacts = new Map();
	for (const pkg of artifactSet["packages"]) {
		if (!isRecord(pkg) || typeof pkg["name"] !== "string" || typeof pkg["integrity"] !== "string") {
			throw new Error("Invalid package artifact");
		}
		artifacts.set(pkg["name"], pkg["integrity"]);
	}
	return artifacts;
}

// Install the upstream runtime lock, replacing only the locally built packages.
/**
 * @param {string} directory
 * @param {unknown} artifactSet
 * @param {string} lockDirectory
 * @param {BuildTools} tools
 * @param {NodeJS.ProcessEnv} env
 */
export function installFrozenConsumer(directory, artifactSet, lockDirectory, tools, env) {
	mkdirSync(directory, { recursive: true });
	copyFileSync(join(lockDirectory, "package.json"), join(directory, "package.json"));
	/** @type {unknown} */
	const manifest = wireConsumer({ artifactSet, consumerDirectory: directory, packageNames: [codingAgentName] });
	if (!isRecord(manifest) || !isRecord(manifest["overrides"])) {
		throw new Error("Missing consumer overrides");
	}
	const artifacts = artifactIntegrity(artifactSet);
	const lock = readJson(join(lockDirectory, "package-lock.json"));
	if (!isRecord(lock) || !isRecord(lock["packages"]) || !isRecord(lock["packages"][""])) {
		throw new Error("Invalid consumer lock");
	}
	lock["packages"][""]["dependencies"] = manifest["dependencies"];
	for (const [path, entry] of Object.entries(lock["packages"])) {
		const name = packageNameFromLockPath(path);
		if (name === undefined) {
			continue;
		}
		const integrity = artifacts.get(name);
		if (integrity === undefined) {
			continue;
		}
		if (!isRecord(entry)) {
			throw new Error(`Invalid locked package: ${name}`);
		}
		entry["resolved"] = manifest["overrides"][name];
		entry["integrity"] = integrity;
	}
	writeFileSync(join(directory, "package-lock.json"), `${JSON.stringify(lock, null, "\t")}\n`);
	run(tools.node, [tools.npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
		cwd: directory,
		env,
	});
}

/** @param {ReleaseIdentity} receipt */
export function releaseIdentity(receipt) {
	return `${receipt.commit}-${receipt.catalogSha256.slice(0, 16)}-node${receipt.node}-${receipt.platform}-${receipt.arch}`;
}

/**
 * @param {string} releases
 * @param {string} identity
 */
function releasePath(releases, identity) {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(identity)) {
		throw new Error("Expected a release identity, not a path");
	}
	return join(resolve(releases), identity);
}

/** @param {string} directory */
function packagePath(directory) {
	return join(directory, "node_modules", codingAgentName);
}

/**
 * @param {unknown} receipt
 * @returns {receipt is ReleaseIdentity & Record<string, unknown>}
 */
function isReleaseReceipt(receipt) {
	return (
		isRecord(receipt) &&
		typeof receipt["commit"] === "string" &&
		typeof receipt["catalogSha256"] === "string" &&
		typeof receipt["node"] === "string" &&
		typeof receipt["platform"] === "string" &&
		typeof receipt["arch"] === "string"
	);
}

/** @param {string} directory */
function readVerifiedRelease(directory) {
	const receipt = readJson(join(directory, receiptFile));
	if (
		!isReleaseReceipt(receipt) ||
		receipt["validated"] !== true ||
		releaseIdentity(receipt) !== basename(directory)
	) {
		throw new Error(`Not a validated fork release: ${directory}`);
	}
	const pkg = packagePath(directory);
	const manifest = readJson(join(pkg, "package.json"));
	if (!isRecord(manifest) || manifest["name"] !== codingAgentName || !existsSync(join(pkg, restartWorker))) {
		throw new Error(`Missing installed coding-agent/restart worker: ${pkg}`);
	}
	return { receipt, directory, packageDir: pkg };
}

/** @param {string} selector */
function selectorTarget(selector) {
	try {
		if (!lstatSync(selector).isSymbolicLink()) {
			throw new Error(`Refusing to replace a non-symlink: ${selector}`);
		}
		return resolve(dirname(selector), readlinkSync(selector));
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return;
		}
		throw error;
	}
}

/**
 * @template T
 * @param {string} releases
 * @param {string} selector
 * @param {(ownerSelector: string) => T | Promise<T>} action
 */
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

/**
 * @param {string} packageDir
 * @param {string} [catalogSha256]
 */
function readCatalogIds(packageDir, catalogSha256) {
	// Resolve the installed dependency without loading providers, credentials or remote catalogs.
	const manifest = findPackageJSON("@earendil-works/pi-ai/models", realpathSync(join(packageDir, "package.json")));
	if (manifest === undefined) {
		throw new Error(`Missing installed pi-ai catalog: ${packageDir}`);
	}
	const data = join(dirname(manifest), "dist/providers/data");
	if (catalogSha256 !== undefined && catalogSha256 !== "" && sha256(join(data, ".manifest.json")) !== catalogSha256) {
		throw new Error(`Installed catalog does not match its release receipt: ${packageDir}`);
	}
	/** @type {Map<string, string>} */
	const ids = new Map();
	const files = readdirSync(data)
		.filter((name) => name.endsWith(".json") && name !== ".manifest.json")
		.sort();
	const structure = Object.fromEntries(
		files.map((file) => {
			const provider = file.slice(0, -5);
			return [provider, readProvider(readJson(join(data, file)), file, provider, ids)];
		}),
	);
	if (files.length === 0) {
		throw new Error(`Empty installed catalog: ${packageDir}`);
	}
	validateModelDataDirectory(structure, data);
	return ids;
}

/**
 * @param {unknown} groups
 * @param {string} file
 * @param {string} provider
 * @param {Map<string, string>} ids
 */
function readProvider(groups, file, provider, ids) {
	if (!isRecord(groups)) {
		throw new Error(`Invalid catalog: ${file}`);
	}
	/** @type {Map<string, string>} */
	const structure = new Map();
	for (const [api, values] of Object.entries(groups)) {
		if (!isRecord(values)) {
			throw new Error(`Invalid catalog API group: ${file}/${api}`);
		}
		for (const [key, model] of Object.entries(values)) {
			structure.set(key, api);
			const id = isRecord(model) ? model["id"] : undefined;
			ids.set(JSON.stringify([provider, id]), `${provider}/${String(id)}`);
		}
	}
	return Object.fromEntries(structure);
}

/**
 * @param {string} releases
 * @param {string} identity
 * @param {string} selector
 * @param {Activation} [options]
 */
export function activateRelease(releases, identity, selector, options = {}) {
	return withMutationLock(releases, selector, () => activateLockedRelease(releases, identity, selector, options));
}

/**
 * @param {string} releases
 * @param {string} identity
 * @param {string} selector
 * @param {Activation} [options]
 */
function activateLockedRelease(releases, identity, selector, { rollback = false, acceptModelRemovals = false } = {}) {
	const release = readVerifiedRelease(releasePath(releases, identity));
	const previous = selectorTarget(selector);
	if (previous === release.packageDir) {
		return { ...release, previous, changed: false };
	}
	if (!rollback) {
		const candidateIds = readCatalogIds(release.packageDir, release.receipt.catalogSha256);
		if (previous !== undefined) {
			const lost = removedModels(previous, candidateIds);
			if (lost.length > 0) {
				reportRemovals(lost, { releases, selector, identity, acceptModelRemovals });
			}
		}
	} else {
		console.warn("Explicit rollback: catalog downgrade check skipped.");
	}
	mkdirSync(dirname(selector), { recursive: true });
	// Record the rollback target before selecting: an interruption between the two renames then
	// leaves the old selection in place rather than a new selection with a stale .previous.
	if (previous !== undefined) {
		selectorTarget(`${selector}.previous`); // Never overwrite an unrelated real file.
		replaceSymlink(previous, `${selector}.previous`);
	}
	replaceSymlink(release.packageDir, selector);
	return { ...release, previous, changed: true };
}

/**
 * @param {string} previous
 * @param {Map<string, string>} candidateIds
 */
function removedModels(previous, candidateIds) {
	const directory = resolve(previous, "../../..");
	const receipt = existsSync(join(directory, receiptFile)) ? readVerifiedRelease(directory).receipt : undefined;
	const selectedIds = readCatalogIds(previous, receipt?.catalogSha256);
	// Sort by the original provider/id tuple, not its slash-delimited display label.
	return [...selectedIds]
		.filter(([id]) => !candidateIds.has(id))
		.sort(([a], [b]) => {
			if (a === b) {
				return 0;
			}
			return a < b ? -1 : 1;
		})
		.map(([, label]) => label);
}

/**
 * @param {string[]} lost
 * @param {Store & {identity: string, acceptModelRemovals: boolean}} options
 */
function reportRemovals(lost, { releases, selector, identity, acceptModelRemovals }) {
	const details = `Model IDs removed from the selected catalog (${lost.length}):\n${lost.map((id) => `  ${id}`).join("\n")}`;
	if (!acceptModelRemovals) {
		const command = [
			"node",
			"scripts/install-fork.mjs",
			"--activate",
			identity,
			"--accept-model-removals",
			"--releases",
			resolve(releases),
			"--selector",
			resolve(selector),
		]
			.map((arg) => `'${arg.replaceAll("'", "'\"'\"'")}'`)
			.join(" ");
		throw new Error(
			`${details}\nRefusing activation; validated release remains staged: ${identity}\nReview the removals, then run from a fork checkout:\n  ${command}\nUse --rollback for explicit recovery.`,
		);
	}
	console.warn(`Accepted intentional model removals (--accept-model-removals):\n${details}`);
}

// lsof sees open files, mapped native modules and working directories; ps sees concrete command paths.
// config.ts keeps the fork receipt open for CLI/SDK hosts, even when their argv hides the release.
// ponytail: pre-pin runtimes can still be invisible; restart them before relying on pruning.
function liveProcessPaths() {
	/** @param {string} command @param {string[]} args */
	const capture = (command, args) => run(command, args, { stdio: "pipe", maxBuffer: Infinity });
	// Without -ww, procps truncates command lines to COLUMNS even when piped.
	return `${capture("lsof", ["-Fn"])}\n${capture("ps", ["-axww", "-o", "args="])}`;
}

/** @param {string} link */
function resolvedLink(link) {
	try {
		return realpathSync(link);
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return;
		}
		throw error;
	}
}

/**
 * @param {Store & {keep: number}} options
 * @param {() => string} [livePaths]
 */
export function pruneReleases({ releases, selector, keep }, livePaths = liveProcessPaths) {
	return withMutationLock(releases, selector, (ownerSelector) => {
		const selected = [selector, `${selector}.previous`].map(resolvedLink);
		const live = livePaths();
		/** @param {string} path */
		const mentioned = (path) =>
			new RegExp(`${path.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?:[/\\s]|$)`, "m").test(live);
		const validated = [];
		for (const identity of readdirSync(releases)) {
			const directory = join(releases, identity);
			let receipt;
			try {
				receipt = readVerifiedRelease(directory).receipt;
			} catch {
				continue; // Legacy releases and installations still in progress have no valid receipt.
			}
			validated.push({
				directory,
				ownerSelector: receipt["ownerSelector"],
				validatedAt: statSync(join(directory, receiptFile)).mtimeMs,
			});
		}
		validated.sort((a, b) => b.validatedAt - a.validatedAt);
		const removed = [];
		for (const { directory, ownerSelector: releaseOwner } of validated.slice(keep)) {
			if (releaseOwner !== ownerSelector) {
				continue;
			} // Pre-adoption releases have unknown ownership.
			const real = realpathSync(directory);
			if (
				selected.some((path) => path === real || path?.startsWith(`${real}/`) === true) ||
				mentioned(directory) ||
				mentioned(real)
			) {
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
/**
 * @param {Store & {receipt: Receipt, stage?: boolean, acceptModelRemovals?: boolean}} options
 * @param {(directory: string) => void | Promise<void>} installAndValidate
 */
export async function installRelease(
	{ releases, receipt, selector, stage = false, acceptModelRemovals = false },
	installAndValidate,
) {
	return withMutationLock(releases, selector, async (ownerSelector) => {
		const identity = releaseIdentity(receipt);
		const directory = releasePath(releases, identity);
		mkdirSync(resolve(releases), { recursive: true });
		let created = false;
		try {
			mkdirSync(directory);
			created = true;
		} catch (error) {
			if (errorCode(error) !== "EEXIST") {
				throw error;
			}
			if (!existsSync(join(directory, receiptFile))) {
				throw new Error(
					`ENOENT: missing ${receiptFile} in ${directory}. After confirming no installer is running and neither ${selector} nor ${selector}.previous uses it, move ${directory} outside ${resolve(releases)} and retry.`,
					{ cause: error },
				);
			}
			const existing = readVerifiedRelease(directory).receipt;
			/** @type {(keyof Receipt)[]} */
			const fields = ["commit", "catalogSha256", "archiveSha256", "node", "platform", "arch"];
			for (const key of fields) {
				if (existing[key] !== receipt[key]) {
					throw new Error(`Existing release has a different ${key}: ${directory}`, { cause: error });
				}
			}
		}
		if (created) {
			try {
				await installAndValidate(directory);
				writeFileSync(
					join(directory, receiptFile),
					`${JSON.stringify({ ...receipt, validated: true, ownerSelector }, null, 2)}\n`,
					{ flag: "wx" },
				);
				readVerifiedRelease(directory);
			} catch (error) {
				// This invocation owns this unselected, incomplete directory, not an active release.
				rmSync(directory, { recursive: true, force: true });
				throw error;
			}
		}
		return stage
			? { ...readVerifiedRelease(directory), reused: !created, changed: false }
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

/**
 * @typedef {Store & {
 *   ref: string, stage: boolean, prune: boolean, acceptModelRemovals: boolean,
 *   "cache-dir": string, "source-archive"?: string, keep?: string
 * }} Options
 */

/**
 * @param {string} arg
 * @param {Iterator<string>} args
 */
function optionValue(arg, args) {
	if (
		![
			"--ref",
			"--source-archive",
			"--releases",
			"--selector",
			"--cache-dir",
			"--activate",
			"--rollback",
			"--keep",
		].includes(arg)
	) {
		throw new Error(`Unknown option: ${arg}`);
	}
	const next = args.next();
	if (next.done === true || next.value === "" || next.value.startsWith("--")) {
		throw new Error(`${arg} requires a value`);
	}
	return next.value;
}

/** @param {string[]} args */
function parseOptions(args) {
	/** @type {Options} */
	const options = {
		ref: "HEAD",
		stage: false,
		prune: false,
		acceptModelRemovals: false,
		releases: join(homedir(), ".local/share/pi-fork/releases"),
		"cache-dir": join(homedir(), ".cache/pi-fork"),
		selector: join(homedir(), ".local/share/npm-global/lib/node_modules", codingAgentName),
	};
	let selection;
	let rollback = false;
	const iterator = args.values();
	for (const arg of iterator) {
		if (arg === "--help" || arg === "-h") {
			printUsage();
			return;
		}
		if (arg === "--stage") {
			options.stage = true;
			continue;
		}
		if (arg === "--prune") {
			options.prune = true;
			continue;
		}
		if (arg === "--accept-model-removals") {
			options.acceptModelRemovals = true;
			continue;
		}
		const value = optionValue(arg, iterator);
		if (arg === "--activate" || arg === "--rollback") {
			if (selection !== undefined) {
				throw new Error("Choose only one activation operation");
			}
			selection = value;
			rollback = arg === "--rollback";
		} else {
			Object.assign(options, { [arg.slice(2)]: value });
		}
	}
	options.releases = resolve(options.releases);
	options.selector = resolve(options.selector);
	return { options, rollback, selection };
}

/**
 * @param {Options} options
 * @param {boolean} rollback
 */
function validateOperation(options, rollback) {
	if (options.acceptModelRemovals && (options.stage || options.prune || rollback)) {
		throw new Error("--accept-model-removals cannot combine with --stage, --prune or --rollback");
	}
	if (options.prune !== (options.keep !== undefined)) {
		throw new Error("Use --prune with --keep <count>");
	}
}

/**
 * @param {Options} options
 * @param {string[]} args
 * @param {string | undefined} selection
 */
function validateSelection(options, args, selection) {
	const installing = options.stage || args.includes("--ref") || options["source-archive"] !== undefined;
	if (options.prune && (selection !== undefined || installing)) {
		throw new Error("--prune cannot combine with installation or activation");
	}
	if (selection !== undefined && installing) {
		throw new Error("Activation cannot combine with --stage, --ref or --source-archive");
	}
}

export async function main(
	args = process.argv.slice(2),
	repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
) {
	const parsed = parseOptions(args);
	if (!parsed) {
		return;
	}
	const { options, rollback, selection } = parsed;
	validateOperation(options, rollback);
	validateSelection(options, args, selection);
	if (options.keep !== undefined) {
		if (!/^\d+$/.test(options.keep)) {
			throw new Error("--keep requires a non-negative integer");
		}
		const result = await pruneReleases({ ...options, keep: Number(options.keep) });
		console.log(JSON.stringify(result, null, 2));
		return result;
	}
	if (selection !== undefined) {
		const result = await activateRelease(options.releases, selection, options.selector, {
			rollback,
			acceptModelRemovals: options.acceptModelRemovals,
		});
		console.log(JSON.stringify(result, null, 2));
		return result;
	}
	return withInstallSignals((signal) => install(options, repoRoot, signal));
}

/**
 * Use Git's tree comparison without touching the checkout or its real index.
 * @param {{repoRoot: string, env: NodeJS.ProcessEnv, source: string, root: string, commit: string}} input
 */
function verifySource({ repoRoot, env, source, root, commit }) {
	const sourceEnv = { ...env, GIT_INDEX_FILE: join(root, "source.index"), GIT_WORK_TREE: source };
	/** @param {string[]} args */
	const sourceGit = (args) => run("git", args, { cwd: repoRoot, env: sourceEnv, stdio: "pipe" });
	sourceGit(["read-tree", commit]);
	try {
		sourceGit(["diff", "--quiet", "--no-ext-diff", commit, "--"]);
		if (sourceGit(["ls-files", "--others", "--", ":(exclude)packages/ai/src/providers/data"]) !== "") {
			throw new Error("Unexpected source files");
		}
	} catch {
		throw new Error(`Source archive differs from selected commit ${commit}`);
	}
}

/**
 * @param {Options} options
 * @param {string} repoRoot
 * @param {AbortSignal} signal
 */
async function install(options, repoRoot, signal) {
	const tools = resolveBuildTools();
	const cacheDir = resolve(options["cache-dir"]);
	const root = mkdtempSync(join(tmpdir(), "pi-fork-install-"));
	try {
		const env = isolatedEnvironment(join(root, "home"), tools, cacheDir);
		/** @param {string[]} args */
		const git = (args) => run("git", args, { cwd: repoRoot, env, stdio: "pipe" });
		const commit = git(["rev-parse", "--verify", "--end-of-options", `${options.ref}^{commit}`]);
		/** @type {unknown} */
		const manifest = JSON.parse(git(["show", `${commit}:packages/coding-agent/package.json`]));
		if (!isRecord(manifest) || typeof manifest["version"] !== "string") {
			throw new Error("Missing coding-agent version");
		}
		const { version } = manifest;
		const archive = join(root, "source.tar.gz");
		if (options["source-archive"] !== undefined) {
			const input = resolve(options["source-archive"]);
			const archiveCommit = readFileSync(join(dirname(input), "source.commit"), "utf8").trim();
			if (archiveCommit !== commit) {
				throw new Error(`Source archive commit ${archiveCommit} does not match selected commit ${commit}`);
			}
			copyFileSync(input, archive);
		} else {
			run(
				"bash",
				[
					join(repoRoot, "scripts/create-source-archive.sh"),
					"--version",
					version,
					"--ref",
					commit,
					"--out",
					archive,
				],
				{ cwd: repoRoot, env },
			);
		}
		run("tar", ["-xzf", archive, "-C", root], { env });
		const source = join(root, `pi-${version}`);
		if (options["source-archive"] !== undefined) {
			verifySource({ repoRoot, env, source, root, commit });
		}
		run(tools.node, [join(source, "packages/ai/scripts/check-model-data.ts")], { cwd: source, env });
		const receipt = {
			commit,
			catalogSha256: sha256(join(source, "packages/ai/src/providers/data/.manifest.json")),
			archiveSha256: sha256(archive),
			node: process.versions.node,
			npm: tools.npmVersion,
			platform: process.platform,
			arch: process.arch,
		};
		await setImmediate();
		signal.throwIfAborted();
		const result = await installRelease({ ...options, receipt }, async (directory) => {
			signal.throwIfAborted();
			copyFileSync(archive, join(directory, "source.tar.gz"));
			writeFileSync(join(directory, "source.commit"), `${commit}\n`);
			run("tmux", ["-V"], { env }); // Missing tmux must fail, not silently skip the acceptance tests.
			installBuildDependencies(source, tools, env, cacheDir);
			await setImmediate();
			signal.throwIfAborted();
			run(tools.node, [tools.npm, "run", "build:offline"], { cwd: source, env });
			await setImmediate();
			signal.throwIfAborted();
			const artifactSet = produceArtifactSet({
				repoRoot: source,
				outDir: join(directory, "artifacts"),
				build: false,
				source: { commit, dirty: false },
				npmOptions: { node: tools.node, npm: tools.npm, env },
			});
			installFrozenConsumer(directory, artifactSet, join(source, "packages/coding-agent/install-lock"), tools, env);
			await setImmediate();
			signal.throwIfAborted();
			await smokeTestFork(directory, source, tools, env, signal);
			signal.throwIfAborted();
		});
		removeForkNpmLogs(env.npm_config_logs_dir);
		console.log(JSON.stringify(result, null, 2));
		return result;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	main().catch((/** @type {unknown} */ error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
