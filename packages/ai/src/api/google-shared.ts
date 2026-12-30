/**
 * Shared utilities for Google Generative AI and Google Vertex providers.
 */

import {
	BlockedReason,
	type Content,
	createFunctionResponsePartFromBase64,
	createFunctionResponsePartFromUri,
	createPartFromBase64,
	FinishReason,
	FunctionCallingConfigMode,
	type FunctionResponsePart,
	type GenerateContentConfig,
	type GenerateContentParameters,
	type GenerateContentResponse,
	type GenerateContentResponsePromptFeedback,
	type GoogleGenAI,
	ThinkingLevel as GoogleSdkThinkingLevel,
	MediaProcessing,
	type Part,
	PartMediaResolutionLevel,
	RequestCacheControlMode,
	ServiceTier,
	type ThinkingConfig,
	VideoMetadataContentLayer,
} from "@google/genai";
import { calculateCost, clampThinkingLevel } from "../models.ts";
import type {
	AssistantMessage,
	DocumentAttachment,
	FetchFunction,
	InputContent,
	Model,
	SimpleStreamOptions,
	StopReason,
	StreamOptions,
	TextContent,
	ThinkingBudgets,
	ThinkingContent,
	ThinkingLevel,
	Tool,
	ToolCall,
	TranscriptContext,
	Usage,
	VideoContent,
	VideoOptions,
} from "../types.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { documentOmission, documentPageRange } from "../utils/document.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { GEMINI_4_HELIUM_ID, GEMINI_HELIUM_ID, isGeminiHeliumModelId } from "../utils/gemini.ts";
import {
	googleVideoOptions,
	googleVideoUnsupportedReason,
	hasVideoMetadata,
	supportsVertexVideoToolResults,
} from "../utils/google-video.ts";
import { shortHash } from "../utils/hash.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { contentText, getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import {
	getCurrentTools,
	getInitialSystemMessage,
	resolveTranscript,
	withoutInitialSystemMessage,
} from "../utils/transcript.ts";
import { videoOmission } from "../utils/transform-messages.ts";
import { videoWireMimeType } from "../utils/video.ts";
import { requiresJsonSchemaStrictSampling, resolveStrictJsonSchema } from "./constrained-sampling.ts";
import { getGeminiVersion, isGemini4OrLaterModelId } from "./google-catalog.ts";
import {
	createGoogleFetch,
	createGoogleLineBreakGuard,
	formatGoogleStopError,
	hasDegenerateWhitespaceLoopTail,
	isCloudflareGoogleAiStudioUrl,
	retryGoogleRequest,
	sendsToGeminiApi,
} from "./google-client.ts";
import { getGeminiMajorVersion, isGemini3OrLaterById, usesThinkingLevelById } from "./google-model-id.ts";
import { clampThinkingBudgetToAnswerRoom, MIN_ANSWER_TOKENS } from "./simple-options.ts";
import { createStrictToolLimitSessionTracker, planStrictTools, type StrictToolPlan } from "./strict-tool-limits.ts";
import { canReplayGoogleThoughtSignature, transformMessages } from "./transform-messages.ts";

export { isCloudflareGoogleAiStudioUrl, retryGoogleRequest };

type GoogleApiType = "google-generative-ai" | "google-vertex";
type GoogleChatApi = GoogleApiType | "google-interactions";

/** Request options both Google adapters accept. */
export interface GoogleOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any";
	/** Gemini Developer API only. */
	serviceTier?: "flex" | "priority";
	thinking?: {
		enabled: boolean;
		budgetTokens?: number; // -1 for dynamic, 0 to disable
		level?: GoogleApiThinkingLevel;
		includeThoughts?: boolean;
	};
}

// Counter for generating unique tool call IDs
let toolCallCounter = 0;

const GOOGLE_STRICT_TOOL_ERROR_PATTERNS = [
	/too many states/i,
	/nesting depth/i,
	/constraint (?:is |has )?too (?:large|complex|many)/i,
	/grammar is too large/i,
	/(?:parameters_json_schema|parametersJsonSchema|function_declarations|functionDeclarations|VALIDATED)/i,
];

const GOOGLE_STRICT_TOOL_NON_SCHEMA_EXCLUSIONS = [
	/thought_signature/i,
	/input token count/i,
	/continuation token/i,
	/api key/i,
];

const googleStrictToolLimitSessions = createStrictToolLimitSessionTracker();

export function isGoogleStrictToolRejectionError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const status = "status" in error ? (error as { status?: unknown }).status : undefined;
	if (status !== 400) return false;
	const message = error.message;
	if (GOOGLE_STRICT_TOOL_NON_SCHEMA_EXCLUSIONS.some((pattern) => pattern.test(message))) {
		return false;
	}
	return GOOGLE_STRICT_TOOL_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export function appendGoogleStrictToolFallbackDiagnostic(output: AssistantMessage, error: unknown): void {
	appendAssistantMessageDiagnostic(output, {
		type: "google_strict_tools_fallback",
		timestamp: Date.now(),
		error: { message: error instanceof Error ? error.message : String(error) },
		details: { reason: "strict_tool_schema_rejected" },
	});
}

