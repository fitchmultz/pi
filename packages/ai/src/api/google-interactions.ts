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
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { providerHeadersToRecord, removedProviderHeaderNames } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { isContextOverflow } from "../utils/overflow.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { SseDecoder } from "../utils/sse.ts";
import { createGoogleClient, createGoogleFetch, resolveGoogleApiKey, retryGoogleRequest } from "./google-client.ts";
import { classifyGoogleInteractionsError } from "./google-interactions-errors.ts";
import {
	type GoogleInteractionsReplay,
	InteractionSteps,
	isModelStep,
	isSyntheticToolSearchCall,
	projectTranscript,
	replayMetadata,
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
	isGoogleStrictToolRejectionError,
	needsGoogleNeonStopSequence,
	resolveGoogleThinkingLevel,
	shouldDisableGoogleCacheWrites,
	supportsGoogleStrictToolSampling,
	supportsGoogleTemperature,
} from "./google-shared.ts";
import { buildBaseOptions } from "./simple-options.ts";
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

/** Google Interactions options. Use `store: false` to opt out of Google-side history. */
export interface GoogleInteractionsOptions extends StreamOptions {
	store?: boolean;
	background?: boolean;
	toolChoice?: "auto" | "none" | "any";
	thinkingLevel?: "minimal" | "low" | "medium" | "high" | "xhigh";
	thinkingSummaries?: "auto" | "none";
	serviceTier?: "standard" | "flex" | "priority";
}

export const stream: StreamFunction<"google-interactions", GoogleInteractionsOptions> = (model, context, options) =>
	streamInteractions(model, context, options, options?.maxTokens);

