import { calculateCost, clampThinkingLevel } from "../models.ts";
import type {
	AssistantMessage,
	InputContent,
	Message,
	Model,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	TranscriptContext,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { documentFilename, documentOmission } from "../utils/document.ts";
import { truncateErrorText } from "../utils/error-body.ts";
import { budgetTranscript } from "../utils/estimate.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { shortAlphanumericId9 } from "../utils/hash.ts";
import { headersToRecord } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { SseDecoder } from "../utils/sse.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import { getCurrentTools, resolveTranscript } from "../utils/transcript.ts";
import { transformMessages, withoutAudio, withoutVideo } from "../utils/transform-messages.ts";
import { resolveJsonSchemaTool } from "./constrained-sampling.ts";
import { buildBaseOptions } from "./simple-options.ts";

const MISTRAL_TOOL_CALL_ID_LENGTH = 9;
const MAX_MISTRAL_ERROR_BODY_CHARS = 4000;

/**
 * Provider-specific options for the Mistral API.
 */
type MistralReasoningEffort = "none" | "low" | "medium" | "high" | "max";

export interface MistralOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any" | "required" | { type: "function"; function: { name: string } };
	promptMode?: "reasoning";
	reasoningEffort?: MistralReasoningEffort;
}

type MistralContentChunk =
	| { type: "text"; text: string }
	| { type: "image_url"; imageUrl: string }
	| { type: "document_url"; documentUrl: string; documentName: string }
	| { type: "thinking"; thinking: Array<{ type: "text"; text: string }> };

type MistralRequestToolCall = {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
	index: number;
};

type MistralChatMessage = {
	role: "system" | "user" | "assistant" | "tool";
	content?: string | MistralContentChunk[];
	toolCalls?: MistralRequestToolCall[];
	toolCallId?: string;
	name?: string;
	prefix?: boolean;
};

type MistralFunctionTool = {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
		strict: boolean;
	};
};

type MistralChatPayload = {
	[key: string]: unknown;
	model: string;
	stream: boolean;
	messages: MistralChatMessage[];
	tools?: MistralFunctionTool[];
	temperature?: number;
	maxTokens?: number;
	toolChoice?: Exclude<MistralOptions["toolChoice"], undefined>;
	promptMode?: "reasoning";
	reasoningEffort?: MistralReasoningEffort;
	promptCacheKey?: string;
};

type MistralStreamContentChunk = {
	type: string;
	text?: string;
	thinking?: Array<{ text?: string }>;
};

type MistralStreamToolCall = {
	id?: string;
	index?: number;
	function: {
		name?: string;
		arguments?: unknown;
	};
};

type MistralCompletionEvent = {
	data: {
		id?: string;
		usage?: {
			[key: string]: unknown;
			prompt_tokens?: number;
			completion_tokens?: number;
			total_tokens?: number;
		};
		choices: Array<{
			finish_reason?: string | null;
			delta: {
				content?: string | MistralStreamContentChunk[] | null;
				tool_calls?: MistralStreamToolCall[] | null;
			};
		}>;
	};
};

/**
 * Stream responses from the native Mistral Chat Completions endpoint.
 */
export const stream: StreamFunction<"mistral-conversations", MistralOptions> = (
	model: Model<"mistral-conversations">,
	context: TranscriptContext,
	options?: MistralOptions,
): AssistantMessageEventStream => {
	return streamResolved(model, resolveTranscript(context, model.compat?.supportsMidConvoSystemMessages), options);
};

