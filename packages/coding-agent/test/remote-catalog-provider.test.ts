import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AnyModel,
	type CreateProviderOptions,
	createModels,
	createProvider,
	type ImageModel,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Model,
	type ModelsPublication,
	type Provider,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { stream as responsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { builtinProviders, googleAiUltraProvider } from "@earendil-works/pi-ai/providers/all";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.ts";
import { ModelConfig } from "../src/core/model-config.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { composeModelProvider } from "../src/core/provider-composer.ts";
import {
	type PersonalizeCatalog,
	REMOTE_CATALOG_MODEL_TYPES,
	withPersonalizedCatalog,
	withRemoteCatalog,
} from "../src/core/remote-catalog-provider.ts";

const neverAbortedSignal = new AbortController().signal;

function model(id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function builtinProvider(models: CreateProviderOptions["models"] = [model("static")]): Provider {
	return createProvider({
		id: "test-provider",
		auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
		models,
		api: {
			stream: () => {
				throw new Error("not used");
			},
			streamSimple: () => {
				throw new Error("not used");
			},
		},
	});
}

function testProvider(localGeneratedAt?: number) {
	return withRemoteCatalog(builtinProvider(), "https://pi.dev", localGeneratedAt);
}

async function refreshProvider(
	provider: Provider,
	store: InMemoryModelsStore,
	overrides: Partial<Pick<RefreshModelsContext, "allowNetwork" | "force" | "signal">> = {},
): Promise<void> {
	const publish = async (publication: ModelsPublication): Promise<boolean> => {
		if (publication.persist === null) await store.delete(provider.id);
		else if (publication.persist !== undefined) await store.write(provider.id, publication.persist);
		publication.update?.();
		return true;
	};
	await provider.refreshModels?.({
		credential: { type: "api_key" },
		stored: await store.read(provider.id),
		publish,
		allowNetwork: overrides.allowNetwork ?? true,
		force: overrides.force,
		signal: overrides.signal ?? neverAbortedSignal,
	});
}

afterEach(() => vi.restoreAllMocks());

describe("remote catalog provider", () => {
	it.each(["remote", "personalized"])("keeps built-in API discovery lazy through %s cache restore", async (kind) => {
		const load = vi.fn(() => [model("static")]);
		const base = builtinProvider(load);
		const provider =
			kind === "remote" ? withRemoteCatalog(base) : withPersonalizedCatalog(base, async (catalog) => catalog);
		const modelsStore = new InMemoryModelsStore();
		await modelsStore.write(base.id, {
			models: [{ ...model("static"), api: "openai-responses" }],
			checkedAt: Date.now(),
		});
		const models = createModels({ modelsStore });
		models.setProvider(provider);
		expect((await models.refresh({ allowNetwork: false })).errors.size).toBe(0);
		expect(load).not.toHaveBeenCalled();

		const cached = models.getModel(base.id, "static");
		expect(cached?.api).toBe("openai-responses");
		expect(models.getModel(base.id, "static")).toBe(cached);
		expect(provider.chatApis).toEqual(["openai-completions"]);
		expect(load).toHaveBeenCalledOnce();
	});

	it("keeps built-in audio, video and document inputs on matching fetched and restored routes", async () => {
		const providers = [...builtinProviders(), googleAiUltraProvider({ clientId: "test", clientSecret: "test" })];
		const fetch = vi.spyOn(globalThis, "fetch");
		for (const [id, modelId] of [
			["openai", "gpt-6.3-astra"],
			["openai-codex", "gpt-6.3-astra"],
			["azure", "gpt-6.3-astra"],
			["cloudflare-ai-gateway", "gpt-6.3-astra"],
			["cloudflare-ai-gateway", "claude-opus-5-5"],
			["google", "gemini-4-neon"],
			["google", "gemini-helium"],
			["google-vertex", "gemini-4-neon"],
			["google-ai-ultra", "gemini-4-neon"],
			["anthropic", "claude-sonnet-5-5"],
			["amazon-bedrock", "us.anthropic.claude-opus-5-5"],
		]) {
			const source = providers.find((provider) => provider.id === id)!;
			const original = source.getModels().find((model) => model.id === modelId)!;
			const remote = { ...original, name: "Published", input: ["text", "image"], inputLimits: undefined };
			fetch.mockResolvedValueOnce(Response.json([remote]));
			const store = new InMemoryModelsStore();
			const provider = withRemoteCatalog(source);
			await refreshProvider(provider, store);
			const restored = withRemoteCatalog(source);
			await refreshProvider(restored, store, { allowNetwork: false });
			for (const candidate of [provider, restored]) {
				const model = candidate.getModels().find((entry) => entry.id === modelId);
				expect(model, id).toMatchObject({ name: "Published", input: original.input });
				if (original.input.includes("video") || original.input.includes("document")) {
					expect(model?.inputLimits?.maxRequestBytes, id).toBe(original.inputLimits?.maxRequestBytes);
				}
			}
		}
	});

	it("does not transfer audio, video or documents to a changed endpoint or API", async () => {
		const source = openaiProvider();
		const original = source.getModels().find((model) => model.id === "gpt-6.3-astra")!;
		const provider = withRemoteCatalog(source);
		const store = new InMemoryModelsStore();
		const fetch = vi.spyOn(globalThis, "fetch");
		for (const route of [{ api: "openai-completions" }, { baseUrl: "https://proxy.test" }]) {
			fetch.mockResolvedValueOnce(Response.json([{ ...original, ...route, input: ["text"] }]));
			await refreshProvider(provider, store, { force: true });
			expect(provider.getModels().find((model) => model.id === original.id)?.input).toEqual(["text"]);
		}
	});

	it("drops malformed catalog rows while preserving valid siblings on fetch and cache restore", async () => {
		const source = openaiProvider();
		const baseline = source.getModels();
		const original = baseline.find((model) => model.id === "gpt-6.3-astra")!;
		const { input: _input, ...missingInput } = { ...original, id: "gpt-missing-input", name: "Missing Input" };
		const badImage = {
			type: "image",
			id: "bad-image",
			name: "Bad Image",
			api: "openai-images",
			provider: "openai",
			baseUrl: original.baseUrl,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const valid = { ...original, name: "Published Astra" };
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify([missingInput, badImage, null, valid]), {
				headers: {
					"content-type": "application/json",
					"last-modified": new Date("2100-01-01").toUTCString(),
					etag: '"malformed"',
				},
			}),
		);
		const store = new InMemoryModelsStore();
		const provider = withRemoteCatalog(source);
		await refreshProvider(provider, store);
		expect(provider.getModels()).toHaveLength(baseline.length);
		expect(provider.getModels().find((model) => model.id === original.id)?.name).toBe("Published Astra");
		expect(provider.getAllModels?.().some((model) => model.id === "bad-image")).toBe(false);
		expect((await store.read(source.id))?.models.map((model) => model.id)).toEqual([original.id]);

		// An older cache entry with the same malformed rows restores its valid siblings without hiding the baseline.
		await store.write(source.id, {
			models: [null, missingInput, badImage, valid] as unknown as AnyModel[],
			lastModified: Date.parse("2100-01-01"),
			checkedAt: Date.now(),
			etag: '"malformed-cache"',
		});
		const restored = withRemoteCatalog(openaiProvider());
		await refreshProvider(restored, store, { allowNetwork: false });
		expect(restored.getModels()).toHaveLength(baseline.length);
		expect(restored.getModels().find((model) => model.id === original.id)?.name).toBe("Published Astra");
		expect(restored.getAllModels?.().some((model) => model.id === "bad-image")).toBe(false);
	});

	it("rejects a nonempty catalog with no usable rows while keeping the last good overlay, and accepts an empty catalog", async () => {
		const { input: _input, ...missingInput } = { ...model("dynamic"), name: "Good" };
		const responses = [
			new Response(JSON.stringify([{ ...model("dynamic"), name: "Good" }]), {
				headers: {
					"content-type": "application/json",
					"last-modified": new Date("2100-01-01").toUTCString(),
					etag: '"good"',
				},
			}),
			new Response(JSON.stringify([missingInput, null, "not a model"]), {
				headers: {
					"content-type": "application/json",
					"last-modified": new Date("2101-01-01").toUTCString(),
					etag: '"bad"',
				},
			}),
			new Response(JSON.stringify([]), {
				headers: {
					"content-type": "application/json",
					"last-modified": new Date("2102-01-01").toUTCString(),
					etag: '"empty"',
				},
			}),
		];
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		expect(await store.read(provider.id)).toMatchObject({
			etag: '"good"',
			models: [{ id: "dynamic", name: "Good" }],
		});

		await expect(refreshProvider(provider, store, { force: true })).rejects.toThrow(/no usable models/);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		expect(await store.read(provider.id)).toMatchObject({
			etag: '"good"',
			models: [{ id: "dynamic", name: "Good" }],
		});

		await refreshProvider(provider, store, { force: true });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);
		expect(await store.read(provider.id)).toMatchObject({ etag: '"empty"', models: [] });
	});

	it("backfills omitted supportsPersistentMode and supportsTemperature on fetched and restored overlays without overriding explicit compat", async () => {
		const providers = builtinProviders();
		const fetch = vi.spyOn(globalThis, "fetch");
		for (const [id, expectedTemperature] of [
			["openai", "effort-none"],
			["openai-codex", undefined],
			["azure", "effort-none"],
			["cloudflare-ai-gateway", "effort-none"],
		] as const) {
			const source = providers.find((provider) => provider.id === id)!;
			const original = source.getModels().find((entry) => entry.id === "gpt-6.3-astra")!;
			const omitted = { ...original, name: "Published Astra", compat: undefined };
			fetch.mockResolvedValueOnce(Response.json([omitted]));
			const store = new InMemoryModelsStore();
			const provider = withRemoteCatalog(source);
			await refreshProvider(provider, store);
			const restored = withRemoteCatalog(source);
			await refreshProvider(restored, store, { allowNetwork: false });
			for (const candidate of [provider, restored]) {
				const resolved = candidate.getModels().find((entry) => entry.id === "gpt-6.3-astra");
				expect(resolved?.name, id).toBe("Published Astra");
				expect(resolved?.compat, id).toMatchObject({
					supportsPersistentMode: true,
					...(expectedTemperature !== undefined ? { supportsTemperature: expectedTemperature } : {}),
				});
				if (expectedTemperature === undefined) {
					expect(resolved?.compat, id).not.toHaveProperty("supportsTemperature");
				}
			}
		}

		const source = openaiProvider();
		const original = source.getModels().find((entry) => entry.id === "gpt-6.3-astra")!;
		fetch.mockResolvedValueOnce(
			Response.json([
				{
					...original,
					name: "Published Explicit Astra",
					compat: { supportsPersistentMode: false, supportsTemperature: false },
				},
			]),
		);
		const store = new InMemoryModelsStore();
		const provider = withRemoteCatalog(source);
		await refreshProvider(provider, store);
		const resolved = provider.getModels().find((entry) => entry.id === "gpt-6.3-astra");
		expect(resolved?.name).toBe("Published Explicit Astra");
		expect(resolved?.compat).toEqual({ supportsPersistentMode: false, supportsTemperature: false });
	});

	// The last column is the five-minute cache-write rate: https://platform.kimi.ai/docs/pricing/chat.
	it.each([
		["kimi-coding", "k3", "https://api.kimi.com/coding/v1", 3],
		["kimi-coding", "k3-256k", "https://api.kimi.com/coding/v1", 3],
		["kimi-coding", "k3.1-pro", "https://api.kimi.com/coding/v1", 2],
		["kimi-coding", "k3.1-pro-highspeed", "https://api.kimi.com/coding/v1", 4],
		["moonshotai", "kimi-k3", "https://api.moonshot.ai/v1", 3],
		["moonshotai", "kimi-k3.1-pro", "https://api.moonshot.ai/v1", 2],
		["moonshotai", "kimi-k3.1-pro-highspeed", "https://api.moonshot.ai/v1", 4],
		["moonshotai-cn", "kimi-k3", "https://api.moonshot.cn/v1", 3],
	])(
		"preserves the Kimi K3 five-minute cacheWrite rate on fetched and restored %s/%s OpenAI catalogs",
		async (providerId, id, baseUrl, rate) => {
			const baseline: Model<"openai-completions"> = {
				...model(id),
				provider: providerId,
				baseUrl,
				// Kimi bills five-minute cache writes at the input rate.
				cost: { input: rate, output: 15, cacheRead: 0.3, cacheWrite: rate },
			};
			const remote = [{ ...baseline, name: `Published ${id}`, cost: { ...baseline.cost, cacheWrite: 0 } }];
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify(remote), { headers: { "last-modified": "Thu, 15 Oct 2026 00:00:00 GMT" } }),
			);
			const makeProvider = () =>
				withRemoteCatalog(
					createProvider({
						id: providerId,
						auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: {} }) } },
						models: [baseline],
						api: {
							stream: () => {
								throw new Error("unused");
							},
							streamSimple: () => {
								throw new Error("unused");
							},
						},
					}),
					"https://pi.dev",
					0,
				);
			const store = new InMemoryModelsStore();
			const provider = makeProvider();
			await refreshProvider(provider, store);
			expect(provider.getModels()[0]?.cost.cacheWrite).toBe(rate);
			const restored = makeProvider();
			await refreshProvider(restored, store, { allowNetwork: false });
			expect(restored.getModels()[0]?.cost.cacheWrite).toBe(rate);
		},
	);

	it("strips >272K long-context cost tiers from fetched and restored openai-codex overlays", async () => {
		const baseline: Model<"openai-codex-responses"> = {
			...model("gpt-6.3-astra"),
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
		};
		const remote = [
			{
				...baseline,
				name: "Published GPT-6.3 Astra",
				cost: {
					...baseline.cost,
					tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
				},
			},
		];
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(remote), { headers: { "last-modified": "Thu, 15 Oct 2026 00:00:00 GMT" } }),
		);
		const makeProvider = () =>
			withRemoteCatalog(
				createProvider({
					id: "openai-codex",
					auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: {} }) } },
					models: [baseline],
					api: {
						stream: () => {
							throw new Error("unused");
						},
						streamSimple: () => {
							throw new Error("unused");
						},
					},
				}),
				"https://pi.dev",
				0,
			);
		const store = new InMemoryModelsStore();
		const provider = makeProvider();
		await refreshProvider(provider, store);
		const restored = makeProvider();
		await refreshProvider(restored, store, { allowNetwork: false });
		for (const candidate of [provider, restored]) {
			const codexModel = candidate.getModels()[0];
			expect(codexModel?.name).toBe("Published GPT-6.3 Astra");
			expect(codexModel?.cost).toEqual({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 });
			expect(codexModel?.cost.tiers).toBeUndefined();
			expect(candidate.getModels()[0]).toBe(codexModel);
		}
	});

	it("preserves inherited >272K tier provenance across base-only models.json overrides and clears it on explicit tier overrides", async () => {
		const events = [
			{ type: "response.created", response: { id: "resp_override" } },
			{
				type: "response.completed",
				response: {
					id: "resp_override",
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
		const sseBody = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
		const makeFetch = (): typeof globalThis.fetch => async () =>
			new Response(sseBody, { headers: { "content-type": "text/event-stream" } });

		const dir = mkdtempSync(join(tmpdir(), "pi-openai-override-"));
		try {
			// Seed the explicit tier override from a serialized built-in catalog tier (still carrying
			// `inheritedOpenAILongContext: true`) to prove models.json strips inherited provenance on replacement.
			const catalogGpt62 = openaiProvider()
				.getModels()
				.find((candidate) => candidate.id === "gpt-6.2-astra");
			const copiedCatalogTier = JSON.parse(JSON.stringify(catalogGpt62?.cost.tiers?.[0])) as Record<string, unknown>;
			expect(copiedCatalogTier.inheritedOpenAILongContext).toBe(true);
			copiedCatalogTier.input = 18;
			// Also test an explicit 272K tier whose input rate equals 2x the overridden base rate (14 = 2 * 7).
			const copiedFormulaMatchingTier = JSON.parse(JSON.stringify(catalogGpt62?.cost.tiers?.[0])) as Record<
				string,
				unknown
			>;
			copiedFormulaMatchingTier.input = 14;

			const modelsPath = join(dir, "models.json");
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						openai: {
							modelOverrides: {
								"gpt-6.3-astra": { cost: { input: 7 } },
								"gpt-6.2-astra": {
									cost: {
										input: 7,
										tiers: [copiedCatalogTier],
									},
								},
								"gpt-6-astra": {
									cost: {
										input: 7,
										output: 40,
										cacheRead: 0.4,
										cacheWrite: 10,
										tiers: [copiedFormulaMatchingTier],
									},
								},
							},
						},
					},
				}),
			);
			const modelConfig = await ModelConfig.load(modelsPath);
			expect(modelConfig.getError()).toBeUndefined();

			// Seed an unmarked cached remote OpenAI overlay entry for gpt-6.3-astra (mirroring raw pi.dev JSON)
			// so this test proves withRemoteCatalog tags remote overlays on both restored and fetched publish paths.
			const builtinGpt63 = openaiProvider()
				.getModels()
				.find((candidate): candidate is Model<"openai-responses"> => candidate.id === "gpt-6.3-astra");
			expect(builtinGpt63).toBeDefined();
			const unmarkedOverlayGpt63: Model<"openai-responses"> = {
				...builtinGpt63!,
				name: "Published GPT-6.3 Astra",
				cost: {
					input: 8,
					output: 40,
					cacheRead: 0.4,
					cacheWrite: 10,
					tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
				},
			};
			const store = new InMemoryModelsStore();
			await store.write("openai", {
				models: [unmarkedOverlayGpt63],
				checkedAt: Date.now(),
				lastModified: Date.parse("Thu, 15 Oct 2026 00:00:00 GMT"),
			});
			const remoteProvider = withRemoteCatalog(openaiProvider(), "https://pi.dev", 0);
			await refreshProvider(remoteProvider, store, { allowNetwork: false });

			const composed = composeModelProvider("openai", remoteProvider, modelConfig, undefined);
			const baseOverrideModel = composed
				.getModels()
				.find((candidate): candidate is Model<"openai-responses"> => candidate.id === "gpt-6.3-astra");
			const explicitTierModel = composed
				.getModels()
				.find((candidate): candidate is Model<"openai-responses"> => candidate.id === "gpt-6.2-astra");
			const formulaMatchingTierModel = composed
				.getModels()
				.find((candidate): candidate is Model<"openai-responses"> => candidate.id === "gpt-6-astra");
			expect(baseOverrideModel?.name).toBe("Published GPT-6.3 Astra");
			expect(baseOverrideModel?.cost.tiers?.[0]?.inheritedOpenAILongContext).toBe(true);
			expect(explicitTierModel).toBeDefined();
			expect(formulaMatchingTierModel).toBeDefined();
			expect(explicitTierModel?.cost.tiers?.[0]?.inheritedOpenAILongContext).toBeUndefined();
			expect(formulaMatchingTierModel?.cost.tiers?.[0]?.inheritedOpenAILongContext).toBeUndefined();

			// Base-only override on restored remote overlay + Sign in with ChatGPT omits the inherited >272K tier
			// and uses input=7: 30k * 7 + 10k * 40 + 300k * 0.4 + 20k * 10 = $0.93.
			const signInBaseResult = await responsesStream(baseOverrideModel!, normalizeContext({ messages: [] }), {
				apiKey: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig",
				fetch: makeFetch(),
				transport: "sse",
			}).result();
			expect(signInBaseResult.usage.cost.input).toBeCloseTo(0.21, 10);
			expect(signInBaseResult.usage.cost.total).toBeCloseTo(0.93, 10);

			// Same base-only override on an API key keeps the inherited >272K tier ($1.72).
			const apiKeyBaseResult = await responsesStream(baseOverrideModel!, normalizeContext({ messages: [] }), {
				apiKey: "sk-proj-test",
				fetch: makeFetch(),
				transport: "sse",
			}).result();
			expect(apiKeyBaseResult.usage.cost.total).toBeCloseTo(1.72, 10);

			// Fetched unmarked overlay is also tagged once on publish.
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify([{ ...unmarkedOverlayGpt63, name: "Fetched GPT-6.3 Astra" }]), {
					headers: { "last-modified": "Fri, 16 Oct 2026 00:00:00 GMT" },
				}),
			);
			await refreshProvider(remoteProvider, store, { force: true });
			const fetchedBaseOverrideModel = composed
				.getModels()
				.find((candidate): candidate is Model<"openai-responses"> => candidate.id === "gpt-6.3-astra");
			expect(fetchedBaseOverrideModel?.name).toBe("Fetched GPT-6.3 Astra");
			expect(fetchedBaseOverrideModel?.cost.tiers?.[0]?.inheritedOpenAILongContext).toBe(true);
			const fetchedSignInResult = await responsesStream(
				fetchedBaseOverrideModel!,
				normalizeContext({ messages: [] }),
				{
					apiKey: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig",
					fetch: makeFetch(),
					transport: "sse",
				},
			).result();
			expect(fetchedSignInResult.usage.cost.total).toBeCloseTo(0.93, 10);

			// Explicit cost.tiers override copied from a serialized catalog tier is honored on Sign in with ChatGPT:
			// 30k * 18 + 10k * 60 + 300k * 0.8 + 20k * 20 = $1.78.
			const signInExplicitTierResult = await responsesStream(
				explicitTierModel!,
				normalizeContext({ messages: [] }),
				{
					apiKey: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig",
					fetch: makeFetch(),
					transport: "sse",
				},
			).result();
			expect(signInExplicitTierResult.usage.cost.total).toBeCloseTo(1.78, 10);

			// Explicit cost.tiers override whose rates equal 2x/1.5x of overridden base rates (input=14 = 2*7) is also honored:
			// 30k * 14 + 10k * 60 + 300k * 0.8 + 20k * 20 = $1.66.
			const signInFormulaTierResult = await responsesStream(
				formulaMatchingTierModel!,
				normalizeContext({ messages: [] }),
				{
					apiKey: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sig",
					fetch: makeFetch(),
					transport: "sse",
				},
			).result();
			expect(signInFormulaTierResult.usage.cost.total).toBeCloseTo(1.66, 10);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("normalizes Google limits and selects Interactions for Gemini 4+ on fetched and restored overlays", async () => {
		const baseline: Model<"google-generative-ai"> = {
			...model("gemini-4-carbon"),
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			compat: undefined,
			maxTokens: 65536,
			inputLimits: { maxRequestBytes: 100 * 1024 * 1024 },
		};
		const remote = [
			{
				...baseline,
				name: "Published Gemini 4 Carbon",
				maxTokens: 32768,
				inputLimits: { maxRequestBytes: 20 * 1024 * 1024 },
				promptCache: undefined,
			},
			{ ...baseline, id: "gemini-4-neon", name: "Published Gemini 4 Neon" },
			{ ...baseline, id: "gemini-3.8-flash", name: "Published Gemini 3.8 Flash", promptCache: undefined },
		];
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(remote), { headers: { "last-modified": "Thu, 15 Oct 2026 00:00:00 GMT" } }),
		);
		const makeProvider = () => withRemoteCatalog(googleProvider(), "https://pi.dev", 0);
		const store = new InMemoryModelsStore();
		const provider = makeProvider();
		await refreshProvider(provider, store);
		const restored = makeProvider();
		await refreshProvider(restored, store, { allowNetwork: false });
		for (const candidate of [provider, restored]) {
			const models = candidate.getModels();
			const carbon = models.find((model) => model.id === "gemini-4-carbon");
			expect(carbon).toMatchObject({
				name: "Published Gemini 4 Carbon",
				api: "google-interactions",
				maxTokens: 65536,
				inputLimits: { maxRequestBytes: 100 * 1024 * 1024 },
				compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
			});
			expect(carbon?.promptCache).toBeUndefined();
			const neon = models.find((model) => model.id === "gemini-4-neon");
			expect(neon).toMatchObject({
				name: "Published Gemini 4 Neon",
				api: "google-interactions",
				compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
			});
			expect(neon?.promptCache).toBeUndefined();
			expect(models.find((model) => model.id === "gemini-3.8-flash")).toMatchObject({
				name: "Published Gemini 3.8 Flash",
				api: "google-generative-ai",
			});
		}
	});

	it("parses keyed catalogs, sends version headers, observes the refresh TTL, and supports forced refreshes", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);
		await refreshProvider(provider, store);
		await refreshProvider(provider, store, { force: true });

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(fetchSpy.mock.calls[0]?.[1]?.headers).toMatchObject({
			"User-Agent": expect.stringContaining(`pi/${VERSION}`),
		});
		const requested = new URL(String(fetchSpy.mock.calls[0]?.[0]));
		expect(requested.pathname).toBe("/api/models/providers/test-provider");
		expect(requested.searchParams.get("types")).toBe(REMOTE_CATALOG_MODEL_TYPES.join(","));
	});

	it("overlays image and classifier models and drops unknown model types", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						chat: { ...model("chat"), type: "chat" },
						flux: {
							type: "image",
							id: "flux",
							name: "FLUX",
							api: "openrouter-chat-images",
							provider: "test-provider",
							baseUrl: "https://example.test/v1",
							input: ["text"],
							output: ["image"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
						jev: {
							type: "classifier",
							id: "jev",
							name: "Jev",
							api: "typesafe-system-one",
							provider: "test-provider",
							baseUrl: "https://example.test/v1",
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 64000,
						},
						clip: { ...model("clip"), type: "video" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);

		const models = createModels({ modelsStore: store });
		models.setProvider(provider);
		expect(models.getAllModels("test-provider").map((entry) => entry.id)).toEqual(["static", "chat", "flux", "jev"]);
		expect(models.getModelOfType("image", "test-provider", "flux")?.type).toBe("image");
		expect(models.getModelOfType("classifier", "test-provider", "jev")?.type).toBe("classifier");
		expect(models.getModel("test-provider", "flux")).toBeUndefined();
		const stored = await store.read(provider.id);
		expect(stored?.models.map((entry) => entry.id)).toEqual(["chat", "flux", "jev"]);
	});

	it("prefers the newer of the generated and remote catalogs", async () => {
		const localGeneratedAt = Date.parse("2026-07-23T10:00:00.000Z");
		const newerHeader = new Date(localGeneratedAt + 60_000).toUTCString();
		const responses = [
			new Response(JSON.stringify({ old: model("old") }), {
				headers: { "last-modified": new Date(localGeneratedAt - 60_000).toUTCString() },
			}),
			new Response(JSON.stringify({ newer: model("newer") }), {
				headers: { "last-modified": newerHeader },
			}),
		];
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider(localGeneratedAt);
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);

		await refreshProvider(provider, store, { force: true });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);
		expect(await store.read(provider.id)).toMatchObject({ lastModified: Date.parse(newerHeader) });
	});

	it("revalidates a stored catalog with its etag and keeps the overlay on 304", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response(null, { status: 304, headers: { etag: '"catalog-1"' } }),
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		expect(fetchSpy.mock.calls[0]?.[1]?.headers).not.toHaveProperty("if-none-match");
		expect(await store.read(provider.id)).toMatchObject({ etag: '"catalog-1"' });

		const checkedAt = (await store.read(provider.id))?.checkedAt;
		await refreshProvider(provider, store, { force: true });

		expect(fetchSpy.mock.calls[1]?.[1]?.headers).toMatchObject({ "if-none-match": '"catalog-1"' });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
		const stored = await store.read(provider.id);
		expect(stored?.models.map((entry) => entry.id)).toEqual(["dynamic"]);
		expect(stored?.etag).toBe('"catalog-1"');
		expect(stored?.checkedAt).toBeGreaterThanOrEqual(checkedAt ?? 0);
	});

	it("drops a stale etag when the overlay becomes unavailable", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response("not implemented", { status: 501 }),
		];
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		await refreshProvider(provider, store, { force: true });

		expect((await store.read(provider.id))?.etag).toBeUndefined();
	});

	it("keeps the etag and overlay after a transient failure", async () => {
		const responses = [
			new Response(JSON.stringify({ dynamic: model("dynamic") }), {
				headers: { "content-type": "application/json", etag: '"catalog-1"' },
			}),
			new Response("rate limited", { status: 429 }),
			new Response("rate limited", { status: 429 }),
			new Response("rate limited", { status: 429 }),
			new Response(null, { status: 304, headers: { etag: '"catalog-1"' } }),
		];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => responses.shift() as Response);
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await refreshProvider(provider, store);
		await expect(refreshProvider(provider, store, { force: true })).rejects.toThrow(/429/);

		const stored = await store.read(provider.id);
		expect(stored?.etag).toBe('"catalog-1"');
		expect(stored?.models.map((entry) => entry.id)).toEqual(["dynamic"]);

		await refreshProvider(provider, store, { force: true });
		expect(fetchSpy.mock.calls[4]?.[1]?.headers).toMatchObject({ "if-none-match": '"catalog-1"' });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
	});

	it("keeps a discovered model available when the next scoped catalog request times out", async () => {
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
		});
		await runtime.setRuntimeApiKey("openai", "test-key");
		const discovered = { ...model("remote-only"), provider: "openai" };
		const options = { providers: [discovered.provider], allowNetwork: true, force: true };
		const controller = new AbortController();
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(JSON.stringify([discovered]), {
					headers: { "last-modified": new Date("2100-01-01").toUTCString() },
				}),
			)
			.mockImplementation(async () => {
				controller.abort(new DOMException("Catalog timeout", "TimeoutError"));
				throw controller.signal.reason;
			});

		expect(runtime.getModel(discovered.provider, discovered.id)).toBeUndefined();
		expect((await runtime.refresh(options)).errors.size).toBe(0);
		expect(runtime.getAvailableSnapshot()).toContainEqual(discovered);

		const result = await runtime.refresh({ ...options, signal: controller.signal });
		expect(result.aborted).toBe(true);
		expect(runtime.getModel(discovered.provider, discovered.id)).toEqual(discovered);
		expect(runtime.getAvailableSnapshot()).toContainEqual(discovered);
	});

	it("lets a newer catalog request bypass a stalled older request without stale publication", async () => {
		let calls = 0;
		let markFirstStarted: (() => void) | undefined;
		let finishFirst: ((response: Response) => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			markFirstStarted = resolve;
		});
		const firstResponse = new Promise<Response>((resolve) => {
			finishFirst = resolve;
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			calls++;
			if (calls === 1) {
				markFirstStarted?.();
				return firstResponse;
			}
			return new Response(JSON.stringify({ newer: model("newer") }), {
				headers: { "content-type": "application/json" },
			});
		});
		const provider = testProvider();
		const store = new InMemoryModelsStore();
		const models = createModels({ modelsStore: store });
		models.setProvider(provider);

		const first = models.refresh({ providers: [provider.id], force: true });
		await firstStarted;
		const second = models.refresh({ providers: [provider.id], force: true });
		await second;
		await first;
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);

		finishFirst?.(
			new Response(JSON.stringify({ older: model("older") }), {
				headers: { "content-type": "application/json" },
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "newer"]);
		expect((await store.read(provider.id))?.models.map((entry) => entry.id)).toEqual(["newer"]);
	});

	it("fetches the pi.dev catalog without refreshing a stale OAuth login", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ dynamic: model("dynamic") }), {
					headers: { "content-type": "application/json" },
				}),
		);
		const oauthRefresh = vi.fn(async (): Promise<never> => {
			throw new Error("invalid_grant");
		});
		const provider = withRemoteCatalog({
			...builtinProvider(),
			auth: {
				oauth: {
					name: "Test OAuth",
					login: async () => {
						throw new Error("not used");
					},
					refresh: oauthRefresh,
					toAuth: async (credential) => ({ apiKey: credential.access }),
				},
			},
		});
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(provider.id, async () => ({
			type: "oauth",
			access: "expired",
			refresh: "revoked",
			expires: 0,
		}));
		const models = createModels({ credentials, modelsStore: new InMemoryModelsStore() });
		models.setProvider(provider);

		expect((await models.refresh({ force: true })).errors.size).toBe(0);
		expect(oauthRefresh).not.toHaveBeenCalled();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static", "dynamic"]);
	});

	it("upgrades fetched pi.dev Z.AI GLM-5.4 completions overlays onto OpenAI Responses with fork compat", async () => {
		const remote = [
			{
				...model("glm-5.4"),
				provider: "zai",
				api: "openai-completions",
				baseUrl: "https://api.z.ai/api/coding/paas/v4",
				reasoning: true,
				input: ["text", "image"],
				compat: {
					supportsStore: false,
					supportsReasoningEffort: true,
					maxTokensField: "max_tokens",
					thinkingFormat: "zai",
					supportsStrictMode: true,
					zaiToolStream: true,
				},
			},
		];
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(remote), { headers: { "last-modified": "Mon, 23 Nov 2026 00:00:00 GMT" } }),
		);
		const provider = withRemoteCatalog(
			createProvider({
				id: "zai",
				auth: { apiKey: { name: "Z.AI", resolve: async () => ({ auth: {} }) } },
				models: [],
				api: {
					"openai-completions": {
						stream: () => {
							throw new Error("unused");
						},
						streamSimple: () => {
							throw new Error("unused");
						},
					},
					"openai-responses": {
						stream: () => {
							throw new Error("unused");
						},
						streamSimple: () => {
							throw new Error("unused");
						},
					},
				},
			}),
			"https://pi.dev",
		);
		const store = new InMemoryModelsStore();
		await refreshProvider(provider, store);
		const resolved = provider.getModels().find((entry) => entry.id === "glm-5.4");
		expect(resolved).toMatchObject({
			id: "glm-5.4",
			provider: "zai",
			api: "openai-responses",
			baseUrl: "https://api.z.ai/api/v1",
			compat: {
				supportsDeveloperRole: true,
				supportsMidConvoSystemMessages: true,
				supportsStrictMode: true,
				supportsOpenAIGrammarTools: true,
				supportsLongCacheRetention: false,
			},
		});
		expect(resolved?.compat).not.toHaveProperty("thinkingFormat");
	});

	it("treats unimplemented pi.dev catalog routes as an unavailable overlay", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not implemented", { status: 501 }));
		const provider = testProvider();
		const store = new InMemoryModelsStore();

		await expect(refreshProvider(provider, store)).resolves.toBeUndefined();
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);
		expect(await store.read(provider.id)).toMatchObject({ models: [], checkedAt: expect.any(Number) });
	});
});

