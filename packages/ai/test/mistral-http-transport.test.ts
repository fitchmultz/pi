import { createServer, type RequestListener } from "node:http";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { stream as streamMistral } from "../src/api/mistral-conversations.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Api, DocumentAttachment, FetchFunction, Model, ProviderResponse } from "../src/types.ts";
import { formatUserAgent } from "../src/utils/identity.ts";

const PI_USER_AGENT = formatUserAgent({ client: "" });

function createSseResponse(events: unknown[], headers?: Record<string, string>): Response {
	const body = `${events.map((event) => `data: ${JSON.stringify(event)}`).join("\r\n\r\n")}\r\n\r\ndata: [DONE]\r\n\r\n`;
	return new Response(body, {
		headers: { "content-type": "text/event-stream", ...headers },
	});
}

function createBytewiseSseResponse(event: unknown): Response {
	const bytes = new TextEncoder().encode(`data: ${JSON.stringify(event)}\r\n\r\ndata: [DONE]\r\n\r\n`);
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function createTerminalEvent(finishReason = "stop") {
	return {
		id: "mistral-response-id",
		model: "mistral-large-latest",
		choices: [{ index: 0, finish_reason: finishReason, delta: {} }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
}

async function withHttpServer(handler: RequestListener, run: (baseUrl: string) => Promise<void>): Promise<void> {
	const server = createServer(handler);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP server address");
		await Promise.race([
			run(`http://127.0.0.1:${address.port}`),
			new Promise<never>((_resolve, reject) => {
				deadline = setTimeout(() => reject(new Error("Mistral transport did not settle within 2s")), 2000);
			}),
		]);
	} finally {
		clearTimeout(deadline);
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

describe("Mistral HTTP transport", () => {
	it("serializes SDK-style payloads to the Mistral wire format", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			systemPrompt: "Be precise",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "describe" },
						{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
					],
					timestamp: 1,
				},
			],
			tools: [
				{
					name: "lookup",
					description: "Look something up",
					parameters: Type.Object({ query: Type.String() }),
				},
			],
		});
		let requestUrl: string | undefined;
		let requestInit: RequestInit | undefined;
		let callbackPayload: Record<string, unknown> | undefined;
		let callbackResponse: ProviderResponse | undefined;
		const fetch: FetchFunction = async (input, init) => {
			requestUrl = String(input);
			requestInit = init;
			return createSseResponse([createTerminalEvent()], { "x-request-id": "request-1" });
		};

		const message = await streamMistral(model, context, {
			apiKey: "secret",
			fetch,
			headers: { "x-custom": "value" },
			maxTokens: 123,
			promptMode: "reasoning",
			reasoningEffort: "high",
			toolChoice: { type: "function", function: { name: "lookup" } },
			sessionId: "session-1",
			onPayload: (payload) => {
				callbackPayload = payload as Record<string, unknown>;
				return {
					...callbackPayload,
					topP: 0.9,
					randomSeed: 42,
					responseFormat: {
						type: "json_schema",
						jsonSchema: {
							name: "result",
							schemaDefinition: {
								type: "object",
								properties: { maxTokens: { type: "number" } },
							},
						},
					},
					presencePenalty: 0.1,
					frequencyPenalty: 0.2,
					parallelToolCalls: true,
					safePrompt: true,
				};
			},
			onResponse: (response) => {
				callbackResponse = response;
			},
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(requestUrl).toBe("https://api.mistral.ai/v1/chat/completions");
		const headers = new Headers(requestInit?.headers);
		expect(headers.get("authorization")).toBe("Bearer secret");
		expect(headers.get("accept")).toBe("text/event-stream");
		expect(headers.get("x-affinity")).toBe("session-1");
		expect(headers.get("x-custom")).toBe("value");
		expect(headers.get("user-agent")).toBe(PI_USER_AGENT);
		expect(callbackPayload?.maxTokens).toBe(123);
		expect(callbackPayload?.promptMode).toBe("reasoning");
		expect(callbackPayload?.promptCacheKey).toBe("session-1");
		expect(callbackResponse).toEqual({
			status: 200,
			headers: { "content-type": "text/event-stream", "x-request-id": "request-1" },
		});

		const wirePayload = JSON.parse(String(requestInit?.body)) as Record<string, unknown>;
		expect(wirePayload.max_tokens).toBe(123);
		expect(wirePayload.prompt_mode).toBe("reasoning");
		expect(wirePayload.reasoning_effort).toBe("high");
		expect(wirePayload.tool_choice).toEqual({ type: "function", function: { name: "lookup" } });
		expect(wirePayload.prompt_cache_key).toBe("session-1");
		expect(wirePayload.top_p).toBe(0.9);
		expect(wirePayload.random_seed).toBe(42);
		expect(wirePayload.presence_penalty).toBe(0.1);
		expect(wirePayload.frequency_penalty).toBe(0.2);
		expect(wirePayload.parallel_tool_calls).toBe(true);
		expect(wirePayload.safe_prompt).toBe(true);
		expect(wirePayload.response_format).toEqual({
			type: "json_schema",
			json_schema: {
				name: "result",
				schema: {
					type: "object",
					properties: { maxTokens: { type: "number" } },
				},
			},
		});
		expect(wirePayload).not.toHaveProperty("maxTokens");
		expect(wirePayload).not.toHaveProperty("promptMode");
		expect(wirePayload).not.toHaveProperty("promptCacheKey");
		expect(wirePayload.messages).toEqual([
			{ role: "system", content: "Be precise" },
			{
				role: "user",
				content: [
					{ type: "text", text: "describe" },
					{ type: "image_url", image_url: "data:image/png;base64,aGVsbG8=" },
				],
			},
		]);
	});

	it("keeps documents between their captions in user and tool messages without requiring image support", async () => {
		const model = getModel("mistral", "codestral-latest");
		const pdf: DocumentAttachment = {
			type: "document",
			filename: "/reports/report.pdf",
			mimeType: "application/pdf",
			data: "JVBERg==",
		};
		const docx: DocumentAttachment = {
			type: "document",
			filename: "notes.docx",
			mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			data: "UEsDBA==",
		};
		const before = { type: "text" as const, text: "Before" };
		const after = { type: "text" as const, text: "After" };
		const context = normalizeContext({
			messages: [
				{ role: "user", content: [before, pdf, after], timestamp: 1 },
				fauxAssistantMessage(fauxToolCall("read", {}, { id: "abc123456" }), { stopReason: "toolUse" }),
				{
					role: "toolResult",
					toolCallId: "abc123456",
					toolName: "read",
					content: [before, docx, after],
					isError: false,
					timestamp: 3,
				},
			],
		});
		let request: unknown;
		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async (_url, init) => {
				request = JSON.parse(String(init?.body));
				return createSseResponse([createTerminalEvent()]);
			},
		}).result();
		expect(message.stopReason).toBe("stop");
		expect(request).toHaveProperty("messages.0.content", [
			before,
			{ type: "document_url", document_name: "report.pdf", document_url: "data:application/pdf;base64,JVBERg==" },
			after,
		]);
		expect(request).toHaveProperty("messages.2", {
			role: "tool",
			name: "read",
			tool_call_id: "abc123456",
			content: [
				before,
				{
					type: "document_url",
					document_name: docx.filename,
					document_url: `data:${docx.mimeType};base64,UEsDBA==`,
				},
				after,
			],
		});
	});

	it("serializes assistant thinking, tool calls, and tool results for replay", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [
				{
					role: "assistant",
					api: "mistral-conversations",
					provider: "mistral",
					model: model.id,
					content: [
						{ type: "thinking", thinking: "reason" },
						{ type: "text", text: "answer" },
						{ type: "toolCall", id: "abc123456", name: "lookup", arguments: { query: "pi" } },
					],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "abc123456",
					toolName: "lookup",
					content: [
						{ type: "text", text: "found" },
						{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
					],
					isError: false,
					timestamp: 2,
				},
			],
		});
		let requestInit: RequestInit | undefined;
		const fetch: FetchFunction = async (_input, init) => {
			requestInit = init;
			return createSseResponse([createTerminalEvent()]);
		};

		const message = await streamMistral(model, context, { apiKey: "test", fetch }).result();

		expect(message.stopReason).toBe("stop");
		const wirePayload = JSON.parse(String(requestInit?.body)) as { messages: unknown[] };
		expect(wirePayload.messages).toEqual([
			{
				role: "assistant",
				prefix: false,
				content: [
					{ type: "thinking", thinking: [{ type: "text", text: "reason" }] },
					{ type: "text", text: "answer" },
				],
				tool_calls: [
					{
						id: "abc123456",
						type: "function",
						function: { name: "lookup", arguments: '{"query":"pi"}' },
						index: 0,
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "abc123456",
				name: "lookup",
				content: [
					{ type: "text", text: "found" },
					{ type: "image_url", image_url: "data:image/png;base64,aGVsbG8=" },
				],
			},
		]);
	});

	it.each([true, false])(
		"renders system updates after a tool result as user input (follow-up: %s)",
		async (followUp) => {
			const base = getModel("mistral", "mistral-large-latest");
			const model = { ...base, compat: { ...base.compat, supportsMidConvoSystemMessages: true } };
			const context = normalizeContext({
				systemPrompt: "Base prompt",
				messages: [
					{ role: "user", content: "Start", timestamp: 1 },
					{
						...fauxAssistantMessage(fauxToolCall("lookup", {}, { id: "abc123456" }), { stopReason: "toolUse" }),
						api: model.api,
						provider: model.provider,
						model: model.id,
					},
					{
						role: "toolResult",
						toolCallId: "abc123456",
						toolName: "lookup",
						content: [{ type: "text", text: "found" }],
						isError: false,
						timestamp: 3,
					},
					{ role: "system", content: "Updated prompt", timestamp: 4 },
					...(followUp ? [{ role: "user" as const, content: "Continue", timestamp: 5 }] : []),
				],
			});
			let messages: unknown[] | undefined;
			const result = await streamMistral(model, context, {
				apiKey: "test",
				fetch: async (_input, init) => {
					messages = (JSON.parse(String(init?.body)) as { messages: unknown[] }).messages;
					return createSseResponse([createTerminalEvent()]);
				},
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(messages?.slice(3)).toEqual([
				{ role: "tool", tool_call_id: "abc123456", name: "lookup", content: [{ type: "text", text: "found" }] },
				{ role: "user", content: "<system_update>\nUpdated prompt\n</system_update>" },
				...(followUp ? [{ role: "user", content: "Continue" }] : []),
			]);
		},
	);

	it("IMP-130: parses thinking, text, fragmented tool calls with late names, and cached-token usage", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const events = [
			{
				id: "response-1",
				model: model.id,
				choices: [
					{
						index: 0,
						finish_reason: null,
						delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "reason" }] }] },
					},
				],
			},
			{
				id: "response-1",
				model: model.id,
				choices: [
					{
						index: 0,
						finish_reason: null,
						delta: { content: [{ type: "text", text: "answer" }] },
					},
				],
			},
			{
				id: "response-1",
				model: model.id,
				choices: [
					{
						index: 0,
						finish_reason: null,
						delta: {
							tool_calls: [
								{
									id: "abc123456",
									index: 0,
									function: { arguments: '{"query":' },
								},
							],
						},
					},
				],
			},
			{
				id: "response-1",
				model: model.id,
				choices: [
					{
						index: 0,
						finish_reason: "tool_calls",
						delta: {
							tool_calls: [
								{
									index: 0,
									function: { name: "lookup", arguments: '"pi"}' },
								},
							],
						},
					},
				],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 4,
					total_tokens: 14,
					prompt_tokens_details: { cached_tokens: 3 },
				},
			},
		];
		const fetch: FetchFunction = async () => createSseResponse(events);

		const message = await streamMistral(model, context, { apiKey: "test", fetch }).result();

		expect(message.stopReason).toBe("toolUse");
		expect(message.rawStopReason).toBe("tool_calls");
		expect(message.responseId).toBe("response-1");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "reason" },
			{ type: "text", text: "answer" },
			{ type: "toolCall", id: "abc123456", name: "lookup", arguments: { query: "pi" } },
		]);
		expect(message.usage).toMatchObject({ input: 7, output: 4, cacheRead: 3, cacheWrite: 0, totalTokens: 14 });
	});

	// PIF-314: Mistral's opening tool_calls chunk sends `arguments: {}` before streaming JSON string deltas.
	it("skips empty-object tool-call argument placeholders while supporting single-chunk object arguments", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "weather", timestamp: 1 }],
		});
		const streamedDeltas: string[] = [];
		const events = [
			{
				id: "response-obj-placeholder",
				model: model.id,
				choices: [
					{
						index: 0,
						finish_reason: null,
						delta: {
							tool_calls: [
								{
									id: "abc123456",
									index: 0,
									function: { name: "get_weather", arguments: {} },
								},
								{
									id: "def123456",
									index: 1,
									function: { name: "ping", arguments: {} },
								},
								{
									id: "ghi123456",
									index: 2,
									function: { name: "single_chunk", arguments: { city: "Lyon" } },
								},
							],
						},
					},
				],
			},
			{
				id: "response-obj-placeholder",
				model: model.id,
				choices: [
					{
						index: 0,
						finish_reason: null,
						delta: {
							tool_calls: [
								{
									index: 0,
									function: { name: "", arguments: '{"city":' },
								},
							],
						},
					},
				],
			},
			{
				id: "response-obj-placeholder",
				model: model.id,
				choices: [
					{
						index: 0,
						finish_reason: "tool_calls",
						delta: {
							tool_calls: [
								{
									index: 0,
									function: { name: "", arguments: '"Paris"}' },
								},
							],
						},
					},
				],
			},
		];

		const stream = streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		});
		for await (const event of stream) {
			if (event.type === "toolcall_delta") streamedDeltas.push(event.delta);
		}
		const message = await stream.result();

		expect(streamedDeltas).toEqual(['{"city":"Lyon"}', '{"city":', '"Paris"}']);
		expect(message.content).toEqual([
			{ type: "toolCall", id: "abc123456", name: "get_weather", arguments: { city: "Paris" } },
			{ type: "toolCall", id: "def123456", name: "ping", arguments: {} },
			{ type: "toolCall", id: "ghi123456", name: "single_chunk", arguments: { city: "Lyon" } },
		]);
	});

	// PIF-314: Parallel tool_calls must carry sequential index values and exact 9-char alphanumeric IDs.
	it("assigns sequential tool_calls indices and normalizes foreign IDs to exact 9-character alphanumeric strings", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const foreignIds = ["call_190964", "1", "abc123456", "call_pipe|very_long_foreign_identifier_1234567890"];
		const context = normalizeContext({
			messages: [
				{
					role: "assistant",
					api: "openai-completions",
					provider: "openai",
					model: "gpt-4o",
					content: foreignIds.map((id, idx) => ({
						type: "toolCall" as const,
						id,
						name: `tool_${idx}`,
						arguments: { idx },
					})),
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 1,
				},
				...foreignIds.map((toolCallId, idx) => ({
					role: "toolResult" as const,
					toolCallId,
					toolName: `tool_${idx}`,
					content: [{ type: "text" as const, text: `ok_${idx}` }],
					isError: false,
					timestamp: 2 + idx,
				})),
			],
		});
		let requestInit: RequestInit | undefined;
		await streamMistral(model, context, {
			apiKey: "test",
			fetch: async (_input, init) => {
				requestInit = init;
				return createSseResponse([createTerminalEvent()]);
			},
		}).result();

		const wirePayload = JSON.parse(String(requestInit?.body)) as {
			messages: Array<{
				role: string;
				tool_calls?: Array<{ id: string; index: number }>;
				tool_call_id?: string;
			}>;
		};
		const assistant = wirePayload.messages[0]!;
		const toolCalls = assistant.tool_calls ?? [];
		expect(toolCalls.map((call) => call.index)).toEqual([0, 1, 2, 3]);
		for (const call of toolCalls) {
			expect(call.id).toMatch(/^[a-zA-Z0-9]{9}$/);
		}
		expect(toolCalls[2]?.id).toBe("abc123456");
		expect(new Set(toolCalls.map((call) => call.id)).size).toBe(4);
		expect(wirePayload.messages.slice(1).map((msg) => msg.tool_call_id)).toEqual(toolCalls.map((call) => call.id));
	});

	// #9674: GLM models on Mistral send empty content deltas at the start, around tool calls,
	// and sometimes mid-thinking. They must not open blocks or split thinking.
	it("ignores empty content deltas", async () => {
		const model = getModel("mistral", "zai-glm-5-3");
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const thinking = (text: string) => ({ type: "thinking", thinking: [{ type: "text", text }] });
		const toolCall = (args: string, first: boolean) => ({
			index: 0,
			...(first ? { id: "abc123456" } : {}),
			function: { name: first ? "read" : "", arguments: args },
		});
		const deltas = [
			{ content: "" },
			{ content: [thinking("first part,")] },
			{ content: "" },
			{ content: [{ type: "text", text: "" }] },
			{ content: [thinking(" second part."), { type: "text", text: "Reading." }] },
			{ content: "", tool_calls: [toolCall("", true)] },
			{ content: "", tool_calls: [toolCall('{"path":', false)] },
			{ content: "", tool_calls: [toolCall('"a.txt"}', false)] },
			{ content: "" },
		];
		const events = deltas.map((delta, i) => ({
			id: "response-1",
			model: model.id,
			choices: [{ index: 0, finish_reason: i === deltas.length - 1 ? "tool_calls" : null, delta }],
		}));

		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		}).result();

		expect(message.content).toEqual([
			{ type: "thinking", thinking: "first part, second part." },
			{ type: "text", text: "Reading." },
			{ type: "toolCall", id: "abc123456", name: "read", arguments: { path: "a.txt" } },
		]);
	});

	it("forwards each parsed SSE payload before normalizing it", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const events = [
			{
				id: "response-1",
				provider_metadata: { request: "test" },
				choices: [{ index: 0, finish_reason: null, delta: { content: "hello" } }],
			},
			{
				id: "response-1",
				choices: [{ index: 0, finish_reason: "stop", delta: {} }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			},
		];
		const received: unknown[] = [];
		const eventModels: Model<Api>[] = [];
		const result = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
			onProviderStreamEvent: async (event, eventModel) => {
				await Promise.resolve();
				received.push(event);
				eventModels.push(eventModel);
			},
		}).result();

		expect(received).toEqual(events);
		expect(eventModels).toEqual([model, model]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "hello" }]);
	});

	it("parses SSE and UTF-8 sequences split across transport chunks", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const fetch: FetchFunction = async () =>
			createBytewiseSseResponse({
				id: "response-bytewise",
				model: model.id,
				choices: [{ index: 0, finish_reason: "stop", delta: { content: "héllo 🌍" } }],
				usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
			});

		const message = await streamMistral(model, context, { apiKey: "test", fetch }).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "héllo 🌍" }]);
	});

	it("honors case-insensitive header overrides and explicit affinity suppression", async () => {
		const model = {
			...getModel("mistral", "mistral-large-latest"),
			headers: { Authorization: "Bearer model-key", "X-Affinity": "model-affinity" },
		};
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		let requestHeaders: Headers | undefined;
		const fetch: FetchFunction = async (_input, init) => {
			requestHeaders = new Headers(init?.headers);
			return createSseResponse([createTerminalEvent()]);
		};

		await streamMistral(model, context, {
			apiKey: "request-key",
			fetch,
			sessionId: "automatic-affinity",
			headers: { authorization: null, "x-affinity": null, "User-Agent": "custom-agent" },
		}).result();

		expect(requestHeaders?.has("authorization")).toBe(false);
		expect(requestHeaders?.has("x-affinity")).toBe(false);
		expect(requestHeaders?.get("user-agent")).toBe("custom-agent");
	});

	it.each(["headers", "stalled SSE", "active SSE", "HTTP error body"])(
		"honors caller abort during %s",
		async (phase) => {
			const context = normalizeContext({
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			});
			const controller = new AbortController();
			await withHttpServer(
				(_request, response) => {
					if (phase === "headers") {
						controller.abort();
						return;
					}
					response.writeHead(phase === "HTTP error body" ? 403 : 200, { "content-type": "text/event-stream" });
					response.flushHeaders();
					if (phase === "HTTP error body") {
						response.write('{"message":"blocked');
					} else if (phase === "active SSE") {
						response.write('data: {"choices":[{"index":0,"delta":{"content":"hello"}}]}\n\n');
					}
				},
				async (baseUrl) => {
					const model = { ...getModel("mistral", "mistral-large-latest"), baseUrl };
					const message = await streamMistral(model, context, {
						apiKey: "test",
						timeoutMs: 1000,
						signal: controller.signal,
						onResponse: () => {
							if (phase === "stalled SSE" || phase === "HTTP error body") controller.abort();
						},
						onProviderStreamEvent: () => {
							if (phase === "active SSE") controller.abort();
						},
					}).result();

					expect(message.stopReason).toBe("aborted");
					if (phase === "active SSE") expect(message.content).toEqual([{ type: "text", text: "hello" }]);
				},
			);
		},
	);

	it("applies the request timeout while waiting for response headers", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const fetch: FetchFunction = (_url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			});

		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch,
			timeoutMs: 5,
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("Mistral response headers timed out after 5ms");
	});

	it("IMP-124: times out a fetch that ignores abort and cancels its late body", async () => {
		vi.useFakeTimers();
		const late = Promise.withResolvers<Response>();
		const cancel = vi.fn<() => void>();
		try {
			const model = getModel("mistral", "mistral-large-latest");
			const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
			const result = streamMistral(model, context, {
				apiKey: "test",
				fetch: () => late.promise,
				timeoutMs: 20,
			}).result();
			const settled = vi.fn();
			void result.then(settled);
			await vi.advanceTimersByTimeAsync(20);
			expect(settled).toHaveBeenCalledWith(
				expect.objectContaining({
					stopReason: "error",
					errorMessage: "Mistral response headers timed out after 20ms",
				}),
			);

			late.resolve(new Response(new ReadableStream({ cancel })));
			await vi.advanceTimersByTimeAsync(0);
			expect(cancel).toHaveBeenCalledOnce();
		} finally {
			late.resolve(Response.json({}, { status: 400 }));
			vi.useRealTimers();
		}
	});

	// Regression test for #10609: an active stream must not be cut off after timeoutMs.
	it.each([false, true])("streams past the header timeout with caller signal=%s", async (hasCallerSignal) => {
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const thinkingEvent = {
			choices: [{ index: 0, delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "x" }] }] } }],
		};
		await withHttpServer(
			(_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(`data: ${JSON.stringify(thinkingEvent)}\n\n`);
				let chunks = 1;
				const timer = setInterval(() => {
					if (chunks++ < 5) response.write(`data: ${JSON.stringify(thinkingEvent)}\n\n`);
					else {
						clearInterval(timer);
						response.end(`data: ${JSON.stringify(createTerminalEvent())}\n\ndata: [DONE]\n\n`);
					}
				}, 150);
				response.on("close", () => clearInterval(timer));
			},
			async (baseUrl) => {
				const model = { ...getModel("mistral", "mistral-large-latest"), baseUrl };
				const message = await streamMistral(model, context, {
					apiKey: "test",
					timeoutMs: 500,
					signal: hasCallerSignal ? new AbortController().signal : undefined,
				}).result();

				expect(message.stopReason).toBe("stop");
				expect(message.content).toEqual([{ type: "thinking", thinking: "xxxxx" }]);
			},
		);
	});

	it("preserves HTTP status and response bodies in errors", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const fetch: FetchFunction = async () =>
			new Response('{"message":"blocked by gateway"}', { status: 403, statusText: "Forbidden" });

		const message = await streamMistral(model, context, { apiKey: "test", fetch }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe('Mistral API error (403): {"message":"blocked by gateway"}');
	});

	it("cancels the unread Mistral body when onResponse rejects", async () => {
		const cancel = vi.fn();
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});

		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => new Response(new ReadableStream({ cancel })),
			onResponse: async () => {
				throw new Error("hook rejected");
			},
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("hook rejected");
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("allocates distinct synthetic IDs for parallel tool calls omitting both id and index", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "call both", timestamp: 1 }],
		});
		const events = [
			{
				id: "mistral-parallel",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{ id: "null", index: 0, function: { name: "zero", arguments: '{"n":0}' } },
								{ function: { name: "first", arguments: '{"n":1}' } },
								{ id: "null", function: { name: "second", arguments: '{"n":2}' } },
							],
						},
					},
				],
			},
			createTerminalEvent("tool_calls"),
		];

		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		}).result();

		expect(message.stopReason, message.errorMessage).toBe("toolUse");
		const calls = message.content.filter((b) => b.type === "toolCall");
		expect(calls).toHaveLength(3);
		expect(calls.map((c) => ({ name: c.name, arguments: c.arguments }))).toEqual([
			{ name: "zero", arguments: { n: 0 } },
			{ name: "first", arguments: { n: 1 } },
			{ name: "second", arguments: { n: 2 } },
		]);
		expect(new Set(calls.map((c) => c.id)).size).toBe(3);
	});

	it("keeps split JSON argument continuations on the same anonymous tool call", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "call both", timestamp: 1 }],
		});
		const events = [
			{
				id: "mistral-anon-split",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{ function: { name: "lookup", arguments: '{"query":' } },
								{ id: "null", function: { name: "calc", arguments: '{"x":' } },
							],
						},
					},
				],
			},
			{
				id: "mistral-anon-split",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ function: { arguments: '"pi"}' } }, { id: "null", function: { arguments: "42}" } }],
						},
					},
				],
			},
			createTerminalEvent("tool_calls"),
		];

		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		}).result();

		expect(message.stopReason, message.errorMessage).toBe("toolUse");
		const calls = message.content.filter((b) => b.type === "toolCall");
		expect(calls).toHaveLength(2);
		expect(calls.map((c) => ({ name: c.name, arguments: c.arguments }))).toEqual([
			{ name: "lookup", arguments: { query: "pi" } },
			{ name: "calc", arguments: { x: 42 } },
		]);
		expect(new Set(calls.map((c) => c.id)).size).toBe(2);
	});

	it("avoids ID collisions when an anonymous call precedes an ID-less call with index 0", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "call both", timestamp: 1 }],
		});
		const events = [
			{
				id: "mistral-anon-then-indexed",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{ function: { name: "anon", arguments: '{"a":1}' } },
								{ id: "null", index: 0, function: { name: "indexed", arguments: '{"b":' } },
							],
						},
					},
				],
			},
			{
				id: "mistral-anon-then-indexed",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ id: "null", index: 0, function: { arguments: "2}" } }],
						},
					},
				],
			},
			createTerminalEvent("tool_calls"),
		];

		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		}).result();

		expect(message.stopReason, message.errorMessage).toBe("toolUse");
		const calls = message.content.filter((b) => b.type === "toolCall");
		expect(calls).toHaveLength(2);
		expect(calls.map((c) => ({ name: c.name, arguments: c.arguments }))).toEqual([
			{ name: "anon", arguments: { a: 1 } },
			{ name: "indexed", arguments: { b: 2 } },
		]);
		expect(new Set(calls.map((c) => c.id)).size).toBe(2);
	});

	it("allows a late function name to complete an unnamed anonymous slot", async () => {
		const model = getModel("mistral", "mistral-large-latest");
		const context = normalizeContext({
			messages: [{ role: "user", content: "lookup pi", timestamp: 1 }],
		});
		const events = [
			{
				id: "mistral-anon-late-name",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ function: { arguments: '{"query":' } }],
						},
					},
				],
			},
			{
				id: "mistral-anon-late-name",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ function: { name: "lookup", arguments: '"pi"}' } }],
						},
					},
				],
			},
			createTerminalEvent("tool_calls"),
		];

		const message = await streamMistral(model, context, {
			apiKey: "test",
			fetch: async () => createSseResponse(events),
		}).result();

		expect(message.stopReason, message.errorMessage).toBe("toolUse");
		const calls = message.content.filter((b) => b.type === "toolCall");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ name: "lookup", arguments: { query: "pi" } });
	});
});
