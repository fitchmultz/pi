import { arr, bool, compile, lit, nul, num, opt, str, union, unsafe } from "@earendil-works/pi-schema";
import { ANTHROPIC_IMAGE_INPUT_LIMITS, anthropicMaxImagesPerRequest } from "./api/anthropic-catalog.ts";
import { normalizeCloudflareModel } from "./api/cloudflare.ts";
import { normalizeGoogleModel } from "./api/google-catalog.ts";
import { restoreKimiK3CacheWriteCost } from "./api/kimi.ts";
import {
	normalizeOpenAIModel,
	openAiPersistentModeSupport,
	openAiTemperatureSupport,
	tagInheritedOpenAILongContextTiers,
} from "./api/openai-catalog.ts";
import { normalizeZaiModel } from "./api/zai-catalog.ts";
import { openObject } from "./providers/schema-builders.ts";
import type {
	AnyModel,
	Api,
	ClassifierApi,
	ClassifierModel,
	ImageApi,
	ImageModel,
	Model,
	ModelImageInputLimits,
} from "./types.ts";
import { getModelType, hasApi, isModelType } from "./utils/model-operations.ts";

/** Options controlling runtime vs offline catalog model normalization. */
export interface NormalizeCatalogModelOptions {
	/**
	 * Keep published Google chat APIs unchanged (used by offline catalog hydration so older consumers
	 * keep `google-generative-ai` in hydrated data files; runtime defaults select Interactions).
	 */
	preserveApi?: boolean;
	/**
	 * Mark OpenAI's inherited >272K API long-context tier on runtime-ingested `openai` models so
	 * Sign in with ChatGPT can omit it while leaving explicit `models.json` replacement tiers unmarked.
	 * Defaults to `true`.
	 */
	tagInheritedOpenAILongContextTiers?: boolean;
}

type NonChatModel = ImageModel<ImageApi> | ClassifierModel<ClassifierApi>;
type ResponsesModel = Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">;
type OpenAiTemperatureModel = Model<"openai-responses" | "azure-openai-responses" | "openai-completions">;
type BooleanTemperatureModel = Model<
	| "anthropic-messages"
	| "bedrock-converse-stream"
	| "mistral-conversations"
	| "google-generative-ai"
	| "google-interactions"
	| "google-vertex"
>;

interface ExplicitMetadataFlags {
	readonly hasPersistent: boolean;
	readonly hasTemperature: boolean;
	readonly hasMaxRequestBytes: boolean;
}

function isResponsesModel(model: AnyModel): model is ResponsesModel {
	return (
		hasApi(model, "openai-responses") ||
		hasApi(model, "azure-openai-responses") ||
		hasApi(model, "openai-codex-responses")
	);
}

function isOpenAiTemperatureModel(model: AnyModel): model is OpenAiTemperatureModel {
	return (
		hasApi(model, "openai-responses") ||
		hasApi(model, "azure-openai-responses") ||
		hasApi(model, "openai-completions")
	);
}

function isBooleanTemperatureModel(model: AnyModel): model is BooleanTemperatureModel {
	return (
		hasApi(model, "anthropic-messages") ||
		hasApi(model, "bedrock-converse-stream") ||
		hasApi(model, "mistral-conversations") ||
		hasApi(model, "google-generative-ai") ||
		hasApi(model, "google-interactions") ||
		hasApi(model, "google-vertex")
	);
}

function readExplicitMetadataFlags(model: AnyModel): ExplicitMetadataFlags {
	const hasPersistent = isResponsesModel(model) && model.compat?.supportsPersistentMode !== undefined;
	const hasTemperature =
		(isOpenAiTemperatureModel(model) && model.compat?.supportsTemperature !== undefined) ||
		(isBooleanTemperatureModel(model) && model.compat?.supportsTemperature !== undefined);
	const hasMaxRequestBytes = model.inputLimits?.maxRequestBytes !== undefined;
	return { hasPersistent, hasTemperature, hasMaxRequestBytes };
}

