import { describe, expect, it, vi } from "vitest";
import { type JsonRpcRequest, McpAbortError, McpClient, McpError, McpTimeoutError } from "../src/index.ts";
import { isObject } from "../src/protocol/jsonrpc.ts";
import {
	connect,
	connectStateless,
	createServer,
	createStatelessServer,
	requestsOf,
	STATELESS_META,
} from "./client-fixture.ts";

describe("McpClient stateless negotiation (2026-07-28)", () => {
	it("asks with server/discover only when the server rejects initialize", async () => {
		const { client, server } = await connectStateless({ logLevel: "info" });
		expect(client.protocolVersion).toBe("2026-07-28");
		expect(client.serverInfo).toEqual({ name: "stateless-server", version: "3.0.0" });
		expect(client.serverCapabilities).toEqual({ tools: {} });
		expect(client.instructions).toBe("Stateless tools.");
		server.setHandler("tools/list", () => ({ tools: [] }));
		await client.listTools();
		const requests = requestsOf(server);
		expect(requests.map((request) => request.method)).toEqual(["initialize", "server/discover", "tools/list"]);
		// No handshake notification; every request names the version, the client, and the log level.
		expect(server.messages).toHaveLength(requests.length);
		const meta = { ...STATELESS_META, "io.modelcontextprotocol/logLevel": "info" };
		expect(requests[1]?.params).toEqual({ _meta: meta });
		expect(requests[2]?.params).toEqual({ _meta: meta });
	});

	it("speaks only the stateless revision when pinned", async () => {
		const { client, server } = await connectStateless({ protocol: "2026-07-28" });
		expect(client.protocolVersion).toBe("2026-07-28");
		expect(requestsOf(server).map((request) => request.method)).toEqual(["server/discover"]);

		const legacy = await createServer();
		const pinned = new McpClient({ name: "test-client", version: "1.0.0", protocol: "2026-07-28" });
		await expect(pinned.connect(legacy.clientTransport)).rejects.toThrow("Method not found: server/discover");
		expect(requestsOf(legacy.server).map((request) => request.method)).toEqual(["server/discover"]);
	});

	it("reports the initialize error when server/discover fails too", async () => {
		const { clientTransport, server } = await createServer();
		server.setHandler("initialize", () => {
			throw new McpError(-32600, "bad initialize");
		});
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await expect(client.connect(clientTransport)).rejects.toThrow("bad initialize");
		expect(requestsOf(server).map((request) => request.method)).toEqual(["initialize", "server/discover"]);

		// A server that ignores the request does not hold up the error for longer than the request timeout.
		const silent = await createServer();
		silent.server.setHandler("initialize", () => {
			throw new McpError(-32600, "bad initialize");
		});
		silent.server.setHandler("server/discover", () => new Promise(() => {}));
		const waiting = new McpClient({ name: "test-client", version: "1.0.0", requestTimeoutMs: 20 });
		await expect(waiting.connect(silent.clientTransport)).rejects.toThrow("bad initialize");
	});

	it("asks with server/discover when initialize is answered with the stateless revision", async () => {
		const { clientTransport, server } = await createStatelessServer();
		server.setHandler("initialize", () => ({
			protocolVersion: "2026-07-28",
			capabilities: {},
			serverInfo: { name: "stateless-server", version: "3.0.0" },
		}));
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await client.connect(clientTransport);
		expect(client.protocolVersion).toBe("2026-07-28");
		expect(server.messages.map((message) => ("method" in message ? message.method : ""))).toEqual([
			"initialize",
			"server/discover",
		]);
	});

	it("reports the server/discover error when the rejection proved a stateless server", async () => {
		const { clientTransport, server } = await createStatelessServer();
		server.setHandler("server/discover", () => {
			throw new McpError(-32021, "Missing required client capability: elicitation");
		});
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await expect(client.connect(clientTransport)).rejects.toThrow("Missing required client capability: elicitation");
	});

	it("reports the initialize rejection when the server is gone after it", async () => {
		const { clientTransport, server } = await createStatelessServer();
		server.setHandler("server/discover", async () => {
			await server.transport.close();
			return new Promise(() => {});
		});
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await expect(client.connect(clientTransport)).rejects.toMatchObject({
			name: "McpInitializeRejectedError",
			message: "Unsupported protocol version: 2025-11-25",
			rejection: { code: -32022 },
			discoverError: { name: "McpConnectionClosedError" },
		});
	});

	it("bounds the request that opens the connection with connectTimeoutMs", async () => {
		const { clientTransport, server } = await createStatelessServer();
		server.setHandler("server/discover", () => new Promise(() => {}));
		const client = new McpClient({
			name: "test-client",
			version: "1.0.0",
			protocol: "2026-07-28",
			requestTimeoutMs: 60_000,
			connectTimeoutMs: 20,
		});
		await expect(client.connect(clientTransport)).rejects.toThrow("MCP request timed out after 20ms");
	});

	it("does not fall back or send notifications/cancelled when initialize times out", async () => {
		const { clientTransport, server } = await createServer();
		server.setHandler("initialize", () => new Promise(() => {}));
		const client = new McpClient({ name: "test-client", version: "1.0.0", requestTimeoutMs: 5 });
		await expect(client.connect(clientTransport)).rejects.toBeInstanceOf(McpTimeoutError);
		expect(server.messages).toEqual([expect.objectContaining({ method: "initialize" })]);
	});

	it("rejects a discover result without this client's version", async () => {
		const { clientTransport, server } = await createStatelessServer();
		server.setHandler("server/discover", () => ({ supportedVersions: ["2027-01-01"], capabilities: {} }));
		const client = new McpClient({ name: "test-client", version: "1.0.0", protocol: "2026-07-28" });
		await expect(client.connect(clientTransport)).rejects.toThrow(
			"MCP server supports none of this client's protocol versions: 2027-01-01",
		);
	});

	it("declares extensions and reads the server's", async () => {
		const extensions = { "io.modelcontextprotocol/files": { upload: {} } };
		const { client, server } = await connectStateless({ capabilities: { extensions } });
		server.setHandler("tools/list", () => ({ tools: [] }));
		await client.listTools();
		expect(requestsOf(server).at(-1)?.params).toEqual({
			_meta: {
				...STATELESS_META,
				"io.modelcontextprotocol/clientCapabilities": { extensions, roots: {} },
			},
		});

		const { clientTransport, server: advertising } = await createStatelessServer();
		advertising.setHandler("server/discover", () => ({
			supportedVersions: ["2026-07-28"],
			capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/files": { maxInlineBytes: 1024 } } },
		}));
		const discovering = new McpClient({ name: "test-client", version: "1.0.0", protocol: "2026-07-28" });
		await discovering.connect(clientTransport);
		expect(discovering.serverCapabilities?.extensions).toEqual({
			"io.modelcontextprotocol/files": { maxInlineBytes: 1024 },
		});
	});

	it("pings with server/discover, as the stateless revision has no ping", async () => {
		const { client, server } = await connectStateless();
		await client.ping();
		expect(requestsOf(server).at(-1)?.method).toBe("server/discover");
	});
});

