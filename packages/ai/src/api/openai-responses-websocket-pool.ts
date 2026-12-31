import OpenAI from "openai";
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai/error";
import type { ResponseInput } from "openai/resources/responses/responses.js";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type { AssistantMessageEventStream, ProviderEnv } from "../types.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import type { PendingSteering } from "./openai-responses-steering.ts";
import { NativeResponsesWS, waitForResponsesWSOpen } from "./openai-responses-websocket-native.ts";
export const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
export const SESSION_WEBSOCKET_IDLE_TTL_MS = 5 * 60 * 1000;
// OpenAI closes Responses WebSocket connections after 60 minutes, even mid-response.
// Rotate at 45 minutes to leave a 15-minute margin for long responses.
export const SESSION_WEBSOCKET_MAX_AGE_MS = 45 * 60 * 1000;
export class ResponsesWebSocketProtocolError extends Error {
	readonly payload?: string | null;

	constructor(message: string, options?: { cause?: unknown; payload?: string | null }) {
		super(message, { cause: options?.cause });
		this.name = "ResponsesWebSocketProtocolError";
		this.payload = options?.payload;
	}
}

interface ServerErrorPayload {
	code?: string;
	message?: string;
	type?: string;
	param?: string;
	headers?: Record<string, string>;
}

export class OpenAIResponsesWebSocketServerError extends Error {
	readonly status?: number;
	readonly code?: string;
	readonly errorPayload?: ServerErrorPayload;
	readonly retryDisabled: boolean;

	constructor(
		message: string,
		options?: { status?: number; code?: string; errorPayload?: ServerErrorPayload; retryDisabled?: boolean },
	) {
		super(message);
		this.name = "OpenAIResponsesWebSocketServerError";
		this.status = options?.status;
		this.code = options?.code;
		this.errorPayload = options?.errorPayload;
		this.retryDisabled = options?.retryDisabled ?? false;
	}
}

export interface ResponsesWebSocketContinuationState {
	requestKey: string;
	baselineItems: string[];
	responseId: string;
	pending?: PendingSteering;
}

export interface PooledResponsesWebSocketConnection {
	ws: NativeResponsesWS;
	identity: string;
	sessionId?: string;
	createdAt: number;
	occupancy: { kind: "leased" } | { kind: "idle"; timer: ReturnType<typeof setTimeout> };
	continuation?: ResponsesWebSocketContinuationState;
}

export interface ResponsesWebSocketLease {
	ws: NativeResponsesWS;
	entry?: PooledResponsesWebSocketConnection;
	reused: boolean;
	release: (options?: { keep?: boolean }) => void;
}

export interface ContinuationSnapshot {
	requestKey: string;
	serializedInput: readonly string[];
}

function matchesBaseline(items: readonly string[], baseline: readonly string[]): boolean {
	return items.length >= baseline.length && baseline.every((item, index) => item === items[index]);
}

function compareSettings(
	continuation: ResponsesWebSocketContinuationState,
	settings: Record<string, unknown>,
	input: unknown[],
) {
	// A pending steer explicitly takes the new request's settings, on the same model and prefix.
	const requestKey = continuation.pending ? undefined : JSON.stringify(settings);
	const settingsMatch = continuation.pending
		? continuation.pending.model === settings.model
		: requestKey === continuation.requestKey;
	const serializedInput = input.map((item) => JSON.stringify(item));
	const snapshot = requestKey === undefined ? undefined : { requestKey, serializedInput };
	return { settingsMatch, snapshot, serializedInput };
}

/**
 * Build an incremental `previous_response_id` payload when the current request extends the
 * connection's previous request and output items without changing the prefix.
 */
export function buildWebSocketContinuationBody<TBody extends Record<string, unknown>>(
	entry: PooledResponsesWebSocketConnection | undefined,
	fullBody: TBody,
	enabled: boolean,
): { body: TBody; isDelta: boolean; snapshot?: ContinuationSnapshot } {
	const continuation = entry?.continuation;
	if (!enabled || !continuation || continuation.responseId === "") {
		return { body: fullBody, isDelta: false };
	}

	// The context window clamp can change this limit as history grows. It only applies to the
	// new response (#12444), so ignore it for the comparison but keep it on the wire.
	const { input, previous_response_id: existingPrev, max_output_tokens: _maxOutputTokens, ...rest } = fullBody;
	if (Boolean(existingPrev) || Boolean(rest.conversation) || !Array.isArray(input)) {
		clearContinuation(entry);
		return { body: fullBody, isDelta: false };
	}

	const { settingsMatch, snapshot, serializedInput } = compareSettings(continuation, rest, input);
	if (!settingsMatch || !matchesBaseline(serializedInput, continuation.baselineItems)) {
		clearContinuation(entry);
		return { body: fullBody, isDelta: false, snapshot };
	}

	return {
		body: {
			...fullBody,
			previous_response_id: continuation.responseId,
			input: input.slice(continuation.baselineItems.length),
		},
		isDelta: true,
		snapshot,
	};
}

