// Pure swarm summary helpers shared by `rows/swarm-row.tsx` and unit tests: status counts, shared root error
// deduplication across failed children, and spawn tile projection from `CardArgs` / `subject` / `SubagentRow`.

import { NO_TIME } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import type { CardArgs } from "./contract.web.ts";

/** Live subagent rows indexed by conversation key and active name. */
export type SubagentIndex = {
	readonly byConversation: ReadonlyMap<string, SubagentRow>;
	readonly byName: ReadonlyMap<string, SubagentRow>;
};

/** Normalized tile status within a swarm summary strip. */
export type SwarmStatus = "running" | "done" | "failed" | "stopped";

/** One child entry in the swarm summary strip and its expandable tile grid. */
export type SwarmTile = {
	readonly key: string;
	readonly name: string;
	readonly status: SwarmStatus;
	readonly model?: string | undefined;
	readonly meta?: string | undefined;
	readonly startedAt?: number | undefined;
	readonly error?: string | undefined;
	readonly conversation?: ConversationKey | undefined;
	readonly step?: string | undefined;
	readonly reportText?: string | undefined;
};

/** Counts of children by semantic status within one swarm. */
export type SwarmCounts = {
	readonly running: number;
	readonly done: number;
	readonly failed: number;
	readonly stopped: number;
};

/** Shared root error shared by `>= 2` failed children in a swarm. */
export type SharedSwarmError = {
	readonly count: number;
	readonly reason: string;
};

/** Normalizes a failure string (stripping optional `"Failed: <code>. "` prefix) for deduplicating shared errors. */
export function normalizeSwarmError(raw: string): string {
	const firstLine = raw.trim().split(/\r?\n/u)[0]?.trim() ?? "";
	if (firstLine === "") {
		return "";
	}
	const withoutPrefix = firstLine.replace(/^Failed:\s*[a-z0-9_-]+\.\s*/iu, "").trim();
	return withoutPrefix.length > 0 ? withoutPrefix : firstLine;
}

/** Counts children by status and finds the top shared root error when `>= 2` failed children share the same reason. */
export function summarizeSwarm(tiles: readonly SwarmTile[]): {
	readonly counts: SwarmCounts;
	readonly sharedError: SharedSwarmError | undefined;
} {
	let running = 0;
	let done = 0;
	let failed = 0;
	let stopped = 0;
	const errors = new Map<string, { count: number; sample: string }>();
	for (const tile of tiles) {
		switch (tile.status) {
			case "running":
				running++;
				break;
			case "done":
				done++;
				break;
			case "failed": {
				failed++;
				const normalized = tile.error === undefined ? "" : normalizeSwarmError(tile.error);
				if (normalized !== "") {
					const bucket = normalized.toLowerCase();
					const held = errors.get(bucket);
					if (held === undefined) {
						errors.set(bucket, { count: 1, sample: normalized });
					} else {
						held.count++;
					}
				}
				break;
			}
			case "stopped":
				stopped++;
				break;
		}
	}
	let sharedError: SharedSwarmError | undefined;
	for (const entry of errors.values()) {
		if (entry.count >= 2 && (sharedError === undefined || entry.count > sharedError.count)) {
			sharedError = { count: entry.count, reason: entry.sample };
		}
	}
	return { counts: { running, done, failed, stopped }, sharedError };
}

/** Extracts a non-empty string field from an untrusted JSON value (tool arguments, subject, or details). */
export function readString(value: unknown, key: string): string | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (descriptor === undefined || typeof descriptor.value !== "string") {
		return undefined;
	}
	const trimmed = descriptor.value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Extracts a finite number property from an untrusted JSON value. */
export function readNumber(value: unknown, key: string): number | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (descriptor === undefined || typeof descriptor.value !== "number" || !Number.isFinite(descriptor.value)) {
		return undefined;
	}
	return descriptor.value;
}

/** Formats a millisecond duration compactly (`450ms`, `14s`, `2m 5s`). */
export function formatElapsedMs(ms: number): string | undefined {
	if (!Number.isFinite(ms) || ms < 0) {
		return undefined;
	}
	if (ms < 1000) {
		return `${Math.round(ms)}ms`;
	}
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes === 0) {
		return `${seconds}s`;
	}
	return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Extracts a string field from cut compact JSON arguments (code mode truncates long call args for display). */
const CUT_NAME_RE = /"name":"([^"\\]*)"/;
const CUT_MODEL_RE = /"model":"([^"\\]*)"/;

