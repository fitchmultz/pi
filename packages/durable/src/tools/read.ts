import type { Context } from "@earendil-works/chord/context";
import { characterEnd } from "@earendil-works/chord/output";
import { lit, num, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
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
import { requireEnv } from "./env.ts";
import { detectSupportedImageMimeTypeOf, imageDimensions } from "./image.ts";
import {
	base64Length,
	type ImageLimits,
	type ImageProcessor,
	INLINE_IMAGE_TYPES,
	imageLimits,
	preparedNotes,
	toBase64,
} from "./image-processor.ts";
import { withMissingPathHint } from "./missing-path.ts";
import { resolveReadToolPath } from "./path-utils.ts";
import { extractReadJson, type ReadJsonOptions, readJsonSchema } from "./read-json.ts";

const readSchema = obj(
	{
		path: str({ description: "Path to the file to read (relative or absolute)" }),
		offset: opt(num({ description: "Line number to start reading from (positive integer, 1-indexed)" })),
		limit: opt(num({ description: "Maximum number of lines to read (positive integer)" })),
		json: opt(readJsonSchema),
	},
	{ open: true },
);

export type ReadToolInput = Static<typeof readSchema>;

/**
 * What programs such as code mode scripts get: the text of a text file, or the image block of an image, which code
 * mode's `image()` shows.
 */
const readStructuredOutputSchema = union([
	str(),
	obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true }),
]);

export type ReadToolDetails = {
	/** How the shown text was cut; the text itself is the result content. */
	truncation?: Omit<TruncationResult, "content">;
	/**
	 * Id of the conversation's model when the image was read, if it has no image input. For UIs only: the model gets
	 * pi-ai's placeholder per request, so the stored result stays right after a switch to a vision model.
	 */
	imageUnsupportedByModel?: string;
};

const READ_CHUNK = 64 * 1024;

