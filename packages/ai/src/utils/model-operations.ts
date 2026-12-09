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
	ModelType,
	ModelTypeMap,
} from "../types.ts";
import { ModelsError } from "./models-error.ts";

/** The type of a model. Models without `type` are chat models. */
export function getModelType(model: AnyModel): ModelType {
	return model.type ?? "chat";
}

/** Runtime-checked model type narrowing, including legacy chat models without `type`. */
export function isModelType<TType extends ModelType>(model: AnyModel, type: TType): model is ModelTypeMap[TType] {
	return getModelType(model) === type;
}

/** Read the Gemini version from an ID, including IDs with a host or vendor prefix (#12321). */
export function getGeminiVersion(modelId: string): { major: number; minor: number } | undefined {
	const match = modelId.toLowerCase().match(/gemini(?:-live)?-(\d+)(?:\.(\d+))?/);
	if (!match) return undefined;
	return {
		major: Number.parseInt(match[1], 10),
		minor: match[2] ? Number.parseInt(match[2], 10) : 0,
	};
}

/** Whether the model ID identifies Gemini 4 or later, including prefixed and minor-version IDs. */
export function isGemini4OrLaterModelId(modelId: string): boolean {
	return (getGeminiVersion(modelId)?.major ?? 0) >= 4;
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
