// Proofs for cumulative main coverage and exact PR merge-tree reuse.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";

const WORKFLOW_DIR = ".github/workflows/";
const DEFAULT_WORKFLOW_PATH = ".github/workflows/ci.yml";
const DEFAULT_GATE_JOB = "ci-gate";
const DEFAULT_VERIFY_STEP_PREFIX = "Verify cumulative CI through ";

/**
 * @typedef {Record<string, unknown>} Entry
 * @typedef {{repo: string, head: string, base: string, tree: string, labels: readonly string[], workflowPath?: string, gateJob?: string}} Push
 * @typedef {(path: string, resource: string) => unknown} Get
 * @typedef {{kind: "rerun", reason: string}} Rerun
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
 * @returns {Entry[]}
 */
function entries(value) {
	if (!Array.isArray(value) || !value.every(isEntry)) {
		return [];
	}
	return value;
}

/**
 * @param {string} reason
 * @returns {Rerun}
 */
const rerun = (reason) => ({ kind: "rerun", reason });

/**
 * @param {string} repo
 * @param {string} path
 * @returns {unknown}
 */
function api(repo, path) {
	return JSON.parse(
		execFileSync("gh", ["api", `repos/${repo}/${path}`], {
			encoding: "utf8",
			stdio: "pipe",
			timeout: 30_000,
		}),
	);
}

/**
 * @param {Entry} run
 * @returns {run is Entry & {id: number, run_attempt: number}}
 */
function hasAttempt(run) {
	return (
		typeof run["id"] === "number" && run["id"] > 0 && typeof run["run_attempt"] === "number" && run["run_attempt"] > 0
	);
}

/**
 * @param {Entry} run
 * @param {string} repo
 * @param {string} workflowPath
 */
function successfulPush(run, repo, workflowPath) {
	return (
		isEntry(run["head_repository"]) &&
		run["head_repository"]["full_name"] === repo &&
		run["path"] === workflowPath &&
		run["event"] === "push" &&
		run["head_branch"] === "main" &&
		run["conclusion"] === "success"
	);
}

/**
 * Only this gate verifies the cumulative plan (including any exact PR reuse).
 * A successful pre-coalescing push may have skipped an earlier failed suite.
 * @param {unknown} response
 * @param {string} sha
 * @param {string} gateJob
 * @param {string} verifyStepPrefix
 */
function cumulativeGate(response, sha, gateJob, verifyStepPrefix) {
	if (!isEntry(response)) {
		return false;
	}
	const jobs = entries(response["jobs"]);
	if (jobs.length !== response["total_count"]) {
		return false;
	}
	const gates = jobs.filter((job) => job["name"] === gateJob);
	if (gates.length !== 1 || gates[0]?.["conclusion"] !== "success") {
		return false;
	}
	const proof = entries(gates[0]["steps"]).filter((step) => step["name"] === `${verifyStepPrefix}${sha}`);
	return proof.length === 1 && proof[0]?.["conclusion"] === "success";
}

/**
 * One page and one attempt suffice: if the nearest candidate lacks proof,
 * bootstrap a new baseline with a full matrix rather than walking old runs.
 * @param {string} repo
 * @param {string[]} ancestors
 * @param {{ workflowPath?: string; gateJob?: string; verifyStepPrefix?: string }=} options
 */
