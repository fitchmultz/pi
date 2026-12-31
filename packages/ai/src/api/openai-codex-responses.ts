import type * as NodeZlib from "node:zlib";
import type {
	Tool as OpenAITool,
	ResponseCreateParamsStreaming,
	ResponseFailedEvent,
	ResponseInput,
	ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import { clampThinkingLevel, getMidConvoToolSupport, mergeHeaders, supportsPersistentMode } from "../models.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	Api,
	AssistantMessage,
	Model,
	PersistentOptions,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	TranscriptContext,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import {
	appendAssistantMessageDiagnostic,
	createAssistantMessageDiagnostic,
	formatThrownValue,
} from "../utils/diagnostics.ts";
import {
	formatProviderError,
	getProviderErrorCode,
	normalizeProviderError,
	providerRetryDisabled,
} from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { headersToRecord } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { isProviderLimitError } from "../utils/retry.ts";
import { SseDecoder } from "../utils/sse.ts";
import { getDeclaredTools, normalizeContext } from "../utils/transcript.ts";
import { uuidv7 } from "../utils/uuid.ts";
import { createGrammarToolInputProperties } from "./constrained-sampling.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import {
	applyServiceTierPricing,
	computeReasoningPrefixHashes,
	convertResponsesMessages,
	getOpenAIProviderSummary,
	OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
	omitOldResponsesInlineAudio,
	prepareResponsesOptions,
	prepareResponsesPrompt,
	processResponsesStream,
	recordResponsesFailure,
	recordSignedToolOutputs,
	resolveOpenAIResponsesContext,
	responsesBudgetTranscript,
} from "./openai-responses-shared.ts";
import {
	buildWebSocketContinuationBody,
	isResponsesReplay,
	ResponsesWebSocketPool,
	ResponsesWebSocketProtocolError,
	ReusedWebSocketDisconnected,
	recordWebSocketContinuationState,
	streamResponsesWebSocketTurn,
	WebSocketOpenDeferred,
} from "./openai-responses-websocket.ts";
import { buildBaseOptions, resolveSamplingParams } from "./simple-options.ts";

// ============================================================================
// Configuration
// ============================================================================

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;
const DEFAULT_MAX_RETRIES = 0;
const BASE_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
// The Codex backend accepts zstd-compressed request bodies on the SSE responses
// endpoint (the same endpoint the official Codex client compresses against).
const REQUEST_COMPRESSION_ZSTD_LEVEL = 3;
const WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE = "websocket_connection_limit_reached";
const PREVIOUS_RESPONSE_NOT_FOUND_CODE = "previous_response_not_found";
const SERVICE_TIER_NOT_ALLOWED_CODE = "service_tier_not_allowed";
const COMBINED_AUDIO_LIMIT_CODE = "audio_too_large";
const COMBINED_AUDIO_LIMIT_MESSAGE = "The combined audio input is too large.";
// The Responses API rejects max_output_tokens below 16: https://github.com/earendil-works/pi/issues/6265
const MIN_OUTPUT_TOKENS = 16;

// ============================================================================
// Types
// ============================================================================

export interface OpenAICodexResponsesOptions extends StreamOptions, PersistentOptions {
	reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	textVerbosity?: "low" | "medium" | "high";
	toolChoice?: "auto" | "none" | "required";
}

interface RequestBody {
	model: string;
	store?: boolean;
	stream?: boolean;
	previous_response_id?: string;
	input?: ResponseInput;
	max_output_tokens?: number;
	tools?: OpenAITool[];
	tool_choice?: OpenAICodexResponsesOptions["toolChoice"];
	parallel_tool_calls?: boolean;
	reasoning?: { effort?: string; summary?: string };
	service_tier?: ResponseCreateParamsStreaming["service_tier"];
	text?: { verbosity?: string };
	include?: string[];
	prompt_cache_key?: string;
	[key: string]: unknown;
}

type SuccessfulAssistantMessage = AssistantMessage & { stopReason: "stop" | "length" | "toolUse" };

function assertSuccessfulOutput(output: AssistantMessage): asserts output is SuccessfulAssistantMessage {
	if (output.stopReason === "pending") {
		throw new Error("Codex stream ended without a stop reason");
	}
	if (output.stopReason === "error" || output.stopReason === "aborted") {
		throw new Error(output.errorMessage || "An unknown error occurred");
	}
}

// ============================================================================
// Retry Helpers
// ============================================================================

function isNonStandardServiceTier(tier: RequestBody["service_tier"]) {
	return tier != null && tier !== "default" && tier !== "auto";
}

function getRetryAfterDelayMs(headers: Headers): number | undefined {
	const retryAfterMs = headers.get("retry-after-ms");
	if (retryAfterMs !== null) {
		const millis = Number(retryAfterMs);
		if (Number.isFinite(millis)) {
			return Math.max(0, millis);
		}
	}

	const retryAfter = headers.get("retry-after");
	if (!retryAfter) {
		return undefined;
	}

	const seconds = Number(retryAfter);
	if (Number.isFinite(seconds)) {
		return Math.max(0, seconds * 1000);
	}

	const date = Date.parse(retryAfter);
	if (!Number.isNaN(date)) {
		return Math.max(0, date - Date.now());
	}

	return undefined;
}

function validateRetryDelayMs(delayMs: number, options?: StreamOptions): number {
	const maxRetryDelayMs = options?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	if (maxRetryDelayMs > 0 && delayMs > maxRetryDelayMs) {
		throw new Error(
			`Server requested ${Math.ceil(delayMs / 1000)}s retry delay (max: ${Math.ceil(maxRetryDelayMs / 1000)}s)`,
		);
	}
	return delayMs;
}

function sleep(ms: number, stream: AssistantMessageEventStream, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Request was aborted"));
			return;
		}
		const start = performance.now();
		const onAbort = () => {
			clearTimeout(timeout);
			stream.recordBackoff(start, false);
			reject(new Error("Request was aborted"));
		};
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			stream.recordBackoff(start, true);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function normalizeTimeoutMs(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`Invalid timeoutMs: ${String(value)}`);
	}
	return Math.floor(value);
}