const TOOL_RESULT_ITEM_TYPES = new Set<string | null | undefined>([
	"function_call_output",
	"custom_tool_call_output",
	"video_metadata_call_output",
	"video_read_call_output",
]);

/** Save the completed turn's request and output items on a pooled connection for delta replay. */
export function recordWebSocketContinuationState(
	entry: PooledResponsesWebSocketConnection | undefined,
	fullBody: Record<string, unknown>,
	responseId: string,
	responseItems: ResponseInput,
	pending?: PendingSteering,
	snapshot?: ContinuationSnapshot,
): void {
	if (!entry) {
		return;
	}
	const { input, previous_response_id: _prev, max_output_tokens: _maxOutputTokens, ...rest } = fullBody;
	if (!Array.isArray(input)) {
		return;
	}
	// Converting the assistant reply alone synthesizes results the server hasn't seen yet.
	const serverOutput = responseItems.filter((item) => !TOOL_RESULT_ITEM_TYPES.has(item.type));
	const requestInput: unknown[] = input;
	const continuation = {
		requestKey: snapshot?.requestKey ?? JSON.stringify(rest),
		baselineItems: snapshot
			? [...snapshot.serializedInput, ...serverOutput.map((item) => JSON.stringify(item))]
			: [...requestInput, ...serverOutput].map((item) => JSON.stringify(item)),
		responseId,
		pending,
	};
	Object.assign(entry, { continuation });
}

function createResponsesWSClient(baseUrl: string): OpenAI {
	const httpBase = baseUrl
		.replace(/^wss:/i, "https:")
		.replace(/^ws:/i, "http:")
		.replace(/\/responses\/?$/i, "");
	return new OpenAI({
		apiKey: "responses-ws",
		baseURL: httpBase,
		dangerouslyAllowBrowser: true,
	});
}

export interface ConnectionOptions {
	stream?: AssistantMessageEventStream;
	sessionId?: string;
	identity: string;
	client?: OpenAI;
	url: string;
	headers: Record<string, string>;
	signal?: AbortSignal;
	connectTimeoutMs?: number;
	maxRetries?: number;
	env?: ProviderEnv;
}

/** An earlier open failed. Use HTTP without reporting a new transport failure. */
export class WebSocketOpenDeferred extends APIConnectionError {}

/** The pooled socket failed before its first frame. Rebuild from full input without deferring the next open. */
export class ReusedWebSocketDisconnected extends APIConnectionError {}

function isSession(id: string | undefined): id is string {
	return id !== undefined && id !== "";
}
function unrefIdleTimer(timer: ReturnType<typeof setTimeout> | number): void {
	if (typeof timer !== "number") {
		timer.unref();
	}
}
export function clearContinuation(connection: PooledResponsesWebSocketConnection): void {
	Object.assign(connection, { continuation: undefined });
}

function routeKey(url: string, identity: string): string {
	return JSON.stringify([url, identity]);
}

/** Session-scoped WebSockets for `openai-responses` and `openai-codex-responses`. */
export class ResponsesWebSocketPool {
	private readonly _sessions = new Map<string, Map<string, PooledResponsesWebSocketConnection>>();
	private readonly _pending = new Map<string, Set<AbortController>>();
	private readonly _retryAfter = new Map<string, Map<string, number>>();
	private readonly _cleanupCloseReason: string;

	constructor(options?: { cleanupCloseReason?: string }) {
		this._cleanupCloseReason = options?.cleanupCloseReason ?? "session_cleanup";
		registerSessionResourceCleanup((sessionId) => {
			this.closeConnections(sessionId, this._cleanupCloseReason);
		});
	}

	closeConnections(sessionId?: string, reason = "session_cleanup"): void {
		if (sessionId === undefined) {
			for (const id of new Set([...this._sessions.keys(), ...this._pending.keys()])) {
				this.closeConnections(id, reason);
			}
			this._retryAfter.clear();
			return;
		}
		const opening = this._pending.get(sessionId);
		this._pending.delete(sessionId);
		for (const controller of opening ?? []) {
			controller.abort();
		}
		this._retryAfter.delete(sessionId);
		const entries = this._sessions.get(sessionId);
		if (!entries) {
			return;
		}
		// Forks can share a cache ID. Active requests still own their sockets until release.
		this._sessions.delete(sessionId);
		for (const entry of entries.values()) {
			if (entry.occupancy.kind === "idle") {
				this._disposeEntry(entry, reason);
			}
		}
	}

