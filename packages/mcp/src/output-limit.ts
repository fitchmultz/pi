/**
 * The size limit of the model-facing text of MCP results. Longer text keeps its start and end with the
 * middle cut out, like Codex does, and the caller may save the full text where the model can read it.
 */

import type { LlmContent } from "./protocol/content.ts";

/** Model-facing text of an MCP result beyond this is cut in the middle. */
export const MCP_OUTPUT_MAX_BYTES = 20 * 1024;

/**
 * Saves data the model cannot get in full, such as the full text of a truncated result, and returns
 * where it was saved (a path the model can read). `extension` includes the dot, for example `.txt`.
 */
export type McpOutputSaver = (data: string | Uint8Array, extension: string) => Promise<string>;

/** Model-facing content within the limit, and where the full text went when it was saved. */
export interface LimitedMcpContent {
	content: LlmContent[];
	fullOutputPath?: string;
}

/**
 * Keep model-facing text within {@link MCP_OUTPUT_MAX_BYTES}. Longer text becomes one text block in
 * Codex's truncation format, followed by the path of the file with the full text when `saveOutput`
 * is given; media follow it. Content within the limit is returned as it is.
 */
export async function limitMcpContent(content: LlmContent[], saveOutput?: McpOutputSaver): Promise<LimitedMcpContent> {
	const combined = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const truncation = truncateMiddle(combined, MCP_OUTPUT_MAX_BYTES);
	if (!truncation) return { content };
	let fullOutputPath: string | undefined;
	let where = "";
	if (saveOutput) {
		try {
			fullOutputPath = await saveOutput(combined, ".txt");
			where = `\n\n[Full output: ${fullOutputPath} (read it with offset/limit)]`;
		} catch (error) {
			where = `\n\n[Could not save the full output: ${error instanceof Error ? error.message : String(error)}]`;
		}
	}
	const tokens = Math.ceil(truncation.totalBytes / 4);
	const text = `Warning: truncated output (original token count: ${tokens})\nTotal output lines: ${truncation.totalLines}\n\n${truncation.content}${where}`;
	return {
		content: [{ type: "text", text }, ...content.filter((block) => block.type !== "text")],
		...(fullOutputPath ? { fullOutputPath } : {}),
	};
}

/** Text cut in the middle, with the size of the whole text. */
interface MiddleTruncation {
	/** The start and the end of the text with a `…N chars truncated…` marker between them. */
	content: string;
	totalBytes: number;
	totalLines: number;
}

/** Count UTF-8 continuation bytes (`10xxxxxx`) in `buf[start..end)` four bytes at a time. */
function countContinuationBytes(buf: Buffer, start: number, end: number): number {
	let continuations = 0;
	let offset = buf.byteOffset + start;
	const limit = buf.byteOffset + end;
	while (offset < limit && (offset & 3) !== 0) {
		if ((buf[offset - buf.byteOffset] & 0xc0) === 0x80) continuations++;
		offset++;
	}
	const wordCount = (limit - offset) >>> 2;
	if (wordCount > 0) {
		const words = new Uint32Array(buf.buffer, offset, wordCount);
		let wordIndex = 0;
		while (wordIndex < wordCount) {
			// 4 lanes * 63 max per lane = 252 <= 255, keeping the final 4-lane byte sum overflow-free.
			const blockEnd = Math.min(wordCount, wordIndex + 63);
			let lanes = 0;
			for (; wordIndex < blockEnd; wordIndex++) {
				const w = words[wordIndex];
				lanes += ((w & ~(w << 1)) >>> 7) & 0x01010101;
			}
			continuations += Math.imul(lanes, 0x01010101) >>> 24;
		}
		offset += wordCount << 2;
	}
	for (let i = offset - buf.byteOffset; i < end; i++) {
		if ((buf[i] & 0xc0) === 0x80) continuations++;
	}
	return continuations;
}

/**
 * Keep the start and the end of `text`, half of `maxBytes` each, and replace the middle with a
 * `…N chars truncated…` marker. Cuts only at character boundaries. Undefined when `text` fits.
 */
function truncateMiddle(text: string, maxBytes: number): MiddleTruncation | undefined {
	// Each UTF-16 code unit contributes at most three UTF-8 bytes.
	if (text.length * 3 <= maxBytes) return undefined;
	const totalBytes = Buffer.byteLength(text, "utf-8");
	if (totalBytes <= maxBytes) return undefined;
	const half = Math.floor(maxBytes / 2);
	const tailBytes = maxBytes - half;
	// UTF-8 byte length equals UTF-16 length if and only if every code unit is 7-bit ASCII.
	if (totalBytes === text.length) {
		let lines = text.charCodeAt(totalBytes - 1) === 0x0a ? 0 : 1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines++;
		return {
			content: `${text.slice(0, half)}…${totalBytes - maxBytes} chars truncated…${text.slice(totalBytes - tailBytes)}`,
			totalBytes,
			totalLines: lines,
		};
	}
	const buf = Buffer.from(text, "utf-8");
	// Continuation bytes (10xxxxxx) are not character starts.
	const isBoundary = (index: number) => index >= buf.length || (buf[index] & 0xc0) !== 0x80;
	let headEnd = half;
	while (headEnd > 0 && !isBoundary(headEnd)) headEnd--;
	let tailStart = buf.length - tailBytes;
	while (tailStart < buf.length && !isBoundary(tailStart)) tailStart++;
	const head = buf.subarray(0, headEnd).toString("utf-8");
	const tail = buf.subarray(tailStart).toString("utf-8");
	// Each encoded code point (including a replacement for a lone surrogate) has one lead byte.
	const removedChars = tailStart - headEnd - countContinuationBytes(buf, headEnd, tailStart);
	// A final newline ends the last line instead of starting another.
	let lines = buf[buf.length - 1] === 0x0a ? 0 : 1;
	for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, i + 1)) lines++;
	return { content: `${head}…${removedChars} chars truncated…${tail}`, totalBytes: buf.length, totalLines: lines };
}
