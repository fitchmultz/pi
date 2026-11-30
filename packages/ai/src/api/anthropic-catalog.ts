import type { AnthropicMessagesCompat, Api, Model } from "../types.ts";

/**
 * Anthropic server-side fallback targets allowed per primary model.
 * Kept in a leaf module without runtime dependencies so catalog generation and runtime
 * normalizers share one source of truth.
 */
export const ANTHROPIC_ALLOWED_FALLBACK_MODELS: Readonly<Record<string, readonly string[]>> = {
	"claude-fable-5": ["claude-opus-4-8", "claude-opus-5"],
	"claude-fable-5-2": ["claude-opus-4-8", "claude-opus-5"],
	"claude-opus-5": ["claude-opus-4-8"],
};

/**
 * Maximum images per request accepted by Anthropic Messages endpoints:
 * 100 for 200k-context models, 600 for 1M-context models.
 */
export function anthropicMaxImagesPerRequest(contextWindow: number): number {
	return contextWindow === 200000 ? 100 : 600;
}

/**
 * Hard per-image limits enforced by the Anthropic Messages API:
 * - 10 MiB base64 payload per image on the Claude API (5 MiB applies to Amazon Bedrock only)
 * - 8000x8000 px max dimensions (3000x3000 px when a request contains more than 20 images)
 * https://platform.claude.com/docs/en/build-with-claude/vision
 */
export const ANTHROPIC_IMAGE_INPUT_LIMITS = {
	maxBase64Bytes: 10 * 1024 * 1024,
	maxDimension: 8000,
	manyImagesThreshold: 20,
	manyImagesMaxDimension: 3000,
} as const;

/**
 * Populate `compat.allowedFallbackModels` for Anthropic Messages models in a provider catalog
 * from `ANTHROPIC_ALLOWED_FALLBACK_MODELS` and that provider's own fallback model pricing.
 */
export function applyAnthropicAllowedFallbackModels(
	models: readonly Model<Api>[],
	supportsMidConvoEffort: (modelId: string) => boolean,
): void {
	const modelsById = new Map<string, Model<"anthropic-messages">>();
	for (const model of models) {
		if (model.api === "anthropic-messages") {
			modelsById.set(model.id, model as Model<"anthropic-messages">);
		}
	}
	for (const [modelId, fallbackModelIds] of Object.entries(ANTHROPIC_ALLOWED_FALLBACK_MODELS)) {
		const model = modelsById.get(modelId);
		if (!model) continue;
		const compat = model.compat as AnthropicMessagesCompat | undefined;
		const compatibleFallbackModelIds = compat?.supportsMidConvoEffort
			? fallbackModelIds.filter(supportsMidConvoEffort)
			: fallbackModelIds;
		const allowedFallbackModels = compatibleFallbackModelIds.flatMap((fallbackModelId) => {
			const fallbackModel = modelsById.get(fallbackModelId);
			return fallbackModel
				? [{ provider: fallbackModel.provider, model: fallbackModel.id, cost: { ...fallbackModel.cost } }]
				: [];
		});
		if (allowedFallbackModels.length > 0) {
			model.compat = { ...compat, allowedFallbackModels };
		}
	}
}
