// Checks and exports entries of this Pi's `mcp.json` (`server/<name>/mcp.json`) and its administrator's, which the
// server keeps as MCP server things (`pi-file.ts`): pi's format, each entry a raw subtree checked here one by one, so
// one bad entry keeps the rest. An entry off (`"enabled": false`) is off whatever else it holds. Supports `headers`
// (HTTP) and `env` (stdio) with plain strings or Secrets references (`{ "secret": "<name>", "key"?: "<key>" }` or
// `"${secret:<name>}"` / `"${secret:<name>#<key>}"`). Refused: OAuth settings, credentials in an address, unexpanded
// variables (`${NAME}`), malformed secret references, a stdio folder that isn't a full path. `timeout` and `protocol`
// are kept, reported as not applied. Reasons never quote a value (`file-entries.ts`). Export helpers serialize only
// literal values and `SecretReference` objects and never write resolved secrets back to disk. Pure: placement on This
// device is `pi-file.ts`'s.

import { checkValue, isFullPath, type JsonValue } from "@earendil-works/pi-roam/v1";
import { validateMcpServerConfig } from "@earendil-works/pi-roam/v1/server";
import {
	isValidSecretKey,
	isValidSecretName,
	type McpConfigValue,
	McpServerInput,
	type McpTransport,
	type McpTransportInput,
	type SecretReference,
	validateMcpEnv,
	validateMcpHeaders,
	validateMcpTransportConfig,
	validateSecretReference,
} from "./contract.ts";
import { ADDRESS_CREDENTIALS, carriesCredentials, hasVariable, isObject, UNEXPANDED } from "./file-entries.ts";

/** What this Pi's (or its administrator's) `mcp.json` says of one server, checked (see the file's head). */
export type PiFileEntry =
	/** A server to keep: its make's input (a stdio folder as typed), and the fields it has that the kind doesn't apply. */
	| {
			readonly kind: "server";
			readonly input: McpServerInput;
			readonly notApplied: readonly ("timeout" | "protocol")[];
	  }
	/** Off in the file. */
	| { readonly kind: "disabled" }
	/** Refused: why, value-free. */
	| { readonly kind: "refused"; readonly reason: string };

/** Why OAuth fields the server kind has no place for in mcp.json are refused. */
const UNSUPPORTED = "OAuth settings aren't supported in this Pi's mcp.json yet";

/** Fields the server kind can't hold in mcp.json, and why each is refused. */
const REFUSED_FIELDS: readonly (readonly [string, string])[] = [
	["oauth", UNSUPPORTED],
	["auth", UNSUPPORTED],
	["runOn", "a server of this Pi's mcp.json runs on This device"],
	["shared", "a server of this Pi's mcp.json is the Pi's: every session uses it"],
];

/** Whole-value template syntax routing a Pi file header/env entry to a Roam `SecretReference`. */
const SECRET_TEMPLATE_RE = /^\$\{secret:([^}]*)\}$/;

/** The longest name a kept server's key takes (`Things.make`'s bound). */
const KEY_MAX = 200;

/** Each server of a layer's `mcpServers` (`servers`, raw by name) checked (see the file's head), by name. */
export function layerEntriesOf(servers: Readonly<Record<string, JsonValue>>): ReadonlyMap<string, PiFileEntry> {
	const entries = new Map<string, PiFileEntry>();
	for (const [name, raw] of Object.entries(servers)) entries.set(name, entryOf(name, raw));
	return entries;
}

/**
 * Exports a single MCP transport into a Pi `mcp.json` server entry. Preserves `SecretReference` objects intact and
 * never resolves or writes secret bytes to disk.
 */
export function exportPiFileEntry(transport: McpTransport | McpTransportInput): Record<string, JsonValue> {
	const error = validateMcpTransportConfig(transport);
	if (error !== undefined) throw new Error(`mcp: cannot export server config: ${error}`);
	switch (transport.kind) {
		case "http": {
			const entry: Record<string, JsonValue> = { url: transport.url };
			if (transport.headers !== undefined && Object.keys(transport.headers).length > 0) {
				entry.headers = serializeConfigMap(transport.headers);
			}
			return entry;
		}
		case "stdio": {
			const entry: Record<string, JsonValue> = { command: transport.command };
			if (transport.args.length > 0) entry.args = [...transport.args];
			if (transport.folder !== undefined) entry.cwd = transport.folder;
			if (transport.env !== undefined && Object.keys(transport.env).length > 0) {
				entry.env = serializeConfigMap(transport.env);
			}
			return entry;
		}
	}
}