export function streamGoogle(
	api: GoogleApiType,
	model: Model<GoogleApiType>,
	context: TranscriptContext,
	options: GoogleOptions | undefined,
	hasExplicitMaxTokens: boolean,
	createClient: (fetch: FetchFunction) => GoogleGenAI,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const normalizedContext = resolveTranscript(context, supportsGoogleMidConvoSystemMessages(model));

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api,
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
		};
		let streamOpen = false;

		try {
			let lastFailedHeaders: Headers | undefined;
			let lastFinishMessage: string | undefined;
			const providerLabel = api === "google-vertex" ? "Google Vertex" : "Google";
			const googleFetch = createGoogleFetch(
				providerLabel,
				model,
				options,
				(headers) => {
					lastFailedHeaders = headers;
				},
				stream,
			);
			// createGoogleFetch already reports every HTTP response with its real headers to options.onResponse.
			const retryOptions = {
				maxRetries: options?.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs,
				signal: options?.signal,
			};
			const controller = new AbortController();
			const checkLineBreaks = createGoogleLineBreakGuard(controller);
			const client = createClient(googleFetch);
			let disablePreferredStrictTools = googleStrictToolLimitSessions.hasExceeded(options?.sessionId);
			let baseParams: GenerateContentParameters;
			let googleStream: AsyncGenerator<GenerateContentResponse>;
			for (;;) {
				const built = buildParams(model, normalizedContext, options, {
					disablePreferredStrictTools,
					hasExplicitMaxTokens,
				});
				baseParams = built.params;
				const nextParams = await options?.onPayload?.(baseParams, model);
				if (nextParams !== undefined) {
					baseParams = nextParams as GenerateContentParameters;
				}
				// The SDK releases its reader lock but doesn't cancel the HTTP body on early return.
				const signal = baseParams.config?.abortSignal;
				baseParams = {
					...baseParams,
					config: {
						...baseParams.config,
						abortSignal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
					},
				};
				try {
					googleStream = await retryGoogleRequest(
						() => {
							lastFailedHeaders = undefined;
							lastFinishMessage = undefined;
							return client.models.generateContentStream(baseParams);
						},
						model,
						retryOptions,
						() => lastFailedHeaders,
						stream,
					);
					break;
				} catch (error) {
					// Only downgrade a rejected request before the stream starts.
					if (
						options?.signal?.aborted ||
						disablePreferredStrictTools ||
						!built.hasPreferredStrictTools ||
						!isGoogleStrictToolRejectionError(error)
					) {
						throw error;
					}
					disablePreferredStrictTools = true;
					googleStrictToolLimitSessions.markExceeded(options?.sessionId);
					appendGoogleStrictToolFallbackDiagnostic(output, error);
				}
			}

			stream.push({ type: "start", partial: output });
			let currentBlock: TextContent | ThinkingContent | null = null;
			let promptBlockFeedback: GenerateContentResponsePromptFeedback | undefined;
			let receivedChunkCount = 0;
			const blocks = output.content;
			const blockIndex = () => blocks.length - 1;
			const endCurrentBlock = () => {
				if (!currentBlock) return;
				if (currentBlock.type === "text") {
					stream.push({
						type: "text_end",
						contentIndex: blockIndex(),
						content: currentBlock.text,
						partial: output,
					});
				} else {
					stream.push({
						type: "thinking_end",
						contentIndex: blockIndex(),
						content: currentBlock.thinking,
						partial: output,
					});
				}
				currentBlock = null;
			};

			// Pi owns the continuation hop loop rather than delegating to @google/genai's
			// automaticContinuation so every hop runs through retryGoogleRequest (honoring
			// Retry-After, x-should-retry, maxRetryDelayMs, and non-retryable billing/limit
			// errors) and prices each hop individually (accurate per-hop cost.tiers and
			// serviceTier while keeping Hop 1's uncached/cached prompt split for context sizing
			// and isContextOverflow).
			let usage: Usage | undefined;
			const seenContinuationTokens = new Set<string>();

			for (;;) {
				promptBlockFeedback = undefined;
				receivedChunkCount = 0;
				let hopFinishReason: FinishReason | undefined;
				let hopContinuationToken: string | undefined;
				let providerTerminal: "completed" | "error" | undefined;
				// Streaming usage updates replace this hop's totals, never the previous hops'.
				const prior = usage;

				streamOpen = true;
				for await (const chunk of googleStream) {
					const blockReason = chunk.promptFeedback?.blockReason;
					if (blockReason && blockReason !== BlockedReason.BLOCKED_REASON_UNSPECIFIED) {
						promptBlockFeedback ??= chunk.promptFeedback;
					}
					const candidate = chunk.candidates?.[0];
					const finishReason = candidate?.finishReason;
					const mappedReason = finishReason ? mapStopReason(finishReason) : undefined;
					if (promptBlockFeedback !== undefined) providerTerminal = "error";
					else if (mappedReason !== undefined) providerTerminal = mappedReason === "error" ? "error" : "completed";
					stream.recordProviderEvent(providerTerminal);
					await options?.onProviderStreamEvent?.(chunk, model);
					receivedChunkCount++;
					// @google/genai documents GenerateContentResponse.responseId as an output-only field
					// used to identify each response. Keep the first non-empty one from the stream.
					output.responseId ||= chunk.responseId;
					if (finishReason !== undefined) output.rawStopReason = finishReason;
					if (candidate?.continuationToken) {
						hopContinuationToken = candidate.continuationToken;
					}
					const finishMessage = candidate?.finishMessage?.trim();
					if (finishMessage) {
						lastFinishMessage = finishMessage;
					}
					if (candidate?.content?.parts) {
						for (const part of candidate.content.parts) {
							const currentSignature =
								currentBlock?.type === "thinking"
									? currentBlock.thinkingSignature
									: currentBlock?.type === "text"
										? currentBlock.textSignature
										: undefined;
							if (part.text !== undefined) {
								checkLineBreaks(part.text, finishReason);
								const isThinking = isThinkingPart(part);
								const hasDistinctSignature =
									Boolean(currentSignature) &&
									Boolean(part.thoughtSignature) &&
									part.thoughtSignature !== currentSignature;
								if (
									!currentBlock ||
									(isThinking && currentBlock.type !== "thinking") ||
									(!isThinking && currentBlock.type !== "text") ||
									hasDistinctSignature
								) {
									endCurrentBlock();
									if (isThinking) {
										currentBlock = { type: "thinking", thinking: "", thinkingSignature: undefined };
										output.content.push(currentBlock);
										stream.push({ type: "thinking_start", contentIndex: blockIndex(), partial: output });
									} else {
										currentBlock = { type: "text", text: "" };
										output.content.push(currentBlock);
										stream.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
									}
								}
								if (currentBlock.type === "thinking") {
									currentBlock.thinking += part.text;
									currentBlock.thinkingSignature = retainThoughtSignature(
										currentBlock.thinkingSignature,
										part.thoughtSignature,
									);
									stream.push({
										type: "thinking_delta",
										contentIndex: blockIndex(),
										delta: part.text,
										partial: output,
									});
								} else {
									currentBlock.text += part.text;
									currentBlock.textSignature = retainThoughtSignature(
										currentBlock.textSignature,
										part.thoughtSignature,
									);
									stream.push({
										type: "text_delta",
										contentIndex: blockIndex(),
										delta: part.text,
										partial: output,
									});
								}
							} else if (!part.functionCall && part.thoughtSignature) {
								const isThinking = isThinkingPart(part);
								const hasDistinctSignature =
									Boolean(currentSignature) && part.thoughtSignature !== currentSignature;
								if (
									!currentBlock ||
									(isThinking && currentBlock.type !== "thinking") ||
									(!isThinking && currentBlock.type !== "text") ||
									hasDistinctSignature
								) {
									endCurrentBlock();
									if (isThinking) {
										currentBlock = {
											type: "thinking",
											thinking: "",
											thinkingSignature: part.thoughtSignature,
										};
										output.content.push(currentBlock);
										stream.push({ type: "thinking_start", contentIndex: blockIndex(), partial: output });
									} else {
										currentBlock = { type: "text", text: "", textSignature: part.thoughtSignature };
										output.content.push(currentBlock);
										stream.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
									}
								} else if (currentBlock.type === "thinking") {
									currentBlock.thinkingSignature = retainThoughtSignature(
										currentBlock.thinkingSignature,
										part.thoughtSignature,
									);
								} else {
									currentBlock.textSignature = retainThoughtSignature(
										currentBlock.textSignature,
										part.thoughtSignature,
									);
								}
							}

							if (part.functionCall) {
								endCurrentBlock();

								// Generate unique ID if not provided or if it's a duplicate
								const providedId = part.functionCall.id;
								const needsNewId =
									!providedId || output.content.some((b) => b.type === "toolCall" && b.id === providedId);
								const toolCallId = needsNewId
									? `${part.functionCall.name}_${Date.now()}_${++toolCallCounter}`
									: providedId;

								const toolCall: ToolCall = {
									type: "toolCall",
									id: toolCallId,
									name: part.functionCall.name || "",
									arguments: (part.functionCall.args as ToolCall["arguments"]) ?? {},
									...(part.thoughtSignature && { thoughtSignature: part.thoughtSignature }),
								};

								output.content.push(toolCall);
								stream.push({ type: "toolcall_start", contentIndex: blockIndex(), partial: output });
								stream.push({
									type: "toolcall_delta",
									contentIndex: blockIndex(),
									delta: JSON.stringify(toolCall.arguments),
									partial: output,
								});
								stream.push({ type: "toolcall_end", contentIndex: blockIndex(), toolCall, partial: output });
							}
						}
					}

					if (mappedReason !== undefined) {
						hopFinishReason = finishReason;
						output.stopReason = mappedReason;
						if (output.content.some((b) => b.type === "toolCall") && output.stopReason === "stop") {
							output.stopReason = "toolUse";
						}
					}

					if (chunk.usageMetadata) {
						usage = buildHopUsage(api, model, chunk.usageMetadata, prior);
						output.usage = usage;
					}
				}

				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}
				if (providerTerminal === undefined) stream.recordStreamEnd("eof");
				streamOpen = false;

				if (
					options?.disableContinuation === true ||
					promptBlockFeedback !== undefined ||
					hopFinishReason === undefined ||
					hopFinishReason !== FinishReason.CONTINUATION ||
					hopContinuationToken === undefined ||
					seenContinuationTokens.has(hopContinuationToken)
				) {
					break;
				}

				output.stopReason = "pending";
				output.rawStopReason = undefined;
				lastFinishMessage = undefined;
				seenContinuationTokens.add(hopContinuationToken);
				const nextHopParams: GenerateContentParameters = {
					...baseParams,
					config: {
						...baseParams.config,
						automaticContinuation: false,
						continuationToken: hopContinuationToken,
					},
				};
				googleStream = await retryGoogleRequest(
					() => {
						lastFailedHeaders = undefined;
						lastFinishMessage = undefined;
						return client.models.generateContentStream(nextHopParams);
					},
					model,
					retryOptions,
					() => lastFailedHeaders,
					stream,
				);
			}

			endCurrentBlock();

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (promptBlockFeedback !== undefined) {
				output.rawStopReason = promptBlockFeedback.blockReason;
				output.stopReason = "error";
				throw new Error(formatGooglePromptBlockError(providerLabel, promptBlockFeedback));
			}
			if (output.stopReason === "pending") {
				const chunkLabel = receivedChunkCount === 1 ? "chunk" : "chunks";
				throw new Error(
					`${providerLabel} stream ended without a finish reason after receiving ${receivedChunkCount} ${chunkLabel}`,
				);
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(formatGoogleStopError(output.rawStopReason, lastFinishMessage));
			}
			if (output.rawStopReason === FinishReason.MAX_TOKENS && hasDegenerateWhitespaceLoopTail(output)) {
				throw new Error(
					`Google stream ended with finish reason ${output.rawStopReason} after repeating a degenerate whitespace/control loop. Retry the request.`,
				);
			}

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			if (streamOpen) stream.recordStreamEnd("interrupted");
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatProviderError(normalizeProviderError(error));
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

