import type { AnyModel, Api, Model, ModelCost, ModelCostTier } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";

/** OpenAI's API long-context input threshold above which API keys pay 2x input / 1.5x output. */
export const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD = 272000;

function roundCost(value: number): number {
	return Number(value.toFixed(6));
}

function isDefaultOpenAILongContextTier(cost: ModelCost, tier: ModelCostTier): boolean {
	return (
		tier.inputTokensAbove === OPENAI_LONG_CONTEXT_INPUT_THRESHOLD &&
		tier.input === roundCost(cost.input * 2) &&
		tier.output === roundCost(cost.output * 1.5) &&
		tier.cacheRead === roundCost(cost.cacheRead * 2) &&
		tier.cacheWrite === roundCost(cost.cacheWrite * 2)
	);
}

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

/**
 * Return `model` without OpenAI's inherited >272K long-context tier (2x input/cache, 1.5x output),
 * preserving any explicit custom tiers configured by the user.
 */
export function withoutOpenAIDefaultLongContextTier<TModel extends Model<Api>>(model: TModel): TModel {
	const tiers = model.cost.tiers;
	if (!tiers?.some((tier) => isDefaultOpenAILongContextTier(model.cost, tier))) return model;
	const remaining = tiers.filter((tier) => !isDefaultOpenAILongContextTier(model.cost, tier));
	const { tiers: _tiers, ...flatCost } = model.cost;
	return {
		...model,
		cost: remaining.length > 0 ? { ...flatCost, tiers: remaining } : flatCost,
	};
}

export function normalizeOpenAIModel<TModel extends AnyModel>(model: TModel): TModel {
	if (!isModelType(model, "chat")) return model;
	const isDirectOpenAI = model.provider === "openai" && model.api === "openai-responses";
	const isCodex = model.provider === "openai-codex" && model.api === "openai-codex-responses";
	if (!isDirectOpenAI && !isCodex) return model;

	// ChatGPT Codex subscription and extra-credit usage never apply OpenAI API's inherited >272K
	// long-context tier, even when an upstream pi.dev overlay still ships it.
	const baseModel = isCodex ? withoutOpenAIDefaultLongContextTier(model) : model;
	const strippedCodexTier = baseModel !== model;
	const needsPromptCache = isDirectOpenAI && baseModel.cost.cacheWrite > 0 && baseModel.promptCache === undefined;
	const supportsImages = baseModel.input.includes("image");
	const needsBytes = supportsImages && baseModel.inputLimits?.maxRequestBytes === undefined;
	const needsImages = supportsImages && baseModel.inputLimits?.images?.maxPerRequest === undefined;
	if (!strippedCodexTier && !needsPromptCache && !needsBytes && !needsImages) return model;
	return {
		...baseModel,
		...(needsPromptCache ? { promptCache: { ...OPENAI_EXPLICIT_PROMPT_CACHE_TTL } } : {}),
		...(needsBytes || needsImages
			? {
					inputLimits: {
						...baseModel.inputLimits,
						...(needsBytes ? { maxRequestBytes: OPENAI_RESPONSES_INPUT_LIMITS.maxRequestBytes } : {}),
						...(needsImages
							? {
									images: {
										...baseModel.inputLimits?.images,
										maxPerRequest: OPENAI_RESPONSES_INPUT_LIMITS.images.maxPerRequest,
									},
								}
							: {}),
					},
				}
			: {}),
	};
}
