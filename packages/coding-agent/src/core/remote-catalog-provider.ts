import {
	type AnyModel,
	type Api,
	getModelType,
	isModelType,
	type Model,
	type ModelsStoreEntry,
	type ModelType,
	type Provider,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { normalizeCloudflareModel } from "@earendil-works/pi-ai/api/cloudflare";
import { normalizeGoogleModel } from "@earendil-works/pi-ai/api/google-catalog";
import { restoreKimiK3CacheWriteCost } from "@earendil-works/pi-ai/api/kimi";
import { normalizeOpenAIModel, tagInheritedOpenAILongContextTiers } from "@earendil-works/pi-ai/api/openai-catalog";
import { normalizeZaiModel } from "@earendil-works/pi-ai/api/zai-catalog";
import { VERSION } from "../config.ts";
import { fetchWithRetry } from "../utils/management-http.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";

const DEFAULT_CATALOG_BASE_URL = "https://pi.dev";
const REMOTE_CATALOG_ATTEMPT_TIMEOUT_MS = 4_000;
const IMMUTABLE_MODEL_LIST_FN = Symbol.for("pi.ai.immutableModelListFn");
const MODEL_LOOKUP_FN = Symbol.for("pi.ai.modelLookupFn");

type IndexedModelListFn<TModel extends AnyModel> = (() => readonly TModel[]) & {
	[IMMUTABLE_MODEL_LIST_FN]?: true;
	[MODEL_LOOKUP_FN]?: (id: string) => TModel | undefined;
};

function hasImmutableModelList(fn: (() => readonly AnyModel[]) | undefined): boolean {
	return (fn as IndexedModelListFn<AnyModel> | undefined)?.[IMMUTABLE_MODEL_LIST_FN] === true;
}

function buildModelIndex<TModel extends AnyModel>(models: readonly TModel[]): Map<string, TModel> {
	const index = new Map<string, TModel>();
	for (const model of models) {
		if (!index.has(model.id)) index.set(model.id, model);
	}
	return index;
}
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
/**
 * Model types this client can consume. Sent as `?types=` so the catalog server
 * returns the full-type shard instead of the chat-only one served to clients
 * that predate model types. A server that ignores the parameter still returns
 * the chat-only shard, which this client handles unchanged.
 */
export const REMOTE_CATALOG_MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

function isSupportedModelType(model: { type?: unknown }): boolean {
	return (
		model.type === undefined ||
		(typeof model.type === "string" && REMOTE_CATALOG_MODEL_TYPES.includes(model.type as ModelType))
	);
}

function normalizeRemoteOpenAIModel(model: AnyModel): AnyModel {
	return tagInheritedOpenAILongContextTiers(normalizeOpenAIModel(model));
}

function mergeModels(baseline: readonly AnyModel[], dynamic: readonly AnyModel[]): AnyModel[] {
	const merged = new Map<string, AnyModel>();
	const add = (model: AnyModel): void => {
		let normalized = normalizeZaiModel(
			normalizeGoogleModel(restoreKimiK3CacheWriteCost(normalizeCloudflareModel(model))),
		);
		const key = `${getModelType(normalized)}\0${normalized.id}`;
		// pi.dev omits native media metadata. Restore it only on the same route, before models.json overrides.
		const builtin = merged.get(key);
		if (builtin && builtin.api === normalized.api && builtin.baseUrl === normalized.baseUrl) {
			const missing = builtin.input.filter(
				(input) =>
					(input === "audio" || input === "video" || input === "document") && !normalized.input.includes(input),
			);
			if (missing.length) normalized = { ...normalized, input: [...normalized.input, ...missing] };
			const maxRequestBytes = builtin.inputLimits?.maxRequestBytes;
			if (
				(builtin.input.includes("video") || builtin.input.includes("document")) &&
				maxRequestBytes &&
				!normalized.inputLimits?.maxRequestBytes
			) {
				normalized = { ...normalized, inputLimits: { ...normalized.inputLimits, maxRequestBytes } };
			}
		}
		merged.set(key, normalized);
	};
	for (const model of baseline) add(model);
	for (const model of dynamic) add(model);
	return [...merged.values()];
}

function parseCatalog(providerId: string, value: unknown): AnyModel[] {
	const entries = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null && "models" in value && Array.isArray(value.models)
			? value.models
			: typeof value === "object" && value !== null
				? Object.values(value)
				: undefined;
	if (!entries) throw new Error(`Invalid model catalog for provider "${providerId}"`);
	return entries
		.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && "id" in entry)
		.filter(isSupportedModelType)
		.map((model) => ({ ...model, provider: providerId }) as AnyModel);
}

