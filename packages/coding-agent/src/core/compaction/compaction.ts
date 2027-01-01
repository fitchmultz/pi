/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	contentText,
	getContextToolSupport,
	getCurrentSystemMessage,
	getProviderSummaryStandIn,
	normalizeContext,
	type RetryCallbacks,
	type RetryPolicy,
	renderSystemMessageUpdate,
	retryAssistantCall,
	uuidv7,
} from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	MediaContent,
	Model,
	SimpleStreamOptions,
	SystemMessage,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai/compat";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import {
	type ContextUsageEstimate,
	calculateContextTokens,
	canBudgetAssistantReasoning,
	estimateInputContentChars,
	estimateMediaTokens,
	getAssistantContextUsageTokens,
	hasVariableVideoSampling,
	matchesContextModel,
	projectToolBudget,
	withoutSummarizedThinking,
} from "@earendil-works/pi-ai/utils/estimate";
import { getContextSystemSupport } from "@earendil-works/pi-ai/utils/model-operations";
import {
	getProviderSummaryBoundary,
	isSkippedAssistantTurn,
	matchesModel,
} from "@earendil-works/pi-ai/utils/transform-messages";
import { convertToLlm } from "../messages.ts";
import {
	buildSessionProjection,
	type CompactionEntry,
	type ReadonlyProjectedSessionEntry,
	type ReadonlySessionProjection,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "../session-manager.ts";
import { SETTINGS_DEFAULTS } from "../settings-defaults.ts";
import { staleToolVisibilityReceipts } from "../tool-visibility-usage.ts";
import { combineUsage } from "../usage-totals.ts";
import { isVirtualModel } from "../virtual-models.ts";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatCheckpointPrompt,
	formatFileOperations,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversation,
} from "./utils.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessagesFromProjectedEntryForCompaction(entry: ReadonlyProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages are prompt state, not conversation; the compaction entry carries their replay.
	return entry.messages.filter(
		(message) => message.role !== "system" && (message.role !== "assistant" || !isSkippedAssistantTurn(message)),
	);
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
}

// ============================================================================
// Types
// ============================================================================

export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

/** The default compaction budget, shared with the settings schema through `SETTINGS_DEFAULTS`. */
export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = { ...SETTINGS_DEFAULTS.compaction };

// The token-usage rule lives in pi-ai's `utils/estimate`; re-exported for the public API.
export { calculateContextTokens };
export type { ContextUsageEstimate };

// ============================================================================
// Token calculation
// ============================================================================

/**
 * Get usage from an assistant message if available.
 * Skips aborted, error, and all-zero usage messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	return msg.role === "assistant" && msg.usage && getAssistantContextUsageTokens(msg) > 0 ? msg.usage : undefined;
}

/**
 * Find the last valid assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

/**
 * Estimate context tokens from messages, using the last assistant usage when available.
 * If there are messages after the last usage, estimate their tokens with estimateTokens.
 */
export function estimateContextTokens(
	messages: readonly AgentMessage[],
	hiddenDeclarations?: ReadonlySet<string>,
	model?: Model<Api>,
): ContextUsageEstimate {
	const budget = contextBudget(messages, hiddenDeclarations, model);
	if (budget.measured) return budget.measured;
	let estimated = 0;
	for (const message of projectSectionUpdates(budget.messages, model)) {
		estimated += estimateTokens(message, hiddenDeclarations, model);
	}
	return { tokens: estimated, usageTokens: 0, trailingTokens: estimated, lastUsageIndex: null };
}

/** Price only the inserted bullets when the adapter can send them against their original base. */
function projectSectionUpdates(messages: readonly AgentMessage[], model?: Model<Api>, start = 0) {
	const suffix = start ? messages.slice(start) : messages;
	if (
		!suffix.some((message) => message.role === "system" && message.sectionAdditions) ||
		!getContextSystemSupport(model)
	) {
		return messages;
	}
	// A retained update can lose its base at a compaction boundary. Use the
	// provider's offset validation, preserving all host messages and indices.
	const systems = normalizeContext({ messages: messages.filter((message) => message.role === "system") }).messages;
	let position = 0;
	return messages.map((message) => {
		if (message.role !== "system") return message;
		const system = systems[position++];
		if (system.role !== "system" || !system.sectionAdditions) return message;
		const { sections: _sections, sectionAdditions: _additions, ...rest } = system;
		return { ...rest, content: renderSystemMessageUpdate(system) };
	});
}

