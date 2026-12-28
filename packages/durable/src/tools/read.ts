import type { Context } from "@earendil-works/chord/context";
import { characterEnd } from "@earendil-works/chord/output";
import type {
	Api,
	AudioContent,
	DocumentAttachment,
	DocumentOptions,
	Model,
	VideoContent,
	VideoOptions,
} from "@earendil-works/pi-ai";
import { documentUnsupportedReason } from "@earendil-works/pi-ai/utils/document";
import { hasVideoMetadata } from "@earendil-works/pi-ai/utils/google-video";
import { responsesAudioMaxBase64Chars } from "@earendil-works/pi-ai/utils/media";
import { arr, lit, num, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import {
	type BinaryReader,
	type FileInfo,
	getOrThrow,
	type LineScan,
	rangeDecoder,
	startsWithBom,
} from "../env/index.ts";
import { defineTool } from "../harness/define.ts";
import type { ToolDiagnostic, ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "../harness/types.ts";
import { type DeferredMedia, MEDIA_INLINE_MAX_BYTES } from "../media/content.ts";
import {
	isMediaBlobRef,
	type MediaBlobDescriptor,
	type MediaBlobRef,
	type MediaBlobStore,
	type MediaByteReader,
	type MediaKind,
	readMediaRange,
} from "../media/contract.ts";
import { assertSupportedMedia, detectMediaMime, documentFilename } from "../media/mime.ts";
import { sha256Hex } from "../media/sha256.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatLimit,
	formatSize,
	type TruncationResult,
	truncateHeadOf,
	utf8ByteLength,
} from "../truncate.ts";
import type { JsonObject } from "../types.ts";
import { requireEnv } from "./env.ts";
import { detectSupportedImageMimeTypeOf, imageDimensions } from "./image.ts";
import {
	base64Length,
	fromBase64,
	type ImageProcessor,
	INLINE_IMAGE_TYPES,
	imageLimits,
	preparedNotes,
	toBase64,
} from "./image-processor.ts";
import { resolveReadToolPath } from "./path-utils.ts";

const timestampSchema = union([num(), str()], {
	description: "Gemini only. Seconds, MM:SS or HH:MM:SS.",
});

const videoOptionsSchema = obj(
	{
		start: opt(timestampSchema),
		end: opt(timestampSchema),
		fps: opt(num({ description: "Override frame sampling. Positive finite number." })),
		resolution: opt(union([lit("low"), lit("high")], { description: "Gemini only." })),
		layers: opt(
			arr(union([lit("frames"), lit("audio"), lit("transcript")]), {
				description: "Gemini only.",
			}),
		),
		processing: opt(
			union([lit("auto"), lit("static"), lit("agentic")], {
				description: "Static is Gemini only. Omit start, end, fps and layers with auto or agentic.",
			}),
		),
	},
	{
		description: "Omit for normal viewing and transcription. Only set to override video processing.",
	},
);

const readSchema = obj(
	{
		path: opt(str({ description: "Path to the file to read (relative or absolute)" })),
		blobRef: opt(str({ description: "Existing media blob reference (sha256-...) to inspect or attach" })),
		offset: opt(num({ description: "Line or 1-based document page to start from" })),
		limit: opt(num({ description: "Maximum lines or document pages" })),
		video: opt(videoOptionsSchema),
	},
	{ open: true },
);

export type ReadToolInput = Static<typeof readSchema>;

const mediaKindSchema = union([lit("image"), lit("audio"), lit("video"), lit("document")]);

/**
 * What programs such as code mode scripts get: text for text files, an inline image or small audio block, or a
 * deferred blob-backed media descriptor with metadata and note (never raw base64 for videos, documents, or large audio).
 */
const readStructuredOutputSchema = union([
	str(),
	obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true }),
	obj({ type: lit("audio"), mimeType: str(), data: opt(str()), note: opt(str()) }, { open: true }),
	obj(
		{
			type: mediaKindSchema,
			kind: mediaKindSchema,
			blobRef: str(),
			sha256: str(),
			mimeType: str(),
			size: num(),
			filename: opt(str()),
			durationSec: opt(num()),
			pageCount: opt(num()),
			options: opt(obj({}, { open: true })),
			note: str(),
		},
		{ open: true },
	),
]);

export type ReadToolDetails = {
	/** How the shown text was cut; the text itself is the result content. */
	truncation?: Omit<TruncationResult, "content">;
	/**
	 * Id of the conversation's model when the media was read, if it has no support for that modality. For UIs only: the
	 * model gets pi-ai's placeholder per request, so the stored result stays right after a model switch.
	 */
	imageUnsupportedByModel?: string;
	audioUnsupportedByModel?: string;
	videoUnsupportedByModel?: string;
	documentUnsupportedByModel?: string;
	documentUnsupportedReason?: string;
};

