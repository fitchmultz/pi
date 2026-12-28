// The fake MCP server the mcp plugin's tests connect to, its answers only: `respond` answers one JSON-RPC message the
// way a server of protocol 2025-06-18 does, with the tools it lists (`echo` at first). `echo` answers its `text`;
// `where` answers the folder the server runs in; `variable` answers the environment variable its `text` names (`""`:
// unset); `grow` lists a tool more (`grown`), and the server then says its tools
// changed; `quit` answers, then the program ends. A server without tools (`withoutTools`) offers no tools capability
// and refuses `tools/list`, as a server of prompts or resources only does. The HTTP server (`http-server.ts`) and the
// program (`stdio-server.ts`) carry the answers.

/** A tool the fake server lists. */
export type FakeTool = { readonly name: string; readonly description: string; readonly inputSchema: object };

/** A resource the fake server exposes when `resources` is supplied. */
export type FakeResource = {
	readonly uri: string;
	readonly name: string;
	readonly title?: string;
	readonly description?: string;
	readonly mimeType?: string;
	readonly size?: number;
	readonly text?: string;
	readonly blob?: string;
};

/** The fake server's tools, changed by `grow`, optional resources/custom call handler, and whether it offers none at all. */
export type FakeState = {
	tools: readonly FakeTool[];
	readonly withoutTools?: true;
	readonly resources?: readonly FakeResource[];
	readonly onCall?: (name: string, args: Record<string, unknown> | undefined) => object | undefined;
	readonly onReadResource?: (uri: string) => void;
};

/** What a message asks of the server: the answer to send (none for a notification), and what follows it. */
export type Response = { readonly reply?: object; readonly after?: "listChanged" | "quit" };

/** The tools the fake server lists at first. */
export const FIRST_TOOLS: readonly FakeTool[] = [
	{
		name: "echo",
		description: "Answers its text.",
		inputSchema: { type: "object", properties: { text: { type: "string" } } },
	},
];

/** The fake server's answer to `message` (parsed JSON-RPC). */
export function respond(
	message: {
		id?: unknown;
		method?: string;
		params?: { name?: string; uri?: string; arguments?: Record<string, unknown> };
	},
	state: FakeState,
): Response {
	if (message.id === undefined) return {};
	const ok = (result: object) => ({ jsonrpc: "2.0", id: message.id, result });
	switch (message.method) {
		case "initialize": {
			const capabilities: Record<string, object> =
				state.withoutTools === true ? { prompts: {} } : { tools: { listChanged: true } };
			if (state.resources !== undefined) capabilities.resources = {};
			return {
				reply: ok({
					protocolVersion: "2025-06-18",
					capabilities,
					serverInfo: { name: "fake", version: "1.0.0" },
				}),
			};
		}
		case "ping":
			return { reply: ok({}) };
		case "tools/list":
			if (state.withoutTools === true) break;
			return { reply: ok({ tools: state.tools }) };
		case "resources/list":
			if (state.resources === undefined) break;
			return {
				reply: ok({
					resources: state.resources.map(({ text: _t, blob: _b, ...meta }) => meta),
				}),
			};
		case "resources/read": {
			if (state.resources === undefined) break;
			const uri = message.params?.uri;
			const found = state.resources.find((item) => item.uri === uri);
			if (found === undefined) {
				return {
					reply: {
						jsonrpc: "2.0",
						id: message.id,
						error: { code: -32002, message: `Resource not found: ${uri}` },
					},
				};
			}
			state.onReadResource?.(found.uri);
			const content =
				found.text !== undefined
					? {
							uri: found.uri,
							...(found.mimeType === undefined ? {} : { mimeType: found.mimeType }),
							text: found.text,
						}
					: {
							uri: found.uri,
							...(found.mimeType === undefined ? {} : { mimeType: found.mimeType }),
							blob: found.blob ?? "",
						};
			return { reply: ok({ contents: [content] }) };
		}
		case "tools/call": {
			const custom =
				message.params?.name === undefined
					? undefined
					: state.onCall?.(message.params.name, message.params.arguments);
			if (custom !== undefined) return { reply: ok(custom) };
			switch (message.params?.name) {
				case "echo":
					return { reply: ok({ content: [{ type: "text", text: String(message.params.arguments?.text) }] }) };
				case "where":
					return { reply: ok({ content: [{ type: "text", text: process.cwd() }] }) };
				case "variable": {
					const value = process.env[String(message.params.arguments?.text)] ?? "";
					return { reply: ok({ content: [{ type: "text", text: value }] }) };
				}
				case "grow":
					state.tools = [
						...state.tools,
						{ name: "grown", description: "Grown.", inputSchema: { type: "object" } },
					];
					return { reply: ok({ content: [] }), after: "listChanged" };
				case "quit":
					return { reply: ok({ content: [] }), after: "quit" };
				default:
					return { reply: ok({ content: [{ type: "text", text: "no such tool" }], isError: true }) };
			}
		}
	}
	return { reply: { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } } };
}
