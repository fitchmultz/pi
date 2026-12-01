import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { FileEntry, SessionEntry } from "./session-manager.ts";

type Journal = { path: string; dev: bigint; ino: bigint };
type Span = { offset: number; length: number; digest: string; encoding: "base64-text" | "json" };
type ImageRecord = { journal: Journal; spans: Span[]; hydrated?: WeakRef<SessionEntry> };

// Neither the manager nor a metadata-only transcript reader owns the hydrated image strings.
const records = new WeakMap<SessionEntry, ImageRecord>();
// Model context holds messages/blocks, not journal entries. Reuse their payload and message identity across GC.
const hydratedOwners = new WeakMap<ImageContent, SessionEntry>();
const DATA_KEY = Buffer.from('"data"', "latin1");

/** Visit complete physical JSONL records, with offsets in bytes on the descriptor actually read. */
export function visitJournalLines(
	path: string,
	visit: (bytes: Buffer, offset: number, journal: Journal) => void,
): void {
	const fd = openSync(path, "r");
	try {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		const journal = { path, dev, ino };
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		let pending = Buffer.alloc(0);
		let used = 0;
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
			const chunk = buffer.subarray(0, size);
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

function findDataFieldSpan(bytes: Buffer, literal: Buffer, from: number): number {
	let pos = from;
	while (pos <= bytes.length - literal.length) {
		pos = bytes.indexOf(literal, pos);
		if (pos < 0) return -1;
		let j = pos - 1;
		while (j >= 0 && (bytes[j] === 0x20 || bytes[j] === 0x09 || bytes[j] === 0x0a || bytes[j] === 0x0d)) j--;
		if (j >= 0 && bytes[j] === 0x3a) {
			j--;
			while (j >= 0 && (bytes[j] === 0x20 || bytes[j] === 0x09 || bytes[j] === 0x0a || bytes[j] === 0x0d)) j--;
			if (j >= 5 && bytes.subarray(j - 5, j + 1).equals(DATA_KEY)) return pos;
		}
		pos += 1;
	}
	return -1;
}

/** Make a detached metadata view of an image record, leaving the input (including SDK-owned objects) alone. */
export function deferJournalImages(entry: SessionEntry, bytes: Buffer, offset: number, journal: Journal): SessionEntry {
	const blocks = imageBlocks(entry);
	if (!blocks.length) return entry;
	let cursor = 0;
	let parsedDataSources: Array<{ value: string; source: Buffer }> | undefined;
	let parsedSourceCursor = 0;
	const spans = blocks.map(({ data }): Span => {
		let encoding: Span["encoding"] = "base64-text";
		let length = data.length;
		let index = -1;
		if (/^[a-zA-Z0-9+/=]+$/.test(data)) {
			const quoted = Buffer.from(`"${data}"`, "latin1");
			const quotedIndex = findDataFieldSpan(bytes, quoted, cursor);
			if (quotedIndex >= 0) {
				index = quotedIndex + 1;
				cursor = quotedIndex + quoted.length;
			}
		}
		if (index < 0) {
			// Hand-written JSON can escape base64 characters (e.g. "\\/"). Get the original string token from JSON.parse.
			encoding = "json";
			if (!parsedDataSources) {
				parsedDataSources = [];
				JSON.parse(bytes.toString("utf8"), (key, value, context?: { source?: string }) => {
					if (key === "data" && typeof value === "string" && context?.source) {
						parsedDataSources!.push({ value, source: Buffer.from(context.source) });
					}
					return value;
				});
			}
			let literal: Buffer | undefined;
			for (let i = parsedSourceCursor; i < parsedDataSources.length; i++) {
				if (parsedDataSources[i]!.value === data) {
					literal = parsedDataSources[i]!.source;
					parsedSourceCursor = i + 1;
					break;
				}
			}
			literal ??= Buffer.from(JSON.stringify(data));
			index = findDataFieldSpan(bytes, literal, cursor);
			length = literal.length;
			if (index < 0) throw new Error(`Cannot locate image in journal: ${journal.path}`);
			cursor = index + length;
		}
		return {
			offset: offset + index,
			length,
			encoding,
			digest: createHash("sha256")
				.update(bytes.subarray(index, index + length))
				.digest("hex"),
		};
	});
	// Other parsed strings (including IDs and text) may be V8 slices of the entire image-bearing line.
	const images = new Set<object>(blocks);
	// Clearing data changes neither an image block's type nor the enclosing array's type.
	const omitData = <T extends object[]>(parts: T): T =>
		parts.map((part) => (images.has(part) ? { ...part, data: "" } : part)) as T;
	let preview: SessionEntry;
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (
				(message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") ||
				!Array.isArray(message.content)
			)
				return entry;
			// Only image.data changes; each message retains its role-specific content types.
			preview = { ...entry, message: { ...message, content: omitData(message.content) } as typeof message };
			break;
		}
		case "custom_message":
			if (!Array.isArray(entry.content)) return entry;
			preview = { ...entry, content: omitData(entry.content) };
			break;
		case "context_edit":
			if (!Array.isArray(entry.replacement?.content)) return entry;
			preview = { ...entry, replacement: { ...entry.replacement, content: omitData(entry.replacement.content) } };
			break;
		default:
			return entry;
	}
	const detached = structuredClone(preview);
	records.set(detached, { journal, spans });
	return detached;
}

/** Return ordinary, complete JSON. A consumer holding a hydrated entry sees stable object identity. */
export function materializeJournalEntry(entry: SessionEntry): SessionEntry {
	const record = records.get(entry);
	if (!record) return entry;
	const cached = record.hydrated?.deref();
	if (cached) return cached;
	const { journal, spans } = record;
	const fd = openSync(journal.path, "r");
	try {
		const { dev, ino, size } = fstatSync(fd, { bigint: true });
		const changed = () => new Error(`Session journal changed; cannot read historical image: ${journal.path}`);
		if (dev !== journal.dev || ino !== journal.ino) throw changed();
		const copy = structuredClone(entry);
		const blocks = imageBlocks(copy);
		for (const [index, span] of spans.entries()) {
			if (BigInt(span.offset + span.length) > size) throw changed();
			const bytes = Buffer.allocUnsafe(span.length);
			for (let pos = 0; pos < span.length; ) {
				const read = readSync(fd, bytes, pos, span.length - pos, span.offset + pos);
				if (!read) throw changed();
				pos += read;
			}
			// dev/ino and size alone cannot distinguish same-length in-place rewrites.
			if (createHash("sha256").update(bytes).digest("hex") !== span.digest) throw changed();
			blocks[index].data =
				span.encoding === "base64-text" ? bytes.toString("latin1") : JSON.parse(bytes.toString("utf8"));
			hydratedOwners.set(blocks[index], copy);
		}
		record.hydrated = new WeakRef(copy);
		return copy;
	} finally {
		closeSync(fd);
	}
}
