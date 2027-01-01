import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PiMessagesOptions, stream, streamSimple } from "../src/api/pi-messages.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type {
	Api,
	AssistantMessageEvent,
	Context,
	Model,
	StopReason,
	ToolResultMessage,
	VideoContent,
} from "../src/types.ts";
import { withoutContextUsageAnchor } from "../src/utils/estimate.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

type RecordedRequest = {
	url: string;
	headers: IncomingMessage["headers"];
	body: unknown;
};

type ResponderOptions = {
	status?: number;
	headers?: Record<string, string>;
	events?: unknown[];
	rawBody?: string;
};

let server: Server | undefined;

afterEach(() => {
	server?.close();
	server = undefined;
});

async function startServer(options: ResponderOptions): Promise<{ baseUrl: string; requests: RecordedRequest[] }> {
	const requests: RecordedRequest[] = [];

	server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf-8");
			requests.push({
				url: request.url ?? "",
				headers: request.headers,
				body: raw ? JSON.parse(raw) : undefined,
			});

			if (options.status && options.status !== 200) {
				response.statusCode = options.status;
				response.setHeader("content-type", "application/json");
				response.end(options.rawBody ?? "{}");
				return;
			}

			response.statusCode = 200;
			response.setHeader("content-type", "text/event-stream");
			for (const [name, value] of Object.entries(options.headers ?? {})) {
				response.setHeader(name, value);
			}
			for (const event of options.events ?? []) {
				response.write(`data: ${JSON.stringify(event)}\n\n`);
			}
			response.end();
		});
	});

	await new Promise<void>((resolve) => {
		server!.listen(0, "127.0.0.1", () => resolve());
	});

	const address = server!.address() as AddressInfo;
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

function createModel(baseUrl = "http://127.0.0.1:1/v1"): Model<"pi-messages"> {
	return {
		id: "auto",
		name: "Radius Auto",
		api: "pi-messages",
		provider: "radius",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
		contextWindow: 128000,
		maxTokens: 16384,
	};
}

const context: Context = {
	messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
};

const usage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
};

