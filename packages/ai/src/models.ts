import { lazyStream } from "./api/lazy.ts";
import { defaultProviderAuthContext as defaultAuthContext } from "./auth/context.ts";
import { InMemoryCredentialStore } from "./auth/credential-store.ts";
import {
	type AuthResolutionOverrides,
	ModelsError,
	refreshStoredOAuthCredential,
	resolveProviderAuth,
} from "./auth/resolve.ts";
import type {
	AuthCheck,
	AuthContext,
	AuthInteraction,
	AuthOperationOptions,
	AuthResult,
	AuthType,
	Credential,
	CredentialStore,
	LoginOptions,
	ProviderAuth,
} from "./auth/types.ts";
import {
	InMemoryModelsStore,
	MODELS_STORE_ISOLATES_ENTRIES,
	type ModelsStore,
	type ModelsStoreEntry,
} from "./models-store.ts";
import { observeModelRequest } from "./telemetry.ts";
import type {
	AnyModel,
	Api,
	ApiStreamOptions,
	AssistantImages,
	AssistantMessage,
	AssistantMessageEventStream,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierOptions,
	ClassifierResult,
	Context,
	DeferredCancelOptions,
	DeferredFetchOptions,
	DeferredHandle,
	ImageApi,
	ImageModel,
	ImagesContext,
	ImagesOptions,
	Model,
	ModelCostRates,
	ModelThinkingLevel,
	ModelType,
	ModelTypeMap,
	ProviderClassifier,
	ProviderHeaders,
	ProviderImages,
	ProviderRequestOptions,
	ProviderStreams,
	SimpleStreamOptions,
	SystemMessage,
	TranscriptContext,
	Usage,
} from "./types.ts";
import { operationSignal, raceWithAbortSignal } from "./utils/abort.ts";
import { type ClientIdentity, getOpenCodeSessionHeaders, mergeClientIdentity } from "./utils/identity.ts";
import {
	assertChatModel,
	assertClassifierInputSupported,
	assertClassifierModel,
	assertImageModel,
	classifierErrorResult,
	getModelType,
	imageErrorResult,
	isModelType,
	supportsGoogleInteractionsMidConvoToolChanges,
} from "./utils/model-operations.ts";
import { normalizeContext } from "./utils/transcript.ts";

export { ModelsError, type ModelsErrorCode } from "./auth/resolve.ts";
export { AI_TELEMETRY_SCHEMA } from "./telemetry.ts";
export { getModelType, isModelType } from "./utils/model-operations.ts";

export interface ModelsPublication {
	/** Provider-selected persisted catalog. Omit to leave storage unchanged; null deletes it. */
	persist?: ModelsStoreEntry | null;
	/** Optional synchronous update of provider-private in-memory catalog state. */
	update?: () => void;
}

export interface RefreshModelsContext {
	/** Effective configured credential. OAuth credentials are refreshed before network access. */
	credential?: Credential;
	/** Immutable provider-scoped catalog snapshot captured before this refresh phase. */
	stored?: Readonly<ModelsStoreEntry>;
	/**
	 * Generation-checked publication. Persistence policy remains provider-owned;
	 * the update runs synchronously only after the selected persistence mutation.
	 */
	publish(publication: ModelsPublication): Promise<boolean>;
	/** False during offline/cache-only initialization. */
	allowNetwork: boolean;
	/** Bypass provider freshness checks and fetch immediately when network access is allowed. */
	force?: boolean;
	/** Always present, including when the public refresh caller omits its optional signal. */
	signal: AbortSignal;
	/**
	 * Base URL of the registered provider, including configuration overrides that wrappers apply
	 * outside the provider receiving this context.
	 */
	baseUrl?: string;
}

export interface ModelsRefreshOptions {
	/** @internal Share one catalog revision when the host schedules each provider separately. */
	readBatch?: object;
	allowNetwork?: boolean;
	/** Restrict refresh to these provider IDs. Unknown and static providers are ignored. */
	providers?: readonly string[];
	/** Bypass provider freshness checks and fetch immediately when network access is allowed. */
	force?: boolean;
	signal?: AbortSignal;
}

export interface ModelsRefreshResult {
	aborted: boolean;
	errors: ReadonlyMap<string, Error>;
}

export interface ModelsRequestTransforms {
	/** Transform fully assembled model/auth/request headers before provider dispatch. */
	transformHeaders?: (headers: ProviderHeaders, model: AnyModel) => ProviderHeaders | Promise<ProviderHeaders>;
}

export type ModelsApiStreamOptions<TApi extends Api> = ApiStreamOptions<TApi> & ModelsRequestTransforms;
export type ModelsSimpleStreamOptions = SimpleStreamOptions & ModelsRequestTransforms;
export type ModelsDeferredFetchOptions = DeferredFetchOptions & ModelsRequestTransforms;
export type ModelsDeferredCancelOptions = DeferredCancelOptions & ModelsRequestTransforms;
export type ModelsImagesOptions = ImagesOptions & ModelsRequestTransforms;
export type ModelsClassifierOptions = ClassifierOptions & ModelsRequestTransforms;

const KNOWN_MODEL_TYPES: Record<ModelType, true> = { chat: true, image: true, classifier: true };
const IMMUTABLE_MODEL_LIST_FN = Symbol.for("pi.ai.immutableModelListFn");
const MODEL_LOOKUP_FN = Symbol.for("pi.ai.modelLookupFn");

type IndexedModelListFn<TModel extends AnyModel> = (() => readonly TModel[]) & {
	[IMMUTABLE_MODEL_LIST_FN]?: true;
	[MODEL_LOOKUP_FN]?: (id: string) => TModel | undefined;
};

/** Models from stores and remote sources may have types that only newer versions know. */
function hasKnownModelType(model: AnyModel): boolean {
	return Object.hasOwn(KNOWN_MODEL_TYPES, getModelType(model));
}

/** Drops stored models whose type this version does not know. */
function withKnownModelTypes(entry: ModelsStoreEntry): ModelsStoreEntry {
	return { ...entry, models: entry.models.filter(hasKnownModelType) };
}

/** Any model a provider with chat APIs `TApi` can list. */
type ProviderModel<TApi extends Api> = Model<TApi> | ImageModel<ImageApi> | ClassifierModel<ClassifierApi>;

/**
 * A provider is the concrete runtime unit. It owns id/name/base metadata,
 * auth methods, model listing, and the operations its models support
 * (streaming, image generation, classification).
 *
 * `TApi` lets concrete provider factories declare which chat APIs their models
 * use (e.g. `openaiProvider(): Provider<"openai-responses" | "openai-completions">`),
 * giving typed chat model lists to direct factory users. Other model types use
 * their operation-specific API unions. Inside a `Models` collection providers
 * are held as `Provider<Api>`.
 */
export interface Provider<TApi extends Api = Api> {
	readonly id: string;
	readonly name: string;

	readonly baseUrl?: string;
	readonly headers?: ProviderHeaders;
	/** Whether this provider partitions pooled WebSockets and continuations per member identity rather than workspace. */
	readonly memberIsolatedWebSockets?: boolean;

