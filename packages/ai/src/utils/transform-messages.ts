import type {
	Api,
	AssistantMessage,
	ImageContent,
	InputContent,
	JsonObject,
	Message,
	Model,
	TextContent,
	ToolCall,
	ToolResultMessage,
	VideoContent,
	VideoSource,
} from "../types.ts";
import { getRecordedVideoCall, parseVideoReadMedia, projectAudio } from "./media.ts";
import { contentText } from "./text.ts";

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
	if (!msg.isError) return undefined;
	const images = msg.content.filter((block): block is ImageContent => block.type === "image");
	if (images.length === 0) return undefined;
	return {
		content: replaceMediaWithPlaceholder(
			projectTextAndImages(msg.content, msg.role),
			(block) => block.type === "text",
			ERROR_TOOL_IMAGE_PLACEHOLDER,
		),
		caption: `Images from the error result of tool call ${msg.toolCallId} (${msg.toolName}):`,
		images,
	};
}

function replaceMediaWithPlaceholder<T extends InputContent, K extends T>(
	content: T[],
	keep: (block: T) => block is K,
	placeholder: string,
): (TextContent | K)[] {
	if (content.every(keep)) return content;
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
export function withoutAudio(
	content: InputContent[],
	role: "user" | "toolResult",
): (TextContent | ImageContent | VideoContent)[] {
	return replaceMediaWithPlaceholder(
		content,
		(block) => block.type !== "audio",
		role === "user" ? USER_AUDIO_PLACEHOLDER : TOOL_AUDIO_PLACEHOLDER,
	);
}

/** Explain why the current request cannot include a video without changing the stored attachment. */
export function videoOmission(role: "user" | "toolResult", reason = "model does not support video"): TextContent {
	return { type: "text", text: `(${role === "user" ? "" : "tool "}video omitted: ${reason})` };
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

/** Project content for adapters whose wire format only carries text and images. */
export function projectTextAndImages(
	content: InputContent[],
	role: "user" | "toolResult",
): (TextContent | ImageContent)[] {
	return withoutVideo(withoutAudio(content, role), role);
}

/** Pi gateways handle image support on the server but cannot resolve local video references. */
export function projectGatewayMessages(messages: Message[], model: Model<Api>): Message[] {
	return projectInput(messages, model, "gateway");
}

/** Project only the attachments the model accepts, keeping message and block order. */
export function downgradeUnsupportedMedia(messages: Message[], model: Model<Api>): Message[] {
	return projectInput(messages, model, "all");
}

function matchesModel(message: AssistantMessage, model: Model<Api>): boolean {
	return message.provider === model.provider && message.api === model.api && message.model === model.id;
}

function projectInput(messages: Message[], model: Model<Api>, media: "gateway" | "all"): Message[] {
	const omitAudio = !model.input.includes("audio");
	const omitVideo = !model.input.includes("video");
	const omitImages = media === "all" && !model.input.includes("image");
	let foreignVideoReadCallIds: Set<string> | undefined;
	let result: Message[] | undefined;
	for (const [index, msg] of messages.entries()) {
		// Old journals and untyped custom tools can omit content. Normalize it before replay.
		if (msg.content == null) {
			result ??= messages.slice();
			result[index] = { ...msg, content: [] };
			continue;
		}
		// Inspect original IDs and signatures before normalization. Inserting a placeholder
		// between text blocks first would break split video JSON and leak its base64 as text.
		if (msg.role === "assistant") {
			for (const block of msg.content) {
				if (block.type !== "toolCall") continue;
				if (block.name === "video_read_call" && !matchesModel(msg, model) && getRecordedVideoCall(block)) {
					foreignVideoReadCallIds ??= new Set();
					foreignVideoReadCallIds.add(block.id);
				} else {
					foreignVideoReadCallIds?.delete(block.id);
				}
			}
			continue;
		}
		if ((msg.role !== "user" && msg.role !== "toolResult") || typeof msg.content === "string") continue;
		let content = msg.content;
		if (msg.role === "toolResult" && foreignVideoReadCallIds?.has(msg.toolCallId)) {
			content = redactForeignVideoRead(content);
		}
		if (omitAudio) content = withoutAudio(content, msg.role);
		else content = projectAudio(content, model.api);
		if (omitVideo) content = withoutVideo(content, msg.role);
		else if (media === "gateway") {
			content = replaceMediaWithPlaceholder(
				content,
				(block): block is Exclude<InputContent, { source: VideoSource }> =>
					block.type !== "video" || block.data !== undefined,
				videoOmission(msg.role, "gateway requires inline video").text,
			);
		}
		if (omitImages) content = withoutImages(content, msg.role);
		if (content === msg.content) continue;
		result ??= messages.slice();
		result[index] = { ...msg, content };
	}
	return result ?? messages;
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
	return Object.keys(diagnostics).length
		? [{ type: "text", text: JSON.stringify(diagnostics) }, placeholder]
		: [placeholder];
}

function redactForeignVideoRead(content: ToolResultMessage["content"]): ToolResultMessage["content"] {
	let matchedBlock = false;
	const redacted = content.flatMap<InputContent>((block) => {
		const payload = block.type === "text" ? parseVideoReadMedia(block.text) : undefined;
		if (!payload) return [block];
		matchedBlock = true;
		return omitVideoReadMedia(payload);
	});
	if (matchedBlock) return redacted;

	// Native Responses replay also accepts a payload spread over several text blocks.
	const joinedPayload = content.length > 1 ? parseVideoReadMedia(contentText(content)) : undefined;
	if (!joinedPayload) return content;
	const firstTextIndex = content.findIndex((block) => block.type === "text");
	const media: InputContent[] = content.filter((block) => block.type !== "text");
	media.splice(firstTextIndex, 0, ...omitVideoReadMedia(joinedPayload));
	return media;
}

const GEMINI_MODEL_VERSION_PATTERN = /gemini(?:-live)?-(\d+)(?:\.(\d+))?/;

function isGemini4TextModelId(modelId: string): boolean {
	const id = modelId.toLowerCase();
	if (id.startsWith("deep-research-") || /(?:^|-)image(?:$|-)/.test(id)) {
		return false;
	}
	const match = id.match(GEMINI_MODEL_VERSION_PATTERN);
	return match !== null && Number.parseInt(match[1], 10) === 4;
}

/**
 * Whether thought signatures and thinking blocks from `source` can be replayed to `target`.
 * Interactions can resume the same Gemini model's Google API history. The legacy Google APIs
 * also share signatures across Gemini 4 text models on the same provider and API.
 */
export function canReplayGoogleThoughtSignature(
	source: Pick<AssistantMessage, "api" | "provider" | "model">,
	target: Pick<Model<Api>, "api" | "provider" | "id">,
): boolean {
	if (source.provider !== target.provider) return false;
	if (target.api === "google-interactions") {
		return (
			source.model === target.id &&
			(source.api === "google-interactions" ||
				source.api === "google-generative-ai" ||
				source.api === "google-vertex")
		);
	}
	return (
		source.api === target.api &&
		(target.api === "google-generative-ai" || target.api === "google-vertex") &&
		(source.model === target.id || (isGemini4TextModelId(source.model) && isGemini4TextModelId(target.id)))
	);
}

/**
 * Normalize tool call ID for cross-provider compatibility.
 * OpenAI Responses API generates IDs that are 450+ chars with special characters like `|`.
 * Anthropic APIs require IDs matching ^[a-zA-Z0-9_-]+$ (max 64 chars).
 */
export function transformMessages<TApi extends Api>(
	messages: Message[],
	model: Model<TApi>,
	normalizeToolCallId?: (id: string, model: Model<TApi>, source: AssistantMessage) => string,
): Message[] {
	// Build a map of original tool call IDs to normalized IDs
	const toolCallIdMap = new Map<string, string>();
	const normalizedMessages = downgradeUnsupportedMedia(messages, model);

	// First pass: transform thinking blocks and tool call IDs.
	const transformed = normalizedMessages.map((msg) => {
		// System and user messages pass through unchanged
		if (msg.role === "system" || msg.role === "user") {
			return msg;
		}

		if (msg.role === "toolResult") {
			const toolCallId = toolCallIdMap.get(msg.toolCallId) || msg.toolCallId;
			return toolCallId === msg.toolCallId ? msg : { ...msg, toolCallId };
		}

		// Assistant messages need transformation check
		if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			const isSameModel = matchesModel(assistantMsg, model);
			const keepReasoning = isSameModel || canReplayGoogleThoughtSignature(assistantMsg, model);

			const transformedContent = assistantMsg.content.flatMap((block) => {
				if (block.type === "thinking") {
					// Thinking from another model is dropped unless both models share replayable
					// reasoning (e.g. Gemini 4 text/coding models on the same provider/API).
					if (!keepReasoning) return [];
					// Keep redacted and signed blocks even if the thinking text is empty
					// (OpenAI encrypted reasoning, Gemini signed thought bursts); they are needed for replay.
					if (block.redacted || block.thinkingSignature) return block;
					if (!block.thinking || block.thinking.trim() === "") return [];
					return block;
				}

				if (block.type === "text") {
					if (keepReasoning) return block;
					return {
						type: "text" as const,
						text: block.text,
					};
				}

				if (block.type === "toolCall") {
					const toolCall = block as ToolCall;
					let normalizedToolCall: ToolCall = toolCall;

					if (!keepReasoning && toolCall.thoughtSignature) {
						normalizedToolCall = { ...toolCall };
						delete (normalizedToolCall as { thoughtSignature?: string }).thoughtSignature;
					}

					if (!isSameModel && normalizeToolCallId) {
						const normalizedId = normalizeToolCallId(toolCall.id, model, assistantMsg);
						if (normalizedId !== toolCall.id) {
							toolCallIdMap.set(toolCall.id, normalizedId);
							normalizedToolCall = { ...normalizedToolCall, id: normalizedId };
						}
					}

					return normalizedToolCall;
				}

				return block;
			});

			return {
				...assistantMsg,
				content: transformedContent,
			};
		}
		return msg;
	});

	// Second pass: insert synthetic empty tool results for orphaned tool calls
	// This preserves thinking signatures and satisfies API requirements
	const result: Message[] = [];
	let pendingToolCalls: ToolCall[] = [];
	let existingToolResultIds = new Set<string>();
	// System messages are transparent to tool-call accounting: one that lands between a tool
	// call and its results is held back and emitted after the results (synthetic ones
	// included), so it never causes a duplicate result for a call that is answered later.
	const heldSystemMessages: Message[] = [];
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
					} as ToolResultMessage);
				}
			}
			pendingToolCalls = [];
			existingToolResultIds = new Set();
		}
		result.push(...heldSystemMessages);
		heldSystemMessages.length = 0;
	};

	for (let i = 0; i < transformed.length; i++) {
		const msg = transformed[i];

		if (msg.role === "assistant") {
			// If we have pending orphaned tool calls from a previous assistant, insert synthetic results now
			closePendingToolCalls();

			// Skip errored/aborted assistant messages entirely.
			// These are incomplete turns that shouldn't be replayed:
			// - May have partial content (reasoning without message, incomplete tool calls)
			// - Replaying them can cause API errors (e.g., OpenAI "reasoning without following item")
			// - The model should retry from the last valid state
			const assistantMsg = msg as AssistantMessage;
			if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
				continue;
			}

			// Track tool calls from this assistant message
			const toolCalls = assistantMsg.content.filter((b) => b.type === "toolCall") as ToolCall[];
			if (toolCalls.length > 0) {
				pendingToolCalls = toolCalls;
				existingToolResultIds = new Set();
			}

			result.push(msg);
		} else if (msg.role === "toolResult") {
			existingToolResultIds.add(msg.toolCallId);
			result.push(msg);
		} else if (msg.role === "system") {
			if (pendingToolCalls.length > 0) {
				heldSystemMessages.push(msg);
			} else {
				result.push(msg);
			}
		} else if (msg.role === "user") {
			// A new user turn interrupts tool flow - insert synthetic results for orphaned calls
			closePendingToolCalls();
			result.push(msg);
		} else {
			result.push(msg);
		}
	}

	// If the conversation ends with unresolved tool calls, synthesize results now.
	closePendingToolCalls();

	return result;
}