const CatalogCostTier = openObject({
	inputTokensAbove: num(),
	input: num(),
	output: num(),
	cacheRead: num(),
	cacheWrite: num(),
	inheritedOpenAILongContext: opt(bool()),
});

const CatalogInputLimits = openObject({
	maxRequestBytes: opt(num()),
	images: opt(openObject({})),
});

const CatalogCost = openObject({
	input: num(),
	output: num(),
	cacheRead: num(),
	cacheWrite: num(),
	imageOutput: opt(num()),
	tiers: opt(arr(CatalogCostTier)),
});

const CatalogIdentity = {
	id: str(),
	name: str(),
	api: str({ minLength: 1 }),
	provider: str(),
	baseUrl: str(),
	input: arr(str()),
	cost: CatalogCost,
	inputLimits: opt(CatalogInputLimits),
};

const CatalogThinkingLevelValue = union([str(), nul()]);
const CatalogThinkingLevelMap = openObject({
	off: opt(CatalogThinkingLevelValue),
	minimal: opt(CatalogThinkingLevelValue),
	low: opt(CatalogThinkingLevelValue),
	medium: opt(CatalogThinkingLevelValue),
	high: opt(CatalogThinkingLevelValue),
	xhigh: opt(CatalogThinkingLevelValue),
	max: opt(CatalogThinkingLevelValue),
});

const CatalogPromptCache = openObject({
	short: opt(num()),
	long: opt(num()),
});

const CatalogChatProperties = {
	...CatalogIdentity,
	reasoning: bool(),
	contextWindow: num(),
	maxTokens: num(),
	thinkingLevelMap: opt(CatalogThinkingLevelMap),
	promptCache: opt(CatalogPromptCache),
	compat: opt(openObject({})),
};

const CatalogChatModel = openObject({
	type: lit("chat"),
	...CatalogChatProperties,
});

// Untyped legacy chat rows: `type: undefined` counts as absent; any present value is rejected.
const CatalogUntypedChatModel = openObject({
	...CatalogChatProperties,
	type: opt(unsafe<never>({ not: {} })),
});

const CatalogImageModel = openObject({
	type: lit("image"),
	...CatalogIdentity,
	output: { ...arr(str()), contains: lit("image") },
});

const CatalogClassifierModel = openObject({
	type: lit("classifier"),
	...CatalogIdentity,
	contextWindow: num(),
});

const usableCatalogModel = compile(
	union([CatalogChatModel, CatalogUntypedChatModel, CatalogImageModel, CatalogClassifierModel]),
);

/**
 * Whether `value` is a complete catalog row Pi can normalize and use without crashing: a chat model (or a
 * legacy model without `type`), an image model whose `output` includes `"image"`, or a classifier model
 * with a `contextWindow`. `provider` is required because callers assign a row's provider before storing it.
 */
export function isUsableCatalogModel(value: unknown): value is AnyModel {
	return usableCatalogModel.check(value);
}

function restoreHardImageLimits(
	model: AnyModel,
	fallback: ModelImageInputLimits | undefined,
	explicit: ModelImageInputLimits | undefined,
): AnyModel {
	if (!fallback || !model.input.includes("image")) {
		return model;
	}
	// Resize is a preference for new images, not a constraint on what the provider accepts.
	const { resize: _resize, ...limits } = fallback;
	const published: Readonly<Record<string, unknown>> | undefined = explicit;
	const current: Readonly<Record<string, unknown>> | undefined = model.inputLimits?.images;
	const missing = Object.entries(limits).filter(
		([key, value]) => published?.[key] === undefined && current?.[key] !== value,
	);
	if (missing.length === 0) {
		return model;
	}
	const images = { ...model.inputLimits?.images, ...Object.fromEntries(missing) };
	return { ...model, inputLimits: { ...model.inputLimits, images } };
}

