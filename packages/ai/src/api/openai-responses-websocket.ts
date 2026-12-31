import type OpenAI from "openai";
import { APIConnectionError, APIError, APIUserAbortError } from "openai/error";
import type { ResponsesStreamMessage } from "openai/resources/responses/internal-base.js";
import type {
	ResponseCreatedEvent,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseStreamEvent,
	ResponsesServerEvent,
} from "openai/resources/responses/responses.js";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	StreamOptions,
	TranscriptContext,
	UserMessage,
} from "../types.ts";
import { providerRetryDisabled } from "../utils/error-body.ts";
import { normalizeContext } from "../utils/transcript.ts";
import { CLOUDFLARE_AI_GATEWAY_OPENAI_URL_PATTERN } from "./cloudflare.ts";
import type { OpenAIResponsesOptions } from "./openai-responses.ts";
import {
	computeReasoningPrefixHashes,
	convertResponsesMessages,
	OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
	type OpenAIResponsesStreamOptions,
	processResponsesStream,
} from "./openai-responses-shared.ts";
import {
	isSteeringEvent,
	matchPendingSteering,
	type PendingSteering,
	ResponsesSteering,
} from "./openai-responses-steering.ts";

import {
	createWebSocketCloseError,
	decodeSyncWebSocketPayload,
	type NativeResponsesWS,
	WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE,
} from "./openai-responses-websocket-native.ts";
import {
	buildWebSocketContinuationBody,
	type ConnectionOptions,
	type ContinuationSnapshot,
	clearContinuation,
	DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
	OpenAIResponsesWebSocketServerError,
	type ResponsesWebSocketLease,
	ResponsesWebSocketPool,
	ResponsesWebSocketProtocolError,
	ReusedWebSocketDisconnected,
	recordWebSocketContinuationState,
	wrapOpenAITransportError,
} from "./openai-responses-websocket-pool.ts";

export {
	NativeResponsesWS,
	WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE,
	WebSocketCloseError,
} from "./openai-responses-websocket-native.ts";
export {
	buildWebSocketContinuationBody,
	DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
	OpenAIResponsesWebSocketServerError,
	type PooledResponsesWebSocketConnection,
	type ResponsesWebSocketContinuationState,
	type ResponsesWebSocketLease,
	ResponsesWebSocketPool,
	ResponsesWebSocketProtocolError,
	ReusedWebSocketDisconnected,
	recordWebSocketContinuationState,
	SESSION_WEBSOCKET_IDLE_TTL_MS,
	SESSION_WEBSOCKET_MAX_AGE_MS,
	WebSocketOpenDeferred,
} from "./openai-responses-websocket-pool.ts";

const WEBSOCKET_STRIPPED_HEADERS = new Set(["accept", "content-type", "x-stainless-retry-count"]);
/** Replaying on the conversation socket replaces its last response even without a previous_response_id. */
export function isResponsesReplay(options?: StreamOptions): boolean {
	return Boolean(options?.disableContinuation === true || options?.cacheWarm === true || options?.providerSummary);
}
function hasResponseId(value: string | null | undefined): value is string {
	return value !== undefined && value !== null && value !== "";
}

type WireEvent = ResponsesServerEvent & Record<string, unknown>;
// ResponsesWSBase validates an object with an own string type. Codex also sends
// events outside the SDK union, so preserve all additional wire fields.
function isWireEvent(event: unknown): event is WireEvent {
	return isRecord(event) && typeof event.type === "string";
}

function checkAborted(signal?: AbortSignal): void {
	if (signal?.aborted === true) {
		throw new Error("Request was aborted");
	}
}