// ============================================================================
// Request Compression
// ============================================================================

type ProcessWithBuiltinModule = typeof process & {
	getBuiltinModule?: (id: "node:zlib") => typeof NodeZlib;
};

function loadNodeZlib(): typeof NodeZlib | null {
	if (typeof process === "undefined" || !(process.versions?.node || process.versions?.bun)) {
		return null;
	}
	return (process as ProcessWithBuiltinModule).getBuiltinModule?.("node:zlib") ?? null;
}

// Returns the zstd-compressed body bytes, or null when compression is
// unavailable (browser/Vite builds). Callers fall back to sending the
// uncompressed JSON when this returns null.
async function compressRequestBodyZstd(
	bodyJson: string,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
	const zlib = loadNodeZlib();
	if (!zlib || typeof zlib.zstdCompressSync !== "function" || signal?.aborted) {
		return null;
	}
	try {
		const options = {
			params: { [zlib.constants.ZSTD_c_compressionLevel]: REQUEST_COMPRESSION_ZSTD_LEVEL },
		};
		// Some runtimes expose only the synchronous API. Keep their wire encoding unchanged.
		if (typeof zlib.zstdCompress !== "function") return new Uint8Array(zlib.zstdCompressSync(bodyJson, options));
		const compression = new Promise<Uint8Array>((resolve, reject) =>
			zlib.zstdCompress(bodyJson, options, (error, result) => (error ? reject(error) : resolve(result))),
		);
		const compressed = await (signal ? raceWithAbortSignal(compression, signal) : compression);
		// A copy owns a plain ArrayBuffer, which fetch accepts as a body under every lib.
		return new Uint8Array(compressed);
	} catch {
		return null;
	}
}

async function encodeSSERequest(
	url: string,
	headers: Headers,
	bodyJson: string,
	signal?: AbortSignal,
): Promise<Pick<RequestInit, "headers" | "body">> {
	// Only the canonical Codex endpoint is known to accept compressed requests.
	const compressed =
		url === `${DEFAULT_CODEX_BASE_URL}/codex/responses` ? await compressRequestBodyZstd(bodyJson, signal) : null;
	if (!compressed) return { headers, body: bodyJson };

	const compressedHeaders = new Headers(headers);
	compressedHeaders.set("content-encoding", "zstd");
	return { headers: compressedHeaders, body: compressed };
}

// ============================================================================
// Main Stream Function
// ============================================================================

