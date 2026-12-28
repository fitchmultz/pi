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
import type { AnyModel, Api, ClassifierApi, ClassifierModel, ImageApi, ImageModel, Model } from "./types.ts";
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

type JsonRecord = Readonly<Record<string, unknown>>;

const THINKING_LEVEL_KEYS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function isJsonRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hasCostRates(value: JsonRecord): boolean {
	return (
		isFiniteNumber(value.input) &&
		isFiniteNumber(value.output) &&
		isFiniteNumber(value.cacheRead) &&
		isFiniteNumber(value.cacheWrite)
	);
}

function isUsableModelCost(value: unknown): boolean {
	if (!isJsonRecord(value) || !hasCostRates(value)) {
		return false;
	}
	if (value.imageOutput !== undefined && !isFiniteNumber(value.imageOutput)) {
		return false;
	}
	if (value.tiers === undefined) {
		return true;
	}
	return (
		Array.isArray(value.tiers) &&
		value.tiers.every(
			(tier) =>
				isJsonRecord(tier) &&
				hasCostRates(tier) &&
				isFiniteNumber(tier.inputTokensAbove) &&
				(tier.inheritedOpenAILongContext === undefined || typeof tier.inheritedOpenAILongContext === "boolean"),
		)
	);
}

function isUsableThinkingLevelMap(value: unknown): boolean {
	return (
		isJsonRecord(value) &&
		THINKING_LEVEL_KEYS.every((level) => {
			const mapped = value[level];
			return mapped === undefined || mapped === null || typeof mapped === "string";
		})
	);
}

function isUsableInputLimits(value: unknown): boolean {
	if (!isJsonRecord(value)) {
		return false;
	}
	if (value.maxRequestBytes !== undefined && !isFiniteNumber(value.maxRequestBytes)) {
		return false;
	}
	return value.images === undefined || isJsonRecord(value.images);
}

function isUsablePromptCache(value: unknown): boolean {
	if (!isJsonRecord(value)) {
		return false;
	}
	return (
		(value.short === undefined || isFiniteNumber(value.short)) &&
		(value.long === undefined || isFiniteNumber(value.long))
	);
}

function hasCatalogIdentity(value: JsonRecord): boolean {
	return (
		typeof value.id === "string" &&
		typeof value.name === "string" &&
		typeof value.api === "string" &&
		typeof value.provider === "string" &&
		typeof value.baseUrl === "string" &&
		isStringArray(value.input) &&
		isUsableModelCost(value.cost) &&
		(value.inputLimits === undefined || isUsableInputLimits(value.inputLimits))
	);
}

function isUsableChatModel(value: JsonRecord): boolean {
	return (
		typeof value.reasoning === "boolean" &&
		isFiniteNumber(value.contextWindow) &&
		isFiniteNumber(value.maxTokens) &&
		(value.thinkingLevelMap === undefined || isUsableThinkingLevelMap(value.thinkingLevelMap)) &&
		(value.promptCache === undefined || isUsablePromptCache(value.promptCache)) &&
		(value.compat === undefined || isJsonRecord(value.compat))
	);
}

/**
 * Whether `value` is a complete catalog row Pi can normalize and use without crashing: a chat model (or a
 * legacy model without `type`), an image model whose `output` includes `"image"`, or a classifier model
 * with a `contextWindow`. `provider` is required because callers assign a row's provider before storing it.
 */
export function isUsableCatalogModel(value: unknown): value is AnyModel {
	if (!isJsonRecord(value) || !hasCatalogIdentity(value)) {
		return false;
	}
	const { type } = value;
	if (type === undefined || type === "chat") {
		return isUsableChatModel(value);
	}
	if (type === "image") {
		return isStringArray(value.output) && value.output.includes("image");
	}
	if (type === "classifier") {
		return isFiniteNumber(value.contextWindow);
	}
	return false;
}

function normalizeProviderCatalogModel(model: AnyModel, options?: NormalizeCatalogModelOptions): AnyModel {
	if (!isModelType(model, "chat")) {
		return model;
	}
	let normalized: AnyModel = normalizeCloudflareModel(model);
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

function restoreBaselineMetadata(builtin: AnyModel, normalized: AnyModel, explicit: ExplicitMetadataFlags): AnyModel {
	if (builtin.api !== normalized.api || builtin.baseUrl !== normalized.baseUrl) {
		return normalized;
	}
	let next: AnyModel = normalized;
	// pi.dev omits native media metadata and request byte caps. Restore them only on the same route,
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
	return restoreBaselineTemperatureCompat(builtin, restoreBaselinePersistentCompat(builtin, next, explicit), explicit);
}

/**
 * Normalize one catalog model across all fork provider normalizers (Cloudflare, Kimi K3, Google,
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
 * Overlay remote catalog models onto shipped baseline models: normalize every entry, preserve
 * baseline order, restore missing native media inputs (`audio`/`video`/`document`) and
 * `maxRequestBytes`, and preserve compat flags in strict precedence: explicit remote entry >
 * matching-route shipped baseline > model-ID default inference.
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
	const add = (model: AnyModel): void => {
		const explicit = readExplicitMetadataFlags(model);
		const normalized = normalizeProviderCatalogModel(model, options);
		const key = `${getModelType(normalized)}\0${normalized.id}`;
		const existing = merged.get(key);
		const withBaseline = existing ? restoreBaselineMetadata(existing, normalized, explicit) : normalized;
		merged.set(key, isModelType(withBaseline, "chat") ? backfillOpenAiCompat(withBaseline) : withBaseline);
	};
	for (const model of baseline) {
		add(model);
	}
	for (const model of remote) {
		add(model);
	}
	return [...merged.values()];
}
