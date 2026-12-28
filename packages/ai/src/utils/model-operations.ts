import type { GoogleCompat } from "../providers/compat-schema.ts";
import type {
	AnyModel,
	Api,
	AssistantImages,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
	ImageApi,
	ImageModel,
	Model,
	ModelCostRates,
	ModelType,
	ModelTypeMap,
	Usage,
} from "../types.ts";
import { isGemini4OrLaterModelId } from "./gemini.ts";
import { ModelsError } from "./models-error.ts";

export { getGeminiVersion, isGemini4OrLaterModelId } from "./gemini.ts";

/** The type of a model. Models without `type` are chat models. */
export function getModelType(model: AnyModel): ModelType {
	return model.type ?? "chat";
}

/** Runtime-checked model type narrowing, including legacy chat models without `type`. */
export function isModelType<TType extends ModelType>(model: AnyModel, type: TType): model is ModelTypeMap[TType] {
	return getModelType(model) === type;
}

/**
 * Runtime-checked narrowing for dynamically looked-up models:
 *
 * ```ts
 * const model = models.getModel("anthropic", "claude-opus-5-5");
 * if (model && hasApi(model, "anthropic-messages")) {
 *   // model: Model<"anthropic-messages">, stream options fully typed
 * }
 * ```
 *
 * Non-chat models never match, even when their api id equals `api`.
 */
export function hasApi<TApi extends Api>(model: AnyModel, api: TApi): model is Model<TApi> {
	return isModelType(model, "chat") && model.api === api;
}

export function calculateCost(model: AnyModel, usage: Usage): Usage["cost"] {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	let rates: ModelCostRates = model.cost;
	let matchedThreshold = -1;
	for (const tier of model.cost.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}

	// Anthropic charges 2x base input for 1h cache writes; OpenAI charges 2.5x for 12h cache writes.
	const longWrite1h = usage.cacheWrite1h ?? 0;
	const longWrite12h = usage.cacheWrite12h ?? 0;
	const shortWrite = Math.max(0, usage.cacheWrite - longWrite1h - longWrite12h);
	// Image models price image tokens at `imageOutput` and the rest of output at `output`. Without the
	// provider's split, all output counts as image tokens: the image price never undercharges.
	const imageRate = model.cost.imageOutput;
	const imageTokens = imageRate === undefined ? 0 : Math.min(usage.output, usage.imageOutput ?? usage.output);
	usage.cost.input = (rates.input / 1000000) * usage.input;
	usage.cost.output = (rates.output * (usage.output - imageTokens) + (imageRate ?? 0) * imageTokens) / 1000000;
	usage.cost.cacheRead = (rates.cacheRead / 1000000) * usage.cacheRead;
	usage.cost.cacheWrite =
		(rates.cacheWrite * shortWrite + rates.input * 2 * longWrite1h + rates.input * 2.5 * longWrite12h) / 1000000;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	usage.cost.totalFromProvider = false;
	return usage.cost;
}

/** Whether the Interactions route accepts native mid-conversation system text. */
export function supportsGoogleInteractionsMidConvoSystemMessages(
	model: Model<"google-interactions">,
	compatOverride?: Pick<GoogleCompat, "supportsMidConvoSystemMessages">,
): boolean {
	return (
		compatOverride?.supportsMidConvoSystemMessages ??
		model.compat?.supportsMidConvoSystemMessages ??
		(model.provider !== "google-ai-ultra" && isGemini4OrLaterModelId(model.id))
	);
}

/** Whether the Interactions route accepts inline additions, removals, and redefinitions. */
export function supportsGoogleInteractionsMidConvoToolChanges(
	model: Model<"google-interactions">,
	compatOverride?: Pick<GoogleCompat, "supportsMidConvoSystemMessages" | "supportsMidConvoToolChanges">,
): boolean {
	if (!supportsGoogleInteractionsMidConvoSystemMessages(model, compatOverride)) return false;
	return (
		compatOverride?.supportsMidConvoToolChanges ??
		model.compat?.supportsMidConvoToolChanges ??
		(model.provider !== "google-ai-ultra" && isGemini4OrLaterModelId(model.id))
	);
}

export function assertChatModel(model: AnyModel): asserts model is Model<Api> {
	if (!isModelType(model, "chat")) {
		throw new ModelsError("provider", `Model ${model.provider}/${model.id} is not a chat model`);
	}
}

export function assertImageModel(model: AnyModel): asserts model is ImageModel<ImageApi> {
	if (!isModelType(model, "image")) {
		throw new ModelsError("provider", `Model ${model.provider}/${model.id} is not an image model`);
	}
}

export function assertClassifierModel(model: AnyModel): asserts model is ClassifierModel<ClassifierApi> {
	if (!isModelType(model, "classifier")) {
		throw new ModelsError("provider", `Model ${model.provider}/${model.id} is not a classifier model`);
	}
}

/** Rejects classifier images for models whose catalog entry does not accept image input. */
export function assertClassifierInputSupported(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
): void {
	if (context.images?.length && !model.input.includes("image")) {
		throw new ModelsError("provider", `Model ${model.provider}/${model.id} does not accept image input`);
	}
}

export function imageErrorResult(model: ImageModel<ImageApi>, error: unknown, aborted = false): AssistantImages {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: aborted ? "aborted" : "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

export function classifierErrorResult(
	model: ClassifierModel<ClassifierApi>,
	error: unknown,
	aborted = false,
): ClassifierResult {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		answers: {},
		stopReason: aborted ? "aborted" : "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}
