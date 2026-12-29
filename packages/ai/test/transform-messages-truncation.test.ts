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
});
