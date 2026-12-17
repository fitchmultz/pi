import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { isTransportFetch, markTransportFetch } from "@earendil-works/pi-ai";
import * as undici from "undici";

export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;
// Node's 250ms default can terminate valid connection attempts on high-latency routes.
const DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;
export const PRECONNECT_TTL_MS = 15_000;
const MAX_PRECONNECT_ORIGINS = 4;

export const HTTP_IDLE_TIMEOUT_CHOICES = [
	{ label: "30 sec", timeoutMs: 30_000 },
	{ label: "1 min", timeoutMs: 60_000 },
	{ label: "2 min", timeoutMs: 120_000 },
	{ label: "5 min", timeoutMs: 300_000 },
	{ label: "20 min", timeoutMs: 1_200_000 },
	{ label: "disabled", timeoutMs: 0 },
] as const;

interface SessionTransport {
	dispatcher: HttpDispatcher;
	fetch?: typeof globalThis.fetch;
}

const originalGlobalFetch = globalThis.fetch;
let installedGlobalFetch: typeof globalThis.fetch | undefined;
const initialGlobalDispatcher = undici.getGlobalDispatcher();
let activeDispatcher: HttpDispatcher | undefined;
let activeDispatcherSignature: string | undefined;
const MAX_SESSION_DISPATCHERS = 8;
const sessionFetches = new Map<string, SessionTransport>();

/** Returns true when `fetchFn` was created by `getSessionHttpFetch` (Pi's own transport wrapper, not a caller fetch). */
export function isSessionTransportFetch(fetchFn: unknown): boolean {
	return isTransportFetch(fetchFn);
}

function resolveEffectiveProxies(httpProxy?: string): {
	httpProxy: string | undefined;
	httpsProxy: string | undefined;
} {
	const fallback = httpProxy?.trim() || undefined;
	// Match Undici's EnvHttpProxyAgent and pi-ai's getProxyEnv: lowercase env vars take precedence.
	const resolvedHttp = process.env.http_proxy ?? process.env.HTTP_PROXY ?? fallback;
	return {
		httpProxy: resolvedHttp,
		httpsProxy: process.env.https_proxy ?? process.env.HTTPS_PROXY ?? resolvedHttp,
	};
}

function getDispatcherSignature(timeoutMs: number, httpProxy?: string): string {
	const proxies = resolveEffectiveProxies(httpProxy);
	return JSON.stringify([
		timeoutMs,
		proxies.httpProxy ?? null,
		proxies.httpsProxy ?? null,
		process.env.NO_PROXY ?? null,
		process.env.no_proxy ?? null,
	]);
}

// Match EnvHttpProxyAgent's NO_PROXY rules, including port-qualified IPv6 and
// wildcard subdomains (which, unlike plain suffixes, do not match the apex).
function bypassesProxy(url: URL): boolean {
	const hostname = url.hostname.replace(/^\[(.+)\]$/, "$1").replace(/^(.+)\.$/, "$1");
	const port = Number(url.port) || 443;
	return (process.env.no_proxy ?? process.env.NO_PROXY ?? "")
		.toLowerCase()
		.split(/[,\s]/)
		.some((entry) => {
			if (!entry) return false;
			const match = entry.match(/^\[(.+)\]:(\d+)$/) ?? entry.match(/^([^:]+):(\d+)$/);
			const entryPort = Number(match?.[2]);
			if (entryPort && entryPort !== port) return false;
			const name = match?.[1] ?? entry.replace(/^\[(.+)\]$/, "$1");
			const suffix = name.replace(/^\*?\./, "").replace(/^(.+)\.$/, "$1");
			return suffix === "*" || (!name.startsWith("*") && hostname === suffix) || hostname.endsWith(`.${suffix}`);
		});
}

