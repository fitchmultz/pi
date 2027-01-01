import {
	type Api,
	type ClientIdentity,
	createInitialSystemMessage,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type MediaContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	supportsPersistentMode,
	type ThinkingBudgets,
	type Transport,
	toToolDeclaration,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { runAgentLoop, runAgentLoopContinue, type SelectedInput } from "./agent-loop.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentState,
	AgentTool,
	BeforeToolCallContext,
	BeforeToolCallResult,
	FinishTurn,
	PendingRequestInput,
	PrepareNextTurnContext,
	PrepareRequest,
	QueueMode,
	StreamFn,
} from "./types.ts";

export type { QueueMode } from "./types.ts";

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	);
}

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} satisfies Model<any>;

type MutableAgentState = Omit<AgentState, "isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage"> & {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
};

/** Initial state for {@link Agent}. `systemPrompt` and `tools` become the leading system message unless `messages` already starts with one. */
export type AgentInitialState = Partial<
	Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage">
>;

function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
	let tools = initialState?.tools?.slice() ?? [];
	let messages = initialState?.messages?.slice() ?? [];
	const initialMessage = createInitialSystemMessage(initialState?.systemPrompt, tools.map(toToolDeclaration));
	if (messages[0]?.role !== "system" && initialMessage) messages.unshift(initialMessage);

	return {
		get systemPrompt() {
			return getCurrentSystemPrompt(messages);
		},
		model: initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: initialState?.thinkingLevel ?? "off",
		persistent: initialState?.persistent ?? false,
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
}

/** Options for constructing an {@link Agent}. */
export interface AgentOptions {
	initialState?: AgentInitialState;
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: AgentLoopConfig["transformContext"];
	streamFn: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	resolveNativeTool?: AgentLoopConfig["resolveNativeTool"];
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	missingToolError?: AgentLoopConfig["missingToolError"];
	finishTurn?: FinishTurn;
	prepareRequest?: PrepareRequest;
	prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport?: Transport;
	maxRetryDelayMs?: number;
	toolExecution?: AgentLoopConfig["toolExecution"];
	/**
	 * How requests identify the app to providers, merged field by field over `DEFAULT_AGENT_IDENTITY`
	 * (`{ attribution: PI_ATTRIBUTION, client: "pi-agent-core" }`). Pass `{ attribution: null }` to send no attribution
	 * headers.
	 */
	identity?: ClientIdentity;
}

class PendingMessageQueue {
	private messages: AgentMessage[] = [];
	private readonly selections = new Set<{ messages: AgentMessage[]; committed: number }>();
	public mode: QueueMode;

	constructor(mode: QueueMode) {
		this.mode = mode;
	}

	enqueue(message: AgentMessage): void {
		this.messages.push(message);
	}

	remove(message: AgentMessage): boolean {
		const index = this.messages.indexOf(message);
		if (index < 0) return false;
		this.messages.splice(index, 1);
		return true;
	}

	hasItems(): boolean {
		return this.messages.length > 0;
	}

	peek(): AgentMessage[] {
		if (this.mode === "all") return this.messages.slice();
		const first = this.messages[0];
		return first ? [first] : [];
	}

	take(): SelectedInput | undefined {
		const messages = this.peek();
		if (messages.length === 0) return undefined;
		this.messages = this.messages.slice(messages.length);
		const selection = { messages, committed: 0 };
		this.selections.add(selection);
		return {
			messages,
			commit: () => {
				selection.committed++;
				if (selection.committed === messages.length) this.selections.delete(selection);
			},
			restore: () => {
				if (!this.selections.delete(selection)) return;
				this.prepend(messages.slice(selection.committed));
				this.onRestore?.();
			},
		};
	}

	selectedUserMessages(): UserMessage[] {
		const selected: UserMessage[] = [];
		for (const { messages, committed } of this.selections) {
			for (let i = committed; i < messages.length; i++) {
				const message = messages[i];
				if (message.role === "user") selected.push(message);
			}
		}
		return selected;
	}

