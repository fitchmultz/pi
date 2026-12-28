// Project a request without editing history. Keep the break-only policy in sync with coding-agent's request-image-budget.ts.
import type {
	Api,
	AssistantMessage,
	DocumentAttachment,
	ImageContent,
	InputContent,
	Message,
	Model,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
	VideoContent,
} from "@earendil-works/pi-ai";
import { resolveGoogleInteractionsThreadAnchor } from "@earendil-works/pi-ai/api/google-interactions-thread";
import { hasApi } from "@earendil-works/pi-ai/models";
import { documentOmission } from "@earendil-works/pi-ai/utils/document";
import {
	googleVideoOptions,
	googleVideoRequestLimit,
	googleVideoUnsupportedReason,
} from "@earendil-works/pi-ai/utils/google-video";
import { projectAudio, responsesAudioMaxBase64Chars } from "@earendil-works/pi-ai/utils/media";
import { supportsGoogleInteractionsMidConvoSystemMessages } from "@earendil-works/pi-ai/utils/model-operations";
import {
	countLeadingSystemMessages,
	getCurrentSystemMessage,
	normalizeContext,
} from "@earendil-works/pi-ai/utils/transcript";
import { downgradeUnsupportedMedia, videoOmission } from "@earendil-works/pi-ai/utils/transform-messages";
import { videoWireMimeType } from "@earendil-works/pi-ai/utils/video";
import { isStoredMedia, mediaPlaceholder, type PersistedMessage, type StoredMedia } from "../media/content.ts";
import type { MediaBlobStore } from "../media/contract.ts";
import { digest, type UploadSource } from "../media/google-files.ts";
import { materializeContent, materializeMessages } from "../media/materialize.ts";
import { sha256Hex } from "../media/sha256.ts";
import { imageDimensions } from "../tools/image.ts";
import {
	base64Length,
	DEFAULT_IMAGE_LIMITS,
	fromBase64,
	type ImageLimits,
	type ImageProcessor,
	type PreparedImage,
} from "../tools/image-processor.ts";
import type { GoogleFilesRuntime } from "./google-files.ts";

export type PreparedGenerationRequest = {
	readonly context: TranscriptContext;
	readonly canonicalContext: TranscriptContext;
	readonly prepareFullContext: () => Promise<TranscriptContext>;
};

type Preparation = {
	readonly blobs: MediaBlobStore;
	readonly images?: ImageProcessor | undefined;
	readonly googleFiles?: GoogleFilesRuntime | undefined;
	readonly signal?: AbortSignal;
};

type FilePart = VideoContent | DocumentAttachment;
type Pending = Map<InputContent, StoredMedia>;

/** Give hooks real pi-ai data, with a distinct object for every stored attachment, even when omitted. */
export async function materializeHookMessages(
	model: Model<Api>,
	messages: readonly PersistedMessage[],
	blobs: MediaBlobStore,
	files: WeakMap<object, StoredMedia>,
): Promise<Message[]> {
	const pending: Pending = new Map();
	const deferred = await deferMedia(model, messages, blobs, pending);
	// pi-ai merges adjacent unsupported blocks into a single omission. Separate them during projection only,
	// so a hook can move or delete one attachment independently. No marker reaches a hook or provider.
	const markers = new WeakMap<object, StoredMedia>();
	const end: TextContent = { type: "text", text: "" };
	for (const message of deferred) {
		if (isMediaBearingMessage(message)) {
			message.content = message.content.flatMap((part) => {
				const stored = pending.get(part);
				if (!stored) {
					return [part];
				}
				const start: TextContent = { type: "text", text: "" };
				markers.set(start, stored);
				return [start, part, end];
			});
		}
	}
	const projected = downgradeUnsupportedMedia(deferred, model);
	const result: Message[] = [];
	for (const message of projected) {
		if (!isMediaBearingMessage(message)) {
			result.push(message);
			continue;
		}
		const content: InputContent[] = [];
		let stored: StoredMedia | undefined;
		for (const part of message.content) {
			if (part === end) {
				stored = undefined;
				continue;
			}
			const start = markers.get(part);
			if (start) {
				stored = start;
				continue;
			}
			if (!stored) {
				content.push(part);
				continue;
			}
			const inline = part.type === "text" ? part : (await materializeContent([stored], blobs))[0];
			files.set(inline, stored);
			content.push(inline);
		}
		result.push({ ...message, content });
	}
	return result;
}