type FrameIterator = AsyncIterator<ResponsesStreamMessage, void>;
type FrameResult = IteratorResult<ResponsesStreamMessage, void>;
function createFrameReader(
	ws: NativeResponsesWS,
	iterator: FrameIterator,
	signal?: AbortSignal,
	idleTimeoutMs?: number,
) {
	let abortReject: ((error: Error) => void) | undefined;
	const onAbort = () => {
		abortReject?.(new Error("Request was aborted"));
	};
	signal?.addEventListener("abort", onAbort);

	let timeout: ReturnType<typeof setTimeout> | undefined;
	const onIdle = () => {
		timeout = undefined;
		// A consumer processing a yielded message is not waiting for the server.
		const reject = abortReject;
		if (!reject) {
			return;
		}
		ws.dispose(1000, "idle_timeout");
		reject(new Error(`WebSocket idle timeout after ${String(idleTimeoutMs)}ms`));
	};
	const nextMessage = (): Promise<FrameResult> => {
		const nextPromise = iterator.next();
		if (!signal && !(idleTimeoutMs !== undefined && idleTimeoutMs > 0)) {
			return nextPromise;
		}
		return new Promise<FrameResult>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) {
					return;
				}
				settled = true;
				abortReject = undefined;
				if (timeout?.refresh) {
					timeout.unref();
				} else if (timeout) {
					clearTimeout(timeout);
					timeout = undefined;
				}
				fn();
			};
			abortReject = (err) => finish(() => reject(err));
			if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
				if (timeout) {
					timeout.refresh().ref();
				} else {
					timeout = setTimeout(onIdle, idleTimeoutMs);
				}
			}
			void nextPromise
				.then((result) => finish(() => resolve(result)))
				.catch((error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))));
		});
	};
	const close = async () => {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", onAbort);
		await iterator.return?.();
	};
	return { nextMessage, close };
}

function closedFrame(
	ws: NativeResponsesWS,
	item: Extract<ResponsesStreamMessage, { type: "close" }>,
	disconnected: (error: Error) => Error,
): Error {
	const raw = ws.socket.lastCloseEvent;
	const error = createWebSocketCloseError(raw?.code ?? item.code, raw?.reason ?? item.reason, raw?.wasClean);
	// A full replay cannot fix a frame that already exceeded the server's limit.
	return error.code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE ? error : disconnected(error);
}

function socketFrame(
	item: ResponsesStreamMessage,
	ws: NativeResponsesWS,
	disconnected: (error: Error) => Error,
): WireEvent | undefined {
	if (item.type === "message" && isWireEvent(item.message)) {
		return item.message;
	}
	if (item.type === "raw") {
		const payload = decodeSyncWebSocketPayload(item.data) ?? null;
		throw new ResponsesWebSocketProtocolError("Invalid WebSocket JSON payload", { payload });
	}
	if (item.type === "error") {
		const err = item.error;
		// ResponsesWSBase routes `{ type: "error", ... }` wire frames through `WebSocketError.error`
		// instead of `{ type: "message" }`. Yield the wire event so callers parse server error codes.
		if (err.error && isWireEvent(err.error)) {
			return err.error;
		}
		throw err.cause instanceof Error ? disconnected(err.cause) : err;
	}
	if (item.type === "close") {
		throw closedFrame(ws, item, disconnected);
	}
	return undefined;
}
/**
 * Send one `response.create` event over a `NativeResponsesWS` (SDK `ResponsesWSBase`) and yield
 * parsed server events. The response owner stops reading at the last terminal event:
 * a steered response may be followed by more control events and another response.
 */
export async function* streamResponsesWebSocketTurn(
	ws: NativeResponsesWS,
	requestPayload: Record<string, unknown>,
	options?: { signal?: AbortSignal; idleTimeoutMs?: number; reconnect?: boolean },
): AsyncGenerator<ResponsesServerEvent & Record<string, unknown>> {
	const signal = options?.signal;
	checkAborted(signal);
	const iterator: FrameIterator = ws.stream();
	let reconnect = options?.reconnect === true;
	const disconnected = (cause: Error) =>
		reconnect ? new ReusedWebSocketDisconnected({ message: cause.message, cause }) : cause;
	const reader = createFrameReader(ws, iterator, signal, options?.idleTimeoutMs);
	try {
		// Send the full Responses create payload verbatim over the SDK WebSocket transport.
		ws.send({ type: "response.create", ...requestPayload });

		while (true) {
			checkAborted(signal);
			const step = await reader.nextMessage();
			if (step.done === true) {
				break;
			}
			checkAborted(signal);
			const event = socketFrame(step.value, ws, disconnected);
			if (!event) {
				continue;
			}
			reconnect = false;
			yield event;
			if (step.value.type === "error") {
				return;
			}
		}
		throw new Error("WebSocket stream closed before response.completed");
	} finally {
		await reader.close();
	}
}

