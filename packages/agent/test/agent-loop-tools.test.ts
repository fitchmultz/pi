import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type InputContent,
	type Usage,
} from "@earendil-works/pi-ai";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { agentLoop, type RunToolCallOptions, runAgentLoop, runToolCall } from "../src/agent-loop.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolResult,
} from "../src/types.ts";
import {
	collectLoopStream,
	createAssistantMessage,
	createDoneStream,
	createErrorStream,
	createLoopConfig,
	createTextAssistantMessage,
	createToolCall,
	createTurnStreamFn,
	createUserMessage,
	echoSchema,
	emptySchema,
	identityConverter,
	isToolResultMessage,
	toolEventIds,
	toolResultTexts,
} from "./utils/loop-fixtures.ts";

/** Run one turn whose assistant message calls `tool` three times, then an aborted follow-up turn. */
async function runToolBatch(
	tool: AgentTool<typeof echoSchema, { value: string }>,
	config: Partial<AgentLoopConfig>,
	signal: AbortSignal,
): Promise<{ events: AgentEvent[]; messages: AgentMessage[] }> {
	const context: AgentContext = { messages: [], tools: [tool] };
	const stream = agentLoop(
		[createUserMessage("run three")],
		context,
		createLoopConfig(config),
		signal,
		createTurnStreamFn([
			() =>
				createDoneStream(
					createAssistantMessage(
						["first", "second", "third"].map((value, index) =>
							createToolCall(`tool-${index + 1}`, tool.name, { value }),
						),
						"toolUse",
					),
					"toolUse",
				),
			() => createErrorStream(createAssistantMessage([], "aborted"), "aborted"),
		]),
	);
	return collectLoopStream(stream);
}

