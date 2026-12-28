// How the harness's worker registries compose (`compose.ts`): the always-installed extensions by name, the first by
// plugin name keeping a name; Durable's run settings with one owner per field or compaction subfield; a session
// input one plugin gives, `null` when none does.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineExtension, type Extension } from "@earendil-works/pi-roam/v1/worker";
import { onlyContribution, pluginsByName, runSettings } from "../compose.ts";
import type { RunSettings } from "../contract.worker.ts";

/** A table entry of `plugin` holding `value`. */
const entry = <C>(plugin: string, value: C) => ({ plugin, version: 1, value });

/** A compose context collecting its reports. */
const reporting = () => {
	const reports: { message: string; plugins: readonly string[] }[] = [];
	return { reports, context: { report: (conflict: (typeof reports)[number]) => void reports.push(conflict) } };
};

describe("HarnessPlugins", () => {
	it("keys extensions by name in table order; a name contributed twice keeps the first, reported", () => {
		const { reports, context } = reporting();
		const a = defineExtension({ name: "a" });
		const value = pluginsByName(
			[
				entry<readonly Extension[]>("p1", [a, defineExtension({ name: "b" })]),
				entry<readonly Extension[]>("p2", [defineExtension({ name: "a" }), defineExtension({ name: "c" })]),
			],
			context,
		);
		assert.deepEqual([...value.keys()], ["a", "b", "c"]);
		assert.equal(value.get("a")?.value, a);
		assert.equal(value.get("c")?.plugin, "p2");
		assert.deepEqual(
			reports.map(({ plugins }) => plugins),
			[["p1", "p2"]],
		);
	});
});

