import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { crc32 } from "node:zlib";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { FileEntry, SessionEntry } from "./session-manager.ts";

export type Journal = { path: string; dev: bigint; ino: bigint };
type Span = { offset: number; length: number; crc: number; encoding: "base64-text" | "json" };
type ImageRecord = { journal: Journal; spans: Span[]; hydrated?: WeakRef<SessionEntry> };
type OpenJournal = { fd: number; dev: bigint; ino: bigint; size: bigint };

// Neither the manager nor a metadata-only transcript reader owns the hydrated image strings.
const records = new WeakMap<SessionEntry, ImageRecord>();
// Model context holds messages/blocks, not journal entries. Reuse their payload and message identity across GC.
const hydratedOwners = new WeakMap<ImageContent, SessionEntry>();
const DATA_KEY = Buffer.from('"data"', "latin1");
const PREPARSE_NONCE = randomBytes(16).toString("hex");
const MIN_PREPARSE_LINE_BYTES = 320;
const MIN_PREPARSE_IMAGE_BYTES = 256;
// Signed 32-bit mask for `0x80808080`: detects high-bit bytes (`>= 0x80`) and underflow from `< 0x20`.
const SWAR_NON_PRINTABLE_MASK = -2139062144;

/** Return whether an entry carries disk-backed deferred image spans. */
export function hasDeferredJournalImages(entry: FileEntry): boolean {
	return Boolean(entry && typeof entry === "object" && entry.type !== "session" && records.has(entry));
}

/** Verify two deferred entries reference identical byte spans on the same journal inode. */
export function sameDeferredJournalImages(actual: SessionEntry, expected: SessionEntry): boolean {
	const actualRec = records.get(actual);
	const expectedRec = records.get(expected);
	if (!actualRec || !expectedRec) return false;
	if (
		actualRec.journal.dev !== expectedRec.journal.dev ||
		actualRec.journal.ino !== expectedRec.journal.ino ||
		actualRec.spans.length !== expectedRec.spans.length
	) {
		return false;
	}
	for (let i = 0; i < actualRec.spans.length; i++) {
		const a = actualRec.spans[i]!;
		const b = expectedRec.spans[i]!;
		if (a.offset !== b.offset || a.length !== b.length || a.crc !== b.crc || a.encoding !== b.encoding) {
			return false;
		}
	}
	return true;
}

/** Visit complete physical JSONL records, with offsets in bytes on the descriptor actually read. */
export function visitJournalLines(
	path: string,
	visit: (bytes: Buffer, offset: number, journal: Journal) => void,
	onChunk?: (chunk: Buffer) => void,
): Journal & { size: bigint } {
	const fd = openSync(path, "r");
	try {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		const journal = { path, dev, ino };
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		let pending = Buffer.alloc(0);
		let used = 0;
		let totalRead = 0n;
		const accumulate = (part: Buffer) => {
			if (used + part.length > pending.length) {
				const next = Buffer.allocUnsafe(Math.max(used + part.length, pending.length * 2));
				pending.copy(next, 0, 0, used);
				pending = next;
			}
			part.copy(pending, used);
			used += part.length;
		};
		let offset = 0;
		while (true) {
			const size = readSync(fd, buffer, 0, buffer.length, null);
			if (!size) break;
			totalRead += BigInt(size);
			const chunk = buffer.subarray(0, size);
			onChunk?.(chunk);
			let start = 0;
			for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
				const tail = chunk.subarray(start, end);
				if (used) accumulate(tail);
				const line = used ? pending.subarray(0, used) : tail;
				visit(line, offset, journal);
				offset += line.length + 1;
				used = 0;
				start = end + 1;
			}
			if (start < size) accumulate(chunk.subarray(start));
		}
		if (used) visit(pending.subarray(0, used), offset, journal);
		return { ...journal, size: totalRead };
	} finally {
		closeSync(fd);
	}
}

function imageBlocks(entry: FileEntry): ImageContent[] {
	const content =
		entry.type === "custom_message"
			? entry.content
			: entry.type === "context_edit"
				? entry.replacement?.content
				: entry.type === "message" &&
						(entry.message?.role === "user" ||
							entry.message?.role === "toolResult" ||
							entry.message?.role === "custom")
					? entry.message.content
					: undefined;
	// Journal records are not schema-validated. Leave unknown block shapes alone.
	return Array.isArray(content)
		? content.filter((part): part is ImageContent => part?.type === "image" && typeof part.data === "string")
		: [];
}

function isJsonWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function hasEvenPrecedingBackslashes(bytes: Buffer, index: number): boolean {
	let count = 0;
	for (let pos = index - 1; pos >= 0 && bytes[pos] === 0x5c; pos--) count++;
	return (count & 1) === 0;
}

