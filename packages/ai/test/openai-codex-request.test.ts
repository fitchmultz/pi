import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
	streamSimple as streamSimpleOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import type { Context, FetchFunction, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	buildCodexModel,
	completedSSE,
	decodeCodexRequestBody,
	mockToken,
	summarizeInput,
} from "./openai-codex-stream-fixtures.ts";

const defaultContext = normalizeContext({
	systemPrompt: "You are a helpful assistant.",
	messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
});

function recordSSE() {
	const bodies: Record<string, unknown>[] = [];
	const fetch = vi.fn<FetchFunction>(async (_, init) => {
		bodies.push(decodeCodexRequestBody(init?.body));
		return completedSSE();
	});
	return { bodies, fetch };
}

describe("openai-codex request payloads", () => {
	it.each([
		{ name: "a session", sessionId: "test-session-123", key: "test-session-123", cacheRetention: undefined },
		{ name: "a long session", sessionId: "x".repeat(67), key: "x".repeat(64), cacheRetention: undefined },
		{ name: "no session", sessionId: undefined, key: null, cacheRetention: undefined },
		{ name: "caching disabled", sessionId: "one-off-summary", cacheRetention: "none", key: null },
	] as const)("sets SSE cache affinity for $name", async ({ sessionId, cacheRetention, key }) => {
		const fetch = vi.fn<FetchFunction>(async () => completedSSE());
		const result = await streamOpenAICodexResponses(buildCodexModel(), defaultContext, {
			apiKey: mockToken(),
			transport: "sse",
			sessionId,
			cacheRetention,
			fetch,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledOnce();
		const [[, init]] = fetch.mock.calls;
		const headers = new Headers(init?.headers);
		expect(headers.get("session-id")).toBe(key);
		expect(headers.get("x-client-request-id")).toBe(key);
		expect(headers.has("session_id")).toBe(false);
		expect(decodeCodexRequestBody(init?.body).prompt_cache_key).toBe(key ?? undefined);
	});

	it("lets model and caller headers override originator and User-Agent while protecting auth", async () => {
		const apiKey = mockToken();
		const fetch = vi.fn<FetchFunction>(async () => completedSSE());
		const model = buildCodexModel("gpt-5.1-codex", { headers: { originator: "my-app" } });
		const result = await streamOpenAICodexResponses(model, defaultContext, {
			apiKey,
			transport: "sse",
			headers: { "user-agent": "my-app/1.0", Authorization: "Bearer ignored" },
			fetch,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledOnce();
		const [[, init]] = fetch.mock.calls;
		const headers = new Headers(init?.headers);
		expect(headers.get("originator")).toBe("my-app");
		expect(headers.get("User-Agent")).toBe("my-app/1.0");
		expect(headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
	});

	it("preserves gpt-5.5 xhigh reasoning effort from simple options", async () => {
		const { fetch, bodies } = recordSSE();
		const result = await streamSimpleOpenAICodexResponses(
			buildCodexModel("gpt-5.5", { thinkingLevelMap: { xhigh: "xhigh" } }),
			defaultContext,
			{ apiKey: mockToken(), reasoning: "xhigh", transport: "sse", fetch },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(bodies[0].reasoning).toEqual({ effort: "xhigh", summary: "auto" });
	});

	it.each(["gpt-5.3-codex", "gpt-5.4", "gpt-5.5"])("clamps %s minimal reasoning effort to low", async (id) => {
		const { fetch, bodies } = recordSSE();
		const result = await streamOpenAICodexResponses(
			buildCodexModel(id, { thinkingLevelMap: { minimal: "low" } }),
			defaultContext,
			{ apiKey: mockToken(), transport: "sse", reasoningEffort: "minimal", fetch },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(bodies[0].reasoning).toEqual({ effort: "low", summary: "auto" });
	});

	it("forwards required tool choice and declares strict constrained sampling", async () => {
		const { fetch, bodies } = recordSSE();
		const result = await streamOpenAICodexResponses(
			buildCodexModel("gpt-5.5"),
			normalizeContext({
				messages: [{ role: "user", content: "Use a tool", timestamp: 1 }],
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
			{ apiKey: mockToken(), transport: "sse", toolChoice: "required", fetch },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(bodies[0]).toMatchObject({
			tool_choice: "required",
			tools: [
				{ type: "function", name: "optional", strict: null },
				{ type: "function", name: "strict", strict: true },
			],
		});
	});

	// Regression test for https://github.com/earendil-works/pi/issues/12273
	it("sends the system prompt as a leading developer item instead of instructions", async () => {
		const token = mockToken();
		const { fetch, bodies: requestBodies } = recordSSE();
		const model = buildCodexModel("gpt-6.2-sol");
		const messages = [{ role: "user" as const, content: "Say hello", timestamp: 1 }];

		await streamOpenAICodexResponses(model, normalizeContext({ systemPrompt: "Be terse.", messages }), {
			apiKey: token,
			transport: "sse",
			fetch,
		}).result();
		await streamOpenAICodexResponses(model, normalizeContext({ messages }), {
			apiKey: token,
			transport: "sse",
			fetch,
		}).result();

		const userItem = { role: "user", content: [{ type: "input_text", text: "Say hello" }] };
		expect(requestBodies[0]).not.toHaveProperty("instructions");
		expect(requestBodies[0].input).toEqual([{ role: "developer", content: "Be terse." }, userItem]);
		expect(requestBodies[1]).not.toHaveProperty("instructions");
		expect(requestBodies[1].input).toEqual([userItem]);
	});

	// Regressions for #12269 (cache preservation) and #12361 (request-level starting effort).
	it("reconstructs the initial request effort and emits only level changes", async () => {
		const { fetch, bodies: requestBodies } = recordSSE();
		const model = buildCodexModel("gpt-6.2-sol", { compat: { supportsMidConvoEffort: true } });
		const messages: Context["messages"] = [];
		for (const reasoningEffort of ["high", "high", "low", "low"] as const) {
			messages.push({ role: "user", content: "Again", timestamp: 1 });
			const reply = await streamOpenAICodexResponses(model, normalizeContext({ messages }), {
				apiKey: mockToken(),
				transport: "sse",
				fetch,
				reasoningEffort,
			}).result();
			expect(reply.providerThinkingLevel).toBe(reasoningEffort);
			messages.push(reply);
		}
		expect(requestBodies.map((body) => body.reasoning)).toEqual(
			Array.from({ length: 4 }, () => ({ effort: "high", summary: "auto" })),
		);
		expect(requestBodies.map((body) => summarizeInput(body))).toEqual([
			["user"],
			["user", "assistant", "user"],
			["user", "assistant", "user", "assistant", "user", "configuration_update:low"],
			["user", "assistant", "user", "assistant", "user", "configuration_update:low", "assistant", "user"],
		]);
	});

	it("uses only retained replies from the requested model to establish the baseline", async () => {
		const { fetch, bodies: requestBodies } = recordSSE();
		const model = buildCodexModel("gpt-6-sol", { compat: { supportsMidConvoEffort: true } });
		const other = buildCodexModel("gpt-6-luna", { compat: { supportsMidConvoEffort: true } });
		const user = { role: "user", content: "Again", timestamp: 1 } as const;
		const options = { apiKey: mockToken(), transport: "sse", fetch } as const;
		const first = await streamOpenAICodexResponses(other, normalizeContext({ messages: [user] }), {
			...options,
			reasoningEffort: "low",
		}).result();
		const history = [user, first, user];
		const second = await streamOpenAICodexResponses(model, normalizeContext({ messages: history }), {
			...options,
			reasoningEffort: "high",
		}).result();
		// Resume from a fresh copy of history, then simulate compaction dropping both replies.
		const restored = structuredClone([...history, second, user]);
		for (const messages of [restored, [user]]) {
			await streamOpenAICodexResponses(model, normalizeContext({ messages }), {
				...options,
				reasoningEffort: "low",
			}).result();
		}
		expect(requestBodies.map((body) => body.reasoning)).toEqual(
			["low", "high", "high", "low"].map((effort) => ({ effort, summary: "auto" })),
		);
	});

	it("sends the off level, an omitted reasoning option, as the request baseline", async () => {
		const token = mockToken();
		const { fetch, bodies: requestBodies } = recordSSE();
		const model = buildCodexModel("gpt-6-sol", {
			compat: { supportsMidConvoEffort: true },
			thinkingLevelMap: { off: "none" },
		});

		const result = await streamSimpleOpenAICodexResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Say hello", timestamp: 1 }] }),
			{ apiKey: token, transport: "sse", fetch },
		).result();

		expect(result.providerThinkingLevel).toBe("none");
		expect(requestBodies[0].reasoning).toEqual({ effort: "none", summary: "auto" });
		expect(summarizeInput(requestBodies[0])).toEqual(["user"]);
	});

	it("sends thinking levels as reasoning.effort without supportsMidConvoEffort", async () => {
		const token = mockToken();
		const { fetch, bodies: requestBodies } = recordSSE();
		const model = buildCodexModel("gpt-5.6-sol");

		const result = await streamOpenAICodexResponses(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Say hello", timestamp: 1 }] }),
			{ apiKey: token, transport: "sse", fetch, reasoningEffort: "high" },
		).result();

		expect(result.providerThinkingLevel).toBeUndefined();
		expect(requestBodies[0].reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(summarizeInput(requestBodies[0])).toEqual(["user"]);
	});

	it("sends maxTokens as max_output_tokens unless the model opts out", async () => {
		const token = mockToken();
		const { fetch, bodies: requestBodies } = recordSSE();
		const context = normalizeContext({ messages: [{ role: "user", content: "Say hello", timestamp: 1 }] });

		await streamSimpleOpenAICodexResponses(buildCodexModel("gpt-6.2-sol"), context, {
			apiKey: token,
			transport: "sse",
			fetch,
			maxTokens: 5000,
		}).result();
		await streamOpenAICodexResponses(buildCodexModel("gpt-6.2-sol"), context, {
			apiKey: token,
			transport: "sse",
			fetch,
			maxTokens: 4,
		}).result();
		await streamOpenAICodexResponses(
			buildCodexModel("gpt-6.2-sol", { compat: { supportsMaxOutputTokens: false } }),
			context,
			{
				apiKey: token,
				transport: "sse",
				fetch,
				maxTokens: 5000,
			},
		).result();

		expect(requestBodies[0].max_output_tokens).toBe(5000);
		expect(requestBodies[1].max_output_tokens).toBe(16);
		expect(requestBodies[2]).not.toHaveProperty("max_output_tokens");
	});

	it("sends the leading system prompt in input and omits top-level instructions", async () => {
		const model = buildCodexModel("gpt-6.2-astra", {
			compat: {
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
				supportsToolSearch: true,
			},
		});
		const capture = async (
			targetModel: Model<"openai-codex-responses">,
			context: ReturnType<typeof normalizeContext>,
		) => {
			const { fetch, bodies } = recordSSE();
			const result = await streamOpenAICodexResponses(targetModel, context, {
				apiKey: mockToken(),
				transport: "sse",
				fetch,
			}).result();
			expect(result.stopReason).toBe("stop");
			return bodies[0];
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
		"",
		"   ",
		"https://chatgpt.com/backend-api",
		"https://chatgpt.com/backend-api/",
		"https://chatgpt.com/backend-api/codex",
		"https://chatgpt.com/backend-api/codex/",
		"https://chatgpt.com/backend-api/codex/responses",
		"https://chatgpt.com/backend-api/codex/responses/",
	])("zstd-compresses large and small SSE requests for canonical endpoint %j", async (baseUrl) => {
		const fetch = vi.fn<FetchFunction>(async () => completedSSE());
		const model = buildCodexModel("gpt-5.1-codex", { baseUrl });
		const systemPrompt = "You are a helpful assistant.";
		const largeText = "compress me ".repeat(400);
		for (const text of [largeText, "hi"]) {
			const result = await streamOpenAICodexResponses(
				model,
				normalizeContext({ systemPrompt, messages: [{ role: "user", content: text, timestamp: 1 }] }),
				{ apiKey: mockToken(), transport: "sse", fetch },
			).result();
			expect(result.stopReason).toBe("stop");
		}

		expect(fetch).toHaveBeenCalledTimes(2);
		const expectedUrl = "https://chatgpt.com/backend-api/codex/responses";
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([expectedUrl, expectedUrl]);
		expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("content-encoding"))).toEqual([
			"zstd",
			"zstd",
		]);
		expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([expect.any(Uint8Array), expect.any(Uint8Array)]);
		expect(fetch.mock.calls.map(([, init]) => decodeCodexRequestBody(init?.body).input)).toEqual(
			[largeText, "hi"].map((text) => [
				{ role: "developer", content: systemPrompt },
				{ role: "user", content: [{ type: "input_text", text }] },
			]),
		);
	});

	describe.each(["sse", "auto"] as const)("request compression with %s transport", (transport) => {
		afterEach(() => {
			closeOpenAICodexWebSocketSessions("custom-endpoint-compression");
			resetOpenAICodexWebSocketDebugStats("custom-endpoint-compression");
			vi.unstubAllGlobals();
		});

		it.each([
			["https://proxy.example.test/backend-api", "https://proxy.example.test/backend-api/codex/responses"],
			["/proxy/backend-api", "/proxy/backend-api/codex/responses"],
			["http://chatgpt.com/backend-api", "http://chatgpt.com/backend-api/codex/responses"],
			["https://chatgpt.com/custom", "https://chatgpt.com/custom/codex/responses"],
			["https://api.openai.com/v1", "https://api.openai.com/v1/codex/responses"],
		])("does not assume request compression support for %s", async (baseUrl, expectedUrl) => {
			// Exercise both direct SSE and the supported fallback when WebSockets are unavailable.
			vi.stubGlobal("WebSocket", undefined);
			const fetch = vi.fn<FetchFunction>(async () => completedSSE());
			const model = buildCodexModel("gpt-5.1-codex", { baseUrl });
			const context = normalizeContext({
				messages: [{ role: "user", content: "compress me ".repeat(400), timestamp: 1 }],
			});
			let payload: unknown;
			const result = await streamOpenAICodexResponses(model, context, {
				apiKey: mockToken(),
				transport,
				sessionId: "custom-endpoint-compression",
				fetch,
				onPayload: (body) => {
					payload = body;
				},
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
			expect(fetch).toHaveBeenCalledTimes(1);
			const [url, init] = fetch.mock.calls[0];
			expect(url).toBe(expectedUrl);
			expect(decodeCodexRequestBody(init?.body)).toEqual(payload);
			expect(typeof init?.body).toBe("string");
			expect(new Headers(init?.headers).get("content-encoding")).toBeNull();
			const stats = getOpenAICodexWebSocketDebugStats("custom-endpoint-compression");
			const fallbackCount = transport === "auto" ? 1 : undefined;
			const fallbackActive = transport === "auto" ? true : undefined;
			expect(stats?.websocketFailures).toBe(fallbackCount);
			expect(stats?.sseFallbacks).toBe(fallbackCount);
			expect(stats?.websocketFallbackActive).toBe(fallbackActive);
		});
	});
});
