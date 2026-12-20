import { closeSync, openSync, readSync } from "node:fs";
import { crc32 } from "node:zlib";
import type { AssistantMessage, JsonObject, JsonValue, SystemMessage } from "@earendil-works/pi-ai";
import { hasDeferredJournalImages } from "./journal-images.ts";
import { instructionChange } from "./scoped-instruction-entries.ts";
import type { CompactionEntry, FileEntry } from "./session-manager.ts";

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
		for (const entry of entries) this.remember(entry, true);
	}

	private remember(entry: FileEntry, clone: boolean): void {
		const message = getSystemMessage(entry);
		if (!message) return;
		const snapshot = clone ? structuredClone(message) : message;
		const key = typeof snapshot.content === "string" ? snapshot.content : undefined;
		const candidates = this.sources.get(key);
		if (candidates) candidates.push({ id: entry.id, message: snapshot });
		else this.sources.set(key, [{ id: entry.id, message: snapshot }]);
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
		if (getSystemMessage(entry)) this.remember(JSON.parse(serialized) as FileEntry, false);
		return serialized;
	}
}

/** Prompt sources seed the encoder; compactions and redundant truncation payloads need normalization. */
export function canCopyJournalLine(entry: FileEntry): boolean {
	return entry.type !== "compaction" && !getSystemMessage(entry) && withoutRedundantTruncationContent(entry) === entry;
}

/** Apply JSON serialization's number rules to a parsed record. Changed records cannot reuse the original line. */
export function normalizeJournalNumbersInPlace(value: unknown): boolean {
	let changed = false;
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current || typeof current !== "object") continue;
		const obj = current as Record<string, unknown>;
		const keys = Array.isArray(current) ? current.keys() : Object.keys(current);
		for (const key of keys) {
			const item = obj[key];
			if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0))) {
				obj[key] = item === 0 ? 0 : null;
				changed = true;
			} else if (item && typeof item === "object") {
				stack.push(item);
			}
		}
	}
	return changed;
}

/** Hydrate parsed records in file order, without exposing storage-only fields. */
export class JournalEntryDecoder {
	private readonly sources = new Map<string, SystemMessage>();

	hydrate<T extends FileEntry>(entry: T): T {
		if (entry?.type === "compaction") {
			const stored: StoredCompaction = entry;
			const { systemMessageRef, systemMessageTimestamp } = stored;
			delete stored.systemMessageRef;
			delete stored.systemMessageTimestamp;
			if (typeof systemMessageRef === "string" && !entry.systemMessage) {
				const source = this.sources.get(systemMessageRef);
				const timestamp =
					systemMessageTimestamp === undefined ? Date.parse(entry.timestamp) : systemMessageTimestamp;
				if (source && typeof timestamp === "number" && Number.isFinite(timestamp)) {
					entry.systemMessage = { ...structuredClone(source), timestamp };
				}
			}
		}
		const message = getSystemMessage(entry);
		if (message) this.sources.set(entry.id, message);
		return entry;
	}
}

type HistoricalLine = { entry: FileEntry; offset: number; length: number; crc: number };

/** Keep metadata reads (roles, model, usage, ancestry) independent of large conversation bodies.
 * Only release payloads once a compaction is encountered: the current tail stays in memory.
 */
export class JournalHistory {
	private readonly pending: HistoricalLine[] = [];

