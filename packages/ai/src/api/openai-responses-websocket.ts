import OpenAI from "openai";
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai/error";
import type {
	ResponseCreatedEvent,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseStreamEvent,
	ResponsesServerEvent,
} from "openai/resources/responses/responses.js";
import { ResponsesWSBase } from "openai/resources/responses/ws-base";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	ProviderEnv,
	StreamOptions,
	TranscriptContext,
	UserMessage,
} from "../types.ts";
import { resolveHttpProxyUrlForTarget } from "../utils/node-http-proxy.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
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

export const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
export const SESSION_WEBSOCKET_IDLE_TTL_MS = 5 * 60 * 1000;
// OpenAI closes Responses WebSocket connections after 60 minutes, even mid-response.
// Rotate at 45 minutes to leave a 15-minute margin for long responses.
export const SESSION_WEBSOCKET_MAX_AGE_MS = 45 * 60 * 1000;
export const WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE = 1009;

const WEBSOCKET_STRIPPED_HEADERS = new Set(["accept", "content-type", "x-stainless-retry-count"]);

type DOMWebSocketListener = (event: unknown) => void;
type SocketListener = (...args: never[]) => void;
type SocketSubscription =
	| [event: "open", listener: () => void]
	| [event: "message", listener: (data: string | ArrayBuffer | ArrayBufferView, isBinary: boolean) => void]
	| [event: "close", listener: (code: number, reason: string) => void]
	| [event: "error", listener: (err: Error) => void]
	| [event: string, listener: (...args: unknown[]) => void];

interface RawNativeWebSocket {
	readyState?: number;
	send(data: string | ArrayBufferLike | ArrayBufferView): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: string, listener: DOMWebSocketListener): void;
	removeEventListener(type: string, listener: DOMWebSocketListener): void;
}

type NativeWebSocketConstructor = new (
	url: string,
	options?: { headers?: Record<string, string> },
) => RawNativeWebSocket;

export class WebSocketCloseError extends Error {
	readonly code?: number;
	readonly reason?: string;
	readonly wasClean?: boolean;

	constructor(message: string, options?: { code?: number; reason?: string; wasClean?: boolean }) {
		super(message);
		this.name = "WebSocketCloseError";
		this.code = options?.code;
		this.reason = options?.reason;
		this.wasClean = options?.wasClean;
	}
}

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

	constructor(message: string, options?: { status?: number; code?: string; errorPayload?: ServerErrorPayload }) {
		super(message);
		this.name = "OpenAIResponsesWebSocketServerError";
		this.status = options?.status;
		this.code = options?.code;
		this.errorPayload = options?.errorPayload;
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

let cachedBunWebSocket: NativeWebSocketConstructor | null = null;

function getNativeWebSocketConstructor(env?: ProviderEnv): NativeWebSocketConstructor | null {
	if (typeof process !== "undefined" && process.versions?.bun) {
		if (!env && cachedBunWebSocket) return cachedBunWebSocket;
		const BaseWebSocket = globalThis.WebSocket as unknown as new (
			url: string | URL,
			options?: Record<string, unknown>,
		) => RawNativeWebSocket;
		if (typeof BaseWebSocket !== "function") return null;
		const BunProxyWebSocket = class extends BaseWebSocket {
			constructor(url: string, options?: { headers?: Record<string, string> }) {
				const proxyUrl = resolveHttpProxyUrlForTarget(url.replace(/^wss:/, "https:").replace(/^ws:/, "http:"), env);
				super(url, { ...options, ...(proxyUrl ? { proxy: proxyUrl.toString() } : {}) });
			}
		};
		if (!env) cachedBunWebSocket = BunProxyWebSocket;
		return BunProxyWebSocket;
	}

	const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
	return typeof ctor === "function" ? (ctor as NativeWebSocketConstructor) : null;
}

function extractNativeWebSocketError(event: unknown): Error {
	if (event && typeof event === "object") {
		const message = "message" in event ? (event as { message?: unknown }).message : undefined;
		if (typeof message === "string" && message.length > 0) return new Error(message);
		const nested = "error" in event ? (event as { error?: unknown }).error : undefined;
		if (nested instanceof Error && nested.message.length > 0) return nested;
		if (nested && typeof nested === "object" && "message" in nested) {
			const nestedMessage = (nested as { message?: unknown }).message;
			if (typeof nestedMessage === "string" && nestedMessage.length > 0) return new Error(nestedMessage);
		}
	}
	return new Error("WebSocket error");
}

function createWebSocketCloseError(code?: number, reason?: string, wasClean?: boolean): WebSocketCloseError {
	const codeText = typeof code === "number" ? ` ${code}` : "";
	let reasonText = typeof reason === "string" && reason.length > 0 ? ` ${reason}` : "";
	if (!reasonText && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
		reasonText = " message too big";
	}
	return new WebSocketCloseError(`WebSocket closed${codeText}${reasonText}`.trim(), {
		code,
		reason: typeof reason === "string" && reason.length > 0 ? reason : undefined,
		wasClean,
	});
}

// Each frame is a complete message. Non-streaming decode resets UTF-8 and BOM state between calls.
const frameDecoder = new TextDecoder();

function decodeSyncWebSocketPayload(data: unknown): string | undefined {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) {
		return frameDecoder.decode(data);
	}
	if (ArrayBuffer.isView(data)) {
		return frameDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	}
	return undefined;
}

