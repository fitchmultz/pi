import type { Message, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { agentLoop, runAgentLoop } from "../src/agent-loop.ts";
import type { AgentLoopConfig, AgentMessage, AgentTool } from "../src/types.ts";
import {
	collectLoopStream,
	createAssistantMessage,
	createDoneStream,
	createErrorStream,
	createLoopConfig,
	createModel,
	createNoopTool,
	createTextAssistantMessage,
	createToolCall,
	createTurnStreamFn,
	createUserMessage,
	echoSchema,
	emptySchema,
	extractUserTexts,
	isToolResultMessage,
} from "./utils/loop-fixtures.ts";

describe("finishTurn and continuation", () => {
	it("runs finishTurn after tool-result messages and before turn_end", async () => {
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: params.value }],
					details: { value: params.value },
					terminate: true,
				};
			},
		};
		const ordering: string[] = [];
		let finishToolResultCount = 0;
		let finishLastRole: string | undefined;

		await runAgentLoop(
			[createUserMessage("echo")],
			{ messages: [], tools: [tool] },
			createLoopConfig({
				finishTurn: ({ context, toolResults }) => {
					ordering.push("finishTurn");
					finishToolResultCount = toolResults.length;
					finishLastRole = context.messages.at(-1)?.role;
				},
			}),
			(event) => {
				if (event.type === "message_end") {
					ordering.push(`message_end:${event.message.role}`);
				}
				if (event.type === "turn_end") {
					ordering.push("turn_end");
				}
			},
			undefined,
			createTurnStreamFn([
				() =>
					createDoneStream(
						createAssistantMessage([createToolCall("tool-1", "echo", { value: "hello" })], "toolUse"),
						"toolUse",
					),
			]),
		);

		expect(finishToolResultCount).toBe(1);
		expect(finishLastRole).toBe("toolResult");
		expect(ordering.slice(-3)).toEqual(["message_end:toolResult", "finishTurn", "turn_end"]);
	});

	it.each(["error", "aborted"] as const)(
		"runs finishTurn for a %s assistant before turn_end without changing the hard exit",
		async (reason) => {
			const ordering: string[] = [];
			let observedStopReason: string | undefined;
			let providerCalls = 0;
			let steeringPolls = 0;
			let followUpPolls = 0;

			await runAgentLoop(
				[createUserMessage("run")],
				{ messages: [], tools: [] },
				createLoopConfig({
					finishTurn: ({ message }) => {
						observedStopReason = message.stopReason;
						ordering.push("finishTurn");
						return { action: "continue" };
					},
					getSteeringMessages: async () => {
						steeringPolls += 1;
						return [];
					},
					getFollowUpMessages: async () => {
						followUpPolls += 1;
						return [createUserMessage("queued")];
					},
				}),
				(event) => {
					if (event.type === "turn_end") {
						ordering.push("turn_end");
					}
				},
				undefined,
				createTurnStreamFn(
					[() => createErrorStream({ ...createAssistantMessage([], reason), errorMessage: reason }, reason)],
					() => {
						providerCalls += 1;
					},
				),
			);

			expect(observedStopReason).toBe(reason);
			expect(ordering).toEqual(["finishTurn", "turn_end"]);
			expect(providerCalls).toBe(1);
			expect(steeringPolls).toBe(1);
			expect(followUpPolls).toBe(0);
		},
	);

	it("action:end receives finalized turn context and skips queue polling and next-turn preparation", async () => {
		const executed: string[] = [];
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
				};
			},
		};

		let llmCalls = 0;
		let steeringPolls = 0;
		let followUpPolls = 0;
		let prepareNextTurnCalls = 0;
		let callbackMessageRole: string | undefined;
		let callbackToolResultIds: string[] = [];
		let callbackContextRoles: string[] = [];

		const { events, messages } = await collectLoopStream(
			agentLoop(
				[createUserMessage("echo something")],
				{ messages: [], tools: [tool] },
				createLoopConfig({
					finishTurn: async ({ message, toolResults, context }) => {
						callbackMessageRole = message.role;
						callbackToolResultIds = toolResults.map((toolResult) => toolResult.toolCallId);
						callbackContextRoles = context.messages.map((contextMessage) => contextMessage.role);
						return { action: "end" };
					},
					prepareNextTurn: () => {
						prepareNextTurnCalls += 1;
						return;
					},
					getSteeringMessages: async () => {
						steeringPolls += 1;
						return [];
					},
					getFollowUpMessages: async () => {
						followUpPolls += 1;
						return [createUserMessage("follow up should stay queued")];
					},
				}),
				undefined,
				createTurnStreamFn(
					[
						() =>
							createDoneStream(
								createAssistantMessage([createToolCall("tool-1", "echo", { value: "hello" })], "toolUse"),
								"toolUse",
							),
						() => createDoneStream(createTextAssistantMessage("should not run")),
					],
					() => {
						llmCalls += 1;
					},
				),
			),
		);

		expect(llmCalls).toBe(1);
		expect(executed).toEqual(["hello"]);
		expect(steeringPolls).toBe(1);
		expect(followUpPolls).toBe(0);
		expect(prepareNextTurnCalls).toBe(0);
		expect(callbackMessageRole).toBe("assistant");
		expect(callbackToolResultIds).toEqual(["tool-1"]);
		expect(callbackContextRoles).toEqual(["system", "user", "assistant", "toolResult"]);
		// The context declares no tools, so the loop announces the loadout with a system message.
		expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "toolResult"]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"tool_execution_start",
			"tool_execution_end",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
	});

	interface ContinuationCase {
		trigger: "context-only" | "tool-result" | "steering" | "follow-up";
		expectedSecondRequestUsers: readonly string[];
	}

	const continuationCases: readonly ContinuationCase[] = [
		{ trigger: "context-only", expectedSecondRequestUsers: ["run"] },
		{ trigger: "tool-result", expectedSecondRequestUsers: ["run"] },
		{ trigger: "steering", expectedSecondRequestUsers: ["run", "steering"] },
		{ trigger: "follow-up", expectedSecondRequestUsers: ["run", "follow-up"] },
	];

	it.each(continuationCases)(
		"continues once when finishTurn returns action:continue ($trigger)",
		async ({ trigger, expectedSecondRequestUsers }) => {
			const queuedMessage = createUserMessage(trigger);
			let providerCalls = 0;
			let finishCalls = 0;
			let steeringPolls = 0;
			let followUpDelivered = false;
			let secondRequestUsers: string[] = [];

			const tools = trigger === "tool-result" ? [createNoopTool()] : [];
			const firstResponse =
				trigger === "tool-result"
					? () =>
							createDoneStream(
								createAssistantMessage([createToolCall("tool-1", "noop", {})], "toolUse"),
								"toolUse",
							)
					: () => createDoneStream(createTextAssistantMessage("response 1"));

			await agentLoop(
				[createUserMessage("run")],
				{ messages: [], tools },
				createLoopConfig({
					finishTurn: () => {
						finishCalls += 1;
						return finishCalls === 1 ? { action: "continue" } : undefined;
					},
					getSteeringMessages: async () => {
						steeringPolls += 1;
						return trigger === "steering" && steeringPolls === 2 ? [queuedMessage] : [];
					},
					getFollowUpMessages: async () => {
						if (trigger !== "follow-up" || followUpDelivered) {
							return [];
						}
						followUpDelivered = true;
						return [queuedMessage];
					},
				}),
				undefined,
				createTurnStreamFn(
					[firstResponse, () => createDoneStream(createTextAssistantMessage("done"))],
					(index, ctx) => {
						providerCalls += 1;
						if (index === 1) {
							secondRequestUsers = extractUserTexts(ctx.messages);
						}
					},
				),
			).result();

			expect(providerCalls).toBe(2);
			expect(finishCalls).toBe(2);
			expect(secondRequestUsers).toEqual(expectedSecondRequestUsers);
		},
	);
});

