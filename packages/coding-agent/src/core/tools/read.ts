import { constants, isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { extname } from "node:path";
import { promisify } from "node:util";
import type {
	DocumentAttachment,
	ImageContent,
	InputContent,
	JsonInputContent,
	ModelImageResizeOptions,
	VideoContent,
} from "@earendil-works/pi-ai";
import {
	DOCUMENT_MIME_TYPES,
	documentByteLimit,
	documentFilename,
	documentUnsupportedReason,
} from "@earendil-works/pi-ai/utils/document";
import { googleFilesBaseUrl } from "@earendil-works/pi-ai/utils/google-video";
import { DocumentAttachmentSchema, VideoContentSchema } from "@earendil-works/pi-ai/utils/validation";
import { getImageDimensions } from "@earendil-works/pi-tui/primitives";
import { type FileHandle, open as fsOpen } from "fs/promises";
import { type Static, Type } from "typebox";
import { audioInputByteLimit, checkAudioInputSize } from "../../utils/audio-input.ts";
import { localDocument, zipDocumentMimeType } from "../../utils/document-file.ts";
import { processImage } from "../../utils/image-process.ts";
import { mediaFileSource } from "../../utils/media-file.ts";
import {
	detectNonImageMediaMimeType,
	detectStreamPrefixMimeType,
	detectSupportedMediaMimeType,
	fileTrackReader,
	isTrackContainerHeader,
	MEDIA_HEADER_BYTES,
} from "../../utils/mime.ts";
import { markNormalizedImage } from "../../utils/tool-result-images.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { localMissingPathLookup, withMissingPathHint } from "./missing-path.ts";
import { findExisting, findFile, localEntry, readCandidates } from "./path-utils.ts";
import { extractReadJson, type ReadJsonOptions, readJsonSchema } from "./read-json.ts";
import { inlineVideoByteLimit, readVideoOptions, readVideoSchema } from "./read-video.ts";
import { readRenderers } from "./renderers/read.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	STRUCTURED_MAX_BYTES,
	type TruncationResult,
} from "./truncate.ts";

const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	// Integer coercion truncates fractions and numeric bounds disable strict sampling on Anthropic.
	// Preserve the number for the whole-line check in execute.
	offset: Type.Optional(
		Type.Number({ description: "First line or document page to read (positive integer, 1-based)" }),
	),
	limit: Type.Optional(
		Type.Number({
			description: "Maximum number of lines or document pages to read (positive integer)",
		}),
	),
	json: Type.Optional(readJsonSchema),
	video: Type.Optional(readVideoSchema),
});

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: [
		"Use read to examine files instead of cat or sed.",
		"Reuse docs already in context; reread only after they change or leave context, paging unread sections instead of the visible prefix.",
	],
} as const;

export type ReadToolInput = Static<typeof readSchema>;

/**
 * Result for programmatic callers such as codemode scripts: the text for text files, and a media
 * block for images, audio, video and documents. `note` is the text that goes with the attachment,
 * such as resize hints. Property descriptions are left out so the type stays on one line in tool
 * descriptions.
 *
 * The text is the model-facing text, with one exception: a read without `limit` whose page was cut
 * resolves to all the text from `offset` to the end of the file, when that is at most
 * STRUCTURED_MAX_BYTES. A script that parses or searches a file needs all of it, and the cut text
 * ends in a notice: `JSON.parse(await tools.read({ path }))` failed at the notice in 132 scripts of
 * 30 days of session journals. A longer file, and a read with `limit`, resolve to the page and its
 * notice, which name the offsets to continue with.
 */
const readOutputSchema = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
	Type.Object({ type: Type.Literal("audio"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
	Type.Unsafe<JsonInputContent<VideoContent> & { note: string }>({
		...VideoContentSchema,
		properties: { ...VideoContentSchema.properties, note: Type.String() },
		required: [...VideoContentSchema.required, "note"],
	}),
	Type.Unsafe<JsonInputContent<DocumentAttachment> & { note: string }>({
		...DocumentAttachmentSchema,
		properties: { ...DocumentAttachmentSchema.properties, note: Type.String() },
		required: [...DocumentAttachmentSchema.required, "note"],
	}),
]);

export type ReadToolOutput = Static<typeof readOutputSchema>;

export interface ReadToolDetails {
	truncation?: TruncationResult;
	/**
	 * Id of the model that was selected when the image was read, if it has no image input. Shown to the user only:
	 * the model gets pi-ai's placeholder per request, so the stored result stays right after a model switch.
	 */
	imageUnsupportedByModel?: string;
	/** Like imageUnsupportedByModel, a display-only warning for the model selected at read time. */
	audioUnsupportedByModel?: string;
	videoUnsupportedByModel?: string;
	documentUnsupportedByModel?: string;
	documentUnsupportedReason?: string;
}

/**
 * How many remaining pages a continuation notice names. Measured on 30 days of session journals: notices
 * that left up to 5 pages preceded 95% of the page-by-page follow-up reads and were continued 22-30% of
 * the time; notices that left more were continued 7% of the time.
 */
const MAX_NAMED_PAGES = 5;

/**
 * Lines shown from the end of the file when the offset is past the end and the call gave no limit. Measured
 * on 30 days of session journals: after this case, retries without a limit asked for the last 62 lines at
 * most, and 100 was the median limit of the calls that gave one.
 */
const PAST_END_LINES = 100;

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/**
	 * Check if file is readable (throw if not). Reject with an error whose `code` is `ENOENT` for a path that names
	 * nothing: only then does the tool try the path's other spellings (Unicode spaces, macOS screenshot names).
	 */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/**
	 * Stream file contents in chunks. When present, text files are read through it and only the lines
	 * that will be shown are kept in memory; otherwise readFile loads the whole file. Stop reading when
	 * the signal aborts; the read tool also stops consuming the stream then.
	 */
	createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}

export interface ReadToolOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Fallback resize profile when the execution context has no model metadata. */
	resizeOptions?: ModelImageResizeOptions;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
}

/** The attachment and its note, or the text for text files and images that could not be processed. */
function toReadOutput(content: InputContent[]): ReadToolOutput {
	const text = content.find((block) => block.type === "text")?.text ?? "";
	const media = content.find((block) => block.type !== "text");
	return media ? { ...media, note: text } : text;
}

