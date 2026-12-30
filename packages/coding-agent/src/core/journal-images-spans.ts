import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";

export type Span = { offset: number; length: number; crc: number; encoding: "base64-text" | "json" };
const DATA_KEY = Buffer.from('"data"', "latin1");
const PREPARSE_NONCE = randomBytes(16).toString("hex");
const MIN_PREPARSE_LINE_BYTES = 320;
const MIN_PREPARSE_MEDIA_BYTES = 256;
// Signed 32-bit mask for `0x80808080`: detects high-bit bytes (`>= 0x80`) and underflow from `< 0x20`.
const SWAR_NON_PRINTABLE_MASK = -2139062144;

function isJsonWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function hasEvenPrecedingBackslashes(bytes: Buffer, index: number): boolean {
	let count = 0;
	for (let pos = index - 1; pos >= 0 && bytes[pos] === 0x5c; pos--) {
		count++;
	}
	return (count & 1) === 0;
}

function printableBytes(bytes: Buffer, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		if (bytes[i] < 0x20 || bytes[i] >= 0x80) {
			return false;
		}
	}
	return true;
}

/**
 * Check that `[start, end)` (already bounded before the next `"` by `indexOf(0x22)`) contains only
 * unescaped JSON-legal ASCII (`0x20..0x7f` without `\`), so `latin1` decoding matches `JSON.parse` verbatim.
 */
function isUnescapedPrintableAscii(bytes: Buffer, start: number, end: number): boolean {
	if (bytes.subarray(start, end).indexOf(0x5c) !== -1) {
		return false;
	}
	const align = (4 - ((bytes.byteOffset + start) & 3)) & 3;
	let pos = Math.min(end, start + align);
	if (!printableBytes(bytes, start, pos)) {
		return false;
	}
	// Round down to complete 16-byte groups; the byte loop handles the tail.
	const words = ((end - pos) >>> 2) & ~3;
	if (words > 0) {
		const i32 = new Int32Array(bytes.buffer, bytes.byteOffset + pos, words);
		// A high bit in any word or subtraction rejects the whole 16-byte group.
		// Test the four independent lanes together to avoid branching on every word.
		for (let i = 0; i < words; i += 4) {
			const a = i32[i];
			const b = i32[i + 1];
			const c = i32[i + 2];
			const d = i32[i + 3];
			const high = a | b | c | d;
			const low = (a - 0x20202020) | (b - 0x20202020) | (c - 0x20202020) | (d - 0x20202020);
			if (((high | low) & SWAR_NON_PRINTABLE_MASK) !== 0) {
				return false;
			}
		}
		pos += words * 4;
	}
	return printableBytes(bytes, pos, end);
}

function skipWhitespace(bytes: Buffer, start: number, step: 1 | -1): number {
	let pos = start;
	while (pos >= 0 && pos < bytes.length && isJsonWhitespace(bytes[pos])) {
		pos += step;
	}
	return pos;
}

interface DataField {
	valueStart: number;
	valueEnd: number;
}

function findNextQuotedDataField(bytes: Buffer, from: number): DataField | undefined {
	for (let pos = bytes.indexOf(DATA_KEY, from); pos >= 0; pos = bytes.indexOf(DATA_KEY, pos + DATA_KEY.length)) {
		if (!hasEvenPrecedingBackslashes(bytes, pos)) {
			continue;
		}
		const colon = skipWhitespace(bytes, pos + DATA_KEY.length, 1);
		if (bytes[colon] !== 0x3a) {
			continue;
		}
		const quote = skipWhitespace(bytes, colon + 1, 1);
		if (bytes[quote] !== 0x22) {
			continue;
		}
		const valueStart = quote + 1;
		// Scan past escaped quotes inside JSON-escaped "data" values.
		for (let end = bytes.indexOf(0x22, valueStart); end >= 0; end = bytes.indexOf(0x22, end + 1)) {
			if (hasEvenPrecedingBackslashes(bytes, end)) {
				return { valueStart, valueEnd: end };
			}
		}
		return undefined;
	}
	return undefined;
}

function findDataFieldSpan(bytes: Buffer, literal: Buffer, from: number): number {
	for (let pos = bytes.indexOf(literal, from); pos >= 0; pos = bytes.indexOf(literal, pos + 1)) {
		const colon = skipWhitespace(bytes, pos - 1, -1);
		if (bytes[colon] !== 0x3a) {
			continue;
		}
		const end = skipWhitespace(bytes, colon - 1, -1) + 1;
		const start = end - DATA_KEY.length;
		if (start >= 0 && bytes.subarray(start, end).equals(DATA_KEY) && hasEvenPrecedingBackslashes(bytes, start)) {
			return pos;
		}
	}
	return -1;
}

interface Candidate extends DataField {
	token: string;
	tokenBytes: Buffer;
}