// Published Flex/Priority cache-read multipliers, checked 2026-12-18:
// https://aistudio.google.com/docs/pricing
const GOOGLE_SERVICE_TIER_CACHE_MULTIPLIERS = new Map<string, { flex: number; priority: number }>([
	[GEMINI_HELIUM_ID, { flex: 0.5, priority: 1.8 }],
	[GEMINI_4_HELIUM_ID, { flex: 0.5, priority: 1.8 }],
	["gemini-4-neon", { flex: 0.5, priority: 1.8 }],
	["gemini-4-carbon", { flex: 0.5, priority: 1.8 }],
	["gemini-4-argon", { flex: 0.5, priority: 1.8 }],
	["gemini-4-hydrogen", { flex: 0.5, priority: 1.8 }],
	["gemini-3.8-flash", { flex: 0.5, priority: 1.8 }],
	["gemini-3.6-flash", { flex: 0.5, priority: 1.8 }],
	["gemini-3.5-flash-lite", { flex: 2 / 3, priority: 5 / 3 }],
	["gemini-3.1-flash-lite", { flex: 0.5, priority: 1.8 }],
	["gemini-3.1-pro-preview", { flex: 1, priority: 1.8 }],
	["gemini-3-flash-preview", { flex: 1, priority: 1.8 }],
	["gemini-2.5-pro", { flex: 1, priority: 1.8 }],
	["gemini-2.5-flash", { flex: 1, priority: 1.8 }],
	["gemini-2.5-flash-lite", { flex: 1, priority: 1.8 }],
]);

