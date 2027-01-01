import type {
	Api,
	AssistantMessage,
	AudioContent,
	DocumentAttachment,
	ImageContent,
	InputContent,
	JsonObject,
	Message,
	Model,
	ProviderSummaryScope,
	TextContent,
	ToolCall,
	ToolResultMessage,
	UserMessage,
	VideoContent,
	VideoSource,
} from "../types.ts";
import {
	documentByteLength,
	documentFilename,
	documentOmission,
	documentRequestLimits,
	documentUnsupportedReason,
} from "./document.ts";
import { isGemini4TextModelId } from "./gemini.ts";
import {
	getRecordedVideoCall,
	isResponsesApi,
	parseVideoReadMedia,
	projectAudio,
	responsesAudioRequestProjector,
	videoOmission,
} from "./media.ts";
import { contentText } from "./text.ts";

export { videoOmission };

const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";
const NON_VISION_TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)";
const USER_AUDIO_PLACEHOLDER = "(audio omitted: model does not support audio)";
const TOOL_AUDIO_PLACEHOLDER = "(tool audio omitted: model does not support audio)";
const ERROR_TOOL_IMAGE_PLACEHOLDER = "(image attached after the tool results)";
// Astra video_read slices belong to their native call. Their multi-frame PNGs and embedded
// WAV data are not standalone attachments, even on models that support both modalities.
const NATIVE_VIDEO_PLACEHOLDER =
	"[Video slice omitted: native video_read media is only replayed to the model that read it]";

/** An error tool result split into a text-only result and the images to send after the tool results. */
export interface SplitErrorToolResult {
	/** The result content with each run of images replaced by a note. */
	content: TextContent[];
	/** Text naming the tool call, to send before `images`. */
	caption: string;
	images: ImageContent[];
}

/**
 * Split the images out of an error tool result, for APIs that reject images in error results
 * (Anthropic, and Claude on Bedrock). Send the returned content as the tool result and the caption and
 * images after all tool results of the turn, in the same user message. Returns undefined for results
 * that need no split (#10794).
 */
export function splitErrorToolResultImages(msg: ToolResultMessage): SplitErrorToolResult | undefined {
	if (!msg.isError) {
		return undefined;
	}
	const split = splitErrorAttachments(msg, projectTextAndImages(msg.content, msg.role));
	if (!split) {
		return undefined;
	}
	return { content: split.content, caption: split.caption, images: split.attachments };
}

/** Claude requires text-only error results; preserve the order of images and inline documents after them. */
export function splitErrorToolResultMedia(
	msg: ToolResultMessage,
): ReturnType<typeof splitErrorAttachments<ImageContent | Extract<DocumentAttachment, { data: string }>>> {
	if (!msg.isError) {
		return;
	}
	const content = withoutVideo(withoutAudio(msg.content, msg.role), msg.role).map((block) =>
		block.type === "document" && block.data === undefined
			? documentOmission(msg.role, "model requires inline document data")
			: block,
	);
	return splitErrorAttachments(msg, content);
}

function splitErrorAttachments<T extends ImageContent | Extract<DocumentAttachment, { data: string }>>(
	msg: ToolResultMessage,
	content: (TextContent | T)[],
) {
	const attachments = content.filter((block): block is T => block.type !== "text");
	if (attachments.length === 0) {
		return;
	}
	const documents = attachments.some((block) => block.type === "document");
	return {
		content: replaceMediaWithPlaceholder(
			content,
			(block) => block.type === "text",
			documents ? "(attachment follows the tool results)" : ERROR_TOOL_IMAGE_PLACEHOLDER,
		),
		caption: `${documents ? "Attachments" : "Images"} from the error result of tool call ${msg.toolCallId} (${msg.toolName}):`,
		attachments,
	};
}

function replaceMediaWithPlaceholder<T extends InputContent, K extends T>(
	content: T[],
	keep: (block: T) => block is K,
	placeholder: string,
): (TextContent | K)[] {
	if (content.every(keep)) {
		return content;
	}
	const result: (TextContent | K)[] = [];
	let previousWasPlaceholder = false;

	for (const block of content) {
		const isPlaceholder = block.type === "text" && block.text === placeholder;
		if (!keep(block)) {
			if (!previousWasPlaceholder) {
				result.push({ type: "text", text: placeholder });
			}
			previousWasPlaceholder = true;
			continue;
		}

		result.push(block);
		previousWasPlaceholder = isPlaceholder;
	}

	return result;
}

