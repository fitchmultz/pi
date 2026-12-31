import { describe, expect, it } from "vitest";
import { stream } from "../src/api/google-interactions.ts";
import type { AssistantMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	answer,
	begin,
	billedInputCost,
	billedOutputCost,
	billedUsage,
	completed,
	delta,
	end,
	initial,
	model,
	next,
	roundTripAssistant,
	sse,
	stub,
	tool,
	toolAnswer,
	toolResult,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions signature replay", () => {
	it.each([
		{ api: "google-generative-ai", provider: "google", id: model.id, replay: true },
		{ api: "google-vertex", provider: "google", id: model.id, replay: true },
		{ api: "google-interactions", provider: "google", id: model.id, replay: true },
		{ api: "google-generative-ai", provider: "google", id: "gemini-4-carbon", replay: false },
		{ api: "google-vertex", provider: "google-vertex", id: model.id, replay: false },
	] as const)("replays signatures from $provider/$id using $api: $replay", async ({ api, provider, id, replay }) => {
		const { send, bodies } = stub(toolAnswer("old"), answer("resumed"));
		const original = await send([initial]).result();
		const prior: AssistantMessage = {
			...original,
			api,
			provider,
			model: id,
			googleInteractionsReplay: undefined,
			content: [
				{ type: "thinking", thinking: "Look up the status.", thinkingSignature: "dGhvdWdodA==" },
				{
					type: "toolCall",
					id: "call-1",
					name: "lookup",
					arguments: { region: "west" },
					thoughtSignature: "Y2FsbA==",
				},
				{ type: "text", text: "", textSignature: "ZW1wdHlUZXh0" },
				{ type: "text", text: "Checking.", textSignature: "dGV4dFNpZw==" },
			],
		};
		const result = await send([initial, prior, toolResult()]).result();
		expect(result.stopReason).toBe("stop");
		const call = { type: "function_call", id: "call-1", name: "lookup", arguments: { region: "west" } };
		expect(bodies[1].input?.slice(1, -1)).toEqual(
			replay
				? [
						{
							type: "thought",
							signature: "dGhvdWdodA==",
							summary: [{ type: "text", text: "Look up the status." }],
						},
						{ type: "thought", signature: "Y2FsbA==" },
						call,
						{ type: "thought", signature: "ZW1wdHlUZXh0" },
						{ type: "thought", signature: "dGV4dFNpZw==" },
						{ type: "model_output", content: [{ type: "text", text: "Checking." }] },
					]
				: [
						{ ...call, signature: "skip_thought_signature_validator" },
						{ type: "model_output", content: [{ type: "text", text: "Checking." }] },
					],
		);
	});

	it.each([
		{ id: model.id, needsSkip: true },
		{ id: "vendor-gemini-4-neon", needsSkip: true },
		{ id: "gemini-4-neon-preview", needsSkip: true },
		{ id: "gemini-3-pro", needsSkip: true },
		{ id: "gemini-2.5-flash", needsSkip: false },
	])("$id replays unsigned calls with matching result IDs", async ({ id, needsSkip }) => {
		const { send, fetch, bodies } = stub(toolAnswer("foreign"), answer("reply"));
		const original = await send([initial]).result();
		const foreign: AssistantMessage = { ...original, api: "openai-responses", provider: "openai", model: "other" };
		const result = await stream(
			{ ...model, id },
			normalizeContext({ tools: [tool], messages: [initial, foreign, toolResult()] }),
			{ apiKey: "offline-key", fetch, maxRetries: 0 },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies[1].input?.slice(1)).toEqual([
			{
				type: "function_call",
				name: "lookup",
				id: "call-1",
				arguments: { region: "west" },
				...(needsSkip ? { signature: "skip_thought_signature_validator" } : {}),
			},
			{
				type: "function_result",
				call_id: "call-1",
				name: "lookup",
				is_error: true,
				result: toolResult().content.map((part) =>
					part.type === "text" ? part : { type: "image", mime_type: part.mimeType, data: part.data },
				),
			},
		]);
	});

	it("preserves streamed video processing signatures when replaying a turn without stored history", async () => {
		const { send, bodies } = stub(
			sse(
				begin(0, { type: "processing_call", id: "video-1" }),
				delta(0, { type: "processing_call", signature: "call-signature" }),
				end(0),
				begin(1, { type: "processing_result", call_id: "video-1" }),
				delta(1, { type: "processing_result", signature: "result-signature" }),
				end(1),
				begin(2, { type: "model_output" }),
				delta(2, { type: "text", text: "A bird flies." }),
				end(2),
				completed("video"),
			),
			answer("follow-up"),
		);
		const first = await send([initial], { store: false }).result();
		const expectedSteps = [
			{ type: "processing_call", id: "video-1", signature: "call-signature" },
			{ type: "processing_result", call_id: "video-1", signature: "result-signature" },
			{ type: "model_output", content: [{ type: "text", text: "A bird flies." }] },
		];
		expect.soft(first.googleInteractionsReplay?.steps).toEqual(expectedSteps);

		await send([initial, first, next], { store: false }).result();
		expect(bodies[1].previous_interaction_id).toBeUndefined();
		expect(bodies[1].input?.slice(1, -1)).toEqual(expectedSteps);
	});

	it("assembles signed thought, tool search, and fragmented function steps losslessly across journal replay", async () => {
		const thinkingSignature = "dGhvdWdodA==";
		const signedCall = {
			type: "function_call",
			name: "lookup",
			id: "call-1",
			arguments: {},
			signature: "Y2FsbA==",
		} as const;
		const { send, bodies } = stub(
			sse(
				{ event_type: "interaction.created", interaction: { id: "tool", status: "in_progress" } },
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "Looking " } }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "up" } }),
				delta(0, { type: "thought_signature", signature: thinkingSignature }),
				end(0),
				begin(1, { type: "tool_search_call", id: "search-1", arguments: {} }),
				delta(1, {
					type: "tool_search_call",
					arguments: { function_names: ["lookup"] },
					signature: "search-signature",
				}),
				end(1),
				begin(2, { type: "tool_search_result", call_id: "search-1" }),
				delta(2, { type: "tool_search_result", result: [{ type: "function", name: "lookup" }] }),
				end(2),
				begin(3, signedCall),
				delta(3, { type: "arguments_delta", arguments: '{"region":' }),
				delta(3, { type: "arguments_delta", arguments: '"west"}' }),
				end(3),
				{ event_type: "interaction.status_update", interaction_id: "tool", status: "requires_action" },
				completed("tool", "requires_action", { usage: billedUsage }),
			),
			answer("replayed"),
			answer("edited"),
		);
		const events = send([initial], { store: false });
		const eventTypes: string[] = [];
		for await (const event of events) {
			eventTypes.push(event.type);
		}
		const first = await events.result();
		expect(first.stopReason).toBe("toolUse");
		expect(first.usage.totalTokens).toBe(795);
		expect(first.usage.cost.input).toBeCloseTo(billedInputCost, 13);
		expect(first.usage.cost.output).toBeCloseTo(billedOutputCost, 13);
		expect(first.usage.cost.total).toBeCloseTo(billedInputCost + billedOutputCost, 13);
		expect(first.content).toEqual([
			{ type: "thinking", thinking: "Looking up", thinkingSignature },
			{
				type: "toolCall",
				name: "lookup",
				id: "call-1",
				arguments: { region: "west" },
				thoughtSignature: signedCall.signature,
			},
		]);
		expect(eventTypes).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
		const result = await send([initial, roundTripAssistant(first), toolResult()], {
			store: false,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies[1].input?.slice(1, -1)).toEqual([
			{ type: "thought", summary: [{ type: "text", text: "Looking up" }], signature: thinkingSignature },
			{
				type: "tool_search_call",
				id: "search-1",
				arguments: { function_names: ["lookup"] },
				signature: "search-signature",
			},
			{ type: "tool_search_result", call_id: "search-1", result: [{ type: "function", name: "lookup" }] },
			{ ...signedCall, arguments: { region: "west" } },
		]);

		const edited = structuredClone(first);
		for (const block of edited.content) {
			if (block.type === "toolCall") {
				block.arguments = { region: "east" };
			}
		}
		expect((await send([initial, edited, toolResult()], { store: false }).result()).stopReason).toBe("stop");
		expect(bodies[2].input?.slice(1, -1)).toEqual([
			{ ...signedCall, arguments: { region: "east" }, signature: "skip_thought_signature_validator" },
		]);
	});
});