/** Read a successful pi.dev catalog response. A missing or invalid Last-Modified header is 0. */
async function readCatalog(
	providerId: string,
	response: Response,
): Promise<{ models: AnyModel[]; lastModified: number; etag: string | undefined }> {
	const lastModified = Date.parse(response.headers.get("last-modified") ?? "");
	return {
		models: parseCatalog(providerId, await response.json()),
		lastModified: Number.isNaN(lastModified) ? 0 : lastModified,
		etag: response.headers.get("etag") ?? undefined,
	};
}

/** Whether a pi.dev catalog is newer than the model data shipped with pi. */
function isNewer(lastModified: number | undefined, localGeneratedAt: number | undefined): boolean {
	return localGeneratedAt === undefined || (lastModified !== undefined && lastModified > localGeneratedAt);
}

function remoteModels(entry: ModelsStoreEntry | undefined, localGeneratedAt: number | undefined): readonly AnyModel[] {
	return entry && isNewer(entry.lastModified, localGeneratedAt) ? entry.models : [];
}

/**
 * Request one provider's catalog from pi.dev. The User-Agent carries this pi's version, and pi.dev
 * serves the newest catalog published for a minimum version at or below it (see
 * `scripts/model-catalog-minimum-version.mjs` and `selectModelCatalog()` in
 * `scripts/model-catalog-protocol.ts`). So a client receives catalogs published after its release,
 * and those catalogs must work with this client's code.
 */
function requestCatalog(
	providerId: string,
	catalogBaseUrl: string,
	signal: AbortSignal,
	validator?: string,
): Promise<Response> {
	const url = new URL(`/api/models/providers/${encodeURIComponent(providerId)}`, catalogBaseUrl);
	url.searchParams.set("types", REMOTE_CATALOG_MODEL_TYPES.join(","));
	return fetchWithRetry(
		url,
		{
			headers: {
				accept: "application/json",
				"User-Agent": getPiUserAgent(VERSION),
				...(validator ? { "if-none-match": validator } : {}),
			},
			signal,
		},
		{ attemptTimeoutMs: REMOTE_CATALOG_ATTEMPT_TIMEOUT_MS },
	);
}

/** Replaces the catalog with a credential-specific model list. */
export type PersonalizeCatalog = (
	catalog: readonly AnyModel[],
	context: RefreshModelsContext,
) => Promise<readonly AnyModel[]>;

// Spreading a provider reads its chatApis getter, loading every single-API catalog at startup.
function withCatalog(
	provider: Provider,
	catalog: Pick<Provider, "getModels" | "getAllModels" | "getDefaultModelId" | "refreshModels" | "refreshModelsAuth">,
): Provider {
	return Object.defineProperties(
		{},
		{
			...Object.getOwnPropertyDescriptors(provider),
			...Object.getOwnPropertyDescriptors(catalog),
		},
	) as Provider;
}