export const stream: StreamFunction<"openai-codex-responses", OpenAICodexResponsesOptions> = (
	model: Model<"openai-codex-responses">,
	context: TranscriptContext,
	options?: OpenAICodexResponsesOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const persistent = options?.persistent && !options.cacheWarm && supportsPersistentMode(model);
		const configurationUpdateEffort = persistent ? "disabled" : getConfigurationUpdateEffort(model, options);
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-codex-responses" as Api,
			provider: model.provider,
			model: model.id,
			...(configurationUpdateEffort === undefined ? {} : { providerThinkingLevel: configurationUpdateEffort }),
			...(persistent ? { persistent: true } : {}),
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
		};

		try {
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new Error(`No API key for provider: ${model.provider}`);
			}

			const { accountId, memberId } = extractCodexAccount(apiKey);
			options = prepareResponsesOptions(options, context, false);
			const normalizedContext = resolveOpenAIResponsesContext(
				model,
				context,
				model.compat?.supportsMidConvoSystemMessages,
			);
			const grammarToolInputProperties = createGrammarToolInputProperties(
				getDeclaredTools(normalizedContext.messages),
				model.compat?.supportsOpenAIGrammarTools ?? false,
			);
			const cacheSessionId = options?.cacheRetention === "none" ? undefined : options?.sessionId;
			const codexSessionId = clampOpenAIPromptCacheKey(cacheSessionId);
			const {
				body: original,
				interleavedToolOutputs,
				finalizePayload,
				filterKnownRejectedReasoning,
			} = buildRequestBody(
				model,
				normalizedContext,
				options,
				codexSessionId,
				grammarToolInputProperties,
				configurationUpdateEffort,
			);
			let body = await finalizePayload(original, options?.onPayload);
			// Codex Standard omits service_tier; strip explicit "default" from hooks or routing
			// providers (such as chatgpt-rotate) at the final Codex wire boundary without mutating frozen payloads.
			if (body.service_tier === "default") {
				const { service_tier: _defaultTier, ...standardBody } = body;
				body = standardBody;
			}
			const websocketRequestId = codexSessionId || uuidv7();
			// Codex expects an originator on every request; it is not attribution.
			const identityHeaders = { originator: "pi", ...getIdentityHeaders(model, options?.identity) };
			const sseHeaders = buildSSEHeaders(
				identityHeaders,
				model.headers,
				options?.headers,
				accountId,
				apiKey,
				codexSessionId,
			);
			const payloadHeaders = options?.getPayloadHeaders?.();
			const websocketHeaders = buildWebSocketHeaders(
				identityHeaders,
				model.headers,
				mergeHeaders(options?.headers, payloadHeaders),
				accountId,
				apiKey,
				websocketRequestId,
			);
			let bodyJson = JSON.stringify(body);
			// The hook can mutate its object during the handshake. Parse the wire snapshot lazily,
			// once across reconnects, and base any fallback on what was actually sent.
			let wireBody: RequestBody | undefined;
			const getWireBody = () => {
				wireBody ??= JSON.parse(bodyJson) as RequestBody;
				return wireBody;
			};
			let audioRecoveryAttempts = 0;
			const tryRequestFallback = (error: CodexApiError): boolean => {
				if (error.retryDisabled || options?.signal?.aborted || output.content.length > 0) return false;
				if (error.code === SERVICE_TIER_NOT_ALLOWED_CODE) {
					const { service_tier: rejectedTier, ...standardBody } = getWireBody();
					if (!isNonStandardServiceTier(rejectedTier)) return false;
					appendAssistantMessageDiagnostic(
						output,
						createAssistantMessageDiagnostic("service_tier_fallback", error, { rejectedTier }),
					);
					body = standardBody;
				} else if (error.combinedAudioLimit && audioRecoveryAttempts < 2) {
					const rejectedBody = getWireBody();
					// A small overrun needs only one omission; if it persists, preserve just the newest clip.
					const input = omitOldResponsesInlineAudio(
						rejectedBody.input,
						audioRecoveryAttempts === 0 ? "all-but-oldest" : "newest",
					);
					if (!input) return false;
					// Trimming can restore a prefix whose reasoning was previously rejected.
					body = { ...rejectedBody, input: filterKnownRejectedReasoning(input) };
					audioRecoveryAttempts++;
				} else {
					return false;
				}
				bodyJson = JSON.stringify(body);
				wireBody = body;
				delete output.responseId;
				return true;
			};
			const httpTimeoutMs = normalizeTimeoutMs(options?.timeoutMs);
			const websocketConnectTimeoutMs = normalizeTimeoutMs(options?.websocketConnectTimeoutMs);
			const transport = options?.transport || "auto";
			let startEmitted = false;
			if (transport !== "sse") {
				const poolSessionId = isResponsesReplay(options) ? undefined : (options?.connectionKey ?? cacheSessionId);
				// A workspace ID is shared. Only keep a socket across token refreshes for a known member.
				const websocketIdentity = JSON.stringify([
					memberId ? [accountId, memberId] : await tokenFingerprint(apiKey),
					Object.entries(payloadHeaders ?? {}).sort(([a], [b]) => a.localeCompare(b)),
				]);
				let websocketStarted = false;
				let websocketUrl: string | undefined;
				let retriedWebSocketConnectionLimit = false;
				let retriedMissingWebSocketContinuation = false;
				while (true) {
					websocketStarted = false;
					try {
						websocketUrl ??= resolveCodexWebSocketUrl(model.baseUrl);
						await processWebSocketStream(
							websocketUrl,
							getWireBody,
							websocketHeaders,
							output,
							stream,
							model,
							() => {
								websocketStarted = true;
								if (!startEmitted) {
									startEmitted = true;
									stream.push({ type: "start", partial: output });
								}
							},
							httpTimeoutMs,
							websocketConnectTimeoutMs,
							poolSessionId,
							websocketIdentity,
							grammarToolInputProperties,
							tryRequestFallback,
							options,
						);

						if (options?.signal?.aborted) {
							throw new Error("Request was aborted");
						}
						assertSuccessfulOutput(output);
						recordSignedToolOutputs(output, interleavedToolOutputs);
						stream.push({
							type: "done",
							reason: output.stopReason,
							message: output,
						});
						stream.end();
						return;
					} catch (error) {
						if (options?.signal?.aborted || (error instanceof CodexApiError && error.retryDisabled)) {
							throw error;
						}
						if (error instanceof CodexRequestFallback) {
							continue;
						}
						const connectionLimitBeforeStart = !websocketStarted && isWebSocketConnectionLimitReachedError(error);
						const lostContinuation =
							(isPreviousResponseNotFoundError(error) && !getWireBody().previous_response_id) ||
							error instanceof ReusedWebSocketDisconnected;
						if (lostContinuation && !retriedMissingWebSocketContinuation) {
							retriedMissingWebSocketContinuation = true;
							continue;
						}
						if (connectionLimitBeforeStart && !retriedWebSocketConnectionLimit) {
							retriedWebSocketConnectionLimit = true;
							continue;
						}
						if (isCodexNonTransportError(error) && !connectionLimitBeforeStart) {
							throw error;
						}
						if (error instanceof WebSocketOpenDeferred) {
							if (poolSessionId) getOrCreateWebSocketDebugStats(poolSessionId).sseFallbacks++;
							break;
						}
						appendAssistantMessageDiagnostic(
							output,
							createAssistantMessageDiagnostic("provider_transport_failure", error, {
								configuredTransport: transport,
								...(websocketStarted ? {} : { fallbackTransport: "sse" }),
								eventsEmitted: websocketStarted,
								phase: websocketStarted ? "after_message_stream_start" : "before_message_stream_start",
								requestBytes: new TextEncoder().encode(bodyJson).byteLength,
							}),
						);
						if (poolSessionId) {
							const stats = getOrCreateWebSocketDebugStats(poolSessionId);
							stats.websocketFailures++;
							stats.lastWebSocketError = formatThrownValue(error);
							stats.websocketFallbackActive = !websocketStarted;
							if (!websocketStarted) stats.sseFallbacks++;
						}
						if (websocketStarted) {
							throw error;
						}
						if (websocketUrl) {
							codexWebSocketPool.deferOpen(
								poolSessionId,
								websocketUrl,
								websocketIdentity,
								websocketConnectTimeoutMs,
							);
						}
						break;
					}
				}
			}

			const sseUrl = resolveCodexUrl(model.baseUrl);
			let sseRequest = await encodeSSERequest(sseUrl, sseHeaders, bodyJson, options?.signal);

			const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
			// A rejected request fallback does not consume the retry budget for transient errors.
			for (let attempt = 0; attempt <= maxRetries; ) {
				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}

				const deadline = httpTimeoutMs !== undefined && httpTimeoutMs > 0 ? new AbortController() : undefined;
				const timer = deadline && setTimeout(() => deadline.abort(), httpTimeoutMs);
				const signal =
					deadline && options?.signal
						? AbortSignal.any([options.signal, deadline.signal])
						: (deadline?.signal ?? options?.signal);
				let response: Response;
				try {
					response = await (options?.fetch ?? globalThis.fetch)(sseUrl, {
						method: "POST",
						...sseRequest,
						signal,
					});
					// A fetch adapter can resolve with headers even as the caller or deadline aborts.
					if (signal?.aborted) {
						void response.body?.cancel().catch(() => {});
						signal.throwIfAborted();
					}
				} catch (error) {
					if (
						options?.signal?.aborted ||
						(!deadline?.signal.aborted && error instanceof Error && error.name === "AbortError")
					) {
						throw new Error("Request was aborted");
					}
					if (attempt >= maxRetries) {
						if (deadline?.signal.aborted)
							throw new Error(`Codex SSE response headers timed out after ${httpTimeoutMs}ms`);
						throw error;
					}
					await sleep(BASE_DELAY_MS * 2 ** attempt++, stream, options?.signal);
					continue;
				} finally {
					// Only the caller can cancel after headers, including while consuming HTTP error bodies.
					clearTimeout(timer);
				}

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
				if (!response.ok) {
					const failure = parseErrorResponse(response, await response.text());
					if (tryRequestFallback(failure.error)) {
						sseRequest = await encodeSSERequest(sseUrl, sseHeaders, bodyJson, options?.signal);
						continue;
					}
					if (failure.kind === "permanent" || failure.error.combinedAudioLimit || attempt >= maxRetries) {
						throw failure.error;
					}
					const delay = getRetryAfterDelayMs(response.headers);
					await sleep(
						delay === undefined ? BASE_DELAY_MS * 2 ** attempt : validateRetryDelayMs(delay, options),
						stream,
						options?.signal,
					);
					attempt++;
					continue;
				}
				if (!response.body) {
					throw new Error("No response body");
				}
				if (!startEmitted) {
					startEmitted = true;
					stream.push({ type: "start", partial: output });
				}
				try {
					await processStream(
						response,
						output,
						stream,
						model,
						body.service_tier,
						grammarToolInputProperties,
						body.input,
						tryRequestFallback,
						options,
					);
				} catch (error) {
					if (!(error instanceof CodexRequestFallback) || options?.signal?.aborted) throw error;
					sseRequest = await encodeSSERequest(sseUrl, sseHeaders, bodyJson, options?.signal);
					continue;
				}

				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}

				assertSuccessfulOutput(output);
				recordSignedToolOutputs(output, interleavedToolOutputs);
				stream.push({ type: "done", reason: output.stopReason, message: output });
				stream.end();
				return;
			}
			throw new Error("Failed after retries");
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			if (output.stopReason === "error" && error instanceof CodexApiError) {
				recordResponsesFailure(output, error.code, error.retryDisabled);
			}
			output.errorMessage = formatProviderError(normalizeProviderError(error));
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

