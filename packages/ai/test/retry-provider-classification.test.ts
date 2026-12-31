import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessage } from "../src/types.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";

function assistantError(errorMessage: string, extra?: Partial<AssistantMessage>): AssistantMessage {
	return {
		...fauxAssistantMessage("", { stopReason: "error", errorMessage }),
		...extra,
	};
}

describe("fork provider retry classification", () => {
	it.each([
		// Cloudflare AI Gateway Worker 1102 resource limit error
		{
			label: "Cloudflare AI Gateway Worker 1102",
			errorMessage: "503 <!DOCTYPE html><title>Worker exceeded resource limits</title><p>Error 1102</p>",
			retryable: true,
		},
		// Z.AI Coding Plan subscription / quota limits (non-retryable)
		{
			label: "Z.AI code 1309 expired package",
			errorMessage: '429 {"error":{"code":"1309","message":"Your GLM Coding Plan package has expired"}}',
			retryable: false,
		},
		{
			label: "Z.AI code 1310 weekly/monthly limit",
			errorMessage:
				'429 {"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-30"}}',
			retryable: false,
		},
		{
			label: "Z.AI code 1311 plan entitlement",
			errorMessage:
				'429 {"error":{"code":"1311","message":"Your current subscription plan does not yet include access to glm-5.3-highspeed"}}',
			retryable: false,
		},
		{
			label: "Z.AI code 1313 fair usage",
			errorMessage: '429 {"error":{"code":"1313","message":"Fair Usage Policy"}}',
			retryable: false,
		},
		{
			label: "Z.AI code 1316 5-hour balance limit",
			errorMessage:
				'429 {"error":{"code":"1316","message":"Usage limit reached for the past 5 hours. Insufficient balance for extra usage."}}',
			retryable: false,
		},
		{
			label: "Z.AI code 1321 7-day spend limit",
			errorMessage:
				'429 {"error":{"code":"1321","message":"Usage limit reached for the past 7 days. Extra usage is not available due to monthly spend limit."}}',
			retryable: false,
		},
		{
			label: "Z.AI Responses permission_denied plan entitlement",
			errorMessage:
				'zai API error (429): {"error":{"code":"permission_denied","message":"Your current subscription plan does not yet include access to GLM-5.3-Highspeed","type":"permission_denied"}}',
			retryable: false,
		},
		// Z.AI transient rate-limit and overload errors (retryable)
		{
			label: "Z.AI code 1302 rate limit",
			errorMessage: '429 {"error":{"code":"1302","message":"Rate limit reached for requests"}}',
			retryable: true,
		},
		{
			label: "Z.AI code 1305 overloaded",
			errorMessage:
				'429 {"error":{"code":"1305","message":"The service may be temporarily overloaded, please try again later"}}',
			retryable: true,
		},
		{
			label: "Z.AI Responses overloaded",
			errorMessage:
				'zai API error (429): {"error":{"code":"overloaded","message":"The service may be temporarily overloaded, please try again later","type":"overloaded"}}',
			retryable: true,
		},
		// Non-retryable Gemini finish reasons and identifier substrings
		{ label: "Gemini SAFETY", errorMessage: "Provider stopped with: SAFETY", retryable: false },
		{ label: "Gemini BLOCKLIST", errorMessage: "Provider stopped with: BLOCKLIST", retryable: false },
		{ label: "Gemini RECITATION", errorMessage: "Provider stopped with: RECITATION", retryable: false },
		{
			label: "Gemini TOO_MANY_TOOL_CALLS",
			errorMessage: "Provider stopped with: TOO_MANY_TOOL_CALLS",
			retryable: false,
		},
		{ label: "Gemini OTHER", errorMessage: "Provider stopped with: OTHER", retryable: false },
		{
			label: "identifier substring containing MALFORMED_FUNCTION_CALL",
			errorMessage: "Unknown identifier MALFORMED_FUNCTION_CALL_HANDLER",
			retryable: false,
		},
	])("classifies $label as retryable=$retryable", ({ errorMessage, retryable }) => {
		expect(isRetryableAssistantError(assistantError(errorMessage))).toBe(retryable);
	});

	it.each(["MALFORMED_FUNCTION_CALL", "MALFORMED_RESPONSE", "PROHIBITED_CONTENT", "UNEXPECTED_TOOL_CALL"])(
		"retries transient Gemini generation finish reason %s",
		(rawStopReason) => {
			expect(
				isRetryableAssistantError(assistantError(`Provider stopped with: ${rawStopReason}`, { rawStopReason })),
			).toBe(true);
			expect(
				isRetryableAssistantError(
					assistantError(`Provider stopped with: ${rawStopReason} (billing argument truncated)`, {
						rawStopReason,
					}),
				),
			).toBe(true);
			expect(isRetryableAssistantError(assistantError(`Provider finish_reason: ${rawStopReason}`))).toBe(true);
		},
	);

	it.each<{ rawStopReason: string; errorMessage: string }>([
		{ rawStopReason: "deadline_exceeded", errorMessage: "Operation did not finish in time." },
		{ rawStopReason: "gateway_timeout", errorMessage: "Upstream did not finish in time." },
		{ rawStopReason: "service_unavailable", errorMessage: "The service is currently down." },
		{ rawStopReason: "rate_limit_exceeded", errorMessage: "Per-minute request limit reached." },
		{ rawStopReason: "too_many_requests", errorMessage: "Slow down and retry." },
		{ rawStopReason: "api_error", errorMessage: "An unexpected error occurred on the server." },
		{ rawStopReason: "malformed_tool_call", errorMessage: "Tool call could not be parsed." },
	])("retries transient Google Interactions SSE error code $rawStopReason", ({ rawStopReason, errorMessage }) => {
		const base = { api: "google-interactions", provider: "google" };
		// Ensure the message text alone does not trigger retry, so each row directly protects the code set.
		expect(isRetryableAssistantError(assistantError(errorMessage, base))).toBe(false);
		expect(isRetryableAssistantError(assistantError(errorMessage, { ...base, rawStopReason }))).toBe(true);
	});

	it.each<{ rawStopReason: string; errorMessage: string }>([
		{ rawStopReason: "quota_exceeded", errorMessage: "You have exceeded your daily quota." },
		{ rawStopReason: "payment_required", errorMessage: "Your prepayment credits are depleted." },
		{ rawStopReason: "invalid_request", errorMessage: "The request payload is malformed." },
		{ rawStopReason: "rate_limit_exceeded", errorMessage: "Monthly quota exceeded" },
		{ rawStopReason: "too_many_requests", errorMessage: "Your prepayment credits are depleted." },
	])(
		"keeps non-retryable Google Interactions error code $rawStopReason or limit text non-retryable",
		({ rawStopReason, errorMessage }) => {
			expect(
				isRetryableAssistantError(
					assistantError(errorMessage, { api: "google-interactions", provider: "google", rawStopReason }),
				),
			).toBe(false);
		},
	);
});
