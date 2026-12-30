import { defineProvider, modelsDevModels } from "../define.ts";
import { addGeminiHelium, googleThinkingLevels } from "../families/google.ts";

const VERTEX_ROUTE = { api: "google-vertex", baseUrl: "https://{location}-aiplatform.googleapis.com" } as const;

export default defineProvider({
	id: "google-vertex",
	models: (ctx) => {
		const models = modelsDevModels(ctx, "google-vertex", {
			...VERTEX_ROUTE,
			recordReasoning: false,
			// The models.dev catalog also includes Claude, OpenAI, and other MaaS models
			// that do not use the @google/genai Gemini streaming path.
			include: (source) => source.id.startsWith("gemini-"),
			map: (model, source) => {
				const thinkingLevelMap = googleThinkingLevels(model.id, source.reasoningOptions);
				const { tiers, ...cost } = model.cost;
				return {
					...model,
					...(thinkingLevelMap ? { thinkingLevelMap } : {}),
					cost: {
						...cost,
						// pi only accounts cachedContentTokenCount as cacheRead.
						cacheWrite: 0,
						...(tiers && { tiers: tiers.map((tier) => ({ ...tier, cacheWrite: 0 })) }),
					},
				};
			},
		});
		return addGeminiHelium(models, { ...VERTEX_ROUTE, provider: ctx.providerId });
	},
	finalize: (model) => {
		// GenerateContent HTTP payload limit, distinct from the per-attachment limit.
		// https://docs.cloud.google.com/gemini/platform/models/capabilities/video-understanding
		model.inputLimits = { maxRequestBytes: 500 * 1024 * 1024 };
	},
});
