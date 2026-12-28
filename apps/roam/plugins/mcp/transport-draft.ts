// How an MCP server is reached as a person types it (`TransportDraft`) and as the kind takes it (`McpTransport`).

import { isFullPath, lastName } from "@earendil-works/pi-roam/v1";
import { formatCommandLine, parseCommandLine } from "./command-line.ts";
import {
	type McpConfigValue,
	type McpTransport,
	type McpTransportInput,
	validateMcpEnv,
	validateMcpHeaders,
} from "./contract.ts";

/** A name can be empty or repeated during editing. Keep both inputs when switching value sources. */
export type ConfigRow = {
	readonly id: number;
	readonly name: string;
	readonly useSecret: boolean;
	readonly literal: string;
	readonly secret: string;
	readonly key: string;
	/** Origin an inherited header row belongs to; fresh rows have none and follow the address across edits. */
	readonly inheritedOrigin?: string;
};

function rowsOf(values: Readonly<Record<string, McpConfigValue>>, inheritedOrigin?: string): ConfigRow[] {
	return Object.entries(values).map(([name, value], id) => ({
		id,
		name,
		useSecret: typeof value !== "string",
		literal: typeof value === "string" ? value : "",
		secret: typeof value === "string" ? "" : value.secret,
		key: typeof value === "string" ? "" : (value.key ?? ""),
		...(inheritedOrigin === undefined ? {} : { inheritedOrigin }),
	}));
}

/** How a server is reached, as the fields hold it. */
export type TransportDraft = {
	readonly kind: McpTransport["kind"];
	readonly url: string;
	readonly command: string;
	readonly folder: string;
	readonly headers?: readonly ConfigRow[];
	readonly env?: readonly ConfigRow[];
};

/** Nothing typed yet: a web address. */
export const NO_DRAFT: TransportDraft = { kind: "http", url: "", command: "", folder: "" };

/** `transport` as the fields show it. */
export function draftOf(transport: McpTransportInput): TransportDraft {
	switch (transport.kind) {
		case "http": {
			const origin = originOf(transport.url);
			return {
				...NO_DRAFT,
				url: transport.url,
				...(transport.headers === undefined ? {} : { headers: rowsOf(transport.headers, origin) }),
			};
		}
		case "stdio":
			return {
				kind: "stdio",
				url: "",
				command: formatCommandLine(transport),
				folder: transport.folder ?? "",
				...(transport.env === undefined ? {} : { env: rowsOf(transport.env) }),
			};
	}
}

/** What the fields give: a transport, or the message key saying what is missing. */
export type Checked =
	| { readonly kind: "ready"; readonly transport: McpTransportInput }
	| {
			readonly kind: "missing";
			readonly key: "missingUrl" | "missingCommand" | "badFolder" | "badHeaders" | "badEnv";
	  };

/** Show and submit the same rows. Inherited headers belong only to their original origin; fresh rows follow the address. */
export function configRows(draft: TransportDraft): readonly ConfigRow[] {
	if (draft.kind === "stdio") return draft.env ?? [];
	const origin = originOf(draft.url);
	return (draft.headers ?? []).filter((row) => row.inheritedOrigin === undefined || row.inheritedOrigin === origin);
}

/** The transport `draft` gives, or what is missing (see `Checked`). */
export function checkedTransport(draft: TransportDraft): Checked {
	const rows = configRows(draft);
	const config = Object.fromEntries(
		rows.map(
			({ name, literal, secret, key, useSecret }) =>
				[name, useSecret ? { secret, ...(key === "" ? {} : { key }) } : literal] as const,
		),
	);
	switch (draft.kind) {
		case "http": {
			const url = draft.url.trim();
			if (!(/^https?:\/\/\S+$/.test(url) && URL.canParse(url))) return { kind: "missing", key: "missingUrl" };
			if (new Set(rows.map(({ name }) => name.toLowerCase())).size !== rows.length || validateMcpHeaders(config)) {
				return { kind: "missing", key: "badHeaders" };
			}
			return {
				kind: "ready",
				transport: {
					kind: "http",
					url,
					...(rows.length === 0 ? {} : { headers: config }),
				},
			};
		}
		case "stdio": {
			const words = parseCommandLine(draft.command);
			if (words === undefined) return { kind: "missing", key: "missingCommand" };
			// As typed, every character: a name may end in a space (`C:\会議　`); empty is none.
			const { folder } = draft;
			if (folder !== "" && !isFullPath(folder)) return { kind: "missing", key: "badFolder" };
			if (Object.keys(config).length !== rows.length || validateMcpEnv(config)) {
				return { kind: "missing", key: "badEnv" };
			}
			// A full path as typed: the server places it on This device.
			const at = folder === "" ? {} : { folder };
			return {
				kind: "ready",
				transport: {
					kind: "stdio",
					command: words.command,
					args: [...words.args],
					...at,
					...(rows.length === 0 ? {} : { env: config }),
				},
			};
		}
	}
}

/**
 * The name `transport` suggests (what tool names start with: `mcp__<name>__<tool>`): the address's host's first word
 * (`mcp.`, `www.` and `api.` left out: `radius` for `radius.pi.dev`, `acme` for `mcp.acme.dev`; an IP address or a
 * one-word host whole); the last part of the command's first argument that is no option (the package or script a
 * runner starts), else the program's own name.
 */
export function nameOf(transport: McpTransportInput): string {
	switch (transport.kind) {
		case "http": {
			const host = new URL(transport.url).hostname;
			if (/^[0-9.]+$/.test(host) || host.startsWith("[")) return host;
			const words = host.split(".");
			const first = words.length > 2 && GENERIC.has(words[0]!) ? words[1] : words[0];
			return first ?? host;
		}
		case "stdio": {
			const named = transport.args.find((arg) => !arg.startsWith("-")) ?? transport.command;
			return lastName(named) || named;
		}
	}
}

/** A host's first words that say nothing of the server. */
const GENERIC = new Set(["mcp", "www", "api"]);

/** Origin of a parseable URL, or `undefined`. */
export function originOf(url: string): string | undefined {
	return URL.canParse(url) ? new URL(url).origin : undefined;
}