export const streamSimple: StreamFunction<"openai-codex-responses", SimpleStreamOptions> = (
	model: Model<"openai-codex-responses">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const apiKey = options?.apiKey;
	if (!apiKey) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}

	const base = {
		...buildBaseOptions(model, context, options, apiKey, (candidate) =>
			responsesBudgetTranscript(model, candidate, model.compat),
		),
		toolChoice: options?.toolChoice,
	} satisfies OpenAICodexResponsesOptions;
	const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
	// Off is sent as effort none, so with configuration_update items switching to it keeps the cache.
	const reasoningEffort = clampedReasoning !== "off" ? clampedReasoning : model.reasoning ? "none" : undefined;

	return stream(model, context, {
		...base,
		reasoningEffort,
		...(options?.reasoningSummary !== undefined ? { reasoningSummary: options.reasoningSummary } : {}),
		...(options?.serviceTier !== undefined
			? { serviceTier: options.serviceTier as OpenAICodexResponsesOptions["serviceTier"] }
			: {}),
	} satisfies OpenAICodexResponsesOptions);
};

// ============================================================================
// Request Building
// ============================================================================

/** Effort to send in configuration_update items, or undefined to send it as reasoning.effort. */
function getConfigurationUpdateEffort(
	model: Model<"openai-codex-responses">,
	options: OpenAICodexResponsesOptions | undefined,
): string | undefined {
	if (!model.compat?.supportsMidConvoEffort || options?.reasoningEffort === undefined) return undefined;
	return resolveReasoningEffort(model, options.reasoningEffort) ?? undefined;
}

/** Provider-native effort for a requested level; null when the model takes no reasoning field for it. */
function resolveReasoningEffort(
	model: Model<"openai-codex-responses">,
	reasoningEffort: NonNullable<OpenAICodexResponsesOptions["reasoningEffort"]>,
): string | null {
	if (reasoningEffort === "none") {
		return model.thinkingLevelMap?.off === undefined ? "none" : model.thinkingLevelMap.off;
	}
	return model.thinkingLevelMap?.[reasoningEffort] ?? reasoningEffort;
}

