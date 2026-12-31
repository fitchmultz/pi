import { describe, expect, it } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import { applyOpenAiFamilyRules } from "../catalog/families/openai.ts";
import openai from "../catalog/providers/openai.ts";
import { buildOpenRouterCatalog, type OpenRouterModelListItem } from "../catalog/sources/openrouter.ts";
import { readCatalogSourcesSnapshot } from "../catalog/sources/snapshot.ts";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, Context, Model, SimpleStreamOptions } from "../src/types.ts";
import { asRecord, getOptionalRecord, getRecord } from "./json-body-helpers.ts";

type TemperatureField = "root" | "config" | "inferenceConfig";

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

async function capturePayload(model: Model<Api>, options?: SimpleStreamOptions): Promise<Record<string, unknown>> {
	let capturedPayload: Record<string, unknown> | undefined;

	const payloadCaptureModel: Model<Api> = {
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

function readTemperature(payload: Record<string, unknown>, field: TemperatureField): unknown {
	if (field === "config") {
		return getOptionalRecord(payload, "config")?.temperature;
	}
	if (field === "inferenceConfig") {
		return getRecord(payload, "inferenceConfig").temperature;
	}
	return payload.temperature;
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

const customOpenAiCompletionsNoTemp: Model<"openai-completions"> = {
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

const effortNoneResponsesModels: Model<Api>[] = [
	getBuiltinModel("openai", "gpt-6-luna"),
	getBuiltinModel("azure", "gpt-6-luna"),
	getBuiltinModel("azure", "gpt-5.4"),
	getBuiltinModel("cloudflare-ai-gateway", "gpt-5.4"),
];

const disabledTemperatureCases: Array<{
	label: string;
	model: Model<Api>;
	temperature: number;
	field: TemperatureField;
}> = [
	{
		label: "bedrock-converse-stream Claude Opus 4.8",
		model: getBuiltinModel("amazon-bedrock", "us.anthropic.claude-opus-4-8"),
		temperature: 0.5,
		field: "inferenceConfig",
	},
	{
		label: "google-vertex",
		model: { ...getBuiltinModel("google-vertex", "gemini-3-flash-preview"), compat: { supportsTemperature: false } },
		temperature: 0.2,
		field: "config",
	},
	{
		label: "google-generative-ai",
		model: { ...getBuiltinModel("google", "gemini-3.8-flash"), compat: { supportsTemperature: false } },
		temperature: 0.2,
		field: "config",
	},
	{
		label: "custom openai-completions",
		model: customOpenAiCompletionsNoTemp,
		temperature: 0.2,
		field: "root",
	},
	{
		label: "mistral-conversations",
		model: { ...getBuiltinModel("mistral", "mistral-large-4"), compat: { supportsTemperature: false } },
		temperature: 0.2,
		field: "root",
	},
];

const keptTemperatureCases: Array<{ label: string; model: Model<Api>; field: TemperatureField }> = [
	{
		label: "amazon-bedrock amazon.nova-2-lite-v1:0",
		model: getBuiltinModel("amazon-bedrock", "amazon.nova-2-lite-v1:0"),
		field: "inferenceConfig",
	},
	{
		label: "openai gpt-4o",
		model: getBuiltinModel("openai", "gpt-4o"),
		field: "root",
	},
	{
		label: "openrouter openai/gpt-4o",
		model: getBuiltinModel("openrouter", "openai/gpt-4o"),
		field: "root",
	},
];

describe("Temperature compatibility across APIs", () => {
	it.each(effortNoneResponsesModels)(
		"sends temperature for $provider/$id only with reasoning effort none",
		async (model) => {
			expect(model.compat?.supportsTemperature).toBe("effort-none");

			const offPayload = await capturePayload(model, { temperature: 0.5 });
			expect(offPayload.reasoning).toEqual({ effort: "none" });
			expect(offPayload.temperature).toBe(0.5);

			const onPayload = await capturePayload(model, { temperature: 0.5, reasoning: "high" });
			expect(onPayload.temperature).toBeUndefined();
		},
	);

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

	it("marks OpenAI reasoning models on third-party gateways as not supporting temperature", () => {
		const catalogModels = [
			getBuiltinModel("amazon-bedrock", "openai.gpt-6-luna"),
			getBuiltinModel("amazon-bedrock", "us.openai.gpt-6-sol"),
			getBuiltinModel("amazon-bedrock", "global.openai.gpt-5.6-terra"),
			getBuiltinModel("vercel-ai-gateway", "openai/gpt-6-luna"),
			getBuiltinModel("vercel-ai-gateway", "openai/o3-mini"),
		];
		for (const model of catalogModels) {
			expect(model.compat?.supportsTemperature, `${model.provider}/${model.id}`).toBe(false);
		}
	});

	// #10468 (custom openai-completions) and other APIs respecting supportsTemperature: false
	it.each(disabledTemperatureCases)(
		"omits temperature when supportsTemperature is false for $label",
		async ({ model, temperature, field }) => {
			expect(model.compat?.supportsTemperature).toBe(false);
			expect(readTemperature(await capturePayload(model, { temperature }), field)).toBeUndefined();
		},
	);

	it.each(keptTemperatureCases)(
		"keeps temperature for $label when supportsTemperature is not disabled",
		async ({ model, field }) => {
			expect(readTemperature(await capturePayload(model, { temperature: 0.5 }), field)).toBe(0.5);
		},
	);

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
			{ temperature: 0.5, apiKey },
		);
		expect(customPayload.temperature).toBeUndefined();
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

	it.each(["openai/gpt-5.2-chat", "openai/gpt-5-chat"])(
		"leaves non-reasoning OpenAI model %s to OpenRouter's supported_parameters",
		async (id) => {
			const catalog = buildOpenRouterCatalog(
				[makeOpenRouterItem(id, ["tools", "temperature", "max_tokens"])],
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
		},
	);
});
