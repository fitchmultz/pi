import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Context, Model, ThinkingContent } from "../src/types.ts";
import {
	captureSimpleRequest,
	completionFetch,
	openAICompletionsModel,
	userContext,
} from "./openai-completions-fixtures.ts";

const openCodeGo: Model<"openai-completions"> = {
	...openAICompletionsModel,
	id: "kimi-k3",
	name: "Kimi K3",
	provider: "opencode-go",
	baseUrl: "https://opencode.ai/inference/go/v1",
	reasoning: true,
};

function toolHistory(model: Model<"openai-completions">, thinking?: ThinkingContent): Context {
	const call = fauxToolCall("read", { path: "README.md" }, { id: "call_1" });
	return {
		messages: [
			...userContext.messages,
			{
				...fauxAssistantMessage(thinking ? [thinking, call] : [call], { stopReason: "toolUse", timestamp: 1 }),
				api: model.api,
				provider: model.provider,
				model: model.id,
			},
			{
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "contents" }],
				isError: false,
				timestamp: 2,
			},
		],
	};
}

describe("openai-completions reasoning replay", () => {
	it.each([
		{ model: openCodeGo, signature: "reasoning_content" },
		{ model: openAICompletionsModel, signature: "reasoning" },
	])("records the replay field for streamed reasoning on $model.provider", async ({ model, signature }) => {
		const fetch = completionFetch([{ choices: [{ delta: { reasoning: "think" }, finish_reason: "stop" }] }]);
		const response = await streamSimple(model, userContext, { apiKey: "test", fetch }).result();

		expect(response.content).toEqual([{ type: "thinking", thinking: "think", thinkingSignature: signature }]);
	});

	it("replays legacy OpenCode Go reasoning under reasoning_content", async () => {
		const context = toolHistory(openCodeGo, { type: "thinking", thinking: "think", thinkingSignature: "reasoning" });
		const payload = await captureSimpleRequest(openCodeGo, {}, context);

		expect(payload).toHaveProperty("messages.1.reasoning_content", "think");
		expect(payload).not.toHaveProperty("messages.1.reasoning");
	});

	it.each([
		{
			name: "Z.AI",
			model: getBuiltinModel("zai-coding-cn", "glm-5.4"),
			prior: { type: "thinking", thinking: "prior reasoning", thinkingSignature: "reasoning_content" },
			replayed: "prior reasoning",
			thinking: { type: "enabled", clear_thinking: false },
			effort: "high",
		},
		{
			name: "Xiaomi MiMo without prior thinking",
			model: getBuiltinModel("xiaomi", "mimo-v2.6-pro"),
			prior: undefined,
			replayed: "",
			thinking: { type: "enabled" },
			effort: undefined,
		},
	] as const)("keeps tool history replayable for $name", async ({ model, prior, replayed, thinking, effort }) => {
		const payload = await captureSimpleRequest(model, { reasoning: "high" }, toolHistory(model, prior));

		expect(payload).toHaveProperty("messages.1.role", "assistant");
		expect(payload).toHaveProperty("messages.1.reasoning_content", replayed);
		expect(payload.thinking).toEqual(thinking);
		expect(payload.reasoning_effort).toBe(effort);
	});
});

describe("openai-completions reasoning replay metadata", () => {
	it("requires reasoning_content for OpenRouter Kimi K2.6", () => {
		expect(
			getBuiltinModel("openrouter", "moonshotai/kimi-k2.6").compat?.requiresReasoningContentOnAssistantMessages,
		).toBe(true);
	});

	it.each(["xiaomi", "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp"] as const)(
		"requires reasoning_content without unrelated overrides for %s",
		(provider) => {
			const { compat } = getBuiltinModel(provider, "mimo-v2.6-pro");

			expect(compat).toMatchObject({
				requiresReasoningContentOnAssistantMessages: true,
				thinkingFormat: "deepseek",
			});
			expect(compat?.maxTokensField).toBeUndefined();
			expect(compat?.supportsDeveloperRole).toBeUndefined();
		},
	);

	it.each([
		"qwen-token-plan",
		"qwen-token-plan-cn",
		"qwen-token-plan-individual",
		"qwen-token-plan-individual-cn",
	] as const)("does not require reasoning_content for %s", (provider) => {
		const { compat } = getBuiltinModel(provider, "qwen3.7-max");

		expect(compat).toMatchObject({ thinkingFormat: "qwen", supportsStore: false });
		expect(compat?.requiresReasoningContentOnAssistantMessages).toBeUndefined();
	});
});