function buildRequestBody(
	model: Model<"openai-codex-responses">,
	context: TranscriptContext,
	options: OpenAICodexResponsesOptions | undefined,
	cacheSessionId: string | undefined,
	grammarToolInputProperties: ReadonlyMap<string, string>,
	configurationUpdateEffort: string | undefined,
) {
	const supportsStrictMode = model.compat?.supportsStrictMode ?? true;
	const supportsOpenAIGrammarTools = model.compat?.supportsOpenAIGrammarTools ?? false;
	const toolSupport = getMidConvoToolSupport(model);
	// Keep the system prompt in a leading developer item, not top-level instructions: GPT-6.2+
	// appends instructions after input, preventing cache reuse across turns (#12273).
	// On the Codex backend, medium + a high update can reason less than request-level high (#12361).
	// Pin the initial effort instead. The public OpenAI Responses API was not implicated.
	const summary = getOpenAIProviderSummary(model, context.messages);
	const {
		input,
		interleavedToolOutputs,
		requestTools,
		requestEffortBaseline,
		finalizePayload,
		filterKnownRejectedReasoning,
	} = prepareResponsesPrompt(model, context, OPENAI_RESPONSES_TOOL_CALL_PROVIDERS, {
		grammarToolInputProperties,
		supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
		toolSupport,
		toolOptions: { strict: null, supportsStrictMode, supportsOpenAIGrammarTools },
		configurationUpdateEffort: model.compat?.supportsMidConvoEffort ? configurationUpdateEffort : undefined,
		effortBaseline: "initial",
		summaryBlock: summary?.block,
		summaryScope: summary?.scope,
		compactionTrigger: options?.providerSummary !== undefined,
	});

	const body: RequestBody = {
		model: model.id,
		store: false,
		stream: true,
		input,
		text: { verbosity: options?.textVerbosity || "low" },
		include: ["reasoning.encrypted_content"],
		prompt_cache_key: cacheSessionId,
		tool_choice: options?.toolChoice ?? "auto",
		parallel_tool_calls: true,
	};

	// OpenAI rejects `compaction_trigger` when `max_output_tokens` is specified below 20,000.
	if (
		options?.maxTokens &&
		(model.compat?.supportsMaxOutputTokens ?? true) &&
		options?.providerSummary === undefined
	) {
		body.max_output_tokens = Math.max(options.maxTokens, MIN_OUTPUT_TOKENS);
	}

	if (options?.serviceTier !== undefined && options.serviceTier !== "default") {
		body.service_tier = options.serviceTier;
	}

	if (requestTools.length > 0) body.tools = requestTools;

	const effort =
		requestEffortBaseline ??
		configurationUpdateEffort ??
		(options?.reasoningEffort !== undefined ? resolveReasoningEffort(model, options.reasoningEffort) : undefined);
	if (effort !== undefined) {
		if (effort !== null) {
			const summary = options?.reasoningSummary === undefined ? "auto" : options.reasoningSummary;
			body.reasoning = {
				effort,
				...(summary !== null ? { summary } : {}),
			};
		}
	} else if (model.reasoning && model.thinkingLevelMap?.off !== null) {
		body.reasoning = { effort: model.thinkingLevelMap?.off ?? "none" };
	}

	// Last so model and request sampling parameters override named request fields.
	const samplingThinkingLevel =
		options?.reasoningEffort === undefined || options.reasoningEffort === "none" ? "off" : options.reasoningEffort;
	const samplingParams = resolveSamplingParams(model, samplingThinkingLevel, options?.samplingParams);
	if (samplingParams) {
		Object.assign(body, samplingParams);
		// The ChatGPT Codex backend rejects temperature even with effort none (#11063).
		delete body.temperature;
	}

	return { body, interleavedToolOutputs, finalizePayload, filterKnownRejectedReasoning };
}

function resolveCodexServiceTier(
	responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
): ResponseCreateParamsStreaming["service_tier"] | undefined {
	if (
		responseServiceTier === "default" &&
		(requestServiceTier === "flex" || requestServiceTier === "priority" || requestServiceTier === "fast")
	) {
		return requestServiceTier;
	}
	// Ultrafast must be confirmed by the terminal response.
	return responseServiceTier ?? (requestServiceTier === "ultrafast" ? undefined : requestServiceTier);
}

function resolveCodexUrl(baseUrl?: string): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : DEFAULT_CODEX_BASE_URL;
	const normalized = raw.replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

function resolveCodexWebSocketUrl(baseUrl?: string): string {
	const url = new URL(resolveCodexUrl(baseUrl));
	if (url.protocol === "https:") url.protocol = "wss:";
	if (url.protocol === "http:") url.protocol = "ws:";
	return url.toString();
}

// ============================================================================
// Response Processing
// ============================================================================

async function processStream(
	response: Response,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<"openai-codex-responses">,
	requestServiceTier: RequestBody["service_tier"],
	grammarToolInputProperties: ReadonlyMap<string, string>,
	requestInput: RequestBody["input"],
	tryRequestFallback: (error: CodexApiError) => boolean,
	options?: OpenAICodexResponsesOptions,
): Promise<void> {
	await processResponsesStream(
		mapCodexEvents(
			parseSSE(response, stream, options?.signal),
			stream,
			output,
			model,
			tryRequestFallback,
			options?.onProviderStreamEvent,
		),
		output,
		stream,
		model,
		{
			serviceTier: requestServiceTier,
			grammarToolInputProperties,
			getReasoningPrefixHashes: () => computeReasoningPrefixHashes(requestInput),
			resolveServiceTier: resolveCodexServiceTier,
			applyServiceTierPricing: (usage, serviceTier) => applyServiceTierPricing(usage, serviceTier, model),
			failedResponseError: codexFailedResponseError,
		},
	);
}

class CodexApiError extends Error {
	readonly code?: string;
	readonly payload?: unknown;
	readonly combinedAudioLimit: boolean;
	readonly retryDisabled: boolean;

	constructor(
		message: string,
		options?: {
			code?: string;
			providerMessage?: unknown;
			payload?: unknown;
			cause?: unknown;
			retryDisabled?: boolean;
		},
	) {
		super(message);
		this.name = "CodexApiError";
		this.code = options?.code;
		this.payload = options?.payload;
		this.cause = options?.cause;
		this.retryDisabled = options?.retryDisabled ?? false;
		const providerMessage = options?.providerMessage;
		this.combinedAudioLimit =
			this.code === COMBINED_AUDIO_LIMIT_CODE &&
			typeof providerMessage === "string" &&
			providerMessage.trim() === COMBINED_AUDIO_LIMIT_MESSAGE;
	}
}

class CodexRequestFallback extends Error {
	constructor(cause: CodexApiError) {
		super(cause.message, { cause });
		this.name = "CodexRequestFallback";
	}
}

class CodexProtocolError extends Error {
	readonly payload?: unknown;

	constructor(message: string, options?: { payload?: unknown; cause?: unknown }) {
		super(message);
		this.name = "CodexProtocolError";
		this.payload = options?.payload;
		this.cause = options?.cause;
	}
}