function streamInteractions(
	model: InteractionModel,
	context: TranscriptContext,
	options: GoogleInteractionsOptions | undefined,
	callerExplicitMaxOutput: number | undefined,
): AssistantMessageEventStream {
	return runStream(model, options?.signal, async (events, output) => {
		if (model.provider === "google-ai-ultra") {
			const source = await openPlanStream(model, context, output, options);
			events.push({ type: "start", partial: output });
			const { reason, steps } = await readInteraction(source, model, events, output, options);
			output.stopReason = reason;
			output.googleInteractionsReplay = replayMetadata(output, steps);
			return;
		}

		const request = createInteractionClient(model, options);
		const canTrack = options?.store !== false && !options?.disableContinuation && !options?.cacheWarm;
		const sessionId = canTrack ? options?.sessionId : undefined;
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
		const initialPayloadMaxOutput = options?.maxTokens ?? model.maxTokens;
		const buildCanonicalState = (sourceContext: TranscriptContext, relaxed = false) => {
			const strict = prepareTranscript(model, sourceContext, options, relaxed, handoff);
			const steps = strict.steps;
			// Google Interactions rejects generation_config.stream_function_call_arguments on v1 endpoints.
			const streamToolArgs =
				!options?.background &&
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
					max_output_tokens: initialPayloadMaxOutput,
					...(supportsGoogleTemperature(model) ? { temperature: options?.temperature } : {}),
					thinking_level: options?.thinkingLevel,
					thinking_summaries: options?.thinkingSummaries,
					tool_choice: strict.choice,
					...(streamToolArgs ? { stream_function_call_arguments: true } : {}),
					...(needsGoogleNeonStopSequence(model) ? { stop_sequences: ["\nuser\n"] } : {}),
				},
				service_tier: options?.serviceTier ?? "standard",
				...(shouldDisableGoogleCacheWrites(model, options?.cacheRetention) && { cache_control: { mode: "off" } }),
				store: options?.store,
				background: options?.background ?? false,
				stream: !options?.background,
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
			if (delta && !(entry?.kind === "rejected" && entry.id === previous.id)) previousId = previous.id;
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
			if (payload.background && payload.store === false) {
				throw new Error(
					"Google Interactions background execution requires store: true; remove store: false or disable background execution.",
				);
			}
			// Google rejects argument streaming with any non-function tool. Check the final tool list
			// after onPayload so hooks cannot accidentally send an incompatible request.
			if (
				payload.generation_config?.stream_function_call_arguments !== undefined &&
				(payload.background || options?.cacheWarm || payload.tools?.some((tool) => tool.type !== "function"))
			) {
				const { stream_function_call_arguments: _, ...restConfig } = payload.generation_config;
				payload.generation_config = restConfig;
			}
			payload.store ??= true;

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

		async function open<T>(send: (params: Request) => Promise<T>): Promise<T> {
			for (;;) {
				try {
					return await send(wire.payload);
				} catch (error) {
					if (previousId && isRejectedPreviousId(error)) {
						if (key !== undefined && sessionId !== undefined) {
							setThreadEntry(key, { kind: "rejected", sessionId, id: previousId });
						}
						previousId = undefined;
						delta = undefined;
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

		if (wire.payload.background) {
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
		const sendHop = (params: Request) =>
			request.send((client, opts) =>
				client.interactions.create({ ...params, stream: true, automatic_continuation: false }, opts),
			);
		let source = await open(sendHop);
		// HTTP auth failures must be the first event for command credential refresh.
		events.push({ type: "start", partial: output });
		const finalPayload = wire.payload;
		const payloadMaxOutput = finalPayload.generation_config?.max_output_tokens;
		const hookChangedMaxOutput = payloadMaxOutput !== initialPayloadMaxOutput;
		let currentMaxOutput =
			typeof payloadMaxOutput === "number" && Number.isFinite(payloadMaxOutput) && payloadMaxOutput > 0
				? payloadMaxOutput
				: undefined;
		const explicitMaxOutput = hookChangedMaxOutput ? currentMaxOutput : callerExplicitMaxOutput;
		const nativeSteps: GoogleInteractionsReplay["steps"] = [];
		const seenTokens = new Set<string>();
		let hopBaseUsage: Usage | undefined;
		let initialInputTokens: number | undefined;
		let extendedDefaultCap = false;
		let incompleteFallback: IncompleteFallback | undefined;

		const finishTurn = async (
			finalStatus: string | undefined,
			finalReason: "toolUse" | "stop" | "length" | "error",
			finalId: string | undefined,
		) => {
			output.stopReason = finalReason;
			output.responseId = finalId;
			let thread: GoogleInteractionsThreadAnchor | undefined;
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
				thread = { prefixCount: history.length, prefixHash, ...(handoff && { handoff }) };
				setThreadEntry(key, { kind: "anchor", sessionId, id: finalId, model: model.id, ...thread });
			}
			output.googleInteractionsReplay = replayMetadata(output, nativeSteps, thread);
		};

		for (let hop = 1; ; hop++) {
			let hopStartedModelStep = false;
			let hopResult: Awaited<ReturnType<typeof readInteraction>>;
			try {
				hopResult = await readInteraction(
					source,
					model,
					events,
					output,
					options,
					request.serviceTier(),
					hopBaseUsage,
					() => {
						hopStartedModelStep = true;
					},
				);
			} catch (error) {
				if (
					incompleteFallback &&
					canFallbackIncompleteRecovery(
						error,
						options?.signal,
						output,
						incompleteFallback.contentLength,
						hopStartedModelStep,
					)
				) {
					restoreIncompleteFallback(output, incompleteFallback);
					await finishTurn(incompleteFallback.status, incompleteFallback.reason, incompleteFallback.id);
					return;
				}
				throw error;
			}
			incompleteFallback = undefined;
			const { status, reason, id, token, usage, steps: hopSteps } = hopResult;
			nativeSteps.push(...hopSteps);
			if (hop === 1) {
				const reportedInput = usage?.initial_input_tokens ?? usage?.total_input_tokens;
				if (reportedInput !== undefined && Number.isFinite(reportedInput) && reportedInput >= 0) {
					initialInputTokens = reportedInput;
				}
			}
			if (
				!token ||
				seenTokens.has(token) ||
				(finalPayload.store && !id) ||
				hop >= MAX_FOREGROUND_HOPS ||
				options?.disableContinuation ||
				options?.cacheWarm
			) {
				await finishTurn(status, reason, id);
				return;
			}
			let nextMaxOutput: number | undefined;
			let isIncompleteRecovery = false;
			if (status === "incomplete" && !hasVisibleReply(output.content)) {
				const recovery = planIncompleteRecovery({
					model,
					initialInputTokens,
					currentMaxOutput,
					explicitMaxOutput,
					extendedDefaultCap,
					outputTokens: output.usage.output,
				});
				if (recovery) {
					nextMaxOutput = recovery.nextMaxOutput;
					if (recovery.usesDefaultExtension) extendedDefaultCap = true;
					isIncompleteRecovery = true;
				}
			}
			if (status !== "requires_continuation" && !isIncompleteRecovery) {
				await finishTurn(status, reason, id);
				return;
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
			if (isIncompleteRecovery) {
				incompleteFallback = {
					status,
					reason,
					id,
					responseModel: output.responseModel,
					usage: output.usage,
					contentLength: output.content.length,
				};
				try {
					source = await sendHop(nextParams);
				} catch (error) {
					if (
						canFallbackIncompleteRecovery(error, options?.signal, output, incompleteFallback.contentLength, false)
					) {
						restoreIncompleteFallback(output, incompleteFallback);
						await finishTurn(incompleteFallback.status, incompleteFallback.reason, incompleteFallback.id);
						return;
					}
					throw error;
				}
			} else {
				source = await sendHop(nextParams);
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
			...buildBaseOptions(model, context, options),
			background: Boolean(options?.deferred),
			serviceTier:
				options?.serviceTier === "flex" || options?.serviceTier === "priority" ? options.serviceTier : "standard",
			toolChoice: options?.toolChoice,
			thinkingLevel: level === "off" ? undefined : resolveGoogleThinkingLevel(model, level),
			thinkingSummaries: options?.thinkingDisplay === "omitted" ? "none" : level === "off" ? undefined : "auto",
		},
		options?.maxTokens,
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
	options?: GoogleInteractionsOptions,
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

	const strict = prepareTranscript(model, context, options);
	const { instruction, steps } = strict;
	const planToolChoice = (prepared: ReturnType<typeof prepareTranscript>) =>
		options?.toolChoice || prepared.choice === "validated" ? prepared.choice : undefined;
	const toolChoice = planToolChoice(strict);
	const thinkingSummaries = options?.thinkingSummaries ?? (options?.thinkingLevel ? "auto" : undefined);
	const config: Interactions.GenerationConfig = {
		...(options?.maxTokens !== undefined && { max_output_tokens: options.maxTokens }),
		...(toolChoice && { tool_choice: toolChoice }),
		...(options?.thinkingLevel && { thinking_level: options.thinkingLevel }),
		...(thinkingSummaries && { thinking_summaries: thinkingSummaries }),
	};
	const original: Request = {
		model: model.id,
		store: false,
		stream: true,
		input: steps,
		...(instruction && { system_instruction: instruction }),
		...(strict.tools && { tools: strict.tools }),
		...(Object.keys(config).length > 0 && { generation_config: config }),
	};
	const replacement = await options?.onPayload?.(original, model);
	const payload = replacement === undefined ? original : { ...(replacement as Request) };
	let preferred =
		strict.hasPreferred &&
		payload.input === steps &&
		payload.tools === strict.tools &&
		payload.generation_config?.tool_choice === "validated";
	const url = `${model.baseUrl.replace(/\/+$/u, "")}/interactions:createPerUserQuota`;
	const googleFetch = createGoogleFetch("Google", model, options);
	for (;;) {
		const body = JSON.stringify(payload);
		try {
			const response = await retryProviderRequest(
				async () => {
					const response = await googleFetch(url, { method: "POST", headers, body, signal: options?.signal });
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
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
				},
			);
			if (!response.body) throw new Error(`${model.provider} response has no body`);
			return readPlanSse(response.body);
		} catch (error) {
			if (!preferred || !isGoogleStrictToolRejectionError(error)) throw error;
			preferred = false;
			strictToolSessions.markExceeded(options?.sessionId);
			appendGoogleStrictToolFallbackDiagnostic(output, error);
			const fallback = prepareTranscript(model, context, options, true);
			payload.input = fallback.steps;
			payload.tools = fallback.tools;
			const fallbackChoice = planToolChoice(fallback);
			if (fallbackChoice) {
				payload.generation_config = { ...payload.generation_config, tool_choice: fallbackChoice };
			} else if (payload.generation_config) {
				const { tool_choice: _, ...rest } = payload.generation_config;
				if (Object.keys(rest).length > 0) payload.generation_config = rest;
				else delete payload.generation_config;
			}
		}
	}
}

async function* readPlanSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
	const reader = body.getReader();
	const sse = new SseDecoder();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			for (const { data } of done ? sse.end() : sse.push(value)) {
				if (!data || data === "[DONE]") continue;
				try {
					yield JSON.parse(data) as SseEvent;
				} catch (error) {
					// Only an unterminated frame can be cut short by EOF. A complete malformed event is a protocol error.
					if (!done) throw error;
				}
			}
			if (done) return;
		}
	} finally {
		// The terminal event need not coincide with EOF. Cancel unread bytes on early exit.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

async function readInteraction(
	source: AsyncIterable<SseEvent>,
	model: InteractionModel,
	events: AssistantMessageEventStream,
	output: AssistantMessage,
	options: GoogleInteractionsOptions | undefined,
	responseTier?: string,
	hopBaseUsage?: Usage,
	onModelStepStart?: () => void,
) {
	const steps = new InteractionSteps(events, output);
	const plan = model.provider === "google-ai-ultra";
	let completed = false;
	let interaction: Lifecycle | undefined;
	let usage: Interactions.Usage | undefined;
	let status: string | undefined;
	let token: string | undefined;
	let id: string | undefined;
	let tier: string | undefined;
	try {
		for await (const event of source) {
			const previousUsage = usage;
			const previousTier = tier;
			await options?.onProviderStreamEvent?.(event, model);
			switch (event.event_type) {
				case "interaction.created":
				case "interaction.completed":
					interaction = event.interaction;
					id = interaction.id;
					output.responseId = id;
					output.responseModel = interaction.model ?? output.responseModel;
					status = interaction.status;
					token = interaction.continuation_token ?? token;
					tier = interaction.service_tier ?? tier;
					usage = interaction.usage ?? usage;
					break;
				case "interaction.status_update":
					id = event.interaction_id;
					status = event.status;
					token = event.continuation_token ?? token;
					usage = event.usage ?? usage;
					break;
				case "step.start":
					if (isModelStep(event.step)) onModelStepStart?.();
					steps.start(event.index, structuredClone(event.step));
					break;
				case "step.delta":
					steps.delta(event.index, event.delta);
					usage = event.metadata?.total_usage ?? usage;
					break;
				case "step.stop":
					steps.stop(event.index);
					usage = event.usage ?? usage;
					break;
				case "error":
					output.rawStopReason = event.error?.code;
					throw new Error(event.error?.message ?? "Google Interactions stream returned an error");
			}
			if (usage && (usage !== previousUsage || tier !== previousTier)) {
				output.usage = buildUsage(model, usage, plan ? undefined : (tier ?? responseTier), hopBaseUsage);
			}
			options?.signal?.throwIfAborted();
			if (event.event_type === "interaction.completed") {
				completed = true;
				break;
			}
		}
	} catch (error) {
		// The SDK prefetches one frame. Closing its iterator can reject with a disconnect
		// from that extra read, even though the terminal event was already fully processed.
		if (!completed) throw error;
	}
	options?.signal?.throwIfAborted();
	if (!completed) throw new Error("Google Interactions stream ended before a terminal response event");
	const reason = stopReason(status);
	output.rawStopReason = status;
	if (reason === "error") {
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
	return { status, reason, id, token, usage, steps: steps.finish(interaction?.steps) };
}

export function fetchDeferred(
	model: Model<Api>,
	handle: DeferredHandle,
	options?: DeferredFetchOptions,
): AssistantMessageEventStream {
	return runStream(model, options?.signal, async (events, output) => {
		checkHandle(model, handle);
		const request = createInteractionClient(model, options);
		// The GET response can include the originally submitted steps. Filter those below.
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
		const reason = stopReason(interaction.status);
		if (reason === "error")
			throwFailedInteraction(output, interaction, interaction.status, `Google Interactions: ${interaction.status}`);
		const steps = new InteractionSteps(events, output);
		output.googleInteractionsReplay = replayMetadata(output, steps.finish(interaction.steps));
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
			events.push({ type: "done", reason, message: output });
		} catch (error) {
			output.stopReason = signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatProviderError(normalizeProviderError(error));
			events.push({ type: "error", reason: output.stopReason, error: output });
		}
	})();
	return events;
}

function createInteractionClient(model: InteractionModel, options?: ProviderRequestOptions<Model<Api>>) {
	const apiKey = resolveGoogleApiKey(model, options?.apiKey, options?.headers);
	if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
	let failedHeaders: Headers | undefined;
	let tier: string | undefined;
	const googleFetch = createGoogleFetch("Google Interactions", model, options, (headers) => {
		failedHeaders = headers;
	});
	const client = createGoogleClient(model, apiKey, options?.headers, options?.identity, async (input, init) => {
		const response = await googleFetch(input, init);
		tier = response.headers.get("x-gemini-service-tier") ?? undefined;
		return response;
	});
	// SDK retries are off: Pi's shared retry policy handles captured headers and provider limits.
	const sdkOptions: GoogleGenAIRequestOptions = { signal: options?.signal, retries: { strategy: "none" } };
	return {
		send: <T>(request: (sdk: typeof client, opts: GoogleGenAIRequestOptions) => Promise<T>) =>
			retryGoogleRequest(
				() => request(client, sdkOptions),
				model,
				{
					signal: options?.signal,
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
				},
				() => failedHeaders,
			),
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

function stopReason(status: string | undefined): "toolUse" | "stop" | "length" | "error" {
	switch (status) {
		case "requires_action":
			return "toolUse";
		case "completed":
			return "stop";
		case "incomplete":
		case "requires_continuation":
			return "length";
		default:
			return "error";
	}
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

interface IncompleteFallback {
	status: string | undefined;
	reason: "toolUse" | "stop" | "length" | "error";
	id: string | undefined;
	responseModel: string | undefined;
	usage: Usage;
	contentLength: number;
}

function hasVisibleReply(content: readonly AssistantMessage["content"][number][]): boolean {
	return content.some((block) => (block.type === "text" && block.text.length > 0) || block.type === "toolCall");
}

function planIncompleteRecovery(params: {
	model: InteractionModel;
	initialInputTokens: number | undefined;
	currentMaxOutput: number | undefined;
	explicitMaxOutput: number | undefined;
	extendedDefaultCap: boolean;
	outputTokens: number;
}): { nextMaxOutput: number; usesDefaultExtension: boolean } | undefined {
	const { model, initialInputTokens, currentMaxOutput, explicitMaxOutput, extendedDefaultCap, outputTokens } = params;
	if (initialInputTokens === undefined || currentMaxOutput === undefined) return undefined;
	let allowedMaxOutput: number;
	let usesDefaultExtension = false;
	if (explicitMaxOutput !== undefined) {
		allowedMaxOutput = explicitMaxOutput;
	} else if (currentMaxOutput < model.maxTokens) {
		allowedMaxOutput = model.maxTokens;
	} else if (!extendedDefaultCap) {
		allowedMaxOutput = model.maxTokens * 2;
		usesDefaultExtension = true;
	} else {
		return undefined;
	}
	const windowLimit =
		model.contextWindow > 0 ? Math.min(model.contextWindow, MAX_LONG_DECODE_TOKENS) : MAX_LONG_DECODE_TOKENS;
	const exactContextRoom = Math.max(0, windowLimit - initialInputTokens);
	const nextMaxOutput = Math.min(allowedMaxOutput, exactContextRoom);
	if (nextMaxOutput <= Math.max(currentMaxOutput, outputTokens)) return undefined;
	return { nextMaxOutput, usesDefaultExtension };
}

function canFallbackIncompleteRecovery(
	error: unknown,
	signal: AbortSignal | undefined,
	output: AssistantMessage,
	contentLength: number,
	hopStartedModelStep: boolean,
): boolean {
	if (signal?.aborted || hopStartedModelStep || output.content.length > contentLength) return false;
	const errorMessage = formatProviderError(normalizeProviderError(error));
	return !isContextOverflow({ ...output, stopReason: "error", errorMessage });
}

function restoreIncompleteFallback(output: AssistantMessage, fallback: IncompleteFallback): void {
	output.rawStopReason = fallback.status;
	output.responseId = fallback.id;
	output.responseModel = fallback.responseModel;
	output.usage = fallback.usage;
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

const REJECTED_PREVIOUS_INTERACTION_400_PATTERN =
	/previous_interaction_id\s+must\s+point\s+to|cannot\s+continue\s+from\s+an?\s+[\w-]+\s+(?:or\s+[\w-]+\s+)?interaction|previous[_\s]+interaction[_\s]+id\b[^.\n"]*?\bnot\s+found/i;

function isRejectedPreviousId(error: unknown): boolean {
	const norm = normalizeProviderError(error);
	if (norm.status === 404) return true;
	if (norm.status !== 400) return false;
	return REJECTED_PREVIOUS_INTERACTION_400_PATTERN.test(`${norm.message}\n${norm.body ?? ""}`);
}

function valuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
		return false;
	}
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!valuesEqual(left[i], right[i])) return false;
		}
		return true;
	}
	const leftRecord = left as Record<string, unknown>;
	const rightRecord = right as Record<string, unknown>;
	let definedLeftCount = 0;
	for (const key of Object.keys(leftRecord)) {
		const value = leftRecord[key];
		if (value === undefined) continue;
		definedLeftCount++;
		if (!Object.hasOwn(rightRecord, key) || !valuesEqual(value, rightRecord[key])) return false;
	}
	let definedRightCount = 0;
	for (const key of Object.keys(rightRecord)) {
		if (rightRecord[key] !== undefined) definedRightCount++;
	}
	return definedLeftCount === definedRightCount;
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
