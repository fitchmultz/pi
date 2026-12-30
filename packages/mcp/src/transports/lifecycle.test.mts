import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProvider, McpFetch } from "../auth-provider.ts";
import { McpClient } from "../client.ts";
import { type JsonRpcMessage, McpAbortError, McpConnectionClosedError, toError } from "../protocol/jsonrpc.ts";
import { STATELESS_PROTOCOL_VERSION } from "../protocol/types.ts";
import { createInMemoryTransportPair } from "./in-memory.ts";
import { JsonRpcLineReader } from "./lines.ts";
import { StdioTransport } from "./stdio.ts";
import { McpHttpError, StreamableHttpTransport, type StreamableHttpTransportOptions } from "./streamable-http.ts";

const url = "https://mcp.example/mcp";
const request = { jsonrpc: "2.0", id: 1, method: "ping" } as const;
const result = { jsonrpc: "2.0", id: 1, result: {} } as const;
const transports: StreamableHttpTransport[] = [];
afterEach(async () => {
	await Promise.all(transports.splice(0).map((transport) => transport.close()));
});

async function startHttp(options: Omit<StreamableHttpTransportOptions, "url">): Promise<StreamableHttpTransport> {
	const transport = new StreamableHttpTransport({ url, ...options });
	transports.push(transport);
	await transport.start();
	return transport;
}