function streamResolved(
	model: Model<"mistral-conversations">,
	normalizedContext: TranscriptContext,
	options?: MistralOptions,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const output = createOutput(model);

		try {
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new Error(`No API key for provider: ${model.provider}`);
			}

			const normalizeMistralToolCallId = createMistralToolCallIdNormalizer();
			const transformedMessages = transformMessages(normalizedContext.messages, model, (id) =>
				normalizeMistralToolCallId(id),
			);

			let payload = buildChatPayload(model, normalizedContext, transformedMessages, options);
			const nextPayload = await options?.onPayload?.(payload, model);
			if (nextPayload !== undefined) {
				payload = nextPayload as MistralChatPayload;
			}
			const mistralStream = await requestMistralStream(model, payload, apiKey, options);
			stream.push({ type: "start", partial: output });
			await consumeChatStream(model, output, stream, mistralStream, options?.onProviderStreamEvent);

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("Mistral stream ended without a finish reason");
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatMistralError(error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

/**
 * Maps provider-agnostic `SimpleStreamOptions` to Mistral options.
 */
export const streamSimple: StreamFunction<"mistral-conversations", SimpleStreamOptions> = (
	model: Model<"mistral-conversations">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const apiKey = options?.apiKey;
	if (!apiKey) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}

	const normalizedContext = resolveTranscript(context, model.compat?.supportsMidConvoSystemMessages);
	const base = {
		...buildBaseOptions(model, context, options, apiKey, (candidate) =>
			budgetTranscript(
				candidate === context
					? normalizedContext
					: resolveTranscript(candidate, model.compat?.supportsMidConvoSystemMessages),
				"none",
			),
		),
		toolChoice: options?.toolChoice,
	} satisfies MistralOptions;
	const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	const reasoning = clampedReasoning === "off" ? undefined : clampedReasoning;
	// Models with a thinking level map use `reasoning_effort`; other reasoning models use `prompt_mode`.
	const effortMap = model.reasoning ? model.thinkingLevelMap : undefined;
	const reasoningEffort = effortMap
		? reasoning
			? (effortMap[reasoning] ?? "high")
			: (effortMap.off ?? undefined)
		: undefined;

	return streamResolved(model, normalizedContext, {
		...base,
		promptMode: model.reasoning && !effortMap && reasoning ? "reasoning" : undefined,
		reasoningEffort: reasoningEffort as MistralReasoningEffort | undefined,
	} satisfies MistralOptions);
};

function createOutput(model: Model<"mistral-conversations">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function createMistralToolCallIdNormalizer(): (id: string) => string {
	const idMap = new Map<string, string>();
	const reverseMap = new Map<string, string>();

	return (id: string): string => {
		const existing = idMap.get(id);
		if (existing) return existing;

		let attempt = 0;
		while (true) {
			const candidate = deriveMistralToolCallId(id, attempt);
			const owner = reverseMap.get(candidate);
			if (!owner || owner === id) {
				idMap.set(id, candidate);
				reverseMap.set(candidate, id);
				return candidate;
			}
			attempt++;
		}
	};
}

function deriveMistralToolCallId(id: string, attempt: number): string {
	const normalized = id.replace(/[^a-zA-Z0-9]/g, "");
	if (attempt === 0 && normalized.length === MISTRAL_TOOL_CALL_ID_LENGTH) return normalized;
	const seedBase = normalized || id;
	const seed = attempt === 0 ? seedBase : `${seedBase}:${attempt}`;
	return shortAlphanumericId9(seed);
}

function formatMistralError(error: unknown): string {
	if (error instanceof Error) {
		const httpError = error as Error & { statusCode?: unknown; body?: unknown };
		const statusCode = typeof httpError.statusCode === "number" ? httpError.statusCode : undefined;
		const bodyText = typeof httpError.body === "string" ? httpError.body.trim() : undefined;
		if (statusCode !== undefined && bodyText) {
			return `Mistral API error (${statusCode}): ${truncateErrorText(bodyText, MAX_MISTRAL_ERROR_BODY_CHARS)}`;
		}
		if (statusCode !== undefined) return `Mistral API error (${statusCode}): ${error.message}`;
		return error.message;
	}
	return safeJsonStringify(error);
}

function safeJsonStringify(value: unknown): string {
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? String(value) : serialized;
	} catch {
		return String(value);
	}
}

async function requestMistralStream(
	model: Model<"mistral-conversations">,
	payload: MistralChatPayload,
	apiKey: string,
	options?: MistralOptions,
): Promise<AsyncIterable<MistralCompletionEvent>> {
	const baseUrl = new URL(model.baseUrl);
	baseUrl.pathname = `${baseUrl.pathname.replace(/\/+$/u, "")}/`;
	const url = new URL("v1/chat/completions", baseUrl);
	const headers = buildMistralHeaders(model, apiKey, options);
	// The timeout covers only the wait for response headers. Long streams (e.g. extended thinking)
	// must not be cut off by a fixed deadline; body stalls are left to the HTTP client idle timeout.
	const timeoutMs = options?.timeoutMs ?? 60_000;
	if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0xffffffff) {
		throw new RangeError("Mistral timeoutMs must be an integer between 0 and 4294967295");
	}
	const headerTimeoutController = new AbortController();
	const signal = options?.signal
		? AbortSignal.any([options.signal, headerTimeoutController.signal])
		: headerTimeoutController.signal;
	const headerTimeout = setTimeout(() => headerTimeoutController.abort(), timeoutMs);
	headerTimeout.unref?.();
	let response: Response;
	let pending: Promise<Response> | undefined;
	try {
		pending = (options?.fetch ?? globalThis.fetch)(url, {
			method: "POST",
			headers,
			body: JSON.stringify(toMistralWirePayload(payload)),
			signal,
		});
		response = await raceWithAbortSignal(pending, signal);
	} catch (error) {
		if (signal.aborted) {
			void pending?.then(
				(response) => response.body?.cancel().catch(() => {}),
				() => {},
			);
		}
		if (headerTimeoutController.signal.aborted && !options?.signal?.aborted) {
			throw new Error(`Mistral response headers timed out after ${timeoutMs}ms`);
		}
		throw error;
	} finally {
		clearTimeout(headerTimeout);
	}

	try {
		await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
	} catch (error) {
		void response.body?.cancel().catch(() => {});
		throw error;
	}

	if (!response.ok) {
		const body = await response.text();
		throw new MistralHttpError(response.status, body, response.statusText);
	}
	if (!response.body) {
		throw new Error("Mistral response has no body");
	}

	return readMistralEvents(response.body, options?.signal);
}

