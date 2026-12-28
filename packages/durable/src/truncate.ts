import { utf8ByteLength } from "@earendil-works/chord/output";
/**
 * Shared truncation utilities for tool outputs.
 *
 * Truncation is based on two independent limits - whichever is hit first wins:
 * - Line limit (default: 2000 lines)
 * - Byte limit (default: 50KB)
 *
 * Never returns partial lines. Tool output streams are bounded by `OutputBuffer` from `@earendil-works/chord/output` instead.
 */

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
/**
 * Text a tool hands to programmatic callers such as codemode scripts in `structuredOutput`. It is not cut like the
 * model-facing output: the caller decides how much of it reaches the model.
 */
export const STRUCTURED_MAX_BYTES = 1024 * 1024;

export interface FullOutput {
	readonly content: string;
	/** Whether `content` omits part of the output. */
	readonly truncated: boolean;
}

export interface PartialLineSize {
	readonly shownBytes: number;
	readonly totalBytes: number;
}

export interface TruncationResult {
	/** The truncated content */
	content: string;
	/** Whether truncation occurred */
	truncated: boolean;
	/** Which limit was hit: "lines", "bytes", or null if not truncated */
	truncatedBy: "lines" | "bytes" | null;
	/** Total number of lines in the original content */
	totalLines: number;
	/** Total number of bytes in the original content */
	totalBytes: number;
	/** Number of complete lines in the truncated output */
	outputLines: number;
	/** Number of bytes in the truncated output */
	outputBytes: number;
	/** Whether the last line was partially truncated (only for tail truncation edge case) */
	lastLinePartial: boolean;
	/** Whether the first line exceeded the byte limit (for head truncation) */
	firstLineExceedsLimit: boolean;
	/** The max lines limit that was applied */
	maxLines: number;
	/** The max bytes limit that was applied */
	maxBytes: number;
}

export interface TruncationOptions {
	/** Maximum number of lines (default: 2000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
}

// One implementation, shared with the output buffer.
export { utf8ByteLength };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function splitLinesForCounting(content: string): string[] {
	if (content.length === 0) return [];
	const lines = content.split("\n");
	if (content.endsWith("\n")) lines.pop();
	return lines;
}

function isBlankLine(line: string): boolean {
	return line.trim().length === 0;
}

/**
 * Truncate a string to fit within a UTF-8 byte limit from the end, on a character boundary (Workers-safe, no Buffer).
 */
function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const bytes = encoder.encode(str);
	if (bytes.length <= maxBytes) return str;
	let start = bytes.length - maxBytes;
	while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) {
		start++;
	}
	return decoder.decode(bytes.subarray(start));
}

/** Measure the first displayed line of a partial tail, even when blank lines follow it. */
export function partialLineSize(retainedText: string, content: string, trimmedLineBytes = 0): PartialLineSize {
	const end = retainedText.length - (retainedText.endsWith("\n") ? 1 : 0);
	const shownStart = end - content.length;
	const lineStart = retainedText.lastIndexOf("\n", shownStart - 1) + 1;
	const trimmed = lineStart === 0 ? trimmedLineBytes : 0;
	const shownBytes = utf8ByteLength(content.split("\n", 1)[0] ?? "");
	return {
		shownBytes,
		totalBytes: trimmed + utf8ByteLength(retainedText.slice(lineStart, shownStart)) + shownBytes,
	};
}

/**
 * Format bytes as human-readable size.
 */
export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`;
	} else if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`;
	} else {
		return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	}
}

/** A byte limit as tools' descriptions say it: whole kilobytes as `50KB`, any other size as `formatSize` does. */
export function formatLimit(bytes: number): string {
	return bytes % 1024 === 0 && bytes >= 1024 ? `${bytes / 1024}KB` : formatSize(bytes);
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Suitable for file reads where you want to see the beginning.
 *
 * Never returns partial lines. If first line exceeds byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	return truncateHeadOf(
		content,
		{ lines: splitLinesForCounting(content).length, bytes: utf8ByteLength(content) },
		options,
	);
}

/**
 * `truncateHead` of a text known by a prefix and its totals (`lines` counted like `truncateHead`, ignoring a trailing
 * newline). The prefix must be the whole text, or longer than `maxBytes + 1` UTF-8 bytes, or hold at least `maxLines`
 * newlines; then the result equals `truncateHead` of the whole text.
 */