/** Add a persisted pi.dev catalog overlay to a static built-in provider. */
export function withRemoteCatalog(
	provider: Provider,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	const baselineAllImmutable = hasImmutableModelList(provider.getAllModels ?? provider.getModels);
	const baselineChatImmutable = hasImmutableModelList(provider.getModels);
	let dynamicModels: readonly AnyModel[] = [];
	let cachedAll:
		| {
				baseline: readonly AnyModel[];
				dynamic: readonly AnyModel[];
				all: readonly AnyModel[];
				chat: readonly Model<Api>[];
				chatIndex?: Map<string, Model<Api>>;
		  }
		| undefined;
	let cachedChat:
		| {
				baseline: readonly AnyModel[];
				dynamic: readonly AnyModel[];
				chat: readonly Model<Api>[];
				chatIndex?: Map<string, Model<Api>>;
		  }
		| undefined;

	const getAllModels: IndexedModelListFn<AnyModel> = (): readonly AnyModel[] => {
		const baseline = provider.getAllModels?.() ?? provider.getModels();
		if (!baselineAllImmutable) {
			return mergeModels(baseline, dynamicModels);
		}
		if (cachedAll?.baseline !== baseline || cachedAll.dynamic !== dynamicModels) {
			const all = mergeModels(baseline, dynamicModels);
			const chat = all.filter((model): model is Model<Api> => isModelType(model, "chat"));
			cachedAll = { baseline, dynamic: dynamicModels, all, chat };
		}
		return cachedAll.all;
	};

	const getCachedChatEntry = () => {
		const baseline = provider.getModels();
		if (cachedAll?.baseline === baseline && cachedAll.dynamic === dynamicModels) {
			return cachedAll;
		}
		if (cachedChat?.baseline !== baseline || cachedChat.dynamic !== dynamicModels) {
			const chat = mergeModels(baseline, dynamicModels).filter((model): model is Model<Api> =>
				isModelType(model, "chat"),
			);
			cachedChat = { baseline, dynamic: dynamicModels, chat };
		}
		return cachedChat;
	};

	const getModels: IndexedModelListFn<Model<Api>> = (): readonly Model<Api>[] => {
		if (!baselineChatImmutable) {
			return mergeModels(provider.getModels(), dynamicModels).filter((model): model is Model<Api> =>
				isModelType(model, "chat"),
			);
		}
		return getCachedChatEntry().chat;
	};

	if (baselineAllImmutable) {
		getAllModels[IMMUTABLE_MODEL_LIST_FN] = true;
	}
	if (baselineChatImmutable) {
		getModels[IMMUTABLE_MODEL_LIST_FN] = true;
		getModels[MODEL_LOOKUP_FN] = (id: string): Model<Api> | undefined => {
			const entry = getCachedChatEntry();
			entry.chatIndex ??= buildModelIndex(entry.chat);
			return entry.chatIndex.get(id);
		};
	}

	return withCatalog(provider, {
		getModels,
		getAllModels,
		getDefaultModelId: provider.getDefaultModelId?.bind(provider),
		// pi.dev serves the catalog, so a stale provider login must not block or fail its refresh.
		refreshModelsAuth: "configured",
		refreshModels: async (context) => {
			const stored = context.stored;
			const restored = remoteModels(stored, localGeneratedAt)
				.filter((model) => model.provider === provider.id)
				.map(normalizeRemoteOpenAIModel);
			if (
				!(await context.publish({
					update: () => {
						dynamicModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			// Skip the request if pi.dev was checked less than REMOTE_CATALOG_REFRESH_INTERVAL_MS ago.
			// An entry without lastModified (saved by an older pi, or after a failed first request) is
			// always refetched: remoteModels() ignores it, so waiting would leave the overlay empty.
			if (
				!context.force &&
				stored?.checkedAt !== undefined &&
				stored.lastModified !== undefined &&
				Date.now() - stored.checkedAt < REMOTE_CATALOG_REFRESH_INTERVAL_MS
			) {
				return;
			}

			// Only revalidate when a cached body backs the validator, so a 304 can never
			// leave the overlay empty.
			const validator = stored && stored.models.length > 0 ? stored.etag : undefined;
			const response = await requestCatalog(provider.id, catalogBaseUrl, context.signal, validator);
			if (context.signal.aborted) return;
			const checkedAt = Date.now();
			// Unchanged: dynamicModels already holds the stored overlay, so only the
			// freshness window moves.
			if (response.status === 304 && stored) {
				await context.publish({ persist: { ...stored, checkedAt } });
				return;
			}
			if (response.status === 404 || response.status === 501) {
				await context.publish({
					persist: {
						...(stored ?? { models: [] }),
						checkedAt,
						lastModified: 0,
						etag: undefined,
					},
				});
				return;
			}
			if (!response.ok) {
				// Transient failure: the cached body and its validator stay valid, so keep the
				// etag and let the next refresh revalidate instead of downloading the catalog.
				await context.publish({ persist: { ...(stored ?? { models: [] }), checkedAt } });
				throw new Error(`Model catalog request failed for ${provider.id}: ${response.status}`);
			}
			const catalog = await readCatalog(provider.id, response);
			if (context.signal.aborted) return;
			const entry: ModelsStoreEntry = { ...catalog, checkedAt };
			const published = remoteModels(entry, localGeneratedAt).map(normalizeRemoteOpenAIModel);
			await context.publish({
				persist: entry,
				update: () => {
					dynamicModels = published;
				},
			});
		},
	});
}

/**
 * Rewrite a saved OpenRouter list from pi 1.7.0 or older, where `openrouter-images` meant the chat
 * completions image API, to `openrouter-chat-images`. `openrouter-images` now means `POST /images`,
 * so a stale list would send chat-only image models there until the next network refresh, which
 * print mode never runs. A list saved after the rename always holds `openrouter-chat-images` models,
 * so a list with image models but none of those is old. Remove once `MINIMUM_PI_VERSION` passes 1.7.x.
 */
function migrateOpenRouterChatImageApi(models: readonly AnyModel[]): readonly AnyModel[] {
	if (!models.some((model) => model.api === "openrouter-images")) return models;
	if (models.some((model) => model.api === "openrouter-chat-images")) return models;
	return models.map((model) =>
		model.api === "openrouter-images" ? { ...model, api: "openrouter-chat-images" } : model,
	);
}

/**
 * Like `withRemoteCatalog`, but on each network refresh the catalog (built-in models plus a newer
 * pi.dev catalog) is passed through `personalize` and the result is saved. The saved entry holds
 * the personalized list, not the pi.dev catalog, and replaces the catalog, including offline.
 * The refresh interval and etag revalidation are skipped. An empty list (nothing saved yet, or an
 * empty catalog saved by an older pi after a failed or missing pi.dev catalog) falls back to the
 * built-in models.
 */
export function withPersonalizedCatalog(
	provider: Provider,
	personalize: PersonalizeCatalog,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	const builtinIsImmutable = hasImmutableModelList(provider.getAllModels ?? provider.getModels);
	let personalModels: readonly AnyModel[] = [];
	let cachedChat:
		| { source: readonly AnyModel[]; chat: readonly Model<Api>[]; chatIndex?: Map<string, Model<Api>> }
		| undefined;
	const builtinModels = (): readonly AnyModel[] => provider.getAllModels?.() ?? provider.getModels();
	const getAllModels: IndexedModelListFn<AnyModel> = (): readonly AnyModel[] =>
		personalModels.length > 0 ? personalModels : builtinModels();
	const getCachedChatEntry = () => {
		const source = getAllModels();
		if (cachedChat?.source !== source) {
			cachedChat = { source, chat: source.filter((model): model is Model<Api> => isModelType(model, "chat")) };
		}
		return cachedChat;
	};
	const getModels: IndexedModelListFn<Model<Api>> = (): readonly Model<Api>[] => {
		if (personalModels.length === 0 && !builtinIsImmutable) {
			return builtinModels().filter((model): model is Model<Api> => isModelType(model, "chat"));
		}
		return getCachedChatEntry().chat;
	};
	if (builtinIsImmutable) {
		getAllModels[IMMUTABLE_MODEL_LIST_FN] = true;
		getModels[IMMUTABLE_MODEL_LIST_FN] = true;
	}
	getModels[MODEL_LOOKUP_FN] = (id: string): Model<Api> | undefined => {
		if (personalModels.length === 0 && !builtinIsImmutable) {
			return getModels().find((model) => model.id === id);
		}
		const entry = getCachedChatEntry();
		entry.chatIndex ??= buildModelIndex(entry.chat);
		return entry.chatIndex.get(id);
	};

	return withCatalog(provider, {
		getModels,
		getAllModels,
		getDefaultModelId: provider.getDefaultModelId?.bind(provider),
		refreshModels: async (context) => {
			const restored = migrateOpenRouterChatImageApi(
				(context.stored?.models ?? []).filter((model) => model.provider === provider.id),
			);
			if (
				!(await context.publish({
					update: () => {
						personalModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;

			const response = await requestCatalog(provider.id, catalogBaseUrl, context.signal);
			if (context.signal.aborted) return;
			let remote: readonly AnyModel[] = [];
			if (response.status !== 404 && response.status !== 501) {
				if (!response.ok) throw new Error(`Model catalog request failed for ${provider.id}: ${response.status}`);
				const catalog = await readCatalog(provider.id, response);
				if (isNewer(catalog.lastModified, localGeneratedAt)) remote = migrateOpenRouterChatImageApi(catalog.models);
			}
			const personalized = await personalize(mergeModels(builtinModels(), remote), context);
			if (context.signal.aborted) return;
			await context.publish({
				persist: { models: personalized, checkedAt: Date.now() },
				update: () => {
					personalModels = personalized;
				},
			});
		},
	});
}