// ============================================================================
// OpenAI Responses WebSocket transport (direct and Cloudflare AI Gateway)
// ============================================================================

const openaiWebSocketPool = new ResponsesWebSocketPool();

export function closeOpenAIResponsesWebSocketSessions(sessionId?: string): void {
	openaiWebSocketPool.closeConnections(sessionId);
}

export function resetOpenAIResponsesWebSocketStateForTests(sessionId?: string): void {
	openaiWebSocketPool.closeConnections(sessionId, "test_reset");
}

function toWebSocketUrl(httpUrl: string): string {
	const parsed = new URL(httpUrl);
	if (parsed.protocol === "https:") {
		parsed.protocol = "wss:";
	} else if (parsed.protocol === "http:") {
		parsed.protocol = "ws:";
	}
	return parsed.toString();
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function serverMessage(
	event: Record<string, unknown>,
	nested: Record<string, unknown>,
	code: string | undefined,
): string {
	return (
		stringValue(nested.message) ??
		stringValue(event.message) ??
		(code !== undefined && code !== "" ? code : "WebSocket error event")
	);
}

function extractServerError(event: Record<string, unknown>): OpenAIResponsesWebSocketServerError {
	const status = typeof event.status === "number" ? event.status : undefined;
	const nested = isRecord(event.error) ? event.error : {};
	const code = stringValue(nested.code) ?? stringValue(event.code);
	const message = serverMessage(event, nested, code);
	const payload: NonNullable<OpenAIResponsesWebSocketServerError["errorPayload"]> = { message };
	if (code !== undefined && code !== "") {
		payload.code = code;
	}
	if (typeof nested.type === "string") {
		payload.type = nested.type;
	}
	if (typeof nested.param === "string") {
		payload.param = nested.param;
	}
	const headers = sanitizeServerHeaders(event.headers);
	if (headers) {
		payload.headers = headers;
	}
	return new OpenAIResponsesWebSocketServerError(message, {
		status,
		code,
		errorPayload: payload,
		retryDisabled: providerRetryDisabled(event),
	});
}

function sanitizeServerHeaders(raw: unknown): Record<string, string> | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return undefined;
	}
	const validator = new Headers();
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(raw)) {
		if (typeof value !== "string") {
			continue;
		}
		try {
			validator.append(name, value);
			headers[name] = value;
		} catch {
			// Malformed header pairs are ignored so they cannot mask the server error.
		}
	}
	return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Normalize an `OpenAIResponsesWebSocketServerError` with an HTTP-like status into an OpenAI SDK
 * `APIError` so `retryProviderRequest` and `formatProviderError` treat it identically to HTTP SSE.
 */
export function toOpenAIResponsesApiError(error: OpenAIResponsesWebSocketServerError): Error {
	if (error.status === undefined) {
		return error;
	}
	const headers = new Headers();
	const rawHeaders: unknown = error.errorPayload?.headers;
	if (rawHeaders !== null && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)) {
		for (const [name, value] of Object.entries(rawHeaders)) {
			if (typeof value !== "string") {
				continue;
			}
			try {
				headers.append(name, value);
			} catch {
				// Malformed header pairs are ignored so they cannot mask the server error.
			}
		}
	}
	if (error.retryDisabled) {
		headers.set("x-should-retry", "false");
	}
	return APIError.generate(
		error.status,
		{ error: error.errorPayload ?? { message: error.message } },
		error.message,
		headers,
	);
}

