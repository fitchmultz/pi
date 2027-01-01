import { closeSync, openSync, readSync } from "node:fs";
import { crc32 } from "node:zlib";
import type { AssistantMessage, JsonObject, JsonValue, SystemMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { isMessageOrigin, type MessageOrigin } from "@earendil-works/pi-ai/utils/message-origin";
import { hasDeferredJournalImages } from "./journal-images.ts";
import { isJournalRecord } from "./journal-record.ts";
import { instructionChange } from "./scoped-instruction-entries.ts";
import type { CompactionEntry, FileEntry, SessionMessageEntry } from "./session-manager.ts";

/** Reference fields belong to the journal, not the public CompactionEntry. */
type StoredCompaction = CompactionEntry & {
	systemMessageRef?: unknown;
	systemMessageTimestamp?: unknown;
};

/** Encode entries in file order. Only entries already present in this file can be reference sources. */
export class JournalEntryEncoder {
	private readonly sources = new Map<string | undefined, { id: string; message: SystemMessage }[]>();

	/** Seed from the loaded journal before any of its entries can be mutated by a caller. */
	constructor(entries: readonly FileEntry[] = []) {
		for (const entry of entries) {
			this.remember(entry, true);
		}
	}

	private remember(entry: FileEntry, clone: boolean): void {
		const message = getSystemMessage(entry);
		if (!message) {
			return;
		}
		const snapshot = clone ? structuredClone(message) : message;
		const key = typeof snapshot.content === "string" ? snapshot.content : undefined;
		const candidates = this.sources.get(key);
		if (candidates) {
			candidates.push({ id: entry.id, message: snapshot });
		} else {
			this.sources.set(key, [{ id: entry.id, message: snapshot }]);
		}
	}

	serialize(entry: FileEntry): string {
		if (entry.type === "compaction") {
			const { systemMessage, ...rest } = entry;
			if (systemMessage && Number.isFinite(systemMessage.timestamp)) {
				const key = typeof systemMessage.content === "string" ? systemMessage.content : undefined;
				const source = this.sources
					.get(key)
					?.find(({ message }) => sameJournalJson(message, systemMessage, "timestamp"));
				if (source) {
					return JSON.stringify({
						...rest,
						systemMessageRef: source.id,
						systemMessageTimestamp:
							systemMessage.timestamp === Date.parse(entry.timestamp) ? undefined : systemMessage.timestamp,
					});
				}
			}
		}
		const serialized = JSON.stringify(withoutRedundantTruncationContent(entry));
		// Retain an immutable snapshot of what was written, never the caller's live message object.
		if (getSystemMessage(entry)) {
			const snapshot: unknown = JSON.parse(serialized);
			if (isJournalRecord(snapshot)) {
				this.remember(snapshot, false);
			}
		}
		return serialized;
	}
}

/** Prompt sources seed the encoder; compactions and redundant truncation payloads need normalization. */
export function canCopyJournalLine(entry: FileEntry): boolean {
	return entry.type !== "compaction" && !getSystemMessage(entry) && withoutRedundantTruncationContent(entry) === entry;
}

// Arrays and objects both expose their JSON values through enumerable keys.
function isContainer(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object";
}

function normalizeNumber(value: number): 0 | null | undefined {
	if (!Number.isFinite(value)) {
		return null;
	}
	return Object.is(value, -0) ? 0 : undefined;
}

function normalizeArrayNumbers(current: unknown[], stack: unknown[]): boolean {
	let changed = false;
	for (let i = 0; i < current.length; i++) {
		const item: unknown = current[i];
		if (typeof item === "number") {
			const normalized = normalizeNumber(item);
			if (normalized !== undefined) {
				current[i] = normalized;
				changed = true;
			}
		} else if (isContainer(item)) {
			stack.push(item);
		}
	}
	return changed;
}

function normalizeObjectNumbers(current: Record<string, unknown>, stack: unknown[]): boolean {
	let changed = false;
	for (const key of Object.keys(current)) {
		const item = current[key];
		if (typeof item === "number") {
			const normalized = normalizeNumber(item);
			if (normalized !== undefined) {
				current[key] = normalized;
				changed = true;
			}
		} else if (isContainer(item)) {
			stack.push(item);
		}
	}
	return changed;
}

/** Apply JSON serialization's number rules to a parsed record. Changed records cannot reuse the original line. */
export function normalizeJournalNumbersInPlace(value: unknown): boolean {
	let changed = false;
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!isContainer(current)) {
			continue;
		}
		if (Array.isArray(current)) {
			changed = normalizeArrayNumbers(current, stack) || changed;
		} else {
			changed = normalizeObjectNumbers(current, stack) || changed;
		}
	}
	return changed;
}