describe("prepareRequest and prepareNextTurn", () => {
	it("prepares the initial request after pending messages and can replace request state", async () => {
		const replacementModel = createModel({ id: "replacement", name: "replacement" });
		const canonicalMessage = createUserMessage("canonical projection");
		const steeringMessage = createUserMessage("steering");
		const completedMessages: AgentMessage[] = [];
		let steeringDelivered = false;
		let prepareCalls = 0;
		let completedHadSteering = false;
		let contextHadSteering = false;
		let receivedModel: Model<string> | undefined;
		let receivedMessages: Message[] = [];
		let receivedReasoning: string | undefined;

		await runAgentLoop(
			[createUserMessage("prompt")],
			{ messages: [], tools: [] },
			createLoopConfig({
				getSteeringMessages: async () => {
					if (steeringDelivered) {
						return [];
					}
					steeringDelivered = true;
					return [steeringMessage];
				},
				prepareRequest: ({ context }) => {
					prepareCalls += 1;
					completedHadSteering = completedMessages.includes(steeringMessage);
					contextHadSteering = context.messages.includes(steeringMessage);
					return {
						context: { ...context, messages: [canonicalMessage] },
						model: replacementModel,
						thinkingLevel: "high",
					};
				},
			}),
			(event) => {
				if (event.type === "message_end") {
					completedMessages.push(event.message);
				}
			},
			undefined,
			(model, context, options) => {
				receivedModel = model;
				receivedMessages = context.messages;
				receivedReasoning = options?.reasoning;
				return createDoneStream(createTextAssistantMessage("done"));
			},
		);

		expect(prepareCalls).toBe(1);
		expect(completedHadSteering).toBe(true);
		expect(contextHadSteering).toBe(true);
		expect(receivedModel).toBe(replacementModel);
		expect(receivedMessages).toEqual([canonicalMessage]);
		expect(receivedReasoning).toBe("high");
	});

	it("does not poll steering after prepareRequest", async () => {
		const queued: AgentMessage[] = [];
		const lateSteering = createUserMessage("late steering");
		const requestIncludedSteering: boolean[] = [];
		let requestPreparations = 0;
		let steeringPolls = 0;

		await agentLoop(
			[createUserMessage("run")],
			{ messages: [], tools: [] },
			createLoopConfig({
				getSteeringMessages: async () => {
					steeringPolls += 1;
					return queued.splice(0);
				},
				prepareRequest: () => {
					requestPreparations += 1;
					if (requestPreparations === 1) {
						queued.push(lateSteering);
					}
				},
			}),
			undefined,
			(_model, context) => {
				requestIncludedSteering.push(context.messages.includes(lateSteering));
				return createDoneStream(createTextAssistantMessage("done"));
			},
		).result();

		expect(requestIncludedSteering).toEqual([false, true]);
		expect(requestPreparations).toBe(2);
		// Startup, post-turn delivery, then the final natural-stop check.
		expect(steeringPolls).toBe(3);
	});

	it("uses prepareNextTurn snapshot before continuing", async () => {
		const tool: AgentTool<typeof echoSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: `echoed: ${params.value}` }], details: { value: params.value } };
			},
		};
		let convertedSecondTurnHasUpdate = false;
		let prepareCalls = 0;
		let prepared = false;
		let llmCalls = 0;

		await collectLoopStream(
			agentLoop(
				[createUserMessage("echo something")],
				{ messages: [], tools: [tool] },
				createLoopConfig({
					prepareNextTurn: async ({ context: currentContext }) => {
						prepareCalls += 1;
						if (prepared) {
							return;
						}
						prepared = true;
						return {
							context: {
								messages: currentContext.messages.slice(),
								tools: currentContext.tools,
							},
							messages: [{ role: "system", content: "updated guidance", timestamp: 1 }],
						};
					},
				}),
				undefined,
				createTurnStreamFn(
					[
						() =>
							createDoneStream(
								createAssistantMessage([createToolCall("tool-1", "echo", { value: "hello" })], "toolUse"),
								"toolUse",
							),
						() => createDoneStream(createTextAssistantMessage("done")),
					],
					(index, ctx) => {
						llmCalls += 1;
						if (index === 1) {
							convertedSecondTurnHasUpdate = ctx.messages.some(
								(message) => message.role === "system" && message.content === "updated guidance",
							);
						}
					},
				),
			),
		);

		expect(llmCalls).toBe(2);
		expect(prepareCalls).toBe(1);
		expect(convertedSecondTurnHasUpdate).toBe(true);
	});

	interface QueuedSteeringCase {
		queuedDuring: "tool execution" | "prepareNextTurn";
		nextTurn: readonly string[];
	}

	const queuedSteeringCases: readonly QueuedSteeringCase[] = [
		{
			queuedDuring: "tool execution",
			// The completed turn's poll returns the message, so preparation is not followed by another poll.
			nextTurn: ["getSteeringMessages", "prepareNextTurn", "turn_start", "steering", "request with steering"],
		},
		{
			queuedDuring: "prepareNextTurn",
			nextTurn: [
				"getSteeringMessages",
				"prepareNextTurn",
				"getSteeringMessages",
				"turn_start",
				"steering",
				"request with steering",
			],
		},
	];

	it.each(queuedSteeringCases)(
		"polls steering queued during $queuedDuring before the next turn starts",
		async ({ queuedDuring, nextTurn }) => {
			const steering = createUserMessage("steering");
			const queued: AgentMessage[] = [];
			const tool: AgentTool<typeof emptySchema, undefined> = {
				name: "noop",
				label: "Noop",
				description: "Noop tool",
				parameters: emptySchema,
				async execute() {
					if (queuedDuring === "tool execution") {
						queued.push(steering);
					}
					return { content: [{ type: "text", text: "done" }], details: undefined };
				},
			};
			const observed: string[] = [];
			let providerCalls = 0;

			await runAgentLoop(
				[createUserMessage("run")],
				{ messages: [], tools: [tool] },
				createLoopConfig({
					prepareNextTurn: () => {
						observed.push("prepareNextTurn");
						if (queuedDuring === "prepareNextTurn" && providerCalls === 1) {
							queued.push(steering);
						}
						return;
					},
					getSteeringMessages: async () => {
						observed.push("getSteeringMessages");
						return queued.splice(0);
					},
				}),
				(event) => {
					if (event.type === "turn_start" || event.type === "turn_end") {
						observed.push(event.type);
					}
					if (event.type === "message_start" && event.message === steering) {
						observed.push("steering");
					}
				},
				undefined,
				createTurnStreamFn(
					[
						() =>
							createDoneStream(
								createAssistantMessage([createToolCall("tool-1", "noop", {})], "toolUse"),
								"toolUse",
							),
						() => createDoneStream(createTextAssistantMessage("done")),
					],
					(_index, context) => {
						providerCalls += 1;
						observed.push(context.messages.includes(steering) ? "request with steering" : "request");
					},
				),
			);

			expect(observed).toEqual([
				"turn_start",
				"getSteeringMessages",
				"request",
				"turn_end",
				...nextTurn,
				"turn_end",
				"getSteeringMessages",
			]);
		},
	);
});

