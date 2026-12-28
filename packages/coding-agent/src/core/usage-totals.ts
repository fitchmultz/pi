import type { Usage } from "@earendil-works/pi-ai/compat";
import type { SessionEntry } from "./session-manager.ts";
import type { SessionUsageRow } from "./session-usage.ts";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export function createUsageTotals(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
	};
}

export function addUsageToTotals(totals: UsageTotals, usage: Usage): void {
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	totals.cost += usage.cost.total;
}

function combineInputTokensByModality(
	first: Usage["inputTokensByModality"],
	second: Usage["inputTokensByModality"],
): Usage["inputTokensByModality"] {
	if (first === undefined && second === undefined) return undefined;
	const combined: NonNullable<Usage["inputTokensByModality"]> = {};
	for (const source of [first, second]) {
		if (source === undefined) continue;
		for (const [modality, count] of Object.entries(source) as [
			keyof NonNullable<Usage["inputTokensByModality"]>,
			number | undefined,
		][]) {
			if (count === undefined) continue;
			const previous = Object.hasOwn(combined, modality) ? (combined[modality] ?? 0) : 0;
			combined[modality] = previous + count;
		}
	}
	return Object.keys(combined).length > 0 ? combined : undefined;
}

/** Sum of two usages, keeping the optional token splits when either side reports them. */
export function combineUsage(first: Usage, second: Usage): Usage {
	const inputTokensByModality = combineInputTokensByModality(
		first.inputTokensByModality,
		second.inputTokensByModality,
	);
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
			: {}),
		...(first.cacheWrite12h !== undefined || second.cacheWrite12h !== undefined
			? { cacheWrite12h: (first.cacheWrite12h ?? 0) + (second.cacheWrite12h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
			: {}),
		...(first.imageOutput !== undefined || second.imageOutput !== undefined
			? { imageOutput: (first.imageOutput ?? 0) + (second.imageOutput ?? 0) }
			: {}),
		...(inputTokensByModality !== undefined ? { inputTokensByModality } : {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
			// A sum is provider-reported only when every part is.
			totalFromProvider: first.cost.totalFromProvider === true && second.cost.totalFromProvider === true,
		},
	};
}

export interface UsageCostBreakdownEntry {
	key: string;
	cost: number;
	tokens: number;
}

/** Aggregate all branches, keeping unattributed usage separate from model spend. */
export function getUsageRows(entries: readonly SessionEntry[]): SessionUsageRow[] {
	const rows = new Map<string, SessionUsageRow>();

	for (const entry of entries) {
		let provider = "";
		let model = "";
		let usage: Usage | undefined;
		if (entry.type === "message" && entry.message.role === "assistant") {
			provider = entry.message.provider;
			model = entry.message.responseModel ?? entry.message.model;
			usage = entry.message.usage;
		} else if (entry.type === "usage") {
			provider = entry.provider;
			model = entry.model;
			usage = entry.usage;
		} else if (entry.type === "message" && entry.message.role === "toolResult") {
			usage = entry.message.usage;
		} else if (entry.type === "branch_summary" || entry.type === "compaction") {
			usage = entry.usage;
		}
		if (!usage) continue;
		const key = `${provider.length}:${provider}${model}`;
		const row = rows.get(key);
		if (row) row.usage = combineUsage(row.usage, usage);
		else rows.set(key, { provider, model, usage: structuredClone(usage) });
	}
	return [...rows.values()];
}

export function usageCostBreakdown(rows: readonly SessionUsageRow[]): UsageCostBreakdownEntry[] {
	// Provider and model IDs can both contain slashes. Coalesce identical display labels as before.
	const byLabel = new Map<string, Usage>();
	for (const { provider, model, usage } of rows) {
		const key = provider || model ? `${provider}/${model}` : "Tools/summaries";
		const previous = byLabel.get(key);
		byLabel.set(key, previous ? combineUsage(previous, usage) : usage);
	}
	return Array.from(byLabel, ([key, usage]) => ({
		key,
		cost: usage.cost.total,
		tokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
	}))
		.filter((entry) => entry.cost > 0 || entry.tokens > 0)
		.sort((a, b) => b.cost - a.cost);
}

/** Group model-attributed usage by model and all other usage into a separate bucket. */
export function getUsageCostBreakdown(entries: SessionEntry[]): UsageCostBreakdownEntry[] {
	return usageCostBreakdown(getUsageRows(entries));
}
