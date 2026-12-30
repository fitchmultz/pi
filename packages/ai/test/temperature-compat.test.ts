import { describe, expect, it } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import { applyOpenAiFamilyRules } from "../catalog/families/openai.ts";
import openai from "../catalog/providers/openai.ts";
import { buildOpenRouterCatalog, type OpenRouterModelListItem } from "../catalog/sources/openrouter.ts";
import { readCatalogSourcesSnapshot } from "../catalog/sources/snapshot.ts";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, Context, Model, SimpleStreamOptions } from "../src/types.ts";

function asRecord(value: unknown, label = "object"): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Expected ${label}`);
	}
	return Object.fromEntries(Object.entries(value));
}

function getOptionalRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
	const value = obj[key];
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	return Object.fromEntries(Object.entries(value));
}

function getRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> {
	const record = getOptionalRecord(obj, key);
	if (!record) {
		throw new Error(`Expected object property ${key}`);
	}
	return record;
}

class PayloadCaptured extends Error {
	constructor() {
		super("payload captured");
		this.name = "PayloadCaptured";
	}
}

function makeContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

async function capturePayload<TApi extends Api>(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): Promise<Record<string, unknown>> {
	let capturedPayload: Record<string, unknown> | undefined;

	const payloadCaptureModel: Model<TApi> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const s = streamSimple(payloadCaptureModel, makeContext(), {
		...options,
		apiKey: options?.apiKey ?? "fake-key",
		onPayload: (payload) => {
			capturedPayload = asRecord(payload, "payload");
			throw new PayloadCaptured();
		},
	});

	await s.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

function makeOpenRouterItem(
	id: string,
	supported_parameters: string[],
	reasoning?: OpenRouterModelListItem["reasoning"],
): OpenRouterModelListItem {
	return {
		id,
		name: id,
		supported_parameters,
		pricing: { prompt: "0", completion: "0" },
		context_length: 128000,
		...(reasoning && { reasoning }),
	};
}

describe("Temperature compatibility across APIs", () => {
	it("sends temperature for OpenAI GPT-6 on native openai-responses only with reasoning effort none", async () => {
		const model = getBuiltinModel("openai", "gpt-6-luna");
		expect(model.compat?.supportsTemperature).toBe("effort-none");

		const offPayload = await capturePayload(model, { temperature: 0.5 });
		expect(offPayload.reasoning).toEqual({ effort: "none" });
		expect(offPayload.temperature).toBe(0.5);

		const onPayload = await capturePayload(model, { temperature: 0.5, reasoning: "high" });
		expect(onPayload.temperature).toBeUndefined();
	});

	it("omits temperature for OpenAI models without a none reasoning effort", async () => {
		const model = getBuiltinModel("openai", "gpt-6.2-sol");
		expect(model.compat?.supportsTemperature).toBe("effort-none");

		const payload = await capturePayload(model, { temperature: 0.5 });
		expect(payload.reasoning).toBeUndefined();
		expect(payload.temperature).toBeUndefined();
	});

	it("marks the first GPT-5 models and o-series models as never supporting temperature", () => {
		// The live catalog no longer lists these models. Exercise their original provider data and family rules.
		const pinned = buildCatalog([openai], readCatalogSourcesSnapshot().sources, true).openai.chat;
		for (const id of ["gpt-5", "gpt-5-mini", "o3"]) {
			expect(
				pinned.find((model) => model.id === id),
				id,
			).toMatchObject({
				api: "openai-responses",
				compat: { supportsTemperature: false },
			});
		}
		expect(getBuiltinModel("openai", "gpt-5.2").compat?.supportsTemperature).toBe("effort-none");
	});

	it("sends temperature for OpenAI GPT-6 on OpenRouter openai-completions only with reasoning effort none", async () => {
		// Built from fixed source data: the live OpenRouter catalog may drop temperature from supported_parameters.
		const [model] = buildOpenRouterCatalog(
			[
				makeOpenRouterItem("openai/gpt-6-luna", ["tools", "reasoning", "temperature"], {
					supported_efforts: ["none", "low", "medium", "high"],
				}),
			],
			[],
			[],
		).chat;
		applyOpenAiFamilyRules(model);
		expect(model.compat?.supportsTemperature).toBe("effort-none");

		const offPayload = await capturePayload(model, { temperature: 0.5 });
		expect(offPayload.reasoning).toEqual({ effort: "none" });
		expect(offPayload.temperature).toBe(0.5);

		const onPayload = await capturePayload(model, { temperature: 0.5, reasoning: "high" });
		expect(onPayload.temperature).toBeUndefined();
	});

	it("sends temperature for openai-completions models with reasoning_effort none", async () => {
		const model: Model<"openai-completions"> = {
			...getBuiltinModel("openrouter", "openai/gpt-6-luna"),
			baseUrl: "http://127.0.0.1:9/v1",
			compat: { supportsTemperature: "effort-none", thinkingFormat: "openai", supportsReasoningEffort: true },
		};

		const offPayload = await capturePayload(model, { temperature: 0.5 });
		expect(offPayload.reasoning_effort).toBe("none");
		expect(offPayload.temperature).toBe(0.5);

		const onPayload = await capturePayload(model, { temperature: 0.5, reasoning: "low" });
		expect(onPayload.reasoning_effort).toBe("low");
		expect(onPayload.temperature).toBeUndefined();
	});

	it("marks OpenAI GPT-6 on Amazon Bedrock as not supporting temperature", () => {
		expect(getBuiltinModel("amazon-bedrock", "openai.gpt-6-luna").compat?.supportsTemperature).toBe(false);
		expect(getBuiltinModel("amazon-bedrock", "us.openai.gpt-6-sol").compat?.supportsTemperature).toBe(false);
		expect(getBuiltinModel("amazon-bedrock", "global.openai.gpt-5.6-terra").compat?.supportsTemperature).toBe(false);
	});

	it("omits temperature for Claude Opus 4.8 on bedrock-converse-stream", async () => {
		const model = getBuiltinModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		expect(model.compat?.supportsTemperature).toBe(false);

		const payload = await capturePayload(model, { temperature: 0.5 });
		expect(getRecord(payload, "inferenceConfig").temperature).toBeUndefined();
	});

	it("keeps temperature for Bedrock models without supportsTemperature disabled", async () => {
		const payload = await capturePayload(getBuiltinModel("amazon-bedrock", "amazon.nova-2-lite-v1:0"), {
			temperature: 0.5,
		});
		expect(getRecord(payload, "inferenceConfig").temperature).toBe(0.5);
	});

	it("sends temperature for OpenAI GPT-6 on azure-openai-responses only with reasoning effort none", async () => {
		const model = getBuiltinModel("azure", "gpt-6-luna");
		expect(model.compat?.supportsTemperature).toBe("effort-none");

		const offPayload = await capturePayload(model, { temperature: 0.5 });
		expect(offPayload.temperature).toBe(0.5);

		const onPayload = await capturePayload(model, { temperature: 0.5, reasoning: "high" });
		expect(onPayload.temperature).toBeUndefined();
	});

	it("sends temperature for OpenAI GPT-5.4 on Azure and Cloudflare AI Gateway with thinking off", async () => {
		for (const model of [getBuiltinModel("azure", "gpt-5.4"), getBuiltinModel("cloudflare-ai-gateway", "gpt-5.4")]) {
			expect(model.compat?.supportsTemperature).toBe("effort-none");

			const offPayload = await capturePayload(model, { temperature: 0.5 });
			expect(offPayload.reasoning).toEqual({ effort: "none" });
			expect(offPayload.temperature).toBe(0.5);

			const onPayload = await capturePayload(model, { temperature: 0.5, reasoning: "high" });
			expect(onPayload.temperature).toBeUndefined();
		}
	});

	// #11063
	it("never sends temperature on openai-codex-responses, which the ChatGPT Codex backend rejects", async () => {
		const model = getBuiltinModel("openai-codex", "gpt-6-luna");
		expect(model.compat?.supportsTemperature).toBeUndefined();

		// Codex reads the account ID from the token before building the request.
		const claims = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		).toString("base64");
		const apiKey = `aaa.${claims}.bbb`;
		const offPayload = await capturePayload(model, { temperature: 0.5, apiKey });
		expect(getRecord(offPayload, "reasoning").effort).toBe("none");
		expect(offPayload.temperature).toBeUndefined();

		const onPayload = await capturePayload(model, { temperature: 0.5, reasoning: "high", apiKey });
		expect(onPayload.temperature).toBeUndefined();

		// Custom Codex models without compat get the same treatment.
		const customPayload = await capturePayload(
			{ ...model, id: "custom-codex", compat: undefined },
			{
				temperature: 0.5,
				apiKey,
			},
		);
		expect(customPayload.temperature).toBeUndefined();
	});

	it("omits temperature for google-vertex models with supportsTemperature disabled", async () => {
		const model: Model<"google-vertex"> = {
			...getBuiltinModel("google-vertex", "gemini-3-flash-preview"),
			compat: { supportsTemperature: false },
		};

		const payload = await capturePayload(model, { temperature: 0.2 });
		expect(getOptionalRecord(payload, "config")?.temperature).toBeUndefined();
	});

	it("marks OpenAI GPT-6 on Vercel AI Gateway as not supporting temperature", () => {
		expect(getBuiltinModel("vercel-ai-gateway", "openai/gpt-6-luna").compat?.supportsTemperature).toBe(false);
		expect(getBuiltinModel("vercel-ai-gateway", "openai/o3-mini").compat?.supportsTemperature).toBe(false);
	});

	it("keeps temperature for GPT-4o on both OpenAI and OpenRouter", async () => {
		const nativePayload = await capturePayload(getBuiltinModel("openai", "gpt-4o"), { temperature: 0.5 });
		expect(nativePayload.temperature).toBe(0.5);

		const openRouterPayload = await capturePayload(getBuiltinModel("openrouter", "openai/gpt-4o"), {
			temperature: 0.5,
		});
		expect(openRouterPayload.temperature).toBe(0.5);
	});

	// #10468
	it("omits temperature for custom openai-completions models with supportsTemperature disabled", async () => {
		const model: Model<"openai-completions"> = {
			id: "custom-model",
			name: "Custom Model",
			api: "openai-completions",
			provider: "custom",
			baseUrl: "http://127.0.0.1:9",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
			compat: { supportsTemperature: false },
		};

		const payload = await capturePayload(model, { temperature: 0.2 });
		expect(payload.temperature).toBeUndefined();
	});

	it("omits temperature for google-generative-ai models with supportsTemperature disabled", async () => {
		const model: Model<"google-generative-ai"> = {
			...getBuiltinModel("google", "gemini-3.8-flash"),
			compat: { supportsTemperature: false },
		};

		const payload = await capturePayload(model, { temperature: 0.2 });
		expect(getOptionalRecord(payload, "config")?.temperature).toBeUndefined();
	});

	it("omits temperature for mistral-conversations models with supportsTemperature disabled", async () => {
		const model: Model<"mistral-conversations"> = {
			...getBuiltinModel("mistral", "mistral-large-4"),
			compat: { supportsTemperature: false },
		};

		const payload = await capturePayload(model, { temperature: 0.2 });
		expect(payload.temperature).toBeUndefined();
	});
});

describe("OpenRouter catalog supported_parameters temperature detection", () => {
	it("sets supportsTemperature: false when OpenRouter omits temperature from supported_parameters", () => {
		const catalog = buildOpenRouterCatalog(
			[
				makeOpenRouterItem("vendor/no-temp", ["tools", "reasoning", "max_tokens"]),
				makeOpenRouterItem("vendor/with-temp", ["tools", "temperature", "max_tokens"]),
			],
			[],
			[],
		);

		const noTemp = catalog.chat.find((m) => m.id === "vendor/no-temp");
		const withTemp = catalog.chat.find((m) => m.id === "vendor/with-temp");

		expect(noTemp?.compat?.supportsTemperature).toBe(false);
		expect(withTemp?.compat?.supportsTemperature).toBeUndefined();
	});

	it("keeps supportsTemperature: false from OpenRouter when the OpenAI family rule would allow effort none", () => {
		const catalog = buildOpenRouterCatalog(
			[
				makeOpenRouterItem("openai/gpt-5.2", ["tools", "reasoning", "max_tokens"]),
				makeOpenRouterItem("openai/gpt-5.4", ["tools", "reasoning", "temperature", "max_tokens"]),
			],
			[],
			[],
		);
		for (const model of catalog.chat) {
			applyOpenAiFamilyRules(model);
		}

		expect(catalog.chat.find((m) => m.id === "openai/gpt-5.2")?.compat?.supportsTemperature).toBe(false);
		expect(catalog.chat.find((m) => m.id === "openai/gpt-5.4")?.compat?.supportsTemperature).toBe("effort-none");
	});

	it("leaves OpenAI models without reasoning to OpenRouter's supported_parameters", async () => {
		const catalog = buildOpenRouterCatalog(
			[makeOpenRouterItem("openai/gpt-5.2-chat", ["tools", "temperature", "max_tokens"])],
			[],
			[],
		);
		const model = catalog.chat[0];
		applyOpenAiFamilyRules(model);

		expect(model.reasoning).toBe(false);
		expect(model.thinkingLevelMap).toBeUndefined();
		expect(model.compat?.supportsTemperature).toBeUndefined();
		const payload = await capturePayload(model, { temperature: 0.5 });
		expect(payload.temperature).toBe(0.5);
	});

	it("leaves non-reasoning first GPT-5 models, like gpt-5-chat, to the source's data", () => {
		const catalog = buildOpenRouterCatalog(
			[makeOpenRouterItem("openai/gpt-5-chat", ["tools", "temperature", "max_tokens"])],
			[],
			[],
		);
		const model = catalog.chat[0];
		applyOpenAiFamilyRules(model);

		expect(model.reasoning).toBe(false);
		expect(model.compat?.supportsTemperature).toBeUndefined();
	});
});
