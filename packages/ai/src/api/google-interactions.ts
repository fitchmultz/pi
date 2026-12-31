import type { GoogleGenAIRequestOptions, Interactions } from "@google/genai";
import { calculateCost, clampThinkingLevel, hasApi } from "../models.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	Api,
	AssistantMessage,
	DeferredCancelOptions,
	DeferredFetchOptions,
	DeferredHandle,
	MediaContent,
	Model,
	ProviderRequestOptions,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	TranscriptContext,
	Usage,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { providerHeadersToRecord, removedProviderHeaderNames } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { isContextOverflow } from "../utils/overflow.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { DEFAULT_AGENT_RETRY_BASE_DELAY_MS } from "../utils/retry.ts";
import { SseDecoder } from "../utils/sse.ts";
import {
	createGoogleClient,
	createGoogleFetch,
	createGoogleLineBreakGuard,
	hasDegenerateWhitespaceLoopTail,
	resolveGoogleApiKey,
	retryGoogleRequest,
} from "./google-client.ts";
import { classifyGoogleInteractionsError } from "./google-interactions-errors.ts";
import {
	type GoogleInteractionsReplay,
	InteractionSteps,
	isModelStep,
	isSyntheticToolSearchCall,
	projectTranscript,
	replayMetadata,
	valuesEqual,
} from "./google-interactions-steps.ts";
import {
	type GoogleInteractionsHandoff,
	type GoogleInteractionsThreadAnchor,
	type PersistedThreadCandidate,
	resolveGoogleInteractionsThreadAnchor,
} from "./google-interactions-thread.ts";
import {
	appendGoogleStrictToolFallbackDiagnostic,
	applyGoogleServiceTierPricing,
	GOOGLE_NEON_STOP_SEQUENCES,
	googlePromptModalities,
	isGoogleStrictToolRejectionError,
	needsGoogleNeonStopSequence,
	resolveGoogleThinkingLevel,
	shouldDisableGoogleCacheWrites,
	supportsGoogleStrictToolSampling,
	supportsGoogleTemperature,
} from "./google-shared.ts";
import { buildStreamOptions, clampMaxTokensToContext } from "./simple-options.ts";
import { createStrictToolLimitSessionTracker } from "./strict-tool-limits.ts";

export type { GoogleInteractionsReplay } from "./google-interactions-steps.ts";

type InteractionModel = Model<"google-interactions">;
type Request = Interactions.InteractionCreateParams.CreateModelInteractionParams;
type Lifecycle = Interactions.InteractionCompletedEvent["interaction"] & {
	// Streaming interaction.completed payloads can include errors as on full Interactions.Interaction,
	// though @google/genai's partial InteractionSseEventInteraction type omits the field.
	errors?: Interactions.Interaction["errors"];
};
type SseEvent = Interactions.InteractionSSEEvent;

// Each foreground segment reaches 65,536 tokens before it can request continuation.
// https://aistudio.google.com/docs/long-decode bounds the whole decode at 1,048,576 tokens minus input.
const MAX_LONG_DECODE_TOKENS = 1_048_576;
const MAX_FOREGROUND_HOPS = MAX_LONG_DECODE_TOKENS / 65_536;
const MAX_CHECKPOINT_RETRIES = 3;

/** Google Interactions options. Use `store: false` to opt out of Google-side history. */
export interface GoogleInteractionsOptions extends StreamOptions {
	store?: boolean;
	background?: boolean;
	/** With background: true, stream the stored job here instead of returning a deferred handle. */
	stream?: boolean;
	toolChoice?: "auto" | "none" | "any";
	thinkingLevel?: "minimal" | "low" | "medium" | "high" | "xhigh";
	thinkingSummaries?: "auto" | "none";
	serviceTier?: "standard" | "flex" | "priority";
}

export const stream: StreamFunction<"google-interactions", GoogleInteractionsOptions> = (model, context, options) =>
	streamInteractions(model, context, options, false);