describe("agentLoop tool execution", () => {
	it("handles tool calls, results, and afterToolCall usage patches", async () => {
		const executed: string[] = [];
		const toolUsage: Usage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const patchedToolUsage: Usage = {
			input: 5,
			output: 6,
			cacheRead: 7,
			cacheWrite: 8,
			totalTokens: 26,
			cost: { input: 0.5, output: 0.6, cacheRead: 0.7, cacheWrite: 0.8, total: 2.6 },
		};
		let observedToolUsage: Usage | undefined;
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
					usage: toolUsage,
				};
			},
		};

		const { events, messages } = await collectLoopStream(
			agentLoop(
				[createUserMessage("echo something")],
				{ messages: [], tools: [tool] },
				createLoopConfig({
					afterToolCall: async ({ result }) => {
						observedToolUsage = result.usage;
						return { usage: patchedToolUsage };
					},
				}),
				undefined,
				createTurnStreamFn([
					() =>
						createDoneStream(
							createAssistantMessage([createToolCall("tool-1", "echo", { value: "hello" })], "toolUse"),
							"toolUse",
						),
					() => createDoneStream(createTextAssistantMessage("done")),
				]),
			),
		);

		const toolStarts = events.filter((event) => event.type === "tool_execution_start");
		const toolEnds = events.filter((event) => event.type === "tool_execution_end");
		const toolResult = messages.find(isToolResultMessage);

		expect(executed).toEqual(["hello"]);
		expect(toolStarts).toHaveLength(1);
		expect(toolEnds).toHaveLength(1);
		expect(toolEnds.at(0)?.isError).toBe(false);
		expect(observedToolUsage).toEqual(toolUsage);
		expect(toolResult?.usage).toEqual(patchedToolUsage);
	});

	it("formats missing tool errors without running execution hooks or failing the batch", async () => {
		const faux = fauxProvider();
		const names = ["throws", "unknown", "empty", "known"];
		faux.setResponses([
			fauxAssistantMessage(
				names.map((name) => fauxToolCall(name, {}, { id: name })),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const hook = vi.fn<() => Promise<undefined>>(async () => undefined);
		const messages = await runAgentLoop(
			[createUserMessage("go")],
			{ messages: [] },
			{
				model: faux.getModel(),
				convertToLlm: identityConverter,
				missingToolError: ({ name }) => {
					if (name === "throws") {
						throw new Error("formatter failed");
					}
					if (name === "empty") {
						return "";
					}
					if (name === "known") {
						return `Load ${name} first`;
					}
					return;
				},
				beforeToolCall: hook,
				afterToolCall: hook,
			},
			() => {},
			undefined,
			(model, context, options) => models.streamSimple(model, context, options),
		);

		expect(toolResultTexts(messages)).toEqual([
			["throws", "Tool throws not found"],
			["unknown", "Tool unknown not found"],
			["empty", "Tool empty not found"],
			["known", "Load known first"],
		]);
		expect(messages.filter(isToolResultMessage).every((result) => result.isError)).toBe(true);
		expect(hook).not.toHaveBeenCalled();
	});

	// #10549
	it("records how long execute() took on the tool result, excluding hooks", async () => {
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				await sleep(30);
				return { content: [{ type: "text", text: params.value }], details: { value: params.value } };
			},
		};
		const { messages } = await collectLoopStream(
			agentLoop(
				[createUserMessage("go")],
				{ messages: [], tools: [tool] },
				createLoopConfig({
					beforeToolCall: async ({ toolCall }) => {
						await sleep(100);
						return toolCall.id === "blocked" ? { block: true, reason: "no" } : undefined;
					},
				}),
				undefined,
				createTurnStreamFn([
					() =>
						createDoneStream(
							createAssistantMessage(
								[
									createToolCall("ran", "echo", { value: "a" }),
									createToolCall("blocked", "echo", { value: "b" }),
								],
								"toolUse",
							),
							"toolUse",
						),
					() => createDoneStream(createTextAssistantMessage("done")),
				]),
			),
		);

		const results = messages.filter(isToolResultMessage);
		const ran = results.at(0);
		const blocked = results.at(1);
		expect(ran?.durationMs).toBeGreaterThanOrEqual(25);
		expect(ran?.durationMs).toBeLessThan(100);
		expect(blocked?.isError).toBe(true);
		expect(blocked).not.toHaveProperty("durationMs");
	});

	it("does not execute tool calls from a length-truncated assistant message", async () => {
		const executed: string[] = [];
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: `echoed: ${params.value}` }], details: { value: params.value } };
			},
		};

		let callCount = 0;
		const { events, messages } = await collectLoopStream(
			agentLoop(
				[createUserMessage("echo something")],
				{ messages: [], tools: [tool] },
				createLoopConfig(),
				undefined,
				createTurnStreamFn(
					[
						() =>
							createDoneStream(
								// Output hit the token limit mid tool call; nothing in this message may execute.
								createAssistantMessage([createToolCall("tool-1", "echo", { value: "hel" })], "length"),
								"length",
							),
						() => createDoneStream(createTextAssistantMessage("done")),
					],
					() => {
						callCount += 1;
					},
				),
			),
		);

		const toolEnds = events.filter((event) => event.type === "tool_execution_end");
		expect(executed).toEqual([]);
		expect(toolEnds).toHaveLength(1);
		expect(toolEnds.at(0)?.isError).toBe(true);
		expect(toolResultTexts(messages).at(0)?.[1]).toContain("output token limit");
		expect(callCount).toBe(2);
		expect(messages.at(-1)?.role).toBe("assistant");
	});

	it("executes mutated beforeToolCall args without revalidation", async () => {
		const executed: unknown[] = [];
		const tool: AgentTool<typeof echoSchema, { value: unknown }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		await collectLoopStream(
			agentLoop(
				[createUserMessage("echo something")],
				{ messages: [], tools: [tool] },
				createLoopConfig({
					beforeToolCall: async ({ args }) => {
						if (typeof args === "object" && args !== null) {
							Reflect.set(args, "value", 123);
						}
						return;
					},
				}),
				undefined,
				createTurnStreamFn([
					() =>
						createDoneStream(
							createAssistantMessage([createToolCall("tool-1", "echo", { value: "hello" })], "toolUse"),
							"toolUse",
						),
					() => createDoneStream(createTextAssistantMessage("done")),
				]),
			),
		);

		expect(executed).toEqual([123]);
	});

	it("prepares tool arguments for validation", async () => {
		const replaceSchema = obj({ oldText: str(), newText: str() });
		const editSchema = obj({ edits: arr(replaceSchema) });
		const executed: Array<Array<{ oldText: string; newText: string }>> = [];
		const tool: AgentTool<typeof editSchema, { count: number }> = {
			name: "edit",
			label: "Edit",
			description: "Edit tool",
			parameters: editSchema,
			prepareArguments(args) {
				if (
					typeof args === "object" &&
					args !== null &&
					"oldText" in args &&
					"newText" in args &&
					typeof args.oldText === "string" &&
					typeof args.newText === "string"
				) {
					return { edits: [{ oldText: args.oldText, newText: args.newText }] };
				}
				return { edits: [] };
			},
			async execute(_toolCallId, params) {
				executed.push(params.edits);
				return {
					content: [{ type: "text", text: `edited ${params.edits.length}` }],
					details: { count: params.edits.length },
				};
			},
		};

		await collectLoopStream(
			agentLoop(
				[createUserMessage("edit something")],
				{ messages: [], tools: [tool] },
				createLoopConfig(),
				undefined,
				createTurnStreamFn([
					() =>
						createDoneStream(
							createAssistantMessage(
								[createToolCall("tool-1", "edit", { oldText: "before", newText: "after" })],
								"toolUse",
							),
							"toolUse",
						),
					() => createDoneStream(createTextAssistantMessage("done")),
				]),
			),
		);

		expect(executed).toEqual([[{ oldText: "before", newText: "after" }]]);
	});

	it("emits tool_execution_end in completion order and persists tool results in source order", async () => {
		let firstResolved = false;
		let parallelObserved = false;
		const firstDone = Promise.withResolvers<undefined>();

		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				if (params.value === "first") {
					await firstDone.promise;
					firstResolved = true;
				}
				if (params.value === "second" && !firstResolved) {
					parallelObserved = true;
				}
				return { content: [{ type: "text", text: `echoed: ${params.value}` }], details: { value: params.value } };
			},
		};

		const { events } = await collectLoopStream(
			agentLoop(
				[createUserMessage("echo both")],
				{ messages: [], tools: [tool] },
				createLoopConfig({ toolExecution: "parallel" }),
				undefined,
				createTurnStreamFn([
					() =>
						createDoneStream(
							createAssistantMessage(
								[
									createToolCall("tool-1", "echo", { value: "first" }),
									createToolCall("tool-2", "echo", { value: "second" }),
								],
								"toolUse",
							),
							"toolUse",
							() => {
								globalThis.setTimeout(() => firstDone.resolve(undefined), 20);
							},
						),
					() => createDoneStream(createTextAssistantMessage("done")),
				]),
			),
		);

		const toolResultIds = events.flatMap((event) =>
			event.type === "message_end" && event.message.role === "toolResult" ? [event.message.toolCallId] : [],
		);
		const turnToolResultIds = events.flatMap((event) =>
			event.type === "turn_end" ? event.toolResults.map((toolResult) => toolResult.toolCallId) : [],
		);

		expect(parallelObserved).toBe(true);
		expect(toolEventIds(events, "tool_execution_end")).toEqual(["tool-2", "tool-1"]);
		expect(toolResultIds).toEqual(["tool-1", "tool-2"]);
		expect(turnToolResultIds).toEqual(["tool-1", "tool-2"]);
	});

	it("injects queued steering messages after all tool calls complete", async () => {
		const executed: string[] = [];
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: `ok:${params.value}` }], details: { value: params.value } };
			},
		};

		const queuedUserMessage: AgentMessage = createUserMessage("interrupt");
		let queuedDelivered = false;
		let sawInterruptInContext = false;

		const { events } = await collectLoopStream(
			agentLoop(
				[createUserMessage("start")],
				{ messages: [], tools: [tool] },
				createLoopConfig({
					toolExecution: "sequential",
					getSteeringMessages: async () => {
						if (executed.length >= 1 && !queuedDelivered) {
							queuedDelivered = true;
							return [queuedUserMessage];
						}
						return [];
					},
				}),
				undefined,
				createTurnStreamFn(
					[
						() =>
							createDoneStream(
								createAssistantMessage(
									[
										createToolCall("tool-1", "echo", { value: "first" }),
										createToolCall("tool-2", "echo", { value: "second" }),
									],
									"toolUse",
								),
								"toolUse",
							),
						() => createDoneStream(createTextAssistantMessage("done")),
					],
					(callIndex, ctx) => {
						if (callIndex === 1) {
							sawInterruptInContext = ctx.messages.some(
								(m) => m.role === "user" && typeof m.content === "string" && m.content === "interrupt",
							);
						}
					},
				),
			),
		);

		const toolEnds = events.filter((event) => event.type === "tool_execution_end");
		const eventSequence = events.flatMap((event) => {
			if (event.type !== "message_start") {
				return [];
			}
			if (event.message.role === "toolResult") {
				return [`tool:${event.message.toolCallId}`];
			}
			if (event.message.role === "user" && typeof event.message.content === "string") {
				return [event.message.content];
			}
			return [];
		});

		expect(executed).toEqual(["first", "second"]);
		expect(toolEnds.map((event) => event.isError)).toEqual([false, false]);
		expect(eventSequence).toContain("interrupt");
		expect(eventSequence.indexOf("tool:tool-1")).toBeLessThan(eventSequence.indexOf("interrupt"));
		expect(eventSequence.indexOf("tool:tool-2")).toBeLessThan(eventSequence.indexOf("interrupt"));
		expect(sawInterruptInContext).toBe(true);
	});

	interface SchedulingCase {
		caseName: string;
		toolSpecs: ReadonlyArray<{ name: string; executionMode?: AgentTool["executionMode"] }>;
		calls: ReadonlyArray<{ id: string; name: string; value: string }>;
		expectParallel: boolean;
	}

	const schedulingCases: readonly SchedulingCase[] = [
		{
			caseName: "forces sequential execution for a tool with executionMode=sequential under default parallel config",
			toolSpecs: [{ name: "slow", executionMode: "sequential" }],
			calls: [
				{ id: "tool-1", name: "slow", value: "first" },
				{ id: "tool-2", name: "slow", value: "second" },
			],
			expectParallel: false,
		},
		{
			caseName: "forces sequential execution when one of multiple tools has executionMode=sequential",
			toolSpecs: [{ name: "slow", executionMode: "sequential" }, { name: "fast" }],
			calls: [
				{ id: "tool-1", name: "slow", value: "first" },
				{ id: "tool-2", name: "fast", value: "second" },
			],
			expectParallel: false,
		},
		{
			caseName: "allows parallel execution when all tools have executionMode=parallel",
			toolSpecs: [{ name: "echo", executionMode: "parallel" }],
			calls: [
				{ id: "tool-1", name: "echo", value: "first" },
				{ id: "tool-2", name: "echo", value: "second" },
			],
			expectParallel: true,
		},
	];

	it.each(schedulingCases)("$caseName", async ({ toolSpecs, calls, expectParallel }) => {
		let firstResolved = false;
		let parallelObserved = false;
		const firstDone = Promise.withResolvers<undefined>();

		const tools: Array<AgentTool<typeof echoSchema, { value: string }>> = toolSpecs.map((spec) => ({
			name: spec.name,
			label: spec.name,
			description: `${spec.name} tool`,
			parameters: echoSchema,
			executionMode: spec.executionMode,
			async execute(_toolCallId, params) {
				if (params.value === "first") {
					await firstDone.promise;
					firstResolved = true;
				}
				if (params.value === "second" && !firstResolved) {
					parallelObserved = true;
				}
				return {
					content: [{ type: "text", text: `${spec.name}: ${params.value}` }],
					details: { value: params.value },
				};
			},
		}));

		const { events } = await collectLoopStream(
			agentLoop(
				[createUserMessage("run both")],
				{ messages: [], tools },
				createLoopConfig(),
				undefined,
				createTurnStreamFn([
					() =>
						createDoneStream(
							createAssistantMessage(
								calls.map((call) => createToolCall(call.id, call.name, { value: call.value })),
								"toolUse",
							),
							"toolUse",
							() => {
								globalThis.setTimeout(() => firstDone.resolve(undefined), 20);
							},
						),
					() => createDoneStream(createTextAssistantMessage("done")),
				]),
			),
		);

		const toolResultIds = events.flatMap((event) =>
			event.type === "message_end" && event.message.role === "toolResult" ? [event.message.toolCallId] : [],
		);
		expect(parallelObserved).toBe(expectParallel);
		expect(toolResultIds).toEqual(["tool-1", "tool-2"]);
	});

	// #9986
	it("answers every tool call of a sequential batch aborted mid-batch", async () => {
		const controller = new AbortController();
		const executed: string[] = [];
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "slow",
			label: "Slow",
			description: "Slow tool",
			parameters: echoSchema,
			executionMode: "sequential",
			async execute(_toolCallId, params) {
				executed.push(params.value);
				controller.abort();
				throw new Error("interrupted");
			},
		};

		const { events, messages } = await runToolBatch(tool, {}, controller.signal);

		expect(executed).toEqual(["first"]);
		expect(toolResultTexts(messages)).toEqual([
			["tool-1", "interrupted"],
			["tool-2", "Operation aborted"],
			["tool-3", "Operation aborted"],
		]);
		expect(toolEventIds(events, "tool_execution_start")).toEqual(["tool-1", "tool-2", "tool-3"]);
		expect(toolEventIds(events, "tool_execution_end")).toEqual(["tool-1", "tool-2", "tool-3"]);
	});

	// #9986
	it("answers every tool call of a parallel batch aborted while calls are prepared", async () => {
		const controller = new AbortController();
		const executed: string[] = [];
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "slow",
			label: "Slow",
			description: "Slow tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: params.value }], details: { value: params.value } };
			},
		};
		const hookCalls: string[] = [];
		const { events, messages } = await runToolBatch(
			tool,
			{
				beforeToolCall: async ({ toolCall }) => {
					hookCalls.push(toolCall.id);
					if (toolCall.id === "tool-2") {
						controller.abort();
					}
					return;
				},
			},
			controller.signal,
		);

		expect(executed).toEqual([]);
		expect(hookCalls).toEqual(["tool-1", "tool-2"]);
		expect(toolResultTexts(messages)).toEqual([
			["tool-1", "Operation aborted"],
			["tool-2", "Operation aborted"],
			["tool-3", "Operation aborted"],
		]);
		expect(toolEventIds(events, "tool_execution_start")).toEqual(["tool-1", "tool-2", "tool-3"]);
		expect(toolEventIds(events, "tool_execution_end").sort((a, b) => a.localeCompare(b))).toEqual([
			"tool-1",
			"tool-2",
			"tool-3",
		]);
	});
});

