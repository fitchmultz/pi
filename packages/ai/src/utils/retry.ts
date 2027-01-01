import type { RESPONSES_FAILURE_DIAGNOSTIC } from "../api/openai-responses-shared.ts";
import type { AssistantMessage } from "../types.ts";
import { operationSignal } from "./abort.ts";
import { sleep } from "./sleep.ts";
import type { INVALID_SSE_JSON_DIAGNOSTIC } from "./sse.ts";

function buildProviderErrorPattern(patterns: readonly string[]): RegExp {
	return new RegExp(patterns.join("|"), "i");
}

const NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN = buildProviderErrorPattern([
	// OpenCode Go/free-tier limits returned as 429 JSON error types by OpenCode's
	// Zen API. These are subscription/account limits, not transient throttles.
	"GoUsageLimitError",
	"FreeUsageLimitError",

	// OpenCode Go subscription-limit text asks users to enable available-balance
	// usage after rolling/weekly/monthly limits are reached.
	"Monthly usage limit reached",
	"available balance",

	// Generic quota/budget/billing exhaustion. `insufficient_quota` is OpenAI's
	// quota/billing error code; the other strings cover common gateway wording.
	"insufficient_quota",
	"insufficient balance",
	"insufficient ai gateway credits",
	"prepayment credits are depleted",
	"out of budget",
	"quota[ _]exceeded",
	"billing",
	"\\b(?:payment_required|credit_balance_exhausted|organization_usage_limit_exceeded)\\b",
	"\\b(?:spend_limit_reached|(?:organization|project|api_key)_spend_limit_exceeded)\\b",

	// Sign in with ChatGPT: the subscription's shared usage limit, which resets
	// after hours rather than seconds.
	"subscription_sharing_usage_limit_exceeded",
	"usage_limit_reached",
	"usage_not_included",
	"hit your ChatGPT usage limit",
	// Sign in with ChatGPT on a ChatGPT Business plan: a usage limit set by the
	// workspace admin. Only the admin can raise it.
	"subscription_sharing_workplace_individual_usage_limit_exceeded",

	// Zhipu/Z.ai error codes 1308–1321 (sent as HTTP 429): Coding Plan usage limits,
	// expired packages, plan entitlement blocks, and fair-usage limits reset after hours/days
	// or require a plan change (#11537).
	'"code"\\s*:\\s*"?(?:1308|1309|1310|1311|1313|1314|1315|1316|1317|1318|1319|1320|1321)(?![0-9])',
	// Z.ai OpenAI Responses API equivalents for the same non-retryable HTTP 429 plan/quota limits.
	"subscription plan does not yet include access",
	"weekly/monthly limit exhausted",
	"coding plan package has expired",
	"fair usage policy",
	"usage limit reached for the past",

	// Google AI Ultra plan: the monthly allowance shared by all plan models, and a model the plan does not
	// include (a 429 with a limit of zero). The first is Google's own allowance text; the others are hints
	// api/google-interactions-errors.ts adds to Google's text, which may read "429 ... rate limit exceeded".
	"reached (?:your monthly|today's) .*?(?:allowance|limit)",
	"Monthly Google AI Ultra allowance reached",
	"is not available on the Google AI Ultra plan",
]);

const RETRYABLE_GENERATION_RAW_STOP_REASONS = new Set([
	// Gemini ends an HTTP 200 stream with these finish reasons on transient
	// malformed generations or stochastic false-positive prohibited-content blocks;
	// retrying the turn recovers them cleanly (bounded by maxRetries). Checked
	// before provider-limit text matching because tool/argument excerpts in the
	// stop details can mention words like "billing".
	"malformed_function_call",
	"malformed_tool_call",
	"malformed_response",
	"prohibited_content",
	"unexpected_tool_call",
]);

const AUDIO_PROCESSING_UNAVAILABLE = "audio_processing_unavailable";

