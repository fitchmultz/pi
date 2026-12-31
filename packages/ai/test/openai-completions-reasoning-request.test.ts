import { describe, expect, it } from "vitest";
import { getSupportedThinkingLevels } from "../src/models.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Model } from "../src/types.ts";
import { captureSimpleRequest, localCompletionsModel, userContext } from "./openai-completions-fixtures.ts";

const antLing = getBuiltinModel("ant-ling", "Ling-3.1-flash");

describe("openai-completions reasoning requests", () => {
	it.each([
		{ name: "Groq", model: getBuiltinModel("groq", "openai/gpt-oss-20b"), reasoning: "medium", effort: "medium" },
		// #12019: Copilot Chat Completions accepts the model's effort levels.
		{ name: "Copilot", model: getBuiltinModel("github-copilot", "gemini-4-carbon"), reasoning: "low", effort: "low" },
	] as const)("sends the supported reasoning_effort for $name", async ({ model, reasoning, effort }) => {
		const payload = await captureSimpleRequest(model, { reasoning });

		expect(payload.reasoning_effort).toBe(effort);
	});

	it("uses an OpenRouter reasoning object instead of reasoning_effort", async () => {
		const model = getBuiltinModel("openrouter", "deepseek/deepseek-r1-0528");
		const payload = await captureSimpleRequest(model, { reasoning: "high" });

		expect(payload.reasoning).toEqual({ effort: "high" });
		expect(payload).not.toHaveProperty("reasoning_effort");
	});

	it.each([
		{ id: "kimi-k2.7-code", model: getBuiltinModel("moonshotai-cn", "kimi-k2.7-code"), thinking: undefined },
		{ id: "kimi-k2.6", model: getBuiltinModel("moonshotai-cn", "kimi-k2.6"), thinking: { type: "disabled" } },
	])("honors the disabled-thinking mode of Moonshot $id", async ({ model, thinking }) => {
		const payload = await captureSimpleRequest(model);

		expect(payload.thinking).toEqual(thinking);
		expect(payload).not.toHaveProperty("reasoning_effort");
	});
});

describe("Z.AI reasoning requests", () => {
	const glm53 = getBuiltinModel("zai-coding-cn", "glm-5.3");

	it.each(["zai", "zai-coding-cn"] as const)("declares GLM-5.3 effort levels for %s", (provider) => {
		expect(getBuiltinModel(provider, "glm-5.3").thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		});
	});

	it.each([
		{ reasoning: "low", effort: "low" },
		{ reasoning: "medium", effort: "high" },
		{ reasoning: "max", effort: "max" },
	] as const)("maps GLM-5.3 $reasoning to $effort", async ({ reasoning, effort }) => {
		expect(glm53.compat?.supportsReasoningEffort).toBe(true);
		const payload = await captureSimpleRequest(glm53, { reasoning });

		expect(payload).toMatchObject({ thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: effort });
	});

	it("turns GLM-5.4 thinking off without sending effort", async () => {
		const payload = await captureSimpleRequest(getBuiltinModel("zai-coding-cn", "glm-5.4"));

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload).not.toHaveProperty("reasoning_effort");
	});
});

describe("openai-completions chat-template reasoning", () => {
	const booleanTemplates = [
		{
			format: "chat-template",
			compat: {
				thinkingFormat: "chat-template",
				supportsReasoningEffort: false,
				chatTemplateKwargs: { thinking: { $var: "thinking.enabled" } },
			},
			key: "thinking",
			extra: {},
		},
		{
			format: "qwen-chat-template",
			compat: { thinkingFormat: "qwen-chat-template", supportsReasoningEffort: false },
			key: "enable_thinking",
			extra: { preserve_thinking: true },
		},
	] as const;

	describe.each(booleanTemplates)("$format", ({ compat, key, extra }) => {
		it.each([
			{ reasoning: "high", enabled: true },
			{ reasoning: undefined, enabled: false },
		] as const)("sets the template boolean to $enabled", async ({ reasoning, enabled }) => {
			const payload = await captureSimpleRequest({ ...localCompletionsModel, compat }, { reasoning });

			expect(payload.chat_template_kwargs).toEqual({ [key]: enabled, ...extra });
			expect(payload).not.toHaveProperty("thinking");
			expect(payload).not.toHaveProperty("reasoning_effort");
		});
	});

	it("combines mapped effort with static template kwargs", async () => {
		const model: Model<"openai-completions"> = {
			...localCompletionsModel,
			thinkingLevelMap: { xhigh: "max" },
			compat: {
				thinkingFormat: "chat-template",
				supportsReasoningEffort: false,
				chatTemplateKwargs: {
					preserve_thinking: true,
					reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
				},
			},
		};
		const payload = await captureSimpleRequest(model, { reasoning: "xhigh" });

		expect(payload.chat_template_kwargs).toEqual({ preserve_thinking: true, reasoning_effort: "max" });
		expect(payload).not.toHaveProperty("reasoning_effort");
	});
});

describe("Ant Ling reasoning requests", () => {
	it("applies the catalog's compatibility settings to the wire request", async () => {
		expect(antLing.compat).toMatchObject({
			supportsStore: false,
			supportsReasoningEffort: false,
			maxTokensField: "max_tokens",
			thinkingFormat: "deepseek",
			supportsStrictMode: true,
			supportsLongCacheRetention: false,
		});
		expect(getSupportedThinkingLevels(antLing)).toEqual(["off", "high"]);

		const payload = await captureSimpleRequest(
			antLing,
			{ maxTokens: 123, reasoning: "high", cacheRetention: "long", sessionId: "ant-ling-session" },
			{ ...userContext, systemPrompt: "Follow instructions." },
		);

		expect(payload).toMatchObject({ max_tokens: 123, thinking: { type: "enabled" } });
		expect(payload).toHaveProperty("messages.0.role", "system");
		const unsupportedFields = new Set([
			"max_completion_tokens",
			"reasoning_effort",
			"store",
			"prompt_cache_key",
			"prompt_cache_retention",
		]);
		expect(Object.keys(payload).filter((key) => unsupportedFields.has(key))).toEqual([]);
	});

	it.each([
		{ reasoning: undefined, type: "disabled" },
		{ reasoning: "low", type: "enabled" },
		{ reasoning: "xhigh", type: "enabled" },
	] as const)("toggles thinking for $reasoning and keeps the legacy alias equivalent", async ({ reasoning, type }) => {
		const legacy = { ...antLing, compat: { ...antLing.compat, thinkingFormat: "ant-ling" } } as const;
		const payload = await captureSimpleRequest(antLing, { reasoning });

		expect(payload.thinking).toEqual({ type });
		expect(payload).not.toHaveProperty("reasoning_effort");
		expect(await captureSimpleRequest(legacy, { reasoning })).toEqual(payload);
	});
});