/**
 * Adapts a native `globalThis.WebSocket` (Node 22+, Bun, browsers) to the OpenAI SDK's
 * platform-neutral `WebSocketLike` contract used by `ResponsesWSBase`, without requiring the
 * optional Node-only `ws` peer dependency or `node:async_hooks`.
 */
class NativeWebSocketAdapter {
	private readonly _ws: RawNativeWebSocket;
	private readonly _listenerMap = new Map<string, Map<SocketListener, DOMWebSocketListener[]>>();
	private _opened = false;
	private _closed = false;
	private _lastCloseEvent?: { code?: number; reason?: string; wasClean?: boolean };
	private _blobQueue: Promise<void> | undefined;

	constructor(ws: RawNativeWebSocket) {
		this._ws = ws;
		this._registerInternal("open", () => {
			this._opened = true;
		});
		this._registerInternal("close", (event) => {
			this._closed = true;
			if (event && typeof event === "object") {
				const raw = event as { code?: unknown; reason?: unknown; wasClean?: unknown };
				this._lastCloseEvent = {
					code: typeof raw.code === "number" ? raw.code : undefined,
					reason: typeof raw.reason === "string" ? raw.reason : undefined,
					wasClean: typeof raw.wasClean === "boolean" ? raw.wasClean : undefined,
				};
			}
		});
	}

	get readyState(): number {
		if (this._closed) return 3;
		const underlying = this._ws.readyState;
		if (underlying === 2 || underlying === 3) return underlying;
		return this._opened ? 1 : 0;
	}

	get lastCloseEvent(): { code?: number; reason?: string; wasClean?: boolean } | undefined {
		return this._lastCloseEvent;
	}

	send(data: string | ArrayBufferLike | ArrayBufferView): void {
		this._ws.send(data);
	}

	close(code?: number, reason?: string): void {
		this._closed = true;
		try {
			this._ws.close(code, reason);
		} catch {}
	}

	on(...subscription: SocketSubscription): void {
		this._addListener(subscription[0], subscription[1], this._wrapListener(...subscription));
	}

	off(event: string, listener: SocketListener): void {
		const wrappedListeners = this._listenerMap.get(event)?.get(listener);
		const wrapped = wrappedListeners?.[wrappedListeners.length - 1];
		if (!wrapped) return;
		this._removeListener(event, listener, wrapped);
	}

	once(...subscription: SocketSubscription): void {
		const [event, listener] = subscription;
		const handle = this._wrapListener(...subscription);
		const wrapped: DOMWebSocketListener = (raw) => {
			this._removeListener(event, listener, wrapped);
			handle(raw);
		};
		this._addListener(event, listener, wrapped);
	}

	/** Close the SDK side before detaching the native listeners, without waiting for the network handshake. */
	dispose(code: number, reason: string): void {
		if (!this._lastCloseEvent) {
			for (const listeners of this._listenerMap.get("close")?.values() ?? []) {
				for (const listener of listeners) listener({ code, reason });
			}
		}
		for (const [event, byListener] of this._listenerMap.entries()) {
			for (const wrappedList of byListener.values()) {
				for (const wrapped of wrappedList) {
					this._ws.removeEventListener(event, wrapped);
				}
			}
		}
		this._listenerMap.clear();
	}

	private _registerInternal(event: string, wrapped: DOMWebSocketListener): void {
		this._addListener(event, wrapped, wrapped);
	}