function isCompaction(entry: FileEntry | null | undefined): entry is CompactionEntry {
	return entry?.type === "compaction";
}

function originEnvelope(entry: {
	type: string;
	origin?: MessageOrigin;
	message?: { role: string; origin?: MessageOrigin } | null;
}): { origin?: MessageOrigin } | undefined {
	if (entry.type === "custom_message") {
		return entry;
	}
	if (entry.type === "message" && entry.message?.role === "user") {
		return entry.message;
	}
	return undefined;
}

/** Hydrate parsed records in file order, without exposing storage-only fields. */
export class JournalEntryDecoder {
	private readonly sources = new Map<string, SystemMessage>();

	hydrate<T extends FileEntry>(entry: T): T {
		const envelope = originEnvelope(entry);
		if (envelope !== undefined) {
			const origin: unknown = envelope.origin;
			if (origin !== undefined && !isMessageOrigin(origin)) {
				envelope.origin = { kind: "unknown" };
			}
		}
		if (isCompaction(entry)) {
			const stored: StoredCompaction = entry;
			const { systemMessageRef, systemMessageTimestamp } = stored;
			delete stored.systemMessageRef;
			delete stored.systemMessageTimestamp;
			if (typeof systemMessageRef === "string" && !entry.systemMessage) {
				const source = this.sources.get(systemMessageRef);
				const timestamp =
					systemMessageTimestamp === undefined ? Date.parse(entry.timestamp) : systemMessageTimestamp;
				if (source && typeof timestamp === "number" && Number.isFinite(timestamp)) {
					stored.systemMessage = { ...structuredClone(source), timestamp };
				}
			}
		}
		this.seedSource(entry);
		return entry;
	}

	/** Record an already-hydrated entry as a systemMessageRef source without re-parsing its line. */
	seedSource(entry: FileEntry): void {
		const message = getSystemMessage(entry);
		if (message) {
			this.sources.set(entry.id, message);
		}
	}
}

type HistoricalLine = { entry: FileEntry; offset: number; length: number; crc: number };

function hasSystemRole(message: { role: string } | undefined): boolean {
	return message?.role === "system";
}

/** Keep metadata reads (roles, model, usage, ancestry) independent of large conversation bodies.
 * Only release payloads once a compaction is encountered: the current tail stays in memory.
 */
export class JournalHistory {
	private readonly pending: HistoricalLine[] = [];

	track(entry: FileEntry, bytes: Buffer, offset: number, path: string): void {
		if (entry.type === "compaction") {
			for (const line of this.pending) {
				deferPayload(line, path);
			}
			this.pending.length = 0;
		} else if (
			bytes.length >= 4096 &&
			((entry.type === "message" && !hasSystemRole(entry.message)) ||
				entry.type === "custom_message" ||
				entry.type === "custom") &&
			!hasDeferredJournalImages(entry)
		) {
			this.pending.push({ entry, offset, length: bytes.length, crc: crc32(bytes) });
		}
	}
}

const deferredInstructions = new WeakMap<FileEntry, ReturnType<typeof instructionChange>>();
const deferredToolCallIds = new WeakMap<AssistantMessage, readonly string[]>();
const deferredHistoryHydrators = new WeakMap<object, () => void>();

/** Return whether an entry currently holds lazy JournalHistory getters backed by disk. */
export function hasDeferredJournalHistory(entry: object): boolean {
	return deferredHistoryHydrators.has(entry);
}

