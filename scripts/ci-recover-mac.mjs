// A completed first attempt can lose multiple hosted Mac jobs before a runner starts.
// GitHub's failed-jobs endpoint reruns them and their dependents together, on the original SHA.
import { execFileSync } from "node:child_process";

const repo = "fitchmultz/pi";
const notAcquired = "The job was not acquired by Runner of type hosted even after multiple attempts";
const macGateError = /^Required CI job 'test-mac' had result '(abandoned|cancelled|failure)' \(allow_skip=false\)$/;

/**
 * @typedef {(path: string, method?: "GET" | "POST") => unknown} Api
 * @typedef {Record<string, unknown>} Entry
 */

/**
 * @param {unknown} value
 * @returns {value is Entry}
 */
function isEntry(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is Entry[]}
 */
function isList(value) {
	return Array.isArray(value) && value.every(isEntry);
}

/** @param {unknown} value */
function owned(value) {
	return isEntry(value) && value["login"] === "fitchmultz";
}

/** @param {unknown} value */
function localRepo(value) {
	return isEntry(value) && value["full_name"] === repo;
}

/**
 * @param {unknown} pr
 * @param {Entry} run
 */
function currentPullRequest(pr, run) {
	return (
		isEntry(pr) &&
		pr["state"] === "open" &&
		owned(pr["user"]) &&
		isEntry(pr["base"]) &&
		pr["base"]["ref"] === "main" &&
		localRepo(pr["base"]["repo"]) &&
		isEntry(pr["head"]) &&
		localRepo(pr["head"]["repo"]) &&
		pr["head"]["ref"] === run["head_branch"] &&
		pr["head"]["sha"] === run["head_sha"]
	);
}

/**
 * @param {Entry} run
 * @param {Api} api
 */
function currentHead(run, api) {
	if (run["event"] !== "pull_request" && run["event"] !== "push") {
		return false;
	}
	// Reopening a PR can create another run for the same SHA.
	if (typeof run["head_sha"] !== "string") {
		return false;
	}
	const latest = api(`actions/workflows/ci.yml/runs?head_sha=${run["head_sha"]}&event=${run["event"]}&per_page=1`);
	if (!isEntry(latest) || !isList(latest["workflow_runs"]) || latest["workflow_runs"][0]?.["id"] !== run["id"]) {
		return false;
	}
	if (run["event"] === "push") {
		if (run["head_branch"] !== "main") {
			return false;
		}
		return mainHead(api("git/ref/heads/main")) === run["head_sha"];
	}
	return currentPull(run, api);
}

/** @param {unknown} ref */
function mainHead(ref) {
	return isEntry(ref) && isEntry(ref["object"]) ? ref["object"]["sha"] : undefined;
}

/**
 * @param {Entry} run
 * @param {Api} api
 */
function currentPull(run, api) {
	if (!isList(run["pull_requests"]) || run["pull_requests"].length !== 1) {
		return false;
	}
	const number = run["pull_requests"][0]?.["number"];
	return typeof number === "number" && currentPullRequest(api(`pulls/${number}`), run);
}

/**
 * @param {Entry} job
 * @param {Api} api
 */
function failures(job, api) {
	// A capacity notice alone also appears on jobs cancelled by the user or a superseding push.
	if (typeof job["id"] !== "number") {
		return [];
	}
	const annotations = api(`check-runs/${job["id"]}/annotations?per_page=100`);
	if (!isList(annotations) || annotations.length >= 100) {
		return [];
	} // An incomplete page cannot establish the only failure.
	return annotations.filter((entry) => entry["annotation_level"] === "failure").map((entry) => entry["message"]);
}

/** @param {Entry} job */
function macLane(job) {
	return (
		Array.isArray(job["labels"]) &&
		job["labels"].length === 1 &&
		job["labels"][0] === "macos-latest" &&
		typeof job["name"] === "string" &&
		/^test \([\w-]+ \/ Node \d+, macos\)$/.test(job["name"])
	);
}

/**
 * @param {Entry} job
 * @param {Api} api
 */
function unassignedMac(job, api) {
	if (job["conclusion"] !== "cancelled" || job["runner_id"] !== 0 || job["runner_name"] !== "") {
		return false;
	}
	if (!Array.isArray(job["steps"]) || job["steps"].length !== 0 || !macLane(job)) {
		return false;
	}
	const errors = failures(job, api);
	return errors.length === 1 && errors[0] === notAcquired;
}

/**
 * @param {unknown} attempt
 * @param {Api} api
 */
function capacityFailure(attempt, api) {
	if (!isEntry(attempt) || !isList(attempt["jobs"]) || attempt["total_count"] !== attempt["jobs"].length) {
		return false;
	}
	const failed = attempt["jobs"].filter((job) => job["conclusion"] !== "success" && job["conclusion"] !== "skipped");
	const gate = failed.find((job) => job["name"] === "ci-gate");
	if (gate?.["conclusion"] !== "failure" || failed.length < 2) {
		return false;
	}
	if (!failed.every((job) => job === gate || unassignedMac(job, api))) {
		return false;
	}
	const errors = failures(gate, api).filter((message) => message !== "Process completed with exit code 1.");
	return errors.length === 1 && typeof errors[0] === "string" && macGateError.test(errors[0]);
}

/**
 * @param {Entry} run
 * @param {number} id
 */
function failedFirstAttempt(run, id) {
	return (
		run["id"] === id &&
		run["path"] === ".github/workflows/ci.yml" &&
		run["name"] === "CI" &&
		run["run_attempt"] === 1 &&
		run["status"] === "completed" &&
		run["conclusion"] === "failure" &&
		localRepo(run["head_repository"]) &&
		owned(run["actor"]) &&
		owned(run["triggering_actor"])
	);
}

/**
 * @param {number} id
 * @param {Api} api
 */
export function recoverMacCapacity(id, api) {
	const path = `actions/runs/${id}`;
	if (!capacityFailure(api(`${path}/attempts/1/jobs?per_page=100`), api)) {
		return false;
	}

	// Read the live attempt and branch last. Never resurrect an old main push or closed PR.
	const run = api(path);
	if (!isEntry(run) || !failedFirstAttempt(run, id) || !currentHead(run, api)) {
		return false;
	}
	api(`${path}/rerun-failed-jobs`, "POST");
	return true;
}

if (import.meta.main) {
	const id = Number(process.env["CI_RUN_ID"]);
	if (!Number.isSafeInteger(id) || id <= 0 || process.env["GITHUB_REPOSITORY"] !== repo) {
		throw new Error("Expected a Fitch Pi CI run");
	}
	const retried = recoverMacCapacity(id, (path, method = "GET") => {
		const output = execFileSync("gh", ["api", "--method", method, `repos/${repo}/${path}`], {
			encoding: "utf8",
			stdio: "pipe",
		});
		return method === "GET" ? JSON.parse(output) : undefined;
	});
	console.log(
		retried
			? `Requested one hosted Mac retry for CI run ${id}.`
			: `CI run ${id} is not eligible for automatic recovery.`,
	);
}
