// The figures' derivation from a conversation's committed state (`conversation-figures.ts`, pure): nothing said is
// all empty; the context is the newest measured request plus estimates of what came after it (pi-ai's 3.5 characters a
// token), an answer Durable leaves out of the context measures nothing, a head marker (a compaction) ends the walk with
// its own messages and the entries it keeps estimated, an earlier page or a gap before a measure leaves it unknown, a mention's
// expansion or a system prompt the feed emptied counts as what it held; the newest request is found across a compaction and its usage
// gives the cache hit rate; the ledger's buckets sum to the conversation's prompts; the session's conversations sum to
// what it spent, its newest answer the newest of theirs, and the agents list main first, then the costliest. The page's copies of
// Durable's and pi-ai's measures give the originals' numbers for the same transcripts (Durable's `estimateContext`, which
// Durable does not export, read once for each and pinned here).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { Spend } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord, TranscriptItem } from "@earendil-works/pi-roam/v1/web";
import {
	byCost,
	type ConversationSpend,
	cacheHitRate,
	contextSemantic,
	contextThresholds,
	promptOf,
	promptsOf,
	sessionCostsOf,
	transcriptFigures,
	type Usage,
	type UsageLedger,
} from "../conversation-figures.ts";

let id = 0;

/** An entry of `kind` with `model` messages (`head`: a head marker's first kept entry). */
const entry = (kind: string, model: readonly object[], head?: number): TranscriptItem => ({
	kind: "entry",
	entry: {
		id: ids.entry(++id),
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
/** `chars` characters of text: `chars / 3.5` tokens, rounded up. */
const text = (chars: number) => "x".repeat(chars);
const user = (chars: number) => entry("pi.user", [{ role: "user", content: text(chars), timestamp: id }]);
const answer = (spent: Usage, chars = 7, stopReason = "stop") =>
	entry("pi.assistant", [
		{ role: "assistant", content: [{ type: "text", text: text(chars) }], usage: spent, stopReason, timestamp: id },
	]);
const result = (chars: number) =>
	entry("pi.tool-result", [
		{ role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text: text(chars) }] },
	]);

describe("the context's size", () => {
	it("is 0 with nothing said, and no request or spend is known", () => {
		assert.deepEqual(transcriptFigures([]), { context: 0, last: undefined });
	});

	it("before the first answer, estimates what was said: 3.5 characters a token, rounded up", () => {
		id = 0;
		assert.equal(transcriptFigures([user(7), user(8)]).context, 2 + 3);
	});

	it("is the newest measured request plus estimates of the entries after it", () => {
		id = 0;
		const items = [user(70), answer(usage(900, 50, 10, 40)), result(35), result(7)];
		assert.equal(transcriptFigures(items).context, 1000 + 10 + 2);
	});

	it("skips an answer Durable leaves out of the context (aborted, failed): neither measured nor estimated", () => {
		id = 0;
		const items = [answer(usage(500, 0, 0)), user(7), answer(usage(900, 0, 0), 70, "aborted")];
		assert.equal(transcriptFigures(items).context, 500 + 2);
	});

	it("after a head marker, measures nothing before it: its messages and the entries it keeps, estimated", () => {
		id = 0;
		const kept = user(7); // entry 1, the first the marker keeps
		const items = [
			kept,
			answer(usage(5000, 0, 0), 35), // entry 2, measured before the compaction: no longer counts
			entry("pi.compaction", [{ role: "user", content: text(70), timestamp: 3 }], 1), // entry 3
			user(14), // entry 4
		];
		assert.equal(transcriptFigures(items).context, 4 + 20 + 2 + 10);
	});

	it("is unknown while an earlier page or a gap comes before its measure: the part held is not the size", () => {
		id = 0;
		const items: TranscriptItem[] = [{ kind: "earlier" }, user(7), user(7)];
		assert.equal(transcriptFigures(items).context, undefined);
		const measured: TranscriptItem[] = [{ kind: "earlier" }, answer(usage(0, 0, 1000)), user(7)];
		assert.equal(transcriptFigures(measured).context, 1000 + 2, "a measure held: known");
	});

	it("counts a mention's expansion the feed emptied as what it held: a text's characters, an image", () => {
		id = 0;
		const emptied = (held: unknown) => ({ type: "text", text: "", emptied: held });
		const input = entry("pi.harness.input", [
			{
				role: "user",
				content: [
					{ type: "text", text: text(7) },
					emptied({ type: "text", chars: 35_000 }),
					emptied({ type: "image" }),
					// Off the wire: a size of no known shape counts as the empty text it is.
					emptied({ type: "text", chars: "many" }),
					emptied("35000"),
				],
				timestamp: 2,
			},
		]);
		const items = [answer(usage(1000, 0, 0)), input];
		assert.equal(transcriptFigures(items).context, 1000 + Math.ceil((7 + 35_000 + 4800) / 3.5));
	});

	it("counts a system message the feed emptied as what it held, and one with its text by its text", () => {
		id = 0;
		const emptied = { role: "system", content: "", emptied: { type: "text", chars: 700 }, timestamp: 1 };
		assert.equal(transcriptFigures([entry("pi.system", [emptied])]).context, 200);
		const whole = { role: "system", content: "", sections: { rules: text(700) }, timestamp: 1 };
		assert.equal(transcriptFigures([entry("pi.system", [whole])]).context, 200);
	});

	it("counts a thinking block, a tool call's name and arguments, and an image as 4,800 characters", () => {
		id = 0;
		const items = [
			entry("pi.assistant", [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: text(7) },
						{ type: "toolCall", id: "c", name: "read", arguments: { p: "x" } },
					],
					usage: NONE,
					stopReason: "toolUse",
					timestamp: 1,
				},
			]),
			entry("pi.tool-result", [
				{
					role: "toolResult",
					toolCallId: "c",
					toolName: "read",
					content: [{ type: "image", data: "", mimeType: "" }],
				},
			]),
		];
		// 7 + 4 + 9 ({"p":"x"}) = 20 characters: 6 tokens; the image 4,800: 1,372.
		assert.equal(transcriptFigures(items).context, 6 + 1372);
	});
});