class MistralHttpError extends Error {
	statusCode: number;
	body: string;

	constructor(statusCode: number, body: string, statusText: string) {
		super(statusText || `Request failed with status ${statusCode}`);
		this.name = "MistralHttpError";
		this.statusCode = statusCode;
		this.body = body;
	}
}

function buildMistralHeaders(model: Model<"mistral-conversations">, apiKey: string, options?: MistralOptions): Headers {
	const headers = new Headers({
		...getIdentityHeaders(model, options?.identity),
		accept: "text/event-stream",
		authorization: `Bearer ${apiKey}`,
		"content-type": "application/json",
	});
	applyMistralHeaderOverrides(headers, model.headers);
	applyMistralHeaderOverrides(headers, options?.headers);

	const hasExplicitAffinity =
		hasMistralHeaderOverride(model.headers, "x-affinity") || hasMistralHeaderOverride(options?.headers, "x-affinity");
	if (shouldUsePromptCaching(options) && !hasExplicitAffinity) {
		headers.set("x-affinity", options.sessionId);
	}

	return headers;
}

function applyMistralHeaderOverrides(headers: Headers, overrides?: Record<string, string | null>): void {
	if (!overrides) return;
	for (const [name, value] of Object.entries(overrides)) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
}

function hasMistralHeaderOverride(overrides: Record<string, string | null> | undefined, target: string): boolean {
	return !!overrides && Object.keys(overrides).some((name) => name.toLowerCase() === target);
}

