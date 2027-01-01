#!/usr/bin/env node

// Scope the workspace matrix independently from build, install and changelog checks.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { verifiedBaseline } from "./ci-reuse.mjs";

const help = `Usage:
  node scripts/ci-scope.mjs [--workflow ci|env] --event pull_request|push|workflow_dispatch|schedule [--base SHA --head SHA]

Compare immutable Git commits (the merge base on pull_request; every change
since verified main CI on push), print JSON, and write the scope and platform
matrices to GITHUB_OUTPUT. Scheduled CI runs only the full macOS matrix.
Manual dispatch, unknown paths, workspace configuration and missing comparisons run all suites.`;

const ZERO_SHA = "0".repeat(40);
const SHA_PATTERN = /^[a-f0-9]{40}$/;

const ROOT_DOC_FILES = new Set([
	"AGENTS.md",
	"AGENTS.override.md",
	"CONTRIBUTING.md",
	"FORK.md",
	"LICENSE",
	"README.md",
	"SECURITY.md",
]);

/** @param {string[]} args */
const git = (...args) =>
	execFileSync("git", args, {
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
	});

/** @param {string} path */
const isWorkspaceConfig = (path) => /(^|\/)(package(-lock)?\.json|tsconfig[^/]*\.json)$/.test(path);

/** @param {string} path */
const isDocsOnlyPath = (path) =>
	!isWorkspaceConfig(path) &&
	(ROOT_DOC_FILES.has(path) ||
		/^docs\/.*\.md$/s.test(path) ||
		path.startsWith(".pi/notes/") ||
		/^packages\/(?!coding-agent\/)[^/]+\/README\.md$/.test(path) ||
		/^packages\/[^/]+\/(CHANGELOG|FORK_CHANGELOG|containerization)\.md$/.test(path) ||
		/^packages\/(?!coding-agent\/|chord\/)[^/]+\/docs\/.+\.md$/.test(path) ||
		/^packages\/[^/]+\/THIRD_PARTY_NOTICES\//.test(path) ||
		path === "packages/tui/native/darwin/README.md" ||
		/^packages\/chord\/src\/.+\/README\.md$/.test(path));

const allSuites = ["coding-agent", "other", "durable", "chord", "roam"];
const allMacSuites = ["coding-agent", "other", "durable", "chord"];
const packageSuites = new Map([
	["coding-agent", ["coding-agent"]],
	["evals", ["coding-agent"]],
	["agent", ["coding-agent", "other"]],
	["tui", ["coding-agent", "other"]],
	["mcp", ["coding-agent", "other", "roam"]],
	["ai", ["coding-agent", "other", "durable", "roam"]],
	["codemode", ["coding-agent", "other", "durable", "roam"]],
	["env", ["other", "roam"]],
	["durable", ["coding-agent", "other", "durable", "roam"]],
	["chord", allSuites],
	["schema", allSuites],
	["telemetry", allSuites],
]);

export const MAC_RUNNER_SCRIPTS = new Set([
	"scripts/ci-mac.sh",
	"scripts/ci-mac-capacity.mjs",
	"scripts/test-suite.sh",
	"scripts/build.mjs",
	"scripts/compile.mjs",
	"scripts/run-script.mjs",
	"scripts/package-files.mjs",
	"test.sh",
]);
const MAC_CODING_AGENT_PATHS = new Set([
	"tsconfig.base.json",
	"scripts/workspace-build.test.mjs",
	"scripts/test-runner.test.mjs",
	"scripts/test-runner-exec.mjs",
	"scripts/test-runner-process.mjs",
	"scripts/build-coding-agent-bundle.mjs",
	"scripts/smoke-test-background-command-bundle.mjs",
]);
const MAC_IGNORED_PACKAGES = new Set(["ai", "codemode", "mcp", "schema", "telemetry"]);
const MAC_PACKAGE_SUITES = new Map([
	["coding-agent", ["coding-agent"]],
	["evals", ["coding-agent"]],
	["agent", ["coding-agent", "other"]],
	["tui", ["coding-agent", "other"]],
	["env", ["other"]],
]);

/** @param {string} path */
const isChordDarwinWatchRuntimePath = (path) =>
	path === "packages/chord/src/node/files/darwin-paths.ts" ||
	path === "packages/chord/src/node/files/index.ts" ||
	(path.startsWith("packages/chord/native/darwin/") && !path.startsWith("packages/chord/native/darwin/test-"));

