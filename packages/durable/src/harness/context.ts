import type { Context } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Model, Message as ProviderMessage, ToolCall } from "@earendil-works/pi-ai";
import { resolveProviderSummaryMessages } from "@earendil-works/pi-ai/provider-summary";
import {
	calculateReplayContextTokens,
	getAssistantContextUsageTokens,
	matchesContextModel,
	projectToolBudget,
	REPLAY_MULTIPLIER,
	replayTokens,
	withoutContextUsageAnchor,
} from "@earendil-works/pi-ai/utils/estimate";
import { isSkippedAssistantTurn } from "@earendil-works/pi-ai/utils/transform-messages";
import { equal } from "@earendil-works/pi-schema";
import { CompactionEntry, readProviderSummary, SystemEntry } from "../entries.ts";
import { idFromNumber } from "../ids.ts";
import { isStoredMedia, type PersistedMessage as Message } from "../media/content.ts";
import type { SessionImpl } from "../session/session.ts";
import type { ContextEdit, ConversationId, EntryId, EntryQuery, EntryRecord, Storage } from "../types.ts";
import type { ContextView } from "./types.ts";
import { freezeJson, scanAll } from "./util.ts";

const SCAN_PAGE_SIZE = 256;
const EXCLUDED_STOP_REASONS: ReadonlySet<AssistantMessage["stopReason"]> = new Set(["aborted", "error", "deferred"]);
const MISSING_RESULT_TEXT = "Tool result unavailable: history ends before this call completed.";

type AppliedEdit = {
	readonly at: EntryId;
	readonly edit: ContextEdit;
	readonly previous: AppliedEdit | undefined;
};

type MeasurementExclusion = { readonly from: number; until: number };
type ToolResult = Extract<Message, { role: "toolResult" }>;

/** Head marker and newest visible entry that fix one committed context range. */
export type ContextBounds = {
	readonly head: (EntryRecord & { readonly head: EntryId }) | undefined;
	readonly tail: EntryId;
};

/**
 * Capture the bounds of the current context, or of the context cut off at the visible entry `at`. The newest entry
 * and head marker are known from the Session's commits, so the current bounds usually cost no Storage read. Run this
 * on the Session line; entries at or below the tail are immutable, so a live read can scan them off the line.
 */
export async function captureContextBounds(
	session: SessionImpl,
	storage: Storage,
	conversationId: ConversationId,
	context: Context,
	at?: EntryId,
	/** Set when `at` is known to be visible, as an entry of a range of the conversation is. */
	visible = false,
): Promise<ContextBounds | undefined> {
	let tail: EntryId | undefined;
	if (at === undefined) {
		tail = await session.latestEntryId(conversationId, context);
		if (tail === undefined) return undefined;
	} else {
		if (!visible && (await storage.entry(conversationId, at, context)) === undefined) {
			throw new Error(`Entry ${at} is not visible from conversation ${conversationId}`);
		}
		tail = at;
	}
	return { head: await session.latestHeadMarker(conversationId, tail, context), tail };
}

/**
 * One context read: the visible entries it scanned, from the head marker's head, or transcript start, through
 * `bounds.tail`, oldest first, and the view derived from them. Entries at or below the tail never change, so a later
 * read with the same head marker extends both.
 */
export type ContextRange = {
	readonly bounds: ContextBounds;
	readonly entries: readonly EntryRecord[];
	readonly view: ContextView;
	/** Targets of the edits in `entries`. */
	readonly edited: ReadonlySet<EntryId>;
	/**
	 * `view.messages` from the contributed messages before the last assistant message. Tool results are ordered within
	 * the messages up to the next assistant message, so later entries cannot change these.
	 */
	readonly settled: readonly Message[];
	/** Contributed messages from the last assistant message on, before tool result ordering. */
	readonly open: readonly Message[];
	/** The baseline's system message; see `findBaseline()`. */
	readonly baseline: Baseline;
	/**
	 * Whether the range reached the conversation's newest entry when it was read, so the entries of later commits extend
	 * it (`advanceRange()`); a range cut off at an earlier entry is not.
	 */
	readonly current: boolean;
};

/** A baseline's system message, `null` when the range cannot have one, or `undefined` while a later entry may be one. */
type Baseline = Message | null | undefined;

