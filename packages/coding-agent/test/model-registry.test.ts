import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ModelsJsonProvider } from "../src/core/model-config.ts";
import {
	createModelRegistryFixture,
	getModelsForProvider,
	type ModelRegistryFixture,
	overrideConfig,
	providerConfig,
} from "./model-registry-test-utils.ts";

describe("ModelRegistry", () => {
	let fixture: ModelRegistryFixture;

	beforeEach(() => {
		fixture = createModelRegistryFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	describe("baseUrl and header overrides (no custom models)", () => {
		test("overriding baseUrl updates all built-in models for that provider without affecting others", async () => {
			fixture.writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = await fixture.createRegistry();
			const anthropicModels = getModelsForProvider(registry, "anthropic");
			const googleModels = getModelsForProvider(registry, "google");

			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some((m) => m.id.includes("claude"))).toBe(true);
			expect(anthropicModels.every((m) => m.baseUrl === "https://my-proxy.example.com/v1")).toBe(true);
			expect(googleModels.length).toBeGreaterThan(0);
			expect(googleModels[0]?.baseUrl).not.toBe("https://my-proxy.example.com/v1");
		});

		test.each([
			{
				label: "baseUrl + headers",
				config: overrideConfig("https://my-proxy.example.com/v1", { "X-Custom-Header": "custom-value" }),
			},
			{
				label: "headers-only",
				config: { headers: { "X-Custom-Header": "custom-value" } },
			},
		])("$label override resolves headers at request time", async ({ config }) => {
			fixture.writeRawModelsJson({ anthropic: config });

			const registry = await fixture.createRegistry();
			expect(registry.getError()).toBeUndefined();
			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.length).toBeGreaterThan(0);

			for (const model of anthropicModels) {
				expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({
					ok: true,
					headers: { "X-Custom-Header": "custom-value" },
				});
			}
		});

		test("unconfigured compatibility auth includes static model headers", async () => {
			const registry = await fixture.createRegistry();
			const base = registry.getAll()[0];
			if (base === undefined) {
				throw new Error("Expected built-in models");
			}
			const model = {
				...base,
				provider: "missing-provider",
				headers: { "X-Static-Model": "static-value" },
			};

			expect(await registry.getApiKeyAndHeaders(model)).toEqual({
				ok: true,
				headers: { "X-Static-Model": "static-value" },
			});
		});

		test("can mix baseUrl override on one provider with custom model merge on another", async () => {
			fixture.writeRawModelsJson({
				anthropic: overrideConfig("https://anthropic-proxy.example.com/v1"),
				google: providerConfig(
					"https://google-proxy.example.com/v1",
					[{ id: "gemini-custom" }],
					"google-generative-ai",
				),
			});

			const registry = await fixture.createRegistry();
			const anthropicModels = getModelsForProvider(registry, "anthropic");
			const googleModels = getModelsForProvider(registry, "google");

			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels[0]?.baseUrl).toBe("https://anthropic-proxy.example.com/v1");
			expect(googleModels.length).toBeGreaterThan(1);
			expect(googleModels.some((m) => m.id === "gemini-custom")).toBe(true);
		});

		test("refresh() picks up baseUrl override changes", async () => {
			fixture.writeRawModelsJson({ anthropic: overrideConfig("https://first-proxy.example.com/v1") });
			const registry = await fixture.createRegistry();
			expect(getModelsForProvider(registry, "anthropic")[0]?.baseUrl).toBe("https://first-proxy.example.com/v1");

			fixture.writeRawModelsJson({ anthropic: overrideConfig("https://second-proxy.example.com/v1") });
			await registry.refresh();
			expect(getModelsForProvider(registry, "anthropic")[0]?.baseUrl).toBe("https://second-proxy.example.com/v1");
		});
	});

	describe("custom models merge behavior", () => {
		test("built-in provider custom models inherit api and baseUrl without explicit fields", async () => {
			fixture.writeRawModelsJson({
				openrouter: {
					models: [{ id: "fake-provider/fake-model", name: "Fake model", reasoning: true, input: ["text"] }],
				},
			});

			const registry = await fixture.createRegistry();
			expect(registry.getError()).toBeUndefined();
			expect(registry.find("openrouter", "fake-provider/fake-model")).toMatchObject({
				api: "openai-completions",
				baseUrl: "https://openrouter.ai/api/v1",
			});
		});

		test("non-built-in provider custom models require baseUrl and report every provider error", async () => {
			fixture.writeRawModelsJson({
				"broken-one": { apiKey: "test-key", api: "openai-completions", models: [{ id: "one" }] },
				"broken-two": { api: "openai-completions", models: [{ id: "two" }] },
			});

			const registry = await fixture.createRegistry();
			const error = registry.getError();

			expect(error).toContain("baseUrl");
			expect(error).toContain('Provider "broken-one"');
			expect(error).toContain('Provider "broken-two"');
		});

		test("custom provider with built-in name merges models, applies baseUrl to all, and leaves other providers intact", async () => {
			fixture.writeModelsJson({
				anthropic: providerConfig("https://merged-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});

			const registry = await fixture.createRegistry();
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some((m) => m.id === "claude-custom")).toBe(true);
			expect(anthropicModels.some((m) => m.id.includes("claude") && m.id !== "claude-custom")).toBe(true);
			expect(anthropicModels.every((m) => m.baseUrl === "https://merged-proxy.example.com/v1")).toBe(true);
			expect(getModelsForProvider(registry, "google").length).toBeGreaterThan(0);
			expect(getModelsForProvider(registry, "openai").length).toBeGreaterThan(0);
		});

		test("custom model with same id replaces built-in model by id", async () => {
			fixture.writeModelsJson({
				openrouter: providerConfig(
					"https://my-proxy.example.com/v1",
					[{ id: "anthropic/claude-sonnet-4.5" }],
					"openai-completions",
				),
			});

			const registry = await fixture.createRegistry();
			const sonnetModels = getModelsForProvider(registry, "openrouter").filter(
				(m) => m.id === "anthropic/claude-sonnet-4.5",
			);

			expect(sonnetModels).toHaveLength(1);
			expect(sonnetModels[0]?.baseUrl).toBe("https://my-proxy.example.com/v1");
		});

		test("provider-level compat applies to custom and built-in models and model-level compat overrides it", async () => {
			fixture.writeRawModelsJson({
				demo: {
					baseUrl: "https://example.com/v1",
					apiKey: "DEMO_KEY",
					api: "openai-completions",
					compat: { supportsUsageInStreaming: false, maxTokensField: "max_tokens" },
					models: [
						{ id: "inherited-model" },
						{
							id: "overridden-model",
							compat: { supportsUsageInStreaming: true, maxTokensField: "max_completion_tokens" },
						},
					],
				},
				openrouter: {
					compat: { supportsUsageInStreaming: false, supportsStrictMode: false },
				},
			});

			const registry = await fixture.createRegistry();
			expect(registry.find("demo", "inherited-model")?.compat).toMatchObject({
				supportsUsageInStreaming: false,
				maxTokensField: "max_tokens",
			});
			expect(registry.find("demo", "overridden-model")?.compat).toMatchObject({
				supportsUsageInStreaming: true,
				maxTokensField: "max_completion_tokens",
			});

			const openrouterModels = getModelsForProvider(registry, "openrouter");
			expect(openrouterModels.length).toBeGreaterThan(0);
			for (const model of openrouterModels) {
				expect(model.compat).toMatchObject({
					supportsUsageInStreaming: false,
					supportsStrictMode: false,
				});
			}
		});

		test('supportsTemperature: "effort-none" means false outside the OpenAI Completions and Responses APIs', async () => {
			fixture.writeRawModelsJson({
				demo: {
					baseUrl: "https://example.com/v1",
					apiKey: "DEMO_KEY",
					compat: { supportsTemperature: "effort-none" },
					models: [
						{ id: "completions-model", api: "openai-completions" },
						{ id: "messages-model", api: "anthropic-messages" },
						{ id: "google-model", api: "google-generative-ai" },
					],
				},
				openrouter: {
					modelOverrides: { "anthropic/claude-sonnet-4.5": { compat: { supportsTemperature: "effort-none" } } },
				},
			});

			const registry = await fixture.createRegistry();

			expect(registry.find("demo", "completions-model")?.compat).toMatchObject({
				supportsTemperature: "effort-none",
			});
			expect(registry.find("demo", "messages-model")?.compat).toMatchObject({ supportsTemperature: false });
			expect(registry.find("demo", "google-model")?.compat).toMatchObject({ supportsTemperature: false });
			expect(registry.find("openrouter", "anthropic/claude-sonnet-4.5")).toMatchObject({
				api: "anthropic-messages",
				compat: { supportsTemperature: false },
			});
		});

		test("schema accepts thinkingLevelMap, chat template thinking, Anthropic streaming/retention, and prompt cache key compat", async () => {
			const openaiProvider: ModelsJsonProvider = {
				baseUrl: "https://proxy.example.com/v1",
				apiKey: "DEMO_KEY",
				api: "openai-completions",
				compat: { promptCacheKeyMode: "enabled", supportsLongCacheRetention: false },
				models: [
					{
						id: "strict-model",
						reasoning: true,
						thinkingLevelMap: { minimal: null, high: "max" },
						compat: { supportsStrictMode: false, cacheControlFormat: "anthropic" },
					},
					{
						id: "kwargs-model",
						reasoning: true,
						compat: {
							thinkingFormat: "chat-template",
							chatTemplateKwargs: { preserve_thinking: true, thinking: { $var: "thinking.enabled" } },
						},
					},
					{
						id: "args-model",
						reasoning: true,
						compat: {
							thinkingFormat: "baseten",
							chatTemplateArgs: { enable_thinking: { $var: "thinking.enabled" } },
							promptCacheKeyMode: "disabled",
						},
					},
				],
			};
			fixture.writeRawModelsJson({
				demo: openaiProvider,
				anthropicDemo: {
					baseUrl: "https://example.com",
					apiKey: "DEMO_KEY",
					api: "anthropic-messages",
					compat: { supportsEagerToolInputStreaming: false, supportsLongCacheRetention: false },
					models: [{ id: "demo-model", reasoning: true }],
				},
			});

			const registry = await fixture.createRegistry();
			expect(registry.getError()).toBeUndefined();
			expect(registry.find("demo", "strict-model")).toMatchObject({
				thinkingLevelMap: { minimal: null, high: "max" },
				compat: {
					supportsStrictMode: false,
					cacheControlFormat: "anthropic",
					promptCacheKeyMode: "enabled",
					supportsLongCacheRetention: false,
				},
			});
			expect(registry.find("demo", "kwargs-model")?.compat).toMatchObject({
				thinkingFormat: "chat-template",
				chatTemplateKwargs: { preserve_thinking: true, thinking: { $var: "thinking.enabled" } },
			});
			expect(registry.find("demo", "args-model")?.compat).toMatchObject({
				thinkingFormat: "baseten",
				chatTemplateArgs: { enable_thinking: { $var: "thinking.enabled" } },
				promptCacheKeyMode: "disabled",
				supportsLongCacheRetention: false,
			});
			expect(registry.find("anthropicDemo", "demo-model")?.compat).toMatchObject({
				supportsEagerToolInputStreaming: false,
				supportsLongCacheRetention: false,
			});
		});

		test("model-level baseUrl overrides provider-level baseUrl for custom models", async () => {
			fixture.writeRawModelsJson({
				"opencode-go": {
					baseUrl: "https://opencode.ai/zen/go/v1",
					apiKey: "TEST_KEY",
					models: [
						{ id: "minimax-m2.5", api: "anthropic-messages", baseUrl: "https://opencode.ai/zen/go" },
						{ id: "glm-5", api: "openai-completions" },
					],
				},
			});

			const registry = await fixture.createRegistry();
			expect(registry.find("opencode-go", "minimax-m2.5")?.baseUrl).toBe("https://opencode.ai/zen/go");
			expect(registry.find("opencode-go", "glm-5")?.baseUrl).toBe("https://opencode.ai/zen/go/v1");
		});

		test("an explicit models.json API can roll Gemini 4 models back to GenerateContent", async () => {
			const registry = await fixture.createRegistry();
			for (const id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-argon"] as const) {
				expect(registry.find("google", id)?.api).toBe("google-interactions");
			}
			fixture.writeRawModelsJson({
				google: {
					models: [
						{ id: "gemini-4-neon", api: "google-generative-ai" },
						{ id: "gemini-4-carbon", api: "google-generative-ai" },
					],
				},
			});
			await registry.refresh();
			expect(registry.find("google", "gemini-4-neon")?.api).toBe("google-generative-ai");
			expect(registry.find("google", "gemini-4-carbon")?.api).toBe("google-generative-ai");
		});

		test("modelOverrides still apply when provider also defines models", async () => {
			fixture.writeRawModelsJson({
				openrouter: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "OPENROUTER_API_KEY",
					api: "openai-completions",
					models: [{ id: "custom/openrouter-model", name: "Custom OpenRouter Model" }],
					modelOverrides: {
						"anthropic/claude-sonnet-4.5": { name: "Overridden Built-in Sonnet" },
					},
				},
			});

			const registry = await fixture.createRegistry();
			expect(registry.find("openrouter", "custom/openrouter-model")).toBeDefined();
			expect(registry.find("openrouter", "anthropic/claude-sonnet-4.5")?.name).toBe("Overridden Built-in Sonnet");
		});

		test("refresh() reloads updated custom models and keeps built-ins when custom models are removed", async () => {
			fixture.writeModelsJson({
				anthropic: providerConfig("https://first-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});
			const registry = await fixture.createRegistry();
			expect(registry.find("anthropic", "claude-custom")).toBeDefined();

			fixture.writeModelsJson({
				anthropic: providerConfig("https://second-proxy.example.com/v1", [{ id: "claude-custom-2" }]),
			});
			await registry.refresh();
			expect(registry.find("anthropic", "claude-custom")).toBeUndefined();
			expect(registry.find("anthropic", "claude-custom-2")).toBeDefined();
			expect(getModelsForProvider(registry, "anthropic").some((m) => m.id.includes("claude"))).toBe(true);

			fixture.writeModelsJson({});
			await registry.refresh();
			expect(registry.find("anthropic", "claude-custom-2")).toBeUndefined();
			expect(getModelsForProvider(registry, "anthropic").some((m) => m.id.includes("claude"))).toBe(true);
		});
	});
});
