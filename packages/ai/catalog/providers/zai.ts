import {
	isZaiMidConvoSystemModel,
	ZAI_CODING_COMPLETIONS_BASE_URL,
	ZAI_RESPONSES_BASE_URL,
	ZAI_RESPONSES_COMPAT,
} from "../../src/api/zai-catalog.ts";
import type { Model } from "../../src/types.ts";
import { defineProvider, modelsDevModels, type ProviderContext } from "../define.ts";
import { getEffortThinkingLevelMap } from "../reasoning.ts";
import { modelsDevCost, modelsDevModelsOfType } from "../sources/models-dev.ts";

/** The Z.AI coding plans. International GLM-5.3+ uses OpenAI Responses; older models and China stay on Completions. */
export function zaiCodingPlanModels(ctx: ProviderContext, source: string, baseUrl: string, responsesBaseUrl?: string) {
	// Coding-plan entries carry plan prices; show the pay-as-you-go API rates.
	const apiModels = new Map(
		modelsDevModelsOfType(ctx.sources.modelsDev, "zai", "chat").map((model) => [model.id, model]),
	);
	return modelsDevModels(ctx, source, {
		api: "openai-completions",
		baseUrl,
		map: (model, source): Model<"openai-completions"> | Model<"openai-responses"> => {
			const thinkingLevelMap = getEffortThinkingLevelMap(source.reasoningOptions ?? []);
			if (thinkingLevelMap && (model.id === "glm-5.2" || model.id === "glm-5.2-highspeed")) {
				thinkingLevelMap.off = "none";
			}
			const apiModel = apiModels.get(model.id);
			const cost = modelsDevCost(apiModel?.source.cost ? apiModel.cost : source.cost);
			if (responsesBaseUrl && isZaiMidConvoSystemModel(model.id)) {
				return {
					...model,
					api: "openai-responses",
					baseUrl: responsesBaseUrl,
					...(thinkingLevelMap ? { thinkingLevelMap } : {}),
					cost,
					compat: { ...ZAI_RESPONSES_COMPAT },
				};
			}
			// video_url is a Chat Completions feature, not the Responses video_read tool.
			// https://docs.bigmodel.cn/cn/guide/models/glm-5.4
			if (source.videoInput) model.input.push("video");
			return {
				...model,
				...(thinkingLevelMap ? { thinkingLevelMap } : {}),
				cost,
				compat: {
					thinkingFormat: "zai",
					...(thinkingLevelMap ? { supportsReasoningEffort: true } : {}),
					zaiToolStream: true,
					// GLM-5.3+ honors mid-conversation <|system|> updates; GLM-5.2 rejects them as user injection.
					...(isZaiMidConvoSystemModel(model.id) ? { supportsMidConvoSystemMessages: true } : {}),
				},
			};
		},
	});
}

export const ZAI_COMPLETIONS_COMPAT = {
	supportsStore: false,
	supportsReasoningEffort: false,
	maxTokensField: "max_tokens",
	thinkingFormat: "zai",
	supportsStrictMode: true,
} as const;

export default defineProvider({
	id: "zai",
	models: (ctx) =>
		zaiCodingPlanModels(ctx, "zai-coding-plan", ZAI_CODING_COMPLETIONS_BASE_URL, ZAI_RESPONSES_BASE_URL),
	compat: {
		"openai-completions": ZAI_COMPLETIONS_COMPAT,
		"openai-responses": ZAI_RESPONSES_COMPAT,
	},
});
