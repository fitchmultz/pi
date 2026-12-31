import { normalizeContext } from "@earendil-works/pi-ai";
import { type Api, getApiProvider, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	createModelRegistryFixture,
	getModelsForProvider,
	type ModelRegistryFixture,
	makeModelDef,
	providerConfig,
	requireModel,
} from "./model-registry-test-utils.ts";

const openAiModel: Model<Api> = {
	id: "test-openai-model",
	name: "Test OpenAI Model",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

const emptyContext = normalizeContext({ messages: [] });

describe("ModelRegistry dynamic provider lifecycle", () => {
	let fixture: ModelRegistryFixture;

	beforeEach(() => {
		fixture = createModelRegistryFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	test("getProviderDisplayName resolves built-in, registered, OAuth, and fallback names", async () => {
		const registry = await fixture.createRegistry();

		expect(registry.getProviderDisplayName("openai")).toBe("OpenAI");
		expect(registry.getProviderDisplayName("github-copilot")).toBe("GitHub Copilot");
		expect(registry.getProviderDisplayName("zai")).toBe("Z.AI");
		expect(registry.getProviderDisplayName("unknown-provider")).toBe("unknown-provider");

		registry.registerProvider("named-provider", {
			...providerConfig(
				"https://provider.test/v1",
				[{ id: "demo-model", name: "Demo Model" }],
				"openai-completions",
			),
			name: "Named Provider",
		});
		expect(registry.getProviderDisplayName("named-provider")).toBe("Named Provider");

		registry.registerProvider("oauth-provider", {
			baseUrl: "https://provider.test/v1",
			api: "openai-completions",
			oauth: {
				name: "OAuth Provider",
				login: async () => ({ access: "access", refresh: "refresh", expires: Date.now() + 60_000 }),
				refreshToken: async (credentials) => credentials,
				getApiKey: (credentials) => credentials.access,
			},
			models: [makeModelDef({ id: "demo-model", name: "Demo Model" })],
		});
		expect(registry.getProviderDisplayName("oauth-provider")).toBe("OAuth Provider");
	});

	test("modelOverrides apply to dynamically registered provider models", async () => {
		fixture.writeRawModelsJson({
			"extension-provider": {
				modelOverrides: {
					"extension-model": {
						name: "Overridden Extension Model",
						thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, xhigh: "max" },
						headers: { "x-model-override": "enabled" },
					},
				},
			},
		});

		const registry = await fixture.createRegistry();
		registry.registerProvider(
			"extension-provider",
			providerConfig(
				"https://provider.test/v1",
				[{ id: "extension-model", name: "Extension Model", reasoning: true }],
				"openai-completions",
			),
		);

		const model = requireModel(registry, "extension-provider", "extension-model");
		expect(model.name).toBe("Overridden Extension Model");
		expect(model.thinkingLevelMap).toEqual({ off: null, minimal: null, low: null, medium: null, xhigh: "max" });
		expect(getSupportedThinkingLevels(model)).toEqual(["high", "xhigh"]);
		expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({
			ok: true,
			headers: { "x-model-override": "enabled" },
		});
	});

	test("stored API key env propagates to request auth and resolves headers", async () => {
		await fixture.authStorage.modify("cloudflare-ai-gateway", async () => ({
			type: "api_key",
			key: "$CLOUDFLARE_API_KEY",
			env: {
				CLOUDFLARE_API_KEY: "stored-cf-token",
				CLOUDFLARE_ACCOUNT_ID: "stored-account",
				CLOUDFLARE_GATEWAY_ID: "stored-gateway",
			},
		}));
		fixture.writeRawModelsJson({
			"cloudflare-ai-gateway": { headers: { "x-account": "$CLOUDFLARE_ACCOUNT_ID" } },
		});

		const registry = await fixture.createRegistry();
		const model = getModelsForProvider(registry, "cloudflare-ai-gateway").at(0);
		if (model === undefined) {
			throw new Error("Expected built-in cloudflare-ai-gateway model");
		}

		expect(await registry.getApiKeyAndHeaders(model)).toEqual({
			ok: true,
			apiKey: undefined,
			headers: {
				"cf-aig-authorization": "Bearer stored-cf-token",
				Authorization: null,
				"x-api-key": null,
				"x-account": "stored-account",
			},
			env: {
				CLOUDFLARE_ACCOUNT_ID: "stored-account",
				CLOUDFLARE_GATEWAY_ID: "stored-gateway",
			},
		});
	});

	test("registerProvider treats uppercase apiKey and headers as literals", async () => {
		for (const key of ["CUSTOM_NAME", "BEARER", "MODEL_TOKEN"]) {
			vi.stubEnv(key, `env-${key}`);
		}
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const registry = await fixture.createRegistry();
		registry.registerProvider("literal-provider", {
			...providerConfig(
				"https://provider.test/v1",
				[{ id: "demo-model", headers: { "x-model-token": "MODEL_TOKEN" } }],
				"openai-completions",
			),
			apiKey: "CUSTOM_NAME",
			headers: { Authorization: "BEARER" },
		});

		expect(await registry.getApiKeyForProvider("literal-provider")).toBe("CUSTOM_NAME");
		const model = requireModel(registry, "literal-provider", "demo-model");
		expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({
			ok: true,
			apiKey: "CUSTOM_NAME",
			headers: { Authorization: "BEARER", "x-model-token": "MODEL_TOKEN" },
		});
		expect(warnSpy).not.toHaveBeenCalled();
	});

	test("failed registerProvider does not persist invalid streamSimple or remove existing models", async () => {
		const registry = await fixture.createRegistry();

		expect(() =>
			registry.registerProvider("broken-provider", {
				streamSimple: () => {
					throw new Error("should not run");
				},
			}),
		).toThrow('Provider broken-provider: "api" is required when registering streamSimple.');

		registry.registerProvider(
			"demo-provider",
			providerConfig("https://provider.test/v1", [{ id: "demo-model", name: "Demo Model" }], "openai-completions"),
		);
		expect(() =>
			registry.registerProvider("demo-provider", {
				baseUrl: "https://provider.test/v2",
				apiKey: "test-key",
				models: [makeModelDef({ id: "broken-model", name: "Broken Model" })],
			}),
		).toThrow('Provider demo-provider, model broken-model: no "api" specified.');

		await expect(registry.refresh()).resolves.toMatchObject({ aborted: false });
		expect(registry.find("demo-provider", "demo-model")).toBeDefined();
	});

	test("unregisterProvider removes runtime OAuth and streamSimple overlays without mutating global API registry", async () => {
		const registry = await fixture.createRegistry();

		registry.registerProvider("anthropic", {
			oauth: {
				name: "Custom Anthropic OAuth",
				login: async () => ({ access: "access", refresh: "refresh", expires: Date.now() + 60_000 }),
				refreshToken: async (credentials) => credentials,
				getApiKey: (credentials) => credentials.access,
			},
		});
		expect(registry.getRegisteredProviderConfig("anthropic")?.oauth?.name).toBe("Custom Anthropic OAuth");
		registry.unregisterProvider("anthropic");
		expect(registry.getRegisteredProviderConfig("anthropic")).toBeUndefined();

		registry.registerProvider("stream-override-provider", {
			api: "openai-completions",
			streamSimple: () => {
				throw new Error("custom streamSimple override");
			},
		});
		const callsCustomOverride = (): boolean => {
			try {
				getApiProvider("openai-completions")?.streamSimple(openAiModel, emptyContext);
				return false;
			} catch (error) {
				return error instanceof Error && error.message === "custom streamSimple override";
			}
		};
		expect(callsCustomOverride()).toBe(false);
		registry.unregisterProvider("stream-override-provider");
		expect(callsCustomOverride()).toBe(false);
	});

	describe("dynamic provider override persistence across refresh", () => {
		test("built-in provider baseUrl-only keeps models; models registration replaces them and preserves later baseUrl override", async () => {
			const registry = await fixture.createRegistry();

			registry.registerProvider("anthropic", { baseUrl: "https://proxy.test/anthropic" });
			await registry.refresh();
			const builtIns = getModelsForProvider(registry, "anthropic");
			expect(builtIns.length).toBeGreaterThan(1);
			expect(builtIns.every((m) => m.baseUrl === "https://proxy.test/anthropic")).toBe(true);

			registry.registerProvider(
				"anthropic",
				providerConfig("https://custom.test/anthropic", [{ id: "custom-claude" }], "anthropic-messages"),
			);
			await registry.refresh();
			expect(getModelsForProvider(registry, "anthropic").map((m) => m.id)).toEqual(["custom-claude"]);
			expect(registry.find("anthropic", "custom-claude")?.baseUrl).toBe("https://custom.test/anthropic");

			registry.registerProvider("anthropic", { baseUrl: "https://proxy2.test/anthropic" });
			await registry.refresh();
			expect(getModelsForProvider(registry, "anthropic").map((m) => m.id)).toEqual(["custom-claude"]);
			expect(registry.find("anthropic", "custom-claude")?.baseUrl).toBe("https://proxy2.test/anthropic");
		});

		test("custom provider models survive refresh and retain models across baseUrl-only and headers-only overlays", async () => {
			const registry = await fixture.createRegistry();

			registry.registerProvider(
				"custom-provider",
				providerConfig("https://custom.test/v1", [{ id: "custom-a" }, { id: "custom-b" }], "openai-completions"),
			);
			await registry.refresh();
			expect(getModelsForProvider(registry, "custom-provider").map((m) => m.id)).toEqual(["custom-a", "custom-b"]);

			registry.registerProvider("custom-provider", { headers: { "x-proxy": "enabled" } });
			await registry.refresh();
			const withHeaders = getModelsForProvider(registry, "custom-provider");
			expect(withHeaders.map((m) => m.id)).toEqual(["custom-a", "custom-b"]);
			expect(withHeaders.every((m) => m.baseUrl === "https://custom.test/v1")).toBe(true);
			expect(
				await registry.getApiKeyAndHeaders(requireModel(registry, "custom-provider", "custom-a")),
			).toMatchObject({
				ok: true,
				headers: { "x-proxy": "enabled" },
			});

			registry.registerProvider("custom-provider", { baseUrl: "https://proxy.test/custom" });
			await registry.refresh();
			const withBaseUrl = getModelsForProvider(registry, "custom-provider");
			expect(withBaseUrl.map((m) => m.id)).toEqual(["custom-a", "custom-b"]);
			expect(withBaseUrl.every((m) => m.baseUrl === "https://proxy.test/custom")).toBe(true);
		});
	});
});