const RETRYABLE_PROVIDER_RAW_STOP_REASONS = new Set([
	// Google Interactions API delivers server-side failures over HTTP 200 SSE
	// `event_type: "error"` frames using snake_case error codes without an HTTP
	// status in the error message (https://aistudio.google.com/docs/api-errors,
	// https://aistudio.google.com/docs/streaming). Keep non-retryable account
	// limits (`quota_exceeded`, `payment_required`) out of this set and check
	// `isProviderLimitError` first so quota/billing bodies still fail fast.
	"deadline_exceeded",
	"gateway_timeout",
	"service_unavailable",
	"rate_limit_exceeded",
	"too_many_requests",
	"api_error",
	// OpenAI Responses stream errors can likewise be delivered without an HTTP status.
	"server_error",
	"server_is_overloaded",
	"service_unavailable_error",
	"policy_capacity_unavailable",
	"stream_read_error",
	"rate_limit_error",
	"slow_down",
	AUDIO_PROCESSING_UNAVAILABLE,
]);

const NON_RETRYABLE_RESPONSES_ERROR_CODES = new Set([
	"invalid_request",
	"invalid_request_error",
	"invalid_audio",
	"audio_too_large",
	"unsupported_model",
	"prohibited_content",
]);

const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([
	// Generic provider load, HTTP status, and server-side transient failures.
	"overloaded",
	"server_busy",
	"servers are currently busy",
	"currently experiencing high demand",
	"model is at capacity",
	// A request that waited too long in the provider's queue, e.g. sference's "waited 73.4s in
	// queue, reaching this model's admission ceiling of 60s; retry after the hinted delay".
	"admission ceiling",
	"rate.?limit",
	"too many requests",
	// formatBedrockError uses this prefix for ThrottlingException.
	"^throttling error:",
	// OpenAI 429 `slow_down` (Codex) and Alibaba Qwen throttle wording (#12240, #2952).
	"rate increased too quickly",
	// Status codes must not be part of a longer word or number, e.g. a request id or byte count (#11057).
	// 520, 524 and 525 are Cloudflare's: an unknown error, a timeout, and a failed TLS
	// handshake between Cloudflare and the provider's origin, usually while it restarts.
	"(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])",
	// Also matches "The service is temporarily unavailable" (#10965).
	"service.?(?:is.?)?(?:temporarily.?)?unavailable",
	// Gateway wording such as "The provider is temporarily unavailable. Retry shortly." (#12227).
	// "temporarily" is required: a plain "provider unavailable" is often a lasting routing error.
	"provider.?(?:is.?)?temporarily.?unavailable",
	"server.?error",
	"internal.?error",

	// Wrapper/provider text for transient upstream failures, including OpenRouter
	// "Provider returned error" responses (#2264) and gateway wording such as
	// "The upstream provider returned an error" (#10842).
	"provider.?returned.?(?:an.?)?error",
	// Anthropic's internal error, which it sends as HTTP 500 before streaming and as an event
	// without a status once the stream has started, e.g. {"type":"error","error":{"type":
	// "api_error","message":"Unable to complete this request right now. Please try again."}}.
	// Gateways that copy Anthropic's format use it for their own upstream failures as well.
	'"type"\\s*:\\s*"api_error"',
	"exceeded request buffer limit while retrying upstream",
	// Gateway failure relaying the upstream response stream, sent as an OpenAI
	// Responses `response.failed` event without an error code (#10920).
	"unable to forward upstream",
	// Other gateway upstream failures relayed as `response.failed` error codes (#10920).
	"upstream.?request.?failed",
	"upstream_stream_read_error",
	// Cloudflare AI Gateway HTML Error 1102 when the gateway worker hits a transient resource cap.
	"worker exceeded resource limits",
	"stream was interrupted",
	"http/?2 stream failed",
	// e.g. "upstream_error: upstream SSE stream failed" (#12605).
	"upstream.?sse.?stream.?failed",

	// Network, proxy, and fetch transport failures. This includes OpenAI Codex
	// raw-fetch failures such as "upstream connect", "connection refused", and
	// "reset before headers" (#733), plus OpenRouter connection drops (#3317).
	"network.?error",
	"connection.?error",
	"connection.?refused",
	"connection.?lost",
	// A gateway's mid-stream drop, e.g. "Connection closed." (#12064).
	"connection.?closed",
	"other side closed",
	"fetch failed",
	// node-fetch system errors, e.g. the Google ADC OAuth token refresh used by
	// google-vertex. The reason is often empty (#10996).
	"request to \\S+ failed, reason:",
	"getaddrinfo",
	// Bare Node socket error codes, e.g. "read ECONNRESET", "write EPIPE", or
	// "connect ETIMEDOUT 1.2.3.4:443" when a transport reports only the code (#12128).
	// The codes must not be part of a longer identifier.
	"(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])",
	"connection reset by peer",
	"ENOTFOUND",
	"EAI_AGAIN",
	"upstream.?connect",
	"reset before headers",
	"socket hang up",
	"socket connection was closed",
	"timed? out",
	"timeout",
	// Canonical gRPC / Google API DEADLINE_EXCEEDED error code and message
	// ("Deadline expired before operation could complete."), including when
	// relayed over SSE or through a gateway without rawStopReason.
	"deadline.?exceeded",
	"deadline expired",
	"\\bterminated\\b",

	// Claude 5.6 and later output that never matched a strict schema. The request is valid and a new
	// attempt can succeed; Anthropic's adapter also sends the session's preferred strict tools non-strict.
	"schema_enforcement_failed",

	// WebSocket transports can report close/error text instead of HTTP/fetch text.
	"websocket.?closed",
	"websocket.?error",
	// Codex 60-minute WebSocket lifetime limit, as code `websocket_connection_limit_reached` or as
	// text "Responses websocket connection limit reached". A retry opens a fresh connection (#12124).
	"websocket.?connection.?limit.?reached",

	// Premature stream endings from SDKs and transports. Anthropic can throw
	// "stream ended without ..." and "Anthropic stream ended before message_stop"
	// (#4433); Bedrock/Smithy can throw an HTTP/2 no-response error (#3594).
	"ended without",
	"stream ended before message_stop",
	"stream ended before a terminal response event",
	"http2 request did not get a response",
	// An OpenAI-compatible stream that ended with `finish_reason: "error"`, which OpenRouter
	// sends when its provider fails mid-stream; see `mapStopReason` in openai-completions.ts.
	"provider finish_reason: error",
	// Mistral's `finish_reason: "error"` for a transient server failure; see `mapChatStopReason`
	// in mistral-conversations.ts (#10487).
	"provider stopped with: error",
	// Google Interactions terminal `status: "failed"` without `interaction.errors` details,
	// which Gemini 4 can emit mid-stream on transient server failures; see `readInteraction`
	// in google-interactions.ts.
	"google interactions stream ended with status: failed(?![a-z0-9_])",
	// The Google line-break guard can trip on a chunk that carries a finish reason.
	"more than 512 consecutive line breaks",
	// Google sent a terminal event, but generation ran out of tokens in a loop or without a reply.
	'^Google (?:Interactions ended with status "incomplete"|stream ended with finish reason MAX_TOKENS) after repeating a degenerate whitespace/control loop\\.',
	'^Google Interactions ended with status "incomplete" after exhausting \\d+ output tokens \\(\\d+ reasoning\\) without usable output\\.',
	// OpenRouter: "Provider returned an empty response", and its wrapper for a provider that
	// gave up, e.g. "Upstream error from Relace: The model stopped before completing the response."
	"returned an empty response",
	"stopped before completing the response",
	// Codex CLI mid-stream disconnect, relayed by proxies that wrap the Codex CLI,
	// e.g. "stream disconnected before completion: stream closed before response.completed" (#11057).
	"stream disconnected before completion",
	// Magpie gateway relaying a dropped upstream Anthropic stream, e.g.
	// "Claude Code's stream from Anthropic was cut short after the reply had begun" (#11879).
	"cut short after the reply had begun",
	// Gateway mid-stream failures relayed as SSE `event: error` frames without a
	// status code, e.g. "The provider ended the response before it was complete." (#12227).
	"ended the response before it was complete",
	"connection to the provider was reset",
	"reported a failure while generating the response",
	// Node ERR_HTTP2_STREAM_CANCEL: the HTTP/2 session died before the request was
	// sent, e.g. after the Bedrock SDK's 5-minute session timeout (#10379).
	"pending stream has been canceled",

	// Provider-requested retry delay cap failures should flow through the outer
	// retry policy so callers can surface/abort the backoff (#1123).
	"retry delay",

	// Explicit retry guidance emitted mid-stream by OpenAI Responses and Bedrock
	// stream exceptions (#6019).
	"you can retry your request",
	"try your request again",
	"please retry your request",
	// recursive: "Unable to process request. Repeat the request later."
	"repeat the request later",

	// gRPC based providers (e.g. NVIDIA NIM)
	"ResourceExhausted",

	// Sign in with ChatGPT: usage or user data temporarily unavailable. Usage
	// failures can arrive mid-stream without an HTTP 503 in the message.
	"subscription_sharing_usage_unavailable",
	"subscription_sharing_user_unavailable",
	// A gateway may forward processing unavailability without the original error code.
	`\\b${AUDIO_PROCESSING_UNAVAILABLE}\\b`,
	"\\bprocessing is temporarily unavailable\\b",

	// Gemini generation failures relayed through formatted error text or
	// OpenAI-compatible gateways without `rawStopReason` (including MALFORMED_RESPONSE, #12622).
	"(?<![a-z0-9_])(?:malformed_function_call|malformed_tool_call|malformed_response|prohibited_content|unexpected_tool_call)(?![a-z0-9_])",
]);

