/**
 * The part of the MCP integration that talks to servers: connections, transports, and OAuth
 * sign-in. It pulls in the MCP client, so index.ts loads it through runtime.lazy.ts only when a
 * server is configured.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { hash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	type AuthProvider,
	type CallToolResult,
	JSON_RPC_ERROR_CODES,
	type ListResourcesResult,
	type ListResourceTemplatesResult,
	type ListToolsResult,
	McpAuthRequiredError,
	McpClient,
	McpError,
	McpHttpError,
	McpInitializeRejectedError,
	type McpProtocolMode,
	type McpRequestOptions,
	McpSessionExpiredError,
	McpTimeoutError,
	type Tool as McpTool,
	type McpTransport,
	type ReadResourceResult,
	type Resource,
	type ResourceTemplate,
	STATELESS_PROTOCOL_VERSION,
	StdioTransport,
	StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import {
	type McpAuthProvider,
	McpOAuthAuthorizationRequiredError,
	type McpOAuthSettings,
	type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import { VERSION } from "../../config.ts";
import { resolveConfigValueOrThrow, resolveHeadersOrThrow } from "../../core/resolve-config-value.ts";
import { sliceTail } from "../../core/tools/truncate.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import type { McpServerEntry } from "./config.ts";
import type { McpServerLog } from "./log.ts";
import { createMcpAuthProvider, type McpOAuthCredentialStore } from "./oauth.ts";
import type { McpResourceServer } from "./resources.ts";
import type { McpToolCaller } from "./tools.ts";

export { McpSignInCancelledError } from "@earendil-works/pi-mcp/oauth";
export { McpServerLog } from "./log.ts";
export { McpOAuthCredentialStore, signInMcpServer } from "./oauth.ts";

const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2_000;
/** Delays between attempts to connect to an HTTP server that failed with a transient error. */
const CONNECT_RETRY_DELAYS_MS = [250, 1_000];
/**
 * Delays before reopening the tool change subscription of a server on MCP 2026-07-28 after it ended,
 * by the number of ends in a row. A subscription open longer than the last delay resets the count;
 * after the last delay, tool changes are not followed until the next connection.
 */
const LISTEN_RETRY_DELAYS_MS = [1_000, 5_000, 30_000];
/**
 * Bounds `server/discover` of a stdio server started again after it rejected `initialize`. It already
 * answered once; a legacy server that ignores the request must not hold up the error.
 */
const RESTART_CONNECT_TIMEOUT_MS = 10_000;

/** Connecting retains the previous error; a connected server can report a failed tools refresh. */
type ServerStatus =
	| { state: "needs-auth" }
	| { state: "connecting" | "connected"; error: string | undefined }
	| { state: "disconnected" | "failed"; error: string };

type ServerState = ServerStatus["state"] | "closed";

/** Never shared across connections, even for a public catalog. */
interface ToolCatalog {
	ttlMs?: number;
	cacheScope?: ListToolsResult["cacheScope"];
	fetchedAt: number;
	authorization?: string;
	invalidated: boolean;
	refreshing?: Promise<void>;
}

function authorizationKey(token: string | undefined): string | undefined {
	return token === undefined ? undefined : hash("sha256", token);
}

// Bind the credential actually used by the transport (including a 401 retry) to this listing.
// A concurrent tool call can already be using a different credential when the response arrives.
const listing = new AsyncLocalStorage<{ authorization?: string }>();

class CatalogClient extends McpClient {
	override listToolsWithMetadata(options?: McpRequestOptions): Promise<ListToolsResult> {
		return listing.run({}, () => super.listToolsWithMetadata(options));
	}
}

export type McpTransportFactory = (
	entry: McpServerEntry,
	cwd: string,
	authProvider: AuthProvider | undefined,
) => McpTransport;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Network failures and overloaded or restarting servers, which are worth another attempt. */
function isTransientError(error: unknown): boolean {
	if (error instanceof McpHttpError) {
		return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501);
	}
	return error instanceof TypeError;
}