/** Stable prefix identity for blob attachments, independent of model, fitting, and expiring URIs. */
export async function canonicalMediaContext(
	messages: readonly PersistedMessage[],
	blobs: MediaBlobStore,
): Promise<TranscriptContext> {
	const projected = messages.map((message) => {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") {
			return message;
		}
		const content = message.content.map((part) => {
			if (!isStoredMedia(part)) {
				return part;
			}
			const label = part.type.charAt(0).toUpperCase() + part.type.slice(1);
			return { type: "text" as const, text: `[${label} ${digest(part)}]` };
		});
		return { ...message, content };
	});
	return normalizeContext({ messages: await materializeMessages(projected, blobs) });
}

/** Fit only a continuation's suffix first. A rejected anchor triggers a fresh full-transcript fit. */
export async function prepareGenerationRequest(
	model: Model<Api>,
	messages: readonly PersistedMessage[],
	options: Preparation,
): Promise<PreparedGenerationRequest> {
	options.signal?.throwIfAborted();
	const pending: Pending = new Map();
	const input = normalizeContext({ messages: await deferMedia(model, messages, options.blobs, pending) });
	options.googleFiles?.protect(input.messages);
	const hasStored = messages.some(
		(message) =>
			(message.role === "user" || message.role === "toolResult") &&
			typeof message.content !== "string" &&
			message.content.some(isStoredMedia),
	);
	const canonicalContext = hasStored ? await canonicalMediaContext(messages, options.blobs) : input;
	const project = async (context: TranscriptContext) => {
		const supported = downgradeUnsupportedMedia(context.messages, model);
		let projected = supported === context.messages ? context : { ...context, messages: supported };
		if (options.googleFiles) {
			projected = await uploadFiles(model, projected, options.googleFiles, pending, options.blobs);
		}
		const fitted = await new RequestMediaBudget(model, options, pending).fitContext(projected);
		if (pending.size === 0) {
			return fitted;
		}
		const inline = new Map<InputContent, InputContent>();
		for (const message of fitted.messages) {
			if (!isMediaBearingMessage(message)) {
				continue;
			}
			for (const part of message.content) {
				const stored = pending.get(part);
				if (stored && part.type !== "text") {
					inline.set(part, (await materializeContent([stored], options.blobs))[0]);
				}
			}
		}
		return replaceMedia(fitted, (part) => inline.get(part) ?? part);
	};
	const fitRequest = async (context: TranscriptContext) => {
		for (;;) {
			options.signal?.throwIfAborted();
			const projected = await project(context);
			if (!options.googleFiles || options.googleFiles.isCurrent(projected.messages)) {
				return projected;
			}
			// Re-project from originals. Still-active files hit the request cache.
		}
	};
	let full: Promise<TranscriptContext> | undefined;
	let revision = options.googleFiles?.revision;
	const prepareFullContext = () => {
		if (revision !== options.googleFiles?.revision) {
			revision = options.googleFiles?.revision;
			full = undefined;
		}
		full ??= fitRequest(input).then((context) => {
			revision = options.googleFiles?.revision;
			return context;
		});
		return full;
	};
	const anchor = resolveGoogleInteractionsThreadAnchor(model, input.messages);
	if (
		anchor &&
		anchor.messageIndex < input.messages.length - 1 &&
		hasApi(model, "google-interactions") &&
		input.messages.some(
			(message) => isMediaBearingMessage(message) && message.content.some((part) => part.type !== "text"),
		)
	) {
		const prefix = canonicalContext.messages.slice(0, anchor.messageIndex + 1);
		const suffix = input.messages.slice(anchor.messageIndex + 1);
		const leading = getCurrentSystemMessage(
			supportsGoogleInteractionsMidConvoSystemMessages(model)
				? prefix.slice(0, countLeadingSystemMessages(prefix))
				: prefix,
		);
		const delta = await fitRequest({ ...input, messages: leading ? [leading, ...suffix] : suffix });
		const context = { ...input, messages: [...prefix, ...delta.messages.slice(leading ? 1 : 0)] };
		return { context, canonicalContext, prepareFullContext };
	}
	return { context: await prepareFullContext(), canonicalContext, prepareFullContext };
}

