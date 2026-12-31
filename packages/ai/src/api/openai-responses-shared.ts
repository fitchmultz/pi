import type OpenAI from "openai";
import type {
	Tool as OpenAITool,
	Response,
	ResponseClientVideoReference,
	ResponseConfigurationUpdateItemParam,
	ResponseCreateParamsStreaming,
	ResponseCustomToolCallOutput,
	ResponseFailedEvent,
	ResponseInput,
	ResponseInputAudioURL,
	ResponseInputFile,
	ResponseInputImage,
	ResponseInputItem,
	ResponseInputText,
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseReasoningItem,
	ResponseStreamEvent,
	ResponseToolSearchOutputItemParam,
} from "openai/resources/responses/responses.js";
import {
	calculateCost,
	getMidConvoToolSupport,
	type MidConvoToolSupportCompat,
	OPENAI_PERSISTENT_DEADLINE,
	persistentHistory,
	supportsPersistentMode,
} from "../models.ts";
import { wroteProviderSummary } from "../provider-summary.ts";
import type {
	Api,
	AssistantMessage,
	InputContent,
	JsonObject,
	Message,
	Model,
	OpenAIResponsesReplay,
	PersistentOptions,
	ProviderSummary,
	ProviderSummaryScope,
	StopReason,
	StreamOptions,
	SystemMessage,
	TextContent,
	TextSignatureV1,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	TranscriptContext,
	Usage,
} from "../types.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { getProviderErrorCode, providerRetryDisabled } from "../utils/error-body.ts";
import { budgetTranscript } from "../utils/estimate.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { Cyrb64Hasher, shortHash } from "../utils/hash.ts";
import {
	getRecordedVideoCall,
	isVideoCallName,
	parseVideoJsonObject,
	parseVideoReadMedia,
	RESPONSES_AUDIO_SAMPLES,
	responsesAudioPrefix,
	responsesAudioRequestBudget,
	responsesAudioRequestOmissionText,
	responsesAudioSamples,
	type VideoCallItem,
	type VideoCallName,
} from "../utils/media.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";
import {
	contentText,
	getSystemMessageText,
	renderSystemMessageUpdate,
	renderToolRemovalNotice,
} from "../utils/text.ts";
import {
	getInitialSystemMessage,
	resolveTranscript,
	resolveTranscriptTools,
	type TranscriptToolSupport,
} from "../utils/transcript.ts";
import {
	getProviderSummaryBoundary,
	mayReplayResponsesVideoAudio,
	transformMessages,
	videoOmission,
} from "../utils/transform-messages.ts";
import {
	appendGrammarToolInputJsonDelta,
	closeGrammarToolInputJson,
	type GrammarToolInputJsonBuffer,
	getGrammarToolInput,
	resolveGrammarConstrainedSampling,
	resolveJsonSchemaTool,
} from "./constrained-sampling.ts";
import { withoutInheritedOpenAILongContextTier } from "./openai-catalog.ts";
import { openAIFile } from "./openai-file.ts";

export { OPENAI_RESPONSES_CLIENT_VIDEO_TOOL_NAMES } from "../utils/media.ts";

// =============================================================================
// Utilities
// =============================================================================

export const OPENAI_RESPONSES_TOOL_CALL_PROVIDERS: ReadonlySet<string> = new Set([
	"openai",
	"openai-codex",
	"opencode",
	"cloudflare-ai-gateway",
	"azure",
	"zai",
]);

export type PersistentRoute = "hosted" | "disabled" | "update";

/** Resolve the clock and its declarations before the adapter projects the transcript. */
export function prepareResponsesOptions<T extends StreamOptions & PersistentOptions>(
	options: T | undefined,
	context: TranscriptContext,
	signIn: boolean,
): T | undefined {
	if (!options?.preparePersistent || options.cacheWarm) return options;
	return {
		...options,
		preparePersistent: undefined,
		renewPersistentDeadline: options.preparePersistent(signIn, context),
	};
}

/** A hosted clock belongs to the entire public Responses window, including compaction.
 * Sign in with ChatGPT rejects both hosted clocks and configuration_update.
 */
export function resolveResponsesReasoning(
	model: Model<"openai-responses" | "azure-openai-responses">,
	context: TranscriptContext,
	options:
		| (StreamOptions &
				PersistentOptions & { reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" })
		| undefined,
	signIn: boolean,
): {
	persistentRoute?: PersistentRoute;
	configurationUpdateEffort?: string;
	metadata: Pick<AssistantMessage, "persistent" | "providerThinkingLevel">;
} {
	if (!options?.cacheWarm && supportsPersistentMode(model)) {
		const history = signIn ? undefined : persistentHistory(model, context.messages);
		if (history === "hosted" || (history === "fresh" && options?.persistent)) {
			return { persistentRoute: "hosted", metadata: { persistent: true, providerThinkingLevel: "persistent" } };
		}
		if (options?.persistent) {
			const update = !signIn && model.compat?.supportsMidConvoEffort;
			return {
				persistentRoute: update ? "update" : "disabled",
				configurationUpdateEffort: update ? "disabled" : undefined,
				metadata: { persistent: true, providerThinkingLevel: "disabled" },
			};
		}
	}
	const level = options?.reasoningEffort;
	if (!level || !model.compat?.supportsMidConvoEffort || signIn) return { metadata: {} };
	const effort = model.thinkingLevelMap?.[level] ?? level;
	return { configurationUpdateEffort: effort, metadata: { providerThinkingLevel: effort } };
}

function persistentRenewal(): ResponseConfigurationUpdateItemParam {
	return {
		type: "configuration_update",
		reasoning: { experimental: { persistent: { deadline: OPENAI_PERSISTENT_DEADLINE } } },
	};
}

export function applyPersistentReasoning(
	params: ResponseCreateParamsStreaming,
	input: ResponseInput,
	route: PersistentRoute,
	options?: PersistentOptions & { reasoningSummary?: "auto" | "concise" | "detailed" | null },
): void {
	const summary = options?.reasoningSummary === undefined ? "auto" : options.reasoningSummary;
	params.include = ["reasoning.encrypted_content"];
	if (route === "hosted") {
		const experimental = { persistent: { deadline: OPENAI_PERSISTENT_DEADLINE } };
		params.reasoning = { experimental, ...(summary ? { summary } : {}) };
		// A shallow sampling override can supply an array shared by other sessions.
		if (!params.tools?.some((tool) => tool.type === "clock"))
			params.tools = [...(params.tools ?? []), { type: "clock" }];
		if (options?.renewPersistentDeadline) input.push(persistentRenewal());
	} else {
		// Transports without effort updates use request-level disabled, outside the public SDK enum.
		const effort = route === "update" ? OPENAI_CONFIGURATION_UPDATE_REQUEST_EFFORT : "disabled";
		params.reasoning = {
			effort: effort as NonNullable<typeof params.reasoning>["effort"],
			...(summary ? { summary } : {}),
		};
	}
}

/** Fixed `reasoning.effort` while `configuration_update` items carry the effective thinking level. */
export const OPENAI_CONFIGURATION_UPDATE_REQUEST_EFFORT = "medium";

function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
	const payload: TextSignatureV1 = { v: 1, id };
	if (phase) payload.phase = phase;
	return JSON.stringify(payload);
}

function parseTextSignature(
	signature: string | undefined,
): { id: string; phase?: TextSignatureV1["phase"] } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature) as Partial<TextSignatureV1>;
			if (parsed.v === 1 && typeof parsed.id === "string") {
				if (parsed.phase === "commentary" || parsed.phase === "final_answer") {
					return { id: parsed.id, phase: parsed.phase };
				}
				return { id: parsed.id };
			}
		} catch {
			// Fall through to legacy plain-string handling.
		}
	}
	return { id: signature };
}

function replayMessageText(
	text: string,
	shape: NonNullable<OpenAIResponsesReplay["messages"]>[number] | undefined,
): Pick<ResponseOutputMessage, "status" | "content"> {
	if (!shape || shape.textHash !== shortHash(text)) {
		return {
			status: "completed",
			content: [{ type: "output_text", text: sanitizeSurrogates(text), annotations: [] }],
		};
	}

	let offset = 0;
	const content = shape.parts.map((part): ResponseOutputMessage["content"][number] => {
		const value = sanitizeSurrogates(text.slice(offset, offset + part.length));
		offset += part.length;
		return part.type === "refusal"
			? { type: "refusal", refusal: value }
			: { type: "output_text", text: value, annotations: part.annotations };
	});
	return { status: shape.status, content };
}

type VideoCallOutputItem = { execution: "client"; call_id: string; output: string | JsonObject } & (
	| { type: "video_metadata_call_output" }
	| { type: "video_read_call_output"; status: "completed" }
);

function isVideoCallItem(item: ResponseOutputItem | VideoCallItem): item is VideoCallItem {
	return isVideoCallName(item.type);
}

// ResponseVideoReadCall can omit execution; replay requires it. Normalize both streaming events
// so an in-progress read keeps its place among parallel calls, without claiming a hosted file.
function normalizeVideoRead(item: ResponseOutputItem): ResponseOutputItem {
	if (item.type === "video_read_call" && item.execution == null && item.video_id && item.file_id == null) {
		return { ...item, execution: "client" };
	}
	return item;
}

function videoCallArguments(name: VideoCallName, payload: JsonObject): JsonObject {
	const { video_id, start_seconds, end_seconds, modalities, frames, compression } = payload;
	if (name === "video_metadata_call") return { video_id };
	return {
		video_id,
		start_seconds,
		end_seconds,
		modalities,
		...(frames !== undefined ? { frames } : {}),
		...(compression !== undefined ? { compression } : {}),
	};
}

