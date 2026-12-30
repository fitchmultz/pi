import { closeSync, fstatSync, openSync, read as readFd, readSync } from "node:fs";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import type { MediaContent } from "@earendil-works/pi-ai";
import { readImageDimensions } from "@earendil-works/pi-tui/primitives";
import { pathsEqual } from "../utils/paths.ts";
import { journalImagePreviews } from "./journal-image-preview.ts";
import {
	type BlobSource,
	type BlobStore,
	blobSource,
	copyBlob,
	inspectBlob,
	type JournalMedia,
	type MissingBlobPolicy,
	readBlob,
	storeMediaBlob,
} from "./journal-images-blobs.ts";
import { findInlineSpans, type Span, stripInlineData } from "./journal-images-spans.ts";
import { parseJournalRecord } from "./journal-record.ts";
import type { FileEntry, SessionEntry, SessionMessageEntry } from "./session-manager.ts";

export {
	EXTERNAL_BLOB_THRESHOLD_BYTES,
	type ReadJournalImageBlobOptions,
	readJournalImageBlob,
	resolveBlobDir,
	resolveJournalBlobStore,
} from "./journal-images-blobs.ts";

export type Journal = { path: string; dev: bigint; ino: bigint; blobStore: BlobStore };
type MediaSource = ({ kind: "span"; journal: Journal } & Span) | BlobSource;
type MediaRecord = { sources: (MediaSource | undefined)[]; hydrated?: WeakRef<SessionEntry>; exposed?: true };
type OpenJournal = { fd: number; dev: bigint; ino: bigint; size: bigint };
const MEDIA_LABELS: Record<MediaContent["type"], string> = {
	image: "Image",
	audio: "Audio",
	video: "Video",
	document: "Document",
};

// Neither the manager nor a metadata-only transcript reader owns the hydrated media strings.
const records = new WeakMap<FileEntry, MediaRecord>();
// Model context holds messages/blocks, not journal entries. Reuse their payload and message identity across GC.
const hydratedOwners = new WeakMap<object, SessionEntry>();

/** Return whether an entry carries disk-backed deferred media. */
export function hasDeferredJournalImages(entry: FileEntry): boolean {
	return records.has(entry);
}

/** A renderer can change a hydrated payload without touching the deferred wire projection. */
export function markHydratedJournalMediaExposed(entry: SessionEntry): void {
	const record = records.get(entry);
	if (record?.hydrated?.deref()) {
		record.exposed = true;
	}
}

export function exposedJournalMediaEntry(entry: SessionEntry): SessionEntry | undefined {
	const record = records.get(entry);
	return record?.exposed === true ? record.hydrated?.deref() : undefined;
}

/** Missing blobs may appear after a sync; their placeholder messages must not enter a projection cache. */
export function hasUnresolvedJournalMedia(entry: SessionEntry): boolean {
	const record = records.get(entry);
	return record !== undefined && !record.hydrated?.deref();
}

/** Retain media sources when structural branch normalization changes only entry metadata. */
export function retainDeferredJournalImages(entry: SessionEntry, copy: SessionEntry): void {
	const record = records.get(entry);
	if (record) {
		records.set(copy, { sources: record.sources });
	}
}

/** Verify two deferred entries reference the same blobs or byte spans. */
export function sameDeferredJournalImages(actual: SessionEntry, expected: SessionEntry): boolean {
	const actualRec = records.get(actual);
	const expectedRec = records.get(expected);
	if (!actualRec || !expectedRec || actualRec.sources.length !== expectedRec.sources.length) {
		return false;
	}
	return actualRec.sources.every((a, index) => {
		const b = expectedRec.sources[index];
		if (!a || !b) {
			return a === b;
		}
		if (a.kind === "blob") {
			return b.kind === "blob" && a.blobRef === b.blobRef && pathsEqual(a.store.dir, b.store.dir);
		}
		return b.kind === "span" && sameSpan(a, b);
	});
}

