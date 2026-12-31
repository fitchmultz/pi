import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import type { FetchFunction } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { buildCodexModel, completedSSE, mockToken } from "./openai-codex-stream-fixtures.ts";

const model = buildCodexModel("test", { baseUrl: "https://example.test", reasoning: false });
const context = normalizeContext({ messages: [] });
const sse = { apiKey: mockToken(), transport: "sse" } as const;

function requestSignal(init: RequestInit | undefined): AbortSignal {
	if (!init?.signal) {
		throw new Error("Expected an SSE request signal");
	}
	return init.signal;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("openai-codex SSE transport", () => {
	it.each([
		[
			{ code: "usage_limit_reached", plan_type: "Plus", message: "raw limit message" },
			"You have hit your ChatGPT usage limit (plus plan).",
		],
		[{ code: "invalid_request_error", message: "Bad request payload" }, "Bad request payload"],
		[
			{ code: "usage_limit_reached", plan_type: 123, message: 42, resets_at: "not-a-number" },
			"You have hit your ChatGPT usage limit.",
		],
	])("formats HTTP 400 without exposing raw codes or malformed fields: %j", async (error, errorMessage) => {
		const result = await streamOpenAICodexResponses(model, context, {
			...sse,
			fetch: async () => Response.json({ error }, { status: 400 }),
		}).result();
		expect(result).toMatchObject({ stopReason: "error", errorMessage });
	});

	it("aborts SSE fetch after the configured HTTP timeout when response headers do not arrive", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn<FetchFunction>(async (_input, init) => {
			const signal = requestSignal(init);
			return new Promise<Response>((_, reject) => {
				signal.addEventListener("abort", () => reject(new DOMException("SSE fetch aborted", "AbortError")), {
					once: true,
				});
			});
		});
		const result = streamOpenAICodexResponses(model, context, { ...sse, fetch, timeoutMs: 10 }).result();
		await vi.advanceTimersByTimeAsync(10);

		expect(await result).toMatchObject({
			stopReason: "error",
			errorMessage: "Codex SSE response headers timed out after 10ms",
		});
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each([200, 500])("classifies late HTTP %i headers as a timeout before reading the body", async (status) => {
		vi.useFakeTimers();
		const cancel = vi.fn<() => void>();
		const result = streamOpenAICodexResponses(model, context, {
			...sse,
			timeoutMs: 10,
			maxRetries: 0,
			fetch: async (_, init) => {
				const signal = requestSignal(init);
				const response = new Response(
					new ReadableStream(
						{ cancel, pull: (controller) => controller.error(signal.reason) },
						{ highWaterMark: 0 },
					),
					{ status },
				);
				// The adapter resolves as the deadline fires, before its consumer can clear the timer.
				await new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => resolve(), { once: true });
				});
				return response;
			},
		}).result();
		await vi.advanceTimersByTimeAsync(10);

		expect(await result).toMatchObject({
			stopReason: "error",
			errorMessage: "Codex SSE response headers timed out after 10ms",
		});
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("keeps caller cancellation connected while reading an HTTP error body", async () => {
		const controller = new AbortController();
		const reading = Promise.withResolvers<AbortSignal>();
		const body = Promise.withResolvers<string>();
		const result = streamOpenAICodexResponses(model, context, {
			...sse,
			timeoutMs: 60_000,
			signal: controller.signal,
			fetch: async (_, init) => {
				const response = new Response(null, { status: 400 });
				response.text = () => {
					const signal = requestSignal(init);
					signal.addEventListener("abort", () => body.reject(signal.reason), { once: true });
					reading.resolve(signal);
					return body.promise;
				};
				return response;
			},
		}).result();
		const signal = await reading.promise;
		controller.abort();
		body.resolve("late error");

		expect(signal.aborted).toBe(true);
		expect((await result).stopReason).toBe("aborted");
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("does not apply the header deadline to a slow retryable error body", async () => {
		vi.useFakeTimers();
		const reading = Promise.withResolvers<undefined>();
		const body = Promise.withResolvers<undefined>();
		const fetch = vi
			.fn<FetchFunction>(async () => completedSSE())
			.mockImplementationOnce(async (_, init) => {
				const response = new Response(null, { status: 500, headers: { "retry-after": "0" } });
				response.text = async () => {
					reading.resolve(undefined);
					await body.promise;
					requestSignal(init).throwIfAborted();
					return "please retry";
				};
				return response;
			});
		const result = streamOpenAICodexResponses(model, context, {
			...sse,
			timeoutMs: 10,
			maxRetries: 1,
			signal: new AbortController().signal,
			fetch,
		}).result();
		await reading.promise;
		await vi.advanceTimersByTimeAsync(30);
		body.resolve(undefined);
		await vi.runAllTimersAsync();

		expect((await result).stopReason).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("cancels an unread body when onResponse rejects", async () => {
		const cancel = vi.fn<() => void>();
		const result = await streamOpenAICodexResponses(model, context, {
			...sse,
			fetch: async () => new Response(new ReadableStream({ cancel })),
			onResponse: async () => {
				throw new Error("hook rejected");
			},
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("hook rejected");
		expect(cancel).toHaveBeenCalledOnce();
	});

	// Regression for #11708: the abort listener must be detached after each backoff, not just on abort.
	it.each([
		{ name: "retry-after-ms", header: ["retry-after-ms", "1500"], delays: [1500] },
		{ name: "retry-after seconds", header: ["retry-after", "60"], delays: [60_000] },
		{
			name: "retry-after HTTP date",
			header: ["retry-after", "Wed, 13 May 2026 00:00:45 GMT"],
			delays: [45_000],
		},
		{ name: "exponential backoff without retry headers", header: undefined, delays: [1000, 2000, 4000] },
	] as const)("uses $name for SSE retries", async ({ header, delays }) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-05-13T00:00:00Z"));
		const controller = new AbortController();
		const headers = new Headers();
		if (header) {
			headers.set(header[0], header[1]);
		}
		const fetch = vi.fn<FetchFunction>(async () => completedSSE());
		for (let index = 0; index < delays.length; index++) {
			fetch.mockImplementationOnce(async () =>
				Response.json(
					{ error: { code: "rate_limit_exceeded", message: "rate limited" } },
					{ status: 429, headers },
				),
			);
		}
		const result = streamOpenAICodexResponses(model, context, {
			...sse,
			fetch,
			maxRetries: delays.length,
			signal: controller.signal,
		}).result();
		await vi.advanceTimersByTimeAsync(0);
		for (const [attempt, delay] of delays.entries()) {
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(fetch).toHaveBeenCalledTimes(attempt + 1);
			await vi.advanceTimersByTimeAsync(1);
		}

		expect(await result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Hello" }] });
		expect(fetch).toHaveBeenCalledTimes(delays.length + 1);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it.each([429, 503])("fails immediately when a %i retry delay exceeds the limit", async (status) => {
		const fetch = vi.fn<FetchFunction>(async () =>
			Response.json(
				{ error: { code: "temporarily_unavailable", message: "retry later" } },
				{ status, headers: { "retry-after": "2" } },
			),
		);
		const result = await streamOpenAICodexResponses(model, context, {
			...sse,
			fetch,
			maxRetries: 3,
			maxRetryDelayMs: 1000,
		}).result();

		expect(result).toMatchObject({ stopReason: "error", errorMessage: "Server requested 2s retry delay (max: 1s)" });
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("stops waiting for queued zstd work on abort without dispatching the request", async () => {
		const queued = Promise.withResolvers<() => void>();
		const controller = new AbortController();
		const fetch = vi.fn<FetchFunction>();
		vi.spyOn(process.getBuiltinModule("node:zlib"), "zstdCompress").mockImplementation(
			(_body, _options, callback) => {
				queued.resolve(() => callback(null, Buffer.from("late result")));
			},
		);
		const result = streamOpenAICodexResponses(buildCodexModel(), context, {
			...sse,
			signal: controller.signal,
			fetch,
		}).result();
		const finish = await queued.promise;
		controller.abort();
		try {
			expect(await result).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			finish();
		}
	});
});
