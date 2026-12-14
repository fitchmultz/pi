// A completed first attempt can lose multiple hosted Mac jobs before a runner starts.
// GitHub's failed-jobs endpoint reruns them and their dependents together, on the original SHA.
import { execFileSync } from "node:child_process";

const repo = "fitchmultz/pi";
const notAcquired = "The job was not acquired by Runner of type hosted even after multiple attempts";
const macGateError = /^Required CI job 'test-mac' had result '(abandoned|cancelled|failure)' \(allow_skip=false\)$/;

function currentHead(run, api) {
	if (run.event !== "pull_request" && run.event !== "push") return false;
	// Reopening a PR can create another run for the same SHA.
	const { workflow_runs } = api(`actions/workflows/ci.yml/runs?head_sha=${run.head_sha}&event=${run.event}&per_page=1`);
	if (workflow_runs[0]?.id !== run.id) return false;
	if (run.event === "push") {
		return run.head_branch === "main" && api("git/ref/heads/main").object.sha === run.head_sha;
	}
	if (run.pull_requests.length !== 1) return false;
	const pr = api(`pulls/${run.pull_requests[0].number}`);
	return pr.state === "open" && pr.user.login === "fitchmultz" && pr.base.ref === "main" &&
		pr.base.repo.full_name === repo && pr.head.repo?.full_name === repo &&
		pr.head.ref === run.head_branch && pr.head.sha === run.head_sha;
}

function failures(job, api) {
	// A capacity notice alone also appears on jobs cancelled by the user or a superseding push.
	const annotations = api(`check-runs/${job.id}/annotations?per_page=100`);
	if (annotations.length >= 100) return []; // An incomplete page cannot establish the only failure.
	return annotations.filter((entry) => entry.annotation_level === "failure").map((entry) => entry.message);
}

function unassignedMac(job, api) {
	if (job.conclusion !== "cancelled" || job.runner_id !== 0 || job.runner_name !== "" || job.steps.length !== 0) return false;
	if (job.labels.length !== 1 || job.labels[0] !== "macos-latest" || !/^test \([\w-]+ \/ Node \d+, macos\)$/.test(job.name)) return false;
	const errors = failures(job, api);
	return errors.length === 1 && errors[0] === notAcquired;
}

export function recoverMacCapacity(id, api) {
	const path = `actions/runs/${id}`;
	const { total_count, jobs } = api(`${path}/attempts/1/jobs?per_page=100`);
	if (total_count !== jobs.length) return false;
	const failed = jobs.filter((job) => job.conclusion !== "success" && job.conclusion !== "skipped");
	const gate = failed.find((job) => job.name === "ci-gate");
	if (gate?.conclusion !== "failure" || failed.length < 2) return false;
	if (!failed.every((job) => job === gate || unassignedMac(job, api))) return false;
	const errors = failures(gate, api).filter((message) => message !== "Process completed with exit code 1.");
	if (errors.length !== 1 || !macGateError.test(errors[0])) return false;

	// Read the live attempt and branch last. Never resurrect an old main push or closed PR.
	const run = api(path);
	if (run.id !== id || run.path !== ".github/workflows/ci.yml" || run.name !== "CI" || run.run_attempt !== 1 ||
		run.status !== "completed" || run.conclusion !== "failure" || run.head_repository?.full_name !== repo ||
		run.actor.login !== "fitchmultz" || run.triggering_actor.login !== "fitchmultz" || !currentHead(run, api)) return false;
	api(`${path}/rerun-failed-jobs`, "POST");
	return true;
}

if (import.meta.main) {
	const id = Number(process.env.CI_RUN_ID);
	if (!Number.isSafeInteger(id) || id <= 0 || process.env.GITHUB_REPOSITORY !== repo) throw new Error("Expected a Fitch Pi CI run");
	const retried = recoverMacCapacity(id, (path, method = "GET") => {
		const output = execFileSync("gh", ["api", "--method", method, `repos/${repo}/${path}`], { encoding: "utf8", stdio: "pipe" });
		if (method === "GET") return JSON.parse(output);
	});
	console.log(retried ? `Requested one hosted Mac retry for CI run ${id}.` : `CI run ${id} is not eligible for automatic recovery.`);
}
