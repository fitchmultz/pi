import { GoogleGenAI, type HttpOptions } from "@google/genai";
import type {
	AnyModel,
	AssistantMessage,
	AssistantMessageEventStream,
	BaseModel,
	FetchFunction,
	ProviderHeaders,
	ProviderRequestOptions,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { headersToRecord, providerHeadersToRecord, removedProviderHeaderNames } from "../utils/headers.ts";
import { type ClientIdentity, getIdentityHeaders } from "../utils/identity.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { cloudflareGoogleAiStudioBase } from "../utils/request-limits.ts";

const MAX_HEADER_TIMEOUT_MS = 0x7fffffff;

// Count decoded output, not SSE framing, JSON escapes, indentation or table padding.
export function createGoogleLineBreakGuard(abort?: AbortController): (text: string, finishReason?: string) => void {
	let consecutive = 0;
	return (text, finishReason) => {
		for (let i = 0; i < text.length; i++) {
			if (text[i] !== "\r" && text[i] !== "\n") {
				consecutive = 0;
			} else if (++consecutive > 512) {
				abort?.abort();
				const ending =
					finishReason === undefined ? "without a finish reason" : `with finish reason ${finishReason}`;
				throw new Error(`Google stream ended ${ending}: more than 512 consecutive line breaks. Retry the request.`);
			}
		}
	};
}

const MIN_LOOP_TAIL = 16_384;

/** Inspect only the end of a token-exhausted reply. Whitespace is not evidence of a loop in a completed reply. */
export function hasDegenerateWhitespaceLoopTail(message: Pick<AssistantMessage, "content" | "usage">): boolean {
	if (message.usage.output < MIN_LOOP_TAIL) {
		return false;
	}
	const tail = message.content.at(-1);
	if (tail?.type !== "text" || tail.text.length < MIN_LOOP_TAIL) {
		return false;
	}
	if (message.content.some((block) => block.type === "toolCall")) {
		return false;
	}

	const { text } = tail;
	const start = text.length - MIN_LOOP_TAIL;
	let hasLineBreak = false;
	for (let i = start; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code > 0x20) {
			return false;
		}
		if (code === 0x0a || code === 0x0d) {
			hasLineBreak = true;
		}
	}
	if (!hasLineBreak) {
		return false;
	}

	for (let period = 1; period <= 4; period++) {
		let i = start + period;
		while (i < text.length && text[i] === text[i - period]) {
			i++;
		}
		if (i === text.length) {
			return true;
		}
	}
	return false;
}

/** Whether `baseUrl` targets a Cloudflare AI Gateway `/google-ai-studio` passthrough (HTTPS or Workers AI binding). */
export function isCloudflareGoogleAiStudioUrl(baseUrl: string | undefined): boolean {
	return baseUrl !== undefined && cloudflareGoogleAiStudioBase(baseUrl) !== undefined;
}

/**
 * Whether requests for `model` target the Gemini Developer API (rather than Vertex AI or an
 * unrelated third-party endpoint). Without a base URL the SDK sends to generativelanguage.googleapis.com.
 */
export function sendsToGeminiApi(model: Pick<BaseModel<string>, "api" | "provider" | "baseUrl">): boolean {
	return (
		(model.api === "google-generative-ai" || model.api === "google-interactions" || model.api === "google-images") &&
		(model.provider === "google" ||
			model.baseUrl === "" ||
			(URL.canParse(model.baseUrl) && new URL(model.baseUrl).hostname === "generativelanguage.googleapis.com") ||
			isCloudflareGoogleAiStudioUrl(model.baseUrl))
	);
}

/**
 * Resolve the SDK `apiKey` for `@google/genai`:
 * - Explicit `options.apiKey` or `x-goog-api-key` header takes precedence.
 * - For Cloudflare AI Gateway `/google-ai-studio` passthroughs (BYOK / Unified Billing) without a
 *   Google key, pass the `cf-aig-authorization` token directly as `apiKey` per Cloudflare's
 *   `@google/genai` guide.
 */
export function resolveGoogleApiKey(
	model: Pick<BaseModel<string>, "baseUrl" | "headers">,
	apiKey: string | undefined,
	optionsHeaders: ProviderHeaders | undefined,
): string | undefined {
	if (apiKey !== undefined && apiKey !== "") {
		return apiKey;
	}
	const merged = providerHeadersToRecord(model.headers, optionsHeaders);
	if (!merged) {
		return undefined;
	}
	const headers = new Headers(merged);
	const explicitHeaderKey = headers.get("x-goog-api-key")?.trim();
	if (explicitHeaderKey !== undefined && explicitHeaderKey !== "") {
		return explicitHeaderKey;
	}
	if (!isCloudflareGoogleAiStudioUrl(model.baseUrl)) {
		return undefined;
	}
	const token = headers
		.get("cf-aig-authorization")
		?.trim()
		.replace(/^Bearer\s+/i, "")
		.trim();
	return token === "" ? undefined : token;
}

export function createGoogleClient(
	model: AnyModel,
	apiKey: string | undefined,
	optionsHeaders: ProviderHeaders | undefined,
	identity: ClientIdentity | undefined,
	fetch?: FetchFunction,
): GoogleGenAI {
	// Always pass fetch: without one, @google/genai adds a per-request dispatcher that disables
	// undici's header and body timeouts, bypassing the idle timeouts of the global dispatcher.
	const httpOptions: HttpOptions = { fetch: fetch ?? globalThis.fetch };
	if (model.baseUrl !== "") {
		httpOptions.baseUrl = model.baseUrl;
		httpOptions.apiVersion = ""; // baseUrl already includes version path, don't append
	}
	const headers = providerHeadersToRecord(getIdentityHeaders(model, identity), model.headers, optionsHeaders);
	if (headers) {
		httpOptions.headers = headers;
	}

	return new GoogleGenAI({ apiKey, httpOptions });
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | number): void {
	if (typeof timer !== "number") {
		timer.unref();
	}
}