export function verifiedBaseline(repo, ancestors, options = {}) {
	const workflowPath = options.workflowPath ?? DEFAULT_WORKFLOW_PATH;
	const gateJob = options.gateJob ?? DEFAULT_GATE_JOB;
	const verifyStepPrefix = options.verifyStepPrefix ?? DEFAULT_VERIFY_STEP_PREFIX;
	const workflowFile = workflowFileName(workflowPath);
	if (workflowFile === undefined || gateJob === "") {
		return;
	}
	const response = api(repo, `actions/workflows/${workflowFile}/runs?event=push&branch=main&status=success`);
	if (!isEntry(response)) {
		return;
	}
	const candidates = new Map(entries(response["workflow_runs"]).map((run) => [run["head_sha"], run]));
	const sha = ancestors.find((ancestor) => candidates.has(ancestor));
	const run = candidates.get(sha);
	if (sha === undefined || !run || !hasAttempt(run) || !successfulPush(run, repo, workflowPath)) {
		return;
	}
	const jobs = api(repo, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
	if (cumulativeGate(jobs, sha, gateJob, verifyStepPrefix)) {
		return sha;
	}
	return;
}

/**
 * @param {unknown} response
 * @param {Push} push
 * @returns {Rerun | {kind: "pull", tip: string}}
 */
function mergedPull(response, { repo, head }) {
	const pulls = entries(response);
	if (pulls.length === 0) {
		return rerun("no PR associated with this push");
	}
	if (pulls.length !== 1) {
		return rerun("multiple PRs associated with this push");
	}
	const [pr] = pulls;
	if (!pr || !isMergeCommit(pr, head)) {
		return rerun("push is not the PR's merge commit");
	}
	if (!targetsMain(pr["base"], repo)) {
		return rerun("PR did not target this repository's main");
	}
	if (!isEntry(pr["head"]) || !isEntry(pr["head"]["repo"]) || pr["head"]["repo"]["full_name"] !== repo) {
		return rerun("PR head is not from this repository");
	}
	if (typeof pr["head"]["sha"] !== "string") {
		return rerun("CI head does not match the PR");
	}
	return { kind: "pull", tip: pr["head"]["sha"] };
}

/**
 * @param {Entry} pr
 * @param {string} head
 */
function isMergeCommit(pr, head) {
	return typeof pr["merged_at"] === "string" && pr["merged_at"] !== "" && pr["merge_commit_sha"] === head;
}

/**
 * @param {unknown} base
 * @param {string} repo
 */
function targetsMain(base, repo) {
	return isEntry(base) && base["ref"] === "main" && isEntry(base["repo"]) && base["repo"]["full_name"] === repo;
}

/**
 * @param {string} workflowPath
 * @returns {string | undefined}
 */
function workflowFileName(workflowPath) {
	if (!workflowPath.startsWith(WORKFLOW_DIR)) {
		return;
	}
	const file = workflowPath.slice(WORKFLOW_DIR.length);
	if (file === "" || file.includes("/")) {
		return;
	}
	return file;
}

/**
 * @param {unknown} response
 * @param {string} repo
 * @param {string} tip
 * @param {string} workflowPath
 * @returns {Rerun | {kind: "run", id: number, attempt: number}}
 */
function successfulRun(response, repo, tip, workflowPath) {
	if (!isEntry(response)) {
		return rerun("ambiguous PR CI run list");
	}
	const workflow_runs = entries(response["workflow_runs"]);
	const { total_count } = response;
	if (total_count === 0) {
		return rerun("no successful CI run for the PR head");
	}
	if (total_count !== 1 || workflow_runs.length !== 1) {
		return rerun("ambiguous PR CI run list");
	}
	const [run] = workflow_runs;
	if (!run || !hasAttempt(run)) {
		return rerun("missing PR CI run ID or attempt");
	}
	if (!sameHead(run, repo, tip)) {
		return rerun("CI head does not match the PR");
	}
	if (!prWorkflow(run, workflowPath)) {
		return rerun("run is not PR CI");
	}
	if (run["conclusion"] !== "success") {
		return rerun("PR CI did not pass");
	}

	return { kind: "run", id: run.id, attempt: run.run_attempt };
}

/**
 * @param {Entry} run
 * @param {string} repo
 * @param {string} tip
 */
function sameHead(run, repo, tip) {
	return isEntry(run["head_repository"]) && run["head_repository"]["full_name"] === repo && run["head_sha"] === tip;
}

/**
 * @param {Entry} run
 * @param {string} workflowPath
 */
function prWorkflow(run, workflowPath) {
	return run["path"] === workflowPath && run["event"] === "pull_request";
}

/**
 * PR scope uses a merge-base diff; the push's diff can require additional lanes.
 * @param {unknown} response
 * @param {readonly string[]} labels
 * @param {string} gateJob
 * @returns {Rerun | {kind: "checkout", sha: string}}
 */
function verifiedJobs(response, labels, gateJob) {
	if (!isEntry(response)) {
		return rerun("incomplete PR CI job list");
	}
	const jobs = entries(response["jobs"]);
	if (jobs.length !== response["total_count"]) {
		return rerun("incomplete PR CI job list");
	}
	if (labels.length === 0) {
		return rerun("no matrix lanes selected");
	}
	// Match the full matrix label, including the shard index and count. No single Roam job proves the whole suite.
	const byName = Map.groupBy(jobs, (job) => job["name"]);
	const required = gateJob === "" ? ["scope", ...labels] : ["scope", gateJob, ...labels];
	for (const name of required) {
		const matches = byName.get(name);
		if (!matches) {
			return rerun(`missing PR job: ${name}`);
		}
		if (matches.length !== 1) {
			return rerun(`duplicate PR job: ${name}`);
		}
		if (!matches.every((job) => job["conclusion"] === "success")) {
			return rerun(`PR job did not pass: ${name}`);
		}
	}

	// On pull_request, github.sha is the tested merge commit; run.head_sha is the branch tip.
	const scope = byName.get("scope")?.[0];
	return checkoutStep(scope?.["steps"]);
}

/**
 * @param {unknown} steps
 * @returns {Rerun | {kind: "checkout", sha: string}}
 */
function checkoutStep(steps) {
	const checkouts = entries(steps).filter(
		(step) => typeof step["name"] === "string" && /^Checkout [0-9a-f]{40}$/.test(step["name"]),
	);
	const [step] = checkouts;
	if (checkouts.length !== 1 || typeof step?.["name"] !== "string") {
		return rerun("missing or ambiguous PR checkout step");
	}
	if (step["conclusion"] !== "success") {
		return rerun("PR checkout did not pass");
	}
	return { kind: "checkout", sha: step["name"].slice("Checkout ".length) };
}

/**
 * @param {Push} push
 * @param {Get} get
 * @returns {Rerun | {kind: "reuse", id: number}}
 */
export function verifiedRun(push, get) {
	const workflowPath = push.workflowPath ?? DEFAULT_WORKFLOW_PATH;
	const gateJob = push.gateJob ?? DEFAULT_GATE_JOB;
	const workflowFile = workflowFileName(workflowPath);
	if (workflowFile === undefined) {
		return rerun("invalid workflow path");
	}
	const pull = mergedPull(get(`commits/${push.head}/pulls`, "associated pull requests"), push);
	if (pull.kind === "rerun") {
		return pull;
	}
	const runs = get(
		`actions/workflows/${workflowFile}/runs?event=pull_request&status=success&head_sha=${pull.tip}`,
		"PR workflow runs",
	);
	const run = successfulRun(runs, push.repo, pull.tip, workflowPath);
	if (run.kind === "rerun") {
		return run;
	}
	const jobs = get(`actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`, "PR CI jobs");
	const checkout = verifiedJobs(jobs, push.labels, gateJob);
	if (checkout.kind === "rerun") {
		return checkout;
	}
	const merge = get(`git/commits/${checkout.sha}`, "tested merge commit");
	return verifyMerge(merge, checkout.sha, push, pull.tip) ?? { kind: "reuse", id: run.id };
}

/**
 * @param {unknown} merge
 * @param {string} sha
 * @param {Push} push
 * @param {string} tip
 */
function verifyMerge(merge, sha, { tree, base }, tip) {
	if (!isEntry(merge) || merge["sha"] !== sha) {
		return rerun("PR checkout does not identify a two-parent merge");
	}
	const parents = entries(merge["parents"]);
	if (parents.length !== 2) {
		return rerun("PR checkout does not identify a two-parent merge");
	}
	if (!isEntry(merge["tree"]) || merge["tree"]["sha"] !== tree) {
		return rerun("pushed tree differs from the tested merge tree");
	}
	if (parents[0]?.["sha"] !== base) {
		return rerun("tested merge base differs from the previous main commit");
	}
	if (parents[1]?.["sha"] !== tip) {
		return rerun("tested merge does not include the PR head as its second parent");
	}
	return;
}

/**
 * @param {Push} push
 * @param {Get} get
 */
function verifyPush(push, get) {
	const result = verifiedRun(push, get);
	return result.kind === "reuse" ? { ...result, repo: push.repo } : result;
}

/** @param {unknown} value @returns {value is string[]} */
function isMatrix(value) {
	return Array.isArray(value) && value.every((label) => typeof label === "string");
}

/**
 * @param {{ workflowPath?: string | undefined; gateJob?: string | undefined }} options
 */
function resolveReuseOptions(options) {
	const { WORKFLOW_PATH, GATE_JOB } = process.env;
	return {
		workflowPath:
			options.workflowPath ??
			(WORKFLOW_PATH !== undefined && WORKFLOW_PATH !== "" ? WORKFLOW_PATH : DEFAULT_WORKFLOW_PATH),
		gateJob: options.gateJob ?? (GATE_JOB !== undefined ? GATE_JOB : DEFAULT_GATE_JOB),
	};
}

/**
 * @param {string | undefined} repo
 * @param {{ workflowPath?: string | undefined; gateJob?: string | undefined }=} options
 */
function checkPush(repo, options = {}) {
	const { GITHUB_SHA: head, BASE: base, REQUIRED_JOBS } = process.env;
	const { workflowPath, gateJob } = resolveReuseOptions(options);
	// Only report a known source, never command output, credentials or API response bodies.
	let source = "Git checkout";
	try {
		const [checkout, parent, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^", "HEAD^{tree}"], {
			encoding: "utf8",
			stdio: "pipe",
		})
			.trim()
			.split("\n");
		if (head === undefined || head !== checkout) {
			return rerun("checkout does not match the pushed commit");
		}
		if (base === undefined || base !== parent || tree === undefined) {
			return rerun("push is not a single commit on the previous main");
		}
		source = "selected matrix";
		/** @type {unknown} */
		const labels = JSON.parse(REQUIRED_JOBS ?? "");
		if (!isMatrix(labels)) {
			return rerun("could not read selected matrix");
		}
		if (repo === undefined) {
			return rerun("could not read GitHub API: associated pull requests");
		}
		return verifyPush({ repo, head, base, tree, labels, workflowPath, gateJob }, (path, resource) => {
			source = `GitHub API: ${resource}`;
			return api(repo, path);
		});
	} catch {
		return rerun(`could not read ${source}`);
	}
}

/**
 * @param {"GITHUB_STEP_SUMMARY" | "GITHUB_OUTPUT"} variable
 * @param {string} line
 */
function append(variable, line) {
	const path = process.env[variable];
	if (path === undefined) {
		throw new TypeError(`${variable} must be set`);
	}
	appendFileSync(path, line);
}

if (import.meta.main) {
	const { values } = parseArgs({
		allowPositionals: false,
		options: {
			"workflow-path": { type: "string" },
			"gate-job": { type: "string" },
		},
	});
	const result = checkPush(process.env["GITHUB_REPOSITORY"], {
		workflowPath: values["workflow-path"],
		gateJob: values["gate-job"],
	});
	if (result.kind === "reuse") {
		append(
			"GITHUB_STEP_SUMMARY",
			`Matrix passed in [PR CI](https://github.com/${result.repo}/actions/runs/${result.id}).\n`,
		);
		append("GITHUB_OUTPUT", "verified=true\n");
	} else {
		append("GITHUB_STEP_SUMMARY", `Running matrix: ${result.reason}.\n`);
	}
}
