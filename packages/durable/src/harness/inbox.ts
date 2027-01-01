import type { Draft } from "@earendil-works/chord/delta";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import type { JsonInputContent, MessageOrigin } from "@earendil-works/pi-ai";
import { equal } from "@earendil-works/pi-schema";
import { defineDoc } from "../documents.ts";
import { UserEntry } from "../entries.ts";
import { StorageCapacityError } from "../errors.ts";
import type { PersistedContent, StoredMedia } from "../media/content.ts";
import type { Transaction } from "../session/transaction.ts";
import type {
	ConversationId,
	EntryDraft,
	EntryId,
	EntryRecord,
	JsonObject,
	SubmissionId,
	TaskId,
	Tx,
} from "../types.ts";
import { placedHead } from "./agent.ts";
import type { InputEntry, QueueMode, Settings, UserInput } from "./types.ts";

/** A user message after omitting undefined properties for storage. */
type StoredBlock<T extends StoredMedia> = T extends StoredMedia ? Omit<T, "data" | "source"> : never;
type InlineBlock = JsonInputContent<Exclude<PersistedContent, StoredMedia>>;
export type InboxContent = string | (InlineBlock | StoredBlock<StoredMedia>)[];

/** Offered on a live connection, still queued until its successor response starts. */
export type SteerReservation = { readonly taskId: TaskId; readonly attempt: number; readonly token: string };

/** A queued submission: user input for a run, with the entry it is placed as when not `pi.user`, or an entry write. */
export type InboxItem =
	| {
			id: SubmissionId;
			mode: "steer" | "followUp";
			content: InboxContent;
			entry?: JsonRepresentation<InputEntry>;
			maxTurns?: number;
			/** Submitted with `onAbort: "keep"`: an abort leaves it queued. */
			onAbort?: "keep";
			reserved?: SteerReservation;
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

/**
 * A queued write must precede all user inputs. A caller applying a prepared boundary can disregard writes that
 * the boundary will settle as stale instead of placing; live steering cannot.
 */
export function selectSteerableInputs(
	items: readonly InboxItem[],
	mode: QueueMode,
	boundary?: Boundary,
): QueuedInput[] {
	if (items.some((item) => item.mode === "write" && (boundary === undefined || !isStale(boundary, item.entry))))
		return [];
	const selected: QueuedInput[] = [];
	for (const item of items) {
		if (item.mode !== "steer" || item.reserved !== undefined) continue;
		selected.push(item);
		if (mode === "one-at-a-time") break;
	}
	return selected;
}

/** Recheck the watch's selection on the Session line before reserving any of it. */
export async function reserveSteerInputs(
	tx: Tx,
	conversationId: ConversationId,
	selected: readonly QueuedInput[],
	reservation: SteerReservation,
	now: number,
): Promise<QueuedInput[]> {
	const { items } = await tx.doc(InboxDoc, conversationId);
	const available = selectSteerableInputs(items, "all");
	if (!selected.every((item, index) => equal(available[index], item))) return [];
	const reserved: QueuedInput[] = [];
	for (const [index, item] of selected.entries()) {
		try {
			// Every runtime commit is backed by the Session's Transaction, which can check without staging.
			await (tx as Transaction).checkEntryAdmission(conversationId, inputDraft(item.content, item.entry, now));
		} catch (error) {
			if (!(error instanceof StorageCapacityError)) throw error;
			tx.settleSubmission(item.id, { status: "unanswered", reason: "input_too_large", detail: error.message });
			await removeInboxItem(tx, conversationId, item.id);
			continue;
		}
		available[index]!.reserved = { ...reservation };
		reserved.push(item);
	}
	return reserved;
}

/** Return an unconfirmed offer, or all of a stopped task's offers, to ordinary queue delivery. */
export async function releaseSteerReservations(
	tx: Tx,
	conversationId: ConversationId,
	taskId?: TaskId,
	token?: string,
): Promise<void> {
	for (const item of (await tx.doc(InboxDoc, conversationId)).items) {
		if (item.mode === "write" || item.reserved === undefined) continue;
		if (taskId !== undefined && item.reserved.taskId !== taskId) continue;
		if (token === undefined || item.reserved.token === token) delete item.reserved;
	}
}

/** Consume exactly the confirmed offer, leaving interleaved follow-ups and later submissions in place. */
export async function removeReservedInputs(
	tx: Tx,
	conversationId: ConversationId,
	selected: readonly QueuedInput[],
	token: string,
): Promise<void> {
	const { items } = await tx.doc(InboxDoc, conversationId);
	let remaining = selected.length;
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index]!;
		if (item.mode !== "steer" || item.reserved?.token !== token) continue;
		if (item.id !== selected[--remaining]?.id) throw new Error("Unexpected reserved steering input");
		items.splice(index, 1);
	}
	if (remaining !== 0) throw new Error("Missing reserved steering input");
}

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
	/** The last explicit run limit among the inputs placed here. */
	readonly maxTurns?: number;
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
			await placedHead(tx, conversationId, entry);
			boundary.head = draft.head === "self" ? entry.id : draft.head;
			if (draft.head === "self") reset = true;
		}
		tx.placeSubmission(item.id, entry.id);
		first ??= entry.id;
	}
	const final = at === "final" || reset;
	const placed: SubmissionId[] = [];
	let maxTurns: number | undefined;
	const placedModes = new Set<"steer" | "followUp">();
	const removed = [...writes];
	for (const [index, item] of items.entries()) {
		if (item.mode === "write" || item.reserved !== undefined || (!final && item.mode === "followUp")) continue;
		const queueMode = item.mode === "steer" ? boundary.steeringMode : boundary.followUpMode;
		if (queueMode !== "all" && placedModes.has(item.mode)) continue;
		let entry: EntryRecord;
		try {
			entry = await appendInput(tx, conversationId, item.content, item.entry, now, true);
		} catch (error) {
			if (!(error instanceof StorageCapacityError) || item.id === admitting) throw error;
			tx.settleSubmission(item.id, { status: "unanswered", reason: "input_too_large", detail: error.message });
			removed.push(index);
			continue;
		}
		tx.placeSubmission(item.id, entry.id);
		placed.push(item.id);
		maxTurns = item.maxTurns ?? maxTurns;
		placedModes.add(item.mode);
		removed.push(index);
		first ??= entry.id;
	}
	removed.sort((a, b) => b - a);
	for (const index of removed) items.splice(index, 1);
	return { users: placed, first, reset, ...(maxTurns === undefined ? {} : { maxTurns }) };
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
	return tx.appendEntry(conversationId, inputDraft(content, entry, now), { admission });
}