class HttpDispatcher extends undici.EnvHttpProxyAgent {
	private readonly baseConnect = undici.buildConnector({
		allowH2: false,
		autoSelectFamilyAttemptTimeout: DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
	});
	private readonly slots = new Map<string, { take(): Socket | undefined; destroy(): void }>();
	private readonly proxied: boolean;
	private stopped = false;

	constructor(timeoutMs: number, httpProxy?: string) {
		const proxies = resolveEffectiveProxies(httpProxy);
		super({
			allowH2: false,
			// Keep HTTP origins on CONNECT tunnels as they were before Undici 8.7.
			proxyTunnel: true,
			bodyTimeout: timeoutMs,
			connect: (options, callback) => {
				const socket =
					options.protocol === "https:" &&
					options.host &&
					(!options.servername || options.servername === options.hostname) &&
					this.slots.get(options.host)?.take();
				// Undici ignores a reentrant resume inside its connect loop.
				if (socket) queueMicrotask(() => callback(null, socket));
				else this.baseConnect(options, callback);
			},
			headersTimeout: timeoutMs,
			...(proxies.httpProxy ? { httpProxy: proxies.httpProxy } : {}),
			...(proxies.httpsProxy ? { httpsProxy: proxies.httpsProxy } : {}),
			clientFactory: createUndiciClient,
			factory: createUndiciOriginDispatcher,
		});
		this.proxied = Boolean(proxies.httpsProxy || proxies.httpProxy);
		withUndiciErrorListener(this);
	}

	preconnect(url: URL): void {
		const { host, protocol, port } = url;
		if (this.stopped || this.slots.has(host) || this.slots.size >= MAX_PRECONNECT_ORIGINS) return;
		if (this.proxied && !bypassesProxy(url)) return;

		let timer: NodeJS.Timeout | undefined;
		const hostname = url.hostname.replace(/^\[(.+)\]$/, "$1");
		// Undici returns the connecting socket (typed void); keep it so shutdown
		// can also cancel DNS/TCP/TLS work before the secure callback fires.
		const socket = this.baseConnect({ hostname, host, protocol, port }, (_error, connected) => {
			if (connected && !connected.destroyed) timer = setTimeout(destroy, PRECONNECT_TTL_MS).unref();
		}) as unknown as Socket;
		const detach = () => {
			this.slots.delete(host);
			clearTimeout(timer);
			socket.off("close", destroy).off("end", destroy).off("error", destroy).off("timeout", destroy);
		};
		const destroy = () => {
			detach();
			socket.destroy();
		};
		socket.unref().once("close", destroy).once("end", destroy).once("error", destroy).once("timeout", destroy);
		this.slots.set(host, {
			take() {
				if (!timer || socket.destroyed || !socket.readable || !socket.writable) {
					destroy();
					return undefined;
				}
				detach();
				return socket.ref();
			},
			destroy,
		});
	}

	private stopPreconnects(): void {
		this.stopped = true;
		for (const slot of this.slots.values()) slot.destroy();
	}

	override close(): Promise<void>;
	override close(callback: () => void): void;
	override close(callback?: () => void): Promise<void> | void {
		this.stopPreconnects();
		return callback ? super.close(callback) : super.close();
	}

	override destroy(): Promise<void>;
	override destroy(error: Error | null): Promise<void>;
	override destroy(callback: () => void): void;
	override destroy(error: Error | null, callback: () => void): void;
	override destroy(error: Error | null | (() => void) = null, callback?: () => void): Promise<void> | void {
		this.stopPreconnects();
		if (typeof error === "function") return super.destroy(error);
		return callback ? super.destroy(error, callback) : super.destroy(error);
	}
}

export function parseHttpIdleTimeoutMs(value: unknown): number | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.toLowerCase() === "disabled") {
			return 0;
		}
		if (trimmed.length === 0) {
			return undefined;
		}
		return parseHttpIdleTimeoutMs(Number(trimmed));
	}

	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return undefined;
	}
	return Math.floor(value);
}