/** Unpacks `name` or `model` from a `CardArgs` wrapper (both parsed object and cut compact JSON). */
function readCardArg(args: CardArgs, key: "name" | "model"): string | undefined {
	if (args.kind === "object") {
		return readString(args.value, key);
	}
	const raw = (key === "name" ? CUT_NAME_RE : CUT_MODEL_RE).exec(args.text)?.[1]?.trim();
	return raw !== undefined && raw.length > 0 ? raw : undefined;
}

/** Maps a live `SubagentRow` run state to a swarm tile status + optional error message (matching `agents.ts#groupOf`). */
function subagentRunStatus(row: SubagentRow): { readonly status: SwarmStatus; readonly error?: string | undefined } {
	switch (row.run.kind) {
		case "busy":
			return { status: "running" };
		case "failed":
			return { status: "failed", error: row.run.detail ?? row.run.reason };
		case "stopped":
			return { status: "stopped" };
		case "idle":
			return { status: row.lastActivityAt === NO_TIME ? "running" : "done" };
	}
}

/** Resolves status and error from a spawn call's status and optional live subagent row. */
function resolveSpawnState(
	callStatusValue: string,
	callError: string | undefined,
	details: unknown,
	live: SubagentRow | undefined,
): { readonly status: SwarmStatus; readonly error?: string | undefined } {
	if (callStatusValue === "error" || callStatusValue === "interrupted") {
		return { status: "failed", error: callError ?? readString(details, "error") };
	}
	if (callStatusValue === "aborted" || callStatusValue === "cancelled") {
		return { status: "stopped" };
	}
	if (callStatusValue === "running" || callStatusValue === "pending" || callStatusValue === "parked") {
		return { status: "running" };
	}
	if (live !== undefined) {
		return subagentRunStatus(live);
	}
	return { status: "done" };
}

/** Resolves elapsed timing for a spawn tile: live `startedAt` while busy, else static settled `meta`. */
function spawnTiming(
	durationMs: number | undefined,
	details: unknown,
	live: SubagentRow | undefined,
): { readonly meta?: string | undefined; readonly startedAt?: number | undefined } {
	if (live !== undefined && live.run.kind === "busy" && live.run.work !== undefined) {
		return { startedAt: live.run.work.startedAt };
	}
	const known = durationMs ?? readNumber(details, "durationMs") ?? readNumber(details, "elapsedMs");
	return known === undefined ? {} : { meta: formatElapsedMs(known) };
}

/** Input to `spawnTile` for building a swarm tile from a direct or nested spawn call. */
export type SpawnTileInput = {
	readonly key: string;
	readonly args: CardArgs;
	readonly details?: unknown;
	readonly subject?: unknown;
	readonly durationMs?: number | undefined;
	readonly callStatusValue: string;
	readonly callError?: string | undefined;
	readonly step: string;
	readonly index: SubagentIndex;
};

/** Resolves the live `SubagentRow` by explicit conversation key (no name fallback when a key is present). */
function lookupSubagent(
	index: SubagentIndex,
	rawConversation: string | undefined,
	rawName: string | undefined,
): SubagentRow | undefined {
	if (rawConversation !== undefined) {
		return index.byConversation.get(rawConversation);
	}
	if (rawName !== undefined) {
		return index.byName.get(rawName);
	}
	return undefined;
}

/** Type guard accepting a non-empty wire conversation key at the untrusted JSON boundary. */
function isConversationKey(value: string): value is ConversationKey {
	return value.length > 0;
}

/** Maps a settled or live spawn tool call + optional live subagent row to a `SwarmTile`. */
export function spawnTile(input: SpawnTileInput): SwarmTile {
	const { key, args, details, subject, durationMs, callStatusValue, callError, step, index } = input;
	const rawConversation = readString(subject, "conversation") ?? readString(details, "conversation");
	const rawName = readCardArg(args, "name") ?? readString(details, "name");
	const live = lookupSubagent(index, rawConversation, rawName);
	const name = live?.name ?? rawName ?? key;
	const model = live?.model?.model ?? readCardArg(args, "model");
	const { status, error } = resolveSpawnState(callStatusValue, callError, details, live);
	const { meta, startedAt } = spawnTiming(durationMs, details, live);
	const conversation =
		rawConversation !== undefined && isConversationKey(rawConversation) ? rawConversation : live?.conversation;
	return {
		key,
		name,
		status,
		model,
		meta,
		startedAt,
		error,
		conversation,
		step,
	};
}
