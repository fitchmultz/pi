// The figures below the composer, from a conversation's committed state as the page holds it (items, spend ledger),
// and the session's cost from what its worker serves (`SessionSpend`). Committed state only: a streamed token changes
// none of it, so the figures change once per commit, never per token.
//
// The context's size uses Durable's measured usage plus estimates for later messages. Emptied prompts and mentions count as
// the size they say they held. A walk that reaches an earlier page or a gap before a measure or a head marker knows no
// size (it waits until the reader loads further back), never the part held as if it were all. Context edits (Durable's
// `edits`, which the feed leaves out) are not counted: they replace an earlier entry's messages only in the model's
// context, rarely.
//
// These are copies, as neither Durable nor pi-ai loads on the page, and they can drift from their originals:
// - `contextOf` mirrors `estimateContext` (packages/durable/src/harness/compaction.ts), and `contributed` its
//   `EXCLUDED_STOP_REASONS` (packages/durable/src/harness/context.ts);
// - `contextTokens` mirrors `calculateContextTokens`, and `estimate` with its helpers `estimateMessageTokens` and
//   `getSystemMessageText` (packages/ai/src/utils/estimate.ts, packages/ai/src/utils/text.ts).
// `test/conversation-figures.test.ts` pins them to the originals. The clean fix is Durable publishing its measure in
// the conversation's view, which needs Mario's yes (a Durable change).

import type { MediaMetadata, Spend } from "@earendil-works/pi-roam/v1/sessions";
import type { AssistantMessage, EntryRecord, TranscriptItem } from "@earendil-works/pi-roam/v1/web";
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

/** The figures of a conversation's transcript as the page holds it (see the file's head). */
export type TranscriptFigures = {
	/**
	 * The context's size in tokens: 0 before anything was said; `undefined` while what it rests on isn't loaded (an
	 * earlier page or a gap comes before a measure or a head marker).
	 */
	readonly context: number | undefined;
	/** The newest request's usage; `undefined` before the first answer reported one. */
	readonly last: Usage | undefined;
};

/**
 * Active model identity used to filter which prior assistant messages' measured usage and opaque replay signatures
 * apply to the next request (`packages/durable/src/harness/compaction.ts`, `packages/ai/src/utils/estimate.ts`).
 */
export type ActiveModel = {
	readonly model: string;
	readonly provider?: string | undefined;
	readonly api?: string | undefined;
};

/**
 * The figures of a conversation whose transcript holds `items`. When `activeModel` is provided, assistant messages
 * from a different model/provider/API are excluded from measured prompt usage and 4x replay-signature weighting,
 * matching Durable's `estimateContext`.
 */
