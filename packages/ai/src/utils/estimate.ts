import type {
	Api,
	AssistantMessage,
	InputContent,
	MediaContent,
	Message,
	Model,
	ProviderSummaryScope,
	SystemMessage,
	Tool,
	TranscriptContext,
	Usage,
	VideoContent,
} from "../types.ts";
import { isGemini3OrLaterById } from "./gemini.ts";
import { googleVideoOptions } from "./google-video.ts";
import { isResponsesApi } from "./media.ts";
import { projectUserMessage } from "./message-origin.ts";
import { getContextToolSupport } from "./model-operations.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "./text.ts";
import {
	applyTranscriptToolDelta,
	declarationsEqual,
	foldLeadingToolDeclarations,
	getInitialSystemMessage,
	normalizeContext,
	resolveTranscriptTools,
	type TranscriptToolSupport,
} from "./transcript.ts";
import {
	canReplayAssistantReasoning,
	getProviderSummaryBoundary,
	isEmptyTruncatedTurn,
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

/**
 * Price the full request or a prefix using the same provider replay rules.
 * Keep assistant references so the measured turn can still mark the replay boundary.
 */
export type BudgetReplay = (context: TranscriptContext) => readonly Message[];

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

/** A receipt measures the replayed prefix, not the billed output of an omitted reply. */
export function getAssistantContextUsageTokens(message: AssistantMessage): number {
	if (!hasValidContextUsagePrefix(message) || message.stopReason === "aborted" || message.stopReason === "error") {
		return 0;
	}
	const { usage } = message;
	return isEmptyTruncatedTurn(message)
		? usage.input + usage.cacheRead + usage.cacheWrite
		: calculateContextTokens(usage);
}

/** Match local context accounting, never native replay eligibility. */
export function matchesContextModel(
	message: Pick<AssistantMessage, "provider" | "api" | "model" | "contextModel">,
	model: Model<Api>,
): boolean {
	const { contextModel } = message;
	const receipt = contextModel ?? message;
	if (receipt.provider !== (model.underlyingProvider ?? model.provider) || receipt.model !== model.id) {
		return false;
	}
	if (receipt.api === model.api) {
		return true;
	}
	return (
		contextModel === undefined &&
		model.contextUsageApis?.includes(model.api) === true &&
		model.contextUsageApis.includes(receipt.api)
	);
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

function estimateSystemMessageTokens(
	message: SystemMessage,
	render = getSystemMessageText,
	includeTools = true,
): number {
	const summaryTokens = message.providerSummary?.outputTokens ?? 0;
	return (
		estimateTextTokens(render(message)) +
		(includeTools ? estimateToolDeltaTokens(message) : 0) +
		(summaryTokens > 0 ? summaryTokens : 0)
	);
}

function estimateVisibleContent(message: Message, model: Model<Api> | undefined, provider: string | undefined): number {
	if (message.role === "system") {
		return estimateSystemMessageTokens(message);
	}
	if (message.role === "user") {
		return estimateTextAndImageContentTokens(projectUserMessage(message).content, model);
	}
	if (message.role === "toolResult") return estimateTextAndImageContentTokens(message.content, model);
	return estimateAssistantTokens(message, false, !model || canBudgetAssistantReasoning(message, model, provider));
}

function hasSectionAdditions(message: Message): boolean {
	return message.role === "system" && message.sectionAdditions !== undefined;
}

function replayModelIdentity(model: Model<Api>, provider = model.underlyingProvider ?? model.provider) {
	return provider === model.provider ? model : { api: model.api, id: model.id, provider };
}

/** Budget reasoning from an accounting match or native replay, without authorizing replay. */
export function canBudgetAssistantReasoning(message: AssistantMessage, model: Model<Api>, provider?: string): boolean {
	return (
		matchesContextModel(message, model) || canReplayAssistantReasoning(message, replayModelIdentity(model, provider))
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
	candidates?: Set<number>,
): { message: AssistantMessage; index: number } | undefined {
	let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
	let usageInfo: { message: AssistantMessage; index: number } | undefined;

	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "assistant") {
			const assistant = message;
			// A newer prefix message was inserted after this response (for example, a
			// compaction summary), so its usage cannot describe the current prefix.
			const usageAppliesToPrefix = assistant.timestamp >= latestPrefixTimestamp;
			if (
				usageAppliesToPrefix &&
				(!model || matchesContextModel(assistant, model)) &&
				getAssistantContextUsageTokens(assistant) > 0
			) {
				usageInfo = { message: assistant, index: i };
				candidates?.add(i);
			}
		}
		// A summary block replaced the conversation before the kept replies when it was written,
		// so it counts as a prefix message of that time although its message is older.
		const blockTimestamp = message.role === "system" ? message.providerSummary?.timestamp : undefined;
		// Replies before the checkpoint describe the old window, even at the same timestamp.
		if (scope === "window" && message.role === "system" && message.providerSummaryBoundary) {
			usageInfo = undefined;
			candidates?.clear();
		}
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

/** Price the top-level tool list once, alongside the tool changes the adapter actually sends inline. */
export function budgetTranscript(context: TranscriptContext, support: TranscriptToolSupport): readonly Message[] {
	return placeToolDeclarations(context.messages, support);
}

function isSystemMessage(message: { role: string } | undefined): message is SystemMessage {
	return message?.role === "system";
}

function placeToolDeclarations<T extends { role: string }>(
	messages: readonly T[],
	support: TranscriptToolSupport,
): readonly (T | SystemMessage)[] {
	if (support === "changes") {
		return messages;
	}
	const { requestTools, foldedSystemMessages } = resolveTranscriptTools(messages, support);
	const hasLeadingSystem = isSystemMessage(messages[0]);
	let budget: (T | SystemMessage)[] | undefined;
	let systemIndex = 0;
	for (let i = 0; i < messages.length && systemIndex < foldedSystemMessages; i++) {
		const message = messages[i];
		if (!isSystemMessage(message)) {
			continue;
		}
		const tools = systemIndex++ === 0 && hasLeadingSystem ? requestTools : undefined;
		const { toolsAdded, toolsRemoved } = message;
		if (
			!toolsRemoved?.length &&
			(toolsAdded?.length ?? 0) === (tools?.length ?? 0) &&
			(tools === undefined || tools.every((tool, index) => tool === toolsAdded?.[index]))
		) {
			continue;
		}
		const { toolsAdded: _added, toolsRemoved: _removed, ...system } = message;
		budget ??= messages.slice();
		budget[i] = tools?.length ? { ...system, toolsAdded: tools } : system;
	}
	if (!hasLeadingSystem && requestTools.length > 0) {
		budget ??= messages.slice();
		budget.unshift({ role: "system", content: "", toolsAdded: requestTools, timestamp: 0 });
	}
	return budget ?? messages;
}

function hasToolDelta(message: { role: string }): message is SystemMessage {
	return (
		isSystemMessage(message) && ((message.toolsAdded?.length ?? 0) > 0 || (message.toolsRemoved?.length ?? 0) > 0)
	);
}

function toolPlacements(messages: readonly { role: string }[]) {
	let position = 0;
	const placements = [];
	for (const message of messages) {
		if (message.role !== "system") {
			position++;
		} else if (hasToolDelta(message)) {
			placements.push({ position, added: message.toolsAdded ?? [], removed: message.toolsRemoved ?? [] });
		}
	}
	return placements;
}

function sameToolPlacement(before: readonly { role: string }[], after: readonly { role: string }[]): boolean {
	const previous = toolPlacements(before);
	const current = toolPlacements(after);
	return (
		previous.length === current.length &&
		previous.every(({ position, added, removed }, index) => {
			const next = current[index];
			return (
				position === next.position &&
				added.length === next.added.length &&
				removed.length === next.removed.length &&
				added.every((tool, i) => tool === next.added[i] || declarationsEqual(tool, next.added[i])) &&
				removed.every(({ name }, i) => name === next.removed[i].name)
			);
		})
	);
}

type ToolReceipt = { index: number; marker: number };

/** Find the most recent eligible tool epoch that could have sent the same catalog. */
function earlierToolReceipt(
	raw: readonly { role: string }[],
	placed: readonly { role: string }[],
	limit: number,
	isEligible: (index: number) => boolean,
): ToolReceipt | undefined {
	const recorded = new Map<string, Tool>();
	const replayed = new Map<string, Tool>();
	let marker = 0;
	let sameCatalog: boolean | undefined;
	let candidate: ToolReceipt | undefined;
	for (let index = 0; index < limit; index++) {
		const message = raw[index];
		if (isSystemMessage(message)) {
			if (hasToolDelta(message)) {
				applyTranscriptToolDelta(recorded, message);
				sameCatalog = undefined;
			}
			continue;
		}
		for (; isSystemMessage(placed[marker]); marker++) {
			const system = placed[marker];
			if (hasToolDelta(system)) {
				applyTranscriptToolDelta(replayed, system);
				sameCatalog = undefined;
			}
		}
		// Pricing projections preserve non-system references, so each marker advances once.
		if (placed[marker] !== message) {
			break;
		}
		if (isEligible(index)) {
			if (sameCatalog === undefined) {
				sameCatalog = recorded.size === replayed.size;
				if (sameCatalog) {
					for (const [name, tool] of recorded) {
						const other = replayed.get(name);
						if (other === undefined || (other !== tool && !declarationsEqual(tool, other))) {
							sameCatalog = false;
							break;
						}
					}
				}
			}
			if (sameCatalog) {
				candidate = { index, marker };
			}
		}
		marker++;
	}
	return candidate;
}

function matchingToolReceipt<T extends { role: string }>(
	raw: readonly T[],
	placed: readonly T[],
	latest: ToolReceipt,
	projectPrefix: (index: number) => readonly T[],
	earlier?: () => (index: number) => boolean,
): ToolReceipt | undefined {
	const matches = ({ index, marker }: ToolReceipt) =>
		marker >= 0 && sameToolPlacement(projectPrefix(index), placed.slice(0, marker));
	if (matches(latest)) {
		return latest;
	}
	const previous = earlier && earlierToolReceipt(raw, placed, latest.index, earlier());
	return previous && matches(previous) ? previous : undefined;
}

function visibleToolDeclarations<T extends { role: string }>(
	messages: readonly T[],
	hidden?: ReadonlySet<string>,
): readonly (T | SystemMessage)[] {
	if (!hidden?.size) {
		return messages;
	}
	let visible: (T | SystemMessage)[] | undefined;
	for (const [index, message] of messages.entries()) {
		if (!hasToolDelta(message)) {
			continue;
		}
		const { toolsAdded, toolsRemoved } = message;
		const added = toolsAdded?.filter(({ name }) => !hidden.has(name));
		const removed = toolsRemoved?.filter(({ name }) => !hidden.has(name));
		if (added?.length === toolsAdded?.length && removed?.length === toolsRemoved?.length) {
			continue;
		}
		const { toolsAdded: _added, toolsRemoved: _removed, ...system } = message;
		visible ??= messages.slice();
		visible[index] = {
			...system,
			...(added?.length ? { toolsAdded: added } : {}),
			...(removed?.length ? { toolsRemoved: removed } : {}),
		};
	}
	return visible ?? messages;
}

/**
 * Project host tool placement without transforming custom messages. If the supplied receipt no
 * longer matches, an eligible earlier index can be recovered when its tool placement still matches.
 * With a receipt and no tool deltas after it, the suffix is already ready to price.
 */
export function projectToolBudget<T extends { role: string }>(
	messages: readonly T[],
	model: Model<Api> | undefined,
	options: {
		receiptIndex?: number | undefined;
		hidden?: ReadonlySet<string> | undefined;
		isEarlierReceipt?: ((index: number) => boolean) | undefined;
	} = {},
): { messages: readonly (T | SystemMessage)[]; receiptIndex: number | undefined } {
	let { receiptIndex } = options;
	const { hidden, isEarlierReceipt } = options;
	if (receiptIndex !== undefined && !messages.slice(receiptIndex + 1).some(hasToolDelta)) {
		return { messages, receiptIndex };
	}
	const support = getContextToolSupport(model);
	if (!model || support === undefined) {
		return { messages, receiptIndex };
	}
	const identity = replayModelIdentity(model);
	const project = (source: readonly (T | SystemMessage)[]) => {
		if (support === "none") {
			return placeToolDeclarations(source, support);
		}
		const initial = getInitialSystemMessage(source);
		const anthropic = model.api === "anthropic-messages";
		// These transports deliberately keep leading tool changes when their native anchor exists.
		const hasAnchor = anthropic
			? (initial?.toolsAdded?.length ?? 0) > 0
			: isResponsesApi(model.api) && initial?.providerSummary && matchesModel(initial.providerSummary, identity);
		const resolved = hasAnchor ? source : foldLeadingToolDeclarations(source);
		const actualSupport =
			anthropic && (getInitialSystemMessage(resolved)?.toolsAdded?.length ?? 0) === 0 ? "none" : support;
		return placeToolDeclarations(resolved, actualSupport);
	};
	const visible = visibleToolDeclarations(messages, hidden);
	const placed = project(visible);
	if (receiptIndex !== undefined) {
		// Placement can prepend the top-level tools when the transcript has no leading system message.
		const adjusted = receiptIndex + (placed.length - messages.length);
		receiptIndex = !visible.slice(receiptIndex + 1).some(hasToolDelta)
			? adjusted
			: matchingToolReceipt(
					visible,
					placed,
					{ index: receiptIndex, marker: adjusted },
					(index) => project(visible.slice(0, index)),
					isEarlierReceipt && (() => isEarlierReceipt),
				)?.marker;
	}
	return { messages: placed, receiptIndex };
}

/** With a target model, reuse only its usage and estimate the remaining messages after native replay transforms. */
export function estimateContextTokens(
	context: TranscriptContext | readonly Message[],
	model?: Model<Api>,
	budget?: BudgetReplay,
): ContextUsageEstimate {
	const messages = "messages" in context ? context.messages : context;
	const scope = contextSummaryScope(messages, model);
	let usageInfo = getLastAssistantUsageInfo(messages, scope, model);
	// Select the anchor before transforming: omitted attempts must not change its original index.
	let suffix = usageInfo ? messages.slice(usageInfo.index + 1) : undefined;
	const reconcileTools =
		budget !== undefined &&
		usageInfo !== undefined &&
		(suffix?.some(hasToolDelta) || isEmptyTruncatedTurn(usageInfo.message));
	let fallback: readonly Message[] = messages;
	let projectedSuffix: readonly Message[] | undefined;
	if (budget && (!usageInfo || reconcileTools || (suffix?.some(hasSectionAdditions) ?? false))) {
		const source = "messages" in context ? context : normalizeContext({ messages: messages.slice() });
		fallback = budget(source);
		if (usageInfo && reconcileTools) {
			const latest = { index: usageInfo.index, marker: fallback.indexOf(usageInfo.message) };
			const matched = matchingToolReceipt(
				source.messages,
				fallback,
				latest,
				(index) => budget({ ...source, messages: source.messages.slice(0, index) }),
				() => {
					const eligible = new Set<number>();
					getLastAssistantUsageInfo(messages, scope, model, eligible);
					return (index) => eligible.has(index);
				},
			);
			if (matched) {
				if (matched.index !== latest.index) {
					const measured = messages[matched.index];
					if (measured.role === "assistant") {
						usageInfo = { index: matched.index, message: measured };
						suffix = messages.slice(matched.index + 1);
					}
				}
				projectedSuffix = fallback.slice(matched.marker + 1);
			} else {
				// The adapter moved or rewrote tools that were already included in this receipt.
				usageInfo = undefined;
				suffix = undefined;
			}
		} else if (usageInfo) {
			const marker = fallback.indexOf(usageInfo.message);
			if (marker >= 0) {
				projectedSuffix = fallback.slice(marker + 1);
			}
		}
	}
	suffix ??= fallback.slice();
	const sourceIndices: (number | undefined)[] = [];
	const replay = model ? transformMessages(suffix, model, undefined, sourceIndices) : suffix;
	const replayBoundary = usageInfo
		? -1
		: getProviderSummaryBoundary(replay, fallback === messages ? scope : contextSummaryScope(fallback, model));
	// Only native updates survive projection with verified additions. Collapsed prompts keep their full text.
	const useProjectedUpdates = projectedSuffix?.some(hasSectionAdditions) ?? false;
	const useProjectedTools = projectedSuffix !== undefined && reconcileTools;
	let trailingTokens = 0;
	for (const message of projectedSuffix ?? []) {
		if (message.role !== "system") {
			continue;
		}
		if (useProjectedUpdates) {
			trailingTokens += estimateSystemMessageTokens(message, renderSystemMessageUpdate, useProjectedTools);
		} else if (useProjectedTools) {
			trailingTokens += estimateToolDeltaTokens(message);
		}
	}
	for (let i = 0; i < replay.length; i++) {
		const message = replay[i];
		if (message.role === "system") {
			if (!useProjectedUpdates) {
				// The first message of a full replay is priced as a prompt, not an update.
				const render = budget && !usageInfo && i > 0 ? renderSystemMessageUpdate : getSystemMessageText;
				trailingTokens += estimateSystemMessageTokens(message, render, !useProjectedTools);
			}
			continue;
		}
		const sourceIndex = sourceIndices[i];
		const source = sourceIndex === undefined ? undefined : suffix[sourceIndex];
		// A logical route can consume this reasoning even when the native replay projection drops it.
		const priced =
			model &&
			source?.role === "assistant" &&
			!canReplayAssistantReasoning(source, model) &&
			canBudgetAssistantReasoning(source, model)
				? source
				: message;
		trailingTokens += estimateMessageTokens(
			i < replayBoundary && priced.role === "assistant" ? withoutSummarizedThinking(priced) : priced,
			model,
		);
	}
	const usageTokens = usageInfo ? getAssistantContextUsageTokens(usageInfo.message) : 0;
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

function estimateToolDeltaTokens(message: SystemMessage): number {
	return estimateToolsTokens(message.toolsAdded) + estimateToolsTokens(message.toolsRemoved);
}
