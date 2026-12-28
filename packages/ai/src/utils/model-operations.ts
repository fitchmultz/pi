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
	ModelType,
	ModelTypeMap,
	ProviderSummaryScope,
	SystemMessage,
} from "../types.ts";
import { isGemini4OrLaterModelId } from "./gemini.ts";
import { ModelsError } from "./models-error.ts";

export { getGeminiVersion, isGemini4OrLaterModelId } from "./gemini.ts";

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