describe("tool batch termination", () => {
	interface TerminationCase {
		caseName: string;
		calls: ReadonlyArray<{ id: string; value: string }>;
		terminateValues: readonly string[];
		blockValue?: string;
		blockReason?: string;
		afterTerminate?: boolean;
		expectedLlmCalls: number;
		expectedTurnEnds: number;
		expectedExecuted: readonly string[];
		expectedRoles: readonly string[];
		expectedResults: ReadonlyArray<readonly [string, boolean, string]>;
	}

	const terminationCases: readonly TerminationCase[] = [
		{
			caseName: "stops after a tool batch when every tool result sets terminate=true",
			calls: [{ id: "tool-1", value: "hello" }],
			terminateValues: ["hello"],
			expectedLlmCalls: 1,
			expectedTurnEnds: 1,
			expectedExecuted: ["hello"],
			expectedRoles: ["system", "user", "assistant", "toolResult"],
			expectedResults: [["tool-1", false, "echoed: hello"]],
		},
		{
			caseName: "stops after a blocked tool call when beforeToolCall sets terminate=true",
			calls: [{ id: "tool-1", value: "hello" }],
			terminateValues: [],
			blockValue: "hello",
			blockReason: "Blocked by policy",
			expectedLlmCalls: 1,
			expectedTurnEnds: 1,
			expectedExecuted: [],
			expectedRoles: ["system", "user", "assistant", "toolResult"],
			expectedResults: [["tool-1", true, "Blocked by policy"]],
		},
		{
			caseName: "allows afterToolCall to mark a tool batch as terminating",
			calls: [{ id: "tool-1", value: "hello" }],
			terminateValues: [],
			afterTerminate: true,
			expectedLlmCalls: 1,
			expectedTurnEnds: 1,
			expectedExecuted: ["hello"],
			expectedRoles: ["system", "user", "assistant", "toolResult"],
			expectedResults: [["tool-1", false, "echoed: hello"]],
		},
		{
			caseName: "continues after a mixed batch with one terminating blocked call",
			calls: [
				{ id: "tool-1", value: "first" },
				{ id: "tool-2", value: "second" },
			],
			terminateValues: [],
			blockValue: "first",
			blockReason: "Blocked first",
			expectedLlmCalls: 2,
			expectedTurnEnds: 2,
			expectedExecuted: ["second"],
			expectedRoles: ["system", "user", "assistant", "toolResult", "toolResult", "assistant"],
			expectedResults: [
				["tool-1", true, "Blocked first"],
				["tool-2", false, "echoed: second"],
			],
		},
		{
			caseName: "continues after parallel tool calls when not all tool results terminate",
			calls: [
				{ id: "tool-1", value: "first" },
				{ id: "tool-2", value: "second" },
			],
			terminateValues: ["first"],
			expectedLlmCalls: 2,
			expectedTurnEnds: 2,
			expectedExecuted: ["first", "second"],
			expectedRoles: ["system", "user", "assistant", "toolResult", "toolResult", "assistant"],
			expectedResults: [
				["tool-1", false, "echoed: first"],
				["tool-2", false, "echoed: second"],
			],
		},
	];

	it.each(terminationCases)(
		"$caseName",
		async ({
			calls,
			terminateValues,
			blockValue,
			blockReason,
			afterTerminate,
			expectedLlmCalls,
			expectedTurnEnds,
			expectedExecuted,
			expectedRoles,
			expectedResults,
		}) => {
			const executed: string[] = [];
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
						terminate: terminateValues.includes(params.value),
					};
				},
			};

			const configOverrides: Partial<AgentLoopConfig> = { toolExecution: "parallel" };
			if (blockValue !== undefined) {
				configOverrides.beforeToolCall = async ({ args }) => {
					if (typeof args === "object" && args !== null && "value" in args && args.value === blockValue) {
						return { block: true, reason: blockReason, terminate: true };
					}
					return;
				};
			}
			if (afterTerminate === true) {
				configOverrides.afterToolCall = async () => ({ terminate: true });
			}

			let llmCalls = 0;
			const { events, messages } = await collectLoopStream(
				agentLoop(
					[createUserMessage("echo")],
					{ messages: [], tools: [tool] },
					createLoopConfig(configOverrides),
					undefined,
					createTurnStreamFn(
						[
							() =>
								createDoneStream(
									createAssistantMessage(
										calls.map((call) => createToolCall(call.id, "echo", { value: call.value })),
										"toolUse",
									),
									"toolUse",
								),
							() => createDoneStream(createTextAssistantMessage("done")),
						],
						() => {
							llmCalls += 1;
						},
					),
				),
			);

			const observedResults = messages
				.filter(isToolResultMessage)
				.map((result) => [
					result.toolCallId,
					result.isError,
					result.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
				]);

			expect(llmCalls).toBe(expectedLlmCalls);
			expect(events.filter((event) => event.type === "turn_end")).toHaveLength(expectedTurnEnds);
			expect(executed).toEqual(expectedExecuted);
			expect(messages.map((message) => message.role)).toEqual(expectedRoles);
			expect(observedResults).toEqual(expectedResults);
		},
	);
});
