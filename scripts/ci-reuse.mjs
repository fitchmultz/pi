// A push may reuse matrix jobs only from the successful CI run for the exact PR merge tree.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export function verifiedRun({ repo, head, base, tree, labels }, get) {
	const pulls = get(`commits/${head}/pulls`);
	if (pulls.length !== 1) return;
	const [pr] = pulls;
	if (
		!pr.merged_at || pr.merge_commit_sha !== head || pr.base.ref !== "main" ||
		pr.base.repo.full_name !== repo || pr.head.repo?.full_name !== repo
	) return;

	const { total_count, workflow_runs } = get(
		`actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${pr.head.sha}`,
	);
	if (total_count !== 1 || workflow_runs.length !== 1) return;
	const [run] = workflow_runs;
	if (
		run.head_repository?.full_name !== repo || run.head_sha !== pr.head.sha ||
		run.path !== ".github/workflows/ci.yml" || run.event !== "pull_request" || run.conclusion !== "success"
	) return;

	// head_sha identifies the branch tip, not the checkout. A local workflow_call uses the
	// caller's commit; Actions retains its merge ref and SHA even after the PR branch is gone.
	const refs = run.referenced_workflows.filter(({ path, ref, sha }) =>
		ref === `refs/pull/${pr.number}/merge` && path === `${repo}/.github/workflows/ci-mcp.yml@${sha}`);
	if (refs.length !== 1) return;
	const merge = get(`git/commits/${refs[0].sha}`);
	if (
		merge.sha !== refs[0].sha || merge.tree.sha !== tree || merge.parents.length !== 2 ||
		merge.parents[0].sha !== base || merge.parents[1].sha !== pr.head.sha
	) return;

	// PR scope uses a merge-base diff; the push's diff can require additional lanes.
	const result = get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
	if (result.jobs.length !== result.total_count || labels.length === 0) return;
	for (const name of ["ci-gate", ...labels]) {
		const matches = result.jobs.filter((job) => job.name === name);
		if (matches.length !== 1 || matches[0].conclusion !== "success") return;
	}
	return run.id;
}

if (import.meta.main) {
	const { GITHUB_REPOSITORY: repo, GITHUB_SHA: head, BASE: base, TEST_MATRIX } = process.env;
	let run;
	try {
		const [checkout, parent, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^", "HEAD^{tree}"], {
			encoding: "utf8",
		}).trim().split("\n");
		if (head === checkout && base === parent) {
			const labels = JSON.parse(TEST_MATRIX).include.map((job) => job.label);
			run = verifiedRun({ repo, head, base, tree, labels }, (path) =>
				JSON.parse(execFileSync("gh", ["api", `repos/${repo}/${path}`], { encoding: "utf8", timeout: 30_000 })),
			);
		}
	} catch {
		console.log("Could not verify PR coverage. Running the selected suites.");
	}
	if (run) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Matrix passed in [PR CI](https://github.com/${repo}/actions/runs/${run}).\n`);
		appendFileSync(process.env.GITHUB_OUTPUT, "verified=true\n");
	}
}