/** `Array.prototype.slice`'s conversion of an index: NaN is 0, other values truncate toward zero. */
function sliceIndex(value: number): number {
	return Number.isNaN(value) ? 0 : Math.trunc(value);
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
 * Reads text files and images. Remarks about truncation, continuation, and image processing are diagnostics; the content
 * is only file text, or one image. Programs get the text (uncut up to 1 MiB when no limit is set), or the image's `ImageContent`.
 */
export function createReadTool(options: ReadToolOptions = {}): ToolRegistration<typeof readSchema, ReadToolDetails> {
	const formats = options.images === undefined ? "jpg, png, gif, webp" : "jpg, png, gif, webp, bmp";
	const limits: ReadLimits = {
		maxLines: options.maxLines ?? DEFAULT_MAX_LINES,
		maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
	};
	return defineTool({
		name: "read",
		description: `Read the contents of a file. Supports text files and images (${formats}). Images are sent as attachments. For text files, output is truncated to ${limits.maxLines} lines or ${formatLimit(limits.maxBytes)} (whichever is hit first). Use offset/limit for large files. In codemode, omit limit to get the full text from offset to the end when it fits in ${STRUCTURED_MAX_BYTES / (1024 * 1024)} MiB. Use json.path/json.fields to select a JSON/JSONC subtree or object fields.`,
		parameters: readSchema,
		structuredOutputSchema: readStructuredOutputSchema,
		// The Harness bounds the result by the same limits: what the read cut to them passes whole.
		outputLimits: limits,
		async execute(args, api, context) {
			const offset = args.offset;
			const limit = args.limit;
			const json = args.json;
			const env = requireEnv(api);
			// Messages name the spelling found.
			const { spelling: path, absolutePath } = await resolveReadToolPath(env, args.path, context);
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
				// the scanned text as it was; an image or JSON selection must be whole. Otherwise the file is read again once.
				for (let attempt = 0; ; attempt++) {
					const before = getOrThrow(await reader.info(context));
					const mimeType = await detectSupportedImageMimeTypeOf({
						size: before.size,
						read: async (position, length) => getOrThrow(await reader.read(position, length, context)),
					});
					if (mimeType !== undefined && json !== undefined) {
						throw new Error("JSON selection is not supported for images. Omit json to read this image.");
					}
					const result =
						mimeType !== undefined
							? await readImage(
									reader,
									before,
									path,
									mimeType,
									options.images,
									await imageModel(api, context),
									context,
								)
							: json !== undefined
								? await readJson(reader, before, path, offset, limit, json, limits, context)
								: await readText(reader, before.size, path, offset, limit, limits, context);
					const after = getOrThrow(await reader.info(context));
					const unchanged = after.size === before.size && after.mtimeMs === before.mtimeMs;
					if (unchanged || (mimeType === undefined && json === undefined && after.size > before.size)) {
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

/**
 * One image block, prepared by `processor` or, without one, as it is when its format is inline and it fits the limits
 * (its size is checked before reading it, its dimensions from its header); otherwise an error result saying why. What happened to the image is an `info` diagnostic, so programs get the
 * bare `ImageContent`. A model without image input sees pi-ai's placeholder instead, decided per request; `details`
 * names it for UIs.
 */
async function readImage(
	reader: BinaryReader,
	info: FileInfo,
	path: string,
	mimeType: string,
	processor: ImageProcessor | undefined,
	{ limits, imageUnsupportedByModel }: ImageModel,
	context: Context,
): Promise<ToolExecutionResult<ReadToolDetails>> {
	let image: { readonly data: string; readonly mimeType: string };
	const notes: string[] = [];
	if (processor !== undefined) {
		const bytes = getOrThrow(await reader.read(0, info.size, context));
		const prepared = await processor.prepare(bytes, mimeType, limits);
		if (prepared === undefined)
			return imageError(`${path} is an image (${mimeType}) that cannot be prepared for the model`);
		image = prepared;
		notes.push(...preparedNotes(prepared));
	} else {
		if (!INLINE_IMAGE_TYPES.has(mimeType)) {
			return imageError(
				`${path} is an image (${mimeType}) that needs converting, and no image processor is configured`,
			);
		}
		const unshrinkable = "and no image processor is configured to shrink it";
		if (base64Length(info.size) > limits.maxBytes) {
			return imageError(
				`${path} is an image (${mimeType}) of ${formatSize(info.size)}, too large to send, ${unshrinkable}`,
			);
		}
		const bytes = getOrThrow(await reader.read(0, info.size, context));
		const size = imageDimensions(bytes, mimeType);
		if (size === undefined) return imageError(`${path} is an image (${mimeType}) whose size cannot be read`);
		if (size.width > limits.maxWidth || size.height > limits.maxHeight) {
			return imageError(
				`${path} is an image (${mimeType}) of ${size.width}x${size.height}, larger than ${limits.maxWidth}x${limits.maxHeight}, ${unshrinkable}`,
			);
		}
		image = { data: toBase64(bytes), mimeType };
	}
	const diagnostics: ToolDiagnostic[] = [
		{
			severity: "info",
			code: "image",
			message: [`Read image file ${path} [${image.mimeType}].`, ...notes].join(" "),
		},
	];
	const block = { type: "image" as const, data: image.data, mimeType: image.mimeType };
	return {
		output: [block],
		structuredOutput: block,
		...(imageUnsupportedByModel === undefined ? {} : { details: { imageUnsupportedByModel } }),
		diagnostics,
	};
}

/** The conversation's model as images see it: its limits, and its id if it has no image input. */
type ImageModel = { readonly limits: ImageLimits; readonly imageUnsupportedByModel?: string };

/**
 * The conversation model's image limits (`imageLimits`), and its id if it has no image input. Without a resolvable
 * model, the defaults and no id.
 */
async function imageModel(api: ToolExecutionApi, context: Context): Promise<ImageModel> {
	const ref = (await api.agent(context)).model;
	const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
	return {
		...(model === undefined || model.input.includes("image") ? {} : { imageUnsupportedByModel: model.id }),
		limits: imageLimits(model),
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
	if (info.size > MAX_JSON_FILE_BYTES) {
		throw new Error(
			`JSON selection: file is too large (${formatSize(info.size)}, limit ${formatSize(MAX_JSON_FILE_BYTES)}). Omit json to read with offset/limit or inspect it with bash.`,
		);
	}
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
	const firstLineText = Number.isInteger(startLine) ? (allLines[sliceStart] ?? "") : "";
	const firstLineBytes = utf8ByteLength(firstLineText);
	const lineBytes = (line: number): number | undefined => {
		const entry = allLines[line];
		return entry === undefined ? undefined : utf8ByteLength(entry);
	};
	const pastEndNote = recovered
		? `Offset ${offset} is past the end: the JSON selection has ${totalFileLines} lines. Reading from line ${startLine + 1} instead.`
		: undefined;
	const uncutText =
		limit === undefined && truncation.truncated && totalBytes <= STRUCTURED_MAX_BYTES ? selectedText : undefined;
	const endLineExclusive =
		effectiveLimit !== undefined && !Number.isNaN(effectiveLimit) ? sliceStart + selectedLines.length : undefined;
	return finalizeTextResult({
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
	const integral = Number.isInteger(startLine);
	const pastEndNote = recovered
		? `Offset ${offset} is past the end: the file has ${totalFileLines} lines. Reading from line ${startLine + 1} instead.`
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
		startLine,
		effectiveLimit,
		endLineExclusive,
		totalFileLines,
		headText,
		firstLineText: integral ? (head.text.split("\n", 1)[0] ?? "") : "",
		firstLineBytes: integral ? scan.firstLineBytes : 0,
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