describe("after-batch tools", () => {
	const ok: AgentToolResult<undefined> = { content: [{ type: "text", text: "ok" }], details: undefined };

	function tool(
		name: string,
		execute: AgentTool<typeof emptySchema, undefined>["execute"],
		executionMode?: AgentTool["executionMode"],
	): AgentTool<typeof emptySchema, undefined> {
		return { name, label: name, description: name, parameters: emptySchema, execute, executionMode };
	}

	async function batch(
		tools: Array<AgentTool<typeof emptySchema, undefined>>,
		config: Partial<AgentLoopConfig> = {},
		onEvent?: (event: AgentEvent) => void,
	): Promise<{ messages: AgentMessage[]; calls: number }> {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				tools.map(({ name }) => fauxToolCall(name, {}, { id: name })),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("reply"),
			fauxAssistantMessage("follow-up reply"),
		]);
		const messages = await runAgentLoop(
			[createUserMessage("go")],
			{ messages: [], tools },
			{ model: faux.getModel(), convertToLlm: identityConverter, ...config },
			onEvent ?? (() => {}),
			undefined,
			(model, context, options) => models.streamSimple(model, context, options),
		);
		return { messages, calls: faux.state.callCount };
	}

	it("emits a sequential tool result before starting the next call", async () => {
		const trace: string[] = [];
		await batch(
			[tool("first", async () => ok), tool("second", async () => ok)],
			{ toolExecution: "sequential" },
			(event) => {
				if (event.type === "tool_execution_start") {
					trace.push(`start:${event.toolName}`);
				}
				if (event.type === "message_end" && event.message.role === "toolResult") {
					trace.push(`result:${event.message.toolName}`);
				}
			},
		);
		expect(trace).toEqual(["start:first", "result:first", "start:second", "result:second"]);
	});

	it.each(["parallel", "sequential"] as const)(
		"defers the lifecycle and keeps %s siblings in their normal mode",
		async (mode) => {
			const trace: string[] = [];
			const work = (name: string, executionMode?: AgentTool["executionMode"]) =>
				tool(
					name,
					async () => {
						trace.push(`execute:${name}`);
						if (name === "regular-1") {
							await setImmediate();
						}
						return name === "stay_silent" ? { ...ok, silent: true } : ok;
					},
					executionMode,
				);
			const { messages, calls } = await batch(
				[
					work("stay_silent", "after-batch"),
					work("regular-1", mode),
					work("check", "after-batch"),
					work("regular-2"),
				],
				{
					beforeToolCall: async ({ toolCall }) => {
						trace.push(`prepare:${toolCall.name}`);
						return;
					},
					afterToolCall: async ({ toolCall }) => {
						trace.push(`finalize:${toolCall.name}`);
						return { details: {} };
					},
				},
				(event) => {
					if (event.type === "tool_execution_start") {
						trace.push(`start:${event.toolName}`);
					}
					if (event.type === "tool_execution_end") {
						trace.push(`end:${event.toolName}`);
					}
					if (event.type === "message_end" && event.message.role === "toolResult") {
						trace.push(`result:${event.message.toolName}`);
					}
				},
			);
			const lifecycle = (name: string): string[] =>
				["start", "prepare", "execute", "finalize", "end"].map((phase) => `${phase}:${name}`);
			expect(calls).toBe(1);
			expect(trace).toEqual([
				...(mode === "sequential"
					? [...lifecycle("regular-1"), ...lifecycle("regular-2")]
					: [
							"start:regular-1",
							"prepare:regular-1",
							"start:regular-2",
							"prepare:regular-2",
							"execute:regular-1",
							"execute:regular-2",
							"finalize:regular-2",
							"end:regular-2",
							"finalize:regular-1",
							"end:regular-1",
						]),
				...lifecycle("stay_silent"),
				...(mode === "sequential" ? ["result:stay_silent", "result:regular-1"] : []),
				...lifecycle("check"),
				...(mode === "parallel" ? ["result:stay_silent", "result:regular-1"] : []),
				"result:check",
				"result:regular-2",
			]);
			for (const result of messages.filter(isToolResultMessage)) {
				expect(result).not.toHaveProperty("silent");
			}
		},
	);

	it.each(["flag", "throw"] as const)("continues when a regular sibling fails by %s", async (failure) => {
		const { messages, calls } = await batch([
			tool("stay_silent", async () => ({ ...ok, silent: true }), "after-batch"),
			tool("fails", async () => {
				if (failure === "throw") {
					throw new Error("failed");
				}
				return { ...ok, isError: true, terminate: true };
			}),
		]);
		expect(calls).toBe(2);
		expect(messages.filter(isToolResultMessage).map((message) => message.isError)).toEqual([false, true]);
	});

	it("continues if an after-tool hook marks a lone silence request as an error", async () => {
		const { messages, calls } = await batch(
			[tool("stay_silent", async () => ({ ...ok, silent: true }), "after-batch")],
			{ afterToolCall: async () => ({ isError: true }) },
		);
		expect(calls).toBe(2);
		expect(messages.find(isToolResultMessage)?.isError).toBe(true);
	});

	it("drains steering and follow-up even when an after-tool hook requests silence", async () => {
		let steering = false;
		let followUp = true;
		const { messages, calls } = await batch(
			[
				tool("stay_silent", async () => ok, "after-batch"),
				tool("start_work", async () => {
					steering = true;
					return ok;
				}),
			],
			{
				afterToolCall: async ({ toolCall }) => (toolCall.name === "stay_silent" ? { silent: true } : undefined),
				getSteeringMessages: async () => {
					if (!steering) {
						return [];
					}
					steering = false;
					return [createUserMessage("steer")];
				},
				getFollowUpMessages: async () => {
					if (!followUp) {
						return [];
					}
					followUp = false;
					return [createUserMessage("follow up")];
				},
			},
		);
		expect(calls).toBe(3);
		expect(messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual([
			"go",
			"steer",
			"follow up",
		]);
	});
});

