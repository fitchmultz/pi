import type { Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import { copyJson } from "@earendil-works/chord/json";
import type {
	Api,
	AssistantMessage,
	Message,
	Model,
	ModelThinkingLevel,
	ProviderSummary,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getProviderSummaryStandIn } from "@earendil-works/pi-ai/provider-summary";
import {
	calculateReplayContextTokens as calculateContextTokens,
	estimateContentTokens,
	REPLAY_MULTIPLIER,
	replayTokens,
	calculateContextTokens as usageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { getProviderSummaryScope } from "@earendil-works/pi-ai/utils/model-operations";
import { isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai/utils/retry";
import { equal } from "@earendil-works/pi-schema";
import { CompactionEntry, type ProviderSummaryBlock, validSummaryPayload } from "../entries.ts";
import { isStoredMedia, type PersistedMessage } from "../media/content.ts";
import { defineTask } from "../tasks.ts";
import type {
	ConversationId,
	EntryDraft,
	EntryId,
	NextTaskState,
	RunningTask,
	TaskId,
	TaskRuntime,
	Tx,
} from "../types.ts";
import { AgentDoc, placedHead, resolveCompactionPolicy, snapshotPolicy } from "./agent.ts";
import { leadWithSystem, orderToolResults, projectProviderSummary } from "./context.ts";

import {
	addCompactionStatus,
	compactionStatus,
	cutOffCount,
	cutOffTooOften,
	failCompactionStatus,
	LiveDoc,
	type LiveState,
	removeCompactionStatus,
} from "./live.ts";
import { providerIdentity } from "./provider.ts";
import { prepareGenerationRequest } from "./request-media-budget.ts";
import { admitSubmission } from "./submissions.ts";
import type {
	CompactionHooks,
	CompactionReason,
	CompactionResult,
	ContextView,
	ConversationStreamOptions,
	ModelRef,
	PolicySnapshot,
	ProviderSummaryRequest,
} from "./types.ts";
import { recordUsage } from "./usage.ts";

export type CompactionInput = { reason: CompactionReason; instructions?: string; allowNative?: boolean };

/** The pinned summarization request. */
export type SummaryRequest = {
	policy?: PolicySnapshot;
	providerSummary?: ProviderSummaryRequest;
	attempt: number;
	model: ModelRef;
	thinkingLevel: ModelThinkingLevel;
	streamOptions: ConversationStreamOptions;
	/** Newest entry of the context the range was selected from. */
	tail: EntryId;
	/** First entry kept verbatim; the summary's `head`. */
	firstKept: EntryId;
};

export type CompactionCheckpoint =
	| { phase: "select" }
	| ({ phase: "summarize" } & SummaryRequest)
	| ({ phase: "retry"; until: number } & SummaryRequest);

type Runtime = TaskRuntime<CompactionInput, CompactionCheckpoint, CompactionResult, CompactionHooks>;
type Next = NextTaskState<CompactionCheckpoint, CompactionResult>;

/** Longest tool result text a serialized summary source keeps. */
const TOOL_RESULT_MAX_CHARS = 2000;

const SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/**
 * Built-in compaction task (spec §8.7): select an old prefix of the model context, summarize it, and place a summary
 * entry whose `head` is the first kept entry. A compaction the generation owns blocks it and appends directly; a
 * conversation-owned one places its summary through a write submission.
 */
export const CompactionTask = defineTask<CompactionInput, CompactionCheckpoint, CompactionResult, CompactionHooks>({
	name: "pi.compaction",
	version: 1,
	initial: () => ({ phase: "select" }),
	phases: {
		select: async (task, runtime, context) => {
			if (cutOffTooOften(task, runtime)) return failCutOff(runtime, task, context);
			const { conversationId } = runtime;
			const agent = await runtime.agent(context);
			const settings = runtime.settings;
			const ref = agent.model;
			const model = ref === undefined ? undefined : runtime.models.getModel(ref.provider, ref.modelId);
			if (ref === undefined || model === undefined) return failNoModel(runtime, ref, context);
			const policy = task.input.reason === "manual" ? resolveCompactionPolicy(settings, agent) : agent.policy;
			const view = await runtime.context(conversationId, context);
			const cut = selectCut(view, policy.keepRecentTokens, model);
			if (cut === undefined) return complete(runtime, context);
			const firstKept = view.entries[cut]!.id;
			const { reason, instructions } = task.input;
			const prefix = summarizedMessages(view, cut);
			const mode = nativeScope(model, reason, view, cut, prefix, task.input.allowNative === true);
			const providerSummary: ProviderSummaryRequest | undefined =
				mode && (policy.providerSummary === "auto" || mode === policy.providerSummary)
					? { mode, provider: mode === "prefix" ? "anthropic" : "openai-responses" }
					: undefined;
			const compaction = {
				policy,
				...(providerSummary ? { providerSummary } : {}),
				reason,
				entries: view.entries.slice(0, cut),
				messages: prefix,
				firstKept,
				...(instructions === undefined ? {} : { instructions }),
			};
			let decision:
				| { readonly kind: "decline" }
				| { readonly kind: "summary"; readonly summary: string }
				| undefined;
			await runtime.hooks.each("beforeCompact", async (hook) => {
				if (decision === undefined) decision = await hook(compaction, runtime, context);
			});
			if (decision?.kind === "decline") return complete(runtime, context);
			if (decision?.kind === "summary")
				return place(runtime, firstKept, decision.summary, policy.pruneSearchTools, context);
			const request: SummaryRequest = {
				policy: snapshotPolicy(policy),
				...(providerSummary ? { providerSummary } : {}),
				attempt: 1,
				model: ref,
				thinkingLevel: agent.thinkingLevel,
				streamOptions: settings.stream,
				tail: view.entries.reduce((tail, entry) => (entry.id > tail ? entry.id : tail), firstKept),
				firstKept,
			};
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "summarize", ...request } }), context);
		},
		summarize: async (task, runtime, context) => {
			if (cutOffTooOften(task, runtime)) return failCutOff(runtime, task, context);
			const { phase: _, ...request } = task.state.checkpoint;
			const { model: ref, thinkingLevel, streamOptions, tail, firstKept, attempt } = request;
			const model = runtime.models.getModel(ref.provider, ref.modelId);
			if (model === undefined) return failNoModel(runtime, ref, context);
			// The context at `tail` is immutable, so this is the range `select` chose.
			const view = await runtime.context(runtime.conversationId, context, { at: tail });
			const cut = view.entries.findIndex((entry) => entry.id === firstKept);
			const prefix = summarizedMessages(view, cut);
			const { deferred: _deferred, ...forwarded } = streamOptions;
			const native =
				request.providerSummary?.mode ===
				nativeScope(model, task.input.reason, view, cut, prefix, task.input.allowNative === true)
					? request.providerSummary
					: undefined;
			// Keep account and prompt-cache affinity without joining the live conversation's socket or thread.
			const { sessionId, conversationId, connectionKey } = await providerIdentity(
				runtime,
				context,
				native?.mode === "window" ? "compaction" : "conversation",
			);
			// No maxTokens: the provider sizes the output from the model's limit and this request's context, as for a
			// turn. A cap at a share of reserveTokens left too little room for thinking at high levels (#13546).
			const options: SimpleStreamOptions = {
				...forwarded,
				...(runtime.settings.fetch ? { fetch: runtime.settings.fetch } : {}),
				cacheRetention: "none",
				signal: runtime.signal,
				telemetry: context.telemetry,
				sessionId,
				conversationId,
				disableContinuation: true,
				...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }),
			};
			let block: ProviderSummaryBlock | undefined;
			let message: AssistantMessage | undefined;
			if (native) {
				const source = native.mode === "window" ? view.messages : prefix;
				const signal = AbortSignal.any([
					runtime.signal,
					AbortSignal.timeout(native.mode === "window" ? 120_000 : 30_000),
				]);
				let response: AssistantMessage | undefined;
				try {
					const prepared = await prepareGenerationRequest(model, projectProviderSummary(model, source), {
						blobs: runtime.media,
						disableContinuation: true,
						images: runtime.images,
						signal,
					});
					response = await runtime.models.completeSimple(model, prepared.context, {
						...options,
						signal,
						maxRetries: 0,
						cacheRetention: forwarded.cacheRetention,
						...(native.mode === "window" ? { connectionKey } : {}),
						providerSummary:
							task.input.instructions === undefined ? {} : { instructions: task.input.instructions },
					});
				} catch {
					// Provider blocks are optional. Only cancellation of the task itself cancels text summarization.
				}
				runtime.signal.throwIfAborted();
				if (!signal.aborted && response?.providerSummary && response.stopReason === "stop") {
					block = summaryBlock(
						response.providerSummary,
						native,
						model,
						source,
						native.mode === "prefix" ? firstKept : view.entries.at(-1)!.id,
						runtime.now(),
						response.usage.output,
					);
				}
				if (block) message = response;
				else if (response)
					await runtime.commit(async (tx) => {
						await recordUsage(
							tx,
							runtime.conversationId,
							"models",
							`${response.provider}/${response.model}`,
							response.usage,
						);
						return undefined;
					}, context);
			}
			if (!message) {
				delete request.providerSummary;
				const timestamp = runtime.now();
				const messages: Message[] = [
					{ role: "system", content: SUMMARIZATION_SYSTEM_PROMPT, timestamp },
					{
						role: "user",
						content: [{ type: "text", text: summaryPrompt(prefix, task.input.instructions) }],
						timestamp,
					},
				];
				message = await runtime.models.completeSimple(model, { messages }, options);
			}
			// An abort mark or close: the abort invocation or the reopened task handles the committed state.
			runtime.signal.throwIfAborted();
			const summary = block ?? summaryText(message);
			const policy = runtime.settings.retry;
			const retry =
				message.stopReason === "error" &&
				isRetryableAssistantError(message) &&
				policy.enabled &&
				attempt <= policy.maxRetries;
			const from = runtime.now();
			const until = retry ? from + retryDelayMs(policy, attempt, message.recoveryDurationMs) : 0;
			await runtime.commit(async (tx, current): Promise<Next> => {
				await recordUsage(
					tx,
					runtime.conversationId,
					"models",
					`${message.provider}/${message.model}`,
					message.usage,
				);
				const live = await tx.doc(LiveDoc, runtime.conversationId);
				if (summary !== undefined)
					return placeSummary(
						tx,
						runtime,
						current,
						live,
						firstKept,
						summary,
						request.policy?.pruneSearchTools ?? false,
					);
				if (retry) {
					const status = compactionStatus(live, runtime.taskId);
					if (status !== undefined) status.retry = { from, at: until, error: message.errorMessage ?? "" };
					const checkpoint = { phase: "retry", ...request, until } as const;
					return { status: "sleeping", checkpoint, until };
				}
				const text = summaryFailure(message);
				failCompactionStatus(live, runtime.taskId, text);
				return {
					status: "terminal",
					outcome: { status: "failed", error: { message: text, detail: { reason: "model_error" } } },
				};
			}, context);
		},
		/** After the backoff's sleep; a run before `until` (an early wake, or a record of an earlier version) sleeps again. */
		retry: async (task, runtime, context) => {
			const { phase: _, until, ...request } = task.state.checkpoint;
			if (cutOffTooOften(task, runtime)) return failCutOff(runtime, task, context);
			if (until > runtime.now()) return runtime.sleepUntil(until, task.state.checkpoint, context);
			const attempt = request.attempt + 1;
			await runtime.commit(async (tx) => {
				const status = compactionStatus(await tx.doc(LiveDoc, runtime.conversationId), runtime.taskId);
				if (status !== undefined) {
					status.attempt = attempt;
					delete status.retry;
				}
				return { status: "running", checkpoint: { phase: "summarize", ...request, attempt } };
			}, context);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(async (tx) => {
			removeCompactionStatus(await tx.doc(LiveDoc, runtime.conversationId), runtime.taskId);
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context);
	},
});

