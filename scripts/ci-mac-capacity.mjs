// Wait for an owner-attested result on the tested commit, never on a PR's branch tip.
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// The controller polls every 10s and renews an active reservation every 45s.
const CLAIM_MS = 45_000;
const LEASE_MS = 150_000;

export function macRoute(statuses, context, now) {
	// GitHub lists commit statuses newest first. Never accept a different actor's
	// green check, an old attempt, or a green handoff to the hosted runner as proof.
	const receipt = statuses.find((s) => s.context === context && s.creator?.id === 57411549);
	if (!receipt) return "unclaimed";
	if (receipt.state === "pending") {
		return now - Date.parse(receipt.created_at) < LEASE_MS ? "running" : "hosted";
	}
	if (receipt.state === "success" && receipt.description === "Hosted fallback") return "hosted";
	if (receipt.state === "success" && receipt.description === "Selected Node 26 suites passed on macOS") return "passed";
	throw new Error("Isolated macOS suite failed or returned an invalid result");
}

async function waitForMac() {
	const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SHA, GH_TOKEN, MAC_SUITES } = process.env;
	const context = `macOS capacity / ${GITHUB_RUN_ID}.${GITHUB_RUN_ATTEMPT} / ${MAC_SUITES}`;
	const url = `https://api.github.com/repos/fitchmultz/pi/commits/${GITHUB_SHA}/statuses?per_page=100`;
	const hardStop = Date.now() + 60 * 60_000;
	let deadline = Date.now() + CLAIM_MS;
	let claimed = false;
	for (;;) {
		let statuses;
		try {
			const response = await fetch(url, { headers: { Authorization: `Bearer ${GH_TOKEN}` }, signal: AbortSignal.timeout(10_000) });
			if (response.ok) statuses = await response.json();
		} catch {
			// Temporary API failures are not test results. Require the full hosted suite on expiry.
		}
		if (statuses) {
			const route = macRoute(statuses, context, Date.now());
			if (route === "passed" || route === "hosted") return route;
			if (route === "running") {
				if (!claimed) console.log(`An isolated Apple Silicon VM accepted: ${MAC_SUITES}.`);
				claimed = true;
				deadline = Math.min(hardStop, Date.now() + LEASE_MS);
			}
		}
		if (Date.now() >= deadline) return "hosted";
		await delay(claimed ? 10_000 : 5_000);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const route = await waitForMac();
	console.log(route === "passed" ? "Isolated macOS suite passed." : "Scheduling the full suite on GitHub-hosted macOS.");
	appendFileSync(process.env.GITHUB_OUTPUT, `route=${route}\n`);
}
