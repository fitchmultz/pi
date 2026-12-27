import type { FileEntry } from "./session-manager.ts";

/** JSONL records and JSON envelope members are object values; primitives, null and arrays are malformed. */
export function isJournalRecord(value: unknown): value is FileEntry {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJournalRecord(text: string): FileEntry | undefined {
	if (text.trim() === "") {
		return undefined;
	}
	const value: unknown = JSON.parse(text);
	return isJournalRecord(value) ? value : undefined;
}
