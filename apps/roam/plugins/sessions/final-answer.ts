// The session summary and readers agree on which committed messages are final answers.
import { AssistantEntry, type JsonValue, STAY_SILENT_TOOL_NAME, ToolResultEntry } from "@earendil-works/pi-roam/v1";
import {
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryQuery,
	type EntryRecord,
	LiveDoc,
	type PersistedMessage,
	type TaskId,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";

type FinalAnswer = { text: string; timestamp: number };
type Assistant = Extract<PersistedMessage, { role: "assistant" }>;
type Result = Extract<PersistedMessage, { role: "toolResult" }>;
type Receipt = { message: Result; taskId: TaskId | undefined };
type Receipts = ReadonlyMap<string, Receipt>;

/** A completed assistant reply with visible words, not a tool round or private reasoning. */
export function finalAnswerOf(messages: readonly PersistedMessage[] | undefined): FinalAnswer | undefined {
	const message = messages?.[0];
	if (message?.role !== "assistant" || message.stopReason !== "stop") {
		return;
	}
	if (message.content.some((part) => part.type === "toolCall")) {
		return;
	}
	return visibleAnswer(message);
}

function visibleAnswer(message: Assistant): FinalAnswer | undefined {
	const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	return text.trim() === "" ? undefined : { text, timestamp: message.timestamp };
}

export function toolResultOf(entry: EntryRecord): Result | undefined {
	const result = entry.model?.[0];
	return ToolResultEntry.is(entry) && result?.role === "toolResult" ? result : undefined;
}

function silentAnswerCalls(entry: EntryRecord): Set<string> | undefined {
	const message = entry.model?.[0];
	if (!AssistantEntry.is(entry) || message?.role !== "assistant" || message.stopReason !== "toolUse") {
		return;
	}
	const calls = message.content.filter((part) => part.type === "toolCall");
	if (calls.some((call) => call.name === STAY_SILENT_TOOL_NAME) && visibleAnswer(message) !== undefined) {
		return new Set(calls.map((call) => call.id));
	}
}

type CompletedBatch =
	| { kind: "observed"; assistant: EntryRecord; receipts: Map<string, Receipt> }
	| { kind: "lookback" };

/** Track only visible silence candidates, in committed entry order. */
export class SilentBatchTracker {
	#pending: { outstanding: Set<string>; batch: CompletedBatch } | undefined;

	get pending(): boolean {
		return this.#pending !== undefined;
	}

	/** A live attachment that missed the assistant can still wait for its outstanding result IDs. */
	resume(outstanding: Set<string>): void {
		this.#pending = { outstanding, batch: { kind: "lookback" } };
	}

	record(entry: EntryRecord): CompletedBatch | undefined {
		const result = toolResultOf(entry);
		if (result === undefined) {
			const outstanding = silentAnswerCalls(entry);
			this.#pending =
				outstanding === undefined
					? undefined
					: { outstanding, batch: { kind: "observed", assistant: entry, receipts: new Map() } };
			return;
		}
		if (result.isError) {
			this.#pending = undefined;
			return;
		}
		const pending = this.#pending;
		if (pending?.outstanding.delete(result.toolCallId) !== true) {
			return;
		}
		if (pending.batch.kind === "observed") {
			pending.batch.receipts.set(result.toolCallId, { message: result, taskId: entry.byTaskId });
		}
		if (pending.outstanding.size === 0) {
			this.#pending = undefined;
			return pending.batch;
		}
	}
}

type SilentAnswer = { kind: "answered"; answer: FinalAnswer } | { kind: "settling"; generation: TaskId };

/** Read completed silent rounds from the loaded window; only its leading partial round needs a lookback. */
export async function silentAnswersInWindow(
	tx: Tx,
	conversationId: ConversationId,
	newestFirst: readonly EntryRecord[],
	hasEarlier: boolean,
): Promise<ReadonlyMap<EntryId, FinalAnswer>> {
	const answers = new Map<EntryId, FinalAnswer>();
	const endings = possibleSilentEndings(newestFirst);
	if (endings.size === 0) {
		return answers;
	}
	const keepAnswer = (id: EntryId, result: SilentAnswer | undefined) => {
		if (result?.kind === "answered") {
			answers.set(id, result.answer);
		}
	};
	const tracker = new SilentBatchTracker();
	let leading = hasEarlier;
	let lookback: EntryRecord | undefined;
	for (const entry of newestFirst.toReversed()) {
		const role = entry.model?.[0]?.role;
		if (role === "assistant" || role === "user") {
			leading = false;
		}
		const batch = tracker.record(entry);
		if (!endings.has(entry.id)) {
			continue;
		}
		if (leading) {
			lookback = entry;
		} else if (batch?.kind === "observed") {
			keepAnswer(entry.id, await resolvedSilentAnswer(tx, conversationId, batch.assistant, batch.receipts));
		}
	}
	if (lookback !== undefined) {
		keepAnswer(lookback.id, await silentAnswerEndingAt(tx, conversationId, lookback));
	}
	return answers;
}

/** With the tail already loaded, find results with no later model continuation before the next input. */
function possibleSilentEndings(newestFirst: readonly EntryRecord[]): ReadonlySet<EntryId> {
	const endings = new Set<EntryId>();
	let continued = false;
	for (const entry of newestFirst) {
		const role = entry.model?.[0]?.role;
		if (role === "toolResult") {
			if (!continued && toolResultOf(entry)?.isError === false) {
				endings.add(entry.id);
			}
			continued = true;
		} else if (role === "assistant" || role === "user") {
			continued = role === "assistant";
		}
	}
	return endings;
}

/**
 * The visible reply whose successful tool batch ends at `last`. Previous rounds and partial batches do not count.
 * The owning generation decides the outcome after it sees the final receipt, so a live reader may still have to wait.
 */
export async function silentAnswerEndingAt(
	tx: Tx,
	conversationId: ConversationId,
	last: EntryRecord,
): Promise<SilentAnswer | undefined> {
	if (toolResultOf(last)?.isError !== false) {
		return;
	}
	const results = new Map<string, Receipt>();
	for await (const entry of scanEntries(tx, { conversationId, maxEntryId: last.id, order: "descending" })) {
		const result = toolResultOf(entry);
		if (result !== undefined) {
			if (result.isError) {
				return;
			}
			results.set(result.toolCallId, { message: result, taskId: entry.byTaskId });
		} else if (AssistantEntry.is(entry)) {
			return resolvedSilentAnswer(tx, conversationId, entry, results, last);
		} else if (entry.model?.[0]?.role === "user") {
			return;
		}
	}
}

async function resolvedSilentAnswer(
	tx: Tx,
	conversationId: ConversationId,
	assistant: EntryRecord,
	results: Receipts,
	lastForLookback?: EntryRecord,
): Promise<SilentAnswer | undefined> {
	const message = assistant.model?.[0];
	const generation = assistant.byTaskId;
	if (message?.role !== "assistant" || message.stopReason !== "toolUse" || generation === undefined) {
		return;
	}
	const answer = visibleAnswer(message);
	if (answer === undefined || !(await successfulSilentBatch(tx, message, results))) {
		return;
	}
	if (lastForLookback !== undefined && (await continuedAfter(tx, conversationId, lastForLookback))) {
		return;
	}
	return afterGeneration(tx, conversationId, generation, assistant.id, answer);
}

async function afterGeneration(
	tx: Tx,
	conversationId: ConversationId,
	generation: TaskId,
	assistantId: EntryId,
	answer: FinalAnswer,
): Promise<SilentAnswer | undefined> {
	const task = await tx.task(generation);
	if (task?.state.status === "terminal") {
		return task.state.outcome.status === "completed" ? { kind: "answered", answer } : undefined;
	}
	const { run } = await tx.doc(LiveDoc, conversationId);
	return run?.afterRun?.summary?.answer === assistantId
		? { kind: "answered", answer }
		: { kind: "settling", generation };
}

async function successfulSilentBatch(tx: Tx, message: Assistant, results: Receipts): Promise<boolean> {
	const calls = message.content.filter((part) => part.type === "toolCall");
	if (!calls.some((call) => call.name === STAY_SILENT_TOOL_NAME) || calls.length !== results.size) {
		return false;
	}
	let silent = false;
	for (const call of calls) {
		const result = results.get(call.id);
		if (result?.taskId === undefined || result.message.toolName !== call.name) {
			return false;
		}
		const task = await tx.task(result.taskId);
		if (
			task?.kind !== ToolTask.definition.name ||
			task.state.status !== "terminal" ||
			task.state.outcome.status !== "completed"
		) {
			return false;
		}
		if (call.name === STAY_SILENT_TOOL_NAME && askedForSilence(task.state.outcome.result)) {
			silent = true;
		}
	}
	return silent;
}

/** Check the settled control, since afterTool hooks may change it without editing the model-facing output. */
function askedForSilence(result: JsonValue): boolean {
	if (result === null || typeof result !== "object" || Array.isArray(result) || result.kind !== "model") {
		return false;
	}
	const { control } = result;
	return control !== null && typeof control === "object" && !Array.isArray(control) && control.silent === true;
}

/** The last result must really be last, and a later model request in the same turn supersedes the candidate. */
async function continuedAfter(tx: Tx, conversationId: ConversationId, last: EntryRecord): Promise<boolean> {
	for await (const entry of scanEntries(tx, { conversationId, minEntryId: last.id, order: "ascending" })) {
		if (entry.id === last.id) {
			continue;
		}
		const role = entry.model?.[0]?.role;
		if (role === "assistant" || role === "toolResult") {
			return true;
		}
		if (role === "user") {
			return false;
		}
	}
	return false;
}

async function* scanEntries(tx: Tx, query: EntryQuery): AsyncGenerator<EntryRecord> {
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries(query, 32, cursor);
		yield* page.items;
		cursor = page.next;
	} while (cursor !== undefined);
}