	private _addListener(event: string, listener: SocketListener, wrapped: DOMWebSocketListener): void {
		this._ws.addEventListener(event, wrapped);
		let byListener = this._listenerMap.get(event);
		if (!byListener) {
			byListener = new Map();
			this._listenerMap.set(event, byListener);
		}
		const wrappedListeners = byListener.get(listener);
		if (!wrappedListeners) {
			byListener.set(listener, [wrapped]);
		} else if (!wrappedListeners.includes(wrapped)) {
			wrappedListeners.push(wrapped);
		}
	}

	private _removeListener(event: string, listener: SocketListener, wrapped: DOMWebSocketListener): void {
		const byListener = this._listenerMap.get(event);
		const wrappedListeners = byListener?.get(listener);
		const index = wrappedListeners?.lastIndexOf(wrapped) ?? -1;
		if (!byListener || !wrappedListeners || index === -1) return;
		this._ws.removeEventListener(event, wrapped);
		wrappedListeners.splice(index, 1);
		if (wrappedListeners.length === 0) byListener.delete(listener);
		if (byListener.size === 0) this._listenerMap.delete(event);
	}

	private _wrapListener(...[event, listener]: SocketSubscription): DOMWebSocketListener {
		switch (event) {
			case "open":
				return () => listener();
			case "message":
				return (ev) => {
					if (!ev || typeof ev !== "object" || !("data" in ev)) return;
					const data = (ev as { data?: unknown }).data;
					const decoded = decodeSyncWebSocketPayload(data);
					if (decoded !== undefined) {
						if (this._blobQueue) {
							this._blobQueue = this._blobQueue.then(() => {
								if (!this._closed) listener(decoded, false);
							});
						} else {
							listener(decoded, false);
						}
						return;
					}
					if (data && typeof data === "object" && "arrayBuffer" in data) {
						const blobLike = data as { arrayBuffer: () => Promise<ArrayBuffer> };
						const prev = this._blobQueue ?? Promise.resolve();
						this._blobQueue = prev
							.then(() => blobLike.arrayBuffer())
							.then((buffer) => {
								const text = frameDecoder.decode(buffer);
								listener(text, false);
							})
							.catch(() => {});
					}
				};
			case "close":
				return (ev) => {
					const raw = ev && typeof ev === "object" ? (ev as { code?: unknown; reason?: unknown }) : undefined;
					const code = typeof raw?.code === "number" ? raw.code : 1006;
					const reason = typeof raw?.reason === "string" ? raw.reason : "";
					listener(code, reason);
				};
			case "error":
				return (ev) => {
					listener(extractNativeWebSocketError(ev));
				};
			default:
				// Platform-specific event names receive the raw DOM event.
				return listener as DOMWebSocketListener;
		}
	}
}

/**
 * Browser- and Node/Bun-safe `ResponsesWSBase` subclass backed by `globalThis.WebSocket`.
 * Delegates JSON framing, `SendQueue`, `ResponsesEmitter`, and `stream()` async iteration to the
 * official OpenAI SDK's `ResponsesWSBase` / `WebSocketConnection`.
 */
export class NativeResponsesWS extends ResponsesWSBase<NativeWebSocketAdapter> {
	private readonly _targetUrl?: string;
	private readonly _headers: Record<string, string>;
	private readonly _env?: ProviderEnv;
	onIdleFailure?: () => void;
	lastFailedSteerId?: string;

	constructor(client: OpenAI, options: { targetUrl?: string; headers: Record<string, string>; env?: ProviderEnv }) {
		super(client);
		this._targetUrl = options.targetUrl;
		this._headers = options.headers;
		this._env = options.env;
		// Keep an error listener attached for the lifetime of the socket so ResponsesEmitter._onError
		// never turns handshake or idle socket errors into unhandled Promise rejections.
		this.on("error", () => {
			this.onIdleFailure?.();
		});
		this.on("close", () => {
			this.onIdleFailure?.();
		});
		// A rejection can arrive between the pending notification and the client's tool results.
		this.on("response.steer.failed", (event) => {
			this.lastFailedSteerId = event.steer?.id;
		});
		this._connectInitial();
	}

	protected _createSocket(url: URL): NativeWebSocketAdapter {
		const WebSocketCtor = getNativeWebSocketConstructor(this._env);
		if (!WebSocketCtor) {
			throw new Error("WebSocket transport is not available in this runtime");
		}
		const target = this._targetUrl ?? url.toString();
		return new NativeWebSocketAdapter(new WebSocketCtor(target, { headers: this._headers }));
	}

