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
	FileError,
	type FileInfo,
	getOrThrow,
	type LineScan,
	rangeDecoder,
	startsWithBom,
} from "../env/index.ts";
import { defineTool } from "../harness/define.ts";
import type { ToolDiagnostic, ToolExecutionApi, ToolExecutionResult, ToolRegistration } from "../harness/types.ts";
import type { DeferredMedia, PersistedAudio } from "../media/content.ts";
import {
	isMediaBlobRef,
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobDescriptor,
	type MediaBlobRef,
	type MediaBlobStore,
	type MediaByteReader,
	type MediaKind,
	readMediaRange,
} from "../media/contract.ts";
import {
	assertSupportedMedia,
	detectMediaMime,
	documentFilename,
	documentMetadata,
	supportedMediaKind,
} from "../media/mime.ts";
import { sha256Hex } from "../media/sha256.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatLimit,
	formatSize,
	STRUCTURED_MAX_BYTES,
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
import { withMissingPathHint } from "./missing-path.ts";
import { resolveReadToolPath, type ToolPath } from "./path-utils.ts";
import { extractReadJson, type ReadJsonOptions, readJsonSchema } from "./read-json.ts";
import { readStructuredOutputSchema } from "./read-output.ts";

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
		blobRef: opt(
			str({
				description:
					"A stored media reference (sha256-...). In code mode, pass a handle from this run: tools.read({ blobRef: media.handle }).",
			}),
		),
		offset: opt(num({ description: "Line or document page to start from (positive integer, 1-indexed)" })),
		limit: opt(num({ description: "Maximum lines or document pages (positive integer)" })),
		json: opt(readJsonSchema),
		video: opt(videoOptionsSchema),
	},
	{ open: true },
);