/**
 * Create a compaction task with its status in this commit. `owner` is the generation that waits for it (a blocking
 * compaction); without one it is conversation-owned, and `background` unless it is manual.
 */
export async function createCompaction(
	tx: Tx,
	conversationId: ConversationId,
	input: CompactionInput,
	owner?: TaskId,
): Promise<TaskId<CompactionResult>> {
	const ownership =
		owner === undefined ? ({ kind: "conversation" } as const) : { kind: "task" as const, taskId: owner };
	const background = owner === undefined && input.reason !== "manual";
	const taskId = await tx.createTask(CompactionTask, input, { ownership, conversationId, background });
	const status = { taskId, trigger: input.reason, blocking: owner !== undefined, attempt: 1 };
	addCompactionStatus(await tx.doc(LiveDoc, conversationId), status);
	return taskId;
}

/**
 * Index in `view.entries` of the first entry a summary keeps, or `undefined` when there is nothing to compact
 * (spec §8.7). Walks back from the tail until `keepRecentTokens` are kept, then cuts at the first candidate at or after
 * that entry: an entry whose contribution starts with a user or assistant message, never a tool result, and never a
 * user entry that a result of the preceding assistant's calls still follows.
 */
export function selectCut(view: ContextView, keepRecentTokens: number, model?: Model<Api>): number | undefined {
	const { contributions } = view;
	const start = view.head === undefined ? 0 : 1;
	// The provider has not yet seen media in the open turn. Keep the whole turn,
	// including text submitted before the first attachment.
	let pending = contributions.length;
	let media = false;
	for (let index = contributions.length - 1; index >= start; index--) {
		const messages = contributions[index]!;
		if (messages.some((message) => message.role === "assistant")) break;
		if (messages.some((message) => message.role === "user" || message.role === "toolResult")) pending = index;
		if (
			messages.some(
				(message) =>
					(message.role === "user" || message.role === "toolResult") &&
					typeof message.content !== "string" &&
					message.content.some((block) => block.type !== "text"),
			)
		)
			media = true;
	}
	const candidates: number[] = [];
	for (let index = start; index < contributions.length; index++) {
		if (media && index > pending) break;
		if (isCandidate(contributions, index)) candidates.push(index);
	}
	let kept = 0;
	let signatures = 0;
	let cut: number | undefined;
	for (let index = contributions.length - 1; index >= start; index--) {
		for (const stored of contributions[index]!) {
			const message = forEstimate(stored);
			kept += estimateContentTokens(message, model);
			signatures += replayTokens(message, model, model?.underlyingProvider ?? model?.provider);
		}
		if (signatures && kept + signatures * REPLAY_MULTIPLIER > keepRecentTokens) {
			cut = candidates.find((candidate) => candidate > index);
			break;
		}
		if (kept < keepRecentTokens) continue;
		// If a trailing result alone filled the budget, walk through its call
		// before accepting the group: the signature may still exceed the ceiling.
		cut = candidates.find((candidate) => candidate >= index);
		if (cut === undefined) continue;
		break;
	}
	if (cut === undefined) return undefined;
	for (let index = start; index < cut; index++) if (contributions[index]!.length > 0) return cut;
	return undefined;
}

