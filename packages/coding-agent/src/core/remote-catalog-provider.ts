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
		const normalized = normalizeZaiModel(
			normalizeGoogleModel(restoreKimiK3CacheWriteCost(normalizeCloudflareModel(model))),
		);
		merged.set(`${getModelType(normalized)}\0${normalized.id}`, normalized);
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

/** Add a persisted pi.dev catalog overlay to a static built-in provider. */
export function withRemoteCatalog(
	provider: Provider,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	let dynamicModels: readonly AnyModel[] = [];
	let cachedAll:
		| {
				baseline: readonly AnyModel[];
				dynamic: readonly AnyModel[];
				all: readonly AnyModel[];
				chat: readonly Model<Api>[];
		  }
		| undefined;
	let cachedChat:
		| { baseline: readonly AnyModel[]; dynamic: readonly AnyModel[]; chat: readonly Model<Api>[] }
		| undefined;

	const getAllModels = (): readonly AnyModel[] => {
		const baseline = provider.getAllModels?.() ?? provider.getModels();
		if (cachedAll?.baseline !== baseline || cachedAll.dynamic !== dynamicModels) {
			const all = mergeModels(baseline, dynamicModels);
			const chat = all.filter((model): model is Model<Api> => isModelType(model, "chat"));
			cachedAll = { baseline, dynamic: dynamicModels, all, chat };
		}
		return cachedAll.all;
	};

	const getModels = (): readonly Model<Api>[] => {
		const baseline = provider.getModels();
		if (cachedAll?.baseline === baseline && cachedAll.dynamic === dynamicModels) {
			return cachedAll.chat;
		}
		if (cachedChat?.baseline !== baseline || cachedChat.dynamic !== dynamicModels) {
			const chat = mergeModels(baseline, dynamicModels).filter((model): model is Model<Api> =>
				isModelType(model, "chat"),
			);
			cachedChat = { baseline, dynamic: dynamicModels, chat };
		}
		return cachedChat.chat;
	};

	return {
		...provider,
		getModels,
		getAllModels,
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
	};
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
	let personalModels: readonly AnyModel[] = [];
	let cachedChat: { source: readonly AnyModel[]; chat: readonly Model<Api>[] } | undefined;
	const builtinModels = (): readonly AnyModel[] => provider.getAllModels?.() ?? provider.getModels();
	const getAllModels = (): readonly AnyModel[] => (personalModels.length > 0 ? personalModels : builtinModels());
	const getModels = (): readonly Model<Api>[] => {
		const source = getAllModels();
		if (cachedChat?.source !== source) {
			cachedChat = { source, chat: source.filter((model): model is Model<Api> => isModelType(model, "chat")) };
		}
		return cachedChat.chat;
	};

	return {
		...provider,
		getModels,
		getAllModels,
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
	};
}