async function fetchWithHeaderTimeout(
	baseFetch: FetchFunction,
	requestInput: Parameters<FetchFunction>[0],
	requestInit: RequestInit | undefined,
	providerLabel: string,
	effectiveHeaderTimeoutMs: number,
): Promise<Response> {
	const headerTimeoutController = new AbortController();
	const existingSignal = requestInit?.signal ?? (requestInput instanceof Request ? requestInput.signal : undefined);
	const signal = existingSignal
		? AbortSignal.any([existingSignal, headerTimeoutController.signal])
		: headerTimeoutController.signal;
	let timeoutError: Error | undefined;
	const timer = setTimeout(() => {
		timeoutError = new Error(`${providerLabel} response headers timed out after ${effectiveHeaderTimeoutMs}ms`);
		headerTimeoutController.abort();
	}, effectiveHeaderTimeoutMs);
	unrefTimer(timer);
	let pending: Promise<Response> | undefined;
	try {
		pending = baseFetch(requestInput, { ...requestInit, signal });
		return await raceWithAbortSignal(pending, signal);
	} catch (error) {
		if (signal.aborted) {
			void pending?.then(
				(response) => response.body?.cancel().catch(() => undefined),
				() => undefined,
			);
		}
		if (timeoutError && existingSignal?.aborted !== true) {
			throw timeoutError;
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function stripHeaders(
	input: Parameters<FetchFunction>[0],
	init: RequestInit | undefined,
	removedHeaders: ReadonlySet<string>,
): Parameters<FetchFunction> {
	if (removedHeaders.size === 0) {
		return [input, init];
	}
	const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
	for (const name of removedHeaders) {
		headers.delete(name);
	}
	return input instanceof Request ? [new Request(input, { ...init, headers })] : [input, { ...init, headers }];
}

export function createGoogleFetch<TModel extends AnyModel>(
	providerLabel: string,
	model: TModel,
	options: ProviderRequestOptions<TModel> | undefined,
	onFailedHeaders?: (headers: Headers | undefined) => void,
	stream?: AssistantMessageEventStream,
): FetchFunction {
	const baseFetch = options?.fetch ?? globalThis.fetch;
	const timeoutMs = options?.timeoutMs;
	if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
		throw new RangeError(`Invalid timeoutMs: ${String(timeoutMs)}`);
	}
	// The header timeout bounds only the wait for response headers; active streams stay governed
	// by the HTTP client's idle bodyTimeout so long responses are never cut off mid-stream.
	const effectiveHeaderTimeoutMs =
		timeoutMs !== undefined && timeoutMs < MAX_HEADER_TIMEOUT_MS ? Math.floor(timeoutMs) : undefined;
	const removedHeaders = removedProviderHeaderNames(model.headers, options?.headers);

	return async (input, init) => {
		onFailedHeaders?.(undefined);
		const [requestInput, requestInit] = stripHeaders(input, init, removedHeaders);
		const response =
			effectiveHeaderTimeoutMs === undefined
				? await baseFetch(requestInput, requestInit)
				: await fetchWithHeaderTimeout(
						baseFetch,
						requestInput,
						requestInit,
						providerLabel,
						effectiveHeaderTimeoutMs,
					);

		stream?.recordResponse();
		if (!response.ok) {
			onFailedHeaders?.(new Headers(response.headers));
		}
		try {
			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
		} catch (error) {
			void response.body?.cancel().catch(() => undefined);
			throw error;
		}
		return response;
	};
}

/** Format a non-success Gemini candidate finish reason and optional diagnostic message. */
export function formatGoogleStopError(finishReason: string | undefined, finishMessage: string | undefined): string {
	const message = finishMessage?.trim();
	if (finishReason !== undefined && finishReason !== "") {
		return message !== undefined && message !== ""
			? `Provider stopped with: ${finishReason} (${message})`
			: `Provider stopped with: ${finishReason}`;
	}
	return message !== undefined && message !== "" ? message : "An unknown error occurred";
}

/**
 * Run a Google GenAI SDK request with the shared provider retry policy
 * (408/409/429/5xx with backoff, honoring retry-after). The SDK's ApiError has a `status`
 * property without `headers`, and `retryProviderRequest` only retries errors carrying both,
 * so attach captured failure headers before rethrowing. Failed attempts reach `options.onResponse`
 * when supplied; callers using `createGoogleFetch` omit `onResponse` here because `createGoogleFetch`
 * already reports every HTTP response with its real headers.
 */
export function retryGoogleRequest<T, TModel extends AnyModel = AnyModel>(
	request: () => Promise<T>,
	model: TModel,
	options?: Pick<ProviderRequestOptions<TModel>, "maxRetries" | "maxRetryDelayMs" | "signal" | "onResponse">,
	getFailureHeaders?: () => Headers | undefined,
	stream?: AssistantMessageEventStream,
): Promise<T> {
	return retryProviderRequest(
		async () => {
			try {
				return await request();
			} catch (error) {
				if (error instanceof Error && "status" in error && !("headers" in error)) {
					Object.assign(error, { headers: getFailureHeaders?.() });
				}
				throw error;
			}
		},
		{
			stream,
			maxRetries: options?.maxRetries,
			maxRetryDelayMs: options?.maxRetryDelayMs,
			signal: options?.signal,
			onErrorResponse: options?.onResponse
				? (errorResponse) => options.onResponse?.(errorResponse, model)
				: undefined,
		},
	);
}
