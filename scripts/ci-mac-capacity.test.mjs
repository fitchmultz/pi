import assert from "node:assert/strict";
import test from "node:test";
import { macRoute } from "./ci-mac-capacity.mjs";

const context = "macOS capacity / 12345.1 / coding-agent,other";
const receipt = { context, creator: { id: 57411549 }, state: "success", description: "Selected Node 26 suites passed on macOS" };

await test("only accept a passing controller receipt for this exact run, attempt, and suite selection", () => {
	assert.equal(macRoute([receipt], context), "passed");
	assert.equal(macRoute([{ ...receipt, creator: { id: 42, login: "fitchmultz-home-actions[bot]" } }], context), "unclaimed");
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
