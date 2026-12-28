import type { Draft } from "@earendil-works/chord/delta";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { JsonInputContent } from "@earendil-works/pi-ai";
import { defineDoc } from "../documents.ts";
import { UserEntry } from "../entries.ts";
import { StorageCapacityError } from "../errors.ts";
import type { PersistedContent, StoredMedia } from "../media/content.ts";
import type { ConversationId, EntryDraft, EntryId, EntryRecord, JsonObject, SubmissionId, Tx } from "../types.ts";
import type { InputEntry, QueueMode, Settings, UserInput } from "./types.ts";

/** A user message after omitting undefined properties for storage. */
type StoredBlock<T extends StoredMedia> = T extends StoredMedia ? Omit<T, "data" | "source"> : never;
type InlineBlock = JsonInputContent<Exclude<PersistedContent, StoredMedia>>;
export type InboxContent = string | (InlineBlock | StoredBlock<StoredMedia>)[];

/** A queued submission: user input for a run, with the entry it is placed as when not `pi.user`, or an entry write. */
export type InboxItem =
	| {
			id: SubmissionId;
			mode: "steer" | "followUp";
			content: InboxContent;
			entry?: JsonRepresentation<InputEntry>;
			/** Submitted with `onAbort: "keep"`: an abort leaves it queued. */
			onAbort?: "keep";
	  }
	/** `entry` is an `EntryDraft`, stored as plain JSON. */
	| { id: SubmissionId; mode: "write"; entry: JsonObject };

/** A queued input that an abort withdrew: its inbox item as stored, and its conversation. */
export type WithdrawnInput = Exclude<InboxItem, { mode: "write" }> & { readonly conversationId: ConversationId };

/** A queued input, as an inbox item: what a withdrawal removes. */
export type QueuedInput = Exclude<InboxItem, { mode: "write" }>;

/**
 * `item`, a queued input a withdrawal removed (a draft of its transaction), copied out of the draft with its
 * conversation: what outlives the transaction.
 */
export function withdrawnInput(item: QueuedInput, conversationId: ConversationId): WithdrawnInput {
	// `copyJson()` returns untyped JSON; a copy of an inbox item is that item's JSON representation.
	return { ...(copyJson(item) as QueuedInput), conversationId };
}

/** Built-in queue of one conversation's submissions waiting for a boundary, in ID order. */
export type InboxState = { items: InboxItem[] };

export const InboxDoc = defineDoc<InboxState>({
	kind: "pi.inbox",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ items: [] }),
	checkpointWhen: (value) => value.items.length === 0,
});

/** The settings a boundary reads, on the Session line. */
export type QueueModes = Pick<Settings, "steeringMode" | "followUpMode">;

/** What a boundary reads before the commit's first table write, and the newest head it has seen so far. */
export type Boundary = {
	readonly conversationId: ConversationId;
	readonly inbox: Draft<InboxState>;
	readonly steeringMode: QueueMode;
	readonly followUpMode: QueueMode;
	/** Start of the active range, the newest head marker's `head`; advanced by heads written in this commit. */
	head: EntryId | undefined;
};

/**
 * Selected user items, in ID order, the first entry the boundary placed, a write's or a user item's (a run it starts
 * begins there, `LiveRun.first`), and whether a `head: "self"` write (a reset) was placed.
 */
export type BoundaryResult = {
	readonly users: SubmissionId[];
	readonly first: EntryId | undefined;
	readonly reset: boolean;
};

/**
 * Read what a boundary needs. Table reads must precede the commit's first table write, so callers prepare the
 * boundary at the start of their commit.
 */
export async function prepareBoundary(tx: Tx, conversationId: ConversationId, modes: QueueModes): Promise<Boundary> {
	const head = (await tx.latestHeadMarker(conversationId))?.head;
	const inbox = await tx.doc(InboxDoc, conversationId);
	return {
		conversationId,
		inbox,
		steeringMode: modes.steeringMode,
		followUpMode: modes.followUpMode,
		head,
	};
}

/**
 * Place the queued items a boundary selects (spec §6): every write, the first or all steers, and at `final` the first
 * or all follow-ups. A placed reset turns a `postTools` boundary into `final`. Writes are placed first and user
 * items after them, each in ID order, so user items queued before a reset run in the new context. A write whose head
 * targets an entry before the active range, including a range started earlier in this commit, is stale. Selected and
 * stale items are removed positionally.
 */