function streamInteractions(
	model: InteractionModel,
	context: TranscriptContext,
	options: GoogleInteractionsOptions | undefined,
	clampOutput: boolean,
): AssistantMessageEventStream {
	return runStream(model, options?.signal, async (events, output) => {
		const controller = new AbortController();
		const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
		if (model.provider === "google-ai-ultra") {
			const source = await openPlanStream(model, context, output, events, signal, options, clampOutput);
			events.push({ type: "start", partial: output });
			const { reason, steps } = await readInteraction(source, model, events, output, options, {
				controller,
				signal,
			});
			output.stopReason = reason;
			output.googleInteractionsReplay = replayMetadata(output, steps);
			return;
		}

		const request = createInteractionClient(model, options, events);
		const canTrack = options?.store !== false && !options?.disableContinuation && !options?.cacheWarm;
		const sessionId = canTrack ? (options?.connectionKey ?? options?.sessionId) : undefined;
		const ownerFor = sessionId !== undefined ? await request.threadOwner() : undefined;
		const owner = ownerFor?.(model.id);
		const key = owner === undefined ? undefined : JSON.stringify([sessionId, owner]);
		const entry = key === undefined ? undefined : threadState.get(key);
		const memory = entry?.kind === "anchor" ? entry : undefined;
		const previous =
			sessionId !== undefined
				? resolveGoogleInteractionsThreadAnchor(model, context.messages, memory)?.anchor
				: undefined;
		let handoff =
			previous?.handoff ??
			(previous && previous.model !== model.id ? { model: previous.model, id: previous.id } : undefined);
		let activeContext = context;
		let fullContextResolved = false;
		let stateRelaxed = false;
		const requestedMaxOutput = options?.maxTokens ?? model.maxTokens;
		const buildCanonicalState = (sourceContext: TranscriptContext, relaxed = false) => {
			const sourceHandoff = handoff;
			const strict = prepareTranscript(model, sourceContext, options, relaxed, sourceHandoff);
			const maxOutput = clampOutput
				? clampMaxTokensToContext(model, sourceContext, requestedMaxOutput, (candidate) => {
						if (candidate === sourceContext) {
							return strict.budgetMessages();
						}
						const hasHandoff =
							sourceHandoff !== undefined &&
							candidate.messages.some(
								(message) => message.role === "assistant" && message.responseId === sourceHandoff.id,
							);
						return prepareTranscript(
							model,
							candidate,
							options,
							relaxed,
							hasHandoff ? sourceHandoff : undefined,
						).budgetMessages();
					})
				: requestedMaxOutput;
			const steps = strict.steps;
			// Google Interactions rejects generation_config.stream_function_call_arguments on v1 endpoints.
			const streamToolArgs =
				(!options?.background || options.stream) &&
				strict.hasTools &&
				strict.choice !== "none" &&
				// Argument streaming turns Gemini's server-side video navigation into an unnamed client tool call.
				!steps.some(usesDynamicVideo) &&
				Boolean(model.baseUrl) &&
				/\/v1(?:beta|alpha)(?:\/|$)/i.test(model.baseUrl);
			const original: Request = {
				model: model.id,
				input: steps,
				system_instruction: strict.instruction,
				tools: strict.tools,
				generation_config: {
					max_output_tokens: maxOutput,
					...(supportsGoogleTemperature(model) ? { temperature: options?.temperature } : {}),
					thinking_level: options?.thinkingLevel,
					thinking_summaries: options?.thinkingSummaries,
					tool_choice: strict.choice,
					...(streamToolArgs ? { stream_function_call_arguments: true } : {}),
					...(needsGoogleNeonStopSequence(model) ? { stop_sequences: [...GOOGLE_NEON_STOP_SEQUENCES] } : {}),
				},
				service_tier: options?.serviceTier ?? "standard",
				...(shouldDisableGoogleCacheWrites(model, options?.cacheRetention) && { cache_control: { mode: "off" } }),
				store: options?.store,
				background: options?.background ?? false,
				// Leave stream unset for foreground hooks: adding background alone must still return a handle.
				stream: options?.stream ?? (options?.background ? false : undefined),
			};
			return { strict, steps, original };
		};

		let state = buildCanonicalState(activeContext);
		let prefix: CanonicalPrefix | undefined;
		const getPrefix = async () => {
			if (prefix?.wire === state.steps) return prefix;
			const canonical = options?.canonicalContext ?? activeContext;
			const projected =
				canonical === activeContext
					? state.steps
					: prepareTranscript(model, canonical, options, stateRelaxed, handoff).steps;
			const steps = projected.length === state.steps.length ? projected : state.steps;
			prefix = {
				wire: state.steps,
				steps,
				compact: await compactMedia(steps, steps === state.steps ? activeContext : canonical),
			};
			return prefix;
		};
		const ensureFullContext = async (relaxed = false): Promise<void> => {
			let rebuilt = false;
			if (!fullContextResolved && options?.prepareFullContext) {
				fullContextResolved = true;
				const fullContext = await options.prepareFullContext();
				if (fullContext !== activeContext) {
					activeContext = fullContext;
					rebuilt = true;
				}
			}
			const nextRelaxed = stateRelaxed || relaxed;
			if (rebuilt || nextRelaxed !== stateRelaxed) {
				stateRelaxed = nextRelaxed;
				state = buildCanonicalState(activeContext, stateRelaxed);
			}
		};

		let delta: Interactions.Step[] | undefined;
		let previousId: string | undefined;
		if (previous && ownerFor) {
			// Both model fields in the stored digest belong to the source. Only the hash
			// uses that identity; the wire request always uses the selected model's settings.
			const source = previous.model === model.id ? state.original : { ...state.original, model: previous.model };
			delta = await getDelta(
				previous,
				source,
				await getPrefix(),
				ownerFor(previous.model),
				memory?.prefixHash === previous.prefixHash ? "memory" : "persisted",
			);
			if (
				delta &&
				!(entry?.kind === "rejected" && entry.id === previous.id) &&
				(previous.filesExpireAt ?? Infinity) > Date.now()
			)
				previousId = previous.id;
		}
		if (!delta && handoff) {
			// Unverified native steps must not reach a payload hook or a full request.
			handoff = undefined;
			state = buildCanonicalState(activeContext);
		}

		if (!previousId) {
			await ensureFullContext(false);
		}

		interface WireRequest {
			payload: Request;
			chained: boolean;
			usesProjectedInput: boolean;
			preferred: boolean;
		}

		const buildWireRequest = async (useDelta: boolean): Promise<WireRequest> => {
			const hasPayloadHook = options?.onPayload !== undefined;
			const candidate: Request = {
				...state.original,
				...(useDelta
					? {
							input: hasPayloadHook ? structuredClone(delta!) : delta,
							previous_interaction_id: previousId,
						}
					: hasPayloadHook && state.original.input
						? { input: structuredClone(state.original.input) }
						: {}),
				...(hasPayloadHook && state.original.tools ? { tools: structuredClone(state.original.tools) } : {}),
				...(state.original.generation_config
					? {
							generation_config: {
								...state.original.generation_config,
								...(state.original.generation_config.stop_sequences
									? { stop_sequences: [...state.original.generation_config.stop_sequences] }
									: {}),
							},
						}
					: {}),
			};
			const replacement = await options?.onPayload?.(candidate, model);
			const payload = { ...((replacement ?? candidate) as Request) };
			if (options?.cacheWarm) {
				payload.store = false;
				payload.background = false;
				payload.generation_config = { ...payload.generation_config, max_output_tokens: 1 };
				if (payload.service_tier === "priority") payload.service_tier = "standard";
			}
			payload.store ??= options?.store ?? true;
			payload.background ??= false;
			if (payload.background && payload.store === false) {
				throw new Error(
					"Google Interactions background execution requires store: true; remove store: false or disable background execution.",
				);
			}
			if (options?.disableContinuation && payload.stream && !(options.background && options.stream)) {
				payload.background = false;
			}
			payload.stream = !payload.background || payload.stream === true;
			// Google rejects argument streaming with any non-function tool. Check the final tool list
			// after onPayload so hooks cannot accidentally send an incompatible request.
			if (
				payload.generation_config?.stream_function_call_arguments !== undefined &&
				(!payload.stream || options?.cacheWarm || payload.tools?.some((tool) => tool.type !== "function"))
			) {
				const { stream_function_call_arguments: _, ...restConfig } = payload.generation_config;
				payload.generation_config = restConfig;
			}
			if (useDelta) {
				const preservesChaining =
					payload.store &&
					payload.previous_interaction_id === previousId &&
					payload.model === state.original.model &&
					payload.system_instruction === state.original.system_instruction &&
					valuesEqual(payload.tools, state.original.tools) &&
					(!hasPayloadHook || preservesProjectedInput(payload.input, delta!, isNonArrayObject));
				if (!preservesChaining) {
					return { payload, chained: false, usesProjectedInput: false, preferred: false };
				}
				return {
					payload,
					chained: true,
					usesProjectedInput: true,
					preferred:
						!options?.cacheWarm &&
						state.strict.hasPreferred &&
						valuesEqual(payload.tools, state.original.tools) &&
						payload.generation_config?.tool_choice === "validated",
				};
			}

			// Pi owns history and hop selection, even when a payload hook changes request settings.
			delete payload.previous_interaction_id;
			delete payload.continuation_token;
			// If an extension rewrote the input beyond appending admitted media to a function_result,
			// we cannot prove it is the projected conversation; issue the payload without using or
			// replacing a stored prefix (and avoid locking in an anchor when media was omitted).
			const usesProjectedInput = hasPayloadHook
				? preservesProjectedInput(payload.input, state.steps, isAdmittedFunctionResultMedia)
				: payload.input === state.steps;
			return {
				payload,
				chained: false,
				usesProjectedInput,
				preferred:
					!options?.cacheWarm &&
					state.strict.hasPreferred &&
					usesProjectedInput &&
					valuesEqual(payload.tools, state.original.tools) &&
					payload.generation_config?.tool_choice === "validated",
			};
		};

		let wire = await buildWireRequest(Boolean(previousId && delta));
		if (previousId && delta && !wire.chained) {
			previousId = undefined;
			delta = undefined;
			await ensureFullContext(false);
			wire = await buildWireRequest(false);
		}

		let reading = false;
		let repairedFile = false;
		async function open<T>(send: (params: Request) => Promise<T>): Promise<T> {
			for (;;) {
				reading = false;
				try {
					return await send(wire.payload);
				} catch (error) {
					options?.signal?.throwIfAborted();
					// HTTP fallback applies only to the initial POST, never a GET or a hook after acceptance.
					if (reading && !(error instanceof RejectedPreviousInteraction)) throw error;
					const deniedFile = request.deniedFile(error);
					if (deniedFile) {
						if (
							!wire.usesProjectedInput ||
							!options?.googleFiles?.invalidate(`files/${deniedFile}`, wire.chained) ||
							repairedFile
						)
							throw error;
						repairedFile = true;
						// A full request can itself contain a rejected cached URI. Refit it from the originals.
						fullContextResolved = false;
					}
					if (deniedFile || (previousId && isRejectedPreviousId(error))) {
						if (previousId && key !== undefined && sessionId !== undefined) {
							setThreadEntry(key, { kind: "rejected", sessionId, id: previousId });
						}
						previousId = undefined;
						delta = undefined;
						output.rawStopReason = undefined;
						output.responseId = undefined;
						await ensureFullContext(false);
						wire = await buildWireRequest(false);
						continue;
					}
					if (!wire.preferred || !isGoogleStrictToolRejectionError(error)) throw error;
					strictToolSessions.markExceeded(options?.sessionId);
					appendGoogleStrictToolFallbackDiagnostic(output, error);
					// Relaxed declarations can change both the entire input and the top-level tools.
					previousId = undefined;
					delta = undefined;
					await ensureFullContext(true);
					wire = await buildWireRequest(false);
				}
			}
		}

		if (!wire.payload.stream) {
			const interaction = await open((params) =>
				request.send((client, opts) => client.interactions.create({ ...params, stream: false }, opts)),
			);
			events.push({ type: "start", partial: output });
			output.responseId = interaction.id;
			output.responseModel = interaction.model;
			output.rawStopReason = interaction.status;
			if (!isBackgroundPending(interaction.status) && stopReason(interaction.status) === "error") {
				if (interaction.usage) {
					output.usage = buildUsage(model, interaction.usage, interaction.service_tier ?? request.serviceTier());
				}
				throwFailedInteraction(
					output,
					interaction,
					interaction.status,
					`Google Interactions: ${interaction.status}`,
				);
			}
			output.stopReason = "deferred";
			output.deferred = { id: interaction.id, provider: model.provider, api: model.api, modelId: model.id };
			return;
		}

		// SDK continuation opens later hops from inside its SSE iterator, outside
		// Pi's shared rate-limit retry policy. Open each hop through request.send.
		let started = false;
		const readHop = async (params: Request, baseUsage?: Usage, onModelStepStart?: () => void) => {
			const source = await request.send(
				(client, opts) =>
					client.interactions.create(
						{
							...params,
							stream: true,
							automatic_continuation: params.background ? undefined : false,
						},
						opts,
					),
				signal,
			);
			reading = true;
			// HTTP auth failures must be the first event for command credential refresh.
			if (!started) {
				started = true;
				events.push({ type: "start", partial: output });
			}
			return readInteraction(source, model, events, output, options, {
				controller,
				signal,
				responseTier: request.serviceTier(),
				hopBaseUsage: baseUsage,
				onModelStepStart,
				stored:
					// Reading the same background job neither chains to a previous turn nor starts a new hop.
					params.store && (params.background || !options?.disableContinuation)
						? { kind: params.background ? "background" : "foreground", request, input: params.input }
						: undefined,
			});
		};
		let hopResult = await open(readHop);
		const finalPayload = wire.payload;
		const payloadMaxOutput = finalPayload.generation_config?.max_output_tokens;
		const hookChangedMaxOutput = payloadMaxOutput !== state.original.generation_config?.max_output_tokens;
		let currentMaxOutput =
			typeof payloadMaxOutput === "number" && Number.isFinite(payloadMaxOutput) && payloadMaxOutput > 0
				? payloadMaxOutput
				: undefined;
		const explicitMaxOutput = hookChangedMaxOutput ? currentMaxOutput : options?.maxTokens;
		let intendedMaxOutput = explicitMaxOutput ?? model.maxTokens;
		const nativeSteps: GoogleInteractionsReplay["steps"] = [];
		const seenTokens = new Set<string>();
		let hopBaseUsage: Usage | undefined;
		let initialInputTokens: number | undefined;
		let extendedDefaultCap = false;
		let checkpointRetries = 0;

		const finishTurn = async (
			finalStatus: string | undefined,
			finalReason: "toolUse" | "stop" | "length" | "error",
			finalId: string | undefined,
		) => {
			output.stopReason = finalReason;
			output.responseId = finalId;
			if (
				finalStatus === "incomplete" &&
				currentMaxOutput !== undefined &&
				currentMaxOutput < intendedMaxOutput &&
				!output.errorMessage
			) {
				output.errorMessage = `Response was truncated because available context limited output to ${currentMaxOutput.toLocaleString("en-US")} tokens.`;
			}
			const replay = replayMetadata(output, nativeSteps);
			if (!replay) return;
			const canPersistAnchor =
				finalPayload.store &&
				!options?.disableContinuation &&
				!options?.cacheWarm &&
				wire.usesProjectedInput &&
				key !== undefined &&
				sessionId !== undefined &&
				owner !== undefined;
			if (canPersistAnchor && finalId && (finalStatus === "completed" || finalStatus === "requires_action")) {
				const { compact, steps } = await getPrefix();
				const history = (compact ?? steps).concat(nativeSteps);
				const prefixHash = await hashPrefix(wire.chained ? state.original : finalPayload, history, owner);
				const thread: GoogleInteractionsThreadAnchor = {
					prefixCount: history.length,
					prefixHash,
					...(handoff && { handoff }),
				};
				if (wire.chained && previous?.filesExpireAt !== undefined) thread.filesExpireAt = previous.filesExpireAt;
				if (options?.googleFiles) {
					// usesProjectedInput guarantees step input, including any admitted function-result media.
					const uris = new Set<string>();
					for (const step of finalPayload.input as Interactions.Step[]) {
						for (const block of inputBlocks(step) ?? []) {
							if ((block.type === "video" || block.type === "document") && block.uri) uris.add(block.uri);
						}
					}
					if (uris.size) options.googleFiles.onStored(thread, uris);
				}
				setThreadEntry(key, { kind: "anchor", sessionId, id: finalId, model: model.id, ...thread });
				replay.thread = thread;
			}
			output.googleInteractionsReplay = replay;
		};

		for (let hop = 1; ; ) {
			const { status, reason, id, token, usage, steps: hopSteps } = hopResult;
			nativeSteps.push(...hopSteps);
			if (initialInputTokens === undefined) {
				const reportedInput = usage?.initial_input_tokens ?? usage?.total_input_tokens;
				if (reportedInput !== undefined && Number.isFinite(reportedInput) && reportedInput >= 0) {
					initialInputTokens = reportedInput;
				}
			}
			if (
				!token ||
				seenTokens.has(token) ||
				(finalPayload.store && !id) ||
				(hopResult.kind === "terminal" && hop >= MAX_FOREGROUND_HOPS) ||
				(hopResult.kind === "checkpoint" && checkpointRetries >= MAX_CHECKPOINT_RETRIES) ||
				options?.disableContinuation ||
				options?.cacheWarm
			) {
				if (hopResult.kind === "checkpoint") throw hopResult.error;
				await finishTurn(status, reason, id);
				return;
			}
			let nextMaxOutput: number | undefined;
			let isIncompleteRecovery = false;
			if (status === "incomplete" && !hasEmittedReply(output.content)) {
				const recovery = planIncompleteRecovery({
					model,
					initialInputTokens,
					currentMaxOutput,
					explicitMaxOutput,
					extendedDefaultCap,
					outputTokens: output.usage.output,
					reasoningTokens: output.usage.reasoning ?? 0,
				});
				if (recovery) {
					nextMaxOutput = recovery.nextMaxOutput;
					intendedMaxOutput = recovery.intendedMaxOutput;
					if (recovery.usesDefaultExtension) extendedDefaultCap = true;
					isIncompleteRecovery = true;
				}
			}
			if (hopResult.kind === "terminal") {
				if (status !== "requires_continuation" && !isIncompleteRecovery) {
					await finishTurn(status, reason, id);
					return;
				}
				hop++;
				checkpointRetries = 0;
			} else {
				checkpointRetries++;
			}
			seenTokens.add(token);
			if (usage) hopBaseUsage = output.usage;
			if (nextMaxOutput !== undefined) currentMaxOutput = nextMaxOutput;
			const { input, ...settings } = finalPayload;
			const generationConfig =
				currentMaxOutput !== undefined && currentMaxOutput !== settings.generation_config?.max_output_tokens
					? { ...settings.generation_config, max_output_tokens: currentMaxOutput }
					: settings.generation_config;
			const nextSettings =
				generationConfig === settings.generation_config
					? settings
					: { ...settings, generation_config: generationConfig };
			const nextParams: Request =
				finalPayload.store && id
					? { ...nextSettings, continuation_token: token, previous_interaction_id: id }
					: { ...nextSettings, input, continuation_token: token };
			const { responseModel, usage: previousUsage, errorMessage: previousErrorMessage } = output;
			const contentLength = output.content.length;
			let hopStartedModelStep = false;
			output.rawStopReason = undefined;
			output.errorMessage = undefined;
			try {
				hopResult = await readHop(nextParams, hopBaseUsage, () => {
					hopStartedModelStep = true;
				});
			} catch (error) {
				if (!isIncompleteRecovery) throw error;
				const errorMessage = formatProviderError(normalizeProviderError(error));
				if (
					!canFallbackIncompleteRecovery(errorMessage, options?.signal, output, contentLength, hopStartedModelStep)
				)
					throw error;
				output.rawStopReason = status;
				output.responseModel = responseModel;
				output.usage = previousUsage;
				const recoveryError = `Could not resume the incomplete response: ${errorMessage}`;
				output.errorMessage = previousErrorMessage ? `${previousErrorMessage} ${recoveryError}` : recoveryError;
				delete output.recoveryDurationMs;
				await finishTurn(status, reason, id);
				return;
			}
		}
	});
}

