// Pure swarm summary helpers shared by `rows/swarm-row.tsx` and unit tests: status counts and shared root error
// deduplication across failed children in a collapsed swarm batch.

import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";

/** Normalized tile status within a swarm summary strip. */
export type SwarmStatus = "running" | "done" | "failed" | "stopped";

/** One child entry in the swarm summary strip and its expandable tile grid. */
export type SwarmTile = {
	readonly key: string;
	readonly name: string;
	readonly status: SwarmStatus;
	readonly model?: string | undefined;
	readonly meta?: string | undefined;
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