class ProviderStreamEventCallbackError extends Error {
	constructor(cause: unknown) {
		super(formatThrownValue(cause));
		this.name = "ProviderStreamEventCallbackError";
		this.cause = cause;
	}
}

function isCodexNonTransportError(error: unknown): boolean {
	return (
		error instanceof CodexApiError ||
		error instanceof CodexProtocolError ||
		error instanceof ProviderStreamEventCallbackError
	);
}

function isWebSocketConnectionLimitReachedError(error: unknown): boolean {
	return error instanceof CodexApiError && error.code === WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE;
}

function isPreviousResponseNotFoundError(error: unknown): boolean {
	return error instanceof CodexApiError && error.code === PREVIOUS_RESPONSE_NOT_FOUND_CODE;
}

/** The typed error for a failed response; transport recovery reads its code. */
function codexFailedResponseError(event: ResponseFailedEvent): CodexApiError {
	const error = event.response?.error;
	const message = error?.message || "Codex response failed";
	const code = nonBlankString(error?.code);
	return new CodexApiError(code ? `${code}: ${message}` : message, {
		code: getProviderErrorCode(error),
		providerMessage: code ? error?.message : undefined,
		payload: event,
		retryDisabled: providerRetryDisabled(event) || providerRetryDisabled(event.response),
	});
}

function extractCodexEventError(event: Record<string, unknown>): { code?: string; type?: string; message?: string } {
	const nested = isPlainRecord(event.error) ? event.error : undefined;
	return {
		code: nonBlankString(event.code) ?? nonBlankString(nested?.code),
		type: nonBlankString(nested?.type),
		message:
			typeof event.message === "string"
				? event.message
				: typeof nested?.message === "string"
					? nested.message
					: undefined,
	};
}

async function* mapCodexEvents(
	events: AsyncIterable<Record<string, unknown>>,
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	model: Model<"openai-codex-responses">,
	tryRequestFallback: (error: CodexApiError) => boolean,
	onProviderStreamEvent: StreamOptions["onProviderStreamEvent"] | undefined,
): AsyncGenerator<ResponseStreamEvent> {
	for await (const event of events) {
		const type = typeof event.type === "string" ? event.type : undefined;
		const isIncomplete = type === "response.incomplete";
		const completed = type === "response.done" || type === "response.completed" || isIncomplete;
		stream.recordProviderEvent(
			completed ? "completed" : type === "error" || type === "response.failed" ? "error" : undefined,
		);
		try {
			await onProviderStreamEvent?.(event, model);
		} catch (error) {
			// Keep callback failures out of Codex's WebSocket retry and SSE fallback path.
			throw new ProviderStreamEventCallbackError(error);
		}
		if (!type) continue;

		if (type === "error") {
			const { code, type: errorType, message } = extractCodexEventError(event);
			const error = new CodexApiError(`Codex error: ${message || code || "Unknown error"}`, {
				code: code ?? errorType,
				providerMessage: code ? message : undefined,
				payload: event,
				retryDisabled: providerRetryDisabled(event),
			});
			if (tryRequestFallback(error)) throw new CodexRequestFallback(error);
			throw error;
		}

		if (type === "response.failed") {
			const failed = event as unknown as ResponseFailedEvent;
			const error = codexFailedResponseError(failed);
			if ((!error.combinedAudioLimit || !failed.response?.output?.length) && tryRequestFallback(error)) {
				// Do not record rejected-attempt metadata when the request will be retried.
				throw new CodexRequestFallback(error);
			}
		}

		if (completed) {
			const response = (event as { response?: { status?: unknown; end_turn?: unknown } }).response;
			if (typeof response?.end_turn === "boolean") {
				output.endTurn = response.end_turn;
			}
			const normalizedResponse = response ? { ...response, status: nonBlankString(response.status) } : response;
			yield {
				...event,
				type: isIncomplete ? "response.incomplete" : "response.completed",
				response: normalizedResponse,
			} as ResponseStreamEvent;
			return;
		}

		yield event as unknown as ResponseStreamEvent;
	}
	stream.recordStreamEnd("eof");
}

function nonBlankString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

// ============================================================================
// SSE Parsing
// ============================================================================

async function* parseSSE(
	response: Response,
	stream: AssistantMessageEventStream,
	signal?: AbortSignal,
): AsyncGenerator<Record<string, unknown>> {
	if (!response.body) return;

	const reader = response.body.getReader();
	const sse = new SseDecoder();
	let cancelPromise: Promise<void> | undefined;
	const cancelReader = () => {
		cancelPromise ??= reader.cancel().catch(() => {});
		return cancelPromise;
	};
	const onAbort = () => {
		void cancelReader();
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			const { done, value } = await reader.read();
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			const events = done ? sse.end() : sse.push(value);

			for (const event of events) {
				const data = event.data.trim();
				if (data && data !== "[DONE]") {
					let parsed: unknown;
					try {
						parsed = JSON.parse(data);
					} catch (cause) {
						if (done) {
							// Incomplete trailing frame at EOF; discard per the WHATWG SSE spec so the caller
							// reports the existing retryable missing-terminal-event error, while valid complete
							// unterminated terminal frames (#9047) still parse above.
							continue;
						}
						throw new CodexProtocolError(`Invalid Codex SSE JSON: ${formatThrownValue(cause)}`, {
							cause,
							payload: data,
						});
					}
					if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
						throw new CodexProtocolError("Invalid Codex SSE event: expected a JSON object", {
							payload: data,
						});
					}
					yield parsed as Record<string, unknown>;
				}
			}

			if (done) break;
		}
	} catch (error) {
		stream.recordStreamEnd("interrupted");
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		try {
			await cancelReader();
		} catch {}
		try {
			reader.releaseLock();
		} catch {}
	}
}

// ============================================================================
// WebSocket Parsing
// ============================================================================

