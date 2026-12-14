import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import {
	computeReasoningPrefixHashes,
	convertResponsesMessages,
	OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
	processResponsesStream,
} from "../src/api/openai-responses-shared.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { Cyrb64Hasher, shortAlphanumericId9, shortHash } from "../src/utils/hash.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

const model: Model<"openai-responses"> = {
	id: "gpt-6.2-sol",
	name: "GPT-6.2 Sol",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 272000,
	maxTokens: 128000,
};

function createOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

/** Run one terminal response event carrying `inputTransformations` through the shared stream processor. */
async function processTerminalResponse(
	inputTransformations: unknown,
	status: "completed" | "incomplete" = "completed",
): Promise<AssistantMessage> {
	const response: Record<string, unknown> = {
		id: "resp_transformations",
		status,
		output: [],
		...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
	};
	if (inputTransformations !== undefined) response.input_transformations = inputTransformations;
	async function* events(): AsyncIterable<ResponseStreamEvent> {
		yield {
			type: status === "incomplete" ? "response.incomplete" : "response.completed",
			sequence_number: 0,
			response,
		} as unknown as ResponseStreamEvent;
	}
	const output = createOutput();
	await processResponsesStream(events(), output, new AssistantMessageEventStream(), model);
	return output;
}

const prefixMismatch = { type: "reasoning", id: "rs_edited", action: "removed", reason: "prefix_mismatch" };
const organizationMismatch = { type: "reasoning", id: "rs_org", action: "removed", reason: "organization_mismatch" };
const turnBoundary = { type: "reasoning", id: "rs_old_turn", action: "removed", reason: "turn_boundary" };