function sse(body: string): Response {
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function heldBody(status: number) {
	const reading = Promise.withResolvers<undefined>();
	const cancel = vi.fn<(reason: unknown) => void>();
	const stream = new ReadableStream<Uint8Array>(
		{ pull: () => reading.resolve(undefined), cancel },
		{ highWaterMark: 0 },
	);
	const response = new Response(stream, { status, headers: { "content-type": "application/json" } });
	return { reading: reading.promise, cancel, response, stream };
}

describe("Streamable HTTP lifecycle", () => {
	it("renews the response resume budget after a successful message on the final retry", async () => {
		const ids: (string | null)[] = [];
		const transport = await startHttp({
			reconnect: { maxRetries: 1, initialDelayMs: 1 },
			fetch: async (_url, init) => {
				if (init?.method === "POST") {
					return sse("id:first\n\n");
				}
				ids.push(new Headers(init?.headers).get("last-event-id"));
				return ids.length === 1
					? sse('id:second\ndata:{"jsonrpc":"2.0","method":"notifications/progress"}\n\n')
					: sse(`data:${JSON.stringify(result)}\n\n`);
			},
		});
		const reply = Promise.withResolvers<JsonRpcMessage>();
		transport.onMessage((message) => {
			if ("id" in message) {
				reply.resolve(message);
			}
		});
		await transport.send(request);
		await expect(reply.promise).resolves.toEqual(result);
		expect(ids).toEqual(["first", "second"]);
	});

	it("does not resume an active response stream when retries are disabled", async () => {
		const fetch = vi.fn<McpFetch>(async () =>
			sse('id:first\ndata:{"jsonrpc":"2.0","method":"notifications/progress"}\n\n'),
		);
		const transport = await startHttp({ reconnect: { maxRetries: 0 }, fetch });
		const reply = Promise.withResolvers<JsonRpcMessage>();
		transport.onMessage((message) => {
			if ("id" in message) {
				reply.resolve(message);
			}
		});
		await transport.send(request);
		await expect(reply.promise).resolves.toMatchObject({
			error: { message: "MCP response stream failed: stream ended without a response" },
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("omits Last-Event-ID when a GET stream clears it with an empty id field", async () => {
		const ids: (string | null)[] = [];
		const reopened = Promise.withResolvers<undefined>();
		const transport = await startHttp({
			reconnect: { maxRetries: 2, initialDelayMs: 1 },
			fetch: async (_url, init) => {
				if (init?.method === "POST") {
					return new Response(null, { status: 202 });
				}
				ids.push(new Headers(init?.headers).get("last-event-id"));
				if (ids.length === 1) {
					return sse("id:stale\n\nid:\n\n");
				}
				reopened.resolve(undefined);
				return new Response(null, { status: 405 });
			},
		});
		await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		await reopened.promise;
		expect(ids).toEqual([null, null]);
	});

	it("does not resume a POST response stream after an empty id clears its cursor", async () => {
		const fetch = vi.fn<McpFetch>(async (_url, init) =>
			init?.method === "POST" ? sse("id:stale\n\nid:\n\n") : sse(`data:${JSON.stringify(result)}\n\n`),
		);
		const transport = await startHttp({ reconnect: { initialDelayMs: 1 }, fetch });
		const reply = Promise.withResolvers<JsonRpcMessage>();
		transport.onMessage(reply.resolve);
		await transport.send(request);
		await expect(reply.promise).resolves.toMatchObject({
			error: { message: "MCP response stream failed: stream ended without a response" },
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("passes cancellation to a legacy POST fetch before response headers", async () => {
		const sent = Promise.withResolvers<AbortSignal>();
		const transport = await startHttp({
			fetch: async (_url, init) => {
				const signal = init?.signal;
				if (!signal) {
					throw new Error("Missing fetch signal");
				}
				sent.resolve(signal);
				return new Promise<Response>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(toError(signal.reason)), { once: true });
				});
			},
		});
		const controller = new AbortController();
		const reason = new Error("stop POST");
		const sending = transport.send(request, { signal: controller.signal });
		try {
			const signal = await sent.promise;
			controller.abort(reason);
			expect(signal.aborted).toBe(true);
			await expect(sending).rejects.toBe(reason);
		} finally {
			await transport.close();
			await sending.catch(() => {});
		}
	});

	it.each([
		{ status: 200, stateless: false },
		{ status: 500, stateless: false },
		{ status: 400, stateless: true },
	])(
		"cancels a held $status response body and preserves the abort reason (stateless=$stateless)",
		{ timeout: 1000 },
		async ({ status, stateless }) => {
			const { response, stream, reading, cancel } = heldBody(status);
			const controller = new AbortController();
			const transport = await startHttp({ fetch: async () => response });
			if (stateless) {
				transport.setProtocolVersion(STATELESS_PROTOCOL_VERSION);
			}
			const reason = new Error("stop body");
			const sending = transport.send(request, { signal: controller.signal }).catch((error: unknown) => error);
			await reading;
			controller.abort(reason);
			await expect(sending).resolves.toBe(reason);
			expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
			expect(stream.locked).toBe(false);
		},
	);

	it("cancels a held resume GET error body when its request is aborted", { timeout: 1000 }, async () => {
		const { response, stream, reading, cancel } = heldBody(502);
		const transport = await startHttp({
			reconnect: { initialDelayMs: 1 },
			fetch: async (_url, init) => (init?.method === "POST" ? sse("id:resume\n\n") : response),
		});
		const controller = new AbortController();
		const reason = new Error("stop resume");
		await transport.send(request, { signal: controller.signal });
		await reading;
		controller.abort(reason);
		await vi.waitFor(() => expect(stream.locked).toBe(false));
		expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
	});

	it.each([false, true])("only recovers 403 for actual OAuth parameters (challenged=%s)", async (challenged) => {
		const onUnauthorized = vi.fn<NonNullable<AuthProvider["onUnauthorized"]>>(async () => {});
		const authenticate = challenged
			? 'Basic realm="first", DPoP error=insufficient_scope'
			: 'Bearer realm="quoted text error=insufficient_scope x", Basic error=insufficient_scope';
		const fetch = vi.fn<McpFetch>(
			async () => new Response(null, { status: 403, headers: { "www-authenticate": authenticate } }),
		);
		const transport = await startHttp({ fetch, authProvider: { token: async () => undefined, onUnauthorized } });
		await expect(transport.send(request)).rejects.toBeInstanceOf(McpHttpError);
		expect(onUnauthorized).toHaveBeenCalledTimes(challenged ? 1 : 0);
		expect(fetch).toHaveBeenCalledTimes(challenged ? 2 : 1);
	});
});

describe("MCP subprocess and client lifecycle", () => {
	it("streams split UTF-8 stderr, keeps the BOM, and flushes a partial final character", () => {
		const text: string[] = [];
		const reader = new JsonRpcLineReader({
			onMessage: vi.fn<(message: JsonRpcMessage) => void>(),
			onError: vi.fn<(error: unknown) => void>(),
			onStderr: (chunk) => text.push(chunk),
		});
		const bytes = Buffer.from("\ufeffé🙂");
		reader.readStderr(bytes.subarray(0, 2));
		expect(text).toEqual([]);
		reader.readStderr(bytes.subarray(2, 4));
		reader.readStderr(bytes.subarray(4, 8));
		reader.readStderr(bytes.subarray(8));
		reader.readStderr(Buffer.from([0xe2, 0x82]));
		expect(text.join("")).toBe("\ufeffé🙂");
		reader.end();
		expect(text.join("")).toBe("\ufeffé🙂�");
		expect(reader.stderr).toBe(text.join(""));
	});

	it("rejects a stdio start closed while waiting for spawn", async () => {
		const transport = new StdioTransport({ command: process.execPath, args: ["-e", "process.stdin.resume()"] });
		const started = transport.start();
		const closed = transport.close();
		try {
			await expect(started).rejects.toBeInstanceOf(McpConnectionClosedError);
		} finally {
			await closed;
		}
	});

	it("reports caller abort before subscription acknowledgement as McpAbortError", async () => {
		const pair = createInMemoryTransportPair();
		const client = new McpClient({ name: "test", version: "1", protocol: STATELESS_PROTOCOL_VERSION });
		const listening = Promise.withResolvers<undefined>();
		pair.server.onMessage((message) => {
			if (!("id" in message && "method" in message)) {
				return;
			}
			if (message.method === "server/discover") {
				void pair.server
					.send({
						jsonrpc: "2.0",
						id: message.id,
						result: { supportedVersions: [STATELESS_PROTOCOL_VERSION], capabilities: {} },
					})
					.catch(listening.reject);
			} else if (message.method === "subscriptions/listen") {
				listening.resolve(undefined);
			}
		});
		await pair.server.start();
		try {
			await client.connect(pair.client);
			const controller = new AbortController();
			const subscription = client.listen({}, { signal: controller.signal }).catch((error: unknown) => error);
			await listening.promise;
			controller.abort();
			await expect(subscription).resolves.toBeInstanceOf(McpAbortError);
		} finally {
			await client.close();
		}
	});
});
