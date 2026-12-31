import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeOpenAIModel } from "../src/api/openai-catalog.ts";
import { stream as codexStream } from "../src/api/openai-codex-responses.ts";
import { stream as responsesStream } from "../src/api/openai-responses.ts";
import { calculateCost } from "../src/compat.ts";
import { hasApi } from "../src/models.ts";
import { getBuiltinModel, getBuiltinModels } from "../src/providers/all.ts";
import { isUsableCatalogModel } from "../src/remote-catalog.ts";
import type { Model, Usage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { mockToken } from "./openai-codex-stream-fixtures.ts";
import { FakeWebSocketHarness } from "./responses-websocket.ts";

const CHATGPT_SIGN_IN_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig";
const context = normalizeContext({ messages: [] });
const astra = getBuiltinModel("openai", "gpt-6.3-astra");
const codexAstra = getBuiltinModel("openai-codex", "gpt-6.3-astra");
const baseRates = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };
const defaultTier = { inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 };
const customTier = { inputTokensAbove: 128000, input: 12, output: 50, cacheRead: 0.6, cacheWrite: 15 };

afterEach(() => {
	vi.unstubAllGlobals();
});

const longContextEvents = [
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
const sseBody = longContextEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
const fetchSse: typeof globalThis.fetch = async () =>
	new Response(sseBody, { headers: { "content-type": "text/event-stream" } });

function expectRates(
	actual: Usage["cost"],
	expected: Partial<Pick<Usage["cost"], "input" | "output" | "cacheRead" | "cacheWrite" | "total">>,
): void {
	const matchers = Object.entries<number>(expected).map(([key, amount]) => {
		const close: unknown = expect.closeTo(amount, 10);
		return [key, close] as const;
	});
	expect(actual).toMatchObject(Object.fromEntries(matchers));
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

		const codexCost = calculateCost(codexAstra, structuredClone(usage));
		// Flat GPT-6.3 Astra rates: input $8, output $40, cacheRead $0.4, cacheWrite $10 per 1M.
		expectRates(codexCost, { input: 0.24, output: 0.4, cacheRead: 0.12, cacheWrite: 0.2, total: 0.96 });

		for (const provider of ["openai", "azure"] as const) {
			const apiAstra = getBuiltinModel(provider, "gpt-6.3-astra");
			expect(apiAstra.cost.tiers).toMatchObject([defaultTier]);
			const apiCost = calculateCost(apiAstra, structuredClone(usage));
			// >272K API tier: 2x input/cacheRead/cacheWrite, 1.5x output.
			expectRates(apiCost, { input: 0.48, output: 0.6, cacheRead: 0.24, cacheWrite: 0.4, total: 1.72 });
		}
		expect(astra.cost.tiers?.[0]?.inheritedOpenAILongContext).toBe(true);
	});

	it("strips remote overlay default >272K tier on openai-codex while preserving explicit custom tiers and openai tiers", () => {
		const tieredCost = { ...baseRates, tiers: [defaultTier] };
		expect(normalizeOpenAIModel({ ...codexAstra, cost: tieredCost }).cost).toEqual(baseRates);
		expect(
			normalizeOpenAIModel({ ...codexAstra, cost: { ...baseRates, tiers: [customTier, defaultTier] } }).cost.tiers,
		).toEqual([customTier]);
		expect(normalizeOpenAIModel({ ...astra, cost: tieredCost }).cost.tiers).toEqual([defaultTier]);
	});

	const savedOverride: unknown = JSON.parse(JSON.stringify({ ...astra, cost: { ...astra.cost, input: 7 } }));
	if (!isUsableCatalogModel(savedOverride) || !hasApi(savedOverride, "openai-responses")) {
		throw new Error("Expected the saved model override to round-trip as an OpenAI Responses model");
	}

	it.each([
		{
			label: "ChatGPT sign-in with catalog rates",
			model: astra,
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			expected: { input: 0.24, output: 0.4, cacheRead: 0.12, cacheWrite: 0.2, total: 0.96 },
		},
		{
			label: "ChatGPT sign-in with a saved base-rate override and inherited tiers",
			model: savedOverride,
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			expected: { input: 0.21, total: 0.93 },
		},
		{
			label: "ChatGPT sign-in with a custom tier",
			model: { ...astra, cost: { ...baseRates, tiers: [customTier] } },
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			expected: { total: 1.34 },
		},
		{
			label: "ChatGPT sign-in with an explicit tier matching API rates",
			model: { ...astra, cost: { ...baseRates, tiers: [defaultTier] } },
			apiKey: CHATGPT_SIGN_IN_TOKEN,
			expected: { total: 1.72 },
		},
		{
			label: "a pay-as-you-go OpenAI API key",
			model: astra,
			apiKey: "sk-proj-test",
			expected: { input: 0.48, output: 0.6, cacheRead: 0.24, cacheWrite: 0.4, total: 1.72 },
		},
		{
			label: "a gateway key",
			model: {
				...astra,
				provider: "cloudflare-ai-gateway",
				baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai",
			},
			apiKey: "cf-gateway-token",
			expected: { total: 1.72 },
		},
	])("prices Responses above 272K for $label", async ({ model, apiKey, expected }) => {
		const result = await responsesStream(model, context, { apiKey, fetch: fetchSse, transport: "sse" }).result();
		expect(result.stopReason).toBe("stop");
		expectRates(result.usage.cost, expected);
	});

	it.each(["sse", "websocket"] as const)(
		"prices built-in openai-codex flat above 272K (%s) while honoring explicit custom modelOverrides.cost.tiers",
		async (transport) => {
			const socket = new FakeWebSocketHarness();
			const fetch = vi.fn<typeof globalThis.fetch>(fetchSse);
			const run = async (model: Model<"openai-codex-responses">) => {
				if (transport === "websocket") {
					socket.onSend((connection) => {
						for (const event of longContextEvents) {
							connection.emitMessage(event);
						}
					});
				}
				return codexStream(model, context, { apiKey: mockToken(), fetch, transport, env: {} }).result();
			};
			if (transport === "websocket") {
				socket.install();
			}
			const flatResult = await run(codexAstra);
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
			const customResult = await run(customTieredCodex);
			expect(customResult.stopReason).toBe("stop");
			// 30k * 3 + 10k * 15 + 300k * 0.2 + 20k * 4 = 0.09 + 0.15 + 0.06 + 0.08 = 0.38
			expect(customResult.usage.cost.total).toBeCloseTo(0.38, 10);
			expect(fetch).toHaveBeenCalledTimes(transport === "sse" ? 2 : 0);
		},
	);
});