	/**
	 * Required: at least one of `apiKey`/`oauth`. Every provider has auth
	 * semantics — even providers with only ambient credentials (env vars, AWS
	 * profiles, ADC files) and keyless local servers provide `apiKey` auth
	 * whose `resolve()` reports whether the provider is configured.
	 * `Models.getAuth()` returns undefined when the provider is unconfigured.
	 */
	readonly auth: ProviderAuth;

	/**
	 * Current known chat models, sync. Static providers return their catalog;
	 * dynamic providers return the list as of the last `refreshModels()` (empty
	 * before the first). Must not throw; `Models` treats a throwing
	 * implementation as having no models.
	 */
	getModels(): readonly Model<TApi>[];

	/**
	 * Current known models of every type, sync, with the same contract as
	 * `getModels()`. Providers with only chat models may omit it; `Models` then
	 * uses `getModels()`. Model ids are unique within each type; one upstream
	 * model may have separate entries for different operations.
	 */
	getAllModels?(): readonly ProviderModel<TApi>[];

	/**
	 * Recommended chat model for the current account, if known. Read synchronously
	 * from memory, without I/O. Dynamic providers update it in refreshModels().
	 */
	getDefaultModelId?(): string | undefined;

	/**
	 * Dynamic providers only: restore `context.stored` and optionally fetch a newer list using
	 * the effective credential. Implementations retain their previous list on failure, publish
	 * persistence and synchronous state changes through `context.publish()`, and honor the
	 * shared abort signal for blocking work.
	 */
	refreshModels?(context: RefreshModelsContext): Promise<void>;

	/**
	 * What the network phase of `refreshModels` needs. "credential" (the default) receives the
	 * effective credential, so an expired OAuth token is refreshed first. "configured" is for catalogs
	 * served by a source other than the provider, such as pi.dev: the phase still runs only when the
	 * provider is configured, but OAuth is never refreshed for it and `context.credential` is undefined.
	 */
	readonly refreshModelsAuth?: "credential" | "configured";

	/**
	 * Optional provider policy for credential-specific model availability.
	 * `getModels()` remains the complete synchronous chat catalog; `Models.getAvailable()`
	 * applies this filter after confirming that provider auth is configured.
	 */
	filterModels?(models: readonly Model<TApi>[], credential: Credential | undefined): readonly Model<TApi>[];

	/**
	 * Optional credential-specific availability policy across every model type.
	 * Without it, `Models.getAllAvailable()` applies `filterModels` to chat models
	 * and keeps every other model.
	 */
	filterAllModels?(
		models: readonly ProviderModel<TApi>[],
		credential: Credential | undefined,
	): readonly ProviderModel<TApi>[];

	/**
	 * Chat APIs `stream` and `streamSimple` implement, also before the provider lists a model on them.
	 * Callers also treat an api as implemented when the provider lists a chat model on it, so unset changes nothing.
	 */
	readonly chatApis?: readonly Api[];

	/** Stream a normalized transcript. `Models` normalizes the caller's `Context` before dispatching here. */
	stream<T extends TApi>(
		model: Model<T>,
		context: TranscriptContext,
		options?: ApiStreamOptions<T>,
	): AssistantMessageEventStream;

	streamSimple(
		model: Model<TApi>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream;
	fetchDeferred?(
		model: Model<TApi>,
		handle: DeferredHandle,
		options?: DeferredFetchOptions,
	): AssistantMessageEventStream;
	cancelDeferred?(model: Model<TApi>, handle: DeferredHandle, options?: DeferredCancelOptions): Promise<void>;

	/**
	 * Image APIs `generateImages` implements, also before the provider lists a model on them. Callers
	 * also treat an api as implemented when the provider lists an image model on it, so unset changes nothing.
	 */
	readonly imageApis?: readonly ImageApi[];

	/** Present when the provider supports dedicated image models. Never rejects. */
	generateImages?(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ImagesOptions,
	): Promise<AssistantImages>;

	/**
	 * Classifier APIs `classify` implements, also before the provider lists a model on them. Callers
	 * also treat an api as implemented when the provider lists a classifier model on it, so unset changes nothing.
	 */
	readonly classifierApis?: readonly ClassifierApi[];

	/** Present when the provider supports structured classifier models. Never rejects. */
	classify?(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ClassifierOptions,
	): Promise<ClassifierResult>;
}

/**
 * Runtime collection of providers plus auth application and request
 * convenience. Providers own request behavior; `Models` resolves auth and
 * delegates each request to the provider that owns the model.
 *
 * Read accessors come in three flavors: the unqualified ones (`getModels`,
 * `getModel`, `getAvailable`) return chat models, the `*OfType` accessors
 * return one model type, and `getAllModels`/`getAllAvailable` return every type.
 */
export interface Models {
	getProviders(): readonly Provider[];
	getProvider(id: string): Provider | undefined;

	/**
	 * Sync read of last-known chat models from one provider or all providers.
	 * Best-effort: a provider whose `getModels()` throws yields no models.
	 */
	getModels(provider?: string): readonly Model<Api>[];

	/**
	 * Sync runtime chat model lookup against last-known lists. Dynamic model lists
	 * are typed as `Model<Api>`; narrow with the `hasApi()` type guard.
	 */
	getModel(provider: string, id: string): Model<Api> | undefined;

	/** Sync read of last-known models of one type from one provider or all providers. */
	getModelsOfType<TType extends ModelType>(type: TType, provider?: string): readonly ModelTypeMap[TType][];

	/** Sync runtime lookup of a model of one type against last-known lists. */
	getModelOfType<TType extends ModelType>(type: TType, provider: string, id: string): ModelTypeMap[TType] | undefined;

	/** Sync read of last-known models of every type from one provider or all providers. */
	getAllModels(provider?: string): readonly AnyModel[];

	/**
	 * Refresh selected configured dynamic providers concurrently (all when `providers` is omitted).
	 * Provider errors and cancellation are returned without rejecting; static, unknown, and
	 * unconfigured providers are skipped.
	 */
	refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>;

	/** Check whether a provider has complete auth configuration without refreshing OAuth. */
	checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined>;

	/** Return chat models whose providers have complete auth configuration. */
	getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]>;

	/** Return models of one type whose providers have complete auth configuration. */
	getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]>;

	/** Return models of every type whose providers have complete auth configuration. */
	getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]>;

	/**
	 * Resolve provider-scoped auth by provider id, or provider auth plus static
	 * model headers when passed a model. Includes a source label for status UI.
	 * Resolves `undefined` when the provider is unknown or unconfigured.
	 * Rejects with `ModelsError`: code "oauth" when a token refresh fails (the
	 * stored credential is preserved for retry; re-login fixes it), code "auth"
	 * when api-key resolution or the credential store fails. Request paths
	 * surface rejections as stream errors.
	 */
	getAuth(providerId: string, overrides?: AuthResolutionOverrides): Promise<AuthResult | undefined>;
	getAuth(model: AnyModel, overrides?: AuthResolutionOverrides): Promise<AuthResult | undefined>;

	/** Run a provider-owned login flow and persist its returned credential. */
	login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential>;

	/** Remove the stored credential for a provider. */
	logout(providerId: string, options?: AuthOperationOptions): Promise<void>;

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): AssistantMessageEventStream;

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage>;

	/**
	 * `onPrepared` observes the resolved model/options after auth and header preparation, immediately before provider
	 * dispatch. Treat them as read-only; do not retain or replay prepared options containing credentials.
	 */
	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
		onPrepared?: (model: Model<Api>, options: SimpleStreamOptions) => void,
	): AssistantMessageEventStream;
	completeSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage>;
	streamDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): AssistantMessageEventStream;
	fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): Promise<AssistantMessage>;
	cancelDeferred(model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredCancelOptions): Promise<void>;

	/**
	 * Generate images through the owning provider with auth resolved like
	 * `stream()`. Never rejects: unknown providers, unconfigured auth, and
	 * providers without `generateImages` return an error `AssistantImages`.
	 */
	generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ModelsImagesOptions,
	): Promise<AssistantImages>;

	/** Classify structured state through the owning provider. Never rejects. */
	classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	): Promise<ClassifierResult>;
}