/** Omit unsupported audio without dropping videos from multimodal requests. */
export function withoutAudio<T extends InputContent>(
	content: T[],
	role: "user" | "toolResult",
): (TextContent | Exclude<T, AudioContent>)[] {
	return replaceMediaWithPlaceholder(
		content,
		(block): block is Exclude<T, AudioContent> => block.type !== "audio",
		role === "user" ? USER_AUDIO_PLACEHOLDER : TOOL_AUDIO_PLACEHOLDER,
	);
}

/** Omit unsupported videos without changing the order of other input blocks. */
export function withoutVideo<T extends InputContent>(
	content: T[],
	role: "user" | "toolResult",
): (TextContent | Exclude<T, VideoContent>)[] {
	return replaceMediaWithPlaceholder(
		content,
		(block): block is Exclude<T, VideoContent> => block.type !== "video",
		videoOmission(role).text,
	);
}

/** Project unsupported documents without dropping or widening other attachment types. */
export function withoutDocuments<T extends InputContent>(
	content: T[],
	role: "user" | "toolResult",
): (TextContent | Exclude<T, DocumentAttachment>)[] {
	return replaceMediaWithPlaceholder(
		content,
		(block): block is Exclude<T, DocumentAttachment> => block.type !== "document",
		documentOmission(role).text,
	);
}

/** Project content for adapters whose wire format only carries text and images. */
export function projectTextAndImages(
	content: InputContent[],
	role: "user" | "toolResult",
): (TextContent | ImageContent)[] {
	return withoutDocuments(withoutVideo(withoutAudio(content, role), role), role);
}

/** Project the replayable native gateway transcript; image support is resolved server-side. */
export function projectGatewayMessages(messages: Message[], model: Model<Api>): Message[] {
	const replayable = (message: Message) => message.role !== "assistant" || !isSkippedAssistantTurn(message);
	return projectInput(messages.every(replayable) ? messages : messages.filter(replayable), model, "gateway");
}

/** Project only the attachments the model accepts, keeping message and block order. */
export function downgradeUnsupportedMedia(messages: Message[], model: Model<Api>): Message[] {
	return projectInput(messages, model, "all");
}

/** A replayed native read can attach audio after projection, including when a tool hook changes modalities. */
export function mayReplayResponsesVideoAudio(messages: readonly Message[], model: Model<Api>): boolean {
	return (
		isResponsesApi(model.api) &&
		model.input.includes("audio") &&
		model.input.includes("video") &&
		messages.some(
			(message) =>
				message.role === "assistant" &&
				matchesModel(message, model) &&
				!missingContent(message.content) &&
				!isSkippedAssistantTurn(message) &&
				message.content.some(
					(block) => block.type === "toolCall" && getRecordedVideoCall(block)?.type === "video_read_call",
				),
		)
	);
}

/** Index of the full-window checkpoint, or -1 when replaying a prefix block or no block. */
export function getProviderSummaryBoundary(
	messages: readonly { role: string; providerSummaryBoundary?: true }[],
	scope: ProviderSummaryScope | undefined,
): number {
	return scope === "window"
		? messages.findLastIndex((message) => message.role === "system" && message.providerSummaryBoundary === true)
		: -1;
}

type ReplayModel = Pick<Model<Api>, "api" | "provider" | "id">;

export function matchesModel(
	message: Pick<AssistantMessage, "provider" | "api" | "model">,
	model: ReplayModel,
): boolean {
	return message.provider === model.provider && message.api === model.api && message.model === model.id;
}

type RequestMediaMessage = { index: number; message: UserMessage | ToolResultMessage; content: InputContent[] };

/** Remove local estimates but keep provider options such as video.options.resolution. */
function gatewayBlock(block: InputContent): InputContent {
	switch (block.type) {
		case "image": {
			if (block.width === undefined && block.height === undefined && block.resolution === undefined) {
				return block;
			}
			const { type, mimeType, data } = block;
			return { type, mimeType, data };
		}
		case "audio":
		case "video": {
			if (block.durationSec === undefined) {
				return block;
			}
			const { durationSec: _, ...wire } = block;
			return wire;
		}
		case "document": {
			if (block.pageCount === undefined && block.resolution === undefined) {
				return block;
			}
			const { pageCount: _pages, resolution: _resolution, ...wire } = block;
			return wire;
		}
		case "text":
			return block;
	}
}

