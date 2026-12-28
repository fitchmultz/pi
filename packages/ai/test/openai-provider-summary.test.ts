import { zstdDecompressSync } from "node:zlib";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple as streamAzureOpenAIResponsesSimple } from "../src/api/azure-openai-responses.ts";
import { streamSimple as streamOpenAICodexResponsesSimple } from "../src/api/openai-codex-responses.ts";
import { streamSimple as streamOpenAIResponsesSimple } from "../src/api/openai-responses.ts";
import { getCacheWarmingRequestOptions } from "../src/cache-warming.ts";
import { normalizeContext, streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { openaiCodexProvider } from "../src/providers/openai-codex.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, JsonObject, Message, Model, SystemMessage } from "../src/types.ts";
import { estimateContextTokens } from "../src/utils/estimate.ts";
import { getInitialSystemMessage } from "../src/utils/transcript.ts";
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

function asRecordArray(value: unknown, label = "array of objects"): Array<Record<string, unknown>> {
	if (!Array.isArray(value)) {
		throw new Error(`Expected ${label}`);
	}
	return value.map((entry) => asRecord(entry, label));
}

interface WireRequestPayload {
	input: Array<Record<string, unknown>>;
	max_output_tokens?: number;
}

function decodeBodyText(init?: RequestInit): string {
	const headers = new Headers(init?.headers);
	if (headers.get("content-encoding") === "zstd") {
		if (!(init?.body instanceof Uint8Array)) {
			throw new Error("Expected zstd Uint8Array body");
		}
		return zstdDecompressSync(init.body).toString("utf8");
	}
	if (typeof init?.body !== "string") {
		throw new Error("Expected string request body");
	}
	return init.body;
}

function parseWireRequest(init?: RequestInit): WireRequestPayload {
	const parsed = asRecord(JSON.parse(decodeBodyText(init)), "wire request payload");
	return {
		input: asRecordArray(parsed.input, "wire request input"),
		max_output_tokens: typeof parsed.max_output_tokens === "number" ? parsed.max_output_tokens : undefined,
	};
}

const lookup = { name: "lookup", description: "Look up a value", parameters: Type.Object({ key: Type.String() }) };
const ring = { name: "ring", description: "Ring the bell", parameters: Type.Object({}) };

const compactionBlock: JsonObject = {
	type: "compaction",
	id: "cmp_test_123",
	encrypted_content: "gAAAAAB_test_encrypted_payload",
};

function sse(events: Array<Record<string, unknown>>): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function makeCodexJwt(accountId = "acct_test"): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
	).toString("base64url");
	return `${header}.${payload}.sig`;
}

function keptReply(
	model: Model<"openai-responses" | "openai-codex-responses" | "azure-openai-responses">,
): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{
				type: "thinking",
				thinking: "",
				thinkingSignature: JSON.stringify({
					type: "reasoning",
					id: "rs_kept_1",
					encrypted_content: "enc_reasoning_1",
					summary: [],
				}),
			},
			{ type: "text", text: "kept answer" },
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		providerThinkingLevel: "high",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

