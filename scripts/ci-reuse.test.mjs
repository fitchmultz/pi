import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifiedBaseline, verifiedRun } from "./ci-reuse.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = join(repoRoot, "scripts/ci-reuse.mjs");
const repoName = "fitchmultz/pi";

/**
 * @param {string} sha
 * @param {string} base
 * @param {string} tree
 * @param {string} tip
 */
function envFixture(sha, base, tree, tip) {
	const local = { full_name: repoName };
	const mergeSha = "b".repeat(40);
	const pr = {
		merged_at: "2026-12-28T10:00:00Z",
		merge_commit_sha: sha,
		base: { ref: "main", repo: local },
		head: { sha: tip, repo: local },
	};
	const run = {
		id: 91,
		run_attempt: 1,
		event: "pull_request",
		conclusion: "success",
		path: ".github/workflows/env.yml",
		head_sha: tip,
		head_repository: local,
	};
	const merge = {
		sha: mergeSha,
		parents: [{ sha: base }, { sha: tip }],
		tree: { sha: tree },
	};
	const scope = {
		name: "scope",
		conclusion: "success",
		steps: [{ name: `Checkout ${mergeSha}`, conclusion: "success" }],
	};
	const envLabels = ["tests (ubuntu-latest)", "tests (ubuntu-24.04-arm)", "tests (macos-latest)"];
	const jobs = [
		scope,
		{ name: "env-gate", conclusion: "success" },
		...envLabels.map((name) => ({ name, conclusion: "success" })),
	];
	return { pr, run, merge, scope, envLabels, jobs };
}

await test("verifiedRun supports parameterized workflowPath and gateJob (including empty gateJob)", () => {
	const base = "1".repeat(40);
	const head = "2".repeat(40);
	const tip = "3".repeat(40);
	const tree = "4".repeat(40);
	const fixture = envFixture(head, base, tree, tip);

	/**
	 * @param {{
	 *   workflowPath?: string;
	 *   gateJob?: string;
	 *   runPath?: string;
	 *   jobs?: unknown[];
	 * }=} overrides
	 */
	const verify = (overrides = {}) => {
		const workflowPath = overrides.workflowPath ?? ".github/workflows/env.yml";
		const gateJob = overrides.gateJob ?? "env-gate";
		const run = { ...fixture.run, path: overrides.runPath ?? workflowPath };
		const jobs = overrides.jobs ?? fixture.jobs;
		/** @type {Record<string, unknown>} */
		const responses = {
			[`commits/${head}/pulls`]: [fixture.pr],
			[`actions/workflows/env.yml/runs?event=pull_request&status=success&head_sha=${tip}`]: {
				total_count: 1,
				workflow_runs: [run],
			},
			"actions/runs/91/attempts/1/jobs?per_page=100": { total_count: jobs.length, jobs },
			[`git/commits/${fixture.merge.sha}`]: fixture.merge,
		};
		return verifiedRun(
			{ repo: repoName, head, base, tree, labels: fixture.envLabels, workflowPath, gateJob },
			(path) => responses[path],
		);
	};

	assert.deepEqual(verify(), { kind: "reuse", id: 91 });
	assert.deepEqual(verify({ runPath: ".github/workflows/ci.yml" }), { kind: "rerun", reason: "run is not PR CI" });
	assert.deepEqual(verify({ jobs: fixture.jobs.filter((job) => job.name !== "env-gate") }), {
		kind: "rerun",
		reason: "missing PR job: env-gate",
	});
	// Empty gateJob checks scope and REQUIRED_JOBS directly without requiring a gate job.
	assert.deepEqual(verify({ gateJob: "", jobs: fixture.jobs.filter((job) => job.name !== "env-gate") }), {
		kind: "reuse",
		id: 91,
	});
	assert.deepEqual(verify({ workflowPath: "env.yml" }), { kind: "rerun", reason: "invalid workflow path" });
	assert.deepEqual(verify({ workflowPath: ".github/workflows/nested/env.yml" }), {
		kind: "rerun",
		reason: "invalid workflow path",
	});
});