function gatewayMessage(original: Message): Message {
	let msg = original;
	// Pi gateways send whole messages rather than projecting provider-native content blocks.
	if ((msg.role === "assistant" || msg.role === "toolResult") && msg.usage?.inputTokensByModality !== undefined) {
		const { inputTokensByModality: _, ...usage } = msg.usage;
		msg = { ...msg, usage };
	}
	if (
		msg.role === "assistant" &&
		(msg.streamTiming !== undefined || msg.contextUsage !== undefined || msg.contextModel !== undefined)
	) {
		const { streamTiming: _, contextUsage: _provenance, contextModel: _contextModel, ...message } = msg;
		return message;
	}
	return msg;
}

function missingContent(content: unknown): boolean {
	return content === null || content === undefined;
}

function collectVideoCalls(
	msg: AssistantMessage,
	model: Model<Api>,
	ids: Set<string> | undefined,
): Set<string> | undefined {
	let foreignVideoReadCallIds = ids;
	// Inspect original IDs and signatures before normalization. Inserting a placeholder
	// between text blocks first would break split video JSON and leak its base64 as text.
	for (const block of msg.content) {
		if (block.type !== "toolCall") {
			continue;
		}
		if (block.name === "video_read_call" && !matchesModel(msg, model) && getRecordedVideoCall(block)) {
			foreignVideoReadCallIds ??= new Set();
			foreignVideoReadCallIds.add(block.id);
		} else {
			foreignVideoReadCallIds?.delete(block.id);
		}
	}
	return foreignVideoReadCallIds;
}

function scanInput(content: InputContent[], media: "gateway" | "all", budgetAudio: boolean) {
	// Discover modalities together so a text-only result needs just one pass and no copies.
	let audio = false;
	let video = false;
	let images = false;
	let documents = false;
	let wireContent: InputContent[] | undefined;
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		if (block.type === "audio") {
			audio = true;
		} else if (block.type === "video") {
			video = true;
		} else if (block.type === "image") {
			images = true;
		} else if (block.type === "document") {
			documents = true;
		}
		// Keep the duration available until Responses audio is budgeted.
		if (media === "gateway" && block.type !== "text" && !(budgetAudio && block.type === "audio")) {
			const wire = gatewayBlock(block);
			if (wire !== block) {
				wireContent ??= content.slice();
				wireContent[i] = wire;
			}
		}
	}
	return { audio, video, images, documents, wireContent };
}

function projectRequestMedia(
	content: InputContent[],
	role: "user" | "toolResult",
	projectDocument: ReturnType<typeof documentProjector> | undefined,
	projectRecording: ReturnType<typeof responsesAudioRequestProjector> | undefined,
	media: "gateway" | "all",
): InputContent[] | undefined {
	let updated: InputContent[] | undefined;
	for (let i = content.length - 1; i >= 0; i--) {
		const block = content[i];
		let projected: InputContent;
		if (block.type === "document" && projectDocument) {
			projected = projectDocument(block, role);
		} else if (block.type === "audio" && projectRecording) {
			projected = projectRecording(block, role);
			if (media === "gateway") {
				projected = gatewayBlock(projected);
			}
		} else {
			continue;
		}
		if (projected === block) {
			continue;
		}
		updated ??= content.slice();
		updated[i] = projected;
	}
	return updated;
}