/** @param {string} path */
const isRootNonMacPath = (path) =>
	/^(package(-lock)?\.json|tsconfig[^/]*\.json|flake\.[^/]+|\.oxlintrc\.json|\.gitattributes|\.ignore)$/.test(path);

/** @param {string} path */
const isPackageTsconfig = (path) => /^packages\/[^/]+\/tsconfig[^/]*\.json$/.test(path);

/** @param {string[]} files */
function selectSuites(files) {
	// Pi Roam has its own Linux page suite. The workspace dependency test checks its
	// shared inputs along with the CLI's private and transitive consumers.
	/** @type {Set<string>} */
	const suites = new Set();
	for (const path of files) {
		if (isDocsOnlyPath(path)) {
			continue;
		}
		if (path.startsWith("apps/roam/")) {
			suites.add("roam");
			continue;
		}
		const affected = packageSuites.get(/^packages\/([^/]+)\//.exec(path)?.[1] ?? "");
		if (isWorkspaceConfig(path) || !affected) {
			return allSuites;
		}
		for (const suite of affected) {
			suites.add(suite);
		}
	}
	return allSuites.filter((suite) => suites.has(suite));
}

/** @param {string} path */
const isNonMacRepoPath = (path) =>
	isDocsOnlyPath(path) ||
	path.startsWith("apps/roam/") ||
	path.startsWith("scripts/") ||
	path.startsWith(".fitchhub/") ||
	path.startsWith(".github/workflows/") ||
	path.startsWith("nix/") ||
	isRootNonMacPath(path);

/**
 * @param {string} path
 * @returns {"all" | readonly string[]}
 */
function macSuitesForPackage(path) {
	const pkg = /^packages\/([^/]+)\//.exec(path)?.[1];
	if (pkg === undefined) {
		return "all";
	}
	if (pkg === "durable") {
		const affectsEnv =
			path.startsWith("packages/durable/src/env/") || path === "packages/durable/src/testing/env-conformance.ts";
		return affectsEnv ? ["other", "durable"] : ["durable"];
	}
	if (pkg === "chord") {
		return isChordDarwinWatchRuntimePath(path) ? ["coding-agent", "chord"] : ["chord"];
	}
	if (MAC_IGNORED_PACKAGES.has(pkg)) {
		return [];
	}
	return MAC_PACKAGE_SUITES.get(pkg) ?? "all";
}

const ROAM_MAC_CHORD_PATHS = new Set([
	"apps/roam/src/api/v1/server.ts",
	"apps/roam/plugins/shell-env/env-watch.ts",
	"apps/roam/plugins/shell-env/login-shell-env.ts",
	"apps/roam/plugins/shell-env/server.ts",
	"apps/roam/plugins/shell-env/test/env-watch.test.ts",
	"apps/roam/plugins/shell-env/test/server.test.ts",
	"apps/roam/plugins/prompt/instruction-reader.ts",
	"apps/roam/plugins/prompt/instruction-server.ts",
	"apps/roam/plugins/prompt/instruction-sources.ts",
	"apps/roam/plugins/prompt/loads.ts",
	"apps/roam/plugins/prompt/project-context.ts",
	"apps/roam/plugins/prompt/server.ts",
	"apps/roam/plugins/prompt/worker.ts",
	"apps/roam/plugins/prompt/test/instruction-reader.test.ts",
	"apps/roam/plugins/prompt/test/loads.test.ts",
	"apps/roam/plugins/prompt/test/shared-project-context.test.ts",
]);

/**
 * @param {string} path
 * @returns {"all" | readonly string[]}
 */
function macSuitesForPath(path) {
	if (MAC_RUNNER_SCRIPTS.has(path)) {
		return "all";
	}
	if (MAC_CODING_AGENT_PATHS.has(path)) {
		return ["coding-agent"];
	}
	if (ROAM_MAC_CHORD_PATHS.has(path)) {
		return ["chord"];
	}
	if (isNonMacRepoPath(path)) {
		return [];
	}
	const suites = macSuitesForPackage(path);
	if (suites !== "all" && isPackageTsconfig(path)) {
		return [...suites, "coding-agent"];
	}
	return suites;
}

const PR_MAC_OTHER_PATHS = new Set([
	"packages/tui/native/clipboard.h",
	"packages/tui/native/compat_c23.h",
	"packages/tui/native/napi.h",
	"packages/tui/test/fixtures/compat-c23-test.c",
	"packages/tui/test/fixtures/clipboard-darwin-test.m",
	"packages/tui/test/native-c23-checks.ts",
	"packages/tui/src/native-platform.ts",
	"packages/tui/test/native-platform.test.ts",
	"packages/tui/src/wheel-scroll.ts",
	"packages/tui/src/terminal.ts",
	"packages/tui/src/alt-screen-search.ts",
]);
const PR_MAC_CODING_AGENT_PATHS = new Set([
	...MAC_CODING_AGENT_PATHS,
	"packages/coding-agent/src/core/footer-data-provider.ts",
	"packages/coding-agent/src/core/tools/local-shell.ts",
	"packages/coding-agent/src/utils/fs-watch.ts",
	"packages/coding-agent/src/utils/shell.ts",
	"packages/coding-agent/src/utils/clipboard.ts",
	"packages/coding-agent/src/utils/fork-update.ts",
	"packages/coding-agent/src/utils/open-browser.ts",
	"packages/coding-agent/src/utils/paths.ts",
	"packages/coding-agent/src/utils/tools-manager.ts",
	"packages/coding-agent/src/extensions/background-command/jobs.ts",
	"packages/coding-agent/src/extensions/background-command/watch.ts",
	"packages/coding-agent/src/extensions/restart/watch.ts",
	"packages/coding-agent/test/background-command.test.ts",
	"packages/coding-agent/test/footer-data-provider.test.ts",
	"packages/coding-agent/test/footer-data-provider-reftable.test.ts",
	"packages/coding-agent/test/footer-data-provider-watch.test.ts",
	"packages/coding-agent/test/suite/background-command-native-watch.test.ts",
]);
const PR_MAC_CHORD_PATHS = new Set([
	"packages/chord/src/node/files/darwin-paths.ts",
	"packages/chord/src/node/files/file-watcher.ts",
	"packages/chord/src/node/files/index.ts",
	"packages/chord/test/node/files/darwin-paths.test.ts",
	"packages/chord/test/node/files/darwin-vnode.test.ts",
	"packages/chord/test/node/files/file-watcher.test.ts",
	"packages/chord/src/node/workers/lock.ts",
	"packages/chord/src/node/tui/actions.ts",
]);

/** @param {string} path */
const isDurableNodeEnvPath = (path) =>
	/^packages\/durable\/src\/env\/node[^/]*\.ts$/.test(path) ||
	path === "packages/durable/src/testing/env-conformance.ts";

/**
 * @param {string} path
 * @returns {"all" | readonly string[]}
 */
function macSuitesForPullRequestPath(path) {
	if (MAC_RUNNER_SCRIPTS.has(path)) {
		return "all";
	}
	if (isDocsOnlyPath(path)) {
		return [];
	}
	/** @type {string[]} */
	const suites = [];
	if (PR_MAC_CODING_AGENT_PATHS.has(path) || isChordDarwinWatchRuntimePath(path)) {
		suites.push("coding-agent");
	}
	if (PR_MAC_OTHER_PATHS.has(path) || path.startsWith("packages/tui/native/darwin/")) {
		suites.push("other");
	}
	if (
		PR_MAC_CHORD_PATHS.has(path) ||
		ROAM_MAC_CHORD_PATHS.has(path) ||
		path.startsWith("packages/chord/native/darwin/")
	) {
		suites.push("chord");
	}
	return suites;
}

/**
 * Select the subset of macOS suites needed for the changed files. Pull requests
 * trigger macOS only for genuinely Darwin-sensitive paths; main pushes, schedules,
 * and manual dispatches keep broad package-level macOS coverage.
 * @param {string[]} files
 * @param {readonly string[]} linuxSuites
 * @param {string | undefined} event
 */
function selectMacSuites(files, linuxSuites, event) {
	const linuxSet = new Set(linuxSuites);
	const forPath = event === "pull_request" ? macSuitesForPullRequestPath : macSuitesForPath;
	/** @type {Set<string>} */
	const mac = new Set();
	for (const path of files) {
		const affected = forPath(path);
		if (affected === "all") {
			return allMacSuites.filter((suite) => linuxSet.has(suite));
		}
		for (const suite of affected) {
			mac.add(suite);
		}
	}
	return allMacSuites.filter(
		(suite) => mac.has(suite) && (linuxSet.has(suite) || (suite === "chord" && linuxSet.has("roam"))),
	);
}

const ROAM_SHARDS = 10;

/**
 * @param {readonly string[]} linuxSuites
 * @param {readonly string[]} macSuites
 */
function testMatrix(linuxSuites, macSuites) {
	/**
	 * @param {string} name
	 * @param {string} [mode]
	 * @param {string} [shard]
	 */
	const lane = (name, mode = "", shard = "") => ({
		name,
		node: "26",
		os: "ubuntu-latest",
		mode,
		shard,
		label: `test (${name}${mode === "" ? "" : ` ${mode}`} / Node 26${shard === "" ? "" : `, ${shard}`})`,
	});
	const linux = linuxSuites.flatMap((name) => {
		switch (name) {
			case "coding-agent":
				return [
					lane(name, "processes"),
					lane(name, "vitest", "1/2"),
					lane(name, "vitest", "2/2"),
					lane(name, "scripts"),
					lane(name, "performance"),
				];
			case "other":
				return [lane(name, "tui"), lane(name, "vitest")];
			case "durable":
				return [lane(name, "", "1/2"), lane(name, "", "2/2")];
			case "roam":
				return [
					lane(name, "checks"),
					lane(name, "recipes"),
					...Array.from({ length: ROAM_SHARDS }, (_, index) => lane(name, "", `${index + 1}/${ROAM_SHARDS}`)),
				];
			default:
				return [lane(name)];
		}
	});
	const mac = macSuites.map((name) => ({
		name,
		node: "26",
		os: "macos-latest",
		label: `test (${name} / Node 26, macos)`,
	}));
	return { include: [...linux, ...mac] };
}

/**
 * @param {string} label
 * @param {string | undefined} sha
 * @returns {asserts sha is string}
 */
function assertShaFormat(label, sha) {
	if (!SHA_PATTERN.test(sha ?? "")) {
		throw new Error(`${label} must be a 40-character lowercase hex commit SHA`);
	}
}

/** @param {string} sha */
function hasCommit(sha) {
	return spawnSync("git", ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { timeout: 30_000 }).status === 0;
}

const ENV_BASELINE_OPTIONS = {
	workflowPath: ".github/workflows/env.yml",
	gateJob: "env-gate",
	verifyStepPrefix: "Verify cumulative Environments through ",
};

/**
 * @param {string} base
 * @param {string} head
 * @param {"ci" | "env"} workflow
 */
function pushPaths(base, head, workflow) {
	const repo = process.env["GITHUB_REPOSITORY"];
	if (repo === undefined || repo === "") {
		return [];
	}
	const ref = process.env["GITHUB_REF"];
	if (workflow === "env" && ref !== undefined && ref !== "" && ref !== "refs/heads/main") {
		return [];
	}
	try {
		const [checkout, ...parents] = git("rev-list", "--first-parent", "HEAD").trim().split("\n");
		const previous = parents.indexOf(base);
		if (checkout !== head || previous === -1) {
			return [];
		}
		const baseline =
			workflow === "env"
				? verifiedBaseline(repo, parents.slice(previous), ENV_BASELINE_OPTIONS)
				: verifiedBaseline(repo, parents.slice(previous));
		if (baseline === undefined) {
			return [];
		}
		// Include merges, deletions and changes later reverted. An endpoint diff
		// can turn a skipped code change followed by a revert into a docs-only run.
		const paths = git(
			"log",
			"--first-parent",
			"--diff-merges=first-parent",
			"--no-renames",
			"--format=",
			"--name-only",
			"-z",
			`${baseline}..${head}`,
			"--",
		);
		const summaryPath = process.env["GITHUB_STEP_SUMMARY"];
		if (summaryPath !== undefined && summaryPath !== "") {
			const label = workflow === "env" ? "Environments" : "main CI";
			appendFileSync(summaryPath, `Cumulative changes since verified ${label} at ${baseline}.\n`);
		}
		return [...new Set(paths.split("\0").filter(Boolean))];
	} catch {
		// Missing history or API proof must select every lane. Never log API output.
		return [];
	}
}

/** @param {{workflow: "ci" | "env", event?: string, base?: string, head?: string}} options */
function changedPaths({ workflow, event, base, head }) {
	if (event === "workflow_dispatch" || event === "schedule") {
		return [];
	}
	if (event !== "pull_request" && event !== "push") {
		throw new Error("Event must be pull_request, push, workflow_dispatch, or schedule");
	}
	assertShaFormat("head", head);
	if (!hasCommit(head)) {
		throw new Error(`head commit ${head} is not in local history`);
	}
	assertShaFormat("base", base);
	if (base === ZERO_SHA || !hasCommit(base)) {
		return [];
	}

	if (event === "push") {
		return pushPaths(base, head, workflow);
	}
	const mergeBase = spawnSync("git", ["merge-base", base, head], { encoding: "utf8", timeout: 30_000 });
	if (mergeBase.status !== 0) {
		return [];
	}

	// Keep deletions and both sides of renames, even for filenames containing newlines.
	return git("diff", "--name-only", "-z", "--no-renames", mergeBase.stdout.trim(), head, "--")
		.split("\0")
		.filter(Boolean);
}

/**
 * @param {string[]} files
 * @param {string | undefined} event
 */
function reportScope(files, event) {
	const macOnly = event === "schedule";
	const defaultLinuxSuites = macOnly ? [] : allSuites;
	const suites = files.length > 0 ? selectSuites(files) : defaultLinuxSuites;
	const macSuites = files.length > 0 ? selectMacSuites(files, suites, event) : allMacSuites;
	const macFull = event !== "pull_request" || files.length === 0 || files.some((path) => MAC_RUNNER_SCRIPTS.has(path));
	const docsOnly = suites.length === 0 && macSuites.length === 0;
	const matrix = testMatrix(suites, macSuites);
	const { GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
	if (GITHUB_OUTPUT !== undefined && GITHUB_OUTPUT !== "") {
		/** @param {string} os */
		const platform = (os) => matrix.include.filter((lane) => lane.os === os);
		const linux = platform("ubuntu-latest");
		const mac = platform("macos-latest");
		const runtime = suites.some((name) => name !== "roam");
		// Main pushes always run full macOS suites when mac-suites is non-empty, so
		// PR merge-tree reuse only skips Linux lanes and MCP conformance.
		const required = linux.map((lane) => lane.label);
		if (runtime) {
			required.push("mcp-conformance");
		}
		appendFileSync(
			GITHUB_OUTPUT,
			[
				`docs-only=${docsOnly}`,
				`skip-matrix=${suites.length === 0}`,
				`runtime=${runtime}`,
				`required-jobs=${JSON.stringify(required)}`,
				`linux-matrix=${JSON.stringify({ include: linux })}`,
				`mac-matrix=${JSON.stringify({ include: mac })}`,
				`mac-suites=${mac.map((lane) => lane.name).join(",")}`,
				`mac-full=${macFull}`,
			].join("\n") + "\n",
		);
	}
	if (GITHUB_STEP_SUMMARY !== undefined && GITHUB_STEP_SUMMARY !== "") {
		const macSummary = macSuites.length === 0 ? "none" : macSuites.join(", ");
		const summary = macOnly
			? `macOS only: ${macSummary}`
			: `${docsOnly ? "docs only" : suites.join(", ")} (macOS: ${macSummary})`;
		appendFileSync(GITHUB_STEP_SUMMARY, `Test suites: ${summary}\n`);
	}
	console.log(JSON.stringify({ docsOnly, matrix, files }, null, 2));
}

const ENV_LINUX_TEST_JOBS = ["tests (ubuntu-latest)", "tests (ubuntu-24.04-arm)"];
const ENV_RELEASE_DAEMON_LINUX = [
	{ os: "ubuntu-latest", name: "linux-x64" },
	{ os: "ubuntu-24.04-arm", name: "linux-arm64" },
];
const ENV_RELEASE_DAEMON_DARWIN = { os: "macos-latest", name: "darwin-arm64" };
const ENV_PR_DAEMON_JOBS = [
	"check",
	"release-daemons (ubuntu-latest, linux-x64)",
	"release-daemons (ubuntu-24.04-arm, linux-arm64)",
];
const ENV_DAEMON_JOBS = [...ENV_PR_DAEMON_JOBS, "release-daemons (macos-latest, darwin-arm64)"];

/** @param {string} path */
const isEnvDaemonPrPath = (path) =>
	path.startsWith("packages/env/daemon/") ||
	path === "packages/env/scripts/build-daemon.mjs" ||
	path === "packages/env/package.json" ||
	path === ".github/workflows/env.yml" ||
	path === ".github/workflows/env-daemons.yml";

/** @param {string} path */
const isEnvMacPrPath = (path) =>
	isEnvDaemonPrPath(path) ||
	path === "packages/env/src/ssh.ts" ||
	path === "packages/env/src/paths.ts" ||
	path === "packages/env/test/native-watch-macos.test.ts" ||
	isDurableNodeEnvPath(path) ||
	path === "packages/durable/test/env-node-watch-fallback.test.ts" ||
	MAC_RUNNER_SCRIPTS.has(path);

/** @param {string} path */
const isEnvDaemonPath = (path) => isEnvDaemonPrPath(path) || path.startsWith("packages/env/");

/**
 * @param {string[]} files
 * @param {string | undefined} event
 */
function reportEnvScope(files, event) {
	const isPullRequest = event === "pull_request";
	const buildDaemons = files.length === 0 || files.some(isPullRequest ? isEnvDaemonPrPath : isEnvDaemonPath);
	const skipMac = isPullRequest && files.length > 0 && !files.some(isEnvMacPrPath);
	// Keeping release-daemons (macos-latest, darwin-arm64) in main's required-jobs when
	// build-daemons is true is intentional fail-closed behavior so main builds and verifies
	// the darwin-arm64 daemon artifact that PRs intentionally skip.
	const daemonJobs = isPullRequest ? ENV_PR_DAEMON_JOBS : ENV_DAEMON_JOBS;
	// Main pushes always run tests-mac independently of reuse, so PR reuse only requires Linux/daemon jobs.
	const requiredJobs = buildDaemons ? [...ENV_LINUX_TEST_JOBS, ...daemonJobs] : [...ENV_LINUX_TEST_JOBS];
	const releaseDaemonsMatrix = {
		include: isPullRequest ? ENV_RELEASE_DAEMON_LINUX : [...ENV_RELEASE_DAEMON_LINUX, ENV_RELEASE_DAEMON_DARWIN],
	};
	const { GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
	if (GITHUB_OUTPUT !== undefined && GITHUB_OUTPUT !== "") {
		appendFileSync(
			GITHUB_OUTPUT,
			[
				`build-daemons=${buildDaemons}`,
				`skip-mac=${skipMac}`,
				`required-jobs=${JSON.stringify(requiredJobs)}`,
				`release-daemons-matrix=${JSON.stringify(releaseDaemonsMatrix)}`,
			].join("\n") + "\n",
		);
	}
	if (GITHUB_STEP_SUMMARY !== undefined && GITHUB_STEP_SUMMARY !== "") {
		appendFileSync(GITHUB_STEP_SUMMARY, `Environment scope: build-daemons=${buildDaemons}, skip-mac=${skipMac}\n`);
	}
	console.log(JSON.stringify({ buildDaemons, skipMac, requiredJobs, releaseDaemonsMatrix, files }, null, 2));
}

if (import.meta.main) {
	try {
		const { values, positionals } = parseArgs({
			allowPositionals: true,
			options: {
				workflow: { type: "string", default: "ci" },
				event: { type: "string" },
				base: { type: "string" },
				head: { type: "string" },
				help: { type: "boolean", short: "h" },
			},
		});
		if (values.help === true) {
			console.log(help);
		} else {
			if (positionals.length > 0) {
				throw new Error(`Unexpected positional arguments: ${positionals.join(" ")}; use --help for usage`);
			}
			if (values.workflow !== "ci" && values.workflow !== "env") {
				throw new Error("Workflow must be ci or env");
			}
			const files = changedPaths({ ...values, workflow: values.workflow });
			if (values.workflow === "env") {
				reportEnvScope(files, values.event);
			} else {
				reportScope(files, values.event);
			}
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