	dispose(code = 1000, reason = "done"): void {
		this.onIdleFailure = undefined;
		try {
			this.close({ code, reason });
		} catch {}
		this.socket?.dispose(code, reason);
	}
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

function waitForResponsesWSOpen(ws: NativeResponsesWS, signal: AbortSignal): Promise<void> {
	if (signal.aborted) {
		ws.dispose(1000, "aborted");
		return Promise.reject(new Error("Request was aborted"));
	}
	if (ws.socket.readyState === 1) return Promise.resolve();

	return new Promise<void>((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			ws.socket.off("open", onOpen);
			ws.socket.off("error", onError);
			ws.socket.off("close", onClose);
			signal.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error, closeReason?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			ws.dispose(1000, closeReason ?? "connect_failed");
			reject(error);
		};
		const onOpen = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		};
		const onError = (error: Error) => {
			fail(error);
		};
		const onClose = (code: number, reason: string) => {
			const raw = ws.socket.lastCloseEvent;
			fail(createWebSocketCloseError(raw?.code ?? code, raw?.reason ?? reason, raw?.wasClean));
		};
		const onAbort = () => {
			fail(new Error("Request was aborted"), "aborted");
		};

		ws.socket.on("open", onOpen);
		ws.socket.on("error", onError);
		ws.socket.on("close", onClose);
		signal.addEventListener("abort", onAbort);
	});
}

interface ConnectionOptions {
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

/** Replaying on the conversation socket replaces its last response even without a previous_response_id. */
export function isResponsesReplay(options?: StreamOptions): boolean {
	return !!(options?.disableContinuation || options?.cacheWarm || options?.providerSummary);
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
			for (const id of new Set([...this._sessions.keys(), ...this._pending.keys()]))
				this.closeConnections(id, reason);
			this._retryAfter.clear();
			return;
		}
		const opening = this._pending.get(sessionId);
		this._pending.delete(sessionId);
		for (const controller of opening ?? []) controller.abort();
		this._retryAfter.delete(sessionId);
		const entries = this._sessions.get(sessionId);
		if (!entries) return;
		// Forks can share a cache ID. Active requests still own their sockets until release.
		this._sessions.delete(sessionId);
		for (const entry of entries.values()) {
			if (entry.occupancy.kind === "idle") this._disposeEntry(entry, reason);
		}
	}

	async acquire(params: ConnectionOptions): Promise<ResponsesWebSocketLease> {
		const { sessionId } = params;

		const identity = routeKey(params.url, params.identity);
		const cached = sessionId ? this._sessions.get(sessionId)?.get(identity) : undefined;
		if (sessionId && cached?.occupancy.kind === "idle") {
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

		if (!sessionId) {
			const ws = await this._connect(params);
			return { ws, reused: false, release: () => ws.dispose(1000, "done") };
		}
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
			if (controller.signal.aborted) throw new APIUserAbortError();
			throw error;
		} finally {
			opening.delete(controller);
			if (!opening.size && this._pending.get(sessionId) === opening) this._pending.delete(sessionId);
		}
		// Only claim a vacant slot. Another cold handshake may have won it while we awaited open.
		if (this._sessions.get(sessionId)?.has(identity)) {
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

	/** Only transport failures before the first response event should delay the next open. */
	deferOpen(sessionId: string | undefined, url: string, identity: string, connectTimeoutMs?: number): void {
		if (!sessionId) return;
		const now = performance.now();
		for (const [id, entries] of this._retryAfter) {
			for (const [route, until] of entries) if (until <= now) entries.delete(route);
			if (!entries.size) this._retryAfter.delete(id);
		}
		const routes = this._retryAfter.get(sessionId) ?? new Map<string, number>();
		const until = now + (connectTimeoutMs || DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS);
		routes.set(routeKey(url, identity), until);
		this._retryAfter.set(sessionId, routes);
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
		// A failed concurrent open must not block reuse of the original socket.
		const routes = sessionId && this._retryAfter.get(sessionId);
		if (routes) {
			const now = performance.now();
			for (const [route, until] of routes) {
				if (until <= now) routes.delete(route);
			}
			if (routes.size === 0) this._retryAfter.delete(sessionId);
			if (routes.has(routeKey(url, identity))) {
				throw new WebSocketOpenDeferred({ message: "WebSocket handshake retry deferred" });
			}
		}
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
			if (!params.signal?.aborted) this.deferOpen(sessionId, url, identity, connectTimeoutMs);
			if (deadline.signal.aborted) throw new Error(`WebSocket connect timeout after ${connectTimeoutMs}ms`);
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
		entry.continuation = undefined;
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
		if (identityEntries?.get(identity) === entry) identityEntries.delete(identity);
		if (identityEntries?.size === 0) this._sessions.delete(sessionId);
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
				if (!keep || entry.ws.socket.readyState !== 1 || this._sessions.get(sessionId)?.get(identity) !== entry) {
					this._evict(sessionId, identity, entry);
					return;
				}
				entry.ws.onIdleFailure = () => {
					if (entry.occupancy.kind === "idle") {
						this._evict(sessionId, identity, entry, "idle_error");
					}
				};
				entry.occupancy = {
					kind: "idle",
					timer: setTimeout(
						() => this._evict(sessionId, identity, entry, "idle_timeout"),
						SESSION_WEBSOCKET_IDLE_TTL_MS,
					),
				};
				entry.occupancy.timer.unref?.();
			},
		};
	}
}

