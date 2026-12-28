import type { Api, AssistantMessage, Message, Model } from "../types.ts";
import { isGemini4TextModelId } from "../utils/gemini.ts";
import { shortHash } from "../utils/hash.ts";
import { hasApi } from "../utils/model-operations.ts";

export interface GoogleInteractionsHandoff {
	id: string;
	model: string;
}

export interface GoogleInteractionsThreadAnchor {
	prefixCount: number;
	prefixHash: string;
	/** Earliest expiry (Unix ms) of an upload in this chain. Never persist the File URI. */
	filesExpireAt?: number;
	/** First switch in the chain. Earlier history keeps its original model's replay rules. */
	handoff?: GoogleInteractionsHandoff;
}

export type PersistedThreadCandidate = GoogleInteractionsThreadAnchor & GoogleInteractionsHandoff;

export interface GoogleInteractionsResolvedAnchor {
	messageIndex: number;
	anchor: PersistedThreadCandidate;
}

export function hasValidReplayMetadata(model: Model<"google-interactions">, message: AssistantMessage): boolean {
	const replay = message.googleInteractionsReplay;
	return Boolean(
		replay &&
			message.api === model.api &&
			message.provider === model.provider &&
			(message.model === model.id ||
				(model.provider !== "google-ai-ultra" &&
					isStoredTurn(message) &&
					isGemini4TextModelId(message.model) &&
					isGemini4TextModelId(model.id))) &&
			replay.contentHash === shortHash(JSON.stringify(message.content)),
	);
}

function isStoredTurn(message: AssistantMessage): message is AssistantMessage & {
	responseId: string;
	googleInteractionsReplay: { thread: GoogleInteractionsThreadAnchor };
} {
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		return false;
	}
	if (
		typeof message.responseId !== "string" ||
		message.responseId.length === 0 ||
		!message.googleInteractionsReplay?.thread
	) {
		return false;
	}
	return message.rawStopReason === "completed" || message.rawStopReason === "requires_action";
}

function matchesMemory(
	model: Model<Api>,
	message: AssistantMessage,
	memory?: PersistedThreadCandidate,
): memory is PersistedThreadCandidate {
	return (
		memory !== undefined &&
		message.model === model.id &&
		message.api === model.api &&
		message.provider === model.provider
	);
}
function isEmptyIncompleteTurn(message: AssistantMessage): boolean {
	return (
		message.rawStopReason === "incomplete" &&
		message.content.length === 0 &&
		(message.googleInteractionsReplay?.steps.length ?? 0) === 0
	);
}
function isReplayCandidate(message: Message): message is AssistantMessage {
	// Match transformMessages(): errored and aborted attempts are skipped.
	return message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";
}

/**
 * Find a candidate for delta budgeting. Dispatch must still verify the original model's
 * complete prefix, including credentials, endpoint and native steps, before using its ID.
 */
export function resolveGoogleInteractionsThreadAnchor(
	model: Model<Api>,
	messages: readonly Message[],
	memory?: PersistedThreadCandidate,
): GoogleInteractionsResolvedAnchor | undefined {
	if (!hasApi(model, "google-interactions") || model.provider === "google-ai-ultra") {
		return undefined;
	}
	return findThreadAnchor(model, messages, memory);
}
function findThreadAnchor(
	model: Model<"google-interactions">,
	messages: readonly Message[],
	memory?: PersistedThreadCandidate,
): GoogleInteractionsResolvedAnchor | undefined {
	let skippedEmptyTurn = false;
	for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
		const message = messages[messageIndex];
		if (!isReplayCandidate(message)) {
			continue;
		}
		if (message.googleInteractionsReplay && !hasValidReplayMetadata(model, message)) {
			return undefined;
		}
		if (!skippedEmptyTurn && isStoredTurn(message)) {
			return {
				messageIndex,
				anchor: { ...message.googleInteractionsReplay.thread, id: message.responseId, model: message.model },
			};
		}
		// Equal text is not proof this branch used the cached interaction. Look past an empty
		// incomplete turn only for that exact cached response, never a different model's ID.
		if (!matchesMemory(model, message, memory)) {
			return undefined;
		}
		if (message.responseId === memory.id) {
			return { messageIndex, anchor: memory };
		}
		if (!isEmptyIncompleteTurn(message)) {
			return undefined;
		}
		skippedEmptyTurn = true;
	}
	return undefined;
}
