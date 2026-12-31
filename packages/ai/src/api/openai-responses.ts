import OpenAI from "openai";
import { APIConnectionError, APIError } from "openai/error";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { chatGPTSignInModel, clampThinkingLevel, getMidConvoToolSupport, isChatGPTSignIn } from "../models.ts";
import type {
	Api,
	AssistantMessage,
	Model,
	OpenAIResponsesCompat,
	PersistentOptions,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	TranscriptContext,
} from "../types.ts";
import { appendAssistantMessageDiagnostic, createAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import {
	formatProviderError,
	getProviderErrorCode,
	normalizeProviderError,
	providerRetryDisabled,
} from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { hasCredentialHeader, headersToRecord } from "../utils/headers.ts";
import { type ClientIdentity, getIdentityHeaders } from "../utils/identity.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { getDeclaredTools } from "../utils/transcript.ts";
import { isTransportFetch } from "../utils/transport-fetch.ts";
import { createGrammarToolInputProperties } from "./constrained-sampling.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import {
	applyOpenAISessionAffinityHeaders,
	clampOpenAIPromptCacheKey,
	getOpenAIPromptCacheOptions,
	getOpenAIPromptCacheRetention,
	resolveOpenAICacheRetention,
} from "./openai-prompt-cache.ts";
import {
	applyPersistentReasoning,
	applyServiceTierPricing,
	computeReasoningPrefixHashes,
	getOpenAIProviderSummary,
	OPENAI_CONFIGURATION_UPDATE_REQUEST_EFFORT,
	OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
	type OpenAIResponsesStreamOptions,
	type PersistentRoute,
	prepareResponsesOptions,
	prepareResponsesPrompt,
	processResponsesStream,
	RESPONSES_FAILURE_DIAGNOSTIC,
	recordResponsesFailure,
	recordSignedToolOutputs,
	resolveOpenAIResponsesContext,
	resolveResponsesReasoning,
	responsesBudgetTranscript,
} from "./openai-responses-shared.ts";
import {
	OpenAIResponsesWebSocketServerError,
	prepareOpenAIResponsesWebSocket,
	processOpenAIResponsesWebSocket,
	ReusedWebSocketDisconnected,
	toOpenAIResponsesApiError,
	WebSocketOpenDeferred,
} from "./openai-responses-websocket.ts";
import { sendsTemperature } from "./openai-temperature.ts";
import { buildBaseOptions, resolveSamplingParams } from "./simple-options.ts";

function isCallerCustomFetch(fetchFn: unknown): boolean {
	return fetchFn !== undefined && !isTransportFetch(fetchFn);
}

// OpenAI Responses rejects max_output_tokens below 16: https://github.com/earendil-works/pi/issues/6265
const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;
const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
const CHATGPT_WORKSPACE_LIMIT_CODE = "subscription_sharing_workplace_individual_usage_limit_exceeded";
const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
const CHATGPT_WORKSPACE_LIMIT_HINT =
	"You've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it at admin.openai.com → Workspace → Usage limits.";

function getClientApiKey(provider: string, apiKey: string | undefined, headers: ProviderHeaders | undefined): string {
	if (apiKey) return apiKey;
	if (hasCredentialHeader(headers)) return "unused";
	throw new Error(`No API key for provider: ${provider}`);
}

function detectSessionAffinityFormat(model: Pick<Model<"openai-responses">, "provider" | "baseUrl">) {
	return model.provider === "openrouter" || model.baseUrl.includes("openrouter.ai") ? "openrouter" : "openai";
}