// pi-ai uses a file's size to validate raw limits and budget base64 before allocating it. These
// private descriptors exist only after hooks finish. Each becomes inline data, a URI, or an omission.
async function deferMedia(
	model: Model<Api>,
	messages: readonly PersistedMessage[],
	blobs: MediaBlobStore,
	pending: Pending,
): Promise<Message[]> {
	const projected: PersistedMessage[] = [];
	for (const message of messages) {
		if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") {
			projected.push(message);
			continue;
		}
		const content = message.content.slice();
		for (const [index, part] of content.entries()) {
			if (!isStoredMedia(part)) {
				continue;
			}
			const { blobRef, size, sha256: _sha, ...metadata } = part;
			let proxy: InputContent;
			if (metadata.type === "video" || metadata.type === "document") {
				proxy = { ...metadata, source: { kind: "file", path: blobRef, size, mtimeMs: 0 } };
			} else if (metadata.type === "audio" && model.input.includes("audio")) {
				const max = responsesAudioMaxBase64Chars(model.api, metadata.mimeType);
				if (max !== undefined && base64Length(size) > max) {
					proxy = { type: "text", text: "(audio omitted: Responses inline audio exceeds 50 MiB)" };
				} else {
					proxy = projectAudio([{ ...metadata, data: "" }], model.api)[0];
				}
			} else {
				proxy = { ...metadata, data: "" };
			}
			pending.set(proxy, part);
			content[index] = proxy;
		}
		projected.push({ ...message, content });
	}
	return materializeMessages(projected, blobs);
}

function deferredBytes(part: InputContent, pending: Pending): number {
	if (part.type !== "audio" && part.type !== "image") {
		return 0;
	}
	const stored = pending.get(part);
	return stored ? base64Length(stored.size) : 0;
}

function replaceMedia(context: TranscriptContext, replace: (part: InputContent) => InputContent): TranscriptContext {
	let messages: Message[] | undefined;
	for (const [index, message] of context.messages.entries()) {
		if (!isMediaBearingMessage(message)) {
			continue;
		}
		let content: InputContent[] | undefined;
		for (const [i, part] of message.content.entries()) {
			if (part.type === "text") {
				continue;
			}
			const replacement = replace(part);
			if (replacement === part) {
				continue;
			}
			content ??= message.content.slice();
			content[i] = replacement;
		}
		if (content) {
			messages ??= context.messages.slice();
			messages[index] = { ...message, content };
		}
	}
	return messages ? { ...context, messages } : context;
}

async function uploadFiles(
	model: Model<Api>,
	context: TranscriptContext,
	files: GoogleFilesRuntime,
	pending: Pending,
	blobs: MediaBlobStore,
): Promise<TranscriptContext> {
	const replacements = new Map<InputContent, InputContent>();
	const candidates: { part: FilePart; role: "user" | "toolResult"; required: boolean; size: number }[] = [];
	const limit = googleVideoRequestLimit(model);
	let deferred = 0;
	for (const message of context.messages) {
		if (!isMediaBearingMessage(message)) {
			continue;
		}
		for (const part of message.content) {
			deferred += deferredBytes(part, pending);
			if ((part.type !== "video" && part.type !== "document") || (!pending.has(part) && part.data === undefined)) {
				continue;
			}
			const reason = part.type === "video" ? googleVideoUnsupportedReason(model, part) : undefined;
			if (reason !== undefined) {
				replacements.set(part, videoOmission(message.role, reason));
				continue;
			}
			const size = slotSerializedBytes(part);
			candidates.push({
				part,
				role: message.role,
				required: requiresUpload(model, part, size, limit),
				size,
			});
		}
	}
	if (candidates.length === 0) {
		return replaceMedia(context, (part) => replacements.get(part) ?? part);
	}
	let bytes =
		deferred + measureInlineRequestBytes(replaceMedia(context, (part) => replacements.get(part) ?? part).messages);
	// Required uploads first. Moving the largest remaining files first minimizes extra uploads.
	candidates.sort((a, b) => (a.required === b.required ? b.size - a.size : Number(b.required) - Number(a.required)));
	for (const { part, role, required, size } of candidates) {
		if (!required && bytes <= limit) {
			break;
		}
		const replacement = await uploadPart(model, part, role, required, files, pending, blobs);
		replacements.set(part, replacement);
		bytes += slotSerializedBytes(replacement) - size;
	}
	return replaceMedia(context, (part) => replacements.get(part) ?? part);
}

function requiresUpload(model: Model<Api>, part: FilePart, size: number, limit: number): boolean {
	const processing = part.type === "video" ? googleVideoOptions(model, part.options).processing : undefined;
	return processing === "auto" || processing === "agentic" || size > limit;
}

