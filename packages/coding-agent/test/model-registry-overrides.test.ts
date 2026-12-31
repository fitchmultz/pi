import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ModelsJsonProvider } from "../src/core/model-config.ts";
import {
	createModelRegistryFixture,
	getModelsForProvider,
	type ModelRegistryFixture,
	requireModel,
} from "./model-registry-test-utils.ts";

describe("ModelRegistry modelOverrides", () => {
	let fixture: ModelRegistryFixture;

	beforeEach(() => {
		fixture = createModelRegistryFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	test("model override applies to a single model, combines with baseUrl, and ignores non-existent IDs", async () => {
		fixture.writeRawModelsJson({
			openrouter: {
				baseUrl: "https://my-proxy.example.com/v1",
				modelOverrides: {
					"anthropic/claude-sonnet-4.5": { name: "Proxied Sonnet" },
					"nonexistent/model-id": { name: "Should Not Appear" },
				},
			},
		});

		const registry = await fixture.createRegistry();
		expect(registry.getError()).toBeUndefined();

		const sonnet = requireModel(registry, "openrouter", "anthropic/claude-sonnet-4.5");
		const opus = requireModel(registry, "openrouter", "anthropic/claude-opus-4.1");

		expect(sonnet.baseUrl).toBe("https://my-proxy.example.com/v1");
		expect(sonnet.name).toBe("Proxied Sonnet");
		expect(opus.baseUrl).toBe("https://my-proxy.example.com/v1");
		expect(opus.name).not.toBe("Proxied Sonnet");
		expect(registry.find("openrouter", "nonexistent/model-id")).toBeUndefined();
	});

	test("hidden override removes built-in and custom models from the provider", async () => {
		fixture.writeRawModelsJson({
			anthropic: {
				models: [{ id: "claude-custom", api: "anthropic-messages" }],
				modelOverrides: {
					"claude-fable-5": { hidden: true },
					"claude-custom": { hidden: true },
				},
			},
		});

		const registry = await fixture.createRegistry();
		const ids = getModelsForProvider(registry, "anthropic").map((m) => m.id);

		expect(registry.getError()).toBeUndefined();
		expect(ids).not.toContain("claude-fable-5");
		expect(ids).not.toContain("claude-custom");
		expect(ids).toContain("claude-opus-5");
		expect(registry.find("anthropic", "claude-fable-5")).toBeUndefined();
	});

	test.each([
		{
			label: "replaces allowed fallback metadata",
			allowedFallbackModels: [
				{
					provider: "anthropic",
					model: "claude-opus-5",
					cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
				},
				{
					provider: "anthropic",
					model: "claude-opus-4-8",
					cost: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
				},
			],
		},
		{
			label: "disables server-side fallback when empty",
			allowedFallbackModels: [],
		},
	])("Anthropic model override $label", async ({ allowedFallbackModels }) => {
		fixture.writeRawModelsJson({
			anthropic: {
				modelOverrides: {
					"claude-fable-5": { compat: { allowedFallbackModels } },
				},
			},
		});

		const registry = await fixture.createRegistry();
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("anthropic", "claude-fable-5")?.compat).toMatchObject({ allowedFallbackModels });
	});

	test("custom models and model overrides carry and merge sampling params", async () => {
		fixture.writeRawModelsJson({
			openrouter: {
				baseUrl: "https://my-proxy.example.com/v1",
				api: "openai-completions",
				models: [
					{
						id: "custom/sampling-model",
						samplingParams: { temperature: 1, top_p: 0.95, top_k: 0 },
						samplingParamsByThinkingLevel: {
							low: { temperature: 0.6, top_p: 0.95 },
							high: { temperature: 0.8 },
						},
					},
				],
				modelOverrides: {
					"custom/sampling-model": {
						samplingParamsByThinkingLevel: {
							low: { temperature: 0.5, top_k: 20 },
							max: { temperature: 1 },
						},
					},
					"anthropic/claude-sonnet-4.5": {
						samplingParams: { top_p: 0.9 },
						samplingParamsByThinkingLevel: { high: { temperature: 0.8 } },
					},
				},
			},
		});

		const registry = await fixture.createRegistry();
		const custom = requireModel(registry, "openrouter", "custom/sampling-model");
		const sonnet = requireModel(registry, "openrouter", "anthropic/claude-sonnet-4.5");
		const opus = requireModel(registry, "openrouter", "anthropic/claude-opus-4.1");

		expect(custom.samplingParams).toEqual({ temperature: 1, top_p: 0.95, top_k: 0 });
		expect(custom.samplingParamsByThinkingLevel).toEqual({
			low: { temperature: 0.5, top_p: 0.95, top_k: 20 },
			high: { temperature: 0.8 },
			max: { temperature: 1 },
		});
		expect(sonnet.samplingParams).toEqual({ top_p: 0.9 });
		expect(sonnet.samplingParamsByThinkingLevel).toEqual({ high: { temperature: 0.8 } });
		expect(opus.samplingParams).toBeUndefined();
		expect(opus.samplingParamsByThinkingLevel).toBeUndefined();
	});

	test("custom model and model override carry and merge prompt cache lifetimes", async () => {
		fixture.writeRawModelsJson({
			openrouter: {
				baseUrl: "https://my-proxy.example.com/v1",
				api: "openai-completions",
				models: [{ id: "custom/cached-model", promptCache: { short: 120 } }],
				modelOverrides: { "anthropic/claude-sonnet-4.5": { promptCache: { short: 300 } } },
			},
			anthropic: {
				modelOverrides: { "claude-sonnet-4-6": { promptCache: { long: 1800 } } },
			},
		});

		const registry = await fixture.createRegistry();
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("openrouter", "custom/cached-model")?.promptCache).toEqual({ short: 120 });
		expect(registry.find("openrouter", "anthropic/claude-sonnet-4.5")?.promptCache).toEqual({ short: 300 });
		expect(registry.find("openrouter", "anthropic/claude-opus-4.1")?.promptCache).toBeUndefined();
		expect(registry.find("anthropic", "claude-sonnet-4-6")?.promptCache).toEqual({ short: 300, long: 1800 });
	});

	// Regression test for https://github.com/earendil-works/pi/issues/9631
	test("model override deep-merges image resize limits", async () => {
		fixture.writeRawModelsJson({
			test: {
				baseUrl: "https://example.com",
				apiKey: "test-key",
				api: "openai-completions",
				models: [
					{
						id: "vision-model",
						input: ["text", "image"],
						inputLimits: {
							maxRequestBytes: 32 * 1024 * 1024,
							images: {
								maxPerRequest: 100,
								resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024, jpegQuality: 80 },
							},
						},
					},
				],
				modelOverrides: {
					"vision-model": {
						inputLimits: {
							images: { resize: { maxWidth: 1568, maxBytes: 524288, jpegQuality: 75 } },
						},
					},
				},
			},
		});

		const registry = await fixture.createRegistry();
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("test", "vision-model")?.inputLimits).toMatchObject({
			maxRequestBytes: 32 * 1024 * 1024,
			images: {
				maxPerRequest: 100,
				resize: { maxWidth: 1568, maxHeight: 2000, maxBytes: 524288, jpegQuality: 75 },
			},
		});
	});

	test("compat overrides deep-merge across provider and multiple model overrides", async () => {
		const openrouter: ModelsJsonProvider = {
			compat: { supportsFinishReason: true },
			modelOverrides: {
				"anthropic/claude-sonnet-4.5": {
					compat: { supportsFinishReason: false, openRouterRouting: { only: ["amazon-bedrock"] } },
				},
				"anthropic/claude-opus-4.1": {
					compat: { openRouterRouting: { order: ["anthropic", "together"] } },
				},
			},
		};
		const openai: ModelsJsonProvider = {
			baseUrl: "https://proxy.example.com/v1",
			compat: { promptCacheKeyMode: "enabled" },
			modelOverrides: {
				"gpt-4o-mini": { compat: { promptCacheKeyMode: "disabled" } },
			},
		};
		fixture.writeRawModelsJson({ openrouter, openai });

		const registry = await fixture.createRegistry();
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("openrouter", "anthropic/claude-sonnet-4.5")?.compat).toMatchObject({
			supportsFinishReason: false,
			openRouterRouting: { only: ["amazon-bedrock"] },
		});
		expect(registry.find("openrouter", "anthropic/claude-opus-4.1")?.compat).toMatchObject({
			supportsFinishReason: true,
			openRouterRouting: { order: ["anthropic", "together"] },
		});
		expect(registry.find("openai", "gpt-4o")?.compat).toMatchObject({ promptCacheKeyMode: "enabled" });
		expect(registry.find("openai", "gpt-4o-mini")?.compat).toMatchObject({ promptCacheKeyMode: "disabled" });
	});

	test("model override partially updates cost fields and adds request-time headers", async () => {
		fixture.writeRawModelsJson({
			openrouter: {
				modelOverrides: {
					"anthropic/claude-sonnet-4.5": {
						cost: { input: 99, imageOutput: 60 },
						headers: { "X-Custom-Model-Header": "value" },
					},
				},
			},
		});

		const registry = await fixture.createRegistry();
		const sonnet = requireModel(registry, "openrouter", "anthropic/claude-sonnet-4.5");

		expect(sonnet.cost.input).toBe(99);
		expect(sonnet.cost.imageOutput).toBe(60);
		expect(sonnet.cost.output).toBeGreaterThan(0);
		expect(await registry.getApiKeyAndHeaders(sonnet)).toMatchObject({
			ok: true,
			headers: { "X-Custom-Model-Header": "value" },
		});
	});

	test("refresh() picks up model override updates and restores built-in values on removal", async () => {
		fixture.writeRawModelsJson({
			openrouter: { modelOverrides: { "anthropic/claude-sonnet-4.5": { name: "First Name" } } },
		});

		const registry = await fixture.createRegistry();
		expect(registry.find("openrouter", "anthropic/claude-sonnet-4.5")?.name).toBe("First Name");

		fixture.writeRawModelsJson({
			openrouter: { modelOverrides: { "anthropic/claude-sonnet-4.5": { name: "Second Name" } } },
		});
		await registry.refresh();
		expect(registry.find("openrouter", "anthropic/claude-sonnet-4.5")?.name).toBe("Second Name");

		fixture.writeRawModelsJson({});
		await registry.refresh();
		const restored = registry.find("openrouter", "anthropic/claude-sonnet-4.5")?.name;
		expect(restored).toBeDefined();
		expect(restored).not.toBe("Second Name");
	});
});