/** A top-level tool rewrite can change a measured prefix even when every new entry follows it. */
function contextBudget(source: readonly AgentMessage[], hiddenDeclarations?: ReadonlySet<string>, model?: Model<Api>) {
	const stale = hiddenDeclarations && staleToolVisibilityReceipts(source, hiddenDeclarations);
	const eligible = (message: AgentMessage): message is AssistantMessage =>
		message.role === "assistant" && !stale?.has(message) && getAssistantUsage(message) !== undefined;
	const latest = source.findLastIndex(eligible);
	// A different model may sample the same media differently. Reprice the whole
	// projection instead of reaching past the switch for an older matching receipt.
	const matches = (index: number) => {
		const message = source[index];
		return eligible(message) && (!model || matchesContextModel(message, model));
	};
	const candidate = latest >= 0 && matches(latest) ? latest : undefined;
	const { messages, receiptIndex } = projectToolBudget(source, model, {
		receiptIndex: candidate,
		hidden: hiddenDeclarations,
		isEarlierReceipt: matches,
	});
	const receipt = receiptIndex === undefined ? undefined : messages[receiptIndex];
	if (receiptIndex === undefined || receipt?.role !== "assistant") return { messages, measured: undefined };
	const usageTokens = getAssistantContextUsageTokens(receipt);
	const lastUsageIndex = receiptIndex - (messages.length - source.length);
	let trailingTokens = 0;
	const replay = projectSectionUpdates(messages, model, receiptIndex + 1);
	for (let i = receiptIndex + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(replay[i], hiddenDeclarations, model);
	}

	return {
		messages,
		measured: { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex },
	};
}

