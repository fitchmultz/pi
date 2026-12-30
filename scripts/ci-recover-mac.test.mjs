import assert from "node:assert/strict";
import test from "node:test";
import { recoverMacCapacity } from "./ci-recover-mac.mjs";

/**
 * @typedef {{
 *   id?: number;
 *   name: string;
 *   conclusion: string;
 *   labels?: string[];
 *   runner_id?: number;
 *   runner_name?: string;
 *   steps?: { name: string; conclusion: string }[];
 * }} CiJob
 * @typedef {{ annotation_level: string; message: string }} CiAnnotation
 * @typedef {{
 *   id: number;
 *   name: string;
 *   path: string;
 *   event: string;
 *   status: string;
 *   conclusion: string;
 *   run_attempt: number;
 *   head_repository: { full_name: string };
 *   head_branch: string;
 *   head_sha: string;
 *   actor: { login: string };
 *   triggering_actor: { login: string };
 *   pull_requests: { number: number }[];
 * }} CiRun
 * @typedef {{
 *   state: string;
 *   user: { login: string };
 *   base: { ref: string; repo: { full_name: string } };
 *   head: { ref: string; repo: { full_name: string }; sha: string };
 * }} CiPullRequest
 */

// Shape of the two unassigned Mac jobs from fitchmultz/pi run 49313626570, attempt 1.
function fixture() {
	const repo = { full_name: "fitchmultz/pi" };
	const owner = { login: "fitchmultz" };
	const head = { ref: "change", repo, sha: "a".repeat(40) };
	/** @type {CiPullRequest} */
	const pr = { state: "open", user: owner, base: { ref: "main", repo }, head };
	/** @type {CiRun} */
	const run = {
		id: 12,
		name: "CI",
		path: ".github/workflows/ci.yml",
		event: "pull_request",
		status: "completed",
		conclusion: "failure",
		run_attempt: 1,
		head_repository: repo,
		head_branch: head.ref,
		head_sha: head.sha,
		actor: owner,
		triggering_actor: owner,
		pull_requests: [{ number: 20 }],
	};
	/** @type {CiJob[]} */
	const jobs = ["durable", "coding-agent"].map((suite, id) => ({
		id: id + 1,
		name: `test (${suite} / Node 26, macos)`,
		conclusion: "cancelled",
		labels: ["macos-latest"],
		runner_id: 0,
		runner_name: "",
		steps: [],
	}));
	jobs.push(
		{ name: "build-check", conclusion: "success" },
		{ name: "mac-capacity", conclusion: "skipped" },
		{
			id: 3,
			name: "ci-gate",
			conclusion: "failure",
		},
	);
	/** @type {CiAnnotation} */
	const failure = {
		annotation_level: "failure",
		message: "The job was not acquired by Runner of type hosted even after multiple attempts",
	};
	/** @type {CiAnnotation[]} */
	const gateAnnotations = [
		{ annotation_level: "failure", message: "Process completed with exit code 1." },
		{ annotation_level: "failure", message: "Required CI job 'test-mac' had result 'abandoned' (allow_skip=false)" },
	];
	/** @type {{ workflow_runs: { id: number }[] }} */
	const prRuns = { workflow_runs: [run] };
	const mainRef = { object: { sha: head.sha } };
	/** @type {Record<string, unknown>} */
	const routes = {
		"actions/runs/12": run,
		[`actions/workflows/ci.yml/runs?head_sha=${head.sha}&event=pull_request&per_page=1`]: prRuns,
		[`actions/workflows/ci.yml/runs?head_sha=${head.sha}&event=push&per_page=1`]: { workflow_runs: [run] },
		"actions/runs/12/attempts/1/jobs?per_page=100": { total_count: jobs.length, jobs },
		"check-runs/1/annotations?per_page=100": [failure, { annotation_level: "notice", message: "Longer queue times" }],
		"check-runs/2/annotations?per_page=100": [failure],
		"check-runs/3/annotations?per_page=100": gateAnnotations,
		"pulls/20": pr,
		"git/ref/heads/main": mainRef,
	};
	/** @type {string[]} */
	const calls = [];
	const recover = () => {
		recoverMacCapacity(12, (/** @type {string} */ path, /** @type {string=} */ method) => {
			if (method === "POST") {
				calls.push(path);
			} else {
				assert.ok(Object.hasOwn(routes, path), path);
			}
			return routes[path];
		});
		return calls;
	};
	return { run, jobs, routes, pr, prRuns, mainRef, gateAnnotations, recover };
}

