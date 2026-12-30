import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ClientCapabilities,
	type JsonRpcMessage,
	type JsonRpcRequest,
	LATEST_PROTOCOL_VERSION,
	McpAbortError,
	McpClient,
	McpConnectionClosedError,
	McpError,
	McpTimeoutError,
	type McpTransport,
} from "../src/index.ts";
import { createInMemoryTransportPair, type InMemoryTransport } from "../src/testing/index.ts";

interface TestServer {
	transport: InMemoryTransport;
	messages: JsonRpcMessage[];
	setHandler(method: string, handler: (request: JsonRpcRequest) => unknown | Promise<unknown>): void;
}

async function createServer(): Promise<{ clientTransport: InMemoryTransport; server: TestServer }> {
	const pair = createInMemoryTransportPair();
	const handlers = new Map<string, (request: JsonRpcRequest) => unknown | Promise<unknown>>();
	const messages: JsonRpcMessage[] = [];
	pair.server.onMessage((message) => {
		messages.push(message);
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		const handler = handlers.get(request.method);
		queueMicrotask(async () => {
			try {
				if (!handler) throw new McpError(-32601, `Method not found: ${request.method}`);
				await pair.server.send({ jsonrpc: "2.0", id: request.id, result: await handler(request) });
			} catch (error) {
				const mcpError = error instanceof McpError ? error : new McpError(-32603, String(error));
				await pair.server.send({
					jsonrpc: "2.0",
					id: request.id,
					error: { code: mcpError.code, message: mcpError.message, data: mcpError.data },
				});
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

async function connect(): Promise<{ client: McpClient; server: TestServer }> {
	const { clientTransport, server } = await createServer();
	const client = new McpClient({ name: "test-client", version: "2.0.0" });
	await client.connect(clientTransport);
	return { client, server };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("McpClient", () => {
	it("initializes the connection before exposing server information", async () => {
		const { client, server } = await connect();
		expect(client.connectionState).toBe("connected");
		expect(client.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
		expect(client.serverInfo).toEqual({ name: "test-server", version: "1.0.0" });
		expect(client.serverCapabilities).toEqual({ tools: { listChanged: true } });
		expect(client.instructions).toBe("Use test tools.");
		expect(server.messages).toEqual([
			{
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities: {},
					clientInfo: { name: "test-client", version: "2.0.0" },
				},
			},
			{ jsonrpc: "2.0", method: "notifications/initialized" },
		]);
		await client.close();
	});

	it("paginates tools and preserves protocol tool definitions", async () => {
		const { client, server } = await connect();
		server.setHandler("tools/list", (request) => {
			const cursor = (request.params as { cursor?: string } | undefined)?.cursor;
			return cursor === undefined
				? {
						tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
						nextCursor: "page-2",
					}
				: {
						tools: [
							{
								name: "read",
								inputSchema: { type: "object" },
								outputSchema: { type: "object" },
								annotations: { readOnlyHint: true },
							},
						],
						// Some servers end pagination with an empty cursor instead of omitting it.
						nextCursor: "",
					};
		});
		expect(await client.listTools()).toEqual([
			{ name: "search", description: "Search", inputSchema: { type: "object" } },
			{
				name: "read",
				inputSchema: { type: "object" },
				outputSchema: { type: "object" },
				annotations: { readOnlyHint: true },
			},
		]);
		await client.close();
	});

	it("lists and reads resources", async () => {
		const { client, server } = await connect();
		server.setHandler("resources/list", (request) =>
			(request.params as { cursor?: string } | undefined)?.cursor === undefined
				? { resources: [{ uri: "file:///a", name: "a", mimeType: "text/plain" }], nextCursor: "2" }
				: { resources: [{ uri: "file:///b" }] },
		);
		server.setHandler("resources/templates/list", () => ({
			resourceTemplates: [{ uriTemplate: "repo://{owner}/{repo}", name: "repo" }],
		}));
		server.setHandler("resources/read", (request) => ({
			contents: [{ uri: (request.params as { uri: string }).uri, text: "hello" }],
		}));
		// A missing name falls back to the URI.
		expect(await client.listResources()).toEqual([
			{ uri: "file:///a", name: "a", mimeType: "text/plain" },
			{ uri: "file:///b", name: "file:///b" },
		]);
		expect(await client.listResourceTemplates()).toEqual([{ uriTemplate: "repo://{owner}/{repo}", name: "repo" }]);
		// Single pages pass the cursor through.
		expect(await client.listResourcesPage()).toEqual({
			resources: [{ uri: "file:///a", name: "a", mimeType: "text/plain" }],
			nextCursor: "2",
		});
		expect(await client.listResourcesPage("2")).toEqual({ resources: [{ uri: "file:///b", name: "file:///b" }] });
		expect(await client.readResource("file:///a")).toEqual({ contents: [{ uri: "file:///a", text: "hello" }] });

		server.setHandler("resources/read", () => ({ contents: [{ uri: "file:///a" }] }));
		await expect(client.readResource("file:///a")).rejects.toThrow("Invalid contents in MCP resources/read result");
		server.setHandler("resources/list", () => ({ resources: [{ name: "no uri" }] }));
		await expect(client.listResources()).rejects.toThrow("Invalid entry in MCP resources/list result");
		await client.close();
	});

	it("returns structured tool content and surfaces JSON-RPC errors", async () => {
		const { client, server } = await connect();
		server.setHandler("tools/call", (request) => {
			const params = request.params as { name: string; arguments?: Record<string, unknown> };
			if (params.name === "fail") throw new McpError(1234, "tool failed", { retryable: false });
			return {
				content: [{ type: "text", text: "ok" }],
				structuredContent: { count: params.arguments?.count },
			};
		});
		expect(await client.callTool("count", { count: 3 })).toEqual({
			content: [{ type: "text", text: "ok" }],
			structuredContent: { count: 3 },
		});
		await expect(client.callTool("fail")).rejects.toMatchObject({
			name: "McpError",
			code: 1234,
			message: "tool failed",
			data: { retryable: false },
		});
		await client.close();
	});

	it("renews the timeout on progress", async () => {
		vi.useFakeTimers();
		const { client, server } = await connect();
		server.setHandler("tools/call", async (request) => {
			const token = ((request.params as Record<string, unknown>)._meta as Record<string, unknown>)
				.progressToken as number;
			setTimeout(() => {
				void server.transport.send({
					jsonrpc: "2.0",
					method: "notifications/progress",
					params: { progressToken: token, progress: 1, total: 2 },
				});
			}, 40);
			await new Promise((resolve) => setTimeout(resolve, 80));
			return { content: [{ type: "text", text: "done" }] };
		});
		const progress = vi.fn();
		const result = client.callTool("slow", {}, { timeoutMs: 50, onProgress: progress });
		await vi.advanceTimersByTimeAsync(40);
		await vi.advanceTimersByTimeAsync(40);
		expect(await result).toEqual({ content: [{ type: "text", text: "done" }] });
		expect(progress).toHaveBeenCalledWith({ progressToken: 2, progress: 1, total: 2 });
		await client.close();
	});

	it("cancels aborted and timed-out requests", async () => {
		const { client, server } = await connect();
		server.setHandler("tools/call", () => new Promise(() => {}));
		const controller = new AbortController();
		const aborted = client.callTool("wait", {}, { signal: controller.signal });
		controller.abort("stop");
		await expect(aborted).rejects.toBeInstanceOf(McpAbortError);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(server.messages).toContainEqual({
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: 2, reason: "stop" },
		});

		await expect(client.callTool("wait", {}, { timeoutMs: 5 })).rejects.toBeInstanceOf(McpTimeoutError);
		await client.close();
	});

	it("reports transport errors without failing pending requests", async () => {
		const { clientTransport, server } = await createServer();
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await client.connect(clientTransport);
		const errors: Error[] = [];
		client.onError((error) => errors.push(error));
		let respond = () => {};
		server.setHandler(
			"tools/call",
			() =>
				new Promise((resolve) => {
					respond = () => resolve({ content: [] });
				}),
		);
		const call = client.callTool("wait");
		await new Promise((resolve) => setTimeout(resolve, 0));
		clientTransport.emitError(new Error("stray log line"));
		respond();
		expect(await call).toEqual({ content: [] });
		expect(errors.map((error) => error.message)).toEqual(["stray log line"]);
		await client.close();
	});

	it("accepts servers that answer with an older protocol version", async () => {
		const { clientTransport, server } = await createServer();
		server.setHandler("initialize", () => ({
			protocolVersion: "2024-11-05",
			capabilities: {},
			serverInfo: { name: "old-server", version: "0.1.0" },
		}));
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await client.connect(clientTransport);
		expect(client.protocolVersion).toBe("2024-11-05");
		await client.close();

		const unsupported = await createServer();
		unsupported.server.setHandler("initialize", () => ({
			protocolVersion: "1999-01-01",
			capabilities: {},
			serverInfo: { name: "ancient-server", version: "0.1.0" },
		}));
		const rejected = new McpClient({ name: "test-client", version: "1.0.0" });
		await expect(rejected.connect(unsupported.clientTransport)).rejects.toThrow("unsupported protocol version");
		expect(rejected.connectionState).toBe("closed");
	});

	it("defaults missing tool result content to an empty list", async () => {
		const { client, server } = await connect();
		server.setHandler("tools/call", () => ({ structuredContent: { ok: true } }));
		expect(await client.callTool("structured")).toEqual({ content: [], structuredContent: { ok: true } });
		server.setHandler("tools/call", () => ({ content: "not a list" }));
		await expect(client.callTool("broken")).rejects.toThrow("Invalid MCP tools/call result");
		await client.close();
	});

	// #10416: MCP 2026-07-28 allows any JSON value as structured content.
	it("accepts structured content that is not an object", async () => {
		const { client, server } = await connect();
		for (const structuredContent of [[{ id: 1 }, { id: 2 }], null, "text", 3, false]) {
			server.setHandler("tools/call", () => ({ content: [], structuredContent }));
			expect(await client.callTool("structured")).toEqual({ content: [], structuredContent });
		}
		await client.close();
	});

	it("does not send notifications/cancelled for a timed-out initialize", async () => {
		const { clientTransport, server } = await createServer();
		server.setHandler("initialize", () => new Promise(() => {}));
		const client = new McpClient({ name: "test-client", version: "1.0.0", requestTimeoutMs: 5 });
		await expect(client.connect(clientTransport)).rejects.toBeInstanceOf(McpTimeoutError);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(
			server.messages.some((message) => "method" in message && message.method === "notifications/cancelled"),
		).toBe(false);
	});

	it.each([
		["server", (_client: McpClient, server: TestServer) => server.transport.close()],
		["client", (client: McpClient) => client.close()],
	] as const)("fails to connect when the %s closes the connection during initialization", async (_closer, close) => {
		const { clientTransport, server } = await createServer();
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		const closed = vi.fn();
		client.onClose(closed);
		// The last step of initialization: connect() has sent the notification but not yet returned.
		server.transport.onMessage((message) => {
			if ("method" in message && message.method === "notifications/initialized") void close(client, server);
		});
		await expect(client.connect(clientTransport)).rejects.toBeInstanceOf(McpConnectionClosedError);
		expect(client.connectionState).toBe("closed");
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it("notifies close listeners once when the transport drops", async () => {
		const { client, server } = await connect();
		const closed = vi.fn();
		client.onClose(closed);
		server.setHandler("tools/call", () => new Promise(() => {}));
		const pending = client.callTool("wait");
		await new Promise((resolve) => setTimeout(resolve, 0));
		await server.transport.close();
		await expect(pending).rejects.toThrow("MCP connection closed");
		expect(client.connectionState).toBe("closed");
		await client.close();
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it("detaches transport listeners before reporting a dropped connection", async () => {
		const { clientTransport, server } = await createServer();
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await client.connect(clientTransport);
		const errors = vi.fn();
		client.onError(errors);
		client.onClose(() => clientTransport.emitError(new Error("late error inside close listener")));
		await server.transport.close();
		clientTransport.emitError(new Error("late error after close"));
		expect(errors).not.toHaveBeenCalled();
		// The transport remains available for explicit cleanup after reporting that it closed.
		const close = vi.spyOn(clientTransport, "close");
		await client.close();
		expect(close).toHaveBeenCalledOnce();
	});

	// PR #338: a synchronous cleanup error must not strand repeated closes or connect()'s failure cleanup.
	it.each(["transport", "error listener"] as const)(
		"settles every close and the pending connect when the %s throws synchronously",
		async (source) => {
			const { clientTransport, server } = await createServer();
			const client = new McpClient({ name: "test-client", version: "1.0.0" });
			const initializing = Promise.withResolvers<void>();
			server.setHandler("initialize", () => {
				initializing.resolve();
				return new Promise(() => {});
			});
			const failure = new Error("cleanup failed synchronously");
			const originalClose = clientTransport.close;
			const closing: Promise<void>[] = [];
			client.onClose(() => {
				closing.push(client.close());
			});
			if (source === "transport") {
				clientTransport.close = () => {
					throw failure;
				};
			} else {
				client.onClose(() => {
					throw new Error("close listener failed");
				});
				client.onError(() => {
					throw failure;
				});
			}
			const connecting = client.connect(clientTransport).catch((error: unknown) => error);
			try {
				await initializing.promise;
				closing.push(client.close(), client.close());
				expect(closing).toHaveLength(3);
				for (const result of await Promise.allSettled(closing))
					expect(result).toEqual({ status: "rejected", reason: failure });
				expect(await connecting).toBeInstanceOf(McpConnectionClosedError);
				expect(client.connectionState).toBe("closed");
			} finally {
				clientTransport.close = originalClose;
				await server.transport.close();
			}
		},
	);

	it("closes the transport and waits for its teardown before propagating a throwing error listener", async () => {
		const { clientTransport, server } = await createServer();
		const teardown = Promise.withResolvers<void>();
		const close = vi.fn(() => teardown.promise);
		const transport: McpTransport = {
			start: () => clientTransport.start(),
			send: (message) => clientTransport.send(message),
			close,
			onMessage: (listener) => clientTransport.onMessage(listener),
			onError: (listener) => clientTransport.onError(listener),
			onClose: (listener) => clientTransport.onClose(listener),
		};
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await client.connect(transport);
		const failure = new Error("error listener failed");
		client.onClose(() => {
			throw new Error("close listener failed");
		});
		client.onError(() => {
			throw failure;
		});
		const closing = client.close();
		expect(close).toHaveBeenCalledOnce();
		let settled = false;
		void closing.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await Promise.resolve();
		expect(settled).toBe(false);
		teardown.resolve();
		await expect(closing).rejects.toBe(failure);
		await server.transport.close();
	});

	it("answers roots/list and dispatches notifications", async () => {
		const { clientTransport, server } = await createServer();
		const client = new McpClient({
			name: "test-client",
			version: "1.0.0",
			roots: [{ uri: "file:///workspace", name: "workspace" }],
		});
		await client.connect(clientTransport);
		const changed = vi.fn();
		client.onNotification("notifications/tools/list_changed", changed);
		await server.transport.send({ jsonrpc: "2.0", id: "roots", method: "roots/list" });
		await server.transport.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(server.messages).toContainEqual({
			jsonrpc: "2.0",
			id: "roots",
			result: { roots: [{ uri: "file:///workspace", name: "workspace" }] },
		});
		expect(changed).toHaveBeenCalledWith(undefined);
		await client.close();
	});

	it.each([
		["cancelled", "resolved"],
		["cancelled", "rejected"],
		["closed", "resolved"],
		["closed", "rejected"],
	])("does not reply to a %s server request when its handler has %s", async (state, outcome) => {
		const { clientTransport, server } = await createServer();
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await client.connect(clientTransport);
		const send = vi.spyOn(clientTransport, "send");
		const errors = vi.fn();
		client.onError(errors);
		const entered = Promise.withResolvers<AbortSignal>();
		const result = Promise.withResolvers<unknown>();
		client.setRequestHandler("roots/list", (_params, { signal }) => {
			entered.resolve(signal);
			return result.promise;
		});
		try {
			await server.transport.send({ jsonrpc: "2.0", id: "roots", method: "roots/list" });
			const signal = await entered.promise;
			if (state === "closed") await server.transport.close();
			else {
				await server.transport.send({
					jsonrpc: "2.0",
					method: "notifications/cancelled",
					params: { requestId: "roots" },
				});
			}
			expect(signal.aborted).toBe(true);
			if (outcome === "resolved") result.resolve({ roots: [] });
			else result.reject(new Error("handler failed"));
			await new Promise((resolve) => setImmediate(resolve));
			expect(send).not.toHaveBeenCalled();
			expect(errors).not.toHaveBeenCalled();
		} finally {
			await client.close();
		}
	});

	it.each(["open", "closed"])("does not retry a failed reply send when the connection is %s", async (state) => {
		const { clientTransport, server } = await createServer();
		const client = new McpClient({ name: "test-client", version: "1.0.0" });
		await client.connect(clientTransport);
		const errors = vi.fn();
		client.onError(errors);
		const sent = Promise.withResolvers<void>();
		const sending = Promise.withResolvers<void>();
		const send = vi.spyOn(clientTransport, "send").mockImplementation(() => {
			sent.resolve();
			return sending.promise;
		});
		try {
			await server.transport.send({ jsonrpc: "2.0", id: "ping", method: "ping" });
			await sent.promise;
			if (state === "closed") await client.close();
			const failure = new Error("reply send failed");
			sending.reject(failure);
			await new Promise((resolve) => setImmediate(resolve));
			expect(send).toHaveBeenCalledExactlyOnceWith({ jsonrpc: "2.0", id: "ping", result: {} });
			expect(errors.mock.calls).toEqual(state === "open" ? [[failure]] : []);
		} finally {
			await client.close();
		}
	});
});

const STATELESS_META = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
	"io.modelcontextprotocol/clientCapabilities": { roots: {} },
};

/** A server that only speaks MCP 2026-07-28: it rejects `initialize` as SDK servers without legacy support do. */
async function createStatelessServer(): Promise<{ clientTransport: InMemoryTransport; server: TestServer }> {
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

function requestsOf(server: TestServer): JsonRpcRequest[] {
	return server.messages.filter((message): message is JsonRpcRequest => "method" in message && "id" in message);
}

/**
 * A client connected to {@link createStatelessServer}. `sendsHeaders`: the transport stands in for HTTP
 * and records the headers the client asks for; the in-memory transport carries none.
 */
async function connectStateless(
	options: {
		protocol?: "2026-07-28";
		logLevel?: "info";
		sendsHeaders?: boolean;
		capabilities?: ClientCapabilities;
	} = {},
) {
	const { clientTransport, server } = await createStatelessServer();
	const sent: { method: string; headers: Record<string, string> | undefined }[] = [];
	const transport: McpTransport = {
		sendsHeaders: options.sendsHeaders ?? true,
		start: () => clientTransport.start(),
		send: (message, sendOptions) => {
			if ("method" in message) sent.push({ method: message.method, headers: sendOptions?.headers });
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
		...(options.protocol ? { protocol: options.protocol } : {}),
		...(options.logLevel ? { logLevel: options.logLevel } : {}),
		...(options.capabilities ? { capabilities: options.capabilities } : {}),
	});
	await client.connect(transport);
	return { client, server, sent };
}

describe("McpClient on the stateless revision (2026-07-28)", () => {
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
		await client.close();
	});

	it("keeps the shortest tools/list TTL and the private scope across pages without changing listTools", async () => {
		const { client, server } = await connectStateless();
		const tools = ["first", "second"].map((name) => ({ name, inputSchema: { type: "object" } }));
		server.setHandler("tools/list", ({ params }) => {
			const cursor = (params as { cursor?: string } | undefined)?.cursor;
			return {
				tools: [tools[cursor ? 1 : 0]],
				...(cursor ? {} : { nextCursor: "second" }),
				ttlMs: cursor ? 60_000 : 0,
				cacheScope: "private",
				resultType: "complete",
			};
		});
		expect(await client.listToolsWithMetadata()).toMatchObject({ tools, ttlMs: 0, cacheScope: "private" });
		expect(await client.listTools()).toEqual(tools);
		await client.close();
	});

	it("publishes the post-rotation restart even when a header retry listed tools in between", async () => {
		const { clientTransport, server } = await createStatelessServer();
		const published: string[] = [];
		let authorization = "first";
		const client = new McpClient({
			name: "test-client",
			version: "1.0.0",
			getToolListAuthorization: () => authorization,
			onToolsListed: ({ tools }) => published.push(tools[0].name),
		});
		const secondPage = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let lists = 0;
		let calls = 0;
		server.setHandler("tools/list", async () => {
			const number = ++lists;
			if (number === 2) {
				secondPage.resolve();
				await resume.promise;
			}
			return {
				tools: [{ name: `lookup${number}`, inputSchema: { type: "object" } }],
				...(number === 1 ? { nextCursor: "more" } : {}),
			};
		});
		server.setHandler("tools/call", () => {
			if (++calls === 1) throw new McpError(-32020, "Header mismatch");
			return { content: [] };
		});
		try {
			await client.connect(clientTransport);
			const listing = client.listTools();
			await secondPage.promise;
			authorization = "second";
			await client.callTool("lookup");
			resume.resolve();
			expect((await listing).map(({ name }) => name)).toEqual(["lookup4"]);
			expect(published).toEqual(["lookup3", "lookup4"]);
		} finally {
			resume.resolve();
			await client.close();
		}
	});

	it("preserves a rejected cursor error without retrying when authorization has not changed", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/list", ({ params }) => {
			if ((params as { cursor?: string } | undefined)?.cursor) throw new McpError(-32602, "Invalid cursor");
			return { tools: [], nextCursor: "more" };
		});
		await expect(client.listTools()).rejects.toMatchObject({ code: -32602, message: "Invalid cursor" });
		expect(requestsOf(server).filter(({ method }) => method === "tools/list")).toHaveLength(2);
		await client.close();
	});

	it("speaks only the stateless revision when pinned", async () => {
		const { client, server } = await connectStateless({ protocol: "2026-07-28" });
		expect(client.protocolVersion).toBe("2026-07-28");
		expect(requestsOf(server).map((request) => request.method)).toEqual(["server/discover"]);
		await client.close();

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
		await client.close();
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

	it("does not ask with server/discover when initialize fails without an answer", async () => {
		const { clientTransport, server } = await createServer();
		server.setHandler("initialize", () => new Promise(() => {}));
		const client = new McpClient({ name: "test-client", version: "1.0.0", requestTimeoutMs: 5 });
		await expect(client.connect(clientTransport)).rejects.toBeInstanceOf(McpTimeoutError);
		expect(requestsOf(server).map((request) => request.method)).toEqual(["initialize"]);
	});

	it("rejects a discover result without this client's version", async () => {
		const { clientTransport, server } = await createStatelessServer();
		server.setHandler("server/discover", () => ({ supportedVersions: ["2027-01-01"], capabilities: {} }));
		const client = new McpClient({ name: "test-client", version: "1.0.0", protocol: "2026-07-28" });
		await expect(client.connect(clientTransport)).rejects.toThrow(
			"MCP server supports none of this client's protocol versions: 2027-01-01",
		);
	});

	it("answers input requests and sends the request again until it completes", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/call", (request) => {
			const params = request.params as Record<string, unknown>;
			if (params.requestState === undefined) {
				return {
					resultType: "input_required",
					inputRequests: { roots: { method: "roots/list" } },
					requestState: "state-1",
				};
			}
			return { resultType: "complete", content: [{ type: "text", text: JSON.stringify(params.inputResponses) }] };
		});
		const result = await client.callTool("needs-roots", { a: 1 });
		expect(result.content).toEqual([
			{
				type: "text",
				text: JSON.stringify({ roots: { roots: [{ uri: "file:///workspace", name: "workspace" }] } }),
			},
		]);
		const calls = requestsOf(server).filter((request) => request.method === "tools/call");
		expect(calls.map((request) => request.params)).toEqual([
			{ name: "needs-roots", arguments: { a: 1 }, _meta: STATELESS_META },
			{
				name: "needs-roots",
				arguments: { a: 1 },
				inputResponses: { roots: { roots: [{ uri: "file:///workspace", name: "workspace" }] } },
				requestState: "state-1",
				_meta: STATELESS_META,
			},
		]);
		// Every attempt is a new request.
		expect(new Set(calls.map((request) => request.id)).size).toBe(2);
		await client.close();
	});

	it("fails requests that ask for input the client does not provide, or that never complete", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/call", (request) =>
			(request.params as { name: string }).name === "form"
				? { resultType: "input_required", inputRequests: { form: { method: "elicitation/create", params: {} } } }
				: { resultType: "input_required", requestState: "again" },
		);
		await expect(client.callTool("form")).rejects.toThrow(
			"MCP server asked for input this client does not provide: elicitation/create",
		);
		await expect(client.callTool("loop")).rejects.toThrow("MCP tools/call still asks for input after 16 rounds");
		server.setHandler("tools/list", () => ({ resultType: "input_required", requestState: "x" }));
		await expect(client.listTools()).rejects.toThrow("MCP tools/list result asks for input, which it may not");
		server.setHandler("tools/list", () => ({ resultType: "task", tools: [] }));
		await expect(client.listTools()).rejects.toThrow("Unsupported MCP tools/list result type: task");
		server.setHandler("tools/list", () => ({ resultType: 1, tools: [] }));
		await expect(client.listTools()).rejects.toThrow("Unsupported MCP tools/list result type: 1");
		server.setHandler("tools/call", () => ({ resultType: "upload_required", uploads: [], requestState: "s" }));
		await expect(client.callTool("upload")).rejects.toThrow(
			"Unsupported MCP tools/call result type: upload_required",
		);
		await client.close();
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
		await client.close();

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
		await discovering.close();
	});

	it("answers extension results with onExtensionResult and sends the same request again", async () => {
		const { client, server, sent } = await connectStateless();
		server.setHandler("tools/list", () => ({
			tools: [
				{
					name: "save",
					inputSchema: { type: "object", properties: { folder: { type: "string", "x-mcp-header": "Folder" } } },
				},
			],
		}));
		await client.listTools();
		const upload = { resultType: "upload_required", uploads: [{ fileId: "f1" }], requestState: "uploaded" };
		server.setHandler("tools/call", (request) => {
			const params = request.params as Record<string, unknown>;
			if (params.requestState === undefined) return upload;
			// A later round of the same request may still ask for input.
			if (params.requestState === "uploaded") {
				return {
					resultType: "input_required",
					inputRequests: { roots: { method: "roots/list" } },
					requestState: "r",
				};
			}
			return { content: [{ type: "text", text: "saved" }] };
		});
		const args = { folder: "docs", file: { id: "f1", mimeType: "text/plain", size: 3 } };
		const seen: unknown[] = [];
		const result = await client.callTool("save", args, {
			onExtensionResult: async (extensionResult) => {
				seen.push(extensionResult);
				return { requestState: "uploaded" };
			},
		});
		expect(result.content).toEqual([{ type: "text", text: "saved" }]);
		expect(seen).toEqual([upload]);

		const calls = requestsOf(server).filter((request) => request.method === "tools/call");
		expect(calls.map((request) => request.params)).toEqual([
			{ name: "save", arguments: args, _meta: STATELESS_META },
			{ name: "save", arguments: args, requestState: "uploaded", _meta: STATELESS_META },
			{
				name: "save",
				arguments: args,
				inputResponses: { roots: { roots: [{ uri: "file:///workspace", name: "workspace" }] } },
				requestState: "r",
				_meta: STATELESS_META,
			},
		]);
		expect(new Set(calls.map((request) => request.id)).size).toBe(3);
		expect(sent.slice(-3).map((entry) => entry.headers)).toEqual([
			{ "Mcp-Param-Folder": "docs" },
			{ "Mcp-Param-Folder": "docs" },
			{ "Mcp-Param-Folder": "docs" },
		]);
		await client.close();
	});

	it("does not send the request again when the handler throws or the next attempt fails", async () => {
		const { client, server } = await connectStateless();
		server.setHandler("tools/call", (request) =>
			(request.params as Record<string, unknown>).requestState === undefined
				? { resultType: "upload_required", uploads: [], requestState: "s" }
				: new Promise(() => {}),
		);
		const toolCalls = () => requestsOf(server).filter((request) => request.method === "tools/call").length;
		await expect(
			client.callTool("save", {}, { onExtensionResult: () => Promise.reject(new Error("upload failed")) }),
		).rejects.toThrow("upload failed");
		expect(toolCalls()).toBe(1);

		// The outcome of an attempt that gets no answer is unknown: the tool may have run.
		await expect(
			client.callTool("save", {}, { timeoutMs: 20, onExtensionResult: async () => ({ requestState: "s" }) }),
		).rejects.toBeInstanceOf(McpTimeoutError);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(toolCalls()).toBe(3);
		await client.close();
	});

	it("mirrors x-mcp-header arguments into headers and leaves out tools with invalid annotations", async () => {
		const { client, server, sent } = await connectStateless();
		const errors: string[] = [];
		client.onError((error) => errors.push(error.message));
		const regionTool = {
			name: "deploy",
			inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
		};
		const invalidTool = {
			name: "broken",
			inputSchema: { type: "object", properties: { data: { type: "object", "x-mcp-header": "Data" } } },
		};
		server.setHandler("tools/list", () => ({ tools: [regionTool, invalidTool] }));
		expect((await client.listTools()).map((tool) => tool.name)).toEqual(["deploy"]);
		expect(errors).toEqual([
			'Excluded MCP tool "broken": x-mcp-header "Data" must be on a string, integer, or boolean property',
		]);

		server.setHandler("tools/call", () => ({ content: [] }));
		await client.callTool("deploy", { region: "us-west1" });
		expect(sent.at(-1)).toEqual({ method: "tools/call", headers: { "Mcp-Param-Region": "us-west1" } });
		await client.close();
	});

	it("keeps tools with invalid x-mcp-header annotations on transports without headers", async () => {
		const { client, server, sent } = await connectStateless({ sendsHeaders: false });
		const tool = {
			name: "broken",
			inputSchema: { type: "object", properties: { data: { type: "object", "x-mcp-header": "Data" } } },
		};
		server.setHandler("tools/list", () => ({ tools: [tool] }));
		expect((await client.listTools()).map((listed) => listed.name)).toEqual(["broken"]);
		server.setHandler("tools/call", () => ({ content: [] }));
		await client.callTool("broken", { data: {} });
		expect(sent.at(-1)).toEqual({ method: "tools/call", headers: undefined });
		await client.close();
	});

	it("pings with server/discover, as the stateless revision has no ping", async () => {
		const { client, server } = await connectStateless();
		await client.ping();
		expect(requestsOf(server).at(-1)?.method).toBe("server/discover");
		await client.close();
	});

	it("lists the tools again and retries once when the server reports mismatching headers", async () => {
		const { client, server, sent } = await connectStateless();
		server.setHandler("tools/list", () => ({
			tools: [
				{
					name: "deploy",
					inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
				},
			],
		}));
		let calls = 0;
		server.setHandler("tools/call", () => {
			if (++calls === 1) throw new McpError(-32020, "Header mismatch: Mcp-Param-Region");
			return { content: [{ type: "text", text: "ok" }] };
		});
		// Called before the tools were listed: no bindings yet.
		expect(await client.callTool("deploy", { region: "eu" })).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(sent.slice(-3)).toEqual([
			{ method: "tools/call", headers: undefined },
			{ method: "tools/list", headers: undefined },
			{ method: "tools/call", headers: { "Mcp-Param-Region": "eu" } },
		]);

		server.setHandler("tools/call", () => {
			throw new McpError(-32020, "Header mismatch");
		});
		await expect(client.callTool("deploy", { region: "eu" })).rejects.toThrow("Header mismatch");
		await client.close();
	});

	it("applies the tool call's timeout to the catalog refresh after a header mismatch", async () => {
		vi.useFakeTimers();
		const { client, server, sent } = await connectStateless();
		server.setHandler("tools/call", () => {
			throw new McpError(-32020, "Header mismatch");
		});
		server.setHandler("tools/list", () => new Promise(() => {}));
		try {
			const outcome = client.callTool("deploy", {}, { timeoutMs: 20 }).catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(19);
			expect(sent.slice(-2).map(({ method }) => method)).toEqual(["tools/call", "tools/list"]);
			await vi.advanceTimersByTimeAsync(1);
			// The timeout also cancels the catalog request on the wire.
			const list = requestsOf(server).at(-1);
			expect(server.messages.at(-1)).toMatchObject({
				method: "notifications/cancelled",
				params: { requestId: list?.id, reason: "Request timed out" },
			});
			expect(await outcome).toBeInstanceOf(McpTimeoutError);
		} finally {
			await client.close();
		}
	});
});

describe("McpClient subscriptions (2026-07-28)", () => {
	/** A stateless server whose `subscriptions/listen` acknowledges with `agreed` and stays open. */
	async function listening(agreed: Record<string, unknown> = { toolsListChanged: true }) {
		const connected = await connectStateless();
		const listens: JsonRpcRequest[] = [];
		connected.server.setHandler("subscriptions/listen", (request) => {
			listens.push(request);
			void connected.server.transport.send({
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
		const changed = vi.fn();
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
			expect(server.messages).toContainEqual(
				expect.objectContaining({
					method: "notifications/cancelled",
					params: expect.objectContaining({ requestId: listens[0]?.id }),
				}),
			),
		);
		await client.close();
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
					(message.params as { requestId?: unknown } | undefined)?.requestId === listens[1]?.id,
			),
		).toBe(false);
		await client.close();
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
		await client.close();
	});

	it("is only for servers on the stateless revision", async () => {
		const { client } = await connect();
		await expect(client.listen({ toolsListChanged: true })).rejects.toThrow(
			"subscriptions/listen needs a server on the stateless revision",
		);
		await client.close();
	});
});
