// Resolve and redact MCP headers and environment values on the server.
// Secret-backed values are resolved through `McpSecretResolver` (backed by Roam Secrets) only at connection time;
// resolved values are never persisted and are redacted before leaving the transport layer.

import type { Context, FolderPath } from "@earendil-works/pi-roam/v1";
import type { McpTransport } from "./contract.ts";
import type { McpSecretResolver, StoredSecretBinding } from "./store.ts";

/** Replacement marker written in place of redacted secret values in debug, telemetry, and error output. */
export const REDACTED = "[REDACTED]";

/** Connection-ready MCP transport parameters resolved from stored references and Roam Secrets. */
export type ResolvedMcpTransport =
	| {
			readonly kind: "http";
			readonly url: string;
			readonly headers: Record<string, string>;
			readonly secretValues: readonly string[];
	  }
	| {
			readonly kind: "stdio";
			readonly command: string;
			readonly args: readonly string[];
			readonly folder?: FolderPath;
			readonly env: Record<string, string>;
			readonly secretValues: readonly string[];
	  };

/** Do not stop at a raw '@' inside a password. The scheme may have scrolled out of a bounded stderr buffer. */
const URL_USERINFO_RE = /(:\/\/)[^\s/?#]+@/g;

/** Resolve the endpoint's headers or the process's environment before connecting. */
export async function resolveMcpTransportConfig(input: {
	readonly transport: McpTransport;
	readonly secrets: Readonly<Record<string, StoredSecretBinding>>;
	readonly resolver: McpSecretResolver;
	readonly context: Context;
}): Promise<ResolvedMcpTransport> {
	const { transport, secrets, resolver, context } = input;
	switch (transport.kind) {
		case "http": {
			const { resolved, secretValues } = await resolver.resolveHeaders(transport.headers, secrets, context);
			return { kind: "http", url: transport.url, headers: resolved, secretValues };
		}
		case "stdio": {
			const { resolved, secretValues } = await resolver.resolveEnv(transport.env, secrets, context);
			return { ...transport, env: resolved, secretValues };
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
		const pending = /:\/\/[^\s/?#]*$/.exec(this.#committed);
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
