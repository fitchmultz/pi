// The figures below the composer: context from the worker's measurement, cache and spend from committed usage.

import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ContextUsage, Spend } from "@earendil-works/pi-roam/v1/sessions";
import type { AssistantMessage, TranscriptItem } from "@earendil-works/pi-roam/v1/web";
import type { CompactionPolicySnapshot } from "./live-store.ts";

/**
 * Effective context compaction thresholds derived from Durable's exact formula (`generation.ts`):
 * blocking compaction / rollover triggers above `usable = contextWindow - reserveTokens` (i.e. at `usable + 1`),
 * and background compaction triggers above `usable - backgroundTokens` when `backgroundTokens > 0`.
 */
export type ContextThresholds = {
	readonly usable: number;
	readonly rolloverAt: number;
	readonly backgroundAt: number | undefined;
};

/**
 * Computes rollover and background compaction thresholds for context window `size` under resolved `policy`.
 * Returns `undefined` when no policy has been resolved yet, when compaction is disabled, or when the window is unknown.
 */
export function contextThresholds(
	size: number | null | undefined,
	policy: CompactionPolicySnapshot | undefined,
): ContextThresholds | undefined {
	if (size === null || size === undefined || size <= 0 || policy === undefined || !policy.enabled) return undefined;
	const usable = size - policy.reserveTokens;
	if (usable <= 0) return undefined;
	const rolloverAt = usable + 1;
	const background = usable - policy.backgroundTokens;
	const backgroundAt = policy.backgroundTokens > 0 ? Math.max(1, background + 1) : undefined;
	return { usable, rolloverAt, backgroundAt };
}

/**
 * Semantic tone for the context meter: scales against the effective rollover threshold (`thresholds.usable`) when
 * resolved, falling back to honest window share when no compaction policy is active or resolved yet.
 */
export function contextSemantic(
	context: number | undefined,
	size: number | null | undefined,
	thresholds: ContextThresholds | undefined,
): "neutral" | "warning" | "negative" {
	if (context === undefined || size === null || size === undefined || size <= 0) return "neutral";
	if (thresholds !== undefined) {
		const ratio = context / thresholds.usable;
		if (ratio >= 0.95 || context >= thresholds.rolloverAt) return "negative";
		if (ratio >= 0.8 || (thresholds.backgroundAt !== undefined && context >= thresholds.backgroundAt))
			return "warning";
		return "neutral";
	}
	const share = Math.min(context / size, 1);
	return share < 0.8 ? "neutral" : share < 0.95 ? "warning" : "negative";
}

/** One conversation's row of the session's spend. */
export type ConversationSpend = Spend["conversations"][number];

/** Dollars spent, by kind (pi-ai's `Usage["cost"]`). */
type Costs = ConversationSpend["costs"];

/** pi-ai's `Usage`: tokens by kind and their cost in dollars. */
export type Usage = AssistantMessage["usage"];

/** A prompt's tokens by where they came from: read from the cache, written to it, not cached. */
export type Prompt = Pick<Usage, "input" | "cacheRead" | "cacheWrite">;

/** A conversation's spend ledger (Durable's `UsageState`): models' responses and tools' results, summed per key. */
export type UsageLedger = {
	readonly models: Readonly<Record<string, Usage>>;
	readonly tools: Readonly<Record<string, Usage>>;
};

/** Uses the worker's estimate only for the selected provider and model, never while a different pick is applying. */
export function contextTokensFor(
	usage: ContextUsage | null,
	choice: ModelChoice | null | undefined,
): number | undefined {
	if (usage === null || choice === undefined) return undefined;
	if (usage.model === null || choice === null) return usage.model === choice ? usage.tokens : undefined;
	return usage.model.provider === choice.provider && usage.model.model === choice.model ? usage.tokens : undefined;
}

/** Of a usage's prompt, the share read from the cache (0 to 1); `undefined` for a prompt of no tokens. */
export function cacheHitRate(usage: Prompt): number | undefined {
	const prompt = promptOf(usage);
	return prompt === 0 ? undefined : usage.cacheRead / prompt;
}

/** A usage's prompt: its tokens read from the cache, written to it and not cached. */
export function promptOf(usage: Prompt): number {
	return usage.input + usage.cacheRead + usage.cacheWrite;
}

/**
 * The usage of the newest answer the page holds that reported a prompt, across head markers: a compaction changes the
 * context, not what the last request was.
 */
export function newestRequest(items: readonly TranscriptItem[]): Usage | undefined {
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index]!;
		if (item.kind !== "entry") break;
		const answer = item.entry.model?.findLast(
			(message) => message.role === "assistant" && promptOf(message.usage) > 0,
		);
		if (answer?.role === "assistant") return answer.usage;
	}
	return undefined;
}

/** What a conversation's prompts held over its life: its ledger's buckets summed, by where the tokens came from. */
export function promptsOf(ledger: UsageLedger): Prompt {
	let input = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	for (const bucket of [ledger.models, ledger.tools]) {
		for (const usage of Object.values(bucket)) {
			input += usage.input;
			cacheRead += usage.cacheRead;
			cacheWrite += usage.cacheWrite;
		}
	}
	return { input, cacheRead, cacheWrite };
}

/** What the cost's detail shows: dollars by kind, and the newest answer's cost (`undefined`: none). */
export type CostsShown = { readonly costs: Costs; readonly last: number | undefined };

/**
 * What `spend`'s conversations spent together, the newest answer among them (the highest entry) its last: unknown while
 * one's is unknown (its worker found none in what it read back), which may be newer.
 */
export function sessionCostsOf(spend: Spend): CostsShown {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let total = 0;
	let newest: Exclude<ConversationSpend["last"], "unknown"> = null;
	let unknown = false;
	for (const { costs, last } of spend.conversations) {
		input += costs.input;
		output += costs.output;
		cacheRead += costs.cacheRead;
		cacheWrite += costs.cacheWrite;
		total += costs.total;
		if (last === "unknown") unknown = true;
		else if (last !== null && (newest === null || last.entry > newest.entry)) newest = last;
	}
	return { costs: { input, output, cacheRead, cacheWrite, total }, last: unknown ? undefined : newest?.cost };
}

/**
 * `spend`'s conversations in the cost detail's order: the main one first, then the costliest first; those that spent
 * nothing left out.
 */
export function byCost(spend: Spend): readonly ConversationSpend[] {
	return spend.conversations
		.filter((each) => each.costs.total > 0 || each.conversation === spend.main)
		.sort((a, b) =>
			a.conversation === spend.main ? -1 : b.conversation === spend.main ? 1 : b.costs.total - a.costs.total,
		);
}