	onRestore?: () => void;

	/** Async preparation may have outlived a withdrawal or a normal queue poll. */
	submit(batch: UserMessage[], send: () => boolean): boolean {
		if (!batch.every((message, i) => this.messages[i] === message) || !send()) return false;
		this.messages.splice(0, batch.length);
		return true;
	}

	prepend(batch: AgentMessage[]): void {
		this.messages = [...batch, ...this.messages];
	}

	clear(): void {
		this.messages = [];
	}

	clearUserMessages(matches: (message: UserMessage) => boolean): void {
		this.messages = this.messages.filter((message) => message.role !== "user" || !matches(message));
	}

	snapshot(): AgentMessage[] {
		return this.messages.slice();
	}

	restore(messages: AgentMessage[]): void {
		this.messages = messages.slice();
	}
}

type ActiveRun = {
	hasPendingPersistentRequest: boolean;
	acceptedMessages: AgentMessage[];
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
};

/**
 * Stateful wrapper around the low-level agent loop.
 *
 * `Agent` owns the current transcript, emits lifecycle events, executes tools,
 * and exposes queueing APIs for steering and follow-up messages.
 */
export class Agent {
	/** Native hosts can reserve the awaited completed-turn boundary. */
	onTurnBoundary?: () => Promise<void>;
	onIdle?: () => void;
	beforeMutation?: () => void;
	private _state: MutableAgentState;
	private readonly listeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();
	private readonly steeringQueue: PendingMessageQueue;
	private readonly followUpQueue: PendingMessageQueue;
	private pendingRequestInput?: PendingRequestInput;
	private steeringWakeup?: AbortController;
	private steeringRevision = 0;
	private readonly submissions = new Map<
		UserMessage[],
		{ queued: UserMessage[]; prepared: UserMessage[]; committed: number }
	>();

	/** Whether the current hooks allow new input to inherit this request's context and payload unchanged. */
	canSteer?: () => boolean;
	/** Normalize a copy for delivery, or leave the original batch queued for the next ordinary turn. */
	prepareSteering?: (
		messages: readonly UserMessage[],
		model: Model<Api>,
		signal?: AbortSignal,
	) => Promise<UserMessage[] | undefined>;
	/** Original queue identities as a live submission leaves or returns to the editable queue. */
	onSteeringChange?: (event: { kind: "sent" | "restored"; messages: UserMessage[] }) => void;
	public convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	public transformContext?: AgentLoopConfig["transformContext"];
	public streamFunction: StreamFn;
	public getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	public onPayload?: SimpleStreamOptions["onPayload"];
	public onResponse?: SimpleStreamOptions["onResponse"];
	public onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	public resolveNativeTool?: AgentLoopConfig["resolveNativeTool"];
	public beforeToolCall?: (
		context: BeforeToolCallContext,
		signal?: AbortSignal,
	) => Promise<BeforeToolCallResult | undefined>;
	public afterToolCall?: (
		context: AfterToolCallContext,
		signal?: AbortSignal,
	) => Promise<AfterToolCallResult | undefined>;
	/** The error text of a call naming a tool the agent does not have (`AgentLoopConfig.missingToolError`). */
	public missingToolError?: AgentLoopConfig["missingToolError"];
	public finishTurn?: FinishTurn;
	public prepareRequest?: PrepareRequest;
	public preparePersistentRequest?: AgentLoopConfig["getPersistentOptions"];
	public prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	public prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	private activeRun?: ActiveRun;
	/** Session identifier forwarded to providers for cache-aware backends. */
	public sessionId?: string;
	/** Optional per-level thinking token budgets forwarded to the stream function. */
	public thinkingBudgets?: ThinkingBudgets;
	/** Preferred transport forwarded to the stream function. */
	public transport: Transport;
	/** Optional cap for provider-requested retry delays. */
	public maxRetryDelayMs?: number;
	/** Tool execution strategy for assistant messages that contain multiple tool calls. */
	public toolExecution: NonNullable<AgentLoopConfig["toolExecution"]>;
	/** Request identity forwarded to the stream function, over `DEFAULT_AGENT_IDENTITY`. */
	public identity?: ClientIdentity;

