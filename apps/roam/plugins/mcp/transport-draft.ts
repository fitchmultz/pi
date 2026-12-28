// How an MCP server is reached as a person types it (`TransportDraft`) and as the kind takes it (`McpTransport`).

import { isFullPath, lastName } from "@earendil-works/pi-roam/v1";
import { formatCommandLine, parseCommandLine } from "./command-line.ts";
import type { McpConfigValue, McpTransport, McpTransportInput } from "./contract.ts";

/** How a server is reached, as the fields hold it. */
export type TransportDraft = {
	readonly kind: McpTransport["kind"];
	readonly url: string;
	readonly command: string;
	readonly folder: string;
	readonly headers?: Readonly<Record<string, McpConfigValue>>;
	/** Origin the inherited `headers` belong to; changing to another origin drops them so secrets never leak. */
	readonly headersOrigin?: string;
	readonly env?: Readonly<Record<string, McpConfigValue>>;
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
				...(transport.headers === undefined
					? {}
					: { headers: transport.headers, ...(origin === undefined ? {} : { headersOrigin: origin }) }),
			};
		}
		case "stdio":
			return {
				kind: "stdio",
				url: "",
				command: formatCommandLine(transport),
				folder: transport.folder ?? "",
				...(transport.env === undefined ? {} : { env: transport.env }),
			};
	}
}

/** What the fields give: a transport, or the message key saying what is missing. */
export type Checked =
	| { readonly kind: "ready"; readonly transport: McpTransportInput }
	| { readonly kind: "missing"; readonly key: "missingUrl" | "missingCommand" | "badFolder" };

/** The transport `draft` gives, or what is missing (see `Checked`). */
export function checkedTransport(draft: TransportDraft): Checked {
	switch (draft.kind) {
		case "http": {
			const url = draft.url.trim();
			if (!(/^https?:\/\/\S+$/.test(url) && URL.canParse(url))) return { kind: "missing", key: "missingUrl" };
			const keepHeaders =
				draft.headers !== undefined && (draft.headersOrigin === undefined || originOf(url) === draft.headersOrigin);
			return {
				kind: "ready",
				transport: {
					kind: "http",
					url,
					...(keepHeaders ? { headers: { ...draft.headers } } : {}),
				},
			};
		}
		case "stdio": {
			const words = parseCommandLine(draft.command);
			if (words === undefined) return { kind: "missing", key: "missingCommand" };
			// As typed, every character: a name may end in a space (`C:\会議　`); empty is none.
			const { folder } = draft;
			if (folder !== "" && !isFullPath(folder)) return { kind: "missing", key: "badFolder" };
			// A full path as typed: the server places it on This device.
			const at = folder === "" ? {} : { folder };
			return {
				kind: "ready",
				transport: {
					kind: "stdio",
					command: words.command,
					args: [...words.args],
					...at,
					...(draft.env === undefined ? {} : { env: { ...draft.env } }),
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
function originOf(url: string): string | undefined {
	return URL.canParse(url) ? new URL(url).origin : undefined;
}