export interface MutableModels extends Models {
	/** Global availability plus provider-local auth diagnostics. Storage failures still reject. */
	getAvailability(options?: AuthOperationOptions): Promise<{
		available: readonly Model<Api>[];
		auth: ReadonlyMap<string, AuthCheck | undefined>;
		errors: ReadonlyMap<string, Error>;
	}>;
	/** Upsert/replace by provider.id. Provider ids are unique. */
	setProvider(provider: Provider): void;
	deleteProvider(id: string): void;
	clearProviders(): void;
}

export interface CreateModelsOptions {
	credentials?: CredentialStore;
	modelsStore?: ModelsStore;
	authContext?: AuthContext;
	/** Default identity of every request; a request's `identity` overrides it field by field. */
	identity?: ClientIdentity;
}

/**
 * `override`'s headers over `base`'s, names compared case-insensitively: an override replaces every base header of its
 * name in any case. `undefined` when both are.
 */
export function mergeHeaders(
	base: ProviderHeaders | undefined,
	override: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
	if (!base && !override) return undefined;
	const merged = { ...base };
	for (const [name, value] of Object.entries(override ?? {})) {
		const lowerName = name.toLowerCase();
		for (const existingName of Object.keys(merged)) {
			if (existingName.toLowerCase() === lowerName) delete merged[existingName];
		}
		merged[name] = value;
	}
	return merged;
}

class ModelsImpl implements MutableModels {
	private providers = new Map<string, Provider>();
	private credentials: CredentialStore;
	private modelsStore: ModelsStore;
	private readonly storeIsolatesEntries: boolean;
	private authContext: AuthContext;
	private identity: ClientIdentity | undefined;
	private refreshGenerations = new Map<string, number>();
	private refreshControllers = new Map<string, AbortController>();
	private publicationChains = new Map<string, Promise<unknown>>();

	constructor(options?: CreateModelsOptions) {
		this.credentials = options?.credentials ?? new InMemoryCredentialStore();
		this.modelsStore = options?.modelsStore ?? new InMemoryModelsStore();
		this.storeIsolatesEntries =
			(this.modelsStore as ModelsStore & { readonly [MODELS_STORE_ISOLATES_ENTRIES]?: boolean })[
				MODELS_STORE_ISOLATES_ENTRIES
			] === true;
		this.authContext = options?.authContext ?? defaultAuthContext();
		this.identity = options?.identity;
	}

	setProvider(provider: Provider): void {
		this.supersedeProviderRefresh(provider.id);
		this.providers.set(provider.id, provider);
	}

	deleteProvider(id: string): void {
		this.supersedeProviderRefresh(id);
		this.providers.delete(id);
	}

	clearProviders(): void {
		for (const id of new Set([...this.providers.keys(), ...this.refreshControllers.keys()])) {
			this.supersedeProviderRefresh(id);
		}
		this.providers.clear();
	}

	getProviders(): readonly Provider[] {
		return Array.from(this.providers.values());
	}

	getProvider(id: string): Provider | undefined {
		return this.providers.get(id);
	}

	getModels(provider?: string): readonly Model<Api>[] {
		if (provider !== undefined) {
			const entry = this.providers.get(provider);
			if (!entry) return [];
			try {
				return entry.getModels();
			} catch {
				return [];
			}
		}

		const models: Model<Api>[] = [];
		for (const entry of this.providers.values()) {
			try {
				models.push(...entry.getModels());
			} catch {
				// Best-effort: ill-behaved providers yield no models.
			}
		}
		return models;
	}

	getAllModels(provider?: string): readonly AnyModel[] {
		if (provider !== undefined) {
			const entry = this.providers.get(provider);
			if (!entry) return [];
			try {
				return entry.getAllModels?.() ?? entry.getModels();
			} catch {
				return [];
			}
		}

		const models: AnyModel[] = [];
		for (const entry of this.providers.values()) {
			try {
				models.push(...(entry.getAllModels?.() ?? entry.getModels()));
			} catch {
				// Best-effort: ill-behaved providers yield no models.
			}
		}
		return models;
	}

	getModelsOfType<TType extends ModelType>(type: TType, provider?: string): readonly ModelTypeMap[TType][] {
		return this.getAllModels(provider).filter((model): model is ModelTypeMap[TType] => isModelType(model, type));
	}

	getModel(provider: string, id: string): Model<Api> | undefined {
		const entry = this.providers.get(provider);
		if (!entry) return undefined;
		const lookup = (entry.getModels as IndexedModelListFn<Model<Api>>)[MODEL_LOOKUP_FN];
		if (lookup) {
			try {
				return lookup(id);
			} catch {
				return undefined;
			}
		}
		return this.getModels(provider).find((model) => model.id === id);
	}

	getModelOfType<TType extends ModelType>(type: TType, provider: string, id: string): ModelTypeMap[TType] | undefined {
		return this.getModelsOfType(type, provider).find((model) => model.id === id);
	}

	private supersedeProviderRefresh(providerId: string): number {
		const generation = (this.refreshGenerations.get(providerId) ?? 0) + 1;
		this.refreshGenerations.set(providerId, generation);
		const previous = this.refreshControllers.get(providerId);
		if (previous) {
			this.refreshControllers.delete(providerId);
			previous.abort();
		}
		return generation;
	}

	private beginProviderRefresh(providerId: string): { generation: number; controller: AbortController } {
		const generation = this.supersedeProviderRefresh(providerId);
		const controller = new AbortController();
		this.refreshControllers.set(providerId, controller);
		return { generation, controller };
	}

	private publishProviderModels(
		providerId: string,
		generation: number,
		signal: AbortSignal,
		publication: ModelsPublication,
	): Promise<boolean> {
		const previous = this.publicationChains.get(providerId) ?? Promise.resolve();
		const queued = (async () => {
			await previous.catch(() => {});
			if (signal.aborted || this.refreshGenerations.get(providerId) !== generation) return false;

			if (publication.persist === null) {
				await this.modelsStore.delete(providerId, { signal });
			} else if (publication.persist !== undefined) {
				const entry = this.storeIsolatesEntries ? publication.persist : structuredClone(publication.persist);
				await this.modelsStore.write(providerId, entry, { signal });
			}

			if (signal.aborted || this.refreshGenerations.get(providerId) !== generation) return false;
			publication.update?.();
			return true;
		})();
		const tail = queued.catch(() => {});
		this.publicationChains.set(providerId, tail);
		void tail.then(() => {
			if (this.publicationChains.get(providerId) === tail) this.publicationChains.delete(providerId);
		});
		return raceWithAbortSignal(queued, signal);
	}

