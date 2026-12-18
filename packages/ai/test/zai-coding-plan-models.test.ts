import { expect, it } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import zai from "../catalog/providers/zai.ts";
import zaiCodingCn from "../catalog/providers/zai-coding-cn.ts";
import type { ModelsDevV2Model } from "../catalog/sources/models-dev.ts";
import { readCatalogSourcesSnapshot } from "../catalog/sources/snapshot.ts";
import { isZaiMidConvoSystemModel } from "../src/api/zai-catalog.ts";
import { getBuiltinModel } from "../src/providers/all.ts";

it("exposes GLM-5.3-Flash on the China Coding Plan catalog", () => {
	const model = getBuiltinModel("zai-coding-cn", "glm-5.3-flash");

	expect(model).toMatchObject({
		id: "glm-5.3-flash",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image", "video"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("exposes GLM-5.3+ on Z.AI via OpenAI Responses with verified compat defaults", () => {
	// The pinned catalog still serves Highspeed and GLM-5.2, which the live coding plan no longer lists.
	const pinned = buildCatalog([zai], readCatalogSourcesSnapshot().sources, true).zai.chat;
	for (const id of ["glm-5.2", "glm-5.2-highspeed"]) {
		expect(pinned.find((model) => model.id === id)).toMatchObject({
			api: "openai-completions",
			thinkingLevelMap: { off: "none" },
		});
	}
	for (const id of ["glm-5.3", "glm-5.3-flash", "glm-5.3-highspeed", "glm-5.4"] as const) {
		const model = id === "glm-5.3-highspeed" ? pinned.find((entry) => entry.id === id) : getBuiltinModel("zai", id);
		expect(model, `zai/${id}`).toMatchObject({
			id,
			provider: "zai",
			api: "openai-responses",
			baseUrl: "https://api.z.ai/api/v1",
			reasoning: true,
			contextWindow: 1000000,
			maxTokens: 131072,
			thinkingLevelMap: {
				off: null,
				minimal: null,
				low: "low",
				medium: null,
				high: "high",
				xhigh: null,
				max: "max",
			},
			compat: {
				supportsDeveloperRole: true,
				supportsMidConvoSystemMessages: true,
				supportsStrictMode: true,
				supportsOpenAIGrammarTools: true,
				supportsLongCacheRetention: false,
			},
		});
	}
	expect(getBuiltinModel("zai", "glm-5.4").input).toEqual(["text", "image"]);
	expect(getBuiltinModel("zai-coding-cn", "glm-5.4")).toMatchObject({
		id: "glm-5.4",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		input: ["text", "image", "video"],
		compat: {
			thinkingFormat: "zai",
			zaiToolStream: true,
			supportsMidConvoSystemMessages: true,
		},
	});
	expect(isZaiMidConvoSystemModel("glm-5.3")).toBe(true);
	expect(isZaiMidConvoSystemModel("glm-5.4")).toBe(true);
	expect(isZaiMidConvoSystemModel("glm-5.5")).toBe(true);
	expect(isZaiMidConvoSystemModel("glm-6")).toBe(true);
	expect(isZaiMidConvoSystemModel("glm-6.1-flash")).toBe(true);
	expect(isZaiMidConvoSystemModel("glm-5.2")).toBe(false);
	expect(isZaiMidConvoSystemModel("glm-5-turbo")).toBe(false);
	expect(isZaiMidConvoSystemModel("glm-4.7")).toBe(false);
});

it("lists the published API-equivalent rates for GLM-5.3 and GLM-5.4", () => {
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		for (const id of ["glm-5.3", "glm-5.4"] as const) {
			expect(getBuiltinModel(provider, id).cost).toEqual({
				input: 1.4,
				output: 4.4,
				cacheRead: 0.26,
				cacheWrite: 0,
			});
		}
	}
});

it("uses matching API prices for both Coding Plans and preserves zeros without a match", () => {
	const planModel: ModelsDevV2Model = {
		id: "glm-5.4",
		name: "GLM-5.4",
		type: "chat",
		modalities: { input: ["text"], output: ["text"] },
		capabilities: { tools: { supported: true }, reasoning: { supported: true } },
		cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		api: {},
	};
	const plan = {
		models: {
			"glm-5.4": planModel,
			"glm-5.3-highspeed": { ...planModel, id: "glm-5.3-highspeed", name: "GLM-5.3 Highspeed" },
		},
	};
	const catalog = buildCatalog(
		[zai, zaiCodingCn],
		{
			modelsDev: {
				zai: {
					models: {
						"glm-5.4": {
							...planModel,
							cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } },
						},
					},
				},
				"zai-coding-plan": plan,
				"zhipuai-coding-plan": plan,
			},
			modelsDevDecisions: {},
			openRouter: { chat: [], images: [], classifiers: [] },
			aiGateway: { chat: [], classifiers: [] },
			nvidiaModelIds: new Map(),
			radius: { chat: [], images: [], classifiers: [] },
		},
		true,
	);
	for (const provider of [zai, zaiCodingCn]) {
		const models = catalog[provider.id].chat;
		expect(models.find((model) => model.id === "glm-5.4")?.cost).toEqual({
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		});
		expect(models.find((model) => model.id === "glm-5.3-highspeed")?.cost).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
	}
});