const READ_CHUNK = 64 * 1024;
const WAV_HEADER_BYTES = 44;

/** `Array.prototype.slice`'s conversion of an index: NaN is 0, other values truncate toward zero. */
function sliceIndex(value: number): number {
	return Number.isNaN(value) ? 0 : Math.trunc(value);
}

function timestampSeconds(input: number | string, field: "start" | "end"): number {
	let value: number;
	if (typeof input === "number") {
		value = input;
	} else {
		const text = input.trim();
		if (/^\d+(?:\.\d+)?s?$/i.test(text)) {
			value = Number.parseFloat(text);
		} else if (/^\d+:(?:[0-5]?\d:)?[0-5]?\d(?:\.\d+)?$/.test(text)) {
			value = text.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
		} else {
			throw new Error(`Invalid video.${field}: use seconds, MM:SS or HH:MM:SS.`);
		}
	}
	const micros = Math.round(value * 1_000_000);
	if (!Number.isFinite(micros) || value < 0) {
		throw new Error(`video.${field} must be non-negative and finite.`);
	}
	return micros / 1_000_000;
}

function parseVideoOptions(input: Static<typeof videoOptionsSchema>): VideoOptions | undefined {
	const { start, end, fps, layers, resolution, processing } = input;
	const options: VideoOptions = {};
	if (start !== undefined) options.startSec = timestampSeconds(start, "start");
	if (end !== undefined) {
		options.endSec = timestampSeconds(end, "end");
		if (options.endSec <= (options.startSec ?? 0)) {
			throw new Error("video.start must be earlier than video.end.");
		}
	}
	if (fps !== undefined) {
		if (!Number.isFinite(fps) || fps <= 0) {
			throw new Error("video.fps must be a positive, finite number.");
		}
		options.fps = fps;
	}
	if (layers !== undefined) {
		if (layers.length === 0) {
			throw new Error("video.layers must contain at least one layer.");
		}
		options.layers = [...new Set(layers)];
	}
	if ((processing === "auto" || processing === "agentic") && hasVideoMetadata(options)) {
		throw new Error(`video.processing '${processing}' cannot be combined with start, end, fps or layers.`);
	}
	if (resolution !== undefined) options.resolution = resolution;
	if (processing !== undefined) options.processing = processing;
	return Object.keys(options).length > 0 ? options : undefined;
}