interface ContinuationSnapshot {
	requestKey: string;
	serializedInput: readonly string[];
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
	if (!enabled || !continuation || !continuation.responseId) {
		return { body: fullBody, isDelta: false };
	}

	// The context window clamp can change this limit as history grows. It only applies to the
	// new response (#12444), so ignore it for the comparison but keep it on the wire.
	const { input, previous_response_id: existingPrev, max_output_tokens: _maxOutputTokens, ...rest } = fullBody;
	if (existingPrev || rest.conversation || !Array.isArray(input)) {
		if (entry) entry.continuation = undefined;
		return { body: fullBody, isDelta: false };
	}

	// A pending steer explicitly takes the new request's settings, on the same model and prefix.
	const requestKey = continuation.pending ? undefined : JSON.stringify(rest);
	const settingsMatch = continuation.pending
		? continuation.pending.model === rest.model
		: requestKey === continuation.requestKey;
	const serializedInput = input.map((item) => JSON.stringify(item));
	const snapshot = requestKey === undefined ? undefined : { requestKey, serializedInput };
	if (
		!settingsMatch ||
		serializedInput.length < continuation.baselineItems.length ||
		!continuation.baselineItems.every((item, index) => item === serializedInput[index])
	) {
		if (entry) entry.continuation = undefined;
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
	if (!entry) return;
	const { input, previous_response_id: _prev, max_output_tokens: _maxOutputTokens, ...rest } = fullBody;
	if (!Array.isArray(input)) return;
	// Converting the assistant reply alone synthesizes results the server hasn't seen yet.
	const serverOutput = responseItems.filter((item) => !TOOL_RESULT_ITEM_TYPES.has(item.type));
	entry.continuation = {
		requestKey: snapshot?.requestKey ?? JSON.stringify(rest),
		baselineItems: snapshot
			? [...snapshot.serializedInput, ...serverOutput.map((item) => JSON.stringify(item))]
			: [...input, ...serverOutput].map((item) => JSON.stringify(item)),
		responseId,
		pending,
	};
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
	const idleTimeoutMs = options?.idleTimeoutMs;
	if (signal?.aborted) {
		throw new Error("Request was aborted");
	}

	const iterator = ws.stream();
	let reconnect = options?.reconnect;
	const disconnected = (cause: Error) =>
		reconnect ? new ReusedWebSocketDisconnected({ message: cause.message, cause }) : cause;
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
		if (!reject) return;
		ws.dispose(1000, "idle_timeout");
		reject(new Error(`WebSocket idle timeout after ${idleTimeoutMs}ms`));
	};
	const nextMessage = async () => {
		if (signal?.aborted) throw new Error("Request was aborted");
		const nextPromise = iterator.next();
		if (!signal && !(idleTimeoutMs !== undefined && idleTimeoutMs > 0)) {
			return nextPromise;
		}
		return new Promise<IteratorResult<Awaited<ReturnType<typeof iterator.next>>["value"]>>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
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
				if (timeout) timeout.refresh().ref();
				else timeout = setTimeout(onIdle, idleTimeoutMs);
			}
			nextPromise.then(
				(result) => finish(() => resolve(result)),
				(error) => finish(() => reject(error)),
			);
		});
	};

	try {
		// Send the full Responses create payload verbatim over the SDK WebSocket transport.
		ws.send({ type: "response.create", ...requestPayload } as Parameters<NativeResponsesWS["send"]>[0]);

		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			const step = await nextMessage();
			if (step.done) break;
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}

			const item = step.value;
			if (item.type === "message") {
				reconnect = false;
				// Codex shares the JSON transport and has a few additional frame types.
				yield item.message as ResponsesServerEvent & Record<string, unknown>;
				continue;
			}
			if (item.type === "raw") {
				const payload = typeof item.data === "string" ? item.data : (decodeSyncWebSocketPayload(item.data) ?? null);
				throw new ResponsesWebSocketProtocolError("Invalid WebSocket JSON payload", { payload });
			}
			if (item.type === "error") {
				const err = item.error;
				// ResponsesWSBase routes `{ type: "error", ... }` wire frames through `WebSocketError.error`
				// instead of `{ type: "message" }`. Yield the wire event so callers parse server error codes.
				const serverEvent =
					err && typeof err === "object" && "error" in err ? (err as { error?: unknown }).error : undefined;
				if (
					serverEvent &&
					typeof serverEvent === "object" &&
					(serverEvent as { type?: unknown }).type === "error"
				) {
					yield serverEvent as ResponsesServerEvent & Record<string, unknown>;
					return;
				}
				throw err.cause instanceof Error ? disconnected(err.cause) : err;
			}
			if (item.type === "close") {
				const raw = ws.socket.lastCloseEvent;
				const error = createWebSocketCloseError(raw?.code ?? item.code, raw?.reason ?? item.reason, raw?.wasClean);
				// A full replay cannot fix a frame that already exceeded the server's limit.
				throw error.code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE ? error : disconnected(error);
			}
		}

		throw new Error("WebSocket stream closed before response.completed");
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", onAbort);
		await iterator.return?.();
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
	if (parsed.protocol === "https:") parsed.protocol = "wss:";
	else if (parsed.protocol === "http:") parsed.protocol = "ws:";
	return parsed.toString();
}