export function transcriptFigures(items: readonly TranscriptItem[], activeModel?: ActiveModel): TranscriptFigures {
	return { context: contextOf(items, activeModel), last: newestRequest(items) };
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

/** One model message, as entries carry them. */
type Message = NonNullable<EntryRecord["model"]>[number];

/** One context edit that may accompany an entry when carried in the view (`packages/durable/src/types.ts`). */
type EntryEdit = {
	readonly target: number;
	readonly action: "omit" | "replace";
	readonly messages?: readonly Message[];
};

/** Durable leaves these answers out of the model's context (`EXCLUDED_STOP_REASONS`, `harness/context.ts`). */
const EXCLUDED: ReadonlySet<string> = new Set(["aborted", "error", "deferred"]);

/** pi-ai's opaque replay signature weight (`REPLAY_MULTIPLIER`, `packages/ai/src/utils/estimate.ts`). */
const REPLAY_MULTIPLIER = 4;

const NO_MESSAGES: readonly Message[] = [];

/** Whether `message` was generated by `activeModel` (and therefore its measured usage and signatures apply). */
function matchesActiveModel(message: AssistantMessage, activeModel: ActiveModel | undefined): boolean {
	if (activeModel === undefined) return true;
	if (message.model !== activeModel.model) return false;
	if (activeModel.provider !== undefined && message.provider !== activeModel.provider) return false;
	if (activeModel.api !== undefined && message.api !== activeModel.api) return false;
	return true;
}

/**
 * The context's size, walking the entries back from the newest: to the measured answer, else through the head marker
 * and the entries it keeps (a measure from before the head marker no longer describes the context).
 * Mirrors Durable's `estimateContext` (`compaction.ts`), including replay signature weighting (`REPLAY_MULTIPLIER`),
 * active-model eligibility for measured usage and replay signatures, context edits, and provider summary output tokens.
 */
function contextOf(items: readonly TranscriptItem[], activeModel?: ActiveModel): number | undefined {
	const edits = collectEdits(items);
	let after = 0;
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index]!;
		if (item.kind !== "entry") return undefined;
		const messages = contributed(resolvedMessages(item.entry, edits));
		if (item.entry.head !== undefined) {
			const kept = keptOf(items, index, item.entry.head, edits, activeModel);
			if (kept === undefined) return undefined;
			const summary = compactionSummaryTokens(item.entry, messages);
			return after + estimate(messages, activeModel) + summary + kept;
		}
		const measured = messages.findLastIndex(
			(message) =>
				message.role === "assistant" &&
				contextTokens(message.usage) > 0 &&
				matchesActiveModel(message, activeModel),
		);
		if (measured !== -1) {
			const answer = messages[measured] as AssistantMessage;
			return (
				contextTokens(answer.usage) +
				replayTokens(answer, activeModel) * REPLAY_MULTIPLIER +
				estimate(messages.slice(measured + 1), activeModel) +
				after
			);
		}
		after += estimate(messages, activeModel);
	}
	return after;
}

/** Collects context edits carried by entries in the loaded active suffix (newest edit per target wins). */
function collectEdits(items: readonly TranscriptItem[]): ReadonlyMap<number, EntryEdit> | undefined {
	let edits: Map<number, EntryEdit> | undefined;
	for (const item of items) {
		if (item.kind !== "entry") continue;
		const raw = (item.entry as { readonly edits?: readonly EntryEdit[] }).edits;
		if (raw === undefined || raw.length === 0) continue;
		edits ??= new Map<number, EntryEdit>();
		for (const edit of raw) edits.set(edit.target, edit);
	}
	return edits;
}

/** Resolves an entry's messages after applying any matching context edit. */
function resolvedMessages(entry: EntryRecord, edits: ReadonlyMap<number, EntryEdit> | undefined): readonly Message[] {
	const edit = edits?.get(entry.id);
	if (edit === undefined) return entry.model ?? NO_MESSAGES;
	if (edit.action === "omit") return NO_MESSAGES;
	return edit.messages ?? NO_MESSAGES;
}

/** The messages an entry contributes to the model's context: its answers of an excluded stop reason left out. */
function contributed(messages: readonly Message[]): readonly Message[] {
	return messages.some((message) => message.role === "assistant" && EXCLUDED.has(message.stopReason))
		? messages.filter((message) => message.role !== "assistant" || !EXCLUDED.has(message.stopReason))
		: messages;
}

/**
 * The usage of the newest answer the page holds that reported a prompt, across head markers: a compaction changes the
 * context, not what the last request was.
 */
function newestRequest(items: readonly TranscriptItem[]): Usage | undefined {
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index]!;
		if (item.kind !== "entry") break;
		const messages = item.entry.model ?? NO_MESSAGES;
		const answer = messages.findLast((message) => message.role === "assistant" && promptOf(message.usage) > 0);
		if (answer?.role === "assistant") return answer.usage;
	}
	return undefined;
}

/**
 * The estimate of the entries the head marker at `marker` keeps: those before it from entry `head` on, excluding other
 * head markers. Stops as soon as `head` itself is reached; returns `undefined` only if an unloaded earlier page or gap
 * interrupts the range before `head` is reached.
 */
