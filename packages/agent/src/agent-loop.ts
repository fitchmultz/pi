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
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentRequestUpdate,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	PendingRequestInput,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/** @internal A noneditable queue selection, with the unjournaled suffix still owned by its source queue. */
export interface SelectedInput {
	messages: AgentMessage[];
	commit(): void;
	restore(): void;
}

interface QueueSource {
	peek(): AgentMessage[];
	take(): SelectedInput | undefined;
}

interface AgentRunConfig extends AgentLoopConfig {
	queues?: {
		initial?: SelectedInput;
		steering: (slot: "first" | "additional") => QueueSource | undefined;
		followUp: QueueSource;
		setPendingInput: (input: PendingRequestInput | undefined) => void;
	};
}

interface RequestState {
	model: AgentLoopConfig["model"];
	reasoning: AgentLoopConfig["reasoning"];
	renewPersistentDeadline: AgentLoopConfig["renewPersistentDeadline"];
}

async function withPendingRequestInput<T>(
	setInput: NonNullable<AgentRunConfig["queues"]>["setPendingInput"] | undefined,
	input: PendingRequestInput,
	run: () => T | Promise<T>,
	signal?: AbortSignal,
): Promise<T | undefined> {
	setInput?.(input);
	try {
		return await run();
	} catch (error) {
		if (!signal?.aborted || error !== signal.reason) throw error;
	} finally {
		setInput?.(undefined);
	}
}

/**
 * Request identity of agent loops: pi-ai's defaults with `client: "pi-agent-core"` and provider attribution to pi.
 * `AgentLoopConfig.identity` overrides it field by field.
 */
export const DEFAULT_AGENT_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION, client: "pi-agent-core" };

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
			const message = runFailureMessage(config.model, error, signal?.aborted ? "aborted" : "error");
			emit({ type: "message_start", message });
			emit({ type: "message_end", message });
			emit({ type: "turn_end", message, toolResults: [] });
			emit({ type: "agent_end", messages: newMessages });
			stream.end(newMessages);
		},
	);

	return stream;
}