type OpenAIResponsesWebSocketRoute = Pick<ConnectionOptions, "url" | "headers" | "identity"> & {
	client: OpenAI;
	supportsSteering: boolean;
};

function upgradeHeaders(headers: Headers, gateway: boolean): Record<string, string> | undefined {
	if (gateway) {
		// WebSockets only use the default BYOK key; a named alias must stay on HTTP.
		// https://developers.cloudflare.com/ai-gateway/usage/websockets-api/realtime-api/#openai-responses-api
		const alias = headers.get("cf-aig-byok-alias");
		if (alias !== null && alias !== "default") {
			return undefined;
		}
		headers.delete("cf-aig-byok-alias");
	}
	const wsHeaders: Record<string, string> = {};
	for (const [name, value] of headers) {
		if (!WEBSOCKET_STRIPPED_HEADERS.has(name)) {
			wsHeaders[name] = value;
		}
	}
	return wsHeaders;
}
function routeSupportsSteering(url: string, headers: Record<string, string>, gateway: boolean): boolean {
	// Sign in with ChatGPT supports connection-local continuation, but does not document steering.
	return gateway || (url === "https://api.openai.com/v1/responses" && /^Bearer sk-/i.test(headers.authorization));
}

/** Resolve the upgrade once, keeping requests that need HTTP off the socket pool. */
export async function prepareOpenAIResponsesWebSocket(
	client: OpenAI,
	model: Model<"openai-responses">,
	options?: OpenAIResponsesOptions,
): Promise<OpenAIResponsesWebSocketRoute | undefined> {
	const gateway = CLOUDFLARE_AI_GATEWAY_OPENAI_URL_PATTERN.test(model.baseUrl);
	if (model.provider !== "openai" && !(model.provider === "cloudflare-ai-gateway" && gateway)) {
		return undefined;
	}
	if (options?.signal?.aborted === true) {
		throw new APIUserAbortError();
	}

	// Resolve auth, org/project env vars, default headers, and explicit null suppressions via the SDK.
	const { req, url } = await client.buildRequest({
		method: "get",
		path: "/responses",
		headers: options?.getPayloadHeaders?.(),
		...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
	});
	const wsHeaders = upgradeHeaders(req.headers, gateway);
	if (!wsHeaders) {
		return undefined;
	}
	const wsUrl = toWebSocketUrl(url);
	const identity = JSON.stringify([wsUrl, Object.entries(wsHeaders).sort(([a], [b]) => a.localeCompare(b))]);
	const supportsSteering = routeSupportsSteering(url, wsHeaders, gateway);
	return { client, url: wsUrl, headers: wsHeaders, identity, supportsSteering };
}
interface TurnRun {
	context: TranscriptContext;
	stream: AssistantMessageEventStream;
	streamOptions: OpenAIResponsesStreamOptions;
	onStart: () => void;
	onSteered: (messages: UserMessage[], responseId: string) => AssistantMessage;
}

type RequestParams = ResponseCreateParamsStreaming & { multi_agent?: unknown; generate?: boolean };
function requestBodyFor({ stream: _stream, background: _background, ...body }: RequestParams) {
	return body;
}
type RequestBody = ReturnType<typeof requestBodyFor>;
type BeforeTools = ReturnType<typeof matchPendingSteering>;
interface PreparedTurn {
	body: RequestBody;
	effectiveInput: RequestBody["input"];
	queued?: PendingSteering;
	beforeTools?: BeforeTools;
	snapshot?: ContinuationSnapshot;
}

function previousResponse(lease: ResponsesWebSocketLease) {
	const previous = lease.entry?.continuation;
	if (previous?.pending && previous.pending.id === lease.ws.lastFailedSteerId) {
		previous.pending = undefined;
	}
	return previous;
}

