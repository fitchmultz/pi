/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type ClientIdentity,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	isPersistentDeadlineExceeded,
	mergeClientIdentity,
	normalizeContext,
	PI_ATTRIBUTION,
	type SystemMessage,
	supportsPersistentMode,
	type ToolResultMessage,
	type ToolStateChanges,
	type TranscriptContext,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { equal } from "@earendil-works/pi-schema";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Request identity of agent loops: pi-ai's defaults with provider attribution to pi. `AgentLoopConfig.identity`
 * overrides it field by field.
 */
export const DEFAULT_AGENT_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION };

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	return streamAgentRun(config, signal, (emit) => runAgentLoop(prompts, context, config, emit, signal, streamFn));
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	return streamAgentRun(config, signal, (emit) => runAgentLoopContinue(context, config, emit, signal, streamFn));
}

/**
 * Stream the events of one loop run. A run that throws, for example from a hook, still ends the stream: the assistant
 * message `Agent` reports for a thrown run, with stopReason "error" ("aborted" after caller cancellation) and the
 * error's message, then `turn_end` and `agent_end` with the messages accepted before the failure and that message.
 */
function streamAgentRun(
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	run: (emit: AgentEventSink) => Promise<AgentMessage[]>,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
	// A run that throws returns no messages, so keep the ones it has accepted.
	const newMessages: AgentMessage[] = [];
	const emit = (event: AgentEvent): void => {
		if (event.type === "message_end") newMessages.push(event.message);
		stream.push(event);
	};

	void run(emit).then(
		(messages) => {
			stream.end(messages);
		},
		(error: unknown) => {
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "" }],
				api: config.model.api,
				provider: config.model.provider,
				model: config.model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: signal?.aborted ? "aborted" : "error",
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			};
			emit({ type: "message_start", message });
			emit({ type: "message_end", message });
			emit({ type: "turn_end", message, toolResults: [] });
			emit({ type: "agent_end", messages: newMessages });
			stream.end(newMessages);
		},
	);

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const initialMessages = declareToolChanges(context, prompts);
	const newMessages: AgentMessage[] = [...initialMessages];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...initialMessages],
	};

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const message of initialMessages) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let receipts: ResultReceipt[] = [];
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	while (true) {
		let preparedMessages: AgentMessage[] = [];
		if (lastCompletedTurn) {
			const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
			if (nextTurnSnapshot) {
				currentContext = nextTurnSnapshot.context ?? currentContext;
				preparedMessages = nextTurnSnapshot.messages ?? [];
				config = {
					...config,
					model: nextTurnSnapshot.model ?? config.model,
					reasoning:
						nextTurnSnapshot.thinkingLevel === undefined
							? config.reasoning
							: nextTurnSnapshot.thinkingLevel === "off"
								? undefined
								: nextTurnSnapshot.thinkingLevel,
				};
			}
			// Preparation can be long-running (for example, compaction). Pick up steering
			// queued while it ran. Only poll again if the earlier poll returned nothing;
			// otherwise one-at-a-time mode would deliver two messages in this turn.
			if (pendingMessages.length === 0) {
				pendingMessages = (await config.getSteeringMessages?.()) || [];
			}
			await emit({ type: "turn_start" });
		}

		// Process prepared and queued messages before the next assistant response.
		for (const message of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {
			await appendInput(message, currentContext, newMessages, emit);
		}
		pendingMessages = [];

		const requestUpdate = await config.prepareRequest?.(
			{
				context: currentContext,
				model: config.model,
				thinkingLevel: config.reasoning ?? "off",
			},
			signal,
		);
		if (requestUpdate) {
			currentContext = requestUpdate.context ?? currentContext;
			config = {
				...config,
				model: requestUpdate.model ?? config.model,
				reasoning:
					requestUpdate.thinkingLevel === undefined
						? config.reasoning
						: requestUpdate.thinkingLevel === "off"
							? undefined
							: requestUpdate.thinkingLevel,
			};
		}

		// Stream assistant response
		const { message, submittedToolResults } = await streamAssistantResponse(
			currentContext,
			newMessages,
			config,
			signal,
			emit,
			streamFunction,
			receipts,
		);
		if (config.renewPersistentDeadline) config = { ...config, renewPersistentDeadline: false };

		if (message.stopReason === "error" || message.stopReason === "aborted") {
			lastCompletedTurn = {
				message,
				toolResults: [],
				context: currentContext,
				newMessages,
			};
			await config.finishTurn?.(lastCompletedTurn, signal);
			await emit({ type: "turn_end", message, toolResults: [] });
			break;
		}

		// Check for tool calls
		const toolCalls = message.content.filter((c) => c.type === "toolCall");

		const toolResults: ToolResultMessage[] = [];
		let hasMoreToolCalls = false;
		if (toolCalls.length > 0) {
			// A token limit or deadline can interrupt arguments mid-call.
			const executedToolBatch =
				message.stopReason === "length"
					? await failToolCallsFromTruncatedMessage(message, toolCalls, emit)
					: await executeToolCalls(currentContext, message, toolCalls, config, signal, emit);
			toolResults.push(...executedToolBatch.messages);
			hasMoreToolCalls = !executedToolBatch.terminate;

			for (const result of toolResults) {
				currentContext.messages.push(result);
				newMessages.push(result);
			}
		}

		// Boundary handlers can edit the original objects. Retain only the immutable
		// text and identity of this batch, never a copy of the request or tool details.
		receipts = toolResults.flatMap((source) => {
			const { content, toolCallId, toolName } = source;
			return !source.isError && content.length === 1 && content[0].type === "text"
				? [{ source, toolCallId, toolName, text: content[0].text }]
				: [];
		});
		lastCompletedTurn = {
			message,
			submittedToolResults,
			toolResults,
			context: currentContext,
			newMessages,
		};
		const decision = await config.finishTurn?.(lastCompletedTurn, signal);
		await emit({ type: "turn_end", message, toolResults });

		if (decision?.action === "end" || isPersistentDeadlineExceeded(message)) break;
		// Natural work satisfies this turn's continuation; it never adds a later request.
		pendingMessages = (await config.getSteeringMessages?.()) || [];
		if (hasMoreToolCalls || pendingMessages.length > 0) continue;
		// Agent would stop here. Check for follow-up messages.
		pendingMessages = (await config.getFollowUpMessages?.()) || [];
		if (pendingMessages.length > 0) continue;
		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (decision?.action !== "continue") break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

async function appendInput(
	message: AgentMessage,
	context: AgentContext,
	newMessages: AgentMessage[],
	emit: AgentEventSink,
): Promise<void> {
	await emit({ type: "message_start", message });
	await emit({ type: "message_end", message });
	context.messages.push(message);
	newMessages.push(message);
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const changes = getToolStateChanges(getCurrentTools([...context.messages, ...baseline]), context.tools ?? []);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

interface ResultReceipt {
	source: ToolResultMessage;
	toolCallId: string;
	toolName: string;
	text: string;
}

async function projectMessages(
	messages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	copies?: Map<AgentMessage, AgentMessage>,
): Promise<TranscriptContext> {
	if (config.transformContext) messages = await config.transformContext(messages, signal, copies);
	return normalizeContext({ messages: await config.convertToLlm(messages) });
}

/** Stream one request. Automatic steering successors have no client-side turn boundary. */
async function streamAssistantResponse(
	context: AgentContext,
	newMessages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
	receipts: ResultReceipt[],
): Promise<{ message: AssistantMessage; submittedToolResults: ToolResultMessage[] }> {
	const copies = receipts.length
		? new Map<AgentMessage, AgentMessage>(receipts.map(({ source }) => [source, source]))
		: undefined;
	const llmContext = await projectMessages(context.messages, config, signal, copies);

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	const {
		getSteering,
		getPersistentOptions,
		persistent: requested,
		renewPersistentDeadline: renewal,
		resolveNativeTool: _resolveNativeTool,
		...options
	} = config;
	const live = getPersistentOptions?.(config.model, context, llmContext);
	// Both arrays can grow during streaming. Reapply the normal transforms to the request's
	// original inputs, never to an unfinished assistant. A steer cannot edit the prior prefix.
	const sourceLength = context.messages.length;
	const prefixLength = llmContext.messages.length;
	const queue = getSteering?.(config.model, async (batch) => {
		const source = context.messages.slice(0, sourceLength);
		source.push(...batch);
		// Transforms can edit messages in place. Neither the comparison baseline nor the
		// queued originals may change during this speculative projection.
		const { messages } = await projectMessages(structuredClone(source), config, signal);
		if (messages.length !== prefixLength + batch.length) return undefined;
		for (let i = 0; i < prefixLength; i++) {
			if (!equal(messages[i], llmContext.messages[i])) return undefined;
		}
		const input = messages.slice(prefixLength);
		return input.every((message) => message.role === "user") ? input : undefined;
	});
	const persistent = (live?.persistent ?? requested) && supportsPersistentMode(config.model);
	const renewPersistentDeadline = live?.renewPersistentDeadline ?? renewal;
	const prepare = persistent && (live?.preparePersistent ?? options.preparePersistent);
	let requestAbort = prepare ? new AbortController() : undefined;
	const requirePrepared = () => {
		if (!requestAbort) return;
		// Cancel only the producer: aborting the run would mask the contract error as a user abort.
		const error = new Error(
			"Custom Persistent streams must call options.preparePersistent before sending the request.",
		);
		requestAbort.abort(error);
		throw error;
	};
	// The transform can filter, replace, or later mutate its own copy. Record
	// inclusion by identity and value now, before streaming any events.
	const submitted = receipts.flatMap(({ source, toolCallId, toolName, text }) => {
		const copy = copies?.get(source);
		return copy?.role === "toolResult" &&
			!copy.isError &&
			copy.toolCallId === toolCallId &&
			copy.toolName === toolName &&
			copy.content.length === 1 &&
			copy.content[0].type === "text" &&
			copy.content[0].text === text &&
			llmContext.messages.lastIndexOf(copy) >= 0
			? [source]
			: [];
	});
	const response = await streamFunction(config.model, llmContext, {
		...options,
		...(queue ? { steering: queue.steering } : {}),
		...(persistent ? { persistent: true, reasoning: undefined, renewPersistentDeadline } : {}),
		preparePersistent: prepare
			? (signIn, transcript) => {
					const renew = prepare(signIn, transcript);
					requestAbort = undefined;
					return renew;
				}
			: undefined,
		apiKey: resolvedApiKey,
		identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
		signal:
			requestAbort && signal ? AbortSignal.any([signal, requestAbort.signal]) : (requestAbort?.signal ?? signal),
	});
	let started = false;
	const start = async (partial: AssistantMessage) => {
		requirePrepared();
		context.messages.push(partial);
		started = true;
		await emit({ type: "message_start", message: { ...partial } });
	};
	const finish = async (message: AssistantMessage) => {
		if (message.stopReason !== "error" && message.stopReason !== "aborted") requirePrepared();
		Object.assign(message, {
			thinkingLevel: config.reasoning ?? "off",
			...(persistent ? { persistent: true } : {}),
		});
		if (started) {
			context.messages[context.messages.length - 1] = message;
		} else {
			context.messages.push(message);
			await emit({ type: "message_start", message: { ...message } });
		}
		await emit({ type: "message_end", message });
		newMessages.push(message);
	};

	for await (const event of response) {
		if (event.type === "done" || event.type === "error") break;
		switch (event.type) {
			case "start":
				await start(event.partial);
				break;

			case "steered": {
				await finish(event.message);
				for (const message of queue?.commit(event.input) ?? event.input) {
					await appendInput(message, context, newMessages, emit);
				}
				await start(event.partial);
				break;
			}

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (started) {
					context.messages[context.messages.length - 1] = event.partial;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...event.partial },
					});
				}
				break;
		}
	}

	const message = await response.result();
	// A message_end replacement cannot turn a provider failure into proof of receipt.
	const submittedToolResults = message.stopReason === "stop" || message.stopReason === "toolUse" ? submitted : [];
	await finish(message);
	return { message, submittedToolResults };
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit or deadline. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	message: AssistantMessage,
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				isPersistentDeadlineExceeded(message)
					? `Tool call "${toolCall.name}" was not executed: the persistent deadline expired. Renew before retrying.`
					: `Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

type ResolvedToolCall = {
	toolCall: AgentToolCall;
	tool: AgentTool | undefined;
};

/** Resolve each call once so scheduling and execution use the same tool. */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const calls = toolCalls.map((toolCall) => ({
		toolCall,
		tool:
			config.resolveNativeTool?.(toolCall, currentContext) ??
			currentContext.tools?.find((tool) => tool.name === toolCall.name),
	}));
	if (config.toolExecution === "sequential" || calls.some(({ tool }) => tool?.executionMode === "sequential")) {
		return executeToolCallsSequential(currentContext, assistantMessage, calls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, calls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: ResolvedToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const call of toolCalls) {
		const { toolCall } = call;
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, call, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: ResolvedToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const call of toolCalls) {
		const { toolCall } = call;
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, call, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			continue;
		}

		finalizedCalls.push(async () => {
			if (signal?.aborted) {
				const finalized = {
					toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				} satisfies FinalizedToolCallOutcome;
				await emitToolExecutionEnd(finalized, emit);
				return finalized;
			}
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
			await emitToolExecutionEnd(finalized, emit);
			return finalized;
		});
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
};

type FinalizedToolCallOutcome = AgentToolCallOutcome;

/** The tool call hooks of {@link AgentLoopConfig}. */
export type ToolCallHooks = Pick<AgentLoopConfig, "formatMissingToolError" | "beforeToolCall" | "afterToolCall">;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	{ toolCall, tool }: ResolvedToolCall,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	// Once aborted, skip preparation and the hooks; callers still record this result, so no call
	// is left without one (#9986).
	if (signal?.aborted) {
		return {
			kind: "immediate",
			result: createErrorToolResult("Operation aborted"),
			isError: true,
		};
	}
	if (!tool) {
		let message: string | undefined;
		try {
			message = config.formatMissingToolError?.(toolCall.name);
		} catch {
			// A formatter failure must not interrupt the rest of the batch.
		}
		return {
			kind: "immediate",
			result: createErrorToolResult(message || `Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					result,
					isError: true,
				};
			}
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