/**
 * Retry policy: bounded attempts with exponential backoff (`baseDelayMs * 2^(attempt-1)`).
 * `maxAgentDelayMs` caps each computed delay and defaults to 60 seconds.
 * Matches `settings.retry` (`enabled`, `maxRetries`, `baseDelayMs`, `maxAgentDelayMs`) in coding-agent; kept
 * here so the classifier and the policy-driven retry loop live together and stay reusable
 * by the SDK and other callers.
 */
export interface RetryPolicy {
	enabled: boolean;
	/** Max retry attempts (0 = no retries). The initial call never counts as a retry. */
	maxRetries: number;
	/** Base delay in ms. Per-attempt delay is `baseDelayMs * 2^(attempt-1)` before jitter. */
	baseDelayMs: number;
	/** Optional cap for agent-level retry delays in ms. Defaults to 60 seconds. */
	maxAgentDelayMs?: number;
}

export const DEFAULT_AGENT_RETRY_BASE_DELAY_MS = 2000;
export const DEFAULT_MAX_AGENT_RETRY_DELAY_MS = 60_000;

export function retryDelayMs(
	policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs">,
	attempt: number,
	recoveryDurationMs = 0,
): number {
	const delay = policy.baseDelayMs === 0 ? 0 : policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
	const safeDelay = Number.isFinite(delay) ? delay : Number.MAX_SAFE_INTEGER;
	const capped = Math.min(safeDelay, policy.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS);
	return Math.max(0, capped - recoveryDurationMs);
}

