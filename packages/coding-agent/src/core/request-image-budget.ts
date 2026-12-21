import { createHash } from "node:crypto";
import type {
	Api,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ImageContent,
	InputContent,
	Message,
	Model,
	TextContent,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
} from "@earendil-works/pi-ai";
import { downgradeUnsupportedMedia } from "@earendil-works/pi-ai/utils/transform-messages";
import { getImageDimensions } from "@earendil-works/pi-tui/primitives";
import { LRUCache } from "lru-cache";
import { compressImageLosslessly, transcodeWebpToPng } from "../utils/image-lossless.ts";
import {
	DEFAULT_IMAGE_RESIZE_MAX_BYTES,
	formatDimensionNote,
	type ImageResizeOptions,
	type ResizedImage,
	resizeImage,
} from "../utils/image-resize.ts";
import { base64EncodedByteLength } from "./session-archive.ts";

/**
 * Matches Google's 100 MiB inline request payload limit (`packages/ai/src/api/google-catalog.ts`),
 * the largest inline multimodal `maxRequestBytes` limit across Google (100 MiB), Anthropic (32 MiB),
 * and Bedrock (25 MiB), so a single full-limit request never evicts its own prefix entries.
 */
const DEFAULT_IMAGE_FIT_CACHE_MAX_BYTES = 100 * 1024 * 1024;

const OMITTED_PER_MESSAGE_TEXT = "[Image omitted: exceeds model per-message image limit.]";
const OMITTED_PER_REQUEST_TEXT = "[Image omitted: exceeds model per-request image limit.]";
const OMITTED_PER_IMAGE_LIMIT_TEXT = "[Image omitted: exceeds model per-image limit.]";
const OMITTED_WEBP_UNSUPPORTED_TEXT = "[Image omitted: could not convert WebP image for this model.]";

function requestSizeOmission(part: InputContent): string {
	const label = part.type.charAt(0).toUpperCase() + part.type.slice(1);
	return `[${label} omitted: exceeds model request size limit.]`;
}

export interface EffectiveImageRequestLimits {
	maxRequestBytes?: number;
	maxImagesPerRequest?: number;
	maxImagesPerMessage?: number;
	maxImageBase64Bytes?: number;
	maxImageDimension?: number;
	manyImagesThreshold?: number;
	manyImagesMaxDimension?: number;
	supportsWebp: boolean;
	resizeOptions?: ImageResizeOptions;
}

export type CachedImageTransform =
	| { kind: "resize"; result: ResizedImage | null }
	| { kind: "bytes"; result: { data: string; mimeType: string } | null };

export type RequestImageFitCache = LRUCache<string, CachedImageTransform>;

function isPositiveLimit(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1;
}

