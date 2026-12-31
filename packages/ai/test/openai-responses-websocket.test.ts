import OpenAI from "openai";
import { APIError } from "openai/error";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import { type OpenAIResponsesOptions, stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import {
	NativeResponsesWS,
	OpenAIResponsesWebSocketServerError,
	SESSION_WEBSOCKET_IDLE_TTL_MS,
	toOpenAIResponsesApiError,
} from "../src/api/openai-responses-websocket.ts";
import { getCacheWarmingRequestOptions } from "../src/cache-warming.ts";
import { createModels } from "../src/models.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { cloudflareAIGatewayProvider } from "../src/providers/cloudflare-ai-gateway.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Model, TranscriptContext } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { markTransportFetch } from "../src/utils/transport-fetch.ts";

import { emitSimpleReply, FakeWebSocketHarness } from "./responses-websocket.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function asRecord(value: unknown, label = "object"): Record<string, unknown> {
	if (!isRecord(value) || Array.isArray(value)) {
		throw new Error(`Expected ${label}`);
	}
	return Object.fromEntries(Object.entries(value));
}

function asUnknownArray(value: unknown, label = "array"): unknown[] {
	if (!Array.isArray(value)) {
		throw new Error(`Expected ${label}`);
	}
	return Array.from<unknown>(value);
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

function parseJsonObject(body: RequestInit["body"]): Record<string, unknown> {
	if (typeof body !== "string") {
		throw new Error("Expected JSON string body");
	}
	return asRecord(JSON.parse(body), "JSON object body");
}

function isRefTimer(value: unknown): value is { hasRef: () => boolean } {
	return isRecord(value) && typeof value.hasRef === "function";
}

function isMutableTextPart(value: unknown): value is { text: string } {
	return isRecord(value) && typeof value.text === "string";
}

function getEventType(value: unknown): string | undefined {
	return isRecord(value) && typeof value.type === "string" ? value.type : undefined;
}

function getEventErrorMessage(value: unknown): string | undefined {
	if (!isRecord(value) || !isRecord(value.error) || typeof value.error.message !== "string") {
		return undefined;
	}
	return value.error.message;
}

type RawMessageListener = (event: unknown) => void;

class TestRawMessageWebSocket {
	readyState = 0;
	sentCount = 0;
	private readonly listeners = new Map<string, Set<RawMessageListener>>();

	addEventListener(type: string, listener: RawMessageListener): void {
		let listeners = this.listeners.get(type);
		if (!listeners) {
			listeners = new Set();
			this.listeners.set(type, listeners);
		}
		listeners.add(listener);
	}

	removeEventListener(type: string, listener: RawMessageListener): void {
		this.listeners.get(type)?.delete(listener);
	}

	send(): void {
		this.sentCount++;
	}

	close(): void {
		this.readyState = 3;
	}

	emitOpen(): void {
		this.readyState = 1;
		this.emit("open", {});
	}

	emitData(data: unknown): void {
		this.emit("message", { data });
	}

	private emit(type: string, event: unknown): void {
		for (const listener of Array.from(this.listeners.get(type) ?? [])) {
			listener(event);
		}
	}
}

function createOpenAIModel(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return {
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2, output: 15, cacheRead: 0.1, cacheWrite: 2.5 },
		contextWindow: 272000,
		maxTokens: 128000,
		compat: {
			supportsMidConvoSystemMessages: true,
			supportsMidConvoEffort: true,
			supportsExplicitPromptCacheMode: true,
		},
		...overrides,
	};
}