function convertVideoCallOutput(name: VideoCallName, callId: string, result: ToolResultMessage): VideoCallOutputItem {
	const text = contentText(result.content);
	if (name === "video_metadata_call") {
		return {
			type: "video_metadata_call_output",
			execution: "client",
			call_id: callId,
			output: (result.isError ? undefined : parseVideoJsonObject(text)) ?? sanitizeSurrogates(text),
		};
	}
	return {
		type: "video_read_call_output",
		execution: "client",
		status: "completed",
		call_id: callId,
		output: (result.isError ? undefined : parseVideoReadMedia(text)) ?? sanitizeSurrogates(text),
	};
}

type InputPart = ResponseInputText | ResponseInputImage | ResponseInputAudioURL | ResponseInputFile;

// The SDK accepts audio in user messages but still narrows both tool output arrays.
type MediaToolOutput = Omit<ResponseInputItem.FunctionCallOutput | ResponseCustomToolCallOutput, "output"> & {
	output: string | InputPart[];
};

type ResponsesAudioParts = { field: "content" | "output"; parts: readonly unknown[] };

// Payload hooks can replace the input. Classify only the known user and tool audio slots.
function responsesAudioParts(item: ResponseInputItem): ResponsesAudioParts | undefined {
	if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
		const { output } = item as MediaToolOutput;
		return Array.isArray(output) ? { field: "output", parts: output } : undefined;
	}
	if (
		typeof item === "object" &&
		item !== null &&
		(item.type === undefined || item.type === "message") &&
		"role" in item &&
		item.role === "user" &&
		Array.isArray(item.content)
	) {
		return { field: "content", parts: item.content };
	}
}

function isInlineResponsesAudio(part: unknown): part is ResponseInputAudioURL {
	return (
		typeof part === "object" &&
		part !== null &&
		"type" in part &&
		part.type === "input_audio" &&
		"audio_url" in part &&
		typeof part.audio_url === "string" &&
		part.audio_url.startsWith("data:")
	);
}

type ResponsesAudioMeasurements = Map<ResponseInputAudioURL, { url: string; samples: number | undefined }>;

/** Charge standalone recordings and freshly decoded video soundtracks against the same request. */
function fitResponsesAudioInput(input: ResponseInput, audioSamples: ResponsesAudioMeasurements | undefined) {
	const fits = responsesAudioRequestBudget();
	let samplesByUrl: Map<string, number | undefined> | undefined;
	const measuredSamples = (part: ResponseInputAudioURL): number | undefined => {
		const measurement = audioSamples?.get(part);
		if (measurement?.url === part.audio_url) return measurement.samples;
		// A hook can clone an item. Hash URLs only when object identity no longer suffices.
		if (!samplesByUrl) {
			samplesByUrl = new Map();
			for (const { url, samples } of audioSamples?.values() ?? []) {
				// Different measurements for identical URLs cannot distinguish cloned occurrences.
				samplesByUrl.set(url, samplesByUrl.has(url) && samplesByUrl.get(url) !== samples ? undefined : samples);
			}
		}
		return samplesByUrl.get(part.audio_url);
	};
	let updated: ResponseInput | undefined;
	for (let index = input.length - 1; index >= 0; index--) {
		const item = input[index];
		if (
			item?.type === "video_read_call_output" &&
			item.execution === "client" &&
			item.output &&
			typeof item.output !== "string"
		) {
			const measured = item.output.audio as { [RESPONSES_AUDIO_SAMPLES]?: number } | null | undefined;
			if (!fits(measured?.[RESPONSES_AUDIO_SAMPLES])) {
				const { audio: _audio, ...visuals } = item.output;
				const output = visuals.frames?.length ? visuals : responsesAudioRequestOmissionText("toolResult");
				updated ??= input.slice();
				updated[index] = { ...item, output };
			}
			continue;
		}
		if (!audioSamples) continue;
		const slot = responsesAudioParts(item);
		if (!slot) continue;
		const { field, parts } = slot;
		let content: unknown[] | undefined;
		for (let offset = parts.length - 1; offset >= 0; offset--) {
			const part = parts[offset];
			if (!isInlineResponsesAudio(part) || fits(measuredSamples(part))) continue;
			content ??= parts.slice();
			content[offset] = {
				type: "input_text",
				text: responsesAudioRequestOmissionText(field === "output" ? "toolResult" : "user"),
			};
		}
		if (content) {
			updated ??= input.slice();
			updated[index] = { ...item, [field]: content };
		}
	}
	return updated ?? input;
}

/** Replace old inline audio in the sent payload without changing its message or tool output layout. */
export function omitOldResponsesInlineAudio(
	input: ResponseInput | undefined,
	keep: "all-but-oldest" | "newest",
): ResponseInput | undefined {
	if (!Array.isArray(input)) return undefined;
	const audioItems: {
		itemIndex: number;
		field: "content" | "output";
		parts: readonly unknown[];
		clips: number[];
	}[] = [];
	let clipCount = 0;
	for (const [itemIndex, item] of input.entries()) {
		const slot = responsesAudioParts(item);
		if (!slot) continue;
		const { field, parts } = slot;
		const clips: number[] = [];
		for (const [index, part] of parts.entries()) {
			if (isInlineResponsesAudio(part)) clips.push(index);
		}
		if (clips.length === 0) continue;
		audioItems.push({ itemIndex, field, parts, clips });
		clipCount += clips.length;
	}
	if (clipCount < 2) return undefined;

	const trimmed = input.slice();
	let remaining = keep === "newest" ? clipCount - 1 : 1;
	for (const { itemIndex, field, parts, clips } of audioItems) {
		const content = parts.slice();
		const role = field === "output" ? "toolResult" : "user";
		for (const index of clips) {
			content[index] = { type: "input_text", text: responsesAudioRequestOmissionText(role) };
			if (--remaining === 0) break;
		}
		trimmed[itemIndex] = { ...trimmed[itemIndex], [field]: content };
		if (remaining === 0) break;
	}
	return trimmed;
}

type RecordAudioDuration = (part: ResponseInputAudioURL, durationSec: number | undefined) => void;

function convertInputPart(
	block: InputContent,
	videoIds: Set<string>,
	role: "user" | "toolResult",
	recordAudioDuration?: RecordAudioDuration,
): InputPart | ResponseClientVideoReference {
	if (block.type === "text") return { type: "input_text", text: sanitizeSurrogates(block.text) };
	if (block.type === "audio") {
		const part = { type: "input_audio", audio_url: responsesAudioPrefix(block.mimeType) + block.data } as const;
		recordAudioDuration?.(part, block.durationSec);
		return part;
	}
	if (block.type === "document") {
		const part = openAIFile(block, role);
		return part.type === "file" ? { type: "input_file", ...part.file } : { type: "input_text", text: part.text };
	}
	if (block.type === "video") {
		if (block.source?.kind !== "client") {
			return { type: "input_text", text: videoOmission(role, "requires a client video reference").text };
		}
		const { videoId } = block.source;
		// ResponseClientVideoReference limits selectors to 1–64 UTF-8 bytes, not JS code units.
		if (!videoId || new TextEncoder().encode(videoId).byteLength > 64) {
			return { type: "input_text", text: videoOmission(role, "video ID must be 1–64 UTF-8 bytes").text };
		}
		// Responses rejects a second introduction of the same selector, even in a later message.
		if (videoIds.has(videoId)) return { type: "input_text", text: `Previously attached video ${videoId}` };
		videoIds.add(videoId);
		return { type: "input_video_reference", execution: "client", video_id: videoId };
	}
	return { type: "input_image", detail: "auto", image_url: `data:${block.mimeType};base64,${block.data}` };
}

function convertToolResultOutput(
	content: readonly InputContent[],
	videoIds: Set<string>,
	recordAudioDuration: RecordAudioDuration | undefined,
): { output: string | InputPart[]; videos?: ResponseClientVideoReference[] } {
	if (content.every((block) => block.type === "text")) {
		const text = sanitizeSurrogates(contentText(content));
		return { output: text.trim() ? text : "(no tool output)" };
	}

	// Join adjacent text as on prior requests, but never move a caption across media.
	const output: InputPart[] = [];
	let videos: ResponseClientVideoReference[] | undefined;
	const parts: string[] = [];
	const flushText = () => {
		if (parts.length === 0) return;
		const text = sanitizeSurrogates(parts.join("\n"));
		if (text.trim()) output.push({ type: "input_text", text });
		parts.length = 0;
	};
	for (const block of content) {
		if (block.type === "text") {
			parts.push(block.text);
			continue;
		}
		const part = convertInputPart(block, videoIds, "toolResult", recordAudioDuration);
		// Only a user message can introduce video. Keep a label in place among the other outputs.
		if (part.type === "input_video_reference") {
			videos ??= [];
			videos.push(part);
			parts.push(`Attached video ${part.video_id}`);
		} else if (part.type === "input_text") {
			parts.push(part.text);
		} else {
			flushText();
			output.push(part);
		}
	}
	if (output.length === 0) return { output: sanitizeSurrogates(parts.join("\n")), videos };
	flushText();
	return { output, videos };
}

