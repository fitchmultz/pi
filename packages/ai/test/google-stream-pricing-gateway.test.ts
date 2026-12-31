import { describe, expect, it, vi } from "vitest";
import { stream as streamGoogle, streamSimple as streamGoogleSimple } from "../src/api/google-generative-ai.ts";
import type { FetchFunction, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { createGoogleTestModel, GOOGLE_TEST_CONTEXT, mockSseFetch, sseResponse } from "./google-stream-test-helpers.ts";
import { asRecord, getOptionalRecord, parseJsonObject } from "./json-body-helpers.ts";

describe("Google SDK pricing, gateway auth, and continuation usage", () => {
	it.each([
		{ id: "gemini-4-neon", tier: "flex", input: 40, output: 15, cacheRead: 30, total: 85 },
		{ id: "gemini-4-neon", tier: "priority", input: 144, output: 54, cacheRead: 108, total: 306 },
		{ id: "gemini-3.5-flash-lite", tier: "priority", input: 144, output: 54, cacheRead: 100, total: 298 },
		{ id: "gemini-3.5-flash-lite", tier: "flex", input: 40, output: 15, cacheRead: 40, total: 95 },
		{ id: "gemini-2.5-pro", tier: "flex", input: 40, output: 15, cacheRead: 60, total: 115 },
		{ id: "gemini-4-carbon", tier: "standard", input: 80, output: 30, cacheRead: 60, total: 170 },
		{ id: "gemini-4-carbon", tier: undefined, input: 80, output: 30, cacheRead: 60, total: 170 },
		{ id: "gemini-4-carbon", tier: "unknown", input: 80, output: 30, cacheRead: 60, total: 170 },
		{ id: "custom-model", tier: "priority", input: 80, output: 30, cacheRead: 60, total: 170 },
		{
			id: "gemini-4-carbon",
			provider: "custom-proxy",
			tier: "priority",
			input: 80,
			output: 30,
			cacheRead: 60,
			total: 170,
		},
	])(
		"prices $id from returned $tier rather than requested Priority",
		async ({ id, provider = "google", tier, input, output, cacheRead, total }) => {
			const fetch = mockSseFetch([
				{
					candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
					usageMetadata: {
						promptTokenCount: 100,
						cachedContentTokenCount: 20,
						candidatesTokenCount: 10,
						thoughtsTokenCount: 5,
						totalTokenCount: 115,
						serviceTier: tier,
					},
				},
			]);
			const result = await streamGoogle(
				createGoogleTestModel("google-generative-ai", { id, provider }),
				GOOGLE_TEST_CONTEXT,
				{
					apiKey: "test-key",
					fetch,
					onPayload: (payload) => {
						const params = asRecord(payload, "payload");
						return { ...params, config: { ...getOptionalRecord(params, "config"), serviceTier: "priority" } };
					},
				},
			).result();

			expect(result.stopReason).toBe("stop");
			expect(result.usage).toEqual({
				input: 80,
				output: 15,
				cacheRead: 20,
				cacheWrite: 0,
				reasoning: 5,
				totalTokens: 115,
				cost: { input, output, cacheRead, cacheWrite: 0, total, totalFromProvider: false },
			});
			expect(parseJsonObject(fetch.mock.calls[0][1]?.body)).toHaveProperty("serviceTier", "priority");
		},
	);

	it("treats Cloudflare AI Gateway /google-ai-studio custom providers as Gemini API and supports cf-aig-authorization without apiKey", async () => {
		const fetch = mockSseFetch([
			{
				candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 100,
					cachedContentTokenCount: 20,
					candidatesTokenCount: 10,
					totalTokenCount: 110,
					serviceTier: "priority",
				},
			},
		]);
		const cfGoogleModel: Model<"google-generative-ai"> = createGoogleTestModel("google-generative-ai", {
			id: "gemini-4-neon",
			provider: "google-cf",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acc123/workos/google-ai-studio/v1beta",
			headers: { "cf-aig-authorization": "Bearer cf-gateway-token" },
		});
		const unsignedHistory = normalizeContext({
			messages: [
				{ role: "user", content: "find it", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call_1", name: "lookup", arguments: { q: "x" } }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-6.2-sol",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "lookup",
					content: [{ type: "text", text: "done" }],
					isError: false,
					timestamp: 3,
				},
			],
		});

		let capturedPayload: Record<string, unknown> | undefined;
		const result = await streamGoogleSimple(cfGoogleModel, unsignedHistory, {
			fetch,
			reasoning: "medium",
			cacheRetention: "none",
			onPayload: (payload) => {
				const params = asRecord(payload, "payload");
				capturedPayload = params;
				return {
					...params,
					config: {
						...getOptionalRecord(params, "config"),
						serviceTier: "priority",
					},
				};
			},
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledOnce();
		const [reqInput, reqInit] = fetch.mock.calls[0];
		expect(await new Request(reqInput, reqInit).json()).toMatchObject({ cacheControl: { mode: "OFF" } });
		const sentHeaders = new Headers(reqInit?.headers ?? (reqInput instanceof Request ? reqInput.headers : undefined));
		expect(sentHeaders.get("cf-aig-authorization")).toBe("Bearer cf-gateway-token");
		expect(sentHeaders.get("x-goog-api-key")).toBe("cf-gateway-token");
		// sendsToGeminiApi() enables store: false, skip_thought_signature_validator, and service-tier pricing.
		expect(capturedPayload ? getOptionalRecord(capturedPayload, "config")?.store : undefined).toBe(false);
		expect(capturedPayload?.contents).toMatchObject([
			{ role: "user" },
			{
				role: "model",
				parts: [{ thoughtSignature: "skip_thought_signature_validator" }],
			},
			{ role: "user" },
		]);
		// Priority tier scales input/output/cacheRead by 1.8x (gemini-4-neon).
		expect(result.usage.cost.input).toBeCloseTo(80 * 1.8, 6);
		expect(result.usage.cost.output).toBeCloseTo(20 * 1.8, 6);
		expect(result.usage.cost.cacheRead).toBeCloseTo(60 * 1.8, 6);
	});

	it("recognizes Workers AI binding /google-ai-studio URLs, strips null headers, clamps usage.input, and prices prefixed model IDs", async () => {
		const fetch = mockSseFetch([
			{
				candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 20,
					cachedContentTokenCount: 50,
					candidatesTokenCount: 10,
					totalTokenCount: 60,
					serviceTier: "priority",
				},
			},
		]);
		const bindingModel: Model<"google-generative-ai"> = createGoogleTestModel("google-generative-ai", {
			id: "models/gemini-4-neon",
			provider: "google-binding",
			baseUrl: "https://workers-binding.ai/ai-gateway/gateways/workos/google-ai-studio/v1beta",
		});

		let capturedPayload: Record<string, unknown> | undefined;
		const result = await streamGoogleSimple(bindingModel, GOOGLE_TEST_CONTEXT, {
			fetch,
			headers: {
				"cf-aig-authorization": "Bearer cloudflare-gateway-binding",
				"x-goog-api-key": null,
			},
			onPayload: (payload) => {
				capturedPayload = asRecord(payload, "payload");
				return payload;
			},
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledOnce();
		const [reqInput, reqInit] = fetch.mock.calls[0];
		const sentHeaders = new Headers(reqInit?.headers ?? (reqInput instanceof Request ? reqInput.headers : undefined));
		expect(sentHeaders.get("cf-aig-authorization")).toBe("Bearer cloudflare-gateway-binding");
		expect(sentHeaders.get("x-goog-api-key")).toBeNull();
		expect(capturedPayload ? getOptionalRecord(capturedPayload, "config")?.store : undefined).toBe(false);
		// Clamped to 0 when cachedContentTokenCount exceeds promptTokenCount.
		expect(result.usage.input).toBe(0);
		expect(result.usage.cost.input).toBe(0);
		// Prefixed model ID ("models/gemini-4-neon") still gets Priority 1.8x pricing.
		expect(result.usage.cost.output).toBeCloseTo(20 * 1.8, 6);
		expect(result.usage.cost.cacheRead).toBeCloseTo(150 * 1.8, 6);
	});

	it.each([1, 2])("bills tool inputs on each of %i hops without recounting prompt prefills", async (hops) => {
		let hop = 0;
		const fetch = vi.fn<FetchFunction>(async () => {
			hop++;
			const chunk = {
				candidates: [
					{
						content: { parts: [{ text: "answer" }] },
						...(hop === hops
							? { finishReason: "STOP" }
							: { finishReason: "CONTINUATION", continuationToken: "next" }),
					},
				],
				usageMetadata: {
					promptTokenCount: 100 * hop,
					cachedContentTokenCount: 20,
					toolUsePromptTokenCount: 7 * hop,
					candidatesTokenCount: 5,
				},
			};
			return sseResponse([chunk]);
		});
		const result = await streamGoogleSimple(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
		}).result();
		expect(result.usage).toMatchObject({
			input: 80,
			cacheRead: 20,
			totalTokens: hops === 1 ? 112 : 131,
			cost: { input: hops === 1 ? 87 : 281 },
		});
	});

	it("clears captured finishMessage on continuation hops so an earlier hop does not leak", async () => {
		let call = 0;
		const fetch = vi.fn<FetchFunction>(async () => {
			call++;
			const payload =
				call === 1
					? {
							candidates: [
								{
									finishReason: "CONTINUATION",
									continuationToken: "hop-2",
									finishMessage: "stale hop notice",
									content: { parts: [{ text: "partial" }] },
								},
							],
						}
					: {
							candidates: [
								{
									finishReason: "SAFETY",
									content: { parts: [] },
								},
							],
						};
			return sseResponse([payload], { status: 200 });
		});

		const result = await streamGoogleSimple(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Provider stopped with: SAFETY");
	});

	it("treats totalTokenCount: 0 as absent when component token counts are nonzero", async () => {
		const fetch = mockSseFetch([
			{
				candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 100,
					toolUsePromptTokenCount: 15,
					candidatesTokenCount: 20,
					thoughtsTokenCount: 5,
					totalTokenCount: 0,
				},
			},
		]);

		const result = await streamGoogleSimple(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.usage.totalTokens).toBe(140);
	});
});
