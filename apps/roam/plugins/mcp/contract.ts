// The MCP server's contract (`@earendil-works/pi-roam/v1/mcp`): the kind `pi.mcp.server`, an MCP server Pi's server reaches.
// People make one at Editor, agents at Admin; a stdio one only while the maker may use This device (a person's Use, the
// agents' Work): it runs code there. Agents never sign in. Its alias names its tools (its name unless set). A make
// hands over the transport, never a secret. No view: opened anywhere, its Settings face shows its Settings part.

import {
	admin,
	arr,
	type Brand,
	bool,
	editor,
	FolderPath,
	type IdOf,
	lit,
	MessageSchema,
	map,
	method,
	nul,
	obj,
	opt,
	Problem,
	type Static,
	str,
	TypedPath,
	union,
	unknown,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { mcpPlugin } from "./plugin.ts";

// The plugin's message catalog, for translations (`translations`).
export { messages } from "./messages.ts";

/** An MCP server's address: an `http` or `https` URL. */
export const McpUrl = str({ min: 1, max: 2048, pattern: "^https?://\\S+$" });

/** A program's name or path, as a command line's first word. */
const Command = str({ min: 1, max: 4096, pattern: "^[^\\x00-\\x1f\\x7f]+$" });

/** One of a program's arguments (any text but a NUL, which no argument can hold). */
const Argument = str({ max: 4096, pattern: "^[^\\x00]*$" });

/** One `/`-separated segment of a secret name: never a prototype property name. */
const SECRET_SEGMENT = "(?!(?:__proto__|constructor|prototype)(?:/|$))[A-Za-z0-9_][A-Za-z0-9._:-]*";

/** Pattern of a secret name: safe segments joined by `/`, with no `..` traversal or prototype segments. */
const SECRET_NAME_PATTERN = `^(?!.*\\.\\.)${SECRET_SEGMENT}(?:/${SECRET_SEGMENT})*$`;
const SECRET_NAME_RE = new RegExp(SECRET_NAME_PATTERN);

/** Pattern of an optional JSON field key inside a secret payload (never `..` or a prototype property name). */
const SECRET_KEY_PATTERN = "^(?!.*\\.\\.)(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_][A-Za-z0-9._-]*$";
const SECRET_KEY_RE = new RegExp(SECRET_KEY_PATTERN);

/** Forbidden prototype property names for secret identifiers and config map keys. */
const FORBIDDEN_PROTO_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** RFC 9110 HTTP header field name token. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** POSIX/standard environment variable name. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Disallowed control characters in HTTP header values (CR, LF, NUL). */
const HEADER_CONTROL_RE = /[\r\n\0]/;

/** A validated Roam Secrets logical name for an MCP server. */
export const SecretName = str({ min: 1, max: 200, pattern: SECRET_NAME_PATTERN });

/** A validated optional key inside a structured JSON secret payload. */
export const SecretKey = str({ min: 1, max: 200, pattern: SECRET_KEY_PATTERN });

/** Reference to a value stored in Roam Secrets, resolved only at connection time. */
export const SecretReference = obj({
	secret: SecretName,
	key: opt(SecretKey),
});

/** Reference to a value stored in Roam Secrets (see `SecretReference`). */
export interface SecretReference {
	readonly secret: string;
	readonly key?: string;
}

/** An MCP header or environment configuration value: either a literal string or a Secrets reference. */
export const McpConfigValue = union([str({ max: 65536 }), SecretReference]);

/** An MCP header or environment configuration value (see `McpConfigValue`). */
export type McpConfigValue = string | SecretReference;

/** Whether `name` is a valid secret name (no traversal segments, prototype names, whitespace, or control chars). */
export function isValidSecretName(name: string): boolean {
	if (name.length === 0 || name.length > 200) return false;
	if (name.includes("..")) return false;
	if (!SECRET_NAME_RE.test(name)) return false;
	return !name.split("/").some((segment) => FORBIDDEN_PROTO_NAMES.has(segment));
}

/** Whether `key` is a valid key inside a structured secret payload. */
export function isValidSecretKey(key: string): boolean {
	if (key.length === 0 || key.length > 200) return false;
	if (key.includes("..") || FORBIDDEN_PROTO_NAMES.has(key)) return false;
	return SECRET_KEY_RE.test(key);
}

/** Validates an untrusted `SecretReference` at a trust boundary; returns a value-free reason when invalid. */
export function validateSecretReference(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return "secret reference must be an object";
	}
	const record = value as Record<string, unknown>;
	for (const field of Object.keys(record)) {
		if (field !== "secret" && field !== "key") {
			return `secret reference has unsupported field "${field}"`;
		}
	}
	if (!Object.hasOwn(record, "secret") || typeof record.secret !== "string" || !isValidSecretName(record.secret)) {
		return "secret reference has a malformed secret name";
	}
	if (
		"key" in record &&
		(!Object.hasOwn(record, "key") || typeof record.key !== "string" || !isValidSecretKey(record.key))
	) {
		return "secret reference has a malformed secret key";
	}
	return undefined;
}