/** Estimate projected context using usage only while its measured prefix is still valid. */
export function estimateProjectedContextTokens(
	projection: Pick<ReadonlySessionProjection, "messages">,
	hiddenDeclarations?: ReadonlySet<string>,
	model?: Model<Api>,
): ContextUsageEstimate {
	const { messages, measured } = contextBudget(projection.messages, hiddenDeclarations, model);
	if (measured) return measured;

	const currentSystem = getCurrentSystemMessage(messages);
	const lead = projection.messages[0];
	const summary = lead?.role === "system" ? estimateProviderSummary(lead, model) : undefined;
	let tokens = summary?.tokens ?? 0;
	if (currentSystem) {
		const support = getContextToolSupport(model);
		if (support === "changes" || support === "additions") {
			// Collapse prompt sections as before, but not declarations actually replayed in place.
			const { toolsAdded: _current, ...prompt } = currentSystem;
			tokens += estimateTokens(prompt);
			for (const message of messages) {
				if (message.role === "system") tokens += Math.ceil(declarationChars(message) / 4);
			}
		} else {
			tokens += estimateTokens(currentSystem, hiddenDeclarations);
		}
	}
	const boundary = getProviderSummaryBoundary(projection.messages, summary?.scope);
	for (let i = 0; i < projection.messages.length; i++) {
		const message = projection.messages[i];
		if (message.role === "system") continue;
		tokens += estimateTokens(
			i < boundary && message.role === "assistant" ? withoutSummarizedThinking(message) : message,
			hiddenDeclarations,
			model,
		);
	}
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

/** A foreign block is replaced with a user message and covers no retained reasoning. */
function estimateProviderSummary(lead: SystemMessage, model?: Model<Api>) {
	const summary = lead.providerSummary;
	if (!summary) return undefined;
	if (model && !matchesModel(summary, model)) {
		const standIn = getProviderSummaryStandIn([lead]);
		return { tokens: standIn ? estimateTokens(standIn, undefined, model) : 0, scope: undefined };
	}
	return { tokens: Math.max(0, summary.outputTokens ?? 0), scope: summary.scope };
}

/**
 * Check if compaction should trigger based on context usage.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}

// ============================================================================
// Cut point detection
// ============================================================================

/**
 * Maximum ratio of replay-signature-inclusive tokens to `keepRecentTokens` allowed
 * before compaction moves the cut point forward. Keeps ordinary encrypted reasoning
 * signatures (2-3x visible text) from starving recent conversation while still
 * capping pathological reasoning-heavy tails (upstream #9409).
 */
const MAX_REPLAY_RETENTION_MULTIPLIER = 4;

/**
 * Estimate visible conversation token count for a message using chars/4 heuristic,
 * excluding opaque provider replay signatures (`textSignature`, `thinkingSignature`,
 * `thoughtSignature`) so retention cut points budget real conversation history.
 */
export function estimateContentTokens(
	message: AgentMessage,
	hiddenDeclarations?: ReadonlySet<string>,
	model?: Model<Api>,
): number {
	if (message.role === "assistant") return estimateAssistantTokens(message, model).content;
	return estimateTokens(message, hiddenDeclarations, model);
}

function declarationChars(system: SystemMessage, hidden?: ReadonlySet<string>): number {
	const tools = hidden?.size ? system.toolsAdded?.filter((tool) => !hidden.has(tool.name)) : system.toolsAdded;
	return tools?.length ? JSON.stringify(tools).length : 0;
}

/**
 * Estimate token count for a message using chars/4 heuristic, including opaque
 * replay signatures that still consume provider context budget (upstream #9409).
 * This is conservative (overestimates tokens).
 */
export function estimateTokens(
	message: AgentMessage,
	hiddenDeclarations?: ReadonlySet<string>,
	model?: Model<Api>,
): number {
	let chars = 0;

	switch (message.role) {
		case "system": {
			const system = message as SystemMessage;
			chars = estimateInputContentChars(system.content);
			if (system.sections) {
				for (const section of Object.values(system.sections)) {
					if (section) chars += section.length;
				}
			}
			chars += declarationChars(system, hiddenDeclarations);
			return Math.ceil(chars / 4) + (estimateProviderSummary(system, model)?.tokens ?? 0);
		}
		case "assistant":
			return estimateAssistantTokens(message, model).replay;
		case "user":
		case "custom":
		case "toolResult": {
			chars = estimateInputContentChars(message.content, model);
			return Math.ceil(chars / 4);
		}
		case "bashExecution": {
			// !! output is excluded from the LLM context (see convertToLlm)
			if (message.excludeFromContext) return 0;
			chars = message.command.length + message.output.length;
			return Math.ceil(chars / 4);
		}
		case "branchSummary":
		case "compactionSummary": {
			chars = message.summary.length;
			return Math.ceil(chars / 4);
		}
	}

	return 0;
}

function estimateAssistantTokens(message: AssistantMessage, model?: Model<Api>) {
	if (isSkippedAssistantTurn(message)) return { content: 0, replay: 0 };
	const reasoning = !model || isVirtualModel(model) || canBudgetAssistantReasoning(message, model);
	let chars = 0;
	let signatures = 0;
	for (const block of message.content) {
		if (block.type === "text") {
			chars += block.text.length;
			signatures += block.textSignature?.length ?? 0;
		} else if (block.type === "thinking" && reasoning) {
			chars += block.thinking.length;
			signatures += block.thinkingSignature?.length ?? 0;
		} else if (block.type === "toolCall") {
			chars += block.name.length + JSON.stringify(block.arguments).length;
			signatures += block.thoughtSignature?.length ?? 0;
		}
	}
	return { content: Math.ceil(chars / 4), replay: Math.ceil((chars + (reasoning ? signatures : 0)) / 4) };
}

function hasMedia(message: AgentMessage): boolean {
	return (
		(message.role === "user" || message.role === "toolResult" || message.role === "custom") &&
		typeof message.content !== "string" &&
		message.content.some((block) => block.type !== "text")
	);
}

function isCompletedReply(message: AssistantMessage): boolean {
	return message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length";
}

/** Index of the first unsent input, including the call that owns pending results, or entries.length. */
export function findPendingTurnStart(entries: readonly Pick<ReadonlyProjectedSessionEntry, "messages">[]): number {
	let start = entries.length;
	const results = new Set<string>();
	for (let i = entries.length - 1; i >= 0; i--) {
		for (const message of entries[i].messages) {
			if (message.role === "assistant") {
				if (!isCompletedReply(message) || isSkippedAssistantTurn(message)) continue;
				if (!results.size) return start;
				const calls = message.content.filter((block) => block.type === "toolCall");
				return calls.length === results.size && calls.every((call) => results.has(call.id)) ? i : start;
			}
			if (message.role === "toolResult") results.add(message.toolCallId);
			// If an edit omitted a call or result, retain only independent inputs after the batch.
			if (!results.size && (message.role === "user" || message.role === "custom")) start = i;
		}
	}
	return start;
}

/** Budget pending attachments and their entire turn separately from discretionary history. */
export function pendingMediaTurn(
	projection: {
		messages: readonly AgentMessage[];
		entries: readonly Pick<ReadonlyProjectedSessionEntry, "messages">[];
	},
	model?: Model<Api>,
	hiddenDeclarations?: ReadonlySet<string>,
	pendingMessages: readonly AgentMessage[] = [],
): { start: number; tokens: number; knownTokens: number } | undefined {
	const entries =
		pendingMessages.length > 0 ? [...projection.entries, { messages: pendingMessages }] : projection.entries;
	const start = findPendingTurnStart(entries);
	const messages = entries.slice(start).flatMap((entry) => entry.messages);
	if (!messages.some(hasMedia)) return undefined;
	const system = getCurrentSystemMessage(
		pendingMessages.length > 0 ? [...projection.messages, ...pendingMessages] : projection.messages,
	);
	let tokens = system ? estimateTokens(system, hiddenDeclarations, model) : 0;
	let variableTokens = 0;
	for (const message of messages) {
		if (message.role !== "system") tokens += estimateTokens(message, hiddenDeclarations, model);
		if (!model || (message.role !== "user" && message.role !== "toolResult" && message.role !== "custom")) continue;
		if (typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type === "video" && hasVariableVideoSampling(block, model)) {
				variableTokens += estimateMediaTokens(block, model);
			}
		}
	}
	return { start, tokens, knownTokens: tokens - variableTokens };
}

