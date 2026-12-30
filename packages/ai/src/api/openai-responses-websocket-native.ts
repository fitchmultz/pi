import type OpenAI from "openai";
import { ResponsesWSBase } from "openai/resources/responses/ws-base";
import type { ProviderEnv } from "../types.ts";
import { resolveHttpProxyUrlForTarget } from "../utils/node-http-proxy.ts";
export const WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE = 1009;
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
	send: (data: string | ArrayBufferLike | ArrayBufferView) => void;
	close: (code?: number, reason?: string) => void;
	addEventListener: (type: string, listener: DOMWebSocketListener) => void;
	removeEventListener: (type: string, listener: DOMWebSocketListener) => void;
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

function isSocketConstructor(ctor: unknown): ctor is NativeWebSocketConstructor {
	return typeof ctor === "function";
}
function isBlobFrame(data: unknown): data is { arrayBuffer: () => Promise<ArrayBuffer> } {
	return typeof data === "object" && data !== null && "arrayBuffer" in data && typeof data.arrayBuffer === "function";
}
function isBun(versions: NodeJS.ProcessVersions | undefined): boolean {
	return versions?.bun !== undefined && versions.bun !== "";
}
let cachedBunWebSocket: NativeWebSocketConstructor | null = null;

function getNativeWebSocketConstructor(env?: ProviderEnv): NativeWebSocketConstructor | null {
	const BaseWebSocket: unknown = globalThis.WebSocket;
	if (typeof process !== "undefined" && isBun(process.versions)) {
		if (!env && cachedBunWebSocket) {
			return cachedBunWebSocket;
		}
		if (!isSocketConstructor(BaseWebSocket)) {
			return null;
		}
		const BunProxyWebSocket = class extends BaseWebSocket {
			constructor(url: string, options?: { headers?: Record<string, string> }) {
				const proxyUrl = resolveHttpProxyUrlForTarget(url.replace(/^wss:/, "https:").replace(/^ws:/, "http:"), env);
				super(url, { ...options, ...(proxyUrl ? { proxy: proxyUrl.toString() } : {}) });
			}
		};
		if (!env) {
			cachedBunWebSocket = BunProxyWebSocket;
		}
		return BunProxyWebSocket;
	}

	return isSocketConstructor(BaseWebSocket) ? BaseWebSocket : null;
}

function socketErrorMessage(value: unknown): string | undefined {
	if (
		typeof value === "object" &&
		value !== null &&
		"message" in value &&
		typeof value.message === "string" &&
		value.message.length > 0
	) {
		return value.message;
	}
	return undefined;
}

function extractNativeWebSocketError(event: unknown): Error {
	const message = socketErrorMessage(event);
	if (message !== undefined) {
		return new Error(message);
	}
	const nested = event !== null && typeof event === "object" && "error" in event ? event.error : undefined;
	if (nested instanceof Error && nested.message.length > 0) {
		return nested;
	}
	return new Error(socketErrorMessage(nested) ?? "WebSocket error");
}