describe("HarnessSettings", () => {
	it("takes each field from the first plugin that sets it, reports a second, keeps its other fields", () => {
		const { reports, context } = reporting();
		const value = runSettings(
			[
				entry<RunSettings>("compaction", { compaction: { reserveTokens: 1 }, restartLimit: 3 }),
				entry<RunSettings>("policies", {
					compaction: { reserveTokens: 3, keepRecentTokens: 2 },
					retry: { maxRetries: 1 },
				}),
			],
			context,
		);
		assert.deepEqual(value, {
			steeringMode: "all",
			followUpMode: "all",
			compaction: { reserveTokens: 1, keepRecentTokens: 2 },
			restartLimit: 3,
			retry: { maxRetries: 1 },
		});
		assert.deepEqual(reports, [
			{ message: 'the run setting "compaction.reserveTokens" is set twice', plugins: ["compaction", "policies"] },
		]);
	});

	it("gives Pi Roam's queue modes and Durable's other defaults without a contribution; a plugin's own wins", () => {
		assert.deepEqual(runSettings([], reporting().context), { steeringMode: "all", followUpMode: "all" });
		const own = runSettings([entry<RunSettings>("queues", { steeringMode: "one-at-a-time" })], reporting().context);
		assert.deepEqual(own, { steeringMode: "one-at-a-time", followUpMode: "all" });
	});
	it("validates typed stream options and agent run policy defaults, dropping and reporting invalid entries", () => {
		const valid = reporting();
		const composed = runSettings(
			[
				entry<RunSettings>("stream-ctrl", {
					stream: { thinkingDisplay: "omitted", serviceTier: "priority", disableContinuation: true },
					agent: { maxTurns: 8, persistence: "persistent", renewPersistentDeadline: true },
				}),
			],
			valid.context,
		);
		assert.deepEqual(composed.stream, {
			thinkingDisplay: "omitted",
			serviceTier: "priority",
			disableContinuation: true,
		});
		assert.deepEqual(composed.agent, { maxTurns: 8, persistence: "persistent", renewPersistentDeadline: true });
		assert.deepEqual(valid.reports, []);

		const invalid = reporting();
		const sanitized = runSettings(
			[
				entry<RunSettings>("bad", {
					stream: {
						thinkingDisplay: "bogus" as never,
						serviceTier: "warp" as never,
						timeoutMs: -1,
						websocketConnectTimeoutMs: 1.5,
						maxRetries: -2,
						maxRetryDelayMs: -3,
						headers: { kept: "yes" },
						disableContinuation: "yes" as never,
					},
					retry: { enabled: false, maxRetries: -1, baseDelayMs: 0, maxAgentDelayMs: 2.5 },
					agent: { maxTurns: 0, persistence: "forever" as never, renewPersistentDeadline: 1 as never },
				}),
			],
			invalid.context,
		);
		assert.deepEqual(sanitized.stream, { headers: { kept: "yes" } });
		assert.deepEqual(sanitized.retry, { enabled: false, baseDelayMs: 0 });
		assert.equal(sanitized.agent, undefined);
		assert.equal(invalid.reports.length, 12);
	});
	it("drops invalid settings without claiming them or losing a sibling policy", () => {
		const { reports, context } = reporting();
		const softReminder = { threshold: 0.7, hook: () => undefined };
		const value = runSettings(
			[
				entry<RunSettings>("bad", {
					stream: { serviceTier: "warp" as never },
					agent: { maxTurns: 0 },
					compaction: { softReminder: { ...softReminder, threshold: 1 }, reserveTokens: -1, enabled: true },
				}),
				entry<RunSettings>("good", {
					stream: { serviceTier: "priority" },
					agent: { maxTurns: 3 },
					compaction: { softReminder, reserveTokens: 512 },
				}),
			],
			context,
		);
		assert.deepEqual(value.compaction, { enabled: true, softReminder, reserveTokens: 512 });
		assert.deepEqual(value.stream, { serviceTier: "priority" });
		assert.deepEqual(value.agent, { maxTurns: 3 });
		assert.equal(reports.length, 4);
		assert.ok(reports.every(({ plugins }) => plugins.length === 1 && plugins[0] === "bad"));
	});
	it("rejects a soft reminder without a callable hook or numeric threshold before claiming it", () => {
		const { reports, context } = reporting();
		const softReminder = { threshold: 0.7, hook: () => undefined };
		const value = runSettings(
			[
				entry<RunSettings>("no-hook", { compaction: { softReminder: { threshold: 0.7 } as never } }),
				entry<RunSettings>("string-threshold", {
					compaction: { softReminder: { threshold: "0.7" as never, hook: () => undefined } },
				}),
				entry<RunSettings>("good", { compaction: { softReminder } }),
			],
			context,
		);
		assert.deepEqual(value.compaction, { softReminder });
		assert.deepEqual(reports, [
			{ message: "invalid compaction.softReminder: hook must be a function", plugins: ["no-hook"] },
			{
				message: "invalid compaction.softReminder: threshold must be between 0 and 1",
				plugins: ["string-threshold"],
			},
		]);
	});
	it("rejects a soft reminder with an invalid band before claiming it, so a valid sibling wins", () => {
		const softReminder = { threshold: 0.7, hook: () => undefined };
		const valid = { ...softReminder, band: { maxTokens: 1, fraction: 1 } };
		const nan = Number.NaN;
		const cases: readonly { readonly band: unknown; readonly error: string }[] = [
			{ band: { maxTokens: -1, fraction: 0.1 }, error: "band.maxTokens must be a positive safe integer" },
			{ band: { maxTokens: 0, fraction: 0.1 }, error: "band.maxTokens must be a positive safe integer" },
			{ band: { maxTokens: 1.5, fraction: 0.1 }, error: "band.maxTokens must be a positive safe integer" },
			{ band: { maxTokens: 10, fraction: 0 }, error: "band.fraction must be greater than 0 and at most 1" },
			{ band: { maxTokens: 10, fraction: 1.5 }, error: "band.fraction must be greater than 0 and at most 1" },
			{ band: { maxTokens: 10, fraction: nan }, error: "band.fraction must be greater than 0 and at most 1" },
			{ band: null, error: "band must be an object with maxTokens and fraction" },
			{ band: 1, error: "band must be an object with maxTokens and fraction" },
			{ band: [], error: "band must be an object with maxTokens and fraction" },
		];
		for (const { band, error } of cases) {
			const { reports, context } = reporting();
			const value = runSettings(
				[
					entry<RunSettings>("bad", { compaction: { softReminder: { ...softReminder, band } as never } }),
					entry<RunSettings>("good", { compaction: { softReminder: valid } }),
				],
				context,
			);
			assert.deepEqual(value.compaction, { softReminder: valid });
			assert.deepEqual(reports, [{ message: `invalid compaction.softReminder: ${error}`, plugins: ["bad"] }]);
		}
	});
	it("ignores unset optional stream and retry settings without reporting conflicts", () => {
		const { reports, context } = reporting();
		const value = runSettings(
			[
				entry<RunSettings>("unset", { stream: undefined, retry: undefined }),
				entry<RunSettings>("good", { stream: { serviceTier: "priority" }, retry: { maxRetries: 2 } }),
			],
			context,
		);
		assert.deepEqual(value.stream, { serviceTier: "priority" });
		assert.deepEqual(value.retry, { maxRetries: 2 });
		assert.deepEqual(reports, []);
	});
});

describe("a session input", () => {
	it("is null without a contribution, the one contribution's value, and the first with a second reported", () => {
		const { reports, context } = reporting();
		assert.equal(onlyContribution([], context), null);
		assert.equal(onlyContribution([entry("sessions", 1)], context), 1);
		assert.equal(onlyContribution([entry("a", 1), entry("b", 2)], context), 1);
		assert.deepEqual(
			reports.map(({ plugins }) => plugins),
			[["a", "b"]],
		);
	});
});
