import assert from "node:assert/strict";
import test from "node:test";
import { CLAIM_MS, macRoute, waitForMac } from "./ci-mac-capacity.mjs";

const context = "macOS capacity / 12345.1 / coding-agent,other";
const receipt = {
	context,
	creator: { id: 57411549 },
	state: "success",
	description: "Selected Node 26 suites passed on macOS",
};

await test("waitForMac waits past 45s for a late reservation and accepts passing result", async () => {
	assert.equal(CLAIM_MS, 120_000);
	let clock = 1_700_000_000_000;
	const start = clock;
	/** @type {number[]} */
	const sleeps = [];
	/** @type {string[]} */
	const logs = [];
	const route = await waitForMac({
		context,
		suites: "coding-agent,other",
		now: () => clock,
		sleep: async (ms) => {
			sleeps.push(ms);
			clock += ms;
		},
		log: (message) => logs.push(message),
		fetchStatuses: async () => {
			const elapsed = clock - start;
			if (elapsed < 90_000) {
				return [];
			}
			if (elapsed < 140_000) {
				return [
					{
						context,
						creator: { id: 374476034 },
						state: "pending",
						description: "Isolated macOS VM reserved",
						created_at: new Date(clock).toISOString(),
					},
				];
			}
			return [{ ...receipt, creator: { id: 374476034 } }];
		},
	});
	assert.equal(route, "passed");
	assert.equal(clock - start, 140_000);
	assert.deepEqual(logs, ["An isolated Apple Silicon VM accepted: coding-agent,other."]);
	// 18 unclaimed 5s polls (90s) followed by 5 claimed 10s polls (50s).
	assert.deepEqual(
		sleeps.slice(0, 18),
		Array.from({ length: 18 }, () => 5_000),
	);
	assert.deepEqual(
		sleeps.slice(18),
		Array.from({ length: 5 }, () => 10_000),
	);
});

await test("waitForMac falls back to hosted only once the full 120s claim window elapses", async () => {
	let clock = 1_700_000_000_000;
	const start = clock;
	let polls = 0;
	const route = await waitForMac({
		context,
		suites: "coding-agent",
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
		log: () => {},
		fetchStatuses: async () => {
			polls += 1;
			return [];
		},
	});
	assert.equal(route, "hosted");
	assert.equal(clock - start, 120_000);
	// Initial poll at t=0 plus 24 polls at 5s intervals through t=120s.
	assert.equal(polls, 25);
});

await test("only accept a passing controller receipt for this exact run, attempt, and suite selection", () => {
	assert.equal(macRoute([receipt], context), "passed");
	assert.equal(
		macRoute([{ ...receipt, creator: { id: 42, login: "fitchmultz-home-actions[bot]" } }], context),
		"unclaimed",
	);
	assert.equal(macRoute([receipt], "macOS capacity / 12345.2 / coding-agent,other"), "unclaimed");
	assert.equal(macRoute([receipt], "macOS capacity / 99999.1 / coding-agent,other"), "unclaimed");
	assert.equal(macRoute([receipt], "macOS capacity / 12345.1 / coding-agent"), "unclaimed");
	assert.throws(() => macRoute([{ ...receipt, state: "failure" }, receipt], context));
	assert.throws(() => macRoute([{ ...receipt, description: "unknown" }], context));
});

await test("the latest trusted receipt wins across GitHub App and personal authentication", () => {
	// Pending reservation observed on #893 before the capacity job fell back.
	const claim = {
		context,
		creator: { id: 374476034 },
		state: "pending",
		description: "Isolated macOS VM reserved",
		created_at: "2026-12-28T15:04:36Z",
	};
	const now = Date.parse("2026-12-28T15:05:03Z");
	const queued = { ...claim, description: "Queued for isolated macOS VM" };
	assert.equal(macRoute([queued], context, now), "running");
	assert.equal(macRoute([queued], context, Date.parse(queued.created_at) + 150_000), "hosted");
	assert.equal(macRoute([claim], context, now), "running");
	assert.equal(macRoute([claim, receipt], context, now), "running");
	assert.equal(macRoute([receipt, claim], context, now), "passed");
	assert.equal(macRoute([claim], context, Date.parse(claim.created_at) + 150_000), "hosted");
	const passed = { ...receipt, creator: claim.creator };
	assert.equal(macRoute([passed, claim], context), "passed");
	assert.equal(macRoute([{ ...passed, description: "Hosted fallback" }, claim], context), "hosted");
	assert.throws(() => macRoute([{ ...passed, state: "failure" }, receipt], context));
});

await test("a live claim waits; lost capacity or explicit release requires the full hosted suite", () => {
	const active = { ...receipt, state: "pending", created_at: new Date(0).toISOString() };
	assert.equal(macRoute([active], context, 60_000), "running");
	assert.equal(macRoute([active], context, 151_000), "hosted");
	assert.equal(macRoute([{ ...receipt, description: "Hosted fallback" }, active], context), "hosted");
});