function toMistralWirePayload(payload: MistralChatPayload): Record<string, unknown> {
	const wirePayload: Record<string, unknown> = { ...payload };
	for (const [source, target] of [
		["topP", "top_p"],
		["maxTokens", "max_tokens"],
		["randomSeed", "random_seed"],
		["responseFormat", "response_format"],
		["toolChoice", "tool_choice"],
		["presencePenalty", "presence_penalty"],
		["frequencyPenalty", "frequency_penalty"],
		["parallelToolCalls", "parallel_tool_calls"],
		["reasoningEffort", "reasoning_effort"],
		["promptMode", "prompt_mode"],
		["promptCacheKey", "prompt_cache_key"],
		["safePrompt", "safe_prompt"],
	] as const) {
		remapMistralProperty(wirePayload, source, target);
	}
	wirePayload.messages = payload.messages.map((message) => toMistralWireMessage(message));

	const responseFormat = wirePayload.response_format;
	if (isMistralRecord(responseFormat)) {
		const wireResponseFormat = { ...responseFormat };
		remapMistralProperty(wireResponseFormat, "jsonSchema", "json_schema");
		const jsonSchema = wireResponseFormat.json_schema;
		if (isMistralRecord(jsonSchema)) {
			const wireJsonSchema = { ...jsonSchema };
			remapMistralProperty(wireJsonSchema, "schemaDefinition", "schema");
			wireResponseFormat.json_schema = wireJsonSchema;
		}
		wirePayload.response_format = wireResponseFormat;
	}

	return wirePayload;
}

function toMistralWireMessage(message: MistralChatMessage): Record<string, unknown> {
	const wireMessage: Record<string, unknown> = { ...message };
	remapMistralProperty(wireMessage, "toolCalls", "tool_calls");
	remapMistralProperty(wireMessage, "toolCallId", "tool_call_id");
	if (Array.isArray(message.content)) {
		wireMessage.content = message.content.map((chunk) => toMistralWireContentChunk(chunk));
	}
	return wireMessage;
}

function toMistralWireContentChunk(chunk: MistralContentChunk): Record<string, unknown> {
	const wireChunk: Record<string, unknown> = { ...chunk };
	for (const [source, target] of [
		["imageUrl", "image_url"],
		["documentUrl", "document_url"],
		["documentName", "document_name"],
		["fileId", "file_id"],
		["referenceIds", "reference_ids"],
		["inputAudio", "input_audio"],
	] as const) {
		remapMistralProperty(wireChunk, source, target);
	}
	return wireChunk;
}

function remapMistralProperty(record: Record<string, unknown>, source: string, target: string): void {
	if (!(source in record)) return;
	record[target] = record[source];
	delete record[source];
}

function isMistralRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MISTRAL_STREAM_DONE = Symbol("mistral-stream-done");

async function* readMistralEvents(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): AsyncGenerator<MistralCompletionEvent> {
	const reader = body.getReader();
	const sse = new SseDecoder();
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
			if (signal?.aborted) throw signal.reason;
			const { done, value } = await reader.read();
			if (signal?.aborted) throw signal.reason;
			const events = done ? sse.end() : sse.push(value);

			for (const { data } of events) {
				const event = parseMistralEvent(data.trim());
				if (event === MISTRAL_STREAM_DONE) return;
				if (event) yield event;
			}

			if (done) break;
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		try {
			await cancelReader();
		} catch {}
		try {
			reader.releaseLock();
		} catch {}
	}
}

function parseMistralEvent(data: string): MistralCompletionEvent | typeof MISTRAL_STREAM_DONE | undefined {
	if (!data) return undefined;
	if (data === "[DONE]") return MISTRAL_STREAM_DONE;

	const parsed: unknown = JSON.parse(data);
	if (!isMistralRecord(parsed) || !Array.isArray(parsed.choices)) {
		throw new Error("Invalid Mistral streaming event");
	}
	return { data: parsed as MistralCompletionEvent["data"] };
}