function isCandidate(contributions: ContextView["contributions"], index: number): boolean {
	const first = contributions[index]![0];
	if (first?.role === "assistant") return true;
	if (first?.role !== "user") return false;
	// A result of the preceding assistant's calls that follows this entry, before the next assistant, belongs before it.
	let calls: ReadonlySet<string> = new Set();
	for (let before = index - 1; before >= 0; before--) {
		const assistant = contributions[before]!.findLast((message) => message.role === "assistant");
		if (assistant === undefined) continue;
		calls = new Set(assistant.content.flatMap((content) => (content.type === "toolCall" ? [content.id] : [])));
		break;
	}
	if (calls.size === 0) return true;
	for (let after = index; after < contributions.length; after++) {
		for (const [position, message] of contributions[after]!.entries()) {
			if (message.role === "assistant" && (after > index || position > 0)) return true;
			if (message.role === "toolResult" && calls.has(message.toolCallId)) return false;
		}
	}
	return true;
}

/** Model messages of the entries before `cut`: the head marker first, ordered like model context (spec §2.1). */
export function summarizedMessages(view: ContextView, cut: number): PersistedMessage[] {
	return leadWithSystem(orderToolResults(view.contributions.slice(0, cut).flat()), view.messages[0]);
}

function nativeScope(
	model: Model<Api>,
	reason: CompactionReason,
	view: ContextView,
	cut: number,
	prefix: readonly PersistedMessage[],
	allowNative: boolean,
) {
	if (reason === "overflow" && !allowNative) return undefined;
	const mode = getProviderSummaryScope(model);
	const source = mode === "window" ? view.messages : prefix;
	if (source[0]?.role !== "system" || source.every((message) => message.role === "system")) return undefined;
	if (mode === "prefix") {
		const first = view.contributions[cut]?.[0];
		if (first?.role !== "assistant" || first.stopReason === "pending") return undefined;
	}
	return mode;
}

