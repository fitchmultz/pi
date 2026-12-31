import { describe, expect, it } from "vitest";
import { stream as streamMistral } from "../src/api/mistral-conversations.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { ToolResultMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { asRecordArray, parseJsonObject } from "./json-body-helpers.ts";

const model = getBuiltinModel("mistral", "mistral-large-latest");
const userContext = normalizeContext({ messages: [{ role: "user", content: "call tools", timestamp: 1 }] });

interface WireToolCall {
	id: string;
	index: number;
}

interface WireMessage {
	tool_calls?: WireToolCall[];
	tool_call_id?: string;
}

function parseWireMessages(rawBody: string): WireMessage[] {
	const parsed = parseJsonObject(rawBody, "wire payload object");
	return asRecordArray(parsed.messages, "wire payload messages").map((entry) => {
		const message: WireMessage = {};
		const rawToolCallId = entry.tool_call_id;
		if (typeof rawToolCallId === "string") {
			message.tool_call_id = rawToolCallId;
		}
		const rawToolCalls = entry.tool_calls;
		if (Array.isArray(rawToolCalls)) {
			message.tool_calls = asRecordArray(rawToolCalls, "wire tool_calls").map((call) => {
				if (typeof call.id !== "string" || typeof call.index !== "number") {
					throw new Error("Expected wire tool_call with string id and numeric index");
				}
				return { id: call.id, index: call.index };
			});
		}
		return message;
	});
}

