import { getEventListeners } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
	streamSimple as streamSimpleOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { Api, AssistantMessage, Context, Model } from "../src/types.ts";
import { formatUserAgent } from "../src/utils/identity.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	vi.unstubAllGlobals();
	if (originalAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	}
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function mockToken(accountId = "acc_test", memberId: string | null = "member_test", signature = "bbb"): string {
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: accountId,
				chatgpt_account_user_id: memberId ?? undefined,
			},
		}),
		"utf8",
	).toString("base64url");
	return `aaa.${payload}.${signature}`;
}

function decodeCodexRequestBody(body: RequestInit["body"] | undefined): Record<string, unknown> | null {
	if (typeof body === "string") {
		return JSON.parse(body) as Record<string, unknown>;
	}
	if (body instanceof Uint8Array) {
		return JSON.parse(Buffer.from(zstdDecompressSync(body)).toString("utf8")) as Record<string, unknown>;
	}
	return null;
}

function buildCodexModel(
	id: string,
	compat?: Model<"openai-codex-responses">["compat"],
	thinkingLevelMap?: Model<"openai-codex-responses">["thinkingLevelMap"],
): Model<"openai-codex-responses"> {
	return {
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...(compat ? { compat } : {}),
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
	};
}

/** Answers every SSE request with a short completed response and records the decoded request bodies. */
function captureSSERequestBodies(): Array<Record<string, unknown> | null> {
	const encoder = new TextEncoder();
	const requestBodies: Array<Record<string, unknown> | null> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_input: string | URL, init?: RequestInit) => {
			requestBodies.push(decodeCodexRequestBody(init?.body));
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		}),
	);
	return requestBodies;
}

/** Input items as roles, with configuration_update items shown with their effort. */
function summarizeInput(body: Record<string, unknown> | null | undefined): string[] {
	const input = (body?.input ?? []) as Array<{ type?: string; role?: string; reasoning?: { effort?: string } }>;
	return input.map((item) =>
		item.type === "configuration_update"
			? `configuration_update:${item.reasoning?.effort}`
			: (item.role ?? `${item.type}`),
	);
}

function buildSSEPayload({
	status,
	includeDone = false,
	endTurn,
}: {
	status: "completed" | "incomplete";
	includeDone?: boolean;
	endTurn?: boolean;
}): string {
	const terminalType = status === "incomplete" ? "response.incomplete" : "response.completed";
	const events = [
		`data: ${JSON.stringify({
			type: "response.output_item.added",
			item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
		})}`,
		`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
		`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
		`data: ${JSON.stringify({
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Hello" }],
			},
		})}`,
		`data: ${JSON.stringify({
			type: terminalType,
			response: {
				status,
				end_turn: endTurn,
				incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
				usage: {
					input_tokens: 5,
					output_tokens: 3,
					total_tokens: 8,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		})}`,
	];

	if (includeDone) {
		events.push("data: [DONE]");
	}

	return `${events.join("\n\n")}\n\n`;
}

