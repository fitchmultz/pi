import { type ClientIdentity, PI_ATTRIBUTION } from "@earendil-works/pi-ai";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getModel,
	type Tool,
	toToolDeclaration,
	type UserMessage,
} from "@earendil-works/pi-ai/compat";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import {
	Agent,
	type AgentEvent,
	type AgentTool,
	type AgentToolUpdateCallback,
	type StreamFn,
	setDefaultStreamFn,
} from "../src/index.ts";
import {
	createDoneStream,
	createErrorStream,
	createAssistantMessage as createLoopAssistantMessage,
	createTextAssistantMessage,
	createUserMessage,
	emptySchema,
	extractUserTexts,
} from "./utils/loop-fixtures.ts";

type ToolCallContent = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

function createTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: emptySchema,
		execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
	};
}

function createAssistantToolUseMessage(content: ToolCallContent[]): AssistantMessage {
	return createLoopAssistantMessage(content, "toolUse");
}

const unusedStreamFunction: StreamFn = () => {
	throw new Error("Unexpected stream call");
};

function createDoneStreamFn(text = "ok"): StreamFn {
	return () => createDoneStream(createTextAssistantMessage(text));
}

function createRecordingStreamFn(requests: string[][], text = "done"): StreamFn {
	return (_model, context) => {
		requests.push(extractUserTexts(context.messages));
		return createDoneStream(createTextAssistantMessage(text));
	};
}

function createAbortableStream(): { started: Promise<void>; streamFn: StreamFn } {
	const started = Promise.withResolvers<void>();
	const streamFn: StreamFn = (_model, _context, options) => {
		const stream = createAssistantMessageEventStream();
		const pushAborted = () => {
			stream.push({ type: "error", reason: "aborted", error: createTextAssistantMessage("Aborted") });
		};
		queueMicrotask(() => {
			stream.push({ type: "start", partial: createTextAssistantMessage("") });
			started.resolve();
			if (options?.signal?.aborted) {
				pushAborted();
			} else {
				options?.signal?.addEventListener("abort", pushAborted, { once: true });
			}
		});
		return stream;
	};
	return { started: started.promise, streamFn };
}

