import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type AnyModel,
	type Api,
	type ApiStreamOptions,
	type AssistantImages,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type AuthCheck,
	type AuthInteraction,
	type AuthOperationOptions,
	type AuthResult,
	type AuthType,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type ClassifierResult,
	type Context,
	type Credential,
	type CredentialInfo,
	type CredentialStore,
	chatGPTSignInRoute,
	clampThinkingLevel,
	countLeadingSystemMessages,
	createModels,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	type DeferredHandle,
	defaultProviderAuthContext,
	type FetchFunction,
	type GoogleInteractionsOptions,
	getCurrentSystemMessage,
	getOpenCodeSessionHeaders,
	hasApi,
	type ImageApi,
	type ImageModel,
	type ImagesContext,
	type ImagesOptions,
	isChatGPTSignIn,
	type LoginOptions,
	lazyStream,
	type Message,
	type Model,
	type Models,
	type ModelsApiStreamOptions,
	type ModelsClassifierOptions,
	type ModelsDeferredCancelOptions,
	type ModelsDeferredFetchOptions,
	ModelsError,
	type ModelsImagesOptions,
	type ModelsRefreshOptions,
	type ModelsRefreshResult,
	type ModelsRequestTransforms,
	type ModelsSimpleStreamOptions,
	type ModelsStore,
	type ModelThinkingLevel,
	type ModelType,
	type ModelTypeMap,
	type MutableModels,
	markTransportFetch,
	normalizeContext,
	type Provider,
	type ProviderHeaders,
	type ProviderRequestOptions,
	type ProviderResponse,
	resolveProviderSummary,
	type SimpleStreamOptions,
	type StreamOptions,
	supportsPersistentMode,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { resolveGoogleInteractionsThreadAnchor } from "@earendil-works/pi-ai/api/google-interactions-thread";
import * as builtinProviderCatalog from "@earendil-works/pi-ai/providers/all";
import { personalizeOpenRouterCatalog } from "@earendil-works/pi-ai/providers/openrouter";
import { googleFilesBaseUrl } from "@earendil-works/pi-ai/utils/google-video";
import {
	assertChatModel,
	assertClassifierInputSupported,
	assertClassifierModel,
	assertImageModel,
	classifierErrorResult,
	imageErrorResult,
	supportsGoogleInteractionsMidConvoSystemMessages,
} from "@earendil-works/pi-ai/utils/model-operations";
import { getAgentDir } from "../config.ts";
import { operationSignal, raceWithAbortSignal } from "../utils/abort.ts";
import { isOfflineModeEnabled } from "../utils/env-flags.ts";
import { fileRevision, normalizePath } from "../utils/paths.ts";
import { AuthStorage as DefaultAuthStorage } from "./auth-storage.ts";
import { PI_GOOGLE_AI_ULTRA_CLIENT } from "./client-identity.ts";
import { isSessionTransportFetch } from "./http-dispatcher.ts";
import { resolveSameHostLoopbackBaseUrl } from "./local-loopback-url.ts";
import { ModelConfig } from "./model-config.ts";
import {
	createModelUnavailability,
	type ModelAllowlist,
	type ModelUnavailability,
	type ModelUnavailableCause,
} from "./model-unavailability.ts";
import { FileModelsStore, InMemoryCodingAgentModelsStore } from "./models-store.ts";
import {
	type AuthStatus,
	type CompatibilityRequestConfig,
	composeModelProvider,
	configuredApiKey,
	configuredRequestAuthStatus,
	hasRequestHeaderCommand,
	type ProviderAuthFallback,
	type ProviderConfigInput,
	resolveCompatibilityRequestConfig,
	resolveConfiguredModelHeaders,
	validateExtensionProvider,
} from "./provider-composer.ts";
import { withPersonalizedCatalog, withRemoteCatalog } from "./remote-catalog-provider.ts";
import {
	createRequestImageFitCache,
	fitClassifierImagesForModel,
	fitContextImagesToRequestLimit,
	resolveEffectiveImageRequestLimits,
} from "./request-image-budget.ts";
import { isCommandConfigValue, resolveConfigValue } from "./resolve-config-value.ts";
import { settleRuntimeCleanup } from "./runtime-cleanup.ts";
import { RuntimeCredentials } from "./runtime-credentials.ts";
import { canonicalFileContext } from "./video/prepare.ts";
import { VideoRuntime } from "./video/runtime.ts";
import {
	createVirtualModel,
	findLatestResponse,
	isVirtualModel,
	type ModelRoute,
	type ModelRouteReason,
	type VirtualModelDefinition,
	withVirtualModels,
} from "./virtual-models.ts";

interface PreparedStreamContext {
	context: TranscriptContext;
	canonicalContext?: TranscriptContext;
	prepareFullContext?: () => Promise<TranscriptContext>;
}

function requestMedia(messages: readonly Message[]): "file" | "other" | undefined {
	let media: "other" | undefined;
	for (const message of messages) {
		if ((message.role === "user" || message.role === "toolResult") && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part.type === "video" || part.type === "document") return "file";
				if (part.type !== "text") media = "other";
			}
		}
	}
	return media;
}

interface RegisteredVirtualModel {
	model: Model<Api>;
	route: VirtualModelDefinition["route"];
}

interface ProviderRefresh extends PromiseWithResolvers<ModelsRefreshResult> {
	controller: AbortController;
}

interface ModelRefresh {
	seq: number;
	providers: Map<string, ProviderRefresh>;
}

interface StartupRefresh {
	provider: string;
	ready: () => void;
}

interface InitialModelConfig {
	config: ModelConfig;
	revision: string | undefined;
}

function getModelConfigRevisionSync(modelsPath: string | undefined): string | undefined {
	if (!modelsPath) return "none";
	try {
		return fileRevision(statSync(normalizePath(modelsPath), { bigint: true }));
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined;
	}
}

async function getModelConfigRevision(modelsPath: string | undefined): Promise<string | undefined> {
	if (!modelsPath) return "none";
	try {
		return fileRevision(await stat(normalizePath(modelsPath), { bigint: true }));
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined;
	}
}

type ModelAvailability = Awaited<ReturnType<MutableModels["getAvailability"]>>;

interface ModelRuntimeSnapshot {
	available: readonly Model<Api>[];
	configuredProviders: ReadonlySet<string>;
	storedProviders: ReadonlySet<string>;
	auth: ReadonlyMap<string, AuthCheck | undefined>;
}

export interface CreateModelRuntimeOptions {
	/** Credential storage. Defaults to the file at authPath. */
	credentials?: CredentialStore;
	authPath?: string;
	modelsPath?: string | null;
	modelsStore?: ModelsStore;
	modelsStorePath?: string;
	/** Allow create() to refresh model catalogs over the network. Defaults to false. */
	allowModelNetwork?: boolean;
	/** Timeout for the create-time network model refresh. */
	modelRefreshTimeoutMs?: number;
	catalogBaseUrl?: string;
	/** Optional caller cancellation for initial cache restoration and availability checks. */
	signal?: AbortSignal;
	/** Skip initial catalog and availability refresh. Static models remain available. */
	refreshOnCreate?: boolean;
	/** @internal CLI startup may use this provider before unrelated stored commands finish. */
	startupProvider?: string;
}

export interface ModelRuntimeAuthOverrides extends AuthOperationOptions {
	apiKey?: string;
	env?: Record<string, string>;
	/** Require this much remaining OAuth-token validity; defaults to five minutes. */
	minOAuthValidityMs?: number;
}

export type CredentialSynchronizationOperation = "login" | "logout" | "setRuntimeApiKey" | "removeRuntimeApiKey";

/** Credentials changed successfully, but the local model/auth snapshot could not be synchronized. */
export class CredentialSynchronizationError extends Error {
	readonly providerId: string;
	readonly operation: CredentialSynchronizationOperation;
	readonly credential: Credential | undefined;

	constructor(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		options: ErrorOptions,
	) {
		super(`Credential ${operation} committed for ${providerId}, but local synchronization failed`, options);
		this.name = "CredentialSynchronizationError";
		this.providerId = providerId;
		this.operation = operation;
		this.credential = credential;
	}
}

