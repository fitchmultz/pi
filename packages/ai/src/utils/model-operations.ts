import type { GoogleCompat } from "../providers/compat-schema.ts";
import type {
	AnyModel,
	Api,
	AssistantImages,
	AssistantMessage,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierResult,
	ImageApi,
	ImageModel,
	Model,
	ModelCostRates,
	ModelInputModality,
	ModelType,
	ModelTypeMap,
	ProviderSummaryScope,
	SystemMessage,
	Usage,
} from "../types.ts";
import { isGemini4OrLaterModelId } from "./gemini.ts";
import { ModelsError } from "./models-error.ts";

export { getGeminiVersion, isGemini4OrLaterModelId } from "./gemini.ts";

/** Keep only the route decision for synchronous controls, never the credential. */
export function chatGPTSignInRoute(apiKey: string | undefined, baseUrl?: string): (model: Model<Api>) => boolean {
	const accessToken = apiKey !== undefined && !apiKey.startsWith("sk-");
	return (model) =>
		accessToken && model.provider === "openai" && (baseUrl || model.baseUrl) === "https://api.openai.com/v1";
}

/** Direct OpenAI requests with non-sk credentials use Sign in with ChatGPT. */
export function isChatGPTSignIn(model: Model<Api>, apiKey: string | undefined): boolean {
	return chatGPTSignInRoute(apiKey)(model);
}

const originalChatGPTSignInInputs = new WeakMap<
	readonly ModelInputModality[],
	{ original: ModelInputModality[]; projected: readonly ModelInputModality[] }
>();

function isChatGPTSignInSupportedInput(modality: ModelInputModality): boolean {
	return modality !== "audio" && modality !== "video";
}

/**
 * Strip input modalities rejected by Sign in with ChatGPT (`audio`, `video`), or restore the
 * original declared `input` when `signIn` is false for an unmodified array narrowed by this helper.
 * https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 */
export function chatGPTSignInModel<T extends AnyModel>(model: T, signIn = true): T {
	if (signIn === false) {
		const saved = originalChatGPTSignInInputs.get(model.input);
		return saved &&
			model.input.length === saved.projected.length &&
			model.input.every((modality, index) => modality === saved.projected[index])
			? { ...model, input: saved.original }
			: model;
	}
	if (model.input.every(isChatGPTSignInSupportedInput)) return model;
	const input = model.input.filter(isChatGPTSignInSupportedInput);
	originalChatGPTSignInInputs.set(input, { original: model.input, projected: [...input] });
	return { ...model, input };
}

/** Hosted and client clocks use the same rolling window. */
export const OPENAI_PERSISTENT_DEADLINE = "24h" as const;
export const OPENAI_PERSISTENT_BUDGET_MS = 86_400_000;
export const OPENAI_PERSISTENT_REFRESH_MS = 43_200_000;

/** Whether the selected Responses route supports persistent reasoning. */
export function supportsPersistentMode(model: Model<Api>): boolean {
	return (
		(hasApi(model, "openai-responses") ||
			hasApi(model, "openai-codex-responses") ||
			hasApi(model, "azure-openai-responses")) &&
		model.compat?.supportsPersistentMode === true
	);
}

/** Continuations do not necessarily repeat the deadline item that started the hosted window. */
export function isHostedPersistentReply(reply: AssistantMessage): boolean {
	return (
		reply.stopReason !== "error" &&
		reply.stopReason !== "aborted" &&
		(reply.providerThinkingLevel === "persistent" ||
			reply.persistentDeadline !== undefined ||
			reply.openaiResponsesReplay?.timingItems.some(({ item }) => item.type === "reasoning_deadline") === true)
	);
}

/** A hosted clock can only be introduced before the first reply and cannot be removed mid-window. */
export function persistentHistory(
	model: Model<Api>,
	messages: readonly { role: string }[],
): "fresh" | "fixed" | "hosted" {
	let fixed = false;
	for (const message of messages) {
		if (message.role === "system") {
			const windows = (message as SystemMessage).hostedPersistentModels;
			if (windows?.some((w) => w.provider === model.provider && w.api === model.api && w.model === model.id))
				return "hosted";
		}
		if (message.role !== "assistant") continue;
		const reply = message as AssistantMessage;
		if (
			reply.provider !== model.provider ||
			reply.api !== model.api ||
			reply.model !== model.id ||
			reply.stopReason === "error" ||
			reply.stopReason === "aborted"
		)
			continue;
		if (isHostedPersistentReply(reply)) return "hosted";
		fixed = true;
	}
	return fixed ? "fixed" : "fresh";
}

/**
 * Whether a `providerSummary` request to this model returns a summary block that later requests
 * can send (see `StreamOptions.providerSummary`). True for Anthropic Messages models whose
 * thinking blocks are bound to the conversation before them (the models pi sends per-message
 * effort to) on routes that take system messages and tool changes inside the conversation, and for
 * OpenAI Responses models (`openai-responses`, `openai-codex-responses`, `azure-openai-responses`)
 * with mid-conversation effort, system messages, and `additional_tools`. A block is readable only
 * below an unchanged leading system message and tool list; without those capabilities pi folds
 * every later change into them.
 */
export function supportsProviderSummary(model: Model<Api>): boolean {
	if (hasApi(model, "anthropic-messages")) {
		return (
			model.compat?.supportsMidConvoEffort === true &&
			model.compat.supportsMidConvoSystemMessages === true &&
			model.compat.supportsMidConvoToolChanges === true
		);
	}
	return supportsResponsesSummary(model);
}