function projectVideos(
	content: InputContent[],
	role: "user" | "toolResult",
	omit: boolean,
	gateway: boolean,
): InputContent[] {
	if (omit) {
		return withoutVideo(content, role);
	}
	if (!gateway) {
		return content;
	}
	return replaceMediaWithPlaceholder(
		content,
		(block): block is Exclude<InputContent, { source: VideoSource }> =>
			block.type !== "video" || block.data !== undefined,
		videoOmission(role, "gateway requires inline video").text,
	);
}
function projectInput(messages: Message[], model: Model<Api>, media: "gateway" | "all"): Message[] {
	const omitAudio = !model.input.includes("audio");
	const omitVideo = !model.input.includes("video");
	const omitImages = media === "all" && !model.input.includes("image");
	const omitDocuments = !model.input.includes("document");
	const budgetAudio = !omitAudio && isResponsesApi(model.api);
	let foreignVideoReadCallIds: Set<string> | undefined;
	let requestMediaMessages: RequestMediaMessage[] | undefined;
	let result: Message[] | undefined;

	const projectAttachments = (
		msg: UserMessage | ToolResultMessage,
		blocks: InputContent[],
		index: number,
	): InputContent[] => {
		const { audio, video, images, documents, wireContent } = scanInput(blocks, media, budgetAudio);
		let content = wireContent ?? blocks;
		if (audio) {
			content = omitAudio ? withoutAudio(content, msg.role) : projectAudio(content, model.api);
		}
		if (video) {
			content = projectVideos(content, msg.role, omitVideo, media === "gateway");
		}
		if (images && omitImages) {
			content = withoutImages(content, msg.role);
		}
		if (documents && omitDocuments) {
			content = withoutDocuments(content, msg.role);
		}
		if ((documents && !omitDocuments) || (audio && budgetAudio)) {
			requestMediaMessages ??= [];
			requestMediaMessages.push({ index, message: msg, content });
		}
		return content;
	};

	const projectMessage = (msg: Message, index: number): Message => {
		// Old journals and untyped custom tools can omit content. Normalize it before replay.
		if (missingContent(msg.content)) {
			return { ...msg, content: [] };
		}
		if (msg.role === "assistant") {
			foreignVideoReadCallIds = collectVideoCalls(msg, model, foreignVideoReadCallIds);
			return msg;
		}
		if (msg.role === "system" || typeof msg.content === "string") {
			return msg;
		}
		const blocks =
			msg.role === "toolResult" && foreignVideoReadCallIds?.has(msg.toolCallId) === true
				? redactForeignVideoRead(msg.content)
				: msg.content;
		const content = projectAttachments(msg, blocks, index);
		return content === msg.content ? msg : { ...msg, content };
	};

	const update = (index: number, message: Message): void => {
		result ??= messages.slice();
		result[index] = message;
	};
	for (const [index, original] of messages.entries()) {
		const projected = projectMessage(media === "gateway" ? gatewayMessage(original) : original, index);
		if (projected !== original) {
			update(index, projected);
		}
	}
	if (requestMediaMessages) {
		// Apply request-wide limits newest first, but leave each kept block in its original position.
		const projectDocument = omitDocuments ? undefined : documentProjector(model, media);
		// Native video adds measured soundtrack audio in onPayload. Keep all eligible recordings
		// until Responses can fit both sources together, so an older clip can still fill the gap.
		const deferAudio = budgetAudio && media === "all" && mayReplayResponsesVideoAudio(messages, model);
		const projectRecording = budgetAudio && !deferAudio ? responsesAudioRequestProjector() : undefined;
		for (const { index, message, content } of requestMediaMessages.reverse()) {
			const updated = projectRequestMedia(content, message.role, projectDocument, projectRecording, media);
			if (!updated) {
				continue;
			}
			update(index, { ...message, content: updated });
		}
	}
	return result ?? messages;
}

function documentProjector(model: Model<Api>, media: "gateway" | "all") {
	const { maxCount = Infinity, maxBytes = Infinity } = documentRequestLimits(model);
	let count = 0;
	let bytes = 0;
	return (block: DocumentAttachment, role: "user" | "toolResult"): DocumentAttachment | TextContent => {
		const reason = documentUnsupportedReason(model, block);
		if (reason !== undefined) {
			return documentOmission(role, reason);
		}
		if (media === "gateway" && block.source) {
			return documentOmission(role, "gateway requires inline documents");
		}
		if (count >= maxCount) {
			return documentOmission(role, `request accepts at most ${maxCount} documents`);
		}
		const size = maxBytes === Infinity ? 0 : (documentByteLength(block) ?? 0);
		if (bytes + size > maxBytes) {
			return documentOmission(role, "combined document size exceeds the request limit");
		}
		count++;
		bytes += size;
		if (media !== "gateway") {
			return block;
		}
		const filename = documentFilename(block.filename);
		return filename === block.filename ? block : { ...block, filename };
	};
}

function withoutImages(content: InputContent[], role: "user" | "toolResult"): InputContent[] {
	return replaceMediaWithPlaceholder(
		content,
		(block) => block.type !== "image",
		role === "user" ? NON_VISION_USER_IMAGE_PLACEHOLDER : NON_VISION_TOOL_IMAGE_PLACEHOLDER,
	);
}

function omitVideoReadMedia(payload: JsonObject): TextContent[] {
	const { frames: _frames, audio: _audio, ...diagnostics } = payload;
	const placeholder: TextContent = { type: "text", text: NATIVE_VIDEO_PLACEHOLDER };
	return Object.keys(diagnostics).length > 0
		? [{ type: "text", text: JSON.stringify(diagnostics) }, placeholder]
		: [placeholder];
}