function signInRequiredMessage(entry: McpServerEntry): string {
	const provider = "url" in entry.config ? entry.config.auth?.provider : undefined;
	return `MCP server "${entry.name}" requires sign-in. Run ${provider ? `/login ${provider}` : "/mcp"} to sign in.`;
}

/** HTTP servers authenticate with OAuth unless the config supplies an `Authorization` header or `auth`. */
function usesOAuth(entry: McpServerEntry): boolean {
	const { config } = entry;
	if (!("url" in config) || config.auth) return false;
	return !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization");
}

/** `~` and `~/…` (also `~\…` on Windows) name the home directory, like in a shell. */
function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return join(homedir(), value.slice(2));
	}
	return value;
}

export function createDefaultTransport(
	entry: McpServerEntry,
	cwd: string,
	authProvider: AuthProvider | undefined,
): McpTransport {
	const { config, name } = entry;
	if ("url" in config) {
		return new StreamableHttpTransport({
			url: config.url,
			headers: resolveHeadersOrThrow(config.headers, `MCP server "${name}"`),
			authProvider,
		});
	}
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(config.env ?? {})) {
		env[key] = resolveConfigValueOrThrow(value, `MCP server "${name}" env "${key}"`);
	}
	return new StdioTransport({
		command: expandHome(config.command),
		args: config.args?.map(expandHome),
		cwd: resolve(cwd, expandHome(config.cwd ?? ".")),
		env,
		stderr: "pipe",
	});
}

/** Servers that do not implement `resources/templates/list` have no templates. */
async function withoutTemplates<T>(list: () => Promise<T>, empty: T): Promise<T> {
	try {
		return await list();
	} catch (error) {
		if (error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound) return empty;
		throw error;
	}
}

/** One configured server. Reconnects lazily when a call finds the connection gone. */
export class McpServerConnection implements McpToolCaller, McpResourceServer {
	readonly entry: McpServerEntry;
	tools: McpTool[] = [];
	/**
	 * Whether the server offers resources, which the resource tools list and read on demand. They are
	 * not listed at connect: listing every resource can take long (a large drive, say).
	 */
	hasResources = false;
	/** Server instructions from `initialize`, describing its tools as a group. */
	instructions: string | undefined;
	/** Last OAuth challenge from the server; sign-in uses its resource metadata URL and scope. */
	challenge: OAuthChallenge | undefined;
	private status: ServerStatus = { state: "connecting", error: undefined };
	private client: McpClient | undefined;
	private catalog: ToolCatalog | undefined;
	private opening: Promise<McpClient> | undefined;
	private readonly inFlight = new Map<McpClient, { count: number; expired: boolean }>();
	/** Closes started by `dropClient` that have not finished; `close()` waits for them. */
	private readonly dropping = new Set<Promise<void>>();
	/** Aborted by `close()`; cancels a connect in progress, including the wait between retries. */
	private readonly shutdown = new AbortController();
	/** Stderr of the last stdio server that failed to connect. */
	private stderrTail: string | undefined;
	private readonly cwd: string;
	private readonly createTransport: McpTransportFactory;
	private readonly authProvider: McpAuthProvider | undefined;
	private readonly onTools: (connection: McpServerConnection) => void;
	private readonly onChange: ((connection: McpServerConnection) => void) | undefined;
	private readonly log: McpServerLog | undefined;
	private readonly beforeRequest: (() => void) | undefined;
	pendingRequests = 0;

	constructor(options: {
		entry: McpServerEntry;
		cwd: string;
		createTransport: McpTransportFactory;
		credentials: McpOAuthCredentialStore;
		/** The current token of a pi provider, for servers with `auth.provider`. */
		providerToken?: (provider: string) => Promise<string | undefined>;
		onTools: (connection: McpServerConnection) => void;
		/** Called when `state`, `error`, or `tools` change. */
		onChange?: (connection: McpServerConnection) => void;
		/** Receives the server's log messages (`notifications/message`). */
		log?: McpServerLog;
		beforeRequest?: () => void;
	}) {
		this.entry = options.entry;
		this.cwd = options.cwd;
		this.createTransport = options.createTransport;
		this.onTools = options.onTools;
		this.onChange = options.onChange;
		this.log = options.log;
		this.beforeRequest = options.beforeRequest;
		const url = this.oauthUrl;
		const provider = "url" in this.entry.config ? this.entry.config.auth?.provider : undefined;
		this.authProvider = url
			? createMcpAuthProvider({
					serverUrl: url,
					store: options.credentials.forServer(this.entry.name, url),
					settings: () => this.oauthSettings(),
					onChallenge: (challenge) => {
						this.challenge = challenge;
					},
				})
			: provider
				? // Read on every request, so the provider's refreshes apply; MCP stores no copy.
					{ token: async () => options.providerToken?.(provider), settled: async () => {} }
				: undefined;
	}