describe("the newest request", () => {
	it("is the newest answer that reported a prompt; its cache hit rate the prompt's share read from the cache", () => {
		id = 0;
		const newest = usage(990, 5, 5, 20, 0.01);
		const items = [answer(usage(100, 0, 0)), answer(newest), answer(NONE, 7, "aborted")];
		const { last } = transcriptFigures(items);
		assert.equal(last, newest);
		assert.equal(promptOf(newest), 1000);
		assert.equal(cacheHitRate(newest), 0.99);
		assert.equal(cacheHitRate(NONE), undefined);
	});

	it("is found across a compaction, whose head ends only the context's measure", () => {
		id = 0;
		const measured = usage(990, 5, 5, 20, 0.01);
		const items = [
			answer(measured, 7), // entry 1, kept by the marker
			entry("pi.compaction", [{ role: "user", content: text(70), timestamp: 2 }], 1),
		];
		const { context, last } = transcriptFigures(items);
		assert.equal(last, measured, "the last request's usage stays");
		assert.equal(context, 2 + 20, "the context estimated from the marker on, not the measure before it");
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

describe("the copies of Durable's and pi-ai's measures", () => {
	/**
	 * Transcripts of every kind the copies count, each built from entry 1 on, with what Durable's `estimateContext`
	 * answers for its context view (`readContext`'s selection: the newest head marker, then the entries from its head on
	 * but markers, the excluded answers left out), read from Durable's source and pinned.
	 */
	const transcripts: Record<string, readonly [() => TranscriptItem[], number]> = {
		"inputs only": [() => [user(7), user(8)], 5],
		"a measured answer and results after it": [
			() => [user(70), answer(usage(900, 50, 10, 40)), result(35), result(7)],
			1012,
		],
		"a measure without totalTokens": [() => [answer({ ...usage(300, 20, 5, 9), totalTokens: 0 }), user(10)], 337],
		"an aborted answer, left out": [
			() => [answer(usage(500, 0, 0)), user(7), answer(usage(900, 0, 0), 70, "aborted")],
			502,
		],
		"a head marker and the entries it keeps": [
			() => [
				user(7),
				answer(usage(5000, 0, 0), 35),
				entry("pi.compaction", [{ role: "user", content: text(70), timestamp: 3 }], 1),
				user(14),
			],
			36,
		],
		"thinking, a tool call, an image": [
			() => [
				entry("pi.assistant", [
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: text(7) },
							{ type: "text", text: text(3) },
							{ type: "toolCall", id: "c", name: "read", arguments: { path: "src/index.ts" } },
						],
						usage: NONE,
						stopReason: "toolUse",
						timestamp: 1,
					},
				]),
				entry("pi.tool-result", [
					{
						role: "toolResult",
						toolCallId: "c",
						toolName: "read",
						content: [
							{ type: "text", text: text(11) },
							{ type: "image", data: "", mimeType: "image/png" },
						],
					},
				]),
			],
			1386,
		],
		"a system message: texts, sections, tools": [
			() => [
				entry("pi.system", [
					{
						role: "system",
						content: [
							{ type: "text", text: text(5) },
							{ type: "text", text: text(6) },
						],
						sections: { a: text(9), gone: null, empty: "" },
						toolsAdded: [{ name: "read", description: "Reads a file.", parameters: { type: "object" } }],
						toolsRemoved: [],
						timestamp: 1,
					},
				]),
				user(4),
			],
			32,
		],
	};

	for (const [name, [transcript, estimated]] of Object.entries(transcripts)) {
		it(`matches Durable's estimateContext: ${name}`, () => {
			id = 0;
			assert.equal(transcriptFigures(transcript()).context, estimated);
		});
	}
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
		assert.equal(sessionCostsOf({ main: spend.main, conversations: [spending("1", 0)] }).last, undefined);
		assert.equal(
			sessionCostsOf({
				main: spend.main,
				conversations: [spending("1", 1, answered(10, 0.25)), spending("2", 2, "unknown")],
			}).last,
			undefined,
			"unknown while one's is unknown: it may be newer",
		);
	});

	it("lists the main conversation first, then the costliest first, leaving out those that spent nothing", () => {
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
		assert.deepEqual(thresholds, {
			usable: 400_000,
			rolloverAt: 400_001,
			backgroundAt: undefined,
		});
		// Warning at 80% of usable (320,000), danger at 95% of usable (380,000) or at rolloverAt (400,001).
		assert.equal(contextSemantic(319_999, 464_000, thresholds), "neutral");
		assert.equal(contextSemantic(320_000, 464_000, thresholds), "warning");
		assert.equal(contextSemantic(379_999, 464_000, thresholds), "warning");
		assert.equal(contextSemantic(380_000, 464_000, thresholds), "negative");
		assert.equal(contextSemantic(400_001, 464_000, thresholds), "negative");
	});

	it("matches Durable's exact background compaction trigger when backgroundTokens > 0", () => {
		// Durable triggers background compaction when tokens > usable - backgroundTokens (i.e. >= usable - backgroundTokens + 1).
		const thresholds = contextThresholds(128_000, defaultCompact);
		assert.deepEqual(thresholds, {
			usable: 111_616,
			rolloverAt: 111_617,
			backgroundAt: 78_849,
		});
		// Reaching backgroundAt enters warning even before 80% of usable (89,292.8).
		assert.equal(contextSemantic(78_848, 128_000, thresholds), "neutral");
		assert.equal(contextSemantic(78_849, 128_000, thresholds), "warning");
		assert.equal(contextSemantic(106_036, 128_000, thresholds), "negative");
	});

	it("clamps backgroundAt to 1 on small windows where usable <= backgroundTokens, matching Durable", () => {
		// 32k window with 16,384 reserve and 32,768 backgroundTokens: usable = 15,616, blocking - background = -17,152.
		// Durable triggers background compaction on any positive token count (`tokens > -17,152`).
		const thresholds = contextThresholds(32_000, defaultCompact);
		assert.deepEqual(thresholds, {
			usable: 15_616,
			rolloverAt: 15_617,
			backgroundAt: 1,
		});
		assert.equal(contextSemantic(1, 32_000, thresholds), "warning");
	});

	it("returns undefined thresholds when policy is unresolved, disabled, or reserve covers the window", () => {
		assert.equal(contextThresholds(464_000, undefined), undefined);
		assert.equal(contextThresholds(464_000, { ...posthorse, enabled: false }), undefined);
		assert.equal(contextThresholds(64_000, posthorse), undefined);
		assert.equal(contextThresholds(null, posthorse), undefined);
		// Without resolved thresholds, falls back to honest window share (never hardcoded 16k/32k).
		assert.equal(contextSemantic(320_000, 464_000, undefined), "neutral");
		assert.equal(contextSemantic(371_200, 464_000, undefined), "warning");
		assert.equal(contextSemantic(440_800, 464_000, undefined), "negative");
	});
});