/**
 * `readContext()` that reuses `previous`, an earlier range of the same conversation: with the same head marker, only
 * entries after its tail are scanned. Returns the view and the range to pass to the next read. A range outlives the
 * read, so its entries are frozen like `MemoryStorage` records, and the returned view has its own arrays. A caller that
 * keeps the range for `advanceRange()` checks `current` again, synchronously where it installs it: a commit can be
 * published between this function's return and the caller's continuation.
 */
export async function readContextFrom(
	session: SessionImpl,
	storage: Storage,
	conversationId: ConversationId,
	context: Context,
	at: EntryId | undefined,
	previous: ContextRange | undefined,
): Promise<{ readonly view: ContextView; readonly range: ContextRange | undefined }> {
	const read = await readContextEntries(session, storage, conversationId, at, previous, context);
	if (read === undefined) return { view: emptyView(), range: undefined };
	const { bounds, entries } = read;
	freezeJson(bounds.head);
	const current = at === undefined;
	let range: ContextRange;
	if (previous === undefined || previous.bounds.head?.id !== bounds.head?.id) {
		range = deriveRange(bounds, freezeJson(entries), current);
	} else if (bounds.tail === previous.bounds.tail) {
		range = previous;
	} else if (bounds.tail < previous.bounds.tail) {
		range = deriveRange(
			bounds,
			previous.entries.filter((entry) => entry.id <= bounds.tail),
			false,
		);
	} else {
		range = extendRange(previous, bounds, freezeJson(entries), current);
	}
	// Entries committed while the scan ran off the line are not in the range: it is current only if none was.
	if (range.current && session.knownLatestEntryId(conversationId) !== range.bounds.tail) {
		range = { ...range, current: false };
	}
	const { view } = range;
	return {
		view: {
			...view,
			entries: [...view.entries],
			contributions: [...view.contributions],
			messages: [...view.messages],
		},
		range,
	};
}

/** Committed context of one conversation. The immutable entries are projected off the Session line. */
export async function readContext(
	session: SessionImpl,
	storage: Storage,
	conversationId: ConversationId,
	context: Context,
	at?: EntryId,
): Promise<ContextView> {
	const read = await readContextEntries(session, storage, conversationId, at, undefined, context);
	return read === undefined ? emptyView() : deriveRange(read.bounds, read.entries, false).view;
}

function emptyView(): ContextView {
	return { head: undefined, entries: [], contributions: [], messages: [] };
}

/** Entry `id` of `range`, by binary search: a range holds its entries in ID order, every one visible from its conversation. */
export function rangeEntry(range: ContextRange, id: EntryId): EntryRecord | undefined {
	const entries = range.entries;
	let low = 0;
	let high = entries.length - 1;
	while (low <= high) {
		const middle = (low + high) >>> 1;
		const entry = entries[middle]!;
		if (entry.id === id) return entry;
		if (entry.id < id) low = middle + 1;
		else high = middle - 1;
	}
	return undefined;
}

/**
 * `range` with the entries one commit appended to its conversation, in ID order, without reading Storage: the
 * conversation's own new entries are its newest, and a new head marker's head never lies before the range's start.
 * A range that is not `current` stays as it is; the next read extends it from Storage. `undefined` drops the range.
 */
export function advanceRange(range: ContextRange, appended: readonly EntryRecord[]): ContextRange | undefined {
	if (!range.current || appended.length === 0) return range;
	const added = freezeJson(appended);
	let head = range.bounds.head;
	for (const entry of added) if (entry.head !== undefined) head = entry as typeof head;
	const bounds = { head, tail: added.at(-1)!.id };
	if (head?.id === range.bounds.head?.id) return extendRange(range, bounds, added, true);
	const start = head!.head;
	// Heads only move forward: compaction keeps a later entry, a reset starts at itself, an older head is stale.
	if (range.bounds.head !== undefined && start < range.bounds.head.head) return undefined;
	const entries = [...range.entries, ...added].filter((entry) => entry.id >= start);
	return deriveRange(bounds, entries, true);
}

/**
 * Derive context within the captured range. The newest edit per target wins; the head marker is followed by the
 * range's non-head entries.
 */
