import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRecord } from "../src/api/json-request.ts";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
	streamSimple as streamSimpleOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Context, FetchFunction, StreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	buildCodexModel,
	CodexTestWebSocket,
	completedSSE,
	completedTurn,
	mockToken,
	parseRequest,
	summarizeInput,
	textEvents,
} from "./openai-codex-stream-fixtures.ts";

const model = buildCodexModel();
const emptyContext = normalizeContext({ messages: [] });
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
	fetch: vi.fn<FetchFunction>(),
});

afterEach(() => {
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("openai-codex cached websockets", () => {
	it("forwards auto transport and raw provider events from streamSimple", async () => {
		const apiKey = mockToken();
		const fetch = vi.fn<FetchFunction>();
		const onProviderStreamEvent = vi.fn<NonNullable<StreamOptions["onProviderStreamEvent"]>>();
		const send = vi.fn<(data: string) => void>();
		let handshake = new Headers();

		class MockWebSocket extends CodexTestWebSocket {
			constructor(_url: string, options?: { headers?: HeadersInit }) {
				super();
				handshake = new Headers(options?.headers);
			}

			send(data: string): void {
				send(data);
				this.emitMessages([
					...textEvents(),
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
				]);
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);
		const result = await streamSimpleOpenAICodexResponses(model, firstContext, {
			apiKey,
			sessionId: "session-auto",
			transport: "auto",
			fetch,
			// #10429: the handshake retains caller overrides/deletions but protects auth identity.
			headers: {
				originator: "my-app",
				"User-Agent": null,
				Authorization: "Bearer ignored",
				"chatgpt-account-id": null,
			},
			onProviderStreamEvent,
		}).result();

		expect(result).toMatchObject({ stopReason: "stop", endTurn: false });
		expect(send).toHaveBeenCalledOnce();
		expect(onProviderStreamEvent.mock.calls.map(([event]) => (isRecord(event) ? event.type : undefined))).toEqual([
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
			"response.output_item.done",
			"response.done",
		]);
		expect(onProviderStreamEvent.mock.calls.map(([, eventModel]) => eventModel)).toEqual([
			model,
			model,
			model,
			model,
			model,
		]);
		expect(handshake.get("session-id")).toBe("session-auto");
		expect(handshake.has("session_id")).toBe(false);
		expect(handshake.get("x-client-request-id")).toBe("session-auto");
		expect(handshake.get("originator")).toBe("my-app");
		expect(handshake.has("user-agent")).toBe(false);
		expect(handshake.get("authorization")).toBe(`Bearer ${apiKey}`);
		expect(handshake.get("chatgpt-account-id")).toBe("acc_test");
		expect(fetch).not.toHaveBeenCalled();
		expect(getOpenAICodexWebSocketDebugStats("session-auto")).toMatchObject({
			cachedContextRequests: 1,
			fullContextRequests: 1,
		});
	});

	// Regression for #7284: rotating accounts must not reuse a socket authenticated by another account.
	it("scopes cached websockets to the authenticated account and payload hook headers", async () => {
		const connectedHeaders: Headers[] = [];
		let responseId = 0;
		class MockWebSocket extends CodexTestWebSocket {
			constructor(_url: string, options?: { headers?: HeadersInit }) {
				super();
				connectedHeaders.push(new Headers(options?.headers));
			}
			send(): void {
				this.emitMessages([completedTurn(`resp_${++responseId}`)]);
			}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);
		const options = cachedOptions("shared-session");

		for (const account of ["account-a", "account-b", "account-a"]) {
			const reply = await streamOpenAICodexResponses(model, emptyContext, {
				...options,
				apiKey: mockToken(account),
			}).result();
			expect(reply.stopReason).toBe("stop");
		}
		let signed: string | undefined;
		const result = await streamOpenAICodexResponses(model, emptyContext, {
			...options,
			apiKey: mockToken("account-a"),
			onPayload: () => {
				signed = "fresh";
			},
			getPayloadHeaders: () => (signed === undefined ? undefined : { "x-signature": signed }),
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(connectedHeaders[2].get("x-signature")).toBe("fresh");
		expect(connectedHeaders.map((headers) => headers.get("chatgpt-account-id"))).toEqual([
			"account-a",
			"account-b",
			"account-a",
		]);
		expect(connectedHeaders.map((headers) => headers.get("authorization"))).toEqual(
			["account-a", "account-b", "account-a"].map((account) => `Bearer ${mockToken(account)}`),
		);
		expect(options.fetch).not.toHaveBeenCalled();
		expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
			connectionsCreated: 3,
			connectionsReused: 1,
		});
	});

	it("closes one-shot websockets when cacheRetention is none", async () => {
		const requests: Record<string, unknown>[] = [];
		let connections = 0;
		const didClose = vi.fn<() => void>();

		class MockWebSocket extends CodexTestWebSocket {
			private readonly id = ++connections;

			send(data: string): void {
				requests.push(parseRequest(data));
				this.emitMessages([completedTurn(`resp_${this.id}`)]);
			}

			override close(): void {
				super.close();
				didClose();
			}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);
		const options = { ...cachedOptions("one-off-summary"), cacheRetention: "none", transport: "auto" } as const;

		for (let index = 0; index < 2; index++) {
			const result = await streamOpenAICodexResponses(model, firstContext, options).result();
			expect(result.stopReason).toBe("stop");
		}

		expect(connections).toBe(2);
		expect(didClose).toHaveBeenCalledTimes(2);
		expect(requests.map((request) => request.prompt_cache_key)).toEqual([undefined, undefined]);
		expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toBeUndefined();
		expect(options.fetch).not.toHaveBeenCalled();
	});

	it("opens a fresh cached websocket before the backend connection age limit", async () => {
		vi.useFakeTimers();
		const startedAt = new Date("2026-07-03T00:00:00Z");
		vi.setSystemTime(startedAt);
		const sentConnectionIds: number[] = [];
		let connections = 0;
		class MockWebSocket extends CodexTestWebSocket {
			private readonly id = ++connections;

			send(): void {
				sentConnectionIds.push(this.id);
				this.emitMessages([completedTurn(`resp_${this.id}`)]);
			}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);
		const options = cachedOptions("aged-ws-session");

		const first = await streamOpenAICodexResponses(model, firstContext, options).result();
		vi.setSystemTime(new Date(startedAt.getTime() + 46 * 60 * 1000));
		const result = await streamOpenAICodexResponses(model, continueContext(first), options).result();

		expect(result.stopReason).toBe("stop");
		expect(connections).toBe(2);
		expect(sentConnectionIds).toEqual([1, 2]);
		expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
			connectionsCreated: 2,
			connectionsReused: 0,
		});
		expect(options.fetch).not.toHaveBeenCalled();
	});

	describe("cached websocket occupancy", () => {
		// Socket N answers its Kth request with response `resp_N_K`. After holdNextResponse(), the next
		// answer waits for respondHeld().
		function stubCodexWebSockets() {
			const sockets: CodexTestSocket[] = [];
			const held: (() => void)[] = [];
			let holdNext = false;
			class CodexTestSocket extends CodexTestWebSocket {
				readonly requests: Record<string, unknown>[] = [];
				readonly closeReasons: (string | undefined)[] = [];
				private readonly id: number;

				constructor() {
					super();
					this.id = sockets.push(this);
				}

				send(data: string): void {
					this.requests.push(parseRequest(data));
					const response = {
						id: `resp_${this.id}_${this.requests.length}`,
						status: "completed",
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					};
					const answer = () =>
						this.dispatchEvent(
							new MessageEvent("message", { data: JSON.stringify({ type: "response.completed", response }) }),
						);
					if (holdNext) {
						held.push(answer);
					} else {
						queueMicrotask(answer);
					}
					holdNext = false;
				}

				override close(_code?: number, reason?: string): void {
					super.close();
					this.closeReasons.push(reason);
				}
			}
			vi.stubGlobal("WebSocket", CodexTestSocket);
			return {
				sockets,
				holdNextResponse: () => {
					holdNext = true;
				},
				respondHeld: () => {
					for (const answer of held.splice(0)) {
						answer();
					}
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
			options.fetch.mockImplementation(async () => completedSSE());
			server.holdNextResponse();
			const leased = streamOpenAICodexResponses(model, firstContext, options).result();
			await vi.waitFor(() => expect(server.sockets[0]?.requests).toHaveLength(1));
			const failedOpen = vi.fn<() => never>(() => {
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
				let interrupted: AssistantMessage | undefined;
				if (ending === "aborted while leased") {
					const controller = new AbortController();
					server.holdNextResponse();
					const aborted = streamOpenAICodexResponses(model, continueContext(first), {
						...options,
						signal: controller.signal,
					}).result();
					await vi.waitUntil(() => cached.requests.length === 2);
					controller.abort();
					interrupted = await aborted;
				} else {
					// The server closed the connection while no request was using it.
					cached.readyState = 3;
				}
				const result = await streamOpenAICodexResponses(model, continueContext(first), options).result();

				expect(interrupted?.stopReason).toBe(ending === "aborted while leased" ? "aborted" : undefined);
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

				if (closure === "idle expiry") {
					await vi.advanceTimersByTimeAsync(5 * 60_000);
				} else {
					cleanupSessionResources(options.sessionId);
				}
				expect(cached.closeReasons).toEqual([closure === "idle expiry" ? "idle_timeout" : "debug_close"]);
				// No expiry timer is left to keep the process alive.
				expect(vi.getTimerCount()).toBe(0);
				expect(options.fetch).not.toHaveBeenCalled();
			},
		);
	});

	// Regressions for #12269 and #12444.
	it("IMP-135: sends cached WebSocket deltas without cloning the serialized reply", async () => {
		const clone = vi.spyOn(globalThis, "structuredClone");
		const sentBodies: Record<string, unknown>[] = [];

		class MockWebSocket extends CodexTestWebSocket {
			send(data: string): void {
				sentBodies.push(parseRequest(data));
				const responseId = `resp_${sentBodies.length}`;
				this.emitMessages([
					{ type: "response.created", response: { id: responseId } },
					...textEvents("OK", `msg_${sentBodies.length}`),
					completedTurn(responseId),
				]);
			}
		}
		vi.stubGlobal("WebSocket", MockWebSocket);

		const effortModel = buildCodexModel("gpt-6.2-sol", { compat: { supportsMidConvoEffort: true } });
		const options = cachedOptions("session-effort-deltas");
		const messages: Context["messages"] = [];
		for (const [turn, reasoningEffort] of (["low", "high", "high"] as const).entries()) {
			messages.push({ role: "user", content: `Turn ${turn + 1}`, timestamp: turn });
			const reply = await streamOpenAICodexResponses(effortModel, normalizeContext({ messages }), {
				...options,
				reasoningEffort,
				maxTokens: 1024 - turn * 128,
			}).result();
			messages.push(reply);
		}

		expect(sentBodies.map((body) => body.reasoning)).toEqual(
			Array.from({ length: 3 }, () => ({ effort: "low", summary: "auto" })),
		);
		expect(sentBodies.map((body) => body.previous_response_id)).toEqual([undefined, "resp_1", "resp_2"]);
		expect(sentBodies.map((body) => body.max_output_tokens)).toEqual([1024, 896, 768]);
		expect(sentBodies.map(summarizeInput)).toEqual([["user"], ["user", "configuration_update:high"], ["user"]]);
		expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
			fullContextRequests: 1,
			deltaRequests: 2,
		});
		expect(clone).not.toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: "msg_1" })]));
		expect(options.fetch).not.toHaveBeenCalled();
	});

	it.each([false, true])("sends cached deltas with retained-payload mutation: %s", async (mutatePayload) => {
		const options = cachedOptions("retained-tool-payload");
		const sentBodies: Record<string, unknown>[] = [];
		let retainedPayload: Record<string, unknown> | undefined;

		class MockWebSocket extends CodexTestWebSocket {
			send(data: string): void {
				sentBodies.push(parseRequest(data));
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
				this.emitMessages([
					{ type: "response.created", response: { id: responseId } },
					...outputEvents,
					completedTurn(responseId),
				]);
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const grammarModel = buildCodexModel("gpt-5.1-codex", { compat: { supportsOpenAIGrammarTools: true } });
		const toolContext: Context = {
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

		const first = await streamOpenAICodexResponses(grammarModel, normalizeContext(toolContext), {
			...options,
			onPayload: (payload) => {
				if (!isRecord(payload)) {
					throw new Error("Expected a request object");
				}
				retainedPayload = payload;
			},
		}).result();
		if (!retainedPayload) {
			throw new Error("Expected the payload hook to retain the request");
		}
		if (mutatePayload) {
			retainedPayload.instructions = "changed after dispatch";
		}

		const secondContext = normalizeContext({
			...toolContext,
			messages: [
				...toolContext.messages,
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
		await streamOpenAICodexResponses(grammarModel, secondContext, {
			...options,
		}).result();

		expect(sentBodies).toHaveLength(2);
		const [firstBody, secondBody] = sentBodies;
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
		expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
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
		expect(options.fetch).not.toHaveBeenCalled();
	});
});