	track(entry: FileEntry, bytes: Buffer, offset: number, path: string): void {
		if (entry.type === "compaction") {
			for (const line of this.pending) deferPayload(line, path);
			this.pending.length = 0;
		} else if (
			bytes.length >= 4096 &&
			((entry.type === "message" && entry.message?.role !== "system") ||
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

/** Pair historical results without reopening the assistant's text, reasoning and arguments. */
export function journalToolCallIds(message: AssistantMessage): readonly string[] {
	const saved = deferredToolCallIds.get(message);
	if (saved) return saved;
	const ids: string[] = [];
	for (const block of message.content ?? []) {
		if (block?.type === "toolCall") ids.push(block.id);
	}
	return ids;
}

/** An ordinary read's absence of a scope is significant: don't open its journal line to check again. */
export function journalInstructionChange(entry: FileEntry) {
	const change = deferredInstructions.get(entry);
	return change === undefined ? instructionChange(entry) : change;
}

function deferPayload({ entry, offset, length, crc }: HistoricalLine, path: string): void {
	const target = entry.type === "message" ? entry.message : entry;
	if (!target || typeof target !== "object") return;
	const change = instructionChange(entry);
	if (change !== undefined) deferredInstructions.set(entry, change);
	const assistant = entry.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;
	// Journal records are unvalidated. Do not traverse malformed content while opening an unrelated branch.
	if (assistant && Array.isArray(assistant.content)) {
		deferredToolCallIds.set(assistant, journalToolCallIds(assistant));
	}
	const keys =
		entry.type === "custom" ? ["data"] : ["content", "details", "googleInteractionsReplay", "openaiResponsesReplay"];
	const fields = keys.filter((key) => Object.hasOwn(target, key));
	function hydrate(): void {
		const fd = openSync(path, "r");
		const bytes = Buffer.allocUnsafe(length);
		try {
			let pos = 0;
			while (pos < length) {
				const count = readSync(fd, bytes, pos, length - pos, offset + pos);
				if (!count) break;
				pos += count;
			}
			if (pos !== length || crc32(bytes) !== crc) throw new Error(`Session journal changed: ${path}`);
		} finally {
			closeSync(fd);
		}
		const stored = JSON.parse(bytes.toString("utf8")) as FileEntry;
		const restored = stored.type === "message" ? stored.message : stored;
		for (const key of fields) {
			Object.defineProperty(target, key, { value: Reflect.get(restored, key), writable: true });
		}
		deferredInstructions.delete(entry);
		if (assistant) deferredToolCallIds.delete(assistant);
	}
	for (const key of fields) {
		Object.defineProperty(target, key, {
			get() {
				hydrate();
				return Reflect.get(target, key);
			},
			set(value: unknown) {
				hydrate();
				Reflect.set(target, key, value);
			},
		});
	}
}

/** Parse JSONL records, skipping malformed lines and resolving earlier system messages. */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	const decoder = new JournalEntryDecoder();
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(decoder.hydrate(JSON.parse(trimmed) as FileEntry));
		} catch {
			// Skip malformed lines.
		}
	}
	return entries;
}

/** Compare a decoded journal entry against its live form when attesting a working session. */
export function sameJournalEntryJson(actual: FileEntry, expected: FileEntry): boolean {
	if (
		actual?.type === "compaction" &&
		expected.type === "compaction" &&
		actual.systemMessage &&
		expected.systemMessage
	) {
		// Hydration can move the systemMessage and its timestamp keys. Nested prompt and tool ordering matters.
		return (
			actual.systemMessage.timestamp === expected.systemMessage.timestamp &&
			sameJournalJson(actual.systemMessage, expected.systemMessage, "timestamp") &&
			sameJournalJson(actual, expected, "systemMessage")
		);
	}
	if (sameJournalJson(actual, expected)) return true;
	const compacted = withoutRedundantTruncationContent(expected);
	return compacted !== expected && sameJournalJson(actual, compacted);
}

function getSystemMessage(entry: FileEntry): SystemMessage | undefined {
	const message =
		entry?.type === "message" ? entry.message : entry?.type === "compaction" ? entry.systemMessage : undefined;
	// Journal loading tolerates legacy or malformed records, but don't use them as reference sources.
	return message?.role === "system" && (typeof message.content === "string" || Array.isArray(message.content))
		? message
		: undefined;
}

function withoutRedundantTruncationContent(entry: FileEntry): FileEntry {
	if (entry?.type !== "message" || entry.message?.role !== "toolResult") return entry;
	const { content, details } = entry.message;
	if (!isJsonObject(details)) return entry;
	const { truncation } = details;
	if (!isJsonObject(truncation) || typeof truncation.content !== "string") return entry;
	const truncatedText = truncation.content;
	if (
		!Array.isArray(content) ||
		!content.some(
			(block) => block?.type === "text" && typeof block.text === "string" && block.text.includes(truncatedText),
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

/** Compare parsed journal JSON in serialization order without re-encoding its strings. */
export function sameJournalJson(actual: unknown, expected: unknown, skipRootKey?: string): boolean {
	const stack: Array<{
		actual: Record<string, unknown>;
		expected: Record<string, unknown>;
		keys: Iterator<string | number>;
	}> = [];
	while (true) {
		// JSON.stringify normalizes overflowing parsed numbers and signed zero.
		if (typeof actual === "number" && !Number.isFinite(actual)) actual = null;
		if (typeof expected === "number" && !Number.isFinite(expected)) expected = null;
		if (actual !== expected) {
			if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object")
				return false;
			if (Array.isArray(actual) !== Array.isArray(expected)) return false;
			let keys: Iterator<string | number>;
			if (Array.isArray(actual)) {
				if (actual.length !== (expected as unknown[]).length) return false;
				keys = actual.keys();
			} else {
				const actualKeys = Object.keys(actual);
				const expectedKeys = Object.keys(expected);
				const expectedRecord = expected as Record<string, unknown>;
				const skipKey = stack.length === 0 ? skipRootKey : undefined;
				let ai = 0;
				for (const key of expectedKeys) {
					if (key === skipKey || expectedRecord[key] === undefined) continue;
					if (skipKey !== undefined && actualKeys[ai] === skipKey) ai++;
					if (actualKeys[ai++] !== key) return false;
				}
				if (skipKey !== undefined && actualKeys[ai] === skipKey) ai++;
				if (ai !== actualKeys.length) return false;
				keys = skipKey === undefined ? actualKeys.values() : actualKeys.filter((key) => key !== skipKey).values();
			}
			stack.push({
				actual: actual as Record<string, unknown>,
				expected: expected as Record<string, unknown>,
				keys,
			});
		}
		while (true) {
			const frame = stack.at(-1);
			if (!frame) return true;
			const key = frame.keys.next();
			if (key.done) {
				stack.pop();
				continue;
			}
			actual = frame.actual[key.value];
			expected = frame.expected[key.value];
			break;
		}
	}
}