async function uploadPart(
	model: Model<Api>,
	part: FilePart,
	role: "user" | "toolResult",
	required: boolean,
	files: GoogleFilesRuntime,
	pending: Pending,
	blobs: MediaBlobStore,
): Promise<InputContent> {
	const mimeType = part.type === "video" ? videoWireMimeType(part.mimeType, model.api) : part.mimeType;
	const stored = pending.get(part);
	let source: UploadSource;
	if (stored) {
		const state = await blobs.verify(stored.blobRef);
		if (
			state.kind !== "present" ||
			state.descriptor.size !== stored.size ||
			state.descriptor.sha256 !== stored.sha256
		) {
			const placeholder = mediaPlaceholder(
				stored.type,
				stored.blobRef,
				state.kind === "missing" ? "missing" : "corrupt",
			);
			return placeholder;
		}
		source = {
			mimeType,
			size: stored.size,
			contentSha256: stored.sha256,
			read: () => blobs.readStream(stored.blobRef),
		};
	} else {
		if (part.data === undefined) {
			return part;
		}
		const raw = fromBase64(part.data);
		source = {
			mimeType,
			size: raw.length,
			contentSha256: sha256Hex(raw),
			async *read() {
				yield raw;
			},
		};
	}
	const uri = await files.prepare(source);
	const { data: _data, source: _source, ...metadata } = part;
	const reason = "Gemini Files API upload failed";
	if (uri !== undefined) {
		return { ...metadata, source: { kind: "uri", uri } };
	}
	// Optional uploads only save space. The request fitter can still make room for the inline file.
	if (!required) {
		return part;
	}
	return part.type === "video" ? videoOmission(role, reason) : documentOmission(role, reason);
}
const encoder = new TextEncoder();
const DEFAULT_IMAGE_FIT_CACHE_MAX_BYTES = 100 * 1024 * 1024;

const OMITTED_PER_MESSAGE_TEXT = "[Image omitted: exceeds model per-message image limit.]";
const OMITTED_PER_REQUEST_TEXT = "[Image omitted: exceeds model per-request image limit.]";
const OMITTED_PER_IMAGE_LIMIT_TEXT = "[Image omitted: exceeds model per-image limit.]";
const OMITTED_WEBP_UNSUPPORTED_TEXT = "[Image omitted: could not convert WebP image for this model.]";

function requestSizeOmission(part: InputContent): string {
	const label = part.type.charAt(0).toUpperCase() + part.type.slice(1);
	return `[${label} omitted: exceeds model request size limit.]`;
}

type MediaBearingMessage = (Omit<UserMessage, "content"> & { content: InputContent[] }) | ToolResultMessage;

function isMediaBearingMessage(message: Message): message is MediaBearingMessage {
	return (message.role === "user" || message.role === "toolResult") && typeof message.content !== "string";
}

function jsonBytes(value: unknown): number {
	return encoder.encode(JSON.stringify(value)).byteLength;
}

/** Size a transcript before allocating local media payloads. URI and client references stay references. */
export function measureInlineRequestBytes(messages: readonly Message[]): number {
	let bytes = 2 + Math.max(0, messages.length - 1);
	for (const message of messages) {
		bytes += measureWireMessageBytes(message);
	}
	return bytes;
}

/** Array delimiters are already counted in the empty envelope. */
function inputBytes(content: InputContent[]): number {
	let bytes = Math.max(0, content.length - 1);
	for (const part of content) {
		bytes += slotSerializedBytes(part);
	}
	return bytes;
}

/** Measure only the wire-serialized portion of a message (excludes local toolResult details/usage/nestedCalls). */
function measureWireMessageBytes(message: Message): number {
	switch (message.role) {
		case "system":
			return jsonBytes({
				role: message.role,
				content: message.content,
				...(message.sections ? { sections: message.sections } : {}),
				...(message.toolsAdded ? { toolsAdded: message.toolsAdded } : {}),
				...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved } : {}),
				...(message.providerSummary ? { providerSummary: message.providerSummary } : {}),
			});
		case "user":
			if (Array.isArray(message.content)) {
				return jsonBytes({ role: message.role, content: [] }) + inputBytes(message.content);
			}
			return jsonBytes({ role: message.role, content: message.content });
		case "assistant":
			return jsonBytes({ role: message.role, content: message.content });
		case "toolResult":
			return (
				jsonBytes({
					role: message.role,
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					isError: message.isError,
					content: [],
				}) + inputBytes(message.content)
			);
	}
}