function normalizeProviderCatalogModel(model: AnyModel, options?: NormalizeCatalogModelOptions): AnyModel {
	if (!isModelType(model, "chat")) {
		return model;
	}
	let normalized: AnyModel = normalizeCloudflareModel(model);
	if (
		model.provider === "anthropic" &&
		model.api === "anthropic-messages" &&
		model.baseUrl === "https://api.anthropic.com"
	) {
		normalized = restoreHardImageLimits(
			normalized,
			{ ...ANTHROPIC_IMAGE_INPUT_LIMITS, maxPerRequest: anthropicMaxImagesPerRequest(model.contextWindow) },
			model.inputLimits?.images,
		);
	}
	normalized = restoreKimiK3CacheWriteCost(normalized);
	normalized = normalizeGoogleModel(
		normalized,
		options?.preserveApi === undefined ? undefined : { preserveApi: options.preserveApi },
	);
	normalized = normalizeOpenAIModel(normalized);
	if (options?.tagInheritedOpenAILongContextTiers !== false) {
		normalized = tagInheritedOpenAILongContextTiers(normalized);
	}
	return normalizeZaiModel(normalized);
}

function backfillOpenAiCompat(model: Model<Api>): Model<Api> {
	let next: Model<Api> = model;
	if (
		isResponsesModel(next) &&
		next.compat?.supportsPersistentMode === undefined &&
		openAiPersistentModeSupport(next) === true
	) {
		next = { ...next, compat: { ...next.compat, supportsPersistentMode: true } };
	}
	if (isOpenAiTemperatureModel(next) && next.compat?.supportsTemperature === undefined) {
		const temperatureSupport = openAiTemperatureSupport(next);
		if (temperatureSupport !== undefined) {
			next = { ...next, compat: { ...next.compat, supportsTemperature: temperatureSupport } };
		}
	} else if (
		(hasApi(next, "anthropic-messages") || hasApi(next, "bedrock-converse-stream")) &&
		next.compat?.supportsTemperature === undefined &&
		openAiTemperatureSupport(next) !== undefined
	) {
		next = { ...next, compat: { ...next.compat, supportsTemperature: false } };
	}
	return next;
}

function restoreBaselinePersistentCompat(
	builtin: AnyModel,
	model: AnyModel,
	explicit: ExplicitMetadataFlags,
): AnyModel {
	if (explicit.hasPersistent || !isResponsesModel(builtin) || !isResponsesModel(model)) {
		return model;
	}
	const persistent = builtin.compat?.supportsPersistentMode;
	if (persistent === undefined || model.compat?.supportsPersistentMode === persistent) {
		return model;
	}
	return { ...model, compat: { ...model.compat, supportsPersistentMode: persistent } };
}

function restoreBaselineTemperatureCompat(
	builtin: AnyModel,
	model: AnyModel,
	explicit: ExplicitMetadataFlags,
): AnyModel {
	if (explicit.hasTemperature) {
		return model;
	}
	if (isOpenAiTemperatureModel(builtin) && isOpenAiTemperatureModel(model)) {
		const temperature = builtin.compat?.supportsTemperature;
		if (temperature === undefined || model.compat?.supportsTemperature === temperature) {
			return model;
		}
		return { ...model, compat: { ...model.compat, supportsTemperature: temperature } };
	}
	if (isBooleanTemperatureModel(builtin) && isBooleanTemperatureModel(model)) {
		const temperature = builtin.compat?.supportsTemperature;
		if (temperature === undefined || model.compat?.supportsTemperature === temperature) {
			return model;
		}
		return { ...model, compat: { ...model.compat, supportsTemperature: temperature } };
	}
	return model;
}

