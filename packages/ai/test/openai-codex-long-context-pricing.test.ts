import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeOpenAIModel } from "../src/api/openai-catalog.ts";
import { stream as codexStream } from "../src/api/openai-codex-responses.ts";
import { stream as responsesStream } from "../src/api/openai-responses.ts";
import { calculateCost } from "../src/compat.ts";
import { getBuiltinModel, getBuiltinModels } from "../src/providers/all.ts";
import type { Model, Usage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const CODEX_TOKEN = `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } })).toString("base64url")}.test`;
const CHATGPT_SIGN_IN_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig";

afterEach(() => {
	vi.unstubAllGlobals();
});

function makeLongContextEvents() {
	return [
		{ type: "response.created", response: { id: "resp_long_ctx" } },
		{
			type: "response.completed",
			response: {
				id: "resp_long_ctx",
				status: "completed",
				usage: {
					input_tokens: 350_000,
					output_tokens: 10_000,
					total_tokens: 360_000,
					input_tokens_details: { cached_tokens: 300_000, cache_write_tokens: 20_000 },
				},
			},
		},
	];
}

function makeSseFetch(): typeof globalThis.fetch {
	const body = makeLongContextEvents()
		.map((event) => `data: ${JSON.stringify(event)}\n\n`)
		.join("");
	return async () => new Response(body, { headers: { "content-type": "text/event-stream" } });
}

class OfflineWebSocket extends EventTarget {
	closed = false;
	constructor() {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}
	send() {
		setTimeout(() => {
			for (const event of makeLongContextEvents()) {
				this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
			}
		}, 0);
	}
	close() {
		this.closed = true;
	}
}

describe("OpenAI Codex & ChatGPT subscription >272K pricing", () => {
	it("omits >272K cost tiers on every built-in openai-codex model while retaining them on openai and azure", () => {
		const codexModels = getBuiltinModels("openai-codex");
		expect(codexModels.length).toBeGreaterThan(0);
		for (const model of codexModels) {
			expect(model.cost.tiers, `${model.id} should not carry long-context tiers`).toBeUndefined();
		}

		const usage: Usage = {
			input: 30_000,
			output: 10_000,
			cacheRead: 300_000,
			cacheWrite: 20_000,
			totalTokens: 360_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		const codexAstra = getBuiltinModel("openai-codex", "gpt-6.3-astra");
		expect(codexAstra).toBeDefined();
		const codexCost = calculateCost(codexAstra, structuredClone(usage));
		// Flat GPT-6.3 Astra rates: input $8, output $40, cacheRead $0.4, cacheWrite $10 per 1M.
		expect(codexCost.input).toBeCloseTo(0.24, 10);
		expect(codexCost.output).toBeCloseTo(0.4, 10);
		expect(codexCost.cacheRead).toBeCloseTo(0.12, 10);
		expect(codexCost.cacheWrite).toBeCloseTo(0.2, 10);
		expect(codexCost.total).toBeCloseTo(0.96, 10);

		for (const provider of ["openai", "azure"] as const) {
			const apiAstra = getBuiltinModel(provider, "gpt-6.3-astra");
			expect(apiAstra.cost.tiers).toMatchObject([
				{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
			]);
			const apiCost = calculateCost(apiAstra, structuredClone(usage));
			// >272K API tier: 2x input/cacheRead/cacheWrite, 1.5x output.
			expect(apiCost.input).toBeCloseTo(0.48, 10);
			expect(apiCost.output).toBeCloseTo(0.6, 10);
			expect(apiCost.cacheRead).toBeCloseTo(0.24, 10);
			expect(apiCost.cacheWrite).toBeCloseTo(0.4, 10);
			expect(apiCost.total).toBeCloseTo(1.72, 10);
		}
		expect(getBuiltinModel("openai", "gpt-6.3-astra").cost.tiers?.[0]?.inheritedOpenAILongContext).toBe(true);
	});

	it("strips remote overlay default >272K tier on openai-codex while preserving explicit custom tiers and openai tiers", () => {
		const defaultTier = { inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 };
		const customTier = { inputTokensAbove: 128000, input: 12, output: 50, cacheRead: 0.6, cacheWrite: 15 };
		const tieredCost = {
			input: 8,
			output: 40,
			cacheRead: 0.4,
			cacheWrite: 10,
			tiers: [defaultTier],
		};

		const codexOverlay: Model<"openai-codex-responses"> = {
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text", "image"],
			cost: tieredCost,
			contextWindow: 272000,
			maxTokens: 128000,
		};
		const normalizedCodex = normalizeOpenAIModel(codexOverlay);
		expect(normalizedCodex.cost).toEqual({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 });
		expect(normalizedCodex.cost.tiers).toBeUndefined();

		const codexWithCustomTier: Model<"openai-codex-responses"> = {
			...codexOverlay,
			cost: { ...tieredCost, tiers: [customTier, defaultTier] },
		};
		const normalizedCodexCustom = normalizeOpenAIModel(codexWithCustomTier);
		expect(normalizedCodexCustom.cost.tiers).toEqual([customTier]);

		const openaiOverlay: Model<"openai-responses"> = {
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: tieredCost,
			contextWindow: 272000,
			maxTokens: 128000,
		};
		const normalizedOpenAi = normalizeOpenAIModel(openaiOverlay);
		expect(normalizedOpenAi.cost.tiers).toEqual([defaultTier]);
	});

	it("skips inherited >272K tier for Sign in with ChatGPT while honoring explicit custom tiers, API keys, and gateways", async () => {
		const openaiAstra = getBuiltinModel("openai", "gpt-6.3-astra");
		expect(openaiAstra.cost.tiers).toBeDefined();

		// Direct OpenAI with Sign in with ChatGPT OAuth token (also used by chatgpt-rotate personal accounts).
		const subscriptionResult = await responsesStream(openaiAstra, normalizeContext({ messages: [] }), {
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			fetch: makeSseFetch(),
			transport: "sse",
		}).result();
		expect(subscriptionResult.stopReason).toBe("stop");
		expect(subscriptionResult.usage.cost.input).toBeCloseTo(0.24, 10);
		expect(subscriptionResult.usage.cost.output).toBeCloseTo(0.4, 10);
		expect(subscriptionResult.usage.cost.cacheRead).toBeCloseTo(0.12, 10);
		expect(subscriptionResult.usage.cost.cacheWrite).toBeCloseTo(0.2, 10);
		expect(subscriptionResult.usage.cost.total).toBeCloseTo(0.96, 10);

		// JSON round-trip (e.g. proxy or saved model) must preserve inherited-tier provenance on Sign in with ChatGPT.
		expect(JSON.parse(JSON.stringify(openaiAstra))).toEqual(openaiAstra);
		const serializedSignInResult = await responsesStream(
			structuredClone(openaiAstra),
			normalizeContext({ messages: [] }),
			{
				apiKey: CHATGPT_SIGN_IN_TOKEN,
				fetch: makeSseFetch(),
				transport: "sse",
			},
		).result();
		expect(serializedSignInResult.stopReason).toBe("stop");
		expect(serializedSignInResult.usage.cost.total).toBeCloseTo(0.96, 10);

		// Base-rate-only models.json override (cost.input = 7, cost.tiers inherited from catalog), even after JSON round-trip:
		// Sign in with ChatGPT must still strip the inherited >272K tier and price at the overridden base rate.
		const baseOverrideOpenAi: Model<"openai-responses"> = {
			...openaiAstra,
			cost: { ...openaiAstra.cost, input: 7 },
		};
		expect(JSON.parse(JSON.stringify(baseOverrideOpenAi))).toEqual(baseOverrideOpenAi);
		const baseOverrideSignInResult = await responsesStream(baseOverrideOpenAi, normalizeContext({ messages: [] }), {
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			fetch: makeSseFetch(),
			transport: "sse",
		}).result();
		expect(baseOverrideSignInResult.stopReason).toBe("stop");
		// 30k * 7 + 10k * 40 + 300k * 0.4 + 20k * 10 = 0.21 + 0.40 + 0.12 + 0.20 = 0.93
		expect(baseOverrideSignInResult.usage.cost.input).toBeCloseTo(0.21, 10);
		expect(baseOverrideSignInResult.usage.cost.total).toBeCloseTo(0.93, 10);

		// Explicit user models.json custom tier (even at 272K or 128K) still applies on Sign in with ChatGPT.
		const customTierOpenAi: Model<"openai-responses"> = {
			...openaiAstra,
			cost: {
				input: 8,
				output: 40,
				cacheRead: 0.4,
				cacheWrite: 10,
				tiers: [{ inputTokensAbove: 128000, input: 12, output: 50, cacheRead: 0.6, cacheWrite: 15 }],
			},
		};
		const customSignInResult = await responsesStream(customTierOpenAi, normalizeContext({ messages: [] }), {
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			fetch: makeSseFetch(),
			transport: "sse",
		}).result();
		expect(customSignInResult.stopReason).toBe("stop");
		// 30k * 12 + 10k * 50 + 300k * 0.6 + 20k * 15 = 0.36 + 0.50 + 0.18 + 0.30 = 1.34
		expect(customSignInResult.usage.cost.total).toBeCloseTo(1.34, 10);

		// Even an explicit models.json tier matching the old >272K rates is honored when explicitly configured.
		const explicit272kOpenAi: Model<"openai-responses"> = {
			...openaiAstra,
			cost: {
				input: 8,
				output: 40,
				cacheRead: 0.4,
				cacheWrite: 10,
				tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
			},
		};
		const explicit272kSignInResult = await responsesStream(explicit272kOpenAi, normalizeContext({ messages: [] }), {
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			fetch: makeSseFetch(),
			transport: "sse",
		}).result();
		expect(explicit272kSignInResult.stopReason).toBe("stop");
		expect(explicit272kSignInResult.usage.cost.total).toBeCloseTo(1.72, 10);

		// Standard pay-as-you-go OpenAI API key keeps >272K long-context pricing.
		const apiKeyResult = await responsesStream(openaiAstra, normalizeContext({ messages: [] }), {
			apiKey: "sk-proj-test",
			fetch: makeSseFetch(),
			transport: "sse",
		}).result();
		expect(apiKeyResult.stopReason).toBe("stop");
		expect(apiKeyResult.usage.cost.input).toBeCloseTo(0.48, 10);
		expect(apiKeyResult.usage.cost.output).toBeCloseTo(0.6, 10);
		expect(apiKeyResult.usage.cost.cacheRead).toBeCloseTo(0.24, 10);
		expect(apiKeyResult.usage.cost.cacheWrite).toBeCloseTo(0.4, 10);
		expect(apiKeyResult.usage.cost.total).toBeCloseTo(1.72, 10);

		// Non-OpenAI gateway with non-sk gateway key also keeps >272K long-context pricing.
		const gatewayModel: Model<"openai-responses"> = {
			...openaiAstra,
			provider: "cloudflare-ai-gateway",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai",
		};
		const gatewayResult = await responsesStream(gatewayModel, normalizeContext({ messages: [] }), {
			apiKey: "cf-gateway-token",
			fetch: makeSseFetch(),
			transport: "sse",
		}).result();
		expect(gatewayResult.stopReason).toBe("stop");
		expect(gatewayResult.usage.cost.total).toBeCloseTo(1.72, 10);
	});

	it.each(["sse", "websocket"] as const)(
		"prices built-in openai-codex flat above 272K (%s) while honoring explicit custom modelOverrides.cost.tiers",
		async (transport) => {
			if (transport === "websocket") {
				vi.stubGlobal("WebSocket", OfflineWebSocket);
			}
			const builtinCodex = getBuiltinModel("openai-codex", "gpt-6.3-astra");
			const flatResult = await codexStream(builtinCodex, normalizeContext({ messages: [] }), {
				apiKey: CODEX_TOKEN,
				fetch: makeSseFetch(),
				transport,
				env: {},
			}).result();
			expect(flatResult.stopReason).toBe("stop");
			expect(flatResult.usage.cost.total).toBeCloseTo(0.96, 10);

			// Explicit custom tier (e.g. models.json modelOverrides.cost.tiers at 128K) still applies unchanged.
			const customTieredCodex: Model<"openai-codex-responses"> = {
				...getBuiltinModel("openai-codex", "gpt-6.2-sol"),
				cost: {
					input: 2,
					output: 10,
					cacheRead: 0.1,
					cacheWrite: 2.5,
					tiers: [{ inputTokensAbove: 128000, input: 3, output: 15, cacheRead: 0.2, cacheWrite: 4 }],
				},
			};
			const customResult = await codexStream(customTieredCodex, normalizeContext({ messages: [] }), {
				apiKey: CODEX_TOKEN,
				fetch: makeSseFetch(),
				transport,
				env: {},
			}).result();
			expect(customResult.stopReason).toBe("stop");
			// 30k * 3 + 10k * 15 + 300k * 0.2 + 20k * 4 = 0.09 + 0.15 + 0.06 + 0.08 = 0.38
			expect(customResult.usage.cost.total).toBeCloseTo(0.38, 10);
		},
	);
});
