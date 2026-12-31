import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	isJsonRpcRequest,
	type JsonRpcMessage,
	LATEST_PROTOCOL_VERSION,
	McpClient,
	type McpFetch,
	McpTimeoutError,
	StreamableHttpTransport,
} from "../src/index.ts";
import { isObject } from "../src/protocol/jsonrpc.ts";
import { parseRequest, protocolHandler, startServer } from "./http-fixture.ts";

afterEach(() => {
	vi.useRealTimers();
});

describe("StreamableHttpTransport legacy SSE", () => {
	it("fails only the request whose SSE stream breaks", async () => {
		let releaseSlow = () => {};
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method !== "POST") {
				return protocolHandler(request, response, requests);
			}
			const message = await parseRequest(request);
			const name = isObject(message.params) ? message.params.name : undefined;
			if (name === "broken") {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end("data: not json\n\n");
				return;
			}
			if (name === "slow") {
				await slowGate;
			}
			await protocolHandler(request, response, requests, message);
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		const errors: Error[] = [];
		client.onError((error) => errors.push(error));
		await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));

		const slow = client.callTool("slow");
		await expect(client.callTool("broken")).rejects.toThrow("MCP response stream failed");
		releaseSlow();
		expect(await slow).toEqual({ content: [{ type: "text", text: "hello" }] });
		expect(errors).toHaveLength(1);
		await client.close();
	});

	it("opens the GET stream after initialization and sends Last-Event-ID only when resuming", async () => {
		const order: string[] = [];
		const { url, requests } = await startServer(async (request, response, received) => {
			if (request.method === "POST") {
				const message = await parseRequest(request);
				order.push(String(message.method));
				return protocolHandler(request, response, received, message);
			}
			order.push(request.method ?? "");
			return protocolHandler(request, response, received);
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(new StreamableHttpTransport({ url }));
		await client.callTool("echo");
		await client.listTools();
		await client.close();
		expect(order.indexOf("GET")).toBeGreaterThan(order.indexOf("notifications/initialized"));
		expect(requests.every((entry) => entry.headers["last-event-id"] === undefined)).toBe(true);
	});

	it("resumes a response stream the server closed before answering", async () => {
		const resumeHeaders: (string | string[] | undefined)[] = [];
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method === "GET" && request.headers["last-event-id"] !== undefined) {
				resumeHeaders.push(request.headers["last-event-id"]);
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					`id: 2\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "resumed" }] } })}\n\n`,
				);
				return;
			}
			if (request.method !== "POST") {
				return protocolHandler(request, response, requests);
			}
			const message = await parseRequest(request);
			if (message.method !== "tools/call") {
				return protocolHandler(request, response, requests, message);
			}
			// Priming event (ID, no data) and a retry hint, then the server drops the stream.
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end("id: 1\nretry: 5\ndata:\n\n");
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		const errors: Error[] = [];
		client.onError((error) => errors.push(error));
		await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));
		expect(await client.callTool("echo")).toEqual({ content: [{ type: "text", text: "resumed" }] });
		expect(resumeHeaders).toEqual(["1"]);
		expect(errors).toEqual([]);
		await client.close();
	});

	it("cancels the initial legacy SSE body when the client request times out", async () => {
		vi.useFakeTimers();
		const cancel = vi.fn<() => void>();
		const body = new ReadableStream<Uint8Array>({ cancel });
		const fetch = vi.fn<McpFetch>(async (_input, init) => {
			if (init?.method !== "POST") {
				return new Response(null, { status: 405 });
			}
			if (typeof init.body !== "string") {
				throw new Error("Expected a JSON request body");
			}
			const message: unknown = JSON.parse(init.body);
			if (!isJsonRpcRequest(message)) {
				return new Response(null, { status: 202 });
			}
			if (message.method !== "initialize") {
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			}
			return Response.json({
				jsonrpc: "2.0",
				id: message.id,
				result: {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities: {},
					serverInfo: { name: "test-server", version: "1.0.0" },
				},
			});
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		try {
			await client.connect(
				new StreamableHttpTransport({ url: "https://example.test/mcp", fetch, openGetStream: false }),
			);
			const timedOut = client.ping({ timeoutMs: 10 }).catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(9);
			expect(body.locked).toBe(true);
			await vi.advanceTimersByTimeAsync(1);
			expect(await timedOut).toBeInstanceOf(McpTimeoutError);
			expect(body.locked).toBe(false);
			expect(cancel).toHaveBeenCalledOnce();
			expect(fetch.mock.calls.some(([, init]) => init?.method === "GET")).toBe(false);
		} finally {
			await client.close();
		}
	});

	it("cancels a held-open legacy resume GET body on request abort", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const cancel = vi.fn<() => void>();
		const body = new ReadableStream<Uint8Array>({
			start(stream) {
				stream.enqueue(new TextEncoder().encode("id: first\n\n"));
			},
			cancel,
		});
		const fetch = vi.fn<McpFetch>(
			async (_input, init) =>
				new Response(init?.method === "GET" ? body : "id: prime\n\n", {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		const transport = new StreamableHttpTransport({
			url: "https://example.test/mcp",
			fetch,
			reconnect: { initialDelayMs: 10 },
		});
		const messages = vi.fn<(message: JsonRpcMessage) => void>();
		transport.onMessage(messages);
		try {
			await transport.start();
			await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" }, { signal: controller.signal });
			await vi.advanceTimersByTimeAsync(10);
			expect(body.locked).toBe(true);
			controller.abort();
			expect(cancel).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(100);
			expect(body.locked).toBe(false);
			expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET"]);
			expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
			expect(messages).not.toHaveBeenCalled();
		} finally {
			await transport.close();
		}
	});

	it("clears the legacy SSE reconnect delay when the request is aborted", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const fetch = vi.fn<McpFetch>(
			async () => new Response("id: prime\n\n", { headers: { "content-type": "text/event-stream" } }),
		);
		const transport = new StreamableHttpTransport({ url: "https://example.test/mcp", fetch });
		try {
			await transport.start();
			await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" }, { signal: controller.signal });
			await vi.advanceTimersByTimeAsync(0);
			expect(vi.getTimerCount()).toBe(1);
			controller.abort();
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(fetch).toHaveBeenCalledOnce();
		} finally {
			await transport.close();
		}
	});

	it.each([
		{
			reason: "the first resume GET returns 405",
			resume: () => new Response(null, { status: 405 }),
			maxRetries: 3,
			methods: ["POST", "GET"],
		},
		{
			reason: "the budget expires despite events that deliver no JSON-RPC message",
			resume: () =>
				new Response("id: prime\ndata:\n\nevent: other\ndata: ignored\n\ndata: not json\n\ndata: {}\n\n", {
					headers: { "content-type": "text/event-stream" },
				}),
			maxRetries: 2,
			methods: ["POST", "GET", "GET"],
		},
	])("stops legacy SSE replay when $reason", async ({ resume, maxRetries, methods }) => {
		vi.useFakeTimers();
		const fetch = vi.fn<McpFetch>(async (_input, init) =>
			init?.method === "GET"
				? resume()
				: new Response("id: prime\n\n", { headers: { "content-type": "text/event-stream" } }),
		);
		const transport = new StreamableHttpTransport({
			url: "https://example.test/mcp",
			fetch,
			reconnect: { initialDelayMs: 10, maxRetries },
		});
		const messages = vi.fn<(message: JsonRpcMessage) => void>();
		transport.onMessage(messages);
		try {
			await transport.start();
			await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
			await vi.advanceTimersByTimeAsync(100);
			expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(methods);
			expect(messages).toHaveBeenCalledExactlyOnceWith({
				jsonrpc: "2.0",
				id: 1,
				error: { code: -32603, message: "MCP response stream failed: stream ended without a response" },
			});
		} finally {
			await transport.close();
		}
	});

	it("matches a streamed response that echoes the request id as a string", async () => {
		const { url, requests } = await startServer(async (request, response, received) => {
			if (request.method !== "POST") {
				return protocolHandler(request, response, received);
			}
			const message = await parseRequest(request);
			if (message.method !== "tools/call") {
				return protocolHandler(request, response, received, message);
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				`id: e1\nretry: 5\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: String(message.id), result: { content: [{ type: "text", text: "hello" }] } })}\n\n`,
			);
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		const errors: Error[] = [];
		client.onError((error) => errors.push(error));
		await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));
		expect(await client.callTool("echo", {}, { timeoutMs: 2_000 })).toEqual({
			content: [{ type: "text", text: "hello" }],
		});
		await delay(50);
		expect(errors).toEqual([]);
		expect(requests.some((entry) => entry.method === "GET")).toBe(false);
		await client.close();
	});

	it("fails a request whose response stream ends without an answer", async () => {
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method !== "POST") {
				return protocolHandler(request, response, requests);
			}
			const message = await parseRequest(request);
			if (message.method !== "tools/call") {
				return protocolHandler(request, response, requests, message);
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(": nothing here\n\n");
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));
		await expect(client.callTool("echo", {}, { timeoutMs: 5_000 })).rejects.toThrow(
			"MCP response stream failed: stream ended without a response",
		);
		await client.close();
	});

	it("reconnects the GET stream after it drops", async () => {
		let gets = 0;
		const lastEventIds: (string | string[] | undefined)[] = [];
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method !== "GET") {
				return protocolHandler(request, response, requests);
			}
			gets++;
			lastEventIds.push(request.headers["last-event-id"]);
			response.writeHead(200, { "content-type": "text/event-stream" });
			const notification = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
			if (gets === 1) {
				response.end(`id: g1\ndata: ${JSON.stringify(notification)}\n\n`);
				return;
			}
			response.write(`id: g2\ndata: ${JSON.stringify(notification)}\n\n`);
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		let changes = 0;
		const secondChange = new Promise<void>((resolve) => {
			client.onNotification("notifications/tools/list_changed", () => {
				if (++changes === 2) {
					resolve();
				}
			});
		});
		await client.connect(new StreamableHttpTransport({ url, reconnect: { initialDelayMs: 1 } }));
		await secondChange;
		expect(lastEventIds).toEqual([undefined, "g1"]);
		await client.close();
	});
});
