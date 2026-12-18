import type { Model } from "../../src/types.ts";
import {
	type ChatModel,
	defineProvider,
	mergeCompat,
	mergeThinking,
	modelsDevModels,
	type ProviderContext,
} from "../define.ts";
import { isKimiK3FamilyId, KIMI_K3_COST, KIMI_K3_OPENAI_COMPAT, KIMI_OPENAI_COMPAT } from "../families/kimi.ts";

const ALWAYS_THINKING_MODEL_IDS = new Set(["kimi-k2.7-code", "kimi-k2.7-code-highspeed"]);
// Kimi K2.6/K2.7 accept system text after the conversation starts but reject
// tool-bearing system messages.
const TEXT_ONLY_MID_CONVO_MODEL_IDS = new Set(["kimi-k2.6", ...ALWAYS_THINKING_MODEL_IDS]);

export function moonshotModels(ctx: ProviderContext, source: string, baseUrl: string) {
	return modelsDevModels(ctx, source, {
		api: "openai-completions",
		baseUrl,
		map: (model, source): Model<"openai-completions"> => {
			const isKimiK3 = isKimiK3FamilyId(model.id);
			// https://platform.kimi.ai/docs/guide/use-kimi-vision-model
			if (isKimiK3 && source.videoInput) {
				model.input.push("video");
				model.inputLimits = { maxRequestBytes: 100 * 1024 * 1024 };
			}
			return {
				...model,
				reasoning: isKimiK3 || source.reasoning,
				// kimi-k3 is pinned to the USD rates on https://platform.kimi.ai/docs/pricing/chat for both
				// Moonshot providers. The other models use models.dev, whose cache_write for the K3
				// family is the five-minute cache-write rate published there.
				cost:
					model.id === "kimi-k3"
						? { ...KIMI_K3_COST }
						: {
								input: source.cost.input || 0,
								output: source.cost.output || 0,
								cacheRead: source.cost.cacheRead || 0,
								cacheWrite: source.cost.cacheWrite || 0,
							},
				compat: { ...(isKimiK3 ? KIMI_K3_OPENAI_COMPAT : KIMI_OPENAI_COMPAT) },
			};
		},
	});
}

export const MOONSHOT_COMPLETIONS_COMPAT = {
	supportsStore: false,
	supportsReasoningEffort: false,
	maxTokensField: "max_tokens",
} as const;

export function finalizeMoonshotModel(model: ChatModel): void {
	if (ALWAYS_THINKING_MODEL_IDS.has(model.id)) {
		// Kimi K2.7 Code is always-thinking. Official docs say
		// `thinking: { type: "disabled" }` is rejected, and callers can omit
		// the thinking parameter to use the enabled default.
		mergeThinking(model, { off: null });
	}
	const isKimiK3 = isKimiK3FamilyId(model.id);
	if (isKimiK3 || TEXT_ONLY_MID_CONVO_MODEL_IDS.has(model.id)) {
		mergeCompat(model as Model<"openai-completions">, {
			supportsMidConvoSystemMessages: true,
			// The Kimi K3 family also accepts tool-bearing system messages.
			...(isKimiK3 ? { supportsMidConvoToolAdditions: true } : {}),
		});
	}
}

export default defineProvider({
	id: "moonshotai",
	models: (ctx) => moonshotModels(ctx, "moonshotai", "https://api.moonshot.ai/v1"),
	compat: { "openai-completions": MOONSHOT_COMPLETIONS_COMPAT },
	finalize: finalizeMoonshotModel,
});
