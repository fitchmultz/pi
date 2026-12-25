// Proofs for cumulative main coverage and exact PR merge-tree reuse.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const rerun = (reason) => ({ kind: "rerun", reason });

function api(repo, path) {
	return JSON.parse(execFileSync("gh", ["api", `repos/${repo}/${path}`], {
		encoding: "utf8", stdio: "pipe", timeout: 30_000,
	}));
}

// One page and one attempt suffice: if the nearest candidate lacks proof,
// bootstrap a new baseline with a full matrix rather than walking old runs.
export function verifiedBaseline(repo, ancestors) {
	const { workflow_runs } = api(repo, "actions/workflows/ci.yml/runs?event=push&branch=main&status=success");
	const candidates = new Map(workflow_runs.map((run) => [run.head_sha, run]));
	const run = candidates.get(ancestors.find((sha) => candidates.has(sha)));
	if (!run?.id || !run.run_attempt || run.head_repository?.full_name !== repo) return;
	if (run.path !== ".github/workflows/ci.yml" || run.event !== "push" || run.head_branch !== "main") return;
	if (run.conclusion !== "success") return;

	// Only this gate verifies the cumulative plan (including any exact PR reuse).
	// A successful pre-coalescing push may have skipped an earlier failed suite.
	const { jobs, total_count } = api(repo, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
	if (jobs.length !== total_count) return;
	const gates = jobs.filter((job) => job.name === "ci-gate");
	if (gates.length !== 1 || gates[0].conclusion !== "success") return;
	const proof = gates[0].steps?.filter((step) => step.name === `Verify cumulative CI through ${run.head_sha}`);
	if (proof?.length === 1 && proof[0].conclusion === "success") return run.head_sha;
}

export function verifiedRun({ repo, head, base, tree, labels }, get) {
	const pulls = get(`commits/${head}/pulls`, "associated pull requests");
	if (pulls.length === 0) return rerun("no PR associated with this push");
	if (pulls.length !== 1) return rerun("multiple PRs associated with this push");
	const [pr] = pulls;
	if (!pr.merged_at || pr.merge_commit_sha !== head) return rerun("push is not the PR's merge commit");
	if (pr.base.ref !== "main" || pr.base.repo.full_name !== repo) return rerun("PR did not target this repository's main");
	if (pr.head.repo?.full_name !== repo) return rerun("PR head is not from this repository");

	const { total_count, workflow_runs } = get(
		`actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${pr.head.sha}`,
		"PR workflow runs",
	);
	if (total_count === 0) return rerun("no successful CI run for the PR head");
	if (total_count !== 1 || workflow_runs.length !== 1) return rerun("ambiguous PR CI run list");
	const [run] = workflow_runs;
	if (!run.id || !run.run_attempt) return rerun("missing PR CI run ID or attempt");
	if (run.head_repository?.full_name !== repo || run.head_sha !== pr.head.sha) return rerun("CI head does not match the PR");
	if (run.path !== ".github/workflows/ci.yml" || run.event !== "pull_request") return rerun("run is not PR CI");
	if (run.conclusion !== "success") return rerun("PR CI did not pass");

	// PR scope uses a merge-base diff; the push's diff can require additional lanes.
	const { jobs, total_count: count } = get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, "PR CI jobs");
	if (jobs.length !== count) return rerun("incomplete PR CI job list");
	if (labels.length === 0) return rerun("no matrix lanes selected");
	// Match the full matrix label, including the shard index and count. No single Roam job proves the whole suite.
	const byName = Map.groupBy(jobs, (job) => job.name);
	for (const name of ["scope", "ci-gate", ...labels]) {
		const matches = byName.get(name);
		if (!matches) return rerun(`missing PR job: ${name}`);
		if (matches.length !== 1) return rerun(`duplicate PR job: ${name}`);
		if (matches[0].conclusion !== "success") return rerun(`PR job did not pass: ${name}`);
	}

	// On pull_request, github.sha is the tested merge commit; run.head_sha is the branch tip.
	const [scope] = byName.get("scope");
	const checkouts = scope.steps?.filter((step) => /^Checkout [0-9a-f]{40}$/.test(step.name));
	if (checkouts?.length !== 1) return rerun("missing or ambiguous PR checkout step");
	if (checkouts[0].conclusion !== "success") return rerun("PR checkout did not pass");
	const sha = checkouts[0].name.slice("Checkout ".length);
	const merge = get(`git/commits/${sha}`, "tested merge commit");
	if (merge.sha !== sha || merge.parents.length !== 2) return rerun("PR checkout does not identify a two-parent merge");
	if (merge.tree.sha !== tree) return rerun("pushed tree differs from the tested merge tree");
	if (merge.parents[0].sha !== base) return rerun("tested merge base differs from the previous main commit");
	if (merge.parents[1].sha !== pr.head.sha) return rerun("tested merge does not include the PR head as its second parent");
	return { kind: "reuse", id: run.id };
}

function checkPush(repo) {
	const { GITHUB_SHA: head, BASE: base, REQUIRED_JOBS } = process.env;
	// Only report a known source, never command output, credentials or API response bodies.
	let source = "Git checkout";
	try {
		const [checkout, parent, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^", "HEAD^{tree}"], {
			encoding: "utf8", stdio: "pipe",
		}).trim().split("\n");
		if (head !== checkout) return rerun("checkout does not match the pushed commit");
		if (base !== parent) return rerun("push is not a single commit on the previous main");
		source = "selected matrix";
		const labels = JSON.parse(REQUIRED_JOBS);
		return verifiedRun({ repo, head, base, tree, labels }, (path, resource) => {
			source = `GitHub API: ${resource}`;
			return api(repo, path);
		});
	} catch {
		return rerun(`could not read ${source}`);
	}
}

if (import.meta.main) {
	const repo = process.env.GITHUB_REPOSITORY;
	const result = checkPush(repo);
	if (result.kind === "reuse") {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Matrix passed in [PR CI](https://github.com/${repo}/actions/runs/${result.id}).\n`);
		appendFileSync(process.env.GITHUB_OUTPUT, "verified=true\n");
	} else {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Running matrix: ${result.reason}.\n`);
	}
}
