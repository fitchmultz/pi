import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { verifiedRun } from "./ci-reuse.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = join(repoRoot, "scripts/ci-scope.mjs");
const workflow = YAML.parse(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"));
const repoName = "fitchmultz/pi";

function successfulPush(sha) {
	const run = {
		id: 72, run_attempt: 2, event: "push", conclusion: "success", path: ".github/workflows/ci.yml",
		head_branch: "main", head_sha: sha, head_repository: { full_name: repoName },
	};
	const step = workflow.jobs["ci-gate"].steps[0].name.replace("${{ github.sha }}", sha);
	const gate = { name: "ci-gate", conclusion: "success", steps: [{ name: step, conclusion: "success" }] };
	return { runs: [run], jobs: [gate], total_count: 1 };
}

function createRepoFixture(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-scope-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });

	const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");

	const write = (relPath, content = "seed\n") => {
		const target = join(repo, relPath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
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

	writeFileSync(join(root, "gh"), `#!/bin/sh
case "$2" in
  'repos/${repoName}/actions/workflows/ci.yml/runs?event=push&branch=main&status=success') echo "$RUNS";;
  'repos/${repoName}/actions/runs/72/attempts/2/jobs?per_page=100') echo "$JOBS";;
  *) echo private-error >&2; exit 1;;
esac
`, { mode: 0o755 });
	let callId = 0;
	const invoke = (args, ci = {}) => {
		callId += 1;
		const outputFile = join(root, `output-${callId}.txt`);
		const summaryFile = join(root, `summary-${callId}.md`);
		const result = spawnSync(process.execPath, [scriptPath, ...args], {
			cwd: repo,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${root}:${process.env.PATH}`,
				GITHUB_REPOSITORY: repoName,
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

	const push = (before, head, ci = successfulPush(before)) =>
		invoke(["--event", "push", "--base", before, "--head", head], ci);
	return { repo, git, write, remove, commit, base, invoke, push };
}

const all = ["coding-agent", "other", "durable", "chord", "roam"];
const roamShards = ["1/4", "2/4", "3/4", "4/4"];

function assertPlanned(result, suites) {
	assert.equal(result.status, 0, result.stderr);
	const plan = JSON.parse(result.stdout);
	const docsOnly = suites.length === 0;
	assert.equal(plan.docsOnly, docsOnly);
	const outputs = Object.fromEntries(result.output.trim().split("\n").map((line) => line.split("=")));
	assert.equal(outputs["docs-only"], String(docsOnly));
	const runtime = suites.filter((name) => name !== "roam");
	assert.equal(outputs.runtime, String(runtime.length > 0));
	const required = plan.matrix.include.map((lane) => lane.label);
	if (runtime.length) required.push("mcp-conformance");
	assert.deepEqual(JSON.parse(outputs["required-jobs"]), required);
	const linux = JSON.parse(outputs["linux-matrix"]).include;
	const mac = JSON.parse(outputs["mac-matrix"]).include;
	assert.deepEqual(linux, plan.matrix.include.filter((job) => job.os === "ubuntu-latest"));
	assert.deepEqual(mac, plan.matrix.include.filter((job) => job.os === "macos-latest"));
	assert.deepEqual(mac.map((job) => job.label), runtime.map((name) => `test (${name} / Node 26, macos)`));
	assert.equal(outputs["mac-suites"], runtime.join(","));
	const roam = linux.filter((job) => job.name === "roam");
	assert.deepEqual(roam.map((job) => job.shard), suites.includes("roam") ? roamShards : []);
	assert.deepEqual(roam.filter((job) => job.roamChecks).map((job) => job.shard), suites.includes("roam") ? ["1/4"] : []);
	assert.equal(new Set(required).size, required.length);
	const expected = suites.flatMap((name) => {
		if (name === "roam") return roamShards.map(() => "roam/ubuntu-latest/26");
		const targets = ["ubuntu-latest/26", "macos-latest/26"];
		if (name === "coding-agent" || name === "other") targets.push("ubuntu-latest/24");
		return targets.map((target) => `${name}/${target}`);
	});
	assert.deepEqual(plan.matrix.include.map(({ name, os, node }) => `${name}/${os}/${node}`).sort(), expected.sort());
}

test("PIF-365: the capacity request and the hosted matrix use the same selected Mac suites", () => {
	const capacity = workflow.jobs["mac-capacity"];
	assert.equal(capacity.name, "macOS capacity ${{ github.sha }}");
	const step = capacity.steps.find(({ id }) => id === "capacity");
	assert.equal(step.env.MAC_SUITES, "${{ needs.scope.outputs.mac-suites }}");
	assert.equal(step.name, `Check isolated macOS capacity: ${step.env.MAC_SUITES}`);
	for (const [id, platform] of [["test", "linux"], ["test-mac", "mac"]]) {
		const job = workflow.jobs[id];
		assert.equal(job.name, "${{ matrix.label }}");
		assert.equal(job.strategy.matrix, "${{ fromJSON(needs.scope.outputs." + platform + "-matrix) }}");
	}
});

test("restricts the matrix only when all changed paths are classified", (t) => {
	const f = createRepoFixture(t);
	let base = f.base;
	for (const [path, suites] of [
		["packages/coding-agent/src/core/agent-session.ts", ["coding-agent"]],
		["packages/evals/test/fixture.ts", ["coding-agent"]],
		["packages/tui/src/tui.ts", ["coding-agent", "other"]],
		["packages/agent/src/agent.ts", ["coding-agent", "other"]],
		["apps/roam/src/page.ts", ["roam"]],
		["apps/roam/package.json", ["roam"]],
		["packages/mcp/src/client.ts", ["coding-agent", "other", "roam"]],
		["packages/ai/catalog/providers/openai.ts", ["coding-agent", "other", "durable", "roam"]],
		["packages/codemode/src/runtime/host.ts", ["coding-agent", "other", "durable", "roam"]],
		["packages/chord/src/index.ts", all],
		["packages/env/docs/platform-paths.json", all],
		["packages/schema/src/index.ts", all],
		["packages/coding-agent/package.json", all],
		["packages/ai/tsconfig.build.json", all],
		[".github/workflows/ci.yml", all],
		["scripts/ci-scope.mjs", all],
		["dir with spaces/file\nnewline.ts", all],
	]) {
		f.write("FORK.md", path);
		f.write(path);
		const head = f.commit();
		assertPlanned(f.push(base, head), suites);
		base = head;
	}
	f.remove("packages/coding-agent/src/cli.ts");
	f.write("packages/ai/src/moved.ts");
	const head = f.commit();
	assertPlanned(f.invoke(["--event", "pull_request", "--base", base, "--head", head]), ["coding-agent", "other", "durable", "roam"]);
});

test("scoped changes still test every consuming workspace, including private and transitive consumers", (t) => {
	const f = createRepoFixture(t);
	const workspaces = ["packages", "apps"].flatMap((parent) =>
		readdirSync(join(repoRoot, parent))
			.filter((dir) => parent === "packages" || dir === "roam")
			.filter((dir) => existsSync(join(repoRoot, parent, dir, "package.json")))
			.map((dir) => {
				const pkg = JSON.parse(readFileSync(join(repoRoot, parent, dir, "package.json"), "utf8"));
				const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
				const suite = dir === "evals" ? "coding-agent" : all.includes(dir) ? dir : "other";
				return { dir: `${parent}/${dir}`, name: pkg.name, deps, suite };
			}),
	);
	let base = f.base;
	for (const changed of workspaces) {
		f.write(`${changed.dir}/src/change.ts`);
		const head = f.commit();
		const result = f.push(base, head);
		const jobs = JSON.parse(result.stdout).matrix.include;
		const affected = new Set([changed]);
		for (const dependency of affected) {
			for (const consumer of workspaces) {
				if (consumer.deps.includes(dependency.name)) affected.add(consumer);
			}
		}
		for (const { suite, dir } of affected) {
			assert.ok(jobs.some((job) => job.name === suite), `${changed.dir} must exercise ${dir} (${suite})`);
		}
		base = head;
	}
});

test("marks pure documentation changes docsOnly=true while keeping workflow and schema changes docsOnly=false", (t) => {
	const f = createRepoFixture(t);
	f.write("AGENTS.override.md", "fork instructions\n");
	f.write("docs/sdk.md", "updated docs\n");
	f.write(".pi/notes/session.md", "note\n");
	f.write("packages/coding-agent/CHANGELOG.md", "entry\n");
	f.write("packages/coding-agent/FORK_CHANGELOG.md", "fork entry\n");
	const docsHead = f.commit("docs only");
	assertPlanned(f.invoke(["--event", "pull_request", "--base", f.base, "--head", docsHead]), []);

	for (const [path, contents] of [
		[".pi/extensions/prompt-url-widget.ts", "export default function () {}\n"],
		["packages/coding-agent/schemas/settings.schema.json", "{}\n"],
		[".github/workflows/nix.yml", "name: Nix\n"],
		["packages/coding-agent/README.md", "# coding-agent\n"],
		["packages/coding-agent/docs/tui.md", "updated tui docs\n"],
		["packages/chord/docs/tutorial/book.md", "updated tutorial\n"],
	]) {
		const isolated = createRepoFixture(t);
		isolated.write(path, contents);
		const head = isolated.commit(`isolated ${path}`);
		assertPlanned(isolated.invoke(["--event", "pull_request", "--base", isolated.base, "--head", head]), path.startsWith("packages/coding-agent/") ? ["coding-agent"] : all);
	}
});

test("pull_request compares against merge-base so concurrent main runtime commits do not mask a PR fast path", (t) => {
	const f = createRepoFixture(t);
	f.git("checkout", "-q", "-b", "feature");
	f.write("packages/ai/src/provider-summary.ts", "export const ok = true;\n");
	f.write("packages/tui/README.md", "updated docs\n");
	const prHead = f.commit("isolated PR");

	f.git("checkout", "-q", f.base);
	f.write("packages/coding-agent/src/cli/launcher.ts", "export const mainChanged = true;\n");
	const mainHead = f.commit("main runtime commit");

	assertPlanned(f.invoke(["--event", "pull_request", "--base", mainHead, "--head", prHead]), ["coding-agent", "other", "durable", "roam"]);
});

test("PIF-365: coalesced pushes cover every first-parent change since verified main, including reverts and merges", (t) => {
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
	// GitHub order is not proof of ancestry. Neither an older green run nor a
	// green second parent may replace the nearest successful main baseline.
	ci.runs.unshift({ ...ci.runs[0], head_sha: f.base }, { ...ci.runs[0], head_sha: topic });
	const result = f.push(before, head, ci);
	assertPlanned(result, ["coding-agent", "other", "durable", "roam"]);
	assert.deepEqual(JSON.parse(result.stdout).files.sort(), ["README.md", "packages/ai/src/a.ts", "packages/coding-agent/src/b.ts"]);
	assert.match(result.summary, new RegExp(baseline));
	assertPlanned(f.push(before, head), []);
	assertPlanned(f.push(topic, head, ci), all);
	assertPlanned(f.push(baseline, head, successfulPush(before)), all);
});

test("PIF-365: a green subset, stale proof, incomplete jobs or missing API access never starts a narrower range", (t) => {
	const f = createRepoFixture(t);
	f.write("README.md", "docs");
	const head = f.commit();
	const ci = successfulPush(f.base);
	const [run] = ci.runs;
	const [gate] = ci.jobs;
	for (const mismatch of [
		{ runs: [] }, { runs: [{ ...run, head_sha: head }] },
		{ runs: [{ ...run, event: "pull_request" }] }, { runs: [{ ...run, head_branch: "other" }] },
		{ runs: [{ ...run, path: ".github/workflows/env.yml" }] },
		{ runs: [{ ...run, head_repository: { full_name: "fork/pi" } }] },
		{ runs: [{ ...run, conclusion: "cancelled" }] }, { runs: [{ ...run, run_attempt: 1 }] },
		{ total_count: 2 }, { jobs: [gate, gate], total_count: 2 },
		{ jobs: [{ ...gate, conclusion: "failure" }] },
		{ jobs: [{ ...gate, steps: [{ name: "Verify required CI scope results", conclusion: "success" }] }] },
		{ jobs: [{ ...gate, steps: [{ ...gate.steps[0], conclusion: "skipped" }] }] },
		{ jobs: successfulPush(head).jobs },
	]) {
		const result = f.push(f.base, head, { ...ci, ...mismatch });
		assertPlanned(result, all);
		assert.doesNotMatch(result.stdout + result.stderr + result.summary, /private-error/);
	}
});

test("fails closed on workflow_dispatch, empty diffs, initial-branch pushes, and missing base commits, and rejects invalid arguments", (t) => {
	const f = createRepoFixture(t);
	assertPlanned(f.invoke(["--event", "workflow_dispatch", "--base", "", "--head", f.base]), all);

	const emptyCommit = f.commit("empty");
	assertPlanned(f.push(f.base, emptyCommit), all);
	assertPlanned(f.invoke(["--event", "push", "--base", "0".repeat(40), "--head", emptyCommit]), all);
	assertPlanned(f.invoke(["--event", "push", "--base", "a".repeat(40), "--head", emptyCommit]), all);
	assertPlanned(f.invoke(["--event", "pull_request", "--base", "a".repeat(40), "--head", emptyCommit]), all);

	const helpResult = f.invoke(["--help"]);
	assert.equal(helpResult.status, 0);
	assert.match(helpResult.stdout, /Usage:/);

	for (const badArgs of [
		["--event", "schedule", "--base", f.base, "--head", emptyCommit],
		["--event", "push", "--base", "not-a-sha", "--head", emptyCommit],
		["--event", "push", "--base", f.base, "--head", "a".repeat(40)],
		["extra-positional", "--event", "workflow_dispatch"],
	]) {
		const bad = f.invoke(badArgs);
		assert.equal(bad.status, 1, `expected failure for ${JSON.stringify(badArgs)}`);
	}
});

test("PEA-245: only reuse a green same-repo PR matrix for the exact push base, tree and required lanes", (t) => {
	const f = createRepoFixture(t);
	f.write("packages/ai/src/pending.ts");
	const base = f.commit("untested main change");
	f.write("packages/coding-agent/src/reuse.ts");
	const head = f.commit();
	const requiredJobs = (result) => JSON.parse(result.output.split("\n").find((line) => line.startsWith("required-jobs=")).split("=")[1]);
	const labels = requiredJobs(f.push(base, head));
	const local = { full_name: repoName };
	const push = { repo: repoName, head, base, tree: f.git("rev-parse", "HEAD^{tree}") };
	const pr = {
		merged_at: "2026-12-11T21:28:27Z", merge_commit_sha: head,
		base: { ref: "main", repo: local }, head: { sha: "tip", repo: local },
	};
	const run = {
		id: 42, run_attempt: 2, event: "pull_request", conclusion: "success",
		path: ".github/workflows/ci.yml", head_sha: "tip", head_repository: local,
	};
	const merge = { sha: "a".repeat(40), parents: [{ sha: base }, { sha: "tip" }], tree: { sha: push.tree } };
	const step = workflow.jobs.scope.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
	const checkout = { name: step.name.replace("${{ github.sha }}", merge.sha), conclusion: "success" };
	const post = { name: `Post ${checkout.name}`, conclusion: "success" };
	const scope = { name: "scope", conclusion: "success", steps: [checkout, post] };
	const jobs = ["ci-gate", "test (coding-agent / Node 24)", "test (coding-agent / Node 26)", "test (coding-agent / Node 26, macos)", "mcp-conformance"]
		.map((name) => ({ name, conclusion: "success" }));
	const verify = ({ pulls = [pr], runs = [run], commit = merge, lanes = jobs, scopes = [scope], required = labels } = {}) => {
		const attempt = [...scopes, ...lanes];
		const responses = {
			[`commits/${head}/pulls`]: pulls,
			"actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=tip": { total_count: runs.length, workflow_runs: runs },
			[`git/commits/${merge.sha}`]: commit,
			"actions/runs/42/attempts/2/jobs?per_page=100": { total_count: attempt.length, jobs: attempt },
		};
		return verifiedRun({ ...push, labels: required }, (path) => responses[path]);
	};
	assert.deepEqual(verify(), { kind: "reuse", id: 42 });
	assert.deepEqual(verify({ lanes: jobs.slice(0, -1) }), { kind: "rerun", reason: "missing PR job: mcp-conformance" });
	const required = requiredJobs(f.push(base, head, successfulPush(f.base)));
	assert.deepEqual(verify({ required }), { kind: "rerun", reason: "missing PR job: test (other / Node 24)" });
	const complete = [jobs[0], ...required.map((name) => ({ name, conclusion: "success" }))];
	assert.deepEqual(verify({ required, lanes: complete }), { kind: "reuse", id: 42 });
	for (const shard of roamShards) {
		const label = `test (roam / Node 26, ${shard})`;
		const lanes = complete.filter((job) => job.name !== label);
		assert.deepEqual(verify({ required, lanes }), { kind: "rerun", reason: `missing PR job: ${label}` });
	}
	assert.deepEqual(verify({ lanes: [...jobs, { name: "other", conclusion: "success" }] }), { kind: "reuse", id: 42 });
	for (const steps of [
		undefined, [], [post], [checkout, checkout], [checkout, { ...checkout, name: `Checkout ${head}` }],
		[{ ...checkout, name: "Checkout" }], [{ ...checkout, name: `Checkout ${merge.sha}0` }],
		[{ ...checkout, name: `Checkout ${"g".repeat(40)}` }],
	]) assert.equal(verify({ scopes: [{ ...scope, steps }] }).kind, "rerun");
	for (const conclusion of ["skipped", "failure"]) {
		assert.equal(verify({ scopes: [{ ...scope, conclusion }] }).kind, "rerun");
		assert.equal(verify({ scopes: [{ ...scope, steps: [{ ...checkout, conclusion }, post] }] }).kind, "rerun");
	}
	assert.deepEqual(verify({ lanes: jobs.slice(0, 2) }), {
		kind: "rerun", reason: "missing PR job: test (coding-agent / Node 26)",
	});
	assert.deepEqual(verify({ lanes: jobs.with(1, { ...jobs[1], conclusion: "skipped" }) }), {
		kind: "rerun", reason: "PR job did not pass: test (coding-agent / Node 24)",
	});
	for (const mismatch of [
		{ pulls: [] }, { pulls: [pr, pr] }, { pulls: [{ ...pr, merge_commit_sha: "elsewhere" }] },
		{ pulls: [{ ...pr, head: { sha: "tip", repo: { full_name: "fork/pi" } } }] },
		{ runs: [run, run] }, { runs: [{ ...run, conclusion: "failure" }] },
		{ runs: [{ ...run, id: undefined }] }, { runs: [{ ...run, run_attempt: undefined }] },
		{ runs: [{ ...run, head_repository: { full_name: "fork/pi" } }] },
		{ runs: [{ ...run, event: "workflow_dispatch" }] },
		{ scopes: [] }, { scopes: [scope, scope] },
		{ commit: { ...merge, sha: head } },
		{ commit: { ...merge, tree: { sha: "different" } } },
		{ commit: { ...merge, parents: [{ sha: "stale" }, { sha: "tip" }] } },
		{ commit: { ...merge, parents: [{ sha: base }, { sha: "other" }] } },
		{ lanes: jobs.slice(1) }, { lanes: [...jobs, jobs[1]] },
	]) assert.equal(verify(mismatch).kind, "rerun");
});

test("matrix fallback writes one summary reason without exposing GitHub command output", (t) => {
	const f = createRepoFixture(t);
	const head = f.commit();
	const summary = join(f.repo, "summary");
	const output = join(f.repo, "output");
	const gh = join(f.repo, "gh");
	for (const [script, reason] of [
		["echo '[]'", "no PR associated with this push"],
		["echo private-body; echo private-error >&2; exit 1", "could not read GitHub API: associated pull requests"],
	]) {
		writeFileSync(gh, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		writeFileSync(summary, "");
		const result = spawnSync(process.execPath, [join(repoRoot, "scripts/ci-reuse.mjs")], {
			cwd: f.repo,
			encoding: "utf8",
			env: {
				PATH: `${f.repo}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output,
				GITHUB_REPOSITORY: "fitchmultz/pi", GITHUB_SHA: head, BASE: f.base, REQUIRED_JOBS: '["test"]',
			},
		});
		assert.equal(result.status, 0);
		assert.equal(readFileSync(summary, "utf8"), `Running matrix: ${reason}.\n`);
		assert.equal(result.stdout + result.stderr, "");
		assert.equal(existsSync(output), false);
	}
});