export const streamSimple: StreamFunction<"google-interactions", SimpleStreamOptions> = (model, context, options) => {
	const level = clampThinkingLevel(model, options?.reasoning ?? "off");
	return streamInteractions(
		model,
		context,
		{
			...buildStreamOptions(model, options),
			maxTokens: options?.maxTokens,
			googleFiles: options?.googleFiles,
			background: Boolean(options?.deferred),
			serviceTier:
				options?.serviceTier === "flex" || options?.serviceTier === "priority" ? options.serviceTier : "standard",
			toolChoice: options?.toolChoice,
			thinkingLevel: level === "off" ? undefined : resolveGoogleThinkingLevel(model, level),
			thinkingSummaries: options?.thinkingDisplay === "omitted" ? "none" : level === "off" ? undefined : "auto",
		},
		true,
	);
};

/**
 * HTTP failure that `retryProviderRequest` may retry, deciding by `status` and `headers`. Final failures are thrown
 * as plain errors. No `body` field, so `normalizeProviderError` keeps the readable message.
 */
class GoogleInteractionsResponseError extends Error {
	readonly status: number;
	readonly headers: Headers;

	constructor(status: number, headers: Headers, message: string) {
		super(message);
		this.name = "GoogleInteractionsResponseError";
		this.status = status;
		this.headers = headers;
	}
}

