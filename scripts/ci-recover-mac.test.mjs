import assert from "node:assert/strict";
import test from "node:test";
import { recoverMacCapacity } from "./ci-recover-mac.mjs";

// Shape of the two unassigned Mac jobs from fitchmultz/pi run 49313626570, attempt 1.
function fixture() {
	const repo = { full_name: "fitchmultz/pi" };
	const owner = { login: "fitchmultz" };
	const head = { ref: "change", repo, sha: "a".repeat(40) };
	const pr = { state: "open", user: owner, base: { ref: "main", repo }, head };
	const run = {
		id: 12, name: "CI", path: ".github/workflows/ci.yml", event: "pull_request", status: "completed", conclusion: "failure",
		run_attempt: 1, head_repository: repo, head_branch: head.ref, head_sha: head.sha, actor: owner, triggering_actor: owner,
		pull_requests: [{ number: 20 }],
	};
	const jobs = ["durable", "coding-agent"].map((suite, id) => ({
		id: id + 1, name: `test (${suite} / Node 26, macos)`, conclusion: "cancelled", labels: ["macos-latest"],
		runner_id: 0, runner_name: "", steps: [],
	}));
	jobs.push({ name: "build-check", conclusion: "success" }, { name: "mac-capacity", conclusion: "skipped" }, {
		id: 3, name: "ci-gate", conclusion: "failure",
	});
	const failure = { annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" };
	const routes = {
		"actions/runs/12": run,
		[`actions/workflows/ci.yml/runs?head_sha=${head.sha}&event=pull_request&per_page=1`]: { workflow_runs: [run] },
		[`actions/workflows/ci.yml/runs?head_sha=${head.sha}&event=push&per_page=1`]: { workflow_runs: [run] },
		"actions/runs/12/attempts/1/jobs?per_page=100": { total_count: jobs.length, jobs },
		"check-runs/1/annotations?per_page=100": [failure, { annotation_level: "notice", message: "Longer queue times" }],
		"check-runs/2/annotations?per_page=100": [failure],
		"check-runs/3/annotations?per_page=100": [
			{ annotation_level: "failure", message: "Process completed with exit code 1." },
			{ annotation_level: "failure", message: "Required CI job 'test-mac' had result 'abandoned' (allow_skip=false)" },
		],
		"pulls/20": pr,
		"git/ref/heads/main": { object: { sha: head.sha } },
	};
	const calls = [];
	const recover = () => {
		recoverMacCapacity(12, (path, method) => {
			if (method === "POST") calls.push(path);
			else assert.ok(Object.hasOwn(routes, path), path);
			return routes[path];
		});
		return calls;
	};
	return { run, jobs, routes, pr, recover };
}

test("one failed-jobs rerun covers both unassigned Mac lanes and the gate, on the live PR or main", () => {
	for (const event of ["pull_request", "push"]) {
		const { run, recover } = fixture();
		if (event === "push") Object.assign(run, { event, head_branch: "main", pull_requests: [] });
		assert.deepEqual(recover(), ["actions/runs/12/rerun-failed-jobs"]);
	}
});

test("never rerun a real test, manual cancellation, unproven failure or partial response", () => {
	for (const change of [
		({ jobs }) => { jobs[2].conclusion = "failure"; },
		({ jobs }) => { jobs[1].runner_id = 98; },
		({ jobs }) => { jobs[1].steps.push({ name: "Test", conclusion: "failure" }); },
		({ jobs }) => { jobs[1].labels = ["ubuntu-latest"]; },
		({ routes }) => { routes["check-runs/3/annotations?per_page=100"].pop(); },
		({ routes }) => { routes["check-runs/2/annotations?per_page=100"] = [{ annotation_level: "failure", message: "Canceled by user" }]; },
		({ routes }) => { routes["check-runs/2/annotations?per_page=100"] = []; },
		({ jobs }) => { jobs.pop(); },
	]) {
		const state = fixture();
		change(state);
		assert.deepEqual(state.recover(), [], String(change));
	}
});

test("ignore stale heads, retries, forks and unrelated workflows even with capacity annotations", () => {
	for (const change of [
		({ run }) => { run.run_attempt = 2; },
		({ run }) => { run.status = "in_progress"; },
		({ run }) => { run.conclusion = "cancelled"; },
		({ run }) => { run.path = ".github/workflows/other.yml"; },
		({ run }) => { run.event = "workflow_dispatch"; },
		({ run }) => { run.head_repository = { full_name: "another/pi" }; },
		({ run }) => { run.actor = { login: "someone" }; },
		({ pr }) => { pr.head.sha = "b".repeat(40); },
		({ pr }) => { pr.state = "closed"; },
		({ pr }) => { pr.user = { login: "someone" }; },
		({ run }) => { run.pull_requests = []; },
		({ run, routes }) => { routes[`actions/workflows/ci.yml/runs?head_sha=${run.head_sha}&event=pull_request&per_page=1`].workflow_runs = [{ id: 13 }]; },
		({ run, routes }) => {
			Object.assign(run, { event: "push", head_branch: "main" });
			routes["git/ref/heads/main"].object.sha = "b".repeat(40);
		},
	]) {
		const state = fixture();
		change(state);
		assert.deepEqual(state.recover(), [], String(change));
	}
});
