// The composer shows only the current model's context estimate, and derives cache and spend from committed usage.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import type { Spend } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord, TranscriptItem } from "@earendil-works/pi-roam/v1/web";
import {
	byCost,
	type ConversationSpend,
	cacheHitRate,
	contextSemantic,
	contextThresholds,
	contextTokensFor,
	newestRequest,
	promptOf,
	promptsOf,
	sessionCostsOf,
	type Usage,
	type UsageLedger,
} from "../conversation-figures.ts";

/** An entry of `kind` with `model` messages (`head`: a head marker's first kept entry). */
const entry = (id: number, kind: string, model: readonly object[], head?: number): TranscriptItem => ({
	kind: "entry",
	entry: {
		id: ids.entry(id),
		conversationId: 1,
		kind,
		model,
		...(head === undefined ? {} : { head: ids.entry(head) }),
	} as EntryRecord,
});

/** A usage of a prompt split as given, `output` tokens and `total` dollars. */
const usage = (cacheRead: number, cacheWrite: number, input: number, output = 0, total = 0): Usage => ({
	input,
	output,
	cacheRead,
	cacheWrite,
	totalTokens: input + output + cacheRead + cacheWrite,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

const NONE = usage(0, 0, 0);
const answer = (id: number, spent: Usage, stopReason = "stop") =>
	entry(id, "pi.assistant", [{ role: "assistant", content: [], usage: spent, stopReason, timestamp: id }]);

describe("the context estimate", () => {
	it("does not pair the applied model's estimate with a different selection", () => {
		const provider = ids.thing("provider-1", ModelProvider);
		const choice = { provider, model: ids.model("faux"), thinking: "off" } as const;
		const measured = { tokens: 8754, model: { provider, model: choice.model } };
		assert.equal(contextTokensFor(measured, choice), 8754);
		assert.equal(contextTokensFor(measured, { ...choice, thinking: "high" }), 8754);
		assert.equal(contextTokensFor(measured, { ...choice, model: ids.model("another") }), undefined);
		assert.equal(
			contextTokensFor(measured, { ...choice, provider: ids.thing("provider-2", ModelProvider) }),
			undefined,
		);
		assert.equal(contextTokensFor(measured, null), undefined);
		assert.equal(contextTokensFor(null, choice), undefined);
		assert.equal(contextTokensFor({ tokens: 0, model: null }, null), 0);
	});
});

describe("the newest request", () => {
	it("is the newest answer that reported a prompt; its cache hit rate the prompt's share read from the cache", () => {
		const newest = usage(990, 5, 5, 20, 0.01);
		const items = [answer(1, usage(100, 0, 0)), answer(2, newest), answer(3, NONE, "aborted")];
		assert.equal(newestRequest(items), newest);
		assert.equal(promptOf(newest), 1000);
		assert.equal(cacheHitRate(newest), 0.99);
		assert.equal(cacheHitRate(NONE), undefined);
	});

	it("is found across a compaction", () => {
		const measured = usage(990, 5, 5, 20, 0.01);
		const items = [answer(1, measured), entry(2, "pi.compaction", [], 1)];
		assert.equal(newestRequest(items), measured, "the last request's usage stays");
	});
});

describe("what the conversation spent", () => {
	it("sums every bucket of the ledger, models' and tools'", () => {
		const ledger: UsageLedger = {
			models: { "faux/a": usage(100, 10, 1, 5, 0.5), "faux/b": usage(50, 0, 2, 1, 0.25) },
			tools: { generate: usage(0, 0, 3, 0, 1) },
		};
		const prompts = promptsOf(ledger);
		assert.deepEqual(prompts, { input: 6, cacheRead: 150, cacheWrite: 10 });
		assert.equal(cacheHitRate(prompts), 150 / 166);
	});
});

/** Conversation `key`'s spend: `total` dollars, half input and half output, its newest answer `last`. */
const spending = (key: string, total: number, last: ConversationSpend["last"] = null): ConversationSpend => ({
	conversation: key as ConversationKey,
	name: `agent-${key}`,
	costs: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
	last,
});

/** Newest answer at entry `entry`, costing `cost`. */
const answered = (entry: number, cost: number): ConversationSpend["last"] => ({ entry: ids.entry(entry), cost });

describe("the session's spend", () => {
	const spend: Spend = {
		main: "1" as ConversationKey,
		conversations: [
			spending("2", 3, answered(20, 0.5)),
			spending("1", 1, answered(10, 0.25)),
			spending("3", 0),
			spending("4", 5, answered(15, 1)),
		],
	};

	it("sums every conversation by kind; its last answer is the newest (highest entry) of theirs", () => {
		assert.deepEqual(sessionCostsOf(spend), {
			costs: { input: 4.5, output: 4.5, cacheRead: 0, cacheWrite: 0, total: 9 },
			last: 0.5,
		});
		assert.equal(sessionCostsOf({ main: spend.main, conversations: [spending(spend.main, 0)] }).last, undefined);
		assert.equal(
			sessionCostsOf({
				main: spend.main,
				conversations: [spending(spend.main, 0), spending("2", 2, "unknown")],
			}).last,
			undefined,
			"unknown while one's is unknown: it may be newer",
		);
	});

	it("lists the main conversation first, then the costliest first, leaving out the ones that spent nothing", () => {
		assert.deepEqual(
			byCost(spend).map(({ conversation }) => conversation),
			["1", "4", "2"],
		);
		assert.deepEqual(
			byCost({ main: spend.main, conversations: [spending("1", 0)] }).map(({ conversation }) => conversation),
			["1"],
			"the main conversation, also before it spent anything",
		);
	});
});

describe("rollover-aware context thresholds", () => {
	const posthorse = {
		enabled: true,
		reserveTokens: 64_000,
		keepRecentTokens: 20_000,
		backgroundTokens: 0,
		providerSummary: "auto" as const,
		pruneSearchTools: true,
	};
	const defaultCompact = {
		enabled: true,
		reserveTokens: 16_384,
		keepRecentTokens: 20_000,
		backgroundTokens: 32_768,
		providerSummary: "auto" as const,
		pruneSearchTools: true,
	};

	it("matches Durable's exact rollover threshold and scales warning/danger against usable capacity", () => {
		// Posthorse: 464k window with 64k reserve, backgroundTokens = 0 -> usable 400k, blocking rollover at 400,001.
		const thresholds = contextThresholds(464_000, posthorse);
		assert.deepEqual(thresholds, { usable: 400_000, rolloverAt: 400_001, backgroundAt: undefined });
		assert.equal(contextSemantic(319_999, 464_000, thresholds), "neutral");
		assert.equal(contextSemantic(320_000, 464_000, thresholds), "warning");
		assert.equal(contextSemantic(379_999, 464_000, thresholds), "warning");
		assert.equal(contextSemantic(380_000, 464_000, thresholds), "negative");
		assert.equal(contextSemantic(400_001, 464_000, thresholds), "negative");
	});

	it("matches Durable's exact background compaction trigger when backgroundTokens > 0", () => {
		const thresholds = contextThresholds(128_000, defaultCompact);
		assert.deepEqual(thresholds, { usable: 111_616, rolloverAt: 111_617, backgroundAt: 78_849 });
		assert.equal(contextSemantic(78_848, 128_000, thresholds), "neutral");
		assert.equal(contextSemantic(78_849, 128_000, thresholds), "warning");
	});

	it("clamps backgroundAt to 1 on small windows where usable <= backgroundTokens, matching Durable", () => {
		assert.deepEqual(contextThresholds(32_000, defaultCompact), {
			usable: 15_616,
			rolloverAt: 15_617,
			backgroundAt: 1,
		});
	});

	it("returns undefined thresholds when policy is unresolved, disabled, or reserve covers the window", () => {
		assert.equal(contextThresholds(464_000, undefined), undefined);
		assert.equal(contextThresholds(464_000, { ...posthorse, enabled: false }), undefined);
		assert.equal(contextThresholds(64_000, posthorse), undefined);
		assert.equal(contextThresholds(null, posthorse), undefined);
		assert.equal(contextSemantic(320_000, 464_000, undefined), "neutral");
		assert.equal(contextSemantic(371_200, 464_000, undefined), "warning");
		assert.equal(contextSemantic(440_800, 464_000, undefined), "negative");
	});
});