function systemChars(message: SystemMessage): number {
	let nonMediaChars = 0;
	if (typeof message.content === "string") {
		nonMediaChars += message.content.length;
	} else {
		for (const part of message.content) {
			nonMediaChars += part.text.length + 32;
		}
	}
	if (message.sections) {
		nonMediaChars += JSON.stringify(message.sections).length;
	}
	if (message.toolsAdded) {
		nonMediaChars += JSON.stringify(message.toolsAdded).length;
	}
	if (message.toolsRemoved) {
		nonMediaChars += message.toolsRemoved.length * 40;
	}
	if (message.providerSummary) {
		nonMediaChars += JSON.stringify(message.providerSummary).length;
	}
	return nonMediaChars;
}

function assistantChars(message: AssistantMessage): number {
	let nonMediaChars = 0;
	for (const part of message.content) {
		switch (part.type) {
			case "text":
				nonMediaChars += part.text.length + (part.textSignature?.length ?? 0) + 48;
				break;
			case "thinking":
				nonMediaChars += part.thinking.length + (part.thinkingSignature?.length ?? 0) + 48;
				break;
			case "toolCall":
				nonMediaChars +=
					part.name.length +
					part.id.length +
					(part.thoughtSignature?.length ?? 0) +
					JSON.stringify(part.arguments).length +
					64;
				break;
		}
	}
	return nonMediaChars;
}

function roughWireUpperBoundBytes(messages: readonly Message[]): number {
	let mediaBytes = 0;
	let nonMediaChars = 0;
	for (const message of messages) {
		if (message.role === "system") {
			nonMediaChars += systemChars(message);
			continue;
		}
		if (message.role === "assistant") {
			nonMediaChars += assistantChars(message);
			continue;
		}
		if (message.role === "toolResult") {
			nonMediaChars += message.toolCallId.length + message.toolName.length + 64;
		}
		if (typeof message.content === "string") {
			nonMediaChars += message.content.length;
			continue;
		}
		for (const part of message.content) {
			if (part.type === "text") {
				nonMediaChars += part.text.length + 32;
			} else if (part.type === "video" || part.type === "document") {
				mediaBytes += slotSerializedBytes(part);
			} else {
				mediaBytes += part.data.length + part.mimeType.length + 64;
			}
		}
	}
	// UTF-8 multi-byte + JSON escaping worst-case multiplier for non-base64 text.
	return mediaBytes + nonMediaChars * 6 + messages.length * 128;
}

interface MediaSlot {
	messageIndex: number;
	partIndex: number;
	original: InputContent;
	currentPart: InputContent;
	notePart: TextContent | undefined;
	currentBytes: number;
	dropped: boolean;
}

/** Measure a single part for incremental updates to the inline request size. */
function slotSerializedBytes(part: InputContent, notePart?: TextContent): number {
	// Base64 is ASCII and needs no JSON escaping. Never stringify whole attachments to measure them.
	let bytes: number;
	if ((part.type === "video" || part.type === "document") && part.source?.kind === "file") {
		bytes = jsonBytes({ ...part, source: undefined, data: "" }) + base64Length(part.source.size);
	} else if (part.type !== "text" && part.data !== undefined) {
		bytes = jsonBytes({ ...part, data: "" }) + part.data.length;
	} else {
		bytes = jsonBytes(part);
	}
	return bytes + (notePart ? jsonBytes(notePart) + 1 : 0);
}

function buildUpdatedMessages(messages: readonly Message[], slots: readonly MediaSlot[]): Message[] {
	const slotsByMessage = Map.groupBy(slots, (slot) => slot.messageIndex);
	const nextMessages = [...messages];
	for (const [messageIndex, messageSlots] of slotsByMessage) {
		const original = messages[messageIndex];
		if (!isMediaBearingMessage(original)) {
			continue;
		}
		if (!messageSlots.some((slot) => slot.currentPart !== original.content[slot.partIndex])) {
			continue;
		}
		const byPart = new Map(messageSlots.map((slot) => [slot.partIndex, slot]));

		const nextContent: InputContent[] = [];
		for (let i = 0; i < original.content.length; i++) {
			const slot = byPart.get(i);
			if (!slot) {
				nextContent.push(original.content[i]);
				continue;
			}
			nextContent.push(slot.currentPart);
			if (!slot.dropped && slot.notePart) {
				nextContent.push(slot.notePart);
			}
		}
		nextMessages[messageIndex] = { ...original, content: nextContent };
	}
	return nextMessages;
}

