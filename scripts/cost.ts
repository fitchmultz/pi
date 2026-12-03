#!/usr/bin/env node

import { globSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Usage } from "../packages/ai/src/types.ts";
import { getSessionsDir } from "../packages/coding-agent/src/config.ts";
import { pathsEqual, resolvePath } from "../packages/coding-agent/src/utils/paths.ts";

const tokenFields = ["input", "output", "cacheRead", "cacheWrite"] as const;
const costFields = [...tokenFields, "total"] as const;
const legacyChildJournal = /^--[^/]*--\/[^/]+\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/run-\d+\//;
type TokenCounts = Pick<Usage, (typeof tokenFields)[number]>;
type Cost = Pick<Usage["cost"], (typeof costFields)[number]>;

interface Totals {
	requests: number;
	tokens: TokenCounts;
	cost: Cost;
	timedRequests: number;
	timedOutputTokens: number;
	durationMs: number;
}

interface Group {
	total: Totals;
	providers: Map<string, { total: Totals; models: Map<string, Totals> }>;
}

const notes = {
	cost: "Recorded API-equivalent model cost in USD (catalog estimates or provider-reported API totals), not subscription billing.",
	requests: "One request per recorded usage entry; an entry can summarize multiple calls.",
	responseRate:
		"End-to-end output tok/s uses only entries with a recorded response duration. It includes time to first token and is not decode-only throughput.",
};