/**
 * Size of a request over `view` followed by `extra` (spec §8.3): the usage of the newest assistant appended after the
 * head marker, whose request included the marker, plus estimates of the messages after it; without one, estimates of
 * every message.
 */
export function estimateContext(view: ContextView, extra: readonly PersistedMessage[], model?: Model<Api>): number {
	let measured: AssistantMessage | undefined;
	const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
	for (let index = view.entries.length - 1; index >= 0 && measured === undefined; index--) {
		if (view.entries[index]!.id <= after) continue;
		measured = view.contributions[index]!.findLast(
			(message): message is AssistantMessage =>
				message.role === "assistant" &&
				usageTokens(message.usage) > 0 &&
				(!model ||
					(message.provider === (model.underlyingProvider ?? model.provider) &&
						message.api === model.api &&
						message.model === model.id)),
		);
	}
	const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
	const options = model ? { model } : undefined;
	const tokens = measured
		? usageTokens(measured.usage) +
			replayTokens(measured, model, model?.underlyingProvider ?? model?.provider) * REPLAY_MULTIPLIER
		: 0;
	return (
		tokens +
		calculateContextTokens(view.messages.slice(from).map(forEstimate), options) +
		calculateContextTokens(extra.map(forEstimate), options)
	);
}

// Estimation reads metadata, never payloads. Keep the same estimates before and after externalization.
function forEstimate(message: PersistedMessage): Message {
	if (message.role === "assistant" || message.role === "system") return message;
	if (typeof message.content === "string") return { ...message, role: "user", content: message.content };
	const content = message.content.map((part) => (isStoredMedia(part) ? { ...part, data: "" } : part));
	return { ...message, content };
}