function buildChatPayload(
	model: Model<"mistral-conversations">,
	context: TranscriptContext,
	messages: Message[],
	options?: MistralOptions,
): MistralChatPayload {
	const payload: MistralChatPayload = {
		model: model.id,
		stream: true,
		messages: toChatMessages(messages),
	};

	const currentTools = getCurrentTools(context.messages);
	// Strict tools are opt-in: Mistral Large 4 can go silent for minutes before a strict tool call (#12148).
	if (currentTools.length > 0)
		payload.tools = toFunctionTools(currentTools, model.compat?.supportsStrictMode ?? false);
	if (options?.temperature !== undefined && model.compat?.supportsTemperature !== false) {
		payload.temperature = options.temperature;
	}
	if (options?.maxTokens !== undefined) payload.maxTokens = options.maxTokens;
	if (options?.toolChoice) payload.toolChoice = mapToolChoice(options.toolChoice);
	if (options?.promptMode) payload.promptMode = options.promptMode;
	if (options?.reasoningEffort) payload.reasoningEffort = options.reasoningEffort;
	if (shouldUsePromptCaching(options)) payload.promptCacheKey = options.sessionId;

	return payload;
}

function shouldUsePromptCaching(options?: MistralOptions): options is MistralOptions & { sessionId: string } {
	return options?.cacheRetention !== "none" && !!options?.sessionId;
}

function getMistralCachedPromptTokens(usage: unknown, promptTokens: number): number {
	const rawUsage = usage as {
		promptTokensDetails?: { cachedTokens?: unknown } | null;
		prompt_tokens_details?: { cached_tokens?: unknown } | null;
		promptTokenDetails?: { cachedTokens?: unknown } | null;
		prompt_token_details?: { cached_tokens?: unknown } | null;
		numCachedTokens?: unknown;
		num_cached_tokens?: unknown;
	};
	const rawCachedTokens =
		rawUsage.promptTokensDetails?.cachedTokens ??
		rawUsage.prompt_tokens_details?.cached_tokens ??
		rawUsage.promptTokenDetails?.cachedTokens ??
		rawUsage.prompt_token_details?.cached_tokens ??
		rawUsage.numCachedTokens ??
		rawUsage.num_cached_tokens ??
		0;
	const cachedTokens = typeof rawCachedTokens === "number" && Number.isFinite(rawCachedTokens) ? rawCachedTokens : 0;
	return Math.min(promptTokens, Math.max(0, cachedTokens));
}