describe("personalized catalog provider", () => {
	const imageModel: ImageModel<"openrouter-chat-images"> = {
		type: "image",
		id: "image",
		name: "image",
		api: "openrouter-chat-images",
		provider: "test-provider",
		baseUrl: "https://example.test/v1",
		input: ["text"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	it("keeps the saved list and saves nothing when personalization fails", async () => {
		// Saving the catalog without personalization would replace the key's list with every model.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not found", { status: 404 }));
		const store = new InMemoryModelsStore();
		const saved = { models: [model("allowed")], checkedAt: 1 };
		await store.write("test-provider", saved);
		const personalize: PersonalizeCatalog = async () => {
			throw new Error("user models request failed");
		};
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);

		await expect(refreshProvider(provider, store)).rejects.toThrow("user models request failed");
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["allowed"]);
		expect(await store.read(provider.id)).toEqual(saved);
	});

	it("restores a saved list as is, and falls back to the built-in models only when it is empty", async () => {
		const personalize: PersonalizeCatalog = async () => {
			throw new Error("not used offline");
		};
		const store = new InMemoryModelsStore();
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);

		// pi versions before per-key lists stored the plain pi.dev catalog here, and saved an empty list
		// after a missing pi.dev catalog or a failed first request. Only such an entry can be empty.
		await store.write(provider.id, { models: [], checkedAt: 1 });
		await refreshProvider(provider, store, { allowNetwork: false });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["static"]);

		// A key that may use no chat models keeps its image models and shows no chat models.
		await store.write(provider.id, { models: [imageModel], checkedAt: 1 });
		await refreshProvider(provider, store, { allowNetwork: false });
		expect(provider.getModels()).toEqual([]);
		expect(provider.getAllModels?.().map((entry) => entry.id)).toEqual(["image"]);
	});

	it("keeps valid siblings when a saved list holds malformed rows", async () => {
		const personalize: PersonalizeCatalog = async () => {
			throw new Error("not used offline");
		};
		const store = new InMemoryModelsStore();
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);
		const { input: _input, ...malformed } = model("malformed");
		await store.write(provider.id, {
			models: [null, malformed, model("allowed")] as unknown as AnyModel[],
			checkedAt: 1,
		});
		await refreshProvider(provider, store, { allowNetwork: false });
		expect(provider.getAllModels?.().map((entry) => entry.id)).toEqual(["allowed"]);
	});

	it("restores image models saved by pi 1.7.0 with the chat completions image API", async () => {
		// pi 1.7.0 saved chat completions image models as openrouter-images, which now means POST /images.
		const personalize: PersonalizeCatalog = async () => {
			throw new Error("not used offline");
		};
		const store = new InMemoryModelsStore();
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);
		const oldImageModel = { ...imageModel, api: "openrouter-images" };

		await store.write(provider.id, { models: [model("allowed"), oldImageModel], checkedAt: 1 });
		await refreshProvider(provider, store, { allowNetwork: false });
		expect(provider.getAllModels?.()).toEqual([model("allowed"), imageModel]);
	});

	it("restores a list saved after the rename unchanged, keeping openrouter-images for POST /images", async () => {
		const personalize: PersonalizeCatalog = async () => {
			throw new Error("not used offline");
		};
		const store = new InMemoryModelsStore();
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);
		const imagesEndpointModel = { ...imageModel, id: "images-endpoint", api: "openrouter-images" };

		await store.write(provider.id, { models: [imageModel, imagesEndpointModel], checkedAt: 1 });
		await refreshProvider(provider, store, { allowNetwork: false });
		expect(provider.getAllModels?.()).toEqual([imageModel, imagesEndpointModel]);
	});

	it("migrates a pre-rename remote catalog so it does not overwrite chat image models with openrouter-images", async () => {
		const oldImageModel = { ...imageModel, api: "openrouter-images" };
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify([model("remote"), oldImageModel]), {
				status: 200,
				headers: { "last-modified": "Tue, 01 Dec 2026 12:00:00 GMT" },
			}),
		);
		const personalize: PersonalizeCatalog = async (catalog) => catalog;
		const store = new InMemoryModelsStore();
		const provider = withPersonalizedCatalog(builtinProvider(), personalize);

		await refreshProvider(provider, store, { allowNetwork: true });
		expect(provider.getAllModels?.()).toEqual([model("static"), model("remote"), imageModel]);
		expect((await store.read(provider.id))?.models).toEqual([model("static"), model("remote"), imageModel]);
	});

	it("memoizes merged model lists across repeated getModels() and getAllModels() calls", async () => {
		const base = builtinProvider();
		const wrapped = withRemoteCatalog(base, "https://pi.dev", 0);
		const store = new InMemoryModelsStore();
		await store.write(wrapped.id, { models: [model("remote")], lastModified: 10, checkedAt: 10 });

		const firstAll = wrapped.getAllModels?.();
		const secondAll = wrapped.getAllModels?.();
		const firstChat = wrapped.getModels();
		const secondChat = wrapped.getModels();
		expect(secondAll).toBe(firstAll);
		expect(secondChat).toBe(firstChat);

		await refreshProvider(wrapped, store, { allowNetwork: false });
		const updatedAll = wrapped.getAllModels?.();
		const updatedChat = wrapped.getModels();
		expect(updatedAll).not.toBe(firstAll);
		expect(updatedAll?.map((entry) => entry.id)).toContain("remote");
		expect(wrapped.getAllModels?.()).toBe(updatedAll);
		expect(wrapped.getModels()).toBe(updatedChat);
	});

	it("does not cache stale models when wrapping a custom provider that mutates its array in place", () => {
		const backing = [model("first")];
		const customProvider: Provider = {
			...builtinProvider(),
			getModels: () => backing,
			getAllModels: () => backing,
		};
		const remote = withRemoteCatalog(customProvider, "https://pi.dev", 0);
		const personalized = withPersonalizedCatalog(customProvider, async (catalog) => catalog, "https://pi.dev", 0);

		expect(remote.getModels().map((entry) => entry.id)).toEqual(["first"]);
		expect(remote.getAllModels?.().map((entry) => entry.id)).toEqual(["first"]);
		expect(personalized.getModels().map((entry) => entry.id)).toEqual(["first"]);

		backing.splice(0, backing.length, model("second"));

		expect(remote.getModels().map((entry) => entry.id)).toEqual(["second"]);
		expect(remote.getAllModels?.().map((entry) => entry.id)).toEqual(["second"]);
		expect(personalized.getModels().map((entry) => entry.id)).toEqual(["second"]);

		const models = createModels();
		models.setProvider(remote);
		expect(models.getModel(remote.id, "first")).toBeUndefined();
		expect(models.getModel(remote.id, "second")?.id).toBe("second");

		models.setProvider(personalized);
		expect(models.getModel(personalized.id, "first")).toBeUndefined();
		expect(models.getModel(personalized.id, "second")?.id).toBe("second");
	});
});
