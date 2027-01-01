// The transcript's rows (pure), from the entries the page holds and the live slices.
// The committed part is recomputed only when the entries change (a commit, a page), never per token; the live tail per
// frame, but a new array only when its rows come or go. A script's nested calls are keyed alike settled and live, so
// the list keeps their place. Every row comes from the row cache: an unchanged row is the same object.

import { githubTags, repairOpenEnd } from "@earendil-works/elanor-markdown/core";
import type { EntryId, TaskId } from "@earendil-works/pi-durable";
import { type EpochMs, epochOf, type JsonObject, SilentTurnEntry } from "@earendil-works/pi-roam/v1";
import { drawnInput, INPUT_ENTRY, type InputAuthor, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import {
	type AssistantMessage,
	type EntryRecord,
	isPersistentDeadlineExceeded,
	type TranscriptItem,
} from "@earendil-works/pi-roam/v1/web";
import { hiddenTools, isStandalone, type ListedCall, listedArgs, listedCalls, type Standalone } from "./cards.ts";
import { answerOf, contextText, entryTime } from "./content.ts";
import type { NestedCall } from "./contract.web.ts";
import { type Detail, groupsNotes } from "./detail.ts";
import { type LiveSlices, showsQueuedInput } from "./live-store.ts";
import type { RowCache } from "./row-cache.ts";
import { entryOf } from "./run-times.ts";

/**
 * A tool call as rows carry it: its tool call id (pi-ai's), name and arguments, the answer that made it, and its result
 * once there. `kind` says where it came from: the answer that made it (`call`), or only its result, the call lying
 * outside the loaded entries (`result`: no arguments known, so it gets the generic card, never its tool's card).
 */
export type CallRef = {
	readonly kind: "call" | "result";
	readonly toolCall: string;
	readonly name: string;
	readonly args: JsonObject;
	readonly entry: EntryRecord;
	readonly result: EntryRecord | undefined;
};

/** One step of a run: a tool call, an answer's thinking, or (at detail 1) an answer's text that calls follow. */
export type Step =
	| { readonly kind: "call"; readonly call: CallRef }
	| { readonly kind: "thought"; readonly entry: EntryRecord }
	| { readonly kind: "note"; readonly entry: EntryRecord };

const NOTE_PREFIX = "w:";

/**
 * A step's id in its run: a call's tool call id, a thought's answer's time (`t:<time>`, which the streaming answer has
 * before its entry does), a note's (`w:<time>`). Its run's line names its items by it, and the steps view names a run
 * by its first step's: a row's key follows the row before it, so a page loaded above could give another run the key a
 * run had.
 */
export function stepId(step: Step): string {
	switch (step.kind) {
		case "call":
			return step.call.toolCall;
		case "thought":
			return thoughtId(entryTime(step.entry));
		case "note":
			return noteId(step.entry);
	}
}

/** The id of a note, also when the same assistant message shows as a separate answer. */
function noteId(entry: EntryRecord): string {
	return `${NOTE_PREFIX}${entryTime(entry)}`;
}

/** The id of the thought of the answer written at `at`. */
export function thoughtId(at: number): string {
	return `t:${at}`;
}

/** Where calls' results for the reader show, by their cards (`resultPlacement`, `cards.ts`). */
export type ResultPlacement = {
	/** Whether `call`'s result shows, in place (its card's `hasResult`). */
	readonly of: (call: CallRef) => boolean;
	/** Settled script `call`'s calls whose results show at its place, in order, as their cards get them. */
	readonly nested: (call: CallRef) => readonly NestedCall[];
};

/** A result for the reader: a call's own, or settled script `call`'s call `nested`, built once with the rows. */
export type ResultRef =
	| { readonly kind: "call"; readonly call: CallRef }
	| { readonly kind: "nested"; readonly call: CallRef; readonly nested: NestedCall };

/** What a marker row marks: a context change or a cut-off answer. */
export type MarkerKind = "compacted" | "handoff" | "reset" | "interrupted" | "stopped";

/** A gap between entries the page holds (Durable's), which the row loads when shown. */
export type Gap = Extract<TranscriptItem, { kind: "gap" }>;

/** One spawn call collapsed into a `swarm-calls` row: a direct tool call or a settled script's nested spawn. */
export type SwarmCallItem =
	| { readonly kind: "call"; readonly call: CallRef }
	| { readonly kind: "nested"; readonly call: CallRef; readonly toolCall: string; readonly listed: ListedCall };

/** One committed row. */
export type Row =
	/** The top edge: earlier entries to load (`more`), or the conversation's start. */
	| { readonly kind: "edge"; readonly key: "edge"; readonly more: boolean }
	| { readonly kind: "gap"; readonly key: string; readonly gap: Gap }
	/** A message to the agent. */
	| { readonly kind: "user"; readonly key: string; readonly entry: EntryRecord }
	/**
	 * An answer's text (its thinking is its run's); `final` when its turn is over, with its foot.
	 * `alone`: it stands where its run's line waited (`inPlaceOf`), that line's key.
	 */
	| {
			readonly kind: "answer";
			readonly key: string;
			/** The row's key while its text was streaming. */
			readonly streamingKey: string;
			readonly entry: EntryRecord;
			readonly final: boolean;
			/** A silent answer's run can have more tool steps until this settlement entry. */
			readonly silenceEnd?: EntryId;
			readonly alone: string | undefined;
	  }
	/**
	 * A run's steps. `answeredAt`: the run ends in an answer of only thinking (no text, no calls), whose time the row
	 * reports shown, as the read mark counts it an answer. `state`: `settled` as `committedRows` builds it; the
	 * transcript sets its run's line's while the agent works (`goingIndex`, `goingRow`).
	 */
	| {
			readonly kind: "activity";
			readonly key: string;
			readonly steps: readonly Step[];
			readonly answeredAt: EpochMs | undefined;
			readonly state: RunState;
	  }
	/** A `standalone` tool's call, a row of its own outside its run. */
	| { readonly kind: "call"; readonly key: string; readonly call: CallRef }
	/** At detail 4, a call as a row of its own: its words and status, as its step in the steps view. */
	| { readonly kind: "step"; readonly key: string; readonly call: CallRef }
	/**
	 * At detail 3 and 4, an answer's thinking as a row of its own: closed at 3, open at 4. `answeredAt` as an activity's:
	 * its answer was only thinking.
	 */
	| {
			readonly kind: "thought";
			readonly key: string;
			readonly entry: EntryRecord;
			readonly open: boolean;
			readonly answeredAt: EpochMs | undefined;
	  }
	/** What calls made for the reader, in place: one call's result, or a settled script's calls', one below the other. */
	| { readonly kind: "results"; readonly key: string; readonly results: readonly ResultRef[] }
	/** A settled script's call of a `standalone` tool (`toolCall`, its call id), right after the script's activity. */
	| { readonly kind: "nested"; readonly key: string; readonly call: CallRef; readonly toolCall: string }
	/** Two or more consecutive subagent spawn calls collapsed into one scannable swarm summary strip. */
	| { readonly kind: "swarm-calls"; readonly key: string; readonly items: readonly SwarmCallItem[] }
	/** Two or more consecutive reports from distinct subagents collapsed into one scannable swarm summary strip. */
	| { readonly kind: "swarm-reports"; readonly key: string; readonly entries: readonly EntryRecord[] }
	/**
	 * One or more consecutive internal updates (single subagent report, agent/Intercom message, plugin notice, or mixed
	 * non-person updates) collapsed into an Activity strip.
	 */
	| { readonly kind: "updates"; readonly key: string; readonly entries: readonly EntryRecord[] }
	/** Another plugin's entry kind, drawn by its renderer (or its model message). */
	| { readonly kind: "entry"; readonly key: string; readonly entry: EntryRecord }
	| {
			readonly kind: "marker";
			readonly key: string;
			readonly entry: EntryRecord;
			readonly marks: MarkerKind;
			/** The committed text this marker can open. Checked once, not every time the row scrolls into view. */
			readonly view?: "summary" | "note" | undefined;
	  }
	/** One generation's failed attempts, separate from the partial content they produced. */
	| {
			readonly kind: "failed";
			readonly key: string;
			readonly entry: EntryRecord;
			readonly earlier?: readonly EntryRecord[];
			readonly latest?: true;
	  }
	/** An answer cut off before completion: its truncation notice. */
	| { readonly kind: "truncated"; readonly key: string; readonly entry: EntryRecord };

/** A committed steps route target and the actual step that identifies it in the transcript. */
type ActivityTarget = {
	readonly kind: "step" | "run";
	readonly row: Extract<Row, { kind: "activity" }>;
	readonly step: string;
};

/**
 * Where a run's line stands: `settled` (over, or not the run going on now); `going`: the run the agent works on, which
 * also shows the streaming answer's steps before its text; `answered`: the streaming answer has words, which end the
 * run (its line quiet, its summary), its steps before them shown until it is committed.
 */
export type RunState = "settled" | "going" | "answered";

/** One row of the live tail. */
export type TailRow =
	/**
	 * The run's line while no committed activity stands for it, keyed as its activity will be: before its first step
	 * ("Working…"), with the streaming answer's steps before its text; `after`: with the streaming answer's calls after
	 * its text (a note, then calls), keyed after the answer.
	 */
	| {
			readonly kind: "working";
			readonly key: string;
			readonly after: boolean;
			readonly state: Exclude<RunState, "settled">;
	  }
	/** The answer being written; `alone`: it stands where the run's line waited, that line's key. */
	| { readonly kind: "streaming"; readonly key: string; readonly alone: string | undefined }
	| { readonly kind: "queued"; readonly key: string; readonly item: number }
	/** The reader's message handed into the conversation, on its way (`handed-sends.tsx`): its send's id. */
	| { readonly kind: "handed"; readonly key: string; readonly id: string }
	/** A compaction running: its Durable task, which its Cancel names. */
	| { readonly kind: "compacting"; readonly key: string; readonly task: number }
	| { readonly kind: "run-failed"; readonly key: string }
	| { readonly kind: "retrying"; readonly key: string; readonly detail: string | undefined }
	| { readonly kind: "stopped"; readonly key: string }
	/** A running script's call of a `standalone` tool (`toolCall`), its script's call `parent`. */
	| { readonly kind: "live-nested"; readonly key: string; readonly parent: string; readonly toolCall: string }
	/** Two or more consecutive live script subagent spawn calls collapsed into one swarm strip. */
	| {
			readonly kind: "live-swarm-nested";
			readonly key: string;
			readonly items: readonly { readonly parent: string; readonly toolCall: string }[];
	  };

/** The place above a run of the agent (the `RunHead` token); `after`: the entry the run follows. */
export type RunHeadRow = { readonly kind: "run-head"; readonly key: string; readonly after: EntryId | undefined };

/** Any row the list draws. */
export type AnyRow = Row | TailRow | RunHeadRow;

/** The raw HTML an answer's Markdown draws, GitHub's (`answer-markdown.tsx`); the streaming row repairs with it too. */
export const ANSWER_TAGS = githubTags;

/** An answer's row: committed (`answer`) or being written (`streaming`); one component draws both. */
export type AnswerRowOf = Extract<AnyRow, { readonly kind: "answer" | "streaming" }>;

/** The committed entry of a message row, including a drawn plugin input. */
export function messageEntry(row: AnyRow): EntryId | undefined {
	return row.kind === "answer" || row.kind === "user" || row.kind === "entry" ? row.entry.id : undefined;
}

/** Whether `row` renders committed entry `entry` (directly or inside a collapsed `swarm-reports` / `updates` strip). */
export function rowHasEntry(row: AnyRow, entry: EntryId): boolean {
	if (messageEntry(row) === entry) return true;
	return (row.kind === "swarm-reports" || row.kind === "updates") && row.entries.some((each) => each.id === entry);
}

/**
 * A row's scroll anchor, which names that row only: committed messages by their entry (also when their streaming/render
 * key changes), a run's row by its last step (its key follows the row before it, so the run right below the window's
 * edge takes another key once an earlier page arrives, and the run before it takes its key: `afterKey`).
 */
export function scrollAnchor(row: AnyRow): string {
	if (row.kind === "activity") return `run:${stepId(row.steps.at(-1)!)}`;
	if (row.kind === "swarm-reports" || row.kind === "updates") return `entry:${row.entries[0]!.id}`;
	const entry = messageEntry(row);
	return entry === undefined ? row.key : `entry:${entry}`;
}

/** An unambiguous streaming anchor still points to this answer after it commits. */
export function scrollAnchorAlias(row: AnyRow): string | undefined {
	return row.kind === "answer" && row.key === row.streamingKey ? row.streamingKey : undefined;
}

/**
 * The committed entry of a scroll anchor (a message's own, the one a run follows), checked because Chrome restores it
 * from tab storage.
 */
export function anchoredEntry(anchor: string): EntryId | undefined {
	const prefix = ["entry:", "head:"].find((each) => anchor.startsWith(each));
	if (prefix === undefined) return undefined;
	const id = anchor.slice(prefix.length);
	const entry = Number(id);
	return Number.isSafeInteger(entry) && entry > 0 && String(entry) === id ? (entry as EntryId) : undefined;
}

/**
 * The entry kinds the rows know (Durable's built-in ones, and the harness's input entry); any other is another
 * plugin's (`entry`).
 */
const KNOWN = {
	input: INPUT_ENTRY,
	user: "pi.user",
	assistant: "pi.assistant",
	toolResult: "pi.tool-result",
	silentTurn: SilentTurnEntry.kind,
	compaction: "pi.compaction",
	reset: "pi.reset",
	system: "pi.system",
	// A person's message to the people here (chat mode): a message row as an input's.
	chat: ChatEntry.kind,
} as const;

/** A script's call's row key, the same live and settled. */
export function nestedKey(toolCall: string): string {
	return `n:${toolCall}`;
}

/** The response an answer belongs to: its start time, the same while it streams and once committed. */
export function answerKey(message: { readonly timestamp: number }): string {
	return `a:${message.timestamp}`;
}

/**
 * The key of a run's activity, or of a compaction's marker (`prefix`): the key of the row before it. So the line that
 * stands for a run before anything of it is committed ("Working…", a thought streaming), keyed by the last committed
 * row then, is the one element the run's committed steps and summary go on (Elanor's Ticker and Marker: one element per
 * run, or it neither rolls nor announces its end), as is "Compacting context…" with its "Context compacted". The cost:
 * a row right below the window's top edge or a gap changes its key once earlier entries load there (it mounts again;
 * the steps view keeps its run: it names it by its first step, `stepId`).
 */
export function afterKey(prefix: "act" | "cmp", before: string): string {
	return `${prefix}:${before}`;
}

/**
 * One append history's indexes and rendering checkpoints. A result, timestamp collision, or silent turn can revise
 * an earlier entry; only the suffix from that entry is replayed. Ordinary appends resume the active group.
 */
export class CommittedRowState {
	readonly results = new Map<string, EntryRecord>();
	readonly called = new Map<string, number>();
	readonly duplicateAnswerTimes = new Set<number>();
	readonly silentAnswers = new Map<EntryId, EntryId>();
	readonly failedAttempts = new Map<TaskId, { readonly at: number; readonly entries: EntryRecord[] }>();
	readonly #resultAt = new Map<string, number>();
	readonly #answerAt = new Map<EntryId, number>();
	readonly #answerTimes = new Map<number, number>();
	#length = 0;
	readonly rows: Row[] = [];
	readonly placed: Row[] = [];
	readonly presented: Row[] = [];
	readonly checkpoints: RowCheckpoint[] = [];
	preview: Row | undefined;

	/** Indexes only the appended items and answers the earliest item they can change. */
	append(items: readonly TranscriptItem[]): number {
		let changed = this.#length;
		for (let at = this.#length; at < items.length; at++) {
			const item = items[at]!;
			if (item.kind !== "entry") continue;
			const { entry } = item;
			const message = entry.model?.[0];
			if (entry.kind === KNOWN.assistant && message?.role === "assistant") {
				this.#answerAt.set(entry.id, at);
				const before = this.#answerTimes.get(message.timestamp);
				if (before === undefined) this.#answerTimes.set(message.timestamp, at);
				else if (!this.duplicateAnswerTimes.has(message.timestamp)) {
					this.duplicateAnswerTimes.add(message.timestamp);
					changed = Math.min(changed, before);
				}
				for (const part of message.content) {
					if (part.type !== "toolCall" || this.called.has(part.id)) continue;
					this.called.set(part.id, at);
					changed = Math.min(changed, this.#resultAt.get(part.id) ?? at);
				}
				if (message.stopReason === "error" && entry.byTaskId !== undefined) {
					const failed = this.failedAttempts.get(entry.byTaskId);
					if (failed === undefined) this.failedAttempts.set(entry.byTaskId, { at, entries: [entry] });
					else {
						failed.entries.push(entry);
						changed = Math.min(changed, failed.at);
					}
				}
			} else if (entry.kind === KNOWN.toolResult) {
				const id = (message as { toolCallId?: string } | undefined)?.toolCallId;
				if (id === undefined) continue;
				if (!this.#resultAt.has(id)) this.#resultAt.set(id, at);
				this.results.set(id, entry);
				changed = Math.min(changed, this.called.get(id) ?? at);
			} else if (SilentTurnEntry.is(entry) && entry.data.reply !== null) {
				this.silentAnswers.set(entry.data.reply, entry.id);
				changed = Math.min(changed, this.#answerAt.get(entry.data.reply) ?? at);
			}
		}
		this.#length = items.length;
		return changed;
	}
}

type RowCheckpoint = {
	readonly rows: number;
	readonly activity: ActivityCheckpoint;
	readonly requests: number;
	readonly userRow: number;
	readonly requestsBeforeUser: number;
};

/**
 * The committed rows of `items`, each row from `cache` (see the file's head). Indexes new entries and resumes the
 * rows at the earliest entry they changed. A result whose call lies outside the loaded items (above the window)
 * is a call of its own until a page brings the call. `standalone` names tools drawn in their own row; `placement`
 * says where their results show; `detail` says how much of a turn shows.
 */
export function committedRows(
	items: readonly TranscriptItem[],
	cache: RowCache<Row>,
	calls: CallCache,
	standalone: Standalone,
	placement: ResultPlacement,
	detail: Detail,
	revealEntry?: EntryId,
	hidden: ReadonlySet<string> = hiddenTools(undefined),
	state = new CommittedRowState(),
): readonly Row[] {
	const start = state.append(items);
	const { rows, placed, checkpoints, presented } = state;
	const appendOnly = start === checkpoints.length - 1;
	const before = checkpoints[start];
	const kept = before?.rows ?? 0;
	const replaced = rows.slice(kept);
	if (state.preview !== undefined) replaced.push(state.preview);
	rows.length = kept;
	checkpoints.length = start;
	let requests = before?.requests ?? 0;
	let userRow = before?.userRow ?? 0;
	let requestsBeforeUser = before?.requestsBeforeUser ?? 0;
	const activity = new Activity(rows, cache, standalone, placement, detail, hidden, before?.activity);
	if (before === undefined) {
		const more = items[0]?.kind === "earlier";
		rows.push(cache.row("edge", [more], () => ({ kind: "edge", key: "edge", more })));
	}
	const checkpoint = (): RowCheckpoint => ({
		rows: rows.length,
		activity: activity.checkpoint(),
		requests,
		userRow,
		requestsBeforeUser,
	});
	for (let at = start; at < items.length; at++) {
		checkpoints.push(checkpoint());
		const item = items[at]!;
		if (item.kind === "earlier") continue;
		if (item.kind === "gap") {
			activity.flush();
			const key = `gap:${item.after}`;
			rows.push(cache.row(key, [item], () => ({ kind: "gap", key, gap: item })));
			continue;
		}
		const entry = item.entry;
		switch (entry.kind) {
			case KNOWN.toolResult: {
				const result = entry.model?.[0] as { toolCallId?: string; toolName?: string } | undefined;
				if (
					result?.toolCallId !== undefined &&
					!state.called.has(result.toolCallId) &&
					!hidden.has(result.toolName ?? "")
				) {
					activity.call(calls.ofResult(entry, result.toolCallId));
				}
				break;
			}
			case KNOWN.system:
				break;
			case KNOWN.silentTurn:
				activity.endTurn();
				break;
			case KNOWN.assistant:
				assistantRows(
					entry,
					state.results,
					activity,
					rows,
					cache,
					calls,
					state.duplicateAnswerTimes,
					revealEntry,
					state.silentAnswers.get(entry.id),
					entry.byTaskId === undefined ? undefined : state.failedAttempts.get(entry.byTaskId)?.entries,
				);
				break;
			case KNOWN.input:
			case KNOWN.user:
			case KNOWN.chat: {
				activity.flush();
				userRow = rows.length;
				requestsBeforeUser = requests;
				const key = `e:${entry.id}`;
				rows.push(cache.row(key, [entry], () => ({ kind: "user", key, entry })));
				break;
			}
			case KNOWN.compaction: {
				activity.flush();
				const key = afterKey("cmp", rows.at(-1)!.key);
				rows.push(
					cache.row(key, [entry], () => ({
						kind: "marker",
						key,
						entry,
						marks: "compacted",
						view: contextText(entry) === undefined ? undefined : "summary",
					})),
				);
				break;
			}
			case KNOWN.reset: {
				activity.flush();
				const key = `m:${entry.id}`;
				rows.push(
					cache.row(key, [entry], () =>
						contextText(entry) === undefined
							? { kind: "marker", key, entry, marks: "reset" }
							: { kind: "marker", key, entry, marks: "handoff", view: "note" },
					),
				);
				break;
			}
			default: {
				activity.flush();
				if (entry.kind === "pi.things.request") requests++;
				const key = `e:${entry.id}`;
				rows.push(cache.row(key, [entry], () => ({ kind: "entry", key, entry })));
			}
		}
	}
	checkpoints.push(checkpoint());
	state.preview = activity.preview();
	if (state.preview !== undefined) rows.push(state.preview);
	// A request can move only within its turn, never across a user row. Re-read those rows only if a request in the
	// affected turn may move; a historical request does not make new appends walk that history.
	const needsPlacement =
		requests > (before === undefined ? 0 : appendOnly ? before.requests : before.requestsBeforeUser);
	const placeFrom = needsPlacement ? (before?.userRow ?? 0) : kept;
	const dirtyFrom = Math.min(placeFrom, placed.length);
	const nestedIndex = new Map<CallRef, ReadonlyMap<string, ListedCall>>();
	if (needsPlacement) {
		placed.length = placeFrom;
		for (const row of placeRequestRows(rows.slice(placeFrom))) placed.push(row);
	} else {
		placed.length = kept;
		for (let at = kept; at < rows.length; at++) placed.push(rows[at]!);
	}
	let collapseFrom = before === undefined ? 0 : dirtyFrom;
	if (collapseFrom > 0) {
		const tailKind = swarmKindOf(placed[collapseFrom - 1]!, nestedIndex);
		if (tailKind !== undefined) {
			while (collapseFrom > 0 && swarmKindOf(placed[collapseFrom - 1]!, nestedIndex) === tailKind) {
				collapseFrom--;
			}
		}
	}
	let presentedFrom = 0;
	if (before !== undefined && collapseFrom > 0) {
		const anchor = placed[collapseFrom - 1]!;
		const anchorAt = findPresentedAnchor(presented, anchor);
		if (anchorAt === -1) {
			collapseFrom = 0;
			presentedFrom = 0;
		} else {
			presentedFrom = anchorAt + 1;
		}
	}
	const replacedSwarms =
		before === undefined
			? []
			: presented
					.slice(presentedFrom)
					.filter((row) => row.kind === "swarm-calls" || row.kind === "swarm-reports" || row.kind === "updates");
	presented.length = presentedFrom;
	for (const row of collapseSwarms(placed.slice(collapseFrom), cache, nestedIndex)) presented.push(row);
	if (state.preview !== undefined) rows.pop();
	cache.sweep(before === undefined ? undefined : [...replaced, ...replacedSwarms]);
	return presented.slice();
}

/** Canonical tool name for subagent delegation spawns (built-in `pi.subagents` plugin). */
export const SUBAGENT_SPAWN_TOOL = "pi__subagents__tools__spawn";

/** Indexes a settled script call's `listedCalls` by nested `toolCall` id once per `CallRef` to keep collapse O(N). */
function nestedCallIndex(
	cache: Map<CallRef, ReadonlyMap<string, ListedCall>>,
	call: CallRef,
): ReadonlyMap<string, ListedCall> {
	const existing = cache.get(call);
	if (existing !== undefined) return existing;
	const byId = new Map<string, ListedCall>();
	for (const listed of listedCalls(call) ?? []) {
		byId.set(`${call.toolCall}/c${listed.id}`, listed);
	}
	cache.set(call, byId);
	return byId;
}

/** Extracts a `SwarmCallItem` when `row` is a subagent spawn row (direct or settled script call). */
function swarmCallItemOf(
	row: Row,
	nestedIndex: Map<CallRef, ReadonlyMap<string, ListedCall>>,
): SwarmCallItem | undefined {
	if (row.kind === "call" && row.call.name === SUBAGENT_SPAWN_TOOL) return { kind: "call", call: row.call };
	if (row.kind === "nested") {
		const listed = nestedCallIndex(nestedIndex, row.call).get(row.toolCall);
		if (listed?.name === SUBAGENT_SPAWN_TOOL) {
			return { kind: "nested", call: row.call, toolCall: row.toolCall, listed };
		}
	}
	return undefined;
}

/** Whether `author` is an internal non-person update (subagent report, agent/Intercom message, or plugin notice). */
export type InternalUpdateAuthor = Extract<InputAuthor, { readonly kind: "subagent" | "agent" | "plugin" }>;

/** Type guard matching internal non-person update authors (`subagent`, `agent`, `plugin`); never human/chat/conversation. */
export function isInternalUpdateAuthor(author: InputAuthor | undefined): author is InternalUpdateAuthor {
	return author !== undefined && (author.kind === "subagent" || author.kind === "agent" || author.kind === "plugin");
}

/** Extracts the internal update author when `row` is a foldable internal update (`user` or plugin-drawn `entry`). */
function internalUpdateAuthor(row: Row): InternalUpdateAuthor | undefined {
	if (row.kind !== "user" && row.kind !== "entry") return undefined;
	const author = inputAuthor(row.entry);
	return isInternalUpdateAuthor(author) ? author : undefined;
}

/** Classifies whether `row` participates in a collapsible swarm/update run (`spawn` or `update`). */
function swarmKindOf(
	row: Row,
	nestedIndex: Map<CallRef, ReadonlyMap<string, ListedCall>>,
): "spawn" | "update" | undefined {
	if (swarmCallItemOf(row, nestedIndex) !== undefined) return "spawn";
	if (internalUpdateAuthor(row) !== undefined) return "update";
	return undefined;
}

/** Finds the index of the unchanged non-swarm anchor row in `presented` (scanning backward from the suffix). */
function findPresentedAnchor(presented: readonly Row[], anchor: Row): number {
	for (let index = presented.length - 1; index >= 0; index--) {
		if (presented[index] === anchor) return index;
	}
	return -1;
}

/**
 * Collapses runs of `>= 2` consecutive subagent spawn rows into one `swarm-calls` strip, runs of `>= 2` consecutive
 * pure subagent report entries into one `swarm-reports` strip, and any other run of `>= 1` consecutive internal
 * non-person updates (single subagent report, agent/Intercom messages, plugin notices, or mixed runs) into one
 * collapsed-by-default `updates` Activity strip. Single spawns and all human/chat/conversation rows stay individual.
 */
function collapseSwarms(
	rows: readonly Row[],
	cache: RowCache<Row>,
	nestedIndex: Map<CallRef, ReadonlyMap<string, ListedCall>>,
): readonly Row[] {
	const out: Row[] = [];
	let index = 0;
	while (index < rows.length) {
		const row = rows[index]!;
		const spawn = swarmCallItemOf(row, nestedIndex);
		if (spawn !== undefined) {
			const items: SwarmCallItem[] = [spawn];
			const inputs: unknown[] = [spawn.call, spawn.kind === "nested" ? spawn.toolCall : ""];
			let end = index + 1;
			while (end < rows.length) {
				const next = swarmCallItemOf(rows[end]!, nestedIndex);
				if (next === undefined) break;
				items.push(next);
				inputs.push(next.call, next.kind === "nested" ? next.toolCall : "");
				end++;
			}
			if (items.length >= 2) {
				const key = `swarm-c:${row.key}`;
				out.push(cache.row(key, inputs, () => ({ kind: "swarm-calls", key, items })));
				index = end;
				continue;
			}
		}
		const updateAuthor = internalUpdateAuthor(row);
		if (updateAuthor !== undefined && (row.kind === "user" || row.kind === "entry")) {
			const entries: EntryRecord[] = [row.entry];
			let allSubagent = updateAuthor.kind === "subagent";
			let end = index + 1;
			while (end < rows.length) {
				const nextRow = rows[end]!;
				const nextAuthor = internalUpdateAuthor(nextRow);
				if (nextAuthor === undefined || (nextRow.kind !== "user" && nextRow.kind !== "entry")) break;
				allSubagent &&= nextAuthor.kind === "subagent";
				entries.push(nextRow.entry);
				end++;
			}
			// Share one stable key across 1-entry `updates` and 2+ `swarm-reports` anchored at the same first entry so
			// growing from 1 report to 2 preserves expanded state and focus.
			const key = `u:${row.entry.id}`;
			if (allSubagent && entries.length >= 2) {
				out.push(cache.row(key, entries, () => ({ kind: "swarm-reports", key, entries })));
			} else {
				out.push(cache.row(key, entries, () => ({ kind: "updates", key, entries })));
			}
			index = end;
			continue;
		}
		out.push(row);
		index++;
	}
	return out;
}

/** Place a request next to its loaded call, keeping the committed row as its anchor. */
function placeRequestRows(rows: readonly Row[]): readonly Row[] {
	const byCall = new Map<string, Row>();
	const after = new Map<Row, Row[]>();
	const moved = new Set<Row>();
	const remember = (call: CallRef, row: Row) => {
		if (call.kind !== "call") return;
		byCall.set(call.toolCall, row);
		for (const nested of listedCalls(call) ?? []) byCall.set(`${call.toolCall}/c${nested.id}`, row);
	};
	for (const row of rows) {
		if (row.kind === "activity") {
			for (const step of row.steps) if (step.kind === "call") remember(step.call, row);
		} else if (row.kind === "step" || row.kind === "call") remember(row.call, row);
		else if (row.kind === "nested") byCall.set(row.toolCall, row);
		else if (
			row.kind === "gap" ||
			row.kind === "user" ||
			row.kind === "marker" ||
			(row.kind === "answer" && row.final)
		)
			// A gap or a later turn is a boundary. A delayed placement keeps its chronological position there.
			byCall.clear();
		else if (row.kind === "entry" && row.entry.kind === "pi.things.request") {
			// Stored JSON: only the issuing id is read here. The renderer checks the rest of the payload.
			const data = row.entry.data;
			const toolCall = typeof data === "object" && data !== null && "toolCall" in data ? data.toolCall : undefined;
			const source = typeof toolCall === "string" ? byCall.get(toolCall) : undefined;
			if (source === undefined) continue;
			const following = after.get(source);
			if (following === undefined) after.set(source, [row]);
			else following.push(row);
			moved.add(row);
		}
	}
	return moved.size === 0 ? rows : rows.flatMap((row) => (moved.has(row) ? [] : [row, ...(after.get(row) ?? [])]));
}

/**
 * An answer's rows: its thinking into its run's activity, its text as an answer row (ending the run; at detail 1 a note
 * of the run when calls follow), its calls into the run after it, a stop or failure.
 */
function assistantRows(
	entry: EntryRecord,
	results: ReadonlyMap<string, EntryRecord>,
	activity: Activity,
	rows: Row[],
	cache: RowCache<Row>,
	calls: CallCache,
	duplicateAnswerTimes: ReadonlySet<number>,
	revealEntry: EntryId | undefined,
	silenceEnd: EntryId | undefined,
	failedAttempts: readonly EntryRecord[] | undefined,
): void {
	const message = entry.model?.[0] as AssistantMessage | undefined;
	if (message === undefined) return;
	const parts = message.content;
	const text = parts.some((part) => part.type === "text" && part.text.trim() !== "");
	const thinking = parts.some((part) => part.type === "thinking" && part.thinking.trim() !== "");
	const toolCalls = parts.filter((part) => part.type === "toolCall");
	const called = toolCalls.filter((part) => !activity.hidden.has(part.name));
	const expired = isPersistentDeadlineExceeded(message);
	const final = (toolCalls.length === 0 || silenceEnd !== undefined) && !expired;
	const onlyThinking = thinking && !text && toolCalls.length === 0 && !expired;
	if (thinking) activity.thought(entry, onlyThinking ? epochOf(message.timestamp) : undefined);
	// A referenced answer must be readable even at the detail level that groups it under Steps.
	if (text && activity.notes && !final && entry.id !== revealEntry) activity.note(entry);
	else if (text) {
		activity.flush();
		const stream = answerKey(message);
		// Usually the committed row takes over the live row. When timestamps collide, each committed answer keeps
		// an independent row, height and scroll anchor.
		const key = duplicateAnswerTimes.has(message.timestamp) ? `${stream}:${entry.id}` : stream;
		const alone = inPlaceOf(rows.at(-1)!);
		rows.push(
			cache.row(key, [entry, alone, final, silenceEnd], () => ({
				kind: "answer",
				key,
				streamingKey: stream,
				entry,
				final,
				...(silenceEnd === undefined ? {} : { silenceEnd }),
				alone,
			})),
		);
	}
	for (const part of called) activity.call(calls.of(part, entry, results.get(part.id)));
	const truncated = message.stopReason === "length" && !expired;
	// A turn ends with its answer (no calls), a stop, a failure, or a length truncation (not an expired persistent deadline).
	const ended =
		(toolCalls.length === 0 && !expired) ||
		message.stopReason === "aborted" ||
		message.stopReason === "error" ||
		truncated;
	if (message.stopReason === "aborted") {
		activity.flush();
		const key = `stop:${entry.id}`;
		rows.push(cache.row(key, [entry], () => ({ kind: "marker", key, entry, marks: "interrupted" })));
	} else if (message.stopReason === "error" && (failedAttempts === undefined || failedAttempts.at(-1) === entry)) {
		activity.flush();
		const key = `fail:${failedAttempts?.[0]?.id ?? entry.id}`;
		const attempts = failedAttempts?.slice() ?? [entry];
		rows.push(
			cache.row(key, attempts, () => ({
				kind: "failed",
				key,
				entry,
				...(attempts.length === 1 ? {} : { earlier: attempts.slice(0, -1) }),
			})),
		);
	} else if (truncated) {
		activity.flush();
		const key = `trunc:${entry.id}`;
		rows.push(cache.row(key, [entry], () => ({ kind: "truncated", key, entry })));
	}
	if (ended) activity.endTurn();
}

/**
 * A run of steps (calls and thoughts; at detail 1 notes too) between two texts, being collected into one activity row;
 * at detail 3 and 4 a thought, at 4 a call, is a row of its own instead.
 */
class Activity {
	readonly #rows: Row[];
	readonly #cache: RowCache<Row>;
	readonly #standalone: Standalone;
	readonly #placement: ResultPlacement;
	readonly #detail: Detail;
	readonly #rebuilding: boolean;
	readonly hidden: ReadonlySet<string>;
	#steps: Step[];
	#answeredAt: EpochMs | undefined;
	#version: number;

	constructor(
		rows: Row[],
		cache: RowCache<Row>,
		standalone: Standalone,
		placement: ResultPlacement,
		detail: Detail,
		hidden: ReadonlySet<string>,
		before?: ActivityCheckpoint,
	) {
		this.#rows = rows;
		this.#cache = cache;
		this.#standalone = standalone;
		this.#placement = placement;
		this.#detail = detail;
		this.#rebuilding = before === undefined;
		this.hidden = hidden;
		this.#steps = before?.steps ?? [];
		this.#version = before?.version ?? 0;
		if (before !== undefined) {
			this.#steps.length = before.length;
			this.#answeredAt = before.answeredAt;
		}
	}

	/** An append resumes the current group without rereading any of the entries that formed it. */
	checkpoint(): ActivityCheckpoint {
		return {
			steps: this.#steps,
			length: this.#steps.length,
			answeredAt: this.#answeredAt,
			version: this.#version,
		};
	}

	/** Whether texts that calls follow are the run's notes (detail 1), not answers of their own. */
	get notes(): boolean {
		return groupsNotes(this.#detail);
	}

	/**
	 * Adds `call` to the run; a `standalone` tool's call (known by its call, not only its result) ends the run and is a
	 * row of its own, and a settled script with calls of one ends the run with them after it; at detail 4 every call is a
	 * `step` row. A call whose result shows in place ends the run with its result after it (live while it runs: the line
	 * before it goes on until then, `goingIndex`); one whose result shows after the answer, and at detail 1 every one,
	 * waits for the turn's end.
	 */
	call(call: CallRef): void {
		if (this.hidden.has(call.name)) return;
		if (
			call.kind === "call" &&
			isStandalone(this.#standalone, call.name, () => ({ kind: "object", value: call.args }))
		) {
			this.flush();
			const key = `c:${call.toolCall}`;
			this.#rows.push(this.#cache.row(key, [call], () => ({ kind: "call", key, call })));
			return;
		}
		if (this.#detail === 4) {
			const key = `s:${call.toolCall}`;
			this.#rows.push(this.#cache.row(key, [call], () => ({ kind: "step", key, call })));
		} else {
			this.#steps.push({ kind: "call", call });
			this.#version = this.#cache.nextVersion();
		}
		if (call.kind === "call" && this.#placement.of(call)) {
			this.flush();
			this.#results(`r:${call.toolCall}`, [{ kind: "call", call }]);
		}
		const nested = call.kind === "call" ? this.#placement.nested(call) : [];
		if (nested.length > 0) {
			this.flush();
			this.#results(
				`rn:${call.toolCall}`,
				nested.map((each) => ({ kind: "nested", call, nested: each })),
			);
		}
		const shown = this.#shownCalls(call);
		if (shown.length === 0) return;
		this.flush();
		for (const toolCall of shown) {
			const key = nestedKey(toolCall);
			this.#rows.push(this.#cache.row(key, [call], () => ({ kind: "nested", key, call, toolCall })));
		}
	}

	/** The call ids of settled script `call`'s calls of `standalone` tools, in order (code mode's `details.calls`). */
	#shownCalls(call: CallRef): readonly string[] {
		if (this.#standalone.size === 0) return [];
		return (listedCalls(call) ?? [])
			.filter((listed) => isStandalone(this.#standalone, listed.name, () => listedArgs(listed.args)))
			.map((listed) => `${call.toolCall}/c${listed.id}`);
	}

	/**
	 * Adds answer `entry`'s thinking to the run, at detail 3 and 4 as a row of its own; `answeredAt`: the answer was only
	 * thinking, written then.
	 */
	thought(entry: EntryRecord, answeredAt: EpochMs | undefined): void {
		if (this.#detail <= 2) {
			this.#steps.push({ kind: "thought", entry });
			this.#answeredAt = answeredAt;
			this.#version = this.#cache.nextVersion();
			return;
		}
		this.flush();
		const key = `th:${entry.id}`;
		const open = this.#detail === 4;
		this.#rows.push(
			this.#cache.row(key, [entry, open, answeredAt], () => ({ kind: "thought", key, entry, open, answeredAt })),
		);
	}

	/** Adds answer `entry`'s text to the run as a note (detail 1: calls follow it). */
	note(entry: EntryRecord): void {
		this.#steps.push({ kind: "note", entry });
		this.#version = this.#cache.nextVersion();
	}

	/** Ends the turn: its run. */
	endTurn(): void {
		this.flush();
	}

	/**
	 * A results row of `results` keyed `key`, in place; the same row while each result's call (and a script's call's id)
	 * is.
	 */
	#results(key: string, results: readonly ResultRef[]): void {
		const inputs = results.flatMap((result) =>
			result.kind === "call" ? [result.call] : [result.call, result.nested.toolCall],
		);
		this.#rows.push(this.#cache.row(key, inputs, () => ({ kind: "results", key, results })));
	}

	/** Ends the run: its row, keyed after the row before it. */
	flush(): void {
		const row = this.preview();
		this.#steps = [];
		this.#answeredAt = undefined;
		if (row !== undefined) this.#rows.push(row);
	}

	/** A snapshot of the unfinished group. Its backing steps stay private for the next append. */
	preview(): Row | undefined {
		if (this.#steps.length === 0) return undefined;
		const key = afterKey("act", this.#rows.at(-1)!.key);
		return this.#cache.row(
			key,
			[this.#version],
			() => ({
				kind: "activity",
				key,
				steps: this.#steps.slice(),
				answeredAt: this.#answeredAt,
				state: "settled",
			}),
			// A prepend or splice creates new checkpoints. Preserve identities for equivalent groups on that full pass.
			this.#rebuilding
				? (row) =>
						row.kind === "activity" &&
						row.answeredAt === this.#answeredAt &&
						row.steps.length === this.#steps.length &&
						this.#steps.every((step, at) => {
							const old = row.steps[at]!;
							return step.kind === "call"
								? old.kind === "call" && step.call === old.call
								: old.kind === step.kind && step.entry === old.entry;
						})
				: undefined,
		);
	}
}

type ActivityCheckpoint = {
	readonly steps: Step[];
	readonly length: number;
	readonly answeredAt: EpochMs | undefined;
	readonly version: number;
};

/**
 * Each call's `CallRef`, kept per tool-call part while its result stays the same (weak: parts leave with entries).
 */
export class CallCache {
	readonly #refs = new WeakMap<object, CallRef>();

	/** The call of `part` in `entry`, with `result`. */
	of(
		part: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> },
		entry: EntryRecord,
		result: EntryRecord | undefined,
	): CallRef {
		const kept = this.#refs.get(part);
		if (kept !== undefined && kept.result === result) return kept;
		const ref: CallRef = {
			kind: "call",
			toolCall: part.id,
			name: part.name,
			args: part.arguments as JsonObject,
			entry,
			result,
		};
		this.#refs.set(part, ref);
		return ref;
	}

	/** The call of result `result` (call `id`) whose call isn't loaded: its tool's name, no arguments, the result. */
	ofResult(result: EntryRecord, toolCall: string): CallRef {
		const kept = this.#refs.get(result);
		if (kept !== undefined) return kept;
		const name = (result.model?.[0] as { toolName?: string } | undefined)?.toolName ?? "";
		const ref: CallRef = { kind: "result", toolCall, name, args: {}, entry: result, result };
		this.#refs.set(result, ref);
		return ref;
	}
}

/** The streaming answer's shape: whether it has words, thinking, and how many calls. */
export type StreamingParts = { readonly text: boolean; readonly thinking: boolean; readonly calls: number };

/** What a streaming answer has so far (`LiveSlices.answer`), as far as rows place it. */
export function streamingParts(
	answer: NonNullable<LiveSlices["answer"]>,
	hidden: ReadonlySet<string> = hiddenTools(undefined),
): StreamingParts {
	let text = false;
	let thinking = false;
	let calls = 0;
	for (const part of answer.content) {
		if (part.type === "text") text ||= part.text.trim() !== "";
		else if (part.type === "thinking") thinking ||= part.thinking.trim() !== "";
		else if (part.type === "toolCall" && !hidden.has(part.name)) calls++;
	}
	return { text, thinking, calls };
}

/** Resolves an opened step first, then the run anchor, including a note now shown as an answer before its calls. */
export function activityTarget(
	rows: readonly Row[],
	run: string,
	opened: string | undefined,
): ActivityTarget | undefined {
	let exact: ActivityTarget | undefined;
	let alias: ActivityTarget | undefined;
	let note: EntryRecord | undefined;
	const noteAnchor = run.startsWith(NOTE_PREFIX);
	for (const row of rows) {
		if (row.kind === "answer" && noteAnchor && !row.final && noteId(row.entry) === run) note = row.entry;
		// A standalone tool's call is a row of its own, yet its step opens the steps view with its one call.
		if (row.kind === "call") {
			const id = row.call.toolCall;
			if (id !== opened && id !== run) continue;
			const one: Extract<Row, { readonly kind: "activity" }> = {
				kind: "activity",
				key: row.key,
				steps: [{ kind: "call", call: row.call }],
				answeredAt: undefined,
				state: "settled",
			};
			if (id === opened) return { kind: "step", row: one, step: id };
			if (exact === undefined && id === run) {
				exact = { kind: "run", row: one, step: id };
				if (opened === undefined) return exact;
			}
			continue;
		}
		if (row.kind === "swarm-calls") {
			for (const item of row.items) {
				if (item.kind !== "call") continue;
				const id = item.call.toolCall;
				if (id !== opened && id !== run) continue;
				const one: Extract<Row, { readonly kind: "activity" }> = {
					kind: "activity",
					key: `c:${id}`,
					steps: [{ kind: "call", call: item.call }],
					answeredAt: undefined,
					state: "settled",
				};
				if (id === opened) return { kind: "step", row: one, step: id };
				if (exact === undefined && id === run) {
					exact = { kind: "run", row: one, step: id };
					if (opened === undefined) return exact;
				}
			}
			continue;
		}
		if (row.kind !== "activity") continue;
		for (const step of row.steps) {
			const id = stepId(step);
			if (id === opened) return { kind: "step", row, step: id };
			if (exact === undefined && id === run) {
				exact = { kind: "run", row, step: id };
				if (opened === undefined) return exact;
			}
			if (alias === undefined && step.kind === "call" && step.call.entry === note)
				alias = { kind: "run", row, step: id };
		}
	}
	return exact ?? alias;
}

/**
 * The index of the committed row that is the run's line while the agent works: the last row, or the line right before
 * the last row when that is a call's result shown in place while the call runs (the run goes on past it once the call
 * is over: then the line after it waits).
 */
export function goingIndex(rows: readonly Row[]): number {
	const last = rows.length - 1;
	return runningInPlace(rows[last]!) && rows[last - 1]?.kind === "activity" ? last - 1 : last;
}

/** Whether `row` is a call's result shown in place while the call runs (no result committed yet). */
function runningInPlace(row: Row): boolean {
	// A results row holds one call's own result, or a settled script's calls'.
	return row.kind === "results" && row.results[0]?.call.result === undefined;
}

/**
 * `row`, the committed row at `goingIndex`, as the run's line while the agent works (`busy`;
 * `answering`: the streaming answer has words, see `RunState`), else as committed. A run that ended in an answer of
 * only thinking stays settled: its turn is over, also when the next run is busy before its input's entry arrives.
 */
export function goingRow(row: Row, busy: boolean, answering: boolean): Row {
	if (row.kind !== "activity" || !busy || row.answeredAt !== undefined) return row;
	return { ...row, state: answering ? "answered" : "going" };
}

/**
 * Combines committed rows (with `current` at `index`) and live `tail` rows so an active committed `going` activity row
 * stays below queued pending messages (matching TUI `output -> queued -> working` with zero jump when the first tool
 * commits).
 */
export function orderLiveRows(
	committed: readonly Row[],
	index: number,
	current: Row,
	tail: readonly TailRow[],
): readonly AnyRow[] {
	if (tail.length === 0 && current === committed[index]) return committed;
	if (current.kind === "activity" && current.state === "going") {
		const queued = tail.filter((row) => row.kind === "queued");
		if (queued.length > 0) {
			const otherTail = tail.filter((row) => row.kind !== "queued");
			return [...committed.slice(0, index), ...committed.slice(index + 1), ...queued, current, ...otherTail];
		}
	}
	return [...committed.slice(0, index), current, ...committed.slice(index + 1), ...tail];
}

/**
 * The pre-collapse row key of `last`, matching the key `committedRows` and `inPlaceOf` see before `collapseSwarms` runs.
 * Keeps live `working`/`compacting` keys and direct-answer handoffs identical across collapsed `updates`, `swarm-reports`,
 * and `swarm-calls` boundaries.
 */
function tailBeforeKey(last: Row): string {
	if (last.kind === "updates" || last.kind === "swarm-reports") return `e:${last.entries.at(-1)!.id}`;
	if (last.kind === "swarm-calls") {
		const item = last.items.at(-1)!;
		return item.kind === "call" ? `c:${item.call.toolCall}` : nestedKey(item.toolCall);
	}
	return last.key;
}

/**
 * The live tail's rows: running scripts' calls of `standalone` tools (keyed as their settled rows will be), a
 * compaction running (the first keyed as its marker will be), the run's line while no committed activity stands for it
 * (`working`), the streaming answer from its first words that show (keyed as its committed answer will be, so the list
 * keeps its height; `showsWords`), the line of its calls after its text, queued inputs, a failed run. At detail 1 the
 * answer being written has no row (its text may still turn out a note of the run: it shows once committed as the
 * answer) and the run's line goes on through it. `last` is the last committed row; a row of `previous` drawing the same
 * is kept, and `previous` itself when all of them are.
 */
export function tailRows(
	slices: Pick<LiveSlices, "answer" | "retry" | "busy" | "failure" | "compactions" | "queued" | "nested">,
	committed: ReadonlySet<string>,
	last: Row,
	standalone: Standalone,
	detail: Detail,
	previous: readonly TailRow[],
	hidden: ReadonlySet<string> = hiddenTools(undefined),
): readonly TailRow[] {
	const rows: TailRow[] = [];
	if (standalone.size > 0) {
		const liveNested: {
			readonly key: string;
			readonly parent: string;
			readonly toolCall: string;
			readonly name: string;
		}[] = [];
		for (const [parent, group] of slices.nested) {
			for (const slot of group) {
				const key = nestedKey(slot.callId);
				const args = () => ({ kind: "object", value: slot.arguments as JsonObject }) as const;
				if (!hidden.has(slot.name) && isStandalone(standalone, slot.name, args) && !committed.has(key))
					liveNested.push({ key, parent, toolCall: slot.callId, name: slot.name });
			}
		}
		let at = 0;
		while (at < liveNested.length) {
			const first = liveNested[at]!;
			if (first.name === SUBAGENT_SPAWN_TOOL) {
				let end = at + 1;
				while (
					end < liveNested.length &&
					liveNested[end]!.name === SUBAGENT_SPAWN_TOOL &&
					liveNested[end]!.parent === first.parent
				)
					end++;
				if (end - at >= 2) {
					rows.push({
						kind: "live-swarm-nested",
						key: `swarm-ln:${first.toolCall}`,
						items: liveNested.slice(at, end).map(({ parent, toolCall }) => ({ parent, toolCall })),
					});
					at = end;
					continue;
				}
			}
			rows.push({ kind: "live-nested", key: first.key, parent: first.parent, toolCall: first.toolCall });
			at++;
		}
	}
	const beforeKey = tailBeforeKey(last);
	for (const [index, compaction] of (slices.compactions ?? []).entries()) {
		// The live slices lag the entries by a frame: a compaction marker last is the running one's, committed already.
		if (index === 0 && last.kind === "marker" && last.marks === "compacted") continue;
		rows.push({
			kind: "compacting",
			key: index === 0 ? afterKey("cmp", beforeKey) : `cmp:task:${compaction.taskId}`,
			task: compaction.taskId,
		});
	}
	const answer = slices.answer;
	// Committed already when the last row is its own (the slices lag the entries by a frame).
	const fresh = answer !== undefined && responseOf(last) !== answer.timestamp;
	const parts = answer === undefined || !fresh ? undefined : streamingParts(answer, hidden);
	const shown = answer !== undefined && showsWords(answer, previous);
	// An answer that begins with its words stands where the run's line waited, with no line before it.
	const line = afterKey("act", beforeKey);
	const waited = slices.busy && goesOn(last, fresh);
	const words = detail !== 1 && parts !== undefined && shown;
	const alone = waited && words && parts?.thinking === false;
	// A pre-text activity line whose answer already has words stays above its streaming answer.
	if (waited && !alone && words) rows.push({ kind: "working", key: line, after: false, state: "answered" });
	// The answer's row comes with its first words: its thinking is the run's line's.
	if (detail !== 1 && answer !== undefined && !committed.has(answerKey(answer)) && shown)
		rows.push({ kind: "streaming", key: answerKey(answer), alone: alone ? line : undefined });
	// Queued pending messages render above active working indicators (TUI parity: output -> queued -> working).
	for (const input of slices.queued) {
		if (showsQueuedInput(input)) rows.push({ kind: "queued", key: `q:${input.id}`, item: input.id });
	}
	if (slices.retry !== undefined) {
		const detail = slices.retry.error;
		rows.push({
			kind: "retrying",
			key: "retrying",
			detail: detail === "" || (last.kind === "failed" && failureDetail(last.entry) === detail) ? undefined : detail,
		});
	} else if (waited && !alone && !words) rows.push({ kind: "working", key: line, after: false, state: "going" });
	const after = answer === undefined ? undefined : afterKey("act", answerKey(answer));
	if (slices.busy && words && (parts?.calls ?? 0) > 0 && after !== undefined && !committed.has(after))
		rows.push({ kind: "working", key: after, after: true, state: "going" });
	// A terminal model error may already be shown on the last committed attempt. Stop is placed by withStoppedRun.
	const outcome = slices.failure;
	if (outcome !== undefined && outcome.reason !== "aborted" && !slices.busy && !sameFailure(last, outcome))
		rows.push({ kind: "run-failed", key: `rf:${outcome.taskId}` });
	// Each row drawing the same as one before keeps that one's object (a queued input's row as another one leaves), so
	// its memo row renders not; the array is the one before when every row is.
	const before = new Map(previous.map((row) => [row.key, row]));
	const kept = rows.map((row) => {
		const old = before.get(row.key);
		return old !== undefined && sameTail(row, old) ? old : row;
	});
	return kept.length === previous.length && kept.every((row, i) => row === previous[i]) ? previous : kept;
}

// An opening fence or table header can have text but nothing to display. Even an empty row's padding would
// move the list. Once the row exists, still check its text parts, but skip Markdown end repair.
function showsWords(answer: NonNullable<LiveSlices["answer"]>, previous: readonly TailRow[]): boolean {
	if (!streamingParts(answer).text) return false;
	const key = answerKey(answer);
	if (previous.some((row) => row.key === key)) return true;
	// SAFETY: the live answer is the JSON form of an assistant message; its text parts are the same strings.
	return repairOpenEnd(answerOf(answer as unknown as AssistantMessage).text, ANSWER_TAGS).text.trim() !== "";
}

/**
 * `rows` with a head above each run of the agent, all it does from a message to its answer: before its first row after a
 * message to it (also one it takes while it works, which no new run begins with), a reset or the answer that ended the
 * run before. Keyed by the entry it follows, so it stays as the run's first row goes from the live tail to its committed
 * one. A run whose start isn't loaded (below the edge with more above, or a gap) has none.
 */
export function withRunHeads(rows: readonly AnyRow[], cache: RowCache<RunHeadRow>): readonly AnyRow[] {
	const all: AnyRow[] = [];
	let start: { readonly after: EntryId | undefined; readonly until?: EntryId } | undefined;
	for (const row of rows) {
		// A cutoff (stop, failure, or truncation) or a quiet answer's trailing tool rows still belong to that answer's run.
		const isCutOff =
			(row.kind === "marker" && (row.marks === "stopped" || row.marks === "interrupted")) ||
			row.kind === "failed" ||
			row.kind === "truncated";
		const owner = isCutOff ? row.entry.id : (messageEntry(row) ?? toolRoundEntry(row));
		if (start?.until !== undefined && owner !== undefined && owner < start.until) {
			all.push(row);
			continue;
		}
		const belongsToPrevious = isCutOff && row.entry.id === start?.after;
		if (start !== undefined && isAgents(row) && !belongsToPrevious) {
			const { after } = start;
			const key = `head:${after ?? "start"}`;
			all.push(cache.row(key, [after], () => ({ kind: "run-head", key, after })));
			start = undefined;
		}
		all.push(row);
		if (row.kind === "edge") start = row.more ? undefined : { after: undefined };
		// What follows a cut-off answer without a message is the same run going on.
		else if (row.kind === "gap" || isCutOff) start = undefined;
		else {
			const after = runBoundary(row);
			if (after !== undefined) {
				start =
					row.kind === "answer" && row.silenceEnd !== undefined ? { after, until: row.silenceEnd } : { after };
			}
		}
	}
	cache.sweep();
	return all;
}

/** The assistant entry that owns a committed tool row. */
function toolRoundEntry(row: AnyRow): EntryId | undefined {
	switch (row.kind) {
		case "activity": {
			const first = row.steps[0];
			return first === undefined ? undefined : entryOf(first).id;
		}
		case "call":
		case "nested":
		case "step":
			return row.call.entry.id;
		case "swarm-calls":
			return row.items[0]?.call.entry.id;
		case "results":
			return row.results[0]?.call.entry.id;
		default:
			return undefined;
	}
}

/** Whether `row` is the agent's own: its steps, its words, or how its run ended. */
function isAgents(row: AnyRow): boolean {
	switch (row.kind) {
		case "edge":
		case "gap":
		case "user":
		case "swarm-reports":
		case "updates":
		case "entry":
		case "queued":
		case "handed":
		case "compacting":
		case "run-head":
			return false;
		case "marker":
			return row.marks === "stopped" || row.marks === "interrupted";
		default:
			return true;
	}
}

/** The entry of `row` where a head may stand right after it; none for a row inside a run. */
function runBoundary(row: AnyRow): EntryId | undefined {
	switch (row.kind) {
		case "user":
			// Said to the people here (chat mode), not to the agent: its run goes on.
			return row.entry.kind === KNOWN.chat ? undefined : row.entry.id;
		case "swarm-reports":
		case "updates":
			return row.entries.at(-1)?.id;
		case "entry":
			return drawnInput(row.entry) === undefined ? undefined : row.entry.id;
		case "marker":
			return row.marks === "reset" || row.marks === "handoff" ? row.entry.id : undefined;
		case "answer": {
			// The diagnostic for this attempt may be grouped under a later attempt of the same task. Its partial
			// text still belongs to the current run and cannot start a new run head before that diagnostic.
			const message = row.entry.model?.[0];
			return row.final && message?.role === "assistant" && message.stopReason !== "error" ? row.entry.id : undefined;
		}
		case "activity":
		case "thought":
			// An answer of only thinking ended its run.
			if (row.answeredAt === undefined) return undefined;
			return row.kind === "thought" ? row.entry.id : entryOf(row.steps.at(-1)!).id;
		default:
			return undefined;
	}
}

/**
 * Whether two tail rows draw the same: the same key, a run's line in the same state, an answer in the same place, a
 * compaction's marker for the same task (the first one's key follows the row before it, not its task).
 */
function sameTail(row: TailRow, other: TailRow): boolean {
	if (row.key !== other.key) return false;
	if (row.kind === "compacting") return other.kind === "compacting" && row.task === other.task;
	if (row.kind === "retrying") return other.kind === "retrying" && row.detail === other.detail;
	if (row.kind === "working") return other.kind === "working" && row.state === other.state;
	if (row.kind === "streaming") return other.kind === "streaming" && row.alone === other.alone;
	if (row.kind === "live-swarm-nested") {
		return (
			other.kind === "live-swarm-nested" &&
			row.items.length === other.items.length &&
			row.items.every(
				(item, index) =>
					item.parent === other.items[index]?.parent && item.toolCall === other.items[index]?.toolCall,
			)
		);
	}
	return true;
}

/**
 * The key of the run's line an answer right after committed row `previous` takes the place of, as the live tail placed
 * it (`tailRows`: a run's line waited there, and the answer came with no thinking before its words); none after a run
 * (its line), or where the rows before it are not loaded (the edge, a gap).
 */
function inPlaceOf(previous: Row): string | undefined {
	if (previous.kind === "edge" || previous.kind === "gap" || !goesOn(previous, true)) return undefined;
	return afterKey("act", previous.key);
}

/**
 * Whether the run goes on after committed row `last` with a line of its own: not after an activity (the run's line
 * already), a final answer (one of only thinking too) or a stop (the run is over: the busy slice lags them by a
 * frame); after a failure only while a fresh answer streams (a retry).
 */
function goesOn(last: Row, fresh: boolean): boolean {
	switch (last.kind) {
		case "activity":
			return false;
		case "thought":
			return last.answeredAt === undefined;
		case "answer":
			return !last.final;
		case "marker":
			return last.marks !== "stopped" && (last.marks !== "interrupted" || fresh);
		case "failed":
			return fresh;
		case "truncated":
			return false;
		case "results":
			return !runningInPlace(last);
		default:
			return true;
	}
}

/** The assistant's original diagnostic, shared by the committed and live views of an attempt. */
export function failureDetail(entry: EntryRecord): string | undefined {
	return (entry.model?.[0] as AssistantMessage | undefined)?.errorMessage;
}

/** Whether `last`, a committed failed attempt, also represents the terminal model error of this generation. */
export function sameFailure(last: Row, failure: LiveSlices["failure"]): boolean {
	if (last.kind !== "failed" || failure?.reason !== "model_error" || last.entry.byTaskId !== failure.taskId)
		return false;
	const detail = failure.detail?.trim() ?? "";
	const error = failureDetail(last.entry)?.trim() ?? "";
	return (
		detail === "" || detail === error || (error === "" && detail === "Model response ended with stop reason error")
	);
}

/** Mark the stopped task in place, even when newer chat messages follow its partial answer. */
export function withStoppedRun(rows: readonly AnyRow[], taskId: TaskId | undefined): readonly AnyRow[] {
	if (taskId === undefined) return rows;
	const marker = rows.findLast(
		(row) => row.kind === "marker" && row.marks === "interrupted" && row.entry.byTaskId === taskId,
	);
	if (marker?.kind === "marker") return rows.map((row) => (row === marker ? { ...marker, marks: "stopped" } : row));
	// A Stop before the first token has no committed partial to mark.
	return [...rows, { kind: "stopped", key: `stop:task:${taskId}` }];
}

/** The start time of the response `row` shows, for a row of one (an answer, a stop, a failure, or a truncation). */
function responseOf(row: Row): number | undefined {
	if (
		row.kind !== "answer" &&
		row.kind !== "failed" &&
		row.kind !== "truncated" &&
		!(row.kind === "marker" && (row.marks === "stopped" || row.marks === "interrupted"))
	)
		return undefined;
	return entryTime(row.entry);
}