/** The summary of a clean `stop` with text and no tool call; anything else is not a summary. */
function summaryText(message: AssistantMessage): string | undefined {
	if (message.stopReason !== "stop" || message.content.some((content) => content.type === "toolCall"))
		return undefined;
	const text = message.content
		.flatMap((content) => (content.type === "text" ? [content.text] : []))
		.join("\n")
		.trim();
	return text.length === 0 ? undefined : text;
}

function summaryFailure(message: AssistantMessage): string {
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		return `Summarization failed: ${message.errorMessage ?? message.stopReason}`;
	}
	if (message.stopReason === "length") return "Summarization hit the token limit; the summary is incomplete";
	if (message.content.some((content) => content.type === "toolCall")) return "Summarization attempted to call a tool";
	return "Summarization produced no text";
}

/** The summarizer's user message: the serialized conversation, the prompt, and any instructions. */
function summaryPrompt(messages: readonly PersistedMessage[], instructions: string | undefined): string {
	const focus = instructions === undefined ? "" : `\n\nAdditional focus: ${instructions}`;
	return `<conversation>\n${serializeConversation(messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}${focus}`;
}

/**
 * Messages as plain text, so the summarizer reads a transcript instead of continuing it. System messages are omitted.
 * Thinking is omitted too: providers return summaries of the real reasoning, and replayed thinking is often not part of
 * the live context (a block that does not match its request is dropped), so including it can make the request larger
 * than the context it summarizes. Visible text, tool calls, and tool results record what happened.
 */
export function serializeConversation(messages: readonly PersistedMessage[]): string {
	const parts: string[] = [];
	const lead = messages[0];
	const prior = lead?.role === "system" && getProviderSummaryStandIn([lead]);
	if (prior) parts.push(`[User]: ${contentText(prior.content)}`);
	for (const message of messages) {
		if (message.role === "user") {
			const text = contentText(message.content);
			if (text.length > 0) parts.push(`[User]: ${text}`);
		} else if (message.role === "assistant") {
			const text = message.content.flatMap((content) => (content.type === "text" ? [content.text] : []));
			const calls = message.content.flatMap((content) =>
				content.type === "toolCall"
					? [
							`${content.name}(${Object.entries(content.arguments)
								.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
								.join(", ")})`,
						]
					: [],
			);
			if (text.length > 0) parts.push(`[Assistant]: ${text.join("\n")}`);
			if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
		} else if (message.role === "toolResult") {
			const text = contentText(message.content);
			if (text.length > 0) parts.push(`[Tool result]: ${truncate(text, TOOL_RESULT_MAX_CHARS)}`);
		}
	}
	return parts.join("\n\n");
}

