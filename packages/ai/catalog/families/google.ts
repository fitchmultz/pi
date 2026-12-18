// Google Gemini and Gemma models.

import type { ThinkingLevelMap } from "../../src/types.ts";
import { GEMINI_4_HELIUM_ID, GEMINI_HELIUM_ID } from "../../src/utils/gemini.ts";
import { addMissing, type ChatModel } from "../define.ts";
import { getEffortThinkingLevelMap } from "../reasoning.ts";
import type { ModelsDevReasoningOption } from "../sources/models-dev.ts";

// Helium launched after the pinned models.dev snapshot. Google AI Studio lists a numbered alias too.
// https://aistudio.google.com/docs/models/gemini-helium
// https://docs.cloud.google.com/gemini/platform/models/gemini/helium
export function addGeminiHelium(
	models: ChatModel[],
	route: Pick<ChatModel, "provider" | "api" | "baseUrl">,
): ChatModel[] {
	const helium: ChatModel = models.find((model) => model.id === GEMINI_HELIUM_ID) ?? {
		...route,
		id: GEMINI_HELIUM_ID,
		name: "Gemini Helium",
		input: ["text", "image", "audio", "video", "document"],
		reasoning: true,
		thinkingLevelMap: getEffortThinkingLevelMap([
			{ type: "effort", values: ["minimal", "low", "medium", "high", "xhigh"] },
		]),
		contextWindow: 1048576,
		maxTokens: 65536,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	};
	return addMissing(models, route.provider === "google" ? [helium, { ...helium, id: GEMINI_4_HELIUM_ID }] : [helium]);
}

function isGemma4Model(modelId: string): boolean {
	return /gemma-?4/.test(modelId.toLowerCase());
}

/** Gemini effort levels from models.dev, with a Gemma 4 fallback. */
export function googleThinkingLevels(
	modelId: string,
	reasoningOptions: readonly ModelsDevReasoningOption[] = [],
): ThinkingLevelMap | undefined {
	const effortMap = getEffortThinkingLevelMap(reasoningOptions);
	if (effortMap) return effortMap;
	if (isGemma4Model(modelId)) {
		return { off: null, minimal: "MINIMAL", low: null, medium: null, high: "HIGH" };
	}
	return undefined;
}