/**
 * Exports a map of named MCP transports into a Pi `mcp.json` document (`{ mcpServers }`), keeping secret-backed values
 * as `SecretReference` objects and never writing resolved secrets.
 */
export function exportPiFileConfig(servers: Readonly<Record<string, McpTransport | McpTransportInput>>): {
	readonly mcpServers: Record<string, Record<string, JsonValue>>;
} {
	const mcpServers: Record<string, Record<string, JsonValue>> = {};
	for (const [name, transport] of Object.entries(servers)) {
		defineOwn(mcpServers, name, exportPiFileEntry(transport));
	}
	return { mcpServers };
}

/** Server `name`'s entry `raw` checked. */
function entryOf(name: string, raw: JsonValue): PiFileEntry {
	const refused = (reason: string): PiFileEntry => ({ kind: "refused", reason });
	if (!isObject(raw)) return refused("an entry must be an object");
	// A valid off never leaves a connection running because of a field the kind can't hold.
	if (raw.enabled === false) return { kind: "disabled" };
	if (raw.enabled !== undefined && raw.enabled !== true) return refused("enabled must be true or false");
	// The name is the kept server's key: bounded as every thing's key is.
	if (name.length > KEY_MAX) return refused(`a server's name is at most ${KEY_MAX} characters`);
	for (const [field, why] of REFUSED_FIELDS)
		if (raw[field] !== undefined) return refused(`"${field}" is refused: ${why}`);
	// Strip `headers` and `env` before handing to pi-mcp's string-only validator so `SecretReference` objects pass;
	// we validate both maps strictly below.
	const { headers: rawHeaders, env: rawEnv, ...rest } = raw;
	const result = validateMcpServerConfig(name, rest);
	if (result.kind === "invalid") return refused(result.error);
	const transport = transportOf(result, rawHeaders, rawEnv);
	if (transport.kind === "refused") return refused(transport.reason);
	const input: McpServerInput = { transport: transport.transport };
	const failed = checkValue(McpServerInput, input);
	if (failed !== undefined) return refused(`not a server this Pi can keep (${failed})`);
	const notApplied = (["timeout", "protocol"] as const).filter((field) => raw[field] !== undefined);
	return { kind: "server", input, notApplied };
}

/** A transport as a make takes it, or why an entry is refused. */
type Checked =
	| { readonly kind: "transport"; readonly transport: McpServerInput["transport"] }
	| { readonly kind: "refused"; readonly reason: string };

/** The transport of an entry pi-mcp checked: its address + headers, or its program + folder + env. */
function transportOf(
	result: Exclude<ReturnType<typeof validateMcpServerConfig>, { kind: "invalid" }>,
	rawHeaders: unknown,
	rawEnv: unknown,
): Checked {
	if (result.kind === "http") {
		if (rawEnv !== undefined) return { kind: "refused", reason: '"env" is only supported on stdio servers' };
		const { url } = result.config;
		if (hasVariable(url)) return { kind: "refused", reason: `${UNEXPANDED} (in the address)` };
		if (carriesCredentials(url))
			return { kind: "refused", reason: `${ADDRESS_CREDENTIALS}: sign in in the app instead` };
		const parsedHeaders = parseConfigMap("headers", rawHeaders);
		if (parsedHeaders.kind === "refused") return parsedHeaders;
		if (parsedHeaders.values !== undefined) {
			const headerError = validateMcpHeaders(parsedHeaders.values);
			if (headerError !== undefined) return { kind: "refused", reason: headerError };
		}
		return {
			kind: "transport",
			transport: {
				kind: "http",
				url,
				...(parsedHeaders.values === undefined ? {} : { headers: parsedHeaders.values }),
			},
		};
	}
	if (rawHeaders !== undefined) return { kind: "refused", reason: '"headers" is only supported on HTTP servers' };
	const { command, args = [], cwd } = result.config;
	for (const word of [command, ...args, ...(cwd === undefined ? [] : [cwd])])
		if (hasVariable(word))
			return { kind: "refused", reason: `${UNEXPANDED} (in the command, its arguments or its folder)` };
	if (cwd !== undefined && !isFullPath(cwd))
		return { kind: "refused", reason: "cwd must be a full path: the server has no folder to resolve it against" };
	const parsedEnv = parseConfigMap("env", rawEnv);
	if (parsedEnv.kind === "refused") return parsedEnv;
	if (parsedEnv.values !== undefined) {
		const envError = validateMcpEnv(parsedEnv.values);
		if (envError !== undefined) return { kind: "refused", reason: envError };
	}
	return {
		kind: "transport",
		transport: {
			kind: "stdio",
			command,
			args,
			...(cwd === undefined ? {} : { folder: cwd }),
			...(parsedEnv.values === undefined ? {} : { env: parsedEnv.values }),
		},
	};
}