	private async runProviderRefreshPhase(
		provider: Provider & Required<Pick<Provider, "refreshModels">>,
		credential: Credential | undefined,
		allowNetwork: boolean,
		force: boolean | undefined,
		generation: number,
		signal: AbortSignal,
		readBatch?: object,
	): Promise<void> {
		const stored = await this.modelsStore.read(provider.id, { signal, readBatch });
		await provider.refreshModels({
			credential,
			stored: stored ? withKnownModelTypes(this.storeIsolatesEntries ? stored : structuredClone(stored)) : undefined,
			publish: (publication) => this.publishProviderModels(provider.id, generation, signal, publication),
			allowNetwork,
			force: allowNetwork ? force : undefined,
			signal,
			baseUrl: provider.baseUrl,
		});
	}

	async refresh(options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> {
		const allowNetwork = options.allowNetwork ?? true;
		const callerSignal = operationSignal(options.signal);
		const errors = new Map<string, Error>();
		if (callerSignal.aborted) return { aborted: true, errors };
		const selected = options.providers ? new Set(options.providers) : undefined;
		const refreshable = Array.from(this.providers.values()).filter(
			(provider): provider is Provider & Required<Pick<Provider, "refreshModels">> =>
				provider.refreshModels !== undefined && (!selected || selected.has(provider.id)),
		);

		const readBatch = options.readBatch ?? (refreshable.length > 1 ? {} : undefined);
		const refresh = Promise.all(
			refreshable.map(async (provider) => {
				const { generation, controller } = this.beginProviderRefresh(provider.id);
				const signal = AbortSignal.any([callerSignal, controller.signal]);
				const operation = (async () => {
					let storedCredential: Credential | undefined;
					let credentialError: unknown;
					try {
						storedCredential = await this.readCredential(provider.id, signal);
					} catch (error) {
						credentialError = error;
					}

					// Restore cached provider state before auth resolution or network access.
					await this.runProviderRefreshPhase(
						provider,
						storedCredential,
						false,
						undefined,
						generation,
						signal,
						readBatch,
					);
					if (credentialError !== undefined) throw credentialError;
					if (!allowNetwork || signal.aborted) return;

					const network = await this.resolveNetworkRefresh(provider, storedCredential, signal);
					if (!network) return;
					await this.runProviderRefreshPhase(
						provider,
						network.credential,
						true,
						options.force,
						generation,
						signal,
					);
				})();

				try {
					await raceWithAbortSignal(operation, signal);
				} catch (error) {
					if (!signal.aborted) {
						errors.set(
							provider.id,
							error instanceof Error
								? error
								: new ModelsError("model_source", `Model refresh failed for ${provider.id}`, { cause: error }),
						);
					}
				} finally {
					if (this.refreshControllers.get(provider.id) === controller) {
						this.refreshControllers.delete(provider.id);
					}
				}
			}),
		);

		try {
			await raceWithAbortSignal(refresh, callerSignal);
		} catch (error) {
			if (!callerSignal.aborted) throw error;
		}

		return { aborted: callerSignal.aborted, errors: new Map(errors) };
	}

	/** The credential for the network refresh phase, or undefined when the provider is not configured. */
	private async resolveNetworkRefresh(
		provider: Provider,
		stored: Credential | undefined,
		signal: AbortSignal,
	): Promise<{ credential?: Credential } | undefined> {
		if (provider.refreshModelsAuth === "configured") {
			return (await this.checkProviderAuth(provider, stored, signal)) ? {} : undefined;
		}
		const credential = await this.resolveRefreshCredential(provider, stored, signal);
		return credential ? { credential } : undefined;
	}

	private async resolveRefreshCredential(
		provider: Provider,
		stored: Credential | undefined,
		signal: AbortSignal,
	): Promise<Credential | undefined> {
		if (stored?.type === "oauth") {
			const oauth = provider.auth.oauth;
			if (!oauth) return undefined;
			if (Date.now() < stored.expires) return stored;
			if (signal.aborted) return undefined;
			// A refresh that has started survives cancellation or a superseding model refresh, so a
			// rotated refresh token is always persisted. A newer refresh then sees the fresh credential.
			return refreshStoredOAuthCredential(
				this.credentials,
				provider.id,
				oauth,
				(current) => Date.now() >= current.expires,
				signal,
			);
		}

		const apiKey = provider.auth.apiKey;
		if (!apiKey) return undefined;
		const credential = stored?.type === "api_key" ? stored : undefined;
		const result = await apiKey.resolve({ ctx: this.authContext, credential, signal });
		if (!result) return undefined;
		return { type: "api_key", key: result.auth.apiKey, env: result.env };
	}

	private async readCredential(providerId: string, signal: AbortSignal): Promise<Credential | undefined> {
		try {
			return await this.credentials.read(providerId, { signal });
		} catch (error) {
			throw new ModelsError("auth", `Credential store read failed for ${providerId}`, { cause: error });
		}
	}

	private async checkProviderAuth(
		provider: Provider,
		credential: Credential | undefined,
		signal: AbortSignal,
	): Promise<AuthCheck | undefined> {
		if (credential?.type === "oauth") {
			return provider.auth.oauth ? { source: "OAuth", type: "oauth" } : undefined;
		}
		const apiKey = provider.auth.apiKey;
		if (!apiKey) return undefined;
		if (apiKey.check) {
			try {
				return await apiKey.check({
					ctx: this.authContext,
					credential: credential?.type === "api_key" ? credential : undefined,
					signal,
				});
			} catch (error) {
				throw new ModelsError("auth", `API key auth check failed for provider ${provider.id}`, { cause: error });
			}
		}

		// Resolve with the credential read above. Reading it again could find an expired OAuth
		// credential written meanwhile and refresh it, which checking auth must never do (#11692).
		try {
			const resolution = await apiKey.resolve({ ctx: this.authContext, credential, signal });
			return resolution ? { source: resolution.source, type: "api_key" } : undefined;
		} catch (error) {
			throw new ModelsError("auth", `API key auth failed for provider ${provider.id}`, { cause: error });
		}
	}

	checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
		const signal = operationSignal(options?.signal);
		const check = (async () => {
			signal.throwIfAborted();
			const provider = this.providers.get(providerId);
			if (!provider) return undefined;
			return this.checkProviderAuth(provider, await this.readCredential(providerId, signal), signal);
		})();
		return raceWithAbortSignal(check, signal);
	}

	private async getAuthenticatedProviders(
		providerId: string | undefined,
		signal: AbortSignal,
		errors = new Map<string, Error>(),
	) {
		signal.throwIfAborted();
		const providers = providerId
			? [this.providers.get(providerId)].filter((entry) => entry !== undefined)
			: this.getProviders();
		const checks = await Promise.all(
			providers.map(async (provider) => {
				const credential = await this.readCredential(provider.id, signal);
				let auth: AuthCheck | undefined;
				try {
					auth = await this.checkProviderAuth(provider, credential, signal);
				} catch (error) {
					signal.throwIfAborted();
					if (providerId !== undefined) throw error;
					errors.set(provider.id, error instanceof Error ? error : new Error(String(error)));
				}
				return { provider, credential, auth };
			}),
		);
		return checks;
	}