export function truncateHeadOf(
	prefix: string,
	totals: { readonly lines: number; readonly bytes: number },
	options: TruncationOptions = {},
): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = totals.bytes;
	const lines = splitLinesForCounting(prefix);
	const totalLines = totals.lines;

	// Check if no truncation needed
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content: prefix,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	// Check if first line alone exceeds byte limit
	const firstLineBytes = utf8ByteLength(lines[0]);
	if (firstLineBytes > maxBytes) {
		return {
			content: "",
			truncated: true,
			truncatedBy: "bytes",
			totalLines,
			totalBytes,
			outputLines: 0,
			outputBytes: 0,
			lastLinePartial: false,
			firstLineExceedsLimit: true,
			maxLines,
			maxBytes,
		};
	}

	// Collect complete lines that fit
	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";

	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const line = lines[i];
		const lineBytes = utf8ByteLength(line) + (i > 0 ? 1 : 0); // +1 for newline

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}

		outputLinesArr.push(line);
		outputBytesCount += lineBytes;
	}

	// Without a byte break, only omitted lines prove the line limit was reached; otherwise a trailing newline exceeded bytes.
	if (truncatedBy !== "bytes") truncatedBy = outputLinesArr.length < totalLines ? "lines" : "bytes";

	const outputContent = outputLinesArr.join("\n");
	const finalOutputBytes = utf8ByteLength(outputContent);

	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: outputLinesArr.length,
		outputBytes: finalOutputBytes,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * Suitable for shell output where you want to see the end (errors, final results).
 * May return a partial first line if the last line exceeds the byte limit.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = utf8ByteLength(content);
	const lines = splitLinesForCounting(content);
	const totalLines = lines.length;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let lastLinePartial = false;

	for (let i = lines.length - 1; i >= 0 && outputLinesArr.length < maxLines; i--) {
		const line = lines[i]!;
		const lineUtf8Bytes = utf8ByteLength(line);
		const lineBytes = lineUtf8Bytes + (outputLinesArr.length > 0 ? 1 : 0);

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			const remainingBytes = maxBytes - outputBytesCount - (outputLinesArr.length > 0 ? 1 : 0);
			if (
				outputLinesArr.length === 0 ||
				(!isBlankLine(line) && outputLinesArr.every(isBlankLine) && remainingBytes > 0)
			) {
				const truncatedLine = truncateStringToBytesFromEnd(line, remainingBytes);
				outputLinesArr.unshift(truncatedLine);
				outputBytesCount += lineBytes - lineUtf8Bytes + utf8ByteLength(truncatedLine);
				lastLinePartial = true;
			}
			break;
		}

		outputLinesArr.unshift(line);
		outputBytesCount += lineBytes;
	}

	if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	const outputContent = outputLinesArr.join("\n");
	const finalOutputBytes = utf8ByteLength(outputContent);

	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: outputLinesArr.length,
		outputBytes: finalOutputBytes,
		lastLinePartial,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

const FAILURE_OMISSION_MARKER = "\n[... middle omitted ...]\n";
const FAILURE_OMISSION_MARKER_BYTES = utf8ByteLength(FAILURE_OMISSION_MARKER);
const FAILURE_OPENING_MAX_BYTES = 2 * 1024;

/** Add the opening already decoded for scripts to a truncated shell tail, within the same display budget. */
export function truncateShellFailure(original: TruncationResult, fullOutput: FullOutput): TruncationResult {
	// Reclaim trailing padding before reducing the tail. If everything else fits, show it just once.
	// An abbreviated script result has its own omission marker, so only use its opening.
	const trimmed = original.content.trimEnd();
	const page =
		trimmed !== original.content && !fullOutput.truncated
			? truncateTail(fullOutput.content.trimEnd(), original)
			: original;
	if (!page.truncated) {
		return {
			...original,
			content: page.content,
			outputLines: page.outputLines,
			outputBytes: page.outputBytes,
			lastLinePartial: false,
		};
	}
	const prefixBytes = Math.min(
		FAILURE_OPENING_MAX_BYTES,
		Math.floor((original.maxBytes - FAILURE_OMISSION_MARKER_BYTES) / 2),
	);
	if (prefixBytes <= 0 || original.maxLines < 3) {
		return original;
	}
	const prefix = new Uint8Array(prefixBytes);
	const { written } = encoder.encodeInto(fullOutput.content, prefix);
	const headLines = Math.max(
		1,
		Math.min(original.maxLines - 2, Math.floor((original.maxLines * prefixBytes) / original.maxBytes)),
	);
	const head = splitLinesForCounting(decoder.decode(prefix.subarray(0, written))).slice(0, headLines);
	const opening = `${head.join("\n")}${FAILURE_OMISSION_MARKER}`;

	// Clip the existing tail, not whole lines: even one long line can hold the final diagnostic.
	const tailLines = Math.max(1, original.maxLines - head.length - 1);
	const retained = page.content.trimEnd();
	const omittedLines = page.content.slice(retained.length).split("\n").length - 1;
	const end = retained.split("\n").slice(-tailLines).join("\n");
	const tail = truncateStringToBytesFromEnd(end, original.maxBytes - utf8ByteLength(opening));
	const skipped = end.length - tail.length;
	const content = opening + tail;
	return {
		...original,
		content,
		outputBytes: utf8ByteLength(content),
		// Both excerpts can come from one line. The marker is not a source line.
		outputLines: Math.min(page.totalLines - omittedLines, head.length + tail.split("\n").length),
		lastLinePartial: skipped > 0 ? end[skipped - 1] !== "\n" : page.lastLinePartial && end === retained,
	};
}
