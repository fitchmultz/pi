import type { Usage } from "@earendil-works/pi-ai/compat";
import { arr, bool, compile, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { SessionEntry } from "./session-manager.ts";
import { combineUsage, getUsageRows } from "./usage-totals.ts";

export interface SessionUsageRow {
	/** Provider ID, or empty string when unattributed (grouped under "Tools/summaries"). */
	provider: string;
	/** Model ID, or empty string when unattributed. */
	model: string;
	/** Aggregated Pi `Usage` across this provider/model in this source. */
	usage: Usage;
}

export interface SessionUsageSource {
	/** Stable source identifier (e.g. "subagents"). */
	id: string;
	/** Human-readable section label (e.g. "Subagents"). */
	label: string;
	/** Per-provider/model aggregated usage rows. Totals are derived by summing these rows. */
	rows: readonly SessionUsageRow[];
	/** Optional total run/item count for display (e.g. 44). */
	runs?: number;
	/** Optional currently-active count for display (e.g. 1). */
	activeRuns?: number;
	/** True when accounting is partial/in-progress (active runs, unreadable files, etc.). */
	partial?: boolean;
	/** Concise qualifier rendered beside the source label (e.g. "44 runs, 1 active"). */
	note?: string;
}

/** Asks each extension for external model usage owned by this session outside its own journal. Handlers must not mutate state. */
export interface SessionUsageEvent {
	type: "session_usage";
}

export interface SessionUsageEventResult {
	sources: readonly SessionUsageSource[];
}

export interface SessionUsageReport {
	local: {
		usage: Usage;
		rows: readonly SessionUsageRow[];
	};
	sources: readonly SessionUsageSource[];
	total: Usage;
	incomplete: boolean;
	errors: readonly string[];
}

const amount = num({ minimum: 0 });
const count = int({ minimum: 0 });
const components = { input: amount, output: amount, cacheRead: amount, cacheWrite: amount };
const usage = obj({
	...components,
	totalTokens: amount,
	cacheWrite1h: opt(amount),
	cacheWrite12h: opt(amount),
	reasoning: opt(amount),
	imageOutput: opt(amount),
	inputTokensByModality: opt(
		obj({
			text: opt(amount),
			image: opt(amount),
			audio: opt(amount),
			video: opt(amount),
			document: opt(amount),
		}),
	),
	cost: obj({ ...components, total: amount, totalFromProvider: opt(bool()) }),
});
const resultSchema = compile(
	obj({
		sources: arr(
			obj({
				id: str({ minLength: 1 }),
				label: str({ minLength: 1 }),
				rows: arr(obj({ provider: str(), model: str(), usage })),
				runs: opt(count),
				activeRuns: opt(count),
				partial: opt(bool()),
				note: opt(str()),
			}),
		),
	}),
);

/** Snapshot a handler's contribution before another handler or a later render can observe a mutation. */
export function parseSessionUsage(value: unknown): readonly SessionUsageSource[] {
	if (value === undefined) {
		return [];
	}
	const result = resultSchema.validate(structuredClone(value));
	if (!result.ok) {
		const error = result.errors[0];
		throw new Error(`Invalid session_usage result at ${error.path === "" ? "/" : error.path}: ${error.message}`);
	}
	return result.value.sources;
}

/** Start with the first real usage so an empty subtotal cannot erase provider-reported billing. */
export function sumUsageRows(rows: readonly SessionUsageRow[]): Usage {
	let total: Usage | undefined;
	for (const row of rows) {
		total = total === undefined ? row.usage : combineUsage(total, row.usage);
	}
	return (
		total ?? {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}
	);
}

/** A fresh collection or a previous report whose journal subtotal needs refreshing. */
export type CollectedSessionUsage = Pick<SessionUsageReport, "sources" | "errors"> & { incomplete?: boolean };

/** Derive both subtotals from the same journal snapshot after contributors have answered. */
export function sessionUsageReport(
	entries: readonly SessionEntry[],
	{ sources, errors, incomplete = false }: CollectedSessionUsage,
): SessionUsageReport {
	const rows = getUsageRows(entries);
	return {
		local: { usage: sumUsageRows(rows), rows },
		sources,
		total: sumUsageRows([...rows, ...sources.flatMap((source) => source.rows)]),
		incomplete: incomplete || errors.length > 0 || sources.some((source) => source.partial === true),
		errors,
	};
}