function promptTokens(usage: Usage): number {
	return usage.input + usage.cacheRead + usage.cacheWrite;
}

/**
 * Visible tokens by projected index. Charge unexplained prompt growth once, to the latest media
 * contribution in the span, so retaining any earlier attachment cannot evade the measured cost.
 */
export function computeEntryTokenWeights(
	entries: readonly ReadonlyProjectedSessionEntry[],
	model?: Model<Api>,
	hiddenDeclarations?: ReadonlySet<string>,
): number[] {
	return entryTokenWeights(entries, model, hiddenDeclarations);
}

function entryTokenWeights(
	entries: readonly ReadonlyProjectedSessionEntry[],
	model?: Model<Api>,
	hiddenDeclarations?: ReadonlySet<string>,
	replayWeights?: number[],
): number[] {
	const source = projectSectionUpdates(
		entries.flatMap((entry) => entry.messages),
		model,
	);
	const placed = projectToolBudget(source, model, { hidden: hiddenDeclarations }).messages;
	const offset = placed.length - source.length;
	let position = 0;
	// Measured prompt growth includes the declarations in force at the time.
	// Apply today's placement to the cut, not to the historical media measurement.
	const adjustments = new Map<number, number>();
	if (offset > 0) adjustments.set(0, estimateTokens(placed[0]));
	// Only assistants have replay signatures. Round per message, before summing, and
	// keep the raw replay cost separate from measured prompt-growth adjustments below.
	const weights = entries.map(({ messages }, index) => {
		let content = 0;
		let replay = 0;
		for (let i = 0; i < messages.length; i++) {
			const message = source[position];
			const projected = placed[offset + position++];
			if (message.role === "assistant") {
				const tokens = estimateAssistantTokens(message, model);
				content += tokens.content;
				replay += tokens.replay;
			} else {
				const tokens = estimateTokens(message, hiddenDeclarations, model);
				if (message !== projected) {
					adjustments.set(
						index,
						(adjustments.get(index) ?? 0) + estimateTokens(projected, undefined, model) - tokens,
					);
				}
				content += tokens;
				replay += tokens;
			}
		}
		if (replayWeights) replayWeights[index] = replay;
		return content;
	});
	const edited = new Set<string>();
	for (const { sourceEntry } of entries) {
		if (sourceEntry.type === "context_edit") edited.add(sourceEntry.targetId);
	}
	const checkpoint = entries[0]?.sourceEntry;
	// A virtual selection alone cannot tell us how the next provider will sample media.
	const target = model && !isVirtualModel(model) ? model : undefined;
	let previous: AssistantMessage | undefined;
	let lastMedia = -1;
	let lastInput = -1;
	let mediaTokens = 0;
	let staticTokens = 0;
	let prefixTokens = 0;
	let earlierMedia = false;
	let beforeCheckpoint = checkpoint?.type === "compaction";
	let fresh = checkpoint?.parentId === null;
	const modalities = new Set<MediaContent["type"]>();
	for (let i = 0; i < entries.length; i++) {
		const { sourceEntry, messages } = entries[i];
		// The projection moves a checkpoint ahead of its retained entries. The first child
		// marks the real reset, even when it is the reply to retained, previously unseen media.
		if (checkpoint?.type === "compaction" && sourceEntry.parentId === checkpoint.id) {
			beforeCheckpoint = false;
			previous = undefined;
			fresh = true;
			staticTokens = prefixTokens;
		}
		// Provider summaries also appear at their original position after the retained
		// inputs. Only the checkpoint's first child resets usage, not that second copy.
		if (
			(sourceEntry.type === "compaction" && (i === 0 || sourceEntry.id !== checkpoint.id)) ||
			(sourceEntry.type === "model_change" && (!fresh || lastInput >= 0)) ||
			sourceEntry.type === "context_edit" ||
			edited.has(sourceEntry.id)
		) {
			previous = undefined;
			fresh = false;
			earlierMedia ||= lastMedia >= 0;
			lastMedia = -1;
			lastInput = -1;
			mediaTokens = 0;
			modalities.clear();
		}
		for (const message of messages) {
			if (message.role === "user" || message.role === "toolResult" || message.role === "custom") {
				lastInput = i;
				if (typeof message.content === "string") continue;
				for (const block of message.content) {
					if (block.type === "text") continue;
					lastMedia = i;
					mediaTokens += estimateMediaTokens(block, model);
					modalities.add(block.type);
					if (block.type === "video" && (!block.options?.layers || block.options.layers.includes("audio"))) {
						modalities.add("audio");
					}
				}
				continue;
			}
			if (message.role !== "assistant" || !isCompletedReply(message)) continue;
			// The rollover invalidates the current prefix, not measurements of an unchanged
			// historical span. Check the original receipt until the checkpoint's first child.
			const receipt =
				beforeCheckpoint && sourceEntry.type === "message" && !edited.has(sourceEntry.id)
					? sourceEntry.message
					: message;
			const usage = !target || matchesContextModel(message, target) ? getAssistantUsage(receipt) : undefined;
			if (isSkippedAssistantTurn(message) && !usage) continue;
			// Either receipt can budget a context, but deltas still require the same physical route.
			const comparable =
				previous &&
				previous.provider === message.provider &&
				previous.api === message.api &&
				previous.model === message.model;
			if (lastInput >= 0 && usage && promptTokens(usage) > 0 && (comparable || (fresh && lastMedia >= 0))) {
				const current = usage.inputTokensByModality;
				const prior = previous?.usage.inputTokensByModality;
				let measured = 0;
				// The first fresh breakdown also includes any older retained media. In that
				// case use the whole fresh prompt minus the already weighted prefix instead.
				if (current && (prior || (fresh && !earlierMedia))) {
					for (const modality of modalities) measured += (current[modality] ?? 0) - (prior?.[modality] ?? 0);
				}
				const growth = promptTokens(usage) - (previous ? promptTokens(previous.usage) : 0);
				weights[lastMedia >= 0 ? lastMedia : lastInput] += Math.max(
					0,
					measured > 0 ? measured - mediaTokens : growth - staticTokens,
				);
			}
			previous = usage && promptTokens(usage) > 0 ? message : undefined;
			fresh = false;
			staticTokens = 0;
			earlierMedia ||= lastMedia >= 0;
			lastMedia = -1;
			lastInput = -1;
			mediaTokens = 0;
			modalities.clear();
		}
		staticTokens += weights[i];
		prefixTokens += weights[i];
	}
	for (const [index, delta] of adjustments) {
		weights[index] += delta;
		if (replayWeights) replayWeights[index] += delta;
	}
	return weights;
}

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "assistant":
			return !isSkippedAssistantTurn(message);
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "assistant":
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartEntry(entry: SessionEntry): boolean {
	if (entry.type === "compaction") {
		return false;
	}
	return sessionEntryToContextMessages(entry).some(isTurnStartMessage);
}

