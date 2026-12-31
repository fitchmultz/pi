import type {
	Api,
	AssistantMessage,
	InputContent,
	MediaContent,
	Message,
	Model,
	ProviderSummaryScope,
	TranscriptContext,
	Usage,
	VideoContent,
} from "../types.ts";
import { isGemini3OrLaterById } from "./gemini.ts";
import { googleVideoOptions } from "./google-video.ts";
import { getSystemMessageText } from "./text.ts";
import {
	canReplayAssistantReasoning,
	getProviderSummaryBoundary,
	matchesModel,
	transformMessages,
} from "./transform-messages.ts";

export interface ContextUsageEstimate {
	/** Estimated total context tokens. */
	tokens: number;
	/** Tokens reported by the most recent applicable assistant usage block. */
	usageTokens: number;
	/** Estimated tokens after the most recent applicable assistant usage block. */
	trailingTokens: number;
	/** Index of the applicable message that provided usage, or null when none exists. */
	lastUsageIndex: number | null;
}

const CHARS_PER_TOKEN = 3.5;
// Preserve the model-free estimate for callers using their own characters-per-token ratio.
const ESTIMATED_MEDIA_CHARS = 4800;

function isGoogleMediaModel(model: Model<Api>): boolean {
	return model.api.startsWith("google-") || model.id.includes("gemini-");
}

/** A static frame estimate can guide retention but cannot prove these videos will overflow. */
export function hasVariableVideoSampling(video: VideoContent, model: Model<Api>): boolean {
	if (!isGoogleMediaModel(model)) return false;
	const { processing } = googleVideoOptions(model, video.options);
	return processing === "auto" || processing === "agentic";
}

/** Context tokens, not billable units. Never decode or tokenize attachment bytes here. */
export function estimateMediaTokens(block: MediaContent, model?: Model<Api>): number {
	const fallback = 1200;
	if (!model) return fallback;
	const google = isGoogleMediaModel(model);
	const modern = google && (isGemini3OrLaterById(model.id) || model.id.endsWith("gemini-pro-latest"));
	const anthropic = model.api === "anthropic-messages" || model.id.includes("claude-");
	const openai = model.api.startsWith("openai-") || model.api === "azure-openai-responses";
	const audioRate = modern ? 25 : 32;

	// https://aistudio.google.com/docs/media-resolution
	switch (block.type) {
		case "video": {
			if (!google) return fallback;
			const { startSec = 0, endSec, fps = 1, resolution, layers } = googleVideoOptions(model, block.options);
			const seconds = Math.min(endSec ?? Infinity, block.durationSec ?? Infinity) - startSec;
			if (!Number.isFinite(seconds) || seconds <= 0) return fallback;
			// Auto uses static sampling for short clips. Budget the same for variable agentic
			// sampling until usage arrives. https://aistudio.google.com/docs/video-understanding
			const frames = !layers || layers.includes("frames") ? Math.ceil(seconds * Math.min(fps, 24)) : 0;
			const perFrame = modern ? (resolution === "high" ? 280 : 70) : resolution === "low" ? 66 : 258;
			const audio = !layers || layers.includes("audio") ? Math.ceil(seconds * audioRate) : 0;
			return frames * perFrame + audio;
		}
		case "audio": {
			// https://developers.openai.com/api/docs/pricing (600 context tokens per minute)
			if (!block.durationSec || (!google && !openai)) return fallback;
			return Math.ceil(block.durationSec * (google ? audioRate : 10));
		}
		case "document": {
			const end = Math.min(block.pageCount ?? Infinity, block.options?.endPage ?? Infinity);
			const pages = end - (block.options?.startPage ?? 1) + 1;
			if (!Number.isFinite(pages) || pages <= 0) return fallback;
			if (google) return pages * (block.resolution === "high" ? 1120 : 560);
			return anthropic ? pages * 1600 : fallback;
		}
		case "image": {
			if (google) {
				if (!modern) return 258;
				return block.resolution === "low" ? 280 : block.resolution === "medium" ? 560 : 1120;
			}
			const { width, height } = block;
			if (!width || !height) return fallback;
			// https://platform.claude.com/docs/en/build-with-claude/vision
			if (anthropic) {
				const scale = Math.min(1, 1568 / Math.max(width, height), Math.sqrt(1_150_000 / (width * height)));
				return Math.ceil((width * scale) / 28) * Math.ceil((height * scale) / 28);
			}
			// https://developers.openai.com/api/docs/guides/images-vision
			return openai ? Math.min(1536, Math.ceil(width / 32) * Math.ceil(height / 32)) : fallback;
		}
	}
}

export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** Preserve usage for display and billing, but never use it to estimate this projected prefix. */
export function withoutContextUsageAnchor<T extends AssistantMessage>(message: T): T {
	return { ...message, contextUsage: "stale-prefix" };
}

