/**
 * Temporary compatibility entrypoint preserving the old global pi-ai API
 * surface: api-dispatch `stream()`/`complete()` with env API key injection,
 * the api-registry, generated catalog reads (`getModel`/`getModels`/
 * `getProviders`), per-API lazy stream wrappers, image generation, and the
 * image and classifier api registries.
 *
 * Existing apps switch imports from "@earendil-works/pi-ai" to
 * "@earendil-works/pi-ai/compat" unchanged; new code uses `createModels()`
 * and the provider factories. This module is deleted with the coding-agent
 * ModelManager migration.
 */

export * from "./api/anthropic-messages.lazy.ts";
export * from "./api/azure-openai-responses.lazy.ts";
export * from "./api/bedrock-converse-stream.lazy.ts";
export * from "./api/google-generative-ai.lazy.ts";
export * from "./api/google-interactions.lazy.ts";
export * from "./api/google-vertex.lazy.ts";
export * from "./api/mistral-conversations.lazy.ts";
export * from "./api/openai-codex-responses.lazy.ts";
export * from "./api/openai-completions.lazy.ts";
export * from "./api/openai-responses.lazy.ts";
export * from "./api/pi-messages.lazy.ts";
export * from "./classifier-api-registry.ts";
export * from "./env-api-keys.ts";
export * from "./image-models.ts";
export * from "./images.ts";
export * from "./images-api-registry.ts";
export * from "./index.ts";
export * from "./legacy-api-aliases.ts";
export * from "./providers/classifiers/register-builtins.ts";
export * from "./providers/images/register-builtins.ts";

import type { AsyncLocalStorage } from "node:async_hooks";
import { anthropicMessagesApi } from "./api/anthropic-messages.lazy.ts";
import { azureOpenAIResponsesApi } from "./api/azure-openai-responses.lazy.ts";
import { bedrockConverseStreamApi } from "./api/bedrock-converse-stream.lazy.ts";
import { googleGenerativeAIApi } from "./api/google-generative-ai.lazy.ts";
import { googleInteractionsApi } from "./api/google-interactions.lazy.ts";
import { googleVertexApi } from "./api/google-vertex.lazy.ts";
import { lazyStream } from "./api/lazy.ts";
import { mistralConversationsApi } from "./api/mistral-conversations.lazy.ts";
import { openAICodexResponsesApi } from "./api/openai-codex-responses.lazy.ts";
import { openAICompletionsApi } from "./api/openai-completions.lazy.ts";
import { openAIResponsesApi } from "./api/openai-responses.lazy.ts";
import { piMessagesApi } from "./api/pi-messages.lazy.ts";
import { getEnvApiKey } from "./env-api-keys.ts";
import type { ModelsApiStreamOptions } from "./models.ts";
import { builtinModels, getBuiltinModel, getBuiltinModels, getBuiltinProviders } from "./providers/all.ts";

export type { BuiltinProvider } from "./providers/all.ts";

import { createFauxCore, type FauxProviderRegistration, type RegisterFauxProviderOptions } from "./providers/faux.ts";
import type {
	Api,
	ApiStreamOptions,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	ProviderStreamOptions,
	ProviderStreams,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	TranscriptContext,
} from "./types.ts";
import { normalizeContext } from "./utils/transcript.ts";

/** @deprecated Static catalog read. Use `getBuiltinModel` from "@earendil-works/pi-ai/providers/all" or `Models.getModel()`. */
export const getModel = getBuiltinModel;

/** @deprecated Static catalog read. Use `getBuiltinModels` from "@earendil-works/pi-ai/providers/all" or `Models.getModels()`. */
export const getModels = getBuiltinModels;

/** @deprecated Static catalog read. Use `getBuiltinProviders` from "@earendil-works/pi-ai/providers/all" or `Models.getProviders()`. */
export const getProviders = getBuiltinProviders;

export type ApiStreamFunction = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: StreamOptions,
) => AssistantMessageEventStream;

export type ApiStreamSimpleFunction = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export interface ApiProvider<TApi extends Api = Api, TOptions extends StreamOptions = StreamOptions> {
	api: TApi;
	stream: StreamFunction<TApi, TOptions>;
	streamSimple: StreamFunction<TApi, SimpleStreamOptions>;
}

interface ApiProviderInternal {
	api: Api;
	stream: ApiStreamFunction;
	streamSimple: ApiStreamSimpleFunction;
}

type RegisteredApiProvider = {
	provider: ApiProviderInternal;
	sourceId?: string;
};

function createRegistry() {
	return {
		providers: new Map<string, RegisteredApiProvider>(),
		builtins: new Map<Api, ApiProviderInternal | undefined>(),
	};
}