export function applyGoogleServiceTierPricing(model: Model<GoogleChatApi>, usage: Usage, serviceTier: unknown): void {
	const normalizedModelId = model.id.replace(/^.*\//, "").toLowerCase();
	const cacheMultipliers = GOOGLE_SERVICE_TIER_CACHE_MULTIPLIERS.get(normalizedModelId);
	if (!sendsToGeminiApi(model) || !cacheMultipliers) return;

	const multiplier = serviceTier === "flex" ? 0.5 : serviceTier === "priority" ? 1.8 : 1;
	if (multiplier === 1) return;

	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= serviceTier === "flex" ? cacheMultipliers.flex : cacheMultipliers.priority;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

/** Both Gemini APIs report prompt totals including cache. Cache details are a subset, not more input. */
export function googlePromptModalities(
	details: readonly { modality?: string; tokens?: number; tokenCount?: number }[] | undefined,
	promptTokens: number,
): Pick<Usage, "inputTokensByModality"> {
	if (!details?.length) return {};
	const counts: NonNullable<Usage["inputTokensByModality"]> = {};
	let total = 0;
	for (const detail of details) {
		const modality = detail.modality?.toLowerCase();
		const tokens = detail.tokens ?? detail.tokenCount;
		if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0) continue;
		switch (modality) {
			case "text":
			case "image":
			case "document":
			case "video":
			case "audio":
				counts[modality] = (counts[modality] ?? 0) + tokens;
				total += tokens;
		}
	}
	// A deferred Interactions response may report all re-prefills rather than its first prompt.
	return total > 0 && total <= promptTokens ? { inputTokensByModality: counts } : {};
}

function buildHopUsage(
	api: GoogleApiType,
	model: Model<GoogleApiType>,
	usageMetadata: NonNullable<GenerateContentResponse["usageMetadata"]>,
	prior: Usage | undefined,
): Usage {
	const promptTokens = usageMetadata.promptTokenCount || 0;
	const cacheRead = usageMetadata.cachedContentTokenCount || 0;
	const thoughts = usageMetadata.thoughtsTokenCount || 0;
	const toolTokens = usageMetadata.toolUsePromptTokenCount ?? 0;
	const output = (usageMetadata.candidatesTokenCount ?? 0) + thoughts;
	const usage: Usage = {
		input: Math.max(0, promptTokens - cacheRead),
		...googlePromptModalities(usageMetadata.promptTokensDetails, promptTokens),
		output,
		cacheRead,
		// GenerateContent reports cache reads, not how much of the remaining input was written.
		cacheWrite: 0,
		reasoning: thoughts,
		totalTokens: usageMetadata.totalTokenCount || promptTokens + toolTokens + output,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
	calculateCost(model, { ...usage, input: usage.input + toolTokens });
	if (api === "google-generative-ai") {
		applyGoogleServiceTierPricing(model, usage, usageMetadata.serviceTier);
	}
	if (!prior) return usage;
	// A continuation bills the repeated prompt but only new tool inputs and completions grow context.
	return {
		...prior,
		output: prior.output + output,
		reasoning: (prior.reasoning ?? 0) + thoughts,
		totalTokens: prior.totalTokens + toolTokens + output,
		cost: {
			input: prior.cost.input + usage.cost.input,
			output: prior.cost.output + usage.cost.output,
			cacheRead: prior.cost.cacheRead + usage.cost.cacheRead,
			cacheWrite: prior.cost.cacheWrite + usage.cost.cacheWrite,
			total: prior.cost.total + usage.cost.total,
			totalFromProvider: false,
		},
	};
}

/** Gemini 4 can opt out of writes per request without disabling reads or stored history. */
export function shouldDisableGoogleCacheWrites(
	model: Model<GoogleChatApi>,
	retention: StreamOptions["cacheRetention"],
): boolean {
	return retention === "none" && getGeminiMajorVersion(model.id) === 4 && sendsToGeminiApi(model);
}

function buildParams(
	model: Model<GoogleApiType>,
	context: TranscriptContext,
	options: GoogleOptions = {},
	request: { disablePreferredStrictTools: boolean; hasExplicitMaxTokens: boolean },
): { params: GenerateContentParameters; hasPreferredStrictTools: boolean } {
	const contents = convertMessages(model, context);
	const initialSystemMessage = getInitialSystemMessage(context.messages);
	const currentTools = getCurrentTools(context.messages);

	const supportsStrictMode = supportsGoogleStrictToolSampling(model);
	const strictPlan =
		currentTools.length > 0
			? planStrictTools(currentTools, {
					supportsStrictMode,
					disablePreferred: request.disablePreferredStrictTools,
					applyClaudeLimits: false,
					preserveOptionalProperties: true,
				})
			: undefined;
	const convertedTools =
		currentTools.length > 0 ? convertTools(currentTools, false, supportsStrictMode, strictPlan) : undefined;
	const functionCallingMode =
		currentTools.length > 0
			? resolveGoogleFunctionCallingMode(currentTools, options.toolChoice, supportsStrictMode, strictPlan)
			: undefined;
	const hasPreferredStrictTools = strictPlan?.hasPreferredStrictTools ?? false;
	const systemInstruction = initialSystemMessage ? getSystemMessageText(initialSystemMessage) : "";
	const config: GenerateContentConfig = {
		// Pi owns retry/continuation; do not silently resume inside the SDK.
		automaticContinuation: false,
		// Opt out of Gemini Developer API request logging; @google/genai rejects `store` on Vertex.
		...(sendsToGeminiApi(model) && { store: false }),
		...(options.serviceTier &&
			sendsToGeminiApi(model) && {
				serviceTier: options.serviceTier === "flex" ? ServiceTier.FLEX : ServiceTier.PRIORITY,
			}),
		...(shouldDisableGoogleCacheWrites(model, options.cacheRetention) && {
			cacheControl: { mode: RequestCacheControlMode.OFF },
		}),
		// Neon can skip its end-of-turn token, fabricating another turn or repeating control text.
		...(needsGoogleNeonStopSequence(model) && { stopSequences: [...GOOGLE_NEON_STOP_SEQUENCES] }),
		...(options.temperature !== undefined &&
			supportsGoogleTemperature(model) && { temperature: options.temperature }),
		...(options.maxTokens !== undefined && { maxOutputTokens: options.maxTokens }),
		...(systemInstruction && { systemInstruction: sanitizeSurrogates(systemInstruction) }),
		...(convertedTools !== undefined && { tools: convertedTools }),
		...(functionCallingMode !== undefined && {
			toolConfig: { functionCallingConfig: { mode: functionCallingMode } },
		}),
	};

	if (options.thinking?.enabled && model.reasoning) {
		const thinkingConfig: ThinkingConfig = { includeThoughts: options.thinking.includeThoughts ?? true };
		if (options.thinking.level !== undefined) {
			thinkingConfig.thinkingLevel = toGoogleSdkThinkingLevel(options.thinking.level);
		} else if (options.thinking.budgetTokens !== undefined) {
			thinkingConfig.thinkingBudget = clampGoogleThinkingBudget(
				model.id,
				options.thinking.budgetTokens,
				request.hasExplicitMaxTokens ? options.maxTokens : undefined,
			);
		}
		config.thinkingConfig = thinkingConfig;
	} else if (model.reasoning && options.thinking && !options.thinking.enabled) {
		config.thinkingConfig = getDisabledGoogleThinkingConfig(model);
	}

	if (options.signal) {
		if (options.signal.aborted) {
			throw new Error("Request aborted");
		}
		config.abortSignal = options.signal;
	}

	return { params: { model: model.id, contents, config }, hasPreferredStrictTools };
}

/**
 * Thinking level for Gemini models that use `thinkingLevel` instead of `thinkingBudget`.
 * Mirrors Google's ThinkingLevel enum values.
 */
export type GoogleApiThinkingLevel = "THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
export type ResolvedGoogleThinkingLevel = Exclude<ThinkingLevel, "max">;

const GOOGLE_SDK_THINKING_LEVEL_MAP: Record<GoogleApiThinkingLevel, GoogleSdkThinkingLevel> = {
	THINKING_LEVEL_UNSPECIFIED: GoogleSdkThinkingLevel.THINKING_LEVEL_UNSPECIFIED,
	MINIMAL: GoogleSdkThinkingLevel.MINIMAL,
	LOW: GoogleSdkThinkingLevel.LOW,
	MEDIUM: GoogleSdkThinkingLevel.MEDIUM,
	HIGH: GoogleSdkThinkingLevel.HIGH,
	XHIGH: GoogleSdkThinkingLevel.XHIGH,
};

/** Map simple reasoning options while leaving token budgets provider-specific. */
export function resolveGoogleSimpleThinking(
	model: Model<GoogleApiType>,
	reasoning: ThinkingLevel | undefined,
	getBudget: (level: ResolvedGoogleThinkingLevel) => number,
	thinkingDisplay?: SimpleStreamOptions["thinkingDisplay"],
): NonNullable<GoogleOptions["thinking"]> {
	if (!reasoning) return { enabled: false };

	const clampedReasoning = clampThinkingLevel(model, reasoning);
	if (clampedReasoning === "off") return { enabled: false };

	const resolvedLevel = resolveGoogleThinkingLevel(model, clampedReasoning);
	const includeThoughts = thinkingDisplay === "omitted" ? false : undefined;
	return usesGoogleThinkingLevel(model)
		? {
				enabled: true,
				level: toGoogleThinkingLevel(resolvedLevel),
				...(includeThoughts !== undefined ? { includeThoughts } : {}),
			}
		: {
				enabled: true,
				budgetTokens: getBudget(resolvedLevel),
				...(includeThoughts !== undefined ? { includeThoughts } : {}),
			};
}

/** Resolve a supported pi level or model-specific Google mapping to a standard Google level. */
export function resolveGoogleThinkingLevel<T extends GoogleChatApi>(
	model: Model<T>,
	level: ThinkingLevel,
): ResolvedGoogleThinkingLevel {
	const mapped = model.thinkingLevelMap?.[level];
	const resolvedLevel = typeof mapped === "string" ? mapped.toLowerCase() : level;
	switch (resolvedLevel) {
		case "minimal":
		case "low":
		case "medium":
		case "high":
		case "xhigh":
			return resolvedLevel;
		default:
			throw new Error(
				`Unsupported Google thinking level mapping for ${model.provider}/${model.id}: ${level} -> ${String(mapped)}`,
			);
	}
}

/**
 * Whether this model uses Gemini's discrete `thinkingLevel` control instead of
 * the token-based `thinkingBudget` control: `compat.thinkingConfig`, else the model ID.
 * Supported levels come from the model's `thinkingLevelMap`; this only selects the Google wire format.
 */
export function usesGoogleThinkingLevel<T extends GoogleApiType>(model: Model<T>): boolean {
	const format = model.compat?.thinkingConfig;
	return format !== undefined ? format === "level" : usesThinkingLevelById(model.id);
}

export function toGoogleThinkingLevel(level: ResolvedGoogleThinkingLevel): GoogleApiThinkingLevel {
	switch (level) {
		case "minimal":
			return "MINIMAL";
		case "low":
			return "LOW";
		case "medium":
			return "MEDIUM";
		case "high":
			return "HIGH";
		case "xhigh":
			return "XHIGH";
	}
}

const MIN_GEMINI_2_5_PRO_THINKING_BUDGET = 128;
const MIN_GEMINI_2_5_FLASH_LITE_THINKING_BUDGET = 512;

function clampGoogleThinkingBudget(modelId: string, budget: number, maxTokens: number | undefined): number {
	if (budget <= 0 || maxTokens === undefined) return budget;
	const version = getGeminiVersion(modelId);
	if (version?.major !== 2 || version.minor !== 5) return budget;

	const clamped =
		maxTokens > MIN_ANSWER_TOKENS
			? clampThinkingBudgetToAnswerRoom(budget, maxTokens)
			: Math.min(budget, Math.max(0, maxTokens - 1));
	if (modelId.includes("2.5-pro")) {
		// Pro cannot disable thinking, so preserve the configured budget if no valid budget fits.
		return maxTokens > MIN_GEMINI_2_5_PRO_THINKING_BUDGET
			? Math.max(MIN_GEMINI_2_5_PRO_THINKING_BUDGET, clamped)
			: budget;
	}
	return modelId.includes("2.5-flash-lite") && clamped < MIN_GEMINI_2_5_FLASH_LITE_THINKING_BUDGET ? 0 : clamped;
}

/** Token budget for Gemini models that use `thinkingBudget`: custom budgets first, then per-model defaults, else -1 (dynamic). */
export function getGoogleBudget<T extends GoogleApiType>(
	model: Model<T>,
	resolvedLevel: ResolvedGoogleThinkingLevel,
	customBudgets?: ThinkingBudgets,
): number {
	// Budgets stop at high, so xhigh uses the high budget.
	const level = resolvedLevel === "xhigh" ? "high" : resolvedLevel;
	const customBudget = customBudgets?.[level];
	if (customBudget !== undefined) return customBudget;

	if (model.id.includes("2.5-pro")) {
		const budgets: Record<keyof ThinkingBudgets, number> = {
			minimal: MIN_GEMINI_2_5_PRO_THINKING_BUDGET,
			low: 2048,
			medium: 8192,
			high: 32768,
		};
		return budgets[level];
	}

	if (model.id.includes("2.5-flash-lite")) {
		const budgets: Record<keyof ThinkingBudgets, number> = {
			minimal: MIN_GEMINI_2_5_FLASH_LITE_THINKING_BUDGET,
			low: 2048,
			medium: 8192,
			high: 24576,
		};
		return budgets[level];
	}

	if (model.id.includes("2.5-flash")) {
		const budgets: Record<keyof ThinkingBudgets, number> = {
			minimal: 128,
			low: 2048,
			medium: 8192,
			high: 24576,
		};
		return budgets[level];
	}

	return -1;
}

export function toGoogleSdkThinkingLevel(level: GoogleApiThinkingLevel): GoogleSdkThinkingLevel {
	return GOOGLE_SDK_THINKING_LEVEL_MAP[level];
}

export function getDisabledGoogleThinkingConfig<T extends GoogleApiType>(model: Model<T>): ThinkingConfig {
	if (!usesGoogleThinkingLevel(model)) return { thinkingBudget: 0 };

	const fallback = clampThinkingLevel(model, "off");
	if (fallback === "off") return { thinkingBudget: 0 };

	const resolvedLevel = resolveGoogleThinkingLevel(model, fallback);
	const apiLevel = toGoogleThinkingLevel(resolvedLevel);
	return { thinkingLevel: toGoogleSdkThinkingLevel(apiLevel) };
}

/**
 * Determines whether a streamed Gemini `Part` should be treated as "thinking".
 *
 * Protocol note (Gemini / Vertex AI thought signatures):
 * - `thought: true` is the definitive marker for thinking content (thought summaries).
 * - `thoughtSignature` is an encrypted representation of the model's internal thought process
 *   used to preserve reasoning context across multi-turn interactions.
 * - `thoughtSignature` can appear on ANY part type (text, functionCall, etc.) - it does NOT
 *   indicate the part itself is thinking content.
 * - For non-functionCall responses, the signature appears on the last part for context replay.
 * - When persisting/replaying model outputs, signature-bearing parts must be preserved as-is;
 *   do not merge/move signatures across parts.
 *
 * See: https://ai.google.dev/gemini-api/docs/thought-signatures
 */
export function isThinkingPart(part: Pick<Part, "thought" | "thoughtSignature">): boolean {
	return part.thought === true;
}

/**
 * Retain thought signatures during streaming.
 *
 * Some backends only send `thoughtSignature` on the first delta for a given part/block; later deltas may omit it.
 * This helper preserves the last non-empty signature for the current block.
 *
 * Note: this does NOT merge or move signatures across distinct response parts. It only prevents
 * a signature from being overwritten with `undefined` within the same streamed block.
 */
export function retainThoughtSignature(existing: string | undefined, incoming: string | undefined): string | undefined {
	return incoming || existing;
}

// Thought signatures must be base64 for Google APIs (TYPE_BYTES). The proto3 JSON mapping accepts
// both standard and URL-safe base64, and some Gemini-compatible hosts return URL-safe signatures.
const base64SignaturePattern = /^[A-Za-z0-9+/_-]+={0,2}$/;

export function isValidThoughtSignature(signature: string | undefined): signature is string {
	if (!signature) return false;
	if (signature.length % 4 !== 0) return false;
	return base64SignaturePattern.test(signature);
}

/**
 * Only keep signatures from the same provider/model and with valid base64.
 */
function resolveThoughtSignature(isSameProviderAndModel: boolean, signature: string | undefined): string | undefined {
	return isSameProviderAndModel && isValidThoughtSignature(signature) ? signature : undefined;
}

// Google's documented `thoughtSignature` value for function calls the API did not generate, such
// as a trace from another model. The Gemini API skips thought-signature validation for it.
// See: https://aistudio.google.com/docs/thought-signatures?generate-content=true#faqs
export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";

export function needsGoogleThoughtSignatureSkip(model: Model<GoogleChatApi>): boolean {
	const major = getGeminiMajorVersion(model.id);
	return sendsToGeminiApi(model) && (major === undefined || major >= 3) && !model.id.startsWith("deep-research-");
}

/**
 * Put the skip value on the first function call of a model message whose function calls carry no
 * thought signature.
 *
 * Gemini 3 and later reject a request (400) when the first function call of a step in the current
 * turn has no signature. A call made by another model has none to replay, so a session that
 * switches to Gemini in the middle of a turn would fail. Every such message gets the value, not
 * only those of the current turn, so a message serializes the same way in every request and the
 * cached prompt prefix stays valid after the turn ends.
 */
function markUnsignedFunctionCalls(parts: Part[]): void {
	const functionCalls = parts.filter((part) => part.functionCall !== undefined);
	if (functionCalls.length > 0 && functionCalls.every((part) => part.thoughtSignature === undefined)) {
		functionCalls[0].thoughtSignature = SKIP_THOUGHT_SIGNATURE_VALIDATOR;
	}
}

/**
 * Whether function calls and responses must carry the tool call ID: `compat.requiresToolCallId`, else the model ID.
 */
export function requiresToolCallId<T extends GoogleApiType>(model: Model<T>): boolean {
	return (
		model.compat?.requiresToolCallId ??
		(model.id.startsWith("claude-") || model.id.startsWith("gpt-oss-") || isGemini3OrLaterById(model.id))
	);
}

// Google's serving stop-sequence matcher maps C0/DEL controls other than \t, \n, \f, and \r to ASCII space (" ").
// Never include \u0000 or other non-whitespace C0/DEL controls in these stop sequences.
export const GOOGLE_NEON_STOP_SEQUENCES = [
	"\nuser\n",
	"\nユーザー\n",
	"\n \n \n \n ",
	"\n\n \n\n \n\n ",
	"\r\r",
] as const;

export function needsGoogleNeonStopSequence(model: Pick<Model<GoogleChatApi>, "id">): boolean {
	return /(?:^|[-/])gemini-4-neon(?:$|-)/.test(model.id.toLowerCase());
}

/**
 * Gemini 4 and Gemini 3.6+ deprecate custom sampling parameters (`temperature`, `top_p`, `top_k`).
 * `compat.supportsTemperature` overrides the model ID detection.
 */
export function supportsGoogleTemperature<T extends GoogleChatApi>(model: Model<T>): boolean {
	if (model.compat?.supportsTemperature !== undefined) {
		return model.compat.supportsTemperature;
	}
	const version = getGeminiVersion(model.id);
	if (!version) return true;
	return !(version.major >= 4 || (version.major === 3 && version.minor >= 6));
}

/**
 * Whether mid-conversation system updates are rendered inline inside `contents` instead of
 * folding them into `systemInstruction`. Gemini 4 relies on implicit prefix caching across
 * `systemInstruction`, `tools`, and `contents`, so mutating `systemInstruction` mid-session
 * invalidates the entire cached prefix.
 * `compat.supportsMidConvoSystemMessages` overrides the model ID detection.
 */
export function supportsGoogleMidConvoSystemMessages<T extends GoogleApiType>(model: Model<T>): boolean {
	if (model.compat?.supportsMidConvoSystemMessages !== undefined) {
		return model.compat.supportsMidConvoSystemMessages;
	}
	return isGemini4OrLaterModelId(model.id);
}

function supportsMultimodalFunctionResponse(model: Model<GoogleApiType>, video: boolean): boolean {
	const geminiMajorVersion = getGeminiMajorVersion(model.id);
	if (video && model.api === "google-vertex") {
		return supportsVertexVideoToolResults(model.id);
	}
	if (geminiMajorVersion !== undefined) {
		return geminiMajorVersion >= 3;
	}
	return true;
}

type GoogleFile = (DocumentAttachment | (VideoContent & { options: VideoOptions })) & {
	source?: { kind: "uri"; uri: string };
};

/** Only bytes and provider-readable URIs are meaningful on either Gemini wire API. */
export function projectGoogleInput(
	model: Model<GoogleChatApi>,
	block: InputContent,
	role: "user" | "toolResult",
): Exclude<InputContent, VideoContent | DocumentAttachment> | GoogleFile {
	if (block.type === "document") {
		if (!block.source) return block;
		if (block.source.kind === "uri") return { ...block, source: block.source };
		return documentOmission(role, "local file has not been prepared for Gemini");
	}
	if (block.type !== "video") return block;
	const reason = googleVideoUnsupportedReason(model, block);
	if (reason) return videoOmission(role, reason);
	const mimeType = videoWireMimeType(block.mimeType, model.api);
	const options = googleVideoOptions(model, block.options);
	if (block.source?.kind === "uri") return { type: "video", source: block.source, mimeType, options };
	if (block.data !== undefined) return { type: "video", data: block.data, mimeType, options };
	return videoOmission(role, "local file has not been prepared for Gemini");
}

const VIDEO_LAYERS = {
	frames: VideoMetadataContentLayer.FRAMES,
	audio: VideoMetadataContentLayer.AUDIO,
	transcript: VideoMetadataContentLayer.TRANSCRIPT,
};

function generateFilePart(modelId: string, file: GoogleFile): FunctionResponsePart {
	const part = file.source
		? createFunctionResponsePartFromUri(file.source.uri, file.mimeType)
		: createFunctionResponsePartFromBase64(file.data, file.mimeType);
	if (file.type === "document") {
		// Setting documentMetadata changes the default content layers, even without a range.
		const range = documentPageRange(file.options);
		if (range) part.documentMetadata = { startPage: range.startPage, endPage: range.endPage };
		return part;
	}
	const { resolution, processing, startSec, endSec, fps, layers } = file.options;
	if (resolution) {
		part.mediaResolution = {
			level:
				resolution === "high"
					? PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH
					: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW,
		};
	}
	if (hasVideoMetadata(file.options)) {
		part.videoMetadata = {
			...(startSec !== undefined && { startOffset: `${startSec}s` }),
			...(endSec !== undefined && { endOffset: `${endSec}s` }),
			...(fps !== undefined && { fps }),
			...(layers && { contentLayers: layers.map((layer) => VIDEO_LAYERS[layer]) }),
		};
	}
	// Helium defaults to AUTO, which conflicts with static slicing even when no mode was requested.
	// https://docs.cloud.google.com/gemini/platform/models/guides/gemini-helium
	if ((part.videoMetadata || processing === "static") && isGeminiHeliumModelId(modelId)) {
		part.mediaProcessing = MediaProcessing.STATIC;
	} else if (processing === "auto") {
		part.mediaProcessing = MediaProcessing.AUTO;
	} else if (processing === "agentic") {
		part.mediaProcessing = MediaProcessing.AGENTIC;
	}
	return part;
}

/**
 * Convert internal messages to Gemini Content[] format.
 */
export function convertMessages<T extends GoogleApiType>(model: Model<T>, context: TranscriptContext): Content[] {
	// Leading prompt goes in systemInstruction; when mid-convo system updates are enabled,
	// later system messages stay in place and render inline as <system_update> user parts.
	const resolved = resolveTranscript(context, supportsGoogleMidConvoSystemMessages(model));
	const conversation = withoutInitialSystemMessage(resolved.messages);
	const contents: Content[] = [];
	const normalizeToolCallId = (id: string): string => {
		if (!requiresToolCallId(model)) return id;
		const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, "_");
		if (sanitized.length <= 64) return sanitized;
		const hash = shortHash(id).slice(0, 8);
		return `${sanitized.slice(0, 64 - hash.length - 1)}_${hash}`;
	};

	const transformedMessages = transformMessages(conversation, model, normalizeToolCallId);

	const sendsSkipValue = needsGoogleThoughtSignatureSkip(model);

	let lastContentWasSystemUpdate = false;
	let functionResponses: Part[] | undefined;

	for (const msg of transformedMessages) {
		if (msg.role !== "toolResult") functionResponses = undefined;
		if (msg.role === "system") {
			const updateText = renderSystemMessageUpdate(msg);
			if (!updateText) continue;
			const updatePart: Part = {
				text: `<system_update>\n${sanitizeSurrogates(updateText)}\n</system_update>`,
			};
			const lastContent = contents[contents.length - 1];
			if (
				lastContent?.role === "user" &&
				lastContent.parts &&
				!lastContent.parts.some((part) => part.functionResponse)
			) {
				lastContent.parts.push(updatePart);
			} else {
				contents.push({
					role: "user",
					parts: [updatePart],
				});
			}
			lastContentWasSystemUpdate = true;
		} else if (msg.role === "user") {
			const parts: Part[] =
				typeof msg.content === "string"
					? [{ text: sanitizeSurrogates(msg.content) }]
					: msg.content.map((block) => {
							const item = projectGoogleInput(model, block, "user");
							if (item.type === "text") {
								return { text: sanitizeSurrogates(item.text) };
							}
							if (item.type === "video" || item.type === "document") return generateFilePart(model.id, item);
							return createPartFromBase64(item.data, item.mimeType);
						});
			if (parts.length === 0) continue;
			const lastContent = contents[contents.length - 1];
			if (
				lastContentWasSystemUpdate &&
				lastContent?.role === "user" &&
				lastContent.parts &&
				!lastContent.parts.some((part) => part.functionResponse)
			) {
				lastContent.parts.push(...parts);
			} else {
				contents.push({
					role: "user",
					parts,
				});
			}
			lastContentWasSystemUpdate = false;
		} else if (msg.role === "assistant") {
			const parts: Part[] = [];
			// Keep thinking blocks and signatures for the same model, or across Gemini 4 text/coding
			// models on the same provider/API (documented cross-model thought-signature replay).
			const canReplaySignature = canReplayGoogleThoughtSignature(msg, model);

			for (const block of msg.content) {
				if (block.type === "text") {
					const thoughtSignature = resolveThoughtSignature(canReplaySignature, block.textSignature);
					// Skip empty text blocks — unless they carry a thought signature. Gemini can attach
					// the signature to a part whose visible text is empty and requires it echoed back;
					// dropping it breaks the reasoning chain and the model intermittently ends mid-task
					// turns with a thought-only STOP (empty completion, no tool call).
					if ((!block.text || block.text.trim() === "") && !thoughtSignature) continue;
					parts.push({
						text: sanitizeSurrogates(block.text),
						...(thoughtSignature && { thoughtSignature }),
					});
				} else if (block.type === "thinking") {
					// Only keep as thinking block when signatures/reasoning are replayable on target model.
					// Otherwise convert to plain text (no tags to avoid model mimicking them)
					if (canReplaySignature) {
						const thoughtSignature = isValidThoughtSignature(block.thinkingSignature)
							? block.thinkingSignature
							: undefined;
						// Same rule as text blocks: an empty thinking block is dropped only when it
						// carries no signature (mirrors the anthropic converter's handling).
						if ((!block.thinking || block.thinking.trim() === "") && !thoughtSignature) continue;
						parts.push({
							thought: true,
							text: sanitizeSurrogates(block.thinking),
							...(thoughtSignature && { thoughtSignature }),
						});
					} else {
						// Cross-provider/model: the signature is unusable, empty blocks stay dropped.
						if (!block.thinking || block.thinking.trim() === "") continue;
						parts.push({
							text: sanitizeSurrogates(block.thinking),
						});
					}
				} else if (block.type === "toolCall") {
					const thoughtSignature = resolveThoughtSignature(canReplaySignature, block.thoughtSignature);
					const part: Part = {
						functionCall: {
							name: block.name,
							args: block.arguments ?? {},
							...(requiresToolCallId(model) ? { id: block.id } : {}),
						},
						...(thoughtSignature && { thoughtSignature }),
					};
					parts.push(part);
				}
			}

			if (parts.length === 0) continue;
			if (sendsSkipValue) markUnsignedFunctionCalls(parts);
			contents.push({
				role: "model",
				parts,
			});
			lastContentWasSystemUpdate = false;
		} else if (msg.role === "toolResult") {
			lastContentWasSystemUpdate = false;
			const projected = msg.content.map((block) => projectGoogleInput(model, block, "toolResult"));
			const textResult = contentText(projected);
			const media = projected.filter((c) => c.type !== "text");
			const firstType = media[0]?.type;
			const mediaLabel = media.some((block) => block.type !== firstType) ? "media" : firstType;
			const responseValue = textResult.trim()
				? sanitizeSurrogates(textResult)
				: mediaLabel
					? `(see attached ${mediaLabel})`
					: "";
			const mediaParts = media.map((block) =>
				block.type === "video" || block.type === "document"
					? generateFilePart(model.id, block)
					: createFunctionResponsePartFromBase64(block.data, block.mimeType),
			);
			const nestMedia = supportsMultimodalFunctionResponse(
				model,
				media.some((block) => block.type === "video"),
			);

			const includeId = requiresToolCallId(model);
			const functionResponsePart: Part = {
				functionResponse: {
					name: msg.toolName,
					response: msg.isError ? { error: responseValue } : { output: responseValue },
					...(mediaParts.length && nestMedia && { parts: mediaParts }),
					...(includeId ? { id: msg.toolCallId } : {}),
				},
			};

			// Keep all parallel responses in one turn, ahead of any separate media turns.
			// https://docs.cloud.google.com/gemini/platform/models/tools/function-calling
			if (!functionResponses) {
				functionResponses = [];
				contents.push({ role: "user", parts: functionResponses });
			}
			functionResponses.push(functionResponsePart);

			// Older models require a separate user turn for tool media.
			if (mediaParts.length && !nestMedia) {
				contents.push({
					role: "user",
					parts: [{ text: `Tool result ${mediaLabel}:` }, ...mediaParts],
				});
			}
		}
	}

	return contents;
}

const JSON_SCHEMA_META_DECLARATIONS = new Set([
	"$schema",
	"$id",
	"$anchor",
	"$dynamicAnchor",
	"$vocabulary",
	"$comment",
	"$defs",
	"definitions", // pre-draft-2019-09 equivalent of $defs
]);

/**
 * Strip meta-declarations from a schema obj
 */
function sanitizeForOpenApi(schema: unknown): unknown {
	if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
		return schema;
	}

	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (JSON_SCHEMA_META_DECLARATIONS.has(key)) continue;
		result[key] = sanitizeForOpenApi(value);
	}
	return result;
}

