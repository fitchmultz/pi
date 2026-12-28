// Wait for a controller-attested result on the tested commit, never on a PR's branch tip.
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// The controller polls every 10s and renews an active reservation every 45s.
const CLAIM_MS = 45_000;
const LEASE_MS = 150_000;
// GitHub status creator IDs for gh-personal and the controller's App installation.
const OWNER_ID = 57411549; // fitchmultz
const CONTROLLER_BOT_ID = 374476034; // fitchmultz-home-actions[bot]

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {readonly unknown[]} statuses
 * @param {string} context
 * @param {number} [now]
 */
export function macRoute(statuses, context, now) {
	// GitHub lists commit statuses newest first. Never accept a different actor's
	// green check, an old attempt, or a green handoff to the hosted runner as proof.
	const receipt = statuses.find(
		(s) => isObject(s) && s.context === context && isObject(s.creator) &&
			(s.creator.id === OWNER_ID || s.creator.id === CONTROLLER_BOT_ID),
	);
	if (!isObject(receipt)) {return "unclaimed";}
	if (receipt.state === "pending") {
		return now !== undefined && typeof receipt.created_at === "string" && now - Date.parse(receipt.created_at) < LEASE_MS
			? "running" : "hosted";
	}
	if (receipt.state === "success" && receipt.description === "Hosted fallback") {return "hosted";}
	if (receipt.state === "success" && receipt.description === "Selected Node 26 suites passed on macOS") {return "passed";}
	throw new Error("Isolated macOS suite failed or returned an invalid result");
}

/**
 * @param {string} url
 * @param {string} token
 * @returns {Promise<unknown[]>}
 */
async function fetchStatuses(url, token) {
	try {
		const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
		if (response.ok) {
			/** @type {unknown} */
			const statuses = await response.json();
			if (Array.isArray(statuses)) {
				/** @type {unknown[]} */
				const entries = statuses;
				return entries;
			}
		}
	} catch {
		// Temporary API failures are not test results. Require the full hosted suite on expiry.
	}
	return [];
}

async function waitForMac() {
	const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SHA, MAC_SUITES } = process.env;
	const GH_TOKEN = process.env.GH_TOKEN ?? "";
	const context = `macOS capacity / ${String(GITHUB_RUN_ID)}.${String(GITHUB_RUN_ATTEMPT)} / ${String(MAC_SUITES)}`;
	const url = `https://api.github.com/repos/fitchmultz/pi/commits/${String(GITHUB_SHA)}/statuses?per_page=100`;
	const hardStop = Date.now() + 60 * 60_000;
	let deadline = Date.now() + CLAIM_MS;
	let claimed = false;
	for (;;) {
		const route = macRoute(await fetchStatuses(url, GH_TOKEN), context, Date.now());
		if (route === "passed" || route === "hosted") {return route;}
		if (route === "running") {
			if (!claimed) {console.log(`An isolated Apple Silicon VM accepted: ${String(MAC_SUITES)}.`);}
			claimed = true;
			deadline = Math.min(hardStop, Date.now() + LEASE_MS);
		}
		if (Date.now() >= deadline) {return "hosted";}
		await delay(claimed ? 10_000 : 5_000);
	}
}

const entry = process.argv[1];
if (entry !== undefined && entry !== "" && import.meta.url === pathToFileURL(entry).href) {
	const route = await waitForMac();
	console.log(route === "passed" ? "Isolated macOS suite passed." : "Scheduling the full suite on GitHub-hosted macOS.");
	const outputPath = process.env.GITHUB_OUTPUT;
	if (outputPath === undefined || outputPath === "") {throw new TypeError("GITHUB_OUTPUT must be set");}
	appendFileSync(outputPath, `route=${route}\n`);
}
