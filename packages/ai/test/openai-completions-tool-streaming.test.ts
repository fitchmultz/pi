import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessageEvent, Tool } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";
import {
	completionFetch,
	localCompletionsModel,
	openAICompletionsModel,
	userContext,
} from "./openai-completions-fixtures.ts";

const readTool: Tool = {
	name: "read",
	description: "Read file lines",
	parameters: Type.Object({
		path: Type.String(),
		offset: Type.Optional(Type.Number()),
		limit: Type.Optional(Type.Number()),
	}),
};

function toolDelta(args: string, identity: { index?: number; id?: string; name?: string | null }) {
	const { name, ...ids } = identity;
	return { ...ids, type: "function", function: { name, arguments: args } };
}

function chunk(delta: Record<string, unknown>, finishReason: "tool_calls" | null = null) {
	return { choices: [{ delta, finish_reason: finishReason }] };
}

describe("openai-completions streaming tool calls", () => {
	it("ignores an empty custom object when the delta is a function call", async () => {
		const call = toolDelta('{"path":"README.md"}', { index: 0, id: "call_1", name: "read" });
		const response = await streamSimple(
			openAICompletionsModel,
			{ ...userContext, tools: [readTool] },
			{ apiKey: "test", fetch: completionFetch([chunk({ tool_calls: [{ ...call, custom: {} }] }, "tool_calls")]) },
		).result();

		expect(response.content).toEqual([
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "README.md" } },
		]);
	});

	// #10944: optional arguments must not disappear into a successfully validated prefix.
	it("rejects malformed final arguments instead of validating a partial prefix", async () => {
		const malformed = '{"path":"README.md","offset":.5,"limit":10}';
		const call = toolDelta(malformed, { index: 0, id: "call_1", name: "read" });
		const response = await streamSimple(
			localCompletionsModel,
			{ ...userContext, tools: [readTool] },
			{ apiKey: "test", fetch: completionFetch([chunk({ tool_calls: [call] }, "tool_calls")]) },
		).result();

		expect(response.stopReason).toBe("toolUse");
		const toolCall = response.content.at(0);
		if (toolCall?.type !== "toolCall") {
			throw new Error("Expected toolCall content");
		}
		expect(() => {
			validateToolArguments(readTool, toolCall);
		}).toThrow("Received arguments:");
		expect(toolCall.argumentsError).toContain(malformed);
	});

	it("keeps independent lifecycles for interleaved thinking, text, and parallel calls", async () => {
		const fetch = completionFetch([
			chunk({
				content: "answer 1",
				reasoning_content: "think 1",
				tool_calls: [
					toolDelta("", { index: 0, id: "functions.read:0", name: "read" }),
					toolDelta('{"pattern":"TODO', { index: 1, id: "grep-1", name: "grep" }),
					toolDelta('{"path":"packages', { id: "list-1", name: "list" }),
					toolDelta('{"path":"out', { id: "write-1", name: "write" }),
				],
			}),
			chunk({
				content: " answer 2",
				tool_calls: [
					toolDelta('","path":"src', { index: 1, id: "grep-2" }),
					toolDelta('.txt","content":"ok"}', { id: "write-1" }),
					toolDelta('/ai"}', { id: "list-1" }),
					toolDelta('{"path":"README', { index: 0, id: "read-2", name: null }),
				],
			}),
			chunk(
				{
					content: "\n",
					reasoning_content: " think 2",
					tool_calls: [toolDelta('.md"}', { index: 0, id: "read-3", name: null }), toolDelta('"}', { index: 1 })],
				},
				"tool_calls",
			),
		]);
		const stream = streamSimple(openAICompletionsModel, userContext, { apiKey: "test", fetch });
		const lifecycles = new Map<number, AssistantMessageEvent["type"][]>();
		for await (const event of stream) {
			switch (event.type) {
				case "thinking_start":
				case "thinking_delta":
				case "thinking_end":
				case "text_start":
				case "text_delta":
				case "text_end":
				case "toolcall_start":
				case "toolcall_delta":
				case "toolcall_end": {
					const lifecycle = lifecycles.get(event.contentIndex) ?? [];
					lifecycle.push(event.type);
					lifecycles.set(event.contentIndex, lifecycle);
					break;
				}
				case "start":
				case "steered":
				case "done":
				case "error":
					break;
			}
		}

		const response = await stream.result();
		expect(response.stopReason).toBe("toolUse");
		expect(lifecycles).toEqual(
			new Map([
				[0, ["thinking_start", "thinking_delta", "thinking_delta", "thinking_end"]],
				[1, ["text_start", "text_delta", "text_delta", "text_delta", "text_end"]],
				[2, ["toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_delta", "toolcall_end"]],
				[3, ["toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_delta", "toolcall_end"]],
				[4, ["toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end"]],
				[5, ["toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end"]],
			]),
		);
		expect(response.content).toEqual([
			{ type: "thinking", thinking: "think 1 think 2", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "answer 1 answer 2\n" },
			{ type: "toolCall", id: "functions.read:0", name: "read", arguments: { path: "README.md" } },
			{ type: "toolCall", id: "grep-1", name: "grep", arguments: { pattern: "TODO", path: "src" } },
			{ type: "toolCall", id: "list-1", name: "list", arguments: { path: "packages/ai" } },
			{ type: "toolCall", id: "write-1", name: "write", arguments: { path: "out.txt", content: "ok" } },
		]);
	});
});