async function consumeChatStream(
	model: Model<"mistral-conversations">,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	mistralStream: AsyncIterable<MistralCompletionEvent>,
	onProviderStreamEvent: StreamOptions["onProviderStreamEvent"],
): Promise<void> {
	let currentBlock: TextContent | ThinkingContent | null = null;
	const blocks = output.content;
	const blockIndex = () => blocks.length - 1;
	// Stream state per Mistral tool call, kept off the content blocks so it never reaches partials.
	const toolCallsByKey = new Map<string | number, { contentIndex: number; arguments: ToolCallArgumentsStream }>();
	const anonymousToolCallsByPosition = new Map<number, { contentIndex: number; arguments: ToolCallArgumentsStream }>();
	const usedToolCallIds = new Set<string>();
	let nextSyntheticToolCallIndex = 0;

	const allocateSyntheticToolCallId = (preferredIndex?: number): string => {
		if (preferredIndex !== undefined) {
			let attempt = 0;
			while (true) {
				const candidate = deriveMistralToolCallId(`toolcall:${preferredIndex}`, attempt);
				if (!usedToolCallIds.has(candidate)) {
					usedToolCallIds.add(candidate);
					return candidate;
				}
				attempt++;
			}
		}
		while (true) {
			const candidate = deriveMistralToolCallId(`toolcall:${nextSyntheticToolCallIndex++}`, 0);
			if (!usedToolCallIds.has(candidate)) {
				usedToolCallIds.add(candidate);
				return candidate;
			}
		}
	};

	const finishCurrentBlock = (block?: typeof currentBlock) => {
		if (!block) return;
		if (block.type === "text") {
			stream.push({
				type: "text_end",
				contentIndex: blockIndex(),
				content: block.text,
				partial: output,
			});
			return;
		}
		if (block.type === "thinking") {
			stream.push({
				type: "thinking_end",
				contentIndex: blockIndex(),
				content: block.thinking,
				partial: output,
			});
		}
	};

	for await (const event of mistralStream) {
		const chunk = event.data;
		await onProviderStreamEvent?.(chunk, model);
		// Mistral's streamed CompletionChunk carries an id field. Keep the first non-empty one,
		// mirroring how OpenAI-style streaming exposes a stable response identifier per stream.
		output.responseId ||= chunk.id;

		if (chunk.usage) {
			const promptTokens = chunk.usage.prompt_tokens || 0;
			const cachedPromptTokens = getMistralCachedPromptTokens(chunk.usage, promptTokens);

			output.usage.input = Math.max(0, promptTokens - cachedPromptTokens);
			output.usage.output = chunk.usage.completion_tokens || 0;
			output.usage.cacheRead = cachedPromptTokens;
			output.usage.cacheWrite = 0;
			output.usage.totalTokens =
				chunk.usage.total_tokens ||
				output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
			calculateCost(model, output.usage);
		}

		const choice = chunk.choices[0];
		if (!choice) continue;

		if (choice.finish_reason) {
			output.rawStopReason = choice.finish_reason;
			const stopReasonResult = mapChatStopReason(choice.finish_reason);
			output.stopReason = stopReasonResult.stopReason;
			if (stopReasonResult.errorMessage) {
				output.errorMessage = stopReasonResult.errorMessage;
			}
		}

		const delta = choice.delta;
		if (delta.content !== null && delta.content !== undefined) {
			const contentItems = typeof delta.content === "string" ? [delta.content] : delta.content;
			for (const item of contentItems) {
				if (typeof item === "string") {
					const textDelta = sanitizeSurrogates(item);
					// GLM models on Mistral send empty content deltas around thinking and tool calls.
					// Opening a block for them splits thinking into multiple blocks, which Mistral rejects on replay.
					if (!textDelta) continue;
					if (!currentBlock || currentBlock.type !== "text") {
						finishCurrentBlock(currentBlock);
						currentBlock = { type: "text", text: "" };
						output.content.push(currentBlock);
						stream.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
					}
					currentBlock.text += textDelta;
					stream.push({
						type: "text_delta",
						contentIndex: blockIndex(),
						delta: textDelta,
						partial: output,
					});
					continue;
				}

				if (item.type === "thinking") {
					const deltaText = (item.thinking ?? [])
						.map((part) => part.text ?? "")
						.filter((text) => text.length > 0)
						.join("");
					const thinkingDelta = sanitizeSurrogates(deltaText);
					if (!thinkingDelta) continue;
					if (!currentBlock || currentBlock.type !== "thinking") {
						finishCurrentBlock(currentBlock);
						currentBlock = { type: "thinking", thinking: "" };
						output.content.push(currentBlock);
						stream.push({ type: "thinking_start", contentIndex: blockIndex(), partial: output });
					}
					currentBlock.thinking += thinkingDelta;
					stream.push({
						type: "thinking_delta",
						contentIndex: blockIndex(),
						delta: thinkingDelta,
						partial: output,
					});
					continue;
				}

				if (item.type === "text") {
					const textDelta = sanitizeSurrogates(item.text ?? "");
					if (!textDelta) continue;
					if (!currentBlock || currentBlock.type !== "text") {
						finishCurrentBlock(currentBlock);
						currentBlock = { type: "text", text: "" };
						output.content.push(currentBlock);
						stream.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
					}
					currentBlock.text += textDelta;
					stream.push({
						type: "text_delta",
						contentIndex: blockIndex(),
						delta: textDelta,
						partial: output,
					});
				}
			}
		}

		const toolCalls = delta.tool_calls || [];
		let anonymousPosition = 0;
		for (const toolCall of toolCalls) {
			if (currentBlock) {
				finishCurrentBlock(currentBlock);
				currentBlock = null;
			}
			const hasExplicitId = Boolean(toolCall.id && toolCall.id !== "null");
			const anonymousSlot = !hasExplicitId && toolCall.index === undefined ? anonymousPosition++ : undefined;
			const lookupKey = anonymousSlot === undefined ? (toolCall.index ?? toolCall.id!) : undefined;
			let open: { contentIndex: number; arguments: ToolCallArgumentsStream } | undefined;

			if (anonymousSlot !== undefined) {
				const existing = anonymousToolCallsByPosition.get(anonymousSlot);
				const existingBlock = existing ? (output.content[existing.contentIndex] as ToolCall) : undefined;
				// Continue the open anonymous slot for argument-only deltas or when a late name completes an unnamed slot.
				if (existing && (!toolCall.function.name || existingBlock?.name === "")) {
					open = existing;
				}
			} else {
				open = toolCallsByKey.get(lookupKey!);
			}

			if (!open) {
				let callId: string;
				if (hasExplicitId) {
					callId = toolCall.id!;
					usedToolCallIds.add(callId);
				} else {
					callId = allocateSyntheticToolCallId(toolCall.index);
				}
				output.content.push({
					type: "toolCall",
					id: callId,
					name: toolCall.function.name ?? "",
					arguments: {},
				});
				open = { contentIndex: output.content.length - 1, arguments: new ToolCallArgumentsStream() };
				toolCallsByKey.set(lookupKey ?? callId, open);
				if (anonymousSlot !== undefined) {
					anonymousToolCallsByPosition.set(anonymousSlot, open);
				}
				stream.push({ type: "toolcall_start", contentIndex: open.contentIndex, partial: output });
			}

			const block = output.content[open.contentIndex] as ToolCall;
			if (block.name === "" && toolCall.function.name) {
				block.name = toolCall.function.name;
			}
			const argsDelta = serializeMistralToolArgumentsDelta(toolCall.function.arguments);
			if (argsDelta !== undefined) {
				block.arguments = open.arguments.append(argsDelta);
				stream.push({
					type: "toolcall_delta",
					contentIndex: open.contentIndex,
					delta: argsDelta,
					partial: output,
				});
			}
		}
	}

	finishCurrentBlock(currentBlock);
	for (const open of toolCallsByKey.values()) {
		const block = output.content[open.contentIndex] as ToolCall;
		Object.assign(block, open.arguments.finish());
		stream.push({
			type: "toolcall_end",
			contentIndex: open.contentIndex,
			toolCall: block,
			partial: output,
		});
	}
}