function inputDraft(content: UserInput, entry: InputEntry | undefined, now: number): EntryDraft {
	const { kind = UserEntry.kind, data, origin } = entry ?? {};
	return {
		kind,
		...(data === undefined ? {} : { data }),
		model: [inputMessage(content, origin, now)],
	};
}

/** The same raw user message is used for ordinary placement and native live steering. */
export function inputMessage(content: UserInput, origin: MessageOrigin | undefined, timestamp: number) {
	return { role: "user" as const, content, timestamp, ...(origin === undefined ? {} : { origin }) };
}

/** The allowed input entry fields as strict JSON. */
export function pickInputEntry({ kind, data, origin }: InputEntry): JsonRepresentation<InputEntry> {
	return copyJson({ kind, data, origin }, { omitUndefinedProperties: true }) as JsonRepresentation<InputEntry>;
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
export function isStale(boundary: Boundary, entry: EntryDraft | JsonObject): boolean {
	return typeof entry.head === "number" && boundary.head !== undefined && entry.head < boundary.head;
}

/** Remove a withdrawn item unless it may already have reached the model; the caller settles it. */
export async function removeInboxItem(tx: Tx, conversationId: ConversationId, id: SubmissionId): Promise<boolean> {
	const items = (await tx.doc(InboxDoc, conversationId)).items;
	const index = items.findIndex((item) => item.id === id);
	const item = items[index];
	if (item?.mode === "steer" && item.reserved !== undefined) return false;
	if (index >= 0) items.splice(index, 1);
	return true;
}

/**
 * Withdraw the queued inputs of a conversation as `Conversation.abort()` and abort cascades do: each settles
 * `unanswered` with reason `aborted` and leaves the inbox, except those submitted with `onAbort: "keep"`; queued writes
 * stay for later placement. Returns the withdrawn inputs in ID order as drafts of `tx`, revoked when it ends: a caller
 * that keeps them copies them (`withdrawnInput`); one that doesn't costs no copy.
 */
export async function withdrawAbortedInputs(tx: Tx, conversationId: ConversationId): Promise<QueuedInput[]> {
	await releaseSteerReservations(tx, conversationId);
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
