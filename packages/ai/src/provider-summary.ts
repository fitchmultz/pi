export { getProviderSummaryScope, supportsProviderSummary } from "./utils/model-operations.ts";

import type { Api, Message, Model, ProviderSummary, SystemMessage, TranscriptContext, UserMessage } from "./types.ts";
import { getInitialSystemMessage, normalizeContext, type TranscriptMessages } from "./utils/transcript.ts";

/** Whether `model` wrote the summary block. Only the provider, API and model that wrote a block can read it. */
export function wroteProviderSummary(model: Model<Api>, summary: ProviderSummary): boolean {
	return summary.provider === model.provider && summary.api === model.api && summary.model === model.id;
}

function buildStandIn(lead: SystemMessage, summary: ProviderSummary): UserMessage {
	const text = summary.block.content;
	return {
		role: "user",
		content:
			typeof text === "string" && text.length > 0
				? `Summary of the earlier conversation:\n\n${text}`
				: "The earlier conversation was summarized. Its summary is not available to this model.",
		origin: { kind: "pi" },
		timestamp: summary.timestamp ?? lead.timestamp,
	};
}

/**
 * The user message that stands in for the summary block of `messages` in a request that cannot send
 * it: the summary the provider wrote, as far as the block shows it. Undefined without a block.
 *
 * A block is readable only by the model that wrote it, below the leading system message it was
 * written under.
 */
export function getProviderSummaryStandIn(messages: TranscriptMessages): UserMessage | undefined {
	const lead = getInitialSystemMessage(messages);
	return lead?.providerSummary ? buildStandIn(lead, lead.providerSummary) : undefined;
}

/**
 * Replace an unreadable summary block with a raw user message before the first kept message.
 * Hosts can pass this result through request hooks and normalize it before provider dispatch.
 *
 * Returns undefined when there is no block to replace or when the model wrote the block.
 */
export function resolveProviderSummaryMessages(model: Model<Api>, messages: readonly Message[]): Message[] | undefined {
	const lead = getInitialSystemMessage(messages);
	if (!lead?.providerSummary || wroteProviderSummary(model, lead.providerSummary)) {
		return undefined;
	}
	const plainLead: SystemMessage = { ...lead };
	delete plainLead.providerSummary;
	const firstKept = messages.findIndex((message) => message.role !== "system");
	const index = firstKept < 0 ? messages.length : firstKept;
	return [plainLead, ...messages.slice(1, index), buildStandIn(lead, lead.providerSummary), ...messages.slice(index)];
}

/** Resolve an unreadable summary block in a normalized transcript ready for provider dispatch. */
export function resolveProviderSummary(model: Model<Api>, context: TranscriptContext): TranscriptContext {
	const messages = resolveProviderSummaryMessages(model, context.messages);
	return messages === undefined ? context : normalizeContext({ messages });
}