async function openPlanStream(
	model: InteractionModel,
	context: TranscriptContext,
	output: AssistantMessage,
	events: AssistantMessageEventStream,
	signal: AbortSignal,
	options: GoogleInteractionsOptions | undefined,
	clampOutput: boolean,
): Promise<AsyncIterable<SseEvent>> {
	const headers = new Headers(
		providerHeadersToRecord(
			getIdentityHeaders(model, options?.identity),
			{ accept: "text/event-stream", "content-type": "application/json" },
			model.headers,
			options?.headers,
		),
	);
	if (!/^Bearer[ \t]+\S+$/i.test(headers.get("authorization") ?? "")) {
		throw new Error(`No Bearer credentials for provider: ${model.provider}`);
	}
	headers.delete("dpop");
	headers.delete("x-goog-api-key");

	const thinkingSummaries = options?.thinkingSummaries ?? (options?.thinkingLevel ? "auto" : undefined);
	const buildWireRequest = async (relaxed = false) => {
		const { instruction, steps, tools, choice, hasPreferred, budgetMessages } = prepareTranscript(
			model,
			context,
			options,
			relaxed,
		);
		const maxOutput = clampOutput
			? clampMaxTokensToContext(model, context, options?.maxTokens ?? model.maxTokens, (candidate) =>
					candidate === context
						? budgetMessages()
						: prepareTranscript(model, candidate, options, relaxed).budgetMessages(),
				)
			: options?.maxTokens;
		const toolChoice = options?.toolChoice || choice === "validated" ? choice : undefined;
		const config: Interactions.GenerationConfig = {
			...(maxOutput !== undefined && { max_output_tokens: maxOutput }),
			...(toolChoice && { tool_choice: toolChoice }),
			...(options?.thinkingLevel && { thinking_level: options.thinkingLevel }),
			...(thinkingSummaries && { thinking_summaries: thinkingSummaries }),
		};
		const wireInput = options?.onPayload ? structuredClone(steps) : steps;
		const wireTools = options?.onPayload && tools ? structuredClone(tools) : tools;
		const original: Request = {
			model: model.id,
			store: false,
			stream: true,
			input: wireInput,
			...(instruction && { system_instruction: instruction }),
			...(wireTools && { tools: wireTools }),
			...(Object.keys(config).length > 0 && { generation_config: config }),
		};
		const replacement = await options?.onPayload?.(original, model);
		const payload = replacement === undefined ? original : { ...(replacement as Request) };
		const preferred =
			hasPreferred &&
			payload.input === wireInput &&
			payload.tools === wireTools &&
			payload.generation_config?.tool_choice === "validated";
		return { payload, preferred };
	};
	const url = `${model.baseUrl.replace(/\/+$/u, "")}/interactions:createPerUserQuota`;
	const googleFetch = createGoogleFetch("Google", model, options, undefined, events);
	let wire = await buildWireRequest();
	for (;;) {
		const body = JSON.stringify(wire.payload);
		try {
			const response = await retryProviderRequest(
				async () => {
					const response = await googleFetch(url, { method: "POST", headers, body, signal });
					if (response.ok) return response;
					const { status, headers: responseHeaders } = response;
					const error = classifyGoogleInteractionsError({
						status,
						headers: responseHeaders,
						body: await response.text(),
						modelId: model.id,
					});
					throw error.final
						? new Error(error.message)
						: new GoogleInteractionsResponseError(status, responseHeaders, error.message);
				},
				{
					stream: events,
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
				},
			);
			if (!response.body) throw new Error(`${model.provider} response has no body`);
			return readPlanSse(response.body, signal);
		} catch (error) {
			if (!wire.preferred || !isGoogleStrictToolRejectionError(error)) throw error;
			strictToolSessions.markExceeded(options?.sessionId);
			appendGoogleStrictToolFallbackDiagnostic(output, error);
			wire = await buildWireRequest(true);
		}
	}
}

async function* readPlanSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
	const reader = body.getReader();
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
		for (;;) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			for (const { data } of done ? sse.end() : sse.push(value)) {
				if (!data || data === "[DONE]") continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(data);
				} catch (error) {
					// Only an unterminated frame can be cut short by EOF. A complete malformed event is a protocol error.
					if (!done) throw error;
					continue;
				}
				if (!isNonArrayObject(parsed) || typeof parsed.event_type !== "string") {
					throw new Error("Invalid Google Interactions SSE event: expected an object with a string event_type");
				}
				yield parsed as SseEvent;
			}
			if (done) return;
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		// The terminal event need not coincide with EOF. Cancel unread bytes on early exit.
		await cancelReader();
		reader.releaseLock();
	}
}

class RejectedPreviousInteraction extends Error {}