function supportsResponsesSummary(model: Model<Api>): boolean {
	if (
		hasApi(model, "openai-responses") ||
		hasApi(model, "openai-codex-responses") ||
		hasApi(model, "azure-openai-responses")
	) {
		return (
			model.compat?.supportsMidConvoEffort === true &&
			model.compat.supportsMidConvoSystemMessages === true &&
			model.compat.supportsAdditionalTools === true
		);
	}
	return false;
}

/** Which messages to summarize, or undefined when this route cannot replay a block. */
export function getProviderSummaryScope(model: Model<Api>): ProviderSummaryScope | undefined {
	if (!supportsProviderSummary(model)) {
		return undefined;
	}
	return model.api === "anthropic-messages" ? "prefix" : "window";
}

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

/**
 * Whether mid-conversation system updates are rendered inline inside `contents` instead of
 * folding them into `systemInstruction`. Gemini 4 relies on implicit prefix caching across
 * `systemInstruction`, `tools`, and `contents`, so mutating `systemInstruction` mid-session
 * invalidates the entire cached prefix.
 * `compat.supportsMidConvoSystemMessages` overrides the model ID detection.
 */
export function supportsGoogleMidConvoSystemMessages<T extends "google-generative-ai" | "google-vertex">(
	model: Model<T>,
): boolean {
	return model.compat?.supportsMidConvoSystemMessages ?? isGemini4OrLaterModelId(model.id);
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

/**
 * How a chat model accepts mid-conversation tool changes without rewriting the leading
 * request-level tool list and invalidating the prompt prefix cache:
 * - `"changes"`: supports adding, updating, and removing tools inline in the transcript.
 * - `"additions"`: supports adding tools mid-conversation without rewriting prior tools.
 * - `"none"`: mutating tools rewrites the top-level request tool list.
 */
export type MidConvoToolSupport = "none" | "additions" | "changes";

export interface MidConvoToolSupportCompat {
	supportsMidConvoSystemMessages?: boolean;
	supportsMidConvoToolChanges?: boolean;
	supportsMidConvoToolAdditions?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
}

function hasResponsesApi(model: AnyModel) {
	return (
		hasApi(model, "openai-responses") ||
		hasApi(model, "openai-codex-responses") ||
		hasApi(model, "azure-openai-responses")
	);
}

/**
 * Whether `model` supports cache-preserving mid-conversation tool additions or changes.
 * Provider adapters that resolve derived compat flags pass their resolved compat as `compatOverride`.
 */
export function getMidConvoToolSupport(
	model: AnyModel | undefined,
	compatOverride?: MidConvoToolSupportCompat,
): MidConvoToolSupport {
	if (!model || !isModelType(model, "chat")) return "none";
	if (hasApi(model, "google-interactions")) {
		return supportsGoogleInteractionsMidConvoToolChanges(model, compatOverride) ? "changes" : "none";
	}
	if (hasApi(model, "anthropic-messages")) {
		const flag = (key: "supportsMidConvoSystemMessages" | "supportsMidConvoToolChanges") =>
			(compatOverride?.[key] ?? model.compat?.[key]) === true;
		return flag("supportsMidConvoSystemMessages") && flag("supportsMidConvoToolChanges") ? "changes" : "none";
	}
	if (hasResponsesApi(model)) {
		const flag = (key: "supportsMidConvoSystemMessages" | "supportsAdditionalTools" | "supportsToolSearch") =>
			(compatOverride?.[key] ?? model.compat?.[key]) === true;
		if (flag("supportsMidConvoSystemMessages") && flag("supportsAdditionalTools")) {
			return "changes";
		}
		return flag("supportsToolSearch") ? "additions" : "none";
	}
	if (hasApi(model, "openai-completions")) {
		const flag = (
			key: "supportsMidConvoSystemMessages" | "supportsMidConvoToolChanges" | "supportsMidConvoToolAdditions",
		) => (compatOverride?.[key] ?? model.compat?.[key]) === true;
		if (!flag("supportsMidConvoSystemMessages")) return "none";
		if (flag("supportsMidConvoToolChanges")) return "changes";
		if (flag("supportsMidConvoToolAdditions")) return "additions";
		return "none";
	}
	return "none";
}

/** A custom transport or pi-messages relay has no known wire projection here. */
export function getContextSystemSupport(model: Model<Api> | undefined): boolean | undefined {
	if (!model) return undefined;
	if (hasApi(model, "google-interactions")) return supportsGoogleInteractionsMidConvoSystemMessages(model);
	if (hasApi(model, "google-generative-ai") || hasApi(model, "google-vertex")) {
		return supportsGoogleMidConvoSystemMessages(model);
	}
	if (
		hasResponsesApi(model) ||
		hasApi(model, "openai-completions") ||
		hasApi(model, "anthropic-messages") ||
		hasApi(model, "mistral-conversations")
	) {
		return model.compat?.supportsMidConvoSystemMessages === true;
	}
	return hasApi(model, "bedrock-converse-stream") ? false : undefined;
}

/** Responses collapses all system messages before placing tool-search additions. */
export function getContextToolSupport(model: Model<Api> | undefined): MidConvoToolSupport | undefined {
	const inline = getContextSystemSupport(model);
	if (inline === undefined) return undefined;
	return inline ? getMidConvoToolSupport(model) : "none";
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