function mergeHeaders(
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

type PreparedRequest<
	TModel extends AnyModel,
	TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
> = {
	provider: Provider;
	model: TModel;
	options: Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;
	resolution: AuthResult;
};

function isAuthStatus(status: number | undefined): boolean {
	return status === 401 || status === 403;
}

function recordsEqual(
	left: Readonly<Record<string, string | null>> | undefined,
	right: Readonly<Record<string, string | null>> | undefined,
): boolean {
	const leftEntries = Object.entries(left ?? {});
	const rightEntries = Object.entries(right ?? {});
	if (leftEntries.length !== rightEntries.length) return false;
	return leftEntries.every(([key, value]) => Object.hasOwn(right ?? {}, key) && right?.[key] === value);
}

function hasResolvedAuthChanged(previous: AuthResult, next: AuthResult): boolean {
	if (previous.auth.apiKey !== next.auth.apiKey) return true;
	if (previous.auth.baseUrl !== next.auth.baseUrl) return true;
	if (!recordsEqual(previous.auth.headers, next.auth.headers)) return true;
	return !recordsEqual(previous.env, next.env);
}

const statusObserverStorage = new AsyncLocalStorage<(status: number) => void>();
const observedFetchCache = new WeakMap<FetchFunction, FetchFunction>();
const defaultFetch: FetchFunction = (input, init) => globalThis.fetch(input, init);

function getObservedFetch(fetch: FetchFunction = defaultFetch): FetchFunction {
	let wrapped = observedFetchCache.get(fetch);
	if (!wrapped) {
		wrapped = async (input, init) => {
			const response = await fetch(input, init);
			statusObserverStorage.getStore()?.(response.status);
			return response;
		};
		// Observing command-auth failures must not turn Pi's transport into a caller fetch.
		if (fetch === defaultFetch || isSessionTransportFetch(fetch)) markTransportFetch(wrapped);
		observedFetchCache.set(fetch, wrapped);
	}
	return wrapped;
}

function withStatusObserver<
	TModel extends AnyModel,
	TOptions extends {
		fetch?: ProviderRequestOptions<TModel>["fetch"];
		onResponse?: ProviderRequestOptions<TModel>["onResponse"];
	},
>(model: TModel, options: TOptions, onStatus: (status: number) => void): TOptions {
	const callerOnResponse = options.onResponse;
	return {
		...options,
		// Bedrock observes status through AWS SDK middleware, not fetch.
		...(model.api === "bedrock-converse-stream" ? {} : { fetch: getObservedFetch(options.fetch) }),
		onResponse: async (response: ProviderResponse, responseModel: TModel) => {
			onStatus(response.status);
			await callerOnResponse?.(response, responseModel);
		},
	};
}

function replayCheckedStream(
	stream: AssistantMessageEventStream,
	first: IteratorResult<AssistantMessageEvent>,
	iterator: AsyncIterator<AssistantMessageEvent>,
): AsyncIterable<AssistantMessageEvent> & { result(): Promise<AssistantMessage> } {
	return {
		async *[Symbol.asyncIterator]() {
			if (first.done) return;
			try {
				yield first.value;
				for (;;) {
					const next = await iterator.next();
					if (next.done) return;
					yield next.value;
				}
			} finally {
				await iterator.return?.();
			}
		},
		result: () => stream.result(),
	};
}

/** Configured pi-ai Models collection used by coding-agent and SDK consumers. */
export class ModelRuntime implements Models {
	/** Feature detection for extensions that also run on hosts without credential isolation. */
	static readonly supportsIgnoreStoredCredentials = true;

	private readonly models: MutableModels;
	private readonly credentials: RuntimeCredentials;
	private readonly modelCredentials: CredentialStore;
	private readonly defaultBuiltins: ReadonlyMap<string, Provider>;
	private readonly builtins = new Map<string, Provider>();
	private readonly nativeExtensionProviders = new Map<string, Provider>();
	private readonly extensionProviders = new Map<string, ProviderConfigInput>();
	private readonly authFallbacks = new Map<string, { fallback: ProviderAuthFallback }>();
	/** Virtual models by provider id, then model id. */
	private readonly virtualModels = new Map<string, Map<string, RegisteredVirtualModel>>();
	private readonly compositionErrors = new Map<string, string>();
	private readonly modelsPath: string | undefined;
	private modelNetworkEnabled: boolean;
	private config: ModelConfig;
	private snapshot: ModelRuntimeSnapshot = {
		available: [],
		configuredProviders: new Set(),
		storedProviders: new Set(),
		auth: new Map(),
	};
	/** `snapshot.available` by provider, so scoped updates read only their own catalogs. */
	private availableByProvider = new Map<string, readonly Model<Api>[]>();
	private refreshSeq = 0;
	private configRefreshSeq = 0;
	private readonly providerRefreshes = new Map<string, ModelRefresh>();
	private readonly startupRefreshes = new Set<Promise<ModelsRefreshResult>>();
	private availabilityReadSeq = 0;
	private availabilityErrorSeq = 0;
	private readonly providerAvailabilitySeq = new Map<string, number>();
	private availabilityError: string | undefined;
	private authCheckErrors: ReadonlyMap<string, Error> = new Map();
	private readonly credentialOperations = new Map<string, Promise<unknown>>();
	private readonly requestImageFitCache = createRequestImageFitCache();
	readonly video = new VideoRuntime();
	private openAIRoute?: ReturnType<typeof chatGPTSignInRoute>;
	/** Aborted by dispose(), so a replaced runtime starts no new OAuth refresh. */
	private readonly lifetime = new AbortController();

	private constructor(
		credentials: RuntimeCredentials,
		config: ModelConfig,
		modelsPath: string | undefined,
		modelsStore: ModelsStore,
		providers: readonly Provider[],
		modelNetworkEnabled: boolean,
	) {
		this.credentials = credentials;
		this.config = config;
		this.modelsPath = modelsPath;
		this.modelNetworkEnabled = modelNetworkEnabled;
		this.defaultBuiltins = new Map(providers.map((provider) => [provider.id, provider]));
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		this.modelCredentials = {
			read: (id, options) => {
				if (options?.signal?.aborted) {
					return Promise.reject(
						options.signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
					);
				}
				return this.ignoresStoredCredentials(id) && !credentials.hasRuntimeApiKey(id)
					? Promise.resolve(undefined)
					: credentials.read(id, options);
			},
			list: (options) => credentials.list(options),
			modify: (id, fn, options) => credentials.modify(id, fn, options),
			delete: (id, options) => credentials.delete(id, options),
		};
		this.models = createModels({ credentials: this.modelCredentials, modelsStore });
	}

	static async create(options: CreateModelRuntimeOptions = {}): Promise<ModelRuntime> {
		const credentials = new RuntimeCredentials(options.credentials ?? DefaultAuthStorage.create(options.authPath));
		const modelsPath =
			options.modelsPath === null ? undefined : (options.modelsPath ?? join(getAgentDir(), "models.json"));
		const configRevision = getModelConfigRevisionSync(modelsPath);
		const configPromise = ModelConfig.load(modelsPath);
		const modelsStore =
			options.modelsStore ??
			(modelsPath
				? new FileModelsStore(options.modelsStorePath ?? join(dirname(modelsPath), "models-store.json"))
				: new InMemoryCodingAgentModelsStore());
		const builtinModelDataGeneratedAt = builtinProviderCatalog.getBuiltinModelDataGeneratedAt();
		const providers = [
			...builtinProviderCatalog.builtinProviders(),
			builtinProviderCatalog.googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT),
		].map((provider) => {
			if (provider.id === "radius") return provider;
			// OpenRouter narrows the catalog to the models, limits and prices of the user's key.
			if (provider.id === "openrouter") {
				return withPersonalizedCatalog(
					provider,
					personalizeOpenRouterCatalog,
					options.catalogBaseUrl,
					builtinModelDataGeneratedAt,
				);
			}
			return withRemoteCatalog(provider, options.catalogBaseUrl, builtinModelDataGeneratedAt);
		});
		const config = await configPromise;
		const runtime = new ModelRuntime(
			credentials,
			config,
			modelsPath,
			modelsStore,
			providers,
			!isOfflineModeEnabled("present"),
		);
		runtime.configureRadiusProviders();
		runtime.rebuildProviders();
		const refreshFromNetwork = runtime.modelNetworkEnabled && options.allowModelNetwork === true;
		const controller =
			refreshFromNetwork && options.modelRefreshTimeoutMs !== undefined ? new AbortController() : undefined;
		const timeout = controller ? setTimeout(() => controller.abort(), options.modelRefreshTimeoutMs) : undefined;
		const signal = controller
			? options.signal
				? AbortSignal.any([options.signal, controller.signal])
				: controller.signal
			: options.signal;
		try {
			const initialConfig: InitialModelConfig = { config, revision: configRevision };
			if (options.refreshOnCreate !== false && !refreshFromNetwork && options.startupProvider) {
				await runtime.refreshForStartup(options.startupProvider, signal, initialConfig);
			} else if (options.refreshOnCreate !== false) {
				await runtime.startRefresh(
					{ allowNetwork: refreshFromNetwork, signal: runtime.withLifetime(signal) },
					true,
					undefined,
					initialConfig,
				);
			}
		} finally {
			if (timeout) clearTimeout(timeout);
		}
		return runtime;
	}

	private configureRadiusProviders(): void {
		this.builtins.clear();
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		for (const providerId of this.config.getProviderIds()) {
			const config = this.config.getProvider(providerId);
			if (config?.oauth !== "radius" || !config.baseUrl) continue;
			this.builtins.set(
				providerId,
				builtinProviderCatalog.radiusProvider({
					id: providerId,
					name: config.name ?? providerId,
					gateway: config.baseUrl.replace(/\/v1\/?$/u, ""),
				}),
			);
		}
	}

	private providerIds(): Set<string> {
		return new Set([
			...this.builtins.keys(),
			...this.nativeExtensionProviders.keys(),
			...this.config.getProviderIds(),
			...this.extensionProviders.keys(),
			...this.virtualModels.keys(),
		]);
	}

	/** Returns the provider without virtual models, or undefined when only virtual models define it. */
	private recomposeProvider(providerId: string): Provider | undefined {
		const provider = this.composeProvider(providerId);
		const virtualModels = [...(this.virtualModels.get(providerId)?.values() ?? [])].map((entry) => entry.model);
		if (virtualModels.length > 0) this.models.setProvider(withVirtualModels(providerId, provider, virtualModels));
		else if (provider) this.models.setProvider(provider);
		else this.models.deleteProvider(providerId);
		return provider;
	}

	/** The provider without virtual models, or undefined when nothing defines it. */
	private composeProvider(providerId: string): Provider | undefined {
		const base = this.nativeExtensionProviders.get(providerId) ?? this.builtins.get(providerId);
		const extension = this.extensionProviders.get(providerId);
		const fallback = this.authFallbacks.get(providerId)?.fallback;
		if (!this.config.getProvider(providerId) && !extension && !fallback) {
			// No overlays: use the builtin untouched so its auth/login/stream behavior is exact.
			this.compositionErrors.delete(providerId);
			return base;
		}
		try {
			const provider = composeModelProvider(providerId, base, this.config, extension, fallback);
			this.compositionErrors.delete(providerId);
			return provider;
		} catch (error) {
			this.compositionErrors.set(providerId, error instanceof Error ? error.message : String(error));
			return base;
		}
	}

	private rebuildProviders(): void {
		this.models.clearProviders();
		this.compositionErrors.clear();
		for (const providerId of this.providerIds()) this.recomposeProvider(providerId);
		this.updateModelSnapshot();
	}

	private updateModelSnapshot(providerIds?: readonly string[]): void {
		const current = providerIds && new Set(providerIds);
		this.snapshot = {
			...this.snapshot,
			// Changed catalogs are provisional until auth completes; retain siblings' credential filters.
			available: this.rebuildAvailable((id) => {
				if (current && !current.has(id)) return undefined;
				return this.snapshot.configuredProviders.has(id) ? [...this.models.getModels(id)] : [];
			}),
		};
	}

	/**
	 * Lists available models in provider order. `providerModels` returns a provider's new entries,
	 * or undefined to keep its previous ones. A full catalog read per provider made each refresh
	 * quadratic in the number of providers.
	 */
	private rebuildAvailable(providerModels: (providerId: string) => readonly Model<Api>[] | undefined): Model<Api>[] {
		const byProvider = new Map<string, readonly Model<Api>[]>();
		for (const { id } of this.models.getProviders()) {
			byProvider.set(id, providerModels(id) ?? this.availableByProvider.get(id) ?? []);
		}
		this.availableByProvider = byProvider;
		return [...byProvider.values()].flat();
	}

	private publishAvailability(
		{ available, auth, errors }: ModelAvailability,
		current: ReadonlySet<string>,
		stored: ReadonlySet<string>,
		complete = false,
	): void {
		const configuredProviders = new Set(complete ? [] : this.snapshot.configuredProviders);
		const storedProviders = new Set(complete ? stored : this.snapshot.storedProviders);
		const authByProvider = new Map(complete ? [] : this.snapshot.auth);
		const authErrors = new Map(complete ? [] : this.authCheckErrors);
		for (const id of current) {
			if (auth.get(id)) configuredProviders.add(id);
			else configuredProviders.delete(id);
			if (stored.has(id)) storedProviders.add(id);
			else storedProviders.delete(id);
			authByProvider.set(id, auth.get(id));
			const error = errors.get(id);
			if (error) authErrors.set(id, error);
			else authErrors.delete(id);
		}
		const availableByProvider = new Map<string, Map<string, Model<Api>>>();
		for (const model of available) {
			if (!current.has(model.provider)) continue;
			let models = availableByProvider.get(model.provider);
			if (!models) {
				models = new Map();
				availableByProvider.set(model.provider, models);
			}
			models.set(model.id, model);
		}
		this.snapshot = {
			available: this.rebuildAvailable((id) => {
				if (!current.has(id)) return complete ? [] : undefined;
				// Preserve catalog order without materializing catalogs for unconfigured providers.
				const models = availableByProvider.get(id);
				if (!models) return [];
				return this.models.getModels(id).flatMap((model) => models.get(model.id) ?? []);
			}),
			configuredProviders,
			storedProviders,
			auth: authByProvider,
		};
		this.authCheckErrors = authErrors;
	}

	private async runAvailabilityRefresh(seq: number, errorSeq: number, signal: AbortSignal): Promise<void> {
		const providerSeqs = new Map(
			this.models.getProviders().map((provider) => [provider.id, this.providerAvailabilitySeq.get(provider.id)]),
		);
		const [availability, credentials] = await Promise.all([
			this.models.getAvailability({ signal }),
			this.credentials.list({ signal }),
		]);
		signal.throwIfAborted();
		if (seq !== this.availabilityReadSeq) return;
		const current = new Set(
			[...providerSeqs]
				.filter(([id, providerSeq]) => this.providerAvailabilitySeq.get(id) === providerSeq)
				.map(([id]) => id),
		);
		this.publishAvailability(
			availability,
			current,
			new Set(credentials.map((entry) => entry.providerId)),
			this.models.getProviders().every((provider) => current.has(provider.id)),
		);
		if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
	}

	private queueAvailabilityRefresh(signal?: AbortSignal): Promise<void> {
		// Read-only passes cannot supersede authoritative provider readiness.
		const seq = ++this.availabilityReadSeq;
		const errorSeq = ++this.availabilityErrorSeq;
		const effectiveSignal = operationSignal(signal);
		return this.runAvailabilityRefresh(seq, errorSeq, effectiveSignal).catch((error) => {
			if (errorSeq === this.availabilityErrorSeq && !effectiveSignal.aborted) {
				this.availabilityError = error instanceof Error ? error.message : String(error);
			}
			throw error;
		});
	}

	/**
	 * Both models.json and a provider refresh can change the catalog before an availability
	 * check runs. Cancellation does not roll those changes back.
	 * Keep eligibility by provider and ID, not by model object: a removed ID disappears,
	 * a retained ID uses its current definition, and a new ID waits for approval.
	 * Unlike updateModelSnapshot(), this never infers eligibility from configured auth.
	 */
	private filterCatalogProviders(providerIds: readonly string[]): void {
		const ids = new Set(providerIds);
		this.snapshot = {
			...this.snapshot,
			available: this.rebuildAvailable((id) => {
				if (!ids.has(id)) return undefined;
				const approved = this.availableByProvider.get(id);
				if (!approved || approved.length === 0) return [];
				const approvedIds = new Set(approved.map((model) => model.id));
				return this.models.getModels(id).filter((model) => approvedIds.has(model.id));
			}),
		};
	}

	private async refreshProviderAvailability(
		providerId: string,
		signal: AbortSignal,
		tolerateAuthFailure: boolean,
	): Promise<Error | undefined> {
		const providerSeq = (this.providerAvailabilitySeq.get(providerId) ?? 0) + 1;
		this.providerAvailabilitySeq.set(providerId, providerSeq);
		const errorSeq = ++this.availabilityErrorSeq;
		try {
			// pi-ai's tolerant auth boundary is global-only. A single-provider read-only view
			// preserves that boundary without checking siblings or classifying store errors.
			const view = createModels({ credentials: this.modelCredentials });
			const provider = this.models.getProvider(providerId);
			if (provider) view.setProvider(provider);
			const [availability, credential] = await Promise.all([
				view.getAvailability({ signal }),
				// Isolated providers must not resolve ignored stored keys, which may run a secret-manager command.
				this.modelCredentials.read(providerId, { signal }),
			]);
			signal.throwIfAborted();
			const error = availability.errors.get(providerId);
			if (error && !tolerateAuthFailure) throw error;
			if (this.providerAvailabilitySeq.get(providerId) !== providerSeq) return undefined;
			this.publishAvailability(availability, new Set([providerId]), new Set(credential ? [providerId] : []));
			if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
			return error;
		} catch (error) {
			if (
				this.providerAvailabilitySeq.get(providerId) === providerSeq &&
				errorSeq === this.availabilityErrorSeq &&
				!signal.aborted
			) {
				this.availabilityError = error instanceof Error ? error.message : String(error);
			}
			throw error;
		}
	}

	getProviders(): readonly Provider[] {
		return this.models.getProviders();
	}

	getProvider(providerId: string): Provider | undefined {
		return this.models.getProvider(providerId);
	}

	getModels(providerId?: string): readonly Model<Api>[] {
		return this.models.getModels(providerId);
	}

	getModel(providerId: string, modelId: string): Model<Api> | undefined {
		return this.models.getModel(providerId, modelId);
	}

	/**
	 * Explain why `providerId/modelId` cannot be selected: whether Pi's built-in catalog and the
	 * effective registry list it, and the first identifiable layer that excludes it. Read-only.
	 */
	explainModelUnavailability(providerId: string, modelId: string, allowlist?: ModelAllowlist): ModelUnavailability {
		const builtin = builtinProviderCatalog.getBuiltinProviders().find((id) => id === providerId);
		const inRegistry = this.models.getModel(providerId, modelId) !== undefined;
		return createModelUnavailability({
			provider: providerId,
			modelId,
			inCatalog:
				builtin !== undefined && builtinProviderCatalog.getBuiltinModels(builtin).some((m) => m.id === modelId),
			inRegistry,
			cause: this.findUnavailableCause(providerId, modelId, inRegistry, allowlist),
		});
	}

	private findUnavailableCause(
		providerId: string,
		modelId: string,
		inRegistry: boolean,
		allowlist: ModelAllowlist | undefined,
	): ModelUnavailableCause {
		const quoted = JSON.stringify(providerId);
		if (!inRegistry) {
			if (!this.models.getProvider(providerId))
				return { kind: "provider-unavailable", detail: `provider ${quoted} is not registered` };
			// Composition order: base catalog, models.json models, extension models, OAuth modifyModels,
			// then models.json modelOverrides. A layer only explains the absence of a model it received.
			const listsModel = (models: readonly Pick<AnyModel, "id" | "type">[] | undefined) =>
				models?.some((m) => (m.type ?? "chat") === "chat" && m.id === modelId) ?? false;
			const native = this.nativeExtensionProviders.get(providerId);
			const jsonModels = this.config.getProvider(providerId)?.models;
			if (
				native &&
				listsModel(this.builtins.get(providerId)?.getModels()) &&
				!listsModel(native.getModels()) &&
				!listsModel(jsonModels)
			)
				return {
					kind: "model-override",
					detail: `an extension provider replaced provider ${quoted} without this model`,
				};
			const supplied = listsModel((native ?? this.builtins.get(providerId))?.getModels()) || listsModel(jsonModels);
			const extension = this.extensionProviders.get(providerId);
			// refreshModels and credential-gated modifyModels change the list at runtime, so only a
			// static registration is evidence of what reached the later layers.
			const dynamic = extension?.refreshModels !== undefined || extension?.oauth?.modifyModels !== undefined;
			if (!dynamic && supplied && extension?.models && !listsModel(extension.models))
				return {
					kind: "model-override",
					detail: `an extension registration for provider ${quoted} replaced its models without this model`,
				};
			const reachesOverrides = !dynamic && (extension?.models ? listsModel(extension.models) : supplied);
			if (reachesOverrides && this.config.getProvider(providerId)?.modelOverrides?.[modelId]?.hidden === true)
				return { kind: "models-json-hidden", modelsPath: this.modelsPath };
			return { kind: "unknown" };
		}
		// A failed credential check keeps scope candidates, so it is reported after the allowlist.
		const authError = this.getAuthCheckError(providerId);
		if (!this.hasConfiguredAuth(providerId) && !authError)
			return { kind: "provider-unavailable", detail: `provider ${quoted} has no configured credentials` };
		const available = this.snapshot.available.some((m) => m.provider === providerId && m.id === modelId);
		if (!authError && !available)
			return {
				kind: "provider-unavailable",
				detail: `the credentials for provider ${quoted} do not include this model`,
			};
		if (allowlist && !allowlist.models.some((m) => m.provider === providerId && m.id === modelId))
			return { kind: "allowlist", source: allowlist.source, patterns: allowlist.patterns };
		if (!this.hasConfiguredAuth(providerId) && authError)
			return {
				kind: "provider-unavailable",
				detail: `credential check for provider ${quoted} failed: ${authError.message}`,
			};
		return { kind: "unknown" };
	}

	getModelsOfType<TType extends ModelType>(type: TType, providerId?: string): readonly ModelTypeMap[TType][] {
		return this.models.getModelsOfType(type, providerId);
	}

	getModelOfType<TType extends ModelType>(
		type: TType,
		providerId: string,
		modelId: string,
	): ModelTypeMap[TType] | undefined {
		return this.models.getModelOfType(type, providerId, modelId);
	}

	getAllModels(providerId?: string): readonly AnyModel[] {
		return this.models.getAllModels(providerId);
	}

	async getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]> {
		if (this.startupRefreshes.size > 0) await this.waitForStartup(providerId, options?.signal);
		return this.models.getAvailableOfType(type, providerId, options);
	}

	async getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]> {
		if (this.startupRefreshes.size > 0) await this.waitForStartup(providerId, options?.signal);
		return this.models.getAllAvailable(providerId, options);
	}

	async checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
		if (this.startupRefreshes.size > 0) await this.waitForStartup(providerId, options?.signal);
		return this.models.checkAuth(providerId, options);
	}

	async getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
		if (this.startupRefreshes.size > 0) await this.waitForStartup(providerId, options?.signal);
		if (providerId) {
			const errorSeq = ++this.availabilityErrorSeq;
			try {
				const available = await this.models.getAvailable(providerId, options);
				if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
				return available;
			} catch (error) {
				if (errorSeq === this.availabilityErrorSeq && !options?.signal?.aborted) {
					this.availabilityError = error instanceof Error ? error.message : String(error);
				}
				throw error;
			}
		}
		await this.queueAvailabilityRefresh(options?.signal);
		return this.snapshot.available;
	}

	getAvailableSnapshot(): readonly Model<Api>[] {
		return this.snapshot.available;
	}

	getError(): string | undefined {
		const errors: string[] = [];
		const configError = this.config.getError();
		if (configError) errors.push(configError);
		for (const [providerId, error] of this.compositionErrors) {
			errors.push(`Provider "${providerId}": ${error}`);
		}
		if (this.availabilityError) errors.push(`Availability refresh: ${this.availabilityError}`);
		for (const [providerId, error] of this.authCheckErrors) errors.push(`Provider "${providerId}": ${error.message}`);
		return errors.length > 0 ? errors.join("\n\n") : undefined;
	}

	getRegisteredProviderConfig(providerId: string): ProviderConfigInput | undefined {
		return this.extensionProviders.get(providerId);
	}

	getRegisteredProviderIds(): readonly string[] {
		return [...new Set([...this.extensionProviders.keys(), ...this.nativeExtensionProviders.keys()])];
	}

	getRegisteredNativeProvider(providerId: string): Provider | undefined {
		return this.nativeExtensionProviders.get(providerId);
	}

	/** @internal Compatibility fallback for ModelRegistry when provider auth is unconfigured. */
	getCompatibilityRequestConfig(model: Model<Api>): Promise<CompatibilityRequestConfig> {
		return resolveCompatibilityRequestConfig(
			model,
			this.config.getProvider(model.provider),
			this.extensionProviders.get(model.provider),
			this.lifetime.signal,
		);
	}

	isUsingOAuth(providerId: string): boolean {
		return this.snapshot.auth.get(providerId)?.type === "oauth";
	}

	/** Preview the clock without OAuth refresh, provider hooks or command execution. Dispatch decides the actual route. */
	async refreshChatGPTSignIn(model?: Model<Api>): Promise<void> {
		if (model && (model.provider !== "openai" || !supportsPersistentMode(model))) return;
		try {
			const provider = "openai";
			const credential =
				this.ignoresStoredCredentials(provider) && !this.credentials.hasRuntimeApiKey(provider)
					? undefined
					: await this.credentials.preview(provider);
			let key: string | undefined;
			if (credential) {
				key = credential.type === "oauth" ? credential.access : credential.key;
			} else {
				const configured = configuredApiKey(
					this.config.getProvider(provider),
					this.extensionProviders.get(provider),
				);
				if (configured === undefined) key = await defaultProviderAuthContext().env("OPENAI_API_KEY");
				else if (!isCommandConfigValue(configured)) key = resolveConfigValue(configured);
			}
			this.openAIRoute = chatGPTSignInRoute(key);
		} catch {
			// A model can be selected while offline. The request reports the actual auth failure.
			this.openAIRoute = undefined;
		}
	}

	usesChatGPTSignIn(model: Model<Api>): boolean {
		return this.openAIRoute?.(model) ?? false;
	}

	isUsingSubscription(providerId: string): boolean {
		return this.isUsingOAuth(providerId) && this.models.getProvider(providerId)?.auth.oauth?.isSubscription === true;
	}

	hasConfiguredAuth(providerId: string): boolean {
		return this.snapshot.configuredProviders.has(providerId);
	}

	getAuthCheckError(providerId: string): Error | undefined {
		return this.authCheckErrors.get(providerId);
	}

	/** Don't run uncached, synchronous request commands on an editor keystroke. */
	canPrewarmAuth(model: Model<Api>): boolean {
		return (
			!this.offline &&
			!isOfflineModeEnabled("present") &&
			this.getProviderAuthStatus(model.provider).source !== "models_json_command" &&
			!hasRequestHeaderCommand(
				model,
				this.config.getProvider(model.provider),
				this.extensionProviders.get(model.provider),
			)
		);
	}

	getAuth(providerId: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	getAuth(model: AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	async getAuth(
		providerOrModel: string | AnyModel,
		overrides: ModelRuntimeAuthOverrides = {},
	): Promise<AuthResult | undefined> {
		// Auth resolution refreshes an expiring OAuth token, so it stops with the runtime.
		const resolutionOverrides = { ...overrides, signal: this.withLifetime(overrides.signal) };
		if (this.startupRefreshes.size > 0 && overrides.apiKey === undefined) {
			await this.waitForStartup(
				typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider,
				resolutionOverrides.signal,
			);
		}
		if (typeof providerOrModel === "string") return this.models.getAuth(providerOrModel, resolutionOverrides);
		const resolution = await this.models.getAuth(providerOrModel, resolutionOverrides);
		if (!resolution) return undefined;
		const configuredHeaders = await resolveConfiguredModelHeaders(
			providerOrModel,
			this.config.getProvider(providerOrModel.provider),
			this.extensionProviders.get(providerOrModel.provider),
			{ ...(resolution.env ?? {}), ...(overrides.env ?? {}) },
			resolutionOverrides.signal,
		);
		return {
			...resolution,
			auth: {
				...resolution.auth,
				headers: mergeHeaders(resolution.auth.headers, configuredHeaders),
			},
		};
	}

	private enqueueCredentialOperation<T>(providerId: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
		const previous = this.credentialOperations.get(providerId) ?? Promise.resolve();
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const operation = (async () => {
			await previous.catch(() => {});
			signal.throwIfAborted();
			markStarted?.();
			return task();
		})();
		const tail = operation.catch(() => {});
		this.credentialOperations.set(providerId, tail);
		void tail.then(() => {
			if (this.credentialOperations.get(providerId) === tail) this.credentialOperations.delete(providerId);
		});
		return raceWithAbortSignal(started, signal).then(() => operation);
	}

	private async synchronizeCredentialState(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		signal: AbortSignal,
	): Promise<void> {
		try {
			signal.throwIfAborted();
			const result = await this.refresh({ allowNetwork: false, providers: [providerId], signal });
			const compositionError = this.compositionErrors.get(providerId);
			if (compositionError) throw new Error(compositionError);
			if (result.aborted) signal.throwIfAborted();
			const refreshError = result.errors.get(providerId);
			if (refreshError) throw refreshError;
			if (providerId === "openai" && this.openAIRoute) await this.refreshChatGPTSignIn();
		} catch (cause) {
			throw new CredentialSynchronizationError(providerId, operation, credential, { cause });
		}
	}

	setRuntimeApiKey(providerId: string, apiKey: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.setRuntimeApiKey(providerId, apiKey);
			await this.synchronizeCredentialState(
				providerId,
				"setRuntimeApiKey",
				{ type: "api_key", key: apiKey },
				signal,
			);
		});
	}

	removeRuntimeApiKey(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.removeRuntimeApiKey(providerId);
			await this.synchronizeCredentialState(providerId, "removeRuntimeApiKey", undefined, signal);
		});
	}

	/**
	 * Wait until credential writes already in progress finish, such as an OAuth refresh started by a
	 * background catalog refresh. Call before the process exits so a rotated token is not lost.
	 */
	settleCredentialWrites(): Promise<void> {
		return this.credentials.settled();
	}

	/**
	 * Stop catalog refreshes and auth resolution so no new OAuth refresh starts. Wait for credential
	 * writes and temporary video cleanup, even if one of them fails. pi-ai
	 * finishes and saves an OAuth refresh whose token request has started even when it is aborted, so
	 * exiting after this does not lose a rotated refresh token (#11692).
	 */
	dispose(): Promise<void> {
		this.lifetime.abort();
		return settleRuntimeCleanup(this.credentials.settled(), this.video.dispose());
	}

	private withLifetime(signal: AbortSignal | undefined): AbortSignal {
		return signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
	}

	/** An extension can register a provider that must not authenticate with its saved credential. */
	private ignoresStoredCredentials(providerId: string): boolean {
		return this.extensionProviders.get(providerId)?.ignoreStoredCredentials === true;
	}

	listCredentials(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		return this.credentials.list(options);
	}

	getProviderAuthStatus(providerId: string): AuthStatus {
		if (this.credentials.hasRuntimeApiKey(providerId)) return { configured: true, source: "runtime" };
		// A stored credential owns the provider, so it is configured only when it resolves. A failing
		// `!command` key leaves it unresolved, and requests fail with it (#12164). The source still says
		// that a stored credential exists, so the UI can tell this apart from no credential at all.
		if (this.snapshot.storedProviders.has(providerId) && !this.ignoresStoredCredentials(providerId)) {
			return { configured: this.snapshot.configuredProviders.has(providerId), source: "stored" };
		}
		const configured = configuredRequestAuthStatus(
			this.config.getProvider(providerId),
			this.extensionProviders.get(providerId),
		);
		if (configured) return configured;
		const check = this.snapshot.auth.get(providerId);
		return check ? { configured: true, source: "environment", label: check.source } : { configured: false };
	}

	private async buildPreparedRequest<
		TModel extends AnyModel,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
	>(
		provider: Provider,
		model: TModel,
		resolution: AuthResult,
		options: TOptions | undefined,
	): Promise<PreparedRequest<TModel, TOptions>> {
		const { transformHeaders, ...rawProviderOptions } = options ?? {};
		const providerOptions = rawProviderOptions as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;
		const configuredModel: TModel = resolution.auth.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;
		const preferLocalLoopback =
			this.extensionProviders.get(model.provider)?.preferLocalLoopback ??
			this.config.getProvider(model.provider)?.preferLocalLoopback ??
			false;
		const isPiTransportFetch = "fetch" in providerOptions && isSessionTransportFetch(providerOptions.fetch);
		const customFetch = "fetch" in providerOptions && providerOptions.fetch !== undefined && !isPiTransportFetch;
		const effectiveBaseUrl =
			preferLocalLoopback && !customFetch
				? await resolveSameHostLoopbackBaseUrl(configuredModel.baseUrl, options?.signal)
				: configuredModel.baseUrl;
		const requestModel: TModel =
			effectiveBaseUrl !== configuredModel.baseUrl
				? { ...configuredModel, baseUrl: effectiveBaseUrl }
				: configuredModel;
		if (model.provider === "openai" && !providerOptions.apiKey && !providerOptions.env) {
			this.openAIRoute = chatGPTSignInRoute(resolution.auth.apiKey, resolution.auth.baseUrl);
		}
		const sessionId =
			"sessionId" in providerOptions && typeof providerOptions.sessionId === "string"
				? providerOptions.sessionId
				: undefined;
		let headers = mergeHeaders(
			mergeHeaders(getOpenCodeSessionHeaders(requestModel, sessionId), resolution.auth.headers),
			providerOptions.headers,
		);
		if (transformHeaders) headers = await transformHeaders(headers ?? {}, requestModel);
		const env =
			resolution.env || providerOptions.env
				? { ...(resolution.env ?? {}), ...(providerOptions.env ?? {}) }
				: undefined;
		return {
			provider,
			model: requestModel,
			options: {
				...providerOptions,
				apiKey: providerOptions.apiKey ?? resolution.auth.apiKey,
				headers,
				env,
			} as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>,
			resolution,
		};
	}

	private async prepareRequest<
		TModel extends AnyModel,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
	>(model: TModel, options: TOptions | undefined): Promise<PreparedRequest<TModel, TOptions>> {
		const provider = this.models.getProvider(model.provider);
		if (!provider) throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
		const resolution = await this.getAuth(model, {
			apiKey: options?.apiKey,
			env: options?.env,
			signal: options?.signal,
		});
		if (!resolution) throw new ModelsError("auth", `Provider is not configured: ${model.provider}`);
		return this.buildPreparedRequest(provider, model, resolution, options);
	}

	private canObserveCommandAuth(providerId: string, explicitApiKey: string | undefined): boolean {
		if (explicitApiKey !== undefined || this.ignoresStoredCredentials(providerId)) return false;
		return this.credentials.hasCachedCommandCredential(providerId);
	}

	private async prepareRefreshedCommandRequest<
		TModel extends AnyModel,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
	>(
		model: TModel,
		options: TOptions | undefined,
		first: PreparedRequest<TModel, TOptions>,
	): Promise<PreparedRequest<TModel, TOptions> | undefined> {
		if (options?.apiKey !== undefined || this.ignoresStoredCredentials(model.provider)) return undefined;
		const refreshed = await this.credentials.refreshCachedCredential(model.provider, { signal: options?.signal });
		if (!refreshed) return undefined;

		const provider = this.models.getProvider(model.provider);
		if (!provider) return undefined;

		let resolution: AuthResult | undefined;
		try {
			resolution = await this.getAuth(model, {
				apiKey: options?.apiKey,
				env: options?.env,
				signal: options?.signal,
			});
		} catch (error) {
			if (options?.signal?.aborted) throw error;
			return undefined;
		}
		if (!resolution || !hasResolvedAuthChanged(first.resolution, resolution)) {
			return undefined;
		}
		return this.buildPreparedRequest(provider, model, resolution, options);
	}

	private async runStreamWithCommandAuthRefresh<TOptions extends StreamOptions & ModelsRequestTransforms>(
		model: Model<Api>,
		options: TOptions | undefined,
		dispatch: (
			prepared: PreparedRequest<Model<Api>, TOptions>,
			preparedContext?: TranscriptContext,
		) => AssistantMessageEventStream,
		onPrepared?: (
			model: Model<Api>,
			options: Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<Model<Api>>,
		) => void,
		prepareContext?: (
			model: Model<Api>,
			options: Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<Model<Api>>,
		) => Promise<PreparedStreamContext>,
	): Promise<AsyncIterable<AssistantMessageEvent>> {
		const prepared = await this.prepareRequest(model, options);
		let authRejected = false;
		// An upload may fail during lazy replay, and its cleanup request can succeed after a 401/403.
		const onPreparationError = (error: unknown): never => {
			if (error instanceof ModelsError && error.code === "auth") authRejected = true;
			throw error;
		};
		const dispatchPrepared = async (
			request: PreparedRequest<Model<Api>, TOptions>,
			onStatus?: (status: number) => void,
		): Promise<AssistantMessageEventStream> => {
			const prep = await prepareContext?.(request.model, request.options).catch(onPreparationError);
			onPrepared?.(request.model, request.options);
			const effective = onStatus ? withStatusObserver(request.model, request.options, onStatus) : request.options;
			const prepareFull = prep?.prepareFullContext;
			if (prepareFull) effective.prepareFullContext = () => prepareFull().catch(onPreparationError);
			if (prep?.canonicalContext) effective.canonicalContext = prep.canonicalContext;
			return dispatch({ ...request, options: effective }, prep?.context);
		};
		if (!this.canObserveCommandAuth(model.provider, options?.apiKey)) {
			return dispatchPrepared(prepared);
		}
		const onStatus = (status: number): void => {
			authRejected = isAuthStatus(status);
		};

		let firstStream: AssistantMessageEventStream;
		let iterator: AsyncIterator<AssistantMessageEvent>;
		let first: IteratorResult<AssistantMessageEvent>;
		try {
			firstStream = await statusObserverStorage.run(onStatus, () => dispatchPrepared(prepared, onStatus));
			iterator = firstStream[Symbol.asyncIterator]();
			first = await iterator.next();
		} catch (error) {
			if (!options?.signal?.aborted && authRejected) {
				const refreshed = await this.prepareRefreshedCommandRequest(model, options, prepared);
				if (refreshed) return dispatchPrepared(refreshed, () => {});
			}
			throw error;
		}

		if (
			!first.done &&
			first.value.type === "error" &&
			first.value.reason === "error" &&
			first.value.error.content.length === 0 &&
			!options?.signal?.aborted &&
			authRejected
		) {
			while (!(await iterator.next()).done) {}
			const refreshed = await this.prepareRefreshedCommandRequest(model, options, prepared);
			if (refreshed) return dispatchPrepared(refreshed, () => {});
		}

		return replayCheckedStream(firstStream, first, iterator);
	}

	private async prepareStreamContext(
		model: Model<Api>,
		transcript: TranscriptContext,
		options: StreamOptions,
	): Promise<PreparedStreamContext> {
		const summaryTranscript = resolveProviderSummary(model, transcript);
		const media = requestMedia(summaryTranscript.messages);
		const interactionsOptions = options as GoogleInteractionsOptions;
		const deltaEligible =
			hasApi(model, "google-interactions") &&
			model.provider !== "google-ai-ultra" &&
			interactionsOptions.store !== false &&
			!options.disableContinuation &&
			!options.cacheWarm &&
			options.sessionId !== undefined;
		const canonicalContext =
			deltaEligible && media === "file" ? await canonicalFileContext(summaryTranscript) : summaryTranscript;
		if (media === "file") options.signal = this.withLifetime(options.signal);
		const fitContext = (input: TranscriptContext): Promise<TranscriptContext> =>
			media === "file"
				? this.video.prepare(model, input, options, this.requestImageFitCache)
				: fitContextImagesToRequestLimit(model, input, this.requestImageFitCache, options.signal);
		let fullContextPromise: Promise<TranscriptContext> | undefined;
		const prepareFullContext = (): Promise<TranscriptContext> => {
			fullContextPromise ??= fitContext(summaryTranscript);
			return fullContextPromise;
		};
		if (media === "file" && model.api === "google-interactions" && googleFilesBaseUrl(model)) {
			const files = this.video.files;
			options.googleFiles = {
				onStored: (thread, uris) => files.onStored(thread, uris),
				invalidate: (name, chained) => {
					fullContextPromise = undefined;
					return files.invalidate(name, chained, summaryTranscript);
				},
			};
		}

		if (deltaEligible && media && (media === "file" || resolveEffectiveImageRequestLimits(model) !== undefined)) {
			const anchor = resolveGoogleInteractionsThreadAnchor(model, summaryTranscript.messages);
			if (anchor && anchor.messageIndex < summaryTranscript.messages.length - 1) {
				const prefix = canonicalContext.messages.slice(0, anchor.messageIndex + 1);
				const suffix = summaryTranscript.messages.slice(anchor.messageIndex + 1);
				const midConvoSystem = supportsGoogleInteractionsMidConvoSystemMessages(model);
				const leadingSystem = midConvoSystem
					? getCurrentSystemMessage(prefix.slice(0, countLeadingSystemMessages(prefix)))
					: getCurrentSystemMessage(prefix);
				const deltaInputContext = (
					leadingSystem
						? { ...summaryTranscript, messages: [leadingSystem, ...suffix] }
						: { ...summaryTranscript, messages: suffix }
				) as TranscriptContext;
				const deltaFitted = await fitContext(deltaInputContext);
				const deltaContext =
					deltaFitted === deltaInputContext && canonicalContext === summaryTranscript
						? summaryTranscript
						: ({
								...summaryTranscript,
								messages: [
									...prefix,
									...(leadingSystem ? deltaFitted.messages.slice(1) : deltaFitted.messages),
								],
							} as TranscriptContext);

				return { context: deltaContext, canonicalContext, prepareFullContext };
			}
		}

		const fittedContext = await prepareFullContext();
		return {
			context: fittedContext,
			...(options.googleFiles && { prepareFullContext }),
			...(deltaEligible && fittedContext !== canonicalContext ? { canonicalContext } : {}),
		};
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
				assertChatModel(model);
				return this.runStreamWithCommandAuthRefresh(
					model,
					options as (StreamOptions & ModelsRequestTransforms) | undefined,
					(prepared, preparedContext) =>
						prepared.provider.stream(
							prepared.model,
							preparedContext ?? resolveProviderSummary(prepared.model, transcript),
							prepared.options as ApiStreamOptions<TApi>,
						),
					undefined,
					(preparedModel, preparedOptions) =>
						this.prepareStreamContext(preparedModel, transcript, preparedOptions),
				);
			},
			undefined,
			options?.signal,
		);
	}

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage> {
		return this.stream(model, context, options).result();
	}

	/**
	 * `onPrepared` is an internal observer for cache warming, called after auth/header
	 * preparation and before provider dispatch. Prepared options are not replay options:
	 * another request must resolve current credentials and headers again.
	 */
	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
		onPrepared?: (model: Model<Api>, options: SimpleStreamOptions) => void,
	): AssistantMessageEventStream {
		const transcript = normalizeContext(context);
		if (isVirtualModel(model)) {
			// Requests outside the agent loop are routed here. Callers sized them before routing, so
			// cap the output budget to the routed model.
			return lazyStream(
				model,
				async () => {
					const route = await this.resolveModel(model, transcript.messages, {
						reason: "direct",
						thinkingLevel: options?.reasoning ?? "off",
						signal: options?.signal,
					});
					const { maxTokens: limit } = route.model;
					const maxTokens =
						options?.maxTokens && limit > 0 ? Math.min(options.maxTokens, limit) : options?.maxTokens;
					const reasoning = route.thinkingLevel === "off" ? undefined : route.thinkingLevel;
					// Caller credentials were resolved for the virtual model's provider. Another provider
					// resolves its own, so they are not sent to the wrong vendor.
					const { apiKey, headers, env, ...rest } = options ?? {};
					const auth = route.model.provider === model.provider ? { apiKey, headers, env } : {};
					return this.streamSimple(route.model, context, { ...rest, ...auth, maxTokens, reasoning }, onPrepared);
				},
				undefined,
				options?.signal,
			);
		}
		return lazyStream(
			model,
			async () => {
				assertChatModel(model);
				return this.runStreamWithCommandAuthRefresh(
					model,
					options,
					(prepared, preparedContext) =>
						prepared.provider.streamSimple(
							prepared.model,
							// Session requests and cache warming pass here with the model that will answer.
							preparedContext ?? resolveProviderSummary(prepared.model, transcript),
							prepared.options as SimpleStreamOptions,
						),
					onPrepared,
					(preparedModel, preparedOptions) => {
						if (
							preparedModel.provider === "openai" &&
							preparedOptions.preparePersistent &&
							!preparedOptions.cacheWarm
						) {
							const { preparePersistent } = preparedOptions;
							delete preparedOptions.preparePersistent;
							preparedOptions.renewPersistentDeadline = preparePersistent(
								isChatGPTSignIn(preparedModel, preparedOptions.apiKey),
								transcript,
							);
						}
						return this.prepareStreamContext(preparedModel, transcript, preparedOptions);
					},
				);
			},
			undefined,
			options?.signal,
		);
	}

	completeSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage> {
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
				assertChatModel(model);
				const provider = this.models.getProvider(model.provider);
				if (!provider) throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
				if (!provider.fetchDeferred) {
					throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
				}
				return this.runStreamWithCommandAuthRefresh(model, options, (prepared) =>
					prepared.provider.fetchDeferred!(prepared.model, handle, prepared.options as DeferredFetchOptions),
				);
			},
			undefined,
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
		assertChatModel(model);
		const prepared = await this.prepareRequest(model, options);
		if (!prepared.provider.cancelDeferred) {
			throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
		}
		if (!this.canObserveCommandAuth(model.provider, options?.apiKey)) {
			await prepared.provider.cancelDeferred(prepared.model, handle, prepared.options as DeferredCancelOptions);
			return;
		}
		let observedStatus: number | undefined;
		const onStatus = (status: number): void => {
			observedStatus = status;
		};
		try {
			await statusObserverStorage.run(onStatus, () =>
				prepared.provider.cancelDeferred!(
					prepared.model,
					handle,
					withStatusObserver(prepared.model, prepared.options, onStatus) as DeferredCancelOptions,
				),
			);
		} catch (error) {
			if (!options?.signal?.aborted && isAuthStatus(observedStatus)) {
				const refreshed = await this.prepareRefreshedCommandRequest(model, options, prepared);
				if (refreshed?.provider.cancelDeferred) {
					await refreshed.provider.cancelDeferred(
						refreshed.model,
						handle,
						withStatusObserver(refreshed.model, refreshed.options, () => {}) as DeferredCancelOptions,
					);
					return;
				}
			}
			throw error;
		}
	}

	async generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ModelsImagesOptions,
	): Promise<AssistantImages> {
		try {
			assertImageModel(model);
			const prepared = await this.prepareRequest(model, options);
			if (!prepared.provider.generateImages) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support image generation`);
			}
			if (!this.canObserveCommandAuth(model.provider, options?.apiKey)) {
				return await prepared.provider.generateImages(prepared.model, context, prepared.options as ImagesOptions);
			}
			let observedStatus: number | undefined;
			const onStatus = (status: number): void => {
				observedStatus = status;
			};
			const result = await statusObserverStorage.run(onStatus, () =>
				prepared.provider.generateImages!(
					prepared.model,
					context,
					withStatusObserver(prepared.model, prepared.options, onStatus) as ImagesOptions,
				),
			);
			if (
				result.stopReason === "error" &&
				result.output.length === 0 &&
				!options?.signal?.aborted &&
				isAuthStatus(observedStatus)
			) {
				const refreshed = await this.prepareRefreshedCommandRequest(model, options, prepared);
				if (refreshed?.provider.generateImages) {
					return await refreshed.provider.generateImages(
						refreshed.model,
						context,
						withStatusObserver(refreshed.model, refreshed.options, () => {}) as ImagesOptions,
					);
				}
			}
			return result;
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
			const prepared = await this.prepareRequest(model, options);
			if (!prepared.provider.classify) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support classification`);
			}
			const projectedContext = await fitClassifierImagesForModel(
				prepared.model,
				context,
				this.requestImageFitCache,
				prepared.options.signal,
			);
			if (!this.canObserveCommandAuth(model.provider, options?.apiKey)) {
				return await prepared.provider.classify(
					prepared.model,
					projectedContext,
					prepared.options as ClassifierOptions,
				);
			}
			let observedStatus: number | undefined;
			const onStatus = (status: number): void => {
				observedStatus = status;
			};
			const result = await statusObserverStorage.run(onStatus, () =>
				prepared.provider.classify!(
					prepared.model,
					projectedContext,
					withStatusObserver(prepared.model, prepared.options, onStatus) as ClassifierOptions,
				),
			);
			if (
				result.stopReason === "error" &&
				Object.keys(result.answers).length === 0 &&
				!options?.signal?.aborted &&
				isAuthStatus(observedStatus)
			) {
				const refreshed = await this.prepareRefreshedCommandRequest(model, options, prepared);
				if (refreshed?.provider.classify) {
					const refreshedContext = await fitClassifierImagesForModel(
						refreshed.model,
						context,
						this.requestImageFitCache,
						refreshed.options.signal,
					);
					return await refreshed.provider.classify(
						refreshed.model,
						refreshedContext,
						withStatusObserver(refreshed.model, refreshed.options, () => {}) as ClassifierOptions,
					);
				}
			}
			return result;
		} catch (error) {
			return classifierErrorResult(model, error, options?.signal?.aborted);
		}
	}

	login(
		providerId: string,
		type: AuthType,
		interaction: AuthInteraction,
		options?: LoginOptions,
	): Promise<Credential> {
		const signal = operationSignal(interaction.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			const credential = await this.models.login(providerId, type, { ...interaction, signal }, options);
			await this.synchronizeCredentialState(providerId, "login", credential, signal);
			return credential;
		});
	}

	logout(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			await this.models.logout(providerId, { signal });
			await this.synchronizeCredentialState(providerId, "logout", undefined, signal);
		});
	}

	/** Apply native saved launch policy even when an SDK host supplies this runtime. */
	setOffline(offline: boolean): void {
		this.modelNetworkEnabled = !offline;
	}

	get offline(): boolean {
		return !this.modelNetworkEnabled;
	}

	/** @internal Run the normal local refresh, but let the CLI select a known provider early. */
	async refreshForStartup(provider: string, signal?: AbortSignal, initialConfig?: InitialModelConfig): Promise<void> {
		const ready = Promise.withResolvers<void>();
		const refresh = this.startRefresh(
			{ allowNetwork: false, signal: this.withLifetime(signal) },
			true,
			{
				provider,
				ready: ready.resolve,
			},
			initialConfig,
		).finally(() => this.startupRefreshes.delete(refresh));
		this.startupRefreshes.add(refresh);
		await Promise.race([ready.promise, refresh]);
	}

	/** @internal Join the complete startup snapshot before cross-provider selection or extension access. */
	async waitForStartup(providerId?: string, signal?: AbortSignal): Promise<void> {
		while (this.startupRefreshes.size > 0) {
			if (!providerId) {
				await raceWithAbortSignal(Promise.all(this.startupRefreshes), signal);
				continue;
			}
			const owner = this.providerRefreshes.get(providerId);
			if (!owner) return;
			const result = await raceWithAbortSignal(owner.providers.get(providerId)!.promise, signal);
			if (result.aborted) await this.waitForStartup(undefined, signal);
			if (owner === this.providerRefreshes.get(providerId)) return;
		}
	}

	refresh(options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> {
		return this.startRefresh(
			{ ...options, signal: this.withLifetime(options.signal) },
			options.providers === undefined,
		);
	}

	private startRefresh(
		options: ModelsRefreshOptions,
		tolerateAuthFailure: boolean,
		startup?: StartupRefresh,
		initialConfig?: InitialModelConfig,
	): Promise<ModelsRefreshResult> {
		if (options.signal?.aborted) return Promise.resolve({ aborted: true, errors: new Map() });
		const refresh: ModelRefresh = { seq: ++this.refreshSeq, providers: new Map() };
		// Claim each provider before config I/O, including pi-ai publications already in flight.
		for (const id of new Set(
			options.providers ?? [...this.providerIds(), ...this.models.getProviders().map((p) => p.id)],
		)) {
			this.admitProviderRefresh(id, refresh);
		}
		return (async () => {
			let errors = new Map<string, Error>();
			try {
				const result = await this.runRefresh(options, refresh, tolerateAuthFailure, startup, initialConfig);
				errors = new Map(result.errors);
				while (!options.signal?.aborted) {
					const owners = new Map([...refresh.providers.keys()].map((id) => [id, this.providerRefreshes.get(id)!]));
					const results = await raceWithAbortSignal(
						Promise.all(
							[...owners].map(async ([id, owner]) => [id, await owner.providers.get(id)!.promise] as const),
						),
						options.signal,
					);
					// Any provider can change while another is awaited; revalidate the whole scope.
					if ([...owners].some(([id, owner]) => this.providerRefreshes.get(id) !== owner)) continue;
					const resume = results.filter(([, next]) => next.aborted).map(([id]) => id);
					if (resume.length > 0) {
						// A cancelled successor cannot discard uncancelled registration or disposal.
						await this.startRefresh({ ...options, providers: resume }, tolerateAuthFailure);
						continue;
					}
					errors = new Map(result.errors);
					for (const [id, next] of results) {
						if (owners.get(id) !== refresh) errors.delete(id);
						const error = next.errors.get(id);
						if (error) errors.set(id, error);
					}
					return { aborted: false, errors };
				}
				return { aborted: true, errors };
			} catch (error) {
				for (const ready of refresh.providers.values()) {
					if (options.signal?.aborted) ready.resolve({ aborted: true, errors });
					else ready.reject(error);
				}
				if (!options.signal?.aborted) throw error;
				return { aborted: true, errors };
			}
		})();
	}

	private admitProviderRefresh(providerId: string, refresh: ModelRefresh): void {
		if (!refresh.providers.has(providerId)) {
			const ready = { ...Promise.withResolvers<ModelsRefreshResult>(), controller: new AbortController() };
			// Config failures reject the public operation even when no successor joins this entry.
			void ready.promise.catch(() => {});
			refresh.providers.set(providerId, ready);
		}
		if ((this.providerRefreshes.get(providerId)?.seq ?? 0) > refresh.seq) return;
		this.providerRefreshes.get(providerId)?.providers.get(providerId)?.controller.abort();
		this.providerRefreshes.set(providerId, refresh);
		this.providerAvailabilitySeq.set(providerId, (this.providerAvailabilitySeq.get(providerId) ?? 0) + 1);
		const provider = this.models.getProvider(providerId);
		if (provider) this.models.setProvider(provider);
	}

	private async runRefresh(
		options: ModelsRefreshOptions,
		refresh: ModelRefresh,
		tolerateAuthFailure: boolean,
		startup?: StartupRefresh,
		initialConfig?: InitialModelConfig,
	): Promise<ModelsRefreshResult> {
		const signal = operationSignal(options.signal);
		// Only CLI startup refreshes (startupProvider) overlap credential enumeration with config
		// verification; SDK ModelRuntime.create() and general refresh() preserve config load ->
		// catalog publish -> credential list order.
		const startStored = () =>
			options.providers
				? undefined
				: this.credentials.list({ signal }).then(
						(credentials) => ({ credentials }),
						(error: unknown) => ({ error: error instanceof Error ? error : new Error(String(error)) }),
					);
		const earlyStored = startup && initialConfig && !options.signal?.aborted ? startStored() : undefined;
		const reuseInitial =
			initialConfig?.revision !== undefined &&
			(await raceWithAbortSignal(getModelConfigRevision(this.modelsPath), options.signal)) ===
				initialConfig.revision;
		const config = reuseInitial
			? initialConfig.config
			: await raceWithAbortSignal(ModelConfig.load(this.modelsPath), options.signal);
		// Config is global; an older load must never replace an already published newer snapshot.
		if (!options.signal?.aborted && refresh.seq > this.configRefreshSeq) {
			this.configRefreshSeq = refresh.seq;
			this.config = config;
			this.configureRadiusProviders();
		}
		if (!options.providers && !options.signal?.aborted) {
			// A full load can discover providers after admission without taking newer ownership.
			for (const id of this.providerIds()) {
				if (refresh.providers.has(id)) continue;
				this.admitProviderRefresh(id, refresh);
			}
		}
		const providers = [...refresh.providers.keys()].filter((id) => this.providerRefreshes.get(id) === refresh);
		if (!options.signal?.aborted) {
			for (const id of providers) this.recomposeProvider(id);
			// A scoped refresh must keep the last credential-filtered selection until availability
			// succeeds. Matching approved IDs against the current catalog drops removed models and
			// refreshes retained definitions without exposing unapproved new ones on abort.
			if (options.providers === undefined) this.updateModelSnapshot(providers);
			else this.filterCatalogProviders(providers);
		}
		const stored = earlyStored ?? startStored();
		const errors = new Map<string, Error>();
		// Provider readiness follows catalog publication and auth filtering. Signal the CLI early only
		// while this pass still owns its entire selection; otherwise startRefresh joins the successors.
		if (startup) {
			const foreground = [...refresh.providers].filter(
				([id]) =>
					id === startup.provider ||
					this.ignoresStoredCredentials(id) ||
					!this.credentials.hasCachedCommandCredential(id),
			);
			if (foreground.length < refresh.providers.size) {
				void Promise.all(foreground.map(([, ready]) => ready.promise)).then(
					() => {
						if (
							!signal.aborted &&
							[...refresh.providers.keys()].every((id) => this.providerRefreshes.get(id) === refresh)
						) {
							startup.ready();
						}
					},
					() => {}, // The owning refresh reports failures.
				);
			}
		}
		const readBatch = providers.length > 1 ? {} : undefined;
		await Promise.all(
			[...refresh.providers].map(async ([id, ready]) => {
				if (this.providerRefreshes.get(id) !== refresh || signal.aborted) {
					ready.resolve({ aborted: signal.aborted, errors: new Map() });
					return;
				}
				const providerSignal = AbortSignal.any([signal, ready.controller.signal]);
				const result = await this.models.refresh({
					...options,
					readBatch,
					providers: [id],
					allowNetwork: options.allowNetwork ?? this.modelNetworkEnabled,
					signal: providerSignal,
				});
				const providerErrors = new Map(result.errors);
				if (this.providerRefreshes.get(id) === refresh) {
					if (options.providers !== undefined) this.filterCatalogProviders([id]);
					if (!providerSignal.aborted) {
						if (options.providers === undefined) this.updateModelSnapshot([id]);
						try {
							const error = await this.refreshProviderAvailability(id, providerSignal, tolerateAuthFailure);
							if (error) providerErrors.set(id, error);
						} catch (error) {
							if (!providerSignal.aborted)
								providerErrors.set(id, error instanceof Error ? error : new Error(String(error)));
						}
					}
				}
				for (const [providerId, error] of providerErrors) errors.set(providerId, error);
				ready.resolve({ aborted: signal.aborted, errors: providerErrors });
			}),
		);
		const listed = stored && (await raceWithAbortSignal(stored, signal));
		if (listed && !signal.aborted) {
			const current = [...refresh.providers.keys()].filter((id) => this.providerRefreshes.get(id) === refresh);
			if ("error" in listed) {
				if (current.length > 0) {
					++this.availabilityErrorSeq;
					this.availabilityError = listed.error.message;
					for (const id of current) errors.set(id, listed.error);
				}
			} else {
				const storedProviders = new Set(this.snapshot.storedProviders);
				const listedProviders = new Set(listed.credentials.map((entry) => entry.providerId));
				for (const id of new Set([...storedProviders, ...listedProviders])) {
					if ((this.providerRefreshes.get(id)?.seq ?? 0) > refresh.seq) continue;
					if (listedProviders.has(id)) storedProviders.add(id);
					else storedProviders.delete(id);
				}
				this.snapshot = { ...this.snapshot, storedProviders };
			}
		}
		return { aborted: signal.aborted, errors };
	}

	registerNativeProvider(provider: Provider): void {
		if (!provider.id.trim()) throw new Error("Provider id must not be empty.");
		this.extensionProviders.delete(provider.id);
		this.nativeExtensionProviders.set(provider.id, provider);
		this.recomposeProvider(provider.id);
		this.updateModelSnapshot([provider.id]);
		this.markProvisionallyConfigured(
			provider.id,
			configuredRequestAuthStatus(this.config.getProvider(provider.id), undefined),
			provider.auth.oauth && !provider.auth.apiKey ? "oauth" : "api_key",
		);
		void this.refresh({ allowNetwork: false });
	}

	/** One nonpersistent fallback per provider. Disposal never removes a later replacement. */
	registerProviderAuthFallback(providerId: string, fallback: ProviderAuthFallback): () => void {
		if (!providerId.trim() || typeof fallback.check !== "function" || typeof fallback.resolve !== "function") {
			throw new Error("Provider auth fallback requires a provider id, check and resolve.");
		}
		const registration = { fallback };
		this.authFallbacks.set(providerId, registration);
		this.recomposeProvider(providerId);
		void this.refresh({ allowNetwork: false });
		return () => {
			if (this.authFallbacks.get(providerId) !== registration) return;
			this.authFallbacks.delete(providerId);
			this.recomposeProvider(providerId);
			void this.refresh({ allowNetwork: false });
		};
	}

	/**
	 * Mark a newly registered provider as configured when it has a stored credential or a configured
	 * API key. Availability checks run asynchronously, and callers such as initial model selection
	 * read the snapshot before they finish. The next availability pass replaces this entry.
	 */
	private markProvisionallyConfigured(
		providerId: string,
		configuredStatus: AuthStatus | undefined,
		type: AuthType,
	): void {
		const hasStored = this.snapshot.storedProviders.has(providerId) && !this.ignoresStoredCredentials(providerId);
		if (!hasStored && !this.credentials.hasRuntimeApiKey(providerId) && !configuredStatus?.configured) return;
		const configuredProviders = new Set(this.snapshot.configuredProviders).add(providerId);
		const auth = new Map(this.snapshot.auth);
		// Never clobber a real check result.
		if (!auth.get(providerId)) auth.set(providerId, { type, source: "configured provider" });
		this.snapshot = { ...this.snapshot, auth, configuredProviders };
		this.updateModelSnapshot([providerId]);
	}

	registerProvider(providerId: string, config: ProviderConfigInput): void {
		// Validate the incoming registration on its own, like the legacy registry:
		// a broken re-registration must throw without touching the stored config.
		validateExtensionProvider(providerId, this.builtins.get(providerId), this.config.getProvider(providerId), config);
		this.nativeExtensionProviders.delete(providerId);
		// Re-registration merges defined values over the previous registration and
		// preserves undefined ones, matching the legacy ModelRegistry contract.
		const previous = this.extensionProviders.get(providerId);
		const effective: ProviderConfigInput = { ...previous };
		for (const [key, value] of Object.entries(config)) {
			if (value !== undefined) (effective as Record<string, unknown>)[key] = value;
		}
		this.extensionProviders.set(providerId, effective);
		if (this.ignoresStoredCredentials(providerId)) {
			// A saved credential's old check must not survive isolation or an in-flight refresh.
			this.providerAvailabilitySeq.set(providerId, (this.providerAvailabilitySeq.get(providerId) ?? 0) + 1);
			const configuredProviders = new Set(this.snapshot.configuredProviders);
			const auth = new Map(this.snapshot.auth);
			configuredProviders.delete(providerId);
			auth.delete(providerId);
			this.snapshot = { ...this.snapshot, configuredProviders, auth };
		}
		this.recomposeProvider(providerId);
		this.updateModelSnapshot([providerId]);
		this.markProvisionallyConfigured(
			providerId,
			configuredRequestAuthStatus(this.config.getProvider(providerId), effective),
			effective.oauth && !effective.apiKey ? "oauth" : "api_key",
		);
		void this.refresh({ allowNetwork: false });
	}

	unregisterProvider(providerId: string): void {
		this.extensionProviders.delete(providerId);
		this.nativeExtensionProviders.delete(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot([providerId]);
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Register a virtual model under `definition.provider`, which may also list physical models or
	 * several virtual models. Re-registering the same provider and id replaces the virtual model.
	 * Throws when the id belongs to a physical model of that provider.
	 */
	registerVirtualModel(definition: VirtualModelDefinition): void {
		const { provider: providerId, id } = definition;
		if (!providerId.trim() || !id.trim()) throw new Error("Virtual model provider and id must not be empty.");
		const existing = this.models.getModel(providerId, id);
		if (existing && !isVirtualModel(existing)) {
			throw new Error(`Virtual model ${providerId}/${id} conflicts with a physical model.`);
		}
		const models = this.virtualModels.get(providerId) ?? new Map<string, RegisteredVirtualModel>();
		models.set(id, { model: createVirtualModel(definition), route: (request) => definition.route(request) });
		this.virtualModels.set(providerId, models);
		if (!this.recomposeProvider(providerId) && !this.snapshot.configuredProviders.has(providerId)) {
			// A provider of only virtual models needs no credentials. Mark it configured now: session
			// restore checks auth before the refresh below lands.
			const auth = new Map(this.snapshot.auth).set(providerId, { type: "api_key", source: "virtual" });
			const configuredProviders = new Set(this.snapshot.configuredProviders).add(providerId);
			this.snapshot = { ...this.snapshot, auth, configuredProviders };
		}
		this.updateModelSnapshot([providerId]);
		void this.refresh({ allowNetwork: false });
	}

	unregisterVirtualModel(providerId: string, id: string): void {
		const models = this.virtualModels.get(providerId);
		if (!models?.delete(id)) return;
		if (models.size === 0) this.virtualModels.delete(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot([providerId]);
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Ask a virtual model's router for the model and thinking level of one request. The router must
	 * return a physical catalog model whose provider has credentials; the thinking level is clamped
	 * to that model. Throws when routing fails.
	 *
	 * `previous` reports the latest successful response in `messages`. A retry passes the failed
	 * response as `options.failed`; `messages` no longer contains it. `options.state` is the router
	 * state stored by the caller, which also stores the returned state.
	 */
	async resolveModel(
		model: Model<Api>,
		messages: readonly Message[],
		options: {
			reason: ModelRouteReason;
			thinkingLevel: ModelThinkingLevel;
			signal?: AbortSignal;
			failed?: AssistantMessage;
			state?: unknown;
		},
	): Promise<ModelRoute> {
		const name = `Virtual model ${model.provider}/${model.id}`;
		const virtual = this.virtualModels.get(model.provider)?.get(model.id);
		if (!virtual) throw new Error(`${name} is not registered.`);
		const { failed, ...request } = options;
		const latest = findLatestResponse(messages);
		const previousModel = latest && this.getPhysicalModel(latest.provider, latest.model);
		// A failed routing attempt names the virtual model; there is no physical request to report.
		const failedModel = failed && this.getPhysicalModel(failed.provider, failed.model);
		const route = await virtual.route({
			...request,
			model,
			previous: previousModel && { model: previousModel, thinkingLevel: latest?.thinkingLevel },
			failed: failedModel && failed && { model: failedModel, thinkingLevel: failed.thinkingLevel, message: failed },
			messages,
		});
		if (this.startupRefreshes.size > 0) await this.waitForStartup(route.model.provider, options.signal);
		const target = this.getPhysicalModel(route.model.provider, route.model.id);
		const routed = `${name} routed to ${route.model.provider}/${route.model.id}`;
		if (!target) throw new Error(`${routed}, which is not a physical model.`);
		if (!this.hasConfiguredAuth(target.provider)) throw new Error(`${routed}, which has no credentials.`);
		return { model: target, thinkingLevel: clampThinkingLevel(target, route.thinkingLevel), state: route.state };
	}

	/** A catalog chat model that is not virtual. */
	getPhysicalModel(providerId: string, modelId: string): Model<Api> | undefined {
		const model = this.models.getModel(providerId, modelId);
		return model && !isVirtualModel(model) ? model : undefined;
	}
}