describe("pi-messages", () => {
	function mockSseFetch(events: unknown[]) {
		const requests: Array<{ headers: Headers; body: unknown }> = [];
		const sseBody = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
		const fetch: typeof globalThis.fetch = async (_input, init) => {
			requests.push({
				headers: new Headers(init?.headers),
				body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			});
			return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		return { fetch, requests };
	}

	it("cancels and releases the response body after a terminal event", async () => {
		const cancel = vi.fn();
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "done", reason: "stop", usage })}\n\n`));
			},
			cancel,
		});
		const model = createModel();

		const message = await stream(model, normalizeContext(context), {
			apiKey: "test-key",
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		}).result();

		expect(message.stopReason).toBe("stop");
		await vi.waitFor(() => {
			expect(cancel).toHaveBeenCalledOnce();
			expect(body.locked).toBe(false);
		});
	});

	it("cancels the unread response body when onResponse rejects", async () => {
		const cancel = vi.fn();
		const model = createModel();

		const message = await stream(model, normalizeContext(context), {
			apiKey: "test-key",
			fetch: async () => new Response(new ReadableStream({ cancel })),
			onResponse: async () => {
				throw new Error("hook rejected");
			},
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("hook rejected");
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("sends native input options and identity without local estimates or accounting metadata", async () => {
		const { fetch, requests } = mockSseFetch([{ type: "done", reason: "stop", usage }]);
		const model: Model<"pi-messages"> = {
			...createModel(),
			input: ["text", "video", "audio", "image", "document"],
		};
		const measured = { ...usage, inputTokensByModality: { video: 7 } };
		const contextModel = { provider: "router", api: "openai-responses", model: "logical-model" };
		const assistant = { ...fauxAssistantMessage("reply"), usage: measured };
		const transcript = normalizeContext({
			messages: [
				{
					role: "user",
					timestamp: 0,
					content: [
						{ type: "image", data: "AAAA", mimeType: "image/png", width: 256, height: 128, resolution: "high" },
						{ type: "audio", data: "AAAA", mimeType: "audio/mpeg", durationSec: 30 },
						{
							type: "document",
							data: "AAAA",
							filename: "file.pdf",
							mimeType: "application/pdf",
							pageCount: 5,
							resolution: "medium",
						},
					],
				},
				withoutContextUsageAnchor(assistant),
				{
					role: "toolResult",
					toolName: "read",
					toolCallId: "call",
					timestamp: 2,
					isError: false,
					usage: measured,
					content: [
						{
							type: "video",
							mimeType: "video/mp4",
							data: "AAAA",
							durationSec: 30,
							options: { resolution: "low" },
						},
					],
				},
				{ ...assistant, contextModel },
			],
		});
		await stream(model, transcript, { apiKey: "test-key", fetch }).result();
		const body = requests[0].body;
		expect(body).toHaveProperty("context.messages.0.content", [
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{ type: "audio", data: "AAAA", mimeType: "audio/mpeg" },
			{ type: "document", data: "AAAA", filename: "file.pdf", mimeType: "application/pdf" },
		]);
		expect(body).toHaveProperty("context.messages.1.usage", usage);
		expect(body).not.toHaveProperty("context.messages.1.contextUsage");
		expect(body).toHaveProperty("context.messages.2.usage", usage);
		expect(body).toHaveProperty("context.messages.2.content", [
			{ type: "video", mimeType: "video/mp4", data: "AAAA", options: { resolution: "low" } },
		]);
		expect(body).toHaveProperty("context.messages.3.provider", assistant.provider);
		expect(body).toHaveProperty("context.messages.3.api", assistant.api);
		expect(body).toHaveProperty("context.messages.3.model", assistant.model);
		expect(body).not.toHaveProperty("context.messages.3.contextModel");
		expect(transcript.messages[3]).toHaveProperty("contextModel", contextModel);
		expect(measured.inputTokensByModality).toEqual({ video: 7 });
	});

	it("forwards only supported inline videos and never forwards local file references", async () => {
		const { fetch, requests } = mockSseFetch([{ type: "done", reason: "stop", usage }]);
		const model = createModel();
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "ZnR5cA==" };
		const file: VideoContent = {
			type: "video",
			mimeType: "video/mp4",
			source: { kind: "file", path: "/clips/scene.mp4", size: 42, mtimeMs: 123 },
		};
		const transcript = normalizeContext({
			messages: [{ role: "user", timestamp: 0, content: [video, file] }],
		});
		await stream(model, transcript, { apiKey: "test-key", fetch }).result();
		await stream({ ...model, input: ["text", "video"] }, transcript, { apiKey: "test-key", fetch }).result();
		expect(requests[0].body).toHaveProperty("context.messages.0.content", [
			{ type: "text", text: "(video omitted: model does not support video)" },
		]);
		expect(requests[1].body).toHaveProperty("context.messages.0.content", [
			video,
			{ type: "text", text: "(video omitted: gateway requires inline video)" },
		]);
	});

	it.each([
		{ name: "empty length stop", attempt: fauxAssistantMessage([], { stopReason: "length" }) },
		{ name: "blank length stop", attempt: fauxAssistantMessage(" \t", { stopReason: "length" }) },
		{
			name: "signed reasoning-only length stop",
			attempt: fauxAssistantMessage(
				[{ type: "thinking", thinking: "unfinished reasoning", thinkingSignature: "incomplete_signature" }],
				{ stopReason: "length" },
			),
		},
		{
			name: "aborted tool call",
			attempt: fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "aborted" }),
		},
		{ name: "errored partial text", attempt: fauxAssistantMessage("partial", { stopReason: "error" }) },
	])("omits $name without changing a valid tool pair or media on the wire", async ({ attempt }) => {
		const { fetch, requests } = mockSseFetch([{ type: "done", reason: "stop", usage }]);
		const model: Model<"pi-messages"> = { ...createModel(), input: ["text", "document", "video"] };
		const thinking = { type: "thinking", thinking: "plan", thinkingSignature: "complete_signature" } as const;
		const thought = fauxAssistantMessage([thinking], { stopReason: "stop" });
		const partialReply = fauxAssistantMessage("usable partial reply", { stopReason: "length" });
		const call = {
			...fauxToolCall("read", { path: "notes.pdf" }, { id: "call_1|fc_1" }),
			thoughtSignature: "tool_signature",
		};
		const reply = {
			...fauxAssistantMessage([thinking, call], { stopReason: "length" }),
			responseId: "resp_1",
			responseModel: "actual-model",
			providerThinkingLevel: "high",
		};
		const document = { type: "document", data: "AAAA", mimeType: "application/pdf", filename: "notes.pdf" } as const;
		const video = { type: "video", mimeType: "video/mp4", data: "ZnR5cA==", options: { resolution: "low" } } as const;
		const result: ToolResultMessage = {
			role: "toolResult",
			toolName: call.name,
			toolCallId: call.id,
			timestamp: 3,
			isError: false,
			content: [
				{ ...document, filename: `/attachments/${document.filename}`, pageCount: 2 },
				{ ...video, durationSec: 30 },
			],
		};
		const transcript = normalizeContext({
			messages: [...context.messages, thought, partialReply, reply, attempt, result],
		});
		const original = structuredClone(transcript.messages);

		const message = await stream(model, transcript, { apiKey: "test-key", fetch }).result();

		expect(message.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].body).toHaveProperty("context.messages", [
			...context.messages,
			thought,
			partialReply,
			reply,
			{ ...result, content: [document, video] },
		]);
		expect(transcript.messages).toEqual(original);
	});

	it("forwards audio only when the gateway model accepts it", async () => {
		const { fetch, requests } = mockSseFetch([{ type: "done", reason: "stop", usage }]);
		const model = createModel();
		const audio = { type: "audio", mimeType: "audio/mpeg", data: "SUQz" } as const;
		const transcript = normalizeContext({ messages: [{ role: "user", timestamp: 0, content: [audio] }] });
		await stream(model, transcript, { apiKey: "test-key", fetch }).result();
		await stream({ ...model, input: ["text", "audio"] }, transcript, { apiKey: "test-key", fetch }).result();
		expect(requests[0].body).toMatchObject({
			context: {
				messages: [{ content: [{ type: "text", text: "(audio omitted: model does not support audio)" }] }],
			},
		});
		expect(requests[1].body).toMatchObject({ context: { messages: [{ content: [audio] }] } });
	});

	it("streams text and tool calls and resolves the terminal message", async () => {
		const { baseUrl, requests } = await startServer({
			events: [
				{ type: "start" },
				{ type: "text_start", contentIndex: 0 },
				{ type: "text_delta", contentIndex: 0, delta: "Hel" },
				{ type: "text_delta", contentIndex: 0, delta: "lo" },
				{ type: "text_end", contentIndex: 0, content: "Hello" },
				{ type: "toolcall_start", contentIndex: 1, id: "call_1", toolName: "read" },
				{ type: "toolcall_delta", contentIndex: 1, delta: '{"path":' },
				{ type: "toolcall_delta", contentIndex: 1, delta: '"a.txt"}' },
				{
					type: "toolcall_end",
					contentIndex: 1,
					toolCall: { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
				},
				{
					type: "done",
					reason: "toolUse",
					usage,
					responseId: "resp_1",
					responseModel: "claude-opus-5-5",
					providerThinkingLevel: "high",
				},
			],
		});
		const model = createModel(baseUrl);

		const events: AssistantMessageEvent[] = [];
		const partialStopReasons: StopReason[] = [];
		const eventStream = stream(model, normalizeContext(context), {
			apiKey: "test-key",
			sessionId: "session-1",
			toolChoice: "auto",
			maxTokens: 100,
			headers: { "x-custom": "1" },
		});
		for await (const event of eventStream) {
			if ("partial" in event) {
				partialStopReasons.push(event.partial.stopReason);
			}
			events.push(event);
		}
		const message = await eventStream.result();

		expect(partialStopReasons[0]).toBe("pending");
		expect(message.stopReason).toBe("toolUse");
		expect(message.usage).toEqual(usage);
		expect(message.responseId).toBe("resp_1");
		expect(message.providerThinkingLevel).toBe("high");
		expect(message.model).toBe("auto");
		expect(message.responseModel).toBe("claude-opus-5-5");
		expect(message.provider).toBe("radius");
		expect(message.content).toEqual([
			{ type: "text", text: "Hello", textSignature: undefined },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
		]);
		expect(events.some((event) => event.type === "text_delta")).toBe(true);
		expect(events.filter((event) => event.type === "toolcall_end")).toHaveLength(1);

		expect(requests).toHaveLength(1);
		const request = requests[0];
		expect(request.url).toBe("/v1/messages");
		expect(request.headers.authorization).toBe("Bearer test-key");
		expect(request.headers["x-custom"]).toBe("1");
		expect(request.body).toEqual({
			model: "auto",
			context,
			options: { maxTokens: 100, sessionId: "session-1", toolChoice: "auto" },
		});
	});

	it("forwards parsed wire events in order before converting them", async () => {
		const wireEvents = [
			{ type: "start" },
			{ type: "text_start", contentIndex: 0 },
			{ type: "text_delta", contentIndex: 0, delta: "Hello", gatewayField: "upstream-value" },
			{ type: "text_end", contentIndex: 0, content: "Hello" },
			{ type: "done", reason: "stop", usage, responseId: "resp_1" },
		];
		const { baseUrl } = await startServer({ events: wireEvents });
		const model = createModel(baseUrl);
		const received: unknown[] = [];
		const eventModels: Model<Api>[] = [];
		const message = await streamSimple(model, normalizeContext(context), {
			apiKey: "test-key",
			onProviderStreamEvent: async (event, eventModel) => {
				await Promise.resolve();
				received.push(event);
				eventModels.push(eventModel);
			},
		}).result();

		expect(received).toEqual(wireEvents);
		expect(eventModels).toEqual(wireEvents.map(() => model));
		expect(message.stopReason).toBe("stop");
		expect(message.responseId).toBe("resp_1");
		expect(message).not.toHaveProperty("responseModel");
		expect(message.content).toEqual([{ type: "text", text: "Hello", textSignature: undefined }]);
	});

	// Regression test for #12224: the shared SSE decoder must keep skipping events whose data parses to null.
	it("skips wire events whose data is null", async () => {
		const { baseUrl } = await startServer({
			events: [{ type: "start" }, null, { type: "done", reason: "stop", usage, responseId: "resp_1" }],
		});
		const received: unknown[] = [];
		const message = await streamSimple(createModel(baseUrl), normalizeContext(context), {
			apiKey: "test-key",
			onProviderStreamEvent: (event) => {
				received.push(event);
			},
		}).result();

		expect(received).toEqual([{ type: "start" }, { type: "done", reason: "stop", usage, responseId: "resp_1" }]);
		expect(message.stopReason).toBe("stop");
	});

	it("appends debug=1 and reports response headers via onResponse", async () => {
		const { baseUrl, requests } = await startServer({
			headers: { "x-pi-gateway-upstream-provider": "anthropic" },
			events: [{ type: "done", reason: "stop", usage }],
		});
		const model = createModel(baseUrl);

		let observedHeaders: Record<string, string> | undefined;
		const options = {
			apiKey: "test-key",
			debug: true,
			onResponse: (response) => {
				observedHeaders = response.headers;
			},
		} satisfies PiMessagesOptions;
		const message = await streamSimple(model, normalizeContext(context), options).result();

		expect(message.stopReason).toBe("stop");
		expect(requests[0].url).toBe("/v1/messages?debug=1");
		expect(observedHeaders?.["x-pi-gateway-upstream-provider"]).toBe("anthropic");
	});

	it("surfaces backend error responses with diagnostics", async () => {
		const { baseUrl } = await startServer({
			status: 401,
			rawBody: JSON.stringify({ error: { message: "Token expired", code: "unauthorized" } }),
		});
		const model = createModel(baseUrl);

		const message = await stream(model, normalizeContext(context), { apiKey: "stale" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("401");
		expect(message.errorMessage).toContain("Token expired");
		expect(message.errorMessage).toContain("unauthorized");
		expect(message.diagnostics?.[0]?.type).toBe("pi_messages_response_failure");
		expect(message.diagnostics?.[0]?.details?.status).toBe(401);
	});

	it("propagates server-sent error events", async () => {
		const { baseUrl } = await startServer({
			events: [
				{ type: "start" },
				{
					type: "error",
					reason: "error",
					usage,
					errorMessage: "Upstream failed",
					responseModel: "claude-opus-5-5",
				},
			],
		});
		const model = createModel(baseUrl);

		const message = await stream(model, normalizeContext(context), { apiKey: "test-key" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("Upstream failed");
		expect(message.usage).toEqual(usage);
		expect(message.responseModel).toBe("claude-opus-5-5");
	});

	it("errors when no API key is provided", async () => {
		const model = createModel();

		const message = await stream(model, normalizeContext(context)).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("No API key provided");
	});

	it("rejects content indexes that are not the next or an existing block", async () => {
		const cases: unknown[][] = [
			[{ type: "text_start", contentIndex: 4294967000 }],
			[{ type: "text_start", contentIndex: "__proto__" }],
			[
				{ type: "text_start", contentIndex: 0 },
				{
					type: "toolcall_end",
					contentIndex: "__proto__",
					toolCall: { polluted: true },
				},
			],
			[{ type: "text_delta", contentIndex: 0, delta: "x" }],
		];
		for (const events of cases) {
			const { baseUrl } = await startServer({
				events: [{ type: "start" }, ...events, { type: "done", reason: "stop", usage }],
			});
			const message = await stream(createModel(baseUrl), normalizeContext(context), { apiKey: "test-key" }).result();
			server?.close();

			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toContain("Invalid contentIndex");
			expect(message.content.length).toBeLessThanOrEqual(1);
		}
		expect(([] as unknown as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("errors when the stream ends without a terminal event", async () => {
		const { baseUrl } = await startServer({
			events: [
				{ type: "start" },
				{ type: "text_start", contentIndex: 0 },
				{ type: "text_delta", contentIndex: 0, delta: "partial" },
				{ type: "toolcall_start", contentIndex: 1, id: "call_1", toolName: "read" },
				{ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"src/index.ts"' },
			],
		});
		const model = createModel(baseUrl);

		const message = await stream(model, normalizeContext(context), { apiKey: "test-key" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("stream ended without a terminal event");
		expect(message.content).toEqual([
			{ type: "text", text: "partial" },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "src/index.ts" } },
		]);
	});

	// PIF-315: model.headers must be merged with options.headers taking precedence, and abort preserves partial output.
	it("merges model.headers with options.headers precedence and preserves partial output on mid-stream abort", async () => {
		const partialUsage = {
			input: 12,
			output: 0,
			cacheRead: 4,
			cacheWrite: 0,
			totalTokens: 16,
			cost: { input: 0.12, output: 0, cacheRead: 0.004, cacheWrite: 0, total: 0.124 },
		};
		const { fetch, requests } = mockSseFetch([
			{ type: "start", usage: partialUsage },
			{ type: "text_start", contentIndex: 0 },
			{ type: "text_delta", contentIndex: 0, delta: "kept text" },
			{ type: "done", reason: "stop", usage },
		]);
		const model: Model<"pi-messages"> = {
			...createModel(),
			headers: {
				Authorization: "Bearer model-token",
				"X-Model-Only": "from-model",
				"X-Override": "from-model",
				"X-Remove": "remove-me",
			},
		};
		const controller = new AbortController();
		const message = await stream(model, normalizeContext(context), {
			fetch,
			signal: controller.signal,
			headers: {
				"x-override": "from-options",
				"x-remove": null,
			},
			onProviderStreamEvent: (event) => {
				if ((event as { type?: string }).type === "done") {
					controller.abort();
				}
			},
		}).result();

		expect(requests).toHaveLength(1);
		expect(requests[0]!.headers.get("authorization")).toBe("Bearer model-token");
		expect(requests[0]!.headers.get("x-model-only")).toBe("from-model");
		expect(requests[0]!.headers.get("x-override")).toBe("from-options");
		expect(requests[0]!.headers.get("x-remove")).toBeNull();
		expect(message.stopReason).toBe("aborted");
		expect(message.content).toEqual([{ type: "text", text: "kept text" }]);
		expect(message.usage).toEqual(partialUsage);
	});

	const closedToolCall = [
		{ type: "toolcall_start", contentIndex: 0, id: "call_1", toolName: "read" },
		{
			type: "toolcall_end",
			contentIndex: 0,
			toolCall: { type: "toolCall", id: "call_1", name: "read", arguments: {} },
		},
	];

	it.each([
		{
			name: "start overwriting an existing contentIndex",
			events: [
				{ type: "text_start", contentIndex: 0 },
				{ type: "text_start", contentIndex: 0 },
			],
			pattern: /Invalid contentIndex/,
		},
		{
			name: "text_delta targeting a thinking block",
			events: [
				{ type: "thinking_start", contentIndex: 0 },
				{ type: "text_delta", contentIndex: 0, delta: "wrong" },
			],
			pattern: /non-text content/,
		},
		{
			name: "text_end targeting a toolCall block",
			events: [
				{ type: "toolcall_start", contentIndex: 0, id: "call_1", toolName: "read" },
				{ type: "text_end", contentIndex: 0, content: "wrong" },
			],
			pattern: /non-text content/,
		},
		{
			name: "thinking_delta targeting a text block",
			events: [
				{ type: "text_start", contentIndex: 0 },
				{ type: "thinking_delta", contentIndex: 0, delta: "wrong" },
			],
			pattern: /non-thinking content/,
		},
		{
			name: "thinking_end targeting a text block",
			events: [
				{ type: "text_start", contentIndex: 0 },
				{ type: "thinking_end", contentIndex: 0, content: "wrong" },
			],
			pattern: /non-thinking content/,
		},
		{
			name: "toolcall_delta targeting a text block",
			events: [
				{ type: "text_start", contentIndex: 0 },
				{ type: "toolcall_delta", contentIndex: 0, delta: "{}" },
			],
			pattern: /non-toolCall content/,
		},
		{
			name: "toolcall_end targeting a text block",
			events: [
				{ type: "text_start", contentIndex: 0 },
				{
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { type: "toolCall", id: "c", name: "t", arguments: {} },
				},
			],
			pattern: /non-toolCall content/,
		},
		{
			name: "toolcall_delta after toolcall_end closed the tool call",
			events: [...closedToolCall, { type: "toolcall_delta", contentIndex: 0, delta: '{"x":1}' }],
			pattern: /closed toolCall/,
		},
		{
			name: "duplicate toolcall_end after toolcall_end closed the tool call",
			events: [
				...closedToolCall,
				{
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { type: "toolCall", id: "call_1", name: "read", arguments: { x: 1 } },
				},
			],
			pattern: /closed toolCall/,
		},
	])("rejects protocol violation: $name", async ({ events, pattern }) => {
		const { fetch } = mockSseFetch([{ type: "start" }, ...events, { type: "done", reason: "stop", usage }]);
		const message = await stream(createModel(), normalizeContext(context), {
			apiKey: "test-key",
			fetch,
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(pattern);
	});

	// PIF-488: SSE-delimited malformed JSON is non-retryable; EOF truncation retries; valid EOF terminal succeeds.
	it("distinguishes delimited malformed JSON from EOF truncation and valid EOF events", async () => {
		const send = (wire: string) =>
			stream(createModel(), normalizeContext(context), {
				apiKey: "test-key",
				fetch: async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }),
			}).result();
		const delta = 'data: {"type":"text_delta","contentIndex":0,"delta":"hel';

		const delimited = await send(`${delta}\n\n`);
		expect(delimited.stopReason).toBe("error");
		expect(isRetryableAssistantError(delimited)).toBe(false);

		const truncated = await send(delta);
		expect(truncated.stopReason).toBe("error");
		expect(truncated.errorMessage).toContain("stream ended without a terminal event");
		expect(isRetryableAssistantError(truncated)).toBe(true);

		expect((await send(`data: ${JSON.stringify({ type: "done", reason: "stop", usage })}`)).stopReason).toBe("stop");
	});
});

describe("pi-messages api registration", () => {
	it("is registered as a builtin api provider", async () => {
		const { getApiProvider } = await import("../src/compat.ts");
		expect(getApiProvider("pi-messages")).toBeDefined();
	});

	it("is a known api usable on models", () => {
		const api: Api = "pi-messages";
		expect(api).toBe("pi-messages");
	});
});