// A processor determines the encoding. Keep no sources and never share results across different implementations.
type TransformCache = { bytes: number; entries: Map<string, PreparedImage> };
const transforms = new WeakMap<ImageProcessor, TransformCache>();

async function transform(
	part: ImageContent,
	limits: ImageLimits,
	options: Preparation,
): Promise<PreparedImage | undefined> {
	const processor = options.images;
	if (!processor || limits.maxBytes <= 0) {
		return undefined;
	}
	options.signal?.throwIfAborted();
	const bytes = fromBase64(part.data);
	const key = digest([sha256Hex(bytes), part.mimeType, limits]);
	let cache = transforms.get(processor);
	if (!cache) {
		cache = { bytes: 0, entries: new Map() };
		transforms.set(processor, cache);
	}
	const known = cache.entries.get(key);
	if (known) {
		cache.entries.delete(key);
		cache.entries.set(key, known);
		return known;
	}
	const result = await processor.prepare(bytes, part.mimeType, limits).catch(() => undefined);
	options.signal?.throwIfAborted();
	if (
		!result ||
		result.data.length > limits.maxBytes ||
		(limits.supportsWebp === false && result.mimeType === "image/webp") ||
		(limits.outputMimeType !== undefined && result.mimeType !== limits.outputMimeType)
	) {
		return undefined;
	}
	cacheResult(cache, key, result);
	return result;
}
function cacheResult(cache: TransformCache, key: string, result: PreparedImage): void {
	if (result.data.length <= DEFAULT_IMAGE_FIT_CACHE_MAX_BYTES && !cache.entries.has(key)) {
		cache.entries.set(key, result);
		cache.bytes += result.data.length;
		for (const [id, image] of cache.entries) {
			if (cache.bytes <= DEFAULT_IMAGE_FIT_CACHE_MAX_BYTES) {
				break;
			}
			cache.bytes -= image.data.length;
			cache.entries.delete(id);
		}
	}
}

function overDimension(image: ImageContent, max: number): boolean {
	if (!Number.isFinite(max)) {
		return false;
	}
	const bytes = fromBase64(image.mimeType === "image/jpeg" ? image.data : image.data.slice(0, 40));
	const size = imageDimensions(bytes, image.mimeType) ?? image;
	return (size.width ?? 0) > max || (size.height ?? 0) > max;
}

function dimensionNote(image: PreparedImage): TextContent | undefined {
	if (!image.resized) {
		return undefined;
	}
	const { from, to } = image.resized;
	if (from.width === to.width && from.height === to.height) {
		return undefined;
	}
	return {
		type: "text",
		text: `[Image: original ${from.width}x${from.height}, displayed at ${to.width}x${to.height}. Multiply x coordinates by ${from.width}/${to.width} and y coordinates by ${from.height}/${to.height} to map to original image.]`,
	};
}

class RequestMediaBudget {
	private readonly model: Model<Api>;
	private readonly options: Preparation;
	private readonly pending: Pending;
	private readonly slots: MediaSlot[] = [];
	private readonly images: MediaSlot[] = [];
	private totalBytes = 0;
	private dimension = Infinity;
	private changed = false;

	constructor(model: Model<Api>, options: Preparation, pending: Pending) {
		this.pending = pending;
		this.model = model;
		this.options = options;
	}

	async fitContext(context: TranscriptContext): Promise<TranscriptContext> {
		const limits = this.model.inputLimits;
		if (!limits) {
			return context;
		}
		this.collect(context.messages);
		if (this.slots.length === 0) {
			return context;
		}
		await this.fitIndividualImages();
		const fitted = this.changed
			? { ...context, messages: buildUpdatedMessages(context.messages, this.slots) }
			: context;
		const maxBytes = limits.maxRequestBytes;
		if (maxBytes === undefined) {
			return fitted;
		}
		let deferred = 0;
		for (const slot of this.slots) {
			deferred += deferredBytes(slot.currentPart, this.pending);
		}
		if (deferred + roughWireUpperBoundBytes(fitted.messages) <= maxBytes) {
			return fitted;
		}
		this.totalBytes = deferred + measureInlineRequestBytes(fitted.messages);
		if (this.totalBytes <= maxBytes) {
			return fitted;
		}
		for (const slot of this.slots) {
			slot.currentBytes =
				deferredBytes(slot.currentPart, this.pending) + slotSerializedBytes(slot.currentPart, slot.notePart);
		}
		const reserved = this.reserveFixedMedia(maxBytes);
		if (reserved) {
			await this.fitImages(maxBytes);
		}
		for (const slot of this.slots) {
			if (this.totalBytes <= maxBytes) {
				break;
			}
			if (!slot.dropped && (!reserved || slot.currentPart.type === "image")) {
				this.drop(slot, requestSizeOmission(slot.currentPart));
			}
		}
		return { ...context, messages: buildUpdatedMessages(context.messages, this.slots) };
	}