await test("verifiedBaseline supports parameterized workflowPath, gateJob, and verifyStepPrefix", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-reuse-baseline-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sha = "5".repeat(40);
	const oldPath = process.env["PATH"] ?? "";
	const gh = join(root, "gh");
	writeFileSync(
		gh,
		`#!/bin/sh
case "$2" in
  'repos/${repoName}/actions/workflows/env.yml/runs?event=push&branch=main&status=success') echo "$RUNS";;
  'repos/${repoName}/actions/runs/88/attempts/1/jobs?per_page=100') echo "$JOBS";;
  *) exit 1;;
esac
`,
		{ mode: 0o755 },
	);
	process.env["PATH"] = `${root}:${oldPath}`;
	t.after(() => {
		process.env["PATH"] = oldPath;
		delete process.env["RUNS"];
		delete process.env["JOBS"];
	});

	const envOptions = {
		workflowPath: ".github/workflows/env.yml",
		gateJob: "env-gate",
		verifyStepPrefix: "Verify cumulative Environments through ",
	};
	const run = {
		id: 88,
		run_attempt: 1,
		event: "push",
		conclusion: "success",
		path: ".github/workflows/env.yml",
		head_branch: "main",
		head_sha: sha,
		head_repository: { full_name: repoName },
	};
	const gate = {
		name: "env-gate",
		conclusion: "success",
		steps: [{ name: `Verify cumulative Environments through ${sha}`, conclusion: "success" }],
	};

	process.env["RUNS"] = JSON.stringify({ workflow_runs: [run] });
	process.env["JOBS"] = JSON.stringify({ total_count: 1, jobs: [gate] });
	assert.equal(verifiedBaseline(repoName, [sha], envOptions), sha);
	assert.equal(verifiedBaseline(repoName, [sha], { ...envOptions, gateJob: "" }), undefined);
	assert.equal(verifiedBaseline(repoName, [sha], { ...envOptions, workflowPath: "bad/env.yml" }), undefined);
	assert.equal(
		verifiedBaseline(repoName, [sha], { ...envOptions, verifyStepPrefix: "Verify cumulative CI through " }),
		undefined,
	);

	process.env["JOBS"] = JSON.stringify({ total_count: 1, jobs: [{ ...gate, name: "ci-gate" }] });
	assert.equal(verifiedBaseline(repoName, [sha], envOptions), undefined);
});

await test("CLI supports WORKFLOW_PATH/GATE_JOB env vars and --workflow-path/--gate-job flags", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-reuse-cli-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });

	/** @param {string[]} args */
	const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(repo, "file.txt"), "base\n");
	git("add", "-A");
	git("commit", "-q", "-m", "base");
	const base = git("rev-parse", "HEAD");
	writeFileSync(join(repo, "file.txt"), "head\n");
	git("add", "-A");
	git("commit", "-q", "-m", "head");
	const head = git("rev-parse", "HEAD");
	const tree = git("rev-parse", "HEAD^{tree}");
	const tip = "c".repeat(40);
	const fixture = envFixture(head, base, tree, tip);

	writeFileSync(
		join(root, "gh"),
		`#!/bin/sh
case "$2" in
  'repos/${repoName}/commits/${head}/pulls') echo "$PULLS";;
  'repos/${repoName}/actions/workflows/env.yml/runs?event=pull_request&status=success&head_sha=${tip}') echo "$RUNS";;
  'repos/${repoName}/actions/runs/91/attempts/1/jobs?per_page=100') echo "$JOBS";;
  'repos/${repoName}/git/commits/${fixture.merge.sha}') echo "$MERGE";;
  *) echo unexpected >&2; exit 1;;
esac
`,
		{ mode: 0o755 },
	);

	/**
	 * @param {readonly string[]} cliArgs
	 * @param {Record<string, string>} extraEnv
	 * @param {readonly unknown[]} jobs
	 */
	const invoke = (cliArgs, extraEnv, jobs) => {
		const summary = join(root, `summary-${Math.random().toString(36).slice(2)}`);
		const output = join(root, `output-${Math.random().toString(36).slice(2)}`);
		const res = spawnSync(process.execPath, [scriptPath, ...cliArgs], {
			cwd: repo,
			encoding: "utf8",
			env: {
				PATH: `${root}:${process.env["PATH"] ?? ""}`,
				GITHUB_REPOSITORY: repoName,
				GITHUB_SHA: head,
				BASE: base,
				REQUIRED_JOBS: JSON.stringify(fixture.envLabels),
				GITHUB_STEP_SUMMARY: summary,
				GITHUB_OUTPUT: output,
				PULLS: JSON.stringify([fixture.pr]),
				RUNS: JSON.stringify({ total_count: 1, workflow_runs: [fixture.run] }),
				JOBS: JSON.stringify({ total_count: jobs.length, jobs }),
				MERGE: JSON.stringify(fixture.merge),
				...extraEnv,
			},
		});
		return {
			status: res.status,
			stdout: res.stdout,
			stderr: res.stderr,
			summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
			output: existsSync(output) ? readFileSync(output, "utf8") : "",
		};
	};

	const withEnvGate = invoke([], { WORKFLOW_PATH: ".github/workflows/env.yml", GATE_JOB: "env-gate" }, fixture.jobs);
	assert.equal(withEnvGate.status, 0, withEnvGate.stderr);
	assert.equal(withEnvGate.output, "verified=true\n");

	const withoutGate = invoke(
		["--workflow-path", ".github/workflows/env.yml", "--gate-job", ""],
		{},
		fixture.jobs.filter((job) => job.name !== "env-gate"),
	);
	assert.equal(withoutGate.status, 0, withoutGate.stderr);
	assert.equal(withoutGate.output, "verified=true\n");

	const emptyEnvGate = invoke(
		[],
		{ WORKFLOW_PATH: ".github/workflows/env.yml", GATE_JOB: "" },
		fixture.jobs.filter((job) => job.name !== "env-gate"),
	);
	assert.equal(emptyEnvGate.status, 0, emptyEnvGate.stderr);
	assert.equal(emptyEnvGate.output, "verified=true\n");
});