function prepareTurn(
	lease: ResponsesWebSocketLease,
	fullBody: RequestBody,
	incremental: boolean,
	context: TranscriptContext,
): PreparedTurn | undefined {
	const previous = previousResponse(lease);
	const continuation = buildWebSocketContinuationBody(lease.entry, fullBody, incremental);
	const { body, snapshot, isDelta } = continuation;
	const queued = previous?.pending;
	const effectiveInput = fullBody.input;
	if (!queued) {
		return { body, snapshot, effectiveInput };
	}
	if (!isDelta || !Array.isArray(body.input) || !Array.isArray(effectiveInput)) {
		return undefined;
	}
	const delta = body.input;
	const beforeTools = matchPendingSteering(queued, previous.responseId, delta, context);
	if (!beforeTools) {
		return undefined;
	}
	const input = delta.slice();
	input.splice(beforeTools.offset, queued.input.length);
	return {
		body: { ...body, input },
		snapshot,
		queued,
		beforeTools,
		effectiveInput: [...effectiveInput.slice(0, effectiveInput.length - delta.length), ...queued.input, ...input],
	};
}

function supportsSteerInput(params: RequestBody): boolean {
	const otherContext = Boolean(params.conversation) || Boolean(params.multi_agent);
	return (
		/^gpt-6(?:[.-]|$)/.test(params.model ?? "") &&
		!otherContext &&
		params.generate !== false &&
		params.context_management?.some((entry) => entry.type === "compaction") !== true
	);
}

function terminal(event: ResponsesServerEvent): boolean {
	return (
		event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed"
	);
}

type ResponseSource = ReturnType<typeof streamResponsesWebSocketTurn>;
type SteeringEvent = Parameters<ResponsesSteering["observe"]>[0];
// The Responses SDK separates the WebSocket and SSE unions, although all
// ordinary response payloads are consumed by the same stream assembler.
function isResponseData(event: ResponsesServerEvent): event is ResponsesServerEvent & ResponseStreamEvent {
	return event.type !== "error" && !isSteeringEvent(event);
}

class TurnState {
	started = false;
	pendingTools?: PendingSteering;
	steering?: ResponsesSteering;
	frames?: ResponseSource;
	start(run: TurnRun): void {
		if (!this.started) {
			this.started = true;
			run.onStart();
		}
	}
	observe(event: SteeringEvent): void {
		this.pendingTools = this.steering?.observe(event);
	}

	async release(lease: ResponsesWebSocketLease, keepConnection: boolean, signal?: AbortSignal): Promise<void> {
		try {
			this.steering?.restore();
		} finally {
			try {
				await this.frames?.return(undefined);
			} finally {
				if (!keepConnection && lease.entry) {
					clearContinuation(lease.entry);
				}
				lease.release({ keep: keepConnection && signal?.aborted !== true });
			}
		}
	}
}

function shouldPropagate(error: unknown, signal?: AbortSignal): boolean {
	return (
		signal?.aborted === true ||
		error instanceof OpenAIResponsesWebSocketServerError ||
		error instanceof ResponsesWebSocketProtocolError
	);
}

function turnReader(
	source: ResponseSource,
	state: TurnState,
	turn: PreparedTurn,
	options: OpenAIResponsesOptions,
	model: Model<"openai-responses">,
) {
	const control = async (event: SteeringEvent) => {
		await options.onProviderStreamEvent?.(event, model);
		if (
			!state.started &&
			turn.beforeTools &&
			event.type === "response.steer.failed" &&
			event.steer.id === turn.queued?.id
		) {
			throw new ReusedWebSocketDisconnected({ message: "OpenAI rejected pending steering before continuation" });
		}
		state.observe(event);
	};
	const next = async () => {
		const step = await source.next();
		if (step.done === true) {
			throw new Error("WebSocket stream closed before response.completed");
		}
		if (step.value.type === "error") {
			throw extractServerError(step.value);
		}
		return step.value;
	};
	const successor = async (): Promise<ResponseCreatedEvent | undefined | null> => {
		while (state.steering?.outstanding === true) {
			let event: ResponsesServerEvent;
			try {
				event = await next();
			} catch (error) {
				// A finished response is usable even when the socket dies waiting for the
				// successor. Abandon that lane and let ordinary delivery carry the saved input.
				if (shouldPropagate(error, options.signal)) {
					throw error;
				}
				return null;
			}
			if (isSteeringEvent(event)) {
				await control(event);
				continue;
			}
			if (event.type === "response.created") {
				return event;
			}
			await options.onProviderStreamEvent?.(event, model);
		}
		return undefined;
	};
	return { next, control, successor };
}

