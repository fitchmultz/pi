import { getEventListeners } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import { stream } from "../src/api/openai-codex-responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "queue-test",
	name: "queue-test",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10000,
	maxTokens: 1000,
};
const token = `aaa.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "queue-test" } }),
).toString("base64")}.bbb`;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("Codex WebSocket backlog", () => {
	test("does not charge observer time against the next binary frame's idle deadline", async () => {
		vi.useFakeTimers();
		const encoder = new TextEncoder();
		const paused = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		const sockets: QueueSocket[] = [];
		class QueueSocket extends EventTarget {
			constructor() {
				super();
				sockets.push(this);
				queueMicrotask(() => this.dispatchEvent(new Event("open")));
			}
			send(): void {
				const bytes = encoder.encode('\uFEFF{"type":"response.created","response":{"id":"start"}}');
				queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: bytes.buffer })));
			}
			close = vi.fn<() => void>();
		}
		vi.stubGlobal("WebSocket", QueueSocket);
		const result = stream(model, normalizeContext({ messages: [] }), {
			apiKey: token,
			transport: "websocket",
			timeoutMs: 50,
			onProviderStreamEvent: async () => {
				paused.resolve(undefined);
				await resume.promise;
			},
		}).result();
		await paused.promise;
		await vi.advanceTimersByTimeAsync(100);
		resume.resolve(undefined);
		await vi.advanceTimersByTimeAsync(49);
		const socket = sockets[0];
		expect(socket.close).not.toHaveBeenCalled();
		const data = encoder
			.encode('x\uFEFF{"type":"response.completed","response":{"id":"end","status":"completed"}}')
			.subarray(1);
		socket.dispatchEvent(new MessageEvent("message", { data }));
		expect(await result).toMatchObject({ stopReason: "stop", responseId: "end" });
		expect(vi.getTimerCount()).toBe(0);
	});

	test.each(["complete", "close", "abort"] as const)(
		"preserves ordered observer delivery and cleanup after %s",
		async (ending) => {
			const sockets: QueueSocket[] = [];
			class QueueSocket extends EventTarget {
				readyState = 1;
				constructor() {
					super();
					sockets.push(this);
					queueMicrotask(() => this.dispatchEvent(new Event("open")));
				}
				send(): void {
					queueMicrotask(() => this.emitBurst(0));
				}
				emitBurst(start: number): void {
					for (let sequence = start; sequence < start + 4096; sequence++) {
						this.dispatchEvent(
							new MessageEvent("message", {
								data: JSON.stringify({ type: "heartbeat", sequence }),
							}),
						);
					}
				}
				finish(): void {
					this.dispatchEvent(
						new MessageEvent("message", {
							data: JSON.stringify({
								type: "response.completed",
								response: { id: "queue-response", status: "completed", output: [] },
							}),
						}),
					);
				}
				close(): void {
					this.readyState = 3;
				}
			}
			vi.stubGlobal("WebSocket", QueueSocket);
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				throw new Error("unexpected SSE fallback");
			});
			const entered = Promise.withResolvers<undefined>();
			const release = Promise.withResolvers<undefined>();
			const controller = new AbortController();
			const seen: unknown[] = [];
			let activeObservers = 0;
			const response = stream(model, normalizeContext({ messages: [] }), {
				apiKey: token,
				transport: "websocket",
				signal: controller.signal,
				fetch,
				onProviderStreamEvent: async (data: unknown) => {
					if (typeof data !== "object" || data === null || !("sequence" in data)) {
						return;
					}
					expect(++activeObservers).toBe(1);
					if (data.sequence === 0) {
						entered.resolve(undefined);
						await release.promise;
					}
					await Promise.resolve();
					seen.push(data.sequence);
					if (data.sequence === 4095 && ending === "complete") {
						sockets[0].emitBurst(4096);
						sockets[0].finish();
					}
					activeObservers--;
				},
			});
			await entered.promise;
			expect(seen).toEqual([]);
			if (ending === "close") {
				sockets[0].dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
			} else if (ending === "abort") {
				controller.abort();
			}
			release.resolve(undefined);
			const result = await response.result();
			const expectedStopReason = { complete: "stop", abort: "aborted", close: "error" }[ending];
			expect(result.stopReason).toBe(expectedStopReason);
			const count = { complete: 8192, abort: 1, close: 4096 }[ending];
			expect(seen).toEqual(Array.from({ length: count }, (_, sequence) => sequence));
			expect(activeObservers).toBe(0);
			expect(fetch).not.toHaveBeenCalled();
			expect(["open", "message", "error", "close"].flatMap((type) => getEventListeners(sockets[0], type))).toEqual(
				[],
			);
			expect(getEventListeners(controller.signal, "abort")).toEqual([]);
		},
	);
});
