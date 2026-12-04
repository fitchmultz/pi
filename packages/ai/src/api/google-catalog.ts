import type { GoogleCompat } from "../providers/compat-schema.ts";
import type { AnyModel, ModelPromptCache } from "../types.ts";
import { isGemini4OrLaterModelId, isModelType } from "../utils/model-operations.ts";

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
 * Gemini Developer API inline request payload limit (100 MiB).
 * Raised from 20 MB on 2026-01-08: https://aistudio.google.com/docs/changelog
 */
export const GOOGLE_MAX_REQUEST_BYTES = 100 * 1024 * 1024;

/**
 * Warming budget in seconds for Gemini 4's implicit prefix cache, not a provider guarantee.
 * On Cloudflare AI Gateway, Neon hit on four 60s replays but missed on the first 90s replay.
 */
export const GEMINI_4_PROMPT_CACHE: Readonly<ModelPromptCache> = { short: 75 };

/**
 * Gemini 4 Carbon and Argon support 65,536 output tokens on streaming requests,
 * matching Google Vertex; models.dev lists the 32,768 non-streaming REST cap.
 */
export const GOOGLE_STREAMING_MAX_OUTPUT_OVERRIDES: Readonly<Record<string, number>> = {
	"gemini-4-carbon": 65536,
	"gemini-4-argon": 65536,
};

/**
 * Apply canonical Gemini Developer API catalog corrections without overwriting
 * custom endpoints or limits. API selection is a runtime default; catalog
 * hydration preserves the published API for older consumers.
 */
export function normalizeGoogleModel(model: AnyModel, options?: { preserveApi?: boolean }): AnyModel {
	if (
		model.provider !== "google" ||
		!isModelType(model, "chat") ||
		(model.api !== "google-generative-ai" && model.api !== "google-interactions") ||
		model.baseUrl !== CANONICAL_GOOGLE_BASE_URL
	) {
		return model;
	}

	const streamingMaxTokens = GOOGLE_STREAMING_MAX_OUTPUT_OVERRIDES[model.id];
	const nextMaxTokens =
		streamingMaxTokens !== undefined && model.maxTokens === 32768 ? streamingMaxTokens : model.maxTokens;
	const currentMaxRequestBytes = model.inputLimits?.maxRequestBytes;
	const nextInputLimits =
		currentMaxRequestBytes === LEGACY_GOOGLE_MAX_REQUEST_BYTES
			? { ...model.inputLimits, maxRequestBytes: GOOGLE_MAX_REQUEST_BYTES }
			: model.inputLimits;
	const nextPromptCache =
		isGemini4OrLaterModelId(model.id) && model.promptCache === undefined
			? { ...GEMINI_4_PROMPT_CACHE }
			: model.promptCache;
	const api = !options?.preserveApi && model.id === GEMINI_4_NEON_ID ? "google-interactions" : model.api;
	// The API check above narrows to Google, but Model<Api> does not correlate api and compat.
	const currentCompat = model.compat as GoogleCompat | undefined;
	const compat =
		!options?.preserveApi &&
		api === "google-interactions" &&
		isGemini4OrLaterModelId(model.id) &&
		(currentCompat?.supportsMidConvoSystemMessages === undefined ||
			currentCompat?.supportsMidConvoToolChanges === undefined)
			? { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true, ...currentCompat }
			: currentCompat;

	if (
		api === model.api &&
		compat === model.compat &&
		nextMaxTokens === model.maxTokens &&
		nextInputLimits === model.inputLimits &&
		nextPromptCache === model.promptCache
	) {
		return model;
	}
	return {
		...model,
		api,
		...(compat !== undefined ? { compat } : {}),
		maxTokens: nextMaxTokens,
		...(nextInputLimits ? { inputLimits: nextInputLimits } : {}),
		...(nextPromptCache !== undefined ? { promptCache: nextPromptCache } : {}),
	};
}