/** Optional callbacks emitted by {@link retryAssistantCall} around each retry. */
export interface RetryCallbacks {
	/** Emitted before the backoff sleep of each retry attempt (1-indexed). */
	onRetryScheduled?: (
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		errorMessage: string,
	) => void | Promise<void>;
	/** Emitted after the backoff sleep, immediately before the retried call starts. */
	onRetryAttemptStart?: () => void | Promise<void>;
	/** Emitted once when the loop ends: success if a later call completed normally. */
	onRetryFinished?: (success: boolean, attempt: number, finalError?: string) => void | Promise<void>;
}

/**
 * Run a single assistant-producing call with bounded retry on transient errors.
 *
 * Behavior:
 * - A successful response is returned immediately. Aborts are terminal and never
 *   retried, but reported as unsuccessful if they happen after a retry was scheduled.
 *   Aborts during the backoff sleep are normalized to an aborted `AssistantMessage`
 *   too, so callers do not need to care when cancellation happened.
 * - A non-retryable error (per {@link isRetryableAssistantError}, including quota/
 *   billing exhaustion) is returned immediately so deterministic errors fail fast.
 * - Otherwise retries up to `maxRetries` times with exponential backoff, emitting
 *   `onRetryScheduled` before each sleep, `onRetryAttemptStart` after each sleep before
 *   the retried call starts, and `onRetryFinished` once at the end (whether the loop
 *   ends in success, exhausted retries, or an aborted backoff).
 *
 * When `policy` is undefined or disabled, the first response is returned unchanged
 * (equivalent to calling `produce()` directly).
 */