export interface OpenAIResponsesStreamOptions {
	/** Preserve signed wire details when a successor may be created without a new request. */
	steering?: boolean;
	onProviderStreamEvent?: StreamOptions["onProviderStreamEvent"];
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	resolveServiceTier?: (
		responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
		requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => ResponseCreateParamsStreaming["service_tier"] | undefined;
	applyServiceTierPricing?: (
		usage: Usage,
		serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => void;
	/** Strip OpenAI's inherited >272K long-context surcharge while preserving explicit custom tiers. */
	ignoreDefaultLongContextTier?: boolean;
	/** Lazily computes non-reasoning prefix hashes for replayed reasoning items when `prefix_mismatch` is reported. */
	getReasoningPrefixHashes?: () => ReadonlyMap<string, string>;
	/** Builds the error thrown for a `response.failed` event, after its usage is recorded. Default: a plain `Error`. */
	failedResponseError?: (event: ResponseFailedEvent) => Error;
}

/** The provider summary record on the leading system message, if this model wrote it. */
export function getOpenAIProviderSummary(
	model: Model<Api>,
	messages: TranscriptContext["messages"],
): ProviderSummary | undefined {
	const summary = getInitialSystemMessage(messages)?.providerSummary;
	return summary && wroteProviderSummary(model, summary) ? summary : undefined;
}

/** The opaque compaction item on the leading system message, if this model wrote it. */
export function getOpenAIProviderSummaryBlock(
	model: Model<Api>,
	messages: TranscriptContext["messages"],
): JsonObject | undefined {
	return getOpenAIProviderSummary(model, messages)?.block;
}

/**
 * Resolve transcript system messages for OpenAI Responses. When a leading system message carries
 * a `providerSummary` block written by this model and mid-conversation system messages are enabled,
 * leave leading tool updates unfolded so the leading tool list stays unchanged.
 */
export function resolveOpenAIResponsesContext(
	model: Model<Api>,
	context: TranscriptContext,
	supportsMidConvoSystemMessages: boolean | undefined,
): TranscriptContext {
	if (supportsMidConvoSystemMessages && supportsPersistentMode(model)) context = omitWithdrawnClock(context);
	if (supportsMidConvoSystemMessages && getOpenAIProviderSummaryBlock(model, context.messages) !== undefined) {
		return context;
	}
	return resolveTranscript(context, supportsMidConvoSystemMessages);
}

export function responsesBudgetTranscript(
	model: Model<Api>,
	context: TranscriptContext,
	compat: MidConvoToolSupportCompat | undefined,
): readonly Message[] {
	return budgetTranscript(
		resolveOpenAIResponsesContext(model, context, compat?.supportsMidConvoSystemMessages),
		getMidConvoToolSupport(model, compat),
	);
}

/** A mode turned on and back off before any reply must not declare a clock on the wire.
 * Apply the same fold on full replay, never across an assistant's signed prefix. */
function omitWithdrawnClock(context: TranscriptContext): TranscriptContext {
	let messages = context.messages;
	let pending: { index: number; message: SystemMessage } | undefined;
	let active = false;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "assistant") {
			if (pending) active = true;
			pending = undefined;
		}
		if (message.role !== "system" || message.sections?.persistent_mode === undefined) continue;
		if (message.sections.persistent_mode !== null) {
			pending = { index, message };
			continue;
		}
		if (pending) {
			if (messages === context.messages) messages = messages.slice();
			const before = pending.message;
			const cancelClock =
				before.toolsAdded?.some((t) => t.name === "clock") && message.toolsRemoved?.some((t) => t.name === "clock");
			const { persistent_mode: _old, ...sections } = before.sections ?? {};
			messages[pending.index] = {
				...before,
				sections,
				...(cancelClock ? { toolsAdded: before.toolsAdded?.filter((t) => t.name !== "clock") } : {}),
			};
			const { persistent_mode: _off, ...rest } = message.sections;
			messages[index] = {
				...message,
				sections: active ? message.sections : rest,
				...(cancelClock ? { toolsRemoved: message.toolsRemoved?.filter((t) => t.name !== "clock") } : {}),
			};
		}
		pending = undefined;
		active = false;
	}
	return messages === context.messages ? context : { ...context, messages };
}

export interface ConvertResponsesMessagesOptions {
	/** A WebSocket baseline includes hosted output but not the renewal that requested it. */
	hostedClock?: boolean | "output";
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	/** Whether later system messages are sent in place; otherwise they are folded into the leading prompt. */
	supportsMidConvoSystemMessages?: boolean;
	/** Pre-resolved mid-conversation tool support from `getMidConvoToolSupport()`. Defaults to `"none"`. */
	toolSupport?: TranscriptToolSupport;
	toolOptions?: ConvertResponsesToolsOptions;
	/**
	 * Effort for the reply being generated. When set, the thinking level is sent as
	 * configuration_update items instead of a changing reasoning.effort, which would invalidate the
	 * prompt cache. Each item sets the effort from that point on: one goes before every earlier
	 * reply with the level recorded on it (`providerThinkingLevel`), and one with this effort goes
	 * at the end. Earlier input therefore never changes. OpenAI documents the item before user
	 * messages only. After tool results it was verified on gpt-6-luna (October 2026) to be accepted
	 * and to apply to the next reply.
	 */
	configurationUpdateEffort?: string;
	/** Opaque OpenAI `compaction` item returned by an earlier `compaction_trigger` request. */
	summaryBlock?: JsonObject;
	/** Window blocks follow the retained tail instead of preceding it. */
	summaryScope?: ProviderSummaryScope;
	/** Append `{ type: "compaction_trigger" }` as the final input item to request a provider summary block. */
	compactionTrigger?: boolean;
}

export interface ConvertResponsesToolsOptions {
	strict?: boolean | null;
	supportsStrictMode?: boolean;
	supportsOpenAIGrammarTools?: boolean;
	toolSearchResult?: boolean;
}

// =============================================================================
// Message conversion
// =============================================================================

/**
 * Precedes every additional_tools item after the first. Without it, models read the latest item as
 * the complete tool set once a removal was announced; Codex precedes its incremental tool batches
 * with the same guidance. Restating the tools that are still unavailable keeps smaller models
 * (gpt-5.6-luna, gpt-6-luna) from calling them again after later loads (verified October 2026).
 */
function renderIncrementalToolsNotice(unavailable: ReadonlySet<string>): string {
	const notice =
		"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.";
	return unavailable.size > 0 ? `${notice}\nStill unavailable: ${[...unavailable].join(", ")}.` : notice;
}

/** Render input items for replay, as used by Codex WebSocket continuation. Use `prepareResponsesPrompt` to build a request. */
export function convertResponsesMessages<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions,
): ResponseInput {
	const { input, removedReasoning, audioSamples } = renderResponsesTranscript(
		model,
		context,
		allowedToolCallProviders,
		options,
	);
	return filterRejectedReasoning(audioSamples ? fitResponsesAudioInput(input, audioSamples) : input, removedReasoning);
}

/** Place transcript-derived declarations and effort changes consistently in input and top-level request fields. */
export function prepareResponsesPrompt<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions & { effortBaseline?: "initial" },
) {
	const {
		input,
		requestTools,
		requestEffortBaseline,
		interleavedToolOutputs,
		removedReasoning,
		hasVideos,
		hasVideoCalls,
		audioSamples,
	} = renderResponsesTranscript(model, context, allowedToolCallProviders, options);
	const tools: OpenAITool[] = convertResponsesTools(requestTools, options?.toolOptions);
	if (hasVideos) tools.push({ type: "video_read", execution: "client" });
	const filterKnownRejectedReasoning = (input: ResponseInput) => filterRejectedReasoning(input, removedReasoning);
	return {
		input,
		requestTools: tools,
		hasVideos,
		requestEffortBaseline,
		interleavedToolOutputs,
		filterKnownRejectedReasoning,
		// A hook can both invalidate a previously good prefix and restore a previously rejected one.
		// Keep all candidates until it has finished, even when it replaces the whole payload.
		async finalizePayload<T extends { input?: ResponseInput | string }>(
			original: T,
			onPayload: StreamOptions["onPayload"],
		): Promise<T> {
			const replacement = await onPayload?.(original, model);
			const payload = replacement === undefined ? original : (replacement as T);
			if ((!removedReasoning && !hasVideoCalls && !audioSamples) || !Array.isArray(payload.input)) return payload;
			const replay = hasVideoCalls ? filterUnusableVideoCalls(payload.input) : payload.input;
			const fitted = hasVideoCalls || audioSamples ? fitResponsesAudioInput(replay, audioSamples) : replay;
			const filtered = filterKnownRejectedReasoning(fitted);
			return filtered === payload.input ? payload : { ...payload, input: filtered };
		},
	};
}

// Check the full request after hooks can add references, before WebSocket continuation strips the prefix.
// Compaction or a missing file may leave a call without its source. Client metadata cannot be a diagnostic.
function filterUnusableVideoCalls(input: ResponseInput): ResponseInput {
	const sources = new Set<string>();
	const omitted = new Set<string>();
	for (const item of input) {
		if ("role" in item && item.role === "user" && typeof item.content !== "string") {
			for (const part of item.content) {
				if (part.type === "input_video_reference" && part.execution === "client") sources.add(part.video_id);
			}
		} else if (item.type === "video_metadata_call" || item.type === "video_read_call") {
			if (item.execution === "client" && !sources.has(item.video_id ?? "")) omitted.add(item.call_id);
		} else if (
			item.type === "video_metadata_call_output" &&
			item.execution === "client" &&
			typeof item.output === "string"
		) {
			omitted.add(item.call_id);
		}
	}
	if (!omitted.size) return input;
	return input.filter((item) => {
		switch (item.type) {
			case "video_metadata_call":
			case "video_metadata_call_output":
			case "video_read_call":
			case "video_read_call_output":
				return !omitted.has(item.call_id);
			default:
				return true;
		}
	});
}

function isReasoningInputItem(item: unknown): item is { type: "reasoning"; id?: unknown } {
	return typeof item === "object" && item !== null && (item as { type?: unknown }).type === "reasoning";
}

/**
 * Compute the non-reasoning prefix hash preceding each replayed `reasoning` item in `input` in a single O(N) pass.
 * Excluding reasoning items from the hashed prefix ensures that evicting one dead reasoning item
 * does not perturb the prefix hashes of later dead reasoning items in the same request.
 */
