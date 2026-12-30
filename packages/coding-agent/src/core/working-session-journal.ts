import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { crc32 } from "node:zlib";
import { pathsEqual } from "../utils/paths.ts";
import {
	hasDeferredJournalHistory,
	JournalEntryDecoder,
	JournalHistory,
	normalizeJournalNumbersInPlace,
	sameJournalEntryJson,
	sameJournalJson,
} from "./journal-entries.ts";
import {
	deferAttestedJournalImages,
	exposedJournalMediaEntry,
	hasDeferredJournalImages,
	type Journal,
	type JournalFileDescriptor,
	JournalModifiedDuringReadError,
	materializeJournalEntry,
	parseDeferredJournalLine,
	resolveJournalBlobStore,
	sameDeferredJournalImages,
	visitJournalLines,
	visitJournalLinesAsync,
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

export interface JournalLineDigest {
	readonly offset: number;
	readonly byteLength: number;
	readonly crc32: number;
	readonly id: string;
	readonly entry: FileEntry;
	/** True when this entry may have been mutated in memory since its disk bytes were recorded. */
	needsContentVerify: boolean;
	/** True when this entry was evicted by JournalHistory at load time; later hydration marks it accessed. */
	wasDeferredHistory: boolean;
}

export interface JournalLineDigests {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly blobStoreDir: string;
	readonly lines: JournalLineDigest[];
	readonly byEntry: WeakMap<FileEntry, JournalLineDigest>;
}

export interface JournalFileStamp {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	lineDigests?: JournalLineDigests;
}

export interface HydrateJournalOptions {
	agentDir?: string;
	fallbackAgentDir?: string;
	deferHistory?: boolean;
	onProgress?: (bytesRead: number) => void;
	yieldIntervalBytes?: number;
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
		if (!sameJournalEntryJson(actual, expected) || !sameDeferredJournalImages(actual, expected)) {
			return false;
		}
		const exposed = exposedJournalMediaEntry(expected);
		if (!exposed) {
			return true;
		}
		const fromDisk = materializeIfDeferred(actual, actualDeferred);
		return fromDisk !== undefined && sameJournalEntryJson(fromDisk, exposed);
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

function resolveWorkingSessionBlobStore(
	state: WorkingSessionJournalView,
	sessionFile: string,
	options?: Pick<HydrateJournalOptions, "agentDir" | "fallbackAgentDir">,
) {
	// SDK snapshots may not carry CLI launch settings. Their default session directory
	// still identifies the agent directory, even when the journal is in agent-runs/.
	const defaultDir = state.usesDefaultSessionDir === true;
	const agentDir =
		options?.agentDir ??
		state.launch?.agentDir ??
		options?.fallbackAgentDir ??
		(defaultDir ? dirname(dirname(state.sessionDir)) : undefined);
	return resolveJournalBlobStore(sessionFile, agentDir, defaultDir ? undefined : state.sessionDir);
}

class LineDigestMismatch extends Error {}

function lineDigestsMatchEntries(
	lineDigests: JournalLineDigests,
	blobStoreDir: string,
	header: SessionHeader,
	entries: readonly SessionEntry[],
): boolean {
	if (!pathsEqual(lineDigests.blobStoreDir, blobStoreDir) || lineDigests.lines.length !== entries.length + 1) {
		return false;
	}
	const first = lineDigests.lines[0];
	if (first.entry !== header || first.id !== header.id) {
		return false;
	}
	for (let i = 0; i < entries.length; i++) {
		const digest = lineDigests.lines[i + 1];
		const entry = entries[i];
		if (digest.entry !== entry || digest.id !== entry.id) {
			return false;
		}
	}
	return true;
}

interface AttestVerifyContext {
	readonly header: SessionHeader;
	readonly decoder: TextDecoder;
	readonly entriesDecoder: JournalEntryDecoder;
}

function verifyMatchingDigestLine(
	expected: JournalLineDigest,
	lineIndex: number,
	lineBytes: Buffer,
	offset: number,
	journal: Journal,
	context: AttestVerifyContext,
): void {
	const mustVerify =
		expected.needsContentVerify || (expected.wasDeferredHistory && !hasDeferredJournalHistory(expected.entry));
	if (!mustVerify) {
		context.entriesDecoder.seedSource(expected.entry);
		return;
	}
	if (lineIndex === 0) {
		if (!parseHeaderLine(context.decoder, lineBytes, offset, context.header, true)) {
			throw new LineDigestMismatch();
		}
		return;
	}
	const parsed = parseAttestedEntryLine(lineBytes, offset, journal, (slice) => context.decoder.decode(slice));
	if (
		parsed === undefined ||
		expected.entry.type === "session" ||
		!sameJournalEntry(context.entriesDecoder.hydrate(parsed), expected.entry)
	) {
		failJournal();
	}
}

function tryAttestWithLineDigests(
	path: string,
	header: SessionHeader,
	entries: readonly SessionEntry[],
	blobStore: Journal["blobStore"],
	lineDigests: JournalLineDigests,
): WorkingSessionJournal | undefined {
	if (!lineDigestsMatchEntries(lineDigests, blobStore.dir, header, entries)) {
		return undefined;
	}
	const context: AttestVerifyContext = {
		header,
		decoder: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
		entriesDecoder: new JournalEntryDecoder(),
	};
	const idsHash = createHash("sha256");
	const progress = { bytes: 0, crc: 0, lineIndex: 0 };
	try {
		visitJournalLines(
			path,
			blobStore,
			(lineBytes, offset, journal) => {
				if (journal.dev !== lineDigests.dev || journal.ino !== lineDigests.ino) {
					throw new LineDigestMismatch();
				}
				const expected = lineDigests.lines.at(progress.lineIndex);
				if (
					expected !== undefined &&
					offset === expected.offset &&
					lineBytes.length === expected.byteLength &&
					crc32(lineBytes) === expected.crc32
				) {
					verifyMatchingDigestLine(expected, progress.lineIndex, lineBytes, offset, journal, context);
					idsHash.update(`${expected.id}\n`);
					progress.lineIndex++;
					return;
				}
				if (isBlankLine(context.decoder, lineBytes, offset)) {
					return;
				}
				throw new LineDigestMismatch();
			},
			(chunk) => {
				progress.bytes += chunk.length;
				progress.crc = crc32(chunk, progress.crc);
			},
		);
	} catch (error) {
		if (error instanceof LineDigestMismatch) {
			return undefined;
		}
		throw error;
	}
	if (progress.lineIndex !== lineDigests.lines.length) {
		return undefined;
	}
	return {
		bytes: progress.bytes,
		crc32: progress.crc,
		entryCount: entries.length,
		entryIdsSha256: idsHash.digest("hex"),
	};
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
	lineDigests?: JournalLineDigests,
): WorkingSessionJournal {
	if (lineDigests !== undefined) {
		const fast = tryAttestWithLineDigests(path, header, entries, blobStore, lineDigests);
		if (fast !== undefined) {
			return fast;
		}
	}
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

function createJournalHydrator(
	state: WorkingSessionJournalView,
	expectedJournal: WorkingSessionJournal,
	blobStoreDir: string,
	deferHistory: boolean,
) {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entriesDecoder = new JournalEntryDecoder();
	const history = deferHistory ? new JournalHistory() : undefined;
	const idsHash = createHash("sha256");
	const progress = { sawHeader: false, totalBytes: 0, crc: 0 };
	const ids = new Set<string>();
	const entries: SessionEntry[] = [];
	const lines: JournalLineDigest[] = [];
	const byEntry = new WeakMap<FileEntry, JournalLineDigest>();

	const recordDigest = (bytes: Buffer, offset: number, id: string, entry: FileEntry): void => {
		const digest: JournalLineDigest = {
			offset,
			byteLength: bytes.length,
			crc32: crc32(bytes),
			id,
			entry,
			needsContentVerify: false,
			wasDeferredHistory: false,
		};
		lines.push(digest);
		byEntry.set(entry, digest);
	};

	return {
		onLine: (bytes: Buffer, offset: number, journal: Journal): void => {
			if (!progress.sawHeader) {
				if (parseHeaderLine(decoder, bytes, offset, state.header, false)) {
					idsHash.update(`${state.header.id}\n`);
					recordDigest(bytes, offset, state.header.id, state.header);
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
			const numbersNormalized = normalizeJournalNumbersInPlace(parsed);
			validateWorkingSessionEntry(parsed, at, ids);
			if (history && (parsed.type === "compaction" || !numbersNormalized)) {
				history.track(parsed, bytes, offset, journal.path);
			}
			entries.push(parsed);
			recordDigest(bytes, offset, parsed.id, parsed);
			idsHash.update(`${parsed.id}\n`);
		},
		onChunk: (chunk: Buffer): void => {
			progress.totalBytes += chunk.length;
			progress.crc = crc32(chunk, progress.crc);
		},
		getCrc: (): number => progress.crc,
		finish: (descriptor: JournalFileDescriptor): HydratedWorkingSessionJournal => {
			assertJournalDigestMatches(progress, entries.length, idsHash.digest("hex"), expectedJournal);
			if (state.leafId !== null && !ids.has(state.leafId)) {
				fail("leafId");
			}
			for (const line of lines) {
				line.wasDeferredHistory = hasDeferredJournalHistory(line.entry);
			}
			return {
				entries,
				file: {
					dev: descriptor.dev,
					ino: descriptor.ino,
					size: descriptor.size,
					mtimeNs: descriptor.mtimeNs,
					ctimeNs: descriptor.ctimeNs,
					lineDigests: { dev: descriptor.dev, ino: descriptor.ino, blobStoreDir, lines, byEntry },
				},
			};
		},
	};
}

function requireJournalSessionFile(state: WorkingSessionJournalView): string {
	if (state.sessionFile === undefined || state.sessionFile.length === 0 || !existsSync(state.sessionFile)) {
		throw new Error("Native working session journal is missing; refusing to restore incomplete state");
	}
	return state.sessionFile;
}

export function hydrateJournalWorkingSession(
	state: WorkingSessionJournalView,
	options?: Pick<HydrateJournalOptions, "agentDir" | "fallbackAgentDir" | "deferHistory">,
): HydratedWorkingSessionJournal | undefined {
	const expectedJournal = state.journal;
	if (!expectedJournal) {
		return undefined;
	}
	const sessionFile = requireJournalSessionFile(state);
	const blobStore = resolveWorkingSessionBlobStore(state, sessionFile, options);
	const hydrator = createJournalHydrator(state, expectedJournal, blobStore.dir, options?.deferHistory === true);
	const descriptor = visitJournalLines(sessionFile, blobStore, hydrator.onLine, hydrator.onChunk);
	return hydrator.finish(descriptor);
}

export async function hydrateJournalWorkingSessionAsync(
	state: WorkingSessionJournalView,
	options?: HydrateJournalOptions,
): Promise<HydratedWorkingSessionJournal | undefined> {
	const expectedJournal = state.journal;
	if (!expectedJournal) {
		return undefined;
	}
	const sessionFile = requireJournalSessionFile(state);
	const blobStore = resolveWorkingSessionBlobStore(state, sessionFile, options);
	const hydrator = createJournalHydrator(state, expectedJournal, blobStore.dir, options?.deferHistory === true);
	let descriptor: JournalFileDescriptor;
	try {
		descriptor = await visitJournalLinesAsync(sessionFile, blobStore, hydrator.onLine, {
			onChunk: hydrator.onChunk,
			onProgress: options?.onProgress,
			yieldIntervalBytes: options?.yieldIntervalBytes,
			maxBytes: expectedJournal.bytes,
			verifyCrc: hydrator.getCrc,
		});
	} catch (error) {
		if (error instanceof JournalModifiedDuringReadError) {
			failJournal();
		}
		throw error;
	}
	return hydrator.finish(descriptor);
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

export function verifyWorkingSessionJournal(
	state: WorkingSessionJournalView,
	options?: Pick<HydrateJournalOptions, "agentDir" | "fallbackAgentDir">,
): JournalFileStamp | undefined {
	if (state.sessionFile === undefined || state.sessionFile.length === 0 || !existsSync(state.sessionFile)) {
		return undefined;
	}
	const progress = { index: 0 };
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const entriesDecoder = new JournalEntryDecoder();
	const descriptor = visitJournalLines(
		state.sessionFile,
		resolveWorkingSessionBlobStore(state, state.sessionFile, options),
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
	return {
		dev: descriptor.dev,
		ino: descriptor.ino,
		size: descriptor.size,
		mtimeNs: descriptor.mtimeNs,
		ctimeNs: descriptor.ctimeNs,
	};
}