function serializeMistralToolArgumentsDelta(rawArgs: unknown): string | undefined {
	if (typeof rawArgs === "string") {
		return rawArgs.length > 0 ? rawArgs : undefined;
	}
	if (rawArgs === null || rawArgs === undefined) {
		return undefined;
	}
	// Mistral's opening tool_calls chunk sends `arguments: {}` before streaming JSON text deltas.
	if (isMistralRecord(rawArgs) && Object.keys(rawArgs).length === 0) {
		return undefined;
	}
	return JSON.stringify(rawArgs);
}

function toFunctionTools(tools: Tool[], supportsStrictMode: boolean): MistralFunctionTool[] {
	return tools.map((tool) => {
		const { parameters, strict } = resolveJsonSchemaTool(tool, supportsStrictMode);
		return {
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: stripSymbolKeys(parameters) as Record<string, unknown>,
				strict: strict ?? false,
			},
		};
	});
}

function stripSymbolKeys(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => stripSymbolKeys(item));
	}

	if (value && typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			result[key] = stripSymbolKeys(entry);
		}
		return result;
	}

	return value;
}

function inputChunks(content: InputContent[], role: "user" | "toolResult"): MistralContentChunk[] {
	return withoutVideo(withoutAudio(content, role), role).map((item): MistralContentChunk => {
		if (item.type === "text") return { type: "text", text: sanitizeSurrogates(item.text) };
		if (item.type === "image") return { type: "image_url", imageUrl: `data:${item.mimeType};base64,${item.data}` };
		// https://docs.mistral.ai/studio/document-processing/document-qna
		if (item.data === undefined) return documentOmission(role, "requires inline document data");
		return {
			type: "document_url",
			documentName: documentFilename(item.filename),
			documentUrl: `data:${item.mimeType};base64,${item.data}`,
		};
	});
}