function redactForeignVideoRead(content: ToolResultMessage["content"]): ToolResultMessage["content"] {
	const redacted: InputContent[] = [];
	let matchedBlock = false;
	for (const block of content) {
		const payload = block.type === "text" ? parseVideoReadMedia(block.text) : undefined;
		if (payload) {
			matchedBlock = true;
			redacted.push(...omitVideoReadMedia(payload));
		} else {
			redacted.push(block);
		}
	}
	if (matchedBlock) {
		return redacted;
	}

	// Native Responses replay also accepts a payload spread over several text blocks.
	const joinedPayload = content.length > 1 ? parseVideoReadMedia(contentText(content)) : undefined;
	if (!joinedPayload) {
		return content;
	}
	const firstTextIndex = content.findIndex((block) => block.type === "text");
	const media: InputContent[] = content.filter((block) => block.type !== "text");
	media.splice(firstTextIndex, 0, ...omitVideoReadMedia(joinedPayload));
	return media;
}

/**
 * Whether portable signatures and thinking blocks from `source` can be replayed to `target`.
 * Interactions handles verified cross-model native steps separately. The legacy Google APIs
 * also share signatures across Gemini 4 text models, including Helium, on the same provider and API.
 * https://aistudio.google.com/docs/choosing-a-model
 */
export function canReplayGoogleThoughtSignature(
	source: Pick<AssistantMessage, "api" | "provider" | "model">,
	target: ReplayModel,
): boolean {
	if (source.provider !== target.provider) {
		return false;
	}
	if (target.api === "google-interactions") {
		return (
			source.model === target.id &&
			["google-interactions", "google-generative-ai", "google-vertex"].includes(source.api)
		);
	}
	return (
		source.api === target.api &&
		(target.api === "google-generative-ai" || target.api === "google-vertex") &&
		(source.model === target.id || (isGemini4TextModelId(source.model) && isGemini4TextModelId(target.id)))
	);
}

/** Whether the target can replay the source's thinking and associated signatures. */
export function canReplayAssistantReasoning(
	source: Pick<AssistantMessage, "api" | "provider" | "model">,
	target: ReplayModel,
): boolean {
	return matchesModel(source, target) || canReplayGoogleThoughtSignature(source, target);
}

function keepThinking(
	block: Extract<AssistantMessage["content"][number], { type: "thinking" }>,
	keepReasoning: boolean,
): boolean {
	// Thinking from another model is dropped unless both models share replayable
	// reasoning (e.g. Gemini 4 text/coding models on the same provider/API).
	if (!keepReasoning) {
		return false;
	}
	// Keep redacted and signed blocks even if the thinking text is empty
	// (OpenAI encrypted reasoning, Gemini signed thought bursts); they are needed for replay.
	if (block.redacted === true || Boolean(block.thinkingSignature)) {
		return true;
	}
	return Boolean(block.thinking) && block.thinking.trim() !== "";
}

/** Length stops with no usable reply are kept in the transcript but not replayed. */
export function isEmptyTruncatedTurn(message: AssistantMessage): boolean {
	return (
		message.stopReason === "length" &&
		(missingContent(message.content) ||
			!message.content.some(
				(block) => block.type === "toolCall" || (block.type === "text" && block.text.trim() !== ""),
			))
	);
}

/** Incomplete or unusable assistant turns are kept in the transcript but never replayed. */
export function isSkippedAssistantTurn(message: AssistantMessage): boolean {
	return message.stopReason === "error" || message.stopReason === "aborted" || isEmptyTruncatedTurn(message);
}

/**
 * Normalize tool call ID for cross-provider compatibility.
 * OpenAI Responses API generates IDs that are 450+ chars with special characters like `|`.
 * Anthropic APIs require IDs matching ^[a-zA-Z0-9_-]+$ (max 64 chars).
 * When supplied, sourceIndices receives each replayed message's original index, or undefined for a synthetic result.
 */
