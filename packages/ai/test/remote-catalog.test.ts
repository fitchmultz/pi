import { describe, expect, it } from "vitest";
import {
	CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES,
	CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
} from "../src/api/cloudflare.ts";
import { openAiPersistentModeSupport } from "../src/api/openai-catalog.ts";
import { getBuiltinModel, getBuiltinModels } from "../src/providers/all.ts";
import { isUsableCatalogModel, mergeRemoteCatalogModels, normalizeCatalogModel } from "../src/remote-catalog.ts";
import type { Api, Model } from "../src/types.ts";

function astraModel<TApi extends Api>(api: TApi, overrides: Partial<Model<TApi>> = {}): Model<TApi> {
	return {
		id: "gpt-6.3-astra",
		name: "GPT-6.3 Astra",
		api,
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		...overrides,
	};
}

describe("openAiPersistentModeSupport", () => {
	it("matches gpt-6.3-astra on Responses APIs, including provider prefixes", () => {
		expect(openAiPersistentModeSupport({ id: "gpt-6.3-astra", api: "openai-responses" })).toBe(true);
		expect(openAiPersistentModeSupport({ id: "openai/gpt-6.3-astra", api: "azure-openai-responses" })).toBe(true);
		expect(openAiPersistentModeSupport({ id: "gpt-6.3-astra", api: "openai-codex-responses" })).toBe(true);
		expect(openAiPersistentModeSupport({ id: "gpt-6.3-astra", api: "openai-completions" })).toBeUndefined();
		expect(openAiPersistentModeSupport({ id: "gpt-6.2-astra", api: "openai-responses" })).toBeUndefined();
	});
});

