// Server-side resolution, explicit-header precedence, and debug/telemetry/error redaction for MCP `headers` and `env`.
// Secret-backed values are resolved through `McpSecretResolver` (backed by Roam Secrets) only at connection time;
// resolved values are never persisted and are redacted before leaving the transport layer.

import type { Context, FolderPath } from "@earendil-works/pi-roam/v1";
import type { StreamableHttpTransport } from "@earendil-works/pi-roam/v1/server";
import { isSecretReference, type McpConfigValue, type McpTransport, type McpTransportInput } from "./contract.ts";
import type { McpSecretResolver, StoredSecretBinding } from "./store.ts";

/** Replacement marker written in place of redacted secret values in debug, telemetry, and error output. */
export const REDACTED = "[REDACTED]";

/** Fetch signature accepted by `StreamableHttpTransport`. */
export type McpTransportFetch = NonNullable<ConstructorParameters<typeof StreamableHttpTransport>[0]["fetch"]>;

/** Redacted debug/telemetry projection of an MCP transport (never contains resolved secret values). */
export type RedactedMcpTransport =
	| {
			readonly kind: "http";
			readonly url: string;
			readonly headers?: Readonly<Record<string, McpConfigValue>>;
	  }
	| {
			readonly kind: "stdio";
			readonly command: string;
			readonly args: readonly string[];
			readonly folder?: string;
			readonly env?: Readonly<Record<string, McpConfigValue>>;
	  };

/** Connection-ready MCP transport parameters resolved from stored references and Roam Secrets. */
export type ResolvedMcpTransport =
	| {
			readonly kind: "http";
			readonly url: string;
			readonly headers: Record<string, string>;
			readonly explicitHeaders: Record<string, string>;
			readonly secretValues: readonly string[];
			readonly debug: RedactedMcpTransport;
	  }
	| {
			readonly kind: "stdio";
			readonly command: string;
			readonly args: readonly string[];
			readonly folder?: FolderPath;
			readonly env: Record<string, string>;
			readonly secretValues: readonly string[];
			readonly debug: RedactedMcpTransport;
	  };

/** Pattern identifying sensitive header or environment keys whose literal values should be redacted in debug output. */
const SENSITIVE_KEY_RE =
	/(authorization|cookie|token|secret|api[-_]?key|private[-_]?key|password|passwd|credential|auth)/i;