/**
 * Find the context-visible user-role message that starts the turn containing the given entry index.
 * Returns -1 if no turn start found before the index.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isTurnStartEntry(entries[i])) {
			return i;
		}
	}
	return -1;
}

export interface CutPointResult {
	/** Index of the first entry to keep. */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * Find the cut point in session entries that keeps approximately `keepRecentTokens`.
 *
 * Algorithm: Walk backwards from newest, accumulating estimated message sizes.
 * Stop when we've accumulated >= keepRecentTokens. Cut at that point.
 *
 * Can cut at user OR assistant messages (never tool results). When cutting at an
 * assistant message with tool calls, its tool results come after and will be kept.
 *
 * Returns CutPointResult with:
 * - firstKeptEntryIndex: the entry index to start keeping from
 * - turnStartIndex: if cutting mid-turn, the user message that started that turn
 * - isSplitTurn: whether we're cutting in the middle of a turn
 *
 * Only considers entries between `startIndex` and `endIndex` (exclusive).
 */
export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
	model?: Model<Api>,
): CutPointResult {
	const projection = entries.slice(startIndex, endIndex).map((sourceEntry) => ({
		sourceEntry,
		messages: sessionEntryToContextMessages(sourceEntry),
	}));
	const cut = findProjectedCutPoint(projection, 0, projection.length, keepRecentTokens, undefined, model);
	return {
		...cut,
		firstKeptEntryIndex: startIndex + cut.firstKeptEntryIndex,
		turnStartIndex: cut.turnStartIndex < 0 ? -1 : startIndex + cut.turnStartIndex,
	};
}