/** Parsed map of `McpConfigValue` entries for `headers` or `env`, or a value-free refusal reason. */
type ParsedConfigMap =
	| { readonly kind: "ok"; readonly values: Record<string, McpConfigValue> | undefined }
	| { readonly kind: "refused"; readonly reason: string };

/** Parses raw `headers` or `env` into validated `McpConfigValue`s, routing secret references cleanly. */
function parseConfigMap(field: "headers" | "env", raw: unknown): ParsedConfigMap {
	if (raw === undefined) return { kind: "ok", values: undefined };
	if (!isObject(raw)) return { kind: "refused", reason: `"${field}" must be an object` };
	const values: Record<string, McpConfigValue> = {};
	let count = 0;
	for (const [name, entry] of Object.entries(raw)) {
		const parsed = parseConfigValue(field, entry);
		if (parsed.kind === "refused") return parsed;
		defineOwn(values, name, parsed.value);
		count++;
	}
	return { kind: "ok", values: count === 0 ? undefined : values };
}

/** Parses one raw header or env entry into a literal string or `SecretReference` without quoting values on error. */
function parseConfigValue(
	field: "headers" | "env",
	raw: unknown,
): { readonly kind: "ok"; readonly value: McpConfigValue } | { readonly kind: "refused"; readonly reason: string } {
	if (typeof raw === "string") {
		const template = parseSecretTemplate(raw);
		if (template !== undefined) return template;
		if (hasVariable(raw)) return { kind: "refused", reason: `${UNEXPANDED} (in "${field}")` };
		return { kind: "ok", value: raw };
	}
	if (isObject(raw)) {
		const keys = Object.keys(raw);
		if (keys.length === 1 && keys[0] === "literal") {
			if (typeof raw.literal !== "string") {
				return { kind: "refused", reason: `"${field}" entry: literal value must be a string` };
			}
			return { kind: "ok", value: raw.literal };
		}
	}
	const refError = validateSecretReference(raw);
	if (refError !== undefined) return { kind: "refused", reason: `"${field}" entry: ${refError}` };
	const ref = raw as SecretReference;
	return {
		kind: "ok",
		value: { secret: ref.secret, ...(ref.key === undefined ? {} : { key: ref.key }) },
	};
}

/**
 * Parses `"${secret:<name>}"` or `"${secret:<name>#<key>}"` into a `SecretReference`; returns `undefined` when `text`
 * does not use the secret template syntax.
 */
function parseSecretTemplate(
	text: string,
):
	| { readonly kind: "ok"; readonly value: SecretReference }
	| { readonly kind: "refused"; readonly reason: string }
	| undefined {
	const match = SECRET_TEMPLATE_RE.exec(text);
	if (match === null) return undefined;
	const body = match[1]!;
	const hash = body.indexOf("#");
	if (hash === -1) {
		if (!isValidSecretName(body)) return { kind: "refused", reason: "secret reference has a malformed secret name" };
		return { kind: "ok", value: { secret: body } };
	}
	const secret = body.slice(0, hash);
	const key = body.slice(hash + 1);
	if (!isValidSecretName(secret)) return { kind: "refused", reason: "secret reference has a malformed secret name" };
	if (!isValidSecretKey(key)) return { kind: "refused", reason: "secret reference has a malformed secret key" };
	return { kind: "ok", value: { secret, key } };
}

/** Serializes a map of `McpConfigValue`s to JSON, preserving `SecretReference` objects and escaping `${...}` literals. */
function serializeConfigMap(values: Readonly<Record<string, McpConfigValue>>): Record<string, JsonValue> {
	const out: Record<string, JsonValue> = {};
	for (const [name, entry] of Object.entries(values)) {
		defineOwn(
			out,
			name,
			typeof entry === "string"
				? hasVariable(entry)
					? { literal: entry }
					: entry
				: { secret: entry.secret, ...(entry.key === undefined ? {} : { key: entry.key }) },
		);
	}
	return out;
}

/** Defines an enumerable own data property on `target`, avoiding prototype-chain mutation. */
function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}
