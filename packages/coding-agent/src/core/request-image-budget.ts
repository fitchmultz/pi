import { createHash } from "node:crypto";
import type {
	Api,
	AssistantMessage,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ImageContent,
	InputContent,
	Message,
	Model,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
} from "@earendil-works/pi-ai";
import { downgradeUnsupportedMedia, videoOmission } from "@earendil-works/pi-ai/utils/transform-messages";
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

function requestSizeOmission(part: InputContent, role: "user" | "toolResult"): string {
	if (part.type === "video" && role === "toolResult") {
		return videoOmission(role, "exceeds model request size limit").text;
	}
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

function positiveLimit(value: number | undefined): number | undefined {
	return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
}

function hasImageLimits(limits: EffectiveImageRequestLimits): boolean {
	return (
		limits.maxRequestBytes !== undefined ||
		limits.maxImagesPerRequest !== undefined ||
		limits.maxImagesPerMessage !== undefined ||
		limits.maxImageBase64Bytes !== undefined ||
		limits.maxImageDimension !== undefined ||
		(limits.manyImagesThreshold !== undefined && limits.manyImagesMaxDimension !== undefined) ||
		!limits.supportsWebp
	);
}

function limitField(
	key: Exclude<keyof EffectiveImageRequestLimits, "supportsWebp" | "resizeOptions">,
	value: number | undefined,
): Partial<EffectiveImageRequestLimits> {
	const limit = positiveLimit(value);
	return limit === undefined ? {} : { [key]: limit };
}

function imageLimits(model: Model<Api>, maxRequestBytes: number | undefined): EffectiveImageRequestLimits {
	const images = model.inputLimits?.images;
	return {
		...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
		...limitField("maxImagesPerRequest", images?.maxPerRequest),
		...limitField("maxImagesPerMessage", images?.maxPerMessage),
		...limitField("maxImageBase64Bytes", images?.maxBase64Bytes),
		...limitField("maxImageDimension", images?.maxDimension),
		...limitField("manyImagesThreshold", images?.manyImagesThreshold),
		...limitField("manyImagesMaxDimension", images?.manyImagesMaxDimension),
		supportsWebp: images?.supportsWebp !== false,
	};
}

export function resolveEffectiveImageRequestLimits(model: Model<Api>): EffectiveImageRequestLimits | undefined {
	const inputLimits = model.inputLimits;
	const maxRequestBytes = positiveLimit(inputLimits?.maxRequestBytes);
	if (!model.input.includes("image")) {
		return maxRequestBytes !== undefined &&
			model.input.some((type) => type === "audio" || type === "video" || type === "document")
			? { maxRequestBytes, supportsWebp: true }
			: undefined;
	}
	const limits = imageLimits(model, maxRequestBytes);
	if (!hasImageLimits(limits)) {
		return undefined;
	}
	const resize = inputLimits?.images?.resize;
	if (resize) {
		limits.resizeOptions = resize;
	}
	return limits;
}

function resolveEffectiveMaxDimension(
	limits: EffectiveImageRequestLimits,
	activeImageCount: number,
): number | undefined {
	const { maxImageDimension, manyImagesThreshold, manyImagesMaxDimension } = limits;
	if (
		manyImagesThreshold === undefined ||
		manyImagesMaxDimension === undefined ||
		activeImageCount <= manyImagesThreshold
	) {
		return maxImageDimension;
	}
	return maxImageDimension !== undefined
		? Math.min(maxImageDimension, manyImagesMaxDimension)
		: manyImagesMaxDimension;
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
		sizeCalculation: (entry) => Math.max(1, entry.result?.data.length ?? 1),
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
		[options?.maxWidth, options?.maxHeight, options?.maxBytes, options?.jpegQuality].join("|"),
	);
	const cached = cache.get(key);
	if (cached !== undefined && cached.kind === "resize") {
		return cached.result;
	}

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
	if (cached !== undefined && cached.kind === "bytes") {
		return cached.result;
	}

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
	if (cached !== undefined && cached.kind === "bytes") {
		return cached.result;
	}

	const compressed = await compressImageLosslessly(Buffer.from(sourceData, "base64"), "image/png").catch(() => null);
	const result =
		compressed?.compressed === true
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
	return mediaBytes + nonMediaChars * 4 + messages.length * 128;
}