export function formatHttpIdleTimeoutMs(timeoutMs: number): string {
	const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.timeoutMs === timeoutMs);
	if (choice) {
		return choice.label;
	}
	return `${timeoutMs / 1000} sec`;
}

const appliedProxyEnv: Partial<Record<"HTTP_PROXY" | "HTTPS_PROXY", string>> = {};

export function applyHttpProxySettings(httpProxy: string | undefined): void {
	const proxy = httpProxy?.trim() || undefined;
	for (const key of ["HTTP_PROXY", "HTTPS_PROXY"] as const) {
		const current = process.env[key];
		const owned = appliedProxyEnv[key] !== undefined && current === appliedProxyEnv[key];
		if (proxy) {
			if (current === undefined || owned) {
				process.env[key] = proxy;
				appliedProxyEnv[key] = proxy;
			} else {
				delete appliedProxyEnv[key];
			}
		} else {
			if (owned) {
				delete process.env[key];
			}
			delete appliedProxyEnv[key];
		}
	}
}

const ignoreUndiciDispatcherError = (_error: unknown): void => {};

// Undici can emit an internal Client "error" while terminating a mid-stream
// fetch body. The body stream still rejects through reader.read(); this listener
// only prevents EventEmitter's unhandled "error" special case from crashing pi.
function withUndiciErrorListener<T extends undici.Dispatcher>(dispatcher: T): T {
	if (dispatcher instanceof EventEmitter) {
		EventEmitter.prototype.on.call(dispatcher, "error", ignoreUndiciDispatcherError);
	}
	return dispatcher;
}

function createUndiciClient(origin: string | URL, options: object): undici.Dispatcher {
	return withUndiciErrorListener(new undici.Client(origin, options as undici.Client.Options));
}

function createUndiciOriginDispatcher(origin: string | URL, options: object): undici.Dispatcher {
	const dispatcherOptions = options as undici.Pool.Options;
	if (dispatcherOptions.connections === 1) {
		return createUndiciClient(origin, dispatcherOptions);
	}
	return withUndiciErrorListener(
		new undici.Pool(origin, {
			...dispatcherOptions,
			factory: createUndiciClient,
		}),
	);
}

export function configureHttpDispatcher(timeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS): void {
	const normalizedTimeoutMs = parseHttpIdleTimeoutMs(timeoutMs);
	if (normalizedTimeoutMs === undefined) {
		throw new Error(`Invalid HTTP idle timeout: ${String(timeoutMs)}`);
	}
	// Bun's native fetch doesn't use Undici. Its compatibility agent has no
	// dispatch/close methods and its buildConnector returns a throwing stub.
	if (process.versions.bun) return;
	const previousDispatcher = activeDispatcher;
	const dispatcher = new HttpDispatcher(normalizedTimeoutMs);
	undici.setGlobalDispatcher(dispatcher);
	activeDispatcher = dispatcher;
	activeDispatcherSignature = getDispatcherSignature(normalizedTimeoutMs);
	void previousDispatcher?.close().catch(() => {});
	// Keep fetch and the dispatcher on the same undici implementation. Node 26.0's
	// bundled fetch can otherwise consume compressed responses through npm undici's
	// dispatcher without decompressing them, causing response.json() failures.
	// If a caller replaced fetch after module load, preserve that deliberate override.
	const shouldInstallGlobals =
		globalThis.fetch === originalGlobalFetch ||
		(installedGlobalFetch !== undefined && globalThis.fetch === installedGlobalFetch);
	if (shouldInstallGlobals) {
		undici.install?.();
		installedGlobalFetch = globalThis.fetch;
	}
}

export interface HttpTransportSettings {
	httpIdleTimeoutMs: number;
	httpProxy?: string;
}