/** Schema keywords whose values map names to subschemas, so their keys are not schema keywords. */
const JSON_SCHEMA_NAME_MAPS = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"dependencies",
]);

/** Keywords containing a subschema or an array of subschemas, not literal data. */
const JSON_SCHEMA_SUBSCHEMAS = new Set([
	"additionalProperties",
	"unevaluatedProperties",
	"propertyNames",
	"items",
	"prefixItems",
	"additionalItems",
	"unevaluatedItems",
	"contains",
	"allOf",
	"anyOf",
	"oneOf",
	"not",
	"if",
	"then",
	"else",
	"contentSchema",
]);

/** Rewrite JSON Schema `const` to single-value `enum` (preserved public export). */
export function rewriteConstAsEnum(schema: unknown, isNameMap = false): unknown {
	return transformGoogleToolSchema(schema, isNameMap, "keep");
}

/**
 * Project Gemini's JSON Schema without changing host-side validation.
 * Gemini honors `enum` but ignores `const`. Counted array bounds on any declaration,
 * even a non-strict one, can make Gemini silently drop `VALIDATED` for the whole request.
 */
export function projectGoogleToolSchema(schema: unknown, isNameMap = false): unknown {
	return transformGoogleToolSchema(schema, isNameMap, "strip");
}

/** Project an admitted tool without relaxing bounds it requires Google to enforce. */
export function projectGoogleToolParameters(tool: Tool, strictSchema: Tool["parameters"] | undefined): unknown {
	const parameters = strictSchema ?? tool.parameters;
	return requiresJsonSchemaStrictSampling(tool)
		? transformGoogleToolSchema(parameters, false, { toolName: tool.name })
		: projectGoogleToolSchema(parameters);
}

