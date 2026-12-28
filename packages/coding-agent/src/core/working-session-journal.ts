import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { crc32 } from "node:zlib";
import { isJsonValue } from "@earendil-works/chord/json";
import {
	JournalEntryDecoder,
	normalizeJournalNumbersInPlace,
	sameJournalEntryJson,
	sameJournalJson,
} from "./journal-entries.ts";
import {
	deferAttestedJournalImages,
	hasDeferredJournalImages,
	type Journal,
	materializeJournalEntry,
	parseDeferredJournalLine,
	resolveJournalBlobStore,
	sameDeferredJournalImages,
	visitJournalLines,
} from "./journal-images.ts";
import type { FileEntry, SessionEntry, SessionHeader } from "./session-manager.ts";
import { fail, validateWorkingSessionEntry } from "./working-session-validation.ts";

/** Digest of a flushed session journal file referenced by a same-host working-session handoff. */
export interface WorkingSessionJournal {
	bytes: number;
	crc32: number;
	entryCount: number;
	entryIdsSha256: string;
}

export interface JournalFileStamp {
	dev: bigint;
	ino: bigint;
	size: bigint;
}

export interface WorkingSessionJournalView {
	journal?: WorkingSessionJournal;
	sessionFile?: string;
	sessionDir: string;
	usesDefaultSessionDir?: boolean;
	launch?: { agentDir: string };
	header: SessionHeader;
	entries: SessionEntry[];
	leafId: string | null;
}

export interface HydratedWorkingSessionJournal {
	entries: SessionEntry[];
	file: JournalFileStamp;
}

const journalPreviews = new WeakMap<SessionEntry, SessionEntry>();

export function getJournalPreview(entry: SessionEntry): SessionEntry {
	return journalPreviews.get(entry) ?? entry;
}

function failJournal(): never {
	throw new Error("Native working session journal differs from saved state; refusing to overwrite it");
}

function materializeIfDeferred(entry: SessionEntry, deferred: boolean): SessionEntry | undefined {
	if (!deferred) {
		return entry;
	}
	try {
		return materializeJournalEntry(entry);
	} catch {
		return undefined;
	}
}

function sameJournalEntry(actual: FileEntry, expected: SessionEntry): boolean {
	if (actual.type === "session") {
		return false;
	}
	const actualDeferred = hasDeferredJournalImages(actual);
	const expectedDeferred = hasDeferredJournalImages(expected);
	if (actualDeferred && expectedDeferred) {
		return sameJournalEntryJson(actual, expected) && sameDeferredJournalImages(actual, expected);
	}
	const left = materializeIfDeferred(actual, actualDeferred);
	const right = materializeIfDeferred(expected, expectedDeferred);
	return left !== undefined && right !== undefined && sameJournalEntryJson(left, right);
}

function parseHeaderLine(
	decoder: TextDecoder,
	lineBytes: Buffer,
	offset: number,
	expected: SessionHeader,
	catchSyntax: boolean,
): boolean {
	const raw = decoder.decode(lineBytes);
	const line = offset === 0 ? raw.replace(/^\uFEFF/, "") : raw;
	if (line.trim().length === 0) {
		return false;
	}
	let parsedHeader: unknown;
	try {
		parsedHeader = JSON.parse(line);
	} catch (error) {
		if (catchSyntax && error instanceof SyntaxError) {
			failJournal();
		}
		throw error;
	}
	if (!sameJournalJson(parsedHeader, expected)) {
		failJournal();
	}
	return true;
}

function isBlankLine(decoder: TextDecoder, bytes: Buffer, offset: number): boolean {
	const raw = decoder.decode(bytes);
	const line = offset === 0 ? raw.replace(/^\uFEFF/, "") : raw;
	return line.trim().length === 0;
}

function parseAttestedEntryLine(
	lineBytes: Buffer,
	offset: number,
	journal: Journal | undefined,
	decodeUtf8: (slice: Buffer) => string,
): FileEntry | undefined {
	try {
		return parseDeferredJournalLine(lineBytes, offset, journal, decodeUtf8);
	} catch (error) {
		if (error instanceof SyntaxError) {
			failJournal();
		}
		throw error;
	}
}

function resolveWorkingSessionBlobStore(state: WorkingSessionJournalView, sessionFile: string) {
	// SDK snapshots may not carry CLI launch settings. Their default session directory
	// still identifies the agent directory, even when the journal is in agent-runs/.
	const defaultDir = state.usesDefaultSessionDir === true;
	const agentDir = state.launch?.agentDir ?? (defaultDir ? dirname(dirname(state.sessionDir)) : undefined);
	return resolveJournalBlobStore(sessionFile, agentDir, defaultDir ? undefined : state.sessionDir);
}

/**
 * Attest a flushed journal file against the owning manager's header and entries without materializing
 * historical media strings, rejecting concurrent external appends before writing the snapshot.
 */