/** Validates an untrusted `McpConfigValue` at a trust boundary; returns a value-free reason when invalid. */
export function validateMcpConfigValue(value: unknown): string | undefined {
	if (typeof value === "string") {
		return value.length > 65536 ? "configuration value exceeds maximum length" : undefined;
	}
	return validateSecretReference(value);
}

/** Validates HTTP header names and values (literals or secret references); returns a value-free reason when invalid. */
export function validateMcpHeaders(headers: Readonly<Record<string, McpConfigValue>>): string | undefined {
	for (const [name, value] of Object.entries(headers)) {
		if (name.length === 0 || name.length > 256 || FORBIDDEN_PROTO_NAMES.has(name) || !HEADER_NAME_RE.test(name)) {
			return "header name is malformed";
		}
		if (typeof value === "string") {
			if (value.length > 16384) return `header "${name}" value exceeds maximum length`;
			if (HEADER_CONTROL_RE.test(value)) return `header "${name}" contains disallowed control characters`;
		} else {
			const error = validateSecretReference(value);
			if (error !== undefined) return `header "${name}": ${error}`;
		}
	}
	return undefined;
}

/** Validates stdio environment variable names and values; returns a value-free reason when invalid. */
export function validateMcpEnv(env: Readonly<Record<string, McpConfigValue>>): string | undefined {
	for (const [name, value] of Object.entries(env)) {
		if (name.length === 0 || name.length > 256 || FORBIDDEN_PROTO_NAMES.has(name) || !ENV_NAME_RE.test(name)) {
			return "environment variable name is malformed";
		}
		if (typeof value === "string") {
			if (value.length > 65536) return `environment variable "${name}" value exceeds maximum length`;
			if (value.includes("\0")) return `environment variable "${name}" contains a NUL character`;
		} else {
			const error = validateSecretReference(value);
			if (error !== undefined) return `environment variable "${name}": ${error}`;
		}
	}
	return undefined;
}

/** Validates optional `headers` / `env` configuration on `transport`; returns a value-free reason when invalid. */
export function validateMcpTransportConfig(transport: McpTransportInput): string | undefined {
	switch (transport.kind) {
		case "http":
			return transport.headers === undefined ? undefined : validateMcpHeaders(transport.headers);
		case "stdio":
			return transport.env === undefined ? undefined : validateMcpEnv(transport.env);
	}
}

/**
 * How Pi's server reaches an MCP server: over HTTP at `url` (Streamable HTTP, with optional `headers`), or by starting
 * `command` with `args` on This device in `folder` (its home folder without one; placed: This device's spelling; with
 * optional `env`), speaking over the program's input and output (`stdio`). As stored and answered; a request names it
 * as `McpTransportInput`.
 */