function keptOf(
	items: readonly TranscriptItem[],
	marker: number,
	head: number,
	edits: ReadonlyMap<number, EntryEdit> | undefined,
	activeModel: ActiveModel | undefined,
): number | undefined {
	const markerItem = items[marker];
	if (markerItem?.kind === "entry" && head >= markerItem.entry.id) return 0;
	let tokens = 0;
	for (let index = marker - 1; index >= 0; index--) {
		const item = items[index]!;
		if (item.kind !== "entry") return undefined;
		if (item.entry.id < head) break;
		if (item.entry.head === undefined) {
			tokens += estimate(contributed(resolvedMessages(item.entry, edits)), activeModel);
		}
		if (item.entry.id === head) break;
	}
	return tokens;
}

/** Native provider summary tokens carried on a `pi.compaction` entry when not already counted in `messages`. */
function compactionSummaryTokens(entry: EntryRecord, messages: readonly Message[]): number {
	if (entry.kind !== "pi.compaction" || messages.some((message) => message.role === "system")) return 0;
	const data = entry.data;
	if (typeof data !== "object" || data === null || !("providerSummary" in data)) return 0;
	const summary = data.providerSummary;
	if (!Array.isArray(summary)) return 0;
	let tokens = 0;
	for (const block of summary) {
		if (typeof block !== "object" || block === null) continue;
		const payload = (block as { readonly payload?: unknown }).payload;
		if (
			typeof payload === "object" &&
			payload !== null &&
			"outputTokens" in payload &&
			typeof payload.outputTokens === "number" &&
			payload.outputTokens > 0
		) {
			tokens += payload.outputTokens;
		}
	}
	return tokens;
}

/** A request's context as its usage measured it (pi-ai's `calculateContextTokens`). */
function contextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** pi-ai's characters per token (`utils/estimate.ts`). */
const CHARS_PER_TOKEN = 3.5;
const IMAGE_CHARS = 4800;

/** The estimated tokens of `messages`, each as pi-ai's `estimateMessageTokens` counts it. */
function estimate(messages: readonly Message[], activeModel?: ActiveModel): number {
	let tokens = 0;
	for (const message of messages) tokens += messageTokens(message, activeModel);
	return tokens;
}

/** One message's estimated tokens (`estimateContentTokens + replayTokens * REPLAY_MULTIPLIER`). */
function messageTokens(message: Message, activeModel?: ActiveModel): number {
	switch (message.role) {
		case "system":
			return (
				tokensOf(emptiedSystemChars(message) ?? systemText(message).length) +
				toolsTokens(message.toolsAdded) +
				toolsTokens(message.toolsRemoved) +
				providerSummaryOutputTokens(message)
			);
		case "user":
		case "toolResult":
			return tokensOf(contentChars(message.content));
		case "assistant": {
			let chars = 0;
			for (const block of message.content) {
				if (block.type === "text") chars += block.text.length;
				else if (block.type === "thinking") chars += block.thinking.length;
				else chars += block.name.length + jsonOf(block.arguments).length;
			}
			return tokensOf(chars) + replayTokens(message, activeModel) * REPLAY_MULTIPLIER;
		}
	}
}

/** Estimated opaque provider signature tokens replayed with an assistant message (`packages/ai/src/utils/estimate.ts`). */
function replayTokens(message: AssistantMessage, activeModel?: ActiveModel): number {
	if (!matchesActiveModel(message, activeModel)) return 0;
	let tokens = 0;
	for (const block of message.content) {
		if (block.type === "text") {
			const sig = (block as { readonly textSignature?: string }).textSignature;
			if (sig !== undefined && sig.length > 0) tokens += tokensOf(sig.length);
		} else if (block.type === "thinking") {
			const sig = (block as { readonly thinkingSignature?: string }).thinkingSignature;
			if (sig !== undefined && sig.length > 0) tokens += tokensOf(sig.length);
		} else {
			const sig = (block as { readonly thoughtSignature?: string }).thoughtSignature;
			if (sig !== undefined && sig.length > 0) tokens += tokensOf(sig.length);
		}
	}
	return tokens;
}

/** Provider summary output tokens carried on a system message, when positive. */
function providerSummaryOutputTokens(message: Extract<Message, { role: "system" }>): number {
	const summary = (message as { readonly providerSummary?: { readonly outputTokens?: number } }).providerSummary;
	return summary?.outputTokens !== undefined && summary.outputTokens > 0 ? summary.outputTokens : 0;
}

