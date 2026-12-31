import { describe, expect, it, vi } from "vitest";
import { streamSimple as codex } from "../src/api/openai-codex-responses.ts";
import type { AssistantMessage, AudioContent, SimpleStreamOptions, TranscriptContext } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	codexApiKey as apiKey,
	codexModel,
	parseRequestInput,
	reply,
	sseResponse,
	streamForRoute,
	user,
} from "./openai-responses-fixtures.ts";

describe("PIF-368: Codex HTTP retries", () => {
	it.each([
		[403, "forbidden", undefined],
		[413, "payload_too_large", undefined],
		[429, "usage_limit_reached", undefined],
		[429, "usage_not_included", undefined],
		// PIF-473: explicit no-retry advice must also reach the shared turn policy.
		[503, "server_is_overloaded", { "x-should-retry": "false" }],
	] as const)("stops at the first %i %s", async (status, code, retryAdvice) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json(
				{ error: { code, message: "Rejected" } },
				{
					status,
					headers: { "retry-after": "0", ...retryAdvice },
				},
			),
		);
		const result = await codex(codexModel, normalizeContext({ messages: [user] }), {
			apiKey,
			transport: "sse",
			fetch,
			maxRetries: 1,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(isRetryableAssistantError(result)).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each([0, 1])("recovers from transient throttling with %i provider retries", async (maxRetries) => {
		const fetch = vi
			.fn<typeof globalThis.fetch>(async () => reply())
			.mockResolvedValueOnce(
				Response.json(
					{
						error: { code: "rate_limit_exceeded", message: "Please slow down" },
					},
					{ status: 429, headers: { "retry-after": "0" } },
				),
			);
		const turn = vi.fn<() => Promise<AssistantMessage>>(() =>
			codex(codexModel, normalizeContext({ messages: [user] }), {
				apiKey,
				transport: "sse",
				fetch,
				maxRetries,
			}).result(),
		);
		const result = await retryAssistantCall(turn, { enabled: true, maxRetries: 1, baseDelayMs: 0 }, undefined);
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(turn).toHaveBeenCalledTimes(maxRetries === 0 ? 2 : 1);
	});
});

function failedResponseEvent(error: object) {
	return {
		type: "response.failed",
		response: {
			id: "resp_failed",
			status: "failed",
			error,
			output: [],
			usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
		},
	};
}

async function replaySseFailure(
	route: Parameters<typeof streamForRoute>[0],
	transcript: TranscriptContext,
	event: object,
	serviceTier?: SimpleStreamOptions["serviceTier"],
) {
	const requests: Record<string, unknown>[][] = [];
	const attempts: AssistantMessage[] = [];
	const result = await retryAssistantCall(
		async () => {
			const attempt = await streamForRoute(route, transcript, {
				apiKey: route === "codex" ? apiKey : "sk-test",
				transport: "sse",
				maxRetries: 0,
				serviceTier,
				fetch: async (_, init) => {
					requests.push(parseRequestInput(init?.body));
					return requests.length === 1 ? sseResponse([event]) : reply();
				},
			}).result();
			attempts.push(attempt);
			return attempt;
		},
		{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
		undefined,
	);
	return { result, attempts, requests };
}

it.each([
	{
		name: "temporary audio processing code",
		code: "audio_processing_unavailable",
		message: "Unable to process audio.",
		retryable: true,
	},
	{
		name: "temporary audio processing code in a failed response",
		code: "audio_processing_unavailable",
		message: "Unable to process audio.",
		failedResponse: true,
		retryable: true,
	},
	{
		name: "temporary audio failure without a code",
		code: undefined,
		message: "Audio processing is temporarily unavailable. Please try again.",
		retryable: true,
	},
	{
		name: "oversized audio file",
		code: "audio_too_large",
		message: "The audio input is too large.",
		retryable: false,
	},
	{ name: "generic retry wording", code: "invalid_request_error", message: "Please try again.", retryable: false },
	{ name: "flat server error", code: "server_error", message: "boom", flat: true, retryable: true },
	{
		name: "nested overloaded server",
		code: "server_is_overloaded",
		errorType: "service_unavailable_error",
		message: "We could not process this request.",
		retryable: true,
	},
	{
		name: "service unavailable without a code",
		errorType: "service_unavailable_error",
		message: "We could not process this request.",
		retryable: true,
	},
	{
		name: "failed response with service-unavailable type only",
		errorType: "service_unavailable_error",
		message: "We could not process this request.",
		failedResponse: true,
		retryable: true,
	},
	{
		name: "rate limit without retry wording",
		code: "rate_limit_exceeded",
		message: "We could not process this request.",
		retryable: true,
	},
	{
		name: "quota exhaustion with throttle wording",
		code: "insufficient_quota",
		errorType: "insufficient_quota",
		message: "Rate limit exceeded",
		retryable: false,
	},
	{
		name: "failed response with quota-exhaustion type only",
		errorType: "insufficient_quota",
		message: "Rate limit exceeded.",
		failedResponse: true,
		retryable: false,
	},
	{
		name: "plan limit with throttle wording",
		code: "usage_limit_reached",
		message: "Rate limit exceeded",
		retryable: false,
	},
	{ name: "Codex content rejection", code: "prohibited_content", message: "Request blocked.", retryable: false },
	{
		name: "combined audio limit with retry veto",
		code: "audio_too_large",
		message: "The combined audio input is too large.",
		noRetry: true,
		retryable: false,
	},
	{
		name: "service tier rejection with retry veto",
		code: "service_tier_not_allowed",
		message:
			"Fast mode isn't available for the selected model in your workspace. Choose Standard speed or another model.",
		serviceTier: "priority",
		noRetry: true,
		retryable: false,
	},
])("PIF-472/PIF-473: Codex SSE $name has retryable=$retryable", async (scenario) => {
	const { code, errorType, message, failedResponse = false, serviceTier, retryable } = scenario;
	const clips = ["YQ==", "Yg=="].map((data): AudioContent => ({ type: "audio", mimeType: "audio/m4a", data }));
	const transcript = normalizeContext({ messages: [{ ...user, content: clips }] });
	const error = {
		code,
		type: errorType,
		message,
		...(scenario.noRetry === true ? { headers: { "x-should-retry": "false" } } : {}),
	};
	let event: object = { type: "error", error };
	if (scenario.flat === true) {
		event = { type: "error", code, message };
	} else if (failedResponse) {
		event = failedResponseEvent(error);
	}
	const { result, attempts, requests } = await replaySseFailure("codex", transcript, event, serviceTier);
	const failedMessage = code === undefined ? message : `${code}: ${message}`;
	expect(attempts[0]).toMatchObject({
		stopReason: "error",
		errorMessage: failedResponse ? failedMessage : `Codex error: ${message}`,
		content: [],
		...(failedResponse ? { responseId: "resp_failed", usage: { input: 7, output: 1, totalTokens: 8 } } : {}),
	});
	expect(result.stopReason, result.errorMessage).toBe(retryable ? "stop" : "error");
	expect(isRetryableAssistantError(attempts[0])).toBe(retryable);
	expect(attempts[0].rawStopReason).toBe(failedResponse ? "failed" : (code ?? errorType));
	expect(attempts).toHaveLength(retryable ? 2 : 1);
	const input = [
		{
			role: "user",
			content: clips.map(({ data }) => ({ type: "input_audio", audio_url: `data:audio/mp4;base64,${data}` })),
		},
	];
	expect(requests).toEqual(retryable ? [input, input] : [input]);
});

describe.each(["openai", "azure"] as const)("PIF-473: %s SSE error policy", (route) => {
	it.each([
		["service_unavailable_error", "We could not process this request.", true],
		["insufficient_quota", "Rate limit exceeded.", false],
	] as const)("uses %s from response.failed without changing terminal status", async (type, message, retryable) => {
		const { result, attempts, requests } = await replaySseFailure(
			route,
			normalizeContext({ messages: [user] }),
			failedResponseEvent({ type, message }),
		);
		expect(attempts[0]).toMatchObject({
			stopReason: "error",
			rawStopReason: "failed",
			responseId: "resp_failed",
			errorMessage: `unknown: ${message}`,
			usage: { input: 7, output: 1, totalTokens: 8 },
		});
		expect(result.stopReason, result.errorMessage).toBe(retryable ? "stop" : "error");
		expect(requests).toHaveLength(retryable ? 2 : 1);
	});

	it.each(["invalid_request_error", "prohibited_content"])(
		"does not retry nested %s despite temporary wording",
		async (code) => {
			const message = "The service is temporarily unavailable.";
			const { result, requests } = await replaySseFailure(route, normalizeContext({ messages: [user] }), {
				type: "error",
				error: { code, message },
			});
			expect(result.stopReason, result.errorMessage).toBe("error");
			expect(result.rawStopReason).toBe(code);
			expect(result.errorMessage).toContain(message);
			expect(requests).toHaveLength(1);
		},
	);
});