describe("OpenAI Responses reasoning removals", () => {
	it("records removed reasoning items with their reasons", async () => {
		const output = await processTerminalResponse([prefixMismatch, turnBoundary, organizationMismatch]);

		expect(output.stopReason).toBe("stop");
		expect(output.diagnostics).toEqual([
			{
				type: "openai_input_transformations",
				timestamp: expect.any(Number),
				details: { transformations: [prefixMismatch, organizationMismatch] },
			},
		]);
	});

	it("records removals on incomplete responses", async () => {
		const output = await processTerminalResponse([prefixMismatch], "incomplete");

		expect(output.stopReason).toBe("length");
		expect(output.diagnostics?.[0]?.details).toEqual({ transformations: [prefixMismatch] });
	});

	it("keeps reasons the SDK does not know yet", async () => {
		const futureReason = { type: "reasoning", id: "rs_future", action: "removed", reason: "future_reason" };
		const output = await processTerminalResponse([futureReason]);

		expect(output.diagnostics?.[0]?.details).toEqual({ transformations: [futureReason] });
	});

	it("ignores turn boundaries, other transformations and malformed reports", async () => {
		// Models before GPT-5.6 report every earlier turn's reasoning as a turn boundary on each request.
		const reports: unknown[] = [
			undefined,
			null,
			[],
			[turnBoundary, turnBoundary],
			{ malformed: true },
			[null, "rs_text", { type: "message", id: "msg_1", action: "removed", reason: "prefix_mismatch" }],
			[{ type: "reasoning", id: "rs_changed", action: "changed", reason: "prefix_mismatch" }],
		];
		for (const report of reports) {
			const output = await processTerminalResponse(report);
			expect(output.stopReason, JSON.stringify(report)).toBe("stop");
			expect(output.diagnostics, JSON.stringify(report)).toBeUndefined();
		}
	});

	it("records removals that Codex reports in response.done", async () => {
		const encoder = new TextEncoder();
		const terminal = {
			type: "response.done",
			response: {
				id: "resp_codex",
				status: "completed",
				output: [],
				input_transformations: [prefixMismatch, turnBoundary],
			},
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(`data: ${JSON.stringify(terminal)}\n\n`));
								controller.close();
							},
						}),
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			),
		);
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const codexModel: Model<"openai-codex-responses"> = {
			...model,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
		};

		const result = await streamOpenAICodexResponses(
			codexModel,
			normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
			{ apiKey: `aaa.${payload}.bbb`, transport: "sse" },
		).result();

		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(result.diagnostics).toEqual([
			{
				type: "openai_input_transformations",
				timestamp: expect.any(Number),
				details: { transformations: [prefixMismatch] },
			},
		]);
	});

	it("evicts reasoning items rejected for the same prefix while restoring replay when the original prefix returns", async () => {
		const deadReasoning = { type: "reasoning", id: "rs_dead", encrypted_content: "enc_dead", summary: [] };
		const liveReasoning = { type: "reasoning", id: "rs_live", encrypted_content: "enc_live", summary: [] };
		const orgReasoning = { type: "reasoning", id: "rs_org", encrypted_content: "enc_org", summary: [] };
		const onlyDeadReasoning = { type: "reasoning", id: "rs_only_dead", encrypted_content: "enc_only", summary: [] };

		const firstAssistant: AssistantMessage = {
			...createOutput(),
			stopReason: "toolUse",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(deadReasoning) },
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(orgReasoning) },
				{ type: "toolCall", id: "call_1|fc_1", name: "lookup", arguments: { key: "a" } },
			],
		};
		const toolResult = {
			role: "toolResult" as const,
			toolCallId: "call_1|fc_1",
			toolName: "lookup",
			content: [{ type: "text" as const, text: "1" }],
			isError: false,
			timestamp: 2,
		};
		const deadOnlyAssistant: AssistantMessage = {
			...createOutput(),
			stopReason: "stop",
			content: [{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(onlyDeadReasoning) }],
		};

		// Turn after an edit: compute the exact prefix hashes of the sent request and record prefix_mismatch.
		const editedHistory = normalizeContext({
			messages: [
				{ role: "user", content: "edited start", timestamp: 1 },
				firstAssistant,
				toolResult,
				deadOnlyAssistant,
				{ role: "user", content: "continue", timestamp: 3 },
			],
		});
		const editedInput = convertResponsesMessages(model, editedHistory, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS);
		const editedPrefixHashes = computeReasoningPrefixHashes(editedInput);
		const laterAssistant = createOutput();
		laterAssistant.content = [
			{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(liveReasoning) },
			{ type: "text", text: "done" },
		];
		async function* rejectionEvents(): AsyncIterable<ResponseStreamEvent> {
			yield {
				type: "response.completed",
				sequence_number: 0,
				response: {
					id: "resp_reject",
					status: "completed",
					output: [],
					input_transformations: [
						{ type: "reasoning", id: "rs_dead", action: "removed", reason: "prefix_mismatch" },
						{ type: "reasoning", id: "rs_only_dead", action: "removed", reason: "prefix_mismatch" },
						organizationMismatch,
					],
				},
			} as unknown as ResponseStreamEvent;
		}
		await processResponsesStream(rejectionEvents(), laterAssistant, new AssistantMessageEventStream(), model, {
			getReasoningPrefixHashes: () => editedPrefixHashes,
		});

		// Subsequent turn under the same edited prefix: both rs_dead and rs_only_dead are evicted,
		// while rs_org (non-prefix_mismatch), rs_live, and the paired fc_1 tool call stay intact.
		const stillEditedInput = convertResponsesMessages(
			model,
			normalizeContext({
				messages: [
					{ role: "user", content: "edited start", timestamp: 1 },
					firstAssistant,
					toolResult,
					deadOnlyAssistant,
					{ role: "user", content: "continue", timestamp: 3 },
					laterAssistant,
					{ role: "user", content: "next", timestamp: 4 },
				],
			}),
			OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
		);
		expect(stillEditedInput.flatMap((item) => (item.type === "reasoning" ? [item.id] : []))).toEqual([
			"rs_org",
			"rs_live",
		]);
		expect(stillEditedInput).toContainEqual(
			expect.objectContaining({ type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup" }),
		);

		// Edit -> reject -> restore: once the original user message is restored on the same branch,
		// the prefix hash changes and rs_dead / rs_only_dead are replayed again.
		const restoredInput = convertResponsesMessages(
			model,
			normalizeContext({
				messages: [
					{ role: "user", content: "original start", timestamp: 1 },
					firstAssistant,
					toolResult,
					deadOnlyAssistant,
					{ role: "user", content: "continue", timestamp: 3 },
					laterAssistant,
					{ role: "user", content: "next", timestamp: 4 },
				],
			}),
			OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
		);
		expect(restoredInput.flatMap((item) => (item.type === "reasoning" ? [item.id] : []))).toEqual([
			"rs_dead",
			"rs_org",
			"rs_only_dead",
			"rs_live",
		]);
	});

	it("applies legacy prefix_mismatch diagnostics without prefixHashes only under a compaction summaryBlock", () => {
		const reasoning = { type: "reasoning", id: "rs_legacy", encrypted_content: "enc_legacy", summary: [] };
		const firstAssistant: AssistantMessage = {
			...createOutput(),
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) },
				{ type: "text", text: "first" },
			],
		};
		const legacyDiagnosticAssistant: AssistantMessage = {
			...createOutput(),
			stopReason: "stop",
			content: [{ type: "text", text: "second" }],
			diagnostics: [
				{
					type: "openai_input_transformations",
					timestamp: Date.now(),
					details: {
						transformations: [
							{ type: "reasoning", id: "rs_legacy", action: "removed", reason: "prefix_mismatch" },
						],
					},
				},
			],
		};
		const context = normalizeContext({
			systemPrompt: "sys",
			messages: [
				firstAssistant,
				{ role: "user", content: "next", timestamp: 2 },
				legacyDiagnosticAssistant,
				{ role: "user", content: "final", timestamp: 3 },
			],
		});

		const withoutSummary = convertResponsesMessages(model, context, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS);
		expect(withoutSummary.flatMap((item) => (item.type === "reasoning" ? [item.id] : []))).toEqual(["rs_legacy"]);

		const withSummary = convertResponsesMessages(model, context, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS, {
			supportsMidConvoSystemMessages: true,
			summaryBlock: { type: "compaction", id: "cmp_1", encrypted_content: "enc_cmp" },
		});
		expect(withSummary.flatMap((item) => (item.type === "reasoning" ? [item.id] : []))).toEqual([]);
	});

	it("does not evict reasoning items based on diagnostics from another model or errored turns", () => {
		const reasoning = { type: "reasoning", id: "rs_keep", encrypted_content: "enc_keep", summary: [] };
		const firstAssistant: AssistantMessage = {
			...createOutput(),
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) },
				{ type: "text", text: "first" },
			],
		};
		const baseHistory = normalizeContext({
			messages: [{ role: "user", content: "start", timestamp: 1 }, firstAssistant],
		});
		const prefixHash = computeReasoningPrefixHashes(
			convertResponsesMessages(model, baseHistory, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS),
		).get("rs_keep");
		const otherModelDiagnostic: AssistantMessage = {
			...createOutput(),
			model: "gpt-6.3-astra",
			stopReason: "stop",
			content: [{ type: "text", text: "other model" }],
			diagnostics: [
				{
					type: "openai_input_transformations",
					timestamp: Date.now(),
					details: {
						transformations: [{ type: "reasoning", id: "rs_keep", action: "removed", reason: "prefix_mismatch" }],
						...(prefixHash ? { prefixHashes: { rs_keep: prefixHash } } : {}),
					},
				},
			],
		};
		const erroredDiagnostic: AssistantMessage = {
			...createOutput(),
			stopReason: "error",
			content: [],
			diagnostics: [
				{
					type: "openai_input_transformations",
					timestamp: Date.now(),
					details: {
						transformations: [{ type: "reasoning", id: "rs_keep", action: "removed", reason: "prefix_mismatch" }],
						...(prefixHash ? { prefixHashes: { rs_keep: prefixHash } } : {}),
					},
				},
			],
		};

		const input = convertResponsesMessages(
			model,
			normalizeContext({
				messages: [
					{ role: "user", content: "start", timestamp: 1 },
					firstAssistant,
					{ role: "user", content: "next", timestamp: 2 },
					otherModelDiagnostic,
					erroredDiagnostic,
					{ role: "user", content: "final", timestamp: 3 },
				],
			}),
			OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
		);

		const replayedReasoningIds = input.flatMap((item) => (item.type === "reasoning" ? [item.id] : []));
		expect(replayedReasoningIds).toEqual(["rs_keep"]);
	});

	it("defers prefix-hash computation unless a prefix_mismatch removal is reported and matches configuration_update prefixes", async () => {
		let hashComputations = 0;
		const cleanOutput = createOutput();
		async function* cleanEvents(): AsyncIterable<ResponseStreamEvent> {
			yield {
				type: "response.completed",
				sequence_number: 0,
				response: {
					id: "resp_clean",
					status: "completed",
					output: [],
					input_transformations: [organizationMismatch],
				},
			} as unknown as ResponseStreamEvent;
		}
		await processResponsesStream(cleanEvents(), cleanOutput, new AssistantMessageEventStream(), model, {
			getReasoningPrefixHashes: () => {
				hashComputations++;
				return new Map();
			},
		});
		expect(hashComputations).toBe(0);

		const rsWithEffort = { type: "reasoning", id: "rs_effort", encrypted_content: "enc_effort", summary: [] };
		const firstAssistant: AssistantMessage = {
			...createOutput(),
			providerThinkingLevel: "high",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(rsWithEffort) },
				{ type: "text", text: "first" },
			],
		};
		const editedHistory = normalizeContext({
			messages: [
				{ role: "user", content: "edited", timestamp: 1 },
				firstAssistant,
				{ role: "user", content: "next", timestamp: 2 },
			],
		});
		const editedInput = convertResponsesMessages(model, editedHistory, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS, {
			configurationUpdateEffort: "medium",
		});
		const rejectAssistant = createOutput();
		rejectAssistant.providerThinkingLevel = "medium";
		rejectAssistant.content = [{ type: "text", text: "second" }];
		async function* mismatchEvents(): AsyncIterable<ResponseStreamEvent> {
			yield {
				type: "response.completed",
				sequence_number: 0,
				response: {
					id: "resp_effort_reject",
					status: "completed",
					output: [],
					input_transformations: [
						{ type: "reasoning", id: "rs_effort", action: "removed", reason: "prefix_mismatch" },
					],
				},
			} as unknown as ResponseStreamEvent;
		}
		await processResponsesStream(mismatchEvents(), rejectAssistant, new AssistantMessageEventStream(), model, {
			getReasoningPrefixHashes: () => {
				hashComputations++;
				return computeReasoningPrefixHashes(editedInput);
			},
		});
		expect(hashComputations).toBe(1);

		const replayed = convertResponsesMessages(
			model,
			normalizeContext({
				messages: [
					{ role: "user", content: "edited", timestamp: 1 },
					firstAssistant,
					{ role: "user", content: "next", timestamp: 2 },
					rejectAssistant,
					{ role: "user", content: "third", timestamp: 3 },
				],
			}),
			OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
			{ configurationUpdateEffort: "medium" },
		);
		expect(replayed.flatMap((item) => (item.type === "reasoning" ? [item.id] : []))).toEqual([]);
	});

	it("preserves exact pre-refactor cyrb64 vectors across one-shot and incremental hashing", () => {
		const vectors = [
			{ input: "", shortHash: "k4n83c7h0j2b", shortAlphanumericId9: "7859hw03n" },
			{ input: "hello", shortHash: "1h6qa0qrowduu", shortAlphanumericId9: "05pd2gx7q" },
			{ input: "call_1|fc_1", shortHash: "krjojfuocgbu", shortAlphanumericId9: "x57c4lh2i" },
			{ input: '{"a":1,"b":"two"}', shortHash: "1bpzl94qahpw", shortAlphanumericId9: "aes2xltmc" },
		];
		for (const vector of vectors) {
			expect(shortHash(vector.input)).toBe(vector.shortHash);
			expect(shortAlphanumericId9(vector.input)).toBe(vector.shortAlphanumericId9);
		}
		const rolling = new Cyrb64Hasher().update("hel");
		const snapshotBefore = rolling.shortHash();
		expect(rolling.clone().update("lo").shortHash()).toBe("1h6qa0qrowduu");
		expect(rolling.shortHash()).toBe(snapshotBefore);
	});
});