	getAvailability(options?: AuthOperationOptions) {
		const signal = operationSignal(options?.signal);
		return raceWithAbortSignal(
			(async () => {
				const errors = new Map<string, Error>();
				const checks = await this.getAuthenticatedProviders(undefined, signal, errors);
				const available = checks.flatMap(({ provider, credential, auth }) => {
					if (!auth) return [];
					const models = provider.getModels();
					return provider.filterModels?.(models, credential) ?? models;
				});
				return { available, auth: new Map(checks.map(({ provider, auth }) => [provider.id, auth])), errors };
			})(),
			signal,
		);
	}

	getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
		const signal = operationSignal(options?.signal);
		const available = (async () => {
			const providers = await this.getAuthenticatedProviders(providerId, signal);
			return providers.flatMap(({ provider, credential, auth }) => {
				if (!auth) return [];
				const models = provider.getModels();
				return provider.filterModels?.(models, credential) ?? models;
			});
		})();
		return raceWithAbortSignal(available, signal);
	}

	async getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]> {
		return (await this.getAllAvailable(providerId, options)).filter((model): model is ModelTypeMap[TType] =>
			isModelType(model, type),
		);
	}

	getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]> {
		const signal = operationSignal(options?.signal);
		const available = (async () => {
			const providers = await this.getAuthenticatedProviders(providerId, signal);
			return providers.flatMap(({ provider, credential, auth }) => {
				if (!auth) return [];
				const models = provider.getAllModels?.() ?? provider.getModels();
				if (provider.filterAllModels) return provider.filterAllModels(models, credential);
				if (!provider.filterModels) return models;
				const availableChatIds = new Set(
					provider.filterModels(provider.getModels(), credential).map((model) => model.id),
				);
				return models.filter((model) => !isModelType(model, "chat") || availableChatIds.has(model.id));
			});
		})();
		return raceWithAbortSignal(available, signal);
	}

	getAuth(providerId: string, overrides?: AuthResolutionOverrides): Promise<AuthResult | undefined>;
	getAuth(model: AnyModel, overrides?: AuthResolutionOverrides): Promise<AuthResult | undefined>;
	async getAuth(
		providerOrModel: string | AnyModel,
		overrides?: AuthResolutionOverrides,
	): Promise<AuthResult | undefined> {
		const signal = operationSignal(overrides?.signal);
		const providerId = typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider;
		const provider = this.providers.get(providerId);
		if (!provider) return undefined;
		const result = await resolveProviderAuth(provider, this.credentials, this.authContext, { ...overrides, signal });
		if (!result || typeof providerOrModel === "string" || !providerOrModel.headers) return result;
		return {
			...result,
			auth: {
				...result.auth,
				headers: mergeHeaders(result.auth.headers, providerOrModel.headers),
			},
		};
	}

	async login(
		providerId: string,
		type: AuthType,
		interaction: AuthInteraction,
		options?: LoginOptions,
	): Promise<Credential> {
		const signal = operationSignal(interaction.signal);
		signal.throwIfAborted();
		const provider = this.providers.get(providerId);
		if (!provider) throw new ModelsError("provider", `Unknown provider: ${providerId}`);
		const method = type === "oauth" ? provider.auth.oauth : provider.auth.apiKey;
		if (!method?.login) {
			throw new ModelsError("auth", `${provider.name} does not support ${type} login`);
		}
		// The optional member is bound, not only spread: it may live on a prototype (a class instance).
		const loginOperation: Promise<Credential> = method.login(
			{ ...interaction, signal, catchRedirect: interaction.catchRedirect?.bind(interaction) },
			options,
		);
		const credential = await raceWithAbortSignal(loginOperation, signal);
		let mutationStarted = false;
		let markMutationStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markMutationStarted = resolve;
		});
		const mutation = this.credentials.modify(
			providerId,
			async () => {
				mutationStarted = true;
				markMutationStarted?.();
				return credential;
			},
			{ signal },
		);
		void mutation.catch(() => {});
		try {
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => {
					if (!mutationStarted) reject(signal.reason);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				void Promise.race([started, mutation]).then(
					() => {
						signal.removeEventListener("abort", onAbort);
						resolve();
					},
					(error: unknown) => {
						signal.removeEventListener("abort", onAbort);
						reject(error);
					},
				);
				if (signal.aborted) onAbort();
			});
			await mutation;
		} catch (error) {
			signal.throwIfAborted();
			throw new ModelsError("auth", `Credential store modify failed for ${providerId}`, { cause: error });
		}
		return credential;
	}

	async logout(providerId: string, options?: AuthOperationOptions): Promise<void> {
		const signal = operationSignal(options?.signal);
		signal.throwIfAborted();
		try {
			await this.credentials.delete(providerId, { signal });
		} catch (error) {
			signal.throwIfAborted();
			throw new ModelsError("auth", `Credential store delete failed for ${providerId}`, { cause: error });
		}
	}

	private requireProvider(model: AnyModel): Provider {
		const provider = this.providers.get(model.provider);
		if (!provider) {
			throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
		}
		return provider;
	}

	private requireChatProvider(model: Model<Api>): Provider {
		assertChatModel(model);
		return this.requireProvider(model);
	}

	private async applyAuth<
		TModel extends AnyModel,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
	>(
		model: TModel,
		options: TOptions | undefined,
	): Promise<{
		requestModel: TModel;
		requestOptions: Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;
	}> {
		this.requireProvider(model);
		const resolution = await this.getAuth(model, {
			apiKey: options?.apiKey,
			env: options?.env,
			signal: options?.signal,
		});
		if (!resolution) {
			throw new ModelsError("auth", `Provider is not configured: ${model.provider}`);
		}
		const auth = resolution.auth;

		// Explicit request options win per-field; the Models-only transform runs last.
		const apiKey = options?.apiKey ?? auth.apiKey;
		const requestModel: TModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
		const sessionId =
			options && "sessionId" in options && typeof options.sessionId === "string" ? options.sessionId : undefined;
		let headers = mergeHeaders(
			mergeHeaders(getOpenCodeSessionHeaders(requestModel, sessionId), auth.headers),
			options?.headers,
		);
		if (options?.transformHeaders) headers = await options.transformHeaders(headers ?? {}, requestModel);
		const env = resolution.env || options?.env ? { ...(resolution.env ?? {}), ...(options?.env ?? {}) } : undefined;
		const identity = mergeClientIdentity(this.identity, options?.identity);
		const { transformHeaders: _transformHeaders, ...providerOptions } = options ?? {};
		const requestOptions = {
			...providerOptions,
			apiKey,
			headers,
			env,
			...(identity === undefined ? {} : { identity }),
		} as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;

		return { requestModel, requestOptions };
	}

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): AssistantMessageEventStream {
		const transcript = normalizeContext(context);
		return lazyStream(
			model,
			async () => {
				const provider = this.requireChatProvider(model);
				const { requestModel, requestOptions } = await this.applyAuth(
					model,
					options as ModelsApiStreamOptions<Api> | undefined,
				);
				return provider.stream(requestModel, transcript, requestOptions as ApiStreamOptions<TApi>);
			},
			observeModelRequest(model, options, false),
			options?.signal,
		);
	}

	async complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage> {
		return this.stream(model, context, options).result();
	}

	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
		onPrepared?: (model: Model<Api>, options: SimpleStreamOptions) => void,
	): AssistantMessageEventStream {
		const transcript = normalizeContext(context);
		return lazyStream(
			model,
			async () => {
				const provider = this.requireChatProvider(model);
				const { requestModel, requestOptions } = await this.applyAuth(model, options);
				onPrepared?.(requestModel, requestOptions as SimpleStreamOptions);
				return provider.streamSimple(requestModel, transcript, requestOptions as SimpleStreamOptions);
			},
			observeModelRequest(model, options, false),
			options?.signal,
		);
	}

	async completeSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
	): Promise<AssistantMessage> {
		return this.streamSimple(model, context, options).result();
	}

	streamDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): AssistantMessageEventStream {
		return lazyStream(
			model,
			async () => {
				const provider = this.requireChatProvider(model);
				if (!provider.fetchDeferred) {
					throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
				}
				const { requestModel, requestOptions } = await this.applyAuth(model, options);
				return provider.fetchDeferred(requestModel, handle, requestOptions as DeferredFetchOptions);
			},
			observeModelRequest(model, options, true),
			options?.signal,
		);
	}

	async fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): Promise<AssistantMessage> {
		return this.streamDeferred(model, handle, options).result();
	}

	async cancelDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredCancelOptions,
	): Promise<void> {
		const provider = this.requireChatProvider(model);
		if (!provider.cancelDeferred) {
			throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
		}
		const { requestModel, requestOptions } = await this.applyAuth(model, options);
		await provider.cancelDeferred(requestModel, handle, requestOptions);
	}

	async generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ModelsImagesOptions,
	): Promise<AssistantImages> {
		try {
			assertImageModel(model);
			const provider = this.requireProvider(model);
			if (!provider.generateImages) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support image generation`);
			}
			const { requestModel, requestOptions } = await this.applyAuth(model, options);
			return await provider.generateImages(requestModel, context, requestOptions);
		} catch (error) {
			return imageErrorResult(model, error, options?.signal?.aborted);
		}
	}

	async classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	): Promise<ClassifierResult> {
		try {
			assertClassifierModel(model);
			assertClassifierInputSupported(model, context);
			const provider = this.requireProvider(model);
			if (!provider.classify) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support classification`);
			}
			const { requestModel, requestOptions } = await this.applyAuth(model, options);
			return await provider.classify(requestModel, context, requestOptions);
		} catch (error) {
			return classifierErrorResult(model, error, options?.signal?.aborted);
		}
	}
}