export function resolveEffectiveImageRequestLimits(model: Model<Api>): EffectiveImageRequestLimits | undefined {
	const maxRequestBytes = isPositiveLimit(model.inputLimits?.maxRequestBytes)
		? Math.floor(model.inputLimits.maxRequestBytes)
		: undefined;
	if (!model.input.includes("image")) {
		return maxRequestBytes !== undefined &&
			(model.input.includes("audio") || model.input.includes("video") || model.input.includes("document"))
			? { maxRequestBytes, supportsWebp: true }
			: undefined;
	}
	const maxImagesPerRequest = isPositiveLimit(model.inputLimits?.images?.maxPerRequest)
		? Math.floor(model.inputLimits.images.maxPerRequest)
		: undefined;
	const maxImagesPerMessage = isPositiveLimit(model.inputLimits?.images?.maxPerMessage)
		? Math.floor(model.inputLimits.images.maxPerMessage)
		: undefined;
	const maxImageBase64Bytes = isPositiveLimit(model.inputLimits?.images?.maxBase64Bytes)
		? Math.floor(model.inputLimits.images.maxBase64Bytes)
		: undefined;
	const maxImageDimension = isPositiveLimit(model.inputLimits?.images?.maxDimension)
		? Math.floor(model.inputLimits.images.maxDimension)
		: undefined;
	const manyImagesThreshold = isPositiveLimit(model.inputLimits?.images?.manyImagesThreshold)
		? Math.floor(model.inputLimits.images.manyImagesThreshold)
		: undefined;
	const manyImagesMaxDimension = isPositiveLimit(model.inputLimits?.images?.manyImagesMaxDimension)
		? Math.floor(model.inputLimits.images.manyImagesMaxDimension)
		: undefined;
	const supportsWebp = model.inputLimits?.images?.supportsWebp !== false;

	if (
		maxRequestBytes === undefined &&
		maxImagesPerRequest === undefined &&
		maxImagesPerMessage === undefined &&
		maxImageBase64Bytes === undefined &&
		maxImageDimension === undefined &&
		(manyImagesThreshold === undefined || manyImagesMaxDimension === undefined) &&
		supportsWebp
	) {
		return undefined;
	}

	return {
		...(maxRequestBytes !== undefined ? { maxRequestBytes } : {}),
		...(maxImagesPerRequest !== undefined ? { maxImagesPerRequest } : {}),
		...(maxImagesPerMessage !== undefined ? { maxImagesPerMessage } : {}),
		...(maxImageBase64Bytes !== undefined ? { maxImageBase64Bytes } : {}),
		...(maxImageDimension !== undefined ? { maxImageDimension } : {}),
		...(manyImagesThreshold !== undefined ? { manyImagesThreshold } : {}),
		...(manyImagesMaxDimension !== undefined ? { manyImagesMaxDimension } : {}),
		supportsWebp,
		...(model.inputLimits?.images?.resize ? { resizeOptions: model.inputLimits.images.resize } : {}),
	};
}

function resolveEffectiveMaxDimension(
	limits: EffectiveImageRequestLimits,
	activeImageCount: number,
): number | undefined {
	const baseMax = limits.maxImageDimension;
	const manyApplies =
		limits.manyImagesThreshold !== undefined &&
		limits.manyImagesMaxDimension !== undefined &&
		activeImageCount > limits.manyImagesThreshold;
	if (!manyApplies) return baseMax;
	return baseMax !== undefined ? Math.min(baseMax, limits.manyImagesMaxDimension!) : limits.manyImagesMaxDimension;
}

function cacheKey(prefix: string, sourceData: string, sourceMimeType: string, extra = ""): string {
	const hash = createHash("sha256");
	hash.update(prefix);
	hash.update("\0");
	hash.update(sourceMimeType);
	hash.update("\0");
	hash.update(extra);
	hash.update("\0");
	hash.update(sourceData);
	return hash.digest("hex");
}

/**
 * Bounded LRU cache of resized image outputs keyed by SHA-256 of source bytes and resize options.
 * Stores only resized outputs (never retains full-size source strings), so repeated turns and
 * cache-warming replays emit byte-identical images without redoing Photon work.
 */
export function createRequestImageFitCache(maxSize: number = DEFAULT_IMAGE_FIT_CACHE_MAX_BYTES): RequestImageFitCache {
	return new LRUCache<string, CachedImageTransform>({
		maxSize,
		sizeCalculation: (entry) => {
			switch (entry.kind) {
				case "resize":
					return Math.max(1, entry.result ? entry.result.data.length : 1);
				case "bytes":
					return Math.max(1, entry.result ? entry.result.data.length : 1);
			}
		},
	});
}

async function resizeCached(
	cache: RequestImageFitCache,
	sourceData: string,
	sourceMimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	const key = cacheKey(
		"resize",
		sourceData,
		sourceMimeType,
		`${options?.maxWidth ?? ""}|${options?.maxHeight ?? ""}|${options?.maxBytes ?? ""}|${options?.jpegQuality ?? ""}`,
	);
	const cached = cache.get(key);
	if (cached !== undefined && cached.kind === "resize") return cached.result;

	const result = await resizeImage(Buffer.from(sourceData, "base64"), sourceMimeType, options).catch(() => null);
	cache.set(key, { kind: "resize", result });
	return result;
}

