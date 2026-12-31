import { describe, expect, it, vi } from "vitest";
import { consumeSseStream, type SseEvent } from "../src/transports/streamable-http.ts";

describe("consumeSseStream", () => {
	it.each([
		{ limit: 16, error: undefined, expected: [{ event: "message", id: "first", data: "é😀\né😀\né" }] },
		{ limit: 15, error: new Error("MCP SSE event exceeds 15 bytes"), expected: [] },
	])(
		"accounts for fragmented UTF-8 and data joins at a $limit-byte cap through EOF",
		async ({ limit, error, expected }) => {
			const bytes = new TextEncoder().encode(
				"\uFEFF:keepalive\r\nid: prime\r\nretry: 12\r\nretry: nope\r\n\r\nid: first\r\nid: bad\0id\r\nevent: message\r\ndata: é😀\r\ndata: é😀\r\ndata: é",
			);
			let offset = 0;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (offset === bytes.length) {
						controller.close();
					} else {
						controller.enqueue(bytes.subarray(offset, ++offset));
					}
				},
			});
			const events: SseEvent[] = [];
			const ids: string[] = [];
			const retries: number[] = [];
			const consumed = consumeSseStream(stream, {
				maxEventBytes: limit,
				onId: (id) => ids.push(id),
				onRetry: (delay) => retries.push(delay),
				onEvent: (event) => events.push(event),
			});
			expect(await consumed.catch((failure: unknown) => failure)).toEqual(error);
			expect(events).toEqual(expected);
			expect(ids).toEqual(["prime", "first"]);
			expect(retries).toEqual([12]);
			expect(stream.locked).toBe(false);
		},
	);

	it.each([
		{ suffix: "", error: undefined, expected: [{ data: "ééééé" }] },
		{ suffix: "x", error: new Error("MCP SSE event exceeds 16 bytes"), expected: [] },
	])("enforces the unfinished-line byte cap with suffix '$suffix'", async ({ suffix, error, expected }) => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(`data: ${"é".repeat(5)}${suffix}`));
				controller.enqueue(new TextEncoder().encode("\r\n\n"));
				controller.close();
			},
		});
		const events: SseEvent[] = [];
		const consumed = consumeSseStream(stream, { maxEventBytes: 16, onEvent: (event) => events.push(event) });
		expect(await consumed.catch((failure: unknown) => failure)).toEqual(error);
		expect(events).toEqual(expected);
		expect(stream.locked).toBe(false);
	});

	it("flushes a fragmented incomplete UTF-8 sequence at EOF", async () => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: "));
				controller.enqueue(new Uint8Array([0xf0, 0x9f]));
				controller.close();
			},
		});
		const events: SseEvent[] = [];
		await consumeSseStream(stream, { maxEventBytes: 9, onEvent: (event) => events.push(event) });
		expect(events).toEqual([{ data: "\uFFFD" }]);
		expect(stream.locked).toBe(false);
	});

	it("recognizes CR, LF, and CRLF line endings, including CRLF split across chunks", async () => {
		const encoder = new TextEncoder();
		const parse = async (chunks: string[]) => {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					for (const chunk of chunks) {
						controller.enqueue(encoder.encode(chunk));
					}
					controller.close();
				},
			});
			const events: SseEvent[] = [];
			await consumeSseStream(stream, { onEvent: (event) => events.push(event) });
			return events;
		};
		const expected = [{ id: "1", data: "a\nb" }, { data: "c" }];
		for (const separator of ["\n", "\r\n", "\r"]) {
			const text = ["id: 1", "data: a", "data: b", "", "data: c", "", ""].join(separator);
			expect(await parse([text])).toEqual(expected);
			// One character per chunk splits every CRLF between chunks.
			expect(await parse(text.split(""))).toEqual(expected);
		}
		expect(await parse(["id: 1\rdata: a\r\ndata: b\n\r", "\ndata: c\r\r"])).toEqual(expected);
	});

	// Regression test for #12224: a large event split across many chunks is measured and scanned once.
	it("reads a large event split across many chunks in linear time", async () => {
		const encoder = new TextEncoder();
		const text = `data: ${"x".repeat(1024 * 1024)}\n\n`;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < text.length; i += 4096) {
					controller.enqueue(encoder.encode(text.slice(i, i + 4096)));
				}
				controller.close();
			},
		});
		let measured = 0;
		const byteLength = Buffer.byteLength.bind(Buffer);
		const spy = vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) => {
			if (typeof value === "string") {
				measured += value.length;
			}
			return byteLength(value, encoding);
		});
		const events: SseEvent[] = [];
		try {
			await consumeSseStream(stream, { onEvent: (event) => events.push(event) });
		} finally {
			spy.mockRestore();
		}
		expect(events).toEqual([{ data: "x".repeat(1024 * 1024) }]);
		// Each chunk once, then the complete data line once.
		expect(measured).toBeLessThanOrEqual(2 * text.length);
	});

	it("dispatches CR-terminated events while the stream stays open", async () => {
		const encoder = new TextEncoder();
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		});
		const received = new Promise<SseEvent>((resolve) => {
			void consumeSseStream(stream, { onEvent: resolve }).catch(() => {});
		});
		controller.enqueue(encoder.encode("data: first\r\r"));
		expect(await received).toEqual({ data: "first" });
		controller.close();
	});

	it.each([
		{ kind: "multiline event", first: "data: xxxxxxxxxxxxxxxx\n", next: "data: xxxxxxxxxxxxxxxx\n" },
		{ kind: "unfinished line", first: "data: ", next: "xxxxxxxxxxxxxxxx" },
	])("rejects an oversized $kind before the stream ends", async ({ first, next }) => {
		const encoder = new TextEncoder();
		let sent = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent > 1000) {
					controller.close();
				} else {
					controller.enqueue(encoder.encode(sent++ === 0 ? first : next));
				}
			},
		});
		await expect(consumeSseStream(stream, { maxEventBytes: 256, onEvent: () => {} })).rejects.toThrow(
			"MCP SSE event exceeds 256 bytes",
		);
		expect(sent).toBeLessThan(100);
	});

	// Regression test for #11729: a failed stream must be cancelled, not left open.
	it("cancels the stream when an event exceeds the limit", async () => {
		const encoder = new TextEncoder();
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				// The server keeps the response open after the oversized event.
				controller.enqueue(encoder.encode(`data: ${"x".repeat(512)}\n\n`));
			},
			cancel() {
				cancelled = true;
			},
		});
		await expect(consumeSseStream(stream, { maxEventBytes: 128, onEvent: () => {} })).rejects.toThrow(
			"MCP SSE event exceeds 128 bytes",
		);
		expect(cancelled).toBe(true);
	});
});