export function createWebSocketCloseError(code?: number, reason?: string, wasClean?: boolean): WebSocketCloseError {
	const codeText = typeof code === "number" ? ` ${code}` : "";
	let reasonText = typeof reason === "string" && reason.length > 0 ? ` ${reason}` : "";
	if (reasonText === "" && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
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

export function decodeSyncWebSocketPayload(data: unknown): string | undefined {
	if (typeof data === "string") {
		return data;
	}
	if (data instanceof ArrayBuffer) {
		return frameDecoder.decode(data);
	}
	if (ArrayBuffer.isView(data)) {
		return frameDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
	}
	return undefined;
}

type MessageListener = (data: string | ArrayBuffer | ArrayBufferView, isBinary: boolean) => void;
function closeDetails(event: unknown): { code?: number; reason?: string; wasClean?: boolean } | undefined {
	if (event === null || typeof event !== "object") {
		return undefined;
	}
	return {
		code: "code" in event && typeof event.code === "number" ? event.code : undefined,
		reason: "reason" in event && typeof event.reason === "string" ? event.reason : undefined,
		wasClean: "wasClean" in event && typeof event.wasClean === "boolean" ? event.wasClean : undefined,
	};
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
			this._lastCloseEvent = closeDetails(event);
		});
	}

	get readyState(): number {
		if (this._closed) {
			return 3;
		}
		const underlying = this._ws.readyState;
		if (underlying === 2 || underlying === 3) {
			return underlying;
		}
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
		} catch {
			/* Already closing. */
		}
	}

	on(...subscription: SocketSubscription): void {
		this._addListener(subscription[0], subscription[1], this._wrapListener(...subscription));
	}

	off(event: string, listener: SocketListener): void {
		const wrappedListeners = this._listenerMap.get(event)?.get(listener);
		const wrapped = wrappedListeners?.[wrappedListeners.length - 1];
		if (!wrapped) {
			return;
		}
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
				for (const listener of listeners) {
					listener({ code, reason });
				}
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
		if (!byListener || !wrappedListeners || index === -1) {
			return;
		}
		this._ws.removeEventListener(event, wrapped);
		wrappedListeners.splice(index, 1);
		if (wrappedListeners.length === 0) {
			byListener.delete(listener);
		}
		if (byListener.size === 0) {
			this._listenerMap.delete(event);
		}
	}

	private _wrapListener(...[event, listener]: SocketSubscription): DOMWebSocketListener {
		switch (event) {
			case "open":
				return () => listener();
			case "message":
				return (ev) => this._receive(ev, listener);
			case "close":
				return (ev) => {
					const raw = closeDetails(ev);
					listener(raw?.code ?? 1006, raw?.reason ?? "");
				};
			case "error":
				return (ev) => {
					listener(extractNativeWebSocketError(ev));
				};
			default:
				// Platform-specific event names receive the raw DOM event.
				return (raw) => {
					Reflect.apply(listener, undefined, [raw]);
				};
		}
	}

	private _receive(event: unknown, listener: MessageListener): void {
		if (typeof event !== "object" || event === null || !("data" in event)) {
			return;
		}
		const { data } = event;
		const decoded = decodeSyncWebSocketPayload(data);
		if (decoded !== undefined && !this._blobQueue) {
			try {
				listener(decoded, false);
			} catch (error) {
				this._reportSocketError(error);
			}
			return;
		}
		const frame = decoded ?? (isBlobFrame(data) ? data : undefined);
		if (frame === undefined) {
			return;
		}
		const next = this._dispatchQueued(this._blobQueue ?? Promise.resolve(), frame, listener);
		this._blobQueue = next;
		void next
			.finally(() => {
				if (this._blobQueue === next) {
					this._blobQueue = undefined;
				}
			})
			.catch(() => undefined);
	}

	private async _dispatchQueued(
		previous: Promise<void>,
		data: string | { arrayBuffer: () => Promise<ArrayBuffer> },
		listener: MessageListener,
	): Promise<void> {
		try {
			await previous;
			const text = typeof data === "string" ? data : frameDecoder.decode(await data.arrayBuffer());
			if (!this._closed) {
				listener(text, false);
			}
		} catch (error) {
			this._reportSocketError(error);
		}
	}

	private _reportSocketError(error: unknown): void {
		try {
			this._dispatchError(error);
		} catch {
			// The frame queue must always settle fulfilled so later frames still dispatch.
		}
	}
	private _dispatchError(error: unknown): void {
		let failure: Error;
		if (error instanceof Error) {
			failure = error;
		} else {
			let message = "WebSocket message error";
			try {
				message = String(error);
			} catch {
				// Keep the generic message when string conversion itself throws.
			}
			failure = new Error(message);
		}
		const errorListeners = this._listenerMap.get("error");
		if (!errorListeners || errorListeners.size === 0) {
			this.close(1000, "message_error");
			return;
		}
		for (const wrappedListeners of errorListeners.values()) {
			for (const wrapped of wrappedListeners) {
				try {
					wrapped({ message: failure.message, error: failure });
				} catch {
					// A failing observer must not reject the frame queue or suppress later frames.
				}
			}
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
			this.lastFailedSteerId = event.steer.id;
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
		} catch {
			/* Still detach native listeners when the SDK has already closed. */
		}
		this.socket.dispose(code, reason);
	}
}

export function waitForResponsesWSOpen(ws: NativeResponsesWS, signal: AbortSignal): Promise<void> {
	if (signal.aborted) {
		ws.dispose(1000, "aborted");
		return Promise.reject(new Error("Request was aborted"));
	}
	if (ws.socket.readyState === 1) {
		return Promise.resolve();
	}

	return new Promise<void>((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			ws.socket.off("open", onOpen);
			ws.socket.off("error", onError);
			ws.socket.off("close", onClose);
			signal.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error, closeReason?: string) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			ws.dispose(1000, closeReason ?? "connect_failed");
			reject(error);
		};
		const onOpen = () => {
			if (settled) {
				return;
			}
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