function extractServerError(event: Record<string, unknown>): OpenAIResponsesWebSocketServerError {
	const status = typeof event.status === "number" ? event.status : undefined;
	const rawNested = event.error;
	const nested = rawNested && typeof rawNested === "object" ? (rawNested as Record<string, unknown>) : undefined;
	const code =
		typeof nested?.code === "string" ? nested.code : typeof event.code === "string" ? event.code : undefined;
	const message =
		typeof nested?.message === "string"
			? nested.message
			: typeof event.message === "string"
				? event.message
				: code || "WebSocket error event";
	const payload: ServerErrorPayload = {
		...(code ? { code } : {}),
		message,
		...(typeof nested?.type === "string" ? { type: nested.type } : {}),
		...(typeof nested?.param === "string" ? { param: nested.param } : {}),
		...(event.headers && typeof event.headers === "object"
			? { headers: event.headers as Record<string, string> }
			: {}),
	};
	return new OpenAIResponsesWebSocketServerError(message, { status, code, errorPayload: payload });
}

/**
 * Normalize an `OpenAIResponsesWebSocketServerError` with an HTTP-like status into an OpenAI SDK
 * `APIError` so `retryProviderRequest` and `formatProviderError` treat it identically to HTTP SSE.
 */
export function toOpenAIResponsesApiError(error: OpenAIResponsesWebSocketServerError): Error {
	if (error.status === undefined) return error;
	const headers = new Headers(error.errorPayload?.headers);
	return APIError.generate(
		error.status,
		{ error: error.errorPayload ?? { message: error.message } },
		error.message,
		headers,
	);
}

function wrapOpenAITransportError(error: unknown, signal?: AbortSignal): Error {
	if (signal?.aborted || (error instanceof Error && error.message === "Request was aborted")) {
		return new APIUserAbortError();
	}
	if (
		error instanceof OpenAIResponsesWebSocketServerError ||
		error instanceof APIError ||
		error instanceof APIConnectionError
	) {
		return error;
	}
	if (
		error instanceof Error &&
		(error.message.includes("connect timeout") || error.message.includes("idle timeout"))
	) {
		return new APIConnectionTimeoutError({ message: error.message });
	}
	const cause = error instanceof Error ? error : new Error(String(error));
	return new APIConnectionError({ message: cause.message, cause });
}

type OpenAIResponsesWebSocketRoute = Pick<ConnectionOptions, "url" | "headers" | "identity"> & {
	client: OpenAI;
	supportsSteering: boolean;
};