	get name(): string {
		return this.entry.name;
	}

	get state(): ServerState {
		return this.closed ? "closed" : this.status.state;
	}

	get error(): string | undefined {
		return this.status.state === "needs-auth" ? undefined : this.status.error;
	}

	private get closed(): boolean {
		return this.shutdown.signal.aborted;
	}

	get timeoutMs(): number {
		return (this.entry.config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
	}

	/** Server URL when the server authenticates with OAuth. */
	get oauthUrl(): string | undefined {
		return usesOAuth(this.entry) && "url" in this.entry.config ? this.entry.config.url : undefined;
	}

	oauthSettings(): McpOAuthSettings {
		const oauth = "url" in this.entry.config ? this.entry.config.oauth : undefined;
		if (!oauth) return {};
		return {
			clientId: oauth.clientId,
			clientSecret:
				oauth.clientSecret === undefined
					? undefined
					: resolveConfigValueOrThrow(oauth.clientSecret, `MCP server "${this.entry.name}" oauth.clientSecret`),
			callbackPort: oauth.callbackPort,
			callbackUrl: oauth.callbackUrl,
			scope: oauth.scope,
			clientName: oauth.clientName,
			clientRegistration: oauth.clientRegistration,
			authServerMetadataUrl: oauth.authServerMetadataUrl ? new URL(oauth.authServerMetadataUrl) : undefined,
		};
	}

	getClient(): Promise<McpClient> {
		if (this.closed) return Promise.reject(new Error(`MCP server "${this.entry.name}" is shut down`));
		if (this.client?.connectionState === "connected") return Promise.resolve(this.client);
		this.opening ??= this.open().finally(() => {
			this.opening = undefined;
		});
		return this.opening;
	}

	callTool(name: string, args: Record<string, unknown>, options: McpRequestOptions): Promise<CallToolResult> {
		return this.withClient((client) => client.callTool(name, args, options));
	}

	readResource(uri: string, options: McpRequestOptions): Promise<ReadResourceResult> {
		return this.withClient((client) => client.readResource(uri, options), true);
	}

	resourcesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourcesResult> {
		return this.withClient((client) => client.listResourcesPage(cursor, options), true);
	}

	resourceTemplatesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourceTemplatesResult> {
		return this.withClient(
			(client) =>
				withoutTemplates(() => client.listResourceTemplatesPage(cursor, options), { resourceTemplates: [] }),
			true,
		);
	}

	allResources(options: McpRequestOptions): Promise<Resource[]> {
		return this.withClient((client) => client.listResources(options), true);
	}

	allResourceTemplates(options: McpRequestOptions): Promise<ResourceTemplate[]> {
		return this.withClient((client) => withoutTemplates(() => client.listResourceTemplates(options), []), true);
	}

	/**
	 * Run a request, reconnecting when needed. `readOnly` requests are retried once after a transient
	 * HTTP error; tool calls are not, since they may have run.
	 */
	private async withClient<T>(run: (client: McpClient) => Promise<T>, readOnly = false): Promise<T> {
		this.beforeRequest?.();
		this.pendingRequests++;
		try {
			for (let attempt = 1; ; attempt++) {
				const client = await this.getClient();
				const flight = this.inFlight.get(client) ?? { count: 0, expired: false };
				this.inFlight.set(client, flight);
				flight.count++;
				try {
					return await run(client);
				} catch (error) {
					if (error instanceof McpSessionExpiredError) {
						// The server no longer knows the session (restart, deploy), so it did not run the request.
						// Let other calls on this client receive their own 404 before closing it.
						if (this.client === client) {
							this.client = undefined;
							flight.expired = true;
						}
						if (attempt === 1) continue;
						throw error;
					}
					if (this.needsSignIn(error)) {
						if (!flight.expired) {
							const wasCurrent = this.client === client;
							const status = this.status;
							await this.dropClient(client);
							// A replacement can be connecting or failed without a current client.
							if (wasCurrent && this.status === status && !this.client) {
								this.report({ state: "needs-auth" });
							}
						}
						throw new Error(signInRequiredMessage(this.entry));
					}
					if (!(readOnly && attempt === 1 && error instanceof McpHttpError && isTransientError(error))) {
						throw error;
					}
				} finally {
					if (--flight.count === 0 && this.inFlight.delete(client) && flight.expired) {
						void this.dropClient(client);
					}
				}
				await sleep(CONNECT_RETRY_DELAYS_MS[0]);
			}
		} finally {
			this.pendingRequests--;
		}
	}

	/** Connect again with fresh credentials, for example after signing in. */
	async reconnect(): Promise<void> {
		await this.opening?.catch(() => undefined);
		if (this.client) await this.dropClient(this.client);
		await this.getClient();
	}

	/** Disconnect after the stored credentials were removed. */
	async signOut(): Promise<void> {
		await this.opening?.catch(() => undefined);
		if (this.client) await this.dropClient(this.client);
		this.report({ state: "needs-auth" });
	}

	/** OAuth servers that still reject the request after a refresh need the user to sign in again. */
	private needsSignIn(error: unknown): boolean {
		return (
			error instanceof McpOAuthAuthorizationRequiredError ||
			(this.authProvider !== undefined && error instanceof McpAuthRequiredError)
		);
	}

	/** Reports a new status; a shut-down connection stays `closed`. */
	private report(status: ServerStatus): void {
		if (this.closed) return;
		this.status = status;
		if (status.state === "needs-auth" && this.catalog?.cacheScope === "private" && this.tools.length) {
			this.tools = [];
			this.onTools(this);
		}
		this.changed();
	}

	private changed(): void {
		this.onChange?.(this);
	}

	private async dropClient(client: McpClient): Promise<void> {
		if (this.client === client) this.client = undefined;
		const closing = client.close().catch(() => undefined);
		this.dropping.add(closing);
		await closing;
		this.dropping.delete(closing);
	}

	private async open(): Promise<McpClient> {
		this.report({ state: "connecting", error: this.error });
		const retries = "url" in this.entry.config ? CONNECT_RETRY_DELAYS_MS : [];
		const configured = this.entry.config.protocol;
		let protocol: McpProtocolMode = configured ?? "auto";
		/** Set once a stdio server was started again with the stateless revision; reported if that fails too. */
		let rejected: McpInitializeRejectedError | undefined;
		for (let attempt = 0; ; ) {
			this.stderrTail = undefined;
			try {
				return await this.connectOnce(protocol, rejected ? RESTART_CONNECT_TIMEOUT_MS : undefined);
			} catch (error) {
				// A stdio server that only speaks the stateless revision may exit after rejecting `initialize`
				// (rmcp servers do), or refuse it on that process; start it once more with that revision.
				// Not after a timeout: that server ignores requests it does not know.
				const restart =
					configured === undefined &&
					!rejected &&
					!("url" in this.entry.config) &&
					error instanceof McpInitializeRejectedError &&
					!(error.discoverError instanceof McpTimeoutError);
				if (restart && !this.closed) {
					rejected = error;
					protocol = STATELESS_PROTOCOL_VERSION;
					continue;
				}
				const reported = rejected ?? error;
				const delay = retries[attempt++];
				if (this.closed || delay === undefined || !isTransientError(error)) {
					throw this.connectFailed(reported);
				}
				await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
				if (this.closed) throw this.connectFailed(reported);
			}
		}
	}

	private async connectOnce(protocol: McpProtocolMode, connectTimeoutMs?: number): Promise<McpClient> {
		const log = this.log;
		const catalog: ToolCatalog = { fetchedAt: 0, invalidated: false };
		const client = new CatalogClient({
			name: "pi",
			version: VERSION,
			protocol,
			requestTimeoutMs: this.timeoutMs,
			getToolListAuthorization: () => listing.getStore()?.authorization,
			onToolsListed: ({ tools, ttlMs, cacheScope }, fetchedAt) => {
				Object.assign(catalog, { ttlMs, cacheScope, fetchedAt, authorization: listing.getStore()?.authorization });
				// Initial publication waits for setup. Relists, including header retries, publish here.
				if (this.client !== client || this.closed) return;
				if (!isDeepStrictEqual(this.tools, tools)) {
					this.tools = tools;
					this.onTools(this);
				}
				this.report({ state: "connected", error: undefined });
			},
			...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs: Math.min(connectTimeoutMs, this.timeoutMs) }),
			roots: [{ uri: pathToFileURL(this.cwd).href, name: basename(this.cwd) }],
			// Servers on the stateless revision send log messages only for requests that ask for them.
			...(log ? { logLevel: "info" as const } : {}),
		});
		if (log) client.onNotification("notifications/message", (params) => log.write(this.entry.name, params));
		// Closing the client fails its pending initialize or discovery requests and closes the transport. Each call
		// waits for the transport, also when shutdown already started closing it.
		const closeClient = () => client.close().catch(() => undefined);
		this.shutdown.signal.addEventListener("abort", closeClient, { once: true });
		let transport: McpTransport | undefined;
		try {
			const auth = this.authProvider;
			transport = this.createTransport(
				this.entry,
				this.cwd,
				auth && {
					...auth,
					token: async () => {
						const token = await auth.token();
						const request = listing.getStore();
						if (request) request.authorization = authorizationKey(token);
						return token;
					},
				},
			);
			await client.connect(transport);
			client.onNotification("notifications/tools/list_changed", () => {
				catalog.invalidated = true;
				if (client === this.client) void this.refreshIfStale();
			});
			const stdio = transport instanceof StdioTransport ? transport : undefined;
			client.onClose(() => this.handleClientClose(client, stdio));
			// Servers without the tools capability (prompts or resources only) do not answer tools/list.
			const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
			if (this.closed) throw new Error("shut down while connecting");
			if (client.connectionState !== "connected") throw new Error("connection closed during setup");
			this.client = client;
			this.catalog = catalog;
			this.tools = tools;
			this.hasResources = client.serverCapabilities?.resources !== undefined;
			this.instructions = client.instructions?.trim() || undefined;
			this.status = { state: "connected", error: undefined };
			this.onTools(this);
			this.changed();
			if (catalog.invalidated) void this.refreshIfStale();
			if (client.protocolVersion === STATELESS_PROTOCOL_VERSION && client.serverCapabilities?.tools?.listChanged) {
				void this.watchToolChanges(client);
			}
			return client;
		} catch (error) {
			await closeClient();
			if (transport instanceof StdioTransport) {
				this.stderrTail = sliceTail(transport.stderr.trim(), STDERR_TAIL_CHARS) || undefined;
			}
			throw error;
		} finally {
			this.shutdown.signal.removeEventListener("abort", closeClient);
		}
	}

	private connectFailed(error: unknown): Error {
		if (this.needsSignIn(error) && !this.closed) {
			this.report({ state: "needs-auth" });
			return new Error(signInRequiredMessage(this.entry));
		}
		const message = this.stderrTail ? `${errorMessage(error)}\n${this.stderrTail}` : errorMessage(error);
		this.report({ state: "failed", error: message });
		return new Error(`MCP server "${this.entry.name}" failed to connect: ${message}`);
	}

	/** The transport dropped. The next call reconnects; until then the status shows why. */
	private handleClientClose(client: McpClient, stdio: StdioTransport | undefined): void {
		if (this.client !== client || this.closed) return;
		this.client = undefined;
		const stderr = stdio ? sliceTail(stdio.stderr.trim(), STDERR_TAIL_CHARS) : undefined;
		this.report({ state: "disconnected", error: stderr ? `Connection closed\n${stderr}` : "Connection closed" });
	}

	/**
	 * Servers on MCP 2026-07-28 send tool list changes only on a `subscriptions/listen` stream. Keep one
	 * open while `client` is the connection, reopen it when it ends, and refresh the tools after
	 * reopening: changes in between were missed.
	 */
	private async watchToolChanges(client: McpClient): Promise<void> {
		const current = () => this.client === client && !this.closed && client.connectionState === "connected";
		const lastDelay = LISTEN_RETRY_DELAYS_MS[LISTEN_RETRY_DELAYS_MS.length - 1] ?? 0;
		let ends = 0;
		for (let opened = 0; current(); opened++) {
			const openedAt = Date.now();
			try {
				const subscription = await client.listen({ toolsListChanged: true }, { signal: this.shutdown.signal });
				if (!subscription.notifications.toolsListChanged) {
					subscription.close();
					return;
				}
				if (opened > 0 && current() && this.catalog) {
					this.catalog.invalidated = true;
					void this.refreshIfStale();
				}
				await subscription.closed;
			} catch {
				// A failed subscription is reopened below, like one that ended.
			}
			ends = Date.now() - openedAt > lastDelay ? 1 : ends + 1;
			const delay = LISTEN_RETRY_DELAYS_MS[ends - 1];
			if (delay === undefined || !current()) return;
			await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
		}
	}

	/** Discovery joins an overlapping listing. Zero TTL never carries freshness to the next lookup. */
	async refreshIfStale(): Promise<void> {
		const { client, catalog } = this;
		if (!client || !catalog || this.closed) return;
		if (catalog.refreshing) return catalog.refreshing;
		if (!catalog.invalidated && catalog.ttlMs === undefined && catalog.cacheScope !== "private") return;
		catalog.refreshing = this.refreshTools(client, catalog).finally(() => {
			catalog.refreshing = undefined;
		});
		await catalog.refreshing;
	}

	private async refreshTools(client: McpClient, catalog: ToolCatalog): Promise<void> {
		this.pendingRequests++;
		try {
			const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(Math.ceil(this.timeoutMs))]);
			if (catalog.cacheScope === "private" && this.authProvider) {
				const current = authorizationKey(await raceWithAbortSignal(this.authProvider.token(), signal));
				if (this.client !== client || this.closed) return;
				if (current !== catalog.authorization) {
					catalog.invalidated = true;
					this.tools = [];
					this.onTools(this);
				}
			}
			if (
				!catalog.invalidated &&
				(catalog.ttlMs === undefined || (catalog.ttlMs > 0 && Date.now() < catalog.fetchedAt + catalog.ttlMs))
			)
				return;
			// A change arriving during pagination invalidates that pass, not the one after it.
			do {
				catalog.invalidated = false;
				await client.listTools({ signal });
			} while (catalog.invalidated && this.client === client && !this.closed && !signal.aborted);
		} catch (error) {
			// A dropped client's refresh failure must not overwrite its disconnect reason.
			if (this.client === client) {
				catalog.invalidated = true;
				if (this.needsSignIn(error)) {
					await this.dropClient(client);
					if (!this.client) this.report({ state: "needs-auth" });
					return;
				}
				this.report({ state: "connected", error: `Failed to refresh tools: ${errorMessage(error)}` });
			}
		} finally {
			this.pendingRequests--;
		}
	}

	/** Waits for current, connecting, and detached clients to close. */
	async close(): Promise<void> {
		this.shutdown.abort();
		this.changed();
		if (this.client) void this.dropClient(this.client);
		for (const [client, flight] of this.inFlight) {
			if (!flight.expired) continue;
			this.inFlight.delete(client); // Shutdown owns this close rather than the last call's cleanup.
			void this.dropClient(client);
		}
		await Promise.all([this.opening?.catch(() => undefined), ...this.dropping]);
		// A refresh the server already answered may have rotated the refresh token; exiting before the
		// new tokens are saved would lose the grant.
		await this.authProvider?.settled();
	}
}