let published = createRegistry();
type ReloadScope = { draft?: typeof published };
let preparing: AsyncLocalStorage<ReloadScope> | undefined;

function registry() {
	return preparing?.getStore()?.draft ?? published;
}

function wrapStream<TApi extends Api, TOptions extends StreamOptions>(
	api: TApi,
	stream: StreamFunction<TApi, TOptions>,
): ApiStreamFunction {
	return (model, context, options) => {
		if (model.api !== api) {
			throw new Error(`Mismatched api: ${model.api} expected ${api}`);
		}
		return stream(model as Model<TApi>, context, options as TOptions);
	};
}

function wrapStreamSimple<TApi extends Api>(
	api: TApi,
	streamSimple: StreamFunction<TApi, SimpleStreamOptions>,
): ApiStreamSimpleFunction {
	return (model, context, options) => {
		if (model.api !== api) {
			throw new Error(`Mismatched api: ${model.api} expected ${api}`);
		}
		return streamSimple(model as Model<TApi>, context, options);
	};
}

export function registerApiProvider<TApi extends Api, TOptions extends StreamOptions>(
	provider: ApiProvider<TApi, TOptions>,
	sourceId?: string,
): void {
	registry().providers.set(provider.api, {
		provider: {
			api: provider.api,
			stream: wrapStream(provider.api, provider.stream),
			streamSimple: wrapStreamSimple(provider.api, provider.streamSimple),
		},
		sourceId,
	});
}

export function getApiProvider(api: Api): ApiProviderInternal | undefined {
	return registry().providers.get(api)?.provider;
}

export function getApiProviders(): ApiProviderInternal[] {
	return Array.from(registry().providers.values(), (entry) => entry.provider);
}

export function unregisterApiProviders(sourceId: string): void {
	const { providers } = registry();
	for (const [api, entry] of providers) {
		if (entry.sourceId === sourceId) {
			providers.delete(api);
		}
	}
}

export function registerFauxProvider(options: RegisterFauxProviderOptions = {}): FauxProviderRegistration {
	const core = createFauxCore(options);
	const sourceId = `faux-provider-${Math.random().toString(36).slice(2, 10)}`;
	registerApiProvider({ api: core.api, stream: core.stream, streamSimple: core.streamSimple }, sourceId);
	return {
		api: core.api,
		models: core.models,
		getModel: core.getModel,
		state: core.state,
		setResponses: core.setResponses,
		appendResponses: core.appendResponses,
		getPendingResponseCount: core.getPendingResponseCount,
		unregister() {
			unregisterApiProviders(sourceId);
		},
	};
}

const BUILTIN_APIS: [Api, ProviderStreams][] = [
	["anthropic-messages", anthropicMessagesApi()],
	["openai-completions", openAICompletionsApi()],
	["openai-responses", openAIResponsesApi()],
	["openai-codex-responses", openAICodexResponsesApi()],
	["azure-openai-responses", azureOpenAIResponsesApi()],
	["google-generative-ai", googleGenerativeAIApi()],
	["google-interactions", googleInteractionsApi()],
	["google-vertex", googleVertexApi()],
	["mistral-conversations", mistralConversationsApi()],
	["bedrock-converse-stream", bedrockConverseStreamApi()],
	["pi-messages", piMessagesApi()],
];

/**
 * Registers the builtin API implementations into the api-registry without
 * clobbering existing entries: compat may load after a test or extension has
 * already registered an override for a builtin api id.
 */
export function registerBuiltInApiProviders(): void {
	for (const [api, streams] of BUILTIN_APIS) {
		if (!getApiProvider(api)) {
			registerApiProvider({ api, stream: streams.stream, streamSimple: streams.streamSimple });
		}
		registry().builtins.set(api, getApiProvider(api));
	}
}

export function resetApiProviders(): void {
	const { providers, builtins } = registry();
	providers.clear();
	builtins.clear();
	registerBuiltInApiProviders();
}

/** Isolate extension registration during a Node host reload until the old runner retires. */
export async function prepareApiProviderReload<T>(load: () => Promise<T>) {
	// Keep Node builtins out of browser imports of the compatibility entrypoint.
	preparing ??= new (process.getBuiltinModule("node:async_hooks").AsyncLocalStorage)();
	const scope: ReloadScope = { draft: createRegistry() };
	const result = await preparing.run(scope, () => {
		registerBuiltInApiProviders();
		return load();
	});
	return {
		result,
		publish() {
			if (!scope.draft) return;
			published = scope.draft;
			// Callbacks can outlive several reloads. Only rejected loads stay isolated.
			delete scope.draft;
		},
	};
}

registerBuiltInApiProviders();

