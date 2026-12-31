import { describe, expect, it, vi } from "vitest";
import { stream as streamGoogle, streamSimple as streamGoogleSimple } from "../src/api/google-generative-ai.ts";
import { convertMessages as convertGoogleMessages } from "../src/api/google-shared.ts";
import { stream as streamVertex } from "../src/api/google-vertex.ts";
import type { Api, AssistantMessageEvent, FetchFunction, Model } from "../src/types.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { createGoogleTestModel, GOOGLE_TEST_CONTEXT, mockSseFetch, sseResponse } from "./google-stream-test-helpers.ts";
import { asRecord } from "./json-body-helpers.ts";

// Record event values at delivery time: partial messages remain mutable during streaming.
function eventValue(event: AssistantMessageEvent) {
	if (event.type === "done" || event.type === "error") {
		return [event.type, event.reason];
	}
	if (event.type === "start" || event.type === "steered") {
		return [event.type];
	}
	if ("delta" in event) {
		return [event.type, event.contentIndex, event.delta];
	}
	if ("content" in event) {
		return [event.type, event.contentIndex, event.content];
	}
	return [event.type, event.contentIndex];
}

describe("Google SDK streaming protocol", () => {
	it("PIF-455: stops repeated CR/LF across chunks, without treating indentation as a loop", async () => {
		const run = async (pieces: string[]) => {
			const fetch = mockSseFetch([
				...pieces.map((text) => ({ candidates: [{ content: { parts: [{ text }] } }] })),
				{ candidates: [{ finishReason: "STOP" }] },
			]);
			const result = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
				apiKey: "test-key",
				fetch,
			}).result();
			expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(result.stopReason === "error");
			return result;
		};
		const breaks = "\r\n".repeat(256);
		const padded = ["before", breaks, " ".repeat(8192), breaks, "\t".repeat(4096), "after"];
		const valid = await run(padded);
		expect(valid.stopReason).toBe("stop");
		expect(valid.content[0]).toMatchObject({ text: padded.join("") });
		const failure = await run(["before\r", "\n", ...Array<string>(256).fill("\r\n"), "never"]);
		expect(failure.errorMessage).toContain("consecutive line breaks");
		expect(isRetryableAssistantError(failure)).toBe(true);
	});

	it("PIF-455: cancels the unread HTTP body when a response hook rejects", async () => {
		const cancel = vi.fn<() => void>();
		const result = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch: async () => new Response(new ReadableStream({ cancel })),
			onResponse: async () => {
				throw new Error("hook rejected");
			},
		}).result();
		expect(result.errorMessage).toContain("hook rejected");
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("preserves block transitions, replay signatures, tool IDs and cached/thinking usage", async () => {
		const fetch = mockSseFetch([
			{
				responseId: "",
				candidates: [{ content: { parts: [{ text: "plan", thought: true, thoughtSignature: "dGhpbms=" }] } }],
			},
			{
				responseId: "first-response",
				candidates: [
					{
						content: {
							parts: [
								{ text: " more", thought: true },
								{ text: "", thoughtSignature: "dGV4dA==" },
								{ text: "Answer" },
							],
						},
					},
				],
			},
			{
				responseId: "later-response",
				candidates: [
					{
						content: {
							parts: [
								{ functionCall: { id: "given", name: "lookup", args: { n: 1 } }, thoughtSignature: "dG9vbA==" },
								{ functionCall: { id: "given", name: "lookup", args: { n: 2 } } },
								{ functionCall: { name: "lookup" } },
								{ text: "after tools" },
							],
						},
					},
				],
			},
			{
				candidates: [{ finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 100,
					cachedContentTokenCount: 20,
					candidatesTokenCount: 10,
					thoughtsTokenCount: 5,
					totalTokenCount: 115,
				},
			},
		]);
		const target = createGoogleTestModel("google-generative-ai");
		const stream = streamGoogle(target, GOOGLE_TEST_CONTEXT, { apiKey: "test-key", fetch });
		const events: ReturnType<typeof eventValue>[] = [];
		for await (const event of stream) {
			events.push(eventValue(event));
		}
		const result = await stream.result();

		expect(events).toEqual([
			["start"],
			["thinking_start", 0],
			["thinking_delta", 0, "plan"],
			["thinking_delta", 0, " more"],
			["thinking_end", 0, "plan more"],
			["text_start", 1],
			["text_delta", 1, ""],
			["text_delta", 1, "Answer"],
			["text_end", 1, "Answer"],
			["toolcall_start", 2],
			["toolcall_delta", 2, '{"n":1}'],
			["toolcall_end", 2],
			["toolcall_start", 3],
			["toolcall_delta", 3, '{"n":2}'],
			["toolcall_end", 3],
			["toolcall_start", 4],
			["toolcall_delta", 4, "{}"],
			["toolcall_end", 4],
			["text_start", 5],
			["text_delta", 5, "after tools"],
			["text_end", 5, "after tools"],
			["done", "toolUse"],
		]);
		expect(result).toMatchObject({
			api: "google-generative-ai",
			provider: "test-provider",
			model: "gemini-3-flash-preview",
			responseId: "first-response",
			rawStopReason: "STOP",
		});
		const generatedToolId: unknown = expect.stringMatching(/^lookup_\d+_\d+$/);
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "plan more", thinkingSignature: "dGhpbms=" },
			{ type: "text", text: "Answer", textSignature: "dGV4dA==" },
			{ type: "toolCall", id: "given", name: "lookup", arguments: { n: 1 }, thoughtSignature: "dG9vbA==" },
			{ type: "toolCall", id: generatedToolId, name: "lookup", arguments: { n: 2 } },
			{ type: "toolCall", id: generatedToolId, name: "lookup", arguments: {} },
			{ type: "text", text: "after tools" },
		]);
		const ids = result.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
		expect(new Set(ids).size).toBe(3);
		expect(result.usage).toEqual({
			input: 80,
			output: 15,
			cacheRead: 20,
			cacheWrite: 0,
			reasoning: 5,
			totalTokens: 115,
			cost: { input: 80, output: 30, cacheRead: 60, cacheWrite: 0, total: 170, totalFromProvider: false },
		});
		expect(fetch).toHaveBeenCalledOnce();

		let replay: Record<string, unknown> | undefined;
		await streamGoogle(target, normalizeContext({ messages: [...GOOGLE_TEST_CONTEXT.messages, result] }), {
			apiKey: "test-key",
			fetch,
			onPayload: (payload) => {
				replay = asRecord(payload, "replay payload");
				throw new Error("captured replay");
			},
		}).result();
		expect(replay?.contents).toMatchObject([
			{ role: "user" },
			{
				role: "model",
				parts: [
					{ text: "plan more", thought: true, thoughtSignature: "dGhpbms=" },
					{ text: "Answer", thoughtSignature: "dGV4dA==" },
					{ functionCall: { id: "given", name: "lookup", args: { n: 1 } }, thoughtSignature: "dG9vbA==" },
					{ functionCall: { name: "lookup", args: { n: 2 } } },
					{ functionCall: { name: "lookup", args: {} } },
					{ text: "after tools" },
				],
			},
			{ role: "user" }, // Missing tool results are synthesized by transcript normalization.
		]);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each([
		{
			api: "google-generative-ai",
			prefix: "Google",
			run: (fetch: FetchFunction) =>
				streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
					apiKey: "test-key",
					fetch,
				}),
		},
		{
			api: "google-vertex",
			prefix: "Google Vertex",
			run: (fetch: FetchFunction) =>
				streamVertex(createGoogleTestModel("google-vertex"), GOOGLE_TEST_CONTEXT, {
					apiKey: "test-key",
					fetch,
				}),
		},
	])("retains $api identity and fails an empty SDK stream", async ({ api, prefix, run }) => {
		const stream = run(mockSseFetch([]));
		const events: string[] = [];
		for await (const event of stream) {
			events.push(event.type);
		}
		expect(events).toEqual(["start", "error"]);
		expect(await stream.result()).toMatchObject({
			api,
			provider: "test-provider",
			content: [],
			stopReason: "error",
			errorMessage: `${prefix} stream ended without a finish reason after receiving 0 chunks`,
			usage: { input: 0, output: 0, totalTokens: 0 },
		});
	});

	it("keeps consumed usage and partial content when the SDK stream fails without retrying", async () => {
		const fetch = vi.fn<FetchFunction>(
			async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "partial" }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } })}\n\n`,
								),
							);
						},
						pull(controller) {
							controller.error(new Error("stream disconnected"));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const stream = streamVertex(createGoogleTestModel("google-vertex"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
			maxRetries: 2,
		});
		const events: string[] = [];
		for await (const event of stream) {
			events.push(event.type);
		}
		expect(events).toEqual(["start", "text_start", "text_delta", "error"]);
		const result = await stream.result();
		expect(result).toMatchObject({
			content: [{ type: "text", text: "partial" }],
			stopReason: "error",
			errorMessage: "stream disconnected",
			streamTiming: { terminal: "interrupted" },
			usage: { input: 4, output: 2, totalTokens: 6 },
		});
		expect(result.streamTiming?.lastEventMs).toBeGreaterThanOrEqual(0);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("rejects a pre-aborted request before payload hooks or HTTP", async () => {
		const fetch = mockSseFetch([]);
		const controller = new AbortController();
		controller.abort();
		const onPayload = vi.fn<(payload: unknown, model: Model<Api>) => unknown>();
		const stream = streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
			signal: controller.signal,
			onPayload,
		});
		const events: string[] = [];
		for await (const event of stream) {
			events.push(event.type);
		}
		expect(events).toEqual(["error"]);
		expect(await stream.result()).toMatchObject({
			stopReason: "aborted",
			content: [],
			errorMessage: "Request aborted",
		});
		expect(onPayload).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		{
			blockReason: "SAFETY",
			blockReasonMessage: "Blocked by safety filter",
			expectedMessage: "Google prompt blocked: SAFETY. Blocked by safety filter",
			retryable: false,
		},
		{
			blockReason: "PROHIBITED_CONTENT",
			blockReasonMessage: undefined,
			expectedMessage: "Google prompt blocked: PROHIBITED_CONTENT",
			retryable: true,
		},
	])(
		"surfaces promptFeedback $blockReason with retryable=$retryable",
		async ({ blockReason, blockReasonMessage, expectedMessage, retryable }) => {
			const fetch = mockSseFetch([
				{
					promptFeedback: {
						blockReason,
						...(blockReasonMessage !== undefined && { blockReasonMessage }),
					},
				},
			]);
			const result = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
				apiKey: "test-key",
				fetch,
			}).result();
			expect(result.stopReason).toBe("error");
			expect(result.rawStopReason).toBe(blockReason);
			expect(result.errorMessage).toBe(expectedMessage);
			expect(isRetryableAssistantError(result)).toBe(retryable);
		},
	);

	it("invokes onResponse and honors Retry-After / x-should-retry headers on HTTP errors", async () => {
		const observed: Array<{ status: number; headers: Record<string, string> }> = [];
		const fetch = vi
			.fn<FetchFunction>()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ error: { message: "rate limited" } }), {
					status: 429,
					headers: { "content-type": "application/json", "retry-after-ms": "1", "x-request-id": "req-1" },
				}),
			)
			.mockResolvedValueOnce(
				sseResponse([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }], {
					status: 200,
					headers: { "x-request-id": "req-2" },
				}),
			);
		const result = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
			maxRetries: 1,
			onResponse: (response) => {
				observed.push(response);
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(2);
		const req1Headers: unknown = expect.objectContaining({ "x-request-id": "req-1" });
		const req2Headers: unknown = expect.objectContaining({ "x-request-id": "req-2" });
		expect(observed).toEqual([
			expect.objectContaining({ status: 429, headers: req1Headers }),
			expect.objectContaining({ status: 200, headers: req2Headers }),
		]);

		const stopFetch = vi.fn<FetchFunction>(
			async () =>
				new Response(JSON.stringify({ error: { message: "stop retrying" } }), {
					status: 429,
					headers: { "content-type": "application/json", "x-should-retry": "false" },
				}),
		);
		const stopResult = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch: stopFetch,
			maxRetries: 2,
		}).result();
		expect(stopResult.stopReason).toBe("error");
		expect(stopFetch).toHaveBeenCalledTimes(1);
	});

	it("bounds only response-header wait with timeoutMs and leaves active streams running", async () => {
		const slowHeadersFetch = vi.fn<FetchFunction>(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
		);
		const timedOut = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch: slowHeadersFetch,
			timeoutMs: 25,
		}).result();
		expect(timedOut.stopReason).toBe("error");
		expect(timedOut.errorMessage).toBe("Google response headers timed out after 25ms");
		expect(isRetryableAssistantError(timedOut)).toBe(true);

		const slowBodyFetch = vi.fn<FetchFunction>(
			async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							setTimeout(() => {
								controller.enqueue(
									new TextEncoder().encode(
										`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "slow stream ok" }] }, finishReason: "STOP" }] })}\n\n`,
									),
								);
								controller.close();
							}, 40);
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const streamed = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch: slowBodyFetch,
			timeoutMs: 20,
		}).result();
		expect(streamed.stopReason).toBe("stop");
		expect(streamed.content).toEqual([{ type: "text", text: "slow stream ok" }]);
	});

	it("splits consecutive same-type parts with distinct thought signatures and preserves signature-only parts", async () => {
		const sig1 = "QUFBQQ==";
		const sig2 = "QkJCQg==";
		const sig3 = "Q0NDQw==";
		const sig4 = "RERERA==";
		const sig5 = "RUVFRQ==";
		const fetch = mockSseFetch([
			{
				candidates: [
					{
						content: {
							parts: [
								{ text: "thought A", thought: true, thoughtSignature: sig1 },
								{ text: "thought B", thought: true, thoughtSignature: sig2 },
								{ thought: true, thoughtSignature: sig3 },
								{ text: "part 1", thoughtSignature: sig4 },
								{ text: "part 2", thoughtSignature: sig5 },
								{ thoughtSignature: sig1 },
							],
						},
						finishReason: "STOP",
					},
				],
			},
		]);
		const target = createGoogleTestModel("google-generative-ai", { id: "gemini-4-neon", provider: "google" });
		const result = await streamGoogle(target, GOOGLE_TEST_CONTEXT, { apiKey: "test-key", fetch }).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "thought A", thinkingSignature: sig1 },
			{ type: "thinking", thinking: "thought B", thinkingSignature: sig2 },
			{ type: "thinking", thinking: "", thinkingSignature: sig3 },
			{ type: "text", text: "part 1", textSignature: sig4 },
			{ type: "text", text: "part 2", textSignature: sig5 },
			{ type: "text", text: "", textSignature: sig1 },
		]);

		let replay: Record<string, unknown> | undefined;
		await streamGoogle(target, normalizeContext({ messages: [...GOOGLE_TEST_CONTEXT.messages, result] }), {
			apiKey: "test-key",
			fetch,
			onPayload: (payload) => {
				replay = asRecord(payload, "replay payload");
				throw new Error("captured replay");
			},
		}).result();
		expect(replay?.contents).toMatchObject([
			{ role: "user" },
			{
				role: "model",
				parts: [
					{ thought: true, text: "thought A", thoughtSignature: sig1 },
					{ thought: true, text: "thought B", thoughtSignature: sig2 },
					{ thought: true, text: "", thoughtSignature: sig3 },
					{ text: "part 1", thoughtSignature: sig4 },
					{ text: "part 2", thoughtSignature: sig5 },
					{ text: "", thoughtSignature: sig1 },
				],
			},
		]);
	});

	it("attaches a trailing signature-only part onto the current unsigned block without splitting", async () => {
		const sig = "QUFBQQ==";
		const fetch = mockSseFetch([
			{
				candidates: [
					{
						content: {
							parts: [{ text: "hello" }, { thoughtSignature: sig }],
						},
						finishReason: "STOP",
					},
				],
			},
		]);
		const result = await streamGoogle(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
		}).result();
		expect(result.content).toEqual([{ type: "text", text: "hello", textSignature: sig }]);
	});

	it("preserves candidate.finishMessage stripped by @google/genai MLDev converters across chunked SSE responses", async () => {
		const encoder = new TextEncoder();
		const sseText = `data: ${JSON.stringify({
			responseId: "resp_sse",
			candidates: [
				{
					finishReason: "MALFORMED_FUNCTION_CALL",
					finishMessage: "  Malformed function call: call:default_api:read{path:foo}  ",
					content: { parts: [] },
				},
			],
		})}\r\n\r\n`;
		// Split directly between \r and \n of the blank delimiter to verify CRLF chunk handling.
		const splitIndex = sseText.indexOf("\r\n\r\n") + 3;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sseText.slice(0, splitIndex)));
				controller.enqueue(encoder.encode(sseText.slice(splitIndex)));
				controller.close();
			},
		});
		const fetch = vi.fn<FetchFunction>(
			async () =>
				new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);

		const result = await streamGoogleSimple(createGoogleTestModel("google-generative-ai"), GOOGLE_TEST_CONTEXT, {
			apiKey: "test-key",
			fetch,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(
			"Provider stopped with: MALFORMED_FUNCTION_CALL (Malformed function call: call:default_api:read{path:foo})",
		);
	});

	it("hashes over-64-char parallel tool call IDs deterministically while leaving <=64-char IDs unchanged", () => {
		const geminiModel = createGoogleTestModel("google-generative-ai");
		const sharedPrefix = `call_${"a".repeat(55)}|fc_shared_`;
		const longIdA = `${sharedPrefix}item_one_suffix`;
		const longIdB = `${sharedPrefix}item_two_suffix`;
		const shortId = "call_short|fc_1";
		const contents = convertGoogleMessages(
			geminiModel,
			normalizeContext({
				messages: [
					{ role: "user", content: "run", timestamp: 1 },
					{
						role: "assistant",
						content: [
							{ type: "toolCall", id: shortId, name: "lookup", arguments: { v: 0 } },
							{ type: "toolCall", id: longIdA, name: "lookup", arguments: { v: 1 } },
							{ type: "toolCall", id: longIdB, name: "lookup", arguments: { v: 2 } },
						],
						api: "openai-responses",
						provider: "openai",
						model: "gpt-5.4",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: shortId,
						toolName: "lookup",
						content: [{ type: "text", text: "0" }],
						isError: false,
						timestamp: 3,
					},
					{
						role: "toolResult",
						toolCallId: longIdA,
						toolName: "lookup",
						content: [{ type: "text", text: "1" }],
						isError: false,
						timestamp: 4,
					},
					{
						role: "toolResult",
						toolCallId: longIdB,
						toolName: "lookup",
						content: [{ type: "text", text: "2" }],
						isError: false,
						timestamp: 5,
					},
				],
			}),
		);

		const callIds = (contents[1]?.parts ?? []).map((p) => p.functionCall?.id);
		const responseIds = (contents[2]?.parts ?? []).map((p) => p.functionResponse?.id);

		expect(callIds).toEqual(responseIds);
		expect(callIds[0]).toBe("call_short_fc_1");
		expect(callIds[1]?.length).toBeLessThanOrEqual(64);
		expect(callIds[2]?.length).toBeLessThanOrEqual(64);
		expect(callIds[1]).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
		expect(callIds[2]).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
		expect(callIds[1]).not.toBe(callIds[2]);
	});
});