async function transcodeWebpToPngCached(
	cache: RequestImageFitCache,
	sourceData: string,
): Promise<{ data: string; mimeType: string } | null> {
	const key = cacheKey("webp-to-png", sourceData, "image/webp");
	const cached = cache.get(key);
	if (cached !== undefined && cached.kind === "bytes") return cached.result;

	const pngBytes = await transcodeWebpToPng(Buffer.from(sourceData, "base64")).catch(() => null);
	const result = pngBytes ? { data: Buffer.from(pngBytes).toString("base64"), mimeType: "image/png" } : null;
	cache.set(key, { kind: "bytes", result });
	return result;
}

async function compressLosslessWebpCached(
	cache: RequestImageFitCache,
	sourceData: string,
): Promise<{ data: string; mimeType: string } | null> {
	const key = cacheKey("lossless-webp", sourceData, "image/png");
	const cached = cache.get(key);
	if (cached !== undefined && cached.kind === "bytes") return cached.result;

	const compressed = await compressImageLosslessly(Buffer.from(sourceData, "base64"), "image/png").catch(() => null);
	const result = compressed?.compressed
		? { data: Buffer.from(compressed.bytes).toString("base64"), mimeType: compressed.mimeType }
		: null;
	cache.set(key, { kind: "bytes", result });
	return result;
}

type MediaBearingMessage = (Omit<UserMessage, "content"> & { content: InputContent[] }) | ToolResultMessage;

function isMediaBearingMessage(message: Message): message is MediaBearingMessage {
	return (message.role === "user" || message.role === "toolResult") && Array.isArray(message.content);
}

function jsonBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Size a transcript before allocating local media payloads. URI and client references stay references. */
export function measureInlineRequestBytes(messages: readonly Message[]): number {
	let bytes = 2 + Math.max(0, messages.length - 1);
	for (const message of messages) bytes += measureWireMessageBytes(message);
	return bytes;
}

/** Array delimiters are already counted in the empty envelope. */
function inputBytes(content: InputContent[]): number {
	let bytes = Math.max(0, content.length - 1);
	for (const part of content) bytes += slotSerializedBytes(part);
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

function roughWireUpperBoundBytes(messages: readonly Message[]): number {
	let mediaBytes = 0;
	let nonMediaChars = 0;
	for (const message of messages) {
		if (message.role === "system") {
			if (typeof message.content === "string") {
				nonMediaChars += message.content.length;
			} else {
				for (const part of message.content) {
					nonMediaChars += part.text.length + 32;
				}
			}
			if (message.sections) nonMediaChars += JSON.stringify(message.sections).length;
			if (message.toolsAdded) nonMediaChars += JSON.stringify(message.toolsAdded).length;
			if (message.toolsRemoved) nonMediaChars += message.toolsRemoved.length * 40;
			if (message.providerSummary) nonMediaChars += JSON.stringify(message.providerSummary).length;
		} else if (message.role === "user" || message.role === "toolResult") {
			if (message.role === "toolResult") nonMediaChars += message.toolCallId.length + message.toolName.length + 64;
			if (typeof message.content === "string") {
				nonMediaChars += message.content.length;
			} else {
				for (const part of message.content) {
					if (part.type === "text") nonMediaChars += part.text.length + 32;
					else if (part.type === "video" || part.type === "document") mediaBytes += slotSerializedBytes(part);
					else mediaBytes += part.data.length + part.mimeType.length + 64;
				}
			}
		} else if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "text") {
					nonMediaChars += part.text.length + (part.textSignature?.length ?? 0) + 48;
				} else if (part.type === "thinking") {
					nonMediaChars += part.thinking.length + (part.thinkingSignature?.length ?? 0) + 48;
				} else if (part.type === "toolCall") {
					nonMediaChars +=
						part.name.length +
						part.id.length +
						(part.thoughtSignature?.length ?? 0) +
						JSON.stringify(part.arguments).length +
						64;
				}
			}
		}
	}
	// UTF-8 multi-byte + JSON escaping worst-case multiplier for non-base64 text.
	return mediaBytes + nonMediaChars * 4 + messages.length * 128;
}