export const McpTransport = union([
	obj({ kind: lit("http"), url: McpUrl, headers: opt(map(McpConfigValue)) }),
	obj({
		kind: lit("stdio"),
		command: Command,
		args: arr(Argument, { max: 256 }),
		folder: opt(FolderPath),
		env: opt(map(McpConfigValue)),
	}),
]);

/** How Pi's server reaches an MCP server (see `McpTransport`). */
export type McpTransport = Static<typeof McpTransport>;

/** A transport as a request names it (`McpTransport`, a stdio folder as typed: the server places it on This device). */
export const McpTransportInput = union([
	obj({ kind: lit("http"), url: McpUrl, headers: opt(map(McpConfigValue)) }),
	obj({
		kind: lit("stdio"),
		command: Command,
		args: arr(Argument, { max: 256 }),
		folder: opt(TypedPath),
		env: opt(map(McpConfigValue)),
	}),
]);

/** A transport as a request names it (see `McpTransportInput`). */
export type McpTransportInput = Static<typeof McpTransportInput>;

/**
 * The connection's status: connecting (with the last problem while it tries again, `null` at first), connected, held
 * until someone signs in at the server (it answered HTTP 401, or its sign-in ran out), or failed (it tries again after
 * a pause).
 */
export const McpStatus = union([
	obj({ kind: lit("connecting"), problem: union([Problem, nul()]) }),
	obj({ kind: lit("connected") }),
	obj({ kind: lit("signIn"), problem: Problem }),
	obj({ kind: lit("failed"), problem: Problem }),
]);

/** The connection's status (see `McpStatus`). */
export type McpStatus = Static<typeof McpStatus>;

/** A tool the server lists: its name, its title and description (`""`: none), as the server gave them. */
export const McpTool = obj({ name: str(), title: str(), description: str() });

/** A tool the server lists (see `McpTool`). */
export type McpTool = Static<typeof McpTool>;

/** A tool to call: its name and its arguments (an object, as the tool's input schema says). */
export const McpToolCall = obj({ tool: str({ min: 1, max: 1024 }), arguments: map(unknown()) });

/** Arguments to list a server's MCP resources: one page from `cursor`, or every page when `all` is true. */
const McpListResourcesArgs = obj({ cursor: opt(str()), all: opt(bool()) });

/** Arguments to read one MCP resource by URI. */
const McpReadResourceArgs = obj({ uri: str({ min: 1 }) });

/**
 * What a make hands over: how the server is reached, and the sign-in source it reaches it with (`source`, a name in
 * `McpSignInSources`: only that source's plugin's server code makes one, at the source's address).
 */
export const McpServerInput = obj({ transport: McpTransportInput, source: opt(str({ min: 1, max: 200 })) });

/** What a make hands over (see `McpServerInput`). */
export type McpServerInput = Static<typeof McpServerInput>;

/**
 * An MCP server's alias: what its tools' names start with (`mcp__<alias>__…`) and its key (`serverKey`: the alias and
 * the address) is made of; `""`: the thing's name, followed as it changes.
 */
export const McpAlias = str({ max: 100, pattern: "^[^\\x00-\\x1f\\x7f]*$" });

/**
 * An MCP server (see the file's head). Its state: how it is reached (`transport`), the connection's `status` and the
 * tools the server listed last (`tools`, kept while it reconnects, emptied by a new transport), the sign-in source it
 * reaches its address with (`source`: what it is signed in through, `null`: none), its `alias` (`""` follows the
 * thing's name: it names the tools only, the sign-in stays the thing's), their input and output JSON Schemas by tool
 * name and what the server says of itself and its tools (`inputSchemas`, `outputSchemas`, `instructions` from
 * `initialize`, `""`: none: what a caller needs), whether a sign-in is kept (`signedIn`). Its methods: `setTransport`,
 * `setAlias`, `reconnect`, the sign-in (`startSignIn` starts the caller's, its attempt their page follows; `signIn`
 * keeps their finished one, started for this server at its address now; `signOut` drops it), `call`; a server with a
 * source refuses a new transport and a sign-in. Its ticks: Read (Viewer) gives `status`, `tools`, `source` and
 * `alias`; Use (agents, Viewer) gives `inputSchemas`, `outputSchemas`, `instructions` and `call`; Configure (people at
 * Editor, agents at Admin) gives `transport`, `setTransport`, `setAlias` and `reconnect`; Edit (people at Editor) gives
 * Configure, `signedIn` and the sign-in (`startSignIn`, `signIn`, `signOut`). Agents make one at Admin of the place
 * (people at Editor), a stdio one under the machine rule (an agent needs Work on This device); they never sign in, they
 * ask a person to (`McpSignInRequest`).
 */