/** Replace long unescaped ASCII strings with unique tokens before decoding the JSON. */
export function stripInlineData(bytes: Buffer): { stripped: Buffer; candidates: Candidate[] } | undefined {
	if (bytes.length < MIN_PREPARSE_LINE_BYTES) {
		return undefined;
	}
	const first = bytes.indexOf(DATA_KEY);
	if (first < 0) {
		return undefined;
	}
	const candidates: Candidate[] = [];
	let cursor = first;
	let strippedLength = bytes.length;
	while (cursor < bytes.length) {
		const field = findNextQuotedDataField(bytes, cursor);
		if (!field) {
			break;
		}
		const { valueStart, valueEnd } = field;
		cursor = valueEnd + 1;
		const length = valueEnd - valueStart;
		if (length < MIN_PREPARSE_MEDIA_BYTES || !isUnescapedPrintableAscii(bytes, valueStart, valueEnd)) {
			continue;
		}
		const token = `__pi_img_${PREPARSE_NONCE}_${candidates.length}__`;
		const tokenBytes = Buffer.from(token, "latin1");
		candidates.push({ valueStart, valueEnd, token, tokenBytes });
		strippedLength -= length - tokenBytes.length;
	}
	if (candidates.length === 0) {
		return undefined;
	}
	const stripped = Buffer.allocUnsafe(strippedLength);
	let srcPos = 0;
	let dstPos = 0;
	for (const candidate of candidates) {
		const prefixLen = candidate.valueStart - srcPos;
		bytes.copy(stripped, dstPos, srcPos, candidate.valueStart);
		dstPos += prefixLen;
		candidate.tokenBytes.copy(stripped, dstPos);
		dstPos += candidate.tokenBytes.length;
		srcPos = candidate.valueEnd;
	}
	bytes.copy(stripped, dstPos, srcPos, bytes.length);
	return { stripped, candidates };
}

function matchingField(bytes: Buffer, data: string, from: number): DataField | undefined {
	let cursor = from;
	while (cursor < bytes.length) {
		const field = findNextQuotedDataField(bytes, cursor);
		if (!field) {
			break;
		}
		const { valueStart, valueEnd } = field;
		if (
			valueEnd - valueStart === data.length &&
			isUnescapedPrintableAscii(bytes, valueStart, valueEnd) &&
			bytes.toString("latin1", valueStart, valueEnd) === data
		) {
			return field;
		}
		cursor = valueEnd + 1;
	}
	return undefined;
}

function parsedDataSources(bytes: Buffer): { value: string; source: Buffer }[] {
	const sources: { value: string; source: Buffer }[] = [];
	JSON.parse(bytes.toString("utf8"), (key, value: unknown, context?: { source?: string }) => {
		if (key === "data" && typeof value === "string" && context?.source !== undefined && context.source !== "") {
			sources.push({ value, source: Buffer.from(context.source) });
		}
		return value;
	});
	return sources;
}

// Hand-written JSON can escape base64 characters, including mixed escaped/plain duplicates.
// Resolve all blocks from one monotonic JSON.parse source cursor so the two paths cannot desync.
function parsedSpans(inline: string[], bytes: Buffer, offset: number): Span[] | undefined {
	const sources = parsedDataSources(bytes);
	const resolved: Span[] = [];
	let pos = 0;
	let srcIdx = 0;
	for (const data of inline) {
		while (srcIdx < sources.length && sources[srcIdx].value !== data) {
			srcIdx++;
		}
		if (srcIdx === sources.length) {
			return undefined;
		}
		const literal = sources[srcIdx++].source;
		const index = findDataFieldSpan(bytes, literal, pos);
		if (index < 0) {
			return undefined;
		}
		pos = index + literal.length;
		resolved.push({
			offset: offset + index,
			length: literal.length,
			encoding: "json",
			crc: crc32(bytes.subarray(index, pos)),
		});
	}
	return resolved;
}

function isUnescapedPrintableAsciiString(data: string): boolean {
	if (data.length === 0) {
		return false;
	}
	for (let i = 0; i < data.length; i++) {
		const code = data.charCodeAt(i);
		if (code < 0x20 || code >= 0x80 || code === 0x22 || code === 0x5c) {
			return false;
		}
	}
	return true;
}

/** Span location is best-effort: keep exotic valid inline data in memory rather than failing open(). */
export function findInlineSpans(inline: string[], bytes: Buffer, offset: number): Span[] | undefined {
	let cursor = 0;
	const spans: Span[] = [];
	for (const data of inline) {
		const field = isUnescapedPrintableAsciiString(data) ? matchingField(bytes, data, cursor) : undefined;
		if (!field) {
			return parsedSpans(inline, bytes, offset);
		}
		const { valueStart, valueEnd } = field;
		cursor = valueEnd + 1;
		spans.push({
			offset: offset + valueStart,
			length: valueEnd - valueStart,
			encoding: "base64-text",
			crc: crc32(bytes.subarray(valueStart, valueEnd)),
		});
	}
	return spans;
}
