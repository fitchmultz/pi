import assert from "node:assert/strict";
import type { SystemMessage } from "@earendil-works/pi-ai/compat";
import {
	isJsonRpcRequest,
	type JsonRpcRequest,
	type JsonRpcResponse,
	LATEST_PROTOCOL_VERSION,
	McpConnectionClosedError,
	STATELESS_PROTOCOL_VERSION,
} from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { onTestFinished } from "vitest";
import { MCP_SERVERS_SECTION } from "../../src/extensions/mcp/index.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

export const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

export const SERVER_TOOLS = [
	{
		name: "search",
		description: "Search the docs.",
		inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		outputSchema: {
			type: "object",
			properties: { hits: { type: "array", items: { type: "string" } } },
			required: ["hits"],
		},
	},
	{
		name: "fail",
		description: "Always fails.",
		inputSchema: { type: "object", properties: {} },
		annotations: { title: "Fail", destructiveHint: true, readOnlyHint: false, idempotentHint: "yes" },
	},
	{ name: "shot", description: "Returns an image.", inputSchema: { type: "object", properties: {} } },
];

/**
 * Minimal MCP server over an in-memory transport. Records the tool calls it receives.
 * `initializeDelayMs` delays the answer to `initialize`; `Infinity` never answers.
 */
export function createFakeServer(
	calls: string[],
	options: {
		listTools?: () => unknown[];
		ttlMs?: number;
		headerMismatch?: boolean;
		resources?: boolean;
		instructions?: string;
		initializeDelayMs?: number;
	} = {},
): ReturnType<typeof createInMemoryTransportPair> {
	const { listTools = () => SERVER_TOOLS, resources = false, instructions, initializeDelayMs = 0 } = options;
	const pair = createInMemoryTransportPair();
	pair.server.start().catch((error: unknown) => pair.client.emitError(new Error(String(error))));
	let headerMismatch = options.headerMismatch ?? false;
	const respond = (request: JsonRpcRequest): unknown => {
		switch (request.method) {
			case "server/discover":
				return {
					supportedVersions: [STATELESS_PROTOCOL_VERSION],
					capabilities: { tools: {} },
					resultType: "complete",
					_meta: { "io.modelcontextprotocol/serverInfo": { name: "docs", version: "1.0.0" } },
				};
			case "initialize":
				return {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities: { tools: {}, ...(resources ? { resources: {} } : {}) },
					serverInfo: { name: "docs", version: "1.0.0" },
					...(instructions === undefined ? {} : { instructions }),
				};
			case "tools/list":
				return options.ttlMs === undefined
					? { tools: listTools() }
					: { tools: listTools(), resultType: "complete", ttlMs: options.ttlMs, cacheScope: "private" };
			case "resources/list":
				return {
					resources: [
						{ uri: "docs://intro", name: "intro", mimeType: "text/markdown", _meta: { x: 1 } },
						// MCP App user interfaces are left out.
						{ uri: "ui://docs/viewer", name: "viewer", mimeType: "text/html;profile=mcp-app" },
					],
				};
			case "resources/templates/list":
				return {
					resourceTemplates: [
						{ uriTemplate: "docs://pages/{slug}", name: "page", icons: [{ src: "data:image/png;base64,AAAA" }] },
					],
				};
			case "resources/read": {
				const params = request.params;
				assert(params !== null && typeof params === "object" && "uri" in params && typeof params.uri === "string");
				const { uri } = params;
				calls.push(`read:${uri}`);
				return { contents: [{ uri, mimeType: "text/markdown", text: `# ${uri}` }] };
			}
			case "tools/call": {
				const params = request.params;
				assert(
					params !== null && typeof params === "object" && "name" in params && typeof params.name === "string",
				);
				const args = "arguments" in params ? params.arguments : undefined;
				calls.push(`${params.name}:${JSON.stringify(args ?? {})}`);
				if (params.name === "search") {
					assert(args !== null && typeof args === "object" && "query" in args && typeof args.query === "string");
					const hits = [`${args.query} guide`, `${args.query} faq`];
					return { content: [{ type: "text", text: hits.join("\n") }], structuredContent: { hits } };
				}
				if (params.name === "shot") {
					return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] };
				}
				return { content: [{ type: "text", text: "server exploded" }], isError: true };
			}
			default:
				return {};
		}
	};
	let initializeTimer: ReturnType<typeof setTimeout> | undefined;
	pair.server.onClose(() => clearTimeout(initializeTimer));
	const send = (reply: JsonRpcResponse) => {
		pair.server.send(reply).catch((error: unknown) => {
			if (!(error instanceof McpConnectionClosedError)) {
				pair.client.emitError(new Error(String(error)));
			}
		});
	};
	pair.server.onMessage((message) => {
		if (!isJsonRpcRequest(message)) {
			return;
		}
		const request = message;
		if (request.method === "tools/call" && headerMismatch) {
			headerMismatch = false;
			send({ jsonrpc: "2.0", id: request.id, error: { code: -32020, message: "Header mismatch" } });
			return;
		}
		const reply = () => send({ jsonrpc: "2.0", id: request.id, result: respond(request) });
		if (request.method !== "initialize" || initializeDelayMs === 0) {
			queueMicrotask(reply);
		} else if (Number.isFinite(initializeDelayMs)) {
			initializeTimer = setTimeout(reply, initializeDelayMs);
		}
	});
	return pair;
}

export function declaredToolNames(harness: Harness): string[] {
	return harness.session.messages
		.filter((message): message is SystemMessage => message.role === "system")
		.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name));
}

/** A prompt section as the model currently has it: `mcp_servers` unless `name` says otherwise. */
export function serversSection(harness: Harness, name = MCP_SERVERS_SECTION): string | null | undefined {
	let section: string | null | undefined;
	for (const message of harness.session.messages) {
		if (message.role === "system" && message.sections && name in message.sections) {
			section = message.sections[name];
		}
	}
	return section;
}

export async function createMcpHarness(options: HarnessOptions): Promise<Harness> {
	const harness = await createHarness(options);
	onTestFinished(async () => {
		try {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			harness.cleanup();
		}
	});
	return harness;
}