const OPENAI_BETA_RESPONSES_WEBSOCKETS = "responses_websockets=2026-02-06";

export interface OpenAICodexWebSocketDebugStats {
	requests: number;
	connectionsCreated: number;
	connectionsReused: number;
	cachedContextRequests: number;
	storeTrueRequests: number;
	fullContextRequests: number;
	deltaRequests: number;
	lastInputItems: number;
	lastDeltaInputItems?: number;
	lastPreviousResponseId?: string;
	websocketFailures: number;
	sseFallbacks: number;
	websocketFallbackActive?: boolean;
	lastWebSocketError?: string;
}

const codexWebSocketPool = new ResponsesWebSocketPool({ cleanupCloseReason: "debug_close" });
const websocketDebugStats = new Map<string, OpenAICodexWebSocketDebugStats>();
registerSessionResourceCleanup(resetOpenAICodexWebSocketDebugStats);

function getOrCreateWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats {
	let stats = websocketDebugStats.get(sessionId);
	if (!stats) {
		stats = {
			requests: 0,
			connectionsCreated: 0,
			connectionsReused: 0,
			cachedContextRequests: 0,
			storeTrueRequests: 0,
			fullContextRequests: 0,
			deltaRequests: 0,
			lastInputItems: 0,
			websocketFailures: 0,
			sseFallbacks: 0,
		};
		websocketDebugStats.set(sessionId, stats);
	}
	return stats;
}

export function getOpenAICodexWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats | undefined {
	const stats = websocketDebugStats.get(sessionId);
	return stats ? { ...stats } : undefined;
}

export function resetOpenAICodexWebSocketDebugStats(sessionId?: string): void {
	if (sessionId !== undefined) {
		websocketDebugStats.delete(sessionId);
		return;
	}
	websocketDebugStats.clear();
}

export function closeOpenAICodexWebSocketSessions(sessionId?: string): void {
	codexWebSocketPool.closeConnections(sessionId, "debug_close");
}

async function* startWebSocketOutputOnFirstEvent(
	events: AsyncIterable<ResponseStreamEvent>,
	onStart: () => void,
): AsyncGenerator<ResponseStreamEvent> {
	let started = false;
	for await (const event of events) {
		if (!started) {
			started = true;
			onStart();
		}
		yield event;
	}
}

async function processWebSocketStream(
	url: string,
	getWebSocketBody: () => RequestBody,
	headers: Headers,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<"openai-codex-responses">,
	onStart: () => void,
	idleTimeoutMs: number | undefined,
	websocketConnectTimeoutMs: number | undefined,
	cacheSessionId: string | undefined,
	websocketIdentity: string,
	grammarToolInputProperties: ReadonlyMap<string, string>,
	tryRequestFallback: (error: CodexApiError) => boolean,
	options?: OpenAICodexResponsesOptions,
): Promise<void> {
	const wsHeaders = headersToRecord(headers);
	const { ws, entry, reused, release } = await codexWebSocketPool.acquire({
		stream,
		url,
		headers: wsHeaders,
		sessionId: cacheSessionId,
		identity: websocketIdentity,
		signal: options?.signal,
		connectTimeoutMs: websocketConnectTimeoutMs,
		maxRetries: options?.maxRetries,
		env: options?.env,
	});
	let keepConnection = true;
	try {
		if (options?.signal?.aborted) throw new Error("Request was aborted");
		const fullBody = getWebSocketBody();
		// A caller-supplied parent has history outside Pi's input and cannot seed an exact-prefix delta.
		const useCachedContext = options?.transport !== "websocket" && !fullBody.previous_response_id;
		// ChatGPT Codex Responses rejects `store: true` ("Store must be set to false").
		// WebSocket continuation still works via connection-scoped previous_response_id state.
		const { body: requestBody, snapshot } = buildWebSocketContinuationBody(entry, fullBody, useCachedContext);
		if (entry) entry.continuation = undefined;
		const stats = cacheSessionId ? getOrCreateWebSocketDebugStats(cacheSessionId) : undefined;
		if (stats) {
			stats.websocketFallbackActive = false;
			stats.requests++;
			if (reused) stats.connectionsReused++;
			else stats.connectionsCreated++;
			if (useCachedContext) stats.cachedContextRequests++;
			if (requestBody.store === true) stats.storeTrueRequests++;
			stats.lastInputItems = requestBody.input?.length ?? 0;
			if (requestBody.previous_response_id) {
				stats.deltaRequests++;
				stats.lastDeltaInputItems = requestBody.input?.length ?? 0;
				stats.lastPreviousResponseId = requestBody.previous_response_id;
			} else {
				stats.fullContextRequests++;
				stats.lastDeltaInputItems = undefined;
				stats.lastPreviousResponseId = undefined;
			}
		}
		const codexTurnEvents = async function* (): AsyncGenerator<Record<string, unknown>> {
			try {
				yield* streamResponsesWebSocketTurn(ws, requestBody as unknown as Record<string, unknown>, {
					signal: options?.signal,
					idleTimeoutMs,
					reconnect: reused && !fullBody.previous_response_id && options?.maxRetries !== 0,
				});
			} catch (error) {
				stream.recordStreamEnd("interrupted");
				if (error instanceof ResponsesWebSocketProtocolError) {
					throw new CodexProtocolError(
						`Invalid Codex WebSocket JSON: ${formatThrownValue(error.cause ?? error)}`,
						{ cause: error.cause, payload: error.payload },
					);
				}
				throw error;
			}
		};
		await processResponsesStream(
			startWebSocketOutputOnFirstEvent(
				mapCodexEvents(
					codexTurnEvents(),
					stream,
					output,
					model,
					tryRequestFallback,
					options?.onProviderStreamEvent,
				),
				onStart,
			),
			output,
			stream,
			model,
			{
				serviceTier: requestBody.service_tier,
				grammarToolInputProperties,
				getReasoningPrefixHashes: () => computeReasoningPrefixHashes(fullBody.input),
				resolveServiceTier: resolveCodexServiceTier,
				applyServiceTierPricing: (usage, serviceTier) => applyServiceTierPricing(usage, serviceTier, model),
				failedResponseError: codexFailedResponseError,
			},
		);
		if (options?.signal?.aborted) {
			keepConnection = false;
		} else if (useCachedContext && entry && output.responseId) {
			const responseItems = convertResponsesMessages(
				model,
				normalizeContext({ messages: [output] }),
				OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
				{ grammarToolInputProperties, toolSupport: "none" },
			);
			recordWebSocketContinuationState(entry, fullBody, output.responseId, responseItems, undefined, snapshot);
		}
	} catch (error) {
		if (entry) {
			entry.continuation = undefined;
		}
		keepConnection = false;
		throw error;
	} finally {
		release({ keep: keepConnection });
	}
}

