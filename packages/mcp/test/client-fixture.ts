import { onTestFinished } from "vitest";
import {
	type ClientCapabilities,
	type JsonRpcMessage,
	type JsonRpcRequest,
	LATEST_PROTOCOL_VERSION,
	McpClient,
	McpConnectionClosedError,
	McpError,
	type McpTransport,
} from "../src/index.ts";
import { createInMemoryTransportPair, type InMemoryTransport } from "../src/testing/index.ts";

export interface TestServer {
	transport: InMemoryTransport;
	messages: JsonRpcMessage[];
	setHandler: (method: string, handler: (request: JsonRpcRequest) => unknown) => void;
}

export async function createServer(): Promise<{ clientTransport: InMemoryTransport; server: TestServer }> {
	const pair = createInMemoryTransportPair();
	onTestFinished(() => pair.server.close());
	const handlers = new Map<string, (request: JsonRpcRequest) => unknown>();
	const messages: JsonRpcMessage[] = [];
	pair.server.onMessage((message) => {
		messages.push(message);
		if (!("id" in message) || !("method" in message)) {
			return;
		}
		const request = message;
		const handler = handlers.get(request.method);
		const respond = async () => {
			try {
				if (!handler) {
					throw new McpError(-32601, `Method not found: ${request.method}`);
				}
				await pair.server.send({ jsonrpc: "2.0", id: request.id, result: await handler(request) });
			} catch (error) {
				const mcpError = error instanceof McpError ? error : new McpError(-32603, String(error));
				await pair.server.send({
					jsonrpc: "2.0",
					id: request.id,
					error: { code: mcpError.code, message: mcpError.message, data: mcpError.data },
				});
			}
		};
		// The test may close the transport while a delayed handler is still resolving.
		respond().catch((error: unknown) => {
			if (!(error instanceof McpConnectionClosedError)) {
				throw error;
			}
		});
	});
	await pair.server.start();
	const server: TestServer = {
		transport: pair.server,
		messages,
		setHandler(method, handler) {
			handlers.set(method, handler);
		},
	};
	server.setHandler("initialize", () => ({
		protocolVersion: LATEST_PROTOCOL_VERSION,
		capabilities: { tools: { listChanged: true } },
		serverInfo: { name: "test-server", version: "1.0.0" },
		instructions: "Use test tools.",
	}));
	return { clientTransport: pair.client, server };
}

export async function connect(): Promise<{ client: McpClient; server: TestServer }> {
	const { clientTransport, server } = await createServer();
	const client = new McpClient({ name: "test-client", version: "2.0.0" });
	await client.connect(clientTransport);
	return { client, server };
}

export const STATELESS_META = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
	"io.modelcontextprotocol/clientCapabilities": { roots: {} },
};

/** A server that only speaks MCP 2026-07-28: it rejects `initialize` as SDK servers without legacy support do. */
export async function createStatelessServer(): Promise<{ clientTransport: InMemoryTransport; server: TestServer }> {
	const created = await createServer();
	created.server.setHandler("initialize", () => {
		throw new McpError(-32022, "Unsupported protocol version: 2025-11-25", {
			supported: ["2026-07-28"],
			requested: "2025-11-25",
		});
	});
	created.server.setHandler("server/discover", () => ({
		supportedVersions: ["2026-07-28"],
		capabilities: { tools: {} },
		instructions: "Stateless tools.",
		resultType: "complete",
		_meta: { "io.modelcontextprotocol/serverInfo": { name: "stateless-server", version: "3.0.0" } },
	}));
	return created;
}

export function requestsOf(server: TestServer): JsonRpcRequest[] {
	return server.messages.filter((message): message is JsonRpcRequest => "method" in message && "id" in message);
}

/**
 * A client connected to {@link createStatelessServer}. `sendsHeaders`: the transport stands in for HTTP
 * and records the headers the client asks for; the in-memory transport carries none.
 */
export async function connectStateless(
	options: {
		protocol?: "2026-07-28";
		logLevel?: "info";
		sendsHeaders?: boolean;
		capabilities?: ClientCapabilities;
	} = {},
): Promise<{
	client: McpClient;
	server: TestServer;
	sent: { method: string; headers: Record<string, string> | undefined }[];
}> {
	const { clientTransport, server } = await createStatelessServer();
	const sent: { method: string; headers: Record<string, string> | undefined }[] = [];
	const transport: McpTransport = {
		sendsHeaders: options.sendsHeaders ?? true,
		start: () => clientTransport.start(),
		send: (message, sendOptions) => {
			if ("method" in message) {
				sent.push({ method: message.method, headers: sendOptions?.headers });
			}
			return clientTransport.send(message);
		},
		close: () => clientTransport.close(),
		onMessage: (listener) => clientTransport.onMessage(listener),
		onError: (listener) => clientTransport.onError(listener),
		onClose: (listener) => clientTransport.onClose(listener),
	};
	const client = new McpClient({
		name: "test-client",
		version: "1.0.0",
		roots: [{ uri: "file:///workspace", name: "workspace" }],
		...(options.protocol !== undefined ? { protocol: options.protocol } : {}),
		...(options.logLevel !== undefined ? { logLevel: options.logLevel } : {}),
		...(options.capabilities ? { capabilities: options.capabilities } : {}),
	});
	await client.connect(transport);
	return { client, server, sent };
}