/** Resolve the upgrade once, keeping requests that need HTTP off the socket pool. */
export async function prepareOpenAIResponsesWebSocket(
	client: OpenAI,
	model: Model<"openai-responses">,
	options?: OpenAIResponsesOptions,
): Promise<OpenAIResponsesWebSocketRoute | undefined> {
	const gateway = CLOUDFLARE_AI_GATEWAY_OPENAI_URL_PATTERN.test(model.baseUrl);
	if (model.provider !== "openai" && !(model.provider === "cloudflare-ai-gateway" && gateway)) return undefined;
	if (options?.signal?.aborted) throw new APIUserAbortError();

	// Resolve auth, org/project env vars, default headers, and explicit null suppressions via the SDK.
	const { req, url } = await client.buildRequest({
		method: "get",
		path: "/responses",
		...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
	});
	if (gateway) {
		// WebSockets only use the default BYOK key; a named alias must stay on HTTP.
		// https://developers.cloudflare.com/ai-gateway/usage/websockets-api/realtime-api/#openai-responses-api
		const alias = req.headers.get("cf-aig-byok-alias");
		if (alias !== null && alias !== "default") return undefined;
		req.headers.delete("cf-aig-byok-alias");
	}
	const wsUrl = toWebSocketUrl(url);
	const wsHeaders: Record<string, string> = {};
	for (const [name, value] of req.headers) {
		if (!WEBSOCKET_STRIPPED_HEADERS.has(name)) {
			wsHeaders[name] = value;
		}
	}
	const identity = JSON.stringify([wsUrl, Object.entries(wsHeaders).sort(([a], [b]) => a.localeCompare(b))]);
	// Sign in with ChatGPT supports connection-local continuation, but does not document steering.
	const supportsSteering =
		gateway || (url === "https://api.openai.com/v1/responses" && /^Bearer sk-/i.test(wsHeaders.authorization));
	return { client, url: wsUrl, headers: wsHeaders, identity, supportsSteering };
}

