import type { AnyModel, Api, Model } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";

/**
 * GPT-6 models that reject `reasoning.effort: "none"`, so `off` thinking is unavailable.
 *
 * This module has no external runtime dependencies, so catalog pin refresh can import it before
 * workspace dependencies are installed.
 */
export const GPT_6_NO_NONE_EFFORT_MODEL_IDS: ReadonlySet<string> = new Set([
	"gpt-6-astra",
	"gpt-6.1-sol",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6.3-astra",
]);

export function stripOpenAiPrefix(modelId: string): string {
	return modelId.replace(/^(?:openai\/|(?:[a-z]+\.)?openai\.)/, "");
}

/** Default temperature support for OpenAI reasoning models, including IDs with provider prefixes. */
export function openAiTemperatureSupport(
	model: Pick<Model<Api>, "id" | "reasoning">,
): "effort-none" | false | undefined {
	// Non-reasoning models like gpt-5-chat send no effort. Leave their temperature support to the source.
	if (!model.reasoning) return undefined;
	const id = stripOpenAiPrefix(model.id);
	// The first GPT-5 models and o-series never accept temperature. Later models accept it
	// only with effort none, so models without a none effort still omit it.
	if (/^gpt-5(?:-|$)|^o[134](?:-|$)/.test(id)) return false;
	if (/^gpt-(?:5\.|6(?:[.-]|$))/.test(id)) return "effort-none";
	return undefined;
}

/**
 * Default OpenAI prompt-cache lifetimes (30m short, 12h long) and Responses request-image limits.
 * Owned here so catalog generation, hydration, and `pi.dev` remote overlays share one source of truth.
 */
export const OPENAI_EXPLICIT_PROMPT_CACHE_TTL = { short: 1800, long: 43200 } as const;
export const OPENAI_RESPONSES_INPUT_LIMITS = {
	maxRequestBytes: 512 * 1024 * 1024,
	images: { maxPerRequest: 1500 },
} as const;

export function normalizeOpenAIModel<TModel extends AnyModel>(model: TModel): TModel {
	if (!isModelType(model, "chat")) return model;
	const isDirectOpenAI = model.provider === "openai" && model.api === "openai-responses";
	const isCodex = model.provider === "openai-codex" && model.api === "openai-codex-responses";
	if (!isDirectOpenAI && !isCodex) return model;

	const needsPromptCache = isDirectOpenAI && model.cost.cacheWrite > 0 && model.promptCache === undefined;
	const supportsImages = model.input.includes("image");
	const needsBytes = supportsImages && model.inputLimits?.maxRequestBytes === undefined;
	const needsImages = supportsImages && model.inputLimits?.images?.maxPerRequest === undefined;
	if (!needsPromptCache && !needsBytes && !needsImages) return model;
	return {
		...model,
		...(needsPromptCache ? { promptCache: { ...OPENAI_EXPLICIT_PROMPT_CACHE_TTL } } : {}),
		...(needsBytes || needsImages
			? {
					inputLimits: {
						...model.inputLimits,
						...(needsBytes ? { maxRequestBytes: OPENAI_RESPONSES_INPUT_LIMITS.maxRequestBytes } : {}),
						...(needsImages
							? {
									images: {
										...model.inputLimits?.images,
										maxPerRequest: OPENAI_RESPONSES_INPUT_LIMITS.images.maxPerRequest,
									},
								}
							: {}),
					},
				}
			: {}),
	};
}