describe("isUsableCatalogModel", () => {
	const chat = astraModel("openai-responses");
	const image = {
		type: "image",
		id: "flux",
		name: "FLUX",
		api: "openrouter-chat-images",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		input: ["text"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const classifier = {
		type: "classifier",
		id: "judge",
		name: "Judge",
		api: "typesafe-system-one",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64000,
	};

	it("accepts chat, image and classifier rows", () => {
		expect(isUsableCatalogModel(chat)).toBe(true);
		expect(isUsableCatalogModel({ ...chat, type: "chat" })).toBe(true);
		expect(isUsableCatalogModel(image)).toBe(true);
		expect(isUsableCatalogModel({ ...image, output: ["text", "image"] })).toBe(true);
		expect(isUsableCatalogModel(classifier)).toBe(true);
	});

	it("rejects rows missing identity, input, cost tiers, image output or classifier context", () => {
		const { input: _input, ...missingInput } = chat;
		const { provider: _provider, ...missingProvider } = chat;
		expect(isUsableCatalogModel(missingInput)).toBe(false);
		expect(isUsableCatalogModel(missingProvider)).toBe(false);
		expect(isUsableCatalogModel({ ...chat, api: "" })).toBe(false);
		expect(isUsableCatalogModel({ ...chat, cost: { ...chat.cost, tiers: [null] } })).toBe(false);
		expect(isUsableCatalogModel({ ...image, output: undefined })).toBe(false);
		expect(isUsableCatalogModel({ ...image, output: ["text"] })).toBe(false);
		const { contextWindow: _context, ...missingContext } = classifier;
		expect(isUsableCatalogModel(missingContext)).toBe(false);
		expect(isUsableCatalogModel({ ...chat, thinkingLevelMap: { high: 3 } })).toBe(false);
		expect(isUsableCatalogModel({ ...chat, type: "video" })).toBe(false);
		expect(isUsableCatalogModel({ ...chat, type: "image", output: ["text"] })).toBe(false);
	});
});

describe("normalizeCatalogModel", () => {
	it("backfills omitted persistent mode and temperature compat without overriding explicit values", () => {
		const direct = normalizeCatalogModel(astraModel("openai-responses", { compat: undefined }));
		expect(direct.compat).toEqual({
			supportsPersistentMode: true,
			supportsTemperature: "effort-none",
		});

		const codex = normalizeCatalogModel(
			astraModel("openai-codex-responses", {
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				compat: undefined,
			}),
		);
		expect(codex.compat).toEqual({ supportsPersistentMode: true });
		expect(codex.compat).not.toHaveProperty("supportsTemperature");

		const cloudflare = normalizeCatalogModel(
			astraModel("openai-responses", {
				provider: "cloudflare-ai-gateway",
				baseUrl: CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
				compat: undefined,
			}),
		);
		expect(cloudflare.compat).toMatchObject({
			supportsPersistentMode: true,
			supportsTemperature: "effort-none",
			supportsMidConvoSystemMessages: true,
		});

		const explicit = normalizeCatalogModel(
			astraModel("openai-responses", {
				compat: { supportsPersistentMode: false, supportsTemperature: false },
			}),
		);
		expect(explicit.compat).toEqual({
			supportsPersistentMode: false,
			supportsTemperature: false,
		});
	});

	it("honors preserveApi and tagInheritedOpenAILongContextTiers options", () => {
		const googleModel = {
			...getBuiltinModel("google", "gemini-4-neon"),
			api: "google-generative-ai" as const,
			compat: undefined,
		};
		expect(normalizeCatalogModel(googleModel).api).toBe("google-interactions");
		expect(normalizeCatalogModel(googleModel, { preserveApi: true }).api).toBe("google-generative-ai");

		const openaiModel = astraModel("openai-responses", {
			cost: {
				input: 8,
				output: 40,
				cacheRead: 0.4,
				cacheWrite: 10,
				tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
			},
		});
		expect(normalizeCatalogModel(openaiModel).cost.tiers?.[0]?.inheritedOpenAILongContext).toBe(true);
		expect(
			normalizeCatalogModel(openaiModel, { tagInheritedOpenAILongContextTiers: false }).cost.tiers?.[0]
				?.inheritedOpenAILongContext,
		).toBeUndefined();
	});
});

describe("mergeRemoteCatalogModels", () => {
	it("restores native media metadata and omitted compat on matching routes without overriding explicit values", () => {
		const shippedGoogle = normalizeCatalogModel(getBuiltinModel("google", "gemini-4-neon"));
		const rawRemoteGoogle: Model<"google-generative-ai"> = {
			...shippedGoogle,
			name: "Published Gemini 4 Neon",
			api: "google-generative-ai",
			input: ["text", "image"],
			inputLimits: undefined,
			compat: undefined,
		};
		const [mergedGoogle] = mergeRemoteCatalogModels([shippedGoogle], [rawRemoteGoogle]);
		expect(mergedGoogle).toMatchObject({
			name: "Published Gemini 4 Neon",
			api: "google-interactions",
			input: shippedGoogle.input,
			inputLimits: { maxRequestBytes: shippedGoogle.inputLimits?.maxRequestBytes },
			compat: {
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				...(shippedGoogle.compat?.supportsTemperature !== undefined
					? { supportsTemperature: shippedGoogle.compat.supportsTemperature }
					: {}),
			},
		});

		const shippedOpenAi = getBuiltinModel("openai", "gpt-6.3-astra");
		const explicitRemote: Model<"openai-responses"> = {
			...shippedOpenAi,
			input: ["text", "image"],
			compat: { supportsPersistentMode: false, supportsTemperature: true },
		};
		const [mergedExplicit] = mergeRemoteCatalogModels([shippedOpenAi], [explicitRemote]);
		expect(mergedExplicit.input).toEqual(shippedOpenAi.input);
		expect(mergedExplicit.compat).toEqual({
			supportsPersistentMode: false,
			supportsTemperature: true,
		});

		const movedRoute: Model<"openai-responses"> = {
			...shippedOpenAi,
			baseUrl: "https://proxy.example/v1",
			input: ["text"],
			inputLimits: undefined,
			compat: undefined,
		};
		const [mergedMoved] = mergeRemoteCatalogModels([shippedOpenAi], [movedRoute]);
		expect(mergedMoved.input).toEqual(["text"]);
	});

	it("restores shipped maxRequestBytes on matching audio-only and image-only routes too", () => {
		const shippedImageOnly: Model<"anthropic-messages"> = {
			id: "claude-vision-test",
			name: "Claude Vision",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			inputLimits: { maxRequestBytes: 32 * 1024 * 1024 },
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		};
		const [restoredImageOnly] = mergeRemoteCatalogModels(
			[shippedImageOnly],
			[{ ...shippedImageOnly, inputLimits: undefined }],
		);
		expect(restoredImageOnly.inputLimits?.maxRequestBytes).toBe(32 * 1024 * 1024);

		const shippedAudioOnly: Model<"openai-completions"> = {
			id: "audio-only-test",
			name: "Audio Only",
			api: "openai-completions",
			provider: "test-provider",
			baseUrl: "https://api.example.test/v1",
			reasoning: false,
			input: ["text", "audio"],
			inputLimits: { maxRequestBytes: 25 * 1024 * 1024 },
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		};
		const [restoredAudioOnly] = mergeRemoteCatalogModels(
			[shippedAudioOnly],
			[{ ...shippedAudioOnly, input: ["text"], inputLimits: undefined }],
		);
		expect(restoredAudioOnly.input).toEqual(["text", "audio"]);
		expect(restoredAudioOnly.inputLimits?.maxRequestBytes).toBe(25 * 1024 * 1024);

		const [movedRoute] = mergeRemoteCatalogModels(
			[shippedAudioOnly],
			[{ ...shippedAudioOnly, baseUrl: "https://proxy.example.test/v1", input: ["text"], inputLimits: undefined }],
		);
		expect(movedRoute.input).toEqual(["text"]);
		expect(movedRoute.inputLimits?.maxRequestBytes).toBeUndefined();
	});

	it("preserves explicit shipped compat flags over model-ID inference when a same-route overlay omits them", () => {
		const shippedDisabled = astraModel("openai-responses", {
			compat: { supportsPersistentMode: false, supportsTemperature: false },
		});
		const omittedRemote = astraModel("openai-responses", {
			name: "Published Astra",
			compat: undefined,
		});
		const [preserved] = mergeRemoteCatalogModels([shippedDisabled], [omittedRemote]);
		expect(preserved.compat).toEqual({
			supportsPersistentMode: false,
			supportsTemperature: false,
		});

		const explicitRemote = astraModel("openai-responses", {
			compat: { supportsPersistentMode: true, supportsTemperature: "effort-none" },
		});
		const [overridden] = mergeRemoteCatalogModels([shippedDisabled], [explicitRemote]);
		expect(overridden.compat).toEqual({
			supportsPersistentMode: true,
			supportsTemperature: "effort-none",
		});

		const shippedCloudflareDisabled = astraModel("openai-responses", {
			provider: "cloudflare-ai-gateway",
			baseUrl: CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
			compat: { supportsPersistentMode: false, supportsTemperature: false },
		});
		const omittedCloudflareRemote = astraModel("openai-responses", {
			provider: "cloudflare-ai-gateway",
			baseUrl: CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
			compat: undefined,
		});
		const [preservedCloudflare] = mergeRemoteCatalogModels([shippedCloudflareDisabled], [omittedCloudflareRemote]);
		expect(preservedCloudflare.compat).toMatchObject({
			supportsPersistentMode: false,
			supportsTemperature: false,
		});
	});

	it("preserves a lower shipped maxRequestBytes over generic OpenAI 512 MiB default while letting explicit remote caps win", () => {
		const lowerShippedCap = 50 * 1024 * 1024;
		const explicitRemoteCap = 128 * 1024 * 1024;
		const shipped = astraModel("openai-responses", {
			input: ["text", "image"],
			inputLimits: { maxRequestBytes: lowerShippedCap },
		});

		const omittedRemote = astraModel("openai-responses", {
			input: ["text", "image"],
			inputLimits: undefined,
		});
		const [preservedShipped] = mergeRemoteCatalogModels([shipped], [omittedRemote]);
		expect(preservedShipped.inputLimits?.maxRequestBytes).toBe(lowerShippedCap);

		const explicitRemote = astraModel("openai-responses", {
			input: ["text", "image"],
			inputLimits: { maxRequestBytes: explicitRemoteCap },
		});
		const [remoteWins] = mergeRemoteCatalogModels([shipped], [explicitRemote]);
		expect(remoteWins.inputLimits?.maxRequestBytes).toBe(explicitRemoteCap);

		const brandNewRemote = astraModel("openai-responses", {
			id: "gpt-6.3-brand-new",
			input: ["text", "image"],
			inputLimits: undefined,
		});
		const [inferredDefault] = mergeRemoteCatalogModels([], [brandNewRemote]);
		expect(inferredDefault.inputLimits?.maxRequestBytes).toBe(512 * 1024 * 1024);
	});

	it("preserves untouched normalized Cloudflare baseline objects when a remote model is overlaid", () => {
		const baseline = getBuiltinModels("cloudflare-ai-gateway");
		const astra = baseline.find((model) => model.id === "gpt-6.3-astra");
		expect(astra).toBeDefined();
		const rawGpt41: Model<"openai-responses"> = {
			id: "gpt-4.1",
			name: "Published GPT-4.1",
			api: "openai-responses",
			provider: "cloudflare-ai-gateway",
			baseUrl: CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 32_768,
			inputLimits: { maxRequestBytes: 512 * 1024 * 1024, images: { maxPerRequest: 1500 } },
		};
		const merged = mergeRemoteCatalogModels(baseline, [rawGpt41]);
		for (const model of baseline) {
			if (model.id === "gpt-4.1") {
				continue;
			}
			expect(merged.find((entry) => entry.id === model.id)).toBe(model);
		}
		const overlaid = merged.find((model) => model.id === "gpt-4.1");
		expect(overlaid).not.toBe(rawGpt41);
		expect(overlaid).not.toBe(baseline.find((model) => model.id === "gpt-4.1"));
		expect(overlaid).toMatchObject({
			name: "Published GPT-4.1",
			input: ["text", "image", "document"],
			inputLimits: {
				maxRequestBytes: CLOUDFLARE_AI_GATEWAY_MAX_REQUEST_BYTES,
				images: { maxPerRequest: 1500 },
			},
		});

		const plain = mergeRemoteCatalogModels(baseline, []);
		for (const model of baseline) {
			expect(plain.find((entry) => entry.id === model.id)).toBe(model);
		}
	});
});