afterEach(() => {
	cleanupSessionResources();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("OpenAI Responses provider summary blocks", () => {
	it.each(["openai", "openai-codex"] as const)(
		"PIF-443: %s warms the same window checkpoint and counts only replayed reasoning",
		async (provider) => {
			const model = getBuiltinModel(provider, "gpt-6.3-astra");
			const harness = new FakeWebSocketHarness();
			harness.install();
			const lead: SystemMessage = {
				role: "system",
				content: "sys",
				toolsAdded: [lookup],
				providerSummary: {
					provider,
					model: model.id,
					api: model.api,
					block: compactionBlock,
					scope: "window",
					timestamp: 4,
				},
				timestamp: 1,
			};
			const kept = keptReply(model);
			const context = normalizeContext({
				messages: [
					lead,
					kept,
					{ role: "system", content: "", toolsAdded: [ring], timestamp: 3 },
					{ role: "system", content: "", providerSummaryBoundary: true, timestamp: 4 },
					{ role: "user", content: "recovery", timestamp: 4 },
					{ role: "system", content: "", toolsRemoved: [{ name: "ring" }], timestamp: 4 },
					{ role: "user", content: "continue", timestamp: 5 },
				],
			});
			const options = {
				apiKey: provider === "openai-codex" ? makeCodexJwt() : "sk-test",
				sessionId: "window-summary",
				transport: "websocket",
				reasoning: "high",
			} as const;
			harness.onSend((socket) => emitSimpleReply(socket, "normal", "msg_real", "OK"));
			harness.onSend((socket) => emitSimpleReply(socket, "refresh", "msg_warm", "OK"));
			await streamSimple(model, context, options).result();
			await streamSimple(
				model,
				context,
				getCacheWarmingRequestOptions(options, new AbortController().signal),
			).result();
			const input = asRecordArray(harness.sent[0].payload.input, "sent input");
			expect(harness.sent[1].payload.input).toEqual(input);
			expect(input.filter((item) => item.type === "reasoning")).toEqual([]);
			const checkpoint = input.findIndex((item) => item.type === "compaction");
			expect(input.slice(0, checkpoint)).toContainEqual(expect.objectContaining({ role: "assistant" }));
			expect(input.at(-1)).toMatchObject({ type: "configuration_update", reasoning: { effort: "high" } });
			expect(input[checkpoint - 1]).toMatchObject({ type: "additional_tools", tools: [{ name: "ring" }] });
			expect(input[checkpoint + 1]).toMatchObject({ role: "user", content: [{ text: "recovery" }] });
			const ringText: unknown = expect.stringContaining("ring");
			expect(input[checkpoint + 2]).toMatchObject({ role: "developer", content: ringText });
			const visible = { ...kept, content: kept.content.slice(1) };
			expect(estimateContextTokens(context, model)).toEqual(
				estimateContextTokens(context.messages.with(1, visible), model),
			);
		},
	);

	it("sends compaction_trigger on openai-responses and captures + replays the encrypted compaction item", async () => {
		const model = getBuiltinModel("openai", "gpt-6.2-sol");
		const payloads: WireRequestPayload[] = [];
		const responses = [
			sse([
				{ type: "response.created", response: { id: "resp_cmp" } },
				{ type: "response.output_item.done", output_index: 0, item: compactionBlock },
				{
					type: "response.completed",
					response: {
						id: "resp_cmp",
						status: "completed",
						output: [compactionBlock],
						usage: {
							input_tokens: 100,
							output_tokens: 30,
							total_tokens: 130,
							input_tokens_details: { cached_tokens: 80 },
						},
					},
				},
			]),
			sse([
				{ type: "response.created", response: { id: "resp_next" } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "message",
						id: "msg_next",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "ok" }],
					},
				},
				{
					type: "response.completed",
					response: { id: "resp_next", status: "completed", output: [] },
				},
			]),
		];
		const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
			payloads.push(parseWireRequest(init));
			const next = responses.shift();
			if (!next) {
				throw new Error("No queued response");
			}
			return next;
		}) as typeof globalThis.fetch;

		const summaryContext = normalizeContext({
			systemPrompt: "You are a test assistant.",
			tools: [lookup],
			messages: [{ role: "user", content: "remember alpha=42", timestamp: 1 }],
		});
		const summaryResult = await streamOpenAIResponsesSimple(model, summaryContext, {
			apiKey: "sk-test-key",
			reasoning: "high",
			maxTokens: 4000,
			disableContinuation: true,
			providerSummary: { instructions: "ignored by OpenAI" },
			fetch: mockFetch,
		}).result();

		expect(summaryResult.stopReason).toBe("stop");
		expect(summaryResult.content).toEqual([]);
		expect(summaryResult.providerSummary).toEqual({
			provider: "openai",
			api: "openai-responses",
			model: "gpt-6.2-sol",
			block: compactionBlock,
		});
		expect(summaryResult.usage).toMatchObject({ input: 20, cacheRead: 80, output: 30, totalTokens: 130 });
		expect(payloads[0]?.max_output_tokens).toBeUndefined();
		expect(payloads[0]?.input.at(-2)).toEqual({ type: "configuration_update", reasoning: { effort: "high" } });
		expect(payloads[0]?.input.at(-1)).toEqual({ type: "compaction_trigger" });

		const leadBase = getInitialSystemMessage(summaryContext.messages);
		if (!leadBase || !summaryResult.providerSummary) {
			throw new Error("Expected initial system message and providerSummary");
		}
		const leadWithBlock: SystemMessage = {
			...leadBase,
			providerSummary: { ...summaryResult.providerSummary, timestamp: 5 },
		};
		const summarizedTools: Message = {
			role: "system",
			content: "",
			toolsAdded: [ring],
			timestamp: 5,
		};
		const replayContext = {
			...summaryContext,
			messages: [
				leadWithBlock,
				summarizedTools,
				keptReply(model),
				{ role: "user" as const, content: "next", timestamp: 6 },
			],
		};

		const nextResult = await streamOpenAIResponsesSimple(model, replayContext, {
			apiKey: "sk-test-key",
			reasoning: "low",
			fetch: mockFetch,
		}).result();
		expect(nextResult.stopReason).toBe("stop");

		const replayInput = payloads[1]?.input ?? [];
		const initialToolsItem = replayInput[0] as { type?: string; tools?: Array<{ name?: string }> } | undefined;
		expect(initialToolsItem?.type).toBe("additional_tools");
		expect(initialToolsItem?.tools?.map((tool) => tool.name)).toEqual(["lookup"]);
		const devIndex = replayInput.findIndex(
			(item) => item.role === "developer" && item.content === "You are a test assistant.",
		);
		const cmpIndex = replayInput.findIndex((item) => item.type === "compaction");
		const ringIndex = replayInput.findIndex(
			(item) =>
				item.type === "additional_tools" &&
				Array.isArray(item.tools) &&
				item.tools.some((tool: { name?: string }) => tool.name === "ring"),
		);
		const reasoningIndex = replayInput.findIndex((item) => item.type === "reasoning" && item.id === "rs_kept_1");

		expect(devIndex).toBeGreaterThanOrEqual(0);
		expect(cmpIndex).toBe(devIndex + 1);
		expect(replayInput[cmpIndex]).toEqual(compactionBlock);
		expect(ringIndex).toBeGreaterThan(cmpIndex);
		expect(reasoningIndex).toBeGreaterThan(ringIndex);
	});

	it("backfills the compaction block from response.completed when output_item.done is absent", async () => {
		const model = getBuiltinModel("openai", "gpt-6.2-sol");
		const result = await streamOpenAIResponsesSimple(
			model,
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			}),
			{
				apiKey: "sk-test-key",
				reasoning: "medium",
				providerSummary: {},
				fetch: async () =>
					sse([
						{ type: "response.created", response: { id: "resp_terminal_only" } },
						{
							type: "response.completed",
							response: { id: "resp_terminal_only", status: "completed", output: [compactionBlock] },
						},
					]),
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.providerSummary?.block).toEqual(compactionBlock);
	});

	it("rejects providerSummary before dispatch when using Sign in with ChatGPT on openai", async () => {
		const model = getBuiltinModel("openai", "gpt-6.2-sol");
		let called = false;
		const result = await streamOpenAIResponsesSimple(
			model,
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			}),
			{
				apiKey: "eyJhbGciOiJSUzI1NiJ9.chatgpt-oauth-token.sig",
				reasoning: "medium",
				providerSummary: {},
				fetch: async () => {
					called = true;
					throw new Error("should not be called");
				},
			},
		).result();

		expect(called).toBe(false);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Sign in with ChatGPT");
		expect(result.providerSummary).toBeUndefined();
	});

	it("allows providerSummary when OpenAI credentials are supplied via headers without apiKey", async () => {
		const model = getBuiltinModel("openai", "gpt-6.2-sol");
		const payloads: WireRequestPayload[] = [];
		const result = await streamOpenAIResponsesSimple(
			model,
			normalizeContext({
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			}),
			{
				headers: { authorization: "Bearer sk-header-key" },
				reasoning: "medium",
				providerSummary: {},
				fetch: async (_url: string | URL | Request, init?: RequestInit) => {
					payloads.push(parseWireRequest(init));
					return sse([
						{ type: "response.created", response: { id: "resp_hdr_cmp" } },
						{ type: "response.output_item.done", output_index: 0, item: compactionBlock },
						{
							type: "response.completed",
							response: { id: "resp_hdr_cmp", status: "completed", output: [compactionBlock] },
						},
					]);
				},
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.providerSummary?.block).toEqual(compactionBlock);
		expect(payloads).toHaveLength(1);
		expect(payloads[0]?.input.at(-1)).toEqual({ type: "compaction_trigger" });
	});

	it.each(["openai-codex", "openai", "cloudflare-ai-gateway"] as const)(
		"PIF-442: %s summaries and cache warming leave the conversation socket and continuation intact",
		async (provider) => {
			const harness = new FakeWebSocketHarness();
			harness.install();
			const model =
				provider === "cloudflare-ai-gateway"
					? {
							...getBuiltinModel("openai", "gpt-6.3-astra"),
							provider,
							baseUrl: "https://gateway.ai.cloudflare.com/v1/test/gateway/openai",
						}
					: getBuiltinModel(provider, "gpt-6.3-astra");
			const options = {
				...(provider === "cloudflare-ai-gateway"
					? { headers: { "cf-aig-authorization": "Bearer test-gateway", Authorization: null } }
					: { apiKey: provider === "openai-codex" ? makeCodexJwt() : "sk-test" }),
				sessionId: "summary-session",
				transport: "auto",
			} as const;
			const user = { role: "user", content: "first", timestamp: 1 } as const;
			const context = normalizeContext({ systemPrompt: "sys", tools: [lookup], messages: [user] });
			const controller = new AbortController();
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => sse([]));
			const offer = vi.fn<() => Promise<void>>(async () => undefined);
			harness.onSend((socket) => emitSimpleReply(socket, "ordinary", "msg_1", "OK"));
			harness.onSend((socket) => {
				socket.emitMessage({ type: "response.created", response: { id: "summary" } });
				socket.emitMessage({
					type: "response.completed",
					response: { id: "summary", status: "completed", output: [compactionBlock] },
				});
			});
			harness.onSend(() => controller.abort());
			harness.onSend((socket) => emitSimpleReply(socket, "warm", "msg_warm", "OK"));
			harness.onSend((socket) => emitSimpleReply(socket, "continued", "msg_2", "OK"));
			const first = await streamSimple(model, context, options).result();
			const summary = await streamSimple(model, context, {
				...options,
				providerSummary: {},
				steering: { signal: AbortSignal.abort(), offer },
			}).result();
			expect(summary.providerSummary?.block, summary.errorMessage).toEqual(compactionBlock);
			expect(offer).not.toHaveBeenCalled();
			const cancelled = await streamSimple(model, context, {
				...options,
				providerSummary: {},
				disableContinuation: true,
				maxRetries: 0,
				signal: controller.signal,
			}).result();
			expect(cancelled.stopReason).toBe("aborted");
			const warm = await streamSimple(
				model,
				context,
				getCacheWarmingRequestOptions(options, new AbortController().signal),
			).result();
			expect(warm.responseId, warm.errorMessage).toBe("warm");
			expect(fetch).not.toHaveBeenCalled();
			expect(harness.sockets.map((socket) => socket.closed)).toEqual([false, true, true, true]);
			expect(harness.sent[3].payload.input).toEqual(harness.sent[0].payload.input);
			expect(harness.sent[3].payload.previous_response_id).toBeUndefined();
			expect(harness.sockets[1].headers).toEqual(harness.sockets[0].headers);
			expect(harness.sent[1].payload.prompt_cache_key).toBe(options.sessionId);
			expect(harness.sent[1].payload.previous_response_id).toBeUndefined();
			const firstInput = asRecordArray(harness.sent[0].payload.input, "first input");
			expect(harness.sent[1].payload.input).toEqual([...firstInput, { type: "compaction_trigger" }]);
			const next = await streamSimple(
				model,
				normalizeContext({ messages: [...context.messages, first, { ...user, content: "next" }] }),
				options,
			).result();
			expect(next.responseId).toBe("continued");
			expect(harness.sent.map(({ socketId }) => socketId)).toEqual([1, 2, 3, 4, 1]);
			expect(harness.sent[4].payload.previous_response_id).toBe("ordinary");
		},
	);

	it("PIF-442: a failed summary upgrade falls back without delaying the next conversation socket", async () => {
		const harness = new FakeWebSocketHarness();
		harness.install();
		const model = getBuiltinModel("openai", "gpt-6.3-astra");
		const context = normalizeContext({ messages: [{ role: "user", content: "first", timestamp: 1 }] });
		const options = { apiKey: "sk-test", sessionId: "summary-fallback", maxRetries: 0 };
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			sse([
				{
					type: "response.completed",
					response: { id: "http_summary", status: "completed", output: [compactionBlock] },
				},
			]),
		);
		harness.onConnect((socket) => socket.emitClose(1006));
		const summary = await streamSimple(model, context, { ...options, providerSummary: {} }).result();
		expect(summary.providerSummary?.block).toEqual(compactionBlock);
		expect(harness.sockets).toHaveLength(1);
		harness.onSend((socket) => emitSimpleReply(socket, "ordinary", "msg_1", "OK"));
		expect((await streamSimple(model, context, options).result()).responseId).toBe("ordinary");
		expect(harness.sockets).toHaveLength(2);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("honors explicit SSE for a Codex compaction_trigger", async () => {
		const model = getBuiltinModel("openai-codex", "gpt-6.2-sol");
		const payloads: WireRequestPayload[] = [];
		const result = await streamOpenAICodexResponsesSimple(
			model,
			normalizeContext({
				systemPrompt: "sys",
				tools: [lookup],
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			}),
			{
				apiKey: makeCodexJwt(),
				reasoning: "high",
				transport: "sse",
				disableContinuation: true,
				providerSummary: {},
				fetch: async (_url: string | URL | Request, init?: RequestInit) => {
					payloads.push(parseWireRequest(init));
					return sse([
						{ type: "response.created", response: { id: "resp_codex_cmp" } },
						{ type: "response.output_item.done", output_index: 0, item: compactionBlock },
						{
							type: "response.completed",
							response: { id: "resp_codex_cmp", status: "completed", output: [compactionBlock] },
						},
					]);
				},
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.providerSummary).toEqual({
			provider: "openai-codex",
			api: "openai-codex-responses",
			model: "gpt-6.2-sol",
			block: compactionBlock,
		});
		expect(payloads).toHaveLength(1);
		expect(payloads[0]?.input.at(-1)).toEqual({ type: "compaction_trigger" });
	});

	it("supports compaction_trigger and summaryBlock replay on azure-openai-responses", async () => {
		const baseModel = getBuiltinModel("azure", "gpt-6.2-sol");
		const model: Model<"azure-openai-responses"> = {
			...baseModel,
			compat: {
				...baseModel.compat,
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
			},
		};
		const payloads: WireRequestPayload[] = [];
		const baseContext = normalizeContext({
			systemPrompt: "sys",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		});
		const summaryResult = await streamAzureOpenAIResponsesSimple(model, baseContext, {
			apiKey: "azure-test-key",
			env: { AZURE_OPENAI_BASE_URL: "https://example.openai.azure.com/openai/v1" },
			reasoning: "high",
			providerSummary: {},
			fetch: async (_url: string | URL | Request, init?: RequestInit) => {
				payloads.push(parseWireRequest(init));
				return sse([
					{ type: "response.created", response: { id: "resp_azure_cmp" } },
					{ type: "response.output_item.done", output_index: 0, item: compactionBlock },
					{
						type: "response.completed",
						response: { id: "resp_azure_cmp", status: "completed", output: [compactionBlock] },
					},
				]);
			},
		}).result();

		expect(summaryResult.stopReason).toBe("stop");
		expect(summaryResult.providerSummary?.block).toEqual(compactionBlock);
		expect(payloads[0]?.input.at(-1)).toEqual({ type: "compaction_trigger" });
		if (!summaryResult.providerSummary) {
			throw new Error("Expected providerSummary");
		}
		const lead: SystemMessage = {
			role: "system",
			content: "sys",
			timestamp: 0,
			providerSummary: { ...summaryResult.providerSummary, scope: "window" },
		};
		const kept = keptReply(model);
		const replay = async (messages: Message[]) => {
			const result = await streamAzureOpenAIResponsesSimple(model, normalizeContext({ messages }), {
				apiKey: "azure-test-key",
				env: { AZURE_OPENAI_BASE_URL: "https://example.openai.azure.com/openai/v1" },
				fetch: async (_url, init) => {
					payloads.push(parseWireRequest(init));
					return sse([
						{ type: "response.completed", response: { id: "resp_replay", status: "completed", output: [] } },
					]);
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			const last = payloads.at(-1);
			if (!last) {
				throw new Error("Expected captured replay payload");
			}
			return last.input.map((item) => item.type ?? item.role);
		};
		const recovery: Message = { role: "user", content: "recovery", timestamp: 4 };
		const boundary: SystemMessage = { role: "system", content: "", providerSummaryBoundary: true, timestamp: 4 };
		expect(await replay([lead, kept, boundary, recovery])).toEqual(["developer", "message", "compaction", "user"]);
		// A context hook can drop the marker. In that case retain both the block and the reasoning.
		expect(await replay([lead, kept, recovery])).toEqual(["developer", "compaction", "reasoning", "message", "user"]);
	});

	it("prices onPayload-injected service_tier on openai-responses when the response omits service_tier", async () => {
		const model = getBuiltinModel("openai", "gpt-6.2-sol");
		const baseContext = normalizeContext({
			systemPrompt: "sys",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		});
		const makeResponse = () =>
			sse([
				{ type: "response.created", response: { id: "resp_tier" } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "message",
						id: "msg_tier",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "ok" }],
					},
				},
				{
					type: "response.completed",
					response: {
						id: "resp_tier",
						status: "completed",
						output: [],
						usage: { input_tokens: 1_000, output_tokens: 500, total_tokens: 1_500 },
					},
				},
			]);

		const standard = await streamOpenAIResponsesSimple(model, baseContext, {
			apiKey: "sk-test-key",
			fetch: async () => makeResponse(),
		}).result();
		const priorityViaHook = await streamOpenAIResponsesSimple(model, baseContext, {
			apiKey: "sk-test-key",
			onPayload: (payload) => ({ ...asRecord(payload, "payload"), service_tier: "priority" }),
			fetch: async () => makeResponse(),
		}).result();

		expect(priorityViaHook.stopReason).toBe("stop");
		expect(priorityViaHook.serviceTier).toBe("priority");
		expect(standard.serviceTier).toBeUndefined();
		expect(priorityViaHook.usage.cost.total).toBeCloseTo(standard.usage.cost.total * 2, 10);
	});

	it("records resolved serviceTier and forwards SimpleStreamOptions.serviceTier on openai-responses and openai-codex-responses", async () => {
		const baseContext = normalizeContext({
			systemPrompt: "sys",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		});
		const makeResponse = (responseTier?: string) =>
			sse([
				{ type: "response.created", response: { id: "resp_tier_replay" } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "message",
						id: "msg_tier_replay",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "ok" }],
					},
				},
				{
					type: "response.completed",
					response: {
						id: "resp_tier_replay",
						status: "completed",
						...(responseTier !== undefined ? { service_tier: responseTier } : {}),
						output: [],
						usage: { input_tokens: 1_000, output_tokens: 500, total_tokens: 1_500 },
					},
				},
			]);

		const capturedOpenAI: Record<string, unknown>[] = [];
		const openaiModel = getBuiltinModel("openai", "gpt-6.2-sol");
		const openaiReply = await streamOpenAIResponsesSimple(openaiModel, baseContext, {
			apiKey: "sk-test-key",
			transport: "sse",
			serviceTier: "priority",
			onPayload: (payload) => {
				capturedOpenAI.push(asRecord(payload, "payload"));
			},
			fetch: async () => makeResponse("priority"),
		}).result();
		expect(capturedOpenAI[0]?.service_tier).toBe("priority");
		expect(openaiReply.serviceTier).toBe("priority");

		const capturedCodex: Record<string, unknown>[] = [];
		const codexModel = getBuiltinModel("openai-codex", "gpt-6.2-sol");
		const codexReply = await streamOpenAICodexResponsesSimple(codexModel, baseContext, {
			apiKey: makeCodexJwt(),
			transport: "sse",
			serviceTier: "priority",
			onPayload: (payload) => {
				capturedCodex.push(asRecord(payload, "payload"));
			},
			// Codex echoes "default" even when serving requested "priority"; resolveCodexServiceTier preserves "priority".
			fetch: async () => makeResponse("default"),
		}).result();
		expect(capturedCodex[0]?.service_tier).toBe("priority");
		expect(codexReply.serviceTier).toBe("priority");
	});

	it("omits service_tier: 'default' on openai-codex-responses from options and frozen onPayload results and advertises memberIsolatedWebSockets", async () => {
		expect(openaiCodexProvider().memberIsolatedWebSockets).toBe(true);

		const codexModel = getBuiltinModel("openai-codex", "gpt-6.2-sol");
		const baseContext = normalizeContext({
			systemPrompt: "sys",
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		});
		const wireBodies: Record<string, unknown>[] = [];
		const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
			wireBodies.push(asRecord(JSON.parse(decodeBodyText(init)), "wire body"));
			return sse([
				{ type: "response.created", response: { id: "resp_codex_default" } },
				{
					type: "response.completed",
					response: { id: "resp_codex_default", status: "completed", output: [], service_tier: "default" },
				},
			]);
		}) as typeof globalThis.fetch;

		await streamOpenAICodexResponsesSimple(codexModel, baseContext, {
			apiKey: makeCodexJwt(),
			transport: "sse",
			serviceTier: "default",
			fetch: mockFetch,
		}).result();

		await streamOpenAICodexResponsesSimple(codexModel, baseContext, {
			apiKey: makeCodexJwt(),
			transport: "sse",
			onPayload: (payload) => Object.freeze({ ...asRecord(payload, "payload"), service_tier: "default" }),
			fetch: mockFetch,
		}).result();

		expect(wireBodies).toHaveLength(2);
		expect(wireBodies[0]).not.toHaveProperty("service_tier");
		expect(wireBodies[1]).not.toHaveProperty("service_tier");
	});
});