async function readInteraction(
	source: AsyncIterable<SseEvent>,
	model: InteractionModel,
	events: AssistantMessageEventStream,
	output: AssistantMessage,
	options: GoogleInteractionsOptions | undefined,
	{
		controller,
		signal,
		responseTier,
		hopBaseUsage,
		onModelStepStart,
		stored,
	}: {
		controller: AbortController;
		signal: AbortSignal;
		responseTier?: string;
		hopBaseUsage?: Usage;
		onModelStepStart?: () => void;
		stored?: {
			kind: "foreground" | "background";
			request: ReturnType<typeof createInteractionClient>;
			input: Request["input"];
		};
	},
) {
	const steps = new InteractionSteps(events, output);
	const plan = model.provider === "google-ai-ultra";
	const background = stored?.kind === "background" ? stored.request : undefined;
	const seen = background && new Set<string>();
	const boundaries = background && new Map<number, "step.start" | "step.stop">();
	let lost: { error: unknown } | undefined;
	// The creation event has no cursor. Until the first delta, replay from the start of this job.
	let cursor: Interactions.InteractionGetParamsStreaming | undefined = background && { stream: true };
	let resumedFrom: Interactions.InteractionGetParamsStreaming | undefined;
	let terminal = false;
	let sawStep = false;
	let interaction: Lifecycle | undefined;
	let usage: Interactions.Usage | undefined;
	let status: string | undefined;
	let token: string | undefined;
	let id: string | undefined;
	let tier: string | undefined;
	const checkLineBreaks = createGoogleLineBreakGuard(controller);
	let iterator = source[Symbol.asyncIterator]();
	try {
		for (;;) {
			let event: SseEvent;
			let eof = false;
			try {
				const next = await iterator.next();
				if (next.done) {
					eof = true;
					throw new Error("Google Interactions stream ended before a terminal response event");
				}
				event = next.value;
			} catch (error) {
				events.recordStreamEnd(eof ? "eof" : "interrupted");
				options?.signal?.throwIfAborted();
				if (error instanceof Error && error.name === "AbortError") throw error;
				if (background) {
					if (!id || !cursor || cursor === resumedFrom) throw error;
					const position = cursor;
					resumedFrom = position;
					const job = id;
					try {
						const remaining = await background.send(
							(client, opts) => client.interactions.get(job, position, opts),
							signal,
						);
						iterator = remaining[Symbol.asyncIterator]();
					} catch {
						options?.signal?.throwIfAborted();
						throw error;
					}
					continue;
				}
				if (
					!plan &&
					token &&
					(status === "in_progress" || status === "requires_continuation") &&
					!steps.hasOpenToolCall()
				) {
					return {
						kind: "checkpoint" as const,
						error,
						status,
						reason: "length" as const,
						id,
						token,
						usage,
						steps: steps.finish(),
					};
				}
				if (!stored || !id) throw error;
				lost = { error };
				break;
			}
			events.recordProviderEvent(
				event.event_type === "interaction.completed"
					? "completed"
					: event.event_type === "error"
						? "error"
						: undefined,
			);
			const previousUsage = usage;
			const previousTier = tier;
			// A foreground checkpoint regenerates every subsequent step, even a partial tool call.
			if (
				event.event_type === "step.start" ||
				event.event_type === "step.delta" ||
				event.event_type === "step.stop"
			) {
				sawStep = true;
				token = undefined;
				if (event.event_type === "step.delta" && !event.event_id) cursor = undefined;
			}
			if (seen && event.event_id) {
				if (seen.has(event.event_id)) continue;
				seen.add(event.event_id);
				cursor = { stream: true, last_event_id: event.event_id };
			}
			// GET can replay unnumbered boundaries after the latest numbered delta.
			if (boundaries && (event.event_type === "step.start" || event.event_type === "step.stop")) {
				const previous = boundaries.get(event.index);
				if (previous === "step.stop" || previous === event.event_type) continue;
				boundaries.set(event.index, event.event_type);
			}
			if (
				event.event_type === "interaction.status_update" ||
				event.event_type === "interaction.created" ||
				event.event_type === "interaction.completed"
			) {
				const interactionId =
					event.event_type === "interaction.status_update" ? event.interaction_id : event.interaction.id;
				if (background && id && interactionId !== id)
					throw new Error("Google Interactions returned a different background job");
				if (resumedFrom && event.event_type === "interaction.created") continue;
				id = interactionId;
			}
			terminal = event.event_type === "interaction.completed" || (event.event_type === "error" && !resumedFrom);
			await options?.onProviderStreamEvent?.(event, model);
			switch (event.event_type) {
				case "interaction.created":
				case "interaction.completed":
					interaction = event.interaction;
					output.responseId = id;
					output.responseModel = interaction.model ?? output.responseModel;
					status = interaction.status;
					token = interaction.continuation_token;
					tier = interaction.service_tier ?? tier;
					usage = interaction.usage ?? usage;
					break;
				case "interaction.status_update":
					status = event.status;
					token = event.continuation_token ?? token;
					usage = event.usage ?? usage;
					break;
				case "step.start":
					if (isModelStep(event.step)) onModelStepStart?.();
					steps.start(event.index, structuredClone(event.step));
					break;
				case "step.delta":
					if (event.delta.type === "text") checkLineBreaks(event.delta.text);
					if (event.delta.type === "thought_summary" && event.delta.content?.type === "text")
						checkLineBreaks(event.delta.content.text);
					steps.delta(event.index, event.delta);
					usage = event.metadata?.total_usage ?? usage;
					break;
				case "step.stop":
					steps.stop(event.index);
					usage = event.usage ?? usage;
					break;
				case "error":
					options?.signal?.throwIfAborted();
					output.rawStopReason = event.error?.code;
					if (
						!resumedFrom &&
						!sawStep &&
						event.error?.code === "not_found" &&
						/failed to get completed interaction|previous[_ ]interaction[_ ]id/i.test(event.error.message ?? "")
					)
						throw new RejectedPreviousInteraction(event.error.message);
					throw new Error(event.error?.message ?? "Google Interactions stream returned an error");
			}
			if (usage && (usage !== previousUsage || tier !== previousTier)) {
				output.usage = buildUsage(model, usage, plan ? undefined : (tier ?? responseTier), hopBaseUsage);
			}
			options?.signal?.throwIfAborted();
			if (event.event_type === "interaction.completed") break;
		}
	} finally {
		if (background && id && !terminal) {
			try {
				await background.abandon(id);
			} catch {
				// Cancellation must not mask the stream's original error or abort.
			}
		}
		// The SDK prefetches one frame. Closing its iterator can reject with a disconnect
		// from that extra read, even though the terminal event was already fully processed.
		if (plan) {
			await iterator.return?.().catch(() => {});
		} else {
			void iterator.return?.().catch(() => {});
		}
	}
	options?.signal?.throwIfAborted();
	// Foreground streams have no event cursor, but the answer can already be stored when the
	// terminal event is lost. Background SSE can also omit calls even at requires_action.
	let restored: GoogleInteractionsReplay["steps"] | undefined;
	if (stored && id && (lost || (background && status === "requires_action"))) {
		const lookupStarted = performance.now();
		let lookupDurationMs: number | undefined;
		try {
			const result = await stored.request.result(id, stored.kind);
			lookupDurationMs = performance.now() - lookupStarted;
			options?.signal?.throwIfAborted();
			if (
				result.id !== id ||
				isBackgroundPending(result.status) ||
				result.status === "cancelled" ||
				(background && result.status !== status)
			) {
				throw new Error("Google Interactions returned a different or unfinished result");
			}
			if (stopReason(result.status) !== "error") {
				restored = steps.finishStored(result.steps ?? [], stored.input);
				if (lost && result.status === "completed" && !restored.length) throw lost.error;
				if (
					lost &&
					result.status === "requires_action" &&
					!restored.some((step) => step.type === "function_call")
				) {
					throw lost.error;
				}
			}
			interaction = result;
		} catch (error) {
			options?.signal?.throwIfAborted();
			if (!lost) throw error;
			output.recoveryDurationMs = lookupDurationMs ?? performance.now() - lookupStarted;
			throw lost.error;
		}
		status = interaction.status;
		token = interaction.continuation_token;
		output.responseId = id;
		output.responseModel = interaction.model ?? output.responseModel;
		if (interaction.usage) {
			usage = interaction.usage;
			output.usage = buildUsage(model, usage, interaction.service_tier ?? tier ?? responseTier, hopBaseUsage);
		}
	}
	output.rawStopReason = status;
	if (stopReason(status) === "error") {
		throwFailedInteraction(
			output,
			interaction,
			status,
			`Google Interactions stream ended with status: ${status ?? "missing"}`,
		);
	}
	if (plan && status === "requires_continuation") {
		throw new Error(`Google Interactions stream ended with status: ${status}`);
	}
	const finished = restored ?? steps.finish(interaction?.steps);
	if (status === "incomplete") reportIncompleteInteraction(output, interaction);
	const reason = stopReason(status, finished);
	if (status === "requires_action" && !finished.some((step) => step.type === "function_call")) {
		throw new Error("Google Interactions requires action but returned no function call");
	}
	return { kind: "terminal" as const, status, reason, id, token, usage, steps: finished };
}