function createSseReplyResponse(responseId: string, text: string): Response {
	const item = {
		type: "message",
		id: "msg_sse_1",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	const events = [
		{ type: "response.created", sequence_number: 0, response: { id: responseId } },
		{ type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...item, content: [] } },
		{ type: "response.output_text.delta", sequence_number: 2, output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", sequence_number: 3, output_index: 0, item },
		{
			type: "response.completed",
			sequence_number: 4,
			response: {
				id: responseId,
				status: "completed",
				output: [item],
				usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
			},
		},
	];
	const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const codexTokenPayload = Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
).toString("base64url");

const gatewayModel = createOpenAIModel({
	id: "gpt-6.3-astra",
	provider: "cloudflare-ai-gateway",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/gw/openai",
});
const gatewayHeaders = { "cf-aig-authorization": "Bearer gateway-token", Authorization: null };

describe("openai-responses WebSocket mode", () => {
	let harness: FakeWebSocketHarness;

	beforeEach(() => {
		harness = new FakeWebSocketHarness();
		harness.install();
	});

	afterEach(() => {
		cleanupSessionResources();
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("PIF-455: cleanup closes a cold socket before it can enter the pool", async () => {
		const timers = vi.spyOn(globalThis, "setTimeout");
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("unexpected", "SSE"));
		const request = () =>
			streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages: [] }), {
				sessionId: "pending",
				apiKey: "sk-test",
				maxRetries: 0,
			}).result();
		const connecting = Promise.withResolvers<undefined>();
		harness.onConnect(() => connecting.resolve(undefined));
		const pending = request();
		await connecting.promise;
		cleanupSessionResources("pending");
		const [socket] = harness.sockets;
		expect(socket.closed).toBe(true);
		expect((await pending).stopReason).not.toBe("stop");
		expect(fetch).not.toHaveBeenCalled();
		harness.onSend((ws) => emitSimpleReply(ws, "next", "msg", "ok"));
		expect((await request()).responseId).toBe("next");
		const idle = timers.mock.calls.findLastIndex(([, ms]) => ms === SESSION_WEBSOCKET_IDLE_TTL_MS);
		expect(idle).toBeGreaterThanOrEqual(0);
		if (idle < 0) {
			throw new Error("Expected idle timer");
		}
		const timerResult = timers.mock.results[idle];
		const timerValue: unknown = timerResult.type === "return" ? timerResult.value : undefined;
		expect(isRefTimer(timerValue) ? timerValue.hasRef() : undefined).toBe(false);
	});

	it("PIF-371: pools only one concurrent cold handshake and cleans up both sockets", async () => {
		vi.useFakeTimers();
		const sessionId = "cold-race";
		const request = () =>
			streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages: [] }), {
				apiKey: "sk-test",
				sessionId,
			}).result();
		// Neither handshake can finish until both requests have missed the pool.
		harness.onConnect(() => undefined);
		harness.onConnect((socket) => {
			socket.emitOpen();
			harness.sockets[0].emitOpen();
		});
		harness.onSend((socket) => emitSimpleReply(socket, "resp_a", "msg_a", "A"));
		harness.onSend((socket) => emitSimpleReply(socket, "resp_b", "msg_b", "B"));
		const results = await Promise.all([request(), request()]);
		expect(results.map((result) => result.stopReason)).toEqual(["stop", "stop"]);
		expect(harness.sockets).toHaveLength(2);
		expect.soft(harness.sockets.filter((socket) => !socket.closed)).toHaveLength(1);
		cleanupSessionResources(sessionId);
		expect.soft(harness.sockets.map((socket) => socket.closed)).toEqual([true, true]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("lets a leased response finish after session cleanup without re-pooling its socket", async () => {
		const options = { apiKey: "sk-test", sessionId: "shared" };
		const request = () => streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages: [] }), options);
		harness.onSend((socket) => socket.emitMessage({ type: "response.created", response: { id: "active" } }));
		const active = request();
		const firstStep = await active[Symbol.asyncIterator]().next();
		expect(firstStep.done).toBe(false);
		expect(isRecord(firstStep.value) ? firstStep.value.type : undefined).toBe("start");
		const [leased] = harness.sockets;
		cleanupSessionResources(options.sessionId);
		expect(leased.closed).toBe(false);
		harness.onSend((socket) => emitSimpleReply(socket, "next", "msg", "ok"));
		expect((await request().result()).responseId).toBe("next");
		leased.emitMessage({ type: "response.completed", response: { id: "active", status: "completed", output: [] } });
		expect((await active.result()).stopReason).toBe("stop");
		expect(harness.sockets.map((socket) => socket.closed)).toEqual([true, false]);
	});

	it("settles an active iterator when the native close event arrives asynchronously", async () => {
		vi.stubGlobal(
			"WebSocket",
			class extends WebSocket {
				override close(code?: number, reason?: string) {
					queueMicrotask(() => super.close(code, reason));
				}
			},
		);
		const ws = new NativeResponsesWS(new OpenAI({ apiKey: "sk-test" }), { headers: {} });
		await new Promise<void>((resolve) => {
			ws.socket.once("open", resolve);
		});
		const iterator = ws.stream();
		const openStep = await iterator.next();
		expect(getEventType(openStep.value)).toBe("open");
		const pending = iterator.next();
		ws.dispose();
		const step = await Promise.race([
			pending,
			new Promise<undefined>((resolve) => {
				setImmediate(() => resolve(undefined));
			}),
		]);
		expect(getEventType(step?.value)).toBe("close");
	});

	it("keeps hosted deadline items in the WebSocket baseline and sends renewal only in the delta", async () => {
		const model = createOpenAIModel({ id: "gpt-6.3-astra", compat: { supportsPersistentMode: true } });
		const options = { sessionId: "ws-persistent", apiKey: "sk-test-key", persistent: true };
		const item = {
			type: "reasoning_deadline",
			id: "rd_1",
			reason: "activated",
			deadline: "2026-12-12T01:00:00.112233445Z",
		};
		harness.onSend((socket) => {
			socket.emitMessage({ type: "response.output_item.done", output_index: 0, item });
			socket.emitMessage({
				type: "response.completed",
				response: { id: "resp_first", status: "completed", output: [item] },
			});
		});
		harness.onSend((socket) => emitSimpleReply(socket, "resp_second", "msg_2", "done"));
		const prompt = { role: "user" as const, content: "continue", timestamp: 1 };
		const first = await streamOpenAIResponses(model, normalizeContext({ messages: [prompt] }), options).result();
		expect(first.persistentDeadline?.deadline).toBe(item.deadline);
		const second = await streamOpenAIResponses(model, normalizeContext({ messages: [prompt, first, prompt] }), {
			...options,
			renewPersistentDeadline: true,
		}).result();
		expect(second.stopReason).toBe("stop");
		expect(harness.sent[1].payload.previous_response_id).toBe("resp_first");
		expect(harness.sent[1].payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "continue" }] },
			{ type: "configuration_update", reasoning: { experimental: { persistent: { deadline: "24h" } } } },
		]);
	});

	it.each(["responses", "codex"])("uses an explicit %s connection key without prompt caching", async (route) => {
		const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
		for (const [index, connectionKey] of ["socket-a", "socket-a", "socket-b"].entries()) {
			harness.onSend((socket) => emitSimpleReply(socket, `response-${index}`, `msg-${index}`, "ok"));
			const options = {
				cacheRetention: "none",
				sessionId: "shared",
				connectionKey,
				transport: "websocket",
				maxRetries: 0,
			} as const;
			const event =
				route === "codex"
					? streamOpenAICodexResponses(
							{
								...createOpenAIModel(),
								api: "openai-codex-responses",
								provider: "openai-codex",
								baseUrl: "https://chatgpt.com/backend-api",
							},
							context,
							{ ...options, apiKey: `aaa.${codexTokenPayload}.bbb` },
						)
					: streamOpenAIResponses(createOpenAIModel(), context, { ...options, apiKey: "sk-test-key" });
			expect((await event.result()).stopReason).toBe("stop");
			expect(harness.sent[index]?.payload.prompt_cache_key).toBeUndefined();
		}
		expect(harness.sockets).toHaveLength(2);
		expect(harness.sent[1]?.socketId).toBe(harness.sent[0]?.socketId);
		expect(harness.sent[2]?.socketId).not.toBe(harness.sent[0]?.socketId);
	});

	// #12444: the current output limit must travel with the delta without invalidating its baseline.
	it("reuses one session socket across turns when reasoning effort and the output limit change", async () => {
		const model = createOpenAIModel();
		const sessionId = "ws-session-delta";

		harness.onSend((socket) => emitSimpleReply(socket, "resp_turn_1", "msg_turn_1", "OK"));
		harness.onSend((socket) => emitSimpleReply(socket, "resp_turn_2", "msg_turn_2", "FALCON"));

		const turn1Context: TranscriptContext = normalizeContext({
			systemPrompt: "Be concise.",
			messages: [{ role: "user", content: "Remember FALCON.", timestamp: 1 }],
		});
		const turn1 = await streamOpenAIResponses(model, turn1Context, {
			apiKey: "sk-test-key",
			sessionId,
			reasoningEffort: "medium",
			maxTokens: 1024,
			transport: "auto",
		}).result();

		expect(turn1.stopReason).toBe("stop");
		expect(turn1.responseId).toBe("resp_turn_1");
		expect(harness.sockets).toHaveLength(1);
		expect(harness.sockets[0]?.url).toBe("wss://api.openai.com/v1/responses");
		expect(harness.sockets[0]?.headers.authorization).toBe("Bearer sk-test-key");
		expect(harness.sent[0]?.payload).toMatchObject({
			type: "response.create",
			model: "gpt-6.2-sol",
			store: false,
			max_output_tokens: 1024,
		});
		expect(harness.sent[0]?.payload.stream).toBeUndefined();
		expect(harness.sent[0]?.payload.previous_response_id).toBeUndefined();

		const turn2Context: TranscriptContext = normalizeContext({
			systemPrompt: "Be concise.",
			messages: [
				{ role: "user", content: "Remember FALCON.", timestamp: 1 },
				turn1,
				{ role: "user", content: "What word?", timestamp: 2 },
			],
		});
		const turn2 = await streamOpenAIResponses(model, turn2Context, {
			apiKey: "sk-test-key",
			sessionId,
			reasoningEffort: "high",
			maxTokens: 768,
			transport: "auto",
		}).result();

		expect(turn2.stopReason).toBe("stop");
		expect(harness.sockets).toHaveLength(1);
		expect(harness.sent[1]?.socketId).toBe(harness.sent[0]?.socketId);
		expect(harness.sent[1]?.payload.previous_response_id).toBe("resp_turn_1");
		expect(harness.sent[1]?.payload.max_output_tokens).toBe(768);
		// Only the new user turn + configuration_update item should be sent on Turn 2.
		expect(harness.sent[1]?.payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "What word?" }] },
			{ type: "configuration_update", reasoning: { effort: "high" } },
		]);

		cleanupSessionResources(sessionId);
		expect(harness.sockets[0]?.closed).toBe(true);
	});

	it("records a delta's full prefix once and re-reads input retained by a payload hook", async () => {
		const model = createOpenAIModel();
		const options = { sessionId: "ws-snapshot", apiKey: "sk-test" };
		const prompt = { role: "user" as const, content: "start", timestamp: 1 };
		const next = { ...prompt, content: "next" };
		for (const id of ["one", "two", "three", "four"]) {
			harness.onSend((socket) => emitSimpleReply(socket, id, `msg_${id}`, "ok"));
		}
		const first = await streamOpenAIResponses(model, normalizeContext({ messages: [prompt] }), options).result();
		const messages = [prompt, first, next];
		const stringify = vi.spyOn(JSON, "stringify");
		const second = await streamOpenAIResponses(model, normalizeContext({ messages }), options).result();
		const serialized: unknown[] = stringify.mock.calls.map((args): unknown => args[0]);
		stringify.mockRestore();
		expect(
			serialized.filter((value) => {
				if (!isRecord(value) || value.role !== "user" || !Array.isArray(value.content)) {
					return false;
				}
				const firstPart: unknown = value.content[0];
				return isMutableTextPart(firstPart) && firstPart.text === "start";
			}),
		).toHaveLength(1);
		messages.push(second, next);
		let retained: { text: string } | undefined;
		const third = await streamOpenAIResponses(model, normalizeContext({ messages }), {
			...options,
			onPayload(payload) {
				if (!isRecord(payload) || !Array.isArray(payload.input)) {
					throw new Error("Expected payload input array");
				}
				const firstItem: unknown = payload.input[0];
				if (!isRecord(firstItem) || !Array.isArray(firstItem.content)) {
					throw new Error("Expected first input content array");
				}
				const firstPart: unknown = firstItem.content[0];
				if (!isMutableTextPart(firstPart)) {
					throw new Error("Expected mutable text part");
				}
				retained = firstPart;
			},
			onProviderStreamEvent() {
				if (retained) {
					retained.text = "edited";
				}
			},
		}).result();
		messages.push(third, next);
		await streamOpenAIResponses(model, normalizeContext({ messages }), options).result();
		expect(harness.sent.map(({ payload }) => payload.previous_response_id)).toEqual([
			undefined,
			"one",
			"two",
			undefined,
		]);
		expect(harness.sent[3].payload.input).toHaveLength(7);
	});

	it.each(["openai-responses", "openai-codex-responses"] as const)(
		"sends real native video results in the continuation delta (%s)",
		async (api) => {
			const calls = [
				{
					type: "video_metadata_call",
					id: "vmc_1",
					call_id: "call_1",
					execution: "client",
					video_id: "video_1",
				},
				{
					type: "video_read_call",
					id: "vrc_2",
					call_id: "call_2",
					execution: "client",
					status: "completed",
					video_id: "video_1",
					start_seconds: 0,
					end_seconds: 1,
					modalities: ["frames"],
				},
			];
			harness.onSend((socket) => {
				for (const [output_index, item] of calls.entries()) {
					socket.emitMessage({ type: "response.output_item.done", output_index, item });
				}
				socket.emitMessage({
					type: "response.completed",
					response: { id: "resp_video", status: "completed", output: calls },
				});
			});
			harness.onSend((socket) => emitSimpleReply(socket, "resp_done", "msg_done", "Done"));

			const model = createOpenAIModel({ id: "gpt-6.3-astra", input: ["text", "video"], compat: undefined });
			const options = { sessionId: "ws-video-delta", transport: "websocket-cached" as const };
			const tools = [{ type: "video_read", execution: "client" }];
			const reference = { type: "input_video_reference", execution: "client", video_id: "video_1" };
			const stream = (context: TranscriptContext) =>
				api === "openai-responses"
					? streamOpenAIResponses(model, context, { ...options, apiKey: "sk-test-key" })
					: streamOpenAICodexResponses(
							{ ...model, api, provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" },
							context,
							{
								...options,
								apiKey: `aaa.${codexTokenPayload}.bbb`,
								// Low-level callers can supply the native protocol in their own payload hook.
								onPayload(payload) {
									const body = asRecord(payload, "payload");
									const bodyInput = asUnknownArray(body.input, "payload input");
									return { ...body, tools, input: [{ role: "user", content: [reference] }, ...bodyInput] };
								},
							},
						);
			const initial = normalizeContext({
				messages: [
					{
						role: "user",
						content:
							api === "openai-responses"
								? [{ type: "video", mimeType: "video/mp4", source: { kind: "client", videoId: "video_1" } }]
								: "Watch",
						timestamp: 1,
					},
				],
			});
			const first = await stream(initial).result();
			expect(first.stopReason, first.errorMessage).toBe("toolUse");
			expect(harness.sent[0]?.payload).toMatchObject({ tools, include: ["reasoning.encrypted_content"] });
			expect(harness.sent[0]?.payload.input).toContainEqual({ role: "user", content: [reference] });

			const metadata = { duration_seconds: 1, width: 320, height: 240, source_fps: 24, has_audio: false };
			const video = { frames: [{ timestamp_seconds: 0, image_url: "data:image/jpeg;base64,aW1hZ2U=" }] };
			const second = await stream(
				normalizeContext({
					messages: [
						...initial.messages,
						first,
						...calls.map((call, index) => ({
							role: "toolResult" as const,
							toolCallId: `${call.call_id}|${call.id}`,
							toolName: call.type,
							content: [{ type: "text" as const, text: JSON.stringify(index === 0 ? metadata : video) }],
							isError: false,
							timestamp: 2,
						})),
					],
				}),
			).result();
			expect(second.stopReason, second.errorMessage).toBe("stop");
			expect(harness.sockets).toHaveLength(1);
			expect(harness.sent[1]?.payload.previous_response_id).toBe("resp_video");
			expect(harness.sent[1]?.payload.input).toEqual([
				{ type: "video_metadata_call_output", execution: "client", call_id: "call_1", output: metadata },
				{
					type: "video_read_call_output",
					execution: "client",
					status: "completed",
					call_id: "call_2",
					output: video,
				},
			]);
		},
	);

	it("skips incremental previous_response_id when transport is websocket or disableContinuation is true", async () => {
		const model = createOpenAIModel();
		const sessionId = "ws-session-no-delta";

		harness.onSend((socket) => emitSimpleReply(socket, "resp_1", "msg_1", "first"));
		harness.onSend((socket) => emitSimpleReply(socket, "resp_warm", "msg_warm", "w"));
		harness.onSend((socket) => emitSimpleReply(socket, "resp_2", "msg_2", "second"));

		const ctx1 = normalizeContext({
			systemPrompt: "sys",
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const turn1 = await streamOpenAIResponses(model, ctx1, {
			apiKey: "sk-test-key",
			sessionId,
			transport: "websocket-cached",
		}).result();

		// Cache warming sets disableContinuation: true; it must send full input without clearing Turn 1's baseline.
		const warm = await streamOpenAIResponses(model, ctx1, {
			apiKey: "sk-test-key",
			sessionId,
			transport: "websocket-cached",
			disableContinuation: true,
		}).result();
		expect(warm.stopReason).toBe("stop");
		expect(harness.sent[1]?.payload.previous_response_id).toBeUndefined();

		const ctx2 = normalizeContext({
			systemPrompt: "sys",
			messages: [
				{ role: "user", content: "hello", timestamp: 1 },
				turn1,
				{ role: "user", content: "next", timestamp: 2 },
			],
		});
		const turn2 = await streamOpenAIResponses(model, ctx2, {
			apiKey: "sk-test-key",
			sessionId,
			transport: "websocket-cached",
		}).result();
		expect(turn2.stopReason).toBe("stop");
		expect(harness.sent[2]?.payload.previous_response_id).toBe("resp_1");
		expect(harness.sent.map(({ socketId }) => socketId)).toEqual([1, 2, 1]);

		// Explicit transport: "websocket" disables incremental deltas.
		harness.onSend((socket) => emitSimpleReply(socket, "resp_3", "msg_3", "third"));
		const ctx3 = normalizeContext({
			systemPrompt: "sys",
			messages: [
				{ role: "user", content: "hello", timestamp: 1 },
				turn1,
				{ role: "user", content: "next", timestamp: 2 },
				turn2,
				{ role: "user", content: "third", timestamp: 3 },
			],
		});
		await streamOpenAIResponses(model, ctx3, {
			apiKey: "sk-test-key",
			sessionId,
			transport: "websocket",
		}).result();
		expect(harness.sent[3]?.payload.previous_response_id).toBeUndefined();
	});

	it("recovers once on previous_response_not_found by reconnecting and sending full input", async () => {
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
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("http", "unexpected"));
			const options = { sessionId: "dropped-delta" };
			const request = (context: TranscriptContext) =>
				route === "codex"
					? streamOpenAICodexResponses(getBuiltinModel("openai-codex", "gpt-6.3-astra"), context, {
							...options,
							apiKey: `aaa.${codexTokenPayload}.bbb`,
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
				{ apiKey: `aaa.${codexTokenPayload}.bbb`, sessionId, transport: "auto" },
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
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(createSseReplyResponse("first", "One"))
			.mockResolvedValueOnce(createSseReplyResponse("third", "Three"));
		const request = (baseUrl: string) =>
			streamOpenAICodexResponses(
				{ ...createOpenAIModel(), api: "openai-codex-responses", provider: "openai-codex", baseUrl },
				normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
				{ apiKey: `aaa.${codexTokenPayload}.bbb`, sessionId: "ws-routes", transport: "auto", maxRetries: 0 },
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

	it("authenticates the catalog's Cloudflare route and sends only an exact branch extension", async () => {
		const models = createModels();
		models.setProvider(cloudflareAIGatewayProvider());
		const model = models.getModel("cloudflare-ai-gateway", "gpt-6.3-astra");
		if (!model) {
			throw new Error("Missing Cloudflare Astra model");
		}
		const options = {
			sessionId: "gateway-session",
			env: { CLOUDFLARE_API_KEY: "gateway-token", CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_GATEWAY_ID: "gw" },
			samplingParams: { background: false },
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("http", "unexpected"));
		for (const id of ["first", "warm", "second", "branch"]) {
			harness.onSend((socket) => emitSimpleReply(socket, id, `msg_${id}`, "ok"));
		}
		const prompt = { role: "user" as const, content: "one", timestamp: 1 };
		const next = { ...prompt, content: "two", timestamp: 2 };
		const first = await models.completeSimple(model, { messages: [prompt] }, options);
		expect(first.responseId, first.errorMessage).toBe("first");
		const warm = await models.completeSimple(
			model,
			{ messages: [prompt] },
			getCacheWarmingRequestOptions(options, new AbortController().signal),
		);
		expect(warm.responseId).toBe("warm");
		const second = await models.completeSimple(model, { messages: [prompt, first, next] }, options);
		await models.completeSimple(
			model,
			{ messages: [prompt, first, { ...next, content: "edit" }, second, prompt] },
			options,
		);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(harness.sent.map(({ socketId }) => socketId)).toEqual([1, 2, 1, 1]);
		expect(harness.sockets[1].closed).toBe(true);
		expect(harness.sockets[1].headers).toEqual(harness.sockets[0].headers);
		expect(harness.sockets[0].url).toBe("wss://gateway.ai.cloudflare.com/v1/acc/gw/openai/responses");
		expect(harness.sockets[0].headers).toMatchObject({
			"cf-aig-authorization": "Bearer gateway-token",
			"session-id": "gateway-session",
		});
		expect(harness.sockets[0].headers.authorization).toBeUndefined();
		expect(harness.sent[0].payload).toMatchObject({ type: "response.create", model: model.id, store: false });
		expect(harness.sent[0].payload.stream).toBeUndefined();
		expect(harness.sent[0].payload.background).toBeUndefined();
		expect(harness.sent[1].payload).toEqual({ ...harness.sent[0].payload, max_output_tokens: 16 });
		expect(harness.sent[2].payload.previous_response_id).toBe("first");
		expect(harness.sent[2].payload.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "two" }] }]);
		expect(harness.sent[3].payload.previous_response_id).toBeUndefined();
		expect(harness.sent[3].payload.input).toHaveLength(5);
	});

	it("routes upgrades by the final payload hook headers", async () => {
		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
		for (const signature of ["first", "second"]) {
			harness.onSend((socket) => emitSimpleReply(socket, signature, "msg", "ok"));
			let signed: string | undefined;
			const response = await streamOpenAIResponses(gatewayModel, context, {
				sessionId: "dynamic",
				headers: { ...gatewayHeaders, "X-Remove": "static" },
				onPayload: () => {
					signed = signature;
				},
				getPayloadHeaders: () => (signed !== undefined ? { "x-signature": signed, "x-remove": null } : undefined),
			}).result();
			expect(response.responseId, response.errorMessage).toBe(signature);
		}
		expect(harness.sockets.map(({ headers }) => headers["x-signature"])).toEqual(["first", "second"]);
		for (const { headers } of harness.sockets) {
			expect(headers["x-remove"]).toBeUndefined();
		}
	});

	it("respects the SDK's final BYOK alias and isolates sockets by signed headers", async () => {
		vi.stubEnv("OPENAI_CUSTOM_HEADERS", "Cf-Aig-Byok-Alias: named");
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => createSseReplyResponse("http", "ok"));
		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
		const options = { sessionId: "gateway-auth", headers: gatewayHeaders };
		harness.onSend((socket) => emitSimpleReply(socket, "default", "msg_1", "ok"));
		harness.onSend((socket) => emitSimpleReply(socket, "override", "msg_2", "ok"));
		const named = await streamOpenAIResponses(gatewayModel, context, options).result();
		expect(named.responseId).toBe("http");
		expect(named.diagnostics).toBeUndefined();
		expect(new Headers(fetchSpy.mock.calls[0][1]?.headers).get("cf-aig-byok-alias")).toBe("named");
		const model = { ...gatewayModel, headers: { "CF-AIG-BYOK-ALIAS": "other" } };
		for (const [alias, signature] of [
			["default", "one"],
			[null, "two"],
		] as const) {
			await streamOpenAIResponses(model, context, {
				...options,
				headers: {
					...gatewayHeaders,
					Authorization: "Bearer provider-key",
					"cf-aig-byok-alias": alias,
					"x-signature": signature,
				},
			}).result();
		}
		expect(harness.sockets.map(({ headers }) => headers["x-signature"])).toEqual(["one", "two"]);
		for (const { headers } of harness.sockets) {
			expect(headers["cf-aig-byok-alias"]).toBeUndefined();
			expect(headers.authorization).toBe("Bearer provider-key");
		}
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ code: 1009, maxRetries: undefined },
		{ code: 1006, maxRetries: 0 },
	])("replays full input over HTTP on gateway close $code (retries: $maxRetries)", async ({ code, maxRetries }) => {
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
		expect(requestUrl(url)).toBe(`${gatewayModel.baseUrl}/responses`);
		expect(new Headers(request?.headers).get("cf-aig-authorization")).toBe("Bearer gateway-token");
		const body = parseJsonObject(request?.body);
		expect(body.previous_response_id).toBeUndefined();
		expect(body.input).toHaveLength(3);
	});

	it.each(["openai", "codex"] as const)(
		"does not silently continue a caller-owned %s response chain on an ordinary request",
		async (route) => {
			const prompt = { role: "user" as const, content: "one", timestamp: 1 };
			const run = (messages: Parameters<typeof normalizeContext>[0]["messages"], withCallerParent = false) =>
				route === "codex"
					? streamOpenAICodexResponses(
							getBuiltinModel("openai-codex", "gpt-6.3-astra"),
							normalizeContext({ messages }),
							{
								sessionId: "caller-chain-codex",
								apiKey: `aaa.${codexTokenPayload}.bbb`,
								...(withCallerParent
									? {
											onPayload: (payload) => ({
												...asRecord(payload, "payload"),
												previous_response_id: "caller",
											}),
										}
									: {}),
							},
						).result()
					: streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages }), {
							sessionId: "caller-chain-openai",
							apiKey: "sk-test",
							...(withCallerParent ? { samplingParams: { previous_response_id: "caller" } } : {}),
						}).result();
			harness.onSend((socket) => emitSimpleReply(socket, "seed", "msg_0", "seed"));
			harness.onSend((socket) => emitSimpleReply(socket, "first", "msg_1", "ok"));
			harness.onSend((socket) => emitSimpleReply(socket, "second", "msg_2", "ok"));
			harness.onSend((socket) => emitSimpleReply(socket, "caller_2", "msg_3", "ok"));
			harness.onSend((socket) => emitSimpleReply(socket, "fourth", "msg_4", "ok"));
			await run([prompt]);
			const first = await run([prompt], true);
			const second = await run([prompt, first, prompt]);
			await run([prompt], true);
			await run([prompt, first, prompt, second, prompt]);
			expect(harness.sent.map(({ payload }) => payload.previous_response_id)).toEqual([
				undefined,
				"caller",
				undefined,
				"caller",
				undefined,
			]);
			expect(harness.sent[2].payload.input).toHaveLength(3);
			expect(harness.sent[4].payload.input).toHaveLength(5);
		},
	);

	it.each(["gateway", "codex"] as const)("does not retry a missing caller-owned parent on %s", async (route) => {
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
							apiKey: `aaa.${codexTokenPayload}.bbb`,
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

	it.each<[string, Model<"openai-responses">, OpenAIResponsesOptions]>([
		["Cloudflare /compat", { ...gatewayModel, baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/gw/compat" }, {}],
		[
			"Cloudflare Workers AI",
			{ ...gatewayModel, baseUrl: "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1" },
			{},
		],
		["an unrelated proxy", createOpenAIModel({ provider: "opencode", baseUrl: "https://example.test/v1" }), {}],
		["explicit SSE", createOpenAIModel(), { transport: "sse" }],
		[
			"a named key with explicit WebSocket",
			gatewayModel,
			{ transport: "websocket", headers: { "Cf-Aig-Byok-Alias": "other" } },
		],
		["background execution", gatewayModel, { samplingParams: { background: true } }],
		["a provider summary with explicit SSE", gatewayModel, { providerSummary: {}, transport: "sse" }],
		[
			"a provider summary with a named key",
			gatewayModel,
			{ providerSummary: {}, headers: { "cf-aig-byok-alias": "other" } },
		],
	])("uses HTTP for %s", async (_, model, options) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("http", "ok"));
		harness.onSend((socket) => emitSimpleReply(socket, "unexpected", "msg", "ok"));
		const result = await streamOpenAIResponses(model, normalizeContext({ messages: [] }), {
			apiKey: "sk-test",
			...options,
		}).result();
		expect(result.responseId, result.errorMessage).toBe("http");
		expect(harness.sockets).toHaveLength(0);
	});

	it.each([createOpenAIModel(), gatewayModel])("honors an injected fetch on $provider", async (model) => {
		const customFetch = vi.fn<typeof globalThis.fetch>(async () => createSseReplyResponse("resp_custom", "custom"));
		const customResult = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 3 }] }),
			{ apiKey: "sk-test", transport: "auto", fetch: customFetch },
		).result();
		expect(customResult.stopReason).toBe("stop");
		expect(harness.sockets).toHaveLength(0);
		expect(customFetch).toHaveBeenCalledTimes(1);
	});

	it("closes and evicts the pooled socket when the consumer exits mid-stream", async () => {
		const localHarness = new FakeWebSocketHarness();
		localHarness.onSend((socket) => {
			socket.emitMessage({ type: "response.created", sequence_number: 0, response: { id: "resp_abandoned" } });
		});
		localHarness.onSend((socket) => {
			emitSimpleReply(socket, "resp_fresh", "msg_fresh", "Fresh reply");
		});
		localHarness.install();

		const first = await streamOpenAIResponses(
			createOpenAIModel(),
			normalizeContext({ messages: [{ role: "user", content: "first", timestamp: 1 }] }),
			{
				apiKey: "sk-test",
				sessionId: "sess-early-exit",
				transport: "auto",
				onProviderStreamEvent: () => {
					throw new Error("consumer aborted mid-stream");
				},
			},
		).result();
		expect(first.stopReason).toBe("error");
		expect(first.errorMessage).toContain("consumer aborted mid-stream");
		expect(localHarness.sockets).toHaveLength(1);
		expect(localHarness.sockets[0]?.closed).toBe(true);

		const second = await streamOpenAIResponses(
			createOpenAIModel(),
			normalizeContext({ messages: [{ role: "user", content: "second", timestamp: 2 }] }),
			{
				apiKey: "sk-test",
				sessionId: "sess-early-exit",
				transport: "auto",
			},
		).result();
		expect(second.stopReason).toBe("stop");
		expect(second.responseId).toBe("resp_fresh");
		expect(localHarness.sockets).toHaveLength(2);
	});

	it("attempts WebSocket with a Pi-tagged transport fetch and reuses that fetch on SSE fallback", async () => {
		const model = createOpenAIModel();
		let taggedFetchCalls = 0;
		const taggedFetch = markTransportFetch(async () => {
			taggedFetchCalls++;
			return createSseReplyResponse("resp_sse_tagged", "from-tagged-sse");
		});

		// 1. With a working WebSocket, Pi's tagged transport fetch still allows WebSocket transport.
		harness.onSend((socket) => emitSimpleReply(socket, "resp_ws_tagged", "msg_ws", "from-ws"));
		const wsResult = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "ws", timestamp: 1 }] }),
			{ apiKey: "sk-test-key", sessionId: "ws-tagged-ok", transport: "auto", fetch: taggedFetch },
		).result();
		expect(wsResult.stopReason).toBe("stop");
		expect(wsResult.responseId).toBe("resp_ws_tagged");
		expect(harness.sockets).toHaveLength(1);
		expect(taggedFetchCalls).toBe(0);

		// 2. When WebSocket fails before streaming, SSE fallback uses the same Pi-tagged session fetch.
		harness.onConnect((socket) => socket.emitError("ECONNREFUSED"));
		const fallbackResult = await streamOpenAIResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "fallback", timestamp: 2 }] }),
			{
				apiKey: "sk-test-key",
				sessionId: "ws-tagged-fallback",
				transport: "auto",
				fetch: taggedFetch,
				maxRetries: 0,
			},
		).result();
		expect(fallbackResult.stopReason).toBe("stop");
		expect(fallbackResult.responseId).toBe("resp_sse_tagged");
		expect(taggedFetchCalls).toBe(1);
	});

	it("reports server errors with malformed headers instead of throwing TypeError", async () => {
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

	it("IMP-136: dispatches text and binary synchronously again after queued Blob frames", async () => {
		const rawSockets: TestRawMessageWebSocket[] = [];
		vi.stubGlobal(
			"WebSocket",
			class extends TestRawMessageWebSocket {
				constructor() {
					super();
					rawSockets.push(this);
				}
			},
		);
		const ws = new NativeResponsesWS(new OpenAI({ apiKey: "sk-test" }), { headers: {} });
		try {
			const raw = rawSockets.at(0);
			if (!raw) {
				throw new Error("Expected raw socket");
			}
			raw.emitOpen();
			const bytes = Promise.withResolvers<ArrayBuffer>();
			const frames: unknown[] = [];
			ws.socket.on("message", (data: unknown) => {
				frames.push(data);
			});
			const encoder = new TextEncoder();
			const frame = (id: string) => JSON.stringify({ type: "response.created", response: { id } });
			const blob = new Blob([frame("blob")]);
			vi.spyOn(blob, "arrayBuffer").mockReturnValue(bytes.promise);
			raw.emitData(blob);
			raw.emitData(frame("queued"));
			expect(frames).toEqual([]);

			bytes.resolve(encoder.encode(frame("blob")).buffer);
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			expect(frames).toEqual([frame("blob"), frame("queued")]);

			raw.emitData(frame("text"));
			raw.emitData(encoder.encode(frame("binary")).buffer);
			expect(frames).toEqual([frame("blob"), frame("queued"), frame("text"), frame("binary")]);
		} finally {
			ws.dispose();
		}
	});

	it("routes blob decode failures to the socket error handler and keeps later frames flowing", async () => {
		const rawSockets: TestRawMessageWebSocket[] = [];
		vi.stubGlobal(
			"WebSocket",
			class extends TestRawMessageWebSocket {
				constructor() {
					super();
					rawSockets.push(this);
					queueMicrotask(() => this.emitOpen());
				}
			},
		);
		const ws = new NativeResponsesWS(new OpenAI({ apiKey: "sk-test" }), { headers: {} });
		await new Promise<void>((resolve) => {
			ws.socket.once("open", resolve);
		});
		const iterator = ws.stream();
		const openStep = await iterator.next();
		expect(getEventType(openStep.value)).toBe("open");
		const rawSocket = rawSockets.at(0);
		if (rawSocket === undefined) {
			throw new Error("Expected raw socket");
		}
		rawSocket.emitData({ arrayBuffer: () => Promise.reject(new Error("blob decode failed")) });
		const failure = await iterator.next();
		expect(getEventType(failure.value)).toBe("error");
		expect(getEventErrorMessage(failure.value)).toContain("blob decode failed");

		rawSocket.emitData(JSON.stringify({ type: "response.created", response: { id: "resp_after_error" } }));
		const recovered = await iterator.next();
		expect(recovered.value).toMatchObject({
			type: "message",
			message: { type: "response.created", response: { id: "resp_after_error" } },
		});
		ws.dispose();
	});

	it("keeps dispatch working after a frame listener throws", async () => {
		const rawSockets: TestRawMessageWebSocket[] = [];
		vi.stubGlobal(
			"WebSocket",
			class extends TestRawMessageWebSocket {
				constructor() {
					super();
					rawSockets.push(this);
					queueMicrotask(() => this.emitOpen());
				}
			},
		);
		const ws = new NativeResponsesWS(new OpenAI({ apiKey: "sk-test" }), { headers: {} });
		await new Promise<void>((resolve) => {
			ws.socket.once("open", resolve);
		});
		const iterator = ws.stream();
		const openStep = await iterator.next();
		expect(getEventType(openStep.value)).toBe("open");
		const rawSocket = rawSockets.at(0);
		if (rawSocket === undefined) {
			throw new Error("Expected raw socket");
		}
		const throwingListener = () => {
			throw new Error("frame listener failed");
		};
		ws.socket.on("message", throwingListener);
		rawSocket.emitData(JSON.stringify({ type: "response.created", response: { id: "resp_before_throw" } }));
		const received: unknown[] = [];
		while (!received.some((item) => getEventType(item) === "error")) {
			const step = await iterator.next();
			expect(step.done).toBe(false);
			if (step.done !== true) {
				received.push(step.value);
			}
		}
		expect(received.some((item) => getEventType(item) === "message")).toBe(true);
		const errorEvent = received.find((item) => getEventType(item) === "error");
		expect(getEventErrorMessage(errorEvent)).toContain("frame listener failed");

		ws.socket.off("message", throwingListener);
		rawSocket.emitData(JSON.stringify({ type: "response.created", response: { id: "resp_after_throw" } }));
		const recovered = await iterator.next();
		expect(recovered.value).toMatchObject({
			type: "message",
			message: { type: "response.created", response: { id: "resp_after_throw" } },
		});
		ws.dispose();
	});
});
