import { utf8ByteLength } from "@earendil-works/chord/output";
import { rangeDecoder, startsWithBom } from "./decode.ts";
import type { LineScan } from "./index.ts";

const NEWLINE = 0x0a;

/**
 * Computes a `LineScan` from a file's bytes fed in order, so an environment can scan any size in bounded memory. Decoded
 * sizes use the same streaming WHATWG decoder as decoding the whole file at once.
 */
export class LineScanner {
	readonly #startLine: number;
	readonly #endLine: number;
	#position = 0;
	#newlines = 0;
	#start: number | undefined;
	#end: number | undefined;
	#firstLineEnd: number | undefined;
	#lastLineStart = 0;
	#selectedBytes = 0;
	#firstLineBytes = 0;
	#inFirstLine = false;
	#selection: InstanceType<typeof TextDecoder> | undefined;
	readonly #head = new Uint8Array(3);

	/** `startLine` and `endLine` must be non-negative integers with `endLine > startLine`; `endLine` absent: to the end. */
	constructor(startLine: number, endLine = Number.POSITIVE_INFINITY) {
		if (!Number.isSafeInteger(startLine) || startLine < 0 || !(endLine > startLine)) {
			throw new RangeError("Invalid line range");
		}
		if (endLine !== Number.POSITIVE_INFINITY && !Number.isSafeInteger(endLine))
			throw new RangeError("Invalid line range");
		this.#startLine = startLine;
		this.#endLine = endLine;
		if (startLine === 0) this.#begin(0);
	}

	push(chunk: Uint8Array): void {
		const base = this.#position;
		if (base < 3 && this.#startLine === 0) this.#head.set(chunk.subarray(0, 3 - base), base);
		let line = this.#newlines;
		for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, index + 1)) {
			line++;
			if (line < this.#startLine || line > this.#endLine) continue;
			const position = base + index;
			if (line === this.#startLine) this.#begin(position + 1);
			if (line === this.#startLine + 1) this.#firstLineEnd = position;
			if (line === this.#endLine) this.#end = position;
			else this.#lastLineStart = position + 1;
		}
		this.#newlines = line;
		this.#position += chunk.length;
		const selection = this.#selection;
		if (selection === undefined) return;

		// Each range is contiguous: include internal newlines, exclude the terminating one. Flush at each
		// boundary even when an incomplete sequence precedes the newline.
		let from = Math.max(0, this.#start! - base);
		if (this.#inFirstLine) {
			if (this.#firstLineEnd === undefined) {
				const bytes = chunk.subarray(from, (this.#end ?? this.#position) - base);
				const decoded = utf8ByteLength(selection.decode(bytes, { stream: this.#end === undefined }));
				this.#firstLineBytes += decoded;
				this.#selectedBytes += decoded;
				if (this.#end !== undefined) {
					this.#inFirstLine = false;
					this.#selection = undefined;
				}
				return;
			}
			const firstEnd = this.#firstLineEnd - base;
			const firstDecoded = utf8ByteLength(selection.decode(chunk.subarray(from, firstEnd), { stream: false }));
			this.#firstLineBytes += firstDecoded;
			this.#selectedBytes += firstDecoded;
			this.#inFirstLine = false;
			if (this.#end === this.#firstLineEnd) {
				this.#selection = undefined;
				return;
			}
			// Account for the `\n` separating the first line from the rest of the selection.
			this.#selectedBytes += 1;
			from = firstEnd + 1;
		}
		const to = (this.#end ?? this.#position) - base;
		if (from < to || this.#end !== undefined) {
			this.#selectedBytes += utf8ByteLength(
				selection.decode(chunk.subarray(from, to), { stream: this.#end === undefined }),
			);
		}
		if (this.#end !== undefined) this.#selection = undefined;
	}

	finish(): LineScan {
		const size = this.#position;
		if (this.#start === undefined) {
			return {
				newlines: this.#newlines,
				start: size,
				end: size,
				firstLineEnd: size,
				lastLineStart: size,
				selectedBytes: 0,
				firstLineBytes: 0,
			};
		}
		if (this.#selection !== undefined) {
			const tail = utf8ByteLength(this.#selection.decode());
			this.#selectedBytes += tail;
			if (this.#inFirstLine) {
				this.#firstLineBytes += tail;
				this.#firstLineEnd = size;
				this.#inFirstLine = false;
			}
			this.#selection = undefined;
			this.#end = size;
		}
		// The decoder retains U+FEFF. Whole-file decoding drops only the mark at file offset zero.
		const bomBytes = this.#start === 0 && startsWithBom(this.#head) ? 3 : 0;
		return {
			newlines: this.#newlines,
			start: this.#start,
			end: this.#end ?? size,
			firstLineEnd: this.#firstLineEnd ?? size,
			lastLineStart: this.#lastLineStart,
			selectedBytes: this.#selectedBytes - bomBytes,
			firstLineBytes: this.#firstLineBytes - bomBytes,
		};
	}

	#begin(start: number): void {
		this.#start = start;
		this.#selection = rangeDecoder();
		this.#inFirstLine = true;
	}
}