// ============================================================================
// Summarization
// ============================================================================

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

${formatCheckpointPrompt({
	goal: `[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]`,
	constraints: `- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]`,
	done: `- [x] [Completed tasks/changes]`,
	inProgress: `- [ ] [Current work]`,
	blocked: `- [Issues preventing progress, if any]`,
	keyDecisions: `- **[Decision]**: [Brief rationale]`,
	nextSteps: `1. [Ordered list of what should happen next]`,
	criticalContext: `- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]`,
})}`;

const UPDATE_SUMMARIZATION_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

${formatCheckpointPrompt({
	goal: `[Preserve existing goals, add new ones if the task expanded]`,
	constraints: `- [Preserve existing, add new ones discovered]`,
	done: `- [x] [Include previously done items AND newly completed items]`,
	inProgress: `- [ ] [Current work - update based on progress]`,
	blocked: `- [Current blockers - remove if resolved]`,
	keyDecisions: `- **[Decision]**: [Brief rationale] (preserve all previous, add new)`,
	nextSteps: `1. [Update based on current state]`,
	criticalContext: `- [Preserve important context, add new if needed]`,
})}`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

/**
 * Returns an error message when a summarization response cannot safely be persisted.
 * A length stop contains partial text and must not become a session checkpoint.
 */
export function getSummarizationFailure(response: AssistantMessage, label: string): string | undefined {
	if (response.stopReason === "error") {
		return `${label} failed: ${response.errorMessage || "Unknown error"}`;
	}
	if (response.stopReason === "length") {
		return `${label} failed: generation hit the token cap and the summary is incomplete`;
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		return `${label} attempted to call a tool`;
	}
	return undefined;
}

export function createSummarizationOptions(
	model: Model<any>,
	apiKey: string | undefined,
	headers: Record<string, string> | undefined,
	env: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
	thinkingLevel: ThinkingLevel | undefined,
	sessionId?: string,
): SimpleStreamOptions {
	const options: SimpleStreamOptions = { signal, apiKey, headers, env, sessionId };
	if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
		options.reasoning = thinkingLevel;
	}
	return options;
}

/**
 * Shared choke point for every compaction/branch-summary summarization call. Wraps the
 * single LLM call in {@link retryAssistantCall} so transient stream drops (e.g.
 * `terminated`, socket close) honor the configured retry policy instead of failing
 * the whole compaction on the first attempt. Deterministic errors and aborts return
 * immediately (see {@link retryAssistantCall}).
 */
export async function completeSummarization(
	model: Model<any>,
	context: TranscriptContext,
	options: SimpleStreamOptions,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	// Avoid cache writes for one-off summaries. Reuse caller-supplied routing when available;
	// callers without a session ID, including branch summaries, receive a fresh routing ID.
	const requestOptions: SimpleStreamOptions = {
		...options,
		cacheRetention: "none",
		sessionId: options.sessionId ?? uuidv7(),
	};
	const produce = async (): Promise<AssistantMessage> =>
		streamFn
			? (await streamFn(model, context, requestOptions)).result()
			: completeSimple(model, context, requestOptions);
	return retryAssistantCall(produce, retry, requestOptions.signal, callbacks);
}

/**
 * Generate a summary of the conversation using the LLM.
 * If previousSummary is provided, uses the update prompt to merge.
 */
export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<string> {
	return (
		await generateSummaryWithUsage(
			currentMessages,
			model,
			_reserveTokens,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			streamFn,
			env,
			retry,
			callbacks,
			sessionId,
		)
	).text;
}

/** Build the provider context for a standalone summary request. */
export function buildSummarizationContext(
	promptText: string,
	systemPrompt = SUMMARIZATION_SYSTEM_PROMPT,
): TranscriptContext {
	return normalizeContext({
		systemPrompt,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: promptText }],
				timestamp: Date.now(),
			},
		],
	});
}