function emitToolExecutionUpdate(toolCall: AgentToolCall, emit: AgentEventSink): ToolUpdateSink {
	return (partialResult) =>
		emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
}

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Tools the call resolves against. */
	tools: readonly AgentTool<any>[];
	/** Passed to the hooks as the message that issued the call. */
	assistantMessage: AssistantMessage;
	/** Passed to the hooks as the current agent context. */
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
}

/**
 * Run one tool call through the same steps as a model-issued call: argument preparation, schema
 * validation, `beforeToolCall`, execution, and `afterToolCall`. Emits no events and adds no
 * messages. Tools that call other tools use this so the hooks (for example permission checks)
 * apply to those calls too.
 *
 * Never rejects for tool failures: an aborted `signal`, unknown tools, validation errors, blocked
 * calls, and thrown errors come back as `isError: true`. An aborted `signal` is checked first,
 * before the hooks run.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const tool = options.tools.find((t) => t.name === toolCall.name);
	const preparation = await prepareToolCall(context, assistantMessage, { toolCall, tool }, options, signal);
	if (preparation.kind === "immediate") {
		return { toolCall, result: preparation.result, isError: preparation.isError };
	}
	const executed = await executePreparedToolCall(preparation, signal, options.onUpdate ?? (() => {}));
	return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal);
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);

	try {
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(Promise.resolve(onUpdate(partialResult)));
			},
		);
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result, isError: result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				// Structured content not replaced along with the content may no longer match it.
				const structuredContent =
					afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (structuredContent === undefined) delete result.structuredContent;
				else result.structuredContent = structuredContent;
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		durationMs: executed.durationMs,
	};
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(finalized: FinalizedToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
