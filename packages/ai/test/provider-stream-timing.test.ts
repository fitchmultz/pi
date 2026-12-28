import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as google } from "../src/api/google-interactions.ts";
import { stream as codex } from "../src/api/openai-codex-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { projectGatewayMessages } from "../src/utils/transform-messages.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 1 }] });
const neon = { ...getBuiltinModel("google", "gemini-4-neon"), api: "google-interactions" as const };
const astra = getBuiltinModel("openai-codex", "gpt-6.3-astra");
const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "test" } };
const codexOptions = { apiKey: `test.${btoa(JSON.stringify(claims))}.test`, transport: "sse" } as const;

function sse(...events: object[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function unavailable(): Response {
	return Response.json(
		{ error: { code: 503, message: "temporary failure" } },
		{
			status: 503,
			headers: { "retry-after-ms": "100" },
		},
	);
}

describe("assistant stream timing at the provider boundary", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("keeps duration and header time even when Google sends no events", async () => {
		const clock = vi.spyOn(performance, "now").mockReturnValue(100);
		const result = await google(neon, context, {
			apiKey: "test",
			fetch: async () => {
				clock.mockReturnValue(125);
				return sse();
			},
			onResponse: () => {
				clock.mockReturnValue(900);
			},
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.durationMs).toBe(800);
		expect(result.streamTiming).toEqual({ firstResponseMs: 25, terminal: "eof" });
	});

	it("distinguishes Google lifecycle activity from output and an EOF stall", async () => {
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const result = await google(neon, context, {
			apiKey: "test",
			store: false,
			fetch: async () => {
				clock.mockReturnValue(12);
				return sse({ event_type: "interaction.created", interaction: { id: "private", status: "in_progress" } });
			},
			onResponse: () => {
				clock.mockReturnValue(56);
			},
			onProviderStreamEvent: () => {
				clock.mockReturnValue(60_000);
			},
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.durationMs).toBe(60_000);
		expect(result.streamTiming).toEqual({ firstResponseMs: 12, lastEventMs: 56, terminal: "eof" });
	});

	it.each(["google", "codex"])(
		"records actual %s backoff before success and keeps timings out of replay",
		async (api) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const clock = vi.spyOn(performance, "now").mockReturnValue(0);
			const fetch = vi
				.fn<typeof globalThis.fetch>(async () => {
					clock.mockReturnValue(210);
					return api === "google"
						? sse({ event_type: "interaction.completed", interaction: { id: "test", status: "completed" } })
						: sse({ type: "response.completed", response: { status: "completed", output: [] } });
				})
				.mockImplementationOnce(async () => {
					clock.mockReturnValue(10);
					return unavailable();
				});
			const firstResponse = Promise.withResolvers<undefined>();
			const options = { fetch, maxRetries: 1, onResponse: () => firstResponse.resolve(undefined) };
			const stream =
				api === "google"
					? google(neon, context, { apiKey: "test", ...options })
					: codex(astra, context, { ...codexOptions, ...options });
			await firstResponse.promise;
			await vi.advanceTimersByTimeAsync(99);
			expect(fetch).toHaveBeenCalledTimes(1);
			// The scheduler woke later than the provider's requested 100 ms.
			clock.mockReturnValue(175);
			await vi.advanceTimersByTimeAsync(1);
			const answer = await stream.result();
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(answer.stopReason).toBe("stop");
			expect(answer.streamTiming).toEqual({
				firstResponseMs: 10,
				retryCount: 1,
				retryDelayMs: 165,
				lastEventMs: 210,
				terminal: "completed",
			});
			expect(projectGatewayMessages([answer], neon)[0]).not.toHaveProperty("streamTiming");
			expect(answer.streamTiming?.retryCount).toBe(1);
		},
	);

	it("measures an aborted wait without counting a retry", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const abort = new AbortController();
		const firstResponse = Promise.withResolvers<undefined>();
		const stream = codex(astra, context, {
			...codexOptions,
			fetch: async () => unavailable(),
			onResponse: () => firstResponse.resolve(undefined),
			signal: abort.signal,
			maxRetries: 1,
		});
		await firstResponse.promise;
		await vi.advanceTimersByTimeAsync(50);
		clock.mockReturnValue(50);
		abort.abort();
		const answer = await stream.result();
		expect(answer.stopReason).toBe("aborted");
		expect(answer.streamTiming).toEqual({ firstResponseMs: 0, retryDelayMs: 50 });
	});

	it("separates output gaps from a failed Codex read after the last output", async () => {
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const frames = [
			{ type: "response.output_item.added", output_index: 0, item: { type: "message", content: [] } },
			...["", "a", "b", "c"].map((delta) => ({ type: "response.output_text.delta", output_index: 0, delta })),
		];
		const times = [10, 20, 30, 100, 130, 500];
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					const nextTime = times.shift();
					if (nextTime === undefined) {
						throw new Error("Unexpected pull beyond recorded timestamps");
					}
					clock.mockReturnValue(nextTime);
					const frame = frames.shift();
					if (frame) {
						controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
					} else {
						controller.error(new Error("private transport details"));
					}
				},
			},
			{ highWaterMark: 0 },
		);
		const answer = await codex(astra, context, { ...codexOptions, fetch: async () => new Response(body) }).result();
		expect(answer.stopReason).toBe("error");
		expect(answer.durationMs).toBe(500);
		expect(answer.streamTiming).toEqual({
			firstResponseMs: 0,
			firstOutputMs: 30,
			lastOutputMs: 130,
			maxOutputGapMs: 70,
			lastEventMs: 130,
			terminal: "interrupted",
		});
	});

	it("distinguishes an explicit provider error from a missing terminal frame", async () => {
		const answer = await codex(astra, context, {
			...codexOptions,
			fetch: async () => sse({ type: "error", message: "private provider details" }),
		}).result();
		expect(answer.stopReason).toBe("error");
		const anyNumber: unknown = expect.any(Number);
		expect(answer.streamTiming).toEqual({
			firstResponseMs: anyNumber,
			lastEventMs: anyNumber,
			terminal: "error",
		});
	});
});
