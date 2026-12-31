import { describe, expect, it } from "vitest";
import {
	CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES,
	CLOUDFLARE_WORKERS_AI_BASE_URL,
	normalizeCloudflareModel,
} from "../src/api/cloudflare.ts";
import { streamSimple } from "../src/compat.ts";
import { getSupportedThinkingLevels } from "../src/models.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";

const id = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
const workers = getBuiltinModel("cloudflare-workers-ai", id);
const gateway = getBuiltinModel("cloudflare-ai-gateway", `workers-ai/${id}`);

describe.each([
	{ model: workers, baseUrl: CLOUDFLARE_WORKERS_AI_BASE_URL },
	{ model: gateway, baseUrl: CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL },
])("DeepSeek V4.1 Flash 1214 on $model.provider", ({ model, baseUrl }) => {
	it("keeps the native route, vision limits and reasoning controls across catalog refreshes", () => {
		expect(model).toMatchObject({
			api: "openai-completions",
			baseUrl,
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 393216,
			compat: {
				sendSessionAffinityHeaders: true,
				supportsStore: false,
				supportsLongCacheRetention: false,
				requiresReasoningContentOnAssistantMessages: true,
			},
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"]);
		// pi.dev applies generic DeepSeek defaults and disables reasoning_effort on /compat.
		const refreshed = normalizeCloudflareModel({
			...model,
			compat: { ...model.compat, thinkingFormat: "deepseek", supportsReasoningEffort: false },
			thinkingLevelMap: { low: null, high: "high", max: "max" },
		});
		expect(refreshed).toEqual(model);
	});
});

it.each([
	{ model: workers, reasoning: undefined },
	{ model: workers, reasoning: "low" },
	{ model: workers, reasoning: "high" },
	{ model: workers, reasoning: "max" },
	{ model: gateway, reasoning: "high" },
] as const)("sends native effort $reasoning and replays reasoning on $model.provider", async ({ model, reasoning }) => {
	const assistant = {
		...fauxAssistantMessage(
			[
				{ type: "thinking", thinking: "prior reasoning", thinkingSignature: "reasoning_content" },
				{ type: "text", text: "Hi" },
			],
			{ timestamp: 2 },
		),
		api: model.api,
		provider: model.provider,
		model: model.id,
	};
	let payload: unknown;
	await streamSimple(
		model,
		{
			messages: [
				{ role: "user", content: "Hello", timestamp: 1 },
				assistant,
				{ role: "user", content: "Continue", timestamp: 3 },
			],
		},
		{
			apiKey: "test",
			env: { CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_GATEWAY_ID: "gateway" },
			reasoning,
			onPayload: (value) => {
				payload = value;
				throw new Error("payload captured");
			},
		},
	).result();
	expect(payload).toMatchObject({
		model: model.id,
		reasoning_effort: reasoning ?? "none",
		messages: [{ role: "user" }, { role: "assistant", reasoning_content: "prior reasoning" }, { role: "user" }],
	});
	expect(payload).not.toHaveProperty("thinking");
});

it("keeps the Cloudflare AI Gateway request byte limit for DeepSeek V4.1 Flash 1214", () => {
	expect(gateway.inputLimits?.maxRequestBytes).toBe(CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES);
});