function deriveRange(bounds: ContextBounds, entries: readonly EntryRecord[], current: boolean): ContextRange {
	const edits = new Map<EntryId, AppliedEdit>();
	// Edits of every entry in the range count, including older head markers that `selectActive()` drops.
	for (const entry of entries) {
		for (const edit of entry.edits ?? []) {
			const previous = edits.get(edit.target);
			edits.set(edit.target, {
				at: entry.id,
				edit,
				previous: previous?.at === entry.id ? previous.previous : previous,
			});
		}
	}
	const active = selectActive(bounds.head, entries);
	const block = CompactionEntry.is(bounds.head) ? readProviderSummary(bounds.head.data?.providerSummary) : undefined;
	const exclusions: MeasurementExclusion[] = [];
	const contributions = active.map((entry) => {
		const edit = edits.get(entry.id);
		const messages = contribute(entry, edit?.edit);
		if (edit !== undefined && (entry !== bounds.head || block === undefined)) {
			excludeChangedPrefixes(entry, messages, edit, exclusions);
		}
		return messages;
	});
	if (block !== undefined) {
		const payload = block.payload;
		const { timestamp = 0 } = payload;
		const [first, ...rest] = block.leadingDeclarations;
		const lead = first ?? { role: "system" as const, content: "", timestamp };
		contributions[0] = freezeJson([{ ...lead, providerSummary: payload }, ...rest]);
		if (block.mode === "window") {
			const boundary = active.findIndex((entry) => entry.id === block.boundaryEntry);
			if (boundary < 0) throw new Error("Provider summary boundary is not in the active context");
			contributions[boundary] = freezeJson([
				...contributions[boundary]!,
				{ role: "system", content: "", providerSummaryBoundary: true, timestamp },
			]);
		}
	}
	markStaleReceipts(active, contributions, bounds.head?.id, mergeExclusions(exclusions));
	const { settled, open } = settle([], contributions.flat());
	const baseline = findBaseline(bounds.head, active);
	const messages = leadWithSystem([...settled, ...orderToolResults(open)], baseline);
	const view = { head: bounds.head, entries: active, contributions, messages };
	return { bounds, entries, view, edited: new Set(edits.keys()), settled, open, baseline, current };
}

/**
 * `previous` extended by the entries `added` after its tail under the same head marker: only their contributions and
 * the open messages are derived. An added edit can change an earlier entry, so it derives the whole range again.
 */
function extendRange(
	previous: ContextRange,
	bounds: ContextBounds,
	added: readonly EntryRecord[],
	current: boolean,
): ContextRange {
	const entries = [...previous.entries, ...added];
	if (added.some((entry) => entry.edits !== undefined || entry.head !== undefined || previous.edited.has(entry.id))) {
		return deriveRange(bounds, entries, current);
	}
	const contributions = added.map((entry) => contribute(entry, undefined));
	const { settled, open } = settle(previous.settled, [...previous.open, ...contributions.flat()]);
	const baseline = previous.baseline !== undefined ? previous.baseline : findBaseline(bounds.head, added);
	const view = {
		head: bounds.head,
		entries: [...previous.view.entries, ...added],
		contributions: [...previous.view.contributions, ...contributions],
		messages: leadWithSystem([...settled, ...orderToolResults(open)], baseline),
	};
	return { bounds, entries, view, edited: previous.edited, settled, open, baseline, current };
}

/** A changed contribution invalidates measurements at or after its target while the old value was visible. */
function excludeChangedPrefixes(
	entry: EntryRecord,
	current: readonly Message[],
	latest: AppliedEdit,
	exclusions: MeasurementExclusion[],
): void {
	let until = latest.at;
	for (let older = latest.previous; older !== undefined; older = older.previous) {
		const from = Math.max(entry.id, older.at);
		if (from < until && !sameContribution(contribute(entry, older.edit), current)) exclusions.push({ from, until });
		until = older.at;
	}
	if (!sameContribution(contribute(entry, undefined), current)) {
		// A replacement assistant's usage never came from a request over the prefix it now appears in.
		exclusions.push({ from: entry.id, until: Math.max(entry.id + 1, until) });
	}
}

/** Tool-result batches replay in the assistant's call order, using only the first result for each call. */
function sameContribution(left: readonly Message[], right: readonly Message[]): boolean {
	if (equal(left, right)) return true;
	if (
		!left.every((message) => message.role === "toolResult") ||
		!right.every((message) => message.role === "toolResult")
	) {
		return false;
	}
	const before = new Map<string, ToolResult>();
	const after = new Map<string, ToolResult>();
	for (const message of left) takeFirstToolResult(before, message);
	for (const message of right) takeFirstToolResult(after, message);
	if (before.size !== after.size) return false;
	for (const [id, message] of before) if (!equal(message, after.get(id))) return false;
	return true;
}