export function computeReasoningPrefixHashes(input: ResponseInput | string | undefined): ReadonlyMap<string, string> {
	const hashes = new Map<string, string>();
	if (!Array.isArray(input)) return hashes;
	const rolling = new Cyrb64Hasher();
	for (const item of input) {
		if (isReasoningInputItem(item)) {
			if (typeof item.id === "string" && item.id.length > 0) {
				hashes.set(item.id, rolling.shortHash());
			}
		} else {
			rolling.updateFramed(JSON.stringify(item));
		}
	}
	return hashes;
}

type PrefixMismatchRejection = {
	/** Specific non-reasoning prefix hashes under which OpenAI rejected this reasoning ID. */
	prefixHashes: Set<string>;
	/** Legacy diagnostic from before prefix hashes were recorded; only applies under a compaction summaryBlock. */
	legacyCompactionOnly: boolean;
};

function filterRejectedReasoning(
	input: ResponseInput,
	removed: ReadonlyMap<string, PrefixMismatchRejection> | undefined,
): ResponseInput {
	if (!removed) return input;
	const prefixes = computeReasoningPrefixHashes(input);
	const filtered = input.filter((item) => {
		if (!isReasoningInputItem(item) || typeof item.id !== "string") return true;
		const prefix = prefixes.get(item.id);
		return prefix === undefined || !removed.get(item.id)?.prefixHashes.has(prefix);
	});
	return filtered.length === input.length ? input : filtered;
}

function hasSignedReasoning(message: AssistantMessage): boolean {
	return message.content.some(
		(block) =>
			block.type === "thinking" &&
			block.thinkingSignature &&
			(JSON.parse(block.thinkingSignature) as ResponseReasoningItem).encrypted_content,
	);
}

/** Bind the newly interleaved results only when this reply signed their prefix. */
export function recordSignedToolOutputs(message: AssistantMessage, interleavedToolOutputs: string[] | undefined): void {
	if (!interleavedToolOutputs || !hasSignedReasoning(message)) return;
	message.openaiResponsesReplay ??= { contentLength: message.content.length, timingItems: [] };
	message.openaiResponsesReplay.interleavedToolOutputs = interleavedToolOutputs;
}

/** Recover signed tool layouts and prefix-specific rejections in one pass over the current branch. */
function collectResponsesReplay<TApi extends Api>(messages: readonly Message[], model: Model<TApi>) {
	let removed: Map<string, PrefixMismatchRejection> | undefined;
	let pendingMedia: ToolResultMessage[] | undefined;
	let groupedResults: Set<ToolResultMessage> | undefined;
	const recordRejection = (id: string, prefixHash: string | undefined): void => {
		removed ??= new Map();
		let entry = removed.get(id);
		if (!entry) {
			entry = { prefixHashes: new Set(), legacyCompactionOnly: false };
			removed.set(id, entry);
		}
		if (prefixHash !== undefined) {
			entry.prefixHashes.add(prefixHash);
		} else {
			entry.legacyCompactionOnly = true;
		}
	};
	for (const msg of messages) {
		if (msg.role === "toolResult") {
			const media = msg.content.findIndex((block) => block.type !== "text");
			if (media !== -1 && msg.content.findLastIndex((block) => block.type === "text") > media) {
				pendingMedia ??= [];
				pendingMedia.push(msg);
			}
			continue;
		}
		if (msg.role !== "assistant") continue;
		if (msg.provider !== model.provider || msg.api !== model.api || msg.model !== model.id) continue;
		// The first signature after media binds its layout. Before ordered replay, all
		// text preceded all images. Scope the receipt to this interval, never to a session.
		if (pendingMedia && hasSignedReasoning(msg)) {
			const ordered = msg.openaiResponsesReplay?.interleavedToolOutputs;
			for (const result of pendingMedia) {
				if (ordered?.includes(result.toolCallId)) continue;
				groupedResults ??= new Set();
				groupedResults.add(result);
			}
			pendingMedia = undefined;
		}
		if (!msg.diagnostics) continue;
		for (const diagnostic of msg.diagnostics) {
			if (diagnostic.type !== "openai_input_transformations") continue;
			const transformations = diagnostic.details?.transformations;
			if (!Array.isArray(transformations)) continue;
			const rawPrefixHashes = diagnostic.details?.prefixHashes;
			const prefixHashes =
				typeof rawPrefixHashes === "object" && rawPrefixHashes !== null && !Array.isArray(rawPrefixHashes)
					? (rawPrefixHashes as Record<string, unknown>)
					: undefined;
			for (const transformation of transformations) {
				if (typeof transformation !== "object" || transformation === null) continue;
				const { type, id, action, reason } = transformation as Record<string, unknown>;
				if (
					type === "reasoning" &&
					action === "removed" &&
					reason === "prefix_mismatch" &&
					typeof id === "string" &&
					id.length > 0
				) {
					const hash = prefixHashes && typeof prefixHashes[id] === "string" ? prefixHashes[id] : undefined;
					recordRejection(id, hash);
				}
			}
		}
	}
	return {
		removedReasoning: removed,
		groupedResults,
		interleavedToolOutputs: pendingMedia?.map((result) => result.toolCallId),
	};
}

