import type { AssistantMessage, AssistantMessageEvent, DocumentAttachment, Model } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ProxyAssistantMessageEvent, streamProxy } from "../src/proxy.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-5.4",
	name: "GPT-5.4",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

const usage: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("streamProxy", () => {
	it.each(["done", "error"] as const)("stops reading at %s even if the connection remains open", async (type) => {
		const abort = new AbortController();
		const cancel = vi.fn();
		const reason = type === "done" ? "stop" : "error";
		const terminal = { type, reason, usage, errorMessage: "original" };
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(terminal)}\n\n`));
			},
			cancel,
		});
		vi.stubGlobal("fetch", async () => new Response(body));
		const result = await streamProxy(model, normalizeContext({ messages: [] }), {
			authToken: "test",
			proxyUrl: "https://proxy.example.com",
			signal: abort.signal,
		}).result();
		abort.abort();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(result.stopReason).toBe(reason);
		expect(result.errorMessage).toBe(type === "done" ? undefined : "original");
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it("ignores malformed events after a terminal event in the same chunk", async () => {
		vi.stubGlobal(
			"fetch",
			async () => new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", usage })}\n\ndata: {\n\n`),
		);
		const result = await streamProxy(model, normalizeContext({ messages: [] }), {
			authToken: "test",
			proxyUrl: "https://proxy.example.com",
		}).result();
		expect(result.stopReason).toBe("stop");
	});

	it.each(["data: {", 'data: {"type":"text_delta","contentIndex":0,"delta":"bad"}'])(
		"cancels and unlocks the open response after rejecting %s",
		async (line) => {
			// Even if transport cleanup fails, surface the original stream error.
			const cancel = vi.fn(async () => {
				throw new Error("cancel failed");
			});
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(`${line}\n\n`));
				},
				cancel,
			});
			vi.stubGlobal("fetch", async () => new Response(body));

			const result = await streamProxy(model, normalizeContext({ messages: [] }), {
				authToken: "test",
				proxyUrl: "https://proxy.example.com",
			}).result();

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toMatch(/JSON|Received text_delta for non-text content/);
			expect(cancel).toHaveBeenCalledOnce();
			expect(body.locked).toBe(false);
		},
	);

	it("unlocks the response without cancelling again after abort", async () => {
		const abort = new AbortController();
		const reading = Promise.withResolvers<void>();
		const cancel = vi.fn();
		const body = new ReadableStream({ pull: () => reading.resolve(), cancel }, { highWaterMark: 0 });
		const cancelReader = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel");
		vi.stubGlobal("fetch", async () => new Response(body));
		const stream = streamProxy(model, normalizeContext({ messages: [] }), {
			authToken: "test",
			proxyUrl: "https://proxy.example.com",
			signal: abort.signal,
		});

		await reading.promise;
		abort.abort();

		expect((await stream.result()).stopReason).toBe("aborted");
		expect(cancelReader).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it("forwards persistent mode and a one-request deadline renewal", async () => {
		let body = "";
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			body = String(init.body);
			return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", usage })}\n\n`);
		});
		await streamProxy(
			{ ...model, id: "gpt-6.3-astra", compat: { supportsPersistentMode: true } },
			normalizeContext({ messages: [] }),
			{
				authToken: "test-token",
				proxyUrl: "https://proxy.example.com",
				persistent: true,
				renewPersistentDeadline: true,
			},
		).result();
		expect(JSON.parse(body).options).toEqual({ persistent: true, renewPersistentDeadline: true });
	});

	it("keeps inline attachments in order but never sends local or URI document references to the proxy", async () => {
		const inline: DocumentAttachment = {
			type: "document",
			filename: "map.pdf",
			mimeType: "application/pdf",
			data: "JVBERi0=",
		};
		const local = {
			type: "document",
			filename: "local.pdf",
			mimeType: "application/pdf",
			source: { kind: "file", path: "/private/local.pdf", size: 10, mtimeMs: 1 },
		} satisfies DocumentAttachment;
		const uri = {
			...local,
			source: { kind: "uri", uri: "https://example.org/map.pdf" },
		} satisfies DocumentAttachment;
		const audio = { type: "audio", mimeType: "audio/wav", data: "UklGRg==" } as const;
		const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" } as const;
		const video = { type: "video", mimeType: "video/mp4", data: "AAAAIGZ0eXA=" } as const;
		const context = normalizeContext({
			messages: [
				{ role: "user", content: [image, local, inline, audio], timestamp: 1 },
				{
					role: "toolResult",
					toolCallId: "read-1",
					toolName: "read",
					content: [{ ...inline, filename: "/private/map.pdf" }, uri, video],
					isError: false,
					timestamp: 2,
				},
			],
		});
		let body = "";
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			body = String(init.body);
			return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", usage })}\n\n`);
		});
		await streamProxy({ ...model, input: ["text", "image", "audio", "video", "document"] }, context, {
			authToken: "test-token",
			proxyUrl: "https://proxy.example.com",
		}).result();
		expect(body).not.toContain("/private/");
		expect(body).not.toContain(uri.source.uri);
		expect(JSON.parse(body).context.messages).toMatchObject([
			{ content: [image, { type: "text", text: expect.stringContaining("(document omitted:") }, inline, audio] },
			{ content: [inline, { type: "text", text: expect.stringContaining("(tool document omitted:") }, video] },
		]);
		expect(context.messages[0]?.content).toContain(local);
	});

	it("preserves tool-call metadata received only on toolcall_end", async () => {
		const proxyEvents: ProxyAssistantMessageEvent[] = [
			{ type: "start" },
			{ type: "toolcall_start", contentIndex: 0, id: "call_test|fc_test", toolName: "lookup" },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"value":"hello"}' },
			{
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: {
					type: "toolCall",
					id: "call_test|fc_test",
					name: "lookup",
					arguments: { value: "hello" },
					namespace: "dynamic_tools",
				},
			},
			{ type: "done", reason: "toolUse", usage },
		];
		const body = proxyEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { status: 200 })),
		);

		const stream = streamProxy(model, normalizeContext({ systemPrompt: "", messages: [] }), {
			authToken: "test-token",
			proxyUrl: "https://proxy.example.com",
		});
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		const result = await stream.result();
		const endEvent = events.find((event) => event.type === "toolcall_end");

		expect(endEvent).toMatchObject({
			type: "toolcall_end",
			toolCall: { namespace: "dynamic_tools" },
		});
		expect(result.content[0]).toMatchObject({
			type: "toolCall",
			arguments: { value: "hello" },
			namespace: "dynamic_tools",
		});
	});

	// Regression tests for https://github.com/earendil-works/pi/issues/8996
	it("processes terminal metadata when the event is not newline-terminated", async () => {
		const start = `data: ${JSON.stringify({ type: "start" })}\n\n`;
		const done = `data: ${JSON.stringify({ type: "done", reason: "stop", usage, providerThinkingLevel: "high" })}`;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(start + done, { status: 200 })),
		);

		const stream = streamProxy(model, normalizeContext({ systemPrompt: "", messages: [] }), {
			authToken: "test-token",
			proxyUrl: "https://proxy.example.com",
		});
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		const result = await stream.result();

		expect(events.map((event) => event.type)).toEqual(["start", "done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.providerThinkingLevel).toBe("high");
	});

	it("emits an error instead of hanging when the stream ends without a terminal event", async () => {
		const body = `data: ${JSON.stringify({ type: "start" })}\n\n`;
		const response = new Response(body, { status: 200 });
		vi.stubGlobal("fetch", async () => response);

		const stream = streamProxy(model, normalizeContext({ systemPrompt: "", messages: [] }), {
			authToken: "test-token",
			proxyUrl: "https://proxy.example.com",
		});
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		const result = await stream.result();

		expect(events.map((event) => event.type)).toEqual(["start", "error"]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Connection closed by proxy server");
		expect(response.body?.locked).toBe(false);
	});

	// #9265
	it("shows growing partial arguments without keeping the raw text on the block, in linear time", async () => {
		const content = 'line "quoted" \\ end\n'.repeat(20_000);
		const text = JSON.stringify({ path: "a.ts", content });
		const proxyEvents: ProxyAssistantMessageEvent[] = [
			{ type: "start" },
			{ type: "toolcall_start", contentIndex: 0, id: "call_1", toolName: "write" },
		];
		for (let index = 0; index < text.length; index += 32) {
			proxyEvents.push({ type: "toolcall_delta", contentIndex: 0, delta: text.slice(index, index + 32) });
		}
		proxyEvents.push(
			{
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { type: "toolCall", id: "call_1", name: "write", arguments: { path: "a.ts", content } },
			},
			{ type: "done", reason: "toolUse", usage },
		);
		const body = proxyEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { status: 200 })),
		);

		const started = performance.now();
		const stream = streamProxy(model, normalizeContext({ systemPrompt: "", messages: [] }), {
			authToken: "test-token",
			proxyUrl: "https://proxy.example.com",
		});
		let shown = 0;
		let deltas = 0;
		for await (const event of stream) {
			if (event.type !== "toolcall_delta") continue;
			const block = event.partial.content[0];
			expect(Object.keys(block!).sort()).toEqual(["arguments", "id", "name", "type"]);
			const partial = block?.type === "toolCall" ? block.arguments.content : undefined;
			if (typeof partial !== "string") continue;
			// Comparing the whole text on every delta would make this test itself quadratic.
			if (deltas++ % 500 === 0) expect(content.startsWith(partial)).toBe(true);
			expect(partial.length).toBeGreaterThanOrEqual(shown);
			shown = partial.length;
		}
		const result = await stream.result();

		expect(shown).toBeGreaterThan(content.length - 64);
		expect(result.content).toEqual([
			{ type: "toolCall", id: "call_1", name: "write", arguments: { path: "a.ts", content } },
		]);
		// Re-parsing the accumulated 520 KB of arguments on each of its 16,000 deltas took minutes.
		expect(performance.now() - started).toBeLessThan(10_000);
	});

	it("decodes SSE data lines without a space after colon and multi-line data events", async () => {
		const body = [
			`data:${JSON.stringify({ type: "start" })}`,
			"",
			`data:${JSON.stringify({ type: "text_start", contentIndex: 0 })}`,
			"",
			'data: {"type":"text_delta",',
			'data:"contentIndex":0,',
			'data: "delta":"hello world"}',
			"",
			`data:${JSON.stringify({ type: "text_end", contentIndex: 0 })}`,
			"",
			`data:${JSON.stringify({ type: "done", reason: "stop", usage })}`,
			"",
		].join("\r\n");
		vi.stubGlobal("fetch", async () => new Response(body, { status: 200 }));

		const result = await streamProxy(model, normalizeContext({ systemPrompt: "", messages: [] }), {
			authToken: "test-token",
			proxyUrl: "https://proxy.example.com",
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "hello world", textSignature: undefined }]);
	});
});
