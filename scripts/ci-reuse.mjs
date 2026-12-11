// A push may reuse matrix jobs only from the successful CI run for the exact PR merge tree.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const rerun = (reason) => ({ kind: "rerun", reason });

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
	if (!run.id) return rerun("missing PR CI run ID");
	if (run.head_repository?.full_name !== repo || run.head_sha !== pr.head.sha) return rerun("CI head does not match the PR");
	if (run.path !== ".github/workflows/ci.yml" || run.event !== "pull_request") return rerun("run is not PR CI");
	if (run.conclusion !== "success") return rerun("PR CI did not pass");

	// head_sha identifies the branch tip, not the checkout. A local workflow_call uses the
	// caller's commit; Actions retains its merge ref and SHA even after the PR branch is gone.
	const refs = run.referenced_workflows?.filter(({ path, ref, sha }) =>
		ref === `refs/pull/${pr.number}/merge` && path === `${repo}/.github/workflows/ci-mcp.yml@${sha}`);
	if (!refs?.length) return rerun("CI has no matching PR merge reference for ci-mcp.yml");
	if (refs.length !== 1) return rerun("CI has multiple matching PR merge references");
	const merge = get(`git/commits/${refs[0].sha}`, "tested merge commit");
	if (merge.sha !== refs[0].sha || merge.parents.length !== 2) return rerun("CI reference does not identify a two-parent merge");
	if (merge.tree.sha !== tree) return rerun("pushed tree differs from the tested merge tree");
	if (merge.parents[0].sha !== base) return rerun("tested merge base differs from the previous main commit");
	if (merge.parents[1].sha !== pr.head.sha) return rerun("tested merge does not include the PR head as its second parent");

	// PR scope uses a merge-base diff; the push's diff can require additional lanes.
	const result = get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, "PR CI jobs");
	if (labels.length === 0) return rerun("no matrix lanes selected");
	for (const name of ["ci-gate", ...labels]) {
		const matches = result.jobs.filter((job) => job.name === name);
		if (matches.length === 0) return rerun(`missing PR job: ${name}`);
		if (matches.length !== 1) return rerun(`duplicate PR job: ${name}`);
		if (matches[0].conclusion !== "success") return rerun(`PR job did not pass: ${name}`);
	}
	if (result.jobs.length !== result.total_count) return rerun("incomplete PR CI job list");
	return { kind: "reuse", id: run.id };
}

function checkPush(repo) {
	const { GITHUB_SHA: head, BASE: base, TEST_MATRIX } = process.env;
	// Only report a known source, never command output, credentials or API response bodies.
	let source = "Git checkout";
	try {
		const [checkout, parent, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^", "HEAD^{tree}"], {
			encoding: "utf8", stdio: "pipe",
		}).trim().split("\n");
		if (head !== checkout) return rerun("checkout does not match the pushed commit");
		if (base !== parent) return rerun("push is not a single commit on the previous main");
		source = "selected matrix";
		const labels = JSON.parse(TEST_MATRIX).include.map((job) => job.label);
		return verifiedRun({ repo, head, base, tree, labels }, (path, resource) => {
			source = `GitHub API: ${resource}`;
			return JSON.parse(execFileSync("gh", ["api", `repos/${repo}/${path}`], {
				encoding: "utf8", stdio: "pipe", timeout: 30_000,
			}));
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