function renderResponsesTranscript<TApi extends Api>(
	model: Model<TApi>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions & { effortBaseline?: "initial" },
) {
	const normalizedContext =
		options?.summaryBlock !== undefined && options?.supportsMidConvoSystemMessages
			? context
			: resolveTranscript(context, options?.supportsMidConvoSystemMessages);
	const messages: (ResponseInputItem | MediaToolOutput | VideoCallItem | VideoCallOutputItem)[] = [];
	let audioSamples: ResponsesAudioMeasurements | undefined;
	// The URL snapshot detects edits to an existing part and permits exact matching after a clone.
	const recordAudioDuration: RecordAudioDuration | undefined = mayReplayResponsesVideoAudio(
		normalizedContext.messages,
		model,
	)
		? (part, durationSec) => {
				audioSamples ??= new Map();
				audioSamples.set(part, { url: part.audio_url, samples: responsesAudioSamples(durationSec) });
			}
		: undefined;

	const normalizeIdPart = (part: string): string => {
		const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
		const normalized = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
		return normalized.replace(/_+$/, "");
	};

	const buildForeignResponsesItemId = (itemId: string): string => {
		const normalized = `fc_${shortHash(itemId)}`;
		return normalized.length > 64 ? normalized.slice(0, 64) : normalized;
	};

	const normalizeToolCallId = (id: string, _targetModel: Model<TApi>, source: AssistantMessage): string => {
		if (!allowedToolCallProviders.has(model.provider)) return normalizeIdPart(id);
		if (!id.includes("|")) return normalizeIdPart(id);
		const [callId, itemId] = id.split("|");
		const normalizedCallId = normalizeIdPart(callId);
		const isForeignToolCall = source.provider !== model.provider || source.api !== model.api;
		let normalizedItemId = isForeignToolCall ? buildForeignResponsesItemId(itemId) : normalizeIdPart(itemId);
		// OpenAI Responses API requires item id to start with "fc"
		if (!normalizedItemId.startsWith("fc_")) {
			normalizedItemId = normalizeIdPart(`fc_${normalizedItemId}`);
		}
		return `${normalizedCallId}|${normalizedItemId}`;
	};

	const transformedMessages = transformMessages(normalizedContext.messages, model, normalizeToolCallId);
	const { removedReasoning, groupedResults, interleavedToolOutputs } = collectResponsesReplay(
		transformedMessages,
		model,
	);
	const toolSupport = options?.toolSupport ?? "none";
	const transcriptTools = resolveTranscriptTools(normalizedContext.messages, toolSupport);
	let declaredAdditionalTools = false;
	/** Tools announced as removed and not declared again since. */
	const unavailableTools = new Set<string>();
	const appendSystemToolAdditions = (message: SystemMessage, seed: string): void => {
		const tools = message.toolsAdded ?? [];
		for (const tool of tools) unavailableTools.delete(tool.name);
		if (tools.length === 0) return;
		if (toolSupport === "changes") {
			if (declaredAdditionalTools) {
				messages.push({ role: instructionRole, content: renderIncrementalToolsNotice(unavailableTools) });
			}
			declaredAdditionalTools = true;
			messages.push({
				type: "additional_tools",
				role: "developer",
				tools: convertResponsesTools(tools, options?.toolOptions),
			} satisfies ResponseInputItem);
			return;
		}
		if (toolSupport !== "additions") return;
		const names = tools.map((tool) => tool.name);
		const callId = `pi_tool_load_${shortHash(`${seed}:${names.join(",")}`)}`;
		messages.push({
			type: "tool_search_call",
			call_id: callId,
			execution: "client",
			status: "completed",
			arguments: { query: names.join(" "), limit: names.length },
		} satisfies ResponseInputItem);
		messages.push({
			type: "tool_search_output",
			call_id: callId,
			execution: "client",
			status: "completed",
			tools: convertResponsesTools(tools, { ...options?.toolOptions, toolSearchResult: true }),
		} satisfies ResponseToolSearchOutputItemParam);
	};
	let requestEffortBaseline: string | undefined;
	let previousEffort: string | undefined;
	const planConfigurationUpdate = (effort: string) => {
		let nextBaseline = requestEffortBaseline;
		let nextPrevious = previousEffort;
		let item: ResponseConfigurationUpdateItemParam | undefined;
		if (options?.effortBaseline === "initial") {
			if (previousEffort !== effort) {
				nextPrevious = effort;
				if (requestEffortBaseline === undefined) {
					nextBaseline = effort;
				} else {
					item = {
						type: "configuration_update",
						reasoning: {
							effort: effort as NonNullable<ResponseConfigurationUpdateItemParam.Reasoning["effort"]>,
						},
					};
				}
			}
		} else {
			item = {
				type: "configuration_update",
				reasoning: { effort: effort as NonNullable<ResponseConfigurationUpdateItemParam.Reasoning["effort"]> },
			};
		}
		return { item, nextBaseline, nextPrevious };
	};
	const commitConfigurationUpdate = (plan: ReturnType<typeof planConfigurationUpdate>): void => {
		requestEffortBaseline = plan.nextBaseline;
		previousEffort = plan.nextPrevious;
		if (plan.item) messages.push(plan.item);
	};
	const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
	const instructionRole = model.reasoning && compat?.supportsDeveloperRole !== false ? "developer" : "system";

	let msgIndex = 0;
	let systemIndex = 0;
	let previousReply: { id?: string; automaticSuccessor?: string; end: number } | undefined;
	// Result messages don't record their source model; follow the rendered call, not just the tool name.
	const pendingVideoCalls = new Map<string, VideoCallName>();
	// Keep parallel tool outputs contiguous; flush video references after the batch.
	const pendingVideos: ResponseClientVideoReference[] = [];
	const flushPendingVideos = (): void => {
		if (pendingVideos.length === 0) return;
		messages.push({ role: "user", content: pendingVideos.splice(0) });
	};
	const videoIds = new Set<string>();
	let hasVideoCalls = false;
	const summary = options?.summaryBlock as unknown as ResponseInputItem | undefined;
	const boundary = summary ? getProviderSummaryBoundary(transformedMessages, options?.summaryScope) : -1;
	for (let index = 0; index < transformedMessages.length; index++) {
		const msg = transformedMessages[index];
		const isLeadingSystemMessage = index === 0 && msg.role === "system";
		if (msg.role !== "toolResult") flushPendingVideos();
		if (msg.role === "system") {
			// transformMessages keeps system messages in order, so their position matches the transcript.
			const anchorsToolChanges = systemIndex++ >= transcriptTools.foldedSystemMessages;
			if (anchorsToolChanges) appendSystemToolAdditions(msg, `system:${msgIndex}`);
			const parts = [isLeadingSystemMessage ? getSystemMessageText(msg) : renderSystemMessageUpdate(msg)];
			if (anchorsToolChanges) {
				// A redefinition is a removal plus an addition of the same name; only true removals are announced.
				const added = new Set((msg.toolsAdded ?? []).map((tool) => tool.name));
				const removed = (msg.toolsRemoved ?? []).map((tool) => tool.name).filter((name) => !added.has(name));
				if (removed.length > 0) parts.push(renderToolRemovalNotice(removed));
				// Recorded after this message's additions, whose notice precedes this removal notice.
				for (const name of removed) unavailableTools.add(name);
			}
			const text = parts.filter((part) => part.length > 0).join("\n\n");
			if (text.length > 0) {
				messages.push({ role: instructionRole, content: sanitizeSurrogates(text) });
			}
			if (summary && (boundary < 0 ? isLeadingSystemMessage : index === boundary)) {
				messages.push(summary);
				// The checkpoint does not carry configuration updates from the retained tail.
				previousEffort = undefined;
			}
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				messages.push({
					role: "user",
					content: [{ type: "input_text", text: sanitizeSurrogates(msg.content) }],
				});
			} else {
				const content = msg.content.map((block) => convertInputPart(block, videoIds, "user", recordAudioDuration));
				if (content.length === 0) continue;
				messages.push({
					role: "user",
					content,
				});
			}
		} else if (msg.role === "assistant") {
			pendingVideoCalls.clear();
			const output: (ResponseInputItem | VideoCallItem)[] = [];
			const assistantMsg = msg as AssistantMessage;
			const isSameProviderAndApi = assistantMsg.provider === model.provider && assistantMsg.api === model.api;
			const isSameModel = isSameProviderAndApi && assistantMsg.model === model.id;
			const isDifferentModel = isSameProviderAndApi && assistantMsg.model !== model.id;
			const replay =
				isSameModel && msg.openaiResponsesReplay?.contentLength === msg.content.length
					? msg.openaiResponsesReplay
					: undefined;
			// Keep Pi's tool-call/result pairs adjacent. Only the originating Responses transcript
			// moves the exact committed update ahead of the tool outputs, as the server did.
			const queued = replay?.steeringBeforeTools;
			if (queued && previousReply?.id === queued.parentId) {
				const start = previousReply.end + queued.offset;
				if (
					queued.hashes.every((hash, i) => {
						const item = messages[start + i];
						return item && "role" in item && item.role === "user" && shortHash(JSON.stringify(item)) === hash;
					})
				) {
					messages.splice(previousReply.end, 0, ...messages.splice(start, queued.hashes.length));
				}
			}
			const automatic = msg.responseId && previousReply?.automaticSuccessor === msg.responseId;
			if (!automatic && replay && options?.hostedClock === true && msg.persistentDeadline?.reason === "updated")
				messages.push(persistentRenewal());
			const pendingEffortUpdate =
				options?.configurationUpdateEffort !== undefined &&
				!automatic &&
				isSameModel &&
				msg.providerThinkingLevel !== undefined &&
				msg.providerThinkingLevel !== "persistent"
					? planConfigurationUpdate(msg.providerThinkingLevel)
					: undefined;
			let timingIndex = 0;
			let textBlockIndex = 0;

			// The current tool declarations determine the wire encoding of both calls and results.
			for (let i = 0; i <= msg.content.length; i++) {
				while (options?.hostedClock && replay?.timingItems[timingIndex]?.beforeContentIndex === i) {
					output.push(replay.timingItems[timingIndex++].item);
				}
				if (i === msg.content.length) break;
				const block = msg.content[i];
				if (block.type === "thinking") {
					// The compactor saw this reasoning under its original prefix. Replaying it after the cut would invalidate it.
					if (block.thinkingSignature && index > boundary) {
						const reasoningItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
						const rejection = reasoningItem.id ? removedReasoning?.get(reasoningItem.id) : undefined;
						if (!rejection?.legacyCompactionOnly || options?.summaryBlock === undefined) {
							output.push(reasoningItem);
						}
					}
				} else if (block.type === "text") {
					const textBlock = block as TextContent;
					const parsedSignature = parseTextSignature(textBlock.textSignature);
					const fallbackMessageId =
						textBlockIndex === 0 ? `msg_pi_${msgIndex}` : `msg_pi_${msgIndex}_${textBlockIndex}`;
					textBlockIndex++;
					// OpenAI requires id to be max 64 characters
					let msgId = parsedSignature?.id;
					if (!msgId) {
						msgId = fallbackMessageId;
					} else if (msgId.length > 64) {
						msgId = `msg_${shortHash(msgId)}`;
					}
					output.push({
						type: "message",
						role: "assistant",
						...replayMessageText(textBlock.text, replay?.messages?.[i]),
						id: msgId,
						phase: parsedSignature?.phase,
					} satisfies ResponseOutputMessage);
				} else if (block.type === "toolCall") {
					const toolCall = block as ToolCall;
					const videoCall = isSameModel ? getRecordedVideoCall(toolCall) : undefined;
					if (videoCall) {
						hasVideoCalls = true;
						output.push(videoCall);
						pendingVideoCalls.set(toolCall.id, videoCall.type);
						continue;
					}
					const [callId, itemIdRaw] = toolCall.id.split("|");
					const customInputProperty = options?.grammarToolInputProperties?.get(toolCall.name);
					let itemId: string | undefined = itemIdRaw;

					// For different-model messages, set id to undefined to avoid pairing validation.
					// OpenAI tracks which item IDs were paired with rs_xxx reasoning items.
					// By omitting the id, we avoid triggering that validation (like cross-provider does).
					// Also drop ids that do not match the replayed item type: function_call ids must be fc_*
					// and custom_tool_call ids must be ctc_*. Foreign tool call ids are normalized to fc_*, and
					// a call can switch between the two types when grammar tool support differs.
					const itemIdPrefix = customInputProperty === undefined ? "fc_" : "ctc_";
					if (isDifferentModel || !itemId?.startsWith(itemIdPrefix)) {
						itemId = undefined;
					}

					// OpenAI returns tool calls with status "completed", so replay them the same way. Over the Codex WebSocket,
					// OpenAI keeps the previous response's items itself, and later reasoning is generated after calls that have
					// the status. After 5 idle minutes the connection closes and pi sends the whole history again. If a call
					// lacks the status there, the history no longer matches, and from GPT-6.2 on OpenAI drops the reasoning
					// that follows it (`prefix_mismatch`, #12367).
					// Always "completed": a stream that ends with an unfinished tool call fails, and failed messages are not replayed.
					// `status` is spread in because the SDK declares it only on returned custom tool calls; the API accepts it on input too.
					const replayedCall = {
						id: itemId,
						call_id: callId,
						name: toolCall.name,
						status: "completed" as const,
						...(isSameModel && toolCall.namespace !== undefined ? { namespace: toolCall.namespace } : {}),
					};
					if (customInputProperty !== undefined) {
						output.push({
							type: "custom_tool_call",
							...replayedCall,
							input: sanitizeSurrogates(
								getGrammarToolInput(toolCall.name, toolCall.arguments, customInputProperty),
							),
						});
					} else {
						const encoded = JSON.stringify(toolCall.arguments);
						const saved = replay?.rawToolArguments?.[toolCall.id];
						output.push({
							type: "function_call",
							...replayedCall,
							arguments: saved && saved.argumentsHash === shortHash(encoded) ? saved.raw : encoded,
						});
					}
				}
			}
			// An early steer can cut the response off before its first visible item, but its
			// configuration_update still precedes the new user input in the signed prefix.
			if (output.length === 0 && !replay?.automaticSuccessor) continue;
			if (pendingEffortUpdate) commitConfigurationUpdate(pendingEffortUpdate);
			messages.push(...output);
			previousReply = { id: msg.responseId, automaticSuccessor: replay?.automaticSuccessor, end: messages.length };
		} else if (msg.role === "toolResult") {
			const [callId] = msg.toolCallId.split("|");
			const videoCall = pendingVideoCalls.get(msg.toolCallId);
			if (videoCall !== undefined) {
				messages.push(convertVideoCallOutput(videoCall, callId, msg));
				pendingVideoCalls.delete(msg.toolCallId);
				msgIndex++;
				continue;
			}
			const content = groupedResults?.has(msg)
				? [
						...msg.content.filter((block) => block.type === "text"),
						...msg.content.filter((block) => block.type !== "text"),
					]
				: msg.content;
			const { output, videos } = convertToolResultOutput(content, videoIds, recordAudioDuration);

			if (options?.grammarToolInputProperties?.has(msg.toolName)) {
				messages.push({
					type: "custom_tool_call_output",
					call_id: callId,
					output,
				});
			} else {
				messages.push({
					type: "function_call_output",
					call_id: callId,
					output,
				});
			}
			if (videos) pendingVideos.push(...videos);
		}
		if (!isLeadingSystemMessage) msgIndex++;
	}
	flushPendingVideos();
	if (options?.configurationUpdateEffort !== undefined) {
		commitConfigurationUpdate(planConfigurationUpdate(options.configurationUpdateEffort));
	}
	if (options?.compactionTrigger) {
		messages.push({ type: "compaction_trigger" } satisfies ResponseInputItem);
	}

	// The SDK narrows audio tool results and legacy native video items; both transports serialize them as-is.
	return {
		input: messages as ResponseInput,
		hasVideos: videoIds.size > 0,
		hasVideoCalls,
		audioSamples,
		removedReasoning,
		requestTools: transcriptTools.requestTools,
		requestEffortBaseline,
		interleavedToolOutputs,
	};
}