function getCompat(model: Model<"openai-responses">): Required<OpenAIResponsesCompat> {
	return {
		supportsDeveloperRole: model.compat?.supportsDeveloperRole ?? true,
		supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
		sessionAffinityFormat: model.compat?.sessionAffinityFormat ?? detectSessionAffinityFormat(model),
		promptCacheKeyMode: model.compat?.promptCacheKeyMode ?? "auto",
		supportsLongCacheRetention: model.compat?.supportsLongCacheRetention ?? true,
		supportsStrictMode: model.compat?.supportsStrictMode ?? false,
		supportsOpenAIGrammarTools: model.compat?.supportsOpenAIGrammarTools ?? false,
		supportsAdditionalTools: model.compat?.supportsAdditionalTools ?? false,
		supportsToolSearch: model.compat?.supportsToolSearch ?? false,
		supportsExplicitPromptCacheMode: model.compat?.supportsExplicitPromptCacheMode ?? false,
		supportsMaxOutputTokens: model.compat?.supportsMaxOutputTokens ?? true,
		supportsMidConvoEffort: model.compat?.supportsMidConvoEffort ?? false,
		supportsPersistentMode: model.compat?.supportsPersistentMode ?? false,
		supportsTemperature: model.compat?.supportsTemperature ?? true,
	};
}

// OpenAI Responses-specific options
export interface OpenAIResponsesOptions extends StreamOptions, PersistentOptions {
	reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningSummary?: "auto" | "detailed" | "concise" | null;
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	toolChoice?: ResponseCreateParamsStreaming["tool_choice"];
}

/**
 * Generate function for OpenAI Responses API
 */
