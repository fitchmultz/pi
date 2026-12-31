import { APIError } from "openai/error";
import { describe, expect, it, vi } from "vitest";
import {
	getOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import {
	OpenAIResponsesWebSocketServerError,
	toOpenAIResponsesApiError,
} from "../src/api/openai-responses-websocket.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, TranscriptContext } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { asRecord, parseJsonObject } from "./json-body-helpers.ts";
import { codexApiKey } from "./openai-responses-fixtures.ts";
import {
	createOpenAIModel,
	createSseReplyResponse,
	gatewayHeaders,
	gatewayModel,
	installResponsesWebSocketHarness,
} from "./openai-responses-websocket-fixtures.ts";
import { emitSimpleReply } from "./responses-websocket.ts";

describe("Responses WebSocket retries and fallback", () => {
	it("recovers once on previous_response_not_found by reconnecting and sending full input", async () => {
		const harness = installResponsesWebSocketHarness();
		const model = createOpenAIModel();
		const sessionId = "ws-session-recover";

		harness.onSend((socket) => emitSimpleReply(socket, "resp_1", "msg_1", "first"));
		harness.onSend((socket) => {
			socket.emitMessage({
				type: "error",
				status: 400,
				error: {
					type: "invalid_request_error",
					code: "previous_response_not_found",
					message: "Previous response resp_1 was evicted",
				},
			});
		});
		harness.onSend((socket) => emitSimpleReply(socket, "resp_2_recovered", "msg_2", "recovered"));

		const turn1 = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "one", timestamp: 1 }] }),
			{ apiKey: "sk-test-key", sessionId, transport: "auto" },
		).result();

		const turn2 = await streamOpenAIResponses(
			model,
			normalizeContext({
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					turn1,
					{ role: "user", content: "two", timestamp: 2 },
				],
			}),
			{ apiKey: "sk-test-key", sessionId, transport: "auto" },
		).result();

		expect(turn2.stopReason).toBe("stop");
		expect(turn2.responseId).toBe("resp_2_recovered");
		expect(harness.sockets).toHaveLength(2);
		expect(harness.sent[1]?.payload.previous_response_id).toBe("resp_1");
		expect(harness.sent[2]?.payload.previous_response_id).toBeUndefined();
		const recoveredInput = harness.sent[2]?.payload.input;
		expect(Array.isArray(recoveredInput)).toBe(true);
		expect(Array.isArray(recoveredInput) ? recoveredInput.length : 0).toBeGreaterThan(1);
	});

	it.each(["codex", "openai", "gateway"])(
		"PIF-445: replays a dropped %s delta on a fresh socket and resumes small deltas",
		async (route) => {
			const harness = installResponsesWebSocketHarness();
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("http", "unexpected"));
			const options = { sessionId: "dropped-delta" };
			const request = (context: TranscriptContext) =>
				route === "codex"
					? streamOpenAICodexResponses(getBuiltinModel("openai-codex", "gpt-6.3-astra"), context, {
							...options,
							apiKey: codexApiKey,
						})
					: streamOpenAIResponses(route === "gateway" ? gatewayModel : createOpenAIModel(), context, {
							...options,
							...(route === "gateway" ? { headers: gatewayHeaders } : { apiKey: "sk-test" }),
						});
			const user = { role: "user", content: "first", timestamp: 1 } as const;
			const context = normalizeContext({ messages: [user] });
			harness.onSend((socket) => emitSimpleReply(socket, "first", "msg_1", "one"));
			harness.onSend((socket) =>
				route === "openai" ? socket.emitError("connection reset") : socket.emitClose(1006),
			);
			harness.onSend((socket) => emitSimpleReply(socket, "recovered", "msg_2", "two"));
			harness.onSend((socket) => emitSimpleReply(socket, "next", "msg_3", "three"));
			const first = await request(context).result();
			context.messages.push(first, { ...user, content: "second" });
			const second = await request(context).result();
			expect(second.responseId, second.errorMessage).toBe("recovered");
			context.messages.push(second, { ...user, content: "third" });
			expect((await request(context).result()).responseId).toBe("next");
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(harness.sent.map(({ socketId }) => socketId)).toEqual([1, 1, 2, 2]);
			expect(harness.sent[1].payload.previous_response_id).toBe("first");
			expect(harness.sent[2].payload.previous_response_id).toBeUndefined();
			expect(harness.sent[2].payload.input).toHaveLength(3);
			expect(harness.sent[3].payload.previous_response_id).toBe("recovered");
			expect(harness.sent[3].payload.input).toHaveLength(1);
		},
	);

	it("reconnects Codex on the next request after a midstream disconnect without replaying the partial response", async () => {
		const harness = installResponsesWebSocketHarness();
		const sessionId = "ws-codex-reconnect";
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("unexpected", "SSE"));
		const request = (content: string) =>
			streamOpenAICodexResponses(
				{
					...createOpenAIModel(),
					api: "openai-codex-responses",
					provider: "openai-codex",
					baseUrl: "https://chatgpt.com/backend-api",
				},
				normalizeContext({ messages: [{ role: "user", content, timestamp: 1 }] }),
				{ apiKey: codexApiKey, sessionId, transport: "auto" },
			).result();

		harness.onSend((socket) => {
			socket.emitMessage({ type: "response.created", sequence_number: 0, response: { id: "partial" } });
			socket.emitClose(1006, "abnormal");
		});
		harness.onSend((socket) => emitSimpleReply(socket, "fresh", "msg", "Recovered"));
		expect((await request("first")).stopReason).toBe("error");
		expect(harness.sent).toHaveLength(1);
		expect((await request("second")).responseId).toBe("fresh");
		expect(harness.sockets).toHaveLength(2);
		expect(harness.sent[1]?.payload.previous_response_id).toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({
			websocketFailures: 1,
			websocketFallbackActive: false,
			sseFallbacks: 0,
		});
		cleanupSessionResources(sessionId);
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toBeUndefined();
	});

	it("keeps Codex reuse and fallback local to the endpoint even for the same account", async () => {
		const harness = installResponsesWebSocketHarness();
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(createSseReplyResponse("first", "One"))
			.mockResolvedValueOnce(createSseReplyResponse("third", "Three"));
		const request = (baseUrl: string) =>
			streamOpenAICodexResponses(
				{ ...createOpenAIModel(), api: "openai-codex-responses", provider: "openai-codex", baseUrl },
				normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
				{ apiKey: codexApiKey, sessionId: "ws-routes", transport: "auto", maxRetries: 0 },
			).result();
		const a = "https://a.example.test/backend-api";
		const b = "https://b.example.test/backend-api";
		harness.onConnect((socket) => socket.emitError("ECONNREFUSED"));
		harness.onSend((socket) => emitSimpleReply(socket, "second", "msg", "Two"));
		expect((await request(a)).responseId).toBe("first");
		expect((await request(b)).responseId).toBe("second");
		expect((await request(a)).responseId).toBe("third");
		expect(harness.sent).toHaveLength(1);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		cleanupSessionResources("ws-routes");
		harness.onSend((socket) => emitSimpleReply(socket, "fourth", "msg", "Four"));
		expect((await request(a)).responseId).toBe("fourth");
		harness.onSend((socket) => emitSimpleReply(socket, "fifth", "msg", "Five"));
		expect((await request(b)).responseId).toBe("fifth");
		expect(harness.sockets).toHaveLength(4);
	});

	it("retries failed handshakes without duplicating the request", async () => {
		const harness = installResponsesWebSocketHarness();
		vi.useFakeTimers();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("unexpected", "SSE"));
		harness.onConnect((socket) => socket.emitError("ECONNREFUSED"));
		harness.onConnect((socket) => socket.emitClose(1006, "abnormal"));
		harness.onSend((socket) => emitSimpleReply(socket, "third", "msg", "Connected"));
		const pending = streamOpenAIResponses(
			createOpenAIModel(),
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			{ apiKey: "sk-test-key", sessionId: "ws-retry", transport: "auto" },
		).result();
		await vi.advanceTimersByTimeAsync(2000);
		expect((await pending).responseId).toBe("third");
		expect(harness.sockets).toHaveLength(3);
		expect(harness.sent).toHaveLength(1);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("skips blocked upgrades for one open budget after the deadline expires during backoff", async () => {
		const harness = installResponsesWebSocketHarness();
		vi.useFakeTimers();
		const model = createOpenAIModel();
		const sessionId = "ws-session-fallback";

		harness.onConnect((socket) => socket.emitError("ECONNREFUSED"));
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(createSseReplyResponse("resp_sse_1", "from-sse-1"))
			.mockResolvedValueOnce(createSseReplyResponse("resp_sse_2", "from-sse-2"));

		const pending = streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			{ apiKey: "sk-test-key", sessionId, transport: "auto", websocketConnectTimeoutMs: 50 },
		).result();
		await vi.advanceTimersByTimeAsync(50);
		const result1 = await pending;

		expect(result1.stopReason).toBe("stop");
		expect(result1.responseId).toBe("resp_sse_1");
		const detailsMatcher: unknown = expect.objectContaining({
			configuredTransport: "auto",
			fallbackTransport: "sse",
			eventsEmitted: false,
		});
		expect(result1.diagnostics).toContainEqual(
			expect.objectContaining({
				type: "provider_transport_failure",
				details: detailsMatcher,
			}),
		);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(harness.sockets).toHaveLength(1);

		// A successful request to another endpoint must neither inherit nor erase the failed route.
		harness.onSend((socket) => emitSimpleReply(socket, "other", "msg", "Other"));
		const other = await streamOpenAIResponses(
			{ ...model, baseUrl: "https://other.example.test/v1" },
			normalizeContext({ messages: [{ role: "user", content: "other", timestamp: 1 }] }),
			{ apiKey: "sk-test-key", sessionId, transport: "auto" },
		).result();
		expect(other.responseId).toBe("other");
		await vi.advanceTimersByTimeAsync(49);
		const deferred = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "again", timestamp: 2 }] }),
			{ apiKey: "sk-test-key", sessionId, transport: "auto" },
		).result();
		expect(deferred.responseId).toBe("resp_sse_2");
		expect(harness.sockets).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		harness.onSend((socket) => emitSimpleReply(socket, "fresh", "msg", "Recovered"));
		const result2 = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "back", timestamp: 3 }] }),
			{ apiKey: "sk-test-key", sessionId, transport: "auto" },
		).result();
		expect(result2.responseId).toBe("fresh");
		expect(harness.sockets).toHaveLength(3);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it.each([429, undefined])("PIF-473: keeps usage hints without SSE for WebSocket status %s", async (status) => {
		const harness = installResponsesWebSocketHarness();
		const model = createOpenAIModel();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected HTTP fallback"));

		harness.onSend((socket) => {
			socket.emitMessage({
				type: "error",
				status,
				error: {
					type: "rate_limit_error",
					code: "subscription_sharing_usage_limit_exceeded",
					message: "Usage limit reached",
				},
			});
		});

		const result = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			{ apiKey: "chatgpt-jwt-token", transport: "auto", maxRetries: 0 },
		).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("chatgpt.com/settings/usage");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each([
		{ advice: undefined, retryable: true },
		{ advice: "false", retryable: false },
		{ code: "websocket_connection_limit_reached", advice: undefined, retryable: true },
		{ code: "websocket_connection_limit_reached", advice: "false", retryable: false },
	])("PIF-473: statusless WebSocket error $code with advice $advice", async ({ code, advice, retryable }) => {
		const harness = installResponsesWebSocketHarness();
		const model = createOpenAIModel();
		const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected HTTP fallback"));
		const message =
			code === undefined ? "We could not process this request." : "The service is temporarily unavailable.";
		harness.onSend((socket) => {
			socket.emitMessage({
				type: "error",
				error: { code, type: "service_unavailable_error", message },
				...(advice === undefined ? {} : { headers: { "x-should-retry": advice } }),
			});
		});
		harness.onSend((socket) => emitSimpleReply(socket, "recovered", "msg_recovered", "Recovered"));

		const attempts: AssistantMessage[] = [];
		const result = await retryAssistantCall(
			async () => {
				const attempt = await streamOpenAIResponses(model, context, {
					apiKey: "sk-test",
					transport: "auto",
					maxRetries: 0,
				}).result();
				attempts.push(attempt);
				return attempt;
			},
			{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
			undefined,
		);
		expect.soft(harness.sent).toHaveLength(retryable ? 2 : 1);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(result, result.errorMessage).toMatchObject(
			retryable ? { stopReason: "stop", responseId: "recovered" } : { stopReason: "error" },
		);
		const recoveredInternally = code !== undefined && retryable;
		const originalMessage: unknown = expect.stringContaining(message);
		expect(attempts[0]).toMatchObject(
			recoveredInternally
				? { stopReason: "stop" }
				: {
						stopReason: "error",
						rawStopReason: code ?? "service_unavailable_error",
						errorMessage: originalMessage,
					},
		);
		expect(attempts).toHaveLength(retryable && !recoveredInternally ? 2 : 1);
		expect(isRetryableAssistantError(result)).toBe(false);
	});

	it("does not fall back to SSE after the first WebSocket response event has been emitted", async () => {
		const harness = installResponsesWebSocketHarness();
		const model = createOpenAIModel();
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		harness.onSend((socket) => {
			socket.emitMessage({ type: "response.created", sequence_number: 0, response: { id: "resp_partial" } });
			socket.emitClose(1006, "abnormal");
		});

		const events: string[] = [];
		const s = streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			{ apiKey: "sk-test-key", transport: "auto" },
		);
		for await (const event of s) {
			events.push(event.type);
		}
		const result: AssistantMessage = await s.result();

		expect(result.stopReason).toBe("error");
		expect(events.filter((type) => type === "start")).toHaveLength(1);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each([
		{ code: 1009, maxRetries: undefined },
		{ code: 1006, maxRetries: 0 },
	])("replays full input over HTTP on gateway close $code (retries: $maxRetries)", async ({ code, maxRetries }) => {
		const harness = installResponsesWebSocketHarness();
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => createSseReplyResponse("http", "ok"));
		const options = { sessionId: "gateway-retry", headers: gatewayHeaders, maxRetries };
		const prompt = { role: "user" as const, content: "one", timestamp: 1 };
		harness.onSend((socket) => emitSimpleReply(socket, "first", "msg_1", "ok"));
		harness.onSend((socket) => socket.emitClose(code));
		const first = await streamOpenAIResponses(
			gatewayModel,
			normalizeContext({ messages: [prompt] }),
			options,
		).result();
		const context = normalizeContext({ messages: [prompt, first, { ...prompt, content: "next" }] });
		const second = await streamOpenAIResponses(gatewayModel, context, options).result();
		expect(second.responseId).toBe("http");
		expect(harness.sockets).toHaveLength(1);
		expect(harness.sent[1]?.payload.previous_response_id).toBe("first");
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [url, request] = fetchSpy.mock.calls[0];
		expect(url instanceof Request ? url.url : String(url)).toBe(`${gatewayModel.baseUrl}/responses`);
		expect(new Headers(request?.headers).get("cf-aig-authorization")).toBe("Bearer gateway-token");
		const body = parseJsonObject(request?.body);
		expect(body.previous_response_id).toBeUndefined();
		expect(body.input).toHaveLength(3);
	});

	it.each(["gateway", "codex"] as const)("does not retry a missing caller-owned parent on %s", async (route) => {
		const harness = installResponsesWebSocketHarness();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("http", "ok"));
		let retainedPayload: Record<string, unknown> | undefined;
		harness.onConnect((socket) => {
			delete retainedPayload?.previous_response_id;
			socket.emitOpen();
		});
		harness.onSend((socket) =>
			socket.emitMessage({
				type: "error",
				status: 400,
				error: { code: "previous_response_not_found", message: "Missing caller parent" },
			}),
		);
		harness.onSend((socket) => emitSimpleReply(socket, "unexpected", "msg", "ok"));
		const result =
			route === "codex"
				? await streamOpenAICodexResponses(
						getBuiltinModel("openai-codex", "gpt-6.3-astra"),
						normalizeContext({ messages: [] }),
						{
							sessionId: "caller-missing-codex",
							apiKey: codexApiKey,
							onPayload: (payload) => {
								retainedPayload = {
									...asRecord(payload, "payload"),
									previous_response_id: "caller",
								};
								return retainedPayload;
							},
						},
					).result()
				: await streamOpenAIResponses(gatewayModel, normalizeContext({ messages: [] }), {
						headers: gatewayHeaders,
						samplingParams: { previous_response_id: "caller" },
					}).result();
		expect(result.errorMessage).toContain("Missing caller parent");
		expect(harness.sent).toHaveLength(1);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("reports server errors with malformed headers instead of throwing TypeError", async () => {
		const harness = installResponsesWebSocketHarness();
		harness.onSend((socket) => {
			socket.emitMessage({
				type: "error",
				status: 429,
				error: { code: "rate_limit_exceeded", message: "slow down" },
				headers: { "retry-after": "1", "bad header": "value", "x-newline": "a\nb" },
			});
		});
		const result = await streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages: [] }), {
			apiKey: "sk-test",
			transport: "websocket",
			maxRetries: 0,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("slow down");
	});

	it("preserves the server error status and valid headers for malformed header entries", () => {
		const serverError = new OpenAIResponsesWebSocketServerError("rate limited", {
			status: 429,
			code: "rate_limit_exceeded",
			errorPayload: {
				message: "rate limited",
				headers: {
					"retry-after": "7",
					"bad header": "value",
					"x-newline": "a\nb",
				},
			},
		});
		const apiError = toOpenAIResponsesApiError(serverError);
		expect(apiError).toBeInstanceOf(APIError);
		if (!(apiError instanceof APIError)) {
			throw new Error("Expected APIError");
		}
		expect(apiError.status).toBe(429);
		const headers: unknown = apiError.headers;
		if (!(headers instanceof Headers)) {
			throw new Error("Expected Headers instance on APIError");
		}
		expect(headers.get("retry-after")).toBe("7");
		expect(headers.get("x-newline")).toBeNull();
		expect([...headers.keys()]).toEqual(["retry-after"]);
	});
});