export async function retryAssistantCall(
	produce: () => Promise<AssistantMessage>,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	const maxAttempts = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	let lastRetry: { attempt: number; errorMessage: string } | undefined;
	for (;;) {
		const response = await produce();

		// Abort: terminal but not successful. Never retry an aborted message.
		if (response.stopReason === "aborted") {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt);
			return response;
		}

		// Success: non-error, non-abort responses return as-is.
		if (response.stopReason !== "error") {
			if (lastRetry) await callbacks?.onRetryFinished?.(true, lastRetry.attempt);
			return response;
		}

		// Non-retryable, or budget exhausted: return the final error message.
		if (attempt >= maxAttempts || !isRetryableAssistantError(response)) {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt, response.errorMessage);
			return response;
		}

		attempt++;
		lastRetry = { attempt, errorMessage: response.errorMessage || "Unknown error" };
		const delayMs = retryDelayMs(policy!, attempt, response.recoveryDurationMs);
		await callbacks?.onRetryScheduled?.(attempt, maxAttempts, delayMs, lastRetry.errorMessage);

		// Normalize aborts during retry backoff to the same AssistantMessage shape as
		// provider stream aborts, so callers do not need to care when cancellation happened.
		try {
			await sleep(delayMs, operationSignal(signal));
		} catch (error) {
			const aborted = signal?.aborted;
			await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
			if (aborted) {
				const { errorMessage: _errorMessage, ...rest } = response;
				return { ...rest, stopReason: "aborted" };
			}
			throw error;
		}
		await callbacks?.onRetryAttemptStart?.();
	}
}

/**
 * Classifies whether a failed assistant message looks like a transient provider
 * or transport error, so callers can decide if the last assistant turn should be
 * restarted.
 *
 * This does not implement retry policy. Callers should first handle context
 * overflow separately, then apply their own retry budget, backoff, and reporting
 * before restarting the assistant turn.
 */
export function isRetryableAssistantError(message: AssistantMessage): boolean {
	if (message.stopReason !== "error") return false;
	const responses = message.diagnostics?.findLast(
		(diagnostic) => diagnostic.type === ("openai_responses_failure" satisfies typeof RESPONSES_FAILURE_DIAGNOSTIC),
	);
	if (responses?.details?.retryDisabled === true) return false;
	const responseCode = responses?.details?.code;
	const errorMessage = message.errorMessage;
	const reason = (typeof responseCode === "string" ? responseCode : message.rawStopReason)?.trim().toLowerCase();
	if (responses === undefined && reason !== undefined && RETRYABLE_GENERATION_RAW_STOP_REASONS.has(reason)) {
		return true;
	}
	if (
		(reason !== undefined &&
			(isProviderLimitError(reason) ||
				(responses !== undefined && NON_RETRYABLE_RESPONSES_ERROR_CODES.has(reason)))) ||
		(errorMessage !== undefined && isProviderLimitError(errorMessage))
	) {
		return false;
	}
	if (reason !== undefined && RETRYABLE_PROVIDER_RAW_STOP_REASONS.has(reason)) {
		return true;
	}
	if (!errorMessage) return false;
	// Parse errors can echo payload text and offsets that resemble transient provider errors.
	return (
		!message.diagnostics?.some(
			(diagnostic) => diagnostic.type === ("invalid_sse_json" satisfies typeof INVALID_SSE_JSON_DIAGNOSTIC),
		) && RETRYABLE_PROVIDER_ERROR_PATTERN.test(errorMessage)
	);
}

