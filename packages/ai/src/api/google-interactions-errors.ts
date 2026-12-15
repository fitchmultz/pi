/**
 * Error responses of the Google AI Ultra plan endpoint (`:createPerUserQuota`), turned into messages for the user.
 *
 * The message uses Google's text, plus a hint where that text does not say what to do (sign in again,
 * upgrade, switch model). Only 429s need a retry decision: a per-minute limit is retried, while the monthly allowance
 * (one pool shared by all plan models) or a model the plan does not include must fail at once. Other statuses are not
 * retried by the shared retry rules anyway.
 *
 * Bodies come in three shapes: a JSON object, a JSON array of `google.rpc.Status` objects (401 and gateway 403s),
 * and an SSE `event: error` frame (some errors of streaming requests).
 */

import { classifyGoogleQuota } from "../utils/retry.ts";

/** What the user sees, and whether the request fails at once instead of going through the shared retry rules. */
export interface GoogleInteractionsError {
	message: string;
	final: boolean;
}

interface ErrorBody {
	message: string;
	/** `ErrorInfo.reason`, e.g. `ACCESS_TOKEN_SCOPE_INSUFFICIENT`. */
	reason?: string;
	quota?: ReturnType<typeof classifyGoogleQuota>;
}

/** Which kind of 429 a response is, following the classifier in Google's partner docs (errors-and-limits). */
type RateLimit =
	| { kind: "per-minute" }
	| { kind: "not-on-plan" }
	// `explained`: Google's own text says the allowance is used up and what to do.
	| { kind: "allowance"; explained: boolean; resetSeconds: number | undefined };

const UPGRADE_URL = "https://ai.dev/ultra";
const GUIDE_URL = "https://ai.dev/connect";
const SIGN_IN_AGAIN = "Run /login to sign in again.";
// Google sends a short default Retry-After (such as 30 s) when it has no reset time; only longer values are a reset.
const MIN_RESET_SECONDS = 300;

/** Classify a non-2xx response: Google's message plus a hint, and whether a 429 must not be retried. */
export function classifyGoogleInteractionsError(input: {
	status: number;
	headers: Headers;
	body: string;
	modelId: string;
}): GoogleInteractionsError {
	const { status, headers, modelId } = input;
	const error = parseErrorBody(input.body);
	const message = (hint: string | undefined) => [String(status), error.message, hint].filter(Boolean).join(" ");

	if (status === 429) {
		if (error.quota?.kind === "billing") return { message: message("Check your billing status."), final: true };
		const limit = classifyRateLimit(error, headers);
		switch (limit.kind) {
			case "per-minute":
				// The plan endpoint surfaces only the message, without the structured quota details.
				if (error.quota?.kind === "throttle") return { message: `429 ${error.quota.message}`, final: false };
				return { message: message(undefined), final: false };
			case "not-on-plan":
				return { message: message(notOnPlan(modelId)), final: true };
			case "allowance": {
				const resetsIn = limit.resetSeconds === undefined ? undefined : formatDuration(limit.resetSeconds);
				const learnMore = `Learn more: ${GUIDE_URL}`;
				// Google's text is kept as the explanation; we add only the reset time and the guide link it lacks.
				// No model switch or upgrade link: all plan models share the allowance (Google's branding rules).
				// Both Google's wording and "Monthly Google AI Ultra allowance reached" mark the message as not
				// retryable for pi's agent-level retry (utils/retry.ts).
				const hint = limit.explained
					? [resetsIn && `Resets in ${resetsIn}.`, learnMore].filter(Boolean).join(" ")
					: `Monthly Google AI Ultra allowance reached${resetsIn ? ` (resets in ${resetsIn})` : ""}. Use a Gemini API key until then. ${learnMore}`;
				return { message: message(hint), final: true };
			}
		}
	}
	return { message: message(hintFor(status, error, modelId)), final: false };
}