export const McpServerKind = mcpPlugin.thing("server", {
	version: 1,
	make: { atLeast: { people: editor, agents: admin } },
	placeAtLeast: { people: editor, agents: admin },
	state: {
		transport: union([McpTransport, nul()]),
		status: McpStatus,
		tools: arr(McpTool),
		inputSchemas: map(unknown()),
		signedIn: bool(),
		instructions: str(),
		outputSchemas: map(unknown()),
		hasResources: bool(),
		source: union([nul(), obj({ label: MessageSchema })]),
		alias: McpAlias,
	},
	methods: {
		setTransport: method(obj({ transport: McpTransportInput }), nul()),
		reconnect: method(undefined, nul()),
		call: method(McpToolCall, unknown()),
		listResources: method(McpListResourcesArgs, unknown()),
		readResource: method(McpReadResourceArgs, unknown()),
		startSignIn: method(obj({ method: str({ min: 1, max: 100 }) }), AttemptId),
		signIn: method(obj({ attempt: AttemptId }), nul()),
		signOut: method(obj({}), nul()),
		setAlias: method(obj({ alias: McpAlias }), nul()),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["status", "tools", "source", "alias"], atLeast: viewer },
		use: {
			label: messages.message("tickUse"),
			for: "agents",
			gives: [
				"read",
				"inputSchemas",
				"outputSchemas",
				"instructions",
				"hasResources",
				"call",
				"listResources",
				"readResource",
			],
			atLeast: viewer,
		},
		configure: {
			label: messages.message("tickConfigure"),
			gives: ["read", "transport", "setTransport", "setAlias", "reconnect"],
			atLeast: { people: editor, agents: admin },
		},
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			gives: ["configure", "signedIn", "startSignIn", "signIn", "signOut"],
			atLeast: editor,
		},
	},
	input: McpServerInput,
});

/** An MCP server's id. */
export type McpServerId = IdOf<typeof McpServerKind>;

/** An MCP server's id as a schema. */
export const McpServerId = str<McpServerId>();

/**
 * An MCP server's key: what tells one server from another wherever it is configured (an MCP server thing, an
 * `mcp.json` entry), pi's `<namespace>|<url>`, with the machine for a loopback address (minted by the plugin's
 * `serverKey` alone).
 */
export type McpServerKey = Brand<string, "pi.mcp.server-key">;

/** An MCP server's key as a schema. */
export const McpServerKey = str<McpServerKey>({ min: 1, max: 4096 });

/** The MCP server tools' switches, in the order Settings shows them: each the last part of its tool's name. */
export const MCP_SERVER_SWITCHES = ["config", "configure", "reconnect", "ask_sign_in", "make"] as const;

/**
 * The MCP server tools (`pi.mcp.server-tools`): one switch per tool, seeded in Pi with every tool on; Use gives the agents those
 * switched on (`toolSwitches`). The servers' own tools aren't these: a server gives them where it is. What the agents may do with a
 * server stays the server's: its Read and Configure.
 */
export const McpServerToolsKind = mcpPlugin.thing(
	"server-tools",
	toolSwitches(MCP_SERVER_SWITCHES, "MCP server tools"),
);

/** An MCP server tools thing's id. */
export type McpServerToolsId = IdOf<typeof McpServerToolsKind>;