/** Merge the invalid entry-ID intervals so a backward search visits each exclusion at most once. */
function mergeExclusions(exclusions: MeasurementExclusion[]): readonly MeasurementExclusion[] {
	const merged: MeasurementExclusion[] = [];
	for (const interval of exclusions.sort((a, b) => a.from - b.from)) {
		const previous = merged.at(-1);
		if (previous !== undefined && interval.from <= previous.until) {
			previous.until = Math.max(previous.until, interval.until);
		} else {
			merged.push(interval);
		}
	}
	return merged;
}

/** Assign receipt validity on projected copies once. An unedited append cannot change it. */
function markStaleReceipts(
	entries: readonly EntryRecord[],
	contributions: (readonly Message[])[],
	head: EntryId | undefined,
	excluded: readonly MeasurementExclusion[],
): void {
	if (head === undefined && excluded.length === 0) return;
	const after = head ?? Number.NEGATIVE_INFINITY;
	let interval = excluded.length - 1;
	for (let index = entries.length - 1; index >= 0; index--) {
		const { id } = entries[index]!;
		while (interval >= 0 && id < excluded[interval]!.from) interval--;
		if (id > after && (interval < 0 || id >= excluded[interval]!.until)) continue;
		const messages = contributions[index]!;
		if (messages.some((message) => message.role === "assistant")) {
			contributions[index] = Object.freeze(
				messages.map((message) =>
					message.role === "assistant" ? Object.freeze(withoutContextUsageAnchor(message)) : message,
				),
			);
		}
	}
}

/**
 * Size of a request over `Conversation.context()` followed by `extra` (spec §8.3). Reuse a provider measurement only
 * when its measured prefix is still active for the requested model; otherwise estimate that model's projected messages.
 */
export function estimateContext(view: ContextView, extra: readonly Message[], model?: Model<Api>): number {
	const provider = model?.underlyingProvider ?? model?.provider;
	const isReceipt = (message: Message | undefined) =>
		message?.role === "assistant" &&
		getAssistantContextUsageTokens(message) > 0 &&
		(!model || matchesContextModel(message, model));
	const anchor = view.messages.findLastIndex(isReceipt);
	const { messages, receiptIndex, trailing } = projectContextBudget(
		view.messages,
		extra,
		model,
		anchor >= 0 ? anchor : undefined,
		(index) => isReceipt(view.messages.at(index)),
	);
	const measured = receiptIndex === undefined ? undefined : messages[receiptIndex];
	const from = receiptIndex === undefined ? 0 : receiptIndex + 1;
	const options = model ? { model } : undefined;
	const tokens =
		measured?.role === "assistant"
			? getAssistantContextUsageTokens(measured) +
				(isReplayedMessage(measured) ? replayTokens(measured, model, provider) * REPLAY_MULTIPLIER : 0)
			: 0;
	return (
		tokens +
		calculateReplayContextTokens(messages.slice(from).filter(isReplayedMessage).map(forEstimate), options) +
		calculateReplayContextTokens(trailing.filter(isReplayedMessage).map(forEstimate), options)
	);
}

/** Keep usage-only attempts in the committed view; they are absent from native replay. */
export function isReplayedMessage(message: Message): boolean {
	return message.role !== "assistant" || !isSkippedAssistantTurn(message);
}

function projectContextBudget(
	committed: readonly Message[],
	extra: readonly Message[],
	model: Model<Api> | undefined,
	receiptIndex: number | undefined,
	isEarlierReceipt: (index: number) => boolean,
) {
	if (model === undefined) {
		return { messages: committed, receiptIndex, trailing: extra };
	}
	const messages = receiptIndex === undefined ? projectProviderSummary(model, committed) : committed;
	// Section-only drafts cannot move tools. Keep the stable measured path on the existing view.
	const plannedTools = extra.some(
		(message) =>
			message.role === "system" &&
			((message.toolsAdded?.length ?? 0) > 0 || (message.toolsRemoved?.length ?? 0) > 0),
	);
	const source = plannedTools ? [...messages, ...extra] : messages;
	const trailing = plannedTools ? [] : extra;
	const budget = projectToolBudget(source, model, { receiptIndex, isEarlierReceipt });
	if (receiptIndex !== undefined && budget.receiptIndex === undefined) {
		const projected = projectProviderSummary(model, source);
		if (projected !== source) {
			return {
				...projectToolBudget(projected, model),
				trailing,
			};
		}
	}
	return { ...budget, trailing };
}