export const stream: StreamFunction<"openai-responses", OpenAIResponsesOptions> = (
	model: Model<"openai-responses">,
	context: TranscriptContext,
	options?: OpenAIResponsesOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const compat = getCompat(model);

	// Start async processing
	(async () => {
		const createOutput = (): AssistantMessage => ({
			role: "assistant",
			content: [],
			api: model.api as Api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		});
		let output = createOutput();

		try {
			const apiKey = getClientApiKey(model.provider, options?.apiKey, options?.headers);
			const signIn = isChatGPTSignIn(model, options?.apiKey);
			if (options?.providerSummary !== undefined && signIn) {
				throw new Error("Sign in with ChatGPT does not support OpenAI compaction_trigger");
			}
			options = prepareResponsesOptions(options, context, signIn);
			const normalizedContext = resolveOpenAIResponsesContext(model, context, compat.supportsMidConvoSystemMessages);
			const { persistentRoute, configurationUpdateEffort, metadata } = resolveResponsesReasoning(
				model,
				normalizedContext,
				options,
				signIn,
			);
			Object.assign(output, metadata);
			const cacheRetention = resolveOpenAICacheRetention(options?.cacheRetention, options?.env);
			const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
			const grammarToolInputProperties = createGrammarToolInputProperties(
				getDeclaredTools(normalizedContext.messages),
				compat.supportsOpenAIGrammarTools,
			);
			const client = createClient(
				model,
				normalizedContext,
				apiKey,
				options?.headers,
				options?.identity,
				options?.fetch,
				cacheSessionId,
			);
			const {
				params: original,
				interleavedToolOutputs,
				finalizePayload,
			} = buildParams(
				chatGPTSignInModel(model, signIn),
				normalizedContext,
				options,
				compat,
				grammarToolInputProperties,
				configurationUpdateEffort,
				persistentRoute,
			);
			let unsignedToolOutputs = interleavedToolOutputs;
			const params = await finalizePayload(original, options?.onPayload);
			const streamOptions: OpenAIResponsesStreamOptions = {
				onProviderStreamEvent: options?.onProviderStreamEvent,
				serviceTier: params.service_tier,
				// Ultrafast pricing requires terminal confirmation, not just a requested tier.
				resolveServiceTier: (returned, requested) =>
					returned ?? (requested === "ultrafast" ? undefined : requested),
				grammarToolInputProperties,
				getReasoningPrefixHashes: () => computeReasoningPrefixHashes(params.input),
				applyServiceTierPricing: (usage, serviceTier) => applyServiceTierPricing(usage, serviceTier, model),
				// Sign in with ChatGPT has no >272K long-context surcharge; preserve any explicit custom tiers.
				ignoreDefaultLongContextTier: signIn,
			};

			const transport = options?.transport ?? "auto";
			const websocket =
				transport !== "sse" && !isCallerCustomFetch(options?.fetch) && !params.background
					? await prepareOpenAIResponsesWebSocket(client, model, options)
					: undefined;

			let websocketCompleted = false;
			let started = false;
			if (websocket) {
				let recovered = false;
				const wsOptions: OpenAIResponsesOptions = {
					...options,
					transport,
					cacheRetention,
				};
				try {
					websocketCompleted = await retryProviderRequest(
						async () => {
							while (true) {
								try {
									await processOpenAIResponsesWebSocket(websocket, params, model, output, wsOptions, {
										context: normalizedContext,
										stream,
										streamOptions,
										onStart() {
											started = true;
											stream.push({ type: "start", partial: output });
										},
										onSteered(input, responseId) {
											const message = output;
											recordSignedToolOutputs(message, unsignedToolOutputs);
											if (message.openaiResponsesReplay?.interleavedToolOutputs)
												unsignedToolOutputs = undefined;
											output = { ...createOutput(), ...metadata, responseId };
											stream.push({ type: "steered", message, input, partial: output });
											return output;
										},
									});
									return true;
								} catch (error) {
									if (started || options?.signal?.aborted) throw error;
									if (error instanceof WebSocketOpenDeferred) return false;
									const serverError = error instanceof OpenAIResponsesWebSocketServerError ? error : undefined;
									const reconnect =
										error instanceof ReusedWebSocketDisconnected ||
										serverError?.code === "websocket_connection_limit_reached" ||
										(serverError?.code === "previous_response_not_found" && !params.previous_response_id);
									if (!recovered && reconnect && serverError?.retryDisabled !== true) {
										recovered = true;
										continue;
									}
									throw serverError ? toOpenAIResponsesApiError(serverError) : error;
								}
							}
						},
						{
							stream,
							maxRetries: options?.maxRetries,
							maxRetryDelayMs: options?.maxRetryDelayMs,
							signal: options?.signal,
							shouldRetry: (error) => !started && error instanceof APIError && error.status !== undefined,
						},
					);
				} catch (error) {
					const transportError = error instanceof APIConnectionError;
					if (started || options?.signal?.aborted || !transportError) throw error;
					appendAssistantMessageDiagnostic(
						output,
						createAssistantMessageDiagnostic("provider_transport_failure", error, {
							configuredTransport: transport,
							fallbackTransport: "sse",
							eventsEmitted: false,
						}),
					);
				}
			}

			if (!websocketCompleted) {
				const requestOptions = {
					...(options?.signal ? { signal: options.signal } : {}),
					...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
					maxRetries: 0,
				};
				const { data: openaiStream, response } = await retryProviderRequest(
					() => client.responses.create(params, requestOptions).withResponse(),
					{
						stream,
						maxRetries: options?.maxRetries,
						maxRetryDelayMs: options?.maxRetryDelayMs,
						signal: options?.signal,
						onErrorResponse: (errorResponse) => options?.onResponse?.(errorResponse, model),
					},
				);
				stream.recordResponse();
				try {
					await options?.onResponse?.(
						{ status: response.status, headers: headersToRecord(response.headers) },
						model,
					);
				} catch (error) {
					void response.body?.cancel().catch(() => {});
					throw error;
				}
				stream.push({ type: "start", partial: output });

				await processResponsesStream(openaiStream, output, stream, model, streamOptions);
			}

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("OpenAI Responses stream ended without a stop reason");
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}

			recordSignedToolOutputs(output, unsignedToolOutputs);
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			if (output.stopReason === "error") {
				if (error instanceof APIError) {
					recordResponsesFailure(output, getProviderErrorCode(error), providerRetryDisabled(error));
				} else if (error instanceof OpenAIResponsesWebSocketServerError) {
					recordResponsesFailure(
						output,
						getProviderErrorCode(error.errorPayload) ?? error.code,
						error.retryDisabled,
					);
				}
			}
			const errorMessage = formatProviderError(
				normalizeProviderError(error),
				`${model.provider === "openai" ? "OpenAI" : model.provider} API error`,
			);
			// Sign in with ChatGPT shares the subscription's usage limit with other apps.
			// On ChatGPT Business plans, the workspace admin also sets a per-user limit.
			const code =
				output.diagnostics?.findLast((diagnostic) => diagnostic.type === RESPONSES_FAILURE_DIAGNOSTIC)?.details
					?.code ?? output.rawStopReason;
			if (code === CHATGPT_USAGE_LIMIT_CODE || errorMessage.includes(CHATGPT_USAGE_LIMIT_CODE)) {
				output.errorMessage = `${errorMessage}\nCheck your ChatGPT usage: ${CHATGPT_USAGE_URL}`;
			} else if (code === CHATGPT_WORKSPACE_LIMIT_CODE || errorMessage.includes(CHATGPT_WORKSPACE_LIMIT_CODE)) {
				output.errorMessage = `${errorMessage}\n${CHATGPT_WORKSPACE_LIMIT_HINT}`;
			} else {
				output.errorMessage = errorMessage;
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

export const streamSimple: StreamFunction<"openai-responses", SimpleStreamOptions> = (
	model: Model<"openai-responses">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	getClientApiKey(model.provider, options?.apiKey, options?.headers);

	const base = {
		...buildBaseOptions(model, context, options, options?.apiKey, (candidate) =>
			responsesBudgetTranscript(model, candidate, getCompat(model)),
		),
		toolChoice: options?.toolChoice,
	} satisfies OpenAIResponsesOptions;
	const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;

	return stream(model, context, {
		...base,
		reasoningEffort,
		...(options?.reasoningSummary !== undefined ? { reasoningSummary: options.reasoningSummary } : {}),
		...(options?.serviceTier !== undefined
			? { serviceTier: options.serviceTier as OpenAIResponsesOptions["serviceTier"] }
			: {}),
	} satisfies OpenAIResponsesOptions);
};

function createClient(
	model: Model<"openai-responses">,
	context: TranscriptContext,
	apiKey: string,
	optionsHeaders?: ProviderHeaders,
	identity?: ClientIdentity,
	fetch?: typeof globalThis.fetch,
	sessionId?: string,
) {
	const compat = getCompat(model);
	const headers: ProviderHeaders = { ...getIdentityHeaders(model, identity), ...model.headers };
	if (model.provider === "github-copilot") {
		const hasImages = hasCopilotVisionInput(context.messages);
		const copilotHeaders = buildCopilotDynamicHeaders({
			messages: context.messages,
			hasImages,
		});
		Object.assign(headers, copilotHeaders);
	}

	applyOpenAISessionAffinityHeaders(headers, sessionId, compat.sessionAffinityFormat);

	// Merge options headers last so they can override defaults
	if (optionsHeaders) {
		Object.assign(headers, optionsHeaders);
	}

	return new OpenAI({
		apiKey,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch,
		defaultHeaders: headers,
	});
}

function buildParams(
	model: Model<"openai-responses">,
	context: TranscriptContext,
	options: OpenAIResponsesOptions | undefined,
	compat: Required<OpenAIResponsesCompat>,
	grammarToolInputProperties: ReadonlyMap<string, string>,
	configurationUpdateEffort: string | undefined,
	persistentRoute?: PersistentRoute,
) {
	const toolSupport = getMidConvoToolSupport(model, compat);
	const summary = getOpenAIProviderSummary(model, context.messages);
	const prompt = prepareResponsesPrompt(model, context, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS, {
		grammarToolInputProperties,
		supportsMidConvoSystemMessages: compat.supportsMidConvoSystemMessages,
		toolSupport,
		toolOptions: {
			supportsStrictMode: compat.supportsStrictMode,
			supportsOpenAIGrammarTools: compat.supportsOpenAIGrammarTools,
		},
		configurationUpdateEffort,
		hostedClock: persistentRoute === "hosted",
		summaryBlock: summary?.block,
		summaryScope: summary?.scope,
		compactionTrigger: options?.providerSummary !== undefined,
	});
	const { input, requestTools } = prompt;

	const cacheRetention = resolveOpenAICacheRetention(options?.cacheRetention, options?.env);
	const sendPromptCacheKey = cacheRetention !== "none" && compat.promptCacheKeyMode !== "disabled";
	// Sign in with ChatGPT rejects these request fields.
	const omitUnsupportedFields = isChatGPTSignIn(model, options?.apiKey);
	const params: ResponseCreateParamsStreaming = {
		model: model.id,
		input,
		stream: true,
		prompt_cache_key: sendPromptCacheKey ? clampOpenAIPromptCacheKey(options?.sessionId) : undefined,
		prompt_cache_retention: omitUnsupportedFields ? undefined : getOpenAIPromptCacheRetention(compat, cacheRetention),
		prompt_cache_options: omitUnsupportedFields ? undefined : getOpenAIPromptCacheOptions(compat, cacheRetention),
		store: false,
	};

	// OpenAI rejects `compaction_trigger` when `max_output_tokens` is specified below 20,000.
	if (
		options?.maxTokens &&
		compat.supportsMaxOutputTokens &&
		!omitUnsupportedFields &&
		options?.providerSummary === undefined
	) {
		params.max_output_tokens = Math.max(options.maxTokens, OPENAI_RESPONSES_MIN_OUTPUT_TOKENS);
	}

	if (options?.serviceTier !== undefined) {
		params.service_tier = options.serviceTier;
	}

	if (requestTools.length > 0) params.tools = requestTools;

	if (options?.toolChoice !== undefined) {
		params.tool_choice = options.toolChoice;
	}

	const reasoningEffort = options?.reasoningEffort ?? (options?.reasoningSummary ? "medium" : undefined);
	if (!persistentRoute && model.reasoning) {
		if (reasoningEffort) {
			const requestedEffort = options?.reasoningEffort
				? (model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort)
				: reasoningEffort;
			const effort =
				configurationUpdateEffort === undefined ? requestedEffort : OPENAI_CONFIGURATION_UPDATE_REQUEST_EFFORT;
			const summary = options?.reasoningSummary === undefined ? "auto" : options.reasoningSummary;
			params.reasoning = {
				effort: effort as NonNullable<typeof params.reasoning>["effort"],
				...(summary !== null ? { summary } : {}),
			};
			params.include = ["reasoning.encrypted_content"];
		} else if (model.provider !== "github-copilot" && model.thinkingLevelMap?.off !== null) {
			params.reasoning = {
				effort: (model.thinkingLevelMap?.off ?? "none") as NonNullable<typeof params.reasoning>["effort"],
			};
		}
		if (model.provider === "xai" || prompt.hasVideos) params.include = ["reasoning.encrypted_content"];
	}

	// Apply model and request sampling parameters before gating named temperature so raw
	// reasoning overrides decide effort while explicit raw temperature still takes precedence.
	const samplingParams = resolveSamplingParams(model, reasoningEffort ?? "off", options?.samplingParams);
	if (samplingParams) {
		Object.assign(params, samplingParams);
	}
	if (persistentRoute) applyPersistentReasoning(params, input, persistentRoute, options);

	// After reasoning: the final effort decides whether GPT-5.1+ and GPT-6 accept temperature.
	// A configuration_update item, when sent, sets the effort of this reply.
	if (
		options?.temperature !== undefined &&
		!(samplingParams && Object.hasOwn(samplingParams, "temperature")) &&
		!omitUnsupportedFields &&
		sendsTemperature(compat.supportsTemperature, configurationUpdateEffort ?? params.reasoning?.effort ?? undefined)
	) {
		params.temperature = options.temperature;
	}

	return { params, interleavedToolOutputs: prompt.interleavedToolOutputs, finalizePayload: prompt.finalizePayload };
}