function createSseResponse(events: readonly unknown[]): Response {
	const body = `${events.map((event) => `data: ${JSON.stringify(event)}`).join("\r\n\r\n")}\r\n\r\ndata: [DONE]\r\n\r\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function toolCallChunk(
	toolCalls: readonly unknown[],
	finishReason: string | null = null,
	id = "mistral-tool-calls",
): Record<string, unknown> {
	return {
		id,
		model: model.id,
		choices: [{ index: 0, finish_reason: finishReason, delta: { tool_calls: toolCalls } }],
	};
}

function terminalEvent(finishReason = "stop"): Record<string, unknown> {
	return {
		id: "mistral-response-id",
		model: model.id,
		choices: [{ index: 0, finish_reason: finishReason, delta: {} }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
}

describe("Mistral tool-call streaming and ID normalization", () => {
	// PIF-314: Mistral's opening tool_calls chunk sends `arguments: {}` before streaming JSON string deltas.
	it("skips empty-object tool-call argument placeholders while supporting single-chunk object arguments", async () => {
		const streamedDeltas: string[] = [];
		const events = [
			toolCallChunk(
				[
					{ id: "abc123456", index: 0, function: { name: "get_weather", arguments: {} } },
					{ id: "def123456", index: 1, function: { name: "ping", arguments: {} } },
					{ id: "ghi123456", index: 2, function: { name: "single_chunk", arguments: { city: "Lyon" } } },
				],
				null,
				"response-obj-placeholder",
			),
			toolCallChunk([{ index: 0, function: { name: "", arguments: '{"city":' } }], null, "response-obj-placeholder"),
			toolCallChunk(
				[{ index: 0, function: { name: "", arguments: '"Paris"}' } }],
				"tool_calls",
				"response-obj-placeholder",
			),
		];

		const stream = streamMistral(model, userContext, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		});
		for await (const event of stream) {
			if (event.type === "toolcall_delta") {
				streamedDeltas.push(event.delta);
			}
		}
		const message = await stream.result();

		expect(streamedDeltas).toEqual(['{"city":"Lyon"}', '{"city":', '"Paris"}']);
		expect(message.content).toEqual([
			{ type: "toolCall", id: "abc123456", name: "get_weather", arguments: { city: "Paris" } },
			{ type: "toolCall", id: "def123456", name: "ping", arguments: {} },
			{ type: "toolCall", id: "ghi123456", name: "single_chunk", arguments: { city: "Lyon" } },
		]);
	});

	// PIF-314: Parallel tool_calls must carry sequential index values and exact 9-char alphanumeric IDs.
	it("assigns sequential tool_calls indices and normalizes foreign IDs to exact 9-character alphanumeric strings", async () => {
		const foreignIds = ["call_190964", "1", "abc123456", "call_pipe|very_long_foreign_identifier_1234567890"];
		const assistant = {
			...fauxAssistantMessage(
				foreignIds.map((id, idx) => fauxToolCall(`tool_${idx}`, { idx }, { id })),
				{ stopReason: "toolUse" },
			),
			api: "openai-completions",
			provider: "openai",
			model: "gpt-4o",
			timestamp: 1,
		};
		const context = normalizeContext({
			messages: [
				assistant,
				...foreignIds.map(
					(toolCallId, idx): ToolResultMessage => ({
						role: "toolResult",
						toolCallId,
						toolName: `tool_${idx}`,
						content: [{ type: "text", text: `ok_${idx}` }],
						isError: false,
						timestamp: 2 + idx,
					}),
				),
			],
		});

		let capturedBody: string | undefined;
		await streamMistral(model, context, {
			apiKey: "test",
			fetch: async (_input, init) => {
				if (typeof init?.body === "string") {
					capturedBody = init.body;
				}
				return createSseResponse([terminalEvent()]);
			},
		}).result();

		if (capturedBody === undefined) {
			throw new Error("Expected request body to be captured");
		}
		const wireMessages = parseWireMessages(capturedBody);
		const toolCalls = wireMessages[0]?.tool_calls ?? [];
		expect(toolCalls.map((call) => call.index)).toEqual([0, 1, 2, 3]);
		for (const call of toolCalls) {
			expect(call.id).toMatch(/^[a-zA-Z0-9]{9}$/);
		}
		expect(toolCalls[2]?.id).toBe("abc123456");
		expect(new Set(toolCalls.map((call) => call.id)).size).toBe(4);
		expect(wireMessages.slice(1).map((msg) => msg.tool_call_id)).toEqual(toolCalls.map((call) => call.id));
	});

	it.each([
		{
			name: "allocates distinct synthetic IDs for parallel tool calls omitting both id and index",
			chunks: [
				[
					{ id: "null", index: 0, function: { name: "zero", arguments: '{"n":0}' } },
					{ function: { name: "first", arguments: '{"n":1}' } },
					{ id: "null", function: { name: "second", arguments: '{"n":2}' } },
				],
			],
			expected: [
				{ name: "zero", arguments: { n: 0 } },
				{ name: "first", arguments: { n: 1 } },
				{ name: "second", arguments: { n: 2 } },
			],
		},
		{
			name: "keeps split JSON argument continuations on the same anonymous tool call",
			chunks: [
				[
					{ function: { name: "lookup", arguments: '{"query":' } },
					{ id: "null", function: { name: "calc", arguments: '{"x":' } },
				],
				[{ function: { arguments: '"pi"}' } }, { id: "null", function: { arguments: "42}" } }],
			],
			expected: [
				{ name: "lookup", arguments: { query: "pi" } },
				{ name: "calc", arguments: { x: 42 } },
			],
		},
		{
			name: "avoids ID collisions when an anonymous call precedes an ID-less call with index 0",
			chunks: [
				[
					{ function: { name: "anon", arguments: '{"a":1}' } },
					{ id: "null", index: 0, function: { name: "indexed", arguments: '{"b":' } },
				],
				[{ id: "null", index: 0, function: { arguments: "2}" } }],
			],
			expected: [
				{ name: "anon", arguments: { a: 1 } },
				{ name: "indexed", arguments: { b: 2 } },
			],
		},
		{
			name: "allows a late function name to complete an unnamed anonymous slot",
			chunks: [[{ function: { arguments: '{"query":' } }], [{ function: { name: "lookup", arguments: '"pi"}' } }]],
			expected: [{ name: "lookup", arguments: { query: "pi" } }],
		},
	])("$name", async ({ chunks, expected }) => {
		const events = [...chunks.map((toolCalls) => toolCallChunk(toolCalls)), terminalEvent("tool_calls")];
		const message = await streamMistral(model, userContext, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		}).result();

		expect(message.stopReason, message.errorMessage).toBe("toolUse");
		const calls = message.content.filter((block) => block.type === "toolCall");
		expect(calls.map((call) => ({ name: call.name, arguments: call.arguments }))).toEqual(expected);
		expect(new Set(calls.map((call) => call.id)).size).toBe(expected.length);
	});
});