function contentText(content: string | readonly { readonly type: string; readonly text?: string }[]): string {
	if (typeof content === "string") return content;
	return content
		.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
		.join("\n");
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

function summaryBlock(
	summary: ProviderSummary,
	request: ProviderSummaryRequest,
	model: Model<Api>,
	prefix: readonly PersistedMessage[],
	boundaryEntry: EntryId,
	timestamp: number,
	outputTokens: number,
): ProviderSummaryBlock | undefined {
	const { block } = summary;
	if (
		summary.api !== model.api ||
		summary.model !== model.id ||
		summary.provider !== (model.underlyingProvider ?? model.provider) ||
		!validSummaryPayload(block, request.mode)
	)
		return undefined;
	const leadingDeclarations = [];
	for (const message of prefix) {
		if (message.role !== "system" || message.providerSummaryBoundary) break;
		const { providerSummary: _old, ...declaration } = message;
		if (!equal(leadingDeclarations.at(-1), declaration)) leadingDeclarations.push(declaration);
	}
	return copyJson(
		{
			type: "providerSummary",
			...request,
			boundaryEntry,
			payload: { ...summary, scope: request.mode, timestamp, outputTokens: summary.outputTokens ?? outputTokens },
			leadingDeclarations,
		},
		{ omitUndefinedProperties: true },
	) as ProviderSummaryBlock;
}

/** Place a summary supplied by a hook in its own commit. */
async function place(
	runtime: Runtime,
	firstKept: EntryId,
	summary: string,
	prune: boolean,
	context: Context,
): Promise<void> {
	await runtime.commit(
		async (tx, current) =>
			placeSummary(tx, runtime, current, await tx.doc(LiveDoc, runtime.conversationId), firstKept, summary, prune),
		context,
	);
}

/**
 * Place the summary entry and complete (spec §8.7). A blocking compaction, owned by its generation, appends it: the
 * generation holds the run and waits. A conversation-owned one admits it as a write submission, placed at once when
 * idle, otherwise at the next boundary, or settled `stale`.
 * REMINDER: nothing else may append to a busy conversation, so every non-blocking summary goes through admission.
 */
async function placeSummary(
	tx: Tx,
	runtime: Runtime,
	current: RunningTask<CompactionInput, CompactionCheckpoint, CompactionResult>,
	live: Draft<LiveState>,
	firstKept: EntryId,
	summary: string | ProviderSummaryBlock,
	prune: boolean,
): Promise<Next> {
	removeCompactionStatus(live, runtime.taskId);
	delete live.compactionFailure;
	const text = typeof summary === "string" ? `${SUMMARY_PREFIX}${summary}${SUMMARY_SUFFIX}` : undefined;
	const entry = {
		kind: CompactionEntry.kind,
		head: firstKept,
		...(text === undefined
			? {}
			: { model: [{ role: "user", content: [{ type: "text", text }], timestamp: runtime.now() }] }),
		data: {
			reason: current.input.reason,
			...(typeof summary === "string" ? {} : { providerSummary: [summary] }),
			...(prune && (await tx.doc(AgentDoc, runtime.conversationId)).searchTools?.length
				? { pruneSearchTools: true }
				: {}),
		},
	} satisfies EntryDraft;
	if (current.owner !== undefined) {
		const appended = await tx.appendEntry(runtime.conversationId, entry);
		await placedHead(tx, runtime.conversationId, appended);
		return { status: "terminal", outcome: { status: "completed", result: { entryId: appended.id } } };
	}
	const result: CompactionResult = {
		submissionId: (
			await admitSubmission(
				tx,
				runtime.conversationId,
				{ type: "write", requestId: `compaction:${runtime.taskId}`, entry },
				runtime.now(),
				runtime.settings,
				undefined,
				false,
			)
		).id,
	};
	return { status: "terminal", outcome: { status: "completed", result } };
}

/** Remove the status and complete without a summary. */
async function complete(runtime: Runtime, context: Context): Promise<void> {
	await runtime.commit(async (tx) => {
		removeCompactionStatus(await tx.doc(LiveDoc, runtime.conversationId), runtime.taskId);
		return { status: "terminal", outcome: { status: "completed", result: {} } };
	}, context);
}

/** Fail a compaction cut off `settings.restartLimit` times in a row (spec §5.4) instead of running it again. */
async function failCutOff(runtime: Runtime, task: { readonly restarts?: number }, context: Context): Promise<void> {
	const message = `Compaction was interrupted ${cutOffCount(task)}`;
	await runtime.commit(async (tx) => {
		failCompactionStatus(await tx.doc(LiveDoc, runtime.conversationId), runtime.taskId, message);
		return {
			status: "terminal",
			outcome: { status: "failed", error: { message, detail: { reason: "restart_limit" } } },
		};
	}, context);
}

async function failNoModel(runtime: Runtime, ref: ModelRef | undefined, context: Context): Promise<void> {
	const message =
		ref === undefined ? "No model is configured" : `Model ${ref.provider}/${ref.modelId} is not available`;
	await runtime.commit(async (tx) => {
		failCompactionStatus(await tx.doc(LiveDoc, runtime.conversationId), runtime.taskId, message);
		return { status: "terminal", outcome: { status: "failed", error: { message, detail: { reason: "no_model" } } } };
	}, context);
}