function transformGoogleToolSchema(
	schema: unknown,
	isNameMap: boolean,
	arrayBounds: "keep" | "strip" | { toolName: string },
): unknown {
	if (Array.isArray(schema)) return schema.map((item) => transformGoogleToolSchema(item, false, arrayBounds));
	if (typeof schema !== "object" || schema === null) return schema;

	const entries: [string, unknown][] = [];
	for (const [key, value] of Object.entries(schema)) {
		if (isNameMap || JSON_SCHEMA_SUBSCHEMAS.has(key)) {
			entries.push([key, transformGoogleToolSchema(value, false, arrayBounds)]);
		} else if (JSON_SCHEMA_NAME_MAPS.has(key)) {
			entries.push([key, transformGoogleToolSchema(value, true, arrayBounds)]);
		} else if (
			arrayBounds !== "keep" &&
			(key === "maxItems" || (key === "minItems" && typeof value === "number" && value > 1))
		) {
			if (arrayBounds !== "strip") {
				throw new Error(
					`Tool "${arrayBounds.toolName}" requires JSON-schema constrained sampling, but Google cannot reliably enforce ${key} in tool schemas.`,
				);
			}
		} else {
			entries.push([key, value]);
		}
	}
	// fromEntries preserves names such as __proto__ as own properties.
	const result = Object.fromEntries(entries);
	if (!isNameMap && result.enum === undefined) {
		const value = result.const;
		if (typeof value === "string" || typeof value === "number") {
			delete result.const;
			result.enum = [value];
		}
	}
	return result;
}

