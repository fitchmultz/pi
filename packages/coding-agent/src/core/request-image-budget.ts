import { createHash } from "node:crypto";
import type {
	Api,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ImageContent,
	Message,
	Model,
	TextContent,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	DEFAULT_IMAGE_FIT_CACHE_MAX_BYTES,
	type ImageSlot,
	measureInlineRequestBytes,
	OMITTED_PER_IMAGE_LIMIT_TEXT,
	OMITTED_WEBP_UNSUPPORTED_TEXT,
	RequestMediaBudget,
	roughWireUpperBoundBytes,
	slotSerializedBytes,
} from "@earendil-works/pi-ai/utils/request-media-budget";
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

export { measureInlineRequestBytes, slotSerializedBytes };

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

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted === true) {
		throw new Error("Request aborted");
	}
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
class InlineMediaBudget extends RequestMediaBudget {
	private readonly limits: EffectiveImageRequestLimits;
	private readonly cache: RequestImageFitCache;
	private readonly signal?: AbortSignal;

	constructor(limits: EffectiveImageRequestLimits, cache: RequestImageFitCache, signal?: AbortSignal) {
		super();
		this.limits = limits;
		this.cache = cache;
		this.signal = signal;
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
		if (!supportsWebp && this.images.some((slot) => slot.original.mimeType === "image/webp")) {
			return true;
		}
		const dimension = resolveEffectiveMaxDimension(this.limits, this.images.length);
		return (
			(maxImageBase64Bytes !== undefined || dimension !== undefined) &&
			this.images.some((slot) => {
				const { overBytes, overDim } = imageExceedsPerImageLimits(
					slot.original.data,
					slot.original.mimeType,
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

	private transcode(slot: ImageSlot, { data, mimeType }: { data: string; mimeType: string }): void {
		slot.original = { type: "image", data, mimeType };
		this.replace(slot, slot.original);
	}

	private applyResize(slot: ImageSlot, resized: ResizedImage, requireSmaller: boolean): void {
		const dimensionsChanged = resized.width !== resized.originalWidth || resized.height !== resized.originalHeight;
		const note = dimensionsChanged ? formatDimensionNote(resized) : undefined;
		const notePart: TextContent | undefined =
			note !== undefined && note !== "" ? { type: "text", text: note } : undefined;
		this.replace(slot, { type: "image", data: resized.data, mimeType: resized.mimeType }, notePart, requireSmaller);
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

	private async enforcePerImageLimits(active: ImageSlot[], dimension: number | undefined): Promise<void> {
		const { maxImageBase64Bytes, supportsWebp } = this.limits;
		for (const slot of active) {
			const { overBytes, overDim } = imageExceedsPerImageLimits(
				slot.original.data,
				slot.original.mimeType,
				maxImageBase64Bytes,
				dimension,
			);
			if (!overBytes && !overDim) {
				continue;
			}
			throwIfAborted(this.signal);
			// For legacy PNGs above only the byte ceiling, try lossless WebP before lossy resizing.
			if (!overDim && supportsWebp && slot.original.mimeType === "image/png" && maxImageBase64Bytes !== undefined) {
				const lossless = await compressLosslessWebpCached(this.cache, slot.original.data);
				if (lossless && lossless.data.length <= maxImageBase64Bytes) {
					this.transcode(slot, lossless);
					continue;
				}
			}
			await this.resizeToImageLimit(slot, dimension);
		}
	}

	private async resizeToImageLimit(slot: ImageSlot, dimension: number | undefined): Promise<void> {
		const resized = await resizeCached(this.cache, slot.original.data, slot.original.mimeType, {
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

	private async resizeTier(
		active: ImageSlot[],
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
			const resized = await resizeCached(this.cache, slot.original.data, slot.original.mimeType, {
				...options,
				maxBytes: tier ?? Math.min(options.maxBytes, slot.original.data.length),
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
		await this.enforceRequestLimit(maxBytes, configured, (tier) => this.resizeTier(active, maxBytes, options, tier));
	}

	async fitContext(context: TranscriptContext): Promise<TranscriptContext> {
		this.collect(context.messages);
		if (this.slots.length === 0 || !this.needsChanges(context.messages)) {
			return context;
		}
		this.enforceCounts(this.limits.maxImagesPerMessage, this.limits.maxImagesPerRequest);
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
			await this.fitImages(maxRequestBytes, dimension);
		}
		return this.project(context);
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
	return new InlineMediaBudget(limits, cache, signal).fitContext(projected);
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