// =============================================================================
// Tool conversion
// =============================================================================

type DeclaredTool = Extract<OpenAITool, { type: "function" | "custom" }>;

export function convertResponsesTools(tools: readonly Tool[], options?: ConvertResponsesToolsOptions): DeclaredTool[] {
	const defaultStrict = options?.strict === undefined ? false : options.strict;
	const supportsStrictMode = options?.supportsStrictMode ?? true;
	const supportsOpenAIGrammarTools = options?.supportsOpenAIGrammarTools ?? false;

	const declarations: DeclaredTool[] = [];
	for (const tool of tools) {
		const grammar = resolveGrammarConstrainedSampling(tool, supportsOpenAIGrammarTools);
		if (grammar) {
			declarations.push({
				type: "custom",
				name: tool.name,
				description: tool.description,
				format: {
					type: "grammar",
					syntax: grammar.format,
					definition: grammar.definition,
				},
				...(options?.toolSearchResult ? { defer_loading: true } : {}),
			});
			continue;
		}

		const { parameters, strict } = resolveJsonSchemaTool(tool, supportsStrictMode, defaultStrict);
		const functionTool: Omit<Extract<OpenAITool, { type: "function" }>, "strict"> & {
			strict?: Extract<OpenAITool, { type: "function" }>["strict"];
		} = {
			type: "function",
			name: tool.name,
			description: tool.description,
			parameters,
			...(options?.toolSearchResult ? { defer_loading: true } : {}),
		};
		if (supportsStrictMode) {
			functionTool.strict = strict;
		}
		declarations.push(functionTool as DeclaredTool);
	}
	return declarations;
}

// =============================================================================
// Stream processing
// =============================================================================

/**
 * Stream state of a tool call, kept in its output slot and never on the content block, so it never reaches partials:
 * function calls stream JSON, grammar calls stream text, and native video calls arrive as whole items.
 */
type ToolCallInput =
	| { readonly kind: "json"; readonly arguments: ToolCallArgumentsStream }
	| { readonly kind: "video" }
	| {
			readonly kind: "custom";
			readonly property: string;
			readonly buffer: GrammarToolInputJsonBuffer;
			/** JSON text of the item's initial input, sent with the first delta. */
			unsent: string;
	  };

type ResponsesOutputSlot =
	| { type: "thinking"; block: ThinkingContent; contentIndex: number }
	| { type: "text"; block: TextContent; contentIndex: number }
	| { type: "toolCall"; block: ToolCall; contentIndex: number; input: ToolCallInput };

type ToolCallOutputSlot = Extract<ResponsesOutputSlot, { type: "toolCall" }>;

export const RESPONSES_FAILURE_DIAGNOSTIC = "openai_responses_failure";

export function recordResponsesFailure(
	output: AssistantMessage,
	code: string | undefined,
	retryDisabled: boolean,
): void {
	if (code === undefined && !retryDisabled) {
		return;
	}
	// Mark the Responses provenance, but don't duplicate a code already carried by rawStopReason.
	let details: JsonObject | undefined;
	if (code !== undefined) {
		if (output.rawStopReason === undefined) {
			output.rawStopReason = code;
		} else if (output.rawStopReason !== code) {
			details = { code };
		}
	}
	if (retryDisabled) {
		details ??= {};
		details.retryDisabled = true;
	}
	appendAssistantMessageDiagnostic(output, {
		type: RESPONSES_FAILURE_DIAGNOSTIC,
		timestamp: Date.now(),
		details,
	});
}