interface MediaSlot {
	messageIndex: number;
	partIndex: number;
	sourceData: string;
	sourceMimeType: string;
	currentPart: InputContent;
	notePart?: TextContent;
	currentBytes: number;
	dropped: boolean;
	exhausted: boolean;
}

/** Measure a single part for incremental updates to the inline request size. */
export function slotSerializedBytes(part: InputContent, notePart?: TextContent): number {
	// Base64 is ASCII and needs no JSON escaping. Never stringify whole attachments to measure them.
	let bytes: number;
	if ((part.type === "video" || part.type === "document") && part.source?.kind === "file") {
		bytes = jsonBytes({ ...part, source: undefined, data: "" }) + base64EncodedByteLength(part.source.size);
	} else if (part.type !== "text" && part.data !== undefined) {
		bytes = jsonBytes({ ...part, data: "" }) + part.data.length;
	} else {
		bytes = jsonBytes(part);
	}
	return bytes + (notePart ? jsonBytes(notePart) + 1 : 0);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		throw new Error("Request aborted");
	}
}

function buildUpdatedMessages(messages: readonly Message[], slots: readonly MediaSlot[]): Message[] {
	const slotsByMessage = new Map<number, MediaSlot[]>();
	for (const slot of slots) {
		const list = slotsByMessage.get(slot.messageIndex);
		if (list) list.push(slot);
		else slotsByMessage.set(slot.messageIndex, [slot]);
	}

	const nextMessages = [...messages];
	for (const [messageIndex, messageSlots] of slotsByMessage) {
		const original = messages[messageIndex];
		if (!isMediaBearingMessage(original)) continue;
		const byPart = new Map<number, MediaSlot>();
		let messageChanged = false;
		for (const slot of messageSlots) {
			byPart.set(slot.partIndex, slot);
			if (slot.dropped || slot.currentPart !== original.content[slot.partIndex] || slot.notePart !== undefined) {
				messageChanged = true;
			}
		}
		if (!messageChanged) continue;

		const nextContent: InputContent[] = [];
		for (let i = 0; i < original.content.length; i++) {
			const slot = byPart.get(i);
			if (!slot) {
				nextContent.push(original.content[i]!);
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

function dropSlot(slot: MediaSlot, reasonText: string): number {
	const replacement: TextContent = { type: "text", text: reasonText };
	const nextBytes = slotSerializedBytes(replacement);
	const delta = nextBytes - slot.currentBytes;
	slot.currentPart = replacement;
	slot.notePart = undefined;
	slot.currentBytes = nextBytes;
	slot.dropped = true;
	return delta;
}

function applyReplacedImageSlot(slot: MediaSlot, data: string, mimeType: string): number {
	const nextPart: ImageContent = { type: "image", data, mimeType };
	const nextBytes = slotSerializedBytes(nextPart);
	const delta = nextBytes - slot.currentBytes;
	slot.currentPart = nextPart;
	slot.notePart = undefined;
	slot.sourceData = data;
	slot.sourceMimeType = mimeType;
	slot.currentBytes = nextBytes;
	return delta;
}

function applyResizedSlot(
	slot: MediaSlot,
	resized: ResizedImage,
	options: { requireSmallerBytes?: boolean } = {},
): { applied: boolean; delta: number } {
	const nextPart: ImageContent = {
		type: "image",
		data: resized.data,
		mimeType: resized.mimeType,
	};
	const dimensionsChanged = resized.width !== resized.originalWidth || resized.height !== resized.originalHeight;
	const note = dimensionsChanged ? formatDimensionNote(resized) : undefined;
	const notePart: TextContent | undefined = note ? { type: "text", text: note } : undefined;
	const nextBytes = slotSerializedBytes(nextPart, notePart);
	if (options.requireSmallerBytes !== false && nextBytes >= slot.currentBytes) {
		return { applied: false, delta: 0 };
	}
	const delta = nextBytes - slot.currentBytes;
	slot.currentPart = nextPart;
	slot.notePart = notePart;
	slot.currentBytes = nextBytes;
	return { applied: true, delta };
}

function imageExceedsPerImageLimits(
	data: string,
	mimeType: string,
	maxBase64Bytes: number | undefined,
	maxDimension: number | undefined,
): { overBytes: boolean; overDim: boolean } {
	const overBytes = maxBase64Bytes !== undefined && data.length > maxBase64Bytes;
	let overDim = false;
	if (maxDimension !== undefined) {
		const dims = getImageDimensions(data, mimeType);
		if (dims && (dims.widthPx > maxDimension || dims.heightPx > maxDimension)) {
			overDim = true;
		}
	}
	return { overBytes, overDim };
}

/**
 * Enforce `model.inputLimits` (`maxRequestBytes`, `images.maxPerMessage`, `images.maxPerRequest`)
 * on a projected transcript context without mutating saved session history.
 *
 * When the request already fits within all active limits, returns `context` unchanged so images
 * remain at full resolution with zero resizing overhead. When a limit would be exceeded, shrinks
 * oldest images first via Pi's native `resizeImage()` so the most recent images stay full-size
 * whenever possible, omitting oldest media only as a last resort.
 */
export async function fitContextImagesToRequestLimit(
	model: Model<Api>,
	context: TranscriptContext,
	cache: RequestImageFitCache = createRequestImageFitCache(),
	signal?: AbortSignal,
): Promise<TranscriptContext> {
	const limits = resolveEffectiveImageRequestLimits(model);
	if (!limits) return context;

	const projected = downgradeUnsupportedMedia(context.messages, model);
	if (projected !== context.messages) context = { ...context, messages: projected };

	const slots: MediaSlot[] = [];
	const images: MediaSlot[] = [];
	const slotsByMessage = new Map<number, MediaSlot[]>();
	let maxImagesInAnyMessage = 0;

	for (let messageIndex = 0; messageIndex < context.messages.length; messageIndex++) {
		const message = context.messages[messageIndex]!;
		if (!isMediaBearingMessage(message)) continue;
		let countInMessage = 0;
		for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
			const part = message.content[partIndex]!;
			if (part.type === "text") continue;
			const slot: MediaSlot = {
				messageIndex,
				partIndex,
				sourceData: part.data ?? "",
				sourceMimeType: part.mimeType,
				currentPart: part,
				currentBytes: 0,
				dropped: false,
				exhausted: false,
			};
			slots.push(slot);
			if (part.type !== "image") continue;
			countInMessage++;
			images.push(slot);
			const list = slotsByMessage.get(messageIndex);
			if (list) list.push(slot);
			else slotsByMessage.set(messageIndex, [slot]);
		}
		if (countInMessage > maxImagesInAnyMessage) maxImagesInAnyMessage = countInMessage;
	}

	if (slots.length === 0) return context;

	const exceedsPerMessage =
		limits.maxImagesPerMessage !== undefined && maxImagesInAnyMessage > limits.maxImagesPerMessage;
	const exceedsPerRequest = limits.maxImagesPerRequest !== undefined && images.length > limits.maxImagesPerRequest;
	const needsWebpFallback = !limits.supportsWebp && images.some((slot) => slot.sourceMimeType === "image/webp");
	const fastMaxDim = resolveEffectiveMaxDimension(limits, images.length);
	const anyExceedsPerImageLimit =
		(limits.maxImageBase64Bytes !== undefined || fastMaxDim !== undefined) &&
		images.some((slot) => {
			const check = imageExceedsPerImageLimits(
				slot.sourceData,
				slot.sourceMimeType,
				limits.maxImageBase64Bytes,
				fastMaxDim,
			);
			return check.overBytes || check.overDim;
		});

	if (!exceedsPerMessage && !exceedsPerRequest && !needsWebpFallback && !anyExceedsPerImageLimit) {
		if (limits.maxRequestBytes === undefined) return context;
		if (roughWireUpperBoundBytes(context.messages) <= limits.maxRequestBytes) return context;
	}

	// Exact wire-byte accounting only when near/above a limit.
	let totalBytes = measureInlineRequestBytes(context.messages);
	for (const slot of slots) {
		slot.currentBytes = slotSerializedBytes(slot.currentPart);
	}

	const maxRequestBytes = limits.maxRequestBytes;
	if (
		!exceedsPerMessage &&
		!exceedsPerRequest &&
		!needsWebpFallback &&
		!anyExceedsPerImageLimit &&
		(maxRequestBytes === undefined || totalBytes <= maxRequestBytes)
	) {
		return context;
	}

	let changed = false;

	// Phase 1a: enforce per-message image count cap (drop oldest images in each over-limit message).
	if (limits.maxImagesPerMessage !== undefined) {
		for (const messageSlots of slotsByMessage.values()) {
			const excess = messageSlots.length - limits.maxImagesPerMessage;
			for (let i = 0; i < excess; i++) {
				totalBytes += dropSlot(messageSlots[i]!, OMITTED_PER_MESSAGE_TEXT);
				changed = true;
			}
		}
	}

	// Phase 1b: enforce per-request image count cap (drop oldest remaining images across the request).
	if (limits.maxImagesPerRequest !== undefined) {
		const active = images.filter((slot) => !slot.dropped);
		const excess = active.length - limits.maxImagesPerRequest;
		for (let i = 0; i < excess; i++) {
			totalBytes += dropSlot(active[i]!, OMITTED_PER_REQUEST_TEXT);
			changed = true;
		}
	}

	// Phase 1c: losslessly project WebP -> PNG when the target provider/server lacks WebP decoding
	// (for example llama.cpp / stb_image).
	if (!limits.supportsWebp) {
		for (const slot of images) {
			if (slot.dropped || slot.currentPart.type !== "image" || slot.currentPart.mimeType !== "image/webp") {
				continue;
			}
			throwIfAborted(signal);
			const transcoded = await transcodeWebpToPngCached(cache, slot.currentPart.data);
			if (!transcoded) {
				totalBytes += dropSlot(slot, OMITTED_WEBP_UNSUPPORTED_TEXT);
			} else {
				totalBytes += applyReplacedImageSlot(slot, transcoded.data, transcoded.mimeType);
			}
			changed = true;
		}
	}

	// Phase 1d: enforce hard per-image byte and dimension ceilings (including Anthropic's >20-image
	// 2000px cap) while keeping every image that already satisfies the provider's limits untouched.
	const activeAfterCounts = images.filter((slot) => !slot.dropped);
	const effectiveMaxDim = resolveEffectiveMaxDimension(limits, activeAfterCounts.length);
	if (limits.maxImageBase64Bytes !== undefined || effectiveMaxDim !== undefined) {
		for (const slot of activeAfterCounts) {
			if (slot.currentPart.type !== "image") continue;
			const { overBytes, overDim } = imageExceedsPerImageLimits(
				slot.currentPart.data,
				slot.currentPart.mimeType,
				limits.maxImageBase64Bytes,
				effectiveMaxDim,
			);
			if (!overBytes && !overDim) continue;
			throwIfAborted(signal);

			// For legacy PNGs that exceed only the byte ceiling, try lossless WebP before any lossy resize.
			if (overBytes && !overDim && limits.supportsWebp && slot.currentPart.mimeType === "image/png") {
				const lossless = await compressLosslessWebpCached(cache, slot.currentPart.data);
				if (lossless && lossless.data.length <= limits.maxImageBase64Bytes!) {
					totalBytes += applyReplacedImageSlot(slot, lossless.data, lossless.mimeType);
					changed = true;
					continue;
				}
			}

			const perImageOptions: ImageResizeOptions = {
				maxWidth: effectiveMaxDim ?? Number.MAX_SAFE_INTEGER,
				maxHeight: effectiveMaxDim ?? Number.MAX_SAFE_INTEGER,
				// resizeImage requires strictly `< maxBytes`; +1 enforces an inclusive `<= maxImageBase64Bytes` cap.
				maxBytes:
					limits.maxImageBase64Bytes !== undefined ? limits.maxImageBase64Bytes + 1 : Number.MAX_SAFE_INTEGER,
				jpegQuality: limits.resizeOptions?.jpegQuality ?? 80,
			};
			const resized = await resizeCached(cache, slot.sourceData, slot.sourceMimeType, perImageOptions);
			if (!resized) {
				totalBytes += dropSlot(slot, OMITTED_PER_IMAGE_LIMIT_TEXT);
				changed = true;
				continue;
			}
			const { applied, delta } = applyResizedSlot(slot, resized, { requireSmallerBytes: false });
			if (applied) {
				totalBytes += delta;
				changed = true;
			}
		}
	}

	if (maxRequestBytes !== undefined && totalBytes > maxRequestBytes) {
		// Phase 2: if text/tool history alone exceeds the limit, media changes cannot make the request fit.
		let nonMediaBytes = totalBytes;
		const fixedMedia: { slot: MediaSlot; extraBytes: number }[] = [];
		for (const slot of slots) {
			if (slot.dropped) continue;
			const omittedBytes = slotSerializedBytes({ type: "text", text: requestSizeOmission(slot.currentPart) });
			const extraBytes = Math.max(0, slot.currentBytes - omittedBytes);
			nonMediaBytes -= extraBytes;
			if (slot.currentPart.type !== "image") fixedMedia.push({ slot, extraBytes });
		}
		if (nonMediaBytes <= maxRequestBytes) {
			// Reserve space for the newest recordings and documents that fit with every image omitted.
			// An impossible attachment must not drive unrelated images through the resize tiers.
			let availableBytes = maxRequestBytes - nonMediaBytes;
			for (let i = fixedMedia.length - 1; i >= 0; i--) {
				const { slot, extraBytes } = fixedMedia[i]!;
				if (extraBytes <= availableBytes) {
					availableBytes -= extraBytes;
					continue;
				}
				totalBytes += dropSlot(slot, requestSizeOmission(slot.currentPart));
				changed = true;
			}

			const activeImages = images.filter((slot) => !slot.dropped);
			const configuredMaxBytes = Math.min(
				limits.resizeOptions?.maxBytes ?? DEFAULT_IMAGE_RESIZE_MAX_BYTES,
				limits.maxImageBase64Bytes !== undefined ? limits.maxImageBase64Bytes + 1 : Number.MAX_SAFE_INTEGER,
			);
			const requestResizeBounds: Partial<ImageResizeOptions> =
				effectiveMaxDim !== undefined
					? {
							maxWidth: Math.min(limits.resizeOptions?.maxWidth ?? 2000, effectiveMaxDim),
							maxHeight: Math.min(limits.resizeOptions?.maxHeight ?? 2000, effectiveMaxDim),
						}
					: {};

			// Phase 3: gentle oldest-first resize using the model's resize profile (keeps newest full-size).
			// Cap maxBytes at this image's own source base64 length (intrinsic to the image, independent of
			// later turns for prompt-cache stability) so uncompressed PNGs within 2000x2000 still re-encode
			// to compact JPEG instead of short-circuiting unchanged.
			for (const slot of activeImages) {
				if (totalBytes <= maxRequestBytes) break;
				throwIfAborted(signal);
				const gentleOptions: ImageResizeOptions = {
					...limits.resizeOptions,
					...requestResizeBounds,
					maxBytes: Math.min(configuredMaxBytes, slot.sourceData.length),
				};
				const resized = await resizeCached(cache, slot.sourceData, slot.sourceMimeType, gentleOptions);
				if (resized) {
					const outcome = applyResizedSlot(slot, resized);
					if (outcome.applied) {
						totalBytes += outcome.delta;
						changed = true;
					}
				}
			}

			// Phase 4: tighter oldest-first resize through deterministic halving steps from `configuredMaxBytes`.
			// Because each step depends only on the model's resize cap (not session-wide excess), historical
			// images hit the same cache keys and remain byte-identical as later turns append.
			for (
				let tierMaxBytes = Math.floor(configuredMaxBytes / 2);
				tierMaxBytes >= 1 && totalBytes > maxRequestBytes;
				tierMaxBytes = Math.floor(tierMaxBytes / 2)
			) {
				if (tierMaxBytes >= maxRequestBytes) continue;
				for (const slot of activeImages) {
					if (totalBytes <= maxRequestBytes) break;
					if (slot.dropped || slot.exhausted || slot.currentPart.type !== "image") continue;
					if (slot.currentPart.data.length <= tierMaxBytes) continue;
					throwIfAborted(signal);
					const resized = await resizeCached(cache, slot.sourceData, slot.sourceMimeType, {
						...limits.resizeOptions,
						...requestResizeBounds,
						maxBytes: tierMaxBytes,
					});
					if (!resized) {
						slot.exhausted = true;
						continue;
					}
					const outcome = applyResizedSlot(slot, resized);
					if (outcome.applied) {
						totalBytes += outcome.delta;
						changed = true;
					}
				}
			}

			// Phase 5: omit oldest media first. Only images can be resized or transcoded.
			for (const slot of slots) {
				if (totalBytes <= maxRequestBytes) break;
				if (slot.dropped) continue;
				totalBytes += dropSlot(slot, requestSizeOmission(slot.currentPart));
				changed = true;
			}
		} else {
			// Avoid reading local documents or videos for a request that cannot fit even without media.
			for (const { slot } of fixedMedia) {
				if (
					(slot.currentPart.type !== "document" && slot.currentPart.type !== "video") ||
					slot.currentPart.source?.kind !== "file"
				) {
					continue;
				}
				dropSlot(slot, requestSizeOmission(slot.currentPart));
				changed = true;
			}
		}
	}

	if (!changed) return context;
	const nextMessages = buildUpdatedMessages(context.messages, slots);
	return { ...context, messages: nextMessages };
}

/**
 * Matches `packages/ai/src/api/typesafe-system-one.ts` and `cloudflare-workers-ai-system-one.ts`:
 * System One `assets` mode accepts only PNG and JPEG, whereas `images` and `state-image-urls`
 * accept PNG, JPEG, and WebP. Also honors `model.inputLimits?.images?.supportsWebp === false`
 * (for example llama.cpp classifiers).
 */
function classifierNeedsPngForWebp(model: ClassifierModel<ClassifierApi>): boolean {
	if (model.inputLimits?.images?.supportsWebp === false) return true;
	if (model.api === "typesafe-system-one") {
		const imageInput = model.compat?.imageInput;
		if (imageInput !== undefined) return imageInput === "assets";
		return model.provider !== "openrouter" && !model.baseUrl.includes("openrouter.ai");
	}
	if (model.api === "cloudflare-workers-ai-system-one") {
		const imageInput = model.compat?.imageInput;
		if (imageInput !== undefined) return imageInput === "assets";
		return !model.id.startsWith("@cf/cloudflare/clef");
	}
	return false;
}

/**
 * Losslessly project `image/webp` attachments to `image/png` in memory for classifier endpoints
 * that only decode PNG/JPEG (TypeSafe System One asset mode and llama.cpp).
 */
export async function fitClassifierImagesForModel(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	cache: RequestImageFitCache = createRequestImageFitCache(),
	signal?: AbortSignal,
): Promise<ClassifierContext> {
	if (!context.images?.length || !classifierNeedsPngForWebp(model)) {
		return context;
	}
	if (!context.images.some((image) => image.mimeType === "image/webp")) {
		return context;
	}

	const nextImages: ImageContent[] = [];
	let changed = false;
	for (const image of context.images) {
		if (image.mimeType !== "image/webp") {
			nextImages.push(image);
			continue;
		}
		throwIfAborted(signal);
		const transcoded = await transcodeWebpToPngCached(cache, image.data);
		if (transcoded) {
			nextImages.push({ type: "image", data: transcoded.data, mimeType: transcoded.mimeType });
			changed = true;
		} else {
			nextImages.push(image);
		}
	}
	return changed ? { ...context, images: nextImages } : context;
}