const compatModels = builtinModels();
const AMBIENT_AUTH_MARKER = "<authenticated>";

function hasExplicitApiKey(apiKey: string | undefined): apiKey is string {
	return typeof apiKey === "string" && apiKey.trim().length > 0 && apiKey !== AMBIENT_AUTH_MARKER;
}

function stripAmbientApiKey<TOptions extends StreamOptions>(options: TOptions | undefined): TOptions | undefined {
	if (options?.apiKey !== AMBIENT_AUTH_MARKER) return options;
	const { apiKey: _apiKey, ...rest } = options;
	return rest as TOptions;
}

function withEnvApiKey<TOptions extends StreamOptions>(
	model: Model<Api>,
	options: TOptions | undefined,
): TOptions | undefined {
	if (hasExplicitApiKey(options?.apiKey)) return options;
	const cleaned = stripAmbientApiKey(options);
	const apiKey = getEnvApiKey(model.provider, cleaned?.env);
	if (!apiKey || apiKey === AMBIENT_AUTH_MARKER) return cleaned;
	return { ...cleaned, apiKey } as TOptions;
}

function hasResolvedCloudflareAuth(options: StreamOptions | undefined): boolean {
	return hasExplicitApiKey(options?.apiKey) || typeof options?.headers?.["cf-aig-authorization"] === "string";
}

function getBuiltinProviderForModel(model: Model<Api>) {
	if (getApiProvider(model.api) !== registry().builtins.get(model.api)) return undefined;
	const provider = compatModels.getProvider(model.provider);
	return provider?.getModels().some((candidate) => candidate.api === model.api) ? provider : undefined;
}

function resolveApiProvider(api: Api) {
	const provider = getApiProvider(api);
	if (!provider) {
		throw new Error(`No API provider registered for api: ${api}`);
	}
	return provider;
}

export function stream<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: ProviderStreamOptions,
): AssistantMessageEventStream {
	const transcript = normalizeContext(context);
	const builtinProvider = getBuiltinProviderForModel(model);
	if (builtinProvider) {
		const cleanedOptions = stripAmbientApiKey(options);
		if (model.provider.startsWith("cloudflare-") && !hasResolvedCloudflareAuth(cleanedOptions)) {
			return compatModels.stream(model, transcript, cleanedOptions as ModelsApiStreamOptions<TApi> | undefined);
		}
		if (!hasExplicitApiKey(cleanedOptions?.apiKey)) {
			return lazyStream(
				model,
				async () => {
					const auth = await compatModels.getAuth(model, {
						env: cleanedOptions?.env,
						signal: cleanedOptions?.signal,
					});
					if (auth) {
						return compatModels.stream(
							model,
							transcript,
							cleanedOptions as ModelsApiStreamOptions<TApi> | undefined,
						);
					}
					return builtinProvider.stream(
						model,
						transcript,
						withEnvApiKey(model, cleanedOptions) as ApiStreamOptions<TApi>,
					);
				},
				undefined,
				cleanedOptions?.signal,
			);
		}
		return builtinProvider.stream(model, transcript, cleanedOptions as ApiStreamOptions<TApi>);
	}
	const provider = resolveApiProvider(model.api);
	return provider.stream(model, transcript, withEnvApiKey(model, options) as StreamOptions);
}

export async function complete<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: ProviderStreamOptions,
): Promise<AssistantMessage> {
	const s = stream(model, context, options);
	return s.result();
}

export function streamSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const transcript = normalizeContext(context);
	const builtinProvider = getBuiltinProviderForModel(model);
	if (builtinProvider) {
		const cleanedOptions = stripAmbientApiKey(options);
		if (model.provider.startsWith("cloudflare-") && !hasResolvedCloudflareAuth(cleanedOptions)) {
			return compatModels.streamSimple(model, transcript, cleanedOptions);
		}
		if (!hasExplicitApiKey(cleanedOptions?.apiKey)) {
			return lazyStream(
				model,
				async () => {
					const auth = await compatModels.getAuth(model, {
						env: cleanedOptions?.env,
						signal: cleanedOptions?.signal,
					});
					if (auth) {
						return compatModels.streamSimple(model, transcript, cleanedOptions);
					}
					return builtinProvider.streamSimple(model, transcript, withEnvApiKey(model, cleanedOptions));
				},
				undefined,
				cleanedOptions?.signal,
			);
		}
		return builtinProvider.streamSimple(model, transcript, cleanedOptions);
	}
	const provider = resolveApiProvider(model.api);
	return provider.streamSimple(model, transcript, withEnvApiKey(model, options));
}

export async function completeSimple<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): Promise<AssistantMessage> {
	const s = streamSimple(model, context, options);
	return s.result();
}