async function main() {
	const { values } = parseArgs({
		options: {
			dir: { type: "string", short: "d" },
			days: { type: "string", short: "n", default: "7" },
			"no-subagents": { type: "boolean" },
			"by-model": { type: "boolean" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.log(`Usage: cost.ts [options]
  -d, --dir <path>   Only journals for this working directory (default: all)
  -n, --days <num>   Since local midnight this many days ago (default: 7; group by UTC date)
      --no-subagents Exclude current and legacy child-run journals
      --by-model     Show provider/model rows instead of provider rows in text
      --json         Output JSON with daily, provider, and model totals
  -h, --help         Show this help`);
		return;
	}

	const days = Number(values.days);
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - days);
	cutoff.setHours(0, 0, 0, 0);
	if (!Number.isInteger(days) || days < 1 || !Number.isFinite(cutoff.getTime())) {
		throw new Error("--days must be a positive integer in the supported date range");
	}

	const cwd = values.dir === undefined ? null : resolvePath(values.dir);
	const sessionsDir = resolvePath(getSessionsDir());
	const includeSubagents = !values["no-subagents"];
	const cutoffMs = cutoff.getTime();
	const files = globSync("**/*.jsonl", {
		cwd: sessionsDir,
		exclude: includeSubagents ? undefined : ["agent-runs", "subagent-runs"],
	})
		// pi-subagents 0.49 stored child runs beside the parent journal, in <parent-stem>/<run-id>/run-N.
		.filter((path) => includeSubagents || !legacyChildJournal.test(path))
		.map((path) => join(sessionsDir, path));
	const scope = cwd === null ? undefined : createScope(cwd, files, cutoffMs);
	const all = createGroup();
	const byDay = new Map<string, Group>();
	const seen = new Set<string>();
	for (const path of files) {
		const stat = statSync(path, { throwIfNoEntry: false });
		if (!stat?.isFile() || stat.mtimeMs < cutoffMs) continue;
		for await (const record of journalUsage(path, cutoffMs, scope)) {
			// /fork, /clone, and fork-context child runs preserve IDs and timestamps of copied entries.
			// IDs are journal-local, so include the timestamp and entry type in the key.
			if (record.key !== undefined) {
				if (seen.has(record.key)) continue;
				seen.add(record.key);
			}
			collect(all, record);
			collect(getOrCreate(byDay, record.day, createGroup), record);
		}
	}

	const report = {
		cwd,
		cutoff: cutoff.toISOString(),
		includeSubagents,
		...summarizeGroup(all),
		days: [...byDay]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([day, group]) => ({ day, ...summarizeGroup(group) })),
		notes,
	};
	if (values.json) console.log(JSON.stringify(report, null, 2));
	else printReport(report, values["by-model"] ?? false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function hasNumbers<K extends string>(value: unknown, fields: readonly K[]): value is Record<K, number> {
	return isRecord(value) && fields.every((field) => typeof value[field] === "number" && Number.isFinite(value[field]));
}

function parseLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		// A journal can end with a partial line while Pi is writing to it.
		return undefined;
	}
}

function readUsage(entry: unknown, cutoffMs: number) {
	if (!isRecord(entry) || typeof entry.timestamp !== "string") return;
	const time = Date.parse(entry.timestamp);
	if (!Number.isFinite(time) || time < cutoffMs) return;

	const source = entry.type === "message" ? entry.message : entry;
	if (!isRecord(source)) return;
	const assistant = entry.type === "message" && source.role === "assistant";
	const attributed = assistant || entry.type === "usage";
	if (
		!attributed &&
		entry.type !== "compaction" &&
		entry.type !== "branch_summary" &&
		!(entry.type === "message" && source.role === "toolResult")
	)
		return;
	const { provider, model, responseModel, usage } = source;
	const durationMs = attributed ? source.durationMs : undefined; // Tool execution time is not model response time.
	if (!isRecord(usage)) return;
	const { cost } = usage;
	if (!hasNumbers(usage, tokenFields) || !hasNumbers(cost, costFields)) return;

	return {
		key: typeof entry.id === "string" ? `${entry.type}:${entry.timestamp}:${entry.id}` : undefined,
		time,
		day: new Date(time).toISOString().slice(0, 10),
		provider: attributed && typeof provider === "string" && provider ? provider : "Tools/summaries",
		model:
			assistant && typeof responseModel === "string"
				? responseModel
				: attributed && typeof model === "string"
					? model
					: "",
		usage,
		cost,
		durationMs:
			typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : undefined,
	};
}

type UsageRecord = NonNullable<ReturnType<typeof readUsage>>;

function createScope(cwd: string, files: string[], cutoffMs: number) {
	const scanned = new Set(files);
	const parentKeys = new Map<string, Set<string>>();
	return {
		cwd,
		async getParentKeys(parentSession: string) {
			const path = resolvePath(parentSession);
			// Only consult journals in the requested scan, not arbitrary paths embedded in a journal.
			if (!scanned.has(path)) return;
			let keys = parentKeys.get(path);
			if (!keys) {
				keys = new Set<string>();
				for await (const record of journalUsage(path, cutoffMs)) {
					if (record.key !== undefined) keys.add(record.key);
				}
				parentKeys.set(path, keys);
			}
			return keys;
		},
	};
}

async function* journalUsage(
	path: string,
	cutoffMs: number,
	scope?: ReturnType<typeof createScope>,
): AsyncGenerator<UsageRecord> {
	const file = await open(path);
	try {
		let header = true;
		let inherited: Set<string> | undefined;
		let forkTime: number | undefined;
		for await (const line of file.readLines()) {
			const entry = parseLine(line);
			if (header) {
				if (!isRecord(entry) || entry.type !== "session") return;
				if (scope) {
					if (typeof entry.cwd !== "string" || !pathsEqual(entry.cwd, scope.cwd)) return;
					if (typeof entry.parentSession === "string") {
						inherited = await scope.getParentKeys(entry.parentSession);
						if (!inherited && typeof entry.timestamp === "string") forkTime = Date.parse(entry.timestamp);
					}
				}
				header = false;
				continue;
			}
			const usage = readUsage(entry, cutoffMs);
			if (!usage || (usage.key !== undefined && inherited?.has(usage.key))) continue;
			// Without the source journal, entries known to predate the fork cannot be attributed to this cwd.
			if (forkTime !== undefined && usage.time < forkTime) continue;
			yield usage;
		}
	} finally {
		await file.close();
	}
}

function createTotals(): Totals {
	return {
		requests: 0,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		timedRequests: 0,
		timedOutputTokens: 0,
		durationMs: 0,
	};
}

function createGroup(): Group {
	return { total: createTotals(), providers: new Map() };
}

function getOrCreate<T>(map: Map<string, T>, key: string, create: () => T): T {
	let entry = map.get(key);
	if (entry === undefined) {
		entry = create();
		map.set(key, entry);
	}
	return entry;
}

function collect(group: Group, record: UsageRecord) {
	const provider = getOrCreate(group.providers, record.provider, () => ({ total: createTotals(), models: new Map() }));
	const model = getOrCreate(provider.models, record.model, createTotals);
	for (const totals of [group.total, provider.total, model]) {
		totals.requests++;
		for (const field of tokenFields) totals.tokens[field] += record.usage[field];
		for (const field of costFields) totals.cost[field] += record.cost[field];
		if (record.durationMs !== undefined) {
			totals.timedRequests++;
			totals.timedOutputTokens += record.usage.output;
			totals.durationMs += record.durationMs;
		}
	}
}

function summarize(totals: Totals) {
	const { tokens, timedOutputTokens, durationMs, ...rest } = totals;
	const promptTokens = tokens.input + tokens.cacheRead + tokens.cacheWrite;
	return {
		...rest,
		tokens,
		cacheHitPercent: promptTokens > 0 ? (100 * tokens.cacheRead) / promptTokens : null,
		endToEndOutputTokensPerSecond: durationMs > 0 ? (1000 * timedOutputTokens) / durationMs : null,
	};
}

function summarizeGroup(group: Group) {
	return {
		total: summarize(group.total),
		providers: [...group.providers.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([provider, { total, models }]) => ({
				provider,
				...summarize(total),
				models: [...models.entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([model, totals]) => ({ model, ...summarize(totals) })),
			})),
	};
}

function formatTotals(totals: ReturnType<typeof summarize>): string {
	const { cost, tokens, requests, cacheHitPercent, timedRequests, endToEndOutputTokensPerSecond } = totals;
	const usd = (value: number) => `$${value.toFixed(4)}`;
	const count = (value: number) => value.toLocaleString("en-US");
	const labels = ["in", "out", "cache read", "cache write"];
	const parts = tokenFields.map((field, i) => `${labels[i]} ${count(tokens[field])} / ${usd(cost[field])}`);
	const hit = cacheHitPercent === null ? "n/a" : `${cacheHitPercent.toFixed(1)}%`;
	const rate = endToEndOutputTokensPerSecond === null ? "n/a" : endToEndOutputTokensPerSecond.toFixed(1);
	return `${usd(cost.total)} | ${count(requests)} requests | ${parts.join(", ")} | cache hit ${hit} | end-to-end output tok/s: ${rate} (${count(timedRequests)} timed)`;
}

type GroupSummary = ReturnType<typeof summarizeGroup>;
interface Report extends GroupSummary {
	cwd: string | null;
	cutoff: string;
	days: (GroupSummary & { day: string })[];
}

function printReport(report: Report, byModel: boolean) {
	const printRows = (group: GroupSummary) => {
		for (const provider of group.providers) {
			const name = provider.provider || "Unattributed";
			if (byModel) {
				for (const model of provider.models) {
					console.log(`  ${model.model ? `${name}/${model.model}` : name}: ${formatTotals(model)}`);
				}
			} else {
				console.log(`  ${name}: ${formatTotals(provider)}`);
			}
		}
	};

	console.log(`Usage for ${report.cwd ?? "all working directories"} since ${report.cutoff} (UTC dates)`);
	for (const note of Object.values(notes)) console.log(note);
	for (const day of report.days) {
		console.log(`\n${day.day}`);
		printRows(day);
		console.log(`  Day total: ${formatTotals(day.total)}`);
	}
	if (report.total.requests === 0) console.log("\nNo usage recorded in this period.");
	else {
		console.log(`\nTOTALS BY ${byModel ? "MODEL" : "PROVIDER"}`);
		printRows(report);
		console.log(`  GRAND TOTAL: ${formatTotals(report.total)}`);
	}
}

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