export function createModels(options?: CreateModelsOptions): MutableModels {
	return new ModelsImpl(options);
}

export interface CreateProviderOptions<TApi extends Api = Api> {
	id: string;
	/** Display name. Default: `id`. */
	name?: string;
	baseUrl?: string;
	headers?: ProviderHeaders;
	/** Whether pooled WebSockets and continuations are partitioned per member identity. See `Provider.memberIsolatedWebSockets`. */
	memberIsolatedWebSockets?: boolean;
	/** Required — every provider has auth semantics, even ambient/keyless ones. */
	auth: ProviderAuth;
	/**
	 * Static baseline models of every type (empty for purely dynamic providers).
	 * Models without `type` are chat models. Pass a thunk to defer catalog evaluation
	 * until the provider's models are first read.
	 */
	models: readonly ProviderModel<TApi>[] | (() => readonly ProviderModel<TApi>[]);
	/**
	 * Fetch a dynamic model overlay of every type. createProvider restores and
	 * publishes it transactionally and drops models of unknown types.
	 */
	fetchModels?: (context: RefreshModelsContext) => Promise<readonly ProviderModel<TApi>[]>;
	/** Optional provider-recommended default chat model id. See `Provider.getDefaultModelId`. */
	getDefaultModelId?: () => string | undefined;
	/** Credential-specific chat model availability. See `Provider.filterModels`. */
	filterModels?: (models: readonly Model<TApi>[], credential: Credential | undefined) => readonly Model<TApi>[];
	/** Credential-specific availability across every model type. See `Provider.filterAllModels`. */
	filterAllModels?: (
		models: readonly ProviderModel<TApi>[],
		credential: Credential | undefined,
	) => readonly ProviderModel<TApi>[];
	/**
	 * Chat implementation: a single one for all chat models, or a map keyed by
	 * `model.api` for mixed-API providers. Optional when `images` or
	 * `classifiers` is given.
	 */
	api?: ProviderStreams | Partial<Record<TApi, ProviderStreams>>;
	/** Image-generation implementations keyed by `model.api`. */
	images?: Partial<Record<ImageApi, ProviderImages>>;
	/** Classifier implementations keyed by `model.api`. */
	classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;
}

/**
 * Builds a provider from parts. Built-in provider factories and models.json
 * custom providers both go through this. A single `api` streams all chat
 * models; an `api` map dispatches on `model.api`, and a model whose api has
 * no entry produces a stream error. One-shot operation maps dispatch on
 * `model.api` the same way. At least one concrete implementation across
 * `api`/`images`/`classifiers` is required; empty maps are rejected.
 */
