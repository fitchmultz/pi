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

const id = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";

describe.each([
	{
		model: getBuiltinModel("cloudflare-workers-ai", id),
		baseUrl: CLOUDFLARE_WORKERS_AI_BASE_URL,
	},
	{
		model: getBuiltinModel("cloudflare-ai-gateway", `workers-ai/${id}`),
		baseUrl: CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
	},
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

	it.each([undefined, "low", "high", "max"] as const)(
		"sends native effort %s and replays reasoning",
		async (reasoning) => {
			let payload: unknown;
			await streamSimple(
				model,
				{
					messages: [
						{ role: "user", content: "Hello", timestamp: 1 },
						{
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [
								{ type: "thinking", thinking: "prior reasoning", thinkingSignature: "reasoning_content" },
								{ type: "text", text: "Hi" },
							],
							usage: {
								input: 1,
								output: 1,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 2,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: 2,
						},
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
		},
	);
});

it("keeps the Cloudflare AI Gateway request byte limit for DeepSeek V4.1 Flash 1214", () => {
	const model = getBuiltinModel("cloudflare-ai-gateway", `workers-ai/${id}`);
	expect(model.inputLimits?.maxRequestBytes).toBe(CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES);
});