export async function applyBoundary(
	tx: Tx,
	boundary: Boundary,
	at: "postTools" | "final",
	now: number,
	admitting?: SubmissionId,
): Promise<BoundaryResult> {
	const { conversationId, inbox } = boundary;
	const items = inbox.items;
	const writes = items.flatMap((item, index) => (item.mode === "write" ? [index] : []));

	// `appendEntry()` copies the drafts' values; the items are removed only afterwards.
	let first: EntryId | undefined;
	let reset = false;
	for (const index of writes) {
		const item = items[index] as Draft<Extract<InboxItem, { mode: "write" }>>;
		const draft = item.entry as unknown as EntryDraft;
		if (isStale(boundary, draft)) {
			tx.settleSubmission(item.id, { status: "unanswered", reason: "stale" });
			continue;
		}
		let entry: EntryRecord;
		try {
			entry = await tx.appendEntry(conversationId, draft, { admission: true });
		} catch (error) {
			if (!(error instanceof StorageCapacityError) || item.id === admitting) throw error;
			tx.settleSubmission(item.id, { status: "unanswered", reason: "input_too_large", detail: error.message });
			continue;
		}
		if (draft.head !== undefined) {
			boundary.head = draft.head === "self" ? entry.id : draft.head;
			if (draft.head === "self") reset = true;
		}
		tx.placeSubmission(item.id, entry.id);
		first ??= entry.id;
	}
	const final = at === "final" || reset;
	const placed: SubmissionId[] = [];
	const placedModes = new Set<"steer" | "followUp">();
	const removed = [...writes];
	for (const [index, item] of items.entries()) {
		if (item.mode === "write" || (!final && item.mode === "followUp")) continue;
		const queueMode = item.mode === "steer" ? boundary.steeringMode : boundary.followUpMode;
		if (queueMode !== "all" && placedModes.has(item.mode)) continue;
		let entry: EntryRecord;
		try {
			entry = await appendInput(tx, conversationId, item.content, item.entry as InputEntry, now, true);
		} catch (error) {
			if (!(error instanceof StorageCapacityError) || item.id === admitting) throw error;
			tx.settleSubmission(item.id, { status: "unanswered", reason: "input_too_large", detail: error.message });
			removed.push(index);
			continue;
		}
		tx.placeSubmission(item.id, entry.id);
		placed.push(item.id);
		placedModes.add(item.mode);
		removed.push(index);
		first ??= entry.id;
	}
	removed.sort((a, b) => b - a);
	for (const index of removed) items.splice(index, 1);
	return { users: placed, first, reset };
}

/** Append the entry an input is placed as: `entry`'s kind and data, or `pi.user`, with the user message of `content`. */
export function appendInput(
	tx: Tx,
	conversationId: ConversationId,
	content: UserInput,
	entry: InputEntry | undefined,
	now: number,
	admission = false,
): Promise<EntryRecord> {
	const message = { role: "user", content, timestamp: now } as const;
	if (entry === undefined) return tx.appendEntry(UserEntry, conversationId, { model: [message] }, { admission });
	return tx.appendEntry(conversationId, { ...pickInputEntry(entry), model: [message] }, { admission });
}

/** The kind and data of an input's entry as strict JSON, without other fields an untyped caller might pass. */
export function pickInputEntry({ kind, data }: InputEntry): JsonRepresentation<InputEntry> {
	const picked = data === undefined ? { kind } : { kind, data };
	return copyJson(picked, { omitUndefinedProperties: true }) as JsonRepresentation<InputEntry>;
}

/**
 * Whether a write is display-only: it has no `model`, `head`, or `edits` (present counts, even if empty), so it changes
 * nothing the model sees and needs no boundary.
 */
export function isDisplayOnly(entry: EntryDraft): boolean {
	return entry.model === undefined && entry.head === undefined && entry.edits === undefined;
}

/** Whether a reset (`head: "self"` write) is queued; entries appended before it leave the active range when it lands. */
export function hasQueuedReset(items: readonly InboxItem[]): boolean {
	return items.some((item) => item.mode === "write" && item.entry.head === "self");
}

/** Whether a head write targets an entry before the active range, so placing it would bring back cut history. */
export function isStale(boundary: Boundary, entry: EntryDraft): boolean {
	return typeof entry.head === "number" && boundary.head !== undefined && entry.head < boundary.head;
}

/** Remove a withdrawn submission's item; the caller settles the submission. */
export async function removeInboxItem(tx: Tx, conversationId: ConversationId, id: SubmissionId): Promise<void> {
	const items = (await tx.doc(InboxDoc, conversationId)).items;
	const index = items.findIndex((item) => item.id === id);
	if (index >= 0) items.splice(index, 1);
}

/**
 * Withdraw the queued inputs of a conversation as `Conversation.abort()` and abort cascades do: each settles
 * `unanswered` with reason `aborted` and leaves the inbox, except those submitted with `onAbort: "keep"`; queued writes
 * stay for later placement. Returns the withdrawn inputs in ID order as drafts of `tx`, revoked when it ends: a caller
 * that keeps them copies them (`withdrawnInput`); one that doesn't costs no copy.
 */
export function withdrawAbortedInputs(tx: Tx, conversationId: ConversationId): Promise<QueuedInput[]> {
	return withdrawInputs(tx, conversationId, "aborted", (item) => item.onAbort !== "keep");
}

/**
 * Withdraw every queued input of a conversation, as a failed run does under `afterFailedRun: "withdraw"`: each settles
 * `unanswered` with `reason` and leaves the inbox; queued writes stay for later placement. Returns them in ID order as
 * drafts of `tx`, revoked when it ends (copy what outlives it: `withdrawnInput`).
 */
export function withdrawQueuedInputs(tx: Tx, conversationId: ConversationId, reason: string): Promise<QueuedInput[]> {
	return withdrawInputs(tx, conversationId, reason, () => true);
}

/**
 * Settle and remove the queued inputs `withdraws` selects, keeping the order of the items that stay; returns the
 * removed ones in ID order, as drafts of `tx` (revoked when it ends).
 */
async function withdrawInputs(
	tx: Tx,
	conversationId: ConversationId,
	reason: string,
	withdraws: (item: QueuedInput) => boolean,
): Promise<QueuedInput[]> {
	const items = (await tx.doc(InboxDoc, conversationId)).items;
	const withdrawn: QueuedInput[] = [];
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index]!;
		if (item.mode === "write" || !withdraws(item)) continue;
		tx.settleSubmission(item.id, { status: "unanswered", reason });
		withdrawn.push(item);
		items.splice(index, 1);
	}
	return withdrawn.reverse();
}
