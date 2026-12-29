import { isJsonValue, type JsonRepresentation, type JsonValue } from "@earendil-works/chord/json";
import type { ProviderSummary, SystemMessage } from "@earendil-works/pi-ai";
import type { CompactionReason, ProviderSummaryRequest, ToolDiagnostic } from "./harness/types.ts";
import type { Entry, EntryId, EntryRecord, JsonObject, TypedEntry } from "./types.ts";

/** Define a typed entry kind whose `is()` guard narrows by `EntryRecord.kind`. */
export function defineEntry<D extends JsonValue = never>(kind: string): Entry<D> {
	if (typeof kind !== "string" || kind.length === 0) throw new TypeError("Entry kind must be a non-empty string");
	return {
		kind,
		is: (entry: EntryRecord | undefined): entry is TypedEntry<D> => entry !== undefined && entry.kind === kind,
	};
}

/** User input: `model` is `[UserMessage]`. Written by submissions. */
export const UserEntry = defineEntry("pi.user");
/** Provider result with any stop reason: `model` is `[AssistantMessage]`. Written by generation. */
export const AssistantEntry = defineEntry("pi.assistant");
/** Positional prompt and tool change: `model` is `[SystemMessage]` with empty `content`. */
export const SystemEntry = defineEntry("pi.system");
/**
 * Tool result: `model` is `[ToolResultMessage]`, whose content ends with the rendered diagnostics block; `data` holds
 * the structured diagnostics, possibly none. Written by tool tasks, and by generation for calls it did not offer.
 */
export const ToolResultEntry = defineEntry<{ diagnostics: ToolDiagnostic[] }>("pi.tool-result");
/** A successful silent round settled the run. A visible reply can be from an earlier round; no model message. */
export const SilentTurnEntry = defineEntry<{ reply: EntryId | null }>("pi.silent-turn");
/**
 * Start of a new context: always `head: "self"`, with `model` absent for a plain reset or `[UserMessage]` carrying the
 * handoff text. Written by `Conversation.reset()` and the `handoff` tool control.
 */
export const ResetEntry = defineEntry("pi.reset");
/** A provider-written checkpoint, with the original prompt prefix and its transcript position. */
export type ProviderSummaryBlock = ProviderSummaryRequest & {
	type: "providerSummary";
	payload: JsonRepresentation<ProviderSummary>;
	boundaryEntry: EntryId;
	leadingDeclarations: (JsonRepresentation<SystemMessage> & JsonObject)[];
};
/** Text summaries use `model`; provider-written ones keep the opaque block in `data`. */
export const CompactionEntry = defineEntry<{
	reason: CompactionReason;
	providerSummary?: ProviderSummaryBlock[];
	pruneSearchTools?: true;
}>("pi.compaction");

/** Validate opaque provider output on receipt and again when opening stored history. */
export function validSummaryPayload(value: unknown, mode: ProviderSummaryRequest["mode"]): boolean {
	if (!isJsonValue(value) || !value || typeof value !== "object" || Array.isArray(value)) return false;
	const content = mode === "window" ? value.encrypted_content : value.content;
	return value.type === "compaction" && typeof content === "string" && content.length > 0;
}

export function readProviderSummary(value: unknown): ProviderSummaryBlock | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length !== 1 || !isJsonValue(value[0]))
		throw new Error("Invalid stored provider summary");
	const summary = value[0];
	if (!summary || typeof summary !== "object" || Array.isArray(summary))
		throw new Error("Invalid stored provider summary");
	const { type, provider, mode, boundaryEntry, payload, leadingDeclarations } = summary;
	if (
		type !== "providerSummary" ||
		!Number.isSafeInteger(boundaryEntry) ||
		!((provider === "anthropic" && mode === "prefix") || (provider === "openai-responses" && mode === "window")) ||
		!payload ||
		typeof payload !== "object" ||
		Array.isArray(payload) ||
		payload.scope !== mode ||
		typeof payload.provider !== "string" ||
		typeof payload.api !== "string" ||
		typeof payload.model !== "string" ||
		!validSummaryPayload(payload.block, mode) ||
		!Array.isArray(leadingDeclarations) ||
		!leadingDeclarations.every(
			(message) =>
				message &&
				typeof message === "object" &&
				!Array.isArray(message) &&
				message.role === "system" &&
				typeof message.timestamp === "number" &&
				(typeof message.content === "string" || Array.isArray(message.content)),
		)
	) {
		throw new Error("Invalid stored provider summary");
	}
	return summary as ProviderSummaryBlock;
}