export function createProvider<TApi extends Api = Api>(input: CreateProviderOptions<TApi>): Provider<TApi> {
	const single =
		input.api && typeof (input.api as ProviderStreams).stream === "function"
			? (input.api as ProviderStreams)
			: undefined;
	const byApi = single || !input.api ? undefined : (input.api as Partial<Record<string, ProviderStreams>>);
	const images = input.images as Partial<Record<string, ProviderImages>> | undefined;
	const classifiers = input.classifiers as Partial<Record<string, ProviderClassifier>> | undefined;
	const streams = single ? [single] : Object.values(byApi ?? {}).filter((entry) => entry !== undefined);
	const imageApis = Object.keys(images ?? {}).filter((api) => images?.[api] !== undefined);
	const classifierApis = Object.keys(classifiers ?? {}).filter((api) => classifiers?.[api] !== undefined);
	if (streams.length === 0 && imageApis.length === 0 && classifierApis.length === 0) {
		throw new Error(`Provider ${input.id}: at least one of "api", "images", or "classifiers" is required.`);
	}

	const modelsSource = input.models;
	let resolvedBaseline: readonly ProviderModel<TApi>[] | undefined =
		typeof modelsSource === "function" ? undefined : [...modelsSource];
	const getBaselineModels = (): readonly ProviderModel<TApi>[] => {
		resolvedBaseline ??= [...(modelsSource as () => readonly ProviderModel<TApi>[])()];
		return resolvedBaseline;
	};
	const fetchModels = input.fetchModels;
	const chatModelsOf = (models: readonly ProviderModel<TApi>[]): readonly Model<TApi>[] =>
		models.filter((model): model is Model<TApi> => isModelType(model, "chat"));
	// A single implementation carries no API name. Discover its APIs from the baseline, never a refreshed
	// overlay, and only when requested so constructing a provider doesn't load its catalog.
	let chatApis = single ? undefined : Object.keys(byApi ?? {}).filter((api) => byApi?.[api] !== undefined);
	// Merged once per publish, not per read: getModels() is on hot paths such as Models.getModel() (#12311).
	let allModels: readonly ProviderModel<TApi>[] | undefined = resolvedBaseline;
	let chatModels: readonly Model<TApi>[] | undefined = resolvedBaseline ? chatModelsOf(resolvedBaseline) : undefined;
	let chatModelIndex: Map<string, Model<TApi>> | undefined;
	const getAllModels: IndexedModelListFn<ProviderModel<TApi>> = (): readonly ProviderModel<TApi>[] => {
		if (allModels === undefined) {
			allModels = getBaselineModels();
		}
		return allModels;
	};
	const getChatModels: IndexedModelListFn<Model<TApi>> = (): readonly Model<TApi>[] => {
		if (chatModels === undefined) {
			chatModels = chatModelsOf(getAllModels());
		}
		return chatModels;
	};
	getAllModels[IMMUTABLE_MODEL_LIST_FN] = true;
	getChatModels[IMMUTABLE_MODEL_LIST_FN] = true;
	getChatModels[MODEL_LOOKUP_FN] = (id: string): Model<TApi> | undefined => {
		if (chatModelIndex === undefined) {
			const index = new Map<string, Model<TApi>>();
			for (const model of getChatModels()) {
				if (!index.has(model.id)) index.set(model.id, model);
			}
			chatModelIndex = index;
		}
		return chatModelIndex.get(id);
	};
	const setDynamicModels = (dynamicModels: readonly ProviderModel<TApi>[]): void => {
		const merged = [...getBaselineModels()];
		const indexByKey = new Map<string, number>();
		const keyOf = (model: ProviderModel<TApi>) => `${getModelType(model)}\0${model.id}`;
		merged.forEach((model, index) => {
			const key = keyOf(model);
			if (!indexByKey.has(key)) indexByKey.set(key, index);
		});
		for (const model of dynamicModels) {
			const key = keyOf(model);
			const index = indexByKey.get(key);
			if (index !== undefined) {
				merged[index] = model;
			} else {
				indexByKey.set(key, merged.length);
				merged.push(model);
			}
		}
		allModels = merged;
		chatModels = chatModelsOf(merged);
		chatModelIndex = undefined;
	};
	const apiFor = (model: Model<Api>): ProviderStreams | undefined => single ?? byApi?.[model.api];

	const dispatch = (
		model: Model<Api>,
		run: (streams: ProviderStreams) => AssistantMessageEventStream,
		signal?: AbortSignal,
	): AssistantMessageEventStream => {
		const streams = apiFor(model);
		if (!streams) {
			return lazyStream(
				model,
				async () => {
					throw new ModelsError("stream", `Provider ${input.id} has no API implementation for "${model.api}"`);
				},
				undefined,
				signal,
			);
		}
		return run(streams);
	};

	const provider: Provider<TApi> = {
		id: input.id,
		name: input.name ?? input.id,
		baseUrl: input.baseUrl,
		headers: input.headers,
		auth: input.auth,
		getModels: getChatModels,
		getAllModels,
		getDefaultModelId: input.getDefaultModelId,
		refreshModels: fetchModels
			? async (context) => {
					if (context.stored) {
						const restored = context.stored.models
							.filter((model) => model.provider === input.id)
							.map((model) => model as ProviderModel<TApi>);
						if (
							!(await context.publish({
								update: () => setDynamicModels(restored),
							}))
						) {
							return;
						}
					}
					if (!context.allowNetwork || context.signal.aborted) return;
					const fetched = await fetchModels(context);
					if (context.signal.aborted) return;
					const refreshed = fetched.filter(hasKnownModelType);
					await context.publish({
						persist: { models: refreshed, checkedAt: Date.now() },
						update: () => setDynamicModels(refreshed),
					});
				}
			: undefined,
		filterModels: input.filterModels,
		filterAllModels: input.filterAllModels,
		...(input.memberIsolatedWebSockets ? { memberIsolatedWebSockets: true } : {}),
		get chatApis() {
			chatApis ??= [...new Set(chatModelsOf(getBaselineModels()).map((model) => model.api))];
			return chatApis.length > 0 ? chatApis : undefined;
		},
		...(imageApis.length > 0 && { imageApis }),
		...(classifierApis.length > 0 && { classifierApis }),
		stream: (model, context, options) =>
			dispatch(model, (streams) => streams.stream(model, context, options), options?.signal),
		streamSimple: (model, context, options) =>
			dispatch(model, (streams) => streams.streamSimple(model, context, options), options?.signal),
	};

	if (streams.some((entry) => entry.fetchDeferred !== undefined)) {
		provider.fetchDeferred = (model, handle, options) =>
			lazyStream(
				model,
				async () => {
					const implementation = apiFor(model);
					if (!implementation?.fetchDeferred) {
						throw new ModelsError(
							"provider",
							`Provider ${input.id} does not support deferred responses for "${model.api}"`,
						);
					}
					return implementation.fetchDeferred(model, handle, options);
				},
				undefined,
				options?.signal,
			);
	}
	if (streams.some((entry) => entry.cancelDeferred !== undefined)) {
		provider.cancelDeferred = async (model, handle, options) => {
			const implementation = apiFor(model);
			if (!implementation?.cancelDeferred) {
				throw new ModelsError(
					"provider",
					`Provider ${input.id} cannot cancel deferred responses for "${model.api}"`,
				);
			}
			await implementation.cancelDeferred(model, handle, options);
		};
	}
	if (images && imageApis.length > 0) {
		provider.generateImages = async (model, context, options) => {
			const implementation = images[model.api];
			if (!implementation) {
				return imageErrorResult(
					model,
					new ModelsError(
						"provider",
						`Provider ${input.id} has no image generation implementation for "${model.api}"`,
					),
				);
			}
			return implementation.generateImages(model, context, options);
		};
	}
	if (classifiers && classifierApis.length > 0) {
		provider.classify = async (model, context, options) => {
			const implementation = classifiers[model.api];
			if (!implementation) {
				return classifierErrorResult(
					model,
					new ModelsError("provider", `Provider ${input.id} has no classifier implementation for "${model.api}"`),
				);
			}
			return implementation.classify(model, context, options);
		};
	}

	return provider;
}

/**
 * Runtime-checked narrowing for dynamically looked-up models:
 *
 * ```ts
 * const model = models.getModel("anthropic", "claude-opus-4-7");
 * if (model && hasApi(model, "anthropic-messages")) {
 *   // model: Model<"anthropic-messages">, stream options fully typed
 * }
 * ```
 *
 * Non-chat models never match, even when their api id equals `api`.
 */
export function hasApi<TApi extends Api>(model: AnyModel, api: TApi): model is Model<TApi> {
	return isModelType(model, "chat") && model.api === api;
}

/** Hosted and client clocks use the same rolling window. */
export const OPENAI_PERSISTENT_DEADLINE = "24h" as const;
export const OPENAI_PERSISTENT_BUDGET_MS = 86_400_000;
export const OPENAI_PERSISTENT_REFRESH_MS = 43_200_000;