interface MediaSlot {
	messageIndex: number;
	partIndex: number;
	sizeOmission: string;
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
	if (signal?.aborted === true) {
		throw new Error("Request aborted");
	}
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

/** A request-local projection. Slots never mutate the saved message or source block. */
class RequestMediaBudget {
	private readonly limits: EffectiveImageRequestLimits;
	private readonly cache: RequestImageFitCache;
	private readonly signal?: AbortSignal;
	private readonly slots: MediaSlot[] = [];
	private readonly images: MediaSlot[] = [];
	private readonly imagesByMessage: MediaSlot[][] = [];
	private totalBytes = 0;
	private changed = false;

	constructor(limits: EffectiveImageRequestLimits, cache: RequestImageFitCache, signal?: AbortSignal) {
		this.limits = limits;
		this.cache = cache;
		this.signal = signal;
	}

	private collect(messages: readonly Message[]): void {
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
					sizeOmission: requestSizeOmission(part, message.role),
					sourceData: part.data ?? "",
					sourceMimeType: part.mimeType,
					currentPart: part,
					currentBytes: 0,
					dropped: false,
					exhausted: false,
				};
				this.slots.push(slot);
				if (part.type === "image") {
					images.push(slot);
					this.images.push(slot);
				}
			}
			if (images.length > 0) {
				this.imagesByMessage.push(images);
			}
		}
	}

	private needsImageChanges(): boolean {
		const { maxImagesPerMessage, maxImagesPerRequest, supportsWebp, maxImageBase64Bytes } = this.limits;
		if (
			maxImagesPerMessage !== undefined &&
			this.imagesByMessage.some((group) => group.length > maxImagesPerMessage)
		) {
			return true;
		}
		if (maxImagesPerRequest !== undefined && this.images.length > maxImagesPerRequest) {
			return true;
		}
		if (!supportsWebp && this.images.some((slot) => slot.sourceMimeType === "image/webp")) {
			return true;
		}
		const dimension = resolveEffectiveMaxDimension(this.limits, this.images.length);
		return (
			(maxImageBase64Bytes !== undefined || dimension !== undefined) &&
			this.images.some((slot) => {
				const { overBytes, overDim } = imageExceedsPerImageLimits(
					slot.sourceData,
					slot.sourceMimeType,
					maxImageBase64Bytes,
					dimension,
				);
				return overBytes || overDim;
			})
		);
	}

	private needsChanges(messages: readonly Message[]): boolean {
		const { maxRequestBytes } = this.limits;
		const needsImages = this.needsImageChanges();
		if (!needsImages && (maxRequestBytes === undefined || roughWireUpperBoundBytes(messages) <= maxRequestBytes)) {
			return false;
		}
		// Exact wire-byte accounting only when near/above a limit.
		this.totalBytes = measureInlineRequestBytes(messages);
		for (const slot of this.slots) {
			slot.currentBytes = slotSerializedBytes(slot.currentPart);
		}
		return needsImages || (maxRequestBytes !== undefined && this.totalBytes > maxRequestBytes);
	}

	private replace(
		slot: MediaSlot,
		currentPart: ImageContent | TextContent,
		notePart?: TextContent,
		requireSmaller = false,
	): void {
		const currentBytes = slotSerializedBytes(currentPart, notePart);
		if (requireSmaller && currentBytes >= slot.currentBytes) {
			return;
		}
		this.totalBytes += currentBytes - slot.currentBytes;
		slot.currentPart = currentPart;
		slot.notePart = notePart;
		slot.currentBytes = currentBytes;
		slot.dropped = currentPart.type === "text";
		this.changed = true;
	}

	private drop(slot: MediaSlot, text: string): void {
		this.replace(slot, { type: "text", text });
	}

	private transcode(slot: MediaSlot, { data, mimeType }: { data: string; mimeType: string }): void {
		this.replace(slot, { type: "image", data, mimeType });
		slot.sourceData = data;
		slot.sourceMimeType = mimeType;
	}

	private applyResize(slot: MediaSlot, resized: ResizedImage, requireSmaller: boolean): void {
		const dimensionsChanged = resized.width !== resized.originalWidth || resized.height !== resized.originalHeight;
		const note = dimensionsChanged ? formatDimensionNote(resized) : undefined;
		const notePart: TextContent | undefined =
			note !== undefined && note !== "" ? { type: "text", text: note } : undefined;
		this.replace(slot, { type: "image", data: resized.data, mimeType: resized.mimeType }, notePart, requireSmaller);
	}

	private dropExcess(images: MediaSlot[], max: number, text: string): void {
		for (let i = 0; i < images.length - max; i++) {
			this.drop(images[i], text);
		}
	}

	// Drop oldest images per message, then oldest remaining images across the request.
	private enforceCounts(): void {
		const { maxImagesPerMessage, maxImagesPerRequest } = this.limits;
		if (maxImagesPerMessage !== undefined) {
			for (const group of this.imagesByMessage) {
				this.dropExcess(group, maxImagesPerMessage, OMITTED_PER_MESSAGE_TEXT);
			}
		}
		if (maxImagesPerRequest !== undefined) {
			this.dropExcess(
				this.images.filter((slot) => !slot.dropped),
				maxImagesPerRequest,
				OMITTED_PER_REQUEST_TEXT,
			);
		}
	}

	private async convertWebp(): Promise<void> {
		for (const slot of this.images) {
			const part = slot.currentPart;
			if (part.type !== "image" || part.mimeType !== "image/webp") {
				continue;
			}
			throwIfAborted(this.signal);
			const transcoded = await transcodeWebpToPngCached(this.cache, part.data);
			if (transcoded) {
				this.transcode(slot, transcoded);
			} else {
				this.drop(slot, OMITTED_WEBP_UNSUPPORTED_TEXT);
			}
		}
	}

	// resizeImage requires strictly < maxBytes; add one to enforce an inclusive base64 cap.
	private maxResizeBytes(): number {
		const max = this.limits.maxImageBase64Bytes;
		return max === undefined ? Number.MAX_SAFE_INTEGER : max + 1;
	}

	private async enforcePerImageLimits(active: MediaSlot[], dimension: number | undefined): Promise<void> {
		const { maxImageBase64Bytes, supportsWebp } = this.limits;
		for (const slot of active) {
			const { overBytes, overDim } = imageExceedsPerImageLimits(
				slot.sourceData,
				slot.sourceMimeType,
				maxImageBase64Bytes,
				dimension,
			);
			if (!overBytes && !overDim) {
				continue;
			}
			throwIfAborted(this.signal);
			// For legacy PNGs above only the byte ceiling, try lossless WebP before lossy resizing.
			if (!overDim && supportsWebp && slot.sourceMimeType === "image/png" && maxImageBase64Bytes !== undefined) {
				const lossless = await compressLosslessWebpCached(this.cache, slot.sourceData);
				if (lossless && lossless.data.length <= maxImageBase64Bytes) {
					this.transcode(slot, lossless);
					continue;
				}
			}
			await this.resizeToImageLimit(slot, dimension);
		}
	}

	private async resizeToImageLimit(slot: MediaSlot, dimension: number | undefined): Promise<void> {
		const resized = await resizeCached(this.cache, slot.sourceData, slot.sourceMimeType, {
			maxWidth: dimension ?? Number.MAX_SAFE_INTEGER,
			maxHeight: dimension ?? Number.MAX_SAFE_INTEGER,
			maxBytes: this.maxResizeBytes(),
			jpegQuality: this.limits.resizeOptions?.jpegQuality ?? 80,
		});
		if (resized) {
			this.applyResize(slot, resized, false);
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
			const omittedBytes = slotSerializedBytes({ type: "text", text: slot.sizeOmission });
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
				this.drop(slot, slot.sizeOmission);
			}
		}
		return true;
	}

	private async resizeTier(
		active: MediaSlot[],
		maxBytes: number,
		options: ImageResizeOptions & { maxBytes: number },
		tier?: number,
	): Promise<void> {
		for (const slot of active) {
			if (this.totalBytes <= maxBytes) {
				break;
			}
			if (
				tier !== undefined &&
				(slot.exhausted || slot.currentPart.type !== "image" || slot.currentPart.data.length <= tier)
			) {
				continue;
			}
			throwIfAborted(this.signal);
			// The gentle pass caps each image at its source length so even small uncompressed PNGs re-encode.
			const resized = await resizeCached(this.cache, slot.sourceData, slot.sourceMimeType, {
				...options,
				maxBytes: tier ?? Math.min(options.maxBytes, slot.sourceData.length),
			});
			if (resized) {
				this.applyResize(slot, resized, true);
			} else if (tier !== undefined) {
				slot.exhausted = true;
			}
		}
	}

	private async fitImages(maxBytes: number, dimension: number | undefined): Promise<void> {
		const active = this.images.filter((slot) => !slot.dropped);
		const profile = this.limits.resizeOptions ?? {};
		const configured = Math.min(profile.maxBytes ?? DEFAULT_IMAGE_RESIZE_MAX_BYTES, this.maxResizeBytes());
		const options = { ...profile, maxBytes: configured };
		if (dimension !== undefined) {
			options.maxWidth = Math.min(profile.maxWidth ?? 2000, dimension);
			options.maxHeight = Math.min(profile.maxHeight ?? 2000, dimension);
		}
		// Gentle oldest-first resize followed by deterministic halving steps. Model-only tiers leave
		// historical cache keys and encoded bytes stable as later turns append.
		await this.resizeTier(active, maxBytes, options);
		for (
			let tier = Math.floor(configured / 2);
			tier >= 1 && this.totalBytes > maxBytes;
			tier = Math.floor(tier / 2)
		) {
			if (tier < maxBytes) {
				await this.resizeTier(active, maxBytes, options, tier);
			}
		}
	}

	private async enforceRequestLimit(maxBytes: number, dimension: number | undefined): Promise<void> {
		const reserved = this.reserveFixedMedia(maxBytes);
		if (reserved) {
			await this.fitImages(maxBytes, dimension);
		}
		// The fixed media already fit with all images omitted. Keep those reservations.
		for (const slot of this.slots) {
			if (this.totalBytes <= maxBytes) {
				break;
			}
			if (!slot.dropped && (!reserved || slot.currentPart.type === "image")) {
				this.drop(slot, slot.sizeOmission);
			}
		}
	}

	async fitContext(context: TranscriptContext): Promise<TranscriptContext> {
		this.collect(context.messages);
		if (this.slots.length === 0 || !this.needsChanges(context.messages)) {
			return context;
		}
		this.enforceCounts();
		if (!this.limits.supportsWebp) {
			await this.convertWebp();
		}
		const active = this.images.filter((slot) => !slot.dropped);
		const dimension = resolveEffectiveMaxDimension(this.limits, active.length);
		if (this.limits.maxImageBase64Bytes !== undefined || dimension !== undefined) {
			await this.enforcePerImageLimits(active, dimension);
		}
		const { maxRequestBytes } = this.limits;
		if (maxRequestBytes !== undefined && this.totalBytes > maxRequestBytes) {
			await this.enforceRequestLimit(maxRequestBytes, dimension);
		}
		return this.changed ? { ...context, messages: buildUpdatedMessages(context.messages, this.slots) } : context;
	}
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
	if (!limits) {
		return context;
	}

	const messages = downgradeUnsupportedMedia(context.messages, model);
	const projected = context.messages === messages ? context : { ...context, messages };
	return new RequestMediaBudget(limits, cache, signal).fitContext(projected);
}

/**
 * Matches `packages/ai/src/api/typesafe-system-one.ts` and `cloudflare-workers-ai-system-one.ts`:
 * System One `assets` mode accepts only PNG and JPEG, whereas `images` and `state-image-urls`
 * accept PNG, JPEG, and WebP. Also honors `model.inputLimits?.images?.supportsWebp === false`
 * (for example llama.cpp classifiers).
 */
function classifierNeedsPngForWebp(model: ClassifierModel<ClassifierApi>): boolean {
	if (model.inputLimits?.images?.supportsWebp === false) {
		return true;
	}
	if (model.api !== "typesafe-system-one" && model.api !== "cloudflare-workers-ai-system-one") {
		return false;
	}
	const imageInput = model.compat?.imageInput;
	if (imageInput !== undefined) {
		return imageInput === "assets";
	}
	return model.api === "typesafe-system-one"
		? model.provider !== "openrouter" && !model.baseUrl.includes("openrouter.ai")
		: !model.id.startsWith("@cf/cloudflare/clef");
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
	if (context.images === undefined || context.images.length === 0 || !classifierNeedsPngForWebp(model)) {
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
