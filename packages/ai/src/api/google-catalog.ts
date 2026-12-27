import type { AnyModel, Model } from "../types.ts";
import { isGemini4OrLaterModelId, isModelType } from "../utils/model-operations.ts";
import { GOOGLE_MAX_REQUEST_BYTES } from "../utils/request-limits.ts";

export { GOOGLE_MAX_REQUEST_BYTES };

export {
	getGeminiVersion,
	isGemini4OrLaterModelId,
	supportsGoogleInteractionsMidConvoSystemMessages,
	supportsGoogleInteractionsMidConvoToolChanges,
} from "../utils/model-operations.ts";

const CANONICAL_GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const LEGACY_GOOGLE_MAX_REQUEST_BYTES = 20 * 1024 * 1024;
export const GEMINI_4_NEON_ID = "gemini-4-neon";

/**
 * Gemini 4 Carbon and Argon support 65,536 output tokens on streaming requests,
 * matching Google Vertex; models.dev lists the 32,768 non-streaming REST cap.
 */
export const GOOGLE_STREAMING_MAX_OUTPUT_OVERRIDES: Readonly<Record<string, number>> = {
	"gemini-4-carbon": 65536,
	"gemini-4-argon": 65536,
};

type GoogleModel = Model<"google-generative-ai" | "google-interactions">;
function isCanonicalGoogleModel(model: AnyModel): model is GoogleModel {
	return (
		model.provider === "google" &&
		isModelType(model, "chat") &&
		(model.api === "google-generative-ai" || model.api === "google-interactions") &&
		model.baseUrl === CANONICAL_GOOGLE_BASE_URL
	);
}

function googleCompat(current: GoogleModel["compat"], useInteractions: boolean): GoogleModel["compat"] {
	if (
		useInteractions &&
		(current?.supportsMidConvoSystemMessages === undefined || current.supportsMidConvoToolChanges === undefined)
	) {
		return { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true, ...current };
	}
	return current;
}
function googleLimits(model: GoogleModel): GoogleModel["inputLimits"] {
	return model.inputLimits?.maxRequestBytes === LEGACY_GOOGLE_MAX_REQUEST_BYTES
		? { ...model.inputLimits, maxRequestBytes: GOOGLE_MAX_REQUEST_BYTES }
		: model.inputLimits;
}
function googleStreamingMaxTokens(model: GoogleModel): number {
	return model.maxTokens === 32768
		? (GOOGLE_STREAMING_MAX_OUTPUT_OVERRIDES[model.id] ?? model.maxTokens)
		: model.maxTokens;
}

/**
 * Apply canonical Gemini Developer API catalog corrections without overwriting
 * custom endpoints or limits. API selection is a runtime default; catalog
 * hydration preserves the published API for older consumers.
 */
export function normalizeGoogleModel(model: AnyModel, options?: { preserveApi?: boolean }): AnyModel {
	if (!isCanonicalGoogleModel(model)) {
		return model;
	}

	const nextMaxTokens = googleStreamingMaxTokens(model);
	const nextInputLimits = googleLimits(model);
	const { preserveApi } = options ?? {};
	const useInteractions = preserveApi !== true && isGemini4OrLaterModelId(model.id);
	const api = useInteractions ? "google-interactions" : model.api;
	const compat = googleCompat(model.compat, useInteractions);

	return applyGoogleDefaults(model, api, compat, nextMaxTokens, nextInputLimits);
}

function applyGoogleDefaults(
	model: GoogleModel,
	api: GoogleModel["api"],
	compat: GoogleModel["compat"],
	nextMaxTokens: number,
	nextInputLimits: GoogleModel["inputLimits"],
): GoogleModel {
	if (
		api === model.api &&
		compat === model.compat &&
		nextMaxTokens === model.maxTokens &&
		nextInputLimits === model.inputLimits
	) {
		return model;
	}
	return {
		...model,
		api,
		...(compat !== undefined ? { compat } : {}),
		maxTokens: nextMaxTokens,
		...(nextInputLimits ? { inputLimits: nextInputLimits } : {}),
	};
}