/** Materialize lazy JournalHistory fields into ordinary data properties if deferred. */
export function hydrateJournalHistoryEntry(entry: object): void {
	deferredHistoryHydrators.get(entry)?.();
}

/** Pair historical results without reopening the assistant's text, reasoning and arguments. */
export function journalToolCallIds(message: AssistantMessage): readonly string[] {
	const saved = deferredToolCallIds.get(message);
	if (saved) {
		return saved;
	}
	return collectToolCallIds(message.content);
}

function collectToolCallIds(content: (AssistantMessage["content"][number] | null)[] | undefined): string[] {
	const ids: string[] = [];
	for (const block of content ?? []) {
		if (block?.type === "toolCall") {
			ids.push(block.id);
		}
	}
	return ids;
}

/** An ordinary read's absence of a scope is significant: don't open its journal line to check again. */
export function journalInstructionChange(entry: FileEntry): ReturnType<typeof instructionChange> {
	const change = deferredInstructions.get(entry);
	return change === undefined ? instructionChange(entry) : change;
}

function deferPayload({ entry, offset, length, crc }: HistoricalLine, path: string): void {
	const target: unknown = entry.type === "message" ? entry.message : entry;
	if (!isContainer(target)) {
		return;
	}
	const change = instructionChange(entry);
	if (change !== undefined) {
		deferredInstructions.set(entry, change);
	}
	const assistant = entry.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;
	// Journal records are unvalidated. Do not traverse malformed content while opening an unrelated branch.
	if (assistant && Array.isArray(assistant.content)) {
		deferredToolCallIds.set(assistant, journalToolCallIds(assistant));
	}
	const keys =
		entry.type === "custom" ? ["data"] : ["content", "details", "googleInteractionsReplay", "openaiResponsesReplay"];
	const fields = keys.filter((key) => Object.hasOwn(target, key));
	if (fields.length === 0) {
		return;
	}
	function hydrate(): void {
		const fd = openSync(path, "r");
		const bytes = Buffer.allocUnsafe(length);
		try {
			let pos = 0;
			while (pos < length) {
				const count = readSync(fd, bytes, pos, length - pos, offset + pos);
				if (count === 0) {
					break;
				}
				pos += count;
			}
			if (pos !== length || crc32(bytes) !== crc) {
				throw new Error(`Session journal changed: ${path}`);
			}
		} finally {
			closeSync(fd);
		}
		const stored: unknown = JSON.parse(bytes.toString("utf8"));
		if (!isJournalRecord(stored)) {
			throw new Error(`Session journal changed: ${path}`);
		}
		const restored = stored.type === "message" ? stored.message : stored;
		for (const key of fields) {
			Object.defineProperty(target, key, {
				value: Reflect.get(restored, key),
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
		deferredHistoryHydrators.delete(entry);
		deferredInstructions.delete(entry);
		if (assistant) {
			deferredToolCallIds.delete(assistant);
		}
	}
	for (const key of fields) {
		Object.defineProperty(target, key, {
			configurable: true,
			enumerable: true,
			get(): unknown {
				hydrate();
				return target[key];
			},
			set(value: unknown) {
				hydrate();
				Reflect.set(target, key, value);
			},
		});
	}
	deferredHistoryHydrators.set(entry, hydrate);
}

export { isJournalRecord };

/** Parse JSONL records, skipping malformed lines and resolving earlier system messages. */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	const decoder = new JournalEntryDecoder();
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") {
			continue;
		}
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isJournalRecord(parsed)) {
				entries.push(decoder.hydrate(parsed));
			}
		} catch {
			// Skip malformed lines.
		}
	}
	return entries;
}