	private collect(messages: readonly Message[]): void {
		const limits = this.model.inputLimits?.images;
		for (const [messageIndex, message] of messages.entries()) {
			if (!isMediaBearingMessage(message)) {
				continue;
			}
			const images: MediaSlot[] = [];
			for (const [partIndex, part] of message.content.entries()) {
				if (part.type === "text") {
					continue;
				}
				const slot: MediaSlot = {
					messageIndex,
					partIndex,
					original: part,
					currentPart: part,
					currentBytes: 0,
					notePart: undefined,
					dropped: false,
				};
				this.slots.push(slot);
				if (part.type === "image") {
					images.push(slot);
				}
			}
			const excess = Math.max(0, images.length - (limits?.maxPerMessage ?? Infinity));
			for (const image of images.splice(0, excess)) {
				this.drop(image, OMITTED_PER_MESSAGE_TEXT);
			}
			this.images.push(...images);
		}
		const excess = Math.max(0, this.images.length - (limits?.maxPerRequest ?? Infinity));
		for (const image of this.images.splice(0, excess)) {
			this.drop(image, OMITTED_PER_REQUEST_TEXT);
		}
	}

	private drop(slot: MediaSlot, text: string): void {
		const note: TextContent = { type: "text", text };
		if (slot.currentBytes !== 0) {
			this.totalBytes += slotSerializedBytes(note) - slot.currentBytes;
		}
		slot.currentPart = note;
		slot.notePart = undefined;
		slot.dropped = true;
		this.changed = true;
	}

	private resize(slot: MediaSlot, image: PreparedImage): void {
		const part: ImageContent = { type: "image", data: image.data, mimeType: image.mimeType };
		const note = dimensionNote(image);
		if (slot.currentBytes !== 0) {
			const bytes = slotSerializedBytes(part, note);
			if (bytes >= slot.currentBytes) {
				return;
			}
			this.totalBytes += bytes - slot.currentBytes;
			slot.currentBytes = bytes;
		}
		slot.currentPart = part;
		slot.notePart = note;
		this.changed = true;
	}

	private async loadImage(slot: MediaSlot): Promise<void> {
		const stored = this.pending.get(slot.original);
		if (!stored) {
			return;
		}
		const [inline] = await materializeContent([stored], this.options.blobs);
		if (inline.type === "text") {
			this.drop(slot, inline.text);
		} else if (inline.type === "image") {
			slot.original = inline;
			slot.currentPart = inline;
			this.changed = true;
		}
	}

	private async fitIndividualImages(): Promise<void> {
		const limits = this.model.inputLimits?.images;
		if (!limits) {
			return;
		}
		const supportsWebp = limits.supportsWebp !== false;
		if (!supportsWebp) {
			await this.convertWebp();
		}
		const active = this.images.filter((slot) => !slot.dropped);
		this.dimension = Math.min(
			limits.maxDimension ?? Infinity,
			active.length > (limits.manyImagesThreshold ?? Infinity)
				? (limits.manyImagesMaxDimension ?? Infinity)
				: Infinity,
		);
		const maxBytes = limits.maxBase64Bytes ?? Number.MAX_SAFE_INTEGER;
		for (const slot of active) {
			await this.fitImage(slot, maxBytes, supportsWebp);
		}
	}
	private async convertWebp(): Promise<void> {
		for (const slot of this.images) {
			if (slot.currentPart.type !== "image" || slot.currentPart.mimeType !== "image/webp") {
				continue;
			}
			if (this.options.images) {
				await this.loadImage(slot);
			}
			const part = slot.currentPart;
			if (slot.dropped) {
				continue;
			}
			const png = await transform(
				part,
				{
					maxWidth: Number.MAX_SAFE_INTEGER,
					maxHeight: Number.MAX_SAFE_INTEGER,
					maxBytes: Number.MAX_SAFE_INTEGER,
					outputMimeType: "image/png",
					supportsWebp: false,
				},
				this.options,
			);
			if (!png) {
				this.drop(slot, OMITTED_WEBP_UNSUPPORTED_TEXT);
			} else {
				this.resize(slot, png);
				slot.original = slot.currentPart;
			}
		}
	}