/**
 * Return a per-session `fetch` bound to an isolated Undici dispatcher matching the session's
 * `httpIdleTimeoutMs` and `httpProxy` settings without mutating process-wide globals.
 *
 * Returns `undefined` when the host replaced `globalThis.fetch` or the global Undici dispatcher,
 * when the CLI/RPC global dispatcher already matches, or when neither the process nor the session
 * overrides Node's default timeout/proxy.
 */
export function getSessionHttpFetch(settings: HttpTransportSettings): typeof globalThis.fetch | undefined {
	return getSessionTransport(settings)?.fetch;
}

/** Start TLS only, on the same direct route a subsequent fetch would use. */
export function preconnectSessionHttp(settings: HttpTransportSettings, baseUrl: string): void {
	const url = URL.parse(baseUrl);
	if (url?.protocol === "https:") getSessionTransport(settings)?.dispatcher.preconnect(url);
}

function getSessionTransport(settings: HttpTransportSettings): SessionTransport | undefined {
	if (process.versions.bun) return undefined;
	const fetchOverridden =
		globalThis.fetch !== originalGlobalFetch &&
		(installedGlobalFetch === undefined || globalThis.fetch !== installedGlobalFetch);
	if (fetchOverridden) {
		return undefined;
	}

	const currentGlobalDispatcher = undici.getGlobalDispatcher();
	const globalDispatcherOverridden =
		currentGlobalDispatcher !== initialGlobalDispatcher && currentGlobalDispatcher !== activeDispatcher;
	if (globalDispatcherOverridden) {
		return undefined;
	}

	const normalizedTimeoutMs = parseHttpIdleTimeoutMs(settings.httpIdleTimeoutMs);
	if (normalizedTimeoutMs === undefined) {
		throw new Error(`Invalid HTTP idle timeout: ${String(settings.httpIdleTimeoutMs)}`);
	}
	const proxy = settings.httpProxy?.trim() || undefined;
	const signature = getDispatcherSignature(normalizedTimeoutMs, proxy);

	if (
		activeDispatcher !== undefined &&
		currentGlobalDispatcher === activeDispatcher &&
		activeDispatcherSignature === signature
	) {
		return { dispatcher: activeDispatcher };
	}
	if (activeDispatcher === undefined && normalizedTimeoutMs === DEFAULT_HTTP_IDLE_TIMEOUT_MS && proxy === undefined) {
		return undefined;
	}

	const cached = sessionFetches.get(signature);
	if (cached) {
		sessionFetches.delete(signature);
		sessionFetches.set(signature, cached);
		return cached;
	}

	const dispatcher = new HttpDispatcher(normalizedTimeoutMs, proxy);
	const sessionFetch = ((
		input: Parameters<typeof globalThis.fetch>[0],
		init?: Parameters<typeof globalThis.fetch>[1],
	) => {
		if (
			typeof globalThis.Request === "function" &&
			input instanceof globalThis.Request &&
			!(input instanceof undici.Request)
		) {
			const mergedInit: undici.RequestInit = {
				method: input.method,
				headers: Array.from(input.headers.entries()),
				body: input.body as undici.RequestInit["body"],
				signal: input.signal,
				...(input.body ? { duplex: "half" as const } : {}),
				...(init as undici.RequestInit),
				dispatcher,
			};
			return undici.fetch(input.url, mergedInit);
		}
		return undici.fetch(input as undici.RequestInfo, {
			...(init as undici.RequestInit),
			dispatcher,
		});
	}) as unknown as typeof globalThis.fetch;

	markTransportFetch(sessionFetch);
	const transport = { dispatcher, fetch: sessionFetch };
	sessionFetches.set(signature, transport);
	while (sessionFetches.size > MAX_SESSION_DISPATCHERS) {
		const oldest = sessionFetches.entries().next();
		if (oldest.done) break;
		const [oldestKey, oldestEntry] = oldest.value;
		sessionFetches.delete(oldestKey);
		void oldestEntry.dispatcher.close().catch(() => {});
	}
	return transport;
}
