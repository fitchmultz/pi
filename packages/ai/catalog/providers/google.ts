import { GOOGLE_MAX_REQUEST_BYTES, GOOGLE_STREAMING_MAX_OUTPUT_OVERRIDES } from "../../src/api/google-catalog.ts";
import { GEMINI_DECISION_1_MODEL } from "../../src/api/google-decisions-catalog.ts";
import type { ImageModel } from "../../src/types.ts";
import { GEMINI_4_HELIUM_ID, GEMINI_HELIUM_ID } from "../../src/utils/gemini.ts";
import { defineProvider, modelsDevModels, withInputLimits } from "../define.ts";
import { addGeminiHelium, googleThinkingLevels } from "../families/google.ts";
import { modelsDevImageModels } from "../sources/models-dev.ts";

const GOOGLE_ROUTE = {
	api: "google-generative-ai",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
} as const;

// Rolling aliases take their metadata from the model they currently point to.
export const GOOGLE_ALIAS_TARGETS: Record<string, string> = {
	[GEMINI_4_HELIUM_ID]: GEMINI_HELIUM_ID,
	"gemini-flash-latest": "gemini-3.5-flash",
	"gemini-flash-lite-latest": "gemini-3.1-flash-lite",
};

export default defineProvider({
	id: "google",
	models: (ctx) => {
		const models = modelsDevModels(ctx, "google", {
			...GOOGLE_ROUTE,
			aliases: GOOGLE_ALIAS_TARGETS,
			recordReasoning: false,
			map: (model, source) => {
				const thinkingLevelMap = googleThinkingLevels(model.id, source.reasoningOptions);
				return {
					...model,
					...(thinkingLevelMap ? { thinkingLevelMap } : {}),
					maxTokens: GOOGLE_STREAMING_MAX_OUTPUT_OVERRIDES[model.id] ?? model.maxTokens,
				};
			},
		});
		return addGeminiHelium(models, { ...GOOGLE_ROUTE, provider: ctx.providerId });
	},
	images: (ctx): ImageModel<"google-images">[] =>
		modelsDevImageModels(ctx.sources.modelsDev, "google")
			.filter((source) => source.status !== "deprecated")
			.filter((source) => source.apis.some((api) => api.protocol === "generate-content"))
			.map((source) => ({
				type: "image",
				id: source.id,
				name: source.name || source.id,
				api: "google-images",
				provider: "google",
				baseUrl: GOOGLE_ROUTE.baseUrl,
				input: source.imageInput ? ["text", "image"] : ["text"],
				output: source.textOutput ? ["text", "image"] : ["image"],
				cost: {
					input: source.cost.input || 0,
					output: source.cost.imageOutput ?? source.cost.output ?? 0,
					cacheRead: source.cost.cacheRead || 0,
					cacheWrite: source.cost.cacheWrite || 0,
				},
			})),
	classifiers: () => [{ ...GEMINI_DECISION_1_MODEL }],
	finalize: (model) =>
		withInputLimits(model, { maxRequestBytes: GOOGLE_MAX_REQUEST_BYTES, images: { maxPerRequest: 3600 } }),
});