describe("runToolCall", () => {
	const echo: AgentTool<typeof echoSchema, Record<string, never>> = {
		name: "echo",
		label: "Echo",
		description: "Echo tool",
		parameters: echoSchema,
		outputSchema: echoSchema,
		async execute(_toolCallId, params, _signal, onUpdate) {
			onUpdate?.({ content: [{ type: "text", text: "partial" }], details: {} });
			return {
				content: [{ type: "text", text: params.value }],
				details: {},
				structuredContent: { value: params.value },
			};
		},
	};
	const failing: AgentTool<typeof emptySchema, { partial: boolean }> = {
		name: "failing",
		label: "Failing",
		description: "Returns an error result",
		parameters: emptySchema,
		async execute() {
			return { content: [{ type: "text", text: "bad" }], details: { partial: true }, isError: true };
		},
	};
	const assistantMessage = createAssistantMessage([]);

	it("validates, runs the hooks, and reports failures as error outcomes", async () => {
		const hookCalls: string[] = [];
		const updates: unknown[] = [];
		const options: RunToolCallOptions = {
			tools: [echo, failing],
			assistantMessage,
			context: { messages: [] },
			beforeToolCall: async ({ toolCall, args }) => {
				hookCalls.push(`before ${toolCall.id}`);
				if (typeof args === "object" && args !== null && "value" in args && args.value === "blocked") {
					return { block: true, reason: "nope" };
				}
				return;
			},
			afterToolCall: async ({ toolCall }) => {
				hookCalls.push(`after ${toolCall.id}`);
				return;
			},
			onUpdate: (partial) => {
				updates.push(partial);
			},
		};

		expect(await runToolCall(createToolCall("a", "echo", { value: "a" }), options)).toMatchObject({
			toolCall: { id: "a" },
			result: { structuredContent: { value: "a" } },
			isError: false,
		});
		expect(await runToolCall(createToolCall("b", "echo", { value: { nested: true } }), options)).toMatchObject({
			isError: true,
		});
		expect(await runToolCall(createToolCall("c", "echo", { value: "blocked" }), options)).toMatchObject({
			result: { content: [{ type: "text", text: "nope" }] },
			isError: true,
		});
		expect(await runToolCall(createToolCall("d", "missing", {}), options)).toMatchObject({
			result: { content: [{ type: "text", text: "Tool missing not found" }] },
			isError: true,
		});
		expect(await runToolCall(createToolCall("e", "failing", {}), options)).toMatchObject({
			result: { details: { partial: true } },
			isError: true,
		});
		expect(updates).toEqual([{ content: [{ type: "text", text: "partial" }], details: {} }]);
		// Validation failures and unknown tools never reach the hooks; blocked calls skip afterToolCall.
		expect(hookCalls).toEqual(["before a", "after a", "before c", "before e", "after e"]);
	});

	it("checks cancellation before formatting missing tool errors", async () => {
		const missingToolError = vi.fn<() => string>(() => "Load it first");
		const outcome = await runToolCall(createToolCall("x", "missing", {}), {
			tools: [],
			assistantMessage,
			context: { messages: [] },
			signal: AbortSignal.abort(),
			missingToolError,
		});
		expect(outcome).toMatchObject({
			result: { content: [{ type: "text", text: "Operation aborted" }] },
			isError: true,
		});
		expect(missingToolError).not.toHaveBeenCalled();
	});

	it.each(["throw", "return error", "succeed"] as const)(
		"drains in-flight updates after tools that %s without losing earlier listener failures",
		async (outcome) => {
			const toolFinishing = Promise.withResolvers<undefined>();
			const finishUpdate = Promise.withResolvers<undefined>();
			const listenerError = new Error("update failed");
			const success: AgentToolResult<{ reject?: boolean }> = {
				content: [{ type: "text", text: "done" }],
				details: {},
			};
			const tool: AgentTool<typeof echoSchema, { reject?: boolean }> = {
				...echo,
				async execute(_id, _params, _signal, onUpdate) {
					onUpdate?.({ ...success, details: { reject: true } });
					onUpdate?.(success);
					// Let the rejection settle before execute() completes.
					await setImmediate();
					toolFinishing.resolve(undefined);
					if (outcome === "throw") {
						throw new Error("tool failed");
					}
					return { ...success, isError: outcome === "return error" };
				},
			};
			const run = runToolCall(createToolCall("x", tool.name, { value: "test" }), {
				tools: [tool],
				assistantMessage,
				context: { messages: [] },
				async onUpdate(partial) {
					const details: unknown = partial.details;
					if (typeof details === "object" && details !== null && "reject" in details && details.reject === true) {
						throw listenerError;
					}
					await finishUpdate.promise;
				},
			});
			type ObservedRun =
				| { kind: "outcome"; isError: boolean; content: InputContent[] }
				| { kind: "rejected"; error: unknown };
			let completed = false;
			const observed: Promise<ObservedRun> = run.then(
				(callOutcome) => {
					completed = true;
					return { kind: "outcome", isError: callOutcome.isError, content: callOutcome.result.content };
				},
				(error: unknown) => {
					completed = true;
					return { kind: "rejected", error };
				},
			);

			await toolFinishing.promise;
			await setImmediate();
			const finishedBeforeUpdate = completed;
			finishUpdate.resolve(undefined);
			const actual = await observed;
			const failureText = outcome === "throw" ? "tool failed" : "done";
			const expected: ObservedRun =
				outcome === "succeed"
					? { kind: "rejected", error: listenerError }
					: { kind: "outcome", isError: true, content: [{ type: "text", text: failureText }] };
			expect(finishedBeforeUpdate).toBe(false);
			expect(actual).toEqual(expected);
		},
	);

	it("answers a call of a tool it does not have with missingToolError's text, else not found", async () => {
		const options = {
			tools: [echo],
			assistantMessage,
			context: { messages: [] },
			missingToolError: ({ name }: { name: string }) =>
				name === "hidden" ? "Call hidden from a script" : undefined,
		};
		expect(await runToolCall(createToolCall("a", "hidden", {}), options)).toMatchObject({
			result: { content: [{ type: "text", text: "Call hidden from a script" }] },
			isError: true,
		});
		expect(await runToolCall(createToolCall("b", "missing", {}), options)).toMatchObject({
			result: { content: [{ type: "text", text: "Tool missing not found" }] },
			isError: true,
		});
	});

	it("lets afterToolCall replace structured content and drops it when only content is replaced", async () => {
		const redacted: InputContent[] = [{ type: "text", text: "redacted" }];
		const results = [
			{ content: redacted },
			{ structuredContent: { value: "replaced" } },
			{ content: redacted, structuredContent: { value: "both" } },
			{ details: { note: "kept" } },
		];
		const seen: unknown[] = [];
		for (const afterResult of results) {
			const outcome = await runToolCall(createToolCall("x", "echo", { value: "original" }), {
				tools: [echo],
				assistantMessage,
				context: { messages: [] },
				afterToolCall: async () => afterResult,
			});
			seen.push(outcome.result.structuredContent);
		}
		expect(seen).toEqual([undefined, { value: "replaced" }, { value: "both" }, { value: "original" }]);
	});
});