/**
 * Convert tools to Gemini function declarations format.
 *
 * By default sends the projected JSON Schema in `parametersJsonSchema`.
 * Set `useParameters` to true to use the legacy OpenAPI 3.0 schema `parameters`
 * field instead. This is needed for Cloud Code Assist with Claude
 * models, where the API translates `parameters` into Anthropic's `input_schema`.
 */
export function convertTools(
	tools: Tool[],
	useParameters = false,
	supportsStrictMode = true,
	strictPlan?: StrictToolPlan,
): { functionDeclarations: Record<string, unknown>[] }[] | undefined {
	if (tools.length === 0) return undefined;
	return [
		{
			functionDeclarations: tools.map((tool) => {
				const strictSchema = strictPlan
					? strictPlan.admit(tool)
					: resolveStrictJsonSchema(tool, supportsStrictMode, undefined, { preserveOptionalProperties: true });
				return {
					name: tool.name,
					description: tool.description,
					...(useParameters
						? { parameters: sanitizeForOpenApi(strictSchema ?? tool.parameters) }
						: { parametersJsonSchema: projectGoogleToolParameters(tool, strictSchema) }),
				};
			}),
		},
	];
}

/**
 * Gemini 3+ enforces required function parameters in validated tool-calling modes:
 * `compat.supportsStrictMode`, else the model ID.
 */