describe("Agent", () => {
	it("uses the configured default when a legacy caller omits streamFn", async () => {
		let calls = 0;
		setDefaultStreamFn(() => {
			calls += 1;
			return createDoneStream(createTextAssistantMessage("fallback"));
		});

		try {
			const agent = Reflect.construct(Agent, [{}]) as Agent;
			await agent.prompt("Hello");
			expect(calls).toBe(1);
		} finally {
			setDefaultStreamFn(undefined);
		}
	});

	it("should create an agent instance with default state", () => {
		const agent = new Agent({ streamFn: unusedStreamFunction });

		expect(agent.state).toBeDefined();
		expect(agent.state.model).toBeDefined();
		expect(agent.state.thinkingLevel).toBe("off");
		expect(agent.state.tools).toEqual([]);
		expect(agent.state.messages).toEqual([]);
		expect(agent.state.isStreaming).toBe(false);
		expect(agent.state.streamingMessage).toBe(undefined);
		expect(agent.state.pendingToolCalls).toEqual(new Set());
		expect(agent.state.errorMessage).toBeUndefined();
	});

	it("should create an agent instance with custom initial state", () => {
		const customModel = getModel("openai", "gpt-4o-mini");
		const agent = new Agent({
			streamFn: unusedStreamFunction,
			initialState: {
				systemPrompt: "You are a helpful assistant.",
				model: customModel,
				thinkingLevel: "low",
			},
		});

		expect(agent.state.messages).toEqual([{ role: "system", content: "You are a helpful assistant.", timestamp: 0 }]);
		expect(agent.state.model).toBe(customModel);
		expect(agent.state.thinkingLevel).toBe("low");
	});

	it("converts initial prompt and tools into transcript state", () => {
		const agent = new Agent({
			initialState: { systemPrompt: "You are helpful.", tools: [createTool("echo")] },
			streamFn: unusedStreamFunction,
		});

		const initial = agent.state.messages[0];
		expect(initial?.role).toBe("system");
		if (initial?.role !== "system") throw new Error("expected initial system message");
		expect(initial.content).toBe("You are helpful.");
		expect(initial.toolsAdded?.map((value) => value.name)).toEqual(["echo"]);
	});

	it("declares tool loadout changes to the model before the next request", async () => {
		const first = createTool("first");
		const second = createTool("second");
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: { systemPrompt: "You are helpful.", tools: [first] },
			streamFn: (_model, context) => {
				requests.push(
					context.messages.flatMap((message) =>
						message.role === "system"
							? [
									`+${(message.toolsAdded ?? []).map((tool) => tool.name).join(",")}`,
									`-${(message.toolsRemoved ?? []).map((tool) => tool.name).join(",")}`,
								]
							: [],
					),
				);
				return createDoneStream(createTextAssistantMessage("done"));
			},
		});

		await agent.prompt("one");
		agent.state.tools = [second];
		await agent.prompt("two");
		await agent.prompt("three");

		expect(requests).toEqual([
			["+first", "-"],
			["+first", "-", "+second", "-first"],
			["+first", "-", "+second", "-first"],
		]);
		const update = agent.state.messages.find((message) => message.role === "system" && message.toolsRemoved);
		expect(update).toEqual({
			role: "system",
			content: "",
			toolsAdded: [{ name: "second", description: "second tool", parameters: emptySchema }],
			toolsRemoved: [{ name: "first" }],
			timestamp: expect.any(Number),
		});
		const initial = agent.state.messages[0];
		if (initial?.role !== "system") throw new Error("expected initial system message");
		expect(initial.toolsAdded?.[0]).not.toHaveProperty("execute");
	});

	it("observes nested in-place schema changes without mutating earlier transcript declarations", async () => {
		const path = { type: "string", description: "original" };
		const parameters = obj({ options: obj({ path }) });
		const tool = { ...createTool("mutable"), parameters };
		const requests: Tool[][] = [];
		const agent = new Agent({
			initialState: { tools: [tool] },
			streamFn: (_model, context) => {
				requests.push(getCurrentSystemMessage(context.messages)?.toolsAdded ?? []);
				return createDoneStream(createTextAssistantMessage("done"));
			},
		});

		await agent.prompt("one");
		path.description = "changed";
		await agent.prompt("two");
		path.description = "latest";
		await agent.prompt("three");
		await agent.prompt("four");
		agent.subscribe((event) => {
			if (event.type === "turn_start") path.description = "during admission";
		});
		await agent.prompt("five");

		expect(requests).toHaveLength(5);
		for (const [index, description] of ["original", "changed", "latest", "latest", "during admission"].entries()) {
			expect(requests[index][0].parameters).toHaveProperty(
				"properties.options.properties.path.description",
				description,
			);
		}
		const updates = agent.state.messages.filter((message) => message.role === "system");
		expect(updates.map((message) => message.toolsRemoved)).toEqual([undefined, undefined, undefined, undefined]);
	});

	it("merges tool changes into a pending system message", async () => {
		const tool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo input",
			parameters: emptySchema,
			execute: async () => ({ content: [{ type: "text", text: "echo" }], details: {} }),
		};
		const agent = new Agent({
			initialState: { systemPrompt: "You are helpful." },
			streamFn: (_model, context) => {
				expect(context.messages.filter((message) => message.role === "system")).toHaveLength(2);
				return createDoneStream(createTextAssistantMessage("done"));
			},
		});

		agent.state.tools = [tool];
		await agent.prompt([
			{ role: "system", content: "", sections: { skills: "<skills>x</skills>" }, timestamp: 1 },
			{ role: "user", content: "hi", timestamp: 2 },
		]);

		expect(agent.state.messages[1]).toEqual({
			role: "system",
			content: "",
			sections: { skills: "<skills>x</skills>" },
			toolsAdded: [{ name: "echo", description: "Echo input", parameters: emptySchema }],
			timestamp: 1,
		});
	});

	it("rewrites pending tool declarations to match the executable set", async () => {
		const agent = new Agent({
			initialState: { systemPrompt: "You are helpful.", tools: [createTool("first")] },
			streamFn: createDoneStreamFn("done"),
		});

		// The pending message claims to add `second` and remove `first`, but the executable
		// set still has `first` and lacks `second`: the executable set wins.
		await agent.prompt([
			{
				role: "system",
				content: "",
				sections: { note: "<note>x</note>" },
				toolsAdded: [toToolDeclaration(createTool("second"))],
				toolsRemoved: [{ name: "first" }],
				timestamp: 1,
			},
			{ role: "user", content: "hi", timestamp: 2 },
		]);

		expect(agent.state.messages[1]).toEqual({
			role: "system",
			content: "",
			sections: { note: "<note>x</note>" },
			timestamp: 1,
		});
		expect(getCurrentSystemMessage(agent.state.messages)?.toolsAdded?.map((tool) => tool.name)).toEqual(["first"]);
	});

	it("restores the transcript baseline when reset", () => {
		const agent = new Agent({
			initialState: {
				systemPrompt: "You are helpful.",
				tools: [createTool("echo")],
				messages: [{ role: "user", content: "old", timestamp: 1 }],
			},
			streamFn: unusedStreamFunction,
		});

		agent.reset();

		expect(agent.state.messages).toHaveLength(1);
		const initial = agent.state.messages[0];
		expect(initial?.role).toBe("system");
		if (initial?.role !== "system") throw new Error("expected initial system message");
		expect(initial.content).toBe("You are helpful.");
		expect(initial.toolsAdded?.map((value) => value.name)).toEqual(["echo"]);
	});

	it("should subscribe to events", () => {
		const agent = new Agent({ streamFn: unusedStreamFunction });

		let eventCount = 0;
		const unsubscribe = agent.subscribe(() => {
			eventCount += 1;
		});

		// No initial event on subscribe
		expect(eventCount).toBe(0);

		// State mutators don't emit events
		agent.state.thinkingLevel = "low";
		expect(eventCount).toBe(0);
		expect(agent.state.thinkingLevel).toBe("low");

		unsubscribe();
		agent.state.thinkingLevel = "high";
		expect(eventCount).toBe(0);
	});

	it("emits full lifecycle events for thrown run failures", async () => {
		const agent = new Agent({
			streamFn: () => {
				throw new Error("provider exploded");
			},
		});
		const events: string[] = [];
		agent.subscribe((event) => {
			events.push(event.type);
		});

		await agent.prompt("hello");

		expect(events).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
		const lastMessage = agent.state.messages.at(-1);
		expect(lastMessage?.role).toBe("assistant");
		if (lastMessage?.role !== "assistant") throw new Error("Expected assistant message");
		expect(lastMessage.stopReason).toBe("error");
		expect(lastMessage.errorMessage).toBe("provider exploded");
		expect(agent.state.errorMessage).toBe("provider exploded");
	});

	it("should await async subscribers before prompt resolves", async () => {
		const barrier = Promise.withResolvers<void>();
		const agent = new Agent({ streamFn: createDoneStreamFn() });

		let listenerFinished = false;
		agent.subscribe(async (event) => {
			if (event.type === "agent_end") {
				await barrier.promise;
				listenerFinished = true;
			}
		});

		let promptResolved = false;
		const promptPromise = agent.prompt("hello").then(() => {
			promptResolved = true;
		});

		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(promptResolved).toBe(false);
		expect(listenerFinished).toBe(false);
		expect(agent.state.isStreaming).toBe(true);

		barrier.resolve();
		await promptPromise;

		expect(listenerFinished).toBe(true);
		expect(promptResolved).toBe(true);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("waitForIdle should wait for async subscribers", async () => {
		const barrier = Promise.withResolvers<void>();
		const agent = new Agent({ streamFn: createDoneStreamFn() });

		agent.subscribe(async (event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				await barrier.promise;
			}
		});

		const promptPromise = agent.prompt("hello");
		let idleResolved = false;
		const idlePromise = agent.waitForIdle().then(() => {
			idleResolved = true;
		});

		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(idleResolved).toBe(false);
		expect(agent.state.isStreaming).toBe(true);

		barrier.resolve();
		await Promise.all([promptPromise, idlePromise]);

		expect(idleResolved).toBe(true);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("should pass the active abort signal to subscribers", async () => {
		let receivedSignal: AbortSignal | undefined;
		const { started, streamFn } = createAbortableStream();
		const agent = new Agent({ streamFn });

		agent.subscribe((event, signal) => {
			if (event.type === "agent_start") {
				receivedSignal = signal;
			}
		});

		const promptPromise = agent.prompt("hello");
		await started;

		expect(receivedSignal).toBeDefined();
		expect(receivedSignal?.aborted).toBe(false);

		agent.abort();
		await promptPromise;

		expect(receivedSignal?.aborted).toBe(true);
	});

	it("should ignore tool updates after the tool execution settles", async () => {
		let delayedUpdate: AgentToolUpdateCallback<{ status: string }> | undefined;
		const events: AgentEvent[] = [];
		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (error: unknown) => {
			unhandledRejections.push(error);
		};
		const tool: AgentTool<typeof emptySchema, { status: string }> = {
			name: "delayed_tool",
			label: "Delayed Tool",
			description: "Captures progress callbacks",
			parameters: emptySchema,
			async execute(_toolCallId, _params, _signal, onUpdate) {
				delayedUpdate = onUpdate;
				onUpdate?.({
					content: [{ type: "text", text: "running" }],
					details: { status: "running" },
				});
				return {
					content: [{ type: "text", text: "ok" }],
					details: { status: "done" },
					terminate: true,
				};
			},
		};
		const agent = new Agent({
			initialState: { tools: [tool] },
			streamFn: () =>
				createDoneStream(
					createAssistantToolUseMessage([{ type: "toolCall", id: "call-1", name: "delayed_tool", arguments: {} }]),
					"toolUse",
				),
		});
		agent.subscribe((event) => {
			events.push(event);
		});

		process.on("unhandledRejection", onUnhandledRejection);
		try {
			await agent.prompt("run tool");
			const eventCountAfterPrompt = events.length;

			delayedUpdate?.({
				content: [{ type: "text", text: "late" }],
				details: { status: "late" },
			});
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(events.filter((event) => event.type === "tool_execution_update")).toHaveLength(1);
			expect(events).toHaveLength(eventCountAfterPrompt);
			expect(unhandledRejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
		}
	});

	it("should ignore a settled parallel tool update while another tool is still running", async () => {
		const slowStarted = Promise.withResolvers<void>();
		const settledToolEnded = Promise.withResolvers<void>();
		const releaseSlow = Promise.withResolvers<void>();
		let settledToolUpdate: AgentToolUpdateCallback<{ status: string }> | undefined;
		const events: AgentEvent[] = [];
		const settledTool: AgentTool<typeof emptySchema, { status: string }> = {
			name: "settled_tool",
			label: "Settled Tool",
			description: "Captures progress callbacks",
			parameters: emptySchema,
			async execute(_toolCallId, _params, _signal, onUpdate) {
				settledToolUpdate = onUpdate;
				return {
					content: [{ type: "text", text: "done" }],
					details: { status: "done" },
					terminate: true,
				};
			},
		};
		const slowTool: AgentTool<typeof emptySchema, { status: string }> = {
			name: "slow_tool",
			label: "Slow Tool",
			description: "Keeps the agent run active",
			parameters: emptySchema,
			async execute() {
				slowStarted.resolve();
				await releaseSlow.promise;
				return {
					content: [{ type: "text", text: "done" }],
					details: { status: "done" },
					terminate: true,
				};
			},
		};
		const agent = new Agent({
			initialState: { tools: [settledTool, slowTool] },
			streamFn: () =>
				createDoneStream(
					createAssistantToolUseMessage([
						{ type: "toolCall", id: "call-1", name: "settled_tool", arguments: {} },
						{ type: "toolCall", id: "call-2", name: "slow_tool", arguments: {} },
					]),
					"toolUse",
				),
		});
		agent.subscribe((event) => {
			events.push(event);
			if (event.type === "tool_execution_end" && event.toolCallId === "call-1") {
				settledToolEnded.resolve();
			}
		});

		const promptPromise = agent.prompt("run tools");
		await Promise.all([slowStarted.promise, settledToolEnded.promise]);
		const eventCountBeforeLateUpdate = events.length;

		settledToolUpdate?.({
			content: [{ type: "text", text: "late" }],
			details: { status: "late" },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(events).toHaveLength(eventCountBeforeLateUpdate);

		releaseSlow.resolve();
		await promptPromise;
		expect(events.filter((event) => event.type === "tool_execution_update")).toHaveLength(0);
	});

	it("should update state with mutators", () => {
		const agent = new Agent({ streamFn: unusedStreamFunction });

		const newModel = getModel("google", "gemini-2.5-flash");
		agent.state.model = newModel;
		expect(agent.state.model).toBe(newModel);

		agent.state.thinkingLevel = "high";
		expect(agent.state.thinkingLevel).toBe("high");

		const tools = [createTool("test")];
		agent.state.tools = tools;
		expect(agent.state.tools).toEqual(tools);
		expect(agent.state.tools).not.toBe(tools);

		const messages = [createUserMessage("Hello")];
		agent.state.messages = messages;
		expect(agent.state.messages).toEqual(messages);
		expect(agent.state.messages).not.toBe(messages);

		const newMessage = createTextAssistantMessage("Hi");
		agent.state.messages.push(newMessage);
		expect(agent.state.messages).toHaveLength(2);
		expect(agent.state.messages[1]).toBe(newMessage);

		agent.state.messages = [];
		expect(agent.state.messages).toEqual([]);
	});

	it.each(["steer", "followUp"] as const)("queues %s messages without mutating state.messages", (method) => {
		const agent = new Agent({ streamFn: unusedStreamFunction });
		const message = createUserMessage(`${method} message`);
		agent[method](message);
		expect(agent.state.messages).not.toContainEqual(message);
	});

	it("should handle abort controller when idle", () => {
		const agent = new Agent({ streamFn: unusedStreamFunction });
		expect(() => agent.abort()).not.toThrow();
	});

	it("should reject reset while processing without corrupting the transcript", async () => {
		const streamStarted = Promise.withResolvers<void>();
		const releaseResponse = Promise.withResolvers<void>();
		const agent = new Agent({
			streamFn: () => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(async () => {
					stream.push({ type: "start", partial: createTextAssistantMessage("") });
					streamStarted.resolve();
					await releaseResponse.promise;
					stream.push({ type: "done", reason: "stop", message: createTextAssistantMessage("Done") });
				});
				return stream;
			},
		});

		const promptPromise = agent.prompt("Hello");
		await streamStarted.promise;

		try {
			expect(agent.state.isStreaming).toBe(true);
			expect(agent.state.messages.map((message) => message.role)).toEqual(["user"]);
			expect(() => agent.reset()).toThrow("Agent is already processing. Wait for completion before resetting.");
			expect(agent.state.isStreaming).toBe(true);
			expect(agent.state.messages.map((message) => message.role)).toEqual(["user"]);
		} finally {
			releaseResponse.resolve();
			await promptPromise;
		}

		expect(agent.state.isStreaming).toBe(false);
		expect(agent.state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
	});

	it.each([
		{
			call: "prompt()",
			invoke: (agent: Agent) => agent.prompt("Second message"),
			expectedError:
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
		},
		{
			call: "continue()",
			invoke: (agent: Agent) => agent.continue(),
			expectedError: "Agent is already processing. Wait for completion before continuing.",
		},
	])("rejects $call while streaming", async ({ invoke, expectedError }) => {
		const { started, streamFn } = createAbortableStream();
		const agent = new Agent({ streamFn });

		const firstPrompt = agent.prompt("First message");
		await started;
		expect(agent.state.isStreaming).toBe(true);

		try {
			await expect(invoke(agent)).rejects.toThrow(expectedError);
		} finally {
			agent.abort();
			await firstPrompt.catch(() => {});
		}
	});

	it("continue() should process queued follow-up messages after an assistant turn", async () => {
		const agent = new Agent({ streamFn: createDoneStreamFn("Processed") });

		agent.state.messages = [
			{
				role: "user",
				content: [{ type: "text", text: "Initial" }],
				timestamp: Date.now() - 10,
			},
			createTextAssistantMessage("Initial response"),
		];

		agent.followUp({
			role: "user",
			content: [{ type: "text", text: "Queued follow-up" }],
			timestamp: Date.now(),
		});

		await expect(agent.continue()).resolves.toBeUndefined();

		const hasQueuedFollowUp = agent.state.messages.some((message) => {
			if (message.role !== "user") return false;
			if (typeof message.content === "string") return message.content === "Queued follow-up";
			return message.content.some((part) => part.type === "text" && part.text === "Queued follow-up");
		});

		expect(hasQueuedFollowUp).toBe(true);
		expect(agent.state.messages.at(-1)?.role).toBe("assistant");
	});

	it.each([
		{ mode: "one-at-a-time" as const, expectedRequests: 2 },
		{ mode: "all" as const, expectedRequests: 1 },
	])("continue() keeps $mode steering semantics for assistant-tail fallback", async ({ mode, expectedRequests }) => {
		const requests: string[][] = [];
		const agent = new Agent({
			steeringMode: mode,
			streamFn: createRecordingStreamFn(requests, "Processed"),
		});
		agent.state.messages = [createUserMessage("Initial"), createTextAssistantMessage("Initial response")];
		agent.steer(createUserMessage("Steering 1"));
		agent.steer(createUserMessage("Steering 2"));

		await expect(agent.continue()).resolves.toBeUndefined();

		expect(requests).toHaveLength(expectedRequests);
		expect(requests[0]).toContain("Steering 1");
		if (mode === "one-at-a-time") {
			expect(requests[0]).not.toContain("Steering 2");
			expect(requests[1]).toContain("Steering 2");
		} else {
			expect(requests[0]).toContain("Steering 2");
		}
	});

	it("keeps legacy prepareNextTurn signal callback behavior", async () => {
		let requestCount = 0;
		let sawAbortSignal = false;
		const agent = new Agent({
			initialState: { tools: [createTool("noop")] },
			prepareNextTurn: async (signal) => {
				sawAbortSignal = signal instanceof AbortSignal;
				return undefined;
			},
			streamFn: () => {
				requestCount += 1;
				return requestCount === 1
					? createDoneStream(
							createAssistantToolUseMessage([{ type: "toolCall", id: "tool-1", name: "noop", arguments: {} }]),
							"toolUse",
						)
					: createDoneStream(createTextAssistantMessage("done"));
			},
		});

		await agent.prompt("start");

		expect(requestCount).toBe(2);
		expect(sawAbortSignal).toBe(true);
	});

	it("keeps steering queued when stopping during next-turn preparation", async () => {
		const late = createUserMessage("queued during compaction");
		const agent = new Agent({
			initialState: { tools: [createTool("noop")] },
			steeringMode: "all",
			prepareNextTurn: () => {
				agent.steer(late);
				agent.abort();
			},
			streamFn: (_model, _context, options) =>
				options?.signal?.aborted
					? createErrorStream({ ...createTextAssistantMessage("aborted"), stopReason: "aborted" }, "aborted")
					: createDoneStream(
							createAssistantToolUseMessage([{ type: "toolCall", id: "tool-1", name: "noop", arguments: {} }]),
							"toolUse",
						),
		});

		await agent.prompt("start");

		expect(agent.getQueuedMessages().steering).toEqual([late]);
		expect(agent.state.messages).not.toContain(late);
	});

	it("keeps newly queued steering available when stopping during startup", async () => {
		const late = createUserMessage("queued during startup");
		const agent = new Agent({
			streamFn: (_model, _context, options) =>
				options?.signal?.aborted
					? createErrorStream({ ...createTextAssistantMessage("aborted"), stopReason: "aborted" }, "aborted")
					: createDoneStream(createTextAssistantMessage("done")),
		});
		const unsubscribe = agent.subscribe((event) => {
			if (event.type !== "agent_start") return;
			agent.steer(late);
			agent.abort();
		});

		await agent.prompt("start");
		unsubscribe();
		expect(agent.getQueuedMessages().steering).toEqual([late]);
		expect(agent.state.messages).not.toContain(late);
		expect(agent.state.messages).toContainEqual(
			expect.objectContaining({ role: "user", content: [{ type: "text", text: "start" }] }),
		);

		await agent.continue("queued");
		expect(agent.getQueuedMessages().steering).toEqual([]);
		expect(agent.state.messages).toContain(late);
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it.each(["all", "one-at-a-time"] as const)(
		"keeps a selected follow-up first with %s steering",
		async (steeringMode) => {
			const requests: string[][] = [];
			const agent = new Agent({
				steeringMode,
				prepareNextTurn: () => {
					if (requests.length === 1) agent.steer(createUserMessage("Late steering"));
				},
				streamFn: createRecordingStreamFn(requests),
			});
			agent.followUp(createUserMessage("Queued follow-up"));

			await agent.prompt(createUserMessage("Start"));

			expect(requests).toEqual(
				steeringMode === "all"
					? [["Start"], ["Start", "Queued follow-up", "Late steering"]]
					: [["Start"], ["Start", "Queued follow-up"], ["Start", "Queued follow-up", "Late steering"]],
			);
		},
	);

	it("forwards finishTurn through AgentOptions with the active abort signal", async () => {
		let requestCount = 0;
		let sawAbortSignal = false;
		let callbackContextRoles: string[] = [];
		const agent = new Agent({
			initialState: { tools: [createTool("noop")] },
			finishTurn: (context, signal) => {
				sawAbortSignal = signal instanceof AbortSignal;
				callbackContextRoles = context.context.messages.map((message) => message.role);
				return { action: "end" };
			},
			streamFn: () => {
				requestCount += 1;
				return requestCount === 1
					? createDoneStream(
							createAssistantToolUseMessage([{ type: "toolCall", id: "tool-1", name: "noop", arguments: {} }]),
							"toolUse",
						)
					: createDoneStream(createTextAssistantMessage("should not run"));
			},
		});

		await agent.prompt("start");

		expect(requestCount).toBe(1);
		expect(sawAbortSignal).toBe(true);
		expect(callbackContextRoles).toEqual(["system", "user", "assistant", "toolResult"]);
	});

	it.each([
		{ name: "empty", messages: [] },
		{ name: "system-only", messages: [{ role: "system" as const, content: "system only", timestamp: 1 }] },
	])("only queued mode can start from $name context (PEA-248)", async ({ messages }) => {
		const requests: UserMessage[][] = [];
		const agent = new Agent({
			initialState: { messages },
			streamFn: (_model, context) => {
				requests.push(context.messages.filter((message) => message.role === "user"));
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: createTextAssistantMessage("done") });
				return stream;
			},
		});
		await agent.continue("queued");
		expect(requests).toHaveLength(0);

		const steering = createUserMessage("steering");
		const followUp = createUserMessage("follow-up");
		agent.steer(steering);
		agent.followUp(followUp);

		await expect(agent.continue()).rejects.toThrow("No messages to continue from");
		expect(agent.getQueuedMessages()).toEqual({ steering: [steering], followUp: [followUp] });

		await agent.continue("queued");
		expect(requests).toEqual([[steering], [steering, followUp]]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it.each([
		{
			name: "user",
			messages: [createUserMessage("existing user")],
		},
		{
			name: "toolResult",
			messages: [
				createUserMessage("existing user"),
				createAssistantToolUseMessage([{ type: "toolCall", id: "call-1", name: "noop", arguments: {} }]),
				{
					role: "toolResult" as const,
					toolCallId: "call-1",
					toolName: "noop",
					content: [{ type: "text" as const, text: "done" }],
					isError: false,
					timestamp: 1,
				},
			],
		},
	])("defers follow-up input on the first continuation request from a $name tail", async ({ messages }) => {
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: { messages },
			streamFn: createRecordingStreamFn(requests),
		});
		await agent.continue("queued");
		expect(requests).toHaveLength(0);
		agent.followUp(createUserMessage("follow-up"));

		await agent.continue();

		expect(requests).toHaveLength(2);
		expect(requests[0]).not.toContain("follow-up");
		expect(requests[1]).toContain("follow-up");
	});

	it.each([
		{ name: "all", mode: "all", abort: false, expected: [["owner", "startup"]] },
		{ name: "one-at-a-time", mode: "one-at-a-time", abort: false, expected: [["owner"], ["owner", "startup"]] },
		{ name: "aborted", mode: "all", abort: true, expected: [] },
	] as const)(
		"keeps $name steering order at queued continuation startup (PSA-328)",
		async ({ mode, abort, expected }) => {
			const requests: string[][] = [];
			const record = createRecordingStreamFn(requests);
			const owner = createUserMessage("owner");
			const startup = createUserMessage("startup");
			const agent = new Agent({
				steeringMode: mode,
				initialState: { messages: [createTextAssistantMessage("previous turn")] },
				streamFn: (model, context, options) =>
					options?.signal?.aborted
						? createErrorStream({ ...createTextAssistantMessage("aborted"), stopReason: "aborted" }, "aborted")
						: record(model, context, options),
			});
			agent.steer(owner);
			agent.subscribe((event) => {
				if (event.type !== "agent_start") return;
				agent.steer(startup);
				if (abort) agent.abort();
			});

			await agent.continue("queued");

			expect(requests).toEqual(expected);
			expect(agent.getQueuedMessages().steering).toEqual(abort ? [owner, startup] : []);
			expect(agent.state.messages.includes(owner)).toBe(!abort);
		},
	);

	it.each([
		{ mode: "one-at-a-time" as const, expectedRequests: 2 },
		{ mode: "all" as const, expectedRequests: 1 },
	])("polls $mode steering at continuation startup", async ({ mode, expectedRequests }) => {
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: { messages: [createUserMessage("existing")] },
			steeringMode: mode,
			streamFn: createRecordingStreamFn(requests),
		});
		agent.steer(createUserMessage("first"));
		agent.steer(createUserMessage("second"));

		await agent.continue();

		expect(requests).toHaveLength(expectedRequests);
		expect(requests[0]).toContain("first");
		if (mode === "one-at-a-time") {
			expect(requests[0]).not.toContain("second");
			expect(requests[1]).toContain("second");
		} else {
			expect(requests[0]).toContain("second");
		}
	});

	it.each([
		{ tail: "user", messages: [createUserMessage("existing")] },
		// An assistant tail starts from one queued batch, so this exercises continue()'s fallback order.
		{ tail: "assistant", messages: [createUserMessage("existing"), createTextAssistantMessage("existing response")] },
	])("keeps steering ahead of follow-up from a $tail continuation tail", async ({ messages }) => {
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: { messages },
			streamFn: createRecordingStreamFn(requests),
		});
		agent.steer(createUserMessage("steering"));
		agent.followUp(createUserMessage("follow-up"));

		await agent.continue();

		expect(requests).toHaveLength(2);
		expect(requests[0]).toContain("steering");
		expect(requests[0]).not.toContain("follow-up");
		expect(requests[1]).toContain("follow-up");
	});

	it.each([
		{
			caseName: "an error response even when finishTurn requests continuation",
			action: "continue" as const,
			streamFn: () =>
				createErrorStream(
					{ ...createTextAssistantMessage("error"), stopReason: "error", errorMessage: "error" },
					"error",
				),
		},
		{
			caseName: "an aborted response even when finishTurn requests continuation",
			action: "continue" as const,
			streamFn: () =>
				createErrorStream(
					{ ...createTextAssistantMessage("aborted"), stopReason: "aborted", errorMessage: "aborted" },
					"aborted",
				),
		},
		{
			caseName: "a finishTurn end decision",
			action: "end" as const,
			streamFn: createDoneStreamFn("done"),
		},
	])("keeps queues on $caseName", async ({ action, streamFn }) => {
		const queuedDuringResponse = createUserMessage("steering");
		const followUp = createUserMessage("follow-up");
		const agent = new Agent({
			finishTurn: () => ({ action }),
			streamFn,
		});
		agent.followUp(followUp);
		agent.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				agent.steer(queuedDuringResponse);
			}
		});

		await agent.prompt("start");

		expect(agent.peekQueuedMessages()).toEqual([queuedDuringResponse]);
		agent.clearSteeringQueue();
		expect(agent.peekQueuedMessages()).toEqual([followUp]);
	});

	it("previews the next selected queued messages without consuming them", () => {
		const agent = new Agent({
			steeringMode: "one-at-a-time",
			followUpMode: "all",
			streamFn: () => createAssistantMessageEventStream(),
		});
		const first = createUserMessage("first steering");
		const second = createUserMessage("second steering");
		const followUp = createUserMessage("follow-up");
		agent.steer(first);
		agent.steer(second);
		agent.followUp(followUp);

		expect(agent.peekQueuedMessages()).toEqual([first]);
		expect(agent.peekQueuedMessages()).toEqual([first]);
		agent.clearSteeringQueue();
		expect(agent.peekQueuedMessages()).toEqual([followUp]);
	});

	it("forwards provider stream event observers through AgentOptions", async () => {
		const providerEvents: unknown[] = [];
		const agent = new Agent({
			onProviderStreamEvent: (data) => {
				providerEvents.push(data);
			},
			streamFn: (model, _context, options) => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(async () => {
					await options?.onProviderStreamEvent?.({ request_cost: 0.01 }, model);
					stream.push({ type: "done", reason: "stop", message: createTextAssistantMessage("ok") });
				});
				return stream;
			},
		});

		await agent.prompt("hello");

		expect(providerEvents).toEqual([{ request_cost: 0.01 }]);
	});

	it("forwards sessionId to streamFunction options", async () => {
		let receivedSessionId: string | undefined;
		const agent = new Agent({
			sessionId: "session-abc",
			streamFn: (_model, _context, options) => {
				receivedSessionId = options?.sessionId;
				return createDoneStream(createTextAssistantMessage("ok"));
			},
		});

		await agent.prompt("hello");
		expect(receivedSessionId).toBe("session-abc");

		agent.sessionId = "session-def";
		expect(agent.sessionId).toBe("session-def");

		await agent.prompt("hello again");
		expect(receivedSessionId).toBe("session-def");
	});

	it("attributes requests to pi by default and merges a configured identity over it", async () => {
		const received: (ClientIdentity | undefined)[] = [];
		const agent = new Agent({
			streamFn: (_model, _context, options) => {
				received.push(options?.identity);
				return createDoneStream(createTextAssistantMessage("ok"));
			},
		});

		await agent.prompt("hello");
		const acme = { name: "acme", url: "https://acme.example" };
		agent.identity = { userAgent: "short", attribution: acme };
		await agent.prompt("hello again");
		agent.identity = { userAgent: "short" };
		await agent.prompt("and again");

		expect(received).toEqual([
			{ attribution: PI_ATTRIBUTION, client: "pi-agent-core" },
			{ attribution: acme, client: "pi-agent-core", userAgent: "short" },
			{ attribution: PI_ATTRIBUTION, client: "pi-agent-core", userAgent: "short" },
		]);
	});

	it("snapshots listeners per event so mid-event subscribe/unsubscribe only affects later events", async () => {
		const agent = new Agent({ streamFn: createDoneStreamFn() });

		const seenByTwo: AgentEvent["type"][] = [];
		const seenByThree: AgentEvent["type"][] = [];
		let unsubscribeTwo: () => void = () => {};
		let mutated = false;

		agent.subscribe((event) => {
			if (event.type === "agent_start" && !mutated) {
				mutated = true;
				unsubscribeTwo();
				agent.subscribe((laterEvent) => {
					seenByThree.push(laterEvent.type);
				});
			}
		});
		unsubscribeTwo = agent.subscribe((event) => {
			seenByTwo.push(event.type);
		});

		await agent.prompt("hello");

		expect(seenByTwo).toEqual(["agent_start"]);
		expect(seenByThree).not.toContain("agent_start");
		expect(seenByThree).toContain("turn_start");
		expect(seenByThree.at(-1)).toBe("agent_end");
	});

	it("includes messages accepted before failure in agent_end.messages on thrown runs", async () => {
		const tool = createTool("ping");
		let turn = 0;
		const agent = new Agent({
			initialState: { tools: [tool] },
			streamFn: () => {
				turn += 1;
				if (turn === 1) {
					return createDoneStream(
						createAssistantToolUseMessage([{ type: "toolCall", id: "call_1", name: "ping", arguments: {} }]),
						"toolUse",
					);
				}
				throw new Error("second turn boom");
			},
		});

		const ended: AgentEvent[] = [];
		agent.subscribe((event) => {
			if (event.type === "agent_end") ended.push(event);
		});

		await agent.prompt("run tool");

		expect(ended).toHaveLength(1);
		const endEvent = ended[0];
		if (endEvent.type !== "agent_end") throw new Error("Expected agent_end");
		// Prompt user message, turn 1 assistant toolUse, toolResult, and failure assistant message.
		expect(endEvent.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		const failure = endEvent.messages.at(-1);
		expect(failure).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: "second turn boom",
		});
	});
});
