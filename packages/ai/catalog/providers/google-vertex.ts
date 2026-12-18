import { defineProvider, modelsDevModels } from "../define.ts";
import { googleThinkingLevels } from "../families/google.ts";
import { GOOGLE_ALIAS_TARGETS } from "./google.ts";

export default defineProvider({
	id: "google-vertex",
	models: (ctx) =>
		modelsDevModels(ctx, "google-vertex", {
			api: "google-vertex",
			baseUrl: "https://{location}-aiplatform.googleapis.com",
			aliases: GOOGLE_ALIAS_TARGETS,
			recordReasoning: false,
			// The models.dev catalog also includes Claude, OpenAI, and other MaaS models
			// that do not use the @google/genai Gemini streaming path.
			include: (source) => source.id.startsWith("gemini-") && source.id !== "gemini-3.1-flash-lite-preview",
			map: (model, source) => {
				const thinkingLevelMap = googleThinkingLevels(model.id, source.reasoningOptions);
				return {
					...model,
					// GenerateContent HTTP payload limit, distinct from the per-attachment limit.
					// https://docs.cloud.google.com/gemini/platform/models/capabilities/video-understanding
					inputLimits: { maxRequestBytes: 500 * 1024 * 1024 },
					...(thinkingLevelMap ? { thinkingLevelMap } : {}),
					cost: {
						input: source.cost.input || 0,
						output: source.cost.output || 0,
						// models.dev reports Vertex cache_read/cache_write values for Gemini 2.5 Flash that
						// do not match the official Gemini API standard pricing table. pi only accounts
						// cachedContentTokenCount as cacheRead.
						cacheRead: model.id === "gemini-2.5-flash" ? 0.03 : source.cost.cacheRead || 0,
						cacheWrite: 0,
					},
				};
			},
		}),
});