describe("McpClient subscriptions (2026-07-28)", () => {
	/** A stateless server whose `subscriptions/listen` acknowledges with `agreed` and stays open. */
	async function listening(agreed: Record<string, unknown> = { toolsListChanged: true }) {
		const connected = await connectStateless();
		const listens: JsonRpcRequest[] = [];
		connected.server.setHandler("subscriptions/listen", async (request) => {
			listens.push(request);
			await connected.server.transport.send({
				jsonrpc: "2.0",
				method: "notifications/subscriptions/acknowledged",
				params: { _meta: { "io.modelcontextprotocol/subscriptionId": request.id }, notifications: agreed },
			});
			return new Promise(() => {});
		});
		return { ...connected, listens };
	}

	it("opens a stream, delivers its notifications, and ends it when closed", async () => {
		const { client, server, listens } = await listening({ toolsListChanged: true, bogus: 1 });
		const changed = vi.fn<(params: unknown) => void>();
		client.onNotification("notifications/tools/list_changed", changed);
		const subscription = await client.listen({ toolsListChanged: true, promptsListChanged: true });
		expect(subscription.notifications).toEqual({ toolsListChanged: true });
		expect(listens[0]?.params).toEqual({
			notifications: { toolsListChanged: true, promptsListChanged: true },
			_meta: STATELESS_META,
		});

		const meta = { "io.modelcontextprotocol/subscriptionId": listens[0]?.id };
		await server.transport.send({
			jsonrpc: "2.0",
			method: "notifications/tools/list_changed",
			params: { _meta: meta },
		});
		await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ _meta: meta }));

		subscription.close();
		await subscription.closed;
		// Over stdio, a client ends a subscription with notifications/cancelled.
		await vi.waitFor(() =>
			expect(
				server.messages.some(
					(message) =>
						"method" in message &&
						message.method === "notifications/cancelled" &&
						isObject(message.params) &&
						message.params.requestId === listens[0]?.id,
				),
			).toBe(true),
		);
	});

	it("rejects an already-aborted subscription without opening a stream", async () => {
		const { client, listens } = await listening();
		try {
			await expect(client.listen({}, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(McpAbortError);
			expect(listens).toEqual([]);
		} finally {
			await client.close();
		}
	});

	it("ends when the server ends it, with a result or notifications/cancelled", async () => {
		const { client, server, listens } = await listening();
		const first = await client.listen({ toolsListChanged: true });
		await server.transport.send({ jsonrpc: "2.0", id: listens[0]?.id ?? 0, result: { resultType: "complete" } });
		await expect(first.closed).resolves.toBeUndefined();

		const second = await client.listen({ toolsListChanged: true });
		await server.transport.send({
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: listens[1]?.id ?? 0, reason: "shutdown" },
		});
		await expect(second.closed).resolves.toBeUndefined();
		// The client does not cancel a subscription the server already ended.
		expect(
			server.messages.some(
				(message) =>
					"method" in message &&
					message.method === "notifications/cancelled" &&
					isObject(message.params) &&
					message.params.requestId === listens[1]?.id,
			),
		).toBe(false);
	});

	it("fails when the stream ends before it is acknowledged or the connection closes", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("subscriptions/listen", () => ({ resultType: "complete" }));
		await expect(client.listen({ toolsListChanged: true })).rejects.toThrow(
			"MCP subscription ended before the server acknowledged it",
		);

		const open = await listening();
		const subscription = await open.client.listen({ toolsListChanged: true });
		await open.server.transport.close();
		await expect(subscription.closed).rejects.toThrow("MCP connection closed");
	});

	it("is only for servers on the stateless revision", async () => {
		const { client } = await connect();
		await expect(client.listen({ toolsListChanged: true })).rejects.toThrow(
			"subscriptions/listen needs a server on the stateless revision",
		);
	});
});
