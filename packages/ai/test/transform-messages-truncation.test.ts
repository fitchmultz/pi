import { describe, expect, it } from "vitest";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { AssistantMessage, Message } from "../src/types.ts";
import { transformMessages } from "../src/utils/transform-messages.ts";

const model = getBuiltinModel("google-vertex", "gemini-4-neon");
const user = { role: "user", content: "Please continue", timestamp: 1 } as const;
const length = (content: AssistantMessage["content"]): AssistantMessage => ({
	role: "assistant",
	api: model.api,
	provider: model.provider,
	model: model.id,
	content,
	stopReason: "length",
	rawStopReason: "MAX_TOKENS",
	timestamp: 0,
	usage: {
		input: 100,
		output: 65_536,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 65_636,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});
const thought = {
	type: "thinking",
	thinking: "A thought worth keeping only when the answer is usable",
	thinkingSignature: "c2ln",
} as const;

describe("truncated assistant replay", () => {
	// earendil-works/pi#12997: replaying these reasoning blocks can restart the same loop.
	it.each([
		{ content: [] },
		{ content: [thought] },
		{ content: [thought, { type: "text", text: " \t\n", textSignature: "c2ln" }] },
	] satisfies { content: AssistantMessage["content"] }[])(
		"omits a length stop without any usable blocks (%#)",
		({ content }) => {
			const truncated = length(content);
			const messages: Message[] = [user, truncated, user];
			expect(transformMessages(messages, model)).toEqual([user, user]);
			expect(messages[1]).toBe(truncated);
			expect(truncated.content).toBe(content);
		},
	);

	it("keeps partial text, calls with their results, and normally finished thinking turns", () => {
		const partial = length([thought, { type: "text", text: "Partial answer" }]);
		const call = length([thought, { type: "toolCall", id: "call", name: "lookup", arguments: {} }]);
		const result = {
			role: "toolResult",
			toolCallId: "call",
			toolName: "lookup",
			content: [{ type: "text", text: "Found" }],
			isError: false,
			timestamp: 2,
		} satisfies Message;
		const done = { ...length([thought]), stopReason: "stop" } satisfies AssistantMessage;
		const messages = [user, partial, call, result, done];
		expect(transformMessages(messages, model)).toEqual(messages);
	});

	it("scopes toolCallIdMap per replayed assistant turn without letting skipped turns clear or mutate it", () => {
		const foreignCall = (id: string): AssistantMessage => ({
			...length([{ type: "toolCall", id, name: "lookup", arguments: {} }]),
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			stopReason: "toolUse",
		});
		const sameModelCall = (id: string): AssistantMessage => ({
			...length([{ type: "toolCall", id, name: "lookup", arguments: {} }]),
			stopReason: "toolUse",
		});
		const erroredTurn: AssistantMessage = {
			...length([{ type: "toolCall", id: "call|1", name: "lookup", arguments: {} }]),
			stopReason: "error",
			errorMessage: "transient",
		};
		const emptyTruncatedTurn = length([thought]);
		const resultFor = (toolCallId: string, text: string): Message => ({
			role: "toolResult",
			toolCallId,
			toolName: "lookup",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 2,
		});

		const messages: Message[] = [
			user,
			foreignCall("call|1"),
			erroredTurn,
			emptyTruncatedTurn,
			resultFor("call|1", "first"),
			sameModelCall("call|1"),
			resultFor("call|1", "second"),
		];

		const transformed = transformMessages(messages, model, (id) => id.replace("|", "_"));
		const toolResults = transformed.filter((msg) => msg.role === "toolResult");
		expect(toolResults).toHaveLength(2);
		expect(toolResults[0]).toMatchObject({ toolCallId: "call_1", isError: false });
		expect(toolResults[1]).toMatchObject({ toolCallId: "call|1", isError: false });
	});

	it.each(["error", "aborted"] as const)(
		"skips %s assistant turns before closing pending tool calls so real tool results are preserved",
		(stopReason) => {
			const call: AssistantMessage = {
				...length([{ type: "toolCall", id: "call-1", name: "lookup", arguments: {} }]),
				stopReason: "toolUse",
			};
			const skipped: AssistantMessage = {
				...length([thought]),
				stopReason,
				...(stopReason === "error" ? { errorMessage: "transient failure" } : {}),
			};
			const realResult: Message = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "lookup",
				content: [{ type: "text", text: "Found" }],
				isError: false,
				timestamp: 2,
			};

			const withResult = transformMessages([user, call, skipped, realResult], model);
			expect(withResult).toEqual([user, call, realResult]);

			// If no tool result follows, the orphaned call still gets a synthetic error result.
			const withoutResult = transformMessages([user, call, skipped, user], model);
			expect(withoutResult).toHaveLength(4);
			expect(withoutResult[2]).toMatchObject({
				role: "toolResult",
				toolCallId: "call-1",
				isError: true,
				content: [{ type: "text", text: "No result provided" }],
			});
			expect(withoutResult[3]).toEqual(user);
		},
	);
});