/** Generate or update a conversation summary and return its provider usage. */
export async function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<{ text: string; usage: Usage }> {
	// Use update prompt if we have a previous summary, otherwise initial prompt
	let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom types like bashExecution, custom, etc.)
	const llmMessages = convertToLlm(currentMessages);
	const conversationText = serializeConversation(llmMessages);

	// Build the prompt with conversation wrapped in tags
	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (previousSummary) {
		promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	}
	promptText += basePrompt;

	const completionOptions = createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId);

	const response = await completeSummarization(
		model,
		buildSummarizationContext(promptText),
		completionOptions,
		streamFn,
		retry,
		callbacks,
	);

	const failure = getSummarizationFailure(response, "Summarization");
	if (failure) {
		throw new Error(failure);
	}

	const textContent = contentText(response.content);

	return { text: textContent, usage: response.usage };
}

// ============================================================================
// Compaction Preparation (for extensions)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settions from settings.jsonl	*/
	settings: CompactionSettings;
}

function isProjectedTurnStart(entry: ReadonlyProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(
	entries: readonly ReadonlyProjectedSessionEntry[],
	entryIndex: number,
	startIndex: number,
): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) return i;
	}
	return -1;
}

function findProjectedCutPoint(
	entries: readonly ReadonlyProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
	hiddenDeclarations?: ReadonlySet<string>,
	model?: Model<Api>,
	historyLimit = Infinity,
	pendingStart = findPendingTurnStart(entries),
	mode: "manual" | "automatic" = "manual",
): CutPointResult {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) cutPoints.push(i);
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	const pending = entries.slice(pendingStart);
	const pendingMedia = pending.some((entry) => entry.messages.some(hasMedia));
	const replayWeights: number[] = [];
	const weights = entryTokenWeights(entries, model, hiddenDeclarations, replayWeights);
	let accumulatedContentTokens = 0;
	let accumulatedReplayTokens = 0;
	const maxReplayTokens = keepRecentTokens * MAX_REPLAY_RETENTION_MULTIPLIER;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = (pendingMedia ? pendingStart : endIndex) - 1; i >= startIndex; i--) {
		const entryMessages = entries[i].messages;
		const contentTokens = weights[i];
		const replayTokens = replayWeights[i];
		if (contentTokens === 0 && replayTokens === 0) continue;
		accumulatedContentTokens += contentTokens;
		accumulatedReplayTokens += Math.max(contentTokens, replayTokens);
		const hitContentTarget = accumulatedContentTokens >= keepRecentTokens;
		const overflowedReplayCeiling = accumulatedReplayTokens > maxReplayTokens;
		const exceedsCapacity = accumulatedReplayTokens > historyLimit;
		if (hitContentTarget || overflowedReplayCeiling || exceedsCapacity) {
			// A trailing tool result cannot stand alone. Price its call (and opaque
			// signature) before deciding whether this group can be retained.
			if (i > cutPoints[cutPoints.length - 1]) continue;
			exceededBudget = true;
			// Prefer dropping oversized replay or media, but keep the last indivisible
			// reply (and its tool results) when no later journal boundary exists.
			// Automatic compaction must make progress when keeping the oversized first
			// entry would leave nothing to summarize. Keep unsent input and pending tool
			// pairs intact, and don't move this cut into the last completed turn.
			const excludeOverflowingEntry =
				exceedsCapacity ||
				(overflowedReplayCeiling && accumulatedReplayTokens > accumulatedContentTokens) ||
				(i < pendingStart && entryMessages.some(hasMedia)) ||
				(mode === "automatic" &&
					i === cutPoints[0] &&
					contentTokens > keepRecentTokens &&
					i <
						(pendingStart < endIndex
							? pendingStart
							: findProjectedTurnStartIndex(entries, endIndex - 1, startIndex)));
			cutIndex =
				(excludeOverflowingEntry ? cutPoints.find((candidate) => candidate > i) : undefined) ??
				cutPoints.find((candidate) => candidate >= i) ??
				cutPoints[cutPoints.length - 1];
			break;
		}
	}
	if (pendingMedia) {
		if (!exceededBudget && Number.isFinite(historyLimit)) cutIndex = pendingStart;
		else cutIndex = Math.min(cutIndex, pendingStart);
	}

	// A recovery attempt and its omission edits are context-invisible after the last
	// visible input. Advance only for a closed suffix containing an omitted assistant
	// attempt; arbitrary metadata must not move the cut past unsent input.
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ReadonlyProjectedSessionEntry): boolean =>
		entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ReadonlyProjectedSessionEntry): boolean =>
		isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some(
		(entry) =>
			entry.sourceEntry.type === "context_edit" &&
			entry.sourceEntry.replacement !== null &&
			!omittedSuffixIds.has(entry.sourceEntry.targetId),
	);
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!pendingMedia &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && isOmitted(entry),
		) &&
		suffix.every(
			(entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	if (isRecoveryOmissionSuffix) cutIndex++;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	const startsTurn = isProjectedTurnStart(entries[cutIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	hiddenDeclarations?: ReadonlySet<string>,
	projection?: ReadonlySessionProjection,
	model?: Model<Api>,
	mode: "manual" | "automatic" = "automatic",
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	projection ??= buildSessionProjection(pathEntries);
	const projectedEntries = projection.entries;
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		previousSummary = (projectedEntries[prevCompactionIndex].sourceEntry as CompactionEntry).summary;
		// The canonical projection has already selected the previous compaction's retained tail.
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const tokensBefore = estimateProjectedContextTokens(projection, hiddenDeclarations, model).tokens;
	const pending = mode === "automatic" ? pendingMediaTurn(projection, model, hiddenDeclarations) : undefined;
	// The agent checks thresholds again after a preflight error. No cut can make this input fit.
	if (pending && model && model.contextWindow > 0 && pending.knownTokens > model.contextWindow) return undefined;
	const historyLimit =
		pending && model && model.contextWindow > 0
			? Math.max(0, model.contextWindow - settings.reserveTokens - pending.tokens)
			: Infinity;
	const cutPoint = findProjectedCutPoint(
		projectedEntries,
		boundaryStart,
		boundaryEnd,
		settings.keepRecentTokens,
		hiddenDeclarations,
		model,
		historyLimit,
		mode === "manual" ? boundaryEnd : pending?.start,
		mode,
	);

	const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) return undefined;
	const firstKeptEntryId = firstKeptEntry.id;
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(getMessagesFromProjectedEntryForCompaction);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? projectedEntries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap(getMessagesFromProjectedEntryForCompaction)
		: [];

	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

	// Extract file operations from edited model-visible messages and the previous compaction.
	const fileOps = extractFileOperations(messagesToSummarize, sourceEntries, prevCompactionIndex);

	// Also extract file ops from turn prefix if splitting
	if (cutPoint.isSplitTurn) {
		for (const msg of turnPrefixMessages) {
			extractFileOpsFromMessage(msg, fileOps);
		}
	}

	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 * @param sessionId - Optional routing session ID forwarded without enabling prompt caching
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<CompactionResult> {
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
	} = preparation;

	// Generate summaries and merge into one
	let summary: string;
	let summaryUsage: Usage;

	if (isSplitTurn && turnPrefixMessages.length > 0) {
		let historyText = previousSummary ?? "No prior history.";
		let historyUsage: Usage | undefined;
		if (messagesToSummarize.length > 0) {
			const historyResult = await generateSummaryWithUsage(
				messagesToSummarize,
				model,
				undefined,
				apiKey,
				headers,
				signal,
				customInstructions,
				previousSummary,
				thinkingLevel,
				streamFn,
				env,
				retry,
				callbacks,
				sessionId,
			);
			historyText = historyResult.text;
			historyUsage = historyResult.usage;
		}
		const turnPrefixResult = await generateTurnPrefixSummary(
			turnPrefixMessages,
			model,
			apiKey,
			headers,
			env,
			signal,
			thinkingLevel,
			streamFn,
			retry,
			callbacks,
			sessionId,
			customInstructions,
		);
		// Merge into single summary
		summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult.text}`;
		summaryUsage = historyUsage ? combineUsage(historyUsage, turnPrefixResult.usage) : turnPrefixResult.usage;
	} else {
		// Just generate history summary
		const result = await generateSummaryWithUsage(
			messagesToSummarize,
			model,
			undefined,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			streamFn,
			env,
			retry,
			callbacks,
			sessionId,
		);
		summary = result.text;
		summaryUsage = result.usage;
	}

	// Compute file lists and append to summary
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	summary += formatFileOperations(readFiles, modifiedFiles);

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		details: { readFiles, modifiedFiles } as CompactionDetails,
	};
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	env?: Record<string, string>,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	customInstructions?: string,
): Promise<{ text: string; usage: Usage }> {
	const llmMessages = convertToLlm(messages);
	const conversationText = serializeConversation(llmMessages);
	let promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
	if (customInstructions) {
		promptText = `${promptText}\n\nAdditional focus: ${customInstructions}`;
	}

	const response = await completeSummarization(
		model,
		buildSummarizationContext(promptText),
		createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId),
		streamFn,
		retry,
		callbacks,
	);

	const failure = getSummarizationFailure(response, "Turn prefix summarization");
	if (failure) {
		throw new Error(failure);
	}

	return {
		text: contentText(response.content),
		usage: response.usage,
	};
}
