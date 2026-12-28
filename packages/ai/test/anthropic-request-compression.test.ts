import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AnthropicOptions, stream } from "../src/api/anthropic-messages.ts";
import type { Model } from "../src/types.ts";
import { createAnthropicRequestCompressionFetch } from "../src/utils/request-compression.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Test Claude",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 100,
};
const content = "A code-heavy conversation with Unicode: 日本語.\n".repeat(1000);
const context = normalizeContext({ messages: [{ role: "user", content, timestamp: 1 }] });
const endpoint = "https://api.anthropic.com/v1/messages?beta=true";
const sse = [
	{
		type: "message_start",
		message: { id: "msg_test", model: model.id, usage: { input_tokens: 10, output_tokens: 0 } },
	},
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
]
	.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
	.join("");
const response = () => new Response(sse, { headers: { "content-type": "text/event-stream" } });
const directories: string[] = [];
function directory() {
	const dir = mkdtempSync(join(tmpdir(), "pi-compression-"));
	directories.push(dir);
	return dir;
}
function requestUrl(input: string | URL | Request): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.href;
	}
	return input.url;
}

function request(body: RequestInit["body"] = JSON.stringify({ text: content })): RequestInit {
	return { method: "POST", headers: { "content-type": "application/json" }, body };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	for (const dir of directories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("direct Anthropic request gzip", () => {
	it.each([
		{ auth: { apiKey: "test-api-key" } satisfies AnthropicOptions, header: "x-api-key", expected: "test-api-key" },
		{
			auth: { apiKey: "sk-ant-oat-test-oauth" } satisfies AnthropicOptions,
			header: "authorization",
			expected: "Bearer sk-ant-oat-test-oauth",
		},
		{
			auth: { headers: { Authorization: "Bearer test-header-token" } } satisfies AnthropicOptions,
			header: "authorization",
			expected: "Bearer test-header-token",
		},
	])("compresses final SDK JSON losslessly with auth %j", async ({ auth, header, expected: expectedAuth }) => {
		let sent: RequestInit | undefined;
		let finalPayload: Record<string, unknown> | undefined;
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			expect(requestUrl(input)).toBe(endpoint);
			sent = init;
			return response();
		});
		const onResponse = vi.fn<NonNullable<AnthropicOptions["onResponse"]>>();
		const result = await stream(model, context, {
			...auth,
			fetch,
			onResponse,
			onPayload: (payload) => {
				if (typeof payload !== "object" || payload === null) {
					throw new Error("Expected object payload");
				}
				finalPayload = { ...payload, metadata: { user_id: "final-payload" } };
				return finalPayload;
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(onResponse).toHaveBeenCalledOnce();
		expect(fetch).toHaveBeenCalledOnce();
		expect(sent?.body).toBeInstanceOf(Uint8Array);
		if (!(sent?.body instanceof Uint8Array)) {
			throw new Error("Expected Uint8Array body");
		}
		if (!finalPayload) {
			throw new Error("Expected finalPayload");
		}
		const bytes = sent.body;
		const decoded = gunzipSync(bytes).toString("utf8");
		// The SDK moves betas to headers rather than sending them in JSON.
		const { betas: _betas, ...expected } = finalPayload;
		expect(JSON.parse(decoded)).toEqual(expected);
		expect(bytes.byteLength).toBeLessThan(Buffer.byteLength(decoded) / 4);
		const headers = new Headers(sent.headers);
		expect(headers.get("content-encoding")).toBe("gzip");
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get(header)).toBe(expectedAuth);
	});

	it.each([
		"https://gateway.example",
		"https://api.anthropic.com.example",
		"https://api.anthropic.com:8443",
		"http://api.anthropic.com",
		"https://api.anthropic.com/proxy",
	])("leaves compatible/custom route %s uncompressed through the SDK", async (baseUrl) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
			expect(typeof init?.body).toBe("string");
			expect(new Headers(init?.headers).has("content-encoding")).toBe(false);
			return response();
		});
		expect((await stream({ ...model, baseUrl }, context, { apiKey: "test", fetch }).result()).stopReason).toBe(
			"stop",
		);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("preserves injected SDK clients, even when their endpoint is canonical", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
			expect(typeof init?.body).toBe("string");
			expect(new Headers(init?.headers).has("content-encoding")).toBe(false);
			return response();
		});
		const client = new Anthropic({ apiKey: "test", fetch });
		expect((await stream(model, context, { client }).result()).stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("preserves federation token caching and never compresses token exchanges", async () => {
		const identityTokenFile = join(directory(), "identity.jwt");
		writeFileSync(identityTokenFile, "header.payload.signature");
		const captured: Array<{ path: string; body: RequestInit["body"]; headers: Headers }> = [];
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const path = new URL(requestUrl(input)).pathname;
			captured.push({ path, body: init?.body, headers: new Headers(init?.headers) });
			if (path === "/v1/oauth/token") {
				return Response.json({ access_token: "federated-token", expires_in: 3600 });
			}
			return response();
		};
		for (let i = 0; i < 2; i++) {
			const result = await stream(model, context, {
				fetch,
				env: {
					ANTHROPIC_FEDERATION_RULE_ID: "fdrl_test",
					ANTHROPIC_ORGANIZATION_ID: "org-test",
					ANTHROPIC_IDENTITY_TOKEN_FILE: identityTokenFile,
				},
			}).result();
			expect(result.stopReason).toBe("stop");
		}
		expect(captured.map((entry) => entry.path)).toEqual(["/v1/oauth/token", "/v1/messages", "/v1/messages"]);
		const [tokenExchange, firstMessage, secondMessage] = captured;
		expect(typeof tokenExchange.body).toBe("string");
		expect(tokenExchange.headers.has("content-encoding")).toBe(false);
		for (const msg of [firstMessage, secondMessage]) {
			expect(msg.headers.get("content-encoding")).toBe("gzip");
			expect(msg.headers.get("authorization")).toBe("Bearer federated-token");
			if (!(msg.body instanceof Uint8Array)) {
				throw new Error("Expected gzipped Uint8Array body");
			}
			expect(gunzipSync(msg.body).toString()).toContain("日本語");
		}
	});

	it("sends the same compressed payload on a retry", async () => {
		const bodies: Uint8Array[] = [];
		const result = await stream(model, context, {
			apiKey: "private-api-key",
			maxRetries: 1,
			fetch: async (_input, init) => {
				if (!(init?.body instanceof Uint8Array)) {
					throw new Error("Expected gzipped Uint8Array body");
				}
				bodies.push(init.body);
				return bodies.length === 1
					? Response.json(
							{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
							{
								status: 529,
								headers: { "retry-after": "0" },
							},
						)
					: response();
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toEqual(bodies[1]);
		expect(gunzipSync(bodies[0]).toString()).toContain("日本語");
	});

	it("sends correct bytes over HTTP and lets native fetch decode compressed SSE responses", async () => {
		let received: Buffer | undefined;
		let encoding: string | undefined;
		let length: string | undefined;
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: unknown) => {
				if (chunk instanceof Uint8Array) {
					chunks.push(Buffer.from(chunk));
				}
			});
			req.on("end", () => {
				received = Buffer.concat(chunks);
				encoding = req.headers["content-encoding"];
				length = req.headers["content-length"];
				res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
				res.end(gzipSync(sse));
			});
		});
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		try {
			const address = server.address();
			if (address === null || typeof address === "string") {
				throw new Error("Missing server address");
			}
			const result = await stream(model, context, {
				apiKey: "test",
				// Route only the offline test's final request to a local receiver.
				fetch: (_input, init) => globalThis.fetch(`http://127.0.0.1:${address.port}`, init),
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(encoding).toBe("gzip");
			if (!received) {
				throw new Error("Missing received body");
			}
			expect(Number(length)).toBe(received.byteLength);
			expect(gunzipSync(received).toString()).toContain("日本語");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => {
					if (error) {
						reject(error);
					} else {
						resolve();
					}
				});
			});
		}
	});
});