/** Strip stored-media plumbing without loading bytes or changing the attachment estimate. */
export function forEstimate(message: Message): ProviderMessage {
	if (message.role === "assistant" || message.role === "system") return message;
	if (typeof message.content === "string") return { ...message, role: "user", content: message.content };
	const content = message.content.map((part) => (isStoredMedia(part) ? { ...part, data: "" } : part));
	return { ...message, content };
}

/**
 * The baseline among `entries`, oldest first: the system message of the first `pi.system` entry after the head
 * marker, or of the transcript without one, when generation wrote it with every section and tool in effect. After a
 * head marker it always does, and omits the retained `pi.system` entries. Without one it does when it saw no system
 * message before, which holds unless an earlier entry carries one, even if an edit omits it later. An edit that targets
 * the baseline contributes other messages, or none, so none leads; a later entry does not take its place.
 */
function findBaseline(head: ContextBounds["head"], entries: readonly EntryRecord[]): Baseline {
	for (const entry of entries) {
		if (head !== undefined && entry.id <= head.id) continue;
		if (SystemEntry.is(entry)) return entry.model?.find((message) => message.role === "system") ?? null;
		if (head === undefined && carriesSystemMessage(entry)) return null;
	}
	return undefined;
}

/** Whether an entry's own messages, or the replacement messages of its edits, include a system message. */
function carriesSystemMessage(entry: EntryRecord): boolean {
	const isSystem = (message: Message) => message.role === "system";
	return (
		(entry.model?.some(isSystem) ?? false) ||
		(entry.edits?.some((edit) => edit.action === "replace" && edit.messages.some(isSystem)) ?? false)
	);
}

/**
 * Move the first system message to the front when only user messages precede it, or when it is the baseline's. A run's
 * input is committed before generation renders the system prompt, so a transcript starts with the input followed by
 * the baseline, and the range after a compaction with the kept history, assistant messages included. Providers treat
 * only a leading system message as the initial prompt and tool set; without it, a later tool change rewrites the
 * request's tool list and invalidates the whole prompt cache. Only the first system message moves, so replaying
 * system messages in order gives the same sections and tools. Any other system message, before an assistant message,
 * stays where it was committed: moving it would change what it means to the model.
 */
export function leadWithSystem(messages: Message[], baseline: Baseline): Message[] {
	const index = messages.findIndex((message) => message.role === "system");
	if (index <= 0) return messages;
	const system = messages[index]!;
	if (system !== baseline && messages.slice(0, index).some((message) => message.role !== "user")) {
		return messages;
	}
	return [system, ...messages.slice(0, index), ...messages.slice(index + 1)];
}

/** Resolve just the declarations before hooks and media fitting, leaving stored attachments deferred. */
export function projectProviderSummary(model: Model<Api>, messages: readonly Message[]): readonly Message[] {
	const first = messages[0];
	if (first?.role !== "system" || !first.providerSummary) return messages;
	const leading = [];
	for (const message of messages) {
		if (message.role !== "system") break;
		leading.push(message);
	}
	const writer = model.underlyingProvider ? { ...model, provider: model.underlyingProvider } : model;
	const projected = resolveProviderSummaryMessages(writer, leading);
	if (projected === undefined) return messages;
	return [
		...projected,
		...messages.slice(leading.length).filter((m) => m.role !== "system" || !m.providerSummaryBoundary),
	];
}

/** One active entry's model messages after its edit and excluded stop reasons, before tool result ordering. */
function contribute(entry: EntryRecord, edit: ContextEdit | undefined): readonly Message[] {
	if (edit?.action === "omit") {
		return Object.freeze([]);
	}
	const original = entry.model ?? [];
	const contributed = edit?.action === "replace" ? replaceContribution(original, edit.messages) : original;
	return Object.freeze(
		contributed.filter((message) => message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason)),
	);
}