export function fetchDeferred(
	model: Model<Api>,
	handle: DeferredHandle,
	options?: DeferredFetchOptions,
): AssistantMessageEventStream {
	return runStream(model, options?.signal, async (events, output) => {
		checkHandle(model, handle);
		const request = createInteractionClient(model, options);
		const interaction = await request.send((client, opts) => client.interactions.get(handle.id, {}, opts));
		events.push({ type: "start", partial: output });
		output.responseId = interaction.id;
		output.responseModel = interaction.model;
		output.rawStopReason = interaction.status;
		if (isBackgroundPending(interaction.status)) {
			output.stopReason = "deferred";
			output.deferred = handle;
			return;
		}
		if (interaction.usage) {
			output.usage = buildUsage(model, interaction.usage, interaction.service_tier ?? request.serviceTier());
		}
		// The GET response can echo submitted steps, including historical replayed model steps.
		// Only the model suffix after the last client input is new to this poll.
		const returnedSteps = interaction.steps ?? [];
		const lastClientStep = returnedSteps.findLastIndex((step) => !isModelStep(step));
		const currentSteps = lastClientStep === -1 ? returnedSteps : returnedSteps.slice(lastClientStep + 1);
		const reason = stopReason(interaction.status, currentSteps);
		if (reason === "error")
			throwFailedInteraction(output, interaction, interaction.status, `Google Interactions: ${interaction.status}`);
		const steps = new InteractionSteps(events, output);
		const finished = steps.finish(currentSteps);
		if (interaction.status === "incomplete") reportIncompleteInteraction(output, interaction);
		output.googleInteractionsReplay = replayMetadata(output, finished);
		output.stopReason = reason;
	});
}

export async function cancelDeferred(
	model: Model<Api>,
	handle: DeferredHandle,
	options?: DeferredCancelOptions,
): Promise<void> {
	checkHandle(model, handle);
	const request = createInteractionClient(model, options);
	await request.send((client, opts) => client.interactions.cancel(handle.id, {}, opts));
}

function checkHandle(model: Model<Api>, handle: DeferredHandle): asserts model is InteractionModel {
	if (
		!hasApi(model, "google-interactions") ||
		model.provider === "google-ai-ultra" ||
		handle.api !== model.api ||
		handle.provider !== model.provider ||
		handle.modelId !== model.id
	) {
		throw new Error("Deferred Google Interactions handle does not match the model");
	}
}

function runStream(
	model: Model<Api>,
	signal: AbortSignal | undefined,
	run: (events: AssistantMessageEventStream, output: AssistantMessage) => Promise<void>,
): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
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
	void (async () => {
		try {
			await run(events, output);
			signal?.throwIfAborted();
			const reason = output.stopReason;
			if (reason === "pending" || reason === "aborted" || reason === "error")
				throw new Error("Google Interactions did not finish");
			if (reason === "length" && output.rawStopReason === "incomplete" && !hasEmittedReply(output.content)) {
				const { output: outputTokens, reasoning: reasoningTokens = 0 } = output.usage;
				if (outputTokens >= 4096 && outputTokens - reasoningTokens >= 4096) {
					delete output.googleInteractionsReplay;
					throw incompleteResponseError(
						output,
						`exhausting ${outputTokens} output tokens (${reasoningTokens} reasoning) without usable output`,
					);
				}
			}
			events.push({ type: "done", reason, message: output });
		} catch (error) {
			output.stopReason = signal?.aborted ? "aborted" : "error";
			const normalized = normalizeProviderError(error);
			output.errorMessage = FILE_DENIAL.test(normalized.message)
				? "403 Google Interactions could not access an uploaded file."
				: formatProviderError(normalized);
			events.push({ type: "error", reason: output.stopReason, error: output });
		}
	})();
	return events;
}

function createInteractionClient(
	model: InteractionModel,
	options?: ProviderRequestOptions<Model<Api>>,
	events?: AssistantMessageEventStream,
) {
	const apiKey = resolveGoogleApiKey(model, options?.apiKey, options?.headers);
	if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
	let failedHeaders: Headers | undefined;
	let tier: string | undefined;
	const googleFetch = createGoogleFetch(
		"Google Interactions",
		model,
		options,
		(headers) => {
			failedHeaders = headers;
		},
		events,
	);
	const client = createGoogleClient(model, apiKey, options?.headers, options?.identity, async (input, init) => {
		const response = await googleFetch(input, init);
		tier = response.headers.get("x-gemini-service-tier") ?? undefined;
		return response;
	});
	// SDK retries are off: Pi's shared retry policy handles captured headers and provider limits.
	const send = <T>(
		request: (sdk: typeof client, opts: GoogleGenAIRequestOptions) => Promise<T>,
		signal = options?.signal,
		maxRetries = options?.maxRetries,
	) =>
		retryGoogleRequest(
			() => request(client, { signal, retries: { strategy: "none" } }),
			model,
			{
				signal,
				maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs,
			},
			() => failedHeaders,
			events,
		);
	return {
		send,
		deniedFile: (error: unknown) => {
			// A hook can throw before the SDK returns a stream, even after an HTTP 200.
			if (!failedHeaders) return undefined;
			const { status, message } = normalizeProviderError(error);
			return status === 403 ? FILE_DENIAL.exec(message)?.[1] : undefined;
		},
		result: (id: string, kind: "foreground" | "background") => {
			// Google can return 500 while the just-finished interaction is becoming readable.
			const get = (signal?: AbortSignal) =>
				send(
					(sdk, opts) => sdk.interactions.get(id, { include_input: false }, opts),
					signal,
					options?.maxRetries ?? 1,
				);
			if (kind === "background") return get();
			// Fit the speculative foreground lookup, including retries and body, into one default retry interval.
			const deadline = AbortSignal.timeout(
				Math.floor(Math.min(options?.timeoutMs ?? Infinity, DEFAULT_AGENT_RETRY_BASE_DELAY_MS)),
			);
			const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
			return raceWithAbortSignal(get(signal), signal);
		},
		abandon: (id: string) => {
			return client.interactions.cancel(id, {}, { retries: { strategy: "none" } });
		},
		serviceTier: () => tier,
		threadOwner: async () => {
			const headers = new Headers(providerHeadersToRecord(model.headers, options?.headers));
			const removed = removedProviderHeaderNames(model.headers, options?.headers);
			const alias = headers.get("cf-aig-byok-alias");
			const credentials = await hashJson([
				apiKey,
				removed.has("x-goog-api-key") ? false : headers.get("x-goog-api-key"),
				headers.get("cf-aig-authorization"),
				headers.get("authorization"),
				...(alias !== null ? [alias] : []),
			]);
			return (modelId: string) => JSON.stringify([model.provider, model.baseUrl, credentials, modelId]);
		},
	};
}

const strictToolSessions = createStrictToolLimitSessionTracker();

function inputBlocks(step: Interactions.Step): (Interactions.Content | Interactions.Function)[] | undefined {
	const blocks = step.type === "user_input" ? step.content : step.type === "function_result" ? step.result : undefined;
	return Array.isArray(blocks) ? blocks : undefined;
}