function restoreBaselineMetadata(builtin: AnyModel, normalized: AnyModel, remote: AnyModel): AnyModel {
	if (
		builtin.provider !== normalized.provider ||
		builtin.api !== normalized.api ||
		builtin.baseUrl !== normalized.baseUrl
	) {
		return normalized;
	}
	const explicit = readExplicitMetadataFlags(remote);
	let next: AnyModel = normalized;
	// pi.dev can omit native media metadata and hard limits. Restore them only on the same route,
	// before models.json overrides, letting explicit remote caps override shipped caps while shipped
	// caps beat generic provider defaults.
	const missingInputs = builtin.input.filter(
		(input) => (input === "audio" || input === "video" || input === "document") && !next.input.includes(input),
	);
	if (missingInputs.length > 0) {
		next = { ...next, input: [...next.input, ...missingInputs] };
	}
	const maxRequestBytes = builtin.inputLimits?.maxRequestBytes;
	if (
		!explicit.hasMaxRequestBytes &&
		maxRequestBytes !== undefined &&
		next.inputLimits?.maxRequestBytes !== maxRequestBytes
	) {
		next = { ...next, inputLimits: { ...next.inputLimits, maxRequestBytes } };
	}
	next = restoreHardImageLimits(next, builtin.inputLimits?.images, remote.inputLimits?.images);
	return restoreBaselineTemperatureCompat(builtin, restoreBaselinePersistentCompat(builtin, next, explicit), explicit);
}

/**
 * Normalize one catalog model across all fork provider normalizers (Anthropic, Cloudflare, Kimi K3, Google,
 * OpenAI/Codex, Z.AI) and backfill omitted OpenAI `supportsPersistentMode` / `supportsTemperature`
 * defaults without overriding explicit compat values.
 */
export function normalizeCatalogModel(model: Model<Api>, options?: NormalizeCatalogModelOptions): Model<Api>;
export function normalizeCatalogModel<TModel extends NonChatModel>(
	model: TModel,
	options?: NormalizeCatalogModelOptions,
): TModel;
export function normalizeCatalogModel(model: AnyModel, options?: NormalizeCatalogModelOptions): AnyModel;
export function normalizeCatalogModel(model: AnyModel, options?: NormalizeCatalogModelOptions): AnyModel {
	const normalized = normalizeProviderCatalogModel(model, options);
	return isModelType(normalized, "chat") ? backfillOpenAiCompat(normalized) : normalized;
}

/**
 * Overlay remote catalog models onto an already-normalized shipped baseline: normalize remote
 * entries only, preserve baseline order and object identity for untouched ids, restore missing
 * native media inputs (`audio`/`video`/`document`), hard input limits, and compat flags in
 * precedence order: explicit remote entry > matching-route shipped baseline > default inference.
 */
export function mergeRemoteCatalogModels(
	baseline: readonly Model<Api>[],
	remote: readonly Model<Api>[],
	options?: NormalizeCatalogModelOptions,
): Model<Api>[];
export function mergeRemoteCatalogModels<TModel extends NonChatModel>(
	baseline: readonly TModel[],
	remote: readonly TModel[],
	options?: NormalizeCatalogModelOptions,
): TModel[];
export function mergeRemoteCatalogModels(
	baseline: readonly AnyModel[],
	remote: readonly AnyModel[],
	options?: NormalizeCatalogModelOptions,
): AnyModel[];
export function mergeRemoteCatalogModels(
	baseline: readonly AnyModel[],
	remote: readonly AnyModel[],
	options?: NormalizeCatalogModelOptions,
): AnyModel[] {
	const merged = new Map<string, AnyModel>();
	for (const model of baseline) {
		merged.set(`${getModelType(model)}\0${model.id}`, model);
	}
	for (const model of remote) {
		const normalized = normalizeProviderCatalogModel(model, options);
		const key = `${getModelType(normalized)}\0${normalized.id}`;
		const existing = merged.get(key);
		const withBaseline = existing ? restoreBaselineMetadata(existing, normalized, model) : normalized;
		merged.set(key, isModelType(withBaseline, "chat") ? backfillOpenAiCompat(withBaseline) : withBaseline);
	}
	return [...merged.values()];
}
