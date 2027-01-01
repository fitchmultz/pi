/**
 * pi-messages API implementation.
 *
 * Streams pi's own message protocol directly to a backend: the request is a
 * single POST of `{ model, context, options }` to `<baseUrl>/messages`, the
 * response is an SSE stream of serialized assistant-message events plus a
 * terminal `done`/`error` event. This is the wire protocol spoken by the
 * Radius gateway, but any backend implementing it can be used, e.g. via a
 * models.json custom provider with `"api": "pi-messages"`.
 */

import type {
	AssistantMessage,
	AssistantMessageEvent,
	CacheRetention,
	JsonObject,
	JsonValue,
	Model,
	ProviderEnv,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	ThinkingLevel,
	ToolCall,
	TranscriptContext,
} from "../types.ts";
import { appendAssistantMessageDiagnostic, createAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { hasCredentialHeader, headersToRecord, providerHeadersToRecord } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { parseSseJson, SseDecoder } from "../utils/sse.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { ownedSlice } from "../utils/text.ts";
import { projectGatewayMessages } from "../utils/transform-messages.ts";

export interface PiMessagesOptions extends StreamOptions {
	reasoning?: ThinkingLevel;
	toolChoice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
	/** Ask the backend for debug metadata (e.g. routing response headers). */
	debug?: boolean;
}

type PiMessagesUsage = AssistantMessage["usage"];
type PiMessagesStopReason = AssistantMessage["stopReason"];

/** Impact summary of a server-side message rewrite (e.g. a gateway policy). */
export type PiMessagesRewriteImpact = {
	policyId: string;
	policyVersion: number;
	changed: boolean;
	tokenCountChange: number;
	messageCountChange: number;
	systemPromptChanged: boolean;
};

/** Serialized assistant-message event as sent by a pi-messages backend. */
export type PiMessagesEvent =
	| {
			type: "start";
			usage?: PiMessagesUsage;
			responseId?: string;
			responseModel?: string;
			providerThinkingLevel?: string;
	  }
	| { type: "text_start"; contentIndex: number }
	| { type: "text_delta"; contentIndex: number; delta: string }
	| { type: "text_end"; contentIndex: number; content: string; contentSignature?: string }
	| { type: "thinking_start"; contentIndex: number }
	| { type: "thinking_delta"; contentIndex: number; delta: string }
	| {
			type: "thinking_end";
			contentIndex: number;
			content: string;
			contentSignature?: string;
			redacted?: boolean;
	  }
	| { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
	| { type: "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall }
	| {
			type: "done";
			reason: Extract<PiMessagesStopReason, "stop" | "length" | "toolUse">;
			usage: PiMessagesUsage;
			responseId?: string;
			responseModel?: string;
			providerThinkingLevel?: string;
			rewrite?: PiMessagesRewriteImpact;
	  }
	| {
			type: "error";
			reason: Extract<PiMessagesStopReason, "aborted" | "error">;
			usage: PiMessagesUsage;
			errorMessage?: string;
			responseId?: string;
			responseModel?: string;
			providerThinkingLevel?: string;
			rewrite?: PiMessagesRewriteImpact;
	  };

type PiMessagesErrorBody = {
	error?: {
		message?: unknown;
		code?: unknown;
		details?: unknown;
		[key: string]: unknown;
	};
};

export class PiMessagesResponseError extends Error {
	code?: string;
	readonly diagnosticDetails: JsonObject;

	constructor(message: string, code: string | undefined, diagnosticDetails: JsonObject) {
		super(message);
		this.name = "PiMessagesResponseError";
		this.code = code;
		this.diagnosticDetails = diagnosticDetails;
	}
}

function parsePiMessagesErrorBody(body: string): PiMessagesErrorBody | undefined {
	try {
		const parsed = JSON.parse(body) as PiMessagesErrorBody | null;
		const error = parsed?.error;
		return parsed && typeof error === "object" && error !== null && !Array.isArray(error) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function truncateDiagnosticString(value: string): string {
	const maxLength = 8192;
	return value.length > maxLength ? `${ownedSlice(value, 0, maxLength)}…` : value;
}

function formatPiMessagesResponseError(
	response: Response,
	body: string,
	errorBody: PiMessagesErrorBody | undefined,
): string {
	const message = typeof errorBody?.error?.message === "string" ? errorBody.error.message : undefined;
	const code = typeof errorBody?.error?.code === "string" ? errorBody.error.code : undefined;
	const suffix = message ?? body;
	const codeSuffix = code ? ` (${code})` : "";
	return `${response.status} ${response.statusText}: ${suffix}${codeSuffix}`;
}

function createPiMessagesResponseError(
	model: Model<"pi-messages">,
	url: URL,
	response: Response,
	body: string,
): PiMessagesResponseError {
	const errorBody = parsePiMessagesErrorBody(body);
	const code = typeof errorBody?.error?.code === "string" ? errorBody.error.code : undefined;
	return new PiMessagesResponseError(formatPiMessagesResponseError(response, body, errorBody), code, {
		version: 1,
		provider: model.provider,
		model: model.id,
		url: url.toString(),
		status: response.status,
		statusText: response.statusText,
		...(errorBody?.error === undefined ? {} : { error: errorBody.error as JsonValue }),
		...(errorBody ? {} : { body: truncateDiagnosticString(body) }),
		timestampMs: Date.now(),
	});
}

function createEmptyUsage(): PiMessagesUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function appendRewriteDiagnostic(message: AssistantMessage, rewrite: PiMessagesRewriteImpact | undefined): void {
	if (!rewrite) {
		return;
	}
	appendAssistantMessageDiagnostic(message, {
		type: "pi_messages_rewrite",
		timestamp: Date.now(),
		details: { ...rewrite },
	});
}

function createOutput(model: Model<"pi-messages">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function createEventConverter(partial: AssistantMessage) {
	const toolArguments = new Map<number, ToolCallArgumentsStream>();

	return (event: PiMessagesEvent): AssistantMessageEvent => {
		if ("contentIndex" in event) {
			// The index comes from the wire and keys the content array: `__proto__` would reach Array.prototype, and a huge
			// index would make a sparse array of billions of holes. A start adds the next block; other events need one.
			const index: unknown = event.contentIndex;
			const isStart = event.type.endsWith("_start");
			const validIndex =
				typeof index === "number" &&
				Number.isInteger(index) &&
				(isStart ? index === partial.content.length : index >= 0 && index < partial.content.length);
			if (!validIndex) {
				throw new Error(`Invalid contentIndex ${JSON.stringify(index)} in pi-messages ${event.type} event`);
			}
		}
		switch (event.type) {
			case "done":
				Object.assign(partial, {
					stopReason: event.reason,
					...(event.usage !== undefined ? { usage: event.usage } : {}),
					...(event.responseId !== undefined ? { responseId: event.responseId } : {}),
				});
				if (event.responseModel !== undefined) {
					partial.responseModel = event.responseModel;
				}
				if (event.providerThinkingLevel !== undefined) {
					partial.providerThinkingLevel = event.providerThinkingLevel;
				}
				appendRewriteDiagnostic(partial, event.rewrite);
				return { type: "done", reason: event.reason, message: partial };
			case "error":
				Object.assign(partial, {
					stopReason: event.reason,
					...(event.usage !== undefined ? { usage: event.usage } : {}),
					errorMessage: event.errorMessage,
					...(event.responseId !== undefined ? { responseId: event.responseId } : {}),
				});
				if (event.responseModel !== undefined) {
					partial.responseModel = event.responseModel;
				}
				if (event.providerThinkingLevel !== undefined) {
					partial.providerThinkingLevel = event.providerThinkingLevel;
				}
				appendRewriteDiagnostic(partial, event.rewrite);
				return { type: "error", reason: event.reason, error: partial };
			case "start":
				if (event.usage !== undefined) partial.usage = event.usage;
				if (event.responseId !== undefined) partial.responseId = event.responseId;
				if (event.responseModel !== undefined) partial.responseModel = event.responseModel;
				if (event.providerThinkingLevel !== undefined) {
					partial.providerThinkingLevel = event.providerThinkingLevel;
				}
				break;
			case "text_start":
				partial.content[event.contentIndex] = { type: "text", text: "" };
				break;
			case "text_delta": {
				const block = partial.content[event.contentIndex];
				if (block?.type !== "text") {
					throw new Error(`Received text_delta for non-text content at index ${event.contentIndex}`);
				}
				block.text += event.delta;
				break;
			}
			case "text_end": {
				const block = partial.content[event.contentIndex];
				if (block?.type !== "text") {
					throw new Error(`Received text_end for non-text content at index ${event.contentIndex}`);
				}
				block.text = event.content;
				block.textSignature = event.contentSignature;
				break;
			}
			case "thinking_start":
				partial.content[event.contentIndex] = { type: "thinking", thinking: "" };
				break;
			case "thinking_delta": {
				const block = partial.content[event.contentIndex];
				if (block?.type !== "thinking") {
					throw new Error(`Received thinking_delta for non-thinking content at index ${event.contentIndex}`);
				}
				block.thinking += event.delta;
				break;
			}
			case "thinking_end": {
				const block = partial.content[event.contentIndex];
				if (block?.type !== "thinking") {
					throw new Error(`Received thinking_end for non-thinking content at index ${event.contentIndex}`);
				}
				block.thinking = event.content;
				block.thinkingSignature = event.contentSignature;
				block.redacted = event.redacted;
				break;
			}
			case "toolcall_start":
				partial.content[event.contentIndex] = {
					type: "toolCall",
					id: event.id,
					name: event.toolName,
					arguments: {},
				};
				toolArguments.set(event.contentIndex, new ToolCallArgumentsStream());
				break;
			case "toolcall_delta": {
				const block = partial.content[event.contentIndex];
				if (block?.type !== "toolCall") {
					throw new Error(`Received toolcall_delta for non-toolCall content at index ${event.contentIndex}`);
				}
				const args = toolArguments.get(event.contentIndex);
				if (args === undefined) {
					throw new Error(`Received toolcall_delta for closed toolCall at index ${event.contentIndex}`);
				}
				block.arguments = args.append(event.delta);
				break;
			}
			case "toolcall_end": {
				const block = partial.content[event.contentIndex];
				if (block?.type !== "toolCall") {
					throw new Error(`Received toolcall_end for non-toolCall content at index ${event.contentIndex}`);
				}
				if (!toolArguments.has(event.contentIndex)) {
					throw new Error(`Received toolcall_end for closed toolCall at index ${event.contentIndex}`);
				}
				Object.assign(block, event.toolCall);
				toolArguments.delete(event.contentIndex);
				return {
					type: "toolcall_end",
					contentIndex: event.contentIndex,
					toolCall: block,
					partial,
				};
			}
		}

		return { ...event, partial } as AssistantMessageEvent;
	};
}

async function* readPiMessagesEvents(
	stream: ReadableStream<Uint8Array>,
	output: AssistantMessage,
	signal?: AbortSignal,
): AsyncGenerator<PiMessagesEvent> {
	const reader = stream.getReader();
	const sse = new SseDecoder();
	// Custom options.fetch implementations may return a ReadableStream body not wired to init.signal.
	let cancelPromise: Promise<void> | undefined;
	const cancelReader = () => {
		cancelPromise ??= reader.cancel().catch(() => {});
		return cancelPromise;
	};
	const onAbort = () => {
		void cancelReader();
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			const events = done ? sse.end() : sse.push(value);

			for (const { data } of events) {
				const text = data.trim();
				if (!text || text === "[DONE]") continue;
				const event = parseSseJson(text, output, done) as PiMessagesEvent | null | undefined;
				if (event) {
					yield event;
				}
			}

			if (done) {
				break;
			}
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		await cancelReader();
		reader.releaseLock();
	}
}

function createErrorEvent(output: AssistantMessage, error: unknown, aborted: boolean): AssistantMessageEvent {
	const reason = aborted ? "aborted" : "error";
	output.stopReason = reason;
	output.errorMessage = error instanceof Error ? error.message : String(error);

	if (!aborted && error instanceof PiMessagesResponseError) {
		appendAssistantMessageDiagnostic(
			output,
			createAssistantMessageDiagnostic("pi_messages_response_failure", error, error.diagnosticDetails),
		);
	}

	return { type: "error", reason, error: output };
}

function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention | undefined {
	if (cacheRetention) {
		return cacheRetention;
	}
	// Backend defaults apply when unset; only the legacy env opt-in is mapped.
	return getProviderEnvValue("PI_CACHE_RETENTION", env) === "long" ? "long" : undefined;
}

export const stream: StreamFunction<"pi-messages", PiMessagesOptions> = (
	model: Model<"pi-messages">,
	context: TranscriptContext,
	options?: PiMessagesOptions,
): AssistantMessageEventStream => {
	const eventStream = new AssistantMessageEventStream();
	const output = createOutput(model);
	const convertEvent = createEventConverter(output);

	void (async () => {
		try {
			const apiKey = options?.apiKey;
			if (!apiKey && !hasCredentialHeader(providerHeadersToRecord(model.headers, options?.headers))) {
				throw new Error(`No API key provided for provider "${model.provider}"`);
			}

			const url = new URL(`${model.baseUrl.replace(/\/+$/u, "")}/messages`);
			if (options?.debug) {
				url.searchParams.set("debug", "1");
			}

			const messages = projectGatewayMessages(context.messages, model);
			let payload: unknown = {
				model: model.id,
				context: messages === context.messages ? context : { ...context, messages },
				options: {
					temperature: options?.temperature,
					maxTokens: options?.maxTokens,
					reasoning: options?.reasoning,
					cacheRetention: resolveCacheRetention(options?.cacheRetention, options?.env),
					sessionId: options?.sessionId,
					toolChoice: options?.toolChoice,
				},
			};
			const nextPayload = await options?.onPayload?.(payload, model);
			if (nextPayload !== undefined) {
				payload = nextPayload;
			}

			const response = await (options?.fetch ?? globalThis.fetch)(url, {
				method: "POST",
				headers: providerHeadersToRecord(
					getIdentityHeaders(model, options?.identity),
					{
						...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
						accept: "text/event-stream",
						"content-type": "application/json",
					},
					model.headers,
					options?.headers,
				),
				body: JSON.stringify(payload),
				signal: options?.signal,
			});

			try {
				await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			} catch (error) {
				void response.body?.cancel().catch(() => {});
				throw error;
			}

			if (!response.ok) {
				const body = await response.text();
				throw createPiMessagesResponseError(model, url, response, body);
			}
			if (!response.body) {
				throw new Error(`${model.provider} response has no body`);
			}

			let terminated = false;
			for await (const piEvent of readPiMessagesEvents(response.body, output, options?.signal)) {
				await options?.onProviderStreamEvent?.(piEvent, model);
				options?.signal?.throwIfAborted();
				const event = convertEvent(piEvent);
				eventStream.push(event);
				if (event.type === "done" || event.type === "error") {
					terminated = true;
					break;
				}
			}
			if (terminated) {
				eventStream.end();
				return;
			}

			throw new Error(`${model.provider} stream ended without a terminal event`);
		} catch (error) {
			eventStream.push(createErrorEvent(output, error, options?.signal?.aborted ?? false));
			eventStream.end();
		}
	})();

	return eventStream;
};

export const streamSimple: StreamFunction<"pi-messages", SimpleStreamOptions> = (
	model: Model<"pi-messages">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const extra = options as PiMessagesOptions | undefined;
	return stream(model, context, {
		...options,
		reasoning: options?.reasoning,
		toolChoice: options?.toolChoice,
		debug: extra?.debug,
	});
};
