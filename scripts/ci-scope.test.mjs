import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { verifiedRun } from "./ci-reuse.mjs";

/**
 * @typedef {{ label: string; name: string; os: string; node: string; shard?: string; mode?: string }} MatrixJob
 * @typedef {{ docsOnly: boolean; files: string[]; matrix: { include: MatrixJob[] } }} ScopePlan
 * @typedef {{ status: number | null; stdout: string; stderr: string; output: string; summary: string }} InvokeResult
 * @typedef {{ id: number; run_attempt: number; event: string; conclusion: string; path: string; head_branch: string; head_sha: string; head_repository: { full_name: string } }} WorkflowRun
 * @typedef {{ name: string; conclusion: string; steps: { name: string; conclusion: string }[] }} WorkflowJob
 * @typedef {{ runs: WorkflowRun[]; jobs: WorkflowJob[]; total_count: number }} PushProof
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJson(text) {
	/** @type {unknown} */
	const parsed = JSON.parse(text);
	return parsed;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function expectRecord(value) {
	assert.ok(isRecord(value));
	return value;
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function expectArray(value) {
	assert.ok(Array.isArray(value));
	/** @type {unknown[]} */
	const items = value;
	return items;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function expectString(value) {
	assert.ok(typeof value === "string");
	return value;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function expectStringArray(value) {
	return expectArray(value).map(expectString);
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
function expectRecordArray(value) {
	return expectArray(value).map(expectRecord);
}

/**
 * @param {unknown} value
 * @returns {value is MatrixJob}
 */
function isMatrixJob(value) {
	return (
		isRecord(value) &&
		typeof value["label"] === "string" &&
		typeof value["name"] === "string" &&
		typeof value["os"] === "string" &&
		typeof value["node"] === "string" &&
		(value["shard"] === undefined || typeof value["shard"] === "string") &&
		(value["mode"] === undefined || typeof value["mode"] === "string")
	);
}

/**
 * @param {unknown} value
 * @returns {MatrixJob[]}
 */
function parseMatrixInclude(value) {
	return expectArray(value).map((entry) => {
		assert.ok(isMatrixJob(entry));
		return entry;
	});
}

/**
 * @param {string} text
 * @returns {ScopePlan}
 */
function parsePlan(text) {
	const parsed = expectRecord(parseJson(text));
	assert.ok(typeof parsed["docsOnly"] === "boolean");
	const matrix = expectRecord(parsed["matrix"]);
	return {
		docsOnly: parsed["docsOnly"],
		files: expectStringArray(parsed["files"]),
		matrix: { include: parseMatrixInclude(matrix["include"]) },
	};
}

/**
 * @param {string} output
 * @returns {Record<string, string>}
 */
function parseOutputs(output) {
	/** @type {Record<string, string>} */
	const outputs = {};
	for (const line of output.trim().split("\n")) {
		const eq = line.indexOf("=");
		assert.ok(eq !== -1, `invalid output line: ${line}`);
		outputs[line.slice(0, eq)] = line.slice(eq + 1);
	}
	return outputs;
}

/**
 * @param {Record<string, unknown>} doc
 * @param {string} name
 * @returns {Record<string, unknown>}
 */
function workflowJob(doc, name) {
	return expectRecord(expectRecord(doc["jobs"])[name]);
}

/**
 * @param {string} dir
 * @returns {string}
 */
function suiteForDir(dir) {
	if (dir === "evals") {
		return "coding-agent";
	}
	if (all.includes(dir)) {
		return dir;
	}
	return "other";
}

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = join(repoRoot, "scripts/ci-scope.mjs");
/** @type {unknown} */
const rawWorkflow = YAML.parse(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"));
const workflow = expectRecord(rawWorkflow);
/** @type {unknown} */
const rawEnvWorkflow = YAML.parse(readFileSync(join(repoRoot, ".github/workflows/env.yml"), "utf8"));
const envWorkflow = expectRecord(rawEnvWorkflow);
const repoName = "fitchmultz/pi";

/**
 * @param {string} sha
 * @param {"ci" | "env"} suite
 * @returns {PushProof}
 */
function successfulPush(sha, suite = "ci") {
	const gateName = `${suite}-gate`;
	const run = {
		id: suite === "ci" ? 72 : 92,
		run_attempt: suite === "ci" ? 2 : 1,
		event: "push",
		conclusion: "success",
		path: `.github/workflows/${suite}.yml`,
		head_branch: "main",
		head_sha: sha,
		head_repository: { full_name: repoName },
	};
	const firstStep = expectRecordArray(workflowJob(suite === "ci" ? workflow : envWorkflow, gateName)["steps"])[0];
	assert.ok(firstStep !== undefined);
	const step = expectString(firstStep["name"]).replace("${{ github.sha }}", sha);
	const gate = { name: gateName, conclusion: "success", steps: [{ name: step, conclusion: "success" }] };
	return { runs: [run], jobs: [gate], total_count: 1 };
}

/** @param {import("node:test").TestContext} t */
function createRepoFixture(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-scope-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });

	/** @param {string[]} args */
	const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");

	/**
	 * @param {string} relPath
	 * @param {string=} content
	 */
	const write = (relPath, content = "seed\n") => {
		const target = join(repo, relPath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
	/** @param {string} relPath */
	const remove = (relPath) => {
		unlinkSync(join(repo, relPath));
	};
	const commit = (message = "change") => {
		git("add", "-A");
		git("commit", "-q", "--allow-empty", "-m", message);
		return git("rev-parse", "HEAD");
	};

	write("packages/coding-agent/src/cli.ts", "export const v = 1;\n");
	write("README.md", "# pi\n");
	const base = commit("initial");

	writeFileSync(
		join(root, "gh"),
		`#!/bin/sh
case "$2" in
  'repos/${repoName}/actions/workflows/ci.yml/runs?event=push&branch=main&status=success') echo "$RUNS";;
  'repos/${repoName}/actions/runs/72/attempts/2/jobs?per_page=100') echo "$JOBS";;
  'repos/${repoName}/actions/workflows/env.yml/runs?event=push&branch=main&status=success') echo "$RUNS";;
  'repos/${repoName}/actions/runs/92/attempts/1/jobs?per_page=100') echo "$JOBS";;
  *) echo private-error >&2; exit 1;;
esac
`,
		{ mode: 0o755 },
	);
	let callId = 0;
	/**
	 * @param {readonly string[]} args
	 * @param {{ runs?: unknown; jobs?: unknown; total_count?: number; ref?: string }=} ci
	 * @returns {InvokeResult}
	 */
	const invoke = (args, ci = {}) => {
		callId += 1;
		const outputFile = join(root, `output-${callId}.txt`);
		const summaryFile = join(root, `summary-${callId}.md`);
		const result = spawnSync(process.execPath, [scriptPath, ...args], {
			cwd: repo,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${root}:${process.env["PATH"] ?? ""}`,
				GITHUB_REPOSITORY: repoName,
				GITHUB_REF: ci.ref ?? "",
				RUNS: JSON.stringify({ workflow_runs: ci.runs }),
				JOBS: JSON.stringify({ jobs: ci.jobs, total_count: ci.total_count }),
				GITHUB_OUTPUT: outputFile,
				GITHUB_STEP_SUMMARY: summaryFile,
			},
		});
		return {
			status: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
			output: existsSync(outputFile) ? readFileSync(outputFile, "utf8") : "",
			summary: existsSync(summaryFile) ? readFileSync(summaryFile, "utf8") : "",
		};
	};

	/**
	 * @param {string} before
	 * @param {string} head
	 * @param {{ runs?: unknown; jobs?: unknown; total_count?: number; ref?: string }=} ci
	 * @returns {InvokeResult}
	 */
	const push = (before, head, ci = successfulPush(before)) =>
		invoke(["--event", "push", "--base", before, "--head", head], ci);
	return { repo, git, write, remove, commit, base, invoke, push };
}

const all = ["coding-agent", "other", "durable", "chord", "roam"];
const allMac = ["coding-agent", "other", "durable", "chord"];
const roamShards = Array.from({ length: 10 }, (_, index) => `${index + 1}/10`);
const linuxLanes = [
	"coding-agent processes",
	"coding-agent vitest 1/2",
	"coding-agent vitest 2/2",
	"coding-agent scripts",
	"coding-agent performance",
	"other tui",
	"other vitest",
	"durable 1/2",
	"durable 2/2",
	"chord",
	"roam checks",
	"roam recipes",
	...roamShards.map((shard) => `roam ${shard}`),
];

/**
 * @param {InvokeResult} result
 * @param {readonly string[]} suites
 * @param {readonly string[]=} macSuites
 */
function assertPlanned(result, suites, macSuites = suites.filter((name) => name !== "roam")) {
	assert.equal(result.status, 0, result.stderr);
	const plan = parsePlan(result.stdout);
	const docsOnly = suites.length === 0 && macSuites.length === 0;
	assert.equal(plan.docsOnly, docsOnly);
	const outputs = parseOutputs(result.output);
	assert.equal(outputs["docs-only"], String(docsOnly));
	assert.equal(outputs["skip-matrix"], String(suites.length === 0));
	const runtime = suites.filter((name) => name !== "roam");
	assert.equal(outputs["runtime"], String(runtime.length > 0));
	const requiredJobsRaw = outputs["required-jobs"];
	const linuxMatrixRaw = outputs["linux-matrix"];
	const macMatrixRaw = outputs["mac-matrix"];
	assert.ok(requiredJobsRaw !== undefined && linuxMatrixRaw !== undefined && macMatrixRaw !== undefined);
	const linux = parseMatrixInclude(expectRecord(parseJson(linuxMatrixRaw))["include"]);
	const mac = parseMatrixInclude(expectRecord(parseJson(macMatrixRaw))["include"]);
	const required = linux.map((lane) => lane.label);
	if (runtime.length > 0) {
		required.push("mcp-conformance");
	}
	assert.deepEqual(expectStringArray(parseJson(requiredJobsRaw)), required);
	assert.deepEqual(
		mac.map((job) => job.label),
		macSuites.map((name) => `test (${name} / Node 26, macos)`),
	);
	assert.equal(outputs["run-mac"], String(macSuites.length > 0));
	assert.deepEqual(
		linux.map(({ name, mode, shard }) => [name, mode, shard].filter(Boolean).join(" ")),
		linuxLanes.filter((lane) => suites.some((name) => lane === name || lane.startsWith(`${name} `))),
	);
	for (const { name, mode, node, os, shard = "", label } of linux) {
		assert.equal(node, "26");
		assert.equal(os, "ubuntu-latest");
		assert.equal(
			label,
			`test (${[name, mode].filter(Boolean).join(" ")} / Node 26${shard === "" ? "" : `, ${shard}`})`,
		);
	}
	assert.deepEqual(plan.matrix.include, [...linux, ...mac]);
	assert.ok(
		mac.every(
			(job) => job.os === "macos-26" && job.node === "26" && job.mode === undefined && job.shard === undefined,
		),
	);
}

await test("PIF-365: shared macOS routing uses the selected suites and isolates worker dispatch", () => {
	/** @type {readonly (readonly [string, string])[]} */
	const targets = [
		["test", "linux"],
		["test-mac", "mac"],
	];
	for (const [id, platform] of targets) {
		const job = workflowJob(workflow, id);
		assert.equal(job["name"], "${{ matrix.label }}");
		assert.equal(expectRecord(job["strategy"])["matrix"], `\${{ fromJSON(needs.scope.outputs.${platform}-matrix) }}`);
	}
	const mac = workflowJob(workflow, "test-mac");
	assert.match(expectString(mac["if"]), /needs\.scope\.outputs\.run-mac == 'true'/);
	assert.equal(
		expectRecord(mac["with"])["suite"],
		"${{ github.event_name == 'pull_request' && needs.scope.outputs.mac-full == 'true' && format('{0}-full', matrix.name) || matrix.name }}",
	);
	assert.match(
		expectString(workflowJob(workflow, "mcp-conformance")["if"]),
		/needs\.scope\.outputs\.skip-runtime == 'false'/,
	);
	// Reused PR trees skip Linux and MCP, while main pushes still run selected macOS suites in full.
	assert.equal(
		expectRecord(workflowJob(workflow, "scope")["outputs"])["run-mac"],
		"${{ steps.scope.outputs.run-mac }}",
	);
	for (const [doc, job, file] of /** @type {const} */ ([
		[workflow, mac, "ci.yml"],
		[envWorkflow, workflowJob(envWorkflow, "tests-mac"), "env.yml"],
	])) {
		const runner = expectString(job["uses"]);
		assert.match(runner, /^fitchmultz\/\.github\/\.github\/workflows\/macos-run\.yml@[a-f0-9]{40}$/);
		assert.deepEqual(job["permissions"], { actions: "write", contents: "read", statuses: "read" });
		assert.equal(job["secrets"], undefined);
		const options = expectRecord(job["with"]);
		assert.equal(options["profile"], "macos-26");
		assert.equal(options["mode"], "hosted-first");
		assert.equal(options["workflow"], file);
		const worker = workflowJob(doc, "macos-worker");
		assert.equal(worker["uses"], runner.replace("macos-run.yml", "macos-worker.yml"));
		assert.equal(worker["if"], "github.event_name == 'workflow_dispatch' && inputs.mac_worker");
		assert.deepEqual(worker["permissions"], { contents: "read" });
		assert.equal(worker["secrets"], undefined);
		const jobs = Object.entries(expectRecord(doc["jobs"])).map(
			([id, value]) => /** @type {const} */ ([id, expectRecord(value)]),
		);
		assert.equal(jobs.filter(([, value]) => String(value["uses"]).includes("/macos-run.yml@")).length, 1);
		for (const [id, value] of jobs) {
			if (id !== "macos-worker") {
				assert.match(expectString(value["if"]), /!inputs\.mac_worker/, `${file}: ${id}`);
			}
		}
		const dispatch = expectRecord(expectRecord(doc["on"])["workflow_dispatch"]);
		const inputs = expectRecord(dispatch["inputs"]);
		assert.deepEqual(inputs["mac_worker"], { type: "boolean", default: false });
		for (const arg of ["sha", "profile", "suite", "event"]) {
			assert.deepEqual(inputs[`mac_${arg}`], { type: "string", default: "" });
			assert.equal(expectRecord(worker["with"])[arg], `\${{ inputs.mac_${arg} }}`);
		}
		const concurrency = expectRecord(doc["concurrency"]);
		assert.match(
			expectString(concurrency["group"]),
			/inputs\.mac_worker && format\('[^']+', inputs\.mac_sha, inputs\.mac_profile, inputs\.mac_suite\)/,
		);
		assert.equal(concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
	}
});

await test("scopes Linux and macOS independently, with narrower macOS coverage on PRs", (t) => {
	const f = createRepoFixture(t);
	let base = f.base;
	const macRunnerPaths = [
		"scripts/ci-mac.sh",
		"scripts/test-suite.sh",
		"scripts/build.mjs",
		"scripts/compile.mjs",
		"scripts/run-script.mjs",
		"scripts/package-files.mjs",
		"test.sh",
	];
	/** @type {readonly (readonly [string, readonly string[], readonly string[], (readonly string[])?])[]} */
	const pathCases = [
		["packages/coding-agent/src/core/agent-session.ts", ["coding-agent"], ["coding-agent"], []],
		["packages/evals/test/fixture.ts", ["coding-agent"], ["coding-agent"]],
		["packages/tui/src/tui.ts", ["coding-agent", "other"], ["coding-agent", "other"], []],
		["packages/agent/src/agent.ts", ["coding-agent", "other"], ["coding-agent", "other"], []],
		["apps/roam/src/page.ts", ["roam"], [], []],
		["apps/roam/package.json", ["roam"], [], []],
		["apps/roam/plugins/prompt/skills-form.tsx", ["roam"], [], []],
		["apps/roam/plugins/shell-env/registry-watch.ts", ["roam"], [], []],
		["apps/roam/plugins/shell-env/README.md", ["roam"], [], []],
		["packages/mcp/src/client.ts", ["coding-agent", "other", "roam"], []],
		["packages/ai/catalog/providers/openai.ts", ["coding-agent", "other", "durable", "roam"], []],
		["packages/codemode/src/runtime/host.ts", ["coding-agent", "other", "durable", "roam"], []],
		["packages/env/docs/platform-paths.json", ["other", "roam"], ["other"]],
		["packages/durable/src/index.ts", ["coding-agent", "other", "durable", "roam"], ["durable"], []],
		// env.yml owns Durable Node env/conformance macOS coverage on PRs.
		["packages/durable/src/env/node.ts", ["coding-agent", "other", "durable", "roam"], ["other", "durable"], []],
		[
			"packages/durable/src/testing/env-conformance.ts",
			["coding-agent", "other", "durable", "roam"],
			["other", "durable"],
			[],
		],
		["packages/chord/src/index.ts", all, ["chord"], []],
		["packages/schema/src/index.ts", all, []],
		["packages/telemetry/src/index.ts", all, []],
		["packages/coding-agent/package.json", all, ["coding-agent"]],
		["packages/ai/tsconfig.build.json", all, ["coding-agent"]],
		["packages/durable/tsconfig.build.json", all, ["coding-agent", "durable"]],
		["package.json", all, []],
		["package-lock.json", all, []],
		["tsconfig.json", all, []],
		["tsconfig.base.json", all, ["coding-agent"], ["coding-agent"]],
		["flake.nix", all, []],
		["nix/pi.nix", all, []],
		[".fitchhub/standards-record.json", all, [], []],
		[".oxlintrc.json", all, [], []],
		[".gitattributes", all, [], []],
		[".ignore", all, [], []],
		[".github/workflows/ci.yml", all, []],
		["scripts/ci-scope.mjs", all, []],
		["scripts/profile-coding-agent-node.mjs", all, [], []],
		["scripts/build-coding-agent-bundle.mjs", all, ["coding-agent"], ["coding-agent"]],
		["scripts/smoke-test-background-command-bundle.mjs", all, ["coding-agent"], ["coding-agent"]],
		["scripts/workspace-build.test.mjs", all, ["coding-agent"], ["coding-agent"]],
		["scripts/test-runner.test.mjs", all, ["coding-agent"], ["coding-agent"]],
		["scripts/test-runner-exec.mjs", all, ["coding-agent"], ["coding-agent"]],
		["scripts/test-runner-process.mjs", all, ["coding-agent"], ["coding-agent"]],
		...macRunnerPaths.map((path) => /** @type {const} */ ([path, all, allMac, allMac])),
		["dir with spaces/file\nnewline.ts", all, allMac],
	];
	for (const [path, linuxSuites, macSuites, prMacSuites] of pathCases) {
		f.write(path);
		const head = f.commit(`change ${path}`);
		const pushed = f.push(base, head);
		assertPlanned(pushed, linuxSuites, macSuites);
		assert.deepEqual(parsePlan(pushed.stdout).files, [path]);
		if (prMacSuites !== undefined) {
			const pr = f.invoke(["--event", "pull_request", "--base", base, "--head", head]);
			assertPlanned(pr, linuxSuites, prMacSuites);
			assert.equal(parseOutputs(pr.output)["mac-full"], String(macRunnerPaths.includes(path)), path);
		}
		base = head;
	}
});

await test("pull_request keeps both sides of a cross-package rename", (t) => {
	const f = createRepoFixture(t);
	f.remove("packages/coding-agent/src/cli.ts");
	f.write("packages/ai/src/moved.ts", "export const v = 1;\n");
	const head = f.commit();
	const renamed = f.invoke(["--event", "pull_request", "--base", f.base, "--head", head]);
	assertPlanned(renamed, ["coding-agent", "other", "durable", "roam"], []);
	assert.deepEqual(parsePlan(renamed.stdout).files.sort(), [
		"packages/ai/src/moved.ts",
		"packages/coding-agent/src/cli.ts",
	]);
});

await test("Darwin-sensitive PR paths select only their macOS suites and leave other paths to push or env CI", (t) => {
	const f = createRepoFixture(t);
	let base = f.base;
	/** @type {readonly (readonly [string, readonly string[], readonly string[]])[]} */
	const darwinPrCases = [
		["packages/tui/native/darwin/src/darwin-platform.m", ["coding-agent", "other"], ["other"]],
		["packages/tui/native/compat_c23.h", ["coding-agent", "other"], ["other"]],
		["packages/tui/test/native-c23-checks.ts", ["coding-agent", "other"], ["other"]],
		["packages/tui/src/native-platform.ts", ["coding-agent", "other"], ["other"]],
		["packages/tui/test/native-platform.test.ts", ["coding-agent", "other"], ["other"]],
		["packages/tui/src/wheel-scroll.ts", ["coding-agent", "other"], ["other"]],
		["packages/tui/src/terminal.ts", ["coding-agent", "other"], ["other"]],
		["packages/tui/src/alt-screen-search.ts", ["coding-agent", "other"], ["other"]],
		["packages/coding-agent/src/core/footer-data-provider.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/core/tools/local-shell.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/utils/fs-watch.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/utils/shell.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/utils/clipboard.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/utils/fork-update.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/utils/open-browser.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/utils/paths.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/utils/tools-manager.ts", ["coding-agent"], ["coding-agent"]],
		// PIF-497: The detached worker and its control regression tests exercise Darwin vnode watches.
		["packages/coding-agent/src/extensions/background-command/jobs.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/extensions/background-command/watch.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/src/extensions/restart/watch.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/test/background-command.test.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/test/footer-data-provider.test.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/test/footer-data-provider-reftable.test.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/test/footer-data-provider-watch.test.ts", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/test/suite/background-command-native-watch.test.ts", ["coding-agent"], ["coding-agent"]],
	];
	for (const [path, linuxSuites, macSuites] of darwinPrCases) {
		f.write(path);
		const head = f.commit(`pr ${path}`);
		const result = f.invoke(["--event", "pull_request", "--base", base, "--head", head]);
		assertPlanned(result, linuxSuites, macSuites);
		assert.equal(parseOutputs(result.output)["mac-full"], "false", path);
		base = head;
	}

	// Chord's Darwin watch runtime paths also exercise CLI consumer Mac checks on PRs and pushes;
	// unrelated Chord or test-only paths stay on the chord Mac lane alone.
	/** @type {readonly (readonly [string, readonly string[]])[]} */
	const chordDarwinCases = [
		["packages/chord/native/darwin/watch.c", ["coding-agent", "chord"]],
		["packages/chord/native/darwin/build.sh", ["coding-agent", "chord"]],
		["packages/chord/native/darwin/watch-arm64.node", ["coding-agent", "chord"]],
		["packages/chord/src/node/files/darwin-paths.ts", ["coding-agent", "chord"]],
		["packages/chord/src/node/files/index.ts", ["coding-agent", "chord"]],
		["packages/chord/native/darwin/test-kevent-fault.c", ["chord"]],
		["packages/chord/src/node/files/file-watcher.ts", ["chord"]],
		["packages/chord/test/node/files/darwin-paths.test.ts", ["chord"]],
		["packages/chord/test/node/files/darwin-vnode.test.ts", ["chord"]],
		["packages/chord/test/node/files/file-watcher.test.ts", ["chord"]],
		["packages/chord/src/node/workers/lock.ts", ["chord"]],
		["packages/chord/src/node/tui/actions.ts", ["chord"]],
	];
	for (const [path, macSuites] of chordDarwinCases) {
		f.write(path);
		const head = f.commit(`chord darwin ${path}`);
		const pr = f.invoke(["--event", "pull_request", "--base", base, "--head", head]);
		assertPlanned(pr, all, macSuites);
		assert.equal(parseOutputs(pr.output)["mac-full"], "false", path);
		const pushed = f.push(base, head);
		assertPlanned(pushed, all, macSuites);
		assert.equal(parseOutputs(pushed.output)["mac-full"], "true", path);
		base = head;
	}

	// Roam native watch plugins ride the existing chord Mac lane without expanding Linux suites or MCP.
	const roamMacChordPaths = [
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
	];
	for (const path of roamMacChordPaths) {
		f.write(path);
		const head = f.commit(`roam darwin ${path}`);
		const pr = f.invoke(["--event", "pull_request", "--base", base, "--head", head]);
		assertPlanned(pr, ["roam"], ["chord"]);
		assert.equal(parseOutputs(pr.output)["mac-full"], "false", path);
		const pushed = f.push(base, head);
		assertPlanned(pushed, ["roam"], ["chord"]);
		assert.equal(parseOutputs(pushed.output)["mac-full"], "true", path);
		base = head;
	}

	/** @type {readonly (readonly [string, readonly string[], readonly string[]])[]} */
	const nonDarwinPrCases = [
		["packages/env/src/index.ts", ["other", "roam"], ["other"]],
		// packages/env and durable Node env/conformance PR macOS coverage live in env.yml
		// so ci.yml does not queue duplicate other/durable Mac lanes.
		["packages/env/daemon/src/main.rs", ["other", "roam"], ["other"]],
		["packages/env/daemon/src/watch/macos.rs", ["other", "roam"], ["other"]],
		["packages/env/scripts/build-daemon.mjs", ["other", "roam"], ["other"]],
		["packages/env/src/ssh.ts", ["other", "roam"], ["other"]],
		["packages/durable/src/env/node-watch.ts", ["coding-agent", "other", "durable", "roam"], ["other", "durable"]],
		["packages/durable/src/env/decode.ts", ["coding-agent", "other", "durable", "roam"], ["other", "durable"]],
	];
	for (const [path, linuxSuites, pushMacSuites] of nonDarwinPrCases) {
		f.write(path);
		const head = f.commit(`non-darwin ${path}`);
		assertPlanned(f.invoke(["--event", "pull_request", "--base", base, "--head", head]), linuxSuites, []);
		assertPlanned(f.push(base, head), linuxSuites, pushMacSuites);
		base = head;
	}

	f.write("packages/tui/native/darwin/README.md", "# darwin\n");
	assertPlanned(f.invoke(["--event", "pull_request", "--base", base, "--head", f.commit("darwin readme")]), []);
});

await test("scoped changes still test every consuming workspace, including private and transitive consumers", (t) => {
	const f = createRepoFixture(t);
	const workspaces = ["packages", "apps"].flatMap((parent) =>
		readdirSync(join(repoRoot, parent))
			.filter((dir) => parent === "packages" || dir === "roam")
			.filter((dir) => existsSync(join(repoRoot, parent, dir, "package.json")))
			.map((dir) => {
				const pkg = expectRecord(parseJson(readFileSync(join(repoRoot, parent, dir, "package.json"), "utf8")));
				const deps = [
					...(isRecord(pkg["dependencies"]) ? Object.keys(pkg["dependencies"]) : []),
					...(isRecord(pkg["devDependencies"]) ? Object.keys(pkg["devDependencies"]) : []),
					...(isRecord(pkg["peerDependencies"]) ? Object.keys(pkg["peerDependencies"]) : []),
				];
				return { dir: `${parent}/${dir}`, name: expectString(pkg["name"]), deps, suite: suiteForDir(dir) };
			}),
	);
	let base = f.base;
	for (const changed of workspaces) {
		f.write(`${changed.dir}/src/change.ts`);
		const head = f.commit();
		const result = f.push(base, head);
		const jobs = parsePlan(result.stdout).matrix.include;
		const affected = new Set([changed]);
		for (const dependency of affected) {
			for (const consumer of workspaces) {
				if (consumer.deps.includes(dependency.name)) {
					affected.add(consumer);
				}
			}
		}
		for (const { suite, dir } of affected) {
			assert.ok(
				jobs.some((job) => job.name === suite),
				`${changed.dir} must exercise ${dir} (${suite})`,
			);
		}
		base = head;
	}
});

await test("marks pure documentation changes docsOnly=true while keeping workflow and schema changes docsOnly=false", (t) => {
	const f = createRepoFixture(t);
	f.write("AGENTS.override.md", "fork instructions\n");
	f.write("docs/sdk.md", "updated docs\n");
	f.write(".pi/notes/session.md", "note\n");
	f.write("packages/coding-agent/CHANGELOG.md", "entry\n");
	f.write("packages/coding-agent/FORK_CHANGELOG.md", "fork entry\n");
	const docsHead = f.commit("docs only");
	assertPlanned(f.invoke(["--event", "pull_request", "--base", f.base, "--head", docsHead]), []);

	/** @type {readonly (readonly [string, string, readonly string[], readonly string[]])[]} */
	const nonDocCases = [
		[".pi/extensions/prompt-url-widget.ts", "export default function () {}\n", all, allMac],
		["packages/coding-agent/schemas/settings.schema.json", "{}\n", ["coding-agent"], ["coding-agent"]],
		[".github/workflows/nix.yml", "name: Nix\n", all, []],
		["packages/coding-agent/README.md", "# coding-agent\n", ["coding-agent"], ["coding-agent"]],
		["packages/coding-agent/docs/tui.md", "updated tui docs\n", ["coding-agent"], ["coding-agent"]],
		["packages/chord/docs/tutorial/book.md", "updated tutorial\n", all, ["chord"]],
	];
	for (const [path, contents, linuxSuites, pushMacSuites] of nonDocCases) {
		const isolated = createRepoFixture(t);
		isolated.write(path, contents);
		const head = isolated.commit(`isolated ${path}`);
		assertPlanned(
			isolated.invoke(["--event", "pull_request", "--base", isolated.base, "--head", head]),
			linuxSuites,
			[],
		);
		assertPlanned(isolated.push(isolated.base, head), linuxSuites, pushMacSuites);
	}
});

await test("pull_request compares against merge-base so concurrent main runtime commits do not mask a PR fast path", (t) => {
	const f = createRepoFixture(t);
	f.git("checkout", "-q", "-b", "feature");
	f.write("packages/ai/src/provider-summary.ts", "export const ok = true;\n");
	f.write("packages/tui/README.md", "updated docs\n");
	const prHead = f.commit("isolated PR");

	f.git("checkout", "-q", f.base);
	f.write("packages/coding-agent/src/cli/launcher.ts", "export const mainChanged = true;\n");
	const mainHead = f.commit("main runtime commit");

	assertPlanned(
		f.invoke(["--event", "pull_request", "--base", mainHead, "--head", prHead]),
		["coding-agent", "other", "durable", "roam"],
		[],
	);
});

await test("PIF-365: coalesced pushes cover every first-parent change since verified main, including reverts and merges", (t) => {
	const f = createRepoFixture(t);
	f.write("scripts/unrelated.mjs");
	const baseline = f.commit();
	f.git("checkout", "-q", "-b", "topic");
	f.write("packages/ai/src/a.ts");
	f.write("packages/coding-agent/src/b.ts");
	const topic = f.commit();
	f.git("checkout", "-q", baseline);
	f.git("merge", "--no-ff", "-q", "-m", "merge topic", topic);
	f.remove("packages/ai/src/a.ts");
	const before = f.commit("revert");
	f.write("README.md", "docs");
	const head = f.commit();

	const ci = successfulPush(baseline);
	const [baseRun] = ci.runs;
	assert.ok(baseRun !== undefined);
	// GitHub order is not proof of ancestry. Neither an older green run nor a
	// green second parent may replace the nearest successful main baseline.
	ci.runs.unshift({ ...baseRun, head_sha: f.base }, { ...baseRun, head_sha: topic });
	const result = f.push(before, head, ci);
	assertPlanned(result, ["coding-agent", "other", "durable", "roam"], ["coding-agent"]);
	assert.deepEqual(parsePlan(result.stdout).files.sort(), [
		"README.md",
		"packages/ai/src/a.ts",
		"packages/coding-agent/src/b.ts",
	]);
	assert.match(result.summary, new RegExp(baseline));
	assertPlanned(f.push(before, head), [], []);
	assertPlanned(f.push(topic, head, ci), all, allMac);
	assertPlanned(f.push(baseline, head, successfulPush(before)), all, allMac);
});

await test("PIF-365: a green subset, stale proof, incomplete jobs or missing API access never starts a narrower range", (t) => {
	const f = createRepoFixture(t);
	f.write("README.md", "docs");
	const head = f.commit();
	const ci = successfulPush(f.base);
	const [run] = ci.runs;
	const [gate] = ci.jobs;
	assert.ok(run !== undefined && gate !== undefined);
	const [gateStep] = gate.steps;
	assert.ok(gateStep !== undefined);
	/** @type {readonly { runs?: unknown; jobs?: unknown; total_count?: number }[]} */
	const mismatches = [
		{ runs: [] },
		{ runs: [{ ...run, head_sha: head }] },
		{ runs: [{ ...run, event: "schedule" }] },
		{ runs: [{ ...run, event: "pull_request" }] },
		{ runs: [{ ...run, head_branch: "other" }] },
		{ runs: [{ ...run, path: ".github/workflows/env.yml" }] },
		{ runs: [{ ...run, head_repository: { full_name: "fork/pi" } }] },
		{ runs: [{ ...run, conclusion: "cancelled" }] },
		{ runs: [{ ...run, run_attempt: 1 }] },
		{ total_count: 2 },
		{ jobs: [gate, gate], total_count: 2 },
		{ jobs: [{ ...gate, conclusion: "failure" }] },
		{ jobs: [{ ...gate, steps: [{ name: "Verify required CI scope results", conclusion: "success" }] }] },
		{ jobs: [{ ...gate, steps: [{ ...gateStep, conclusion: "skipped" }] }] },
		{ jobs: successfulPush(head).jobs },
	];
	for (const mismatch of mismatches) {
		const result = f.push(f.base, head, { ...ci, ...mismatch });
		assertPlanned(result, all);
		assert.doesNotMatch(result.stdout + result.stderr + result.summary, /private-error/);
	}
});

await test("the nightly backstop selects all macOS suites without Linux, Roam, or MCP", (t) => {
	const f = createRepoFixture(t);
	assertPlanned(f.invoke(["--event", "schedule", "--base", "", "--head", f.base]), [], allMac);
	const outputs = expectRecord(workflowJob(workflow, "scope")["outputs"]);
	assert.equal(
		outputs["skip-matrix"],
		"${{ steps.scope.outputs.skip-matrix == 'true' || steps.reuse.outputs.verified == 'true' }}",
	);
	assert.equal(
		outputs["skip-runtime"],
		"${{ steps.scope.outputs.runtime == 'false' || steps.reuse.outputs.verified == 'true' }}",
	);
	assert.match(expectString(workflowJob(workflow, "test")["if"]), /needs\.scope\.outputs\.skip-matrix != 'true'/);
	assert.match(expectString(workflowJob(workflow, "test-mac")["if"]), /needs\.scope\.outputs\.run-mac == 'true'/);
	for (const job of ["build-check", "type-check", "package-install-check"]) {
		assert.equal(workflowJob(workflow, job)["if"], "${{ !inputs.mac_worker && github.event_name != 'schedule' }}");
	}
});

await test("fails closed on workflow_dispatch, empty diffs, initial-branch pushes, and missing base commits, and rejects invalid arguments", (t) => {
	const f = createRepoFixture(t);
	assertPlanned(f.invoke(["--event", "workflow_dispatch", "--base", "", "--head", f.base]), all, allMac);

	const emptyCommit = f.commit("empty");
	assertPlanned(f.push(f.base, emptyCommit), all, allMac);
	assertPlanned(f.invoke(["--event", "push", "--base", "0".repeat(40), "--head", emptyCommit]), all, allMac);
	assertPlanned(f.invoke(["--event", "push", "--base", "a".repeat(40), "--head", emptyCommit]), all, allMac);
	assertPlanned(f.invoke(["--event", "pull_request", "--base", "a".repeat(40), "--head", emptyCommit]), all, allMac);

	const helpResult = f.invoke(["--help"]);
	assert.equal(helpResult.status, 0);
	assert.match(helpResult.stdout, /Usage:/);

	for (const badArgs of [
		["--event", "release", "--base", f.base, "--head", emptyCommit],
		["--event", "push", "--base", "not-a-sha", "--head", emptyCommit],
		["--event", "push", "--base", f.base, "--head", "a".repeat(40)],
		["extra-positional", "--event", "workflow_dispatch"],
	]) {
		const bad = f.invoke(badArgs);
		assert.equal(bad.status, 1, `expected failure for ${JSON.stringify(badArgs)}`);
	}
});

await test("PEA-245: only reuse a green same-repo PR matrix for the exact push base, tree and required lanes", (t) => {
	const f = createRepoFixture(t);
	f.write("packages/ai/src/pending.ts");
	const base = f.commit("untested main change");
	f.write("packages/coding-agent/src/reuse.ts");
	f.write("apps/roam/src/reuse.ts");
	const head = f.commit();
	/** @param {InvokeResult} result */
	const requiredJobs = (result) => {
		const value = parseOutputs(result.output)["required-jobs"];
		assert.ok(value !== undefined);
		return expectStringArray(parseJson(value));
	};
	const labels = requiredJobs(f.push(base, head));
	const local = { full_name: repoName };
	const push = { repo: repoName, head, base, tree: f.git("rev-parse", "HEAD^{tree}") };
	const pr = {
		merged_at: "2026-12-11T21:28:27Z",
		merge_commit_sha: head,
		base: { ref: "main", repo: local },
		head: { sha: "tip", repo: local },
	};
	const run = {
		id: 42,
		run_attempt: 2,
		event: "pull_request",
		conclusion: "success",
		path: ".github/workflows/ci.yml",
		head_sha: "tip",
		head_repository: local,
	};
	const merge = { sha: "a".repeat(40), parents: [{ sha: base }, { sha: "tip" }], tree: { sha: push.tree } };
	const checkoutStep = expectRecordArray(workflowJob(workflow, "scope")["steps"]).find(
		(entry) => typeof entry["uses"] === "string" && entry["uses"].startsWith("actions/checkout@"),
	);
	assert.ok(checkoutStep !== undefined);
	const checkout = {
		name: expectString(checkoutStep["name"]).replace("${{ github.sha }}", merge.sha),
		conclusion: "success",
	};
	const post = { name: `Post ${checkout.name}`, conclusion: "success" };
	/** @type {{ name: string; conclusion: string; steps?: { name: string; conclusion: string }[] }} */
	const scope = { name: "scope", conclusion: "success", steps: [checkout, post] };
	const jobs = ["ci-gate", ...labels].map((name) => ({ name, conclusion: "success" }));
	const [gateJob, firstLane] = jobs;
	assert.ok(gateJob !== undefined && firstLane !== undefined);
	/**
	 * @param {{
	 *   pulls?: unknown[];
	 *   runs?: unknown[];
	 *   commit?: unknown;
	 *   lanes?: { name: string; conclusion: string }[];
	 *   scopes?: { name: string; conclusion: string; steps?: { name: string; conclusion: string }[] }[];
	 *   required?: string[];
	 * }=} options
	 */
	const verify = ({
		pulls = [pr],
		runs = [run],
		commit = merge,
		lanes = jobs,
		scopes = [scope],
		required = labels,
	} = {}) => {
		const attempt = [...scopes, ...lanes];
		/** @type {Record<string, unknown>} */
		const responses = {
			[`commits/${head}/pulls`]: pulls,
			"actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=tip": {
				total_count: runs.length,
				workflow_runs: runs,
			},
			[`git/commits/${merge.sha}`]: commit,
			"actions/runs/42/attempts/2/jobs?per_page=100": { total_count: attempt.length, jobs: attempt },
		};
		return verifiedRun({ ...push, labels: required }, (path) => responses[path]);
	};
	assert.deepEqual(verify(), { kind: "reuse", id: 42 });
	assert.deepEqual(verify({ lanes: jobs.slice(0, -1) }), { kind: "rerun", reason: "missing PR job: mcp-conformance" });
	const required = requiredJobs(f.push(base, head, successfulPush(f.base)));
	assert.deepEqual(verify({ required }), { kind: "rerun", reason: "missing PR job: test (other tui / Node 26)" });
	const complete = [gateJob, ...required.map((name) => ({ name, conclusion: "success" }))];
	assert.deepEqual(verify({ required, lanes: complete }), { kind: "reuse", id: 42 });
	for (const label of required) {
		const lanes = complete.filter((job) => job.name !== label);
		assert.deepEqual(verify({ required, lanes }), { kind: "rerun", reason: `missing PR job: ${label}` });
	}
	assert.deepEqual(verify({ lanes: [...jobs, { name: "other", conclusion: "success" }] }), { kind: "reuse", id: 42 });
	/** @type {readonly ({ name: string; conclusion: string }[] | undefined)[]} */
	const badStepLists = [
		undefined,
		[],
		[post],
		[checkout, checkout],
		[checkout, { ...checkout, name: `Checkout ${head}` }],
		[{ ...checkout, name: "Checkout" }],
		[{ ...checkout, name: `Checkout ${merge.sha}0` }],
		[{ ...checkout, name: `Checkout ${"g".repeat(40)}` }],
	];
	for (const steps of badStepLists) {
		assert.equal(
			verify({
				scopes: [steps === undefined ? { name: scope.name, conclusion: scope.conclusion } : { ...scope, steps }],
			}).kind,
			"rerun",
		);
	}
	for (const conclusion of ["skipped", "failure"]) {
		assert.equal(verify({ scopes: [{ ...scope, conclusion }] }).kind, "rerun");
		assert.equal(verify({ scopes: [{ ...scope, steps: [{ ...checkout, conclusion }, post] }] }).kind, "rerun");
	}
	assert.deepEqual(verify({ lanes: [gateJob, ...jobs.slice(2)] }), {
		kind: "rerun",
		reason: "missing PR job: test (coding-agent processes / Node 26)",
	});
	assert.deepEqual(verify({ lanes: jobs.with(1, { ...firstLane, conclusion: "skipped" }) }), {
		kind: "rerun",
		reason: "PR job did not pass: test (coding-agent processes / Node 26)",
	});
	const mismatches = [
		{ pulls: [] },
		{ pulls: [pr, pr] },
		{ pulls: [{ ...pr, merge_commit_sha: "elsewhere" }] },
		{ pulls: [{ ...pr, head: { sha: "tip", repo: { full_name: "fork/pi" } } }] },
		{ runs: [run, run] },
		{ runs: [{ ...run, conclusion: "failure" }] },
		{ runs: [{ ...run, id: undefined }] },
		{ runs: [{ ...run, run_attempt: undefined }] },
		{ runs: [{ ...run, head_repository: { full_name: "fork/pi" } }] },
		{ runs: [{ ...run, event: "workflow_dispatch" }] },
		{ scopes: [] },
		{ scopes: [scope, scope] },
		{ commit: { ...merge, sha: head } },
		{ commit: { ...merge, tree: { sha: "different" } } },
		{ commit: { ...merge, parents: [{ sha: "stale" }, { sha: "tip" }] } },
		{ commit: { ...merge, parents: [{ sha: base }, { sha: "other" }] } },
		{ lanes: jobs.slice(1) },
		{ lanes: [...jobs, firstLane] },
	];
	for (const mismatch of mismatches) {
		assert.equal(verify(mismatch).kind, "rerun");
	}
});

await test("matrix fallback writes one summary reason without exposing GitHub command output", (t) => {
	const f = createRepoFixture(t);
	const head = f.commit();
	const summary = join(f.repo, "summary");
	const output = join(f.repo, "output");
	const gh = join(f.repo, "gh");
	/** @type {readonly (readonly [string, string])[]} */
	const fallbackCases = [
		["echo '[]'", "no PR associated with this push"],
		["echo private-body; echo private-error >&2; exit 1", "could not read GitHub API: associated pull requests"],
	];
	for (const [script, reason] of fallbackCases) {
		writeFileSync(gh, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		writeFileSync(summary, "");
		const result = spawnSync(process.execPath, [join(repoRoot, "scripts/ci-reuse.mjs")], {
			cwd: f.repo,
			encoding: "utf8",
			env: {
				PATH: `${f.repo}:${process.env["PATH"] ?? ""}`,
				GITHUB_STEP_SUMMARY: summary,
				GITHUB_OUTPUT: output,
				GITHUB_REPOSITORY: "fitchmultz/pi",
				GITHUB_SHA: head,
				BASE: f.base,
				REQUIRED_JOBS: '["test"]',
			},
		});
		assert.equal(result.status, 0);
		assert.equal(readFileSync(summary, "utf8"), `Running matrix: ${reason}.\n`);
		assert.equal(result.stdout + result.stderr, "");
		assert.equal(existsSync(output), false);
	}
});

await test("ci-gate requires scope and macOS nightly and rejects unexpected skips on every other event", () => {
	const [step] = expectRecordArray(workflowJob(workflow, "ci-gate")["steps"]);
	assert.ok(step !== undefined);
	const gate = expectString(step["run"]);
	const linux = ["BUILD_CHECK_RESULT", "TYPE_CHECK_RESULT", "PACKAGE_INSTALL_RESULT", "TEST_RESULT", "MCP_RESULT"];
	const required = ["SCOPE_RESULT", "MAC_TEST_RESULT"];
	for (const event of ["schedule", "push", "pull_request", "workflow_dispatch"]) {
		const scheduled = event === "schedule";
		const env = {
			GITHUB_EVENT_NAME: event,
			SKIP_RUNTIME: String(scheduled),
			SKIP_MATRIX: String(scheduled),
			RUN_MAC: "true",
			...Object.fromEntries(linux.map((job) => [job, scheduled ? "skipped" : "success"])),
			...Object.fromEntries(required.map((job) => [job, "success"])),
		};
		/** @param {Record<string, string>} changes */
		const check = (changes) => spawnSync("bash", ["-c", gate], { env: { ...env, ...changes } }).status;
		assert.equal(check({}), 0, event);
		if (scheduled) {
			assert.equal(check({ RUN_MAC: "false", MAC_TEST_RESULT: "skipped" }), 1);
		}
		for (const job of [...linux, ...required]) {
			assert.equal(check({ [job]: "failure" }), 1, `${event}: ${job}`);
		}
		for (const job of scheduled ? required : linux) {
			assert.equal(check({ [job]: "skipped" }), 1, `${event}: ${job}`);
		}
	}
});

await test("ci-gate accepts a verified matrix skip and independent macOS skip while requiring push checks", () => {
	const gateJob = workflowJob(workflow, "ci-gate");
	const firstStep = expectRecordArray(gateJob["steps"])[0];
	assert.ok(firstStep !== undefined);
	const gate = expectString(firstStep["run"]);
	/** @param {Record<string, string>} changes */
	const check = (changes) =>
		spawnSync("bash", ["-c", gate], {
			env: {
				GITHUB_EVENT_NAME: "push",
				SCOPE_RESULT: "success",
				BUILD_CHECK_RESULT: "success",
				MCP_RESULT: "success",
				TYPE_CHECK_RESULT: "success",
				PACKAGE_INSTALL_RESULT: "success",
				SKIP_RUNTIME: "true",
				RUN_MAC: "false",
				SKIP_MATRIX: "true",
				TEST_RESULT: "skipped",
				MAC_TEST_RESULT: "skipped",
				...changes,
			},
		}).status;
	assert.equal(check({}), 0);
	for (const [job, variable] of Object.entries({
		"build-check": "BUILD_CHECK_RESULT",
		"type-check": "TYPE_CHECK_RESULT",
		"package-install-check": "PACKAGE_INSTALL_RESULT",
	})) {
		assert.ok(expectStringArray(gateJob["needs"]).includes(job));
		assert.equal(expectRecord(firstStep["env"])[variable], `\${{ needs.${job}.result }}`);
		for (const result of ["failure", "cancelled", "skipped"]) {
			assert.equal(check({ [variable]: result }), 1);
		}
	}
	assert.ok(expectStringArray(gateJob["needs"]).includes("test-mac"));
	assert.equal(expectRecord(firstStep["env"])["MAC_TEST_RESULT"], "${{ needs.test-mac.result }}");
	assert.equal(check({ MCP_RESULT: "skipped" }), 0);
	// Pi Roam-only changes require every Linux shard but no runtime suites or MCP.
	assert.equal(check({ SKIP_MATRIX: "false", TEST_RESULT: "success", MCP_RESULT: "skipped" }), 0);
	assert.equal(check({ SKIP_MATRIX: "false", TEST_RESULT: "failure", MCP_RESULT: "skipped" }), 1);
	// Roam native watch changes also require the macOS chord lane while keeping MCP skipped.
	const roamWithMac = { SKIP_MATRIX: "false", RUN_MAC: "true", TEST_RESULT: "success", MCP_RESULT: "skipped" };
	assert.equal(check({ ...roamWithMac, MAC_TEST_RESULT: "success" }), 0);
	assert.equal(check(roamWithMac), 1);
	// Platform-independent JS changes require Linux + MCP while allowing test-mac to skip.
	const linuxOnly = { SKIP_MATRIX: "false", SKIP_RUNTIME: "false", TEST_RESULT: "success" };
	assert.equal(check(linuxOnly), 0);
	assert.equal(check({ ...linuxOnly, MCP_RESULT: "skipped" }), 1);
	assert.equal(check({ ...linuxOnly, MAC_TEST_RESULT: "failure" }), 1);
	for (const changes of [
		{ SCOPE_RESULT: "failure" },
		{ MCP_RESULT: "failure" },
		{ SKIP_MATRIX: "false" },
		{ TEST_RESULT: "cancelled" },
	]) {
		assert.equal(check(changes), 1);
	}

	// Reused Linux PR pushes still require full macOS when affected macOS suites exist.
	const reuseLinux = { RUN_MAC: "true", MCP_RESULT: "skipped" };
	assert.equal(check(reuseLinux), 1);
	assert.equal(check({ ...reuseLinux, MAC_TEST_RESULT: "success" }), 0);

	const hosted = {
		SKIP_MATRIX: "false",
		SKIP_RUNTIME: "false",
		RUN_MAC: "true",
		TEST_RESULT: "success",
		MAC_TEST_RESULT: "success",
	};
	assert.equal(check({ ...hosted, MCP_RESULT: "skipped" }), 1);
	assert.equal(check(hosted), 0);
	for (const result of ["failure", "cancelled", "skipped"]) {
		assert.equal(check({ ...hosted, MAC_TEST_RESULT: result }), 1);
	}
});

await test("env workflow scopes daemon builds and macOS tests on PRs, keeps full coverage on main, and validates env-gate", (t) => {
	const f = createRepoFixture(t);
	const envLinuxTestJobs = ["tests (ubuntu-latest)", "tests (ubuntu-24.04-arm)"];
	const envPrDaemonJobs = [
		"check",
		"release-daemons (ubuntu-latest, linux-x64)",
		"release-daemons (ubuntu-24.04-arm, linux-arm64)",
	];
	const envAllDaemonJobs = [...envPrDaemonJobs, "release-daemons (macos-latest, darwin-arm64)"];
	const envLinuxDaemonsMatrix = [
		{ os: "ubuntu-latest", name: "linux-x64" },
		{ os: "ubuntu-24.04-arm", name: "linux-arm64" },
	];
	const envAllDaemonsMatrix = [...envLinuxDaemonsMatrix, { os: "macos-latest", name: "darwin-arm64" }];
	/**
	 * @param {InvokeResult} result
	 * @param {{ buildDaemons: boolean; skipMac?: boolean; includeDarwin?: boolean }} expected
	 */
	const assertEnvPlanned = (result, { buildDaemons, skipMac = false, includeDarwin = true }) => {
		assert.equal(result.status, 0, result.stderr);
		const outputs = parseOutputs(result.output);
		assert.equal(outputs["build-daemons"], String(buildDaemons));
		assert.equal(outputs["skip-mac"], String(skipMac));
		const requiredRaw = outputs["required-jobs"];
		const matrixRaw = outputs["release-daemons-matrix"];
		assert.ok(requiredRaw !== undefined && matrixRaw !== undefined);
		const daemonJobs = includeDarwin ? envAllDaemonJobs : envPrDaemonJobs;
		assert.deepEqual(
			expectStringArray(parseJson(requiredRaw)),
			buildDaemons ? [...envLinuxTestJobs, ...daemonJobs] : envLinuxTestJobs,
		);
		assert.deepEqual(
			expectRecord(parseJson(matrixRaw))["include"],
			includeDarwin ? envAllDaemonsMatrix : envLinuxDaemonsMatrix,
		);
	};

	// workflow_dispatch and missing history fail closed to building daemons and running macOS.
	assertEnvPlanned(f.invoke(["--workflow", "env", "--event", "workflow_dispatch", "--base", "", "--head", f.base]), {
		buildDaemons: true,
		skipMac: false,
		includeDarwin: true,
	});
	assertEnvPlanned(f.invoke(["--workflow", "env", "--event", "push", "--base", "0".repeat(40), "--head", f.base]), {
		buildDaemons: true,
		skipMac: false,
		includeDarwin: true,
	});

	// Durable Node env PRs skip release daemon builds but still run macOS tests.
	f.write("packages/durable/src/env/node.ts", "export const durable = 1;\n");
	const durableCommit = f.commit("durable env change");
	assertEnvPlanned(
		f.invoke(["--workflow", "env", "--event", "pull_request", "--base", f.base, "--head", durableCommit]),
		{ buildDaemons: false, skipMac: false, includeDarwin: false },
	);

	// Verified env-gate baseline on main lets a Durable-only push skip daemons while keeping macOS.
	assertEnvPlanned(
		f.invoke(["--workflow", "env", "--event", "push", "--base", f.base, "--head", durableCommit], {
			...successfulPush(f.base, "env"),
			ref: "refs/heads/main",
		}),
		{ buildDaemons: false, skipMac: false, includeDarwin: true },
	);

	// Without a verified env-gate baseline (e.g. first run or missing API proof), push fails closed to build-daemons=true.
	assertEnvPlanned(
		f.invoke(["--workflow", "env", "--event", "push", "--base", f.base, "--head", durableCommit], {
			runs: [],
			jobs: [],
			total_count: 0,
			ref: "refs/heads/main",
		}),
		{ buildDaemons: true, skipMac: false, includeDarwin: true },
	);

	// A durable-env-* branch push always fails closed to build-daemons=true.
	assertEnvPlanned(
		f.invoke(["--workflow", "env", "--event", "push", "--base", f.base, "--head", durableCommit], {
			...successfulPush(f.base, "env"),
			ref: "refs/heads/durable-env-exp",
		}),
		{ buildDaemons: true, skipMac: false, includeDarwin: true },
	);

	// Non-Darwin helper PRs (e.g. apt-get) skip both daemons and macOS tests on PRs.
	f.write("scripts/ci-apt-get.sh", "#!/bin/sh\n");
	const aptCommit = f.commit("apt helper");
	assertEnvPlanned(
		f.invoke(["--workflow", "env", "--event", "pull_request", "--base", durableCommit, "--head", aptCommit]),
		{ buildDaemons: false, skipMac: true, includeDarwin: false },
	);

	// Replaced pending daemon push followed by a Durable-only push must still build daemons cumulatively since the verified baseline!
	f.write("packages/env/daemon/src/main.rs", "fn main() {}\n");
	const daemonPush = f.commit("daemon push");
	f.write("packages/durable/src/env/node.ts", "export const durable = 2;\n");
	const followUpDurablePush = f.commit("durable follow-up");
	assertEnvPlanned(
		f.invoke(["--workflow", "env", "--event", "push", "--base", daemonPush, "--head", followUpDurablePush], {
			...successfulPush(aptCommit, "env"),
			ref: "refs/heads/main",
		}),
		{ buildDaemons: true, skipMac: false, includeDarwin: true },
	);

	const pathGroups = [
		{
			pr: { buildDaemons: false, skipMac: true },
			fullPush: true,
			paths: ["packages/env/src/index.ts", "packages/env/docs/protocol.md", "packages/env/test/env.test.ts"],
		},
		{
			pr: { buildDaemons: false, skipMac: false },
			paths: [
				"packages/env/src/ssh.ts",
				"packages/env/src/paths.ts",
				"packages/env/test/native-watch-macos.test.ts",
				"packages/durable/src/testing/env-conformance.ts",
				"packages/durable/test/env-node-watch-fallback.test.ts",
				"scripts/ci-mac.sh",
			],
		},
		{
			pr: { buildDaemons: true, skipMac: false },
			paths: [
				"packages/env/daemon/src/main.rs",
				"packages/env/daemon/src/watch/macos.rs",
				"packages/env/daemon/Cargo.toml",
				"packages/env/scripts/build-daemon.mjs",
				"packages/env/package.json",
				".github/workflows/env.yml",
				".github/workflows/env-daemons.yml",
			],
		},
	];
	let base = followUpDurablePush;
	for (const { paths, pr, fullPush } of pathGroups) {
		for (const path of paths) {
			f.write(path, "changed\n");
			const head = f.commit(`change ${path}`);
			assertEnvPlanned(f.invoke(["--workflow", "env", "--event", "pull_request", "--base", base, "--head", head]), {
				...pr,
				includeDarwin: false,
			});
			if (fullPush === true) {
				assertEnvPlanned(
					f.invoke(["--workflow", "env", "--event", "push", "--base", base, "--head", head], {
						...successfulPush(base, "env"),
						ref: "refs/heads/main",
					}),
					{ buildDaemons: true },
				);
			}
			base = head;
		}
	}

	// Verify env.yml pins env-daemons.yml to the immutable commit SHA, omits darwin-arm64 on pull_request, and gates Mac jobs on skip-mac.
	const envScopeOutputs = expectRecord(workflowJob(envWorkflow, "scope")["outputs"]);
	assert.equal(envScopeOutputs["skip-mac"], "${{ steps.scope.outputs.skip-mac }}");
	const envMac = workflowJob(envWorkflow, "tests-mac");
	assert.match(expectString(envMac["if"]), /needs\.scope\.outputs\.skip-mac != 'true'/);
	assert.equal(expectRecord(envMac["with"])["suite"], "env");
	const daemonsJob = workflowJob(envWorkflow, "daemons");
	assert.equal(expectRecord(daemonsJob["with"])["ref"], "${{ github.sha }}");
	assert.equal(expectRecord(daemonsJob["with"])["include-darwin"], "${{ github.event_name != 'pull_request' }}");
	assert.equal(
		expectRecord(workflowJob(envWorkflow, "release-daemons")["strategy"])["matrix"],
		"${{ fromJSON(needs.scope.outputs.release-daemons-matrix) }}",
	);
	const packStep = expectRecordArray(workflowJob(envWorkflow, "check")["steps"]).find(
		(entry) => entry["name"] === "Check the pi-env package contents",
	);
	assert.ok(packStep !== undefined);
	assert.equal(expectRecord(packStep["env"])["INCLUDE_DARWIN"], "${{ github.event_name != 'pull_request' }}");

	/** @type {unknown} */
	const rawEnvDaemonsWorkflow = YAML.parse(readFileSync(join(repoRoot, ".github/workflows/env-daemons.yml"), "utf8"));
	const envDaemonsWorkflow = expectRecord(rawEnvDaemonsWorkflow);
	const envDaemonsBuild = workflowJob(envDaemonsWorkflow, "build");
	assert.equal(expectRecord(envDaemonsBuild["strategy"])["fail-fast"], false);
	const envDaemonsMatrixExpr = expectString(expectRecord(envDaemonsBuild["strategy"])["matrix"]);
	assert.doesNotMatch(envDaemonsMatrixExpr, /&&\s*''\s*\|\|/);
	assert.match(
		envDaemonsMatrixExpr,
		/!=\s*'false'\s*&&\s*',\{"runner":"macos-latest","target":"aarch64-apple-darwin","name":"darwin-arm64"\}'\s*\|\|\s*''/,
	);
	const envDaemonsCheckout = expectRecordArray(envDaemonsBuild["steps"])[0];
	assert.ok(envDaemonsCheckout !== undefined);
	assert.equal(expectRecord(envDaemonsCheckout["with"])["ref"], "${{ inputs.ref }}");
	const envDaemonsUpload = expectRecordArray(envDaemonsBuild["steps"]).find((entry) => entry["name"] === "Upload");
	assert.ok(envDaemonsUpload !== undefined);
	assert.equal(
		expectRecord(envDaemonsUpload["with"])["retention-days"],
		"${{ (github.ref_type == 'tag' || inputs.stamp == true) && 14 || 3 }}",
	);

	// Verify env.yml's env-gate script enforces every required/skippable job state.
	const envGateStep = expectRecordArray(workflowJob(envWorkflow, "env-gate")["steps"])[0];
	assert.ok(envGateStep !== undefined);
	assert.equal(envGateStep["name"], "Verify cumulative Environments through ${{ github.sha }}");
	const envGate = expectString(envGateStep["run"]);
	/** @param {Record<string, string>} changes */
	const checkEnvGate = (changes) =>
		spawnSync("bash", ["-c", envGate], {
			env: {
				SCOPE_RESULT: "success",
				SKIP: "false",
				SKIP_MAC: "false",
				BUILD_DAEMONS: "true",
				DAEMONS_RESULT: "success",
				CHECK_RESULT: "success",
				RELEASE_DAEMONS_RESULT: "success",
				MAC_ROUTE: "hosted-passed",
				TESTS_RESULT: "success",
				TESTS_MAC_RESULT: "success",
				...changes,
			},
		}).status;
	assert.equal(checkEnvGate({}), 0);
	assert.equal(expectRecord(envGateStep["env"])["MAC_ROUTE"], "${{ needs.tests-mac.outputs.route }}");
	assert.equal(checkEnvGate({ MAC_ROUTE: "local-passed" }), 0);
	const noDaemons = { DAEMONS_RESULT: "skipped", CHECK_RESULT: "skipped", RELEASE_DAEMONS_RESULT: "skipped" };
	const skipDaemons = { ...noDaemons, BUILD_DAEMONS: "false" };
	const skipMac = { SKIP_MAC: "true", TESTS_MAC_RESULT: "skipped", MAC_ROUTE: "" };
	assert.equal(checkEnvGate(skipDaemons), 0);
	assert.equal(checkEnvGate({ ...skipDaemons, ...skipMac }), 0);
	// Main pushes reusing Linux results still require tests-mac when skip-mac is false.
	const reuseLinux = { ...noDaemons, SKIP: "true", TESTS_RESULT: "skipped" };
	assert.equal(checkEnvGate(reuseLinux), 0);
	assert.equal(checkEnvGate({ ...reuseLinux, TESTS_MAC_RESULT: "skipped" }), 1);
	assert.equal(checkEnvGate({ ...reuseLinux, ...skipMac }), 0);
	for (const bad of [
		{ SCOPE_RESULT: "failure" },
		{ DAEMONS_RESULT: "skipped" },
		{ CHECK_RESULT: "skipped" },
		{ RELEASE_DAEMONS_RESULT: "skipped" },
		{ MAC_ROUTE: "" },
		{ TESTS_RESULT: "skipped" },
		{ TESTS_MAC_RESULT: "skipped" },
		{ SKIP_MAC: "true", TESTS_MAC_RESULT: "failure" },
		{ ...skipDaemons, DAEMONS_RESULT: "failure" },
	]) {
		assert.equal(checkEnvGate(bad), 1, JSON.stringify(bad));
	}
});

await test("Nix builds Linux only on PRs and includes macOS on pushes and manual runs", (t) => {
	const f = createRepoFixture(t);
	f.write("nix/model-catalog.json", '{"revision":"fixture"}');
	// The catalog refresh is unrelated to platform selection and can contact the network.
	f.write("scripts/update-model-catalog-pin.mjs", "");
	const output = join(f.repo, "nix-output");
	/** @type {unknown} */
	const raw = YAML.parse(readFileSync(join(repoRoot, ".github/workflows/nix.yml"), "utf8"));
	const nix = expectRecord(raw);
	assert.equal(
		expectRecord(workflowJob(nix, "build")["strategy"])["matrix"],
		"${{ fromJSON(needs.pin.outputs.matrix) }}",
	);
	const pin = expectRecordArray(workflowJob(nix, "pin")["steps"]).find((step) => step["id"] === "pin");
	assert.ok(pin !== undefined);
	const linux = ["x86_64-linux", "aarch64-linux"];
	for (const [event, refType] of [
		["pull_request", "branch"],
		["push", "branch"],
		["push", "tag"],
		["workflow_dispatch", "branch"],
	]) {
		writeFileSync(output, "");
		execFileSync("bash", ["-c", expectString(pin["run"])], {
			cwd: f.repo,
			env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_REF_TYPE: refType, GITHUB_OUTPUT: output },
		});
		const matrix = parseOutputs(readFileSync(output, "utf8"))["matrix"];
		assert.ok(matrix !== undefined);
		const jobs = expectRecordArray(expectRecord(parseJson(matrix))["include"]);
		assert.deepEqual(
			jobs.map((job) => job["system"]),
			event === "pull_request" ? linux : [...linux, "aarch64-darwin"],
		);
	}
});

await test("Roam and the main CI workflow use the same daemon cache inputs", () => {
	/** @type {unknown} */
	const roam = YAML.parse(readFileSync(join(repoRoot, ".github/workflows/pi-roam-tests.yml"), "utf8"));
	const restore = expectRecordArray(workflowJob(expectRecord(roam), "test")["steps"]).find(
		(step) => step["name"] === "Restore the pi-env daemon",
	);
	assert.ok(restore !== undefined);
	const key = expectString(expectRecord(restore["with"])["key"]);
	const ciKeys = Object.values(expectRecord(workflow["jobs"])).flatMap((job) => {
		const { steps } = expectRecord(job);
		return steps === undefined
			? []
			: expectRecordArray(steps).flatMap((step) => {
					const withArgs = step["with"];
					if (!isRecord(withArgs) || withArgs["path"] !== "~/.cache/pi-env-daemon") {
						return [];
					}
					return [expectString(withArgs["key"])];
				});
	});
	assert.ok(ciKeys.length > 0);
	assert.ok(ciKeys.every((ciKey) => ciKey === key));
	assert.ok(key.includes("'packages/env/daemon/.cargo/config.toml'"));
});

await test("every Linux apt-get step in ci.yml and env.yml configures backup DNS resolvers beforehand", () => {
	for (const workflowFile of [".github/workflows/ci.yml", ".github/workflows/env.yml"]) {
		/** @type {unknown} */
		const rawParsed = YAML.parse(readFileSync(join(repoRoot, workflowFile), "utf8"));
		const parsed = expectRecord(rawParsed);
		const jobs = parsed["jobs"] === undefined ? {} : expectRecord(parsed["jobs"]);
		for (const [jobName, rawJob] of Object.entries(jobs)) {
			const job = expectRecord(rawJob);
			const steps = job["steps"] === undefined ? [] : expectRecordArray(job["steps"]);
			for (let index = 0; index < steps.length; index += 1) {
				const step = steps[index];
				assert.ok(step !== undefined);
				if (typeof step["run"] !== "string" || !step["run"].includes("apt-get")) {
					continue;
				}
				const prior = steps.slice(0, index);
				const dnsStep = prior.findLast(
					(candidate) =>
						typeof candidate["uses"] === "string" &&
						/^fitchmultz\/\.github\/\.github\/actions\/setup-linux-dns@[a-f0-9]{40}$/.test(candidate["uses"]),
				);
				const stepLabel = typeof step["name"] === "string" && step["name"] !== "" ? step["name"] : `#${index}`;
				assert.ok(
					dnsStep,
					`${workflowFile} jobs.${jobName} step "${stepLabel}" runs apt-get without setup-linux-dns`,
				);
				assert.equal(
					dnsStep["if"] ?? null,
					step["if"] ?? null,
					`${workflowFile} jobs.${jobName} setup-linux-dns condition must match "${stepLabel}"`,
				);
			}
		}
	}
});

await test("scripts/ci-mac.sh lists only existing test files and covers Darwin watch regressions", () => {
	const script = readFileSync(join(repoRoot, "scripts/ci-mac.sh"), "utf8");
	const paths = [...script.matchAll(/(?:packages\/[^\s\\"]+|scripts\/[^\s\\"]+|plugins\/[^\s\\"]+)\.test\.m?ts/g)].map(
		([match]) => (match.startsWith("plugins/") ? `apps/roam/${match}` : match),
	);
	assert.ok(paths.length > 0);
	for (const rel of paths) {
		assert.ok(existsSync(join(repoRoot, rel)), `missing test referenced by scripts/ci-mac.sh: ${rel}`);
	}
	for (const required of [
		"packages/coding-agent/test/footer-data-provider.test.ts",
		"packages/coding-agent/test/footer-data-provider-reftable.test.ts",
		"packages/coding-agent/test/footer-data-provider-watch.test.ts",
		"packages/chord/test/node/files/darwin-paths.test.ts",
		"apps/roam/plugins/shell-env/test/env-watch.test.ts",
		"apps/roam/plugins/shell-env/test/server.test.ts",
		"apps/roam/plugins/prompt/test/instruction-reader.test.ts",
		"apps/roam/plugins/prompt/test/loads.test.ts",
		"apps/roam/plugins/prompt/test/shared-project-context.test.ts",
	]) {
		assert.ok(paths.includes(required), `scripts/ci-mac.sh must cover ${required}`);
	}
});
