import type { AnyModel, Api, Model, ModelCost, ModelCostRates, ModelCostTier } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";

/** OpenAI's API long-context input threshold above which API keys pay 2x input / 1.5x output. */
export const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD = 272000;

// Keep current OpenAI prices authoritative until models.dev and passthrough catalogs catch up.
// https://developers.openai.com/api/docs/pricing
export const OPENAI_STANDARD_COSTS: Record<string, ModelCost> = {
	"gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
	"gpt-5.6-sol": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
	"gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
	"gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
	"gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
	"gpt-6-sol": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
	"gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	"gpt-6.1-terra": { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
	"gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	"gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	"gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
};

// Bundled base rates for all direct OpenAI models that carry OpenAI's default >272K tier, so
// base-rate-only models.json overrides still recognize and strip the inherited catalog tier.
const OPENAI_DEFAULT_LONG_CONTEXT_BASE_COSTS: Record<string, ModelCostRates> = {
	"gpt-5.4": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
	"gpt-5.4-pro": { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
	"gpt-5.5": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
	"gpt-5.5-pro": { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
	...OPENAI_STANDARD_COSTS,
};

function roundCost(value: number): number {
	return Number(value.toFixed(6));
}

/** Canonical OpenAI API >272K long-context tier (2x input/cache, 1.5x output). */
export function openAILongContextTier(cost: ModelCostRates): ModelCostTier {
	return {
		inputTokensAbove: OPENAI_LONG_CONTEXT_INPUT_THRESHOLD,
		input: roundCost(cost.input * 2),
		output: roundCost(cost.output * 1.5),
		cacheRead: roundCost(cost.cacheRead * 2),
		cacheWrite: roundCost(cost.cacheWrite * 2),
	};
}

function tiersEqual(a: ModelCostTier, b: ModelCostTier): boolean {
	return (
		a.inputTokensAbove === b.inputTokensAbove &&
		a.input === b.input &&
		a.output === b.output &&
		a.cacheRead === b.cacheRead &&
		a.cacheWrite === b.cacheWrite
	);
}

function isDefaultOpenAILongContextTier(model: Pick<Model<Api>, "id" | "cost">, tier: ModelCostTier): boolean {
	if (tiersEqual(tier, openAILongContextTier(model.cost))) return true;
	const catalogBase = OPENAI_DEFAULT_LONG_CONTEXT_BASE_COSTS[model.id];
	return catalogBase !== undefined && tiersEqual(tier, openAILongContextTier(catalogBase));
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
 * Return `model` without OpenAI's default >272K long-context tier (matching either the model's own
 * rates or its bundled catalog base rates), preserving explicit custom tiers at any threshold.
 * ChatGPT sign-in / Codex usage does not apply OpenAI API's >272K long-context multiplier.
 * https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing
 */
export function withoutOpenAIDefaultLongContextTier<TModel extends Model<Api>>(model: TModel): TModel {
	const tiers = model.cost.tiers;
	if (!tiers?.some((tier) => isDefaultOpenAILongContextTier(model, tier))) return model;
	const remaining = tiers.filter((tier) => !isDefaultOpenAILongContextTier(model, tier));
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

	// ChatGPT sign-in / Codex usage does not apply OpenAI API's default >272K long-context tier,
	// even when an upstream pi.dev overlay still ships it.
	// https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing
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
