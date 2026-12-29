// The session summary and readers agree on which committed messages are final answers.
import { AssistantEntry, type JsonValue, STAY_SILENT_TOOL_NAME, ToolResultEntry } from "@earendil-works/pi-roam/v1";
import {
	type ConversationId,
	type Cursor,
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
type Receipts = ReadonlyMap<string, { message: Result; taskId: TaskId | undefined }>;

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

/** The receipts to wait for when an observed assistant message might be a visible silent answer. */
export function silentAnswerCalls(entry: EntryRecord): Set<string> | undefined {
	const message = entry.model?.[0];
	if (!AssistantEntry.is(entry) || message?.role !== "assistant" || message.stopReason !== "toolUse") {
		return;
	}
	const calls = message.content.filter((part) => part.type === "toolCall");
	if (calls.some((call) => call.name === STAY_SILENT_TOOL_NAME) && visibleAnswer(message) !== undefined) {
		return new Set(calls.map((call) => call.id));
	}
}

type SilentAnswer = { kind: "answered"; answer: FinalAnswer } | { kind: "settling"; generation: TaskId };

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
	const results = new Map<string, { message: Result; taskId: TaskId | undefined }>();
	for await (const entry of scanEntries(tx, { conversationId, maxEntryId: last.id, order: "descending" })) {
		const result = toolResultOf(entry);
		if (result !== undefined) {
			if (result.isError) {
				return;
			}
			results.set(result.toolCallId, { message: result, taskId: entry.byTaskId });
		} else if (AssistantEntry.is(entry)) {
			const message = entry.model?.[0];
			if (message?.role !== "assistant" || message.stopReason !== "toolUse" || entry.byTaskId === undefined) {
				return;
			}
			return resolvedSilentAnswer(tx, conversationId, entry.id, entry.byTaskId, message, last, results);
		} else if (entry.model?.[0]?.role === "user") {
			return;
		}
	}
}

async function resolvedSilentAnswer(
	tx: Tx,
	conversationId: ConversationId,
	assistantId: EntryRecord["id"],
	generation: TaskId,
	message: Assistant,
	last: EntryRecord,
	results: Receipts,
): Promise<SilentAnswer | undefined> {
	const answer = visibleAnswer(message);
	if (answer === undefined || !(await successfulSilentBatch(tx, message, results))) {
		return;
	}
	if (await continuedAfter(tx, conversationId, last)) {
		return;
	}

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