function toChatMessages(messages: Message[]): MistralChatMessage[] {
	const result: MistralChatMessage[] = [];
	let leading = true;

	for (const [index, msg] of messages.entries()) {
		if (msg.role === "system") {
			const text = index === 0 ? getSystemMessageText(msg) : renderSystemMessageUpdate(msg);
			if (text.length > 0) {
				const content = sanitizeSurrogates(text);
				result.push(
					leading
						? { role: "system", content }
						: { role: "user", content: `<system_update>\n${content}\n</system_update>` },
				);
			}
			continue;
		}
		leading = false;

		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				result.push({ role: "user", content: sanitizeSurrogates(msg.content) });
				continue;
			}
			const content = inputChunks(msg.content, msg.role);
			if (content.length > 0) result.push({ role: "user", content });
			continue;
		}

		if (msg.role === "assistant") {
			const contentParts: MistralContentChunk[] = [];
			const toolCalls: MistralRequestToolCall[] = [];

			for (const block of msg.content) {
				if (block.type === "text") {
					if (block.text.trim().length > 0) {
						contentParts.push({ type: "text", text: sanitizeSurrogates(block.text) });
					}
					continue;
				}
				if (block.type === "thinking") {
					if (block.thinking.trim().length > 0) {
						contentParts.push({
							type: "thinking",
							thinking: [{ type: "text", text: sanitizeSurrogates(block.thinking) }],
						});
					}
					continue;
				}
				toolCalls.push({
					id: block.id,
					type: "function",
					function: { name: block.name, arguments: JSON.stringify(block.arguments || {}) },
					index: toolCalls.length,
				});
			}

			const assistantMessage: MistralChatMessage = { role: "assistant", prefix: false };
			if (contentParts.length > 0) assistantMessage.content = contentParts;
			if (toolCalls.length > 0) assistantMessage.toolCalls = toolCalls;
			if (contentParts.length > 0 || toolCalls.length > 0) result.push(assistantMessage);
			continue;
		}

		result.push({
			role: "tool",
			toolCallId: msg.toolCallId,
			name: msg.toolName,
			content: toolResultChunks(inputChunks(msg.content, msg.role), msg.isError),
		});
	}

	return result;
}

function toolResultChunks(chunks: MistralContentChunk[], isError: boolean): MistralContentChunk[] {
	if (chunks.some((chunk) => chunk.type === "document_url")) {
		if (isError) chunks.unshift({ type: "text", text: "[tool error]" });
		return chunks;
	}

	// Preserve the cached wire layout of earlier text and image results.
	const images = chunks.filter((chunk) => chunk.type === "image_url");
	const text = chunks
		.filter((chunk) => chunk.type === "text")
		.map((chunk) => chunk.text)
		.join("\n")
		.trim();
	const output = text || (images.length ? "(see attached image)" : "(no tool output)");
	return [{ type: "text", text: isError ? `[tool error] ${output}` : output }, ...images];
}

function mapToolChoice(
	choice: MistralOptions["toolChoice"],
): "auto" | "none" | "any" | "required" | { type: "function"; function: { name: string } } | undefined {
	if (!choice) return undefined;
	if (choice === "auto" || choice === "none" || choice === "any" || choice === "required") {
		return choice;
	}
	return {
		type: "function",
		function: { name: choice.function.name },
	};
}

function mapChatStopReason(reason: string | null): { stopReason: StopReason; errorMessage?: string } {
	if (reason === null) return { stopReason: "stop" };
	switch (reason) {
		case "stop":
			return { stopReason: "stop" };
		case "length":
		case "model_length":
			return { stopReason: "length" };
		case "tool_calls":
			return { stopReason: "toolUse" };
		default:
			return { stopReason: "error", errorMessage: `Provider stopped with: ${reason}` };
	}
}