	async acquire(params: ConnectionOptions): Promise<ResponsesWebSocketLease> {
		const { sessionId } = params;
		if (!isSession(sessionId)) {
			const ws = await this._connect(params);
			return { ws, reused: false, release: () => ws.dispose(1000, "done") };
		}
		const identity = routeKey(params.url, params.identity);
		const cached = this._reuse(sessionId, identity);
		if (cached) {
			return cached;
		}
		return this._openSessionSocket(sessionId, identity, params);
	}

	private _claim(sessionId: string, identity: string, ws: NativeResponsesWS): ResponsesWebSocketLease {
		// Only claim a vacant slot. Another cold handshake may have won it while we awaited open.
		if (this._sessions.get(sessionId)?.has(identity) === true) {
			return { ws, reused: false, release: () => ws.dispose(1000, "done") };
		}
		const entry: PooledResponsesWebSocketConnection = {
			ws,
			identity,
			sessionId,
			createdAt: Date.now(),
			occupancy: { kind: "leased" },
		};
		let identityEntries = this._sessions.get(sessionId);
		if (!identityEntries) {
			identityEntries = new Map();
			this._sessions.set(sessionId, identityEntries);
		}
		identityEntries.set(identity, entry);
		return this._lease(sessionId, identity, entry, false);
	}

	private _reuse(sessionId: string, identity: string): ResponsesWebSocketLease | undefined {
		const cached = this._sessions.get(sessionId)?.get(identity);
		if (cached?.occupancy.kind === "idle") {
			clearTimeout(cached.occupancy.timer);
			cached.ws.onIdleFailure = undefined;
			if (this._isExpired(cached)) {
				this._evict(sessionId, identity, cached, "connection_age_limit");
			} else if (cached.ws.socket.readyState === 1) {
				cached.occupancy = { kind: "leased" };
				return this._lease(sessionId, identity, cached, true);
			} else {
				this._evict(sessionId, identity, cached, "done");
			}
		}
		return undefined;
	}
	private async _openSessionSocket(
		sessionId: string,
		identity: string,
		params: ConnectionOptions,
	): Promise<ResponsesWebSocketLease> {
		const controller = new AbortController();
		const opening = this._pending.get(sessionId) ?? new Set<AbortController>();
		opening.add(controller);
		this._pending.set(sessionId, opening);
		const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;
		let ws: NativeResponsesWS;
		try {
			ws = await this._connect({ ...params, signal });
			if (signal.aborted) {
				ws.dispose(1000, "aborted");
				throw new APIUserAbortError();
			}
		} catch (error) {
			// Session cleanup is not a transport failure. Do not replay the request over HTTP.
			if (controller.signal.aborted) {
				throw new APIUserAbortError();
			}
			throw error;
		} finally {
			opening.delete(controller);
			if (opening.size === 0 && this._pending.get(sessionId) === opening) {
				this._pending.delete(sessionId);
			}
		}
		return this._claim(sessionId, identity, ws);
	}
	/** Only transport failures before the first response event should delay the next open. */
	deferOpen(sessionId: string | undefined, url: string, identity: string, connectTimeoutMs?: number): void {
		if (!isSession(sessionId)) {
			return;
		}
		const now = performance.now();
		for (const [id, entries] of this._retryAfter) {
			for (const [route, until] of entries) {
				if (until <= now) {
					entries.delete(route);
				}
			}
			if (entries.size === 0) {
				this._retryAfter.delete(id);
			}
		}
		const routes = this._retryAfter.get(sessionId) ?? new Map<string, number>();
		const until =
			now +
			(connectTimeoutMs !== undefined && connectTimeoutMs !== 0 && !Number.isNaN(connectTimeoutMs)
				? connectTimeoutMs
				: DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS);
		routes.set(routeKey(url, identity), until);
		this._retryAfter.set(sessionId, routes);
	}

