import type { AnyModel, Api, Model, ModelCost, ModelCostRates, ModelCostTier } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";

/** OpenAI's API long-context input threshold above which API keys pay 2x input / 1.5x output. */
export const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD = 272000;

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

function isDefaultOpenAILongContextTier(cost: ModelCost, tier: ModelCostTier): boolean {
	const expected = openAILongContextTier(cost);
	return (
		tier.inputTokensAbove === expected.inputTokensAbove &&
		tier.input === expected.input &&
		tier.output === expected.output &&
		tier.cacheRead === expected.cacheRead &&
		tier.cacheWrite === expected.cacheWrite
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
	if (!model.reasoning) {
		return undefined;
	}
	const id = stripOpenAiPrefix(model.id);
	// The first GPT-5 models and o-series never accept temperature. Later models accept it
	// only with effort none, so models without a none effort still omit it.
	if (/^gpt-5(?:-|$)|^o[134](?:-|$)/.test(id)) {
		return false;
	}
	if (/^gpt-(?:5\.|6(?:[.-]|$))/.test(id)) {
		return "effort-none";
	}
	return undefined;
}

const OPENAI_RESPONSES_APIS: ReadonlySet<Api> = new Set([
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
]);

/** Default persistent-reasoning support for OpenAI Responses models, including IDs with provider prefixes. */
export function openAiPersistentModeSupport(model: Pick<Model<Api>, "id" | "api">): true | undefined {
	if (!OPENAI_RESPONSES_APIS.has(model.api)) {
		return undefined;
	}
	return stripOpenAiPrefix(model.id) === "gpt-6.3-astra" ? true : undefined;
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
 * Mark OpenAI's inherited >272K API long-context tier on runtime-ingested `openai` models so
 * Sign in with ChatGPT can omit it even after base-rate overrides or JSON serialization, while
 * leaving explicit `models.json` replacement tiers unmarked.
 * https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing
 */
export function tagInheritedOpenAILongContextTiers<TModel extends AnyModel>(model: TModel): TModel {
	if (!isModelType(model, "chat")) {
		return model;
	}
	if (model.provider !== "openai" || model.api !== "openai-responses") {
		return model;
	}
	const tiers = model.cost.tiers;
	const needsTag = (tier: ModelCostTier) =>
		!tier.inheritedOpenAILongContext && isDefaultOpenAILongContextTier(model.cost, tier);
	if (!Array.isArray(tiers) || !tiers.some(needsTag)) {
		return model;
	}
	const tagged = tiers.slice();
	for (const [index, tier] of tiers.entries()) {
		if (needsTag(tier)) {
			tagged[index] = { ...tier, inheritedOpenAILongContext: true };
		}
	}
	return {
		...model,
		cost: {
			...model.cost,
			tiers: tagged,
		},
	};
}

/**
 * Return `model` without OpenAI's inherited catalog >272K long-context tier, preserving any
 * explicit custom `cost.tiers` configured by the user (even when base rates were overridden
 * or the model was JSON-serialized).
 */
export function withoutInheritedOpenAILongContextTier<TModel extends Model<Api>>(model: TModel): TModel {
	const tiers = model.cost.tiers;
	if (!Array.isArray(tiers) || !tiers.some((tier) => tier.inheritedOpenAILongContext === true)) {
		return model;
	}
	const remaining = tiers.filter((tier) => tier.inheritedOpenAILongContext !== true);
	const { tiers: _tiers, ...flatCost } = model.cost;
	return {
		...model,
		cost: remaining.length > 0 ? { ...flatCost, tiers: remaining } : flatCost,
	};
}

function withoutCatalogDefaultLongContextTier<TModel extends Model<Api>>(model: TModel): TModel {
	const tiers = model.cost.tiers;
	if (!Array.isArray(tiers) || !tiers.some((tier) => isDefaultOpenAILongContextTier(model.cost, tier))) {
		return model;
	}
	const remaining = tiers.filter((tier) => !isDefaultOpenAILongContextTier(model.cost, tier));
	const { tiers: _tiers, ...flatCost } = model.cost;
	return {
		...model,
		cost: remaining.length > 0 ? { ...flatCost, tiers: remaining } : flatCost,
	};
}

function openAIInputLimits(model: Model<Api>): Model<Api>["inputLimits"] {
	if (!model.input.includes("image")) {
		return model.inputLimits;
	}
	const limits = model.inputLimits;
	const needsBytes = limits?.maxRequestBytes === undefined;
	const needsImages = limits?.images?.maxPerRequest === undefined;
	if (!needsBytes && !needsImages) {
		return limits;
	}
	return {
		...limits,
		...(needsBytes ? { maxRequestBytes: OPENAI_RESPONSES_INPUT_LIMITS.maxRequestBytes } : {}),
		...(needsImages
			? { images: { ...limits?.images, maxPerRequest: OPENAI_RESPONSES_INPUT_LIMITS.images.maxPerRequest } }
			: {}),
	};
}

export function normalizeOpenAIModel<TModel extends AnyModel>(model: TModel): TModel {
	if (!isModelType(model, "chat")) {
		return model;
	}
	const isDirectOpenAI = model.provider === "openai" && model.api === "openai-responses";
	const isCodex = model.provider === "openai-codex" && model.api === "openai-codex-responses";
	if (!isDirectOpenAI && !isCodex) {
		return model;
	}

	// ChatGPT sign-in / Codex usage does not apply OpenAI API's inherited >272K long-context tier,
	// even when an upstream pi.dev overlay still ships it.
	// https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing
	const baseModel = isCodex ? withoutCatalogDefaultLongContextTier(model) : model;
	return applyOpenAIDefaults(baseModel, isDirectOpenAI);
}

function applyOpenAIDefaults<TModel extends Model<Api>>(baseModel: TModel, isDirectOpenAI: boolean): TModel {
	const inputLimits = openAIInputLimits(baseModel);
	const needsPromptCache = isDirectOpenAI && baseModel.cost.cacheWrite > 0 && baseModel.promptCache === undefined;
	if (!needsPromptCache && inputLimits === baseModel.inputLimits) {
		return baseModel;
	}
	return {
		...baseModel,
		...(needsPromptCache ? { promptCache: { ...OPENAI_EXPLICIT_PROMPT_CACHE_TTL } } : {}),
		...(inputLimits === undefined ? {} : { inputLimits }),
	};
}