/**
 * Check that `[start, end)` (already bounded before the next `"` by `indexOf(0x22)`) contains only
 * unescaped JSON-legal ASCII (`0x20..0x7f` without `\`), so `latin1` decoding matches `JSON.parse` verbatim.
 */
function isUnescapedPrintableAscii(bytes: Buffer, start: number, end: number): boolean {
	if (bytes.subarray(start, end).indexOf(0x5c) !== -1) return false;
	let pos = start;
	const align = (4 - ((bytes.byteOffset + start) & 3)) & 3;
	const headEnd = Math.min(end, start + align);
	while (pos < headEnd) {
		const byte = bytes[pos++]!;
		if (byte < 0x20 || byte >= 0x80) return false;
	}
	const words = (end - pos) >> 2;
	if (words > 0) {
		const i32 = new Int32Array(bytes.buffer, bytes.byteOffset + pos, words);
		for (let i = 0; i < words; i++) {
			const word = i32[i]!;
			if (((word | (word - 0x20202020)) & SWAR_NON_PRINTABLE_MASK) !== 0) return false;
		}
		pos += words << 2;
	}
	while (pos < end) {
		const byte = bytes[pos++]!;
		if (byte < 0x20 || byte >= 0x80) return false;
	}
	return true;
}

function findNextQuotedDataField(
	bytes: Buffer,
	from: number,
): { quoteStart: number; valueStart: number; valueEnd: number; quoteEnd: number } | undefined {
	let pos = from;
	while (pos <= bytes.length - DATA_KEY.length) {
		pos = bytes.indexOf(DATA_KEY, pos);
		if (pos < 0) return undefined;
		if (!hasEvenPrecedingBackslashes(bytes, pos)) {
			pos += DATA_KEY.length;
			continue;
		}
		let cursor = pos + DATA_KEY.length;
		while (cursor < bytes.length && isJsonWhitespace(bytes[cursor]!)) cursor++;
		if (cursor >= bytes.length || bytes[cursor] !== 0x3a) {
			pos += DATA_KEY.length;
			continue;
		}
		cursor++;
		while (cursor < bytes.length && isJsonWhitespace(bytes[cursor]!)) cursor++;
		if (cursor >= bytes.length || bytes[cursor] !== 0x22) {
			pos += DATA_KEY.length;
			continue;
		}
		const quoteStart = cursor;
		const valueStart = cursor + 1;
		// Scan past any escaped quotes inside JSON-escaped `"data"` values.
		let search = valueStart;
		while (search < bytes.length) {
			const quoteEnd = bytes.indexOf(0x22, search);
			if (quoteEnd < 0) return undefined;
			if (hasEvenPrecedingBackslashes(bytes, quoteEnd)) {
				return { quoteStart, valueStart, valueEnd: quoteEnd, quoteEnd: quoteEnd + 1 };
			}
			search = quoteEnd + 1;
		}
		return undefined;
	}
	return undefined;
}

function findDataFieldSpan(bytes: Buffer, literal: Buffer, from: number): number {
	let pos = from;
	while (pos <= bytes.length - literal.length) {
		pos = bytes.indexOf(literal, pos);
		if (pos < 0) return -1;
		let j = pos - 1;
		while (j >= 0 && isJsonWhitespace(bytes[j]!)) j--;
		if (j >= 0 && bytes[j] === 0x3a) {
			j--;
			while (j >= 0 && isJsonWhitespace(bytes[j]!)) j--;
			if (j >= 5 && bytes.subarray(j - 5, j + 1).equals(DATA_KEY) && hasEvenPrecedingBackslashes(bytes, j - 5)) {
				return pos;
			}
		}
		pos += 1;
	}
	return -1;
}

/**
 * Parse one journal line while splicing unescaped ASCII `"data"` payloads out before `JSON.parse`,
 * avoiding multi-megabyte V8 string/object allocations for historical base64 images. Falls back to
 * full `JSON.parse` + `deferJournalImages` whenever any `"data"` field is non-image, escaped, or short.
 */