test("ci-gate accepts a verified matrix skip but still requires independent push checks", () => {
	const gate = workflow.jobs["ci-gate"].steps[0].run;
	const check = (changes) => spawnSync("bash", ["-c", gate], {
		env: {
			SCOPE_RESULT: "success", BUILD_CHECK_RESULT: "success", MCP_RESULT: "success",
			SKIP_RUNTIME: "true", SKIP_MATRIX: "true", TEST_RESULT: "skipped",
			MAC_CAPACITY_RESULT: "skipped", MAC_TEST_RESULT: "skipped", ...changes,
		},
	}).status;
	assert.equal(check({}), 0);
	assert.equal(check({ MCP_RESULT: "skipped" }), 0);
	// Pi Roam-only changes require every Linux shard but no runtime suites or MCP.
	assert.equal(check({ SKIP_MATRIX: "false", TEST_RESULT: "success", MCP_RESULT: "skipped" }), 0);
	assert.equal(check({ SKIP_MATRIX: "false", TEST_RESULT: "failure", MCP_RESULT: "skipped" }), 1);
	for (const changes of [
		{ SCOPE_RESULT: "failure" }, { BUILD_CHECK_RESULT: "skipped" }, { MCP_RESULT: "failure" },
		{ SKIP_MATRIX: "false" }, { TEST_RESULT: "cancelled" },
	]) assert.equal(check(changes), 1);

	const hosted = { SKIP_MATRIX: "false", SKIP_RUNTIME: "false", TEST_RESULT: "success", MAC_TEST_RESULT: "success" };
	assert.equal(check({ ...hosted, MCP_RESULT: "skipped" }), 1);
	assert.equal(check(hosted), 0);
	assert.equal(check({ ...hosted, MAC_CAPACITY_RESULT: "success" }), 0);
	for (const result of ["failure", "cancelled", "skipped"]) {
		assert.equal(check({ ...hosted, MAC_TEST_RESULT: result }), 1);
		assert.equal(check({ ...hosted, MAC_CAPACITY_RESULT: "success", MAC_TEST_RESULT: result }), 1);
	}
	assert.equal(check({ ...hosted, MAC_CAPACITY_RESULT: "failure" }), 1);
});

test("every Linux apt-get step in ci.yml and env.yml configures backup DNS resolvers beforehand", () => {
	for (const workflowFile of [".github/workflows/ci.yml", ".github/workflows/env.yml"]) {
		const parsed = YAML.parse(readFileSync(join(repoRoot, workflowFile), "utf8"));
		for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
			const steps = job.steps ?? [];
			for (let index = 0; index < steps.length; index += 1) {
				const step = steps[index];
				if (typeof step.run !== "string" || !step.run.includes("apt-get")) continue;
				const prior = steps.slice(0, index);
				const dnsStep = prior.findLast(
					(candidate) =>
						typeof candidate.uses === "string" &&
						/^fitchmultz\/\.github\/\.github\/actions\/setup-linux-dns@[a-f0-9]{40}$/.test(candidate.uses),
				);
				assert.ok(dnsStep, `${workflowFile} jobs.${jobName} step "${step.name}" runs apt-get without setup-linux-dns`);
				assert.equal(
					dnsStep.if ?? null,
					step.if ?? null,
					`${workflowFile} jobs.${jobName} setup-linux-dns condition must match "${step.name}"`,
				);
			}
		}
	}
});
