import { describe, expect, it, vi } from "vitest";
import { isRecord } from "../src/api/json-request.ts";
import { stream as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { TranscriptContext } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { asRecord, asRecordArray } from "./json-body-helpers.ts";
import { codexApiKey } from "./openai-responses-fixtures.ts";
import { createOpenAIModel, installResponsesWebSocketHarness } from "./openai-responses-websocket-fixtures.ts";
import { emitSimpleReply } from "./responses-websocket.ts";

function isMutableTextPart(value: unknown): value is { text: string } {
	return isRecord(value) && typeof value.text === "string";
}

describe("Responses WebSocket continuation", () => {
	it("keeps hosted deadline items in the WebSocket baseline and sends renewal only in the delta", async () => {
		const harness = installResponsesWebSocketHarness();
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
		const harness = installResponsesWebSocketHarness();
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
							{ ...options, apiKey: codexApiKey },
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
		const harness = installResponsesWebSocketHarness();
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
		const harness = installResponsesWebSocketHarness();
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
			const harness = installResponsesWebSocketHarness();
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
								apiKey: codexApiKey,
								// Low-level callers can supply the native protocol in their own payload hook.
								onPayload(payload) {
									const body = asRecord(payload, "payload");
									const bodyInput = asRecordArray(body.input, "payload input");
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
		const harness = installResponsesWebSocketHarness();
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

	it.each(["openai", "codex"] as const)(
		"does not silently continue a caller-owned %s response chain on an ordinary request",
		async (route) => {
			const harness = installResponsesWebSocketHarness();
			const prompt = { role: "user" as const, content: "one", timestamp: 1 };
			const run = (messages: Parameters<typeof normalizeContext>[0]["messages"], withCallerParent = false) =>
				route === "codex"
					? streamOpenAICodexResponses(
							getBuiltinModel("openai-codex", "gpt-6.3-astra"),
							normalizeContext({ messages }),
							{
								sessionId: "caller-chain-codex",
								apiKey: codexApiKey,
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
});