// Google's allowance text, e.g. "You've reached your monthly Google AI Ultra allowance in third-party apps. ...".
const ALLOWANCE_MESSAGE = /reached (?:your monthly|today's) .*?(?:allowance|limit)/i;

function classifyRateLimit(error: ErrorBody, headers: Headers): RateLimit {
	const retryAfter = Number(headers.get("retry-after") ?? NaN);
	const wait = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined;
	const allowanceMessage = ALLOWANCE_MESSAGE.test(error.message);
	const sanitized =
		/rate limit exceeded(?: for model \S+)? \((?:limit: (\d+) )?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i.exec(
			error.message,
		);
	// A tier-upgrade text with no retry time is Google's zero-limit answer for a model or feature outside the plan.
	const upgradeOnly =
		error.message.includes("Please upgrade your tier") &&
		!error.message.includes("Please retry in") &&
		wait === undefined;
	if (sanitized?.[1] === "0" || (!allowanceMessage && (error.quota?.kind === "unavailable" || upgradeOnly))) {
		return { kind: "not-on-plan" };
	}
	if (
		allowanceMessage ||
		sanitized ||
		error.quota?.kind === "allowance" ||
		(wait !== undefined && wait >= MIN_RESET_SECONDS)
	) {
		return {
			kind: "allowance",
			explained: allowanceMessage,
			resetSeconds: wait !== undefined && wait >= MIN_RESET_SECONDS ? wait : undefined,
		};
	}
	return { kind: "per-minute" };
}

function hintFor(status: number, error: ErrorBody, modelId: string): string | undefined {
	if (
		status === 400 &&
		/not supported for per-user quota|(?:isn't|aren't) supported for this request/i.test(error.message)
	) {
		return notOnPlan(modelId);
	}
	if (status === 401) return SIGN_IN_AGAIN;
	// Flat error bodies carry no `ErrorInfo`, so Google's classifier also matches the message.
	if (
		status === 403 &&
		(error.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(error.message))
	) {
		return SIGN_IN_AGAIN;
	}
	// Our project's API is disabled or the client is blocked (the kill switch); the user cannot fix that.
	if (
		status === 403 &&
		(error.reason === "SERVICE_DISABLED" || /oauth client is not authorized/i.test(error.message))
	) {
		return "The Google AI Ultra plan is currently unavailable in Pi.";
	}
	if (status === 402 || status === 403) {
		return `Your Google account does not have an eligible Google AI Ultra plan. Upgrade at ${UPGRADE_URL}, or use a Gemini API key.`;
	}
	return undefined;
}

// "is not available on the Google AI Ultra plan" marks the message as not retryable for pi's agent-level retry.
function notOnPlan(modelId: string): string {
	return `${modelId} is not available on the Google AI Ultra plan. Choose another model.`;
}

/** "12d 4h", "5h 18m" or "7m" for a number of seconds, rounded up to whole minutes. */
function formatDuration(seconds: number): string {
	const totalMinutes = Math.ceil(seconds / 60);
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `${days}d ${hours}h`;
	return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** Read message, `ErrorInfo.reason` and the quota violation from any of the three body shapes; falls back to the raw text. */
function parseErrorBody(body: string): ErrorBody {
	const trimmed = body.trim();
	const json = /^[[{]/.test(trimmed)
		? trimmed
		: trimmed
				.split("\n")
				.find((line) => line.startsWith("data:"))
				?.slice(5)
				.trim();
	let parsed: unknown;
	try {
		parsed = JSON.parse(json ?? "");
	} catch {
		return { message: trimmed };
	}
	const first: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
	// Wire input: the body shape is not guaranteed.
	const error = (first as { error?: { message?: unknown; details?: unknown } } | null)?.error;
	if (typeof error?.message !== "string") return { message: trimmed };
	const details = Array.isArray(error.details) ? (error.details as Record<string, unknown>[]) : [];
	const reason = details.find((d) => String(d["@type"]).endsWith("google.rpc.ErrorInfo"))?.reason;
	return {
		message: error.message,
		...(typeof reason === "string" && { reason }),
		quota: classifyGoogleQuota(error.message, details),
	};
}
