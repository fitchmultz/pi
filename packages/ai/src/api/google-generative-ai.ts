import type { GoogleOptions } from "../google-options.ts";
import type { Model, SimpleStreamOptions, StreamFunction, TranscriptContext } from "../types.ts";
import { budgetTranscript } from "../utils/estimate.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { resolveTranscript } from "../utils/transcript.ts";
import { createGoogleClient, resolveGoogleApiKey } from "./google-client.ts";
import {
	getGoogleBudget,
	resolveGoogleSimpleThinking,
	streamGoogle,
	supportsGoogleMidConvoSystemMessages,
} from "./google-shared.ts";
import { buildBaseOptions } from "./simple-options.ts";

// This adapter takes the shared options unchanged; the type stays exported from this path.
export type { GoogleOptions };

export const stream: StreamFunction<"google-generative-ai", GoogleOptions> = (model, context, options) =>
	streamGenerateContent(model, context, options, options?.maxTokens !== undefined);

function streamGenerateContent(
	model: Model<"google-generative-ai">,
	context: TranscriptContext,
	options: GoogleOptions | undefined,
	hasExplicitMaxTokens: boolean,
): AssistantMessageEventStream {
	return streamGoogle("google-generative-ai", model, context, options, hasExplicitMaxTokens, (fetch) => {
		const apiKey = resolveGoogleApiKey(model, options?.apiKey, options?.headers);
		if (!apiKey) {
			throw new Error(`No API key for provider: ${model.provider}`);
		}
		return createGoogleClient(model, apiKey, options?.headers, options?.identity, fetch);
	});
}

export const streamSimple: StreamFunction<"google-generative-ai", SimpleStreamOptions> = (
	model: Model<"google-generative-ai">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const apiKey = resolveGoogleApiKey(model, options?.apiKey, options?.headers);
	if (!apiKey) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}

	const base = {
		...buildBaseOptions(model, context, options, apiKey, (candidate) =>
			budgetTranscript(resolveTranscript(candidate, supportsGoogleMidConvoSystemMessages(model)), "none"),
		),
		toolChoice: options?.toolChoice,
		serviceTier:
			options?.serviceTier === "flex" || options?.serviceTier === "priority" ? options.serviceTier : undefined,
	} satisfies GoogleOptions;
	return streamGenerateContent(
		model,
		context,
		{
			...base,
			thinking: resolveGoogleSimpleThinking(
				model,
				options?.reasoning,
				(level) => getGoogleBudget(model, level, options?.thinkingBudgets),
				options?.thinkingDisplay,
			),
		},
		options?.maxTokens !== undefined,
	);
};
