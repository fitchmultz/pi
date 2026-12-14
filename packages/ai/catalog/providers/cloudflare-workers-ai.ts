import {
	CLOUDFLARE_FLASH_1214_ROUTES,
	CLOUDFLARE_WORKERS_AI_BASE_URL,
	CLOUDFLARE_WORKERS_AI_REST_BASE_URL,
	normalizeCloudflareModel,
} from "../../src/api/cloudflare.ts";
import type { ClassifierModel, Model } from "../../src/types.ts";
import { addMissing, defineProvider, modelsDevModels } from "../define.ts";

// Shared by live generation and hydration of older pinned catalogs.
export const WORKERS_AI_COMPAT = {
	"cloudflare-workers-ai": { supportsStore: false, supportsStrictMode: true, supportsLongCacheRetention: false },
	"cloudflare-ai-gateway": {
		supportsStore: false,
		supportsReasoningEffort: false,
		maxTokensField: "max_tokens",
		supportsLongCacheRetention: false,
	},
} as const;

// Cloudflare launched before models.dev listed either route.
// https://developers.cloudflare.com/workers-ai/models/deepseek-v4.1-flash-1214/
export function workersAiFlash1214(provider: keyof typeof CLOUDFLARE_FLASH_1214_ROUTES): Model<"openai-completions"> {
	return {
		...CLOUDFLARE_FLASH_1214_ROUTES[provider],
		name: "DeepSeek V4.1 Flash 1214",
		provider,
		api: "openai-completions",
		input: ["text", "image"],
		reasoning: true,
		contextWindow: 1048576,
		// DeepSeek's /models reports 384 Ki output tokens; Workers AI accepts the same limit.
		maxTokens: 393216,
		cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
		compat: { ...WORKERS_AI_COMPAT[provider], sendSessionAffinityHeaders: true },
	};
}

function classifier(
	id: string,
	name: string,
	input: number,
	contextWindow: number,
	imageInput: "images" | "assets",
): ClassifierModel<"cloudflare-workers-ai-system-one"> {
	return {
		type: "classifier",
		id,
		name,
		api: "cloudflare-workers-ai-system-one",
		provider: "cloudflare-workers-ai",
		baseUrl: CLOUDFLARE_WORKERS_AI_REST_BASE_URL,
		input: ["text", "image"],
		cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		compat: { imageInput },
	};
}

// Workers AI has no unauthenticated catalog, so its System One models are listed here from
// Cloudflare's model pages.
const CLASSIFIER_MODELS = [
	// Cloudflare-hosted Clef decision models. They take up to four PNG, JPEG, or WebP images as data URLs.
	// Clef Omni also takes audio and video, which classifier contexts do not carry.
	// Pricing and context: https://developers.cloudflare.com/workers-ai/models/clef/,
	// https://developers.cloudflare.com/workers-ai/models/clef-flash/,
	// and https://developers.cloudflare.com/workers-ai/models/clef-omni/
	classifier("@cf/cloudflare/clef", "Clef", 0.24, 65536, "images"),
	classifier("@cf/cloudflare/clef-flash", "Clef Flash", 0.038, 24576, "images"),
	classifier("@cf/cloudflare/clef-omni", "Clef Omni", 0.15, 64000, "images"),
	// TypeSafe's Jev models take PNG and JPEG images as System One assets.
	// https://developers.cloudflare.com/ai/models/typesafe/jev/ (jev-latest)
	// and https://developers.cloudflare.com/ai/models/typesafe/jev-1.14.0/
	classifier("typesafe/jev", "Jev", 0.042, 32000, "assets"),
	classifier("typesafe/jev-1.14.0", "Jev 1.14", 0.042, 32000, "assets"),
];

// These models reject null content when an assistant message contains only tool calls.
const NON_NULL_ASSISTANT_CONTENT_MODELS = new Set([
	"@cf/ibm-granite/granite-4.0-h-micro",
	"@cf/meta/llama-3.3-70b-instruct-fp8-fast",
	"@cf/openai/gpt-oss-120b",
	"@cf/openai/gpt-oss-20b",
]);

export default defineProvider({
	id: "cloudflare-workers-ai",
	models: (ctx) => {
		const models = modelsDevModels(ctx, "cloudflare-workers-ai", {
			api: "openai-completions",
			baseUrl: CLOUDFLARE_WORKERS_AI_BASE_URL,
			compat: { sendSessionAffinityHeaders: true },
			map(model) {
				if (NON_NULL_ASSISTANT_CONTENT_MODELS.has(model.id)) {
					model.compat = { ...model.compat, requiresNonNullAssistantContent: true };
				}
				return model;
			},
		});
		return addMissing(models, [workersAiFlash1214("cloudflare-workers-ai")]);
	},
	finalize: (model) => {
		Object.assign(model, normalizeCloudflareModel(model));
	},
	classifiers: () => CLASSIFIER_MODELS,
	compat: { "openai-completions": WORKERS_AI_COMPAT["cloudflare-workers-ai"] },
});
