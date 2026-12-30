// Pure report-entry helpers shared by Swarm Summary Strip rows.

import { drawnInput } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { saidOf, sentAtOf, textOf } from "../content.ts";
import type { messages } from "../messages.ts";
import { readNumber, type SubagentIndex, type SwarmStatus, type SwarmTile } from "../swarm-summary.ts";

/** Extracts an object property from an untrusted JSON value. */
function readObject(value: unknown, key: string): object | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	const raw: unknown = descriptor?.value;
	if (typeof raw !== "object" || raw === null) {
		return undefined;
	}
	return raw;
}

/** Extracts total tokens from a usage object (`totalTokens` or sum of input/output/cache counts). */
function readUsageTokens(usage: object): number | undefined {
	const total = readNumber(usage, "totalTokens");
	if (total !== undefined) {
		return total;
	}
	const input = readNumber(usage, "input");
	const output = readNumber(usage, "output");
	if (input === undefined && output === undefined) {
		return undefined;
	}
	const cacheRead = readNumber(usage, "cacheRead") ?? 0;
	const cacheWrite = readNumber(usage, "cacheWrite") ?? 0;
	return (input ?? 0) + (output ?? 0) + cacheRead + cacheWrite;
}

/** Joins two optional metadata segments with a middle dot. */
function joinMeta(first: string | undefined, second: string | undefined): string | undefined {
	if (first === undefined) {
		return second;
	}
	if (second === undefined) {
		return first;
	}
	return `${first} · ${second}`;
}

/** Extracts compact usage metadata (tokens and/or dollar cost) from a report entry's `usage` payload when present. */
function formatReportUsage(entry: EntryRecord, t: ReturnType<typeof messages.in>): string | undefined {
	const payload = drawnInput(entry)?.data ?? entry.data;
	const usage = readObject(payload, "usage");
	if (usage === undefined) {
		return undefined;
	}
	const totalTokens = readUsageTokens(usage);
	const costObj = readObject(usage, "cost");
	const costTotal = readNumber(usage, "cost") ?? (costObj === undefined ? undefined : readNumber(costObj, "total"));
	const parts: string[] = [];
	if (totalTokens !== undefined && totalTokens > 0) {
		parts.push(`${t("tokenCount", totalTokens)} tok`);
	}
	if (costTotal !== undefined && costTotal > 0) {
		parts.push(t("money", costTotal));
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Maps a subagent report outcome to its `SwarmStatus`. */
export function reportOutcomeStatus(outcome: string | undefined): SwarmStatus {
	if (outcome === "failed") {
		return "failed";
	}
	if (outcome === "stopped") {
		return "stopped";
	}
	return "done";
}

/** Formats an optional entry timestamp safely, returning `undefined` for missing or non-finite values. */
function formatEntrySent(entry: EntryRecord, formatSent: (at: number) => string): string | undefined {
	const sentAt = sentAtOf(entry);
	if (sentAt === undefined || !Number.isFinite(sentAt)) {
		return undefined;
	}
	return formatSent(sentAt);
}

/** Extracts the subagent author metadata from a standard or plugin-drawn input entry. */
function reportSubagentAuthor(entry: EntryRecord, fallbackAuthor: ReturnType<typeof saidOf>["author"]) {
	const author = drawnInput(entry)?.author ?? fallbackAuthor;
	return author?.kind === "subagent" ? author : undefined;
}

/** Maps a subagent report entry (standard or plugin-drawn input) into a `SwarmTile`. */
export function reportTile(
	entry: EntryRecord,
	index: SubagentIndex,
	t: ReturnType<typeof messages.in>,
	formatSent: (at: number) => string,
): SwarmTile {
	const said = saidOf(entry, entry.model?.[0]?.content);
	const subagentAuthor = reportSubagentAuthor(entry, said.author);
	const text = textOf(said.content);
	const conversation = subagentAuthor?.conversation;
	const live = conversation === undefined ? undefined : index.byConversation.get(conversation);
	const status = reportOutcomeStatus(subagentAuthor?.outcome);
	const meta = joinMeta(formatReportUsage(entry, t), formatEntrySent(entry, formatSent));
	return {
		key: String(entry.id),
		name: live?.name ?? subagentAuthor?.name ?? t("anAgent"),
		status,
		model: live?.model?.model,
		meta,
		error: status === "failed" ? text : undefined,
		conversation,
		reportText: text,
	};
}
