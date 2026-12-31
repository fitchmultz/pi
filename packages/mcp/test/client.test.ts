import { afterEach, describe, expect, it, vi } from "vitest";
import {
	LATEST_PROTOCOL_VERSION,
	McpAbortError,
	McpClient,
	McpConnectionClosedError,
	McpError,
	McpTimeoutError,
	type McpTransport,
} from "../src/index.ts";
import { connect, createServer, type TestServer } from "./client-fixture.ts";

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
			const params = request.params as { name: string };
			if (params.name === "fail") throw new McpError(1234, "tool failed", { retryable: false });
			return {
				content: [{ type: "text", text: "ok" }],
				structuredContent: { count: 12 },
			};
		});
		expect(await client.callTool("count", { limit: 3 })).toEqual({
			content: [{ type: "text", text: "ok" }],
			structuredContent: { count: 12 },
		});
		expect(server.messages.at(-1)).toMatchObject({
			method: "tools/call",
			params: { name: "count", arguments: { limit: 3 } },
		});
		await expect(client.callTool("fail")).rejects.toMatchObject({
			name: "McpError",
			code: 1234,
			message: "tool failed",
			data: { retryable: false },
		});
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
	it.each([
		{ structuredContent: [{ id: 1 }, { id: 2 }] },
		{ structuredContent: null },
		{ structuredContent: "text" },
		{ structuredContent: 3 },
		{ structuredContent: false },
	])("accepts structured content $structuredContent", async ({ structuredContent }) => {
		const { client, server } = await connect();
		server.setHandler("tools/call", () => ({ content: [], structuredContent }));
		expect(await client.callTool("structured")).toEqual({ content: [], structuredContent });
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