describe("gzip eligibility and runtime fallbacks", () => {
	it.each([
		[endpoint, request("{}")],
		[endpoint, { ...request(), headers: { "content-type": "application/json", "Content-Encoding": "identity" } }],
		[endpoint, { ...request(), headers: { "content-type": "application/json", "Content-Encoding": "gzip" } }],
		[endpoint, { ...request(), headers: { "content-type": "text/plain" } }],
		[endpoint, { ...request(), method: "GET" }],
		[endpoint, request(new Uint8Array(2048))],
		[endpoint, request(new Blob([content]))],
		["https://api.anthropic.com/v1/oauth/token", request()],
		["https://api.anthropic.com/v1/messages/count_tokens", request()],
		["https://user@api.anthropic.com/v1/messages", request()],
		["not a URL", request()],
	] as const)("passes ineligible request through unchanged (%s)", async (url, init) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		await createAnthropicRequestCompressionFetch(fetch)(url, init);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(url, init);
		expect(fetch.mock.calls[0][1]).toBe(init);
	});

	it("uses UTF-8 bytes for the threshold and removes stale length without mutating caller headers", async () => {
		const body = JSON.stringify({ text: "日".repeat(400) });
		expect(body.length).toBeLessThan(1024);
		const headers = new Headers({
			"content-type": "application/json; charset=utf-8",
			"content-length": "9999",
			"x-test": "keep",
		});
		const init = { ...request(body), headers };
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		await createAnthropicRequestCompressionFetch(fetch)(new URL(endpoint), init);
		const sent = fetch.mock.calls[0]?.[1];
		if (!sent || !(sent.body instanceof Uint8Array)) {
			throw new Error("Expected compressed request body");
		}
		expect(new Headers(sent.headers).get("content-encoding")).toBe("gzip");
		expect(new Headers(sent.headers).has("content-length")).toBe(false);
		expect(new Headers(sent.headers).get("x-test")).toBe("keep");
		expect(headers.get("content-length")).toBe("9999");
		expect(headers.has("content-encoding")).toBe(false);
		expect(gunzipSync(sent.body).toString()).toBe(body);
	});

	it.each(["unavailable", "failed", "larger"])("falls back to original JSON when %s", async (mode) => {
		const zlib = process.getBuiltinModule("node:zlib");
		if (mode === "unavailable") {
			vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined);
			vi.stubGlobal("CompressionStream", undefined);
		} else if (mode === "failed") {
			vi.spyOn(zlib, "gzip").mockImplementation(() => {
				throw new Error("gzip failed");
			});
		} else {
			vi.spyOn(zlib, "gzip").mockImplementation((_input, _options, callback) =>
				callback(null, Buffer.alloc(100000)),
			);
		}
		const init = request();
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		await createAnthropicRequestCompressionFetch(fetch)(endpoint, init);
		expect(fetch.mock.calls[0][1]).toBe(init);
	});

	it("uses native Web CompressionStream when Node builtins are unavailable", async () => {
		vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined);
		const init = request();
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		await createAnthropicRequestCompressionFetch(fetch)(endpoint, init);
		const sent = fetch.mock.calls[0]?.[1];
		if (!sent || !(sent.body instanceof Uint8Array)) {
			throw new Error("Expected compressed request body");
		}
		expect(new Headers(sent.headers).get("content-encoding")).toBe("gzip");
		expect(gunzipSync(sent.body).toString()).toBe(init.body);
	});

	it("settles an aborted stream before queued native compression completes", async () => {
		const zlib = process.getBuiltinModule("node:zlib");
		const controller = new AbortController();
		const entered = Promise.withResolvers<undefined>();
		let finish: (() => void) | undefined;
		vi.spyOn(zlib, "gzip").mockImplementation((_input, _options, callback) => {
			finish = () => callback(null, Buffer.from("late result"));
			entered.resolve(undefined);
		});
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		const result = stream(model, context, { apiKey: "test", fetch, signal: controller.signal }).result();
		await entered.promise;
		controller.abort();
		try {
			expect((await result).stopReason).toBe("aborted");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			finish?.();
		}
	}, 1500);

	it("stops waiting for Web CompressionStream on abort", async () => {
		vi.spyOn(process, "getBuiltinModule").mockReturnValue(undefined);
		const entered = Promise.withResolvers<undefined>();
		const finish = Promise.withResolvers<undefined>();
		vi.stubGlobal(
			"CompressionStream",
			class {
				readable: ReadableStream;
				writable: WritableStream;
				constructor() {
					const transform = new TransformStream({
						transform: async (chunk, output) => {
							entered.resolve(undefined);
							await finish.promise;
							output.enqueue(chunk);
						},
					});
					this.readable = transform.readable;
					this.writable = transform.writable;
				}
			},
		);
		const controller = new AbortController();
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		const result = createAnthropicRequestCompressionFetch(fetch)(endpoint, {
			...request(),
			signal: controller.signal,
		});
		await entered.promise;
		controller.abort();
		try {
			await expect(result).rejects.toThrow(/abort/i);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			finish.resolve(undefined);
		}
	}, 1500);
});