	constructor(options: AgentOptions) {
		// Older compiled consumers may omit options or streamFn even though the current API requires them.
		const runtimeOptions: Partial<AgentOptions> = options ?? {};
		this._state = createMutableAgentState(runtimeOptions.initialState);
		this.convertToLlm = runtimeOptions.convertToLlm ?? defaultConvertToLlm;
		this.transformContext = runtimeOptions.transformContext;
		this.streamFunction = runtimeOptions.streamFn ?? getDefaultStreamFn();
		this.getApiKey = runtimeOptions.getApiKey;
		this.onPayload = runtimeOptions.onPayload;
		this.onResponse = runtimeOptions.onResponse;
		this.onProviderStreamEvent = runtimeOptions.onProviderStreamEvent;
		this.resolveNativeTool = runtimeOptions.resolveNativeTool;
		this.beforeToolCall = runtimeOptions.beforeToolCall;
		this.afterToolCall = runtimeOptions.afterToolCall;
		this.missingToolError = runtimeOptions.missingToolError;
		this.finishTurn = runtimeOptions.finishTurn;
		this.prepareRequest = runtimeOptions.prepareRequest;
		this.prepareNextTurn = runtimeOptions.prepareNextTurn;
		this.prepareNextTurnWithContext = runtimeOptions.prepareNextTurnWithContext;
		this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "all");
		this.steeringQueue.onRestore = () => this.wakeSteering();
		this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time");
		this.sessionId = runtimeOptions.sessionId;
		this.thinkingBudgets = runtimeOptions.thinkingBudgets;
		this.transport = runtimeOptions.transport ?? "auto";
		this.maxRetryDelayMs = runtimeOptions.maxRetryDelayMs;
		this.toolExecution = runtimeOptions.toolExecution ?? "parallel";
		this.identity = runtimeOptions.identity;
	}

	/**
	 * Subscribe to agent lifecycle events.
	 *
	 * Listener promises are awaited in subscription order and are included in
	 * the current run's settlement. Listeners also receive the active abort
	 * signal for the current run.
	 *
	 * `agent_end` is the final emitted event for a run, but the agent does not
	 * become idle until all awaited listeners for that event have settled.
	 */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Current agent state.
	 *
	 * Assigning `state.tools` or `state.messages` copies the provided top-level array.
	 */
	get state(): AgentState {
		return this._state;
	}

	/** True from persistent request dispatch until the assistant reply enters the transcript. */
	get hasPendingPersistentRequest(): boolean {
		return this.activeRun?.hasPendingPersistentRequest ?? false;
	}

	private renewPersistentDeadline = false;

	setPersistent(enabled: boolean): void {
		this.beforeMutation?.();
		this._state.persistent = enabled;
		if (!enabled) this.renewPersistentDeadline = false;
	}

	queuePersistentDeadlineRenewal(): void {
		this.beforeMutation?.();
		if (!this._state.persistent) throw new Error("Persistent mode is off");
		this.renewPersistentDeadline = true;
	}

	/** Controls how queued steering messages are drained. */
	set steeringMode(mode: QueueMode) {
		this.beforeMutation?.();
		this.steeringQueue.mode = mode;
	}

	get steeringMode(): QueueMode {
		return this.steeringQueue.mode;
	}

	/** Controls how queued follow-up messages are drained. */
	set followUpMode(mode: QueueMode) {
		this.beforeMutation?.();
		this.followUpQueue.mode = mode;
	}

	get followUpMode(): QueueMode {
		return this.followUpQueue.mode;
	}

	/** Only steering is delivered between tool turns. Follow-ups wait for the run to finish. */
	get steeringSignal(): AbortSignal {
		return this.steeringQueue.hasItems() ? AbortSignal.abort() : this.nextSteeringChange;
	}

	private get nextSteeringChange(): AbortSignal {
		this.steeringWakeup ??= new AbortController();
		return this.steeringWakeup.signal;
	}

	/** Sent but not yet committed steering is no longer editable. */
	get submittedSteering(): readonly UserMessage[] {
		return [...this.submissions.values()].flatMap(({ queued, committed }) => queued.slice(committed));
	}

	/** @internal Exact user prompts held for the next request but neither started nor sent to a provider. */
	getSelectedUserMessages(): { steering: UserMessage[]; followUp: UserMessage[] } {
		return {
			steering: this.steeringQueue.selectedUserMessages(),
			followUp: this.followUpQueue.selectedUserMessages(),
		};
	}

	/** Queue a correction for the active response if supported, otherwise for the next turn. */
	steer(message: AgentMessage): void {
		this.beforeMutation?.();
		this.steeringQueue.enqueue(message);
		this.wakeSteering();
	}

	private wakeSteering(): void {
		this.steeringRevision++;
		const wakeup = this.steeringWakeup;
		this.steeringWakeup = undefined;
		wakeup?.abort();
	}

	/** Queue a message to run only after the agent would otherwise stop. */
	followUp(message: AgentMessage): void {
		this.beforeMutation?.();
		this.followUpQueue.enqueue(message);
	}

	/** Withdraw one queued steer by identity without touching later input. */
	removeSteering(message: AgentMessage): boolean {
		this.beforeMutation?.();
		const removed = this.steeringQueue.remove(message);
		if (removed && this.steeringQueue.hasItems()) this.wakeSteering();
		return removed;
	}

	/** Withdraw one still-queued follow-up by identity, preserving the order of its siblings. */
	removeFollowUp(message: AgentMessage): boolean {
		this.beforeMutation?.();
		return this.followUpQueue.remove(message);
	}

	/** Remove all queued steering messages. */
	clearSteeringQueue(): void {
		this.beforeMutation?.();
		this.steeringQueue.clear();
	}

	/** Remove all queued follow-up messages. */
	clearFollowUpQueue(): void {
		this.beforeMutation?.();
		this.followUpQueue.clear();
	}

	/** Remove all queued steering and follow-up messages. */
	clearAllQueues(): void {
		this.clearSteeringQueue();
		this.clearFollowUpQueue();
	}

	/** Withdraw matching editable user messages without disturbing the rest of either queue. */
	clearQueuedUserMessages(matches: (message: UserMessage) => boolean = () => true): void {
		this.beforeMutation?.();
		this.steeringQueue.clearUserMessages(matches);
		this.followUpQueue.clearUserMessages(matches);
	}

	/** Returns true when either queue still contains pending messages. */
	hasQueuedMessages(): boolean {
		return this.submissions.size > 0 || this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	/** Preview the messages selected for the next turn without consuming them. */
	peekQueuedMessages(): AgentMessage[] {
		const submitted = this.submissions.values().next().value;
		if (submitted) return submitted.queued.slice(submitted.committed);
		const steering = this.steeringQueue.peek();
		return steering.length > 0 ? steering : this.followUpQueue.peek();
	}

	/** Full editable payloads in both queues, independent of delivery modes. */
	getQueuedMessages(): { steering: AgentMessage[]; followUp: AgentMessage[] } {
		return { steering: this.steeringQueue.snapshot(), followUp: this.followUpQueue.snapshot() };
	}

	/** @internal Read the next unjournaled input during an awaited startup or preparation callback. */
	peekPendingRequestInput(): readonly AgentMessage[] | undefined {
		return this.signal?.aborted ? undefined : this.pendingRequestInput?.peek();
	}

	/** @internal Journal one steering batch before preparing the request after a committed cut. */
	async preparePendingRequestSteering(): Promise<readonly AgentMessage[]> {
		const input = this.pendingRequestInput;
		return input?.kind === "preflight" ? await input.take("prepare") : [];
	}

	/** @internal Close request admission and journal any remaining eligible steering. */
	async admitPendingRequestSteering(): Promise<readonly AgentMessage[]> {
		const input = this.pendingRequestInput;
		if (input?.kind !== "preflight" || this.signal?.aborted) return [];
		this.pendingRequestInput = undefined;
		return await input.take("admit");
	}

	restoreQueuedMessages(queues: { steering: AgentMessage[]; followUp: AgentMessage[] }): void {
		this.beforeMutation?.();
		if (this.activeRun) throw new Error("Cannot restore queues during an active run");
		this.steeringQueue.restore(queues.steering);
		this.followUpQueue.restore(queues.followUp);
	}

	/** Active abort signal for the current run, if any. */
	get signal(): AbortSignal | undefined {
		return this.activeRun?.abortController.signal;
	}

	/** Abort the current run, if one is active. */
	abort(): void {
		if (this.activeRun) this.beforeMutation?.();
		this.activeRun?.abortController.abort();
	}

	/**
	 * Resolve when the current run and all awaited event listeners have finished.
	 *
	 * This resolves after `agent_end` listeners settle.
	 */
	waitForIdle(): Promise<void> {
		return this.activeRun?.promise ?? Promise.resolve();
	}

	/** Clear conversation state and queues while retaining the replayed prompt/tool baseline. */
	reset(): void {
		this.beforeMutation?.();
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before resetting.");
		}

		const baseline = getCurrentSystemMessage(this._state.messages);
		this._state.messages = baseline ? [baseline] : [];
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this._state.errorMessage = undefined;
		this.renewPersistentDeadline = false;
		this.clearFollowUpQueue();
		this.clearSteeringQueue();
	}

	/** Start a new prompt from text, a single message, or a batch of messages. */
	async prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
	async prompt(input: string, attachments?: MediaContent[]): Promise<void>;
	async prompt(input: string | AgentMessage | AgentMessage[], attachments?: MediaContent[]): Promise<void> {
		this.beforeMutation?.();
		if (this.activeRun) {
			throw new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		const messages = this.normalizePromptInput(input, attachments);
		await this.runPromptMessages(messages);
	}

	/** Resume the transcript, or start only from pending input without retrying the transcript tail. */
	async continue(mode?: "auto" | "queued"): Promise<void>;
	/** Start from pending input with the system and contextual messages prepared for the new run. */
	async continue(mode: "queued", context: AgentMessage[]): Promise<void>;
	async continue(mode: "auto" | "queued" = "auto", context: AgentMessage[] = []): Promise<void> {
		this.beforeMutation?.();
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		if (mode === "queued" || this._state.messages.at(-1)?.role === "assistant") {
			const queued = this.steeringQueue.take() ?? this.followUpQueue.take();
			if (queued) {
				await this.runPromptMessages(context, queued);
				return;
			}

			if (mode === "queued") return;
			throw new Error("Cannot continue from message role: assistant");
		}

		if (this._state.messages.every((message) => message.role === "system")) {
			throw new Error("No messages to continue from");
		}
		await this.runContinuation();
	}

	private normalizePromptInput(
		input: string | AgentMessage | AgentMessage[],
		attachments: MediaContent[] = [],
	): AgentMessage[] {
		if (Array.isArray(input)) {
			return input;
		}

		if (typeof input !== "string") {
			return [input];
		}

		return [{ role: "user", content: [{ type: "text", text: input }, ...attachments], timestamp: Date.now() }];
	}

	private async runPromptMessages(messages: AgentMessage[], initial?: SelectedInput): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoop(
				messages,
				this.createContextSnapshot(),
				this.createLoopConfig(initial),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	private async runContinuation(): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoopContinue(
				this.createContextSnapshot(),
				this.createLoopConfig(),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	private createContextSnapshot(): AgentContext {
		return {
			messages: this._state.messages.slice(),
			tools: this._state.tools.slice(),
		};
	}

	private createLoopConfig(initial?: SelectedInput): Parameters<typeof runAgentLoop>[2] {
		return {
			model: this._state.model,
			reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
			getSteering: this.createSteering,
			getPersistentOptions: (model, context, transcript) => {
				const prepared = this.preparePersistentRequest?.(model, context, transcript);
				const persistent = (prepared?.persistent ?? this._state.persistent) && supportsPersistentMode(model);
				if (this.activeRun) this.activeRun.hasPendingPersistentRequest = persistent;
				const renewPersistentDeadline = prepared?.renewPersistentDeadline ?? this.renewPersistentDeadline;
				if (persistent) this.renewPersistentDeadline = false;
				return { ...prepared, persistent, renewPersistentDeadline };
			},
			sessionId: this.sessionId,
			onPayload: this.onPayload,
			onResponse: this.onResponse,
			onProviderStreamEvent: this.onProviderStreamEvent,
			transport: this.transport,
			thinkingBudgets: this.thinkingBudgets,
			maxRetryDelayMs: this.maxRetryDelayMs,
			identity: this.identity,
			toolExecution: this.toolExecution,
			resolveNativeTool: this.resolveNativeTool,
			beforeToolCall: this.beforeToolCall,
			afterToolCall: this.afterToolCall,
			missingToolError: this.missingToolError,
			finishTurn: this.finishTurn,
			prepareRequest: this.prepareRequest,
			prepareNextTurn:
				this.prepareNextTurnWithContext || this.prepareNextTurn
					? async (context) => {
							if (this.prepareNextTurnWithContext) {
								return await this.prepareNextTurnWithContext(context, this.signal);
							}
							return await this.prepareNextTurn?.(this.signal);
						}
					: undefined,
			convertToLlm: this.convertToLlm,
			transformContext: this.transformContext,
			getApiKey: this.getApiKey,
			queues: {
				initial,
				steering: (slot) =>
					slot === "first" || this.steeringQueue.mode === "all" ? this.steeringQueue : undefined,
				followUp: this.followUpQueue,
				setPendingInput: (input) => {
					this.pendingRequestInput = input;
				},
			},
		};
	}

	private createSteering: NonNullable<AgentLoopConfig["getSteering"]> = (model, signal) => {
		const agent = this;
		const selection = this.state.model;
		const run = this.activeRun;
		const eligible = () => this.canSteer?.() ?? (!this.transformContext && !this.onPayload);
		let nextChange: AbortSignal | undefined;
		return {
			steering: {
				get signal() {
					return nextChange ?? agent.steeringSignal;
				},
				get revision() {
					return agent.steeringRevision;
				},
				offer: async (send) => {
					// A refused batch remains queued. Only another edit should offer it again.
					const change = this.nextSteeringChange;
					nextChange = change;
					const queued = this.steeringQueue.peek();
					if (!queued.length || !queued.every((m) => m.role === "user") || !eligible()) return;
					let prepared: UserMessage[] | undefined;
					let input: UserMessage[];
					try {
						prepared = this.prepareSteering ? await this.prepareSteering(queued, model, signal) : queued;
						if (prepared?.length !== queued.length) return;
						// Media conversion may edit its input. Never give it the journal or rollback copy.
						const converted = await this.convertToLlm(structuredClone(prepared));
						if (converted.length !== queued.length || !converted.every((m) => m.role === "user")) return;
						input = converted;
					} catch {
						// Preparation is speculative. Ordinary delivery still owns the original inputs.
						return;
					}
					if (this.activeRun !== run || signal.aborted || this.state.model !== selection || !eligible()) return;
					const restore = () => {
						if (this.submissions.delete(input)) {
							nextChange = change;
							this.restoreSteering(queued);
						}
					};
					if (!this.steeringQueue.submit(queued, () => send(input, restore))) return;
					nextChange = undefined;
					this.submissions.set(input, { queued, prepared, committed: 0 });
					this.onSteeringChange?.({ kind: "sent", messages: queued });
				},
			},
			commit: (input) => this.submissions.get(input)!.prepared,
		};
	};

	private restoreSteering(messages: UserMessage[]): void {
		this.steeringQueue.prepend(messages);
		this.onSteeringChange?.({ kind: "restored", messages });
	}

	private async runWithLifecycle(executor: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing.");
		}

		const abortController = new AbortController();
		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});
		this.activeRun = {
			promise,
			resolve: resolvePromise,
			abortController,
			hasPendingPersistentRequest: false,
			acceptedMessages: [],
		};

		this._state.isStreaming = true;
		this._state.streamingMessage = undefined;
		this._state.errorMessage = undefined;

		try {
			await executor(abortController.signal);
		} catch (error) {
			// A listener may have failed before all submitted messages entered history.
			const queued = [...this.submittedSteering];
			this.submissions.clear();
			if (queued.length) this.restoreSteering(queued);
			await this.handleRunFailure(error, abortController.signal.aborted);
		} finally {
			this.finishRun();
		}
	}

	private async handleRunFailure(error: unknown, aborted: boolean): Promise<void> {
		const accepted = this.activeRun ? [...this.activeRun.acceptedMessages] : [];
		const failureMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: this._state.model.api,
			provider: this._state.model.provider,
			model: this._state.model.id,
			usage: EMPTY_USAGE,
			stopReason: aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		} satisfies AgentMessage;
		await this.processEvents({ type: "message_start", message: failureMessage });
		await this.processEvents({ type: "message_end", message: failureMessage });
		await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });
		await this.processEvents({ type: "agent_end", messages: [...accepted, failureMessage] });
	}

	private finishRun(): void {
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this.activeRun?.resolve();
		this.activeRun = undefined;
		this.onIdle?.();
	}

	/**
	 * Reduce internal state for a loop event, then await listeners.
	 *
	 * `agent_end` only means no further loop events will be emitted. The run is
	 * considered idle later, after all awaited listeners for `agent_end` finish
	 * and `finishRun()` clears runtime-owned state.
	 */
	private async processEvents(event: AgentEvent): Promise<void> {
		switch (event.type) {
			case "message_start":
				this._state.streamingMessage = event.message;
				break;

			case "message_update":
				this._state.streamingMessage = event.message;
				break;

			case "message_end":
				this._state.streamingMessage = undefined;
				this._state.messages.push(event.message);
				this.activeRun?.acceptedMessages.push(event.message);
				// Successors can already be streaming. Acknowledge just this correction before listeners run.
				if (event.message.role === "user" && this.submissions.size) {
					const [input, batch] = this.submissions.entries().next().value!;
					if (batch.prepared[batch.committed] === event.message) {
						batch.committed++;
						if (batch.committed === batch.prepared.length) this.submissions.delete(input);
					}
				}
				if (event.message.role === "assistant" && this.activeRun && this.submissions.size === 0)
					this.activeRun.hasPendingPersistentRequest = false;
				break;

			case "tool_execution_start": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.add(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "tool_execution_end": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.delete(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "turn_end":
				if (event.message.role === "assistant" && event.message.errorMessage) {
					this._state.errorMessage = event.message.errorMessage;
				}
				break;

			case "agent_end":
				this._state.streamingMessage = undefined;
				break;
		}

		const signal = this.activeRun?.abortController.signal;
		if (!signal) {
			throw new Error("Agent listener invoked outside active run");
		}
		for (const listener of [...this.listeners]) {
			await listener(event, signal);
		}
		if (event.type === "turn_end") await this.onTurnBoundary?.();
	}
}