export type ReadToolInput = Static<typeof readSchema>;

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
	let cachedOffset = 0;
	let cached: Uint8Array = new Uint8Array(0);
	return {
		size: descriptor.size,
		read: async (offset, length) => {
			const available = Math.max(0, Math.min(length, descriptor.size - offset));
			if (available === 0) return new Uint8Array();
			if (offset >= cachedOffset && offset + available <= cachedOffset + cached.length) {
				const start = offset - cachedOffset;
				return cached.subarray(start, start + available);
			}
			if (available <= READ_CHUNK) {
				const readLength = Math.min(READ_CHUNK, descriptor.size - offset);
				const bytes = (await blobs.read(descriptor.ref, { offset, length: readLength })) ?? new Uint8Array();
				cachedOffset = offset;
				cached = bytes;
				return bytes.subarray(0, available);
			}
			return (await blobs.read(descriptor.ref, { offset, length: available })) ?? new Uint8Array();
		},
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

/** How many remaining pages a continuation notice names. */
const MAX_NAMED_PAGES = 5;

/** Lines shown from the end of the file when the offset is past the end and the call gave no limit. */
const PAST_END_LINES = 100;

type HeadRead = {
	readonly text: string;
	readonly position: number;
	readonly decoder: TextDecoder;
	readonly reachedEnd: boolean;
};

/**
 * The decoded start of bytes `[start, end)` of the file, decoded as part of the whole file: all of it, or enough for
 * `truncateHeadOf` within `limits` (more than `maxBytes + 1` bytes, or `maxLines` newlines). Keeps the decoder and
 * next file position open when stopping early so remaining page-offset measurements can continue seamlessly.
 */
async function readHead(
	reader: BinaryReader,
	start: number,
	end: number,
	skipBom: boolean,
	limits: ReadLimits,
	context: Context,
): Promise<HeadRead> {
	const decoder = rangeDecoder();
	let text = "";
	let newlines = 0;
	// The decoded text's UTF-8 size, counted per chunk: counting the whole text at each chunk is quadratic in the limit.
	let size = 0;
	let position = skipBom && start === 0 ? Math.min(3, end) : start;
	while (position < end) {
		const bytes = getOrThrow(await reader.read(position, Math.min(READ_CHUNK, end - position), context));
		if (bytes.length === 0) break;
		position += bytes.length;
		const decoded = decoder.decode(bytes, { stream: true });
		text += decoded;
		size += utf8ByteLength(decoded);
		for (let index = decoded.indexOf("\n"); index !== -1; index = decoded.indexOf("\n", index + 1)) newlines++;
		if (newlines >= limits.maxLines || size > limits.maxBytes + 1) {
			return { text, position, decoder, reachedEnd: false };
		}
	}
	return { text: text + decoder.decode(), position, decoder, reachedEnd: true };
}

/** Read and decode all bytes in `[start, end)`, stripping a leading UTF-8 BOM only when `start === 0 && skipBom`. */
async function readRangeText(
	reader: BinaryReader,
	start: number,
	end: number,
	skipBom: boolean,
	context: Context,
): Promise<string> {
	const decoder = rangeDecoder();
	let text = "";
	let position = skipBom && start === 0 ? Math.min(3, end) : start;
	while (position < end) {
		const bytes = getOrThrow(await reader.read(position, Math.min(READ_CHUNK, end - position), context));
		if (bytes.length === 0) break;
		position += bytes.length;
		text += decoder.decode(bytes, { stream: true });
	}
	return text + decoder.decode();
}

/**
 * Measure UTF-8 byte lengths of lines starting at `nextLine` (0-indexed) up to `totalFileLines`, bounded by
 * `(MAX_NAMED_PAGES + 1) * limits.maxLines` lines and `(MAX_NAMED_PAGES + 1) * limits.maxBytes` bytes.
 */
async function measureRemainingFileLines(
	reader: BinaryReader,
	head: HeadRead,
	scanEnd: number,
	fileSize: number,
	shownLines: number,
	nextLine: number,
	totalFileLines: number,
	limits: ReadLimits,
	context: Context,
): Promise<(line: number) => number | undefined> {
	const maxMeasuredLines = (MAX_NAMED_PAGES + 1) * limits.maxLines;
	const maxMeasuredBytes = (MAX_NAMED_PAGES + 1) * limits.maxBytes;
	const sizes: number[] = [];
	let measuredBytes = 0;

	// Skip the `shownLines` lines already returned in the shown page.
	let offsetInHead = 0;
	let skipped = 0;
	while (skipped < shownLines) {
		const nl = head.text.indexOf("\n", offsetInHead);
		if (nl === -1) {
			offsetInHead = head.text.length;
			break;
		}
		offsetInHead = nl + 1;
		skipped++;
	}

	let partialBytes = 0;
	let stopped = false;
	const pushLineBytes = (bytes: number): boolean => {
		if (nextLine + sizes.length >= totalFileLines) {
			stopped = true;
			return false;
		}
		sizes.push(bytes);
		measuredBytes += bytes;
		if (bytes > limits.maxBytes || sizes.length >= maxMeasuredLines || measuredBytes > maxMeasuredBytes) {
			stopped = true;
			return false;
		}
		return true;
	};

	const feedText = (chunk: string): void => {
		let pos = 0;
		while (!stopped && pos < chunk.length) {
			const nl = chunk.indexOf("\n", pos);
			if (nl === -1) {
				partialBytes += utf8ByteLength(chunk.slice(pos));
				if (partialBytes > limits.maxBytes || measuredBytes + partialBytes > maxMeasuredBytes) {
					stopped = true;
				}
				break;
			}
			const lineBytes = partialBytes + utf8ByteLength(chunk.slice(pos, nl));
			partialBytes = 0;
			pos = nl + 1;
			if (!pushLineBytes(lineBytes)) return;
		}
	};

	if (skipped === shownLines) {
		const remainder = head.text.slice(offsetInHead);
		if (head.reachedEnd && scanEnd < fileSize) {
			// `scanEnd` is the `\n` ending the last line in `head.text`; include it so every unshown line in `head.text` is counted.
			feedText(`${remainder}\n`);
		} else if (remainder.length > 0) {
			feedText(remainder);
		}
	}

	if (!stopped) {
		// If `readHead` reached `scanEnd` before `fileSize`, `scanEnd` is the exact byte of the `\n` ending `scanEnd`.
		const resumeAt = head.reachedEnd ? (scanEnd < fileSize ? scanEnd + 1 : fileSize) : head.position;
		const decoder = head.reachedEnd ? rangeDecoder() : head.decoder;
		for (let position = resumeAt; !stopped && position < fileSize; ) {
			const bytes = getOrThrow(await reader.read(position, Math.min(READ_CHUNK, fileSize - position), context));
			if (bytes.length === 0) break;
			position += bytes.length;
			feedText(decoder.decode(bytes, { stream: true }));
		}
		if (!stopped) {
			const tail = decoder.decode();
			if (tail.length > 0) feedText(tail);
			if (!stopped && nextLine + sizes.length < totalFileLines) {
				pushLineBytes(partialBytes);
			}
		}
	}

	return (line: number) => sizes[line - nextLine];
}

/**
 * The 1-indexed offsets of the reads without limit that return every line from `start` (0-indexed) to the
 * end of the file, or undefined when that takes more than `MAX_NAMED_PAGES` reads, a line was not measured,
 * or a line exceeds the byte limit, so no read returns it. A page ends where `truncateHead` ends it.
 */
function remainingPageOffsets(
	lineBytes: (line: number) => number | undefined,
	start: number,
	totalFileLines: number,
	limits: ReadLimits,
): number[] | undefined {
	const offsets = [start + 1];
	let pageLines = 0;
	let pageBytes = 0;
	for (let line = start; line < totalFileLines; line++) {
		const size = lineBytes(line);
		if (size === undefined || size > limits.maxBytes) return undefined;
		const joinedBytes = pageBytes + size + (pageLines > 0 ? 1 : 0);
		if (pageLines < limits.maxLines && joinedBytes <= limits.maxBytes) {
			pageLines++;
			pageBytes = joinedBytes;
			continue;
		}
		if (offsets.length === MAX_NAMED_PAGES) return undefined;
		offsets.push(line + 1);
		pageLines = 1;
		pageBytes = size;
	}
	return offsets;
}

/** The instruction naming the reads that return every remaining line: "call read at offsets 5 and 9 in one response". */
function readCallsAt(offsets: number[], qualifiers: string[]): string {
	const list =
		offsets.length === 1
			? `offset ${offsets[0]}`
			: `offsets ${offsets.slice(0, -1).join(", ")} and ${offsets[offsets.length - 1]}`;
	const conditions = qualifiers.length > 0 ? ` with ${qualifiers.join(" and ")}` : "";
	return `call read at ${list}${conditions}${offsets.length > 1 ? " in one response" : ""}`;
}

/** An explicit read immediately after the final newline still selects the empty last slot. */
function resolveStart(
	totalFileLines: number,
	endsWithNewline: boolean,
	start: number,
	limit: number | undefined,
): number {
	if (start < totalFileLines + Number(endsWithNewline)) return start;
	const tailLines = limit !== undefined && Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : PAST_END_LINES;
	return Math.max(0, totalFileLines - tailLines);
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
		description: `Read the contents of a file or an existing media blobRef. Supports text files, images (${formats}), audio, video, and documents (PDF, Office, ZIP). Media is attached or stored as a blob reference. For text files, output is truncated to ${limits.maxLines} lines or ${formatLimit(limits.maxBytes)} (whichever is hit first). Use offset/limit for large text files or PDF pages. In codemode, omit limit to get the full text from offset to the end when it fits in ${STRUCTURED_MAX_BYTES / (1024 * 1024)} MiB. Use json.path/json.fields to select a JSON/JSONC subtree or object fields.`,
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
			const { offset, limit, json } = args;
			if (hasBlobRef) {
				if (json !== undefined)
					throw new Error("JSON selection is not supported for media. Omit json to read this attachment.");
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
			const file = await resolveReadToolPath(env, args.path!, context);
			const { spelling: path, absolutePath } = file;
			const opened = await env.openBinaryReader(absolutePath, undefined, context);
			if (!opened.ok) {
				if (opened.error.code === "not_found") {
					const hinted = await withMissingPathHint(env, opened.error.message, absolutePath, context);
					if (hinted !== opened.error.message) {
						throw new FileError(opened.error.code, hinted, opened.error.path, opened.error);
					}
				}
				throw opened.error;
			}
			const reader = opened.value;
			try {
				// A concurrent writer can change the file between the scan and the reads. Appending (a growing log) leaves
				// the scanned text as it was; media or JSON selection must be whole. Otherwise the file is read again once.
				for (let attempt = 0; ; attempt++) {
					const before = getOrThrow(await reader.info(context));
					if (json !== undefined && before.size > MAX_JSON_FILE_BYTES) {
						throw new Error(
							`JSON selection: file is too large (${formatSize(before.size)}, limit ${formatSize(MAX_JSON_FILE_BYTES)}). Omit json to read with offset/limit or inspect it with bash.`,
						);
					}
					const byteSource = binaryMediaReader(reader, before.size, context);
					const detected = await detectFileMedia(byteSource, absolutePath);
					if (args.video !== undefined && detected?.kind !== "video") {
						throw new Error("The video option requires a supported video file.");
					}
					let result: ToolExecutionResult<ReadToolDetails>;
					try {
						if (detected === undefined) {
							result =
								json !== undefined
									? await readJson(reader, before, path, offset, limit, json, limits, context)
									: await readText(reader, before.size, path, offset, limit, limits, context);
						} else {
							if (json !== undefined) {
								throw new Error(
									"JSON selection is not supported for media. Omit json to read this attachment.",
								);
							}
							const { model, autoResize } = await activeMedia(api, context);
							result = await readFileMedia(
								byteSource,
								before,
								file,
								detected,
								offset,
								limit,
								videoOptions,
								options.images,
								model,
								autoResize,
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
					if (unchanged || (detected === undefined && json === undefined && after.size > before.size)) {
						return result;
					}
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
	{ spelling: path, absolutePath }: ToolPath,
	detected: DetectedFileMedia,
	offset: number | undefined,
	limit: number | undefined,
	videoOptions: VideoOptions | undefined,
	processor: ImageProcessor | undefined,
	model: Model<Api> | undefined,
	autoResize: boolean | undefined,
	api: ToolExecutionApi,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const filename = documentFilename(absolutePath);
	switch (detected.kind) {
		case "image":
			return readImage(byteSource, info.size, path, filename, detected.mimeType, processor, model, autoResize, api);
		case "audio":
			rejectPageSelection(offset, limit, "audio");
			return readAudio(byteSource, info.size, path, filename, detected.mimeType, api, model);
		case "video":
			rejectPageSelection(offset, limit, "video");
			return readVideo(byteSource, info.size, path, filename, detected.mimeType, videoOptions, api, model);
		case "document": {
			const pageOptions = documentPageOptions(detected.mimeType, offset, limit);
			return readDocument(
				byteSource,
				info.size,
				info.mtimeMs,
				path,
				filename,
				detected.mimeType,
				pageOptions,
				api,
				model,
			);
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
		if (api.caller === "tools" && rawRef.startsWith("att_")) {
			throw new Error("Unknown attachment handle. Use a handle from this run.");
		}
		throw new Error(`Invalid blobRef: ${rawRef}`);
	}
	const ref: MediaBlobRef = rawRef;
	const subject = api.caller === "tools" ? "Attachment" : `Media blob ${ref}`;
	const blobs = requireMedia(api);
	const state = await blobs.verify(ref);
	if (state.kind !== "present") {
		const code = state.kind === "missing" ? "missing_blob" : "corrupt_blob";
		return {
			output: [],
			isError: true,
			diagnostics: [{ severity: "error", code, message: `${subject} is ${state.kind}.` }],
		};
	}
	const { descriptor } = state;
	const reader = blobMediaReader(blobs, descriptor);
	let detected: string | undefined = descriptor.mimeType;
	let kind = supportedMediaKind(detected);
	if (kind === undefined) {
		detected = await detectMediaMime(reader, descriptor.mimeType, descriptor.filename);
		if (detected === undefined) {
			return {
				output: [],
				isError: true,
				diagnostics: [
					{ severity: "error", code: "unsupported_media", message: `${subject} has an unsupported format.` },
				],
			};
		}
		kind = assertSupportedMedia(detected);
	}
	if (hasVideoArg && kind !== "video") {
		throw new Error("The video option requires a supported video file.");
	}
	const label = descriptor.filename ?? "attachment";
	const { model, autoResize } = await activeMedia(api, context);
	switch (kind) {
		case "image":
			return readImage(
				reader,
				descriptor.size,
				label,
				descriptor.filename,
				detected,
				processor,
				model,
				autoResize,
				api,
				descriptor,
			);
		case "audio": {
			rejectPageSelection(offset, limit, "audio");
			const header =
				detected === "audio/wav"
					? await readMediaRange(reader, 0, Math.min(WAV_HEADER_BYTES, descriptor.size))
					: undefined;
			const durationSec = header === undefined ? undefined : pcmWavDuration(header, descriptor.size);
			return buildAudioResult(reader, descriptor, label, detected, durationSec, api.caller, model);
		}
		case "video":
			rejectPageSelection(offset, limit, "video");
			return buildVideoResult(descriptor, label, detected, videoOptions, model);
		case "document": {
			const pageOptions = documentPageOptions(detected, offset, limit);
			const filename = descriptor.filename ?? documentFilename(label);
			return buildDocumentResult(
				reader,
				descriptor,
				label,
				filename,
				detected,
				descriptor.createdAt,
				pageOptions,
				model,
			);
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
	filename: string | undefined,
	mimeType: string,
	processor: ImageProcessor | undefined,
	model: Model<Api> | undefined,
	autoResize: boolean | undefined,
	api: ToolExecutionApi,
	existingDescriptor?: MediaBlobDescriptor,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const limits = imageLimits(model, autoResize);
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
		const sameAsStored =
			existingDescriptor !== undefined &&
			image.mimeType === existingDescriptor.mimeType &&
			preparedBytes.byteLength === existingDescriptor.size &&
			sha256Hex(preparedBytes) === existingDescriptor.sha256;
		const name: { filename?: string } = filename === undefined ? {} : { filename };
		const stored = sameAsStored
			? existingDescriptor
			: await blobs.put(preparedBytes, { mimeType: image.mimeType, ...name });
		const deferred = {
			type: "image" as const,
			...name,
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
	filename: string,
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
		return inlineAudioResult(bytes, path, mimeType, durationSec, filename);
	}
	const blobs = requireMedia(api);
	const descriptor = await blobs.putReader(byteSource, sizeBytes, { mimeType, filename });
	return deferredAudioResult(descriptor, path, descriptor.mimeType, durationSec, inlineCap, model, filename);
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
		return inlineAudioResult(bytes, label, mimeType, durationSec, descriptor.filename);
	}
	return deferredAudioResult(descriptor, label, mimeType, durationSec, inlineCap, model);
}

function inlineAudioResult(
	bytes: Uint8Array,
	label: string,
	mimeType: string,
	durationSec: number | undefined,
	filename: string | undefined,
): ToolExecutionResult<ReadToolDetails> {
	const note = `Read audio file ${label} [${mimeType}].`;
	const block: PersistedAudio = {
		type: "audio",
		...(filename === undefined ? {} : { filename }),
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
	filename = descriptor.filename,
): ToolExecutionResult<ReadToolDetails> {
	const unsupported = model !== undefined && !model.input.includes("audio");
	const reason = unsupported
		? `Model ${model.id} does not support audio input; stored externally.`
		: descriptor.size > inlineCap
			? `Audio (${formatSize(descriptor.size)}) exceeds inline limit (${formatSize(inlineCap)}); stored externally.`
			: "Stored externally.";
	const note = `Read audio file ${label} [${mimeType}]. ${reason}`;
	const block = {
		type: "audio",
		...(filename === undefined ? {} : { filename }),
		blobRef: descriptor.ref,
		sha256: descriptor.sha256,
		size: descriptor.size,
		mimeType,
		...(durationSec === undefined ? {} : { durationSec }),
	} satisfies DeferredMedia<AudioContent>;
	return {
		output: [block],
		structuredOutput: { ...block, kind: "audio", note },
		...(unsupported ? { details: { audioUnsupportedByModel: model.id } } : {}),
		diagnostics: [{ severity: "info", code: "audio", message: note }],
	};
}

async function readVideo(
	byteSource: MediaByteReader,
	sizeBytes: number,
	path: string,
	filename: string,
	mimeType: string,
	videoOptions: VideoOptions | undefined,
	api: ToolExecutionApi,
	model: Model<Api> | undefined,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const blobs = requireMedia(api);
	const descriptor = await blobs.putReader(byteSource, sizeBytes, { mimeType, filename });
	return buildVideoResult(descriptor, path, descriptor.mimeType, videoOptions, model, filename);
}

function buildVideoResult(
	descriptor: MediaBlobDescriptor,
	label: string,
	mimeType: string,
	videoOptions: VideoOptions | undefined,
	model: Model<Api> | undefined,
	filename = descriptor.filename,
): ToolExecutionResult<ReadToolDetails> {
	const note = `Read video file ${label} [${mimeType}] (${formatSize(descriptor.size)}).`;
	const block = {
		type: "video",
		...(filename === undefined ? {} : { filename }),
		blobRef: descriptor.ref,
		sha256: descriptor.sha256,
		size: descriptor.size,
		mimeType,
	} satisfies DeferredMedia<VideoContent>;
	const unsupported = model !== undefined && !model.input.includes("video");
	return {
		output: [videoOptions === undefined ? block : { ...block, options: videoOptions }],
		structuredOutput: {
			...block,
			kind: "video",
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
	filename: string,
	mimeType: string,
	pageOptions: DocumentOptions | undefined,
	api: ToolExecutionApi,
	model: Model<Api> | undefined,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const blobs = requireMedia(api);
	const descriptor = await blobs.putReader(byteSource, sizeBytes, { mimeType, filename });
	return buildDocumentResult(byteSource, descriptor, path, filename, descriptor.mimeType, mtimeMs, pageOptions, model);
}

async function buildDocumentResult(
	reader: MediaByteReader,
	descriptor: MediaBlobDescriptor,
	label: string,
	filename: string,
	mimeType: string,
	mtimeMs: number,
	pageOptions: DocumentOptions | undefined,
	model: Model<Api> | undefined,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const note = `Read document file ${label} [${mimeType}] (${formatSize(descriptor.size)}).`;
	const metadata = await documentMetadata(reader, mimeType);
	const block: DeferredMedia<DocumentAttachment> = {
		type: "document",
		...metadata,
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
			...metadata,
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

/** Resolve the model and image policy from the same active agent. */
async function activeMedia(api: ToolExecutionApi, context: Context) {
	const { model: ref, images } = await api.agent(context);
	return {
		model: ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId),
		autoResize: images?.autoResize,
	};
}

function imageError(message: string): ToolExecutionResult<ReadToolDetails> {
	return { output: [], isError: true, diagnostics: [{ severity: "error", code: "unsupported_image", message }] };
}

/** Maximum JSON/JSONC file size read into memory for `json` selection (protects Durable workers from OOM). */
const MAX_JSON_FILE_BYTES = 10 * 1024 * 1024;

/** Read the whole JSON/JSONC file, extract the requested selection, and apply standard paging/truncation. */
async function readJson(
	reader: BinaryReader,
	info: FileInfo,
	path: string,
	offset: number | undefined,
	limit: number | undefined,
	json: ReadJsonOptions,
	limits: ReadLimits,
	context: Context,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const raw = getOrThrow(await reader.read(0, info.size, context));
	const formatted = extractReadJson(new TextDecoder().decode(raw), json);
	const allLines = formatted.split("\n");
	const totalFileLines = allLines.length;
	const requestedStart = offset ? Math.max(0, offset - 1) : 0;
	const startLine = resolveStart(totalFileLines, false, requestedStart, limit);
	const recovered = startLine !== requestedStart;
	const effectiveLimit = recovered ? undefined : limit;
	const sliceStart = sliceIndex(startLine);
	let selectedLines: string[];
	if (effectiveLimit !== undefined) {
		const endLine = Math.min(startLine + effectiveLimit, totalFileLines);
		selectedLines = allLines.slice(startLine, endLine);
	} else {
		selectedLines = allLines.slice(startLine);
	}
	const selectedText = selectedLines.join("\n");
	const totalBytes = utf8ByteLength(selectedText);
	const totals = {
		lines: totalBytes === 0 ? 0 : selectedLines.length,
		bytes: totalBytes,
	};
	const { content: headText, ...truncation } = truncateHeadOf(selectedText, totals, limits);
	const firstLineText = allLines[sliceStart] ?? "";
	const firstLineBytes = utf8ByteLength(firstLineText);
	const lineBytes = (line: number): number | undefined => {
		const entry = allLines[line];
		return entry === undefined ? undefined : utf8ByteLength(entry);
	};
	const pastEndNote = recovered
		? `Offset ${offset} is past the end: the JSON selection has ${totalFileLines} lines. Reading from line ${sliceStart + 1} instead.`
		: undefined;
	const uncutText =
		limit === undefined && truncation.truncated && totalBytes <= STRUCTURED_MAX_BYTES ? selectedText : undefined;
	const endLineExclusive =
		effectiveLimit !== undefined && !Number.isNaN(effectiveLimit) ? sliceStart + selectedLines.length : undefined;
	return finalizeTextResult({
		path,
		json,
		startLine: sliceStart,
		effectiveLimit,
		endLineExclusive,
		totalFileLines,
		headText,
		firstLineText,
		firstLineBytes,
		truncation,
		limits,
		pastEndNote,
		uncutText,
		getLineBytes: async () => lineBytes,
	});
}

/**
 * The read result for the opened file. It equals decoding the whole file with `TextDecoder`, splitting it on `\n`,
 * and bounding the selected lines with `truncateHead`, while reading only one scan's worth of the file plus the head.
 */
async function readText(
	reader: BinaryReader,
	fileSize: number,
	path: string,
	offset: number | undefined,
	limit: number | undefined,
	limits: ReadLimits,
	context: Context,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	const requestedStart = offset ? Math.max(0, offset - 1) : 0;
	const initialSliceStart = sliceIndex(requestedStart);
	const scanStart = Number.isSafeInteger(initialSliceStart) ? initialSliceStart : 0;
	const scanOf = async (start: number, endLine: number | undefined): Promise<LineScan> =>
		getOrThrow(await reader.scanLines({ startLine: start, ...(endLine === undefined ? {} : { endLine }) }, context));
	const requestedEnd = limit === undefined ? undefined : Math.max(scanStart + 1, sliceIndex(requestedStart + limit));
	const initialEnd = requestedEnd !== undefined && Number.isSafeInteger(requestedEnd) ? requestedEnd : undefined;
	let scan = await scanOf(scanStart, initialEnd);
	const fileEndsWithNewline =
		fileSize > 0 && (getOrThrow(await reader.read(fileSize - 1, 1, context))[0] ?? 0) === 0x0a;
	const totalSlots = scan.newlines + 1;
	const totalFileLines = fileEndsWithNewline ? scan.newlines : totalSlots;
	const startLine = resolveStart(totalFileLines, fileEndsWithNewline, requestedStart, limit);
	const recovered = startLine !== requestedStart;
	const effectiveLimit = recovered ? undefined : limit;
	if (recovered) {
		scan = await scanOf(startLine, undefined);
	}

	const sliceStart = sliceIndex(startLine);
	let selectedLineCount = totalSlots - sliceStart;
	if (effectiveLimit !== undefined) {
		const endLine = Math.min(startLine + effectiveLimit, totalSlots);
		// `slice` counts a negative end from the end of the lines, which only the line count tells; scan again for it.
		const relativeEnd = sliceIndex(endLine);
		const sliceEnd = relativeEnd < 0 ? Math.max(totalSlots + relativeEnd, 0) : relativeEnd;
		selectedLineCount = Math.max(0, sliceEnd - sliceStart);
		if (selectedLineCount > 0 && relativeEnd < 0) {
			scan = await scanOf(sliceStart, sliceEnd);
		}
	}
	const empty = selectedLineCount === 0;
	// Counted like `truncateHead`: a trailing newline adds no line, and empty text has none.
	const endsWithNewline = !empty && scan.lastLineStart === scan.end && scan.lastLineStart > scan.start;
	const totals = {
		lines: empty || scan.selectedBytes === 0 ? 0 : selectedLineCount - (endsWithNewline ? 1 : 0),
		bytes: empty ? 0 : scan.selectedBytes,
	};
	const firstBytes = getOrThrow(await reader.read(0, 3, context));
	const skipBom = startsWithBom(firstBytes);
	const head: HeadRead = empty
		? { text: "", position: scan.start, decoder: rangeDecoder(), reachedEnd: true }
		: await readHead(reader, scan.start, scan.end, skipBom, limits, context);

	const { content: headText, ...truncation } = truncateHeadOf(head.text, totals, limits);
	const pastEndNote = recovered
		? `Offset ${offset} is past the end: the file has ${totalFileLines} lines. Reading from line ${sliceStart + 1} instead.`
		: undefined;
	let uncutText: string | undefined;
	if (limit === undefined && truncation.truncated && totals.bytes <= STRUCTURED_MAX_BYTES) {
		const decoded = await readRangeText(reader, scan.start, scan.end, skipBom, context);
		if (utf8ByteLength(decoded) <= STRUCTURED_MAX_BYTES) {
			uncutText = decoded;
		}
	}
	const endLineExclusive =
		effectiveLimit !== undefined && !Number.isNaN(effectiveLimit) ? sliceStart + selectedLineCount : undefined;

	return finalizeTextResult({
		path,
		json: undefined,
		startLine: sliceStart,
		effectiveLimit,
		endLineExclusive,
		totalFileLines,
		headText,
		firstLineText: head.text.split("\n", 1)[0] ?? "",
		firstLineBytes: scan.firstLineBytes,
		truncation,
		limits,
		pastEndNote,
		uncutText,
		getLineBytes: async (nextLine) =>
			measureRemainingFileLines(
				reader,
				head,
				scan.end,
				fileSize,
				truncation.outputLines,
				nextLine,
				totalFileLines,
				limits,
				context,
			),
	});
}

async function finalizeTextResult(params: {
	readonly path: string;
	readonly json: ReadJsonOptions | undefined;
	readonly startLine: number;
	readonly effectiveLimit: number | undefined;
	readonly endLineExclusive: number | undefined;
	readonly totalFileLines: number;
	readonly headText: string;
	readonly firstLineText: string;
	readonly firstLineBytes: number;
	readonly truncation: Omit<TruncationResult, "content">;
	readonly limits: ReadLimits;
	readonly pastEndNote: string | undefined;
	readonly uncutText: string | undefined;
	readonly getLineBytes: (nextLine: number) => Promise<(line: number) => number | undefined>;
}): Promise<ToolExecutionResult<ReadToolDetails>> {
	const {
		path,
		json,
		startLine,
		effectiveLimit,
		endLineExclusive,
		totalFileLines,
		headText,
		firstLineText,
		firstLineBytes,
		truncation,
		limits,
		pastEndNote,
		uncutText,
		getLineBytes,
	} = params;
	const startLineDisplay = startLine + 1;
	const source = json === undefined ? "file" : "JSON selection";
	const continuation = json === undefined ? "" : ` with the same json=${JSON.stringify(json)}`;
	const diagnostics: ToolDiagnostic[] = [];
	if (pastEndNote !== undefined) {
		diagnostics.push({ severity: "info", message: pastEndNote });
	}
	let outputText = headText;
	let details: ReadToolDetails | undefined;

	if (truncation.firstLineExceedsLimit) {
		const lineBytes = new TextEncoder().encode(firstLineText);
		const end = characterEnd(lineBytes, limits.maxBytes);
		outputText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(lineBytes.subarray(0, end));
		diagnostics.push({
			severity: "warn",
			code: "truncated",
			message:
				json === undefined
					? `Line ${startLineDisplay} is ${formatSize(firstLineBytes)}, exceeds the ${formatSize(limits.maxBytes)} limit; showing its first ${formatSize(end)}. Use bash: sed -n '${startLineDisplay}p' ${path} | tail -c +${end + 1}`
					: `JSON selection line ${startLineDisplay} is ${formatSize(firstLineBytes)}, exceeds the ${formatSize(limits.maxBytes)} limit; showing its first ${formatSize(end)}. Narrow json.path/json.fields or use bash for JSON extraction.`,
		});
		details = { truncation: { ...truncation, outputBytes: end, outputLines: 1 } };
	} else if (truncation.truncated) {
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		const remaining = totalFileLines - endLineDisplay;
		const limitText = truncation.truncatedBy === "lines" ? "" : ` (${formatSize(limits.maxBytes)} limit)`;
		const shown = `Showing ${json === undefined ? "" : "JSON selection "}lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}${limitText}.`;
		const next = `Use offset=${nextOffset}${continuation} to continue.`;
		let notice: string;
		if (remaining <= 0) {
			notice = `${shown} Only the final newline was omitted.`;
		} else {
			const offsets = Number.isInteger(nextOffset)
				? remainingPageOffsets(await getLineBytes(nextOffset - 1), nextOffset - 1, totalFileLines, limits)
				: undefined;
			if (offsets === undefined) {
				notice = `${shown} ${remaining} lines remain. ${next}`;
			} else if (offsets.length === 1 && effectiveLimit === undefined) {
				notice = `${shown} ${next}`;
			} else {
				const qualifiers = [
					...(json === undefined ? [] : ["the same json"]),
					...(effectiveLimit === undefined ? [] : ["no limit"]),
				];
				notice = `${shown} ${remaining} lines remain: to read them all, ${readCallsAt(offsets, qualifiers)}. For a part, use offset=${nextOffset} and a limit${continuation}.`;
			}
		}
		diagnostics.push({
			severity: "info",
			code: "truncated",
			message: notice,
		});
		details = { truncation };
	} else if (endLineExclusive !== undefined && endLineExclusive < totalFileLines) {
		const remaining = totalFileLines - endLineExclusive;
		const nextOffset = endLineExclusive + 1;
		const more = `${remaining} more ${remaining === 1 ? "line" : "lines"} in ${source}`;
		diagnostics.push({
			severity: "info",
			message: `${more}. Use offset=${nextOffset}${continuation} to continue.`,
		});
	}

	const structuredOutput = boundStructuredOutput(uncutText ?? outputText);
	return {
		output: outputText === "" ? [] : [{ type: "text" as const, text: outputText }],
		structuredOutput,
		...(details === undefined ? {} : { details }),
		diagnostics,
	};
}

/** Cap `structuredOutput` unconditionally at `STRUCTURED_MAX_BYTES` (1 MiB), even when display `maxBytes` is higher. */
function boundStructuredOutput(text: string): string {
	const bytes = utf8ByteLength(text);
	if (bytes <= STRUCTURED_MAX_BYTES) return text;
	const truncated = truncateHeadOf(
		text,
		{ lines: Number.MAX_SAFE_INTEGER, bytes },
		{ maxLines: Number.MAX_SAFE_INTEGER, maxBytes: STRUCTURED_MAX_BYTES },
	);
	if (!truncated.firstLineExceedsLimit) return truncated.content;
	const encoded = new TextEncoder().encode(text);
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
		encoded.subarray(0, characterEnd(encoded, STRUCTURED_MAX_BYTES)),
	);
}