/** Keep only the route decision for synchronous controls, never the credential. */
export function chatGPTSignInRoute(apiKey: string | undefined, baseUrl?: string): (model: Model<Api>) => boolean {
	const accessToken = apiKey !== undefined && !apiKey.startsWith("sk-");
	return (model) =>
		accessToken && model.provider === "openai" && (baseUrl || model.baseUrl) === "https://api.openai.com/v1";
}

/** Direct OpenAI requests with non-sk credentials use Sign in with ChatGPT. */
export function isChatGPTSignIn(model: Model<Api>, apiKey: string | undefined): boolean {
	return chatGPTSignInRoute(apiKey)(model);
}

/** Whether the selected Responses route supports persistent reasoning. */
export function supportsPersistentMode(model: Model<Api>): boolean {
	return (
		(hasApi(model, "openai-responses") ||
			hasApi(model, "openai-codex-responses") ||
			hasApi(model, "azure-openai-responses")) &&
		model.compat?.supportsPersistentMode === true
	);
}

/** Continuations do not necessarily repeat the deadline item that started the hosted window. */
export function isHostedPersistentReply(reply: AssistantMessage): boolean {
	return (
		reply.stopReason !== "error" &&
		reply.stopReason !== "aborted" &&
		(reply.providerThinkingLevel === "persistent" ||
			reply.persistentDeadline !== undefined ||
			reply.openaiResponsesReplay?.timingItems.some(({ item }) => item.type === "reasoning_deadline") === true)
	);
}

/** A hosted clock can only be introduced before the first reply and cannot be removed mid-window. */
export function persistentHistory(
	model: Model<Api>,
	messages: readonly { role: string }[],
): "fresh" | "fixed" | "hosted" {
	let fixed = false;
	for (const message of messages) {
		if (message.role === "system") {
			const windows = (message as SystemMessage).hostedPersistentModels;
			if (windows?.some((w) => w.provider === model.provider && w.api === model.api && w.model === model.id))
				return "hosted";
		}
		if (message.role !== "assistant") continue;
		const reply = message as AssistantMessage;
		if (
			reply.provider !== model.provider ||
			reply.api !== model.api ||
			reply.model !== model.id ||
			reply.stopReason === "error" ||
			reply.stopReason === "aborted"
		)
			continue;
		if (isHostedPersistentReply(reply)) return "hosted";
		fixed = true;
	}
	return fixed ? "fixed" : "fresh";
}

/**
 * How a chat model accepts mid-conversation tool changes without rewriting the leading
 * request-level tool list and invalidating the prompt prefix cache:
 * - `"changes"`: supports adding, updating, and removing tools inline in the transcript.
 * - `"additions"`: supports adding tools mid-conversation without rewriting prior tools.
 * - `"none"`: mutating tools rewrites the top-level request tool list.
 */
export type MidConvoToolSupport = "none" | "additions" | "changes";

export interface MidConvoToolSupportCompat {
	supportsMidConvoSystemMessages?: boolean;
	supportsMidConvoToolChanges?: boolean;
	supportsMidConvoToolAdditions?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
}

/**
 * Whether `model` supports cache-preserving mid-conversation tool additions or changes.
 * Provider adapters that resolve derived compat flags pass their resolved compat as `compatOverride`.
 */
export function getMidConvoToolSupport(
	model: AnyModel | undefined,
	compatOverride?: MidConvoToolSupportCompat,
): MidConvoToolSupport {
	if (!model || !isModelType(model, "chat")) return "none";
	if (hasApi(model, "google-interactions")) {
		return supportsGoogleInteractionsMidConvoToolChanges(model, compatOverride) ? "changes" : "none";
	}
	if (hasApi(model, "anthropic-messages")) {
		const flag = (key: "supportsMidConvoSystemMessages" | "supportsMidConvoToolChanges") =>
			(compatOverride?.[key] ?? model.compat?.[key]) === true;
		return flag("supportsMidConvoSystemMessages") && flag("supportsMidConvoToolChanges") ? "changes" : "none";
	}
	if (
		hasApi(model, "openai-responses") ||
		hasApi(model, "openai-codex-responses") ||
		hasApi(model, "azure-openai-responses")
	) {
		const flag = (key: "supportsMidConvoSystemMessages" | "supportsAdditionalTools" | "supportsToolSearch") =>
			(compatOverride?.[key] ?? model.compat?.[key]) === true;
		if (flag("supportsMidConvoSystemMessages") && flag("supportsAdditionalTools")) {
			return "changes";
		}
		return flag("supportsToolSearch") ? "additions" : "none";
	}
	if (hasApi(model, "openai-completions")) {
		const flag = (
			key: "supportsMidConvoSystemMessages" | "supportsMidConvoToolChanges" | "supportsMidConvoToolAdditions",
		) => (compatOverride?.[key] ?? model.compat?.[key]) === true;
		if (!flag("supportsMidConvoSystemMessages")) return "none";
		if (flag("supportsMidConvoToolChanges")) return "changes";
		if (flag("supportsMidConvoToolAdditions")) return "additions";
		return "none";
	}
	return "none";
}

export function calculateCost(model: AnyModel, usage: Usage): Usage["cost"] {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	let rates: ModelCostRates = model.cost;
	let matchedThreshold = -1;
	for (const tier of model.cost.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}

	// Anthropic charges 2x base input for 1h cache writes; OpenAI charges 2.5x for 12h cache writes.
	const longWrite1h = usage.cacheWrite1h ?? 0;
	const longWrite12h = usage.cacheWrite12h ?? 0;
	const shortWrite = Math.max(0, usage.cacheWrite - longWrite1h - longWrite12h);
	// Image models price image tokens at `imageOutput` and the rest of output at `output`. Without the
	// provider's split, all output counts as image tokens: the image price never undercharges.
	const imageRate = model.cost.imageOutput;
	const imageTokens = imageRate === undefined ? 0 : Math.min(usage.output, usage.imageOutput ?? usage.output);
	usage.cost.input = (rates.input / 1000000) * usage.input;
	usage.cost.output = (rates.output * (usage.output - imageTokens) + (imageRate ?? 0) * imageTokens) / 1000000;
	usage.cost.cacheRead = (rates.cacheRead / 1000000) * usage.cacheRead;
	usage.cost.cacheWrite =
		(rates.cacheWrite * shortWrite + rates.input * 2 * longWrite1h + rates.input * 2.5 * longWrite12h) / 1000000;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	usage.cost.totalFromProvider = false;
	return usage.cost;
}

const EXTENDED_THINKING_LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];

	return EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function clampThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	const availableLevels = getSupportedThinkingLevels(model);
	if (availableLevels.includes(level)) return level;

	const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return availableLevels[0] ?? "off";

	for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	return availableLevels[0] ?? "off";
}

/**
 * Check if two models are equal by comparing their type, id, and provider.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual(a: AnyModel | null | undefined, b: AnyModel | null | undefined): boolean {
	if (!a || !b) return false;
	return getModelType(a) === getModelType(b) && a.id === b.id && a.provider === b.provider;
}