describe("openai-codex streaming", () => {
	it.each([undefined, 0, 4])(
		"uses the first terminal event's usage when a later one reports different cached tokens: %s",
		async (cached) => {
			const model: Model<"openai-codex-responses"> = {
				id: "test",
				name: "test",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 10000,
				maxTokens: 1000,
			};
			const terminal = (value: number | undefined) => ({
				type: "response.done",
				response: {
					id: "resp_first",
					status: "completed",
					usage: {
						input_tokens: 20,
						output_tokens: 7,
						total_tokens: 27,
						input_tokens_details: value === undefined ? {} : { cached_tokens: value },
					},
				},
			});
			const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
				apiKey: mockToken(),
				transport: "sse",
				fetch: async () =>
					new Response(
						[terminal(cached), terminal(19)].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
					),
			}).result();
			expect(result.usage).toMatchObject({ input: 20 - (cached ?? 0), cacheRead: cached ?? 0, output: 7 });
		},
	);

	it.each([
		{ outcome: "completes without usage" },
		{ outcome: "completes with usage", successfulUsage: true },
		{ outcome: "server error", error: { code: "server_error", message: "boom" }, retryable: true },
		{ outcome: "quota exhaustion", error: { code: "insufficient_quota", message: "Rate limit exceeded." } },
	])(
		"PIF-473: keeps usage and follows the final outcome after continuation recovery ($outcome)",
		async ({ error, successfulUsage = false, retryable = false }) => {
			let sends = 0;
			class MockWebSocket extends EventTarget {
				constructor() {
					super();
					queueMicrotask(() => this.dispatchEvent(new Event("open")));
				}
				send(): void {
					const failed = sends++ === 0;
					const terminal = {
						type: failed ? "response.failed" : "response.completed",
						response: {
							id: failed ? "resp_failed" : "resp_success",
							status: failed ? "failed" : "completed",
							...(failed ? { error: { code: "previous_response_not_found", message: "expired" } } : {}),
							...(failed || successfulUsage
								? {
										usage: {
											input_tokens: failed ? 20 : 30,
											output_tokens: 7,
											total_tokens: failed ? 27 : 37,
											input_tokens_details: { cached_tokens: failed ? 3 : 0 },
										},
									}
								: {}),
						},
					};
					const event = !failed && error !== undefined ? { type: "error", error } : terminal;
					queueMicrotask(() =>
						this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(event) })),
					);
				}
				close(): void {}
			}
			vi.stubGlobal("WebSocket", MockWebSocket);
			const fetch = vi.fn<typeof globalThis.fetch>();
			const model: Model<"openai-codex-responses"> = {
				id: "test",
				name: "test",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 10000,
				maxTokens: 1000,
			};
			const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
				apiKey: mockToken(),
				transport: "websocket-cached",
				fetch,
				maxRetries: 0,
			}).result();
			expect(sends).toBe(2);
			expect(fetch).not.toHaveBeenCalled();
			expect(result.stopReason, result.errorMessage).toBe(error === undefined ? "stop" : "error");
			expect(result.errorMessage).toBe(error === undefined ? undefined : `Codex error: ${error.message}`);
			expect(result.usage).toMatchObject({
				input: successfulUsage ? 30 : 17,
				cacheRead: successfulUsage ? 0 : 3,
				output: 7,
				totalTokens: successfulUsage ? 37 : 27,
			});
			expect(isRetryableAssistantError(result)).toBe(retryable);
			expect(
				result.diagnostics?.find((diagnostic) => diagnostic.details?.code === "previous_response_not_found"),
			).toBeUndefined();
		},
	);

	it("preserves failed terminal usage and provider error codes", async () => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const event = {
			type: "response.failed",
			response: {
				id: "failed",
				status: "failed",
				error: { code: "server_error", message: "boom" },
				usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27, input_tokens_details: { cached_tokens: 2 } },
			},
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(`data: ${JSON.stringify(event)}\n\n`),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("server_error: boom");
		expect(result.responseId).toBe("failed");
		expect(result.usage).toMatchObject({ input: 18, output: 7, cacheRead: 2, totalTokens: 27 });
		expect(result.usage.cost.total).toBeGreaterThan(0);
	});

	it("falls back cleanly when a response.failed event omits response", async () => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(`data: ${JSON.stringify({ type: "response.failed" })}\n\n`),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Codex response failed");
	});

	it.each([
		[{ type: "error", code: "server_error", message: "boom" }, "Codex error: boom"],
		[{ type: "error", code: "server_error" }, "Codex error: server_error"],
	])("does not double-prefix Codex stream error events: %j", async (event, expectedMessage) => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(`data: ${JSON.stringify(event)}\n\n`),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(expectedMessage);
	});

	it.each([
		[
			{ error: { code: "usage_limit_reached", plan_type: "Plus", message: "raw limit message" } },
			"You have hit your ChatGPT usage limit (plus plan).",
		],
		[{ error: { code: "invalid_request_error", message: "Bad request payload" } }, "Bad request payload"],
	])("preserves HTTP 400 error formatting without prepending raw error codes: %j", async (body, expectedMessage) => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () =>
				new Response(JSON.stringify(body), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(expectedMessage);
	});

	it("streams SSE responses and forwards raw provider events", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				expect(headers?.get("Authorization")).toBe(`Bearer ${token}`);
				expect(headers?.get("chatgpt-account-id")).toBe("acc_test");
				expect(headers?.get("OpenAI-Beta")).toBe("responses=experimental");
				expect(headers?.get("originator")).toBe("pi");
				expect(headers?.get("User-Agent")).toBe(formatUserAgent({ client: "" }));
				expect(headers?.get("accept")).toBe("text/event-stream");
				expect(headers?.has("x-api-key")).toBe(false);
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const providerEvents: unknown[] = [];
		const providerEventModels: Model<Api>[] = [];
		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			onProviderStreamEvent: (event, eventModel) => {
				providerEvents.push(event);
				providerEventModels.push(eventModel);
			},
		});
		let sawTextDelta = false;
		let sawDone = false;

		for await (const event of streamResult) {
			if (event.type === "text_delta") {
				sawTextDelta = true;
			}
			if (event.type === "done") {
				sawDone = true;
				expect(event.message.content.find((c) => c.type === "text")?.text).toBe("Hello");
			}
		}

		expect(sawTextDelta).toBe(true);
		expect(sawDone).toBe(true);
		expect(providerEvents.map((event) => (event as { type?: string }).type)).toEqual([
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
			"response.output_item.done",
			"response.completed",
		]);
		expect(providerEventModels).toEqual([model, model, model, model, model]);
	});

	// Regression test for https://github.com/earendil-works/pi/issues/9047
	it("processes a terminal SSE event without a trailing blank line", async () => {
		const token = mockToken();
		const sse = buildSSEPayload({ status: "completed" }).trimEnd();
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});
		const resultStream = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			fetch: async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		});
		const result = await resultStream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
	});

	it("completes after response.completed even when the SSE body stays open", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed", includeDone: true, endTurn: false });

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
			},
		});

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const result = await Promise.race([
			streamOpenAICodexResponses(model, context, { apiKey: token, transport: "sse" }).result(),
			new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error("Timed out waiting for completed SSE stream")), 1000);
			}),
		]);

		expect(result.content.find((c) => c.type === "text")?.text).toBe("Hello");
		expect(result.stopReason).toBe("stop");
		expect(result.endTurn).toBe(false);
	});

	// Regression test for #11708
	it("removes SSE retry backoff abort listeners after the retry succeeds", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;
		const token = mockToken();
		let calls = 0;
		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				return new Response("not found", { status: 404 });
			}
			calls++;
			if (calls <= 3) {
				return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
					status: 429,
					headers: { "retry-after": "0" },
				});
			}
			return new Response(buildSSEPayload({ status: "completed" }), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const controller = new AbortController();
		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			maxRetries: 3,
			signal: controller.signal,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(calls).toBe(4);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("maps response.incomplete to stopReason length even when the SSE body stays open", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "incomplete" });

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
			},
		});

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const result = await Promise.race([
			streamOpenAICodexResponses(model, context, { apiKey: token, transport: "sse" }).result(),
			new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error("Timed out waiting for incomplete SSE stream")), 1000);
			}),
		]);

		expect(result.content.find((c) => c.type === "text")?.text).toBe("Hello");
		expect(result.stopReason).toBe("length");
	});

	it("aborts SSE fetch after the configured HTTP timeout when response headers do not arrive", async () => {
		const token = mockToken();

		const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			const signal = init?.signal;
			if (!signal) {
				throw new Error("Expected SSE fetch to receive an abort signal");
			}

			return new Promise<Response>((_, reject) => {
				const onAbort = () => {
					const reason = signal.reason;
					reject(reason instanceof Error ? reason : new Error("SSE fetch aborted"));
				};
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			timeoutMs: 10,
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Codex SSE response headers timed out after 10ms");
	});

	it.each([200, 500])("classifies late HTTP %i headers as a timeout before reading the body", async (status) => {
		const cancel = vi.fn();
		const result = await streamOpenAICodexResponses(
			buildCodexModel("gpt-5.1-codex"),
			normalizeContext({ messages: [] }),
			{
				apiKey: mockToken(),
				transport: "sse",
				timeoutMs: 10,
				maxRetries: 0,
				fetch: async (_, init) => {
					const signal = init!.signal!;
					const response = new Response(
						new ReadableStream(
							{
								cancel,
								pull(controller) {
									controller.error(signal.reason);
								},
							},
							{ highWaterMark: 0 },
						),
						{ status },
					);
					// The fetch adapter resolves as the deadline fires, before its consumer can clear the timer.
					await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
					return response;
				},
			},
		).result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "Codex SSE response headers timed out after 10ms",
		});
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("keeps caller cancellation connected while reading an HTTP error body", async () => {
		const controller = new AbortController();
		const reading = Promise.withResolvers<AbortSignal>();
		const body = Promise.withResolvers<string>();
		const result = streamOpenAICodexResponses(buildCodexModel("gpt-5.1-codex"), normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			timeoutMs: 60000,
			signal: controller.signal,
			fetch: async (_, init) => {
				const response = new Response(null, { status: 400 });
				response.text = () => {
					const signal = init!.signal!;
					signal.addEventListener("abort", () => body.reject(signal.reason), { once: true });
					reading.resolve(signal);
					return body.promise;
				};
				return response;
			},
		}).result();
		const signal = await reading.promise;
		controller.abort();
		body.resolve("late error");
		expect(signal.aborted).toBe(true);
		expect((await result).stopReason).toBe("aborted");
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("does not apply the header deadline to a slow retryable error body", async () => {
		let attempts = 0;
		const result = await streamOpenAICodexResponses(
			buildCodexModel("gpt-5.1-codex"),
			normalizeContext({ messages: [] }),
			{
				apiKey: mockToken(),
				transport: "sse",
				timeoutMs: 10,
				maxRetries: 1,
				signal: new AbortController().signal,
				fetch: async (_, init) => {
					if (attempts++) return new Response(buildSSEPayload({ status: "completed" }));
					const response = new Response(null, { status: 500, headers: { "retry-after": "0" } });
					response.text = async () => {
						await new Promise((resolve) => setTimeout(resolve, 30));
						init?.signal?.throwIfAborted();
						return "please retry";
					};
					return response;
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(attempts).toBe(2);
	});

	it("aborts SSE body reads after response headers arrive", async () => {
		const token = mockToken();
		const encoder = new TextEncoder();
		const timers: ReturnType<typeof setTimeout>[] = [];
		let cancelled = false;
		// Start the simulated server's clock when the request arrives, after async compression.
		const source: UnderlyingDefaultSource<Uint8Array> = {
			start(controller) {
				const enqueue = (chunk: string) => {
					if (!cancelled) controller.enqueue(encoder.encode(chunk));
				};
				enqueue(
					`${[
						`data: ${JSON.stringify({
							type: "response.output_item.added",
							item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
						})}`,
						`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
						`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "one" })}`,
					].join("\n\n")}\n\n`,
				);
				timers.push(
					setTimeout(() => {
						enqueue(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "two" })}\n\n`);
					}, 10),
				);
				timers.push(
					setTimeout(() => {
						if (cancelled) return;
						enqueue(
							`${[
								`data: ${JSON.stringify({
									type: "response.output_item.done",
									item: {
										type: "message",
										id: "msg_1",
										role: "assistant",
										status: "completed",
										content: [{ type: "output_text", text: "onetwo" }],
									},
								})}`,
								`data: ${JSON.stringify({
									type: "response.completed",
									response: {
										status: "completed",
										usage: {
											input_tokens: 5,
											output_tokens: 3,
											total_tokens: 8,
											input_tokens_details: { cached_tokens: 0 },
										},
									},
								})}`,
							].join("\n\n")}\n\n`,
						);
						controller.close();
					}, 20),
				);
			},
			cancel() {
				cancelled = true;
				for (const timer of timers) clearTimeout(timer);
			},
		};

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(new ReadableStream(source), {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
			),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});
		const controller = new AbortController();
		const events: string[] = [];

		const resultStream = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			signal: controller.signal,
		});
		for await (const event of resultStream) {
			events.push(event.type === "text_delta" ? `text_delta:${event.delta}` : event.type);
			if (event.type === "text_delta" && event.delta === "one") {
				controller.abort();
			}
		}

		const result = await resultStream.result();
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
		expect(events).toContain("text_delta:one");
		expect(events).not.toContain("text_delta:two");
		expect(cancelled).toBe(true);
	});

	it("sets session-id/x-client-request-id headers and prompt_cache_key when sessionId is provided", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const sessionId = "test-session-123";
		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				// Verify sessionId is set in headers
				expect(headers?.get("session-id")).toBe(sessionId);
				expect(headers?.has("session_id")).toBe(false);
				expect(headers?.get("x-client-request-id")).toBe(sessionId);

				// Verify sessionId is set in request body as prompt_cache_key
				const body = decodeCodexRequestBody(init?.body);
				expect(body?.prompt_cache_key).toBe(sessionId);

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId,
			transport: "sse",
		});
		await streamResult.result();
	});

	it("omits SSE cache affinity when cacheRetention is none", async () => {
		const token = mockToken();
		const encoder = new TextEncoder();
		let capturedHeaders: Headers | undefined;
		let capturedBody: Record<string, unknown> | null = null;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, init?: RequestInit) => {
				capturedHeaders = init?.headers instanceof Headers ? init.headers : undefined;
				capturedBody = decodeCodexRequestBody(init?.body);
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			cacheRetention: "none",
			sessionId: "one-off-summary",
			transport: "sse",
		}).result();

		expect(capturedHeaders?.has("session-id")).toBe(false);
		expect(capturedHeaders?.has("x-client-request-id")).toBe(false);
		expect(capturedBody).not.toHaveProperty("prompt_cache_key");
	});

	it("clamps prompt_cache_key to OpenAI's 64-character limit", async () => {
		const token = mockToken();
		const sessionId = "x".repeat(67);
		let capturedPayload: { prompt_cache_key?: string } | undefined;
		const encoder = new TextEncoder();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
								controller.close();
							},
						}),
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			sessionId,
			onPayload: (payload) => {
				capturedPayload = payload as { prompt_cache_key?: string };
			},
		}).result();

		expect(capturedPayload?.prompt_cache_key).toBe("x".repeat(64));
	});

	it("clamps Codex session-id header to 64 characters", async () => {
		const token = mockToken();
		const sessionId = "x".repeat(67);
		let capturedHeaders: Headers | undefined;
		const encoder = new TextEncoder();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, init?: RequestInit) => {
				capturedHeaders = init?.headers instanceof Headers ? init.headers : undefined;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			sessionId,
		}).result();

		expect(capturedHeaders?.get("session-id")).toBe("x".repeat(64));
		expect(capturedHeaders?.get("x-client-request-id")).toBe("x".repeat(64));
	});

	it("lets model and caller headers override originator and User-Agent", async () => {
		const token = mockToken();
		let capturedHeaders: Headers | undefined;
		const encoder = new TextEncoder();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, init?: RequestInit) => {
				capturedHeaders = init?.headers instanceof Headers ? init.headers : undefined;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
			headers: { originator: "my-app" },
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			headers: { "user-agent": "my-app/1.0", Authorization: "Bearer ignored" },
		}).result();

		expect(capturedHeaders?.get("originator")).toBe("my-app");
		expect(capturedHeaders?.get("User-Agent")).toBe("my-app/1.0");
		expect(capturedHeaders?.get("Authorization")).toBe(`Bearer ${token}`);
	});

	it("preserves gpt-5.5 xhigh reasoning effort from simple options", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;
		const token = mockToken();
		const sse = buildSSEPayload({ status: "completed" });
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});
		let requestedReasoning: unknown;

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const body = decodeCodexRequestBody(init?.body);
				requestedReasoning = body?.reasoning;
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.5",
			name: "GPT-5.5",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			thinkingLevelMap: { xhigh: "xhigh" },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		await streamSimpleOpenAICodexResponses(model, context, {
			apiKey: token,
			reasoning: "xhigh",
			transport: "sse",
		}).result();

		expect(requestedReasoning).toEqual({ effort: "xhigh", summary: "auto" });
	});

	it("forwards required tool choice", async () => {
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });
		let requestedToolChoice: unknown;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, init?: RequestInit) => {
				requestedToolChoice = decodeCodexRequestBody(init?.body)?.tool_choice;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(sse));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.5",
			name: "GPT-5.5",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		await streamOpenAICodexResponses(
			model,
			normalizeContext({
				messages: [
					{ role: "user", content: "Do not call ping. Respond with text instead.", timestamp: Date.now() },
				],
				tools: [
					{
						name: "ping",
						description: "Ping",
						parameters: Type.Object({ value: Type.String() }),
					},
				],
			}),
			{ apiKey: token, transport: "sse", toolChoice: "required" },
		).result();

		expect(requestedToolChoice).toBe("required");
	});

	// Regression test for https://github.com/earendil-works/pi/issues/12273
	it("sends the system prompt as a leading developer item instead of instructions", async () => {
		const token = mockToken();
		const requestBodies = captureSSERequestBodies();
		const model = buildCodexModel("gpt-6.2-sol");
		const messages = [{ role: "user" as const, content: "Say hello", timestamp: 1 }];

		await streamOpenAICodexResponses(model, normalizeContext({ systemPrompt: "Be terse.", messages }), {
			apiKey: token,
			transport: "sse",
		}).result();
		await streamOpenAICodexResponses(model, normalizeContext({ messages }), {
			apiKey: token,
			transport: "sse",
		}).result();

		const userItem = { role: "user", content: [{ type: "input_text", text: "Say hello" }] };
		expect(requestBodies[0]).not.toHaveProperty("instructions");
		expect(requestBodies[0]?.input).toEqual([{ role: "developer", content: "Be terse." }, userItem]);
		expect(requestBodies[1]).not.toHaveProperty("instructions");
		expect(requestBodies[1]?.input).toEqual([userItem]);
	});

	// Regressions for #12269 (cache preservation) and #12361 (request-level starting effort).
	it("reconstructs the initial request effort and emits only level changes", async () => {
		const requestBodies = captureSSERequestBodies();
		const model = buildCodexModel("gpt-6.2-sol", { supportsMidConvoEffort: true });
		const messages: Context["messages"] = [];
		for (const reasoningEffort of ["high", "high", "low", "low"] as const) {
			messages.push({ role: "user", content: "Again", timestamp: 1 });
			const reply = await streamOpenAICodexResponses(model, normalizeContext({ messages }), {
				apiKey: mockToken(),
				transport: "sse",
				reasoningEffort,
			}).result();
			expect(reply.providerThinkingLevel).toBe(reasoningEffort);
			messages.push(reply);
		}
		expect(requestBodies.map((body) => body?.reasoning)).toEqual(Array(4).fill({ effort: "high", summary: "auto" }));
		expect(requestBodies.map((body) => summarizeInput(body))).toEqual([
			["user"],
			["user", "assistant", "user"],
			["user", "assistant", "user", "assistant", "user", "configuration_update:low"],
			["user", "assistant", "user", "assistant", "user", "configuration_update:low", "assistant", "user"],
		]);
	});

	it("uses only retained replies from the requested model to establish the baseline", async () => {
		const requestBodies = captureSSERequestBodies();
		const model = buildCodexModel("gpt-6-sol", { supportsMidConvoEffort: true });
		const other = buildCodexModel("gpt-6-luna", { supportsMidConvoEffort: true });
		const user = { role: "user", content: "Again", timestamp: 1 } as const;
		const options = { apiKey: mockToken(), transport: "sse" } as const;
		const first = await streamOpenAICodexResponses(other, normalizeContext({ messages: [user] }), {
			...options,
			reasoningEffort: "low",
		}).result();
		const history = [user, first, user];
		const second = await streamOpenAICodexResponses(model, normalizeContext({ messages: history }), {
			...options,
			reasoningEffort: "high",
		}).result();
		// Resume from serialized history, then simulate compaction dropping both replies.
		for (const messages of [JSON.parse(JSON.stringify([...history, second, user])), [user]]) {
			await streamOpenAICodexResponses(model, normalizeContext({ messages }), {
				...options,
				reasoningEffort: "low",
			}).result();
		}
		expect(requestBodies.map((body) => body?.reasoning)).toEqual(
			["low", "high", "high", "low"].map((effort) => ({ effort, summary: "auto" })),
		);
	});

	it("sends the off level, an omitted reasoning option, as the request baseline", async () => {
		const token = mockToken();
		const requestBodies = captureSSERequestBodies();
		const model = buildCodexModel("gpt-6-sol", { supportsMidConvoEffort: true }, { off: "none" });

		const result = await streamSimpleOpenAICodexResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Say hello", timestamp: 1 }] }),
			{ apiKey: token, transport: "sse" },
		).result();

		expect(result.providerThinkingLevel).toBe("none");
		expect(requestBodies[0]?.reasoning).toEqual({ effort: "none", summary: "auto" });
		expect(summarizeInput(requestBodies[0])).toEqual(["user"]);
	});

	it("sends thinking levels as reasoning.effort without supportsMidConvoEffort", async () => {
		const token = mockToken();
		const requestBodies = captureSSERequestBodies();
		const model = buildCodexModel("gpt-5.6-sol");

		const result = await streamOpenAICodexResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Say hello", timestamp: 1 }] }),
			{ apiKey: token, transport: "sse", reasoningEffort: "high" },
		).result();

		expect(result.providerThinkingLevel).toBeUndefined();
		expect(requestBodies[0]?.reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(summarizeInput(requestBodies[0])).toEqual(["user"]);
	});

	it("sends maxTokens as max_output_tokens unless the model opts out", async () => {
		const token = mockToken();
		const requestBodies = captureSSERequestBodies();
		const context = normalizeContext({ messages: [{ role: "user", content: "Say hello", timestamp: 1 }] });

		await streamSimpleOpenAICodexResponses(buildCodexModel("gpt-6.2-sol"), context, {
			apiKey: token,
			transport: "sse",
			maxTokens: 5000,
		}).result();
		await streamOpenAICodexResponses(buildCodexModel("gpt-6.2-sol"), context, {
			apiKey: token,
			transport: "sse",
			maxTokens: 4,
		}).result();
		await streamOpenAICodexResponses(buildCodexModel("gpt-6.2-sol", { supportsMaxOutputTokens: false }), context, {
			apiKey: token,
			transport: "sse",
			maxTokens: 5000,
		}).result();

		expect(requestBodies[0]?.max_output_tokens).toBe(5000);
		expect(requestBodies[1]?.max_output_tokens).toBe(16);
		expect(requestBodies[2]).not.toHaveProperty("max_output_tokens");
	});

	it("sets Codex strict mode explicitly and honors constrained sampling", async () => {
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });
		let requestedTools: Array<{ type?: string; name?: string; strict?: boolean | null }> | undefined;

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(sse));
								controller.close();
							},
						}),
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.5",
			name: "GPT-5.5",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		await streamOpenAICodexResponses(
			model,
			normalizeContext({
				messages: [{ role: "user", content: "Use a tool", timestamp: Date.now() }],
				tools: [
					{
						name: "optional",
						description: "Optional constrained sampling",
						parameters: Type.Object({ value: Type.String() }),
						constrainedSampling: false,
					},
					{
						name: "strict",
						description: "Strict constrained sampling",
						parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
						constrainedSampling: { type: "json_schema", strict: "prefer" },
					},
				],
			}),
			{
				apiKey: token,
				transport: "sse",
				onPayload: (payload) => {
					requestedTools = (payload as { tools?: typeof requestedTools }).tools;
				},
			},
		).result();

		expect(requestedTools).toMatchObject([
			{ type: "function", name: "optional", strict: null },
			{ type: "function", name: "strict", strict: true },
		]);
	});

	it.each(["gpt-5.3-codex", "gpt-5.4", "gpt-5.5"])("clamps %s minimal reasoning effort to low", async (modelId) => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		let requestedReasoning: unknown;
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const body = decodeCodexRequestBody(init?.body);
				requestedReasoning = body?.reasoning;

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: modelId,
			name: modelId,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			thinkingLevelMap: { minimal: "low" },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			reasoningEffort: "minimal",
			transport: "sse",
		});
		await streamResult.result();
		expect(requestedReasoning).toEqual({ effort: "low", summary: "auto" });
	});

	it.each([
		["gpt-5.1-codex", "flex", 0.5],
		["gpt-5.1-codex", "priority", 2],
		["gpt-5.5", "flex", 0.5],
		["gpt-5.5", "priority", 2.5],
	] as const)(
		"uses the client-sent %s service tier for %s when Codex echoes default",
		async (modelId, serviceTier, multiplier) => {
			const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
			process.env.PI_CODING_AGENT_DIR = tempDir;
			const token = mockToken();
			const sse = `${[
				`data: ${JSON.stringify({
					type: "response.output_item.added",
					item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
				})}`,
				`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
				`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
				`data: ${JSON.stringify({
					type: "response.output_item.done",
					item: {
						type: "message",
						id: "msg_1",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Hello" }],
					},
				})}`,
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						status: "completed",
						service_tier: "default",
						usage: {
							input_tokens: 1000000,
							output_tokens: 1000000,
							total_tokens: 2000000,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				})}`,
			].join("\n\n")}\n\n`;

			const encoder = new TextEncoder();
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(sse));
					controller.close();
				},
			});

			const fetchMock = vi.fn(async (input: string | URL) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
					return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
				}
				if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
					return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
				}
				if (url === "https://chatgpt.com/backend-api/codex/responses") {
					return new Response(stream, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					});
				}
				return new Response("not found", { status: 404 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const model: Model<"openai-codex-responses"> = {
				id: modelId,
				name: modelId === "gpt-5.5" ? "GPT-5.5" : "GPT-5.1 Codex",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400000,
				maxTokens: 128000,
			};

			const context = normalizeContext({
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
			});

			const result = await streamOpenAICodexResponses(model, context, {
				apiKey: token,
				serviceTier,
				transport: "sse",
			}).result();

			expect(result.usage.cost.input).toBe(1 * multiplier);
			expect(result.usage.cost.output).toBe(2 * multiplier);
			expect(result.usage.cost.total).toBe(3 * multiplier);
		},
	);

	it("does not set session-id/x-client-request-id headers when sessionId is not provided", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-stream-"));
		process.env.PI_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				// Verify headers are not set when sessionId is not provided
				expect(headers?.has("session-id")).toBe(false);
				expect(headers?.has("session_id")).toBe(false);
				expect(headers?.has("x-client-request-id")).toBe(false);

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		// No sessionId provided
		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
		});
		await streamResult.result();
	});
	it("forwards auto transport and raw provider events from streamSimple", async () => {
		const token = mockToken();
		const sentBodies: unknown[] = [];
		const providerEvents: unknown[] = [];
		const providerEventModels: Model<Api>[] = [];
		let capturedWebSocketHeaders: Record<string, string> | undefined;

		const fetchMock = vi.fn(async () => new Response("unexpected fetch", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, protocols?: string | string[] | { headers?: Record<string, string> }) {
				if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
					capturedWebSocketHeaders = protocols.headers;
				}
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data));
				const events = [
					{
						type: "response.output_item.added",
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
					{ type: "response.output_text.delta", delta: "Hello" },
					{
						type: "response.output_item.done",
						item: {
							type: "message",
							id: "msg_1",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "Hello" }],
						},
					},
					{
						type: "response.done",
						response: {
							status: "completed",
							end_turn: false,
							usage: {
								input_tokens: 5,
								output_tokens: 3,
								total_tokens: 8,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				];
				queueMicrotask(() => {
					for (const event of events) {
						this.dispatch("message", { data: JSON.stringify(event) });
					}
				});
			}

			close(): void {}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		});

		const result = await streamSimpleOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "session-auto",
			transport: "auto",
			// #10429: WebSocket handshakes retain caller overrides/deletions but protect auth identity.
			headers: {
				originator: "my-app",
				"User-Agent": null,
				Authorization: "Bearer ignored",
				"chatgpt-account-id": null,
			},
			onProviderStreamEvent: (event, eventModel) => {
				providerEvents.push(event);
				providerEventModels.push(eventModel);
			},
		}).result();

		expect(result.endTurn).toBe(false);
		expect(sentBodies).toHaveLength(1);
		expect(providerEvents.map((event) => (event as { type?: string }).type)).toEqual([
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
			"response.output_item.done",
			"response.done",
		]);
		expect(providerEventModels).toEqual([model, model, model, model, model]);
		expect(capturedWebSocketHeaders?.["session-id"]).toBe("session-auto");
		expect(capturedWebSocketHeaders?.session_id).toBeUndefined();
		expect(capturedWebSocketHeaders?.["x-client-request-id"]).toBe("session-auto");
		expect(capturedWebSocketHeaders?.originator).toBe("my-app");
		expect(capturedWebSocketHeaders?.["user-agent"]).toBeUndefined();
		expect(capturedWebSocketHeaders?.authorization).toBe(`Bearer ${token}`);
		expect(capturedWebSocketHeaders?.["chatgpt-account-id"]).toBe("acc_test");
		expect(global.fetch).not.toHaveBeenCalled();
		expect(getOpenAICodexWebSocketDebugStats("session-auto")).toMatchObject({
			cachedContextRequests: 1,
			fullContextRequests: 1,
		});
	});

	it("scopes cached websockets to the authenticated account and payload hook headers", async () => {
		// Regression for #7284: rotating accounts must not reuse a socket authenticated by another account.
		const connectedHeaders: Record<string, string>[] = [];
		let responseId = 0;

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, protocols?: string | string[] | { headers?: Record<string, string> }) {
				const headers =
					protocols && typeof protocols === "object" && !Array.isArray(protocols) ? protocols.headers : undefined;
				connectedHeaders.push(headers ?? {});
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(): void {
				queueMicrotask(() => {
					this.dispatch("message", {
						data: JSON.stringify({
							type: "response.completed",
							response: {
								id: `resp_${++responseId}`,
								status: "completed",
								usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
							},
						}),
					});
				});
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) listener(event);
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("unexpected fetch", { status: 500 })),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({ systemPrompt: "", messages: [] });
		const options = { sessionId: "shared-session", transport: "websocket-cached" as const };

		await streamOpenAICodexResponses(model, context, {
			...options,
			apiKey: mockToken("account-a"),
		}).result();
		await streamOpenAICodexResponses(model, context, {
			...options,
			apiKey: mockToken("account-b"),
		}).result();
		await streamOpenAICodexResponses(model, context, {
			...options,
			apiKey: mockToken("account-a"),
		}).result();

		let signed: string | undefined;
		await streamOpenAICodexResponses(model, context, {
			...options,
			apiKey: mockToken("account-a"),
			onPayload: () => {
				signed = "fresh";
			},
			getPayloadHeaders: () => (signed ? { "x-signature": signed } : undefined),
		}).result();
		expect(connectedHeaders[2]?.["x-signature"]).toBe("fresh");
		expect(connectedHeaders.map((headers) => headers["chatgpt-account-id"])).toEqual([
			"account-a",
			"account-b",
			"account-a",
		]);
		expect(connectedHeaders.map((headers) => headers.authorization)).toEqual([
			`Bearer ${mockToken("account-a")}`,
			`Bearer ${mockToken("account-b")}`,
			`Bearer ${mockToken("account-a")}`,
		]);
		expect(global.fetch).not.toHaveBeenCalled();
		expect(getOpenAICodexWebSocketDebugStats("shared-session")).toMatchObject({
			connectionsCreated: 3,
			connectionsReused: 1,
		});
	});

	it("closes one-shot websockets when cacheRetention is none", async () => {
		const token = mockToken();
		const sentBodies: Array<{ prompt_cache_key?: string }> = [];
		let connections = 0;
		let closedConnections = 0;

		class MockWebSocket {
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor() {
				connections++;
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data) as { prompt_cache_key?: string });
				queueMicrotask(() => {
					this.dispatch("message", {
						data: JSON.stringify({
							type: "response.completed",
							response: {
								id: `resp_${connections}`,
								status: "completed",
								usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
							},
						}),
					});
				});
			}

			close(): void {
				closedConnections++;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("unexpected fetch", { status: 500 })),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		});
		const options = {
			apiKey: token,
			cacheRetention: "none" as const,
			sessionId: "one-off-summary",
			transport: "auto" as const,
		};

		await streamOpenAICodexResponses(model, context, options).result();
		await streamOpenAICodexResponses(model, context, options).result();

		expect(connections).toBe(2);
		expect(closedConnections).toBe(2);
		expect(sentBodies).toHaveLength(2);
		expect(sentBodies.every((body) => body.prompt_cache_key === undefined)).toBe(true);
		expect(getOpenAICodexWebSocketDebugStats("one-off-summary")).toBeUndefined();
		expect(global.fetch).not.toHaveBeenCalled();
	});

	it("falls back to SSE when websocket connect does not open before the connect timeout", async () => {
		vi.useFakeTimers();
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(): void {
				throw new Error("send should not be called before websocket open");
			}

			close(): void {}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		});

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-connect-timeout",
			transport: "auto",
			timeoutMs: 300_000,
			websocketConnectTimeoutMs: 50,
		}).result();

		await vi.advanceTimersByTimeAsync(50);

		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getOpenAICodexWebSocketDebugStats("ws-connect-timeout")).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 1,
			websocketFallbackActive: true,
			lastWebSocketError: "WebSocket connect timeout after 50ms",
		});
		const next = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-connect-timeout",
			transport: "auto",
			websocketConnectTimeoutMs: 50,
		}).result();
		expect(next.stopReason).toBe("stop");
		expect(next.diagnostics?.some((d) => d.type === "provider_transport_failure")).not.toBe(true);
		expect(getOpenAICodexWebSocketDebugStats("ws-connect-timeout")).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 2,
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it.each([undefined, "false"] as const)("PIF-473: honors pre-start WS limit advice %s", async (advice) => {
		const token = mockToken();
		const recover = advice === undefined;
		const message = "The service is temporarily unavailable.";
		let connections = 0;
		let sends = 0;

		const fetchMock = vi.fn<typeof globalThis.fetch>(
			async () => new Response(buildSSEPayload({ status: "completed" })),
		);
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket extends EventTarget {
			private readonly limitReached = connections++ === 0;

			constructor() {
				super();
				queueMicrotask(() => this.dispatchEvent(new Event("open")));
			}

			send(): void {
				sends++;
				const event =
					this.limitReached || !recover
						? {
								type: "error",
								error: { code: "websocket_connection_limit_reached", message },
								...(advice === undefined ? {} : { headers: { "x-should-retry": advice } }),
							}
						: {
								type: "response.completed",
								response: {
									id: "resp_1",
									status: "completed",
									usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
								},
							};
				queueMicrotask(() => {
					this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(event) }));
				});
			}

			close(): void {}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const result = await streamOpenAICodexResponses(model, normalizeContext({ systemPrompt: "", messages: [] }), {
			apiKey: token,
		}).result();

		expect.soft(sends).toBe(recover ? 2 : 1);
		expect.soft(connections).toBe(recover ? 2 : 1);
		expect.soft(fetchMock).not.toHaveBeenCalled();
		expect(result.stopReason, result.errorMessage).toBe(recover ? "stop" : "error");
		expect(result.errorMessage).toBe(recover ? undefined : `Codex error: ${message}`);
		expect(isRetryableAssistantError(result)).toBe(false);
	});

	// Regression for #12124: metadata and thinking already mark the provider stream as started.
	it.each([
		{
			name: "response metadata",
			events: [{ type: "response.created", response: { id: "resp_expired" } }],
		},
		{
			name: "rate-limit metadata",
			events: [{ type: "codex.rate_limits", rate_limits: { allowed: true, limit_reached: false } }],
		},
		{
			name: "partial thinking",
			events: [
				{ type: "response.output_item.added", item: { type: "reasoning", id: "rs_1", summary: [] } },
				{ type: "response.reasoning_summary_part.added", part: { type: "summary_text", text: "" } },
				{ type: "response.reasoning_summary_text.delta", delta: "unfinished thinking" },
			],
		},
	])("retries a connection lifetime limit after $name on a fresh websocket", async ({ name, events }) => {
		let connections = 0;
		const closed: number[] = [];
		const sentBodies: Array<{ previous_response_id?: string }> = [];
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket extends EventTarget {
			private readonly connectionId = ++connections;
			readyState = 1;

			constructor() {
				super();
				queueMicrotask(() => this.dispatchEvent(new Event("open")));
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data) as { previous_response_id?: string });
				const responseEvents =
					this.connectionId === 1
						? [
								...events,
								{
									type: "error",
									error: {
										code: "websocket_connection_limit_reached",
										message:
											"Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.",
									},
								},
							]
						: [
								{
									type: "response.output_item.added",
									item: { type: "message", id: "msg_2", role: "assistant", content: [] },
								},
								{
									type: "response.output_item.done",
									item: {
										type: "message",
										id: "msg_2",
										role: "assistant",
										content: [{ type: "output_text", text: "Recovered" }],
									},
								},
								{
									type: "response.completed",
									response: {
										id: "resp_2",
										status: "completed",
										usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
									},
								},
							];
				queueMicrotask(() => {
					for (const event of responseEvents) {
						this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(event) }));
					}
				});
			}

			close(): void {
				closed.push(this.connectionId);
				this.readyState = 3;
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const attempts: AssistantMessage[] = [];
		const result = await retryAssistantCall(
			async () => {
				const message = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
					apiKey: mockToken(),
					sessionId: `connection-limit-${name}`,
					transport: "websocket-cached",
				}).result();
				attempts.push(message);
				return message;
			},
			{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
			undefined,
		);

		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([{ type: "text", text: "Recovered" }]);
		expect(attempts).toHaveLength(2);
		expect(attempts[0].stopReason).toBe("error");
		if (name === "partial thinking") {
			expect(attempts[0].content).toMatchObject([{ type: "thinking", thinking: "unfinished thinking" }]);
		}
		expect(connections).toBe(2);
		expect(closed).toContain(1);
		expect(sentBodies).toHaveLength(2);
		expect(sentBodies[1].previous_response_id).toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("falls back to SSE when a websocket is idle before the first event", async () => {
		vi.useFakeTimers();
		const token = mockToken();
		const sentBodies: unknown[] = [];
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data));
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		});

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-idle-before-start",
			transport: "auto",
			timeoutMs: 50,
		}).result();

		await vi.advanceTimersByTimeAsync(0);
		expect(sentBodies).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(50);

		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getOpenAICodexWebSocketDebugStats("ws-idle-before-start")).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 1,
			websocketFallbackActive: true,
		});
		const next = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-idle-before-start",
			transport: "auto",
			timeoutMs: 50,
		}).result();
		expect(next.stopReason).toBe("stop");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(sentBodies).toHaveLength(1);
	});

	it("errors when a websocket is idle after the stream started", async () => {
		vi.useFakeTimers();
		const token = mockToken();

		const fetchMock = vi.fn(async () => new Response("unexpected fetch", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(): void {
				queueMicrotask(() => {
					this.dispatch("message", {
						data: JSON.stringify({
							type: "response.output_item.added",
							item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
						}),
					});
				});
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		});

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "auto",
			timeoutMs: 50,
		}).result();

		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(50);

		const result = await resultPromise;
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("WebSocket idle timeout after 50ms");
		expect(result.durationMs).toBe(50);
		expect(result.streamTiming).toEqual({ lastEventMs: 0, terminal: "interrupted" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("opens a fresh cached websocket before the backend connection age limit", async () => {
		vi.useFakeTimers();
		const startedAt = new Date("2026-07-03T00:00:00Z");
		vi.setSystemTime(startedAt);
		const token = mockToken();
		const sentConnectionIds: number[] = [];
		let connections = 0;

		class MockWebSocket {
			static OPEN = 1;
			static CLOSED = 3;
			readyState = MockWebSocket.OPEN;
			private readonly connectionId = ++connections;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(): void {
				sentConnectionIds.push(this.connectionId);
				const responseId = `resp_${this.connectionId}`;
				queueMicrotask(() => {
					this.dispatch("message", {
						data: JSON.stringify({
							type: "response.completed",
							response: {
								id: responseId,
								status: "completed",
								usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
							},
						}),
					});
				});
			}

			close(): void {
				this.readyState = MockWebSocket.CLOSED;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const sessionId = "aged-ws-session";
		const firstContext = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		});

		const first = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId,
			transport: "websocket-cached",
		}).result();
		vi.setSystemTime(new Date(startedAt.getTime() + 46 * 60 * 1000));
		const secondContext = normalizeContext({
			messages: [...firstContext.messages, first, { role: "user", content: "Now finish", timestamp: 2 }],
		});

		await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId,
			transport: "websocket-cached",
		}).result();

		expect(connections).toBe(2);
		expect(sentConnectionIds).toEqual([1, 2]);
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({
			connectionsCreated: 2,
			connectionsReused: 0,
		});
	});

	describe("cached websocket occupancy", () => {
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const firstContext = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		});
		const continueContext = (first: AssistantMessage) =>
			normalizeContext({
				messages: [...firstContext.messages, first, { role: "user", content: "Now finish", timestamp: 2 }],
			});
		const cachedOptions = (sessionId: string) => ({
			apiKey: mockToken(),
			sessionId,
			transport: "websocket-cached" as const,
			fetch: vi.fn<typeof fetch>(async () => new Response("unexpected SSE fallback", { status: 500 })),
		});

		// Socket N answers its Kth request with response `resp_N_K`. After holdNextResponse(), the next
		// answer waits for respondHeld().
		function stubCodexWebSockets() {
			const sockets: CodexTestSocket[] = [];
			const held: (() => void)[] = [];
			let holdNext = false;
			class CodexTestSocket extends EventTarget {
				readyState = 1;
				readonly requests: { previous_response_id?: string }[] = [];
				readonly closeReasons: (string | undefined)[] = [];
				private readonly id: number;

				constructor() {
					super();
					this.id = sockets.push(this);
					queueMicrotask(() => this.dispatchEvent(new Event("open")));
				}

				send(data: string): void {
					this.requests.push(JSON.parse(data) as { previous_response_id?: string });
					const response = {
						id: `resp_${this.id}_${this.requests.length}`,
						status: "completed",
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					};
					const answer = () =>
						this.dispatchEvent(
							new MessageEvent("message", { data: JSON.stringify({ type: "response.completed", response }) }),
						);
					if (holdNext) held.push(answer);
					else queueMicrotask(answer);
					holdNext = false;
				}

				close(_code?: number, reason?: string): void {
					this.closeReasons.push(reason);
					this.readyState = 3;
				}
			}
			vi.stubGlobal("WebSocket", CodexTestSocket);
			return {
				sockets,
				holdNextResponse: () => {
					holdNext = true;
				},
				respondHeld: () => {
					for (const answer of held.splice(0)) answer();
				},
			};
		}

		it.each([
			{
				scope: "workspace members",
				first: mockToken("work", "alice"),
				other: mockToken("work", "bob"),
				back: mockToken("work", "alice", "refreshed"),
			},
			{
				scope: "credentials without a member claim",
				first: mockToken("work", null),
				other: mockToken("work", null, "other"),
				back: mockToken("work", null),
			},
		])("isolates sockets and continuations across $scope", async ({ first, other, back }) => {
			const server = stubCodexWebSockets();
			const options = cachedOptions("shared-workspace");
			const reply = await streamOpenAICodexResponses(model, firstContext, { ...options, apiKey: first }).result();
			const context = continueContext(reply);
			await streamOpenAICodexResponses(model, context, { ...options, apiKey: other }).result();
			await streamOpenAICodexResponses(model, context, { ...options, apiKey: back }).result();

			expect(server.sockets.map((socket) => socket.requests.map((request) => request.previous_response_id))).toEqual(
				[[undefined, "resp_1_1"], [undefined]],
			);
			expect(options.fetch).not.toHaveBeenCalled();
		});

		it("gives a concurrent request its own one-shot websocket while the cached one is leased", async () => {
			const server = stubCodexWebSockets();
			const options = cachedOptions("leased-ws");
			server.holdNextResponse();
			const leased = streamOpenAICodexResponses(model, firstContext, options).result();
			await vi.waitFor(() => expect(server.sockets[0]?.requests).toHaveLength(1));

			const concurrent = await streamOpenAICodexResponses(model, firstContext, options).result();
			server.respondHeld();
			const first = await leased;
			await streamOpenAICodexResponses(model, continueContext(first), options).result();

			const [cached, oneShot] = server.sockets;
			expect(concurrent.stopReason).toBe("stop");
			expect(server.sockets).toHaveLength(2);
			expect(oneShot.requests.map((request) => request.previous_response_id)).toEqual([undefined]);
			expect(oneShot.closeReasons).toEqual(["done"]);
			expect(cached.requests.map((request) => request.previous_response_id)).toEqual([undefined, "resp_1_1"]);
			expect(cached.closeReasons).toEqual([]);
			expect(options.fetch).not.toHaveBeenCalled();
		});

		it("reuses a healthy lease while a failed concurrent handshake is cooling down", async () => {
			const server = stubCodexWebSockets();
			const options = { ...cachedOptions("leased-ws-cooldown"), maxRetries: 0 };
			options.fetch.mockImplementation(
				async () =>
					new Response(buildSSEPayload({ status: "completed" }), {
						headers: { "content-type": "text/event-stream" },
					}),
			);
			server.holdNextResponse();
			const leased = streamOpenAICodexResponses(model, firstContext, options).result();
			await vi.waitFor(() => expect(server.sockets[0]?.requests).toHaveLength(1));
			const failedOpen = vi.fn(() => {
				throw new Error("WebSocket connection failed");
			});
			vi.stubGlobal("WebSocket", failedOpen);
			try {
				for (let i = 0; i < 2; i++) {
					const result = await streamOpenAICodexResponses(model, firstContext, options).result();
					expect(result.stopReason).toBe("stop");
				}
			} finally {
				server.respondHeld();
			}
			const first = await leased;
			await streamOpenAICodexResponses(model, continueContext(first), options).result();
			expect(failedOpen).toHaveBeenCalledOnce();
			expect(server.sockets[0].requests.map((request) => request.previous_response_id)).toEqual([
				undefined,
				"resp_1_1",
			]);
			expect(options.fetch).toHaveBeenCalledTimes(2);
		});

		it.each(["aborted while leased", "closed by the server while idle"] as const)(
			"replaces a cached websocket %s with a full-context connection",
			async (ending) => {
				const server = stubCodexWebSockets();
				const options = cachedOptions(`replaced-ws-${ending}`);
				const first = await streamOpenAICodexResponses(model, firstContext, options).result();
				const [cached] = server.sockets;
				if (ending === "aborted while leased") {
					const controller = new AbortController();
					server.holdNextResponse();
					const aborted = streamOpenAICodexResponses(model, continueContext(first), {
						...options,
						signal: controller.signal,
					}).result();
					await vi.waitFor(() => expect(cached.requests).toHaveLength(2));
					controller.abort();
					expect((await aborted).stopReason).toBe("aborted");
				} else {
					// The server closed the connection while no request was using it.
					cached.readyState = 3;
				}
				const result = await streamOpenAICodexResponses(model, continueContext(first), options).result();

				expect(result.stopReason).toBe("stop");
				expect(cached.closeReasons).toEqual(["done"]);
				expect(server.sockets).toHaveLength(2);
				expect(server.sockets[1].requests.map((request) => request.previous_response_id)).toEqual([undefined]);
				expect(options.fetch).not.toHaveBeenCalled();
			},
		);

		it.each(["idle expiry", "session cleanup"] as const)(
			"keeps a reused cached websocket open past its earlier idle deadline, then closes it on %s",
			async (closure) => {
				vi.useFakeTimers();
				const server = stubCodexWebSockets();
				const options = cachedOptions(`idle-ws-${closure}`);
				const first = await streamOpenAICodexResponses(model, firstContext, options).result();
				const [cached] = server.sockets;

				// Reuse four minutes into the five-minute idle window and hold the request past its end.
				await vi.advanceTimersByTimeAsync(4 * 60_000);
				server.holdNextResponse();
				const leased = streamOpenAICodexResponses(model, continueContext(first), options).result();
				await vi.advanceTimersByTimeAsync(2 * 60_000);
				expect(cached.requests.map((request) => request.previous_response_id)).toEqual([undefined, "resp_1_1"]);
				expect(cached.closeReasons).toEqual([]);
				server.respondHeld();
				expect((await leased).stopReason).toBe("stop");

				if (closure === "idle expiry") await vi.advanceTimersByTimeAsync(5 * 60_000);
				else cleanupSessionResources(options.sessionId);
				expect(cached.closeReasons).toEqual([closure === "idle expiry" ? "idle_timeout" : "debug_close"]);
				// No expiry timer is left to keep the process alive.
				expect(vi.getTimerCount()).toBe(0);
				expect(options.fetch).not.toHaveBeenCalled();
			},
		);
	});

	// Regressions for #12269 and #12444.
	it("IMP-135: sends cached WebSocket deltas without cloning the serialized reply", async () => {
		const token = mockToken();
		const clone = vi.spyOn(globalThis, "structuredClone");
		const sentBodies: Array<{
			input: unknown[];
			previous_response_id?: string;
			reasoning?: unknown;
			max_output_tokens?: number;
		}> = [];

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				const listeners = this.listeners.get(type) ?? new Set();
				listeners.add(listener);
				this.listeners.set(type, listeners);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data));
				const responseId = `resp_${sentBodies.length}`;
				const item = {
					type: "message",
					id: `msg_${sentBodies.length}`,
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "OK" }],
				};
				const events = [
					{ type: "response.created", response: { id: responseId } },
					{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
					{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
					{ type: "response.output_text.delta", delta: "OK" },
					{ type: "response.output_item.done", item },
					{
						type: "response.completed",
						response: {
							id: responseId,
							status: "completed",
							usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
						},
					},
				];
				queueMicrotask(() => {
					for (const event of events) this.dispatch("message", { data: JSON.stringify(event) });
				});
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) listener(event);
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model = buildCodexModel("gpt-6.2-sol", { supportsMidConvoEffort: true });
		const sessionId = "session-effort-deltas";
		const messages: Context["messages"] = [];
		for (const [turn, reasoningEffort] of (["low", "high", "high"] as const).entries()) {
			messages.push({ role: "user", content: `Turn ${turn + 1}`, timestamp: turn });
			const reply = await streamOpenAICodexResponses(model, normalizeContext({ messages }), {
				apiKey: token,
				sessionId,
				transport: "websocket-cached",
				reasoningEffort,
				maxTokens: 1024 - turn * 128,
			}).result();
			messages.push(reply);
		}

		expect(sentBodies.map((body) => body.reasoning)).toEqual([
			{ effort: "low", summary: "auto" },
			{ effort: "low", summary: "auto" },
			{ effort: "low", summary: "auto" },
		]);
		expect(sentBodies.map((body) => body.previous_response_id)).toEqual([undefined, "resp_1", "resp_2"]);
		expect(sentBodies.map((body) => body.max_output_tokens)).toEqual([1024, 896, 768]);
		expect(sentBodies.map((body) => summarizeInput(body as Record<string, unknown>))).toEqual([
			["user"],
			["user", "configuration_update:high"],
			["user"],
		]);
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({ fullContextRequests: 1, deltaRequests: 2 });
		expect(clone).not.toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: "msg_1" })]));
	});

	it.each([false, true])("sends cached deltas with retained-payload mutation: %s", async (mutatePayload) => {
		const token = mockToken();
		const sentBodies: unknown[] = [];
		let retainedPayload: Record<string, unknown> | undefined;

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data));
				const responseId = `resp_${sentBodies.length}`;
				const outputEvents =
					sentBodies.length === 1
						? [
								{
									type: "response.output_item.added",
									item: {
										type: "custom_tool_call",
										id: "ctc_1",
										call_id: "call_1",
										name: "sample_tool",
										input: "",
									},
								},
								{ type: "response.custom_tool_call_input.delta", item_id: "ctc_1", delta: "abc" },
								{ type: "response.custom_tool_call_input.done", item_id: "ctc_1", input: "abc" },
								{
									type: "response.output_item.done",
									item: {
										type: "custom_tool_call",
										id: "ctc_1",
										call_id: "call_1",
										name: "sample_tool",
										input: "abc",
									},
								},
							]
						: [];
				const events = [
					{ type: "response.created", response: { id: responseId } },
					...outputEvents,
					{
						type: "response.completed",
						response: {
							id: responseId,
							status: "completed",
							usage: {
								input_tokens: 5,
								output_tokens: 3,
								total_tokens: 8,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				];
				queueMicrotask(() => {
					for (const event of events) {
						this.dispatch("message", { data: JSON.stringify(event) });
					}
				});
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
			compat: { supportsOpenAIGrammarTools: true },
		};
		const firstContext: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Use the tool", timestamp: 1 }],
			tools: [
				{
					name: "sample_tool",
					description: "Sample tool",
					parameters: Type.Object({ payload: Type.String() }),
					constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /[a-z]+/" } },
				},
			],
		};

		const first = await streamOpenAICodexResponses(model, normalizeContext(firstContext), {
			apiKey: token,
			sessionId: "session-1",
			transport: "websocket-cached",
			onPayload: (payload) => {
				retainedPayload = payload as Record<string, unknown>;
			},
		}).result();
		if (mutatePayload && retainedPayload) retainedPayload.instructions = "changed after dispatch";

		const secondContext = normalizeContext({
			...firstContext,
			messages: [
				...firstContext.messages,
				first,
				{
					role: "toolResult",
					toolCallId: "call_1|ctc_1",
					toolName: "sample_tool",
					content: [{ type: "text", text: "real result" }],
					isError: false,
					timestamp: 2,
				},
				{ role: "user", content: "Now finish", timestamp: 3 },
			],
		});
		await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "session-1",
			transport: "websocket-cached",
		}).result();

		expect(sentBodies).toHaveLength(2);
		const firstBody = sentBodies[0] as { input: unknown[]; previous_response_id?: string; store?: boolean };
		const secondBody = sentBodies[1] as { input: unknown[]; previous_response_id?: string; store?: boolean };
		expect(firstBody.store).toBe(false);
		expect(firstBody.previous_response_id).toBeUndefined();
		expect(firstBody.input).toEqual([
			{ role: "developer", content: "You are a helpful assistant." },
			{ role: "user", content: [{ type: "input_text", text: "Use the tool" }] },
		]);
		expect(secondBody.store).toBe(false);
		expect(secondBody.previous_response_id).toBe("resp_1");
		expect(secondBody.input).toEqual([
			{ type: "custom_tool_call_output", call_id: "call_1", output: "real result" },
			{ role: "user", content: [{ type: "input_text", text: "Now finish" }] },
		]);
		expect(getOpenAICodexWebSocketDebugStats("session-1")).toMatchObject({
			requests: 2,
			connectionsCreated: 1,
			connectionsReused: 1,
			cachedContextRequests: 2,
			storeTrueRequests: 0,
			fullContextRequests: 1,
			deltaRequests: 1,
			lastDeltaInputItems: 2,
			lastPreviousResponseId: "resp_1",
		});
	});

	it.each(["websocket", "sse"] as const)(
		"recovers a missing cached websocket continuation via %s",
		async (recoveryTransport) => {
			const token = mockToken();
			const sessionId = `missing-continuation-${recoveryTransport}`;
			const encoder = new TextEncoder();
			const fetchMock = vi.fn(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
								controller.close();
							},
						}),
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			);
			vi.stubGlobal("fetch", fetchMock);
			const sentBodies: Array<{
				connectionId: number;
				input: unknown[];
				previous_response_id?: string;
			}> = [];
			let connections = 0;

			class MockWebSocket {
				static OPEN = 1;
				static CLOSED = 3;
				readyState = MockWebSocket.OPEN;
				private readonly connectionId = ++connections;
				private listeners = new Map<string, Set<(event: unknown) => void>>();

				constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
					queueMicrotask(() => this.dispatch("open", {}));
				}

				addEventListener(type: string, listener: (event: unknown) => void): void {
					let listeners = this.listeners.get(type);
					if (!listeners) {
						listeners = new Set();
						this.listeners.set(type, listeners);
					}
					listeners.add(listener);
				}

				removeEventListener(type: string, listener: (event: unknown) => void): void {
					this.listeners.get(type)?.delete(listener);
				}

				send(data: string): void {
					const body = JSON.parse(data) as { input: unknown[]; previous_response_id?: string };
					sentBodies.push({ ...body, connectionId: this.connectionId });
					if (sentBodies.length === 2) {
						this.dispatchEvents([
							{
								type: "codex.rate_limits",
								plan_type: "plus",
								rate_limits: {
									allowed: true,
									limit_reached: false,
									primary: {
										used_percent: 7,
										window_minutes: 10080,
										reset_after_seconds: 556112,
										reset_at: 1785269351,
									},
									secondary: null,
								},
								code_review_rate_limits: null,
								additional_rate_limits: null,
								credits: { has_credits: false, unlimited: false, balance: "0" },
								promo: null,
							},
							{
								type: "error",
								status: 400,
								error: {
									code: "previous_response_not_found",
									message: "Previous response with id 'resp_1' not found.",
									param: "previous_response_id",
								},
							},
						]);
						return;
					}
					if (sentBodies.length === 3 && recoveryTransport === "sse") {
						queueMicrotask(() => this.dispatch("error", { message: "retry websocket failed" }));
						return;
					}

					const response =
						sentBodies.length === 1
							? { responseId: "resp_1", messageId: "msg_1", text: "Hello" }
							: { responseId: "resp_2", messageId: "msg_2", text: "Recovered" };
					this.dispatchEvents([
						{ type: "response.created", response: { id: response.responseId } },
						{
							type: "response.output_item.added",
							output_index: 0,
							item: {
								type: "message",
								id: response.messageId,
								role: "assistant",
								status: "in_progress",
								content: [],
							},
						},
						{
							type: "response.output_item.done",
							output_index: 0,
							item: {
								type: "message",
								id: response.messageId,
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: response.text }],
							},
						},
						{
							type: "response.completed",
							response: {
								id: response.responseId,
								status: "completed",
								usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
							},
						},
					]);
				}

				close(): void {
					this.readyState = MockWebSocket.CLOSED;
				}

				private dispatchEvents(events: unknown[]): void {
					queueMicrotask(() => {
						for (const event of events) {
							this.dispatch("message", { data: JSON.stringify(event) });
						}
					});
				}

				private dispatch(type: string, event: unknown): void {
					for (const listener of this.listeners.get(type) ?? []) {
						listener(event);
					}
				}
			}

			vi.stubGlobal("WebSocket", MockWebSocket);

			const model: Model<"openai-codex-responses"> = {
				id: "gpt-5.1-codex",
				name: "GPT-5.1 Codex",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400000,
				maxTokens: 128000,
			};
			const firstContext = normalizeContext({
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
			});

			const first = await streamOpenAICodexResponses(model, firstContext, {
				apiKey: token,
				sessionId,
				transport: "websocket-cached",
			}).result();
			const secondContext = normalizeContext({
				messages: [...firstContext.messages, first, { role: "user", content: "Now finish", timestamp: 2 }],
			});
			const eventTypes: string[] = [];
			const secondStream = streamOpenAICodexResponses(model, secondContext, {
				apiKey: token,
				sessionId,
				transport: "websocket-cached",
			});
			for await (const event of secondStream) {
				eventTypes.push(event.type);
			}
			const second = await secondStream.result();

			expect(second.stopReason).toBe("stop");
			expect(second.content.find((content) => content.type === "text")?.text).toBe(
				recoveryTransport === "sse" ? "Hello" : "Recovered",
			);
			expect(eventTypes.filter((type) => type === "start")).toHaveLength(1);
			expect(eventTypes).not.toContain("error");
			expect(connections).toBe(2);
			expect(sentBodies).toHaveLength(3);
			expect(sentBodies.map((body) => body.connectionId)).toEqual([1, 1, 2]);
			expect(sentBodies[1].previous_response_id).toBe("resp_1");
			expect(sentBodies[1].input).toEqual([{ role: "user", content: [{ type: "input_text", text: "Now finish" }] }]);
			expect(sentBodies[2].previous_response_id).toBeUndefined();
			expect(sentBodies[2].input).toHaveLength(4);
			expect(sentBodies[2].input.at(-1)).toEqual({
				role: "user",
				content: [{ type: "input_text", text: "Now finish" }],
			});
			expect(fetchMock).toHaveBeenCalledTimes(recoveryTransport === "sse" ? 1 : 0);
			expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({
				requests: 3,
				connectionsCreated: 2,
				connectionsReused: 1,
				fullContextRequests: 2,
				deltaRequests: 1,
				websocketFailures: recoveryTransport === "sse" ? 1 : 0,
				sseFallbacks: recoveryTransport === "sse" ? 1 : 0,
			});
		},
	);

	it.each([
		["retry-after-ms", () => ({ "content-type": "application/json", "retry-after-ms": "1500" }), 1500],
		["retry-after seconds", () => ({ "content-type": "application/json", "retry-after": "60" }), 60_000],
		[
			"retry-after HTTP date",
			() => ({ "content-type": "application/json", "retry-after": new Date(Date.now() + 45_000).toUTCString() }),
			45_000,
		],
	] as const)("uses %s for SSE retries", async (_name, makeHeaders, expectedDelay) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-05-13T00:00:00Z"));
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const firstResponse = Promise.withResolvers<void>();
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });
		let codexRequests = 0;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			codexRequests++;
			if (codexRequests === 1) {
				return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "rate limited" } }), {
					status: 429,
					headers: makeHeaders(),
				});
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			maxRetries: 1,
			onResponse: () => firstResponse.resolve(),
		}).result();
		await firstResponse.promise;
		await vi.advanceTimersByTimeAsync(0);
		expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), expectedDelay);

		await vi.advanceTimersToNextTimerAsync();
		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(codexRequests).toBe(2);
	});

	it.each([429, 503])("fails immediately when a %i retry delay exceeds the limit", async (status) => {
		const token = mockToken();
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ error: { code: "temporarily_unavailable", message: "retry later" } }), {
					status,
					headers: { "content-type": "application/json", "retry-after": "2" },
				}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			maxRetries: 3,
			maxRetryDelayMs: 1000,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Server requested 2s retry delay (max: 1s)");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("stops waiting for queued zstd work on abort without dispatching the request", async () => {
		const entered = Promise.withResolvers<void>();
		const controller = new AbortController();
		const fetch = vi.fn<typeof globalThis.fetch>();
		let finish!: () => void;
		vi.spyOn(process.getBuiltinModule("node:zlib"), "zstdCompress").mockImplementation(
			(_body, _options, callback) => {
				finish = () => callback(null, Buffer.from("late result"));
				entered.resolve();
			},
		);
		const result = streamOpenAICodexResponses(buildCodexModel("test"), normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			signal: controller.signal,
			fetch,
		}).result();
		await entered.promise;
		controller.abort();
		try {
			expect(await result).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			finish();
		}
	});

	it.each([
		"",
		"   ",
		"https://chatgpt.com/backend-api",
		"https://chatgpt.com/backend-api/",
		"https://chatgpt.com/backend-api/codex",
		"https://chatgpt.com/backend-api/codex/",
		"https://chatgpt.com/backend-api/codex/responses",
		"https://chatgpt.com/backend-api/codex/responses/",
	])("zstd-compresses SSE request bodies for canonical endpoint %j", async (baseUrl) => {
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });

		let capturedEncoding: string | null = null;
		let capturedBody: Uint8Array | string | undefined;

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			const headers = init?.headers instanceof Headers ? init.headers : undefined;
			capturedEncoding = headers?.get("content-encoding") ?? null;
			capturedBody = init?.body as Uint8Array | string | undefined;
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const largeText = "compress me ".repeat(400);
		await streamOpenAICodexResponses(
			model,
			normalizeContext({
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: largeText, timestamp: 1 }],
			}),
			{ apiKey: token, transport: "sse" },
		).result();

		expect(capturedEncoding).toBe("zstd");
		expect(capturedBody).toBeInstanceOf(Uint8Array);
		const decoded = JSON.parse(Buffer.from(zstdDecompressSync(capturedBody as Uint8Array)).toString("utf8")) as {
			input: Array<{ role: string; content: string | Array<{ text: string }> }>;
		};
		expect(decoded.input[0]).toEqual({ role: "developer", content: "You are a helpful assistant." });
		expect((decoded.input[1].content as Array<{ text: string }>)[0].text).toBe(largeText);

		capturedEncoding = null;
		capturedBody = undefined;
		await streamOpenAICodexResponses(
			model,
			normalizeContext({
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			}),
			{ apiKey: token, transport: "sse" },
		).result();

		expect(capturedEncoding).toBe("zstd");
		expect(capturedBody).toBeInstanceOf(Uint8Array);
	});

	describe.each(["sse", "auto"] as const)("request compression with %s transport", (transport) => {
		it.each([
			["https://proxy.example.test/backend-api", "https://proxy.example.test/backend-api/codex/responses"],
			["/proxy/backend-api", "/proxy/backend-api/codex/responses"],
			["http://chatgpt.com/backend-api", "http://chatgpt.com/backend-api/codex/responses"],
			["https://chatgpt.com/custom", "https://chatgpt.com/custom/codex/responses"],
			["https://api.openai.com/v1", "https://api.openai.com/v1/codex/responses"],
		])("does not assume request compression support for %s", async (baseUrl, expectedUrl) => {
			// Exercise both direct SSE and the supported fallback when WebSockets are unavailable.
			vi.stubGlobal("WebSocket", undefined);
			const fetchMock = vi.fn<typeof fetch>(
				async () =>
					new Response(buildSSEPayload({ status: "completed" }), {
						headers: { "content-type": "text/event-stream" },
					}),
			);
			const model: Model<"openai-codex-responses"> = {
				id: "gpt-5.1-codex",
				name: "GPT-5.1 Codex",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl,
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400000,
				maxTokens: 128000,
			};
			const context = normalizeContext({
				messages: [{ role: "user", content: "compress me ".repeat(400), timestamp: 1 }],
			});
			let payload: unknown;
			const result = await streamOpenAICodexResponses(model, context, {
				apiKey: mockToken(),
				transport,
				sessionId: "custom-endpoint-compression",
				fetch: fetchMock,
				onPayload: (body) => {
					payload = body;
				},
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [url, init] = fetchMock.mock.calls[0];
			expect(url).toBe(expectedUrl);
			expect(init?.body).toBe(JSON.stringify(payload));
			expect(new Headers(init?.headers).get("content-encoding")).toBeNull();
			if (transport === "auto") {
				expect(getOpenAICodexWebSocketDebugStats("custom-endpoint-compression")).toMatchObject({
					websocketFailures: 1,
					sseFallbacks: 1,
					websocketFallbackActive: true,
				});
			}
		});
	});

	it("uses exponential backoff across repeated SSE retries without retry headers", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-05-13T00:00:00Z"));
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const firstResponse = Promise.withResolvers<void>();
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });
		let codexRequests = 0;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			codexRequests++;
			if (codexRequests <= 3) {
				return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "rate limited" } }), {
					status: 429,
					headers: { "content-type": "application/json" },
				});
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context = normalizeContext({
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		});

		const retryTimeoutDelays = () =>
			setTimeoutSpy.mock.calls
				.map((call) => call[1])
				.filter((delay): delay is number => delay === 1000 || delay === 2000 || delay === 4000);

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			maxRetries: 3,
			onResponse: () => firstResponse.resolve(),
		}).result();
		await firstResponse.promise;
		await vi.advanceTimersByTimeAsync(0);
		expect(retryTimeoutDelays()).toEqual([1000]);

		await vi.advanceTimersToNextTimerAsync();
		expect(retryTimeoutDelays()).toEqual([1000, 2000]);

		await vi.advanceTimersToNextTimerAsync();
		expect(retryTimeoutDelays()).toEqual([1000, 2000, 4000]);

		await vi.advanceTimersToNextTimerAsync();
		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(codexRequests).toBe(4);
	});

	it("sends the leading system prompt in input and omits top-level instructions", async () => {
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-6.2-astra",
			name: "GPT-6.2 Astra",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272000,
			maxTokens: 128000,
			compat: {
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
				supportsToolSearch: true,
			},
		};
		const capture = async (
			targetModel: Model<"openai-codex-responses">,
			context: ReturnType<typeof normalizeContext>,
		) => {
			let payload: Record<string, unknown> | undefined;
			const result = await streamOpenAICodexResponses(targetModel, context, {
				apiKey: mockToken(),
				transport: "sse",
				onPayload: (body) => {
					payload = structuredClone(body) as Record<string, unknown>;
					throw new Error("payload captured");
				},
			}).result();
			expect(result.errorMessage).toContain("payload captured");
			if (!payload) throw new Error("Expected payload");
			return payload;
		};

		const initialTools = [
			{
				name: "read_file",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
			},
		];
		const turn1 = await capture(
			model,
			normalizeContext({
				systemPrompt: "Follow every workspace rule.",
				tools: initialTools,
				messages: [{ role: "user", content: "First question", timestamp: 1 }],
			}),
		);
		expect(turn1).not.toHaveProperty("instructions");
		expect(turn1.input).toEqual([
			{
				type: "additional_tools",
				role: "developer",
				tools: [
					{
						type: "function",
						name: "read_file",
						description: "Read a file",
						parameters: Type.Object({ path: Type.String() }),
						strict: null,
					},
				],
			},
			{ role: "developer", content: "Follow every workspace rule." },
			{ role: "user", content: [{ type: "input_text", text: "First question" }] },
		]);

		const noSystem = await capture(
			model,
			normalizeContext({
				messages: [{ role: "user", content: "No system prompt", timestamp: 2 }],
			}),
		);
		expect(noSystem).not.toHaveProperty("instructions");
		expect(noSystem.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "No system prompt" }] }]);

		const nonReasoning = await capture(
			{ ...model, reasoning: false },
			normalizeContext({
				systemPrompt: "Use system role.",
				messages: [{ role: "user", content: "Hello", timestamp: 3 }],
			}),
		);
		expect(nonReasoning).not.toHaveProperty("instructions");
		expect(nonReasoning.input).toEqual([
			{ role: "system", content: "Use system role." },
			{ role: "user", content: [{ type: "input_text", text: "Hello" }] },
		]);
	});

	it.each([
		{
			name: "dropped final closing brace at EOF",
			trailingFrame: 'data: {"type":"response.output_text.delta","delta":"hello"',
		},
		{
			name: "truncated JSON object at EOF",
			trailingFrame: 'data: {"type":"response.output_text.delta","delta":',
		},
	])(
		"discards incomplete trailing Codex SSE frames at EOF and surfaces retryable missing-terminal-event error ($name)",
		async ({ trailingFrame }) => {
			const model: Model<"openai-codex-responses"> = {
				id: "test",
				name: "test",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 10000,
				maxTokens: 1000,
			};
			const prefix = `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_1" } })}\n\n`;
			const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
				apiKey: mockToken(),
				transport: "sse",
				fetch: async () => new Response(`${prefix}${trailingFrame}`),
			}).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe("OpenAI Responses stream ended before a terminal response event");
		},
	);

	it("still processes a valid complete terminal Codex SSE frame missing its trailing blank line (#9047)", async () => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const terminal = {
			type: "response.completed",
			response: {
				id: "resp_ok",
				status: "completed",
				output: [],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(`data: ${JSON.stringify(terminal)}`),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
	});

	it("keeps blank-line-terminated malformed Codex SSE JSON as a non-retryable protocol error", async () => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response("data: <html>\n\n"),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/^Invalid Codex SSE JSON:/);
	});

	it("rejects a valid JSON SSE frame that is not an object", async () => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response("data: null\n\n"),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Invalid Codex SSE event: expected a JSON object");
	});

	it("ignores malformed Codex error envelope fields instead of throwing or rendering NaN", async () => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () =>
				new Response(
					JSON.stringify({
						error: {
							code: "usage_limit_reached",
							plan_type: 123,
							message: 42,
							resets_at: "not-a-number",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("You have hit your ChatGPT usage limit.");
	});

	it("cancels the unread Codex body when an onResponse hook rejects", async () => {
		const cancel = vi.fn();
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(new ReadableStream({ cancel })),
			onResponse: async () => {
				throw new Error("hook rejected");
			},
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("hook rejected");
		expect(cancel).toHaveBeenCalledOnce();
	});

	it.each([
		{
			name: "response.incomplete without status and max_output_tokens reason",
			event: { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } },
			stopReason: "length",
			rawStopReason: "incomplete.max_output_tokens",
		},
		{
			name: "response.incomplete with unknown status and content_filter reason",
			event: {
				type: "response.incomplete",
				response: { status: "paused", incomplete_details: { reason: "content_filter" } },
			},
			stopReason: "error",
			rawStopReason: "paused.content_filter",
		},
		{
			name: "response.done without status",
			event: { type: "response.done", response: {} },
			stopReason: "error",
			rawStopReason: undefined,
		},
		{
			name: "response.done with unrecognized status",
			event: { type: "response.done", response: { status: "expired" } },
			stopReason: "error",
			rawStopReason: "expired",
		},
		{
			name: "response.completed with unrecognized status",
			event: { type: "response.completed", response: { status: "custom_terminal" } },
			stopReason: "error",
			rawStopReason: "custom_terminal",
		},
	] as const)("handles Codex terminal status edge case: $name", async ({ event, stopReason, rawStopReason }) => {
		const model: Model<"openai-codex-responses"> = {
			id: "test",
			name: "test",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 1000,
		};
		const result = await streamOpenAICodexResponses(model, normalizeContext({ messages: [] }), {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(`data: ${JSON.stringify(event)}\n\n`),
		}).result();

		expect(result.stopReason).toBe(stopReason);
		expect(result.rawStopReason).toBe(rawStopReason);
	});
});