// ============================================================================
// Error Handling
// ============================================================================

function parseErrorResponse(
	response: Response,
	raw: string,
): {
	kind: "permanent" | "transient";
	error: CodexApiError;
} {
	let detail: { code?: string; type?: string; message?: string; plan_type?: string; resets_at?: number } | undefined;
	let retryDisabled = providerRetryDisabled(response);
	try {
		const parsed: unknown = JSON.parse(raw);
		const envelope = isPlainRecord(parsed) ? parsed : undefined;
		retryDisabled ||= providerRetryDisabled(envelope);
		const error = envelope && isPlainRecord(envelope.error) ? envelope.error : undefined;
		if (error) {
			detail = {
				...(typeof error.code === "string" ? { code: error.code } : {}),
				...(typeof error.type === "string" ? { type: error.type } : {}),
				...(typeof error.message === "string" ? { message: error.message } : {}),
				...(typeof error.plan_type === "string" ? { plan_type: error.plan_type } : {}),
				...(typeof error.resets_at === "number" && Number.isFinite(error.resets_at)
					? { resets_at: error.resets_at }
					: {}),
			};
		}
	} catch {
		// A gateway may return plain text instead of the Codex error envelope.
	}
	const errorCode = nonBlankString(detail?.code);
	const code = getProviderErrorCode(detail);
	const subscriptionLimit = code === "usage_limit_reached" || code === "usage_not_included";
	const { status } = response;
	const transient =
		!subscriptionLimit &&
		!isProviderLimitError(raw) &&
		(status === 408 || status === 409 || status === 429 || status >= 500);
	let message = detail?.message || raw || response.statusText || "Request failed";
	if (subscriptionLimit) {
		const plan = detail?.plan_type ? ` (${detail.plan_type.toLowerCase()} plan)` : "";
		const mins = detail?.resets_at
			? Math.max(0, Math.round((detail.resets_at * 1000 - Date.now()) / 60000))
			: undefined;
		const when = mins !== undefined ? ` Try again in ~${mins} min.` : "";
		message = `You have hit your ChatGPT usage limit${plan}.${when}`;
	} else if (transient) {
		// Keep the HTTP status visible to the outer turn retry even for terse error bodies.
		message = `${status}: ${message}`;
	}
	return {
		kind: transient && !retryDisabled ? "transient" : "permanent",
		error: new CodexApiError(message, {
			code,
			providerMessage: errorCode ? detail?.message : undefined,
			retryDisabled,
		}),
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ============================================================================
// Auth & Headers
// ============================================================================

function extractCodexAccount(token: string): { accountId: string; memberId: string | undefined } {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) throw new Error("Invalid token");
		const payload = JSON.parse(atob(parts[1].replaceAll("-", "+").replaceAll("_", "/")));
		const auth = payload?.[JWT_CLAIM_PATH];
		const accountId = auth?.chatgpt_account_id;
		const memberId = auth?.chatgpt_account_user_id;
		if (typeof accountId !== "string" || !accountId) throw new Error("No account ID in token");
		return { accountId, memberId: typeof memberId === "string" ? memberId : undefined };
	} catch {
		throw new Error("Failed to extract accountId from token");
	}
}

async function tokenFingerprint(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

function buildBaseCodexHeaders(
	defaultHeaders: Record<string, string>,
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: ProviderHeaders | undefined,
	accountId: string,
	token: string,
): Headers {
	// Defaults first so model and caller headers can override them, matching the other providers.
	const headers = new Headers(defaultHeaders);
	for (const [key, value] of Object.entries(initHeaders || {})) {
		headers.set(key, value);
	}
	for (const [key, value] of Object.entries(additionalHeaders || {})) {
		if (value === null) {
			headers.delete(key);
		} else {
			headers.set(key, value);
		}
	}
	headers.set("Authorization", `Bearer ${token}`);
	headers.set("chatgpt-account-id", accountId);
	return headers;
}

function buildSSEHeaders(
	defaultHeaders: Record<string, string>,
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: ProviderHeaders | undefined,
	accountId: string,
	token: string,
	sessionId?: string,
): Headers {
	const headers = buildBaseCodexHeaders(defaultHeaders, initHeaders, additionalHeaders, accountId, token);
	headers.set("OpenAI-Beta", "responses=experimental");
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");

	if (sessionId) {
		headers.set("session-id", sessionId);
		headers.set("x-client-request-id", sessionId);
	}

	return headers;
}

function buildWebSocketHeaders(
	defaultHeaders: Record<string, string>,
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: ProviderHeaders | undefined,
	accountId: string,
	token: string,
	requestId: string,
): Headers {
	const headers = buildBaseCodexHeaders(defaultHeaders, initHeaders, additionalHeaders, accountId, token);
	headers.delete("accept");
	headers.delete("content-type");
	headers.delete("OpenAI-Beta");
	headers.delete("openai-beta");
	headers.set("OpenAI-Beta", OPENAI_BETA_RESPONSES_WEBSOCKETS);
	headers.set("x-client-request-id", requestId);
	headers.set("session-id", requestId);
	return headers;
}