function validatePositiveInt(value: number, name: "offset" | "limit"): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive integer.`);
	}
	return value;
}

function rejectPageSelection(offset: number | undefined, limit: number | undefined, label: string): void {
	if (offset !== undefined || limit !== undefined) {
		throw new Error(`offset and limit page selection is not supported for ${label}.`);
	}
}

function documentPageOptions(
	mimeType: string,
	offset: number | undefined,
	limit: number | undefined,
): DocumentOptions | undefined {
	if (offset === undefined && limit === undefined) return undefined;
	if (mimeType !== "application/pdf") {
		throw new Error("offset and limit page selection is only supported for PDF documents.");
	}
	const startPage = offset === undefined ? 1 : validatePositiveInt(offset, "offset");
	const endPage = limit === undefined ? undefined : startPage + validatePositiveInt(limit, "limit") - 1;
	return { startPage, ...(endPage === undefined ? {} : { endPage }) };
}

function binaryMediaReader(reader: BinaryReader, size: number, context: Context): MediaByteReader {
	return {
		size,
		read: async (offset, length) => getOrThrow(await reader.read(offset, length, context)),
	};
}

function blobMediaReader(blobs: MediaBlobStore, descriptor: MediaBlobDescriptor): MediaByteReader {
	return {
		size: descriptor.size,
		read: async (offset, length) => (await blobs.read(descriptor.ref, { offset, length })) ?? new Uint8Array(),
	};
}

function requireMedia(api: ToolExecutionApi): MediaBlobStore {
	const blobs = (api as { readonly media?: MediaBlobStore }).media;
	if (blobs === undefined) throw new Error("No media blob store is available");
	return blobs;
}

/** Portable PCM WAV duration from the standard 44-byte RIFF/WAVE header. */
function pcmWavDuration(header: Uint8Array, totalSize: number): number | undefined {
	if (header.length < WAV_HEADER_BYTES) return undefined;
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	if (
		header[0] !== 0x52 ||
		header[1] !== 0x49 ||
		header[2] !== 0x46 ||
		header[3] !== 0x46 ||
		header[8] !== 0x57 ||
		header[9] !== 0x41 ||
		header[10] !== 0x56 ||
		header[11] !== 0x45 ||
		header[12] !== 0x66 ||
		header[13] !== 0x6d ||
		header[14] !== 0x74 ||
		header[15] !== 0x20 ||
		view.getUint16(20, true) !== 1 ||
		header[36] !== 0x64 ||
		header[37] !== 0x61 ||
		header[38] !== 0x74 ||
		header[39] !== 0x61
	) {
		return undefined;
	}
	const byteRate = view.getUint32(28, true);
	const dataLength = view.getUint32(40, true);
	return byteRate > 0 && dataLength <= totalSize - WAV_HEADER_BYTES ? dataLength / byteRate : undefined;
}

/** Raw byte ceiling for inline audio attachments, combining Durable's threshold and model limits. */
function audioInlineByteLimit(mimeType: string, model: Model<Api> | undefined): number {
	let rawLimit = MEDIA_INLINE_MAX_BYTES;
	if (model !== undefined) {
		const maxRequest = model.inputLimits?.maxRequestBytes;
		if (maxRequest !== undefined && Number.isFinite(maxRequest) && maxRequest > 0) {
			rawLimit = Math.min(rawLimit, Math.floor(maxRequest / 4) * 3);
		}
		const responsesChars = responsesAudioMaxBase64Chars(model.api, mimeType);
		if (responsesChars !== undefined) {
			rawLimit = Math.min(rawLimit, Math.floor(responsesChars / 4) * 3);
		}
	}
	return Math.max(0, rawLimit);
}

/**
 * The decoded start of bytes `[start, end)` of the file, decoded as part of the whole file: all of it, or enough for
 * `truncateHeadOf` within `limits` (more than `maxBytes + 1` bytes, or `maxLines` newlines).
 */
async function readHead(
	reader: BinaryReader,
	start: number,
	end: number,
	skipBom: boolean,
	limits: ReadLimits,
	context: Context,
): Promise<string> {
	const decoder = rangeDecoder();
	let text = "";
	let newlines = 0;
	// The decoded text's UTF-8 size, counted per chunk: counting the whole text at each chunk is quadratic in the limit.
	let size = 0;
	for (let position = skipBom && start === 0 ? 3 : start; position < end; ) {
		const bytes = getOrThrow(await reader.read(position, Math.min(READ_CHUNK, end - position), context));
		if (bytes.length === 0) break;
		position += bytes.length;
		const decoded = decoder.decode(bytes, { stream: true });
		text += decoded;
		size += utf8ByteLength(decoded);
		for (let index = decoded.indexOf("\n"); index !== -1; index = decoded.indexOf("\n", index + 1)) newlines++;
		if (newlines >= limits.maxLines || size > limits.maxBytes + 1) return text;
	}
	return text + decoder.decode();
}

export type ReadToolOptions = {
	/** Resizes and converts images; without one, images within `DEFAULT_IMAGE_LIMITS.maxBytes` pass through as they are. */
	readonly images?: ImageProcessor;
	/** The most lines of text one read returns; default `DEFAULT_MAX_LINES`. */
	readonly maxLines?: number;
	/** The most bytes of text one read returns; default `DEFAULT_MAX_BYTES`. */
	readonly maxBytes?: number;
};

/** The text a read returns at most, the defaults filled in. */
type ReadLimits = { readonly maxLines: number; readonly maxBytes: number };

/**
 * Reads text files, images, audio, video, and documents from the execution environment or an existing media `blobRef`.
 * Remarks about truncation, continuation, and media handling are diagnostics.
 */
export function createReadTool(options: ReadToolOptions = {}): ToolRegistration<typeof readSchema, ReadToolDetails> {
	const formats = options.images === undefined ? "jpg, png, gif, webp" : "jpg, png, gif, webp, bmp";
	const limits: ReadLimits = {
		maxLines: options.maxLines ?? DEFAULT_MAX_LINES,
		maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
	};
	return defineTool({
		name: "read",
		description: `Read the contents of a file or an existing media blobRef. Supports text files, images (${formats}), audio, video, and documents (PDF, Office, ZIP). Media is attached or stored as a blob reference. For text files, output is truncated to ${limits.maxLines} lines or ${formatLimit(limits.maxBytes)} (whichever is hit first). Use offset/limit for large text files or PDF pages. If the text is truncated, continue with offset until complete.`,
		parameters: readSchema,
		structuredOutputSchema: readStructuredOutputSchema,
		// The Harness bounds the result by the same limits: what the read cut to them passes whole.
		outputLimits: limits,
		async execute(args, api, context) {
			const hasPath = args.path !== undefined;
			const hasBlobRef = args.blobRef !== undefined;
			if (hasPath === hasBlobRef) {
				throw new Error("read requires exactly one of path or blobRef.");
			}
			const videoOptions = args.video === undefined ? undefined : parseVideoOptions(args.video);
			const { offset, limit } = args;
			if (hasBlobRef) {
				return readBlob(
					args.blobRef!,
					offset,
					limit,
					args.video !== undefined,
					videoOptions,
					options.images,
					api,
					context,
				);
			}
			const env = requireEnv(api);
			// Messages name the spelling found.
			const { spelling: path, absolutePath } = await resolveReadToolPath(env, args.path!, context);
			const reader = getOrThrow(await env.openBinaryReader(absolutePath, undefined, context));
			try {
				// A concurrent writer can change the file between the scan and the reads. Appending (a growing log) leaves
				// the scanned text as it was; media must be whole. Otherwise the file is read again once.
				for (let attempt = 0; ; attempt++) {
					const before = getOrThrow(await reader.info(context));
					const byteSource = binaryMediaReader(reader, before.size, context);
					const detected = await detectFileMedia(byteSource, path);
					if (args.video !== undefined && detected?.kind !== "video") {
						throw new Error("The video option requires a supported video file.");
					}
					let result: ToolExecutionResult<ReadToolDetails>;
					try {
						if (detected === undefined) {
							result = await readText(reader, path, offset, limit, limits, context);
						} else {
							const model = await activeModel(api, context);
							result = await readFileMedia(
								byteSource,
								before,
								path,
								detected,
								offset,
								limit,
								videoOptions,
								options.images,
								model,
								api,
							);
						}
					} catch (error) {
						if (attempt === 0 && error instanceof Error && error.message === "Media changed while reading") {
							continue;
						}
						if (attempt === 1 && error instanceof Error && error.message === "Media changed while reading") {
							throw new Error(`${path} changed while it was read`);
						}
						throw error;
					}
					const after = getOrThrow(await reader.info(context));
					const unchanged = after.size === before.size && after.mtimeMs === before.mtimeMs;
					if (unchanged || (detected === undefined && after.size > before.size)) return result;
					if (attempt === 1) throw new Error(`${path} changed while it was read`);
				}
			} finally {
				await reader.close(context);
			}
		},
	});
}

type DetectedFileMedia = { readonly kind: MediaKind; readonly mimeType: string };

/**
 * Sniff media from bounded ranged reads only. `detectSupportedImageMimeTypeOf` stays authoritative for images (excluding
 * animated PNGs and invalid BMP headers), while `detectMediaMime` handles audio, video, PDF, Office ZIP, and archives.
 */
async function detectFileMedia(byteSource: MediaByteReader, path: string): Promise<DetectedFileMedia | undefined> {
	const imageMime = await detectSupportedImageMimeTypeOf(byteSource);
	if (imageMime !== undefined) return { kind: "image", mimeType: imageMime };
	const detected = await detectMediaMime(byteSource, undefined, path);
	if (detected === undefined || detected.startsWith("image/")) return undefined;
	return { kind: assertSupportedMedia(detected), mimeType: detected };
}

async function readFileMedia(
	byteSource: MediaByteReader,
	info: FileInfo,
	path: string,
	detected: DetectedFileMedia,
	offset: number | undefined,
	limit: number | undefined,
	videoOptions: VideoOptions | undefined,
	processor: ImageProcessor | undefined,
	model: Model<Api> | undefined,
	api: ToolExecutionApi,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	switch (detected.kind) {
		case "image":
			return readImage(byteSource, info.size, path, detected.mimeType, processor, model, api);
		case "audio":
			rejectPageSelection(offset, limit, "audio");
			return readAudio(byteSource, info.size, path, detected.mimeType, api, model);
		case "video":
			rejectPageSelection(offset, limit, "video");
			return readVideo(byteSource, info.size, path, detected.mimeType, videoOptions, api, model);
		case "document": {
			const pageOptions = documentPageOptions(detected.mimeType, offset, limit);
			return readDocument(byteSource, info.size, info.mtimeMs, path, detected.mimeType, pageOptions, api, model);
		}
	}
}

async function readBlob(
	rawRef: string,
	offset: number | undefined,
	limit: number | undefined,
	hasVideoArg: boolean,
	videoOptions: VideoOptions | undefined,
	processor: ImageProcessor | undefined,
	api: ToolExecutionApi,
	context: Context,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	if (!isMediaBlobRef(rawRef)) {
		throw new Error(`Invalid blobRef: ${rawRef}`);
	}
	const ref: MediaBlobRef = rawRef;
	const blobs = requireMedia(api);
	const state = await blobs.verify(ref);
	if (state.kind !== "present") {
		const code = state.kind === "missing" ? "missing_blob" : "corrupt_blob";
		return {
			output: [],
			isError: true,
			diagnostics: [{ severity: "error", code, message: `Media blob ${ref} is ${state.kind}.` }],
		};
	}
	const { descriptor } = state;
	const reader = blobMediaReader(blobs, descriptor);
	const detected = await detectMediaMime(reader, descriptor.mimeType, descriptor.filename);
	if (detected === undefined) {
		return {
			output: [],
			isError: true,
			diagnostics: [
				{ severity: "error", code: "unsupported_media", message: `Media blob ${ref} has an unsupported format.` },
			],
		};
	}
	const kind = assertSupportedMedia(detected);
	if (hasVideoArg && kind !== "video") {
		throw new Error("The video option requires a supported video file.");
	}
	const label = descriptor.filename ?? "attachment";
	const model = await activeModel(api, context);
	switch (kind) {
		case "image":
			return readImage(reader, descriptor.size, label, detected, processor, model, api, descriptor);
		case "audio": {
			rejectPageSelection(offset, limit, "audio");
			const header = await readMediaRange(reader, 0, Math.min(WAV_HEADER_BYTES, descriptor.size));
			const durationSec = detected === "audio/wav" ? pcmWavDuration(header, descriptor.size) : undefined;
			return buildAudioResult(reader, descriptor, label, detected, durationSec, api.caller, model);
		}
		case "video":
			rejectPageSelection(offset, limit, "video");
			return buildVideoResult(descriptor, label, detected, videoOptions, model);
		case "document": {
			const pageOptions = documentPageOptions(detected, offset, limit);
			const filename = descriptor.filename ?? documentFilename(label);
			return buildDocumentResult(descriptor, label, filename, detected, descriptor.createdAt, pageOptions, model);
		}
	}
}

/**
 * One image block, prepared by `processor` or, without one, as it is when its format is inline and it fits the limits
 * (its size is checked before reading it, its dimensions from its header); otherwise an error result saying why. What
 * happened to the image is an `info` diagnostic, so programs get the bare `ImageContent`. A model without image input
 * sees pi-ai's placeholder instead, decided per request; `details` names it for UIs.
 */
async function readImage(
	byteSource: MediaByteReader,
	sizeBytes: number,
	path: string,
	mimeType: string,
	processor: ImageProcessor | undefined,
	model: Model<Api> | undefined,
	api: ToolExecutionApi,
	existingDescriptor?: MediaBlobDescriptor,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const limits = imageLimits(model);
	const imageUnsupportedByModel = model === undefined || model.input.includes("image") ? undefined : model.id;
	let image: { readonly data: string; readonly mimeType: string };
	let preparedBytes: Uint8Array;
	const notes: string[] = [];
	if (processor !== undefined) {
		const bytes = await readMediaRange(byteSource, 0, sizeBytes);
		const prepared = await processor.prepare(bytes, mimeType, limits);
		if (prepared === undefined)
			return imageError(`${path} is an image (${mimeType}) that cannot be prepared for the model`);
		image = prepared;
		preparedBytes = fromBase64(prepared.data);
		notes.push(...preparedNotes(prepared));
	} else {
		if (!INLINE_IMAGE_TYPES.has(mimeType)) {
			return imageError(
				`${path} is an image (${mimeType}) that needs converting, and no image processor is configured`,
			);
		}
		if (mimeType === "image/webp" && limits.supportsWebp === false) {
			return imageError(
				`${path} is an image (image/webp) that needs converting because the model does not support WebP, and no image processor is configured`,
			);
		}
		const unshrinkable = "and no image processor is configured to shrink it";
		if (base64Length(sizeBytes) > limits.maxBytes) {
			return imageError(
				`${path} is an image (${mimeType}) of ${formatSize(sizeBytes)}, too large to send, ${unshrinkable}`,
			);
		}
		const bytes = await readMediaRange(byteSource, 0, sizeBytes);
		const dimensions = imageDimensions(bytes, mimeType);
		if (dimensions === undefined) return imageError(`${path} is an image (${mimeType}) whose size cannot be read`);
		if (dimensions.width > limits.maxWidth || dimensions.height > limits.maxHeight) {
			return imageError(
				`${path} is an image (${mimeType}) of ${dimensions.width}x${dimensions.height}, larger than ${limits.maxWidth}x${limits.maxHeight}, ${unshrinkable}`,
			);
		}
		preparedBytes = bytes;
		image = { data: toBase64(bytes), mimeType };
	}
	const note = [`Read image file ${path} [${image.mimeType}].`, ...notes].join(" ");
	const diagnostics: ToolDiagnostic[] = [{ severity: "info", code: "image", message: note }];
	const details = imageUnsupportedByModel === undefined ? undefined : { imageUnsupportedByModel };
	const blobs = (api as { readonly media?: MediaBlobStore }).media;
	if (blobs !== undefined && preparedBytes.byteLength > MEDIA_INLINE_MAX_BYTES) {
		const filename = existingDescriptor?.filename ?? documentFilename(path);
		const sameAsStored =
			existingDescriptor !== undefined &&
			image.mimeType === existingDescriptor.mimeType &&
			preparedBytes.byteLength === existingDescriptor.size &&
			sha256Hex(preparedBytes) === existingDescriptor.sha256;
		const stored = sameAsStored
			? existingDescriptor
			: await blobs.put(preparedBytes, {
					mimeType: image.mimeType,
					...(filename === undefined ? {} : { filename }),
				});
		const deferred = {
			type: "image" as const,
			blobRef: stored.ref,
			sha256: stored.sha256,
			size: stored.size,
			mimeType: stored.mimeType,
		};
		return {
			output: [deferred],
			structuredOutput: {
				...deferred,
				kind: "image",
				...(filename === undefined ? {} : { filename }),
				note,
			},
			...(details === undefined ? {} : { details }),
			diagnostics,
		};
	}
	const block = { type: "image" as const, data: image.data, mimeType: image.mimeType };
	return {
		// Nested callers (such as code mode) read `structuredOutput` only; omit duplicate base64 from `output`.
		output: api.caller === "tools" ? [] : [block],
		structuredOutput: block,
		...(details === undefined ? {} : { details }),
		diagnostics,
	};
}

async function readAudio(
	byteSource: MediaByteReader,
	sizeBytes: number,
	path: string,
	mimeType: string,
	api: ToolExecutionApi,
	model: Model<Api> | undefined,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const header = await readMediaRange(byteSource, 0, Math.min(WAV_HEADER_BYTES, sizeBytes));
	const durationSec = mimeType === "audio/wav" ? pcmWavDuration(header, sizeBytes) : undefined;
	const modelSupportsAudio = model === undefined || model.input.includes("audio");
	const inlineCap = audioInlineByteLimit(mimeType, model);
	// Nested callers (such as code mode) receive a blob-backed handle rather than inline base64 across both channels.
	if (api.caller !== "tools" && modelSupportsAudio && sizeBytes <= inlineCap) {
		const bytes = await readMediaRange(byteSource, 0, sizeBytes);
		return inlineAudioResult(bytes, path, mimeType, durationSec);
	}
	const blobs = requireMedia(api);
	const descriptor = await blobs.putReader(byteSource, sizeBytes, {
		mimeType,
		filename: documentFilename(path),
	});
	return deferredAudioResult(descriptor, path, descriptor.mimeType, durationSec, inlineCap, model);
}

async function buildAudioResult(
	reader: MediaByteReader,
	descriptor: MediaBlobDescriptor,
	label: string,
	mimeType: string,
	durationSec: number | undefined,
	caller: ToolExecutionApi["caller"],
	model: Model<Api> | undefined,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const modelSupportsAudio = model === undefined || model.input.includes("audio");
	const inlineCap = audioInlineByteLimit(mimeType, model);
	if (caller !== "tools" && modelSupportsAudio && descriptor.size <= inlineCap) {
		const bytes = await readMediaRange(reader, 0, descriptor.size);
		return inlineAudioResult(bytes, label, mimeType, durationSec);
	}
	return deferredAudioResult(descriptor, label, mimeType, durationSec, inlineCap, model);
}

function inlineAudioResult(
	bytes: Uint8Array,
	label: string,
	mimeType: string,
	durationSec: number | undefined,
): ToolExecutionResult<ReadToolDetails> {
	const note = `Read audio file ${label} [${mimeType}].`;
	const block: AudioContent = {
		type: "audio",
		data: toBase64(bytes),
		mimeType,
		...(durationSec === undefined ? {} : { durationSec }),
	};
	return {
		output: [block],
		// Omit duplicate base64 from structuredOutput; the inline attachment lives once in `output`.
		structuredOutput: {
			type: "audio",
			mimeType,
			...(durationSec === undefined ? {} : { durationSec }),
			note,
		},
		diagnostics: [{ severity: "info", code: "audio", message: note }],
	};
}

function deferredAudioResult(
	descriptor: MediaBlobDescriptor,
	label: string,
	mimeType: string,
	durationSec: number | undefined,
	inlineCap: number,
	model: Model<Api> | undefined,
): ToolExecutionResult<ReadToolDetails> {
	const unsupported = model !== undefined && !model.input.includes("audio");
	const reason = unsupported
		? `Model ${model.id} does not support audio input; stored externally.`
		: descriptor.size > inlineCap
			? `Audio (${formatSize(descriptor.size)}) exceeds inline limit (${formatSize(inlineCap)}); stored externally.`
			: "Stored externally.";
	const note = `Read audio file ${label} [${mimeType}]. ${reason}`;
	const block: DeferredMedia<AudioContent> = {
		type: "audio",
		blobRef: descriptor.ref,
		sha256: descriptor.sha256,
		size: descriptor.size,
		mimeType,
		...(durationSec === undefined ? {} : { durationSec }),
	};
	return {
		output: [block],
		structuredOutput: {
			type: "audio",
			kind: "audio",
			blobRef: descriptor.ref,
			sha256: descriptor.sha256,
			size: descriptor.size,
			mimeType,
			...(durationSec === undefined ? {} : { durationSec }),
			...(descriptor.filename === undefined ? {} : { filename: descriptor.filename }),
			note,
		},
		...(unsupported ? { details: { audioUnsupportedByModel: model.id } } : {}),
		diagnostics: [{ severity: "info", code: "audio", message: note }],
	};
}

async function readVideo(
	byteSource: MediaByteReader,
	sizeBytes: number,
	path: string,
	mimeType: string,
	videoOptions: VideoOptions | undefined,
	api: ToolExecutionApi,
	model: Model<Api> | undefined,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const blobs = requireMedia(api);
	const descriptor = await blobs.putReader(byteSource, sizeBytes, {
		mimeType,
		filename: documentFilename(path),
	});
	return buildVideoResult(descriptor, path, descriptor.mimeType, videoOptions, model);
}

function buildVideoResult(
	descriptor: MediaBlobDescriptor,
	label: string,
	mimeType: string,
	videoOptions: VideoOptions | undefined,
	model: Model<Api> | undefined,
): ToolExecutionResult<ReadToolDetails> {
	const note = `Read video file ${label} [${mimeType}] (${formatSize(descriptor.size)}).`;
	const block: DeferredMedia<VideoContent> = {
		type: "video",
		blobRef: descriptor.ref,
		sha256: descriptor.sha256,
		size: descriptor.size,
		mimeType,
		...(videoOptions === undefined ? {} : { options: videoOptions }),
	};
	const unsupported = model !== undefined && !model.input.includes("video");
	return {
		output: [block],
		structuredOutput: {
			type: "video",
			kind: "video",
			blobRef: descriptor.ref,
			sha256: descriptor.sha256,
			size: descriptor.size,
			mimeType,
			...(descriptor.filename === undefined ? {} : { filename: descriptor.filename }),
			...(videoOptions === undefined ? {} : { options: videoOptions as unknown as JsonObject }),
			note,
		},
		...(unsupported ? { details: { videoUnsupportedByModel: model.id } } : {}),
		diagnostics: [{ severity: "info", code: "video", message: note }],
	};
}

async function readDocument(
	byteSource: MediaByteReader,
	sizeBytes: number,
	mtimeMs: number,
	path: string,
	mimeType: string,
	pageOptions: DocumentOptions | undefined,
	api: ToolExecutionApi,
	model: Model<Api> | undefined,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const filename = documentFilename(path);
	const blobs = requireMedia(api);
	const descriptor = await blobs.putReader(byteSource, sizeBytes, { mimeType, filename });
	return buildDocumentResult(descriptor, path, filename, descriptor.mimeType, mtimeMs, pageOptions, model);
}

function buildDocumentResult(
	descriptor: MediaBlobDescriptor,
	label: string,
	filename: string,
	mimeType: string,
	mtimeMs: number,
	pageOptions: DocumentOptions | undefined,
	model: Model<Api> | undefined,
): ToolExecutionResult<ReadToolDetails> {
	const note = `Read document file ${label} [${mimeType}] (${formatSize(descriptor.size)}).`;
	const block: DeferredMedia<DocumentAttachment> = {
		type: "document",
		filename,
		blobRef: descriptor.ref,
		sha256: descriptor.sha256,
		size: descriptor.size,
		mimeType,
		...(pageOptions === undefined ? {} : { options: pageOptions }),
	};
	let details: ReadToolDetails | undefined;
	if (model !== undefined) {
		// Pass a synthetic file descriptor only for pi-ai's pure capability/size check; never persist file sources.
		const reason = documentUnsupportedReason(model, {
			type: "document",
			filename,
			mimeType,
			...(pageOptions === undefined ? {} : { options: pageOptions }),
			source: { kind: "file", path: filename, size: descriptor.size, mtimeMs },
		});
		if (reason !== undefined) {
			details = { documentUnsupportedByModel: model.id, documentUnsupportedReason: reason };
		}
	}
	return {
		output: [block],
		structuredOutput: {
			type: "document",
			kind: "document",
			blobRef: descriptor.ref,
			sha256: descriptor.sha256,
			size: descriptor.size,
			mimeType,
			filename,
			...(pageOptions === undefined ? {} : { options: pageOptions as unknown as JsonObject }),
			note,
		},
		...(details === undefined ? {} : { details }),
		diagnostics: [{ severity: "info", code: "document", message: note }],
	};
}

/** Resolve the conversation's active model if configured. */
async function activeModel(api: ToolExecutionApi, context: Context): Promise<Model<Api> | undefined> {
	const ref = (await api.agent(context)).model;
	return ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
}

function imageError(message: string): ToolExecutionResult<ReadToolDetails> {
	return { output: [], isError: true, diagnostics: [{ severity: "error", code: "unsupported_image", message }] };
}

/**
 * The read result for the opened file. It equals decoding the whole file with `TextDecoder`, splitting it on `\n`,
 * and bounding the selected lines with `truncateHead`, while reading only one scan's worth of the file plus the head.
 */
async function readText(
	reader: BinaryReader,
	path: string,
	offset: number | undefined,
	limit: number | undefined,
	limits: ReadLimits,
	context: Context,
) {
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	const startLineDisplay = startLine + 1;
	// Lines are selected like `allLines.slice(startLine, endLine)`, which truncates fractional indices.
	const sliceStart = sliceIndex(startLine);
	// One pass finds the line count and the selection; a selection past the last line ends with it, as `slice` does,
	// and an empty one (a zero or negative limit) is scanned as one line and then ignored.
	// A start beyond any file is scanned from 0 only to count lines; the offset check below then fails as before.
	const scanStart = Number.isSafeInteger(sliceStart) ? sliceStart : 0;
	const requestedEnd = limit === undefined ? undefined : Math.max(scanStart + 1, sliceIndex(startLine + limit));
	const scanEnd = requestedEnd !== undefined && Number.isSafeInteger(requestedEnd) ? requestedEnd : undefined;
	const scanOf = async (endLine: number | undefined): Promise<LineScan> =>
		getOrThrow(
			await reader.scanLines({ startLine: scanStart, ...(endLine === undefined ? {} : { endLine }) }, context),
		);
	let scan = await scanOf(scanEnd);
	const totalFileLines = scan.newlines + 1;
	if (startLine >= totalFileLines) {
		throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
	}

	let userLimitedLines: number | undefined;
	let selectedLineCount = totalFileLines - sliceStart;
	if (limit !== undefined) {
		const endLine = Math.min(startLine + limit, totalFileLines);
		userLimitedLines = endLine - startLine;
		// `slice` counts a negative end from the end of the lines, which only the line count tells; scan again for it.
		const relativeEnd = sliceIndex(endLine);
		const sliceEnd = relativeEnd < 0 ? Math.max(totalFileLines + relativeEnd, 0) : relativeEnd;
		selectedLineCount = Math.max(0, sliceEnd - sliceStart);
		if (selectedLineCount > 0 && relativeEnd < 0) scan = await scanOf(sliceEnd);
	}
	const empty = selectedLineCount === 0;
	// Counted like `truncateHead`: a trailing newline adds no line, and empty text has none.
	const endsWithNewline = !empty && scan.lastLineStart === scan.end && scan.lastLineStart > scan.start;
	const totals = {
		lines: empty || scan.selectedBytes === 0 ? 0 : selectedLineCount - (endsWithNewline ? 1 : 0),
		bytes: empty ? 0 : scan.selectedBytes,
	};
	const firstBytes = getOrThrow(await reader.read(0, 3, context));
	const head = empty ? "" : await readHead(reader, scan.start, scan.end, startsWithBom(firstBytes), limits, context);

	const { content: headText, ...truncation } = truncateHeadOf(head, totals, limits);
	const diagnostics: ToolDiagnostic[] = [];
	let outputText = headText;
	let details: ReadToolDetails | undefined;
	if (truncation.firstLineExceedsLimit) {
		// Show the start of the line, cut at the byte limit on a character boundary. Like `allLines[startLine]`, a
		// fractional start line names no line.
		const integral = Number.isInteger(startLine);
		const lineBytes = new TextEncoder().encode(integral ? (head.split("\n")[0] ?? "") : "");
		const lineSize = integral ? scan.firstLineBytes : 0;
		const end = characterEnd(lineBytes, limits.maxBytes);
		outputText = new TextDecoder().decode(lineBytes.subarray(0, end));
		diagnostics.push({
			severity: "warn",
			code: "truncated",
			message: `Line ${startLineDisplay} is ${formatSize(lineSize)}, exceeds the ${formatSize(limits.maxBytes)} limit; showing its first ${formatSize(end)}. Use bash: sed -n '${startLineDisplay}p' ${path} | tail -c +${end + 1}`,
		});
		details = { truncation: { ...truncation, outputBytes: end, outputLines: 1 } };
	} else if (truncation.truncated) {
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		const limitText = truncation.truncatedBy === "lines" ? "" : ` (${formatSize(limits.maxBytes)} limit)`;
		diagnostics.push({
			severity: "info",
			code: "truncated",
			message: `Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}${limitText}. Use offset=${nextOffset} to continue.`,
		});
		details = { truncation };
	} else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
		const remaining = totalFileLines - (startLine + userLimitedLines);
		const nextOffset = startLine + userLimitedLines + 1;
		diagnostics.push({
			severity: "info",
			message: `${remaining} more lines in file. Use offset=${nextOffset} to continue.`,
		});
	}

	return {
		output: outputText === "" ? [] : [{ type: "text" as const, text: outputText }],
		structuredOutput: outputText,
		...(details === undefined ? {} : { details }),
		diagnostics,
	};
}