/** Compare a decoded journal entry against its live form when attesting a working session. */
export function sameJournalEntryJson(actual: FileEntry, expected: FileEntry): boolean {
	if (isCompaction(actual) && expected.type === "compaction" && actual.systemMessage && expected.systemMessage) {
		// Hydration can move the systemMessage and its timestamp keys. Nested prompt and tool ordering matters.
		return (
			actual.systemMessage.timestamp === expected.systemMessage.timestamp &&
			sameJournalJson(actual.systemMessage, expected.systemMessage, "timestamp") &&
			sameJournalJson(actual, expected, "systemMessage")
		);
	}
	if (sameJournalJson(actual, expected)) {
		return true;
	}
	const compacted = withoutRedundantTruncationContent(expected);
	return compacted !== expected && sameJournalJson(actual, compacted);
}

function getSystemMessage(entry: FileEntry | null | undefined): SystemMessage | undefined {
	let message: SessionMessageEntry["message"] | undefined;
	if (entry?.type === "message") {
		message = entry.message;
	} else if (entry?.type === "compaction") {
		message = entry.systemMessage;
	}
	// Journal loading tolerates legacy or malformed records, but don't use them as reference sources.
	return message?.role === "system" && (typeof message.content === "string" || Array.isArray(message.content))
		? message
		: undefined;
}

function isToolResultEntry(
	entry: { type: string; message?: { role: string } } | null | undefined,
): entry is SessionMessageEntry & { message: ToolResultMessage } {
	return entry?.type === "message" && entry.message?.role === "toolResult";
}

function withoutRedundantTruncationContent(entry: FileEntry): FileEntry {
	if (!isToolResultEntry(entry)) {
		return entry;
	}
	const { content, details } = entry.message;
	if (!isJsonObject(details)) {
		return entry;
	}
	const { truncation } = details;
	if (!isJsonObject(truncation) || typeof truncation.content !== "string") {
		return entry;
	}
	const truncatedText = truncation.content;
	if (
		!Array.isArray(content) ||
		!content.some(
			(block: (typeof content)[number] | null) =>
				block?.type === "text" && typeof block.text === "string" && block.text.includes(truncatedText),
		)
	) {
		return entry;
	}
	const { content: _content, ...metadata } = truncation;
	return { ...entry, message: { ...entry.message, details: { ...details, truncation: metadata } } };
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

type JournalFrame = {
	actual: Record<string, unknown>;
	expected: Record<string, unknown>;
	keys: Iterator<string | number>;
};

function matchingKeys(
	actual: Record<string, unknown>,
	expected: Record<string, unknown>,
	skipKey?: string,
): Iterator<string | number> | undefined {
	if (Array.isArray(actual) !== Array.isArray(expected)) {
		return undefined;
	}
	if (Array.isArray(actual)) {
		return actual.length === expected.length ? actual.keys() : undefined;
	}
	const keys = Object.keys(actual);
	const included = skipKey === undefined ? keys : keys.filter((key) => key !== skipKey);
	let index = 0;
	for (const key of Object.keys(expected)) {
		if (key === skipKey || expected[key] === undefined) {
			continue;
		}
		if (included[index++] !== key) {
			return undefined;
		}
	}
	return index === included.length ? included.values() : undefined;
}

// JSON.stringify normalizes overflowing parsed numbers and signed zero.
function comparableValue(value: unknown): unknown {
	return typeof value === "number" && !Number.isFinite(value) ? null : value;
}

/** Compare parsed journal JSON in serialization order without re-encoding its strings. */
export function sameJournalJson(actual: unknown, expected: unknown, skipRootKey?: string): boolean {
	const stack: JournalFrame[] = [];
	let left = comparableValue(actual);
	let right = comparableValue(expected);
	while (true) {
		if (left !== right) {
			if (!isContainer(left) || !isContainer(right)) {
				return false;
			}
			const keys = matchingKeys(left, right, stack.length === 0 ? skipRootKey : undefined);
			if (!keys) {
				return false;
			}
			stack.push({ actual: left, expected: right, keys });
		}
		while (true) {
			const frame = stack.at(-1);
			if (!frame) {
				return true;
			}
			const key = frame.keys.next();
			if (key.done === true) {
				stack.pop();
				continue;
			}
			left = comparableValue(frame.actual[key.value]);
			right = comparableValue(frame.expected[key.value]);
			break;
		}
	}
}