function usesDynamicVideo(step: Interactions.Step): boolean {
	if (step.type === "processing_call") return true;
	return (
		inputBlocks(step)?.some(
			(block) => block.type === "video" && (block.processing === "agentic" || block.processing === "auto"),
		) ?? false
	);
}

function prepareTranscript(
	model: InteractionModel,
	context: TranscriptContext,
	options?: GoogleInteractionsOptions,
	relaxed = false,
	handoff?: GoogleInteractionsHandoff,
) {
	const choice = options?.toolChoice;
	const projected = projectTranscript(
		model,
		context,
		{
			supportsStrictMode: supportsGoogleStrictToolSampling(model) && choice !== "none",
			disablePreferred: relaxed || strictToolSessions.hasExceeded(options?.sessionId),
			applyClaudeLimits: false,
			preserveOptionalProperties: true,
		},
		handoff,
	);
	return {
		...projected,
		choice: projected.hasTools
			? projected.usesStrict && choice !== "any" && !projected.hasUnpromotedSearchTools
				? ("validated" as const)
				: (choice ?? "auto")
			: undefined,
	};
}

function isBackgroundPending(status: string): boolean {
	return status === "queued" || status === "in_progress";
}

function stopReason(
	status: string | undefined,
	steps?: readonly Interactions.Step[],
): "toolUse" | "stop" | "length" | "error" {
	switch (status) {
		case "requires_action":
			return "toolUse";
		case "completed":
			return steps?.some((step) => step.type === "function_call") ? "toolUse" : "stop";
		case "incomplete":
		case "requires_continuation":
			return "length";
		default:
			return "error";
	}
}

function reportIncompleteInteraction(output: AssistantMessage, interaction: Lifecycle | undefined): void {
	const error = interaction?.errors?.[0];
	if (error) {
		output.errorMessage =
			error.message?.trim() || (error.code ? `Google Interactions error: ${error.code}` : undefined);
	}
	if (hasDegenerateWhitespaceLoopTail(output)) {
		throw incompleteResponseError(output, "repeating a degenerate whitespace/control loop");
	}
}

function incompleteResponseError(output: AssistantMessage, detail: string): Error {
	const providerDetail = output.errorMessage ? ` (${output.errorMessage})` : "";
	return new Error(
		`Google Interactions ended with status "incomplete" after ${detail}. Retry the request.${providerDetail}`,
	);
}

function throwFailedInteraction(
	output: AssistantMessage,
	interaction: Lifecycle | undefined,
	status: string | undefined,
	fallbackMessage: string,
): never {
	const error = interaction?.errors?.[0];
	output.rawStopReason = error?.code || status;
	throw new Error(error?.message || (error?.code ? `Google Interactions error: ${error.code}` : fallbackMessage));
}

function buildUsage(
	model: InteractionModel,
	usage: Interactions.Usage,
	tier: string | undefined,
	hopBaseUsage?: Usage,
): Usage {
	const cacheRead = usage.total_cached_tokens ?? 0;
	const prompt = usage.initial_input_tokens ?? usage.total_input_tokens ?? 0;
	const toolInput = usage.total_tool_use_tokens ?? 0;
	const reasoning = usage.total_thought_tokens ?? 0;
	const completion = (usage.total_output_tokens ?? 0) + reasoning;
	const rePrefilled =
		usage.initial_input_tokens !== undefined &&
		usage.total_input_tokens !== undefined &&
		usage.total_input_tokens > usage.initial_input_tokens;
	const hop: Usage = {
		input: Math.max(0, prompt - cacheRead),
		...googlePromptModalities(usage.input_tokens_by_modality, prompt),
		output: completion,
		cacheRead,
		// Interactions reports cache reads, not how much of the remaining input was written.
		cacheWrite: 0,
		reasoning,
		totalTokens: rePrefilled
			? prompt + toolInput + completion
			: (usage.total_tokens ?? prompt + toolInput + completion),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, { ...hop, input: Math.max(0, (usage.total_input_tokens ?? prompt) - cacheRead) + toolInput });
	applyGoogleServiceTierPricing(model, hop, tier?.toLowerCase());
	if (!hopBaseUsage) return hop;
	// Continuation bills for prefilling history again, but does not add it to context again.
	return {
		...hopBaseUsage,
		output: hopBaseUsage.output + completion,
		reasoning: (hopBaseUsage.reasoning ?? 0) + reasoning,
		totalTokens: hopBaseUsage.totalTokens + toolInput + completion,
		cost: {
			input: hopBaseUsage.cost.input + hop.cost.input,
			output: hopBaseUsage.cost.output + hop.cost.output,
			cacheRead: hopBaseUsage.cost.cacheRead + hop.cost.cacheRead,
			cacheWrite: hopBaseUsage.cost.cacheWrite + hop.cost.cacheWrite,
			total: hopBaseUsage.cost.total + hop.cost.total,
		},
	};
}

function hasEmittedReply(content: readonly AssistantMessage["content"][number][]): boolean {
	return content.some((block) => block.type === "toolCall" || (block.type === "text" && block.text.length > 0));
}

function planIncompleteRecovery(params: {
	model: InteractionModel;
	initialInputTokens: number | undefined;
	currentMaxOutput: number | undefined;
	explicitMaxOutput: number | undefined;
	extendedDefaultCap: boolean;
	outputTokens: number;
	reasoningTokens: number;
}): { nextMaxOutput: number; intendedMaxOutput: number; usesDefaultExtension: boolean } | undefined {
	const {
		model,
		initialInputTokens,
		currentMaxOutput,
		explicitMaxOutput,
		extendedDefaultCap,
		outputTokens,
		reasoningTokens,
	} = params;
	if (initialInputTokens === undefined || currentMaxOutput === undefined) return undefined;
	let intendedMaxOutput: number;
	let usesDefaultExtension = false;
	if (explicitMaxOutput !== undefined) {
		intendedMaxOutput = explicitMaxOutput;
	} else if (currentMaxOutput < model.maxTokens) {
		intendedMaxOutput = model.maxTokens;
	} else if (!extendedDefaultCap && reasoningTokens > 0 && reasoningTokens >= Math.floor(outputTokens * 0.5)) {
		intendedMaxOutput = model.maxTokens * 2;
		usesDefaultExtension = true;
	} else {
		return undefined;
	}
	const windowLimit =
		model.contextWindow > 0 ? Math.min(model.contextWindow, MAX_LONG_DECODE_TOKENS) : MAX_LONG_DECODE_TOKENS;
	const exactContextRoom = Math.max(0, windowLimit - initialInputTokens);
	const nextMaxOutput = Math.min(intendedMaxOutput, exactContextRoom);
	if (nextMaxOutput <= Math.max(currentMaxOutput, outputTokens)) return undefined;
	return { nextMaxOutput, intendedMaxOutput, usesDefaultExtension };
}

function canFallbackIncompleteRecovery(
	errorMessage: string,
	signal: AbortSignal | undefined,
	output: AssistantMessage,
	contentLength: number,
	hopStartedModelStep: boolean,
): boolean {
	if (signal?.aborted || hopStartedModelStep || output.content.length > contentLength) return false;
	return !isContextOverflow({ ...output, stopReason: "error", errorMessage });
}

type ThreadEntry =
	| ({ kind: "anchor"; sessionId: string } & PersistedThreadCandidate)
	| {
			kind: "rejected";
			sessionId: string;
			id: string;
	  };

// ~2 MB process-wide fallback (~220 B/entry), matching Anthropic's thread cap; session cleanup normally frees entries.
const MAX_THREAD_STATE_ENTRIES = 10_000;
const threadState = new Map<string, ThreadEntry>();

registerSessionResourceCleanup((sessionId) => {
	if (sessionId === undefined) {
		threadState.clear();
	} else {
		for (const [key, entry] of threadState) if (entry.sessionId === sessionId) threadState.delete(key);
	}
});

