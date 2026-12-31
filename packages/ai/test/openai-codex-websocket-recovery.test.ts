import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import type { AssistantMessage, FetchFunction } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	buildCodexModel,
	CodexTestWebSocket,
	completedSSE,
	completedTurn,
	mockToken,
	parseRequest,
	textEvents,
} from "./openai-codex-stream-fixtures.ts";

const model = buildCodexModel();
const emptyContext = normalizeContext({ messages: [] });
const context = normalizeContext({
	systemPrompt: "You are a helpful assistant.",
	messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
});

afterEach(() => {
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("openai-codex websocket recovery", () => {
	it.each([
		{ outcome: "completes without usage", error: undefined, successfulUsage: false, retryable: false },
		{ outcome: "completes with usage", error: undefined, successfulUsage: true, retryable: false },
		{
			outcome: "server error",
			error: { code: "server_error", message: "boom" },
			successfulUsage: false,
			retryable: true,
		},
		{
			outcome: "quota exhaustion",
			error: { code: "insufficient_quota", message: "Rate limit exceeded." },
			successfulUsage: false,
			retryable: false,
		},
	])(
		"PIF-473: keeps usage and follows the final outcome after continuation recovery ($outcome)",
		async ({ error, successfulUsage, retryable }) => {
			let sends = 0;
			class MockWebSocket extends CodexTestWebSocket {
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
					this.emitMessages([event]);
				}
			}
			vi.stubGlobal("WebSocket", MockWebSocket);
			const fetch = vi.fn<FetchFunction>();
			const testModel = buildCodexModel("test", { baseUrl: "https://example.test", reasoning: false });
			const result = await streamOpenAICodexResponses(testModel, emptyContext, {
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

	it.each([
		{ phase: "connect", error: "WebSocket connect timeout after 50ms", sends: 0 },
		{ phase: "first event", error: "WebSocket idle timeout after 50ms", sends: 1 },
	])("falls back to SSE on websocket $phase timeout and keeps the session on SSE", async ({ phase, error, sends }) => {
		vi.useFakeTimers();
		const send = vi.fn<(data: string) => void>();
		const fetch = vi.fn<FetchFunction>(async () => completedSSE());
		const sessionId = `ws-timeout-${phase}`;
		class MockWebSocket extends EventTarget {
			readyState = phase === "connect" ? 0 : 1;

			constructor() {
				super();
				if (phase === "first event") {
					queueMicrotask(() => this.dispatchEvent(new Event("open")));
				}
			}
			send = send;
			close(): void {
				this.readyState = 3;
			}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);
		const options = {
			apiKey: mockToken(),
			sessionId,
			transport: "auto",
			timeoutMs: phase === "connect" ? 300_000 : 50,
			websocketConnectTimeoutMs: 50,
			fetch,
		} as const;

		const result = streamOpenAICodexResponses(model, context, options).result();
		await vi.advanceTimersByTimeAsync(0);
		expect(send).toHaveBeenCalledTimes(sends);
		expect(fetch).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(50);

		expect(await result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Hello" }] });
		expect(fetch).toHaveBeenCalledOnce();
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 1,
			websocketFallbackActive: true,
			lastWebSocketError: error,
		});

		const next = await streamOpenAICodexResponses(model, context, options).result();
		expect(next.stopReason).toBe("stop");
		expect(next.diagnostics?.some((diagnostic) => diagnostic.type === "provider_transport_failure")).not.toBe(true);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(send).toHaveBeenCalledTimes(sends);
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({ websocketFailures: 1, sseFallbacks: 2 });
	});

	it("errors when a websocket is idle after the stream started", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn<FetchFunction>();
		class MockWebSocket extends CodexTestWebSocket {
			send(): void {
				this.emitMessages(textEvents().slice(0, 1));
			}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);
		const result = streamOpenAICodexResponses(model, context, {
			apiKey: mockToken(),
			transport: "auto",
			timeoutMs: 50,
			fetch,
		}).result();
		await vi.advanceTimersByTimeAsync(50);

		expect(await result).toMatchObject({
			stopReason: "error",
			errorMessage: "WebSocket idle timeout after 50ms",
			durationMs: 50,
			streamTiming: { lastEventMs: 0, terminal: "interrupted" },
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([undefined, "false"] as const)("PIF-473: honors pre-start WS limit advice %s", async (advice) => {
		const token = mockToken();
		const recover = advice === undefined;
		const message = "The service is temporarily unavailable.";
		let connections = 0;
		let sends = 0;

		const fetch = vi.fn<FetchFunction>(async () => completedSSE());

		class MockWebSocket extends CodexTestWebSocket {
			private readonly limitReached = connections++ === 0;

			send(): void {
				sends++;
				const event =
					this.limitReached || !recover
						? {
								type: "error",
								error: { code: "websocket_connection_limit_reached", message },
								...(advice === undefined ? {} : { headers: { "x-should-retry": advice } }),
							}
						: completedTurn("resp_1");
				this.emitMessages([event]);
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const result = await streamOpenAICodexResponses(model, emptyContext, {
			apiKey: token,
			fetch,
		}).result();

		expect.soft(sends).toBe(recover ? 2 : 1);
		expect.soft(connections).toBe(recover ? 2 : 1);
		expect.soft(fetch).not.toHaveBeenCalled();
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
		const sentBodies: Record<string, unknown>[] = [];
		const fetch = vi.fn<FetchFunction>();

		class MockWebSocket extends CodexTestWebSocket {
			private readonly connectionId = ++connections;

			send(data: string): void {
				sentBodies.push(parseRequest(data));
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
				this.emitMessages(responseEvents);
			}

			override close(): void {
				super.close();
				closed.push(this.connectionId);
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);
		const attempts: AssistantMessage[] = [];
		const result = await retryAssistantCall(
			async () => {
				const message = await streamOpenAICodexResponses(model, emptyContext, {
					fetch,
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
		expect(attempts[0].content).toMatchObject(
			name === "partial thinking" ? [{ type: "thinking", thinking: "unfinished thinking" }] : [],
		);
		expect(connections).toBe(2);
		expect(closed).toContain(1);
		expect(sentBodies).toHaveLength(2);
		expect(sentBodies[1].previous_response_id).toBeUndefined();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(["websocket", "sse"] as const)(
		"recovers a missing cached websocket continuation via %s",
		async (recoveryTransport) => {
			const token = mockToken();
			const sessionId = `missing-continuation-${recoveryTransport}`;
			const fetch = vi.fn<FetchFunction>(async () => completedSSE());
			const options = { apiKey: token, sessionId, transport: "websocket-cached", fetch } as const;
			const sentBodies: (Record<string, unknown> & { connectionId: number })[] = [];
			let connections = 0;

			class MockWebSocket extends CodexTestWebSocket {
				private readonly connectionId = ++connections;

				send(data: string): void {
					const body = parseRequest(data);
					sentBodies.push({ ...body, connectionId: this.connectionId });
					if (sentBodies.length === 2) {
						this.emitMessages([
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
						queueMicrotask(() =>
							this.dispatchEvent(new ErrorEvent("error", { message: "retry websocket failed" })),
						);
						return;
					}

					const response =
						sentBodies.length === 1
							? { responseId: "resp_1", messageId: "msg_1", text: "Hello" }
							: { responseId: "resp_2", messageId: "msg_2", text: "Recovered" };
					this.emitMessages([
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
			}

			vi.stubGlobal("WebSocket", MockWebSocket);

			const firstContext = normalizeContext({
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
			});

			const first = await streamOpenAICodexResponses(model, firstContext, options).result();
			const secondContext = normalizeContext({
				messages: [...firstContext.messages, first, { role: "user", content: "Now finish", timestamp: 2 }],
			});
			const eventTypes: string[] = [];
			const secondStream = streamOpenAICodexResponses(model, secondContext, options);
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
			const fullInput: unknown = sentBodies[2].input;
			if (!Array.isArray(fullInput)) {
				throw new Error("Expected a full-context request");
			}
			expect(fullInput).toHaveLength(4);
			expect(fullInput.at(-1)).toEqual({
				role: "user",
				content: [{ type: "input_text", text: "Now finish" }],
			});
			expect(fetch).toHaveBeenCalledTimes(recoveryTransport === "sse" ? 1 : 0);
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
});
