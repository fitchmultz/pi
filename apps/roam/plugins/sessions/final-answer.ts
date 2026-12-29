// The session summary and readers agree on which committed messages are final answers.
import { SilentTurnEntry } from "@earendil-works/pi-roam/v1";
import type { EntryId, EntryRecord, PersistedMessage } from "@earendil-works/pi-roam/v1/worker";

type FinalAnswer = { text: string; timestamp: number };
type Assistant = Extract<PersistedMessage, { role: "assistant" }>;

/** A completed assistant reply with visible words, not a tool round or private reasoning. */
export function finalAnswerOf(messages: readonly PersistedMessage[] | undefined): FinalAnswer | undefined {
	const message = messages?.[0];
	if (message?.role !== "assistant" || (message.stopReason !== "stop" && message.stopReason !== "length")) {
		return;
	}
	if (message.content.some((part) => part.type === "toolCall")) {
		return;
	}
	return visibleAnswer(message);
}

/** The visible reply nominated by a run that actually ended silently. */
export function silentReplyId(entry: EntryRecord): EntryId | undefined {
	return SilentTurnEntry.is(entry) ? (entry.data.reply ?? undefined) : undefined;
}

/** Words and time of that reply, which can be in an earlier tool round than the silence call. */
export function silentReplyOf(entry: EntryRecord | undefined): FinalAnswer | undefined {
	const message = entry?.model?.[0];
	return message?.role === "assistant" && message.stopReason === "toolUse" ? visibleAnswer(message) : undefined;
}

function visibleAnswer(message: Assistant): FinalAnswer | undefined {
	const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	return text.trim() === "" ? undefined : { text, timestamp: message.timestamp };
}