export async function processOpenAIResponsesWebSocket(
	route: OpenAIResponsesWebSocketRoute,
	params: ResponseCreateParamsStreaming,
	model: Model<"openai-responses">,
	output: AssistantMessage,
	options: OpenAIResponsesOptions,
	run: {
		context: TranscriptContext;
		stream: AssistantMessageEventStream;
		streamOptions: OpenAIResponsesStreamOptions;
		onStart(): void;
		onSteered(messages: UserMessage[], responseId: string): AssistantMessage;
	},
): Promise<void> {
	if (options.signal?.aborted) throw new APIUserAbortError();
	const replay = isResponsesReplay(options);
	const sessionId = replay || options.cacheRetention === "none" ? undefined : options.sessionId;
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
			.catch((error) => {
				throw wrapOpenAITransportError(error, options.signal);
			});

	const {
		stream: _stream,
		background: _background,
		...fullBody
	} = params as ResponseCreateParamsStreaming & {
		multi_agent?: unknown;
		generate?: boolean;
	};
	// A caller-supplied parent has history outside Pi's input and cannot seed an exact-prefix delta.
	const incremental = options.transport !== "websocket" && !replay && !params.previous_response_id;
	let lease = await acquire();
	let keepConnection = false;
	let started = false;
	let steering: ResponsesSteering | undefined;
	let frames: ReturnType<typeof streamResponsesWebSocketTurn> | undefined;
	try {
		const previous = lease.entry?.continuation;
		if (previous?.pending && previous.pending.id === lease.ws.lastFailedSteerId) previous.pending = undefined;
		const continuation = buildWebSocketContinuationBody(lease.entry, fullBody, incremental);
		let requestBody = continuation.body;
		let effectiveInput = params.input;
		const queued = previous?.pending;
		const delta = requestBody.input as ResponseInput;
		const beforeTools =
			queued && previous && continuation.isDelta
				? matchPendingSteering(queued, previous.responseId, delta, run.context)
				: undefined;
		if (beforeTools && queued && Array.isArray(effectiveInput)) {
			const input = delta.slice();
			input.splice(beforeTools.offset, queued.input.length);
			requestBody = { ...requestBody, input };
			effectiveInput = [...effectiveInput.slice(0, effectiveInput.length - delta.length), ...queued.input, ...input];
		} else if (queued) {
			// A changed prefix, withdrawn user message or missing result cannot consume this reservation.
			lease.release();
			lease = await acquire();
			requestBody = fullBody;
		}
		if (lease.entry) lease.entry.continuation = undefined;

		steering =
			route.supportsSteering &&
			options.steering &&
			!replay &&
			/^gpt-6(?:[.-]|$)/.test(params.model ?? "") &&
			!params.conversation &&
			!fullBody.multi_agent &&
			fullBody.generate !== false &&
			!params.context_management?.some((entry) => entry.type === "compaction")
				? new ResponsesSteering(options.steering, model, lease.ws, options.signal)
				: undefined;
		const source = streamResponsesWebSocketTurn(lease.ws, requestBody, {
			signal: options.signal,
			idleTimeoutMs,
			reconnect: lease.reused && !fullBody.previous_response_id && options.maxRetries !== 0,
		});
		frames = source;
		let pendingTools: PendingSteering | undefined;
		const control = async (event: Parameters<ResponsesSteering["observe"]>[0]) => {
			await options.onProviderStreamEvent?.(event, model);
			if (!started && beforeTools && event.type === "response.steer.failed" && event.steer.id === queued?.id) {
				throw new APIConnectionError({ message: "OpenAI rejected pending steering before continuation" });
			}
			pendingTools = steering?.observe(event);
		};
		const next = async () => {
			const step = await source.next();
			if (step.done) throw new Error("WebSocket stream closed before response.completed");
			if (step.value.type === "error") throw extractServerError(step.value);
			return step.value;
		};
		// A fresh assembler per response keeps output indices, signatures, usage and clock items local.
		const responseEvents = async function* (first?: ResponseCreatedEvent): AsyncGenerator<ResponseStreamEvent> {
			let event: ResponsesServerEvent = first ?? (await next());
			while (true) {
				if (isSteeringEvent(event)) {
					await control(event);
				} else {
					if (!started) {
						started = true;
						run.onStart();
					}
					if (event.type === "response.created") steering?.start(event.response.id);
					if (
						event.type === "response.completed" ||
						event.type === "response.incomplete" ||
						event.type === "response.failed"
					)
						steering?.stopListening();
					yield event as ResponseStreamEvent;
				}
				event = await next();
			}
		};
		let first: ResponseCreatedEvent | undefined;
		while (true) {
			await processResponsesStream(responseEvents(first), output, run.stream, model, {
				...run.streamOptions,
				steering: !!steering,
				getReasoningPrefixHashes: () => computeReasoningPrefixHashes(effectiveInput),
			});
			if (!first && beforeTools) {
				output.openaiResponsesReplay ??= { contentLength: output.content.length, timingItems: [] };
				output.openaiResponsesReplay.steeringBeforeTools = beforeTools;
			}
			first = undefined;
			while (steering?.outstanding) {
				let event: ResponsesServerEvent;
				try {
					event = await next();
				} catch (error) {
					// A finished response is usable even when the socket dies waiting for the
					// successor. Abandon that lane and let ordinary delivery carry the saved input.
					if (
						options.signal?.aborted ||
						error instanceof OpenAIResponsesWebSocketServerError ||
						error instanceof ResponsesWebSocketProtocolError
					)
						throw error;
					return;
				}
				if (isSteeringEvent(event)) {
					await control(event);
					continue;
				}
				if (event.type === "response.created") {
					first = event;
					break;
				}
				await options.onProviderStreamEvent?.(event, model);
			}
			if (!first && (!incremental || !lease.entry || !output.responseId)) break;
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
				if (output.responseId && lease.entry) {
					recordWebSocketContinuationState(
						lease.entry,
						{ ...fullBody, input: effectiveInput },
						output.responseId,
						responseItems,
						pendingTools,
						// Steering rebuilds the input. A payload hook may still own and edit nested values.
						!options.onPayload && effectiveInput === fullBody.input ? continuation.snapshot : undefined,
					);
				}
				break;
			}
			const submission = steering.commit(first.response.previous_response_id);
			output.openaiResponsesReplay ??= { contentLength: output.content.length, timingItems: [] };
			output.openaiResponsesReplay.automaticSuccessor = first.response.id;
			output = run.onSteered(submission.messages, first.response.id);
			if (Array.isArray(effectiveInput)) effectiveInput = [...effectiveInput, ...responseItems, ...submission.input];
		}
		keepConnection = true;
	} catch (error) {
		const failure = wrapOpenAITransportError(error, options.signal);
		if (!started && failure instanceof APIConnectionError && !(failure instanceof ReusedWebSocketDisconnected)) {
			openaiWebSocketPool.deferOpen(sessionId, route.url, route.identity, connectTimeoutMs);
		}
		throw failure;
	} finally {
		steering?.restore();
		await frames?.return(undefined);
		if (!keepConnection && lease.entry) lease.entry.continuation = undefined;
		lease.release({ keep: keepConnection && !options.signal?.aborted });
	}
}
