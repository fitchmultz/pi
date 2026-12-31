import { describe, expect, it } from "vitest";
import { getBuiltinModel } from "../src/providers/all.ts";
import {
	captureSimpleRequest,
	localCompletionsModel,
	openAICompletionsModel,
	userContext,
} from "./openai-completions-fixtures.ts";

const azureBaseUrl = "https://my-resource.openai.azure.com/openai/v1";

const instructionCases = [
	{ model: { ...openAICompletionsModel, id: "gpt-5.5", reasoning: true }, role: "developer" },
	// #10741: Groq's Qwen chat template rejects the developer role.
	{ model: getBuiltinModel("groq", "qwen/qwen3.8-27b"), role: "system" },
	{ model: localCompletionsModel, role: "system" },
	{ model: getBuiltinModel("openrouter", "openai/gpt-5.2-codex"), role: "system" },
	// The built-in Azure endpoint is supplied via environment at runtime.
	{ model: { ...getBuiltinModel("azure", "deepseek-v4-pro"), baseUrl: azureBaseUrl }, role: "system" },
	{ model: { ...localCompletionsModel, id: "gpt-5.5", provider: "my-azure", baseUrl: azureBaseUrl }, role: "system" },
];

describe("openai-completions request compatibility", () => {
	it.each(instructionCases)("uses $role instructions for $model.provider", async ({ model, role }) => {
		expect(model.api).toBe("openai-completions");
		expect(model.reasoning).toBe(true);
		const payload = await captureSimpleRequest(model, {}, { ...userContext, systemPrompt: "Follow instructions." });

		expect(payload).toHaveProperty("messages.0", { role, content: "Follow instructions." });
	});

	it.each([
		{ model: getBuiltinModel("opencode-go", "kimi-k3"), configuredField: "max_tokens" },
		{ model: getBuiltinModel("opencode", "kimi-k3"), configuredField: "max_tokens" },
		{ model: getBuiltinModel("deepseek", "deepseek-v4-pro"), configuredField: "max_tokens" },
		{ model: getBuiltinModel("zai-coding-cn", "glm-5.4"), configuredField: "max_tokens" },
		{
			model: { ...localCompletionsModel, provider: "custom-deepseek", baseUrl: "https://API.DeepSeek.COM" },
			configuredField: undefined,
		},
	])("uses max_tokens for $model.provider", async ({ model, configuredField }) => {
		expect(model.compat?.maxTokensField).toBe(configuredField);
		const payload = await captureSimpleRequest(model, { maxTokens: 123 });

		expect(payload.max_tokens).toBe(123);
		expect(payload).not.toHaveProperty("max_completion_tokens");
	});
});