export function supportsGoogleStrictToolSampling<T extends GoogleChatApi>(model: Model<T>): boolean {
	return model.compat?.supportsStrictMode ?? isGemini3OrLaterById(model.id);
}

/** Map tool choice string to Gemini FunctionCallingConfigMode. */
export function mapToolChoice(choice: string): FunctionCallingConfigMode {
	switch (choice) {
		case "auto":
			return FunctionCallingConfigMode.AUTO;
		case "none":
			return FunctionCallingConfigMode.NONE;
		case "any":
			return FunctionCallingConfigMode.ANY;
		default:
			return FunctionCallingConfigMode.AUTO;
	}
}

export function resolveGoogleFunctionCallingMode(
	tools: Tool[],
	toolChoice: string | undefined,
	supportsStrictMode: boolean,
	strictPlan?: StrictToolPlan,
): FunctionCallingConfigMode | undefined {
	const useStrictMode = tools.some(
		(tool) =>
			(strictPlan
				? strictPlan.admit(tool)
				: resolveStrictJsonSchema(tool, supportsStrictMode, undefined, { preserveOptionalProperties: true })) !==
			undefined,
	);
	if (toolChoice === "none" || toolChoice === "any") {
		return mapToolChoice(toolChoice);
	}
	if (useStrictMode) {
		return FunctionCallingConfigMode.VALIDATED;
	}
	return toolChoice ? mapToolChoice(toolChoice) : undefined;
}

/** Format prompt-block metadata returned instead of response candidates. */
export function formatGooglePromptBlockError(
	providerName: string,
	feedback: GenerateContentResponsePromptFeedback,
): string {
	const details = [`${providerName} prompt blocked: ${feedback.blockReason ?? "unknown reason"}`];
	if (feedback.blockReasonMessage) details.push(feedback.blockReasonMessage);
	if (feedback.safetyRatings?.length) {
		const ratings = feedback.safetyRatings.flatMap((rating) =>
			rating.category ? [`${rating.category}${rating.probability ? ` (${rating.probability})` : ""}`] : [],
		);
		if (ratings.length > 0) {
			details.push(`Safety rating${ratings.length === 1 ? "" : "s"}: ${ratings.join(", ")}`);
		}
	}
	return details.join(". ");
}

/**
 * Map Gemini FinishReason to our StopReason.
 */
export function mapStopReason(reason: FinishReason): StopReason {
	switch (reason) {
		case FinishReason.STOP:
			return "stop";
		case FinishReason.MAX_TOKENS:
		// Per-hop token limit reached when continuation is disabled or lacks a new token.
		case FinishReason.CONTINUATION:
			return "length";
		case FinishReason.BLOCKLIST:
		case FinishReason.PROHIBITED_CONTENT:
		case FinishReason.SPII:
		case FinishReason.SAFETY:
		case FinishReason.IMAGE_SAFETY:
		case FinishReason.IMAGE_PROHIBITED_CONTENT:
		case FinishReason.IMAGE_RECITATION:
		case FinishReason.IMAGE_OTHER:
		case FinishReason.RECITATION:
		case FinishReason.FINISH_REASON_UNSPECIFIED:
		case FinishReason.OTHER:
		case FinishReason.LANGUAGE:
		case FinishReason.MALFORMED_FUNCTION_CALL:
		case FinishReason.UNEXPECTED_TOOL_CALL:
		case FinishReason.TOO_MANY_TOOL_CALLS:
		case FinishReason.NO_IMAGE:
		case FinishReason.MISSING_THOUGHT_SIGNATURE:
		case FinishReason.MALFORMED_RESPONSE:
		case FinishReason.ESCALATION:
		case FinishReason.PUP_LIMITED_DISABLED:
		case FinishReason.MODEL_ARMOR:
			return "error";
		default: {
			const _exhaustive: never = reason;
			throw new Error(`Unhandled stop reason: ${_exhaustive}`);
		}
	}
}