export async function processResponsesStream<TApi extends Api>(
	openaiStream: AsyncIterable<ResponseStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<TApi>,
	options?: OpenAIResponsesStreamOptions,
): Promise<void> {
	let sawTerminalResponseEvent = false;
	const outputSlots = new Map<number, ResponsesOutputSlot>();
	// Timing items have no portable block. Anchor them by wire index, independent of completion order.
	const contentOutputIndices: number[] = [];
	const timing = new Map<number, OpenAIResponsesReplay["timingItems"][number]["item"]>();
	let rawToolArguments: OpenAIResponsesReplay["rawToolArguments"];
	let messageShapes: OpenAIResponsesReplay["messages"];
	const recordTiming = (item: ResponseOutputItem | VideoCallItem, index: number): void => {
		switch (item.type) {
			case "reasoning_deadline":
			case "current_time_reminder":
			case "clock_call":
			case "clock_call_output":
				timing.set(index, item);
		}
	};
	// Tool calls whose output_item.done has not arrived yet.
	const unfinishedToolCalls = new Set<ToolCall>();
	const reasoningBlocksById = new Map<string, ThinkingContent>();
	const applyMessagePhaseStopReason = (item: ResponseOutputItem | VideoCallItem): void => {
		if (item.type === "message" && item.phase === "final_answer") {
			output.stopReason = "stop";
		}
	};
	const getSlot = <TType extends ResponsesOutputSlot["type"]>(
		outputIndex: number,
		type: TType,
	): Extract<ResponsesOutputSlot, { type: TType }> | undefined => {
		const slot = outputSlots.get(outputIndex);
		return slot?.type === type ? (slot as Extract<ResponsesOutputSlot, { type: TType }>) : undefined;
	};
	const pushToolCallDelta = (slot: ToolCallOutputSlot, delta: string | undefined): void => {
		if (delta === undefined) return;
		stream.push({
			type: "toolcall_delta",
			contentIndex: slot.contentIndex,
			delta,
			partial: output,
		});
	};
	const registerSlot = (outputIndex: number, slot: ResponsesOutputSlot): void => {
		contentOutputIndices[slot.contentIndex] = outputIndex;
		outputSlots.set(outputIndex, slot);
	};
	const startToolCall = (outputIndex: number, block: ToolCall, input: ToolCallInput): ToolCallOutputSlot => {
		output.content.push(block);
		unfinishedToolCalls.add(block);
		const slot = { type: "toolCall", block, contentIndex: output.content.length - 1, input } as const;
		registerSlot(outputIndex, slot);
		stream.push({ type: "toolcall_start", contentIndex: slot.contentIndex, partial: output });
		return slot;
	};
	const finishToolCall = (outputIndex: number, slot: ToolCallOutputSlot): void => {
		unfinishedToolCalls.delete(slot.block);
		stream.push({
			type: "toolcall_end",
			contentIndex: slot.contentIndex,
			toolCall: slot.block,
			partial: output,
		});
		outputSlots.delete(outputIndex);
	};
	const createSlot = (
		outputIndex: number,
		item: ResponseOutputItem | VideoCallItem,
	): ResponsesOutputSlot | undefined => {
		if (item.type === "reasoning") {
			const block: ThinkingContent = { type: "thinking", thinking: "" };
			output.content.push(block);
			const slot = {
				type: "thinking",
				block,
				contentIndex: output.content.length - 1,
			} satisfies ResponsesOutputSlot;
			registerSlot(outputIndex, slot);
			stream.push({ type: "thinking_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "message") {
			applyMessagePhaseStopReason(item);
			const block: TextContent = { type: "text", text: "" };
			output.content.push(block);
			const slot = { type: "text", block, contentIndex: output.content.length - 1 } satisfies ResponsesOutputSlot;
			registerSlot(outputIndex, slot);
			stream.push({ type: "text_start", contentIndex: slot.contentIndex, partial: output });
			return slot;
		}
		if (item.type === "function_call") {
			const args = new ToolCallArgumentsStream();
			const block: ToolCall = {
				type: "toolCall",
				id: `${item.call_id}|${item.id}`,
				name: item.name,
				arguments: item.arguments ? args.append(item.arguments) : {},
				...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
			};
			return startToolCall(outputIndex, block, { kind: "json", arguments: args });
		}
		if (item.type === "custom_tool_call") {
			const inputProperty = options?.grammarToolInputProperties?.get(item.name) ?? "input";
			const input = item.input || "";
			const block: ToolCall = {
				type: "toolCall",
				id: `${item.call_id}|${item.id}`,
				name: item.name,
				arguments: { [inputProperty]: input },
				...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
			};
			return startToolCall(outputIndex, block, customInput(inputProperty, input));
		}
		if (isVideoCallItem(item) && item.execution === "client") {
			const block: ToolCall = {
				type: "toolCall",
				id: item.id === undefined ? item.call_id : `${item.call_id}|${item.id}`,
				name: item.type,
				arguments: {},
			};
			return startToolCall(outputIndex, block, { kind: "video" });
		}
		return undefined;
	};
	const getOrCreateSlot = (
		outputIndex: number,
		item: ResponseOutputItem | VideoCallItem,
	): ResponsesOutputSlot | undefined => {
		return outputSlots.get(outputIndex) ?? createSlot(outputIndex, item);
	};
	// Azure OpenAI can omit reasoning.encrypted_content from response.output_item.done
	// and provide it only in response.completed.response.output. Backfill the
	// persisted reasoning signature from the terminal response to keep store:false
	// multi-turn replay stateless. See https://github.com/earendil-works/pi/issues/6409.
	const backfillReasoningSignatures = (responseOutput: ResponseOutputItem[]): void => {
		for (const item of responseOutput) {
			if (item.type !== "reasoning" || !item.encrypted_content) continue;
			const block = reasoningBlocksById.get(item.id);
			if (!block?.thinkingSignature) continue;

			const storedItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
			if (storedItem.encrypted_content) continue;
			block.thinkingSignature = JSON.stringify({
				...storedItem,
				encrypted_content: item.encrypted_content,
			});
		}
	};
	const recordCompactionBlock = (item: ResponseOutputItem): void => {
		if (item.type !== "compaction") return;
		if (typeof item.encrypted_content !== "string" || item.encrypted_content.length === 0) return;
		output.providerSummary = {
			provider: model.provider,
			api: model.api,
			model: model.id,
			block: item as unknown as JsonObject,
		};
	};
	const finalizeResponse = (
		response:
			| Extract<
					ResponseStreamEvent,
					{ type: "response.completed" | "response.incomplete" | "response.failed" }
			  >["response"]
			| undefined,
		eventType: "response.completed" | "response.incomplete" | "response.failed",
	): void => {
		sawTerminalResponseEvent = true;
		backfillReasoningSignatures(response?.output ?? []);
		// Some transports only include hosted items in the terminal response.
		response?.output?.forEach(recordTiming);
		if (timing.size || rawToolArguments || messageShapes) {
			let beforeContentIndex = 0;
			const timingItems: OpenAIResponsesReplay["timingItems"] = [];
			for (const [index, item] of [...timing].sort(([a], [b]) => a - b)) {
				while (beforeContentIndex < contentOutputIndices.length && contentOutputIndices[beforeContentIndex] < index)
					beforeContentIndex++;
				timingItems.push({ beforeContentIndex, item });
				if (item.type === "reasoning_deadline") {
					output.persistentDeadline = { deadline: item.deadline, reason: item.reason };
					output.persistent = true;
					output.providerThinkingLevel = "persistent";
				}
			}
			output.openaiResponsesReplay = {
				contentLength: output.content.length,
				timingItems,
				...(rawToolArguments ? { rawToolArguments } : {}),
				...(messageShapes ? { messages: messageShapes } : {}),
			};
		}
		if (!output.providerSummary) {
			for (const item of response?.output ?? []) {
				recordCompactionBlock(item);
			}
		}
		appendReasoningRemovals(output, response?.input_transformations, options?.getReasoningPrefixHashes);
		if (response?.id) {
			output.responseId = response.id;
		}
		if (response?.usage) {
			const inputDetails = response.usage.input_tokens_details;
			const cachedTokens = inputDetails?.cached_tokens || 0;
			const cacheWriteTokens = inputDetails?.cache_write_tokens || 0;
			const cacheWrite12hTokens = inputDetails?.cache_write_tokens_details?.ttl_12h_tokens || 0;
			output.usage = {
				// OpenAI includes cached and cache-write tokens in input_tokens, so subtract both.
				input: Math.max(0, (response.usage.input_tokens || 0) - cachedTokens - cacheWriteTokens),
				output: response.usage.output_tokens || 0,
				cacheRead: cachedTokens,
				cacheWrite: cacheWriteTokens,
				...(cacheWrite12hTokens > 0 ? { cacheWrite12h: cacheWrite12hTokens } : {}),
				reasoning: response.usage.output_tokens_details?.reasoning_tokens || 0,
				totalTokens: response.usage.total_tokens || 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
		}
		calculateCost(
			options?.ignoreDefaultLongContextTier ? withoutInheritedOpenAILongContextTier(model) : model,
			output.usage,
		);
		const serviceTier = options?.resolveServiceTier
			? options.resolveServiceTier(response?.service_tier, options.serviceTier)
			: (response?.service_tier ?? options?.serviceTier);
		if (typeof serviceTier === "string" && serviceTier.length > 0) {
			output.serviceTier = serviceTier;
		}
		if (options?.applyServiceTierPricing) {
			options.applyServiceTierPricing(output.usage, serviceTier);
		}
		// Map status to stop reason. For incomplete responses, retain the provider's
		// specific reason so max-output truncation and content filtering stay distinct.
		const rawStatus =
			typeof response?.status === "string" && response.status.trim().length > 0 ? response.status : undefined;
		const status =
			eventType === "response.incomplete" && (rawStatus === undefined || !KNOWN_RESPONSE_STATUSES.has(rawStatus))
				? "incomplete"
				: rawStatus;
		const incompleteDetails = response?.incomplete_details as { reason?: unknown } | null | undefined;
		const incompleteReason = typeof incompleteDetails?.reason === "string" ? incompleteDetails.reason : undefined;
		const rawStatusLabel = rawStatus ?? status;
		output.rawStopReason = incompleteReason
			? rawStatusLabel
				? `${rawStatusLabel}.${incompleteReason}`
				: incompleteReason
			: rawStatusLabel;
		const mappedStop =
			status === "incomplete" && incompleteReason === "steered" && options?.steering
				? { stopReason: "stop" as const }
				: mapStopReason(status, incompleteReason);
		output.stopReason = mappedStop.stopReason;
		if (mappedStop.errorMessage === undefined) delete output.errorMessage;
		else output.errorMessage = mappedStop.errorMessage;
		if (output.content.some((b) => b.type === "toolCall") && output.stopReason === "stop") {
			output.stopReason = "toolUse";
		}
	};

	for await (const event of openaiStream) {
		await options?.onProviderStreamEvent?.(event, model);
		if (event.type === "response.created") {
			output.responseId = event.response.id;
		} else if (event.type === "response.output_item.added") {
			createSlot(event.output_index, normalizeVideoRead(event.item));
		} else if (event.type === "response.reasoning_summary_text.delta") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += event.delta;
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.reasoning_summary_part.done") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += "\n\n";
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: "\n\n",
				partial: output,
			});
		} else if (event.type === "response.reasoning_text.delta") {
			const slot = getSlot(event.output_index, "thinking");
			if (!slot) continue;
			slot.block.thinking += event.delta;
			stream.push({
				type: "thinking_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.output_text.delta") {
			const slot = getSlot(event.output_index, "text");
			if (!slot) continue;
			slot.block.text += event.delta;
			stream.push({
				type: "text_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.refusal.delta") {
			const slot = getSlot(event.output_index, "text");
			if (!slot) continue;
			slot.block.text += event.delta;
			stream.push({
				type: "text_delta",
				contentIndex: slot.contentIndex,
				delta: event.delta,
				partial: output,
			});
		} else if (event.type === "response.function_call_arguments.delta") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "json") continue;
			slot.block.arguments = slot.input.arguments.append(event.delta);
			pushToolCallDelta(slot, event.delta);
		} else if (event.type === "response.function_call_arguments.done") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "json") continue;
			const replaced = slot.input.arguments.replace(event.arguments);
			slot.block.arguments = replaced.arguments;
			if (replaced.delta) pushToolCallDelta(slot, replaced.delta);
		} else if (event.type === "response.custom_tool_call_input.delta") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "custom") continue;
			pushToolCallDelta(slot, appendCustomInput(slot.block, slot.input, event.delta));
		} else if (event.type === "response.custom_tool_call_input.done") {
			const slot = getSlot(event.output_index, "toolCall");
			if (slot?.input.kind !== "custom") continue;
			pushToolCallDelta(slot, closeCustomInput(slot.block, slot.input, event.input));
		} else if (event.type === "response.output_item.done") {
			const item = normalizeVideoRead(event.item);
			recordTiming(item, event.output_index);
			applyMessagePhaseStopReason(item);
			const slot = getOrCreateSlot(event.output_index, item);

			if (item.type === "reasoning" && slot?.type === "thinking") {
				const summaryText = item.summary?.map((s) => s.text).join("\n\n") || "";
				const contentText = item.content?.map((c) => c.text).join("\n\n") || "";
				slot.block.thinking = summaryText || contentText || slot.block.thinking;
				slot.block.thinkingSignature = JSON.stringify(item);
				reasoningBlocksById.set(item.id, slot.block);
				stream.push({
					type: "thinking_end",
					contentIndex: slot.contentIndex,
					content: slot.block.thinking,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "message" && slot?.type === "text") {
				slot.block.text = item.content?.map((c) => (c.type === "output_text" ? c.text : c.refusal)).join("") || "";
				slot.block.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
				if (
					(output.persistent || options?.steering) &&
					(item.status !== "completed" ||
						item.content.length !== 1 ||
						item.content[0].type !== "output_text" ||
						item.content[0].annotations.length > 0)
				) {
					messageShapes ??= {};
					messageShapes[slot.contentIndex] = {
						textHash: shortHash(slot.block.text),
						status: item.status,
						parts: item.content.map((part) =>
							part.type === "refusal"
								? { type: "refusal", length: part.refusal.length }
								: { type: "output_text", length: part.text.length, annotations: part.annotations },
						),
					};
				}
				stream.push({
					type: "text_end",
					contentIndex: slot.contentIndex,
					content: slot.block.text,
					partial: output,
				});
				outputSlots.delete(event.output_index);
			} else if (item.type === "function_call" && slot?.type === "toolCall" && slot.input.kind === "json") {
				if (item.arguments) slot.input.arguments.replace(item.arguments);
				Object.assign(slot.block, slot.input.arguments.finish());
				if ((output.persistent || options?.steering) && item.arguments && !slot.block.argumentsError) {
					// Whitespace and escaping count toward the prefix bound to encrypted reasoning.
					const encoded = JSON.stringify(slot.block.arguments);
					if (encoded !== item.arguments) {
						rawToolArguments ??= {};
						rawToolArguments[slot.block.id] = { raw: item.arguments, argumentsHash: shortHash(encoded) };
					}
				}
				if (item.namespace !== undefined) slot.block.namespace = item.namespace;
				finishToolCall(event.output_index, slot);
			} else if (item.type === "custom_tool_call" && slot?.type === "toolCall" && slot.input.kind === "custom") {
				pushToolCallDelta(slot, closeCustomInput(slot.block, slot.input, item.input));
				if (item.namespace !== undefined) slot.block.namespace = item.namespace;
				finishToolCall(event.output_index, slot);
			} else if (
				isVideoCallItem(item) &&
				item.execution === "client" &&
				slot?.type === "toolCall" &&
				slot.input.kind === "video"
			) {
				slot.block.id = item.id === undefined ? item.call_id : `${item.call_id}|${item.id}`;
				slot.block.arguments = videoCallArguments(item.type, item);
				slot.block.thoughtSignature = JSON.stringify(item);
				pushToolCallDelta(slot, JSON.stringify(slot.block.arguments));
				finishToolCall(event.output_index, slot);
			} else if (item.type === "compaction") {
				recordCompactionBlock(item);
			}
		} else if (event.type === "response.completed" || event.type === "response.incomplete") {
			finalizeResponse(event.response, event.type);
			break;
		} else if (event.type === "error") {
			recordResponsesFailure(
				output,
				getProviderErrorCode({ code: event.code }) ??
					("error" in event ? getProviderErrorCode(event.error) : undefined),
				providerRetryDisabled(event),
			);
			throw new Error(`Error Code ${event.code}: ${event.message}` || "Unknown error");
		} else if (event.type === "response.failed") {
			finalizeResponse(event.response, event.type);
			// Codex can recover this failure in-place. It records only the error that escapes the request.
			if (options?.failedResponseError) throw options.failedResponseError(event);
			const error = event.response?.error;
			recordResponsesFailure(
				output,
				getProviderErrorCode(error),
				providerRetryDisabled(event) || providerRetryDisabled(event.response),
			);
			const details = event.response?.incomplete_details;
			const msg = error
				? `${error.code || "unknown"}: ${error.message || "no message"}`
				: details?.reason
					? `incomplete: ${details.reason}`
					: "Unknown error (no error details in response)";
			throw new Error(msg);
		}
	}
	if (!sawTerminalResponseEvent) {
		throw new Error("OpenAI Responses stream ended before a terminal response event");
	}
	// The agent runs every tool call in the final message. Refuse to hand over calls whose
	// output_item.done never arrived: their arguments may be cut off or mixed up, e.g. when a
	// non-compliant server omits output_index.
	if (output.stopReason === "toolUse") {
		for (const toolCall of unfinishedToolCalls) {
			throw new Error(
				`OpenAI Responses stream completed with an unfinished tool call: ${toolCall.name} (${toolCall.id})`,
			);
		}
	}
}