function responseEvents(reader: ReturnType<typeof turnReader>, state: TurnState, run: TurnRun) {
	// A fresh assembler per response keeps output indices, signatures, usage and clock items local.
	return async function* (first?: ResponseCreatedEvent): AsyncGenerator<ResponseStreamEvent> {
		let event: ResponsesServerEvent = first ?? (await reader.next());
		while (true) {
			if (isSteeringEvent(event)) {
				await reader.control(event);
			} else if (isResponseData(event)) {
				state.start(run);
				if (event.type === "response.created") {
					state.steering?.start(event.response.id);
				}
				if (terminal(event)) {
					state.steering?.stopListening();
				}
				yield event;
			}
			event = await reader.next();
		}
	};
}

interface TurnContext {
	model: Model<"openai-responses">;
	options: OpenAIResponsesOptions;
	run: TurnRun;
	fullBody: RequestBody;
	incremental: boolean;
}

async function processTurn(
	context: TurnContext,
	turn: PreparedTurn,
	initialOutput: AssistantMessage,
	state: TurnState,
	connection: { lease: ResponsesWebSocketLease; source: ResponseSource },
): Promise<boolean> {
	const { lease, source } = connection;
	const { model, options, run, fullBody, incremental } = context;
	const { steering } = state;
	let output = initialOutput;
	let { effectiveInput } = turn;

	function saveContinuation(responseItems: ResponseInput): void {
		if (hasResponseId(output.responseId) && lease.entry) {
			recordWebSocketContinuationState(
				lease.entry,
				{ ...fullBody, input: effectiveInput },
				output.responseId,
				responseItems,
				state.pendingTools,
				// Steering rebuilds the input. A payload hook may still own and edit nested values.
				!options.onPayload && effectiveInput === fullBody.input ? turn.snapshot : undefined,
			);
		}
	}

	function finishResponse(first: ResponseCreatedEvent | undefined): boolean {
		if (!first && (!incremental || !lease.entry || !hasResponseId(output.responseId))) {
			return true;
		}
		const responseItems = convertResponsesMessages(
			model,
			normalizeContext({ messages: [output] }),
			OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
			{
				grammarToolInputProperties: run.streamOptions.grammarToolInputProperties,
				hostedClock: output.providerThinkingLevel === "persistent" ? "output" : false,
			},
		);
		if (!first || !steering) {
			saveContinuation(responseItems);
			return true;
		}
		const submission = steering.commit(first.response.previous_response_id);
		output.openaiResponsesReplay ??= { contentLength: output.content.length, timingItems: [] };
		output.openaiResponsesReplay.automaticSuccessor = first.response.id;
		output = run.onSteered(submission.messages, first.response.id);
		if (Array.isArray(effectiveInput)) {
			effectiveInput = [...effectiveInput, ...responseItems, ...submission.input];
		}
		return false;
	}

	const reader = turnReader(source, state, turn, options, model);
	const events = responseEvents(reader, state, run);
	let first: ResponseCreatedEvent | undefined;
	while (true) {
		await processResponsesStream(events(first), output, run.stream, model, {
			...run.streamOptions,
			steering: Boolean(steering),
			getReasoningPrefixHashes: () => computeReasoningPrefixHashes(effectiveInput),
		});
		if (!first && turn.beforeTools) {
			output.openaiResponsesReplay ??= { contentLength: output.content.length, timingItems: [] };
			output.openaiResponsesReplay.steeringBeforeTools = turn.beforeTools;
		}
		const successor = await reader.successor();
		if (successor === null) {
			return false;
		}
		first = successor;
		if (finishResponse(first)) {
			return true;
		}
	}
}