function setThreadEntry(key: string, entry: ThreadEntry): void {
	threadState.delete(key);
	threadState.set(key, entry);
	if (threadState.size > MAX_THREAD_STATE_ENTRIES) {
		const oldest = threadState.keys().next().value;
		if (oldest !== undefined) threadState.delete(oldest);
	}
}

async function getDelta(
	entry: GoogleInteractionsThreadAnchor,
	payload: Request,
	canonical: CanonicalPrefix,
	owner: string,
	source: "memory" | "persisted",
): Promise<Interactions.Step[] | undefined> {
	if (canonical.wire.length <= entry.prefixCount) return undefined;
	const delta = canonical.wire.slice(entry.prefixCount);
	let index = 0;
	if (delta[index]?.type === "system_input") {
		if (delta[++index]?.type !== "user_input") return undefined;
	} else if (delta[index]?.type === "function_result") {
		while (delta[index]?.type === "function_result") index++;
		const call = delta[index];
		const result = delta[index + 1];
		if (call?.type === "function_call" && isSyntheticToolSearchCall(call)) {
			if (result?.type !== "function_result" || result.name !== call.name || result.call_id !== call.id) {
				return undefined;
			}
			index += 2;
		}
	}
	for (; index < delta.length; index++) if (delta[index]?.type !== "user_input") return undefined;
	const matches = async (steps: unknown[]) =>
		(await hashPrefix(payload, steps.slice(0, entry.prefixCount), owner)) === entry.prefixHash;
	if (await matches(canonical.compact ?? canonical.steps)) return delta;
	// Previously saved media-bearing anchors hashed the original base64. Upgrade on the next response.
	return source === "persisted" && canonical.compact && (await matches(canonical.steps)) ? delta : undefined;
}

interface CanonicalPrefix {
	wire: Interactions.Step[];
	steps: Interactions.Step[];
	compact?: unknown[];
}

// Projection creates fresh wire objects each turn. Only the source block owns its cached digest.
const mediaDigests = new WeakMap<MediaContent, { data: string; sha256: string }>();

function inlineMediaSources(context: TranscriptContext): Map<string, MediaContent> {
	const sources = new Map<string, MediaContent>();
	for (const message of context.messages) {
		if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type !== "text" && block.data !== undefined) sources.set(block.data, block);
		}
	}
	return sources;
}

/** Keep the projected type, MIME and processing options, replacing only inline bytes for hashing. */
async function compactMedia(steps: Interactions.Step[], context: TranscriptContext): Promise<unknown[] | undefined> {
	let sources: Map<string, MediaContent> | undefined;
	let compact: unknown[] | undefined;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		const blocks = inputBlocks(step);
		if (!blocks) continue;
		let updated: unknown[] | undefined;
		for (let j = 0; j < blocks.length; j++) {
			const block = blocks[j];
			if (block.type === "text" || block.type === "function" || block.data === undefined) continue;
			const { data } = block;
			sources ??= inlineMediaSources(context);
			const source = sources.get(data);
			let digest = source && mediaDigests.get(source);
			if (digest?.data !== data) {
				digest = { data, sha256: await hashJson(data) };
				if (source) mediaDigests.set(source, digest);
			}
			updated ??= blocks.slice();
			// A digest object cannot alias a literal string in a legacy prefix.
			updated[j] = { ...block, data: { sha256: digest.sha256 } };
		}
		if (updated) {
			compact ??= steps.slice();
			compact[i] = step.type === "user_input" ? { ...step, content: updated } : { ...step, result: updated };
		}
	}
	return compact;
}

function hashPrefix(payload: Request, steps: unknown[], owner: string): Promise<string> {
	return hashJson([owner, payload.model, payload.system_instruction, payload.tools, steps]);
}

async function hashJson(value: unknown): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// The Interactions SDK prefixes HTTP errors with their status; streamed errors have just the message.
const FILE_DENIAL = /^(?:403 )?You do not have permission to access the File ([a-z0-9-]+) or it may not exist\.$/;

const REJECTED_PREVIOUS_INTERACTION_400_PATTERN =
	/previous_interaction_id\s+must\s+point\s+to|cannot\s+continue\s+from\s+an?\s+[\w-]+\s+(?:or\s+[\w-]+\s+)?interaction|previous[_\s]+interaction[_\s]+id\b[^.\n"]*?\bnot\s+found/i;

function isRejectedPreviousId(error: unknown): boolean {
	if (error instanceof RejectedPreviousInteraction) return true;
	const norm = normalizeProviderError(error);
	if (norm.status === 404) return true;
	if (norm.status !== 400) return false;
	return REJECTED_PREVIOUS_INTERACTION_400_PATTERN.test(`${norm.message}\n${norm.body ?? ""}`);
}

const ADMITTED_FUNCTION_RESULT_MEDIA_TYPES = new Set(["audio", "document", "image", "video"]);

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAdmittedFunctionResultMedia(value: unknown): boolean {
	if (!isNonArrayObject(value)) return false;
	if (typeof value.type !== "string" || !ADMITTED_FUNCTION_RESULT_MEDIA_TYPES.has(value.type)) return false;
	const hasData = typeof value.data === "string" && value.data.length > 0;
	const hasUri = typeof value.uri === "string" && value.uri.length > 0;
	return hasData || hasUri;
}

function preservesProjectedInput(
	payloadInput: unknown,
	expectedSteps: readonly Interactions.Step[],
	allowAppendedItem: (item: unknown) => boolean,
): boolean {
	if (Object.is(payloadInput, expectedSteps)) return true;
	if (!Array.isArray(payloadInput) || payloadInput.length !== expectedSteps.length) return false;
	for (let i = 0; i < expectedSteps.length; i++) {
		if (!preservesProjectedStep(payloadInput[i], expectedSteps[i]!, allowAppendedItem)) return false;
	}
	return true;
}

function preservesProjectedStep(
	candidate: unknown,
	expected: Interactions.Step,
	allowAppendedItem: (item: unknown) => boolean,
): boolean {
	if (valuesEqual(candidate, expected)) return true;
	if (expected.type !== "function_result" || !isNonArrayObject(candidate)) {
		return false;
	}
	const expectedRecord = expected as unknown as Record<string, unknown>;
	let definedExpectedCount = 0;
	for (const key of Object.keys(expectedRecord)) {
		if (key === "result") continue;
		const value = expectedRecord[key];
		if (value === undefined) continue;
		definedExpectedCount++;
		if (!Object.hasOwn(candidate, key) || !valuesEqual(value, candidate[key])) return false;
	}
	let definedCandidateCount = 0;
	for (const key of Object.keys(candidate)) {
		if (key === "result") continue;
		if (candidate[key] !== undefined) definedCandidateCount++;
	}
	if (definedExpectedCount !== definedCandidateCount) return false;
	return preservesFunctionResultValue(candidate.result, expected.result, allowAppendedItem);
}

function preservesFunctionResultValue(
	candidate: unknown,
	expected: Interactions.FunctionResultStep["result"],
	allowAppendedItem: (item: unknown) => boolean,
): boolean {
	if (valuesEqual(candidate, expected)) return true;
	if (!Array.isArray(candidate)) return false;
	const expectedItems = Array.isArray(expected)
		? expected
		: typeof expected === "string"
			? expected.length > 0
				? [{ type: "text", text: expected }]
				: []
			: undefined;
	if (!expectedItems || candidate.length < expectedItems.length) return false;
	for (let i = 0; i < expectedItems.length; i++) {
		if (!valuesEqual(candidate[i], expectedItems[i])) return false;
	}
	for (let i = expectedItems.length; i < candidate.length; i++) {
		if (!allowAppendedItem(candidate[i])) return false;
	}
	return true;
}