/**
 * Record the replayed reasoning items the API withheld from the model, with the reason for each.
 * From GPT-6.2 on, OpenAI removes reasoning that follows an edit of earlier input (`prefix_mismatch`)
 * and reasoning created under another organization, end user, or model. A removal is reported again
 * on every later request that replays the item.
 *
 * `turn_boundary` removals are left out: models that use only current-turn reasoning (all models
 * before GPT-5.6) report every earlier turn's reasoning item on every request. That is their normal
 * behavior, and storing it would grow the session quadratically with the conversation.
 */
function appendReasoningRemovals(
	output: AssistantMessage,
	transformations: Response["input_transformations"],
	getReasoningPrefixHashes?: () => ReadonlyMap<string, string>,
): void {
	// Wire input: older servers and proxies omit the field, and Codex tolerates malformed entries too.
	if (!Array.isArray(transformations)) return;
	const removals = transformations.filter(
		(transformation) =>
			transformation?.type === "reasoning" &&
			transformation.action === "removed" &&
			transformation.reason !== "turn_boundary",
	);
	if (removals.length === 0) return;
	let prefixHashes: Record<string, string> | undefined;
	if (
		getReasoningPrefixHashes &&
		removals.some((removal) => removal.reason === "prefix_mismatch" && typeof removal.id === "string")
	) {
		const reasoningPrefixHashes = getReasoningPrefixHashes();
		for (const removal of removals) {
			if (removal.reason !== "prefix_mismatch" || typeof removal.id !== "string") continue;
			const hash = reasoningPrefixHashes.get(removal.id);
			if (hash !== undefined) {
				prefixHashes ??= {};
				prefixHashes[removal.id] = hash;
			}
		}
	}
	appendAssistantMessageDiagnostic(output, {
		type: "openai_input_transformations",
		timestamp: Date.now(),
		details: {
			transformations: removals.map(({ type, id, action, reason }) => ({ type, id, action, reason })),
			...(prefixHashes ? { prefixHashes } : {}),
		},
	});
}

type CustomInput = Extract<ToolCallInput, { kind: "custom" }>;

/** Stream state of a custom tool call that starts with `initialInput`. */
function customInput(property: string, initialInput: string): CustomInput {
	const buffer = { input: "", started: false, closed: false };
	return {
		kind: "custom",
		property,
		buffer,
		unsent: appendGrammarToolInputJsonDelta(buffer, property, initialInput) ?? "",
	};
}

/** Append to a streaming custom tool input; returns the matching piece of its JSON arguments text. */
function appendCustomInput(block: ToolCall, input: CustomInput, delta: string): string | undefined {
	return sendCustomInput(block, input, appendGrammarToolInputJsonDelta(input.buffer, input.property, delta));
}

/** Close a custom tool input with the provider's complete input, if it sent one. */
function closeCustomInput(block: ToolCall, input: CustomInput, finalInput: string | undefined): string | undefined {
	return sendCustomInput(block, input, closeGrammarToolInputJson(input.buffer, input.property, finalInput));
}

function sendCustomInput(block: ToolCall, input: CustomInput, jsonDelta: string | undefined): string | undefined {
	block.arguments = { [input.property]: input.buffer.input };
	if (input.unsent === "") return jsonDelta;
	const sent = input.unsent + (jsonDelta ?? "");
	input.unsent = "";
	return sent;
}

const KNOWN_RESPONSE_STATUSES: ReadonlySet<string> = new Set([
	"completed",
	"incomplete",
	"failed",
	"cancelled",
	"queued",
	"in_progress",
]);

function mapStopReason(
	status: OpenAI.Responses.ResponseStatus | string | undefined,
	incompleteReason?: string,
): { stopReason: StopReason; errorMessage?: string } {
	if (!status) {
		return { stopReason: "error", errorMessage: "Response ended without a status" };
	}
	switch (status) {
		case "completed":
			return { stopReason: "stop" };
		case "incomplete":
			if (incompleteReason === "max_output_tokens" || incompleteReason === "reasoning_deadline_exceeded") {
				return { stopReason: "length" };
			}
			return {
				stopReason: "error",
				errorMessage: incompleteReason
					? `Response incomplete: ${incompleteReason}`
					: "Response incomplete without a provider reason",
			};
		case "failed":
		case "cancelled":
			return { stopReason: "error" };
		// These two are wonky ...
		case "in_progress":
		case "queued":
			return { stopReason: "stop" };
		default:
			return {
				stopReason: "error",
				errorMessage: `Unhandled response status: ${status}`,
			};
	}
}

/** Scales the cost of `usage` by the price multiplier of the service tier for this model. */
export function applyServiceTierPricing(
	usage: Usage,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	model: Pick<Model<Api>, "id">,
): void {
	const multiplier = getServiceTierCostMultiplier(model, serviceTier);
	if (multiplier === 1) return;

	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= multiplier;
	usage.cost.cacheWrite *= multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

// GPT-6.2 Ultrafast costs 3x the standard rate through February 28, 2027 and 6x from
// March 1, 2027 (Pacific time). https://developers.openai.com/api/docs/pricing
const GPT_6_2_ULTRAFAST_LIST_PRICE_START_MS = Date.UTC(2027, 2, 1, 8);

function getServiceTierCostMultiplier(
	model: Pick<Model<Api>, "id">,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
): number {
	switch (serviceTier) {
		case "ultrafast":
			if (model.id === "gpt-6-astra" || model.id === "gpt-6.1-sol") return 6;
			if (model.id === "gpt-6.2-astra" || model.id === "gpt-6.2-sol") {
				return Date.now() < GPT_6_2_ULTRAFAST_LIST_PRICE_START_MS ? 3 : 6;
			}
			return 1;
		case "flex":
			return 0.5;
		case "priority":
		case "fast":
			return model.id === "gpt-5.5" ? 2.5 : 2;
		default:
			return 1;
	}
}
