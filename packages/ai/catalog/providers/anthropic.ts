import {
	ANTHROPIC_IMAGE_INPUT_LIMITS,
	anthropicMaxImagesPerRequest,
	applyAnthropicAllowedFallbackModels,
} from "../../src/api/anthropic-catalog.ts";
import type { Model, ModelCost } from "../../src/types.ts";
import { addMissing, defineProvider, mergeCompat, mergeThinking, modelsDevModels, withInputLimits } from "../define.ts";
import {
	CLAUDE_55_THINKING_LEVELS,
	enableClaudeMidConvoEffort,
	supportsClaudeMidConvoChanges,
	supportsClaudeMidConvoEffort,
} from "../families/anthropic.ts";

const MODELS_WITH_1M_CONTEXT = new Set(["claude-opus-4-6", "claude-sonnet-4-6"]);
const MODELS_55 = new Set([
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-haiku-5-5",
	"claude-opus-5-6",
	"claude-sonnet-5-6",
]);

// Released 2026-11-09; models.dev does not list it for Anthropic yet.
// https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2
const CLAUDE_FABLE_5_2: Model<"anthropic-messages"> = {
	id: "claude-fable-5-2",
	name: "Claude Fable 5.2",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	provider: "anthropic",
	reasoning: true,
	input: ["text", "image", "document"],
	cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
	contextWindow: 1000000,
	maxTokens: 128000,
	// Without a models.dev entry the shared rule cannot tell; Fable rejects `thinking: {type: "disabled"}`.
	thinkingLevelMap: { off: null },
};

// The committed models.dev snapshot predates both 5.6 models and their always-on thinking metadata.
// https://platform.claude.com/docs/en/models/opus-5-6/overview
// https://platform.claude.com/docs/en/models/sonnet-5-6/overview
function claude56(family: "Opus" | "Sonnet", cost: ModelCost): Model<"anthropic-messages"> {
	return {
		id: `claude-${family.toLowerCase()}-5-6`,
		name: `Claude ${family} 5.6`,
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		provider: "anthropic",
		reasoning: true,
		input: ["text", "image", "document"],
		cost,
		contextWindow: 1000000,
		maxTokens: 128000,
		thinkingLevelMap: { ...CLAUDE_55_THINKING_LEVELS, off: null },
	};
}

export default defineProvider({
	id: "anthropic",
	models: (ctx) =>
		addMissing(
			modelsDevModels(ctx, "anthropic", {
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				map: (model) => {
					if (MODELS_55.has(model.id)) mergeThinking(model, CLAUDE_55_THINKING_LEVELS);
					if (MODELS_WITH_1M_CONTEXT.has(model.id)) model.contextWindow = 1000000;
					return model;
				},
			}),
			[
				CLAUDE_FABLE_5_2,
				claude56("Opus", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }),
				claude56("Sonnet", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }),
			],
		),
	finalize: (model) => {
		if (model.api !== "anthropic-messages") return;
		const messagesModel = model as Model<"anthropic-messages">;
		if (supportsClaudeMidConvoEffort(model.id)) enableClaudeMidConvoEffort(messagesModel);
		if (supportsClaudeMidConvoChanges(model.id)) {
			mergeCompat(messagesModel, { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true });
		}
		mergeCompat(messagesModel, { supportsStrictTools: true });
		// Ephemeral entries have a hard five-minute lifetime; `ttl: "1h"` extends
		// it to one hour. Proxies are annotated only after their lifetimes were
		// checked (github-copilot), so cache warming does not assume them.
		// https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching
		model.promptCache = { short: 300, long: 3600 };
		withInputLimits(model, {
			maxRequestBytes: 32 * 1024 * 1024,
			images: {
				...ANTHROPIC_IMAGE_INPUT_LIMITS,
				maxPerRequest: anthropicMaxImagesPerRequest(model.contextWindow),
			},
		});
	},
	finalizeAll: (models) => {
		applyAnthropicAllowedFallbackModels(models, supportsClaudeMidConvoEffort);
	},
});