/** The scheme itself may already have scrolled out of a bounded stderr buffer. */
const URL_USERINFO_RE = /(:\/\/)[^\s/?#@]+@/g;

/** Common raw API credentials can also pass the secret-name grammar. Never display those as references. */
const RAW_CREDENTIAL_RE =
	/^(?:sk[-_]|rk_(?:live|test)_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|eyJ[\w-]+\.|(?:AKIA|ASIA)[0-9A-Z]{16})/;

/**
 * Merges default HTTP headers with explicitly configured headers, preserving case-insensitive precedence of `explicit`
 * over `defaults`.
 */
export function mergeMcpHeaders(
	defaults: Readonly<Record<string, string>> | undefined,
	explicit: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
	const merged: Record<string, string> = {};
	const explicitLower = new Set<string>();
	if (explicit !== undefined) {
		for (const name of Object.keys(explicit)) {
			explicitLower.add(name.toLowerCase());
		}
	}
	if (defaults !== undefined) {
		for (const [name, value] of Object.entries(defaults)) {
			if (!explicitLower.has(name.toLowerCase())) {
				merged[name] = value;
			}
		}
	}
	if (explicit !== undefined) {
		for (const [name, value] of Object.entries(explicit)) {
			merged[name] = value;
		}
	}
	return merged;
}

/** Whether `headers` defines `name` (case-insensitive). */
export function hasMcpHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
	const target = name.toLowerCase();
	return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

/** Maximum number of HTTP redirects followed by `withExplicitHeadersFetch` (matches Fetch spec). */
const MAX_REDIRECTS = 20;

/** HTTP redirect status codes handled when protecting explicit headers across origins. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Request headers describing the body, dropped when a redirect turns the request into a `GET`. */
const BODY_HEADERS = ["content-type", "content-length", "content-encoding", "content-language", "content-location"];

/** Standard credential headers dropped on any cross-origin redirect (matching `packages/env/src/http.ts`). */
const CREDENTIAL_HEADERS = ["authorization", "proxy-authorization", "cookie", "host"];

/** Extracts a `URL` from a Fetch `input` (`string | URL`), or `undefined` when unparseable. */
function requestUrlOf(input: Parameters<McpTransportFetch>[0]): URL | undefined {
	if (input instanceof URL) {
		return input;
	}
	return URL.canParse(input) ? new URL(input) : undefined;
}

/** Validates redirect policy and returns the next `URL` when a redirect should be followed, or `undefined` to return as-is. */
async function resolveRedirectTarget(
	response: Response,
	currentUrl: URL | undefined,
	callerRedirect: RequestRedirect,
	hops: number,
): Promise<URL | undefined> {
	const location = response.headers.get("location");
	if (!REDIRECT_STATUSES.has(response.status) || location === null || currentUrl === undefined) {
		return undefined;
	}
	if (callerRedirect === "manual") {
		return undefined;
	}
	await response.body?.cancel().catch(() => undefined);
	const next = new URL(location, currentUrl);
	if (callerRedirect === "error" || hops >= MAX_REDIRECTS || !/^https?:$/.test(next.protocol)) {
		throw new TypeError("fetch failed", { cause: new Error(`Redirect to ${next.href} not followed`) });
	}
	return next;
}

/**
 * Builds the next hop's `RequestInit` for a redirect response (matching `packages/env/src/http.ts` semantics),
 * preserving `HEAD` on 303 and stripping standard credential headers plus injected explicit headers cross-origin.
 */
function nextRedirectInit(
	status: number,
	currentInit: RequestInit,
	explicitNames: ReadonlySet<string>,
	crossOrigin: boolean,
): RequestInit {
	const headers = new Headers(currentInit.headers);
	if (crossOrigin) {
		for (const name of CREDENTIAL_HEADERS) {
			headers.delete(name);
		}
		for (const name of explicitNames) {
			headers.delete(name);
		}
	}
	const method = (currentInit.method ?? "GET").toUpperCase();
	const convertToGet =
		((status === 301 || status === 302) && method === "POST") || (status === 303 && method !== "HEAD");
	if (convertToGet) {
		for (const name of BODY_HEADERS) {
			headers.delete(name);
		}
		const { body: _droppedBody, ...rest } = currentInit;
		return { ...rest, method: "GET", headers, redirect: "manual" };
	}
	return { ...currentInit, headers, redirect: "manual" };
}

/**
 * Wraps `baseFetch` so resolved explicit headers are injected ONLY on requests targeting the configured MCP endpoint
 * `serverUrl` (never on OAuth discovery/refresh requests that `StreamableHttpTransport` forwards through the same
 * `fetch`), preserving explicit-header precedence over transport defaults while stripping standard credential headers
 * and injected explicit headers on any cross-origin redirect.
 */
export function withExplicitHeadersFetch(
	explicit: Readonly<Record<string, string>>,
	serverUrl: string | URL,
	baseFetch: McpTransportFetch = globalThis.fetch,
): McpTransportFetch {
	const entries = Object.entries(explicit);
	if (entries.length === 0) {
		return baseFetch;
	}
	const configuredUrl = new URL(serverUrl);
	const configuredHref = configuredUrl.href;
	const configuredOrigin = configuredUrl.origin;
	const explicitNames = new Set(entries.map(([name]) => name.toLowerCase()));
	return async (input, init) => {
		const initialUrl = requestUrlOf(input);
		if (initialUrl === undefined || initialUrl.href !== configuredHref) {
			return baseFetch(input, init);
		}
		const callerRedirect = init?.redirect ?? "follow";
		const initialHeaders = new Headers(init?.headers);
		for (const [name, value] of entries) {
			initialHeaders.set(name, value);
		}
		let currentInput: Parameters<McpTransportFetch>[0] = input;
		let currentUrl: URL = initialUrl;
		let currentInit: RequestInit = { ...init, headers: initialHeaders, redirect: "manual" };

		for (let hops = 0; ; hops++) {
			const response = await baseFetch(currentInput, currentInit);
			const nextUrl = await resolveRedirectTarget(response, currentUrl, callerRedirect, hops);
			if (nextUrl === undefined) {
				return response;
			}
			const crossOrigin = nextUrl.origin !== currentUrl.origin || nextUrl.origin !== configuredOrigin;
			currentInit = nextRedirectInit(response.status, currentInit, explicitNames, crossOrigin);
			currentUrl = nextUrl;
			currentInput = nextUrl.href;
		}
	};
}

/**
 * Resolves `headers` / `env` (including Roam Secrets references) before transport creation, merging explicit headers
 * over `defaultHeaders` and producing a redacted debug summary alongside the resolved values to redact from errors.
 */
export async function resolveMcpTransportConfig(input: {
	readonly transport: McpTransport;
	readonly secrets: Readonly<Record<string, StoredSecretBinding>>;
	readonly resolver: McpSecretResolver;
	readonly defaultHeaders?: Readonly<Record<string, string>>;
	readonly context: Context;
}): Promise<ResolvedMcpTransport> {
	const { transport, secrets, resolver, defaultHeaders, context } = input;
	switch (transport.kind) {
		case "http": {
			const { resolved, secretValues } = await resolver.resolveHeaders(transport.headers, secrets, context);
			const headers = mergeMcpHeaders(defaultHeaders, resolved);
			return {
				kind: "http",
				url: transport.url,
				headers,
				explicitHeaders: resolved,
				secretValues,
				debug: redactMcpTransportForDebug(transport),
			};
		}
		case "stdio": {
			const { resolved, secretValues } = await resolver.resolveEnv(transport.env, secrets, context);
			return {
				kind: "stdio",
				command: transport.command,
				args: transport.args,
				...(transport.folder === undefined ? {} : { folder: transport.folder }),
				env: resolved,
				secretValues,
				debug: redactMcpTransportForDebug(transport),
			};
		}
	}
}

/** Builds the ordered, deduplicated list of secret needle strings (including HTTP-trimmed, URL-encoded, Base64). */
function secretNeedlesOf(secretValues: readonly string[]): readonly string[] {
	const needles = new Set<string>();
	const addNeedleVariants = (candidate: string): void => {
		if (candidate === "") {
			return;
		}
		needles.add(candidate);
		if (candidate.length >= 4) {
			try {
				const encoded = encodeURIComponent(candidate);
				if (encoded !== candidate) {
					needles.add(encoded);
				}
			} catch {
				// Lone UTF-16 surrogates throw URIError; skip the URL-encoded variant rather than failing redaction.
			}
			const base64 = Buffer.from(candidate, "utf8").toString("base64");
			if (base64 !== candidate) {
				needles.add(base64);
			}
		}
	};
	for (const value of secretValues) {
		if (value === "") {
			continue;
		}
		addNeedleVariants(value);
		// HTTP strips optional whitespace (spaces/tabs) around header values; redact normalized forms too.
		const httpNormalized = value.replace(/^[ \t]+|[ \t]+$/g, "");
		if (httpNormalized !== value) {
			addNeedleVariants(httpNormalized);
		}
		const trimmed = value.trim();
		if (trimmed !== value && trimmed !== httpNormalized) {
			addNeedleVariants(trimmed);
		}
	}
	return [...needles].sort((a, b) => b.length - a.length);
}

/**
 * Replaces every resolved secret value (and its HTTP-trimmed, URL-encoded, and Base64 variants for secrets of
 * length >= 4), plus URL userinfo credentials, in `text` with `REDACTED`.
 */
export function redactMcpSecretValues(text: string, secretValues: readonly string[]): string {
	let output = text.replace(URL_USERINFO_RE, "$1");
	if (secretValues.length === 0 || output === "") {
		return output;
	}
	for (const needle of secretNeedlesOf(secretValues)) {
		if (output.includes(needle)) {
			output = output.replaceAll(needle, REDACTED);
		}
	}
	return output;
}

/**
 * Bounded incremental stderr buffer that redacts secrets across chunk boundaries before truncating to the last
 * `maxChars` characters, so truncation boundaries never split and expose a partial secret.
 */
export class RedactingStderrBuffer {
	readonly #maxChars: number;
	readonly #secretValues: readonly string[];
	readonly #needles: readonly string[];
	#committed = "";
	#tail = "";

	constructor(maxChars: number, secretValues: readonly string[]) {
		this.#maxChars = maxChars;
		this.#secretValues = secretValues;
		this.#needles = secretNeedlesOf(secretValues);
	}

	/** Appends one stderr chunk, redacting across the previous overlap window before committing. */
	push(chunk: string): void {
		const combined = this.#tail + chunk;
		const limit = combined.length - (this.#needles[0]?.length ?? 1) + 1;
		// Only decide a match when even the longest candidate fits. Consume complete matches across the cut.
		let cut = 0;
		let start = 0;
		while (cut < limit) {
			const match = this.#needles.find((needle) => combined.startsWith(needle, cut));
			if (match === undefined) {
				cut++;
				continue;
			}
			this.#committed += combined.slice(start, cut) + REDACTED;
			cut += match.length;
			start = cut;
		}
		this.#committed = (this.#committed + combined.slice(start, cut)).replace(URL_USERINFO_RE, "$1");
		this.#tail = combined.slice(cut);
		// Until the authority ends, keep both possible outcomes: the prefix before credentials and
		// the latest host text if there is no '@'. Either may be needed when the next chunk arrives.
		const pending = /:\/\/[^\s/?#@]*$/.exec(this.#committed);
		const end = pending === null ? this.#committed.length : pending.index + "://".length;
		const prefix = this.#committed.slice(0, end).slice(-Math.max(this.#maxChars, "://".length));
		this.#committed = prefix + this.#committed.slice(end).slice(-this.#maxChars);
	}

	/** Returns the finalized redacted stderr tail, capped to `maxChars`. */
	text(): string {
		const combined = (this.#committed + redactMcpSecretValues(this.#tail, this.#secretValues)).replace(
			URL_USERINFO_RE,
			"$1",
		);
		return combined.length > this.#maxChars ? combined.slice(combined.length - this.#maxChars) : combined;
	}
}

/** Returns a debug-safe entry for one header or env value. */
function redactConfigEntry(name: string, value: McpConfigValue): McpConfigValue {
	if (typeof value === "string") {
		return SENSITIVE_KEY_RE.test(name) ? REDACTED : value;
	}
	return { secret: value.secret, ...(value.key === undefined ? {} : { key: value.key }) };
}

/** Returns a debug/telemetry-safe projection of `transport` with sensitive literals redacted and references intact. */
export function redactMcpTransportForDebug(transport: McpTransport | McpTransportInput): RedactedMcpTransport {
	switch (transport.kind) {
		case "http": {
			const url = transport.url.replace(URL_USERINFO_RE, "$1");
			if (transport.headers === undefined) {
				return { kind: "http", url };
			}
			const headers: Record<string, McpConfigValue> = {};
			for (const [name, value] of Object.entries(transport.headers)) {
				headers[name] = redactConfigEntry(name, value);
			}
			return { kind: "http", url, headers };
		}
		case "stdio": {
			const base = {
				kind: "stdio" as const,
				command: transport.command,
				args: [...transport.args],
				...(transport.folder === undefined ? {} : { folder: transport.folder }),
			};
			if (transport.env === undefined) {
				return base;
			}
			const env: Record<string, McpConfigValue> = {};
			for (const [name, value] of Object.entries(transport.env)) {
				env[name] = redactConfigEntry(name, value);
			}
			return { ...base, env };
		}
	}
}

function safeReferenceName(name: string, secrets: readonly string[], configuredNames: ReadonlySet<string>): boolean {
	if (!configuredNames.has(name) || RAW_CREDENTIAL_RE.test(name)) {
		return false;
	}
	return redactMcpSecretValues(name, secrets) === name;
}

/**
 * Recursively redacts resolved secret values and sensitive header/env strings from arbitrary debug, telemetry, or
 * error payloads while leaving only known, configured `SecretReference` identifiers intact.
 */
export function redactMcpDebugData(
	value: unknown,
	secretValues: readonly string[] = [],
	configuredNames: ReadonlySet<string> = new Set(),
): unknown {
	const seen = new WeakSet<object>();
	const visit = (node: unknown): unknown => {
		if (typeof node === "string") {
			return redactMcpSecretValues(node, secretValues);
		}
		if (typeof node !== "object" || node === null) {
			return node;
		}
		if (seen.has(node)) {
			return "[Circular]";
		}
		seen.add(node);
		if (node instanceof Error) {
			return {
				name: redactMcpSecretValues(node.name, secretValues),
				message: redactMcpSecretValues(node.message, secretValues),
				...(node.cause === undefined ? {} : { cause: visit(node.cause) }),
			};
		}
		if (node instanceof Headers) {
			const out: Record<string, string> = {};
			node.forEach((headerValue, name) => {
				out[name] = SENSITIVE_KEY_RE.test(name) ? REDACTED : redactMcpSecretValues(headerValue, secretValues);
			});
			return out;
		}
		if (Array.isArray(node)) {
			return node.map((item) => visit(item));
		}
		if (isSecretReference(node) && safeReferenceName(node.secret, secretValues, configuredNames)) {
			return {
				secret: node.secret,
				...(node.key === undefined ? {} : { key: redactMcpSecretValues(node.key, secretValues) }),
			};
		}
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(node)) {
			const safeKey = redactMcpSecretValues(key, secretValues);
			let nextValue: unknown;
			if (typeof entry === "string") {
				nextValue = SENSITIVE_KEY_RE.test(key) ? REDACTED : redactMcpSecretValues(entry, secretValues);
			} else {
				nextValue = visit(entry);
			}
			Object.defineProperty(out, safeKey, {
				value: nextValue,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
		return out;
	};
	return visit(value);
}

/** Whether own property `key` on `target` can be overwritten or deleted in place. */
function isWritableOwnProperty(target: object, key: string): boolean {
	const desc = Object.getOwnPropertyDescriptor(target, key);
	if (desc === undefined) {
		return Object.isExtensible(target);
	}
	return desc.configurable === true || desc.writable === true;
}

/** Whether an error's enumerable own properties can be redacted in place without renaming keys. */
function canRedactOwnEntriesInPlace(error: Error, secretValues: readonly string[]): boolean {
	for (const key of Object.keys(error)) {
		if (redactMcpSecretValues(key, secretValues) !== key) {
			return false;
		}
		const desc = Object.getOwnPropertyDescriptor(error, key);
		if (desc === undefined || desc.configurable !== true) {
			return false;
		}
	}
	return true;
}

/** Whether `error` can be redacted completely in place without losing any redaction on frozen/readonly/inherited fields. */
function canRedactErrorInPlace(error: Error, secretValues: readonly string[]): boolean {
	if (Object.isFrozen(error)) {
		return false;
	}
	if (redactMcpSecretValues(error.name, secretValues) !== error.name) {
		const nameDesc = Object.getOwnPropertyDescriptor(error, "name");
		if (nameDesc === undefined || nameDesc.writable !== true) {
			return false;
		}
	}
	if (
		redactMcpSecretValues(error.message, secretValues) !== error.message &&
		!isWritableOwnProperty(error, "message")
	) {
		return false;
	}
	if (
		typeof error.stack === "string" &&
		redactMcpSecretValues(error.stack, secretValues) !== error.stack &&
		!isWritableOwnProperty(error, "stack")
	) {
		return false;
	}
	if (error.cause !== undefined && !isWritableOwnProperty(error, "cause")) {
		return false;
	}
	return canRedactOwnEntriesInPlace(error, secretValues);
}

/** Builds a fresh sanitized `Error` copying `name`, redacted `message`/`stack`/`cause`, and redacted own properties. */
function cloneSanitizedError(
	error: Error,
	secretValues: readonly string[],
	seen: Map<object, unknown>,
	redactAny: (node: unknown) => unknown,
): Error {
	const sanitized = new Error(redactMcpSecretValues(error.message, secretValues));
	sanitized.name = redactMcpSecretValues(error.name, secretValues);
	// Register the sanitized clone BEFORE recursing so shared/cyclic references resolve to the sanitized object.
	seen.set(error, sanitized);
	if (typeof error.stack === "string") {
		sanitized.stack = redactMcpSecretValues(error.stack, secretValues);
	}
	if (error.cause !== undefined) {
		sanitized.cause = redactAny(error.cause);
	}
	for (const [key, entry] of Object.entries(error)) {
		const safeKey = redactMcpSecretValues(key, secretValues);
		Object.defineProperty(sanitized, safeKey, {
			value: redactAny(entry),
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	return sanitized;
}

/** Redacts an `Error` instance in place when fully writable, or returns a fresh sanitized `Error` otherwise. */
function redactErrorInstance(
	error: Error,
	secretValues: readonly string[],
	seen: Map<object, unknown>,
	redactAny: (node: unknown) => unknown,
): Error {
	if (!canRedactErrorInPlace(error, secretValues)) {
		return cloneSanitizedError(error, secretValues, seen, redactAny);
	}
	seen.set(error, error);
	const nextName = redactMcpSecretValues(error.name, secretValues);
	if (nextName !== error.name) {
		error.name = nextName;
	}
	const nextMessage = redactMcpSecretValues(error.message, secretValues);
	if (nextMessage !== error.message) {
		error.message = nextMessage;
	}
	if (typeof error.stack === "string") {
		const nextStack = redactMcpSecretValues(error.stack, secretValues);
		if (nextStack !== error.stack) {
			error.stack = nextStack;
		}
	}
	if (error.cause !== undefined) {
		error.cause = redactAny(error.cause);
	}
	for (const [key, entry] of Object.entries(error)) {
		Object.defineProperty(error, key, {
			value: redactAny(entry),
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	return error;
}

/**
 * Recursively redacts resolved secret values from an error (`message`, `stack`, `cause`, and structured own property
 * keys and values such as `data` or `body`), returning sanitized clones for frozen/non-writable errors and resolving
 * shared/cyclic object references to their sanitized outputs.
 */
export function redactMcpError(error: unknown, secretValues: readonly string[]): unknown {
	if (secretValues.length === 0) {
		return error;
	}
	const seen = new Map<object, unknown>();
	const redactAny = (node: unknown): unknown => {
		if (typeof node === "string") {
			return redactMcpSecretValues(node, secretValues);
		}
		if (typeof node !== "object" || node === null) {
			return node;
		}
		if (seen.has(node)) {
			return seen.get(node);
		}
		if (node instanceof Error) {
			return redactErrorInstance(node, secretValues, seen, redactAny);
		}
		if (Array.isArray(node)) {
			const out: unknown[] = [];
			seen.set(node, out);
			for (const item of node) {
				out.push(redactAny(item));
			}
			return out;
		}
		const out: Record<string, unknown> = {};
		seen.set(node, out);
		for (const [key, entry] of Object.entries(node)) {
			const safeKey = redactMcpSecretValues(key, secretValues);
			Object.defineProperty(out, safeKey, {
				value: redactAny(entry),
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
		return out;
	};
	return redactAny(error);
}