	private _checkBackoff(sessionId: string | undefined, url: string, identity: string): void {
		if (!isSession(sessionId)) {
			return;
		}
		// A failed concurrent open must not block reuse of the original socket.
		const routes = this._retryAfter.get(sessionId);
		if (routes) {
			const now = performance.now();
			for (const [route, until] of routes) {
				if (until <= now) {
					routes.delete(route);
				}
			}
			if (routes.size === 0) {
				this._retryAfter.delete(sessionId);
			}
			if (routes.has(routeKey(url, identity))) {
				throw new WebSocketOpenDeferred({ message: "WebSocket handshake retry deferred" });
			}
		}
	}
	private async _connect(params: ConnectionOptions): Promise<NativeResponsesWS> {
		const {
			url,
			identity,
			sessionId,
			headers,
			env,
			connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
		} = params;
		this._checkBackoff(sessionId, url, identity);
		const client = params.client ?? createResponsesWSClient(url);
		// Retry only opening the socket, never a sent response.create. Backoff and all
		// handshakes share one deadline so a stalled network cannot multiply the timeout.
		const deadline = new AbortController();
		const signal = params.signal ? AbortSignal.any([params.signal, deadline.signal]) : deadline.signal;
		const timer = connectTimeoutMs > 0 ? setTimeout(() => deadline.abort(), connectTimeoutMs) : undefined;
		try {
			return await retryProviderRequest(
				async () => {
					signal.throwIfAborted();
					const ws = new NativeResponsesWS(client, { targetUrl: url, headers, env });
					try {
						await waitForResponsesWSOpen(ws, signal);
						return ws;
					} catch (error) {
						throw wrapOpenAITransportError(error, signal);
					}
				},
				{ signal, maxRetries: params.maxRetries ?? 2, stream: params.stream },
			);
		} catch (error) {
			if (params.signal?.aborted !== true) {
				this.deferOpen(sessionId, url, identity, connectTimeoutMs);
			}
			if (deadline.signal.aborted) {
				throw new Error(`WebSocket connect timeout after ${connectTimeoutMs}ms`, { cause: error });
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	private _isExpired(entry: PooledResponsesWebSocketConnection): boolean {
		return Date.now() - entry.createdAt >= SESSION_WEBSOCKET_MAX_AGE_MS;
	}

	private _disposeEntry(entry: PooledResponsesWebSocketConnection, reason: string): void {
		if (entry.occupancy.kind === "idle") {
			clearTimeout(entry.occupancy.timer);
		}
		clearContinuation(entry);
		entry.ws.dispose(1000, reason);
	}

	private _evict(
		sessionId: string,
		identity: string,
		entry: PooledResponsesWebSocketConnection,
		reason = "done",
	): void {
		this._disposeEntry(entry, reason);
		const identityEntries = this._sessions.get(sessionId);
		if (identityEntries?.get(identity) === entry) {
			identityEntries.delete(identity);
		}
		if (identityEntries?.size === 0) {
			this._sessions.delete(sessionId);
		}
	}

	private _lease(
		sessionId: string,
		identity: string,
		entry: PooledResponsesWebSocketConnection,
		reused: boolean,
	): ResponsesWebSocketLease {
		return {
			ws: entry.ws,
			entry,
			reused,
			release: ({ keep } = {}) => {
				if (
					keep !== true ||
					entry.ws.socket.readyState !== 1 ||
					this._sessions.get(sessionId)?.get(identity) !== entry
				) {
					this._evict(sessionId, identity, entry);
					return;
				}
				const { ws } = entry;
				ws.onIdleFailure = () => {
					if (entry.occupancy.kind === "idle") {
						this._evict(sessionId, identity, entry, "idle_error");
					}
				};
				const timer = setTimeout(
					() => this._evict(sessionId, identity, entry, "idle_timeout"),
					SESSION_WEBSOCKET_IDLE_TTL_MS,
				);
				const occupancy: PooledResponsesWebSocketConnection["occupancy"] = { kind: "idle", timer };
				Object.assign(entry, { occupancy });
				unrefIdleTimer(timer);
			},
		};
	}
}

function isTransportTimeout(error: Error): boolean {
	return error.message.includes("connect timeout") || error.message.includes("idle timeout");
}
function isRequestAborted(error: unknown, signal?: AbortSignal): boolean {
	return signal?.aborted === true || (error instanceof Error && error.message === "Request was aborted");
}
export function wrapOpenAITransportError(error: unknown, signal?: AbortSignal): Error {
	if (isRequestAborted(error, signal)) {
		return new APIUserAbortError();
	}
	if (
		error instanceof OpenAIResponsesWebSocketServerError ||
		error instanceof APIError ||
		error instanceof APIConnectionError
	) {
		return error;
	}
	if (error instanceof Error && isTransportTimeout(error)) {
		return new APIConnectionTimeoutError({ message: error.message });
	}
	const cause = error instanceof Error ? error : new Error(String(error));
	return new APIConnectionError({ message: cause.message, cause });
}