type SpanSource = Extract<MediaSource, { kind: "span" }>;
function sameSpan(a: SpanSource, b: SpanSource): boolean {
	return (
		a.journal.dev === b.journal.dev &&
		a.journal.ino === b.journal.ino &&
		a.offset === b.offset &&
		a.length === b.length &&
		a.crc === b.crc &&
		a.encoding === b.encoding
	);
}

const ASYNC_YIELD_INTERVAL_BYTES = 8 * 1024 * 1024;

export class JournalModifiedDuringReadError extends Error {
	constructor(message = "Session journal modified while reading") {
		super(message);
	}
}

export type JournalFileDescriptor = Journal & {
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
};

export interface VisitJournalLinesAsyncOptions {
	onChunk?: (chunk: Buffer) => void;
	/** Bytes scanned, including the verification pass if the first scan yielded. */
	onProgress?: (bytesRead: number) => void;
	yieldIntervalBytes?: number;
	maxBytes?: number;
	verifyCrc?: () => number;
}

const readAsync = promisify(readFd);

async function verifyFdCrc(
	fd: number,
	buffer: Buffer,
	expectedBytes: number,
	expectedCrc: number,
	reportProgress: (bytes: number) => void,
): Promise<void> {
	let crc = 0;
	for (let position = 0; position < expectedBytes; ) {
		const { bytesRead: size } = await readAsync(
			fd,
			buffer,
			0,
			Math.min(buffer.length, expectedBytes - position),
			position,
		);
		if (size === 0) {
			throw new JournalModifiedDuringReadError();
		}
		position += size;
		crc = crc32(buffer.subarray(0, size), crc);
		reportProgress(expectedBytes + position);
	}
	if (crc !== expectedCrc) {
		throw new JournalModifiedDuringReadError();
	}
}

function createJournalLineFramer(
	journal: Journal,
	visit: (bytes: Buffer, offset: number, journal: Journal) => void,
): { push: (chunk: Buffer) => void; flush: () => void } {
	let pending = Buffer.alloc(0);
	let used = 0;
	let offset = 0;
	const accumulate = (part: Buffer) => {
		if (used + part.length > pending.length) {
			const next = Buffer.allocUnsafe(Math.max(used + part.length, pending.length * 2));
			pending.copy(next, 0, 0, used);
			pending = next;
		}
		part.copy(pending, used);
		used += part.length;
	};
	return {
		push(chunk: Buffer): void {
			let start = 0;
			for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
				const tail = chunk.subarray(start, end);
				if (used > 0) {
					accumulate(tail);
				}
				const line = used > 0 ? pending.subarray(0, used) : tail;
				visit(line, offset, journal);
				offset += line.length + 1;
				used = 0;
				start = end + 1;
			}
			if (start < chunk.length) {
				accumulate(chunk.subarray(start));
			}
		},
		flush(): void {
			if (used > 0) {
				visit(pending.subarray(0, used), offset, journal);
			}
		},
	};
}

/** Visit complete physical JSONL records, with offsets in bytes on the descriptor actually read. */
export function visitJournalLines(
	path: string,
	blobStore: BlobStore,
	visit: (bytes: Buffer, offset: number, journal: Journal) => void,
	onChunk?: (chunk: Buffer) => void,
): JournalFileDescriptor {
	const fd = openSync(path, "r");
	try {
		const startStat = fstatSync(fd, { bigint: true });
		const { dev, ino, mtimeNs, ctimeNs } = startStat;
		const journal = { path, blobStore, dev, ino };
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		const framer = createJournalLineFramer(journal, visit);
		let totalRead = 0n;
		while (true) {
			const size = readSync(fd, buffer, 0, buffer.length, null);
			if (size === 0) {
				break;
			}
			totalRead += BigInt(size);
			const chunk = buffer.subarray(0, size);
			onChunk?.(chunk);
			framer.push(chunk);
		}
		framer.flush();
		verifyJournalUnchanged(fd, startStat, totalRead);
		return { ...journal, size: totalRead, mtimeNs, ctimeNs };
	} finally {
		closeSync(fd);
	}
}