await test("one failed-jobs rerun covers both unassigned Mac lanes and the gate, on the live PR or main", () => {
	for (const event of ["pull_request", "push"]) {
		const { run, recover } = fixture();
		if (event === "push") {
			Object.assign(run, { event, head_branch: "main", pull_requests: [] });
		}
		assert.deepEqual(recover(), ["actions/runs/12/rerun-failed-jobs"]);
	}
});

await test("never rerun a real test, manual cancellation, unproven failure or partial response", () => {
	const cases = [
		() => {
			const state = fixture();
			const job = state.jobs[2];
			assert.ok(job !== undefined);
			job.conclusion = "failure";
			return state;
		},
		() => {
			const state = fixture();
			const job = state.jobs[1];
			assert.ok(job !== undefined);
			job.runner_id = 98;
			return state;
		},
		() => {
			const state = fixture();
			const job = state.jobs[1];
			assert.ok(job !== undefined && job.steps !== undefined);
			job.steps.push({ name: "Test", conclusion: "failure" });
			return state;
		},
		() => {
			const state = fixture();
			const job = state.jobs[1];
			assert.ok(job !== undefined);
			job.labels = ["ubuntu-latest"];
			return state;
		},
		() => {
			const state = fixture();
			state.gateAnnotations.pop();
			return state;
		},
		() => {
			const state = fixture();
			state.routes["check-runs/2/annotations?per_page=100"] = [
				{ annotation_level: "failure", message: "Canceled by user" },
			];
			return state;
		},
		() => {
			const state = fixture();
			state.routes["check-runs/2/annotations?per_page=100"] = [];
			return state;
		},
		() => {
			const state = fixture();
			state.jobs.pop();
			return state;
		},
	];
	for (const buildState of cases) {
		const state = buildState();
		assert.deepEqual(state.recover(), [], String(buildState));
	}
});

await test("ignore stale heads, retries, forks and unrelated workflows even with capacity annotations", () => {
	const cases = [
		() => {
			const state = fixture();
			state.run.run_attempt = 2;
			return state;
		},
		() => {
			const state = fixture();
			state.run.status = "in_progress";
			return state;
		},
		() => {
			const state = fixture();
			state.run.conclusion = "cancelled";
			return state;
		},
		() => {
			const state = fixture();
			state.run.path = ".github/workflows/other.yml";
			return state;
		},
		() => {
			const state = fixture();
			state.run.event = "workflow_dispatch";
			return state;
		},
		() => {
			const state = fixture();
			state.run.head_repository = { full_name: "another/pi" };
			return state;
		},
		() => {
			const state = fixture();
			state.run.actor = { login: "someone" };
			return state;
		},
		() => {
			const state = fixture();
			state.pr.head.sha = "b".repeat(40);
			return state;
		},
		() => {
			const state = fixture();
			state.pr.state = "closed";
			return state;
		},
		() => {
			const state = fixture();
			state.pr.user = { login: "someone" };
			return state;
		},
		() => {
			const state = fixture();
			state.run.pull_requests = [];
			return state;
		},
		() => {
			const state = fixture();
			state.prRuns.workflow_runs = [{ id: 13 }];
			return state;
		},
		() => {
			const state = fixture();
			Object.assign(state.run, { event: "push", head_branch: "main" });
			state.mainRef.object.sha = "b".repeat(40);
			return state;
		},
	];
	for (const buildState of cases) {
		const state = buildState();
		assert.deepEqual(state.recover(), [], String(buildState));
	}
});
