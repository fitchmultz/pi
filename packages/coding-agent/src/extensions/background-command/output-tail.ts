import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { truncateTail } from "../../core/tools/truncate.ts";
import { MAX_PENDING_ANSI_LENGTH, splitIncompleteAnsiSuffix, stripAnsi } from "../../utils/ansi.ts";
import { type BackgroundCommandJob, backgroundCommandFinished } from "./jobs.ts";

function skipUtf8Continuation(bytes: Buffer, start: number, end: number): number {
	let index = start;
	while (index < end && (bytes[index] & 0xc0) === 0x80) {
		index++;
	}
	return index;
}

function trimIncompleteAnsi(
	bytes: Buffer,
	count: number,
	initialCursor: number,
): { cursor: number; beforePending: number } {
	let cursor = initialCursor;
	const scan = skipUtf8Continuation(bytes, 0, cursor);
	const lookbehind = bytes.subarray(scan, cursor);
	const { pending } = splitIncompleteAnsiSuffix(lookbehind.toString("utf8"));
	if (pending.length === 0) {
		return { cursor: skipUtf8Continuation(bytes, cursor, count), beforePending: cursor };
	}
	const leadStart = skipUtf8Continuation(bytes, cursor, count);
	const lead = bytes.subarray(leadStart, Math.min(count, leadStart + MAX_PENDING_ANSI_LENGTH)).toString("utf8");
	// Count matching introducers from the end. Invalid UTF-8 cannot create ESC or C1 CSI,
	// and an OSC payload can contain more than one ESC.
	const introducer = pending[0];
	let offset = lookbehind.length;
	for (const character of pending) {
		if (character === introducer) {
			offset = lookbehind.lastIndexOf(introducer, offset - 1);
		}
	}
	const beforePending = scan + offset;
	if (!stripAnsi(pending + lead).startsWith(introducer)) {
		cursor = beforePending;
	}
	return { cursor: skipUtf8Continuation(bytes, cursor, count), beforePending };
}

function hasVisibleLinePrefix(bytes: Buffer, prefixStart: number, cursor: number, beforePending: number): boolean {
	if (cursor <= 0) {
		return false;
	}
	const lookbehindSlice = bytes.subarray(0, beforePending);
	const lastLineBreak = Math.max(lookbehindSlice.lastIndexOf(0x0a), lookbehindSlice.lastIndexOf(0x0d));
	if (lastLineBreak !== -1) {
		return stripAnsi(bytes.subarray(lastLineBreak + 1, beforePending).toString("utf8")).length > 0;
	}
	return prefixStart > 0 || stripAnsi(lookbehindSlice.toString("utf8")).length > 0;
}

function dropPartialFirstLine(stripped: string, maxBytes: number): string {
	const newline = stripped.indexOf("\n");
	if (newline === -1 || newline + 1 >= stripped.length) {
		return stripped;
	}
	const after = stripped.slice(newline + 1);
	const firstLineBytes = Buffer.byteLength(stripped.slice(0, newline + 1), "utf8");
	const afterBytes = Buffer.byteLength(after, "utf8");
	if (afterBytes >= maxBytes || (after.trimEnd().includes("\n") && afterBytes >= firstLineBytes)) {
		return after;
	}
	return stripped;
}

function decodeTailWindow(fd: number, size: number, job: BackgroundCommandJob, maxBytes: number): string {
	const window = Math.min(size, maxBytes);
	const offset = size - window;
	const lookbehind = Math.min(offset, MAX_PENDING_ANSI_LENGTH);
	const bytes = Buffer.alloc(window + lookbehind);
	const count = readSync(fd, bytes, 0, bytes.length, offset - lookbehind);
	const initialCursor = Math.min(lookbehind, count);
	const { cursor, beforePending } =
		offset > 0
			? trimIncompleteAnsi(bytes, count, initialCursor)
			: { cursor: initialCursor, beforePending: initialCursor };
	const decoded = stripAnsi(
		new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(cursor, count), {
			stream: !backgroundCommandFinished(job),
		}),
	);
	return hasVisibleLinePrefix(bytes, offset - lookbehind, cursor, beforePending)
		? dropPartialFirstLine(decoded, maxBytes)
		: decoded;
}

function isInvalidTailRequest(job: BackgroundCommandJob, maxLines: number, maxBytes: number): boolean {
	return (job.status === "unknown" && !existsSync(job.logFile)) || maxBytes <= 0 || maxLines <= 0;
}

export function backgroundCommandOutputTail(
	job: BackgroundCommandJob,
	{ maxLines = 100, maxBytes = 16_384 } = {},
): string {
	if (isInvalidTailRequest(job, maxLines, maxBytes)) {
		return "";
	}
	let fd: number | undefined;
	try {
		fd = openSync(job.logFile, "r");
		const size = fstatSync(fd).size;
		if (size === 0) {
			return "";
		}
		return truncateTail(decodeTailWindow(fd, size, job, maxBytes), { maxLines, maxBytes }).content;
	} catch (error) {
		return truncateTail(
			stripAnsi(`Output unavailable: ${String(error).slice(0, 512)}. Inspect logFile for this job.`),
			{ maxLines, maxBytes },
		).content;
	} finally {
		if (fd !== undefined) {
			closeSync(fd);
		}
	}
}