function verifyJournalUnchanged(
	fd: number,
	startStat: { size: bigint; mtimeNs: bigint; ctimeNs: bigint },
	totalRead: bigint,
): void {
	const endStat = fstatSync(fd, { bigint: true });
	if (
		endStat.size !== startStat.size ||
		endStat.size !== totalRead ||
		endStat.mtimeNs !== startStat.mtimeNs ||
		endStat.ctimeNs !== startStat.ctimeNs
	) {
		throw new JournalModifiedDuringReadError();
	}
}

function assertWithinMaxBytes(bytes: bigint, maxBytes: bigint | undefined): void {
	if (maxBytes !== undefined && bytes > maxBytes) {
		throw new JournalModifiedDuringReadError();
	}
}

function yieldEventLoop(): Promise<void> {
	return new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

/** Async counterpart to {@link visitJournalLines} that periodically yields so IPC progress messages flush. */
export async function visitJournalLinesAsync(
	path: string,
	blobStore: BlobStore,
	visit: (bytes: Buffer, offset: number, journal: Journal) => void,
	options: VisitJournalLinesAsyncOptions = {},
): Promise<JournalFileDescriptor> {
	const {
		onChunk,
		onProgress,
		yieldIntervalBytes = ASYNC_YIELD_INTERVAL_BYTES,
		maxBytes: rawMaxBytes,
		verifyCrc,
	} = options;
	const maxBytes = rawMaxBytes !== undefined ? BigInt(rawMaxBytes) : undefined;
	const fd = openSync(path, "r");
	try {
		const startStat = fstatSync(fd, { bigint: true });
		assertWithinMaxBytes(startStat.size, maxBytes);
		const journal = { path, blobStore, dev: startStat.dev, ino: startStat.ino };
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		const framer = createJournalLineFramer(journal, visit);
		let totalRead = 0n;
		let sinceLastYield = 0;
		let yielded = false;
		let reported = 0;
		const reportProgress = (bytes: number) => {
			if (bytes <= reported) {
				return;
			}
			reported = bytes;
			onProgress?.(bytes);
		};
		while (true) {
			const size = readSync(fd, buffer, 0, buffer.length, null);
			if (size === 0) {
				break;
			}
			totalRead += BigInt(size);
			assertWithinMaxBytes(totalRead, maxBytes);
			sinceLastYield += size;
			const chunk = buffer.subarray(0, size);
			onChunk?.(chunk);
			framer.push(chunk);
			if (sinceLastYield >= yieldIntervalBytes) {
				sinceLastYield = 0;
				yielded = true;
				reportProgress(Number(totalRead));
				await yieldEventLoop();
			}
		}
		framer.flush();
		reportProgress(Number(totalRead));
		verifyJournalUnchanged(fd, startStat, totalRead);
		if (yielded && verifyCrc !== undefined) {
			await verifyFdCrc(fd, buffer, Number(totalRead), verifyCrc(), reportProgress);
			verifyJournalUnchanged(fd, startStat, totalRead);
		}
		return { ...journal, size: totalRead, mtimeNs: startStat.mtimeNs, ctimeNs: startStat.ctimeNs };
	} finally {
		closeSync(fd);
	}
}

// Journal records are not schema-validated. Leave unknown block shapes alone.
function mediaMessage(message: SessionMessageEntry["message"] | undefined) {
	if (message?.role === "user" || message?.role === "toolResult" || message?.role === "custom") {
		return message;
	}
}

function journalContent(entry: FileEntry): readonly unknown[] | undefined {
	let content: unknown;
	if (entry.type === "custom_message") {
		content = entry.content;
	} else if (entry.type === "context_edit") {
		content = entry.replacement?.content;
	} else if (entry.type === "message") {
		content = mediaMessage(entry.message)?.content;
	}
	return Array.isArray(content) ? content : undefined;
}

// On disk a media block may have a blobRef instead of data. Validate the reference before use.
function isMediaBlock(part: unknown): part is JournalMedia {
	if (typeof part !== "object" || part === null || !("type" in part)) {
		return false;
	}
	return part.type === "image" || part.type === "audio" || part.type === "video" || part.type === "document";
}

/** Text-only appends need neither a blob store nor byte spans. */
export function hasJournalMedia(entry: FileEntry): boolean {
	return journalContent(entry)?.some(isMediaBlock) ?? false;
}

function mediaBlocks(entry: FileEntry): JournalMedia[] {
	return journalContent(entry)?.filter(isMediaBlock) ?? [];
}

function mediaMetadata({
	type,
	mimeType,
	filename,
	options,
	durationSec,
	pageCount,
	width,
	height,
	resolution,
}: JournalMedia): JournalMedia {
	switch (type) {
		case "document":
			return {
				type,
				mimeType,
				filename,
				...(pageCount !== undefined && { pageCount }),
				...(resolution !== undefined && { resolution }),
				...(options !== undefined && { options }),
			};
		case "image":
			return {
				type,
				mimeType,
				...(width !== undefined && height !== undefined && { width, height }),
				...(resolution !== undefined && { resolution }),
			};
		case "audio":
		case "video":
			return timedMediaMetadata(type, mimeType, durationSec, options);
	}
}

function timedMediaMetadata(
	type: "audio" | "video",
	mimeType: unknown,
	durationSec: unknown,
	options: unknown,
): JournalMedia {
	return {
		type,
		mimeType,
		...(durationSec !== undefined && { durationSec }),
		...(type === "video" && options !== undefined && { options }),
	};
}

function readCopiedEntry(bytes: Buffer, offset: number, journal: Journal): FileEntry | undefined {
	try {
		return parseDeferredJournalLine(bytes, offset, journal, (line) => line.toString("utf8"));
	} catch (error) {
		if (error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
}

/** Copy the media blobs referenced by a copied journal before admitting that journal in its new root. */
export function copyJournalImageBlobs(path: string, sourceStore: BlobStore, targetBlobDir: string): void {
	if (pathsEqual(sourceStore.dir, targetBlobDir)) {
		return;
	}
	const copied = new Set<string>();
	visitJournalLines(path, sourceStore, (bytes, offset, journal) => {
		const entry = readCopiedEntry(bytes, offset, journal);
		if (!entry || entry.type === "session") {
			return;
		}
		for (const source of records.get(entry)?.sources ?? []) {
			if (source?.kind !== "blob" || copied.has(source.blobRef)) {
				continue;
			}
			copyBlob(source, targetBlobDir);
			copied.add(source.blobRef);
		}
	});
}

function prepareMedia(
	block: JournalMedia,
	source: MediaSource | undefined,
	blobDir: string,
	missing: MissingBlobPolicy | undefined,
	handleFor: (journal: Journal) => OpenJournal,
): JournalMedia | undefined {
	if (source?.kind === "blob") {
		if (!pathsEqual(source.store.dir, blobDir)) {
			copyBlob(source, blobDir, missing);
		}
		return { ...mediaMetadata(block), blobRef: source.blobRef };
	}
	const data = source?.kind === "span" ? readSpan(source, handleFor(source.journal)) : block.data;
	const blobRef = storeMediaBlob(block, data, blobDir);
	if (blobRef !== undefined) {
		return { ...mediaMetadata(block), blobRef };
	}
	return source?.kind === "span" ? { ...block, data } : undefined;
}

/** Build the wire representation without mutating an entry or hydrating same-store blob references. */
export function prepareJournalEntry(entry: SessionEntry, blobDir: string, missing?: MissingBlobPolicy): SessionEntry;
export function prepareJournalEntry(entry: FileEntry, blobDir: string, missing?: MissingBlobPolicy): FileEntry;
export function prepareJournalEntry(entry: FileEntry, blobDir: string, missing?: MissingBlobPolicy): FileEntry {
	if (entry.type === "session") {
		return entry;
	}
	const blocks = mediaBlocks(entry);
	if (blocks.length === 0) {
		return entry;
	}
	const sources = records.get(entry)?.sources;
	const parts = new Map<object, JournalMedia>();
	withJournalHandles((handleFor) => {
		for (const [index, block] of blocks.entries()) {
			const part = prepareMedia(block, sources?.[index], blobDir, missing, handleFor);
			if (part) {
				parts.set(block, part);
			}
		}
	});
	return parts.size > 0 ? cloneEntryContent(entry, (part) => parts.get(part) ?? part) : entry;
}

function attachSpans(
	entry: SessionEntry,
	bytes: Buffer,
	offset: number,
	journal: Journal,
	candidates: readonly { valueStart: number; valueEnd: number; token: string }[],
): boolean {
	const blocks = mediaBlocks(entry);
	if (
		blocks.length !== candidates.length ||
		!blocks.every((block, idx) => block.blobRef === undefined && block.data === candidates[idx].token)
	) {
		return false;
	}
	const sources: SpanSource[] = [];
	for (const [idx, { valueStart, valueEnd }] of candidates.entries()) {
		blocks[idx].data = "";
		sources.push({
			kind: "span",
			journal,
			offset: offset + valueStart,
			length: valueEnd - valueStart,
			encoding: "base64-text",
			crc: crc32(bytes.subarray(valueStart, valueEnd)),
		});
	}
	records.set(entry, { sources });
	return true;
}

/**
 * Parse one journal line while splicing unescaped ASCII `"data"` payloads out before `JSON.parse`,
 * avoiding multi-megabyte V8 string/object allocations for historical base64 media. Falls back to
 * full `JSON.parse` + `deferJournalImages` whenever any `"data"` field is non-media, escaped, or short.
 * Listing has no backing journal: it only needs text and metadata, never byte spans or checksums.
 */
export function parseDeferredJournalLine(
	bytes: Buffer,
	offset: number,
	journal: Journal | undefined,
	decodeUtf8: (slice: Buffer) => string,
): FileEntry | undefined {
	const inline = stripInlineData(bytes);
	if (inline) {
		const entry = parseJournalRecord(decodeUtf8(inline.stripped));
		if (!entry) {
			return undefined;
		}
		// Listing reads message text and activity, never data. A record can mix
		// large inline media with small, escaped or already externalized blocks.
		if (entry.type !== "session" && (!journal || attachSpans(entry, bytes, offset, journal, inline.candidates))) {
			return entry;
		}
	}
	const parsed = parseJournalRecord(decodeUtf8(bytes));
	return journal && parsed && parsed.type !== "session" ? deferJournalImages(parsed, bytes, offset, journal) : parsed;
}

/** Make a detached metadata view of a media record, leaving the input (including SDK-owned objects) alone. */
export function deferJournalImages(entry: SessionEntry, bytes: Buffer, offset: number, journal: Journal): SessionEntry {
	const blocks = mediaBlocks(entry);
	if (blocks.length === 0) {
		return entry;
	}
	const blobs = blocks.map((block) => blobSource(block, journal.blobStore));
	const inline = blocks.flatMap((block, index) =>
		!blobs[index] && typeof block.data === "string" ? [block.data] : [],
	);
	const spans = findInlineSpans(inline, bytes, offset);
	let spanIndex = 0;
	const sources = blocks.map((block, index): MediaSource | undefined => {
		const blob = blobs[index];
		if (blob) {
			return blob;
		}
		const span = typeof block.data === "string" ? spans?.[spanIndex++] : undefined;
		return span ? { kind: "span", journal, ...span } : undefined;
	});
	try {
		return withDeferredMedia(entry, blocks, sources);
	} catch {
		// A live SDK entry may have non-cloneable properties outside its media. Preserve the
		// existing inline fallback, but bind external refs to the JSON that was actually written.
		if (!blobs.some(Boolean)) {
			return entry;
		}
		const parsed = parseJournalRecord(bytes.toString("utf8"));
		return parsed && parsed.type !== "session" ? deferJournalImages(parsed, bytes, offset, journal) : entry;
	}
}

/** Normalize blob references when inline media strings have already been parsed and should stay in memory. */
export function deferJournalBlobs(entry: SessionEntry, store: BlobStore): SessionEntry {
	const blocks = mediaBlocks(entry);
	return withDeferredMedia(
		entry,
		blocks,
		blocks.map((block) => blobSource(block, store)),
	);
}

/** After attestation, keep the saved entry's metadata while deferring its verified journal media. */
export function deferAttestedJournalImages(entry: SessionEntry, verified: SessionEntry): SessionEntry {
	const record = records.get(verified);
	if (!record) {
		return entry;
	}
	const blocks = mediaBlocks(entry);
	// A saved inline snapshot may already show missing media as text.
	return blocks.length === record.sources.length ? withDeferredMedia(entry, blocks, record.sources) : verified;
}

function withDeferredMedia(
	entry: SessionEntry,
	blocks: JournalMedia[],
	sources: (MediaSource | undefined)[],
): SessionEntry {
	if (!sources.some(Boolean)) {
		return entry;
	}
	const previews = new Map<object, JournalMedia>();
	for (const [index, block] of blocks.entries()) {
		const source = sources[index];
		if (source?.kind === "blob") {
			previews.set(block, { ...mediaMetadata(block), data: "" });
		} else if (source?.kind === "span") {
			previews.set(block, { ...block, data: "" });
		}
	}
	const preview = cloneEntryContent(entry, (part) => previews.get(part) ?? part);
	// Other parsed strings (including IDs and text) may be V8 slices of the entire media-bearing line.
	const detached = structuredClone(preview);
	records.set(detached, { sources });
	return detached;
}

function cloneEntryContent(entry: SessionEntry, mapPart: (part: object) => unknown): SessionEntry {
	// Only the wire projection omits media data in favor of a blob reference.
	function mapped<T extends { content: unknown }>(owner: T, parts: readonly unknown[]) {
		const content = parts.map((part) => (part !== null && typeof part === "object" ? mapPart(part) : part));
		return { ...owner, content };
	}
	if (entry.type === "message") {
		const message = mediaMessage(entry.message);
		return message && Array.isArray(message.content)
			? { ...entry, message: mapped(message, message.content) }
			: entry;
	}
	if (entry.type === "custom_message" && Array.isArray(entry.content)) {
		return mapped(entry, entry.content);
	}
	if (entry.type === "context_edit" && Array.isArray(entry.replacement?.content)) {
		return { ...entry, replacement: mapped(entry.replacement, entry.replacement.content) };
	}
	return entry;
}

function readSpanBytes(span: SpanSource, handle: OpenJournal): Buffer {
	const { journal } = span;
	const changed = () => new Error(`Session journal changed; cannot read historical media: ${journal.path}`);
	if (handle.dev !== journal.dev || handle.ino !== journal.ino || BigInt(span.offset + span.length) > handle.size) {
		throw changed();
	}
	const bytes = Buffer.allocUnsafe(span.length);
	for (let pos = 0; pos < span.length; ) {
		const read = readSync(handle.fd, bytes, pos, span.length - pos, span.offset + pos);
		if (read === 0) {
			throw changed();
		}
		pos += read;
	}
	// dev/ino and size alone cannot distinguish same-length in-place rewrites.
	if (crc32(bytes) !== span.crc) {
		throw changed();
	}
	return bytes;
}

function readSpan(span: SpanSource, handle: OpenJournal): string {
	const bytes = readSpanBytes(span, handle);
	if (span.encoding === "base64-text") {
		return bytes.toString("latin1");
	}
	const data: unknown = JSON.parse(bytes.toString("utf8"));
	if (typeof data !== "string") {
		throw new Error(`Session journal changed; cannot read historical media: ${span.journal.path}`);
	}
	return data;
}

function openJournal(journal: Journal): OpenJournal {
	const fd = openSync(journal.path, "r");
	try {
		const { dev, ino, size } = fstatSync(fd, { bigint: true });
		return { fd, dev, ino, size };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** Return ordinary, complete JSON. A consumer holding a hydrated entry sees stable object identity. */
export function materializeJournalEntry(entry: SessionEntry): SessionEntry {
	if (!records.has(entry)) {
		return entry;
	}
	return materializeJournalEntries([entry])[0];
}

/** Prepare text fallbacks without loading image blob bodies, only for the final terminal dump. */
export function previewJournalEntryForTranscriptExit(entry: SessionEntry): SessionEntry {
	if (!records.has(entry)) {
		return entry;
	}
	return withJournalHandles((handleFor) => materializeEntry(entry, handleFor, true));
}

function withJournalHandles<T>(read: (handleFor: (journal: Journal) => OpenJournal) => T): T {
	const handles = new Map<string, OpenJournal>();
	try {
		return read((journal) => {
			let handle = handles.get(journal.path);
			if (!handle) {
				handle = openJournal(journal);
				handles.set(journal.path, handle);
			}
			return handle;
		});
	} finally {
		for (const handle of handles.values()) {
			closeSync(handle.fd);
		}
	}
}

/** Check uncached media on a traversed path without cloning entries or encoding unused payloads. */
export function verifyJournalEntriesIntegrity(entries: readonly SessionEntry[]): void {
	withJournalHandles((handleFor) => {
		for (const entry of entries) {
			const record = records.get(entry);
			if (!record || record.hydrated?.deref()) {
				continue;
			}
			for (const source of record.sources) {
				if (source?.kind === "span") {
					readSpanBytes(source, handleFor(source.journal));
				} else if (source?.kind === "blob") {
					readBlob(source);
				}
			}
		}
	});
}

/** Materialize a batch of entries while reusing at most one open descriptor per backing journal file. */
export function materializeJournalEntries(entries: readonly SessionEntry[]): SessionEntry[] {
	return withJournalHandles((handleFor) => entries.map((entry) => materializeEntry(entry, handleFor)));
}

function restoreMedia(
	blocks: JournalMedia[],
	record: MediaRecord,
	handleFor: (journal: Journal) => OpenJournal,
	previewImages: boolean,
): Map<object, string> {
	const missing = new Map<object, string>();
	for (const [index, source] of record.sources.entries()) {
		if (!source) {
			continue;
		}
		const block = blocks[index];
		if (source.kind === "span") {
			block.data = readSpan(source, handleFor(source.journal));
		} else {
			const mimeType = block.mimeType;
			if (previewImages && block.type === "image" && typeof mimeType === "string") {
				const found = inspectBlob(source, (fd, size) => {
					if (size > 0) {
						const dimensions = readImageDimensions(mimeType, size, (offset, length) => {
							const bytes = Buffer.allocUnsafe(length);
							for (let pos = 0; pos < length; ) {
								const count = readSync(fd, bytes, pos, length - pos, offset + pos);
								if (count === 0) {
									throw new Error(`Session image blob changed while reading: ${source.blobRef}`);
								}
								pos += count;
							}
							return bytes;
						});
						journalImagePreviews.set(block, { id: source.sha256, dimensions });
					}
					return true;
				});
				if (found !== undefined) {
					continue;
				}
			} else {
				const bytes = readBlob(source);
				if (bytes) {
					block.data = bytes.toString("base64");
					continue;
				}
			}
			missing.set(block, `[${MEDIA_LABELS[block.type]} unavailable: missing blob ${source.blobRef}]`);
		}
	}
	return missing;
}

function materializeEntry(
	entry: SessionEntry,
	handleFor: (journal: Journal) => OpenJournal,
	previewImages = false,
): SessionEntry {
	const record = records.get(entry);
	if (!record) {
		return entry;
	}
	const cached = record.hydrated?.deref();
	if (cached) {
		return cached;
	}
	const copy = structuredClone(entry);
	const blocks = mediaBlocks(copy);
	const missing = restoreMedia(blocks, record, handleFor, previewImages);
	// A sync can supply a missing blob after the journal has already been opened.
	if (missing.size > 0) {
		return cloneEntryContent(copy, (part) => {
			const text = missing.get(part);
			return text === undefined ? part : { type: "text", text };
		});
	}
	if (previewImages) {
		return copy;
	}
	for (const block of blocks) {
		if (typeof block.data === "string") {
			hydratedOwners.set(block, copy);
		}
	}
	if (copy.type === "message") {
		hydratedOwners.set(copy.message, copy);
	}
	record.hydrated = new WeakRef(copy);
	return copy;
}