	private async fitImage(slot: MediaSlot, maxBytes: number, supportsWebp: boolean): Promise<void> {
		const side = Math.min(this.dimension, Number.MAX_SAFE_INTEGER);
		const pending = this.pending.get(slot.currentPart);
		if (pending?.type === "image") {
			const overBytes = base64Length(pending.size) > maxBytes;
			if (overBytes && !this.options.images) {
				this.drop(slot, OMITTED_PER_IMAGE_LIMIT_TEXT);
				return;
			}
			if (!overBytes && this.dimension === Infinity) {
				return;
			}
			await this.loadImage(slot);
		}
		const part = slot.currentPart;
		if (part.type !== "image") {
			return;
		}
		const tooLarge = overDimension(part, this.dimension);
		if (!tooLarge && part.data.length <= maxBytes) {
			return;
		}
		const fitted = await transform(
			part,
			{
				maxWidth: side,
				maxHeight: side,
				maxBytes,
				supportsWebp,
				preferLosslessWebp: supportsWebp && !tooLarge && part.mimeType === "image/png",
			},
			this.options,
		);
		if (fitted) {
			this.resize(slot, fitted);
		} else {
			this.drop(slot, OMITTED_PER_IMAGE_LIMIT_TEXT);
		}
	}
	private measureFixedMedia() {
		let nonMediaBytes = this.totalBytes;
		const fixedMedia: { slot: MediaSlot; extraBytes: number }[] = [];
		for (const slot of this.slots) {
			if (slot.dropped) {
				continue;
			}
			const omittedBytes = slotSerializedBytes({ type: "text", text: requestSizeOmission(slot.currentPart) });
			const extraBytes = Math.max(0, slot.currentBytes - omittedBytes);
			nonMediaBytes -= extraBytes;
			if (slot.currentPart.type !== "image") {
				fixedMedia.push({ slot, extraBytes });
			}
		}
		return { nonMediaBytes, fixedMedia };
	}

	// Reserve space for the newest recordings and documents that fit with every image omitted.
	// Impossible attachments should not drive unrelated images through the resize tiers.
	private reserveFixedMedia(maxBytes: number): boolean {
		const { nonMediaBytes, fixedMedia } = this.measureFixedMedia();
		if (nonMediaBytes > maxBytes) {
			return false;
		}
		let availableBytes = maxBytes - nonMediaBytes;
		for (const { slot, extraBytes } of fixedMedia.reverse()) {
			if (extraBytes <= availableBytes) {
				availableBytes -= extraBytes;
			} else {
				this.drop(slot, requestSizeOmission(slot.currentPart));
			}
		}
		return true;
	}

	private async fitImages(maxBytes: number): Promise<void> {
		if (!this.options.images) {
			return;
		}
		const limits = this.model.inputLimits?.images;
		const profile = limits?.resize;
		const maxWidth = Math.min(profile?.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth, this.dimension);
		const maxHeight = Math.min(profile?.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight, this.dimension);
		const configured = Math.min(
			profile?.maxBytes ?? DEFAULT_IMAGE_LIMITS.maxBytes,
			(limits?.maxBase64Bytes ?? Infinity) + 1,
		);
		const tier = async (cap?: number) => {
			for (const slot of this.images) {
				if (this.totalBytes <= maxBytes) {
					break;
				}
				if (slot.dropped) {
					continue;
				}
				await this.loadImage(slot);
				const part = slot.original;
				if (
					part.type !== "image" ||
					slot.currentPart.type !== "image" ||
					(cap !== undefined && slot.currentPart.data.length < cap)
				) {
					continue;
				}
				// Durable's base64 cap is inclusive; coding-agent's resizeImage uses a strict inequality.
				const options = {
					maxWidth,
					maxHeight,
					maxBytes: (cap ?? Math.min(configured, part.data.length)) - 1,
					supportsWebp: limits?.supportsWebp !== false,
				};
				const result = await transform(part, options, this.options);
				if (result) {
					this.resize(slot, result);
				}
			}
		};
		await tier();
		for (let cap = Math.floor(configured / 2); cap >= 1 && this.totalBytes > maxBytes; cap = Math.floor(cap / 2)) {
			if (cap < maxBytes) {
				await tier(cap);
			}
		}
	}
}