export function parseDeferredJournalLine(
	bytes: Buffer,
	offset: number,
	journal: Journal,
	decodeUtf8: (slice: Buffer) => string,
): FileEntry | undefined {
	if (bytes.length >= MIN_PREPARSE_LINE_BYTES) {
		const firstDataKey = bytes.indexOf(DATA_KEY);
		if (firstDataKey >= 0) {
			const candidates: Array<{
				valueStart: number;
				valueEnd: number;
				token: string;
				tokenBytes: Buffer;
			}> = [];
			let cursor = firstDataKey;
			while (cursor < bytes.length) {
				const field = findNextQuotedDataField(bytes, cursor);
				if (!field) break;
				const length = field.valueEnd - field.valueStart;
				if (
					length >= MIN_PREPARSE_IMAGE_BYTES &&
					isUnescapedPrintableAscii(bytes, field.valueStart, field.valueEnd)
				) {
					const token = `__pi_img_${PREPARSE_NONCE}_${candidates.length}__`;
					candidates.push({
						valueStart: field.valueStart,
						valueEnd: field.valueEnd,
						token,
						tokenBytes: Buffer.from(token, "latin1"),
					});
				}
				cursor = field.quoteEnd;
			}

			if (candidates.length > 0) {
				let strippedLength = bytes.length;
				for (const candidate of candidates) {
					strippedLength -= candidate.valueEnd - candidate.valueStart - candidate.tokenBytes.length;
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

				const strippedText = decodeUtf8(stripped);
				if (!strippedText.trim()) return undefined;
				const parsed = JSON.parse(strippedText) as FileEntry;
				if (parsed && typeof parsed === "object" && parsed.type !== "session") {
					const blocks = imageBlocks(parsed);
					if (
						blocks.length === candidates.length &&
						blocks.every((block, idx) => block.data === candidates[idx]!.token)
					) {
						const spans: Span[] = new Array(candidates.length);
						for (let idx = 0; idx < candidates.length; idx++) {
							const { valueStart, valueEnd } = candidates[idx]!;
							blocks[idx]!.data = "";
							spans[idx] = {
								offset: offset + valueStart,
								length: valueEnd - valueStart,
								encoding: "base64-text",
								crc: crc32(bytes.subarray(valueStart, valueEnd)),
							};
						}
						records.set(parsed, { journal, spans });
						return parsed;
					}
				}
			}
		}
	}

	const text = decodeUtf8(bytes);
	if (!text.trim()) return undefined;
	const parsed = JSON.parse(text) as FileEntry;
	return parsed && typeof parsed === "object" && parsed.type !== "session"
		? deferJournalImages(parsed, bytes, offset, journal)
		: parsed;
}

/** Make a detached metadata view of an image record, leaving the input (including SDK-owned objects) alone. */
export function deferJournalImages(entry: SessionEntry, bytes: Buffer, offset: number, journal: Journal): SessionEntry {
	const blocks = imageBlocks(entry);
	if (!blocks.length) return entry;
	let cursor = 0;
	const fastSpans: Span[] = [];
	let useParsedFallback = false;
	for (const { data } of blocks) {
		if (/^[a-zA-Z0-9+/=]+$/.test(data)) {
			let matched = false;
			let search = cursor;
			while (search < bytes.length) {
				const field = findNextQuotedDataField(bytes, search);
				if (!field) break;
				const length = field.valueEnd - field.valueStart;
				if (
					length === data.length &&
					isUnescapedPrintableAscii(bytes, field.valueStart, field.valueEnd) &&
					bytes.toString("latin1", field.valueStart, field.valueEnd) === data
				) {
					cursor = field.quoteEnd;
					fastSpans.push({
						offset: offset + field.valueStart,
						length,
						encoding: "base64-text",
						crc: crc32(bytes.subarray(field.valueStart, field.valueEnd)),
					});
					matched = true;
					break;
				}
				search = field.quoteEnd;
			}
			if (matched) continue;
		}
		useParsedFallback = true;
		break;
	}

	let spans: Span[] | undefined = fastSpans;
	if (useParsedFallback) {
		// Hand-written JSON can escape base64 characters (e.g. "\\/"), including mixed escaped/plain duplicates.
		// Resolve all blocks from one monotonic JSON.parse source cursor so fast-path and fallback cannot desync.
		const parsedDataSources: Array<{ value: string; source: Buffer }> = [];
		JSON.parse(bytes.toString("utf8"), (key, value, context?: { source?: string }) => {
			if (key === "data" && typeof value === "string" && context?.source) {
				parsedDataSources.push({ value, source: Buffer.from(context.source) });
			}
			return value;
		});
		const resolved: Span[] = [];
		let pos = 0;
		let srcIdx = 0;
		for (const { data } of blocks) {
			let literal: Buffer | undefined;
			for (let i = srcIdx; i < parsedDataSources.length; i++) {
				if (parsedDataSources[i]!.value === data) {
					literal = parsedDataSources[i]!.source;
					srcIdx = i + 1;
					break;
				}
			}
			if (!literal) {
				spans = undefined;
				break;
			}
			const index = findDataFieldSpan(bytes, literal, pos);
			if (index < 0) {
				spans = undefined;
				break;
			}
			pos = index + literal.length;
			resolved.push({
				offset: offset + index,
				length: literal.length,
				encoding: "json",
				crc: crc32(bytes.subarray(index, index + literal.length)),
			});
		}
		if (spans !== undefined) spans = resolved;
	}
	// Span location is best-effort: keep any exotic valid JSON entry in memory rather than failing open().
	if (!spans) return entry;
	// Other parsed strings (including IDs and text) may be V8 slices of the entire image-bearing line.
	const images = new Set<object>(blocks);
	const preview = cloneEntryContent(entry, (part) => (images.has(part) ? { ...part, data: "" } : part));
	if (!preview) return entry;
	try {
		const detached = structuredClone(preview);
		records.set(detached, { journal, spans });
		return detached;
	} catch {
		return entry;
	}
}

function cloneEntryContent(entry: SessionEntry, mapPart: (part: object) => unknown): SessionEntry | undefined {
	// Clearing data changes neither an image block's type nor the enclosing array's type.
	const mapParts = <T extends unknown[]>(parts: T): T =>
		parts.map((part) => (part && typeof part === "object" ? mapPart(part) : part)) as T;
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (
				(message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") ||
				!Array.isArray(message.content)
			)
				return undefined;
			// Only image.data changes; each message retains its role-specific content types.
			return { ...entry, message: { ...message, content: mapParts(message.content) } as typeof message };
		}
		case "custom_message":
			if (!Array.isArray(entry.content)) return undefined;
			return { ...entry, content: mapParts(entry.content) };
		case "context_edit":
			if (!Array.isArray(entry.replacement?.content)) return undefined;
			return { ...entry, replacement: { ...entry.replacement, content: mapParts(entry.replacement.content) } };
		default:
			return undefined;
	}
}