export function transformMessages<TApi extends Api>(
	messages: Message[],
	model: Model<TApi>,
	normalizeToolCallId?: (id: string, model: Model<TApi>, source: AssistantMessage) => string,
	sourceIndices?: (number | undefined)[],
): Message[] {
	// Build a map of original tool call IDs to normalized IDs for the active replayed assistant turn.
	const toolCallIdMap = new Map<string, string>();
	const normalizedMessages = downgradeUnsupportedMedia(messages, model);

	// First pass: transform thinking blocks and tool call IDs.
	const transform = (msg: Message): Message => {
		// System and user messages pass through unchanged
		if (msg.role === "system" || msg.role === "user") {
			return msg;
		}

		if (msg.role === "toolResult") {
			const toolCallId = toolCallIdMap.get(msg.toolCallId);
			return toolCallId === undefined || toolCallId === "" || toolCallId === msg.toolCallId
				? msg
				: { ...msg, toolCallId };
		}
		const assistantMsg = msg;
		if (isSkippedAssistantTurn(assistantMsg)) {
			return assistantMsg;
		}
		toolCallIdMap.clear();
		const keepReasoning = canReplayAssistantReasoning(assistantMsg, model);
		const normalizeId = normalizeToolCallId && !matchesModel(assistantMsg, model) ? normalizeToolCallId : undefined;

		const transformedContent = assistantMsg.content.flatMap((block) => {
			if (block.type === "thinking") {
				return keepThinking(block, keepReasoning) ? block : [];
			}

			if (block.type === "text") {
				if (keepReasoning) {
					return block;
				}
				return {
					type: "text" as const,
					text: block.text,
				};
			}

			const toolCall = block;
			let normalizedToolCall: ToolCall = toolCall;

			if (!keepReasoning && Boolean(toolCall.thoughtSignature)) {
				normalizedToolCall = { ...toolCall };
				delete normalizedToolCall.thoughtSignature;
			}

			if (normalizeId) {
				const normalizedId = normalizeId(toolCall.id, model, assistantMsg);
				if (normalizedId !== toolCall.id) {
					toolCallIdMap.set(toolCall.id, normalizedId);
					normalizedToolCall = { ...normalizedToolCall, id: normalizedId };
				}
			}

			return normalizedToolCall;
		});

		return {
			...assistantMsg,
			content: transformedContent,
		};
	};
	const transformed = normalizedMessages.map(transform);
	return repairOrphanedToolCalls(transformed, sourceIndices);
}

function repairOrphanedToolCalls(transformed: Message[], sourceIndices?: (number | undefined)[]): Message[] {
	// Second pass: insert synthetic empty tool results for orphaned tool calls
	// This preserves thinking signatures and satisfies API requirements
	const result: Message[] = [];
	let pendingToolCalls: ToolCall[] = [];
	const existingToolResultIds = new Set<string>();
	// System messages are transparent to tool-call accounting: one that lands between a tool
	// call and its results is held back and emitted after the results (synthetic ones
	// included), so it never causes a duplicate result for a call that is answered later.
	const heldSystemMessages: Message[] = [];
	const heldSystemIndices: number[] = [];
	const closePendingToolCalls = () => {
		if (pendingToolCalls.length > 0) {
			for (const tc of pendingToolCalls) {
				if (!existingToolResultIds.has(tc.id)) {
					result.push({
						role: "toolResult",
						toolCallId: tc.id,
						toolName: tc.name,
						content: [{ type: "text", text: "No result provided" }],
						isError: true,
						timestamp: Date.now(),
					});
					sourceIndices?.push(undefined);
				}
			}
			pendingToolCalls = [];
			existingToolResultIds.clear();
		}
		result.push(...heldSystemMessages);
		heldSystemMessages.length = 0;
		sourceIndices?.push(...heldSystemIndices);
		heldSystemIndices.length = 0;
	};

	for (let index = 0; index < transformed.length; index++) {
		const msg = transformed[index];
		if (msg.role === "assistant" && isSkippedAssistantTurn(msg)) {
			// Skip errored, aborted, and empty-truncated assistant messages entirely before closing
			// pending tool calls. These are incomplete turns that shouldn't be replayed:
			// - May have partial content (reasoning without message, incomplete tool calls)
			// - Replaying them can cause API errors (e.g., OpenAI "reasoning without following item")
			// - The model should retry from the last valid state
			continue;
		}
		if (msg.role === "assistant" || msg.role === "user") {
			// A new turn interrupts tool flow. Insert synthetic results for orphaned calls.
			closePendingToolCalls();
		}
		if (msg.role === "assistant") {
			pendingToolCalls = msg.content.filter((block) => block.type === "toolCall");
			existingToolResultIds.clear();
		} else if (msg.role === "toolResult") {
			existingToolResultIds.add(msg.toolCallId);
		} else if (msg.role === "system" && pendingToolCalls.length > 0) {
			heldSystemMessages.push(msg);
			if (sourceIndices) {
				heldSystemIndices.push(index);
			}
			continue;
		}
		result.push(msg);
		sourceIndices?.push(index);
	}

	// If the conversation ends with unresolved tool calls, synthesize results now.
	closePendingToolCalls();

	return result;
}
