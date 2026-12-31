import { describe, expect, it, vi } from "vitest";
import {
	LATEST_PROTOCOL_VERSION,
	type McpAuthRequiredError,
	McpClient,
	McpConnectionClosedError,
	type McpFetch,
	McpSessionExpiredError,
	StreamableHttpTransport,
} from "../src/index.ts";
import { readBody } from "./helpers.ts";
import { parseRequest, protocolHandler, startServer } from "./http-fixture.ts";

describe("StreamableHttpTransport", () => {
	it("handles JSON and SSE responses with session and protocol headers", async () => {
		const { url, requests } = await startServer(protocolHandler);
		const transport = new StreamableHttpTransport({ url });
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(transport);
		expect(transport.sessionId).toBe("session-1");
		expect(await client.listTools()).toEqual([{ name: "echo", inputSchema: { type: "object" } }]);
		expect(await client.callTool("echo", { text: "hello" })).toEqual({
			content: [{ type: "text", text: "hello" }],
		});
		await client.close();

		const listRequest = requests.find((entry) => entry.message?.method === "tools/list");
		expect(listRequest?.headers["mcp-session-id"]).toBe("session-1");
		expect(listRequest?.headers["mcp-protocol-version"]).toBe(LATEST_PROTOCOL_VERSION);
		expect(requests.some((entry) => entry.method === "GET")).toBe(true);
		expect(requests.some((entry) => entry.method === "DELETE")).toBe(true);
	});

	it("classifies authentication failures", async () => {
		const { url } = await startServer(async (request, response) => {
			await readBody(request);
			response.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="https://example.com/meta"' });
			response.end("login required");
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await expect(client.connect(new StreamableHttpTransport({ url }))).rejects.toMatchObject({
			name: "McpAuthRequiredError",
			status: 401,
			body: "login required",
			wwwAuthenticate: 'Bearer resource_metadata="https://example.com/meta"',
		} satisfies Partial<McpAuthRequiredError>);
	});

	it("rejects a request the server accepts without a response", async () => {
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method !== "POST") return protocolHandler(request, response, requests);
			const message = await parseRequest(request);
			if (message.method !== "tools/call") return protocolHandler(request, response, requests, message);
			response.statusCode = 202;
			response.end();
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));
		await expect(client.callTool("echo")).rejects.toThrow("without a response");
		await client.close();
	});

	// #11335
	it("applies maxMessageBytes to JSON responses", async () => {
		const send = async (descriptionBytes: number) => {
			const body = JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				result: { tools: [{ name: "echo", description: "x".repeat(descriptionBytes), inputSchema: {} }] },
			});
			const transport = new StreamableHttpTransport({
				url: "http://127.0.0.1/mcp",
				maxMessageBytes: 512,
				openGetStream: false,
				fetch: async () => new Response(body, { headers: { "content-type": "application/json" } }),
			});
			const messages: unknown[] = [];
			transport.onMessage((message) => messages.push(message));
			await transport.start();
			try {
				await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
				return messages;
			} finally {
				await transport.close();
			}
		};

		expect(await send(32)).toHaveLength(1);
		await expect(send(2048)).rejects.toThrow("MCP JSON response exceeds 512 bytes");
	});

	it("decodes JSON responses split inside a BOM and a multi-byte character", async () => {
		const bytes = new TextEncoder().encode(
			`\uFEFF${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "é€" } })}`,
		);
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
				controller.close();
			},
		});
		const transport = new StreamableHttpTransport({
			url: "http://127.0.0.1/mcp",
			openGetStream: false,
			fetch: async () => new Response(body, { headers: { "content-type": "application/json" } }),
		});
		const messages: unknown[] = [];
		transport.onMessage((message) => messages.push(message));
		await transport.start();
		await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		await transport.close();
		expect(messages).toEqual([{ jsonrpc: "2.0", id: 1, result: { text: "é€" } }]);
	});

	it("includes the response body in HTTP errors", async () => {
		const { url } = await startServer(async (request, response) => {
			await readBody(request);
			response.statusCode = 400;
			response.end("Invalid Accept header");
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await expect(client.connect(new StreamableHttpTransport({ url }))).rejects.toThrow(
			"MCP HTTP request failed with status 400: Invalid Accept header",
		);
	});

	it("retains the 8192-byte error prefix without splitting UTF-8 and cancels a held-open body", async () => {
		const text = `\uFEFF${"é😀".repeat(3000)}`;
		const bytes = new TextEncoder().encode(text);
		let offset = 0;
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (offset < bytes.length) {
						const end = Math.min(offset + 127, bytes.length);
						controller.enqueue(bytes.subarray(offset, end));
						offset = end;
					}
					// Never closes: error handling must stop after its prefix.
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const transport = new StreamableHttpTransport({
			url: "https://example.test/mcp",
			fetch: async () => new Response(stream, { status: 503 }),
		});
		try {
			await transport.start();
			await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toMatchObject({
				name: "McpHttpError",
				status: 503,
				body: `${"é😀".repeat(1364)}é`,
			});
			expect(offset).toBeLessThan(bytes.length);
			expect(cancelled).toBe(true);
			expect(stream.locked).toBe(false);
		} finally {
			await transport.close();
		}
	});

	it("hands 401 and insufficient-scope 403 responses to the auth provider with the rejected token", async () => {
		const seen: { status: number; token?: string }[] = [];
		let token = "old";
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method !== "POST") return protocolHandler(request, response, requests);
			const message = await parseRequest(request);
			if (request.headers.authorization === "Bearer old") {
				response.writeHead(401, { "www-authenticate": "Bearer" }).end();
				return;
			}
			if (message.method === "tools/call" && request.headers.authorization === "Bearer new") {
				response.writeHead(403, { "www-authenticate": 'Bearer error="insufficient_scope", scope="admin"' }).end();
				return;
			}
			return protocolHandler(request, response, requests, message);
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(
			new StreamableHttpTransport({
				url,
				openGetStream: false,
				authProvider: {
					token: async () => token,
					onUnauthorized: async ({ response, token: rejected }) => {
						seen.push({ status: response.status, token: rejected });
						if (response.status === 401) token = "new";
						else token = "admin";
					},
				},
			}),
		);
		expect(await client.callTool("echo")).toEqual({ content: [{ type: "text", text: "hello" }] });
		expect(seen).toEqual([
			{ status: 401, token: "old" },
			{ status: 403, token: "new" },
		]);
		await client.close();
	});

	// #10598: a request cancelled or timed out while waiting for a shared refresh must not be retried.
	it("does not retry requests that were cancelled while authorization was recovering", async () => {
		let token = "old";
		const executed: unknown[] = [];
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method !== "POST") return protocolHandler(request, response, requests);
			const message = await parseRequest(request);
			if (message.method === "tools/call" && request.headers.authorization === "Bearer old") {
				response.writeHead(401, { "www-authenticate": "Bearer" }).end();
				return;
			}
			if (message.method === "tools/call") executed.push((message.params as { name: string }).name);
			return protocolHandler(request, response, requests, message);
		});
		let releaseRefresh = () => {};
		const refreshGate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});
		let refresh: Promise<void> | undefined;
		let refreshes = 0;
		let waiting = 0;
		let allWaiting = () => {};
		const waitingGate = new Promise<void>((resolve) => {
			allWaiting = resolve;
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(
			new StreamableHttpTransport({
				url,
				openGetStream: false,
				authProvider: {
					token: async () => token,
					onUnauthorized: async () => {
						if (!refresh) {
							refreshes++;
							refresh = refreshGate.then(() => {
								token = "new";
							});
						}
						if (++waiting === 3) allWaiting();
						await refresh;
					},
				},
			}),
		);
		const controller = new AbortController();
		const aborted = client.callTool("aborted", {}, { signal: controller.signal });
		const timedOut = client.callTool("timed-out", {}, { timeoutMs: 200 });
		const kept = client.callTool("kept");
		await waitingGate;
		controller.abort();
		await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
		await expect(timedOut).rejects.toMatchObject({ name: "McpTimeoutError" });
		releaseRefresh();
		expect(await kept).toEqual({ content: [{ type: "text", text: "hello" }] });
		expect(executed).toEqual(["kept"]);
		expect(refreshes).toBe(1);
		await client.close();
	});

	// #10565: the auth provider may refresh over the network, which closing must not wait for.
	it("closes the session with the last request's token, without asking the auth provider", async () => {
		const { url, requests } = await startServer(protocolHandler);
		let calls = 0;
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(
			new StreamableHttpTransport({
				url,
				openGetStream: false,
				authProvider: { token: async () => `token-${++calls}` },
			}),
		);
		const before = calls;
		await client.close();
		expect(calls).toBe(before);
		const deletes = requests.filter((entry) => entry.method === "DELETE");
		expect(deletes.map((entry) => entry.headers.authorization)).toEqual([`Bearer token-${before}`]);
		expect(deletes[0]?.headers["mcp-session-id"]).toBe("session-1");
	});

	it("settles every close, including one from a close listener, after the session DELETE finishes", async () => {
		const callReceived = Promise.withResolvers<void>();
		const deleteReceived = Promise.withResolvers<void>();
		let finishDelete = () => {};
		const { url, requests } = await startServer(async (request, response, requests) => {
			// The server holds the DELETE until the test finishes it.
			if (request.method === "DELETE") {
				requests.push({ method: "DELETE", headers: request.headers });
				finishDelete = () => response.end();
				deleteReceived.resolve();
				return;
			}
			if (request.method !== "POST") return protocolHandler(request, response, requests);
			const message = await parseRequest(request);
			// The tool call is never answered.
			if (message.method === "tools/call") callReceived.resolve();
			else await protocolHandler(request, response, requests, message);
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));
		const settled: string[] = [];
		const closing: Promise<void>[] = [];
		const close = (caller: string) => {
			closing.push(client.close().then(() => void settled.push(caller)));
		};
		let closeEvents = 0;
		client.onClose(() => {
			closeEvents++;
			close("close listener");
		});
		const call = client.callTool("echo");
		await callReceived.promise;
		close("first");
		// Pending requests fail at once, without waiting for the transport to close.
		await expect(call).rejects.toBeInstanceOf(McpConnectionClosedError);
		await deleteReceived.promise;
		close("second");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(settled).toEqual([]);
		expect(client.connectionState).toBe("closed");

		finishDelete();
		await Promise.all(closing);
		expect(settled.sort()).toEqual(["close listener", "first", "second"]);
		expect(closeEvents).toBe(1);
		expect(requests.filter((entry) => entry.method === "DELETE")).toHaveLength(1);
	});

	// #10188: Cloudflare Workers reject the platform fetch when called with a receiver other than globalThis.
	it("calls fetch without a receiver", async () => {
		const realFetch = globalThis.fetch;
		const strictFetch = function (this: unknown, input: string | URL, init?: RequestInit) {
			if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
			return realFetch(input, init);
		} satisfies McpFetch;
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method === "POST" && request.headers.authorization === undefined) {
				await readBody(request);
				response.writeHead(401, { "www-authenticate": "Bearer" }).end();
				return;
			}
			return protocolHandler(request, response, requests);
		});
		const connect = async (fetch: McpFetch | undefined) => {
			let token: string | undefined;
			const client = new McpClient({ name: "http-test", version: "1.0.0" });
			await client.connect(
				new StreamableHttpTransport({
					url,
					fetch,
					openGetStream: false,
					authProvider: {
						token: async () => token,
						onUnauthorized: async (context) => {
							await (await context.fetch(url)).body?.cancel();
							token = "token";
						},
					},
				}),
			);
			expect(await client.listTools()).toEqual([{ name: "echo", inputSchema: { type: "object" } }]);
			await client.close();
		};

		await connect(strictFetch);
		vi.stubGlobal("fetch", strictFetch);
		try {
			await connect(undefined);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("classifies an expired established session", async () => {
		let posts = 0;
		const { url } = await startServer(async (request, response, requests) => {
			if (request.method === "POST" && posts++ >= 2) {
				await readBody(request);
				response.statusCode = 404;
				response.end("gone");
				return;
			}
			await protocolHandler(request, response, requests);
		});
		const client = new McpClient({ name: "http-test", version: "1.0.0" });
		await client.connect(new StreamableHttpTransport({ url, openGetStream: false }));
		await expect(client.listTools()).rejects.toBeInstanceOf(McpSessionExpiredError);
		await client.close();
	});
});