/** An edit can replace content, but it cannot supply a new sender for the original entry. */
function replaceContribution(original: readonly Message[], replacements: readonly Message[]): readonly Message[] {
	const [source] = original;
	const origin =
		original.length === 1 && replacements.length === 1 && source.role === "user" ? source.origin : undefined;
	const hasAttributedSource = original.some((message) => message.role === "user" && message.origin !== undefined);
	return replacements.map((message) => {
		if (message.role !== "user") {
			return message;
		}
		const sender =
			origin ?? (message.origin !== undefined || hasAttributedSource ? { kind: "unknown" as const } : undefined);
		return sender === undefined || sender === message.origin ? message : freezeJson({ ...message, origin: sender });
	});
}

/**
 * Move the ordered messages before the last assistant message of `open` to `settled`. `orderToolResults()` of a
 * sequence equals the concatenation over its parts when each later part starts with an assistant message.
 */
function settle(
	settled: readonly Message[],
	open: readonly Message[],
): { readonly settled: readonly Message[]; readonly open: readonly Message[] } {
	const last = open.findLastIndex((message) => message.role === "assistant");
	if (last <= 0) return { settled, open };
	return { settled: [...settled, ...orderToolResults(open.slice(0, last))], open: open.slice(last) };
}

/** The visible range of `bounds`: from the head marker's head, or transcript start, through the tail. */
function rangeQuery(bounds: ContextBounds): Omit<EntryQuery, "conversationId"> {
	const head = bounds.head;
	return head === undefined ? { maxEntryId: bounds.tail } : { minEntryId: head.head, maxEntryId: bounds.tail };
}

/** Capture the range on the line, then scan the immutable entries off the line. */
function readContextEntries(
	session: SessionImpl,
	storage: Storage,
	conversationId: ConversationId,
	at: EntryId | undefined,
	previous: ContextRange | undefined,
	context: Context,
): Promise<{ readonly bounds: ContextBounds; readonly entries: EntryRecord[] } | undefined> {
	const visible = at !== undefined && previous !== undefined && rangeEntry(previous, at) !== undefined;
	return session.readWithContinuation(
		async (line) => {
			const bounds = await captureContextBounds(session, line, conversationId, context, at, visible);
			if (bounds === undefined) return undefined;
			const tail =
				previous !== undefined && previous.bounds.head?.id === bounds.head?.id ? previous.bounds.tail : undefined;
			if (tail !== undefined && tail >= bounds.tail) return { bounds, query: undefined };
			const range =
				tail === undefined
					? rangeQuery(bounds)
					: { minEntryId: idFromNumber<EntryId>(tail + 1), maxEntryId: bounds.tail };
			return { bounds, query: { conversationId, ...range } };
		},
		async (range, read) => {
			if (range === undefined) return undefined;
			const { bounds, query } = range;
			if (query === undefined) return { bounds, entries: [] };
			const entries = await scanAll((cursor) => {
				read.check();
				return storage.scanEntries(query, SCAN_PAGE_SIZE, cursor, context);
			});
			return { bounds, entries: entries.reverse() };
		},
	);
}

/** The head marker followed by the range's non-head entries, or the whole range without a marker. */
function selectActive(head: ContextBounds["head"], range: readonly EntryRecord[]): readonly EntryRecord[] {
	return head === undefined ? range : [head, ...range.filter((entry) => entry.head === undefined)];
}

/**
 * Place each assistant's tool results directly after it in call order. Results are taken from the messages before
 * the next assistant; a missing result is synthesized and unmatched results are dropped.
 */
export function orderToolResults(messages: readonly Message[]): Message[] {
	const ordered: Message[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "toolResult") continue;
		ordered.push(message);
		if (message.role !== "assistant") continue;
		const calls = message.content.filter((content): content is ToolCall => content.type === "toolCall");
		if (calls.length === 0) continue;
		const results = new Map<string, ToolResult>();
		for (let next = index + 1; next < messages.length && messages[next]!.role !== "assistant"; next++) {
			takeFirstToolResult(results, messages[next]!);
		}
		for (const call of calls) {
			ordered.push(results.get(call.id) ?? missingResult(call, message.timestamp));
		}
	}
	return ordered;
}

function takeFirstToolResult(results: Map<string, ToolResult>, message: Message): void {
	if (message.role === "toolResult" && !results.has(message.toolCallId)) results.set(message.toolCallId, message);
}

function missingResult(call: ToolCall, timestamp: number): ToolResult {
	return freezeJson({
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: MISSING_RESULT_TEXT }],
		isError: true,
		details: { reason: "missing_result" },
		timestamp,
	});
}
