import { hasApi } from "../models.ts";
import type { Api, AssistantMessage, Message, Model } from "../types.ts";
import { shortHash } from "../utils/hash.ts";

export interface GoogleInteractionsThreadAnchor {
	prefixCount: number;
	prefixHash: string;
}

export interface PersistedThreadCandidate extends GoogleInteractionsThreadAnchor {
	id: string;
}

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
			message.model === model.id &&
			replay.contentHash === shortHash(JSON.stringify(message.content)),
	);
}

export function isEligibleThreadAnchor(model: Model<"google-interactions">, message: AssistantMessage): boolean {
	if (model.provider === "google-ai-ultra") return false;
	if (message.stopReason === "error" || message.stopReason === "aborted") return false;
	if (message.api !== model.api || message.provider !== model.provider || message.model !== model.id) return false;
	if (!message.responseId || !message.googleInteractionsReplay?.thread) return false;
	return message.rawStopReason === "completed" || message.rawStopReason === "requires_action";
}

/**
 * Find the latest live Google Interactions thread anchor in `messages`, using the same
 * eligibility and provenance checks enforced during step projection.
 */
export function resolveGoogleInteractionsThreadAnchor(
	model: Model<Api>,
	messages: readonly Message[],
): GoogleInteractionsResolvedAnchor | undefined {
	if (!hasApi(model, "google-interactions") || model.provider === "google-ai-ultra") return undefined;
	for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
		const message = messages[messageIndex]!;
		if (message.role !== "assistant") continue;
		// Match transformMessages(): errored and aborted attempts are skipped, while any later
		// non-errored assistant message supersedes earlier Google Interactions anchors.
		if (message.stopReason === "error" || message.stopReason === "aborted") continue;
		if (!isEligibleThreadAnchor(model, message) || !hasValidReplayMetadata(model, message)) {
			return undefined;
		}
		const thread = message.googleInteractionsReplay!.thread!;
		return {
			messageIndex,
			anchor: {
				id: message.responseId!,
				prefixCount: thread.prefixCount,
				prefixHash: thread.prefixHash,
			},
		};
	}
	return undefined;
}