/** `chars` characters as tokens, rounded up. */
function tokensOf(chars: number): number {
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * A system message's text: its content's texts, then its sections, the non-empty ones a blank line apart. For one the
 * feed didn't empty: a session's worker whose reload failed at an apply still runs the sessions plugin's older code.
 */
function systemText(message: Extract<Message, { role: "system" }>): string {
	const content =
		typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join("\n");
	const parts = [content];
	for (const section of Object.values(message.sections ?? {})) if (section !== null) parts.push(section);
	return parts.filter((part) => part.length > 0).join("\n\n");
}

/** Tools a system message adds or removes, estimated as their JSON (pi-ai's `estimateToolsTokens`). */
function toolsTokens(tools: readonly unknown[] | undefined): number {
	return tools === undefined || tools.length === 0 ? 0 : tokensOf(jsonOf(tools).length);
}

/** `value` as JSON for its length, as pi-ai's `safeJsonStringify` writes it. */
function jsonOf(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

type EstimatePart = Partial<MediaMetadata> & {
	readonly type: string;
	readonly text?: string;
	readonly emptied?: unknown;
};

/** A mention's emptied block counts as what the model received. Old feeds omitted media hints. */
function contentChars(content: string | readonly EstimatePart[]): number {
	if (typeof content === "string") return content.length;
	let chars = 0;
	for (const block of content) {
		if (block.type !== "text") {
			chars += mediaChars(block);
			continue;
		}
		const held = block.emptied;
		if (typeof held !== "object" || held === null || !("type" in held)) chars += block.text?.length ?? 0;
		else if (held.type === "text") chars += "chars" in held && typeof held.chars === "number" ? held.chars : 0;
		else chars += mediaChars(held as EstimatePart);
	}
	return chars;
}

/**
 * No model is loaded on the page. Use pi-ai's 32-pixel image patches and Gemini's audio/frame/page rates
 * (`packages/ai/src/utils/estimate.ts`). Unknown document lengths use the text byte estimate until usage arrives.
 */
function mediaChars(part: EstimatePart): number {
	const { width, height, durationSec, options } = part;
	switch (part.type) {
		case "image":
			return width && height
				? Math.min(1536, Math.ceil(width / 32) * Math.ceil(height / 32)) * CHARS_PER_TOKEN
				: IMAGE_CHARS;
		case "audio":
			return Math.ceil((durationSec ?? 1) * 32) * CHARS_PER_TOKEN;
		case "video": {
			const { startSec = 0, endSec, fps = 1, layers, resolution } = options ?? {};
			const end = Math.min(endSec ?? Infinity, durationSec ?? Infinity);
			const seconds = Number.isFinite(end) ? Math.max(0, end - startSec) : 1;
			const frames = !layers || layers.includes("frames") ? Math.ceil(seconds * Math.min(fps, 24)) : 0;
			const audio = !layers || layers.includes("audio") ? Math.ceil(seconds * 32) : 0;
			const transcript = layers?.includes("transcript") ? Math.ceil(seconds * 4) : 0;
			return (frames * (resolution === "low" ? 66 : 258) + audio + transcript) * CHARS_PER_TOKEN;
		}
		case "document": {
			const end = Math.min(options?.endPage ?? Infinity, part.pageCount ?? Infinity);
			const pages = end - (options?.startPage ?? 1) + 1;
			return Number.isFinite(pages) && pages > 0
				? pages * 560 * CHARS_PER_TOKEN
				: part.size || 560 * CHARS_PER_TOKEN;
		}
		default:
			return 0;
	}
}

/** The length sent in place of a system prompt by `media-references.ts`, or no count on an older feed. */
function emptiedSystemChars(message: object): number | undefined {
	const held = (message as { readonly emptied?: unknown }).emptied;
	return typeof held === "object" &&
		held !== null &&
		"type" in held &&
		held.type === "text" &&
		"chars" in held &&
		typeof held.chars === "number"
		? held.chars
		: undefined;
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