/** A final newline terminates the last line; it doesn't create another page to read. */
interface SelectedLines {
	totalFileLines: number;
	endsWithNewline: boolean;
	truncation: TruncationResult;
	/** Bytes of the first selected line, for the notice when it alone exceeds the byte limit. */
	firstLineBytes: number;
	/** UTF-8 size of a 0-indexed line from the first selected line on, or undefined when it was not measured. */
	lineBytes: (line: number) => number | undefined;
	/**
	 * All selected text, when the selection has no limit, its page was cut and it is at most
	 * STRUCTURED_MAX_BYTES: what programmatic callers get in place of the page.
	 */
	uncutText: string | undefined;
}

/**
 * The 1-indexed offsets of the reads without limit that return every line from `start` (0-indexed) to the
 * end of the file, or undefined when that takes more than MAX_NAMED_PAGES reads, a line was not measured,
 * or a line exceeds the byte limit, so no read returns it. A page ends where truncateHead ends it.
 */
function remainingPageOffsets(
	lineBytes: SelectedLines["lineBytes"],
	start: number,
	totalFileLines: number,
): number[] | undefined {
	const offsets = [start + 1];
	let pageLines = 0;
	let pageBytes = 0;
	for (let line = start; line < totalFileLines; line++) {
		const size = lineBytes(line);
		if (size === undefined || size > DEFAULT_MAX_BYTES) return undefined;
		const joinedBytes = pageBytes + size + (pageLines > 0 ? 1 : 0);
		if (pageLines < DEFAULT_MAX_LINES && joinedBytes <= DEFAULT_MAX_BYTES) {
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

// Lines and bytes measured past the first selected line: the shown page and the pages a notice can name.
const MEASURED_LINES = (MAX_NAMED_PAGES + 1) * DEFAULT_MAX_LINES;
const MEASURED_BYTES = (MAX_NAMED_PAGES + 1) * DEFAULT_MAX_BYTES;
const CHUNK_BYTES = 512 * 1024;
const INDEX_MIN_BYTES = 256 * 1024;
const CHECKPOINT_LINES = 1024;
const INDEX_CAPACITY = 16;
const MEDIA_PROBE_CAPACITY = 64;

function statsMatch(old: Stats, stats: Stats): boolean {
	return (
		old.dev === stats.dev &&
		old.ino === stats.ino &&
		old.size === stats.size &&
		old.mtimeMs === stats.mtimeMs &&
		old.ctimeMs === stats.ctimeMs
	);
}

const mediaProbeCache = new Map<string, { stats: Stats; value: number | undefined }>();

interface FileLines {
	totalFileLines: number;
	endsWithNewline: boolean;
}

interface LineIndex extends FileLines {
	stats: Stats;
	checkpoints: number[];
	isValidUtf8: boolean;
}

const indexes = new Map<string, LineIndex>();

function cachedIndex(path: string, stats: Stats): LineIndex | undefined {
	const index = indexes.get(path);
	if (!index) return;
	indexes.delete(path);
	if (!statsMatch(index.stats, stats)) return;
	indexes.set(path, index);
	return index;
}

/** An explicit read immediately after the final newline still selects the empty last slot. */
function resolveStart(file: FileLines, start: number, limit: number | undefined): number {
	return start < file.totalFileLines + Number(file.endsWithNewline)
		? start
		: Math.max(0, file.totalFileLines - (limit ?? PAST_END_LINES));
}

/** Measure each complete line once, remembering where to slice the original bytes (or formatted JSON). */
class Page {
	readonly start: number;
	readonly end: number;
	readonly sizes: number[] = [];
	private measured = 0;
	private outputLines = 0;
	private outputBytes = 0;
	private outputEnd = 0;
	totalBytes = 0;
	lastEmpty = false;

	constructor(start: number, limit: number | undefined) {
		this.start = start;
		this.end = limit === undefined ? Infinity : start + limit;
	}

	get measuring(): boolean {
		return (
			this.sizes.length < MEASURED_LINES &&
			this.measured <= MEASURED_BYTES &&
			(this.sizes.length === 0 || this.sizes[this.sizes.length - 1] <= DEFAULT_MAX_BYTES) &&
			(this.start + this.sizes.length < this.end ||
				this.measured + this.sizes.length - 1 > DEFAULT_MAX_BYTES ||
				this.sizes.length > DEFAULT_MAX_LINES)
		);
	}

	add(bytes: number, end: number): void {
		const line = this.sizes.length;
		this.sizes.push(bytes);
		this.measured += bytes;
		if (this.start + line >= this.end || line !== this.outputLines || line >= DEFAULT_MAX_LINES) return;
		const joined = this.outputBytes + bytes + Number(line > 0);
		if (joined > DEFAULT_MAX_BYTES) return;
		this.outputLines++;
		this.outputBytes = joined;
		this.outputEnd = end;
	}

	finish(file: FileLines, text: (end?: number) => string): SelectedLines {
		const slots = Math.min(file.totalFileLines + Number(file.endsWithNewline), this.end) - this.start;
		const totalLines = this.totalBytes === 0 ? 0 : slots - Number(this.lastEmpty);
		const truncated = totalLines > DEFAULT_MAX_LINES || this.totalBytes > DEFAULT_MAX_BYTES;
		// Like truncateHead, count a dropped final newline alone as a line truncation.
		const byBytes = this.outputLines < Math.min(totalLines, DEFAULT_MAX_LINES);
		const firstLineBytes = this.sizes[0] ?? 0;
		const truncation: TruncationResult = {
			content: truncated ? text(this.outputEnd) : text(),
			truncated,
			truncatedBy: truncated ? (byBytes ? "bytes" : "lines") : null,
			totalLines,
			totalBytes: this.totalBytes,
			outputLines: truncated ? this.outputLines : totalLines,
			outputBytes: truncated ? this.outputBytes : this.totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: firstLineBytes > DEFAULT_MAX_BYTES,
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		};
		return {
			totalFileLines: file.totalFileLines,
			endsWithNewline: file.endsWithNewline,
			truncation,
			firstLineBytes,
			lineBytes: (line) => this.sizes[line - this.start],
			uncutText: this.end === Infinity && truncated && this.totalBytes <= STRUCTURED_MAX_BYTES ? text() : undefined,
		};
	}
}

/** Formatted JSON has no trailing newline. On an out-of-range request, locate the tail in the same string. */
function selectJson(text: string, start: number, limit: number | undefined): SelectedLines {
	let page = new Page(start, limit);
	let first = 0;
	let last = text.length;
	let line = 0;
	let pos = 0;
	while (true) {
		const newline = text.indexOf("\n", pos);
		const end = newline < 0 ? text.length : newline;
		if (line === start) first = pos;
		if (line >= start && page.measuring) page.add(Buffer.byteLength(text.slice(pos, end)), end - first);
		line++;
		if (line === page.end) last = end;
		if (newline < 0) break;
		pos = newline + 1;
	}
	const file = { totalFileLines: line, endsWithNewline: false };
	if (start >= line) {
		start = resolveStart(file, start, limit);
		page = new Page(start, undefined);
		first = text.length;
		for (let i = line; i > start; i--) first = text.lastIndexOf("\n", first - 1);
		first++;
		for (pos = first; page.measuring; ) {
			const newline = text.indexOf("\n", pos);
			const end = newline < 0 ? text.length : newline;
			page.add(Buffer.byteLength(text.slice(pos, end)), end - first);
			if (newline < 0) break;
			pos = newline + 1;
		}
	}
	page.totalBytes = Buffer.byteLength(text.slice(first, last));
	return page.finish(file, (end) => text.slice(first, end === undefined ? last : first + end));
}

/** Hold back only a possible unfinished UTF-8 sequence. Never decode across a split code point. */
function completeBytes(bytes: Buffer): number {
	const end = bytes.length;
	let i = end - 1;
	while (i >= 0 && i >= end - 3 && (bytes[i] & 0xc0) === 0x80) i--;
	if (i < 0 || bytes[i] < 0xc2 || bytes[i] > 0xf4) return end;
	const width = bytes[i] < 0xe0 ? 2 : bytes[i] < 0xf0 ? 3 : 4;
	return end - i < width ? i : end;
}

/**
 * A chunk always begins and ends on a decoding boundary. For valid UTF-8 the raw spans are the
 * exact byte counts. Only malformed chunks need replacement-character accounting.
 */
class LineScanner {
	readonly page: Page;
	readonly checkpoints: number[] | undefined;
	private readonly index: LineIndex | undefined;
	private line: number;
	position: number;
	isValidUtf8 = true;
	private partial = 0;
	private endsWithNewline = false;
	private first = -1;
	private readonly chunks: Buffer[] = [];
	private kept = 0;

	constructor(start: number, limit: number | undefined, index?: LineIndex, checkpoints?: number[]) {
		this.page = new Page(start, limit);
		this.index = index;
		this.checkpoints = checkpoints;
		const checkpoint = index ? Math.floor(start / CHECKPOINT_LINES) : 0;
		this.line = checkpoint * CHECKPOINT_LINES;
		this.position = index?.checkpoints[checkpoint] ?? 0;
		if (this.line === start) this.first = this.position;
	}

	/** Count LF in four byte lanes outside the measured window. Stop immediately after the target LF. */
	private countNewlines(buf: Buffer, start: number, end: number, target = Infinity): number {
		const aligned = start + ((-buf.byteOffset - start) & 3);
		const words =
			aligned < end
				? new Uint32Array(buf.buffer, buf.byteOffset + aligned, Math.floor((end - aligned) / 4))
				: undefined;
		let next = this.checkpoints ? this.checkpoints.length * CHECKPOINT_LINES : Infinity;
		let i = 0;
		while (start < end) {
			let pos = start;
			let count = 0;
			if (start < aligned || !words || i === words.length) {
				// Unaligned head or tail, at most three bytes.
				const stop = start < aligned ? Math.min(aligned, end) : end;
				while (pos < stop) count += Number(buf[pos++] === 10);
			} else {
				// Adding 127 to the low seven bits sets the high bit for nonzero bytes without
				// carrying across lanes. Accumulate up to 255 matches per lane before reducing.
				const stop = Math.min(i + 255, words.length);
				let lanes = 0;
				for (; i < stop; i++) {
					const x = words[i] ^ 0x0a0a0a0a;
					lanes += (~(((x & 0x7f7f7f7f) + 0x7f7f7f7f) | x) >>> 7) & 0x01010101;
				}
				const pairs = (lanes & 0x00ff00ff) + ((lanes >>> 8) & 0x00ff00ff);
				count = (pairs & 0xffff) + (pairs >>> 16);
				pos = aligned + i * 4;
			}
			// A block of at most 1020 bytes can cross only one 1024-line checkpoint.
			const through = this.line + count;
			if (through >= next || through >= target) {
				while (start < pos) {
					if (buf[start++] !== 10) continue;
					this.line++;
					if (this.line === next) {
						this.checkpoints?.push(this.position + start);
						next += CHECKPOINT_LINES;
					}
					if (this.line === target) return start;
				}
			} else {
				this.line = through;
				start = pos;
			}
		}
		return start;
	}

	/** True when the index supplies all counts still needed and there is no more text to return. */
	get done(): boolean {
		if (!this.index || this.first < 0 || this.page.measuring) return false;
		if (this.line >= this.page.end) return true;
		if (this.page.end !== Infinity || !this.index.isValidUtf8) return false;
		return this.index.stats.size - this.first > STRUCTURED_MAX_BYTES;
	}

	scan(buf: Buffer, reusable: boolean): void {
		if (buf.length === 0) return;
		const valid = this.index?.isValidUtf8 || isUtf8(buf);
		if (!valid) this.isValidUtf8 = false;
		const bytes = (from: number, to: number) =>
			valid ? to - from : Buffer.byteLength(buf.toString("utf8", from, to));
		const page = this.page;
		let pos = this.line < page.start ? this.countNewlines(buf, 0, buf.length, page.start) : 0;
		if (this.line >= page.start) {
			const start = pos;
			if (this.first === -1) this.first = this.position + start;
			let end = this.line < page.end ? buf.length : start;
			while (pos < buf.length && page.measuring) {
				const nl = buf.indexOf(10, pos);
				if (nl === -1) {
					this.partial += bytes(pos, buf.length);
					pos = buf.length;
					break;
				}
				const size = this.partial + bytes(pos, nl);
				page.add(size, this.position + nl - this.first);
				this.partial = 0;
				pos = nl + 1;
				this.line++;
				if (this.checkpoints && this.line % CHECKPOINT_LINES === 0) this.checkpoints.push(this.position + pos);
				if (this.line === page.end) {
					end = nl;
					page.lastEmpty = size === 0;
				}
			}
			if (pos < buf.length && this.line < page.end && page.end !== Infinity) {
				// Even after the lookahead, a large explicit limit needs exact selection totals.
				pos = this.countNewlines(buf, pos, buf.length, page.end);
				if (this.line === page.end) {
					end = pos - 1;
					page.lastEmpty = end === 0 ? this.endsWithNewline : buf[end - 1] === 10;
				}
			}
			if (end > start) {
				page.totalBytes += bytes(start, end);
				const keep =
					page.end === Infinity &&
					page.totalBytes <= STRUCTURED_MAX_BYTES &&
					(!this.index || this.index.stats.size - this.first <= STRUCTURED_MAX_BYTES)
						? STRUCTURED_MAX_BYTES
						: DEFAULT_MAX_BYTES;
				if (this.kept < keep) {
					const part = buf.subarray(start, Math.min(end, start + keep - this.kept));
					this.chunks.push(reusable ? Buffer.from(part) : part);
					this.kept += part.length;
				}
			}
			if (!this.index) this.countNewlines(buf, pos, buf.length);
		}
		this.endsWithNewline = buf[buf.length - 1] === 10;
		this.position += buf.length;
	}

	finish(): SelectedLines {
		const file = this.index ?? {
			totalFileLines: this.line + Number(!this.endsWithNewline),
			endsWithNewline: this.endsWithNewline,
		};
		const page = this.page;
		if (this.line >= page.start && page.measuring) page.add(this.partial, this.position - this.first);
		if (this.line < page.end) page.lastEmpty = file.endsWithNewline;
		if (this.index?.isValidUtf8 && page.end === Infinity) page.totalBytes = this.index.stats.size - this.first;
		return page.finish(file, (end = this.kept) => {
			if (end === 0) return "";
			if (end <= this.chunks[0].length) return this.chunks[0].toString("utf8", 0, end);
			return Buffer.concat(this.chunks, end).toString("utf8");
		});
	}
}

type ReadResult =
	| { kind: "media"; mimeType: string; buffer: Buffer; stats?: Stats }
	| { kind: "video"; video: VideoContent; stats?: Stats }
	| { kind: "document"; document: DocumentAttachment; stats?: Stats }
	| { kind: "text"; selection: SelectedLines };

const exec = promisify(execFile);

/** The common PCM WAV layout has all the information in the first 44 bytes, including on remote reads. */
function pcmDuration(buffer: Buffer): number | undefined {
	if (
		buffer.length < 44 ||
		buffer.toString("ascii", 0, 4) !== "RIFF" ||
		buffer.toString("ascii", 8, 16) !== "WAVEfmt " ||
		buffer.readUInt16LE(20) !== 1 ||
		buffer.toString("ascii", 36, 40) !== "data"
	)
		return undefined;
	const rate = buffer.readUInt32LE(28);
	const length = buffer.readUInt32LE(40);
	return rate && length <= buffer.length - 44 ? length / rate : undefined;
}

/** Optional local metadata only. Missing utilities or an unreadable header must not prevent attachment. */
async function probeMedia(
	path: string,
	mimeType: string,
	stats: Stats | undefined,
	signal?: AbortSignal,
): Promise<number | undefined> {
	signal?.throwIfAborted();
	const cacheKey = stats ? `${mimeType}\0${path}` : undefined;
	if (cacheKey && stats) {
		const cached = mediaProbeCache.get(cacheKey);
		if (cached) {
			mediaProbeCache.delete(cacheKey);
			if (statsMatch(cached.stats, stats)) {
				mediaProbeCache.set(cacheKey, cached);
				return cached.value;
			}
		}
	}
	const save = (value: number | undefined) => {
		if (!cacheKey || !stats) return;
		mediaProbeCache.set(cacheKey, { stats, value });
		if (mediaProbeCache.size > MEDIA_PROBE_CAPACITY) {
			mediaProbeCache.delete(mediaProbeCache.keys().next().value!);
		}
	};
	const pdf = mimeType === "application/pdf";
	const options = { signal, timeout: 3000, maxBuffer: 64 * 1024 };
	try {
		const { stdout } = pdf
			? await exec("pdfinfo", [path], options)
			: await exec(
					"ffprobe",
					[
						"-v",
						"error",
						"-protocol_whitelist",
						"file",
						"-format_whitelist",
						"mov,matroska,webm,mpeg,mpegts,avi,asf,flv,wav,mp3,flac,ogg,aac,aiff",
						"-show_entries",
						"format=duration",
						"-of",
						"csv=p=0",
						"-i",
						path,
					],
					options,
				);
		const value = Number(pdf ? /^Pages:\s+(\d+)/m.exec(stdout)?.[1] : stdout);
		const parsed = Number.isFinite(value) && value > 0 ? value : undefined;
		if (parsed !== undefined) save(parsed);
		return parsed;
	} catch {
		signal?.throwIfAborted();
		// Never cache errors or timeouts so transient failures and newly installed utilities retry.
		return undefined;
	}
}

function checkMediaSelection(mimeType: string | null, json: ReadJsonOptions | undefined): void {
	if (!mimeType || json === undefined) return;
	if (mimeType.startsWith("audio/"))
		throw new Error("JSON selection is not supported for audio. Omit json to read this audio.");
	if (mimeType.startsWith("video/"))
		throw new Error("JSON selection is not supported for video. Omit json to read this video.");
	if (mimeType.startsWith("application/"))
		throw new Error("JSON selection is not supported for documents. Omit json to read this document.");
	throw new Error("JSON selection is not supported for images. Omit json to read this image.");
}

function checkAbort(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

/** A remote document needs a base64 string, but Google Files can keep it out of the inline request. */
function remoteDocumentByteLimit(path: string, mimeType: string, model: ExtensionContext["model"]): number {
	const stringLimit = Math.floor(constants.MAX_STRING_LENGTH / 4) * 3;
	if (!model?.input.includes("document")) return stringLimit;
	if (mimeType === "application/zip") {
		// The sniffer only tags known Office extensions. Verify the package itself at EOF.
		mimeType = DOCUMENT_MIME_TYPES[extname(path).slice(1).toLowerCase() as keyof typeof DOCUMENT_MIME_TYPES];
	}
	const request = googleFilesBaseUrl(model) ? Infinity : (model.inputLimits?.maxRequestBytes ?? Infinity);
	return Math.min(stringLimit, documentByteLimit(model, mimeType), Math.floor(request / 4) * 3);
}

function pendingContainerByteLimit(pendingMimeType: string, model: ExtensionContext["model"]): number {
	if (pendingMimeType === "audio/mpeg") {
		return Math.max(audioInputByteLimit("audio/mpeg", model), audioInputByteLimit("audio/aac", model));
	}
	const videoLimit = inlineVideoByteLimit(model);
	if (pendingMimeType === "video/x-matroska") return videoLimit;
	const audioMime = pendingMimeType.endsWith("/mp4")
		? "audio/mp4"
		: pendingMimeType.endsWith("/ogg")
			? "audio/ogg"
			: "audio/webm";
	// Pending dual-modality streams may resolve to either audio or video once tracks arrive;
	// allow up to the larger cap during streaming and enforce the exact resolved limit at EOF.
	return Math.max(audioInputByteLimit(audioMime, model), videoLimit);
}

/** Custom operations retain their access, MIME, and stream/readFile contracts, including reopening for a tail. */
async function readCustom(
	ops: ReadOperations,
	path: string,
	start: number,
	limit: number | undefined,
	json: ReadJsonOptions | undefined,
	model: ExtensionContext["model"],
	signal?: AbortSignal,
): Promise<ReadResult> {
	const detected = await ops.detectImageMimeType?.(path);
	// The image hook may report a document or audio/video container hint. Only fast-path images;
	// verify Office packages and multi-track containers from their actual bytes.
	const isContainerHint = detected?.startsWith("audio/") || detected?.startsWith("video/");
	const imageMimeType = detected && !detected.startsWith("application/") && !isContainerHint ? detected : undefined;
	const mediaHint = isContainerHint ? detected : undefined;
	checkAbort(signal);
	if (imageMimeType) {
		checkMediaSelection(imageMimeType, json);
		return { kind: "media", mimeType: imageMimeType, buffer: await ops.readFile(path) };
	}
	const sniffMedia = async (bytes: Uint8Array): Promise<string | null> => {
		const sniffed = await detectNonImageMediaMimeType(bytes, path);
		if (sniffed) return sniffed;
		// Never let a caller-supplied container hint override track inspection for MP4, WebM/Matroska, or Ogg.
		return isTrackContainerHeader(bytes) ? null : (mediaHint ?? null);
	};
	if (json !== undefined) {
		const bytes = await ops.readFile(path);
		checkMediaSelection(await sniffMedia(bytes), json);
		const formatted = extractReadJson(bytes.toString("utf8"), json);
		return { kind: "text", selection: selectJson(formatted, start, limit) };
	}
	const select = async (from: number, count?: number): Promise<ReadResult> => {
		const scanner = new LineScanner(from, count);
		let mediaType: string | null | undefined;
		let pendingContainer = false;
		const parts: Buffer[] = [];
		let total = 0;
		let byteLimit = Infinity;
		const checkSize = (size: number) => {
			if (mediaType?.startsWith("audio/")) checkAudioInputSize(path, size, byteLimit);
			else if (size > byteLimit) {
				if (mediaType?.startsWith("application/"))
					throw new Error(`Document exceeds the size limit of ${byteLimit} bytes.`);
				throw new Error("Video exceeds the inline size limit. Read a local file or a shorter clip.");
			}
		};
		const scan = async (bytes: Buffer, reusable: boolean, streaming: boolean) => {
			if (mediaType === undefined) {
				if (streaming) {
					const prefix = await detectStreamPrefixMimeType(bytes, path);
					pendingContainer = prefix.pendingContainer;
					mediaType = prefix.mimeType ?? (isTrackContainerHeader(bytes) ? null : (mediaHint ?? null));
				} else {
					mediaType = await sniffMedia(bytes);
				}
				if (pendingContainer && mediaType) {
					byteLimit = pendingContainerByteLimit(mediaType, model);
				} else if (mediaType?.startsWith("video/")) {
					byteLimit = inlineVideoByteLimit(model);
				} else if (mediaType?.startsWith("audio/")) {
					byteLimit = audioInputByteLimit(mediaType, model);
				} else if (mediaType) {
					byteLimit = remoteDocumentByteLimit(path, mediaType, model);
				}
			}
			if (!mediaType) return scanner.scan(bytes, reusable);
			total += bytes.length;
			checkSize(total);
			parts.push(reusable ? Buffer.from(bytes) : bytes);
		};
		if (ops.createReadStream) {
			// Coalesce tiny provider chunks and carry any unfinished UTF-8 sequence into the next scan.
			const buf = Buffer.allocUnsafe(MEDIA_HEADER_BYTES);
			// A small request may fill before this buffer. Eight bytes cover all document signatures;
			// keep the full header for audio/video containers whose track metadata can arrive later.
			const firstOverBudget = Math.floor((model?.inputLimits?.maxRequestBytes ?? Infinity) / 4) * 3 + 1;
			const probeAt = Math.max(8, firstOverBudget);
			let used = 0;
			for await (const chunk of ops.createReadStream(path, { signal })) {
				checkAbort(signal);
				for (let offset = 0; offset < chunk.length; ) {
					const length = Math.min(buf.length - used, chunk.length - offset);
					buf.set(chunk.subarray(offset, offset + length), used);
					used += length;
					offset += length;
					if (used === buf.length) {
						const end = mediaType ? used : completeBytes(buf);
						await scan(buf.subarray(0, end), true, true);
						buf.copyWithin(0, end);
						used -= end;
					}
				}
				if (mediaType === undefined && used >= probeAt && used - chunk.length < probeAt) {
					const early = await detectNonImageMediaMimeType(buf.subarray(0, used), path);
					if (early?.startsWith("application/")) {
						mediaType = early;
						byteLimit = remoteDocumentByteLimit(path, early, model);
					}
				}
				// Charge partial buffers before requesting another chunk from a possibly live stream.
				checkSize(total + used);
			}
			await scan(buf.subarray(0, used), false, false);
		} else {
			await scan(await ops.readFile(path), false, false);
		}
		checkAbort(signal);
		if (mediaType) {
			const buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
			if (ops.createReadStream && (pendingContainer || isTrackContainerHeader(buffer))) {
				const refined = await detectNonImageMediaMimeType(buffer, path);
				if (!refined) {
					return { kind: "text", selection: scanBuffer(buffer, from, count).finish() };
				}
				if (refined !== mediaType || pendingContainer) {
					mediaType = refined;
					byteLimit = mediaType.startsWith("video/")
						? inlineVideoByteLimit(model)
						: audioInputByteLimit(mediaType, model);
					checkSize(total);
				}
			}
			if (mediaType.startsWith("application/")) {
				const mimeType = mediaType === "application/zip" ? await zipDocumentMimeType(path, buffer) : mediaType;
				return {
					kind: "document",
					document: {
						type: "document",
						filename: documentFilename(path),
						mimeType,
						data: buffer.toString("base64"),
					},
				};
			}
			if (mediaType.startsWith("video/")) {
				return {
					kind: "video",
					video: { type: "video", mimeType: mediaType, data: buffer.toString("base64") },
				};
			}
			return { kind: "media", mimeType: mediaType, buffer };
		}
		return { kind: "text", selection: scanner.finish() };
	};
	const result = await select(start, limit);
	checkAbort(signal);
	if (result.kind !== "text") return result;
	const from = resolveStart(result.selection, start, limit);
	return from === start ? result : select(from);
}

/** Read up to the size at open, or until EOF for pipes and files such as /proc entries. */
async function readChunk(
	handle: FileHandle,
	buf: Buffer,
	offset: number,
	length: number,
	pos: number | null,
	signal?: AbortSignal,
): Promise<number> {
	checkAbort(signal);
	const { bytesRead } = await handle.read(buf, offset, length, pos);
	checkAbort(signal);
	return bytesRead;
}

async function readChunks(
	handle: FileHandle,
	size: number,
	scanner: LineScanner,
	buf: Buffer,
	used: number,
	signal?: AbortSignal,
): Promise<SelectedLines> {
	while (true) {
		const end = scanner.position + used === size ? used : completeBytes(buf.subarray(0, used));
		scanner.scan(buf.subarray(0, end), true);
		if (scanner.done || scanner.position === size) break;
		if (end < used) buf.copyWithin(0, end, used);
		used -= end;
		const pos = scanner.position + used;
		const n = await readChunk(
			handle,
			buf,
			used,
			Math.min(buf.length - used, size - pos),
			size === Infinity ? null : pos,
			signal,
		);
		if (!n) {
			scanner.scan(buf.subarray(0, used), false);
			break;
		}
		used += n;
	}
	return scanner.finish();
}

async function readIndexed(
	handle: FileHandle,
	index: LineIndex,
	start: number,
	limit: number | undefined,
	signal?: AbortSignal,
): Promise<SelectedLines> {
	const from = resolveStart(index, start, limit);
	const scanner = new LineScanner(from, from === start ? limit : undefined, index);
	// A short page usually ends before the next checkpoint. If it hits a cap, keep reading for the notice.
	const pageEnd =
		scanner.page.end === Infinity && index.isValidUtf8 && index.stats.size - scanner.position > STRUCTURED_MAX_BYTES
			? from + MEASURED_LINES
			: scanner.page.end;
	const next = index.checkpoints[Math.ceil(pageEnd / CHECKPOINT_LINES)] ?? index.stats.size;
	const length = Math.min(CHUNK_BYTES, next - scanner.position);
	return readChunks(handle, index.stats.size, scanner, Buffer.allocUnsafe(length), 0, signal);
}

function scanBuffer(buffer: Buffer, start: number, limit: number | undefined, checkpoints?: number[]): LineScanner {
	const scanner = new LineScanner(start, limit, undefined, checkpoints);
	scanner.scan(buffer, false);
	return scanner;
}

function saveIndex(path: string, stats: Stats, scanner: LineScanner, file: FileLines): LineIndex | undefined {
	if (!scanner.checkpoints || scanner.position !== stats.size) return;
	const index = {
		stats,
		checkpoints: scanner.checkpoints,
		isValidUtf8: scanner.isValidUtf8,
		totalFileLines: file.totalFileLines,
		endsWithNewline: file.endsWithNewline,
	};
	indexes.set(path, index);
	if (indexes.size > INDEX_CAPACITY) indexes.delete(indexes.keys().next().value!);
	return index;
}

/** Open once. Small files are closed before decoding or scanning, and large text reuses the sniff buffer. */
async function readLocal(
	path: string,
	start: number,
	limit: number | undefined,
	json: ReadJsonOptions | undefined,
	model: ExtensionContext["model"],
	signal?: AbortSignal,
): Promise<ReadResult> {
	let handle: FileHandle;
	try {
		handle = await fsOpen(path, "r");
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		const hinted = await withMissingPathHint(error.message, path, localMissingPathLookup);
		throw hinted === error.message ? error : new Error(hinted, { cause: error });
	}
	let stats: Stats;
	let buffer: Buffer;
	let mimeType: string | null;
	let checkpoints: number[] | undefined;
	try {
		checkAbort(signal);
		stats = await handle.stat();
		const size = stats.isFile() && stats.size > 0 ? stats.size : Infinity;
		if (json === undefined && size !== Infinity && size >= INDEX_MIN_BYTES) {
			const index = cachedIndex(path, stats);
			if (index) return { kind: "text", selection: await readIndexed(handle, index, start, limit, signal) };
			checkpoints = [0];
		}
		buffer = Buffer.allocUnsafe(size === Infinity ? MEDIA_HEADER_BYTES : Math.min(size, CHUNK_BYTES));
		// Coalesce short pipe reads so one small write cannot retain a whole chunk's backing buffer.
		const fill = async (part: Buffer) => {
			let filled = 0;
			while (filled < part.length) {
				const n = await readChunk(handle, part, filled, part.length - filled, null, signal);
				if (!n) break;
				filled += n;
			}
			return filled;
		};
		let used = await fill(buffer);
		const header = buffer.subarray(0, used);
		mimeType = await detectSupportedMediaMimeType(
			header,
			path,
			size !== Infinity ? fileTrackReader(handle, size, header) : undefined,
		);
		checkMediaSelection(mimeType, json);
		if (mimeType?.startsWith("application/")) {
			if (mimeType === "application/zip") mimeType = await zipDocumentMimeType(path, header, handle, stats.size);
			return { kind: "document", document: await localDocument(path, mimeType, stats), stats };
		}
		if (mimeType?.startsWith("video/")) {
			return {
				kind: "video",
				video: { type: "video", mimeType, source: await mediaFileSource(path, stats) },
				stats,
			};
		}
		const audioLimit = mimeType?.startsWith("audio/") ? audioInputByteLimit(mimeType, model) : undefined;
		if (audioLimit !== undefined) checkAudioInputSize(path, size === Infinity ? used : size, audioLimit);
		if (size > CHUNK_BYTES && used > 0) {
			if (!mimeType && json === undefined) {
				const scanner = new LineScanner(start, limit, undefined, checkpoints);
				let selection = await readChunks(handle, size, scanner, buffer, used, signal);
				const index = saveIndex(path, stats, scanner, selection);
				const from = resolveStart(selection, start, limit);
				if (from !== start) {
					if (!index) return readLocal(path, from, undefined, undefined, model, signal);
					selection = await readIndexed(handle, index, from, undefined, signal);
				}
				return { kind: "text", selection };
			}
			// Inline attachments and JSON selection both require the whole document.
			const parts = [buffer.subarray(0, used)];
			while (used < size) {
				const part = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - used, (audioLimit ?? Infinity) - used + 1));
				const n = await fill(part);
				if (!n) break;
				used += n;
				if (audioLimit !== undefined) checkAudioInputSize(path, used, audioLimit);
				parts.push(part.subarray(0, n));
			}
			buffer = Buffer.concat(parts, used);
		} else if (used < buffer.length) {
			buffer = buffer.subarray(0, used);
		}
	} finally {
		await handle.close();
	}
	checkAbort(signal);
	if (mimeType) return { kind: "media", mimeType, buffer, stats };
	if (json !== undefined) {
		return { kind: "text", selection: selectJson(extractReadJson(buffer.toString("utf8"), json), start, limit) };
	}
	const scanner = scanBuffer(buffer, start, limit, checkpoints);
	let selection = scanner.finish();
	saveIndex(path, stats, scanner, selection);
	const from = resolveStart(selection, start, limit);
	if (from !== start) {
		let pos = buffer.length - Number(selection.endsWithNewline);
		if (from === 0) pos = -1;
		else for (let line = selection.totalFileLines; line > from; line--) pos = buffer.lastIndexOf(10, pos - 1);
		const tail = scanBuffer(buffer.subarray(pos + 1), 0, undefined).finish();
		selection = {
			...tail,
			totalFileLines: selection.totalFileLines,
			lineBytes: (line) => tail.lineBytes(line - from),
		};
	}
	return { kind: "text", selection };
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const fallbackResizeOptions = options?.resizeOptions;
	const ops = options?.operations;
	return {
		name: "read",
		label: "read",
		description: `Read text or attach an image, audio, video or document. Pass only path for a full clip with audio or a whole document. On Gemini, offset and limit select document pages. Text pages show up to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024} KiB, with a [Showing ...] notice when capped. Use offset to continue. In codemode, omit limit to get the full text from offset to the end when it fits in ${STRUCTURED_MAX_BYTES / (1024 * 1024)} MiB. Setting limit (even ${DEFAULT_MAX_LINES}) returns a page. Use json.path/json.fields to select a JSON/JSONC subtree or object fields; the same rules apply to the formatted selection.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		outputSchema: readOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ path, offset = 1, limit, json, video }: ReadToolInput,
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			// SDK callers can execute the tool directly without the session's schema validation.
			if (!Number.isInteger(offset) || offset < 1) throw new Error("offset must be a positive integer");
			if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
				throw new Error("limit must be a positive integer");
			}
			if (json !== undefined && video !== undefined) throw new Error("Use either json or video, not both.");
			const videoOptions = video && readVideoOptions(video);
			// Set for a read whose programmatic result is more than its page: see readOutputSchema.
			let uncutText: string | undefined;
			return new Promise<{ content: InputContent[]; details: ReadToolDetails | undefined }>(
				// Reject immediately even when a custom file operation ignores the abort signal.
				(resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("Operation aborted"));
						return;
					}
					let aborted = false;
					const onAbort = () => {
						aborted = true;
						reject(new Error("Operation aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					(async () => {
						try {
							const candidates = readCandidates(path, ctx?.cwd || cwd);
							const lookup = ops
								? await findFile(candidates, (candidate) => ops.access(candidate), "custom", signal)
								: await findExisting(candidates, localEntry, signal);
							if (aborted) return;
							if (lookup.kind === "failed") throw lookup.error;
							const absolutePath = lookup.candidate.absolutePath;
							const result = ops
								? await readCustom(ops, absolutePath, offset - 1, limit, json, ctx?.model, signal)
								: await readLocal(absolutePath, offset - 1, limit, json, ctx?.model, signal);
							if (aborted) return;
							let content: InputContent[];
							let details: ReadToolDetails | undefined;
							if (video !== undefined && result.kind !== "video") {
								throw new Error("The video option requires a supported video file.");
							}
							if (result.kind === "document") {
								const { document } = result;
								if (document.source?.kind === "file" && document.mimeType === "application/pdf") {
									const pages = await probeMedia(
										document.source.path,
										document.mimeType,
										result.stats,
										signal,
									);
									if (pages) document.pageCount = pages;
								}
								if (offset > 1 || limit !== undefined) {
									document.options = {};
									if (offset > 1) document.options.startPage = offset;
									if (limit !== undefined) document.options.endPage = offset + limit - 1;
								}
								content = [{ type: "text", text: `Read document file [${document.mimeType}]` }, document];
								if (ctx?.model) {
									const reason = documentUnsupportedReason(ctx.model, document);
									if (reason)
										details = { documentUnsupportedByModel: ctx.model.id, documentUnsupportedReason: reason };
								}
							} else if (result.kind === "video") {
								if (videoOptions) result.video.options = videoOptions;
								if (result.video.source?.kind === "file") {
									const duration = await probeMedia(
										result.video.source.path,
										result.video.mimeType,
										result.stats,
										signal,
									);
									if (duration) result.video.durationSec = duration;
								}
								content = [{ type: "text", text: `Read video file [${result.video.mimeType}]` }, result.video];
								if (ctx?.model && !ctx.model.input.includes("video")) {
									details = { videoUnsupportedByModel: ctx.model.id };
								}
							} else if (result.kind === "media" && result.mimeType.startsWith("audio/")) {
								const durationSec =
									pcmDuration(result.buffer) ??
									(ops ? undefined : await probeMedia(absolutePath, result.mimeType, result.stats, signal));
								content = [
									{ type: "text", text: `Read audio file [${result.mimeType}]` },
									{
										type: "audio",
										data: result.buffer.toString("base64"),
										mimeType: result.mimeType,
										...(durationSec && { durationSec }),
									},
								];
								if (ctx?.model && !ctx.model.input.includes("audio")) {
									details = { audioUnsupportedByModel: ctx.model.id };
								}
							} else if (result.kind === "media") {
								const { buffer, mimeType } = result;
								const resizeOptions = ctx?.model?.inputLimits?.images?.resize ?? fallbackResizeOptions;
								const processed = await processImage(buffer, mimeType, {
									autoResizeImages,
									resizeOptions,
									signal,
								});
								// Name the file: after several reads the model cannot otherwise tell which image is which.
								const shown = lookup.candidate.spelling;
								if (!processed.ok) {
									const textNote = `Read image file ${shown} [${mimeType}]\n${processed.message}`;
									content = [{ type: "text", text: textNote }];
								} else {
									let textNote = `Read image file ${shown} [${processed.mimeType}]`;
									if (processed.hints.length > 0) textNote += `\n${processed.hints.join("\n")}`;
									const dimensions = getImageDimensions(processed.data, processed.mimeType);
									const imageBlock: ImageContent = {
										type: "image",
										data: processed.data,
										mimeType: processed.mimeType,
										...(dimensions && { width: dimensions.widthPx, height: dimensions.heightPx }),
									};
									markNormalizedImage(imageBlock, { autoResizeImages, resizeOptions });
									content = [{ type: "text", text: textNote }, imageBlock];
									if (ctx?.model && !ctx.model.input.includes("image")) {
										details = { imageUnsupportedByModel: ctx.model.id };
									}
								}
							} else {
								// Read text content. Convert offset from 1-indexed input to 0-indexed line access.
								const source = json === undefined ? "file" : "JSON selection";
								const continuation = json === undefined ? "" : ` with the same json=${JSON.stringify(json)}`;
								const { selection } = result;
								const startLine = resolveStart(selection, offset - 1, limit);
								const pastEndNote =
									startLine === offset - 1
										? ""
										: `[Offset ${offset} is past the end: the ${source} has ${selection.totalFileLines} lines. Reading from line ${startLine + 1} instead.]\n\n`;
								const { totalFileLines, truncation, firstLineBytes, lineBytes } = selection;
								// A read answered with the end of the file keeps its note, so it resolves to the page.
								if (pastEndNote === "") uncutText = selection.uncutText;
								const startLineDisplay = startLine + 1;
								let outputText: string;
								if (truncation.firstLineExceedsLimit) {
									// The spelling may be a file URL. Quote the resolved path before producing either result.
									const firstLineSize = formatSize(firstLineBytes);
									outputText =
										json === undefined
											? `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' '${absolutePath.replaceAll("'", "'\\''")}' | head -c ${DEFAULT_MAX_BYTES}]`
											: `[JSON selection line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Narrow json.path/json.fields or use bash for JSON extraction.]`;
									details = { truncation };
								} else if (truncation.truncated) {
									// Truncation occurred. Build an actionable continuation notice.
									const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
									const nextOffset = endLineDisplay + 1;
									const remaining = totalFileLines - endLineDisplay;
									const byteLimit =
										truncation.truncatedBy === "lines" ? "" : ` (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
									const offsets = remainingPageOffsets(lineBytes, nextOffset - 1, totalFileLines);
									const shown = `Showing ${json === undefined ? "" : "JSON selection "}lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}${byteLimit}.`;
									const next = `Use offset=${nextOffset}${continuation} to continue.`;
									let notice: string;
									if (remaining === 0) {
										notice = `${shown} Only the final newline was omitted.`;
									} else if (offsets === undefined) {
										notice = `${shown} ${remaining} lines remain. ${next}`;
									} else if (offsets.length === 1 && limit === undefined) {
										// The next offset already returns everything that is left.
										notice = `${shown} ${next}`;
									} else {
										const qualifiers = [
											...(json === undefined ? [] : ["the same json"]),
											...(limit === undefined ? [] : ["no limit"]),
										];
										// The reads for everything come before the single offset: in real runs a model that
										// read the single offset first followed it and fetched one page per request.
										notice = `${shown} ${remaining} lines remain: to read them all, ${readCallsAt(offsets, qualifiers)}. For a part, use offset=${nextOffset} and a limit${continuation}.`;
									}
									outputText = `${truncation.content}\n\n[${notice}]`;
									details = { truncation };
								} else if (limit !== undefined && startLine + limit < totalFileLines) {
									// User-specified limit stopped early, but the file still has more content.
									const remaining = totalFileLines - (startLine + limit);
									const more = `${remaining} more ${remaining === 1 ? "line" : "lines"} in ${source}`;
									const nextOffset = startLineDisplay + limit;
									outputText = `${truncation.content}\n\n[${more}. Use offset=${nextOffset}${continuation} to continue.]`;
								} else {
									// No truncation and no remaining user-limited content.
									outputText = truncation.content;
								}
								content = [{ type: "text", text: pastEndNote + outputText }];
							}

							if (aborted) return;
							signal?.removeEventListener("abort", onAbort);
							resolve({ content, details });
						} catch (error) {
							signal?.removeEventListener("abort", onAbort);
							if (!aborted) reject(error);
						}
					})();
				},
			).then((result) => ({ ...result, structuredContent: uncutText ?? toReadOutput(result.content) }));
		},
		...readRenderers,
	};
}

export function createReadTool(cwd: string, options?: ReadToolOptions): TypeBoxAgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
