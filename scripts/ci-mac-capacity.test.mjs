import assert from "node:assert/strict";
import test from "node:test";
import { macRoute } from "./ci-mac-capacity.mjs";

const context = "macOS capacity / 12345.1 / coding-agent,other";
const receipt = { context, creator: { id: 57411549 }, state: "success", description: "Selected Node 26 suites passed on macOS" };

await test("only accept a passing receipt from the owner for this exact run and attempt", () => {
	assert.equal(macRoute([receipt], context), "passed");
	assert.equal(macRoute([{ ...receipt, creator: { id: 42 } }], context), "unclaimed");
	assert.equal(macRoute([receipt], "macOS capacity / 12345.2 / coding-agent,other"), "unclaimed");
	assert.equal(macRoute([receipt], "macOS capacity / 99999.1 / coding-agent,other"), "unclaimed");
	assert.equal(macRoute([receipt], "macOS capacity / 12345.1 / coding-agent"), "unclaimed");
	assert.throws(() => macRoute([{ ...receipt, state: "failure" }, receipt], context));
	assert.throws(() => macRoute([{ ...receipt, description: "unknown" }], context));
});

await test("a live claim waits; lost capacity or explicit release requires the full hosted suite", () => {
	const active = { ...receipt, state: "pending", created_at: new Date(0).toISOString() };
	assert.equal(macRoute([active], context, 60_000), "running");
	assert.equal(macRoute([active], context, 151_000), "hosted");
	assert.equal(macRoute([{ ...receipt, description: "Hosted fallback" }, active], context), "hosted");
});