/**
 * Whether provider error text reports an exhausted quota, budget, billing or plan limit. A retry
 * cannot succeed until the limit resets, usually hours later, or the account owner raises it.
 */
export function isProviderLimitError(errorText: string, status?: number): boolean {
	// Google SDKs put the entire RPC status in their message. Interactions prefixes it with
	// "429: ", while GenerateContent leaves the JSON bare. Both retry layers see this text.
	if (errorText.includes("google.rpc.QuotaFailure")) {
		const start = errorText.indexOf("{");
		try {
			const { error } = JSON.parse(errorText.slice(start)) as {
				error?: { code?: unknown; details?: unknown; message?: unknown };
			};
			if (
				(status === 429 || error?.code === 429 || /\b429\b/.test(errorText.slice(0, start))) &&
				typeof error?.message === "string"
			) {
				const quota = classifyGoogleQuota(error.message, error.details);
				if (quota) return quota.kind !== "throttle";
			}
		} catch {
			// Truncated or non-JSON gateway error. Fall back to the normal text policy.
		}
	}
	return NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(errorText);
}

/** Google includes billing advice even for paid-tier per-minute throttling. Only explicit,
 * positive short-window violations can override that advice; any lasting limit wins. */
export function classifyGoogleQuota(
	message: string,
	details: unknown,
): { kind: "throttle"; message: string } | { kind: "allowance" | "unavailable" | "billing" } | undefined {
	if (!Array.isArray(details)) return undefined;
	type Detail = { "@type"?: unknown; reason?: unknown; violations?: unknown };
	type Violation = { quotaId?: unknown; quotaValue?: unknown };
	const violations: Violation[] = [];
	for (const detail of details as Detail[]) {
		const type = detail?.["@type"];
		if (typeof type !== "string") continue;
		if (
			type.endsWith("google.rpc.ErrorInfo") &&
			typeof detail.reason === "string" &&
			/billing|payment/i.test(detail.reason)
		) {
			return { kind: "billing" };
		}
		if (type.endsWith("google.rpc.QuotaFailure") && Array.isArray(detail.violations)) {
			for (const violation of detail.violations as Violation[]) violations.push(violation);
		}
	}
	if (violations.length === 0) return undefined;
	const limits = [...message.matchAll(/\blimit:\s*(\d+)\b/gi)];
	if (limits.some((match) => Number(match[1]) === 0)) return { kind: "unavailable" };
	const singleLimit = violations.length === 1 && limits.length === 1 ? limits[0][1] : undefined;
	let allShort = true;
	for (const violation of violations) {
		const id = violation?.quotaId;
		// quotaValue is an int64 carried as a string. Never apply one violation's limit to another.
		const raw = violation?.quotaValue ?? singleLimit;
		const limit = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
		if (limit === 0) return { kind: "unavailable" };
		if (typeof id === "string" && /Month|Per30Days|Week|PerDay/i.test(id)) return { kind: "allowance" };
		if (typeof id !== "string" || !/Per(?:Minute|Second)/i.test(id) || !Number.isFinite(limit) || limit <= 0)
			allShort = false;
	}
	if (!allShort) return undefined;
	const throttle = message
		.replace(/(?:please )?check your plan and billing details\.?\s*/gi, "")
		.replace(/quota exceeded/gi, "Rate limit exceeded");
	if (NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(throttle)) return { kind: "billing" };
	return { kind: "throttle", message: throttle.trim() };
}
