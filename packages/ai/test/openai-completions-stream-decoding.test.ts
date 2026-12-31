import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { completionFetch, openAICompletionsModel, userContext } from "./openai-completions-fixtures.ts";

describe("openai-completions finish reasons", () => {
	it("ignores null chunks and reads the response ID, text, and usage from later chunks", async () => {
		const fetch = completionFetch([
			null,
			{ id: "chatcmpl-test", choices: [{ delta: { content: "OK" }, finish_reason: null }] },
			{ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } },
		]);
		const response = await streamSimple(openAICompletionsModel, userContext, { apiKey: "test", fetch }).result();

		expect(response.stopReason).toBe("stop");
		expect(response.errorMessage).toBeUndefined();
		expect(response.responseId).toBe("chatcmpl-test");
		expect(response.usage.totalTokens).toBe(4);
		expect(response.content).toEqual([{ type: "text", text: "OK" }]);
	});

	it.each([
		{ supportsFinishReason: true, stopReason: "error", errorMessage: "Stream ended without finish_reason" },
		{ supportsFinishReason: false, stopReason: "stop", errorMessage: undefined },
	])("handles a missing finish reason (required: $supportsFinishReason)", async (testCase) => {
		const { supportsFinishReason, stopReason, errorMessage } = testCase;
		const model = supportsFinishReason
			? openAICompletionsModel
			: { ...openAICompletionsModel, compat: { supportsFinishReason: false } };
		const fetch = completionFetch([{ choices: [{ delta: { content: "Answer" }, finish_reason: null }] }]);
		const response = await streamSimple(model, userContext, { apiKey: "test", fetch }).result();

		expect(response.stopReason).toBe(stopReason);
		expect(response.errorMessage).toBe(errorMessage);
		expect(response.content).toEqual([{ type: "text", text: "Answer" }]);
	});

	it("maps Z.AI's network_error finish reason to a stream error", async () => {
		const model = getBuiltinModel("zai-coding-cn", "glm-5.4");
		const fetch = completionFetch([
			{ choices: [{ delta: { content: "partial" }, finish_reason: null }] },
			{ choices: [{ delta: {}, finish_reason: "network_error" }] },
		]);
		const response = await streamSimple(model, userContext, { apiKey: "test", fetch }).result();

		expect(response.stopReason).toBe("error");
		expect(response.errorMessage).toBe("Provider finish_reason: network_error");
	});
});

describe("openai-completions usage", () => {
	it.each(["chunk", "choice"] as const)(
		"accounts for separate cache reads and writes from %s usage",
		async (source) => {
			const usage = {
				prompt_tokens: 100,
				completion_tokens: 5,
				prompt_tokens_details: { cached_tokens: 50, cache_write_tokens: 30 },
			};
			const choice = { delta: {}, finish_reason: "stop" };
			const finalChunk = source === "chunk" ? { choices: [choice], usage } : { choices: [{ ...choice, usage }] };
			const fetch = completionFetch([finalChunk]);
			const response = await streamSimple(openAICompletionsModel, userContext, { apiKey: "test", fetch }).result();

			expect(response.usage).toMatchObject({
				input: 20,
				output: 5,
				cacheRead: 50,
				cacheWrite: 30,
				totalTokens: 105,
			});
		},
	);

	it.each([
		{
			name: "completion_tokens_details",
			model: openAICompletionsModel,
			usage: { prompt_tokens: 10, completion_tokens: 33, completion_tokens_details: { reasoning_tokens: 21 } },
			expected: { input: 10, output: 33, reasoning: 21, totalTokens: 43 },
		},
		{
			// #12019: GitHub Copilot reports reasoning tokens at the root of usage.
			name: "top-level usage",
			model: getBuiltinModel("github-copilot", "gemini-4-carbon"),
			usage: { prompt_tokens: 10, completion_tokens: 40, reasoning_tokens: 30 },
			expected: { input: 10, output: 40, reasoning: 30, totalTokens: 50 },
		},
	])("reads reasoning tokens from $name without double-counting output", async ({ model, usage, expected }) => {
		const fetch = completionFetch([{ choices: [{ delta: {}, finish_reason: "stop" }], usage }]);
		const response = await streamSimple(model, userContext, { apiKey: "test", fetch }).result();

		expect(response.usage).toMatchObject(expected);
	});
});
