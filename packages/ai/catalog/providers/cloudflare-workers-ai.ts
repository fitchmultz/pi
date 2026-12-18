import {
	CLOUDFLARE_FLASH_1214_ROUTES,
	CLOUDFLARE_WORKERS_AI_BASE_URL,
	CLOUDFLARE_WORKERS_AI_REST_BASE_URL,
	normalizeCloudflareModel,
} from "../../src/api/cloudflare.ts";
import type { ClassifierModel, Model } from "../../src/types.ts";
import { addMissing, defineProvider, modelsDevClassifiers, modelsDevModels, type ProviderContext } from "../define.ts";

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

// TypeSafe's Jev models on Workers AI, which models.dev does not list: Workers AI has no unauthenticated
// catalog, so they come from Cloudflare's model pages. They take PNG and JPEG images as System One assets.
// https://developers.cloudflare.com/ai/models/typesafe/jev/ (jev-latest)
// and https://developers.cloudflare.com/ai/models/typesafe/jev-1.14.0/
function jev(id: string, name: string): ClassifierModel<"cloudflare-workers-ai-system-one"> {
	return {
		type: "classifier",
		id,
		name,
		api: "cloudflare-workers-ai-system-one",
		provider: "cloudflare-workers-ai",
		baseUrl: CLOUDFLARE_WORKERS_AI_REST_BASE_URL,
		input: ["text", "image"],
		cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32000,
		compat: { imageInput: "assets" },
	};
}

const JEV_MODELS: ClassifierModel<"cloudflare-workers-ai-system-one">[] = [
	jev("typesafe/jev", "Jev"),
	jev("typesafe/jev-1.14.0", "Jev 1.14"),
];

// Images per request each Clef model accepts, which models.dev does not carry: `images.maxItems` in the
// model pages' input schema. Clef Omni also takes audio and video, which classifier contexts do not carry.
// https://developers.cloudflare.com/workers-ai/models/clef-2/, https://developers.cloudflare.com/workers-ai/models/clef/,
// https://developers.cloudflare.com/workers-ai/models/clef-flash/, https://developers.cloudflare.com/workers-ai/models/clef-omni/
const CLEF_MAX_IMAGES: Record<string, number> = {
	"@cf/cloudflare/clef-2": 32,
	"@cf/cloudflare/clef": 4,
	"@cf/cloudflare/clef-flash": 4,
	"@cf/cloudflare/clef-omni": 4,
};

/** Clef models from models.dev. They take PNG, JPEG, or WebP images as an `images` list of data URLs. */
function clefModels(ctx: ProviderContext): ClassifierModel<"cloudflare-workers-ai-system-one">[] {
	return modelsDevClassifiers(ctx, "cloudflare-workers-ai", {
		api: "cloudflare-workers-ai-system-one",
		protocol: "workers-ai-run",
		// models.dev lists the full /ai/run URL; the API appends "run" itself.
		baseUrl: CLOUDFLARE_WORKERS_AI_REST_BASE_URL,
		compat: { imageInput: "images" },
		map(model) {
			// Other decision models on Workers AI may take images in another form.
			if (!model.id.startsWith("@cf/cloudflare/clef")) return undefined;
			// models.dev lists 65,536; Cloudflare's page lists 64,000.
			if (model.id === "@cf/cloudflare/clef-omni") model.contextWindow = 64000;
			const maxPerRequest = CLEF_MAX_IMAGES[model.id];
			if (maxPerRequest) model.inputLimits = { images: { maxPerRequest } };
			return model;
		},
	});
}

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
	classifiers: (ctx) => [...clefModels(ctx), ...JEV_MODELS],
	compat: { "openai-completions": WORKERS_AI_COMPAT["cloudflare-workers-ai"] },
});