describe("Durable rollover context parity", () => {
	it("counts opaque replay signatures at 4x on measured and trailing assistant messages", () => {
		id = 0;
		const sig = "s".repeat(35);
		const items: TranscriptItem[] = [
			entry("pi.assistant", [
				{
					role: "assistant",
					provider: "google",
					api: "google-generative-ai",
					model: "gemini",
					content: [{ type: "thinking", thinking: "ok", thinkingSignature: sig }],
					stopReason: "stop",
					usage: usage(1000, 0, 0, 100),
					timestamp: 1,
				},
			]),
			entry("pi.assistant", [
				{
					role: "assistant",
					provider: "google",
					api: "google-generative-ai",
					model: "gemini",
					content: [{ type: "text", text: "hi", textSignature: sig }],
					stopReason: "stop",
					usage: usage(0, 0, 0, 0),
					timestamp: 2,
				},
			]),
		];
		assert.equal(transcriptFigures(items).context, 1181);
		// Matching active model keeps both measured usage and 4x replay signature weight.
		assert.equal(
			transcriptFigures(items, { provider: "google", api: "google-generative-ai", model: "gemini" }).context,
			1181,
		);
		// Switching to a different model or incompatible API excludes prior measured usage and 4x opaque signatures.
		assert.equal(
			transcriptFigures(items, {
				provider: "anthropic",
				api: "anthropic-messages",
				model: "claude-opus-4-6",
			}).context,
			2,
		);
		assert.equal(
			transcriptFigures(items, {
				provider: "google",
				api: "google-interactions",
				model: "gemini",
			}).context,
			2,
		);
		// Same model ID and API served by a different provider also excludes incompatible usage and signatures.
		assert.equal(
			transcriptFigures(items, {
				provider: "google-vertex",
				api: "google-generative-ai",
				model: "gemini",
			}).context,
			2,
		);
	});

	it("applies entry.edits (omit and replace) when present and returns undefined if kept history is interrupted by a gap", () => {
		id = 0;
		const u1 = user(70);
		const u2 = user(70);
		assert.equal(u1.kind, "entry");
		const editEntry: TranscriptItem = {
			kind: "entry",
			entry: {
				id: ids.entry(++id),
				conversationId: 1,
				kind: "pi.user",
				model: [{ role: "user", content: text(7), timestamp: 1 }],
				edits: [{ target: u1.entry.id, action: "omit" }],
			} as unknown as EntryRecord,
		};
		assert.equal(transcriptFigures([u1, u2, editEntry]).context, 22);

		id = 0;
		const marker: TranscriptItem = {
			kind: "entry",
			entry: {
				id: ids.entry(10),
				conversationId: 1,
				kind: "pi.compaction",
				head: ids.entry(2),
				model: [],
			} as unknown as EntryRecord,
		};
		assert.equal(
			transcriptFigures([{ kind: "earlier" }, marker]).context,
			undefined,
			"earlier page before head leaves context unknown",
		);
		const headEntry: TranscriptItem = {
			kind: "entry",
			entry: {
				id: ids.entry(2),
				conversationId: 1,
				kind: "pi.user",
				model: [{ role: "user", content: text(70), timestamp: 1 }],
			} as unknown as EntryRecord,
		};
		assert.equal(
			transcriptFigures([{ kind: "earlier" }, headEntry, marker]).context,
			20,
			"stops at entry === head without stepping past it into an earlier-page marker",
		);
	});

	it("counts post-compaction emptied system prompt replacements using preserved omit edits without double-counting", () => {
		const items: TranscriptItem[] = [
			{
				kind: "entry",
				entry: {
					id: ids.entry(1),
					conversationId: 1,
					kind: "pi.system",
					model: [{ role: "system", content: "", emptied: { type: "text", chars: 7000 }, timestamp: 1 }],
				} as unknown as EntryRecord,
			},
			{
				kind: "entry",
				entry: {
					id: ids.entry(2),
					conversationId: 1,
					kind: "pi.compaction",
					head: ids.entry(1),
					model: [{ role: "system", content: "", emptied: { type: "text", chars: 3500 }, timestamp: 2 }],
					edits: [{ target: ids.entry(1), action: "omit" }],
				} as unknown as EntryRecord,
			},
		];
		// Omit edit drops old entry 1 (2,000 tokens) so only the replacement prompt (1,000 tokens) is counted, not 3,000.
		assert.equal(transcriptFigures(items).context, 1000);
	});

	it("counts native providerSummary outputTokens on pi.compaction entries", () => {
		id = 0;
		const marker: TranscriptItem = {
			kind: "entry",
			entry: {
				id: ids.entry(5),
				conversationId: 1,
				kind: "pi.compaction",
				head: ids.entry(5),
				data: { providerSummary: [{ payload: { outputTokens: 450 } }] },
			} as unknown as EntryRecord,
		};
		assert.equal(transcriptFigures([marker]).context, 450);
	});
});