export function attestWorkingSessionJournal(
	path: string,
	header: SessionHeader,
	entries: readonly SessionEntry[],
	blobStore = resolveJournalBlobStore(path),
): WorkingSessionJournal {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entriesDecoder = new JournalEntryDecoder();
	const idsHash = createHash("sha256");
	const progress = { sawHeader: false, bytes: 0, crc: 0, index: 0 };
	visitJournalLines(
		path,
		blobStore,
		(lineBytes, offset, journal) => {
			if (!progress.sawHeader) {
				if (parseHeaderLine(decoder, lineBytes, offset, header, true)) {
					idsHash.update(`${header.id}\n`);
					progress.sawHeader = true;
				}
				return;
			}
			const parsed = parseAttestedEntryLine(lineBytes, offset, journal, (slice) => decoder.decode(slice));
			if (parsed === undefined) {
				if (!isBlankLine(decoder, lineBytes, offset)) {
					failJournal();
				}
				return;
			}
			const expected = entries.at(progress.index);
			if (expected === undefined || !sameJournalEntry(entriesDecoder.hydrate(parsed), expected)) {
				failJournal();
			}
			idsHash.update(`${expected.id}\n`);
			progress.index++;
		},
		(chunk) => {
			progress.bytes += chunk.length;
			progress.crc = crc32(chunk, progress.crc);
		},
	);
	if (!progress.sawHeader || progress.index !== entries.length) {
		failJournal();
	}
	return {
		bytes: progress.bytes,
		crc32: progress.crc,
		entryCount: entries.length,
		entryIdsSha256: idsHash.digest("hex"),
	};
}

function assertJournalDigestMatches(
	progress: { sawHeader: boolean; totalBytes: number; crc: number },
	entryCount: number,
	idsDigest: string,
	expected: WorkingSessionJournal,
): void {
	if (
		!progress.sawHeader ||
		progress.totalBytes !== expected.bytes ||
		progress.crc !== expected.crc32 ||
		entryCount !== expected.entryCount ||
		idsDigest !== expected.entryIdsSha256
	) {
		failJournal();
	}
}

export function hydrateJournalWorkingSession(
	state: WorkingSessionJournalView,
): HydratedWorkingSessionJournal | undefined {
	const expectedJournal = state.journal;
	if (!expectedJournal) {
		return undefined;
	}
	if (state.sessionFile === undefined || state.sessionFile.length === 0 || !existsSync(state.sessionFile)) {
		throw new Error("Native working session journal is missing; refusing to restore incomplete state");
	}
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entriesDecoder = new JournalEntryDecoder();
	const idsHash = createHash("sha256");
	const progress = { sawHeader: false, totalBytes: 0, crc: 0 };
	const ids = new Set<string>();
	const entries: SessionEntry[] = [];
	const descriptor = visitJournalLines(
		state.sessionFile,
		resolveWorkingSessionBlobStore(state, state.sessionFile),
		(bytes, offset, journal) => {
			if (!progress.sawHeader) {
				if (parseHeaderLine(decoder, bytes, offset, state.header, false)) {
					idsHash.update(`${state.header.id}\n`);
					progress.sawHeader = true;
				}
				return;
			}
			const at = `entries[${entries.length}]`;
			const entry = parseDeferredJournalLine(bytes, offset, journal, (slice) => decoder.decode(slice));
			if (entry === undefined) {
				if (!isBlankLine(decoder, bytes, offset)) {
					fail(at);
				}
				return;
			}
			const parsed = entriesDecoder.hydrate(entry);
			if (parsed.type === "session") {
				fail(`${at}.type`);
			}
			if (!isJsonValue(parsed)) {
				normalizeJournalNumbersInPlace(parsed);
			}
			validateWorkingSessionEntry(parsed, at, ids);
			entries.push(parsed);
			idsHash.update(`${parsed.id}\n`);
		},
		(chunk) => {
			progress.totalBytes += chunk.length;
			progress.crc = crc32(chunk, progress.crc);
		},
	);
	assertJournalDigestMatches(progress, entries.length, idsHash.digest("hex"), expectedJournal);
	if (state.leafId !== null && !ids.has(state.leafId)) {
		fail("leafId");
	}
	return { entries, file: { dev: descriptor.dev, ino: descriptor.ino, size: descriptor.size } };
}

function verifyEntryLine(
	state: WorkingSessionJournalView,
	entry: FileEntry,
	expectedIndex: number,
	entriesDecoder: JournalEntryDecoder,
): void {
	const expected = state.entries.at(expectedIndex);
	const parsed = entriesDecoder.hydrate(entry);
	if (expected === undefined || !sameJournalEntry(parsed, expected)) {
		failJournal();
	}
	if (parsed.type !== "session") {
		const preview = deferAttestedJournalImages(expected, parsed);
		if (preview !== expected) {
			journalPreviews.set(expected, preview);
		}
	}
}

export function verifyWorkingSessionJournal(state: WorkingSessionJournalView): JournalFileStamp | undefined {
	if (state.sessionFile === undefined || state.sessionFile.length === 0 || !existsSync(state.sessionFile)) {
		return undefined;
	}
	const progress = { index: 0 };
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entriesDecoder = new JournalEntryDecoder();
	const descriptor = visitJournalLines(
		state.sessionFile,
		resolveWorkingSessionBlobStore(state, state.sessionFile),
		(bytes, offset, journal) => {
			if (progress.index === 0) {
				if (!parseHeaderLine(decoder, bytes, offset, state.header, false)) {
					return;
				}
			} else {
				const entry = parseDeferredJournalLine(bytes, offset, journal, (slice) => decoder.decode(slice));
				if (entry === undefined) {
					if (!isBlankLine(decoder, bytes, offset)) {
						failJournal();
					}
					return;
				}
				verifyEntryLine(state, entry, progress.index - 1, entriesDecoder);
			}
			progress.index++;
		},
	);
	if (progress.index !== state.entries.length + 1) {
		failJournal();
	}
	return { dev: descriptor.dev, ino: descriptor.ino, size: descriptor.size };
}