function materializeWithHandle(entry: SessionEntry, record: ImageRecord, handle: OpenJournal): SessionEntry {
	const { journal, spans } = record;
	const changed = () => new Error(`Session journal changed; cannot read historical image: ${journal.path}`);
	if (handle.dev !== journal.dev || handle.ino !== journal.ino) throw changed();
	let copy: SessionEntry;
	try {
		copy = structuredClone(entry);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		const cloned = cloneEntryContent(entry, (part) => ({ ...part }));
		if (!cloned) throw error;
		copy = cloned;
	}
	const blocks = imageBlocks(copy);
	for (const [index, span] of spans.entries()) {
		if (BigInt(span.offset + span.length) > handle.size) throw changed();
		const bytes = Buffer.allocUnsafe(span.length);
		for (let pos = 0; pos < span.length; ) {
			const read = readSync(handle.fd, bytes, pos, span.length - pos, span.offset + pos);
			if (!read) throw changed();
			pos += read;
		}
		// dev/ino and size alone cannot distinguish same-length in-place rewrites.
		if (crc32(bytes) !== span.crc) throw changed();
		blocks[index]!.data =
			span.encoding === "base64-text" ? bytes.toString("latin1") : JSON.parse(bytes.toString("utf8"));
		hydratedOwners.set(blocks[index]!, copy);
	}
	record.hydrated = new WeakRef(copy);
	return copy;
}

/** Return ordinary, complete JSON. A consumer holding a hydrated entry sees stable object identity. */
export function materializeJournalEntry(entry: SessionEntry): SessionEntry {
	const record = records.get(entry);
	if (!record) return entry;
	const cached = record.hydrated?.deref();
	if (cached) return cached;
	const fd = openSync(record.journal.path, "r");
	try {
		const { dev, ino, size } = fstatSync(fd, { bigint: true });
		return materializeWithHandle(entry, record, { fd, dev, ino, size });
	} finally {
		closeSync(fd);
	}
}

/** Materialize a batch of entries while reusing at most one open descriptor per backing journal file. */
export function materializeJournalEntries(entries: readonly SessionEntry[]): SessionEntry[] {
	if (!entries.some((entry) => records.has(entry))) return entries.slice();
	const handles = new Map<string, OpenJournal>();
	try {
		return entries.map((entry) => {
			const record = records.get(entry);
			if (!record) return entry;
			const cached = record.hydrated?.deref();
			if (cached) return cached;
			let handle = handles.get(record.journal.path);
			if (!handle) {
				const fd = openSync(record.journal.path, "r");
				try {
					const { dev, ino, size } = fstatSync(fd, { bigint: true });
					handle = { fd, dev, ino, size };
					handles.set(record.journal.path, handle);
				} catch (error) {
					closeSync(fd);
					throw error;
				}
			}
			return materializeWithHandle(entry, record, handle);
		});
	} finally {
		for (const handle of handles.values()) closeSync(handle.fd);
	}
}
