import { describe, expect, it, vi } from "vitest";
import { stream as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import type { FetchFunction, StreamOptions } from "../src/types.ts";
import { formatUserAgent } from "../src/utils/identity.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	buildCodexModel,
	buildSSEPayload,
	completedSSE,
	mockToken,
	sseFrames,
	textEvents,
} from "./openai-codex-stream-fixtures.ts";

const customEndpoint = { baseUrl: "https://example.test", reasoning: false };
const emptyContext = normalizeContext({ messages: [] });
const context = normalizeContext({
	systemPrompt: "You are a helpful assistant.",
	messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
});

describe("openai-codex SSE events", () => {
	it.each([undefined, 0, 4])(
		"uses the first terminal event's usage when a later one reports different cached tokens: %s",
		async (cached) => {
			const model = buildCodexModel("test", customEndpoint);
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
			const result = await streamOpenAICodexResponses(model, emptyContext, {
				apiKey: mockToken(),
				transport: "sse",
				fetch: async () => new Response(sseFrames(terminal(cached), terminal(19))),
			}).result();
			expect(result.usage).toMatchObject({ input: 20 - (cached ?? 0), cacheRead: cached ?? 0, output: 7 });
		},
	);

	it("preserves failed terminal usage and provider error codes", async () => {
		const model = buildCodexModel("test", {
			...customEndpoint,
			cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
		});
		const event = {
			type: "response.failed",
			response: {
				id: "failed",
				status: "failed",
				error: { code: "server_error", message: "boom" },
				usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27, input_tokens_details: { cached_tokens: 2 } },
			},
		};
		const result = await streamOpenAICodexResponses(model, emptyContext, {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(sseFrames(event)),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("server_error: boom");
		expect(result.responseId).toBe("failed");
		expect(result.usage).toMatchObject({ input: 18, output: 7, cacheRead: 2, totalTokens: 27 });
		expect(result.usage.cost.total).toBeGreaterThan(0);
	});

	it("falls back cleanly when a response.failed event omits response", async () => {
		const model = buildCodexModel("test", customEndpoint);
		const result = await streamOpenAICodexResponses(model, emptyContext, {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(sseFrames({ type: "response.failed" })),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Codex response failed");
	});

	it.each([
		[{ type: "error", code: "server_error", message: "boom" }, "Codex error: boom"],
		[{ type: "error", code: "server_error" }, "Codex error: server_error"],
	])("does not double-prefix Codex stream error events: %j", async (event, expectedMessage) => {
		const model = buildCodexModel("test", customEndpoint);
		const result = await streamOpenAICodexResponses(model, emptyContext, {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(sseFrames(event)),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(expectedMessage);
	});

	it("streams SSE responses and forwards raw provider events", async () => {
		const apiKey = mockToken("acc_test", null);
		const model = buildCodexModel();
		const fetch = vi.fn<FetchFunction>(async () => completedSSE());
		const onProviderStreamEvent = vi.fn<NonNullable<StreamOptions["onProviderStreamEvent"]>>();
		const stream = streamOpenAICodexResponses(model, context, {
			apiKey,
			transport: "sse",
			fetch,
			onProviderStreamEvent,
		});
		const eventTypes: string[] = [];

		for await (const event of stream) {
			eventTypes.push(event.type);
		}

		const result = await stream.result();
		expect(eventTypes).toContain("text_delta");
		expect(eventTypes.at(-1)).toBe("done");
		expect(result.content).toMatchObject([{ type: "text", text: "Hello" }]);
		expect(onProviderStreamEvent.mock.calls).toEqual(
			[
				"response.output_item.added",
				"response.content_part.added",
				"response.output_text.delta",
				"response.output_item.done",
				"response.completed",
			].map((type) => [expect.objectContaining({ type }), model]),
		);
		expect(fetch).toHaveBeenCalledOnce();
		const [[url, init]] = fetch.mock.calls;
		expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
		const headers = new Headers(init?.headers);
		expect(headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
		expect(headers.get("chatgpt-account-id")).toBe("acc_test");
		expect(headers.get("OpenAI-Beta")).toBe("responses=experimental");
		expect(headers.get("originator")).toBe("pi");
		expect(headers.get("User-Agent")).toBe(formatUserAgent({ client: "" }));
		expect(headers.get("accept")).toBe("text/event-stream");
		expect(headers.has("x-api-key")).toBe(false);
	});

	// Regression for #9047: a final frame can end at EOF rather than a blank line.
	it("processes a terminal SSE event without a trailing blank line", async () => {
		const result = await streamOpenAICodexResponses(buildCodexModel(), context, {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(buildSSEPayload().trimEnd()),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toMatchObject([{ type: "text", text: "Hello" }]);
	});

	it.each([
		{ status: "completed", stopReason: "stop", includeDone: true, endTurn: false },
		{ status: "incomplete", stopReason: "length", endTurn: undefined },
	] as const)("settles on response.$status while the SSE body is still open", async (testCase) => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(buildSSEPayload(testCase)));
			},
		});
		const result = await streamOpenAICodexResponses(buildCodexModel(), context, {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		}).result();
		expect(result.content).toMatchObject([{ type: "text", text: "Hello" }]);
		expect(result.stopReason).toBe(testCase.stopReason);
		expect(result.endTurn).toBe(testCase.endTurn);
	});

	it("aborts SSE body reads after response headers arrive", async () => {
		const abort = new AbortController();
		const initial = textEvents("one").slice(0, 3);
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(sseFrames(...initial)));
			},
			cancel,
		});
		const stream = streamOpenAICodexResponses(buildCodexModel(), context, {
			apiKey: mockToken(),
			transport: "sse",
			signal: abort.signal,
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		});
		const deltas: string[] = [];
		for await (const event of stream) {
			if (event.type !== "text_delta") {
				continue;
			}
			deltas.push(event.delta);
			abort.abort();
		}

		expect(await stream.result()).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
		expect(deltas).toEqual(["one"]);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it.each([
		["gpt-5.1-codex", "flex", 0.5],
		["gpt-5.1-codex", "priority", 2],
		["gpt-5.5", "flex", 0.5],
		["gpt-5.5", "priority", 2.5],
	] as const)("prices %s on the requested %s tier when Codex echoes default", async (id, serviceTier, multiplier) => {
		const result = await streamOpenAICodexResponses(
			buildCodexModel(id, { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }),
			context,
			{
				apiKey: mockToken(),
				serviceTier,
				transport: "sse",
				fetch: async () =>
					new Response(
						sseFrames({
							type: "response.completed",
							response: {
								status: "completed",
								service_tier: "default",
								usage: { input_tokens: 1000000, output_tokens: 1000000, total_tokens: 2000000 },
							},
						}),
					),
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.usage.cost).toMatchObject({ input: multiplier, output: 2 * multiplier, total: 3 * multiplier });
	});

	// PIF-488: a JSON parse error at offset 500 is not an HTTP 500.
	const truncatedDelta = `${'{"type":"response.output_text.delta","delta":"hello'.padEnd(499, "x")}"`;
	it.each([
		{
			name: "dropped final closing brace at EOF",
			trailingFrame: `data: ${truncatedDelta}`,
		},
		{
			name: "truncated JSON object at EOF",
			trailingFrame: 'data: {"type":"response.output_text.delta","delta":',
		},
	])(
		"discards incomplete trailing Codex SSE frames at EOF and surfaces retryable missing-terminal-event error ($name)",
		async ({ trailingFrame }) => {
			const model = buildCodexModel("test", customEndpoint);
			const prefix = sseFrames({ type: "response.created", response: { id: "resp_1" } });
			const result = await streamOpenAICodexResponses(model, emptyContext, {
				apiKey: mockToken(),
				transport: "sse",
				fetch: async () => new Response(`${prefix}${trailingFrame}`),
			}).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe("OpenAI Responses stream ended before a terminal response event");
			expect(isRetryableAssistantError(result)).toBe(true);
		},
	);

	it.each([
		{ name: "HTML", frame: "<html>", error: /^Invalid Codex SSE JSON:/ },
		{ name: "a missing closing brace", frame: truncatedDelta, error: /^Invalid Codex SSE JSON:/ },
		{ name: "non-object JSON", frame: "null", error: /Invalid Codex SSE event: expected a JSON object/ },
	])("rejects blank-line-terminated SSE with $name as a protocol error", async ({ frame, error }) => {
		const result = await streamOpenAICodexResponses(buildCodexModel("test", customEndpoint), emptyContext, {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(`data: ${frame}\n\n`),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(error);
		expect(isRetryableAssistantError(result)).toBe(false);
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
		const model = buildCodexModel("test", customEndpoint);
		const result = await streamOpenAICodexResponses(model, emptyContext, {
			apiKey: mockToken(),
			transport: "sse",
			fetch: async () => new Response(sseFrames(event)),
		}).result();

		expect(result.stopReason).toBe(stopReason);
		expect(result.rawStopReason).toBe(rawStopReason);
	});
});