function runFailureMessage(
	model: AgentLoopConfig["model"],
	error: unknown,
	stopReason: "aborted" | "error",
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentRunConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const queues = config.queues;
	const selected = queues?.initial;
	const initialMessages = selected ? prompts : declareToolChanges(context, prompts);
	const newMessages: AgentMessage[] = [...initialMessages];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...initialMessages],
	};

	try {
		await withPendingRequestInput(
			queues?.setPendingInput,
			{
				kind: "preview",
				peek: () => [
					...initialMessages,
					...(selected?.messages ?? []),
					...(queues?.steering(selected ? "additional" : "first")?.peek() ?? []),
				],
			},
			() => emit({ type: "agent_start" }),
		);
		if (selected && signal?.aborted) {
			selected.restore();
			await emit({ type: "agent_end", messages: newMessages });
			return newMessages;
		}
		await emit({ type: "turn_start" });
		// The caller's authentic prompt is already accepted, even when Stop was pressed on startup.
		for (const message of initialMessages) {
			await emit({ type: "message_start", message });
			await emit({ type: "message_end", message });
		}

		await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
		return newMessages;
	} finally {
		selected?.restore();
	}
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentRunConfig,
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

	await withPendingRequestInput(
		config.queues?.setPendingInput,
		{ kind: "preview", peek: () => config.queues?.steering("first")?.peek() ?? [] },
		() => emit({ type: "agent_start" }),
	);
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
	config: AgentRunConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	const { queues } = config;
	// Keep the caller's config as the receiver for hooks; only request state changes during a run.
	const request: RequestState = {
		model: config.model,
		reasoning: config.reasoning,
		renewPersistentDeadline: config.renewPersistentDeadline,
	};
	const applyRequestUpdate = ({ context, model, thinkingLevel }: AgentRequestUpdate) => {
		currentContext = context ?? currentContext;
		request.model = model ?? request.model;
		if (thinkingLevel !== undefined) request.reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
	};
	const finishAbortedTurn = async () => {
		const message = runFailureMessage(request.model, signal?.reason, "aborted");
		await appendInput(message, currentContext, newMessages, emit);
		await config.finishTurn?.({ message, toolResults: [], context: currentContext, newMessages }, signal);
		await emit({ type: "turn_end", message, toolResults: [] });
	};
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let receipts: ResultReceipt[] = [];
	// Low-level callers retain their async polls. Agent's queues instead hand out restorable selections.
	let pendingMessages = queues || signal?.aborted ? [] : ((await config.getSteeringMessages?.()) ?? []);
	let selected = queues?.initial;

	while (true) {
		let preparedMessages: AgentMessage[] = [];
		let additional: SelectedInput | undefined;
		try {
			if (lastCompletedTurn) {
				if (signal?.aborted) break;
				const turn = lastCompletedTurn;
				const nextTurnSnapshot = await withPendingRequestInput(
					queues?.setPendingInput,
					{
						kind: "preview",
						peek: () => [
							...(selected?.messages ?? []),
							...(queues?.steering(selected ? "additional" : "first")?.peek() ?? []),
						],
					},
					() => config.prepareNextTurn?.(turn),
					signal,
				);
				if (signal?.aborted) break;
				if (nextTurnSnapshot) {
					applyRequestUpdate(nextTurnSnapshot);
					preparedMessages = nextTurnSnapshot.messages ?? [];
				}
				if (!queues && pendingMessages.length === 0) {
					pendingMessages = (await config.getSteeringMessages?.()) || [];
				}
				if (signal?.aborted) break;
				await emit({ type: "turn_start" });
			}
			if (!signal?.aborted) {
				// After awaited turn_start handlers, take native steering once. Keep
				// selected input first and respect any occupied one-at-a-time slot.
				additional = queues?.steering(selected ? "additional" : "first")?.take();
				const messages = declareToolChanges(currentContext, [
					...preparedMessages,
					...pendingMessages,
					...(selected?.messages ?? []),
					...(additional?.messages ?? []),
				]);
				await appendSelectedInput(currentContext, newMessages, emit, signal, messages, selected, additional);
			}
		} finally {
			additional?.restore();
			selected?.restore();
		}

		let slot: "first" | "additional" = selected || additional ? "additional" : "first";
		selected = undefined;
		pendingMessages = [];

		if (!signal?.aborted) {
			let admission: "prepare" | "admit" | "closed" = "prepare";
			const requestUpdate = await withPendingRequestInput(
				queues?.setPendingInput,
				{
					kind: "preflight",
					peek: () => queues?.steering(slot)?.peek() ?? [],
					take: async (boundary) => {
						if (
							signal?.aborted ||
							admission === "closed" ||
							(boundary === "prepare" && admission !== "prepare")
						) {
							return [];
						}
						admission = "closed";
						const steering = queues?.steering(slot)?.take();
						try {
							if (!steering) return [];
							slot = "additional";
							await appendSelectedInput(currentContext, newMessages, emit, signal, steering.messages, steering);
							signal?.throwIfAborted();
							return steering.messages;
						} finally {
							steering?.restore();
							if (boundary === "prepare") admission = "admit";
						}
					},
				},
				() =>
					config.prepareRequest?.(
						{
							context: currentContext,
							model: request.model,
							thinkingLevel: request.reasoning ?? "off",
						},
						signal,
					),
				signal,
			);
			if (!signal?.aborted && requestUpdate) applyRequestUpdate(requestUpdate);
		}
		const response = !signal?.aborted
			? await streamAssistantResponse(
					currentContext,
					newMessages,
					config,
					request,
					signal,
					emit,
					streamFunction,
					receipts,
				)
			: undefined;
		if (!response) {
			await finishAbortedTurn();
			break;
		}
		const { message, submittedToolResults } = response;
		if (request.renewPersistentDeadline) request.renewPersistentDeadline = false;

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

		// Only cancellation of the tool batch itself requires a terminal reply.
		// Stop during a later boundary handler just prevents the next turn.
		const interruptedToolBatch = hasMoreToolCalls && signal?.aborted;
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
		if (signal?.aborted) {
			if (interruptedToolBatch) {
				await emit({ type: "turn_start" });
				await finishAbortedTurn();
			}
			break;
		}
		// Natural work satisfies this turn's continuation; it never adds a later request.
		if (queues) selected = queues.steering("first")?.take();
		else pendingMessages = (await config.getSteeringMessages?.()) ?? [];
		if (hasMoreToolCalls || selected || pendingMessages.length > 0) continue;
		if (signal?.aborted) break;
		// Agent would stop here. Check for follow-up messages.
		if (queues) selected = queues.followUp.take();
		else pendingMessages = (await config.getFollowUpMessages?.()) ?? [];
		if (selected || pendingMessages.length > 0) continue;
		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (decision?.action !== "continue") break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

async function appendSelectedInput(
	context: AgentContext,
	newMessages: AgentMessage[],
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	messages: AgentMessage[],
	selected: SelectedInput | undefined,
	additional?: SelectedInput,
): Promise<void> {
	// Both batches are at the tail, after any prepared messages or an inserted tool declaration.
	const additionalStart = messages.length - (additional?.messages.length ?? 0);
	const selectedStart = additionalStart - (selected?.messages.length ?? 0);
	for (const [index, message] of messages.entries()) {
		if (signal?.aborted) return;
		// message_start transfers ownership to the consumer (e.g. queue labels and image normalization).
		if (index >= additionalStart) additional?.commit();
		else if (index >= selectedStart) selected?.commit();
		await appendInput(message, context, newMessages, emit);
	}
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
	// Admission events and steering can mutate schemas in place before the first request.
	// Recheck live definitions, but only earlier pending system messages can change the baseline.
	const previous = getCurrentTools(
		systemIndex > 0 ? [...context.messages, ...pendingMessages.slice(0, systemIndex)] : context.messages,
	);
	const changes = getToolStateChanges(previous, context.tools ?? []);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return pendingMessages.with(systemIndex, withToolChanges(pending, changes));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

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

/** Stream one request. Automatic steering successors have no client-side turn boundary. */
async function streamAssistantResponse(
	context: AgentContext,
	newMessages: AgentMessage[],
	config: AgentRunConfig,
	{ model, reasoning, renewPersistentDeadline: renewal }: RequestState,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
	receipts: ResultReceipt[],
): Promise<{ message: AssistantMessage; submittedToolResults: ToolResultMessage[] } | undefined> {
	const copies = receipts.length
		? new Map<AgentMessage, AgentMessage>(receipts.map(({ source }) => [source, source]))
		: undefined;
	let messages = context.messages;
	if (config.transformContext) messages = await config.transformContext(messages, signal, copies);
	const llmContext = normalizeContext({ messages: await config.convertToLlm(messages) });

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey = (config.getApiKey ? await config.getApiKey(model.provider) : undefined) || config.apiKey;
	if (signal?.aborted) return undefined;

	const {
		getSteering,
		getPersistentOptions,
		persistent: requested,
		renewPersistentDeadline: _renewPersistentDeadline,
		resolveNativeTool: _resolveNativeTool,
		queues: _queues,
		...options
	} = config;
	options.model = model;
	const live = getPersistentOptions?.(model, context, llmContext);
	const persistent = (live?.persistent ?? requested) && supportsPersistentMode(model);
	const renewPersistentDeadline = live?.renewPersistentDeadline ?? renewal;
	const prepare = persistent && (live?.preparePersistent ?? options.preparePersistent);
	const requestAbort = prepare || getSteering || options.steering ? new AbortController() : undefined;
	const requestSignal =
		requestAbort && signal ? AbortSignal.any([signal, requestAbort.signal]) : (requestAbort?.signal ?? signal);
	const queue = getSteering?.(model, requestSignal!);
	let prepared = !prepare;
	const requirePrepared = () => {
		if (!prepared)
			throw new Error("Custom Persistent streams must call options.preparePersistent before sending the request.");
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
			thinkingLevel: reasoning ?? "off",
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

	try {
		if (signal?.aborted) return undefined;
		const response = await streamFunction(model, llmContext, {
			...options,
			reasoning,
			...(queue ? { steering: queue.steering } : {}),
			...(persistent ? { persistent: true, reasoning: undefined, renewPersistentDeadline } : {}),
			preparePersistent: prepare
				? (signIn, transcript) => {
						const renew = prepare(signIn, transcript);
						prepared = true;
						return renew;
					}
				: undefined,
			apiKey: resolvedApiKey,
			identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
			signal: requestSignal,
		});
		for await (const event of response) {
			if (event.type === "done" || event.type === "error") break;
			switch (event.type) {
				case "start":
					await start(event.partial);
					break;

				case "steered": {
					await finish(event.message);
					// The provider accepted the batch, but the Agent journals each message separately.
					const corrections = queue?.commit(event.input) ?? event.input;
					for (const message of corrections) {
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
	} catch (error) {
		// A rejected listener stops the consumer, not the producer or a pending steering offer.
		// Cancel this request only: the run still reports the failure to its listeners.
		requestAbort?.abort(error);
		throw error;
	}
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
	const regular: (ResolvedToolCall & { index: number })[] = [];
	const afterBatch: typeof regular = [];
	for (const [index, toolCall] of toolCalls.entries()) {
		const tool =
			config.resolveNativeTool?.(toolCall, currentContext) ??
			currentContext.tools?.find((tool) => tool.name === toolCall.name);
		const phase = tool?.executionMode === "after-batch" ? afterBatch : regular;
		phase.push({ toolCall, tool, index });
	}

	const sequential =
		config.toolExecution === "sequential" || regular.some(({ tool }) => tool?.executionMode === "sequential");
	const finalizedCalls = new Array<FinalizedToolCallOutcome | undefined>(toolCalls.length);
	const messages: ToolResultMessage[] = [];
	const flushedOutcomes: FinalizedToolCallOutcome[] = [];
	let nextResultIndex = 0;
	const flushReadyResults = async (): Promise<void> => {
		while (nextResultIndex < finalizedCalls.length) {
			const finalized = finalizedCalls[nextResultIndex];
			if (finalized === undefined) break;
			const toolResultMessage = createToolResultMessage(finalized);
			await emitToolResultMessage(toolResultMessage, emit);
			messages.push(toolResultMessage);
			flushedOutcomes.push(finalized);
			nextResultIndex++;
		}
	};
	const preflight = async (call: (typeof regular)[number]): Promise<(() => Promise<void>) | undefined> => {
		const { toolCall } = call;
		const finish = async (finalized: FinalizedToolCallOutcome) => {
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls[call.index] = finalized;
			if (sequential) await flushReadyResults();
		};
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, call, config, signal);
		if (preparation.kind === "immediate") {
			await finish({
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			});
			return undefined;
		}

		return async () => {
			if (signal?.aborted) {
				await finish({
					toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				});
				return;
			}
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			await finish(
				await finalizeExecutedToolCall(currentContext, assistantMessage, preparation, executed, config, signal),
			);
		};
	};

	if (sequential) {
		for (const call of regular) await (await preflight(call))?.();
	} else {
		const pending: (() => Promise<void>)[] = [];
		// Keep preflight in source order, then fan out all approved executions at once.
		for (const call of regular) {
			const execute = await preflight(call);
			if (execute) pending.push(execute);
		}
		await Promise.all(pending.map((execute) => execute()));
	}
	for (const call of afterBatch) await (await preflight(call))?.();
	await flushReadyResults();

	return {
		messages,
		terminate: shouldTerminateToolBatch(flushedOutcomes),
	};
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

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
export type ToolCallHooks = Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall" | "missingToolError">;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	if (finalizedCalls.length === 0) return false;
	if (finalizedCalls.every((call) => call.result.terminate === true)) return true;
	return (
		finalizedCalls.some((call) => call.result.silent === true && !call.isError) &&
		finalizedCalls.every((call) => !call.isError)
	);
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
			message = config.missingToolError?.(toolCall);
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
	const updateEvents = new Set<Promise<void>>();
	let updateFailure: { error: unknown } | undefined;
	const recordUpdateFailure = (error: unknown) => {
		updateFailure ??= { error };
	};
	let acceptingUpdates = true;
	const startedAt = performance.now();
	let result: AgentToolResult<unknown>;
	let isError: boolean;

	try {
		result = await prepared.tool.execute(prepared.toolCall.id, prepared.args as never, signal, (partialResult) => {
			if (!acceptingUpdates) return;
			try {
				const pending = onUpdate(partialResult);
				if (!pending) return;
				const update = Promise.resolve(pending)
					.catch(recordUpdateFailure)
					.finally(() => {
						updateEvents.delete(update);
					});
				updateEvents.add(update);
			} catch (error) {
				recordUpdateFailure(error);
			}
		});
		isError = result.isError === true;
	} catch (error) {
		result = createErrorToolResult(error instanceof Error ? error.message : String(error));
		isError = true;
	} finally {
		acceptingUpdates = false;
	}
	const durationMs = Math.round(performance.now() - startedAt);
	await Promise.all(updateEvents);
	// Preserve the tool's error over a failure to deliver a progress update.
	if (!isError && updateFailure) throw updateFailure.error;
	return { result, isError, durationMs };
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
					silent: afterResult.silent ?? result.silent,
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