/** This checks projection provenance only, not the model, stop reason, or usage amount. */
export function hasValidContextUsagePrefix(message: Pick<AssistantMessage, "contextUsage">): boolean {
	return message.contextUsage !== "stale-prefix";
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

export function estimateInputContentChars(
	content: string | readonly ({ type: string; text?: string } | MediaContent)[],
	model?: Model<Api>,
	charsPerToken = 4,
): number {
	if (typeof content === "string") return content.length;

	let chars = 0;
	for (const block of content) {
		if (block.type === "text") chars += block.text?.length ?? 0;
		else if (
			block.type === "image" ||
			block.type === "audio" ||
			block.type === "video" ||
			block.type === "document"
		) {
			// Legacy callers may pass just a discriminator. Estimation reads only optional hints.
			chars += model ? estimateMediaTokens(block as MediaContent, model) * charsPerToken : ESTIMATED_MEDIA_CHARS;
		}
	}
	return chars;
}

export function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateTextAndImageContentTokens(content: string | InputContent[], model?: Model<Api>): number {
	return Math.ceil(estimateInputContentChars(content, model, CHARS_PER_TOKEN) / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(message: Message, model?: Model<Api>): number {
	return message.role === "assistant" ? estimateAssistantTokens(message, true) : estimateContentTokens(message, model);
}

/** Estimate visible content, excluding opaque signatures and, for a target model, non-replayable thinking. */
export function estimateContentTokens(message: Message, model?: Model<Api>): number {
	return estimateVisibleContent(message, model, model?.underlyingProvider ?? model?.provider);
}

function estimateVisibleContent(message: Message, model: Model<Api> | undefined, provider: string | undefined): number {
	if (message.role === "system") {
		const summaryTokens =
			message.providerSummary?.outputTokens && message.providerSummary.outputTokens > 0
				? message.providerSummary.outputTokens
				: 0;
		return (
			estimateTextTokens(getSystemMessageText(message)) +
			estimateToolsTokens(message.toolsAdded) +
			estimateToolsTokens(message.toolsRemoved) +
			summaryTokens
		);
	}
	if (message.role === "user") return estimateTextAndImageContentTokens(message.content, model);
	if (message.role === "toolResult") return estimateTextAndImageContentTokens(message.content, model);
	return estimateAssistantTokens(message, false, !model || canBudgetAssistantReasoning(message, model, provider));
}

function canBudgetAssistantReasoning(
	message: AssistantMessage,
	model: Model<Api>,
	provider = model.underlyingProvider ?? model.provider,
): boolean {
	return canReplayAssistantReasoning(
		message,
		provider === model.provider ? model : { api: model.api, id: model.id, provider },
	);
}

function estimateAssistantTokens(message: AssistantMessage, replay: boolean, includeThinking = true): number {
	let chars = 0;

	for (const block of message.content) {
		if (block.type === "text") {
			chars += block.text.length + (replay ? (block.textSignature?.length ?? 0) : 0);
		} else if (block.type === "thinking") {
			if (includeThinking) {
				chars += block.thinking.length + (replay ? (block.thinkingSignature?.length ?? 0) : 0);
			}
		} else {
			chars +=
				block.name.length +
				safeJsonStringify(block.arguments).length +
				(replay ? (block.thoughtSignature?.length ?? 0) : 0);
		}
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

function getLastAssistantUsageInfo(
	messages: readonly Message[],
	scope: ProviderSummaryScope | undefined,
	model?: Model<Api>,
): { usage: Usage; index: number } | undefined {
	let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
	let usageInfo: { usage: Usage; index: number } | undefined;

	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "assistant") {
			const assistant = message;
			// A newer prefix message was inserted after this response (for example, a
			// compaction summary), so its usage cannot describe the current prefix.
			const usageAppliesToPrefix = assistant.timestamp >= latestPrefixTimestamp;
			if (
				usageAppliesToPrefix &&
				hasValidContextUsagePrefix(assistant) &&
				(!model ||
					(assistant.provider === model.provider &&
						assistant.api === model.api &&
						assistant.model === model.id)) &&
				assistant.stopReason !== "aborted" &&
				assistant.stopReason !== "error" &&
				calculateContextTokens(assistant.usage) > 0
			) {
				usageInfo = { usage: assistant.usage, index: i };
			}
		}
		// A summary block replaced the conversation before the kept replies when it was written,
		// so it counts as a prefix message of that time although its message is older.
		const blockTimestamp = message.role === "system" ? message.providerSummary?.timestamp : undefined;
		// Replies before the checkpoint describe the old window, even at the same timestamp.
		if (scope === "window" && message.role === "system" && message.providerSummaryBoundary) usageInfo = undefined;
		latestPrefixTimestamp = Math.max(
			latestPrefixTimestamp,
			message.timestamp,
			blockTimestamp ?? Number.NEGATIVE_INFINITY,
		);
	}

	return usageInfo;
}

function contextSummaryScope(messages: readonly Message[], model?: Model<Api>): ProviderSummaryScope | undefined {
	const lead = messages[0];
	const summary = lead?.role === "system" ? lead.providerSummary : undefined;
	return summary && (!model || matchesModel(summary, model)) ? summary.scope : undefined;
}

/** With a target model, reuse only its usage and estimate the remaining messages after native replay transforms. */
export function estimateContextTokens(
	context: TranscriptContext | readonly Message[],
	model?: Model<Api>,
	resolvedContext?: TranscriptContext,
): ContextUsageEstimate {
	const messages = "messages" in context ? context.messages : context;
	const scope = contextSummaryScope(messages, model);
	const usageInfo = getLastAssistantUsageInfo(messages, scope, model);
	const usageTokens = usageInfo ? calculateContextTokens(usageInfo.usage) : 0;
	// Select the anchor before transforming: omitted attempts must not change its original index.
	// Without an anchor, use the adapter's replay rather than charging for superseded system deltas.
	const fallback =
		!usageInfo &&
		resolvedContext &&
		resolvedContext.messages !== messages &&
		messages.some((message) => message.role === "assistant" && !hasValidContextUsagePrefix(message))
			? resolvedContext.messages
			: messages;
	const suffix = usageInfo ? messages.slice(usageInfo.index + 1) : fallback.slice();
	const replay = model ? transformMessages(suffix, model) : suffix;
	const replayBoundary = usageInfo
		? -1
		: getProviderSummaryBoundary(replay, fallback === messages ? scope : contextSummaryScope(fallback, model));
	let trailingTokens = 0;
	for (let i = 0; i < replay.length; i++) {
		const message = replay[i];
		trailingTokens += estimateMessageTokens(
			i < replayBoundary && message.role === "assistant" ? withoutSummarizedThinking(message) : message,
			model,
		);
	}
	return {
		tokens: usageTokens + trailingTokens,
		usageTokens,
		trailingTokens,
		lastUsageIndex: usageInfo?.index ?? null,
	};
}

/** Budget a retained reply as sent after full-window compaction, without changing the journal. */
export function withoutSummarizedThinking(message: AssistantMessage): AssistantMessage {
	return { ...message, content: message.content.filter((block) => block.type !== "thinking") };
}

export const REPLAY_MULTIPLIER = 4;

export function replayTokens(message: Message, model?: Model<Api>, provider?: string): number {
	if (
		message.role !== "assistant" ||
		(model
			? !canBudgetAssistantReasoning(message, model, provider)
			: provider !== undefined && message.provider !== provider)
	) {
		return 0;
	}
	let tokens = 0;
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				tokens += estimateTextTokens(block.textSignature ?? "");
				break;
			case "thinking":
				tokens += estimateTextTokens(block.thinkingSignature ?? "");
				break;
			case "toolCall":
				tokens += estimateTextTokens(block.thoughtSignature ?? "");
				break;
		}
	}
	return tokens;
}

function summaryBoundary(
	messages: readonly Message[],
	provider: string | undefined,
	model: Model<Api> | undefined,
): number {
	const lead = messages.at(0);
	const summary = lead?.role === "system" ? lead.providerSummary : undefined;
	if (
		!summary ||
		(provider !== undefined && summary.provider !== provider) ||
		(model && (summary.api !== model.api || summary.model !== model.id))
	) {
		return -1;
	}
	return getProviderSummaryBoundary(messages, summary.scope);
}

export function calculateReplayContextTokens(
	messages: readonly Message[],
	options?: {
		readonly provider?: string;
		readonly model?: Model<Api>;
		readonly replaySignatureMultiplier?: number;
	},
): number {
	const model = options?.model;
	const provider = model?.underlyingProvider ?? options?.provider ?? model?.provider;
	const boundary = summaryBoundary(messages, provider, model);
	let total = 0;
	for (const [index, original] of messages.entries()) {
		const message =
			index < boundary && original.role === "assistant" ? withoutSummarizedThinking(original) : original;
		total +=
			estimateVisibleContent(message, model, provider) +
			replayTokens(message, model, provider) * (options?.replaySignatureMultiplier ?? REPLAY_MULTIPLIER);
	}
	return total;
}

function estimateToolsTokens(tools: readonly unknown[] | undefined): number {
	if (!tools || tools.length === 0) return 0;
	return estimateTextTokens(safeJsonStringify(tools));
}
