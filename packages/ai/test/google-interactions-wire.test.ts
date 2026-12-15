import { describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/api/google-interactions.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { GOOGLE_AI_ULTRA_MODELS } from "../src/providers/google-ai-ultra.models.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = { ...getBuiltinModel("google", "gemini-4-neon"), api: "google-interactions" as const };
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const apiKey = "offline";
const headers = { authorization: "Bearer offline" };
const completed = {
	event_type: "interaction.completed",
	interaction: { status: "completed", id: "int_1", usage: { total_input_tokens: 7, total_output_tokens: 2 } },
};

function success(tier?: string) {
	return new Response(`data: ${JSON.stringify(completed)}\n\n`, {
		headers: { "content-type": "text/event-stream", ...(tier && { "x-gemini-service-tier": tier }) },
	});
}

describe("PIF-369: structured Gemini quota failures", () => {
	it.each([
		["PerMinute", 1000, "RESOURCE_EXHAUSTED", true],
		["PerSecond", 20, "RESOURCE_EXHAUSTED", true],
		["PerMinute", 0, "RESOURCE_EXHAUSTED", false],
		["PerDay", 1000, "RESOURCE_EXHAUSTED", false],
		["PerMonth", 1000, "RESOURCE_EXHAUSTED", false],
		["PerMinute", 1000, "BILLING_DISABLED", false],
	] as const)("%s limit %i (%s)", async (window, limit, reason, retryable) => {
		const quotaId = `GenerateContentPaidTierInputTokensPerModel${window}`;
		const message = `Quota exceeded for metric: input_token_count, limit: ${limit}, model: gemini-4-neon. Please check your plan and billing details. Please retry in 1s.`;
		const error = {
			code: 429,
			message,
			status: "RESOURCE_EXHAUSTED",
			details: [
				{
					"@type": "type.googleapis.com/google.rpc.QuotaFailure",
					violations: [{ quotaId, quotaValue: String(limit) }],
				},
				{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason },
				{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" },
			],
		};
		for (const target of [model, GOOGLE_AI_ULTRA_MODELS["gemini-4-neon"]]) {
			const reject = () => Response.json({ error }, { status: 429, headers: { "retry-after": "0" } });
			const failure = await streamSimple(target, context, { apiKey, headers, fetch: async () => reject() }).result();
			expect(failure.stopReason).toBe("error");
			expect.soft(isRetryableAssistantError(failure), failure.errorMessage).toBe(retryable);
			const fetch = vi.fn(async () => success()).mockResolvedValueOnce(reject());
			const result = await streamSimple(target, context, { apiKey, headers, fetch, maxRetries: 1 }).result();
			expect.soft(fetch).toHaveBeenCalledTimes(retryable ? 2 : 1);
			expect.soft(result.stopReason, result.errorMessage).toBe(retryable ? "stop" : "error");
		}
	});

	it.each([
		["limit: 1000", true],
		["limit: 0", false],
		["limit: 1000. Billing account spending cap reached", false],
	])("uses an unambiguous message limit when Google omits quotaValue: %s", async (description, retryable) => {
		const error = {
			code: 429,
			message: `Quota exceeded for metric: requests, ${description}. Please retry in 1s.`,
			details: [
				{
					"@type": "type.googleapis.com/google.rpc.QuotaFailure",
					violations: [{ quotaId: "GenerateRequestsPerMinutePerUserPerModel" }],
				},
			],
		};
		const failure = await streamSimple(model, context, {
			apiKey,
			fetch: async () => Response.json({ error }, { status: 429 }),
		}).result();
		expect(failure.stopReason).toBe("error");
		expect(isRetryableAssistantError(failure)).toBe(retryable);
	});
});

it.each([
	["flex", "flex", 0.5],
	["priority", "priority", 1.8],
	[undefined, "standard", 1],
	["ultrafast", "standard", 1],
] as const)("PIF-372: sends %s and prices the confirmed Gemini tier", async (serviceTier, expected, multiplier) => {
	const sent: string[] = [];
	const result = await streamSimple(model, context, {
		apiKey,
		serviceTier,
		fetch: async (input, init) => {
			const body = (await new Request(input, init).json()) as { service_tier: string };
			sent.push(body.service_tier);
			return success(expected);
		},
	}).result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(sent).toEqual([expected]);
	expect(result.usage.cost.total * 1e6).toBeCloseTo((model.cost.input * 7 + model.cost.output * 2) * multiplier);
});

describe("PIF-374: AI Ultra SSE at EOF", () => {
	const frame = new TextEncoder().encode(`data: ${JSON.stringify(completed)}`);
	const send = (bytes: Uint8Array<ArrayBuffer>) =>
		streamSimple(GOOGLE_AI_ULTRA_MODELS["gemini-4-neon"], context, {
			headers,
			fetch: async () => new Response(bytes, { headers: { "content-type": "text/event-stream" } }),
		}).result();

	it("reports a retryable premature end at every byte cut before the last brace", async () => {
		for (let cut = 0; cut < frame.length; cut++) {
			const result = await send(frame.slice(0, cut));
			expect(result.errorMessage, `cut at byte ${cut}`).toContain("ended before a terminal response event");
			expect(isRetryableAssistantError(result)).toBe(true);
		}
	});

	it("accepts complete unterminated JSON but rejects malformed terminated frames", async () => {
		expect((await send(frame)).stopReason).toBe("stop");
		const malformed = await send(new TextEncoder().encode("data: {bad\n\n"));
		expect(malformed.stopReason).toBe("error");
		expect(isRetryableAssistantError(malformed)).toBe(false);
	});
});