function shouldDeferOpen(state: TurnState, failure: Error): boolean {
	return !state.started && failure instanceof APIConnectionError && !(failure instanceof ReusedWebSocketDisconnected);
}

function connectionPlan(
	route: OpenAIResponsesWebSocketRoute,
	options: OpenAIResponsesOptions,
	run: TurnRun,
	params: ResponseCreateParamsStreaming,
) {
	const replay = isResponsesReplay(options);
	const sessionId = replay
		? undefined
		: (options.connectionKey ?? (options.cacheRetention === "none" ? undefined : options.sessionId));
	const connectTimeoutMs = options.websocketConnectTimeoutMs ?? DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS;
	const idleTimeoutMs = options.timeoutMs ?? route.client.timeout;

	const acquire = () =>
		openaiWebSocketPool
			.acquire({
				...route,
				stream: run.stream,
				sessionId,
				signal: options.signal,
				connectTimeoutMs,
				maxRetries: options.maxRetries,
				env: options.env,
			})
			.catch((error: unknown) => {
				throw wrapOpenAITransportError(error, options.signal);
			});

	const fullBody = requestBodyFor(params);
	// A caller-supplied parent has history outside Pi's input and cannot seed an exact-prefix delta.
	const incremental = options.transport !== "websocket" && !replay && !hasResponseId(params.previous_response_id);
	return { acquire, replay, sessionId, connectTimeoutMs, idleTimeoutMs, fullBody, incremental };
}

function turnSource(
	lease: ResponsesWebSocketLease,
	turn: PreparedTurn,
	context: TurnContext,
	idleTimeoutMs: number,
): ResponseSource {
	const { options, fullBody } = context;
	return streamResponsesWebSocketTurn(lease.ws, turn.body, {
		signal: options.signal,
		idleTimeoutMs,
		reconnect: lease.reused && !hasResponseId(fullBody.previous_response_id) && options.maxRetries !== 0,
	});
}

export async function processOpenAIResponsesWebSocket(
	route: OpenAIResponsesWebSocketRoute,
	params: ResponseCreateParamsStreaming,
	model: Model<"openai-responses">,
	output: AssistantMessage,
	options: OpenAIResponsesOptions,
	run: TurnRun,
): Promise<void> {
	if (options.signal?.aborted === true) {
		throw new APIUserAbortError();
	}
	const { acquire, replay, sessionId, connectTimeoutMs, idleTimeoutMs, fullBody, incremental } = connectionPlan(
		route,
		options,
		run,
		params,
	);
	let lease = await acquire();
	let keepConnection = false;
	const state = new TurnState();
	const context = { model, options, run, fullBody, incremental };
	try {
		let turn = prepareTurn(lease, fullBody, incremental, run.context);
		if (!turn) {
			// A changed prefix, withdrawn user message or missing result cannot consume this reservation.
			lease.release();
			lease = await acquire();
			turn = { body: fullBody, effectiveInput: fullBody.input };
		}
		if (lease.entry) {
			clearContinuation(lease.entry);
		}
		state.steering = beginSteering(context, lease, route.supportsSteering, replay);
		const source = turnSource(lease, turn, context, idleTimeoutMs);
		state.frames = source;
		keepConnection = await processTurn(context, turn, output, state, { lease, source });
	} catch (error) {
		const failure = wrapOpenAITransportError(error, options.signal);
		if (shouldDeferOpen(state, failure)) {
			openaiWebSocketPool.deferOpen(sessionId, route.url, route.identity, connectTimeoutMs);
		}
		throw failure;
	} finally {
		await state.release(lease, keepConnection, options.signal);
	}
}

function beginSteering(
	context: TurnContext,
	lease: ResponsesWebSocketLease,
	supportsSteering: boolean,
	replay: boolean,
): ResponsesSteering | undefined {
	const { model, options, fullBody } = context;
	if (supportsSteering && options.steering && !replay && supportsSteerInput(fullBody)) {
		return new ResponsesSteering(options.steering, model, lease.ws, options.signal);
	}
	return undefined;
}
