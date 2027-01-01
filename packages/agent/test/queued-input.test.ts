import { describe, expect, it } from "vitest";
import { Agent } from "../src/agent.ts";
import { runAgentLoop } from "../src/agent-loop.ts";
import type { AgentMessage } from "../src/types.ts";
import {
	createAssistantMessage,
	createDoneStream,
	createLoopConfig,
	createNoopTool,
	createTextAssistantMessage,
	createToolCall,
	createTurnStreamFn,
	createUserMessage,
	extractUserTexts,
	identityConverter,
} from "./utils/loop-fixtures.ts";

describe("queued request input (PSA-330)", () => {
	it("clears matching user prompts without removing nonhuman input or changing its queue", () => {
		const report = { ...createUserMessage("reviewed"), origin: { kind: "agent" } } as const;
		const human = { ...createUserMessage("change direction"), origin: { kind: "human" } } as const;
		const job = { ...createUserMessage("checked"), origin: { kind: "job" } } as const;
		const agent = new Agent({ streamFn: createTurnStreamFn([]) });
		agent.steer(report);
		agent.steer(human);
		agent.steer(job);
		agent.followUp(human);
		agent.followUp(report);

		agent.clearQueuedUserMessages((message) => message.origin?.kind === "human");
		expect(agent.getQueuedMessages()).toEqual({ steering: [report, job], followUp: [report] });

		agent.clearQueuedUserMessages();
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("does not poll queues or prepare a new turn after an awaited turn_end stops the run", async () => {
		const controller = new AbortController();
		const calls: string[] = [];
		const messages = await runAgentLoop(
			[createUserMessage("start")],
			{ messages: [] },
			createLoopConfig({
				getSteeringMessages: async () => {
					calls.push("steering poll");
					return [];
				},
				getFollowUpMessages: async () => {
					calls.push("follow-up poll");
					return [];
				},
				prepareNextTurn: (): undefined => {
					calls.push("next-turn preparation");
				},
			}),
			async (event) => {
				if (event.type === "turn_end") {
					await Promise.resolve();
					controller.abort();
				}
			},
			controller.signal,
			createTurnStreamFn([() => createDoneStream(createTextAssistantMessage("done"))], () =>
				calls.push("provider request"),
			),
		);
		expect(calls).toEqual(["steering poll", "provider request"]);
		expect(extractUserTexts(identityConverter(messages))).toEqual(["start"]);
	});

	it("returns a stopped selection ahead of newer input without journaling or dispatching it", async () => {
		const selected = createUserMessage("selected");
		const later = createUserMessage("later");
		const requests: string[][] = [];
		const entered = Promise.withResolvers<null>();
		const release = Promise.withResolvers<null>();
		const agent = new Agent({
			steeringMode: "all",
			prepareNextTurn: async (): Promise<undefined> => {
				entered.resolve(null);
				await release.promise;
			},
			streamFn: createTurnStreamFn([() => createDoneStream(createTextAssistantMessage("done"))], (_index, context) =>
				requests.push(extractUserTexts(context.messages)),
			),
		});
		const unsubscribe = agent.subscribe((event) => {
			if (event.type === "turn_end") {
				agent.steer(selected);
			}
		});
		const run = agent.prompt(createUserMessage("start"));
		await entered.promise;
		expect(agent.getQueuedMessages().steering).toEqual([]);
		expect(agent.peekPendingRequestInput()).toEqual([selected]);
		agent.steer(later);
		unsubscribe();
		agent.abort();
		release.resolve(null);
		await run;
		expect(agent.state.isStreaming).toBe(false);
		expect(requests).toEqual([["start"]]);
		expect(extractUserTexts(identityConverter(agent.state.messages))).toEqual(["start"]);
		expect(agent.getQueuedMessages().steering).toEqual([selected, later]);

		await agent.continue("queued");
		expect(requests).toEqual([["start"], ["start", "selected", "later"]]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("returns a selected follow-up if queued startup stops without journaling it", async () => {
		const selected = createUserMessage("selected follow-up");
		const later = createUserMessage("later follow-up");
		const requests: string[][] = [];
		const agent = new Agent({
			streamFn: createTurnStreamFn([() => createDoneStream(createTextAssistantMessage("done"))], (_index, context) =>
				requests.push(extractUserTexts(context.messages)),
			),
		});
		agent.followUp(selected);
		const unsubscribe = agent.subscribe(async (event) => {
			if (event.type !== "agent_start") {
				return;
			}
			await Promise.resolve();
			agent.followUp(later);
			agent.abort();
		});
		await agent.continue("queued");
		unsubscribe();
		expect(requests).toEqual([]);
		expect(extractUserTexts(identityConverter(agent.state.messages))).toEqual([]);
		expect(agent.getQueuedMessages().followUp).toEqual([selected, later]);

		await agent.continue("queued");
		expect(requests).toEqual([["selected follow-up"], ["selected follow-up", "later follow-up"]]);
	});

	it("does not add a second input to the occupied one-at-a-time slot at queued startup", async () => {
		const selected = createUserMessage("follow-up");
		const late = createUserMessage("late steering");
		const requests: string[][] = [];
		let preview: readonly AgentMessage[] | undefined;
		const agent = new Agent({
			steeringMode: "one-at-a-time",
			streamFn: createTurnStreamFn([() => createDoneStream(createTextAssistantMessage("done"))], (_index, context) =>
				requests.push(extractUserTexts(context.messages)),
			),
		});
		agent.followUp(selected);
		agent.subscribe(async (event) => {
			if (event.type !== "agent_start") {
				return;
			}
			await Promise.resolve();
			agent.steer(late);
			preview = agent.peekPendingRequestInput();
		});
		await agent.continue("queued");
		expect(preview).toEqual([selected]);
		expect(requests).toEqual([["follow-up"], ["follow-up", "late steering"]]);
	});

	it("sends all default steering in FIFO order on a tool continuation, including late steering", async () => {
		const tool = createNoopTool();
		const response = createAssistantMessage([createToolCall("1", tool.name, {})], "toolUse");
		const report = {
			...createUserMessage("Review finished"),
			origin: { kind: "agent", name: "reviewer" },
		} as const;
		const human = {
			...createUserMessage("Continue"),
			origin: { kind: "human" },
		} as const;
		const completion = {
			...createUserMessage("Check finished"),
			origin: { kind: "job" },
		} as const;
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: {
				tools: [
					{
						...tool,
						execute: (id) => {
							agent.steer(report);
							agent.steer(human);
							return tool.execute(id, {});
						},
					},
				],
			},
			streamFn: createTurnStreamFn(
				[() => createDoneStream(response, "toolUse"), () => createDoneStream(createTextAssistantMessage("done"))],
				(_index, context) => requests.push(extractUserTexts(context.messages)),
			),
		});
		agent.subscribe(async (event) => {
			if (event.type === "turn_start" && requests.length === 1) {
				await Promise.resolve();
				agent.steer(completion);
			}
		});
		await agent.prompt(createUserMessage("start"));
		expect(requests).toEqual([
			["start"],
			["start", "[agent:reviewer] Review finished [/agent]", "Continue", "[job] Check finished [/job]"],
		]);
		expect(agent.state.messages.filter((message) => message.role === "user").slice(1)).toEqual([
			report,
			human,
			completion,
		]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("only returns unjournaled input if Stop interrupts selected message application", async () => {
		const first = createUserMessage("journaled");
		const second = createUserMessage("interrupted");
		const third = createUserMessage("later");
		const requests: string[][] = [];
		const agent = new Agent({
			steeringMode: "all",
			streamFn: createTurnStreamFn([() => createDoneStream(createTextAssistantMessage("done"))], (_index, context) =>
				requests.push(extractUserTexts(context.messages)),
			),
		});
		agent.steer(first);
		agent.steer(second);
		const unsubscribe = agent.subscribe(async (event) => {
			if (event.type !== "message_start" || event.message !== first) {
				return;
			}
			await Promise.resolve();
			agent.steer(third);
			agent.abort();
		});
		await agent.continue("queued");
		unsubscribe();
		expect(requests).toEqual([]);
		expect(extractUserTexts(identityConverter(agent.state.messages))).toEqual(["journaled"]);
		expect(agent.getQueuedMessages().steering).toEqual([second, third]);

		await agent.continue("queued");
		expect(requests).toEqual([["journaled", "interrupted", "later"]]);
	});

	it("finishes an already-started turn when Stop prevents provider dispatch", async () => {
		const events: string[] = [];
		const agent = new Agent({
			prepareRequest: async (_request, signal) => {
				await Promise.resolve();
				agent.abort();
				signal?.throwIfAborted();
			},
			finishTurn: ({ message }) => {
				events.push(`finish:${message.stopReason}`);
			},
			streamFn: createTurnStreamFn([() => createDoneStream(createTextAssistantMessage("done"))], () =>
				events.push("provider request"),
			),
		});
		agent.subscribe((event) => {
			if (event.type === "turn_start" || event.type === "turn_end" || event.type === "agent_end") {
				events.push(event.type);
			}
		});
		await agent.prompt(createUserMessage("start"));
		expect(events).toEqual(["turn_start", "finish:aborted", "turn_end", "agent_end"]);
		expect(extractUserTexts(identityConverter(agent.state.messages))).toEqual(["start"]);
	});

	it.each(["tool execution", "turn_end"] as const)(
		"settles Stop during %s without dispatching the queued input",
		async (phase) => {
			const events: string[] = [];
			const steering = createUserMessage("queued steering");
			const followUp = createUserMessage("queued follow-up");
			const tool = createNoopTool();
			const response = createAssistantMessage([createToolCall("1", tool.name, {})], "toolUse");
			const agent = new Agent({
				initialState: {
					tools: [
						{
							...tool,
							execute: async (id) => {
								agent.steer(steering);
								agent.followUp(followUp);
								if (phase === "tool execution") {
									agent.abort();
								}
								return tool.execute(id, {});
							},
						},
					],
				},
				prepareNextTurn: (): undefined => {
					events.push("prepare next turn");
				},
				prepareRequest: () => {
					events.push("prepare request");
				},
				finishTurn: ({ message }) => {
					events.push(`finish:${message.stopReason}`);
				},
				streamFn: createTurnStreamFn([() => createDoneStream(response, "toolUse")], () => events.push("request")),
			});
			agent.subscribe(async (event) => {
				if (event.type === "turn_start" || event.type === "agent_end") {
					events.push(event.type);
				} else if (event.type === "message_end" && event.message.role === "toolResult") {
					events.push("tool result");
				} else if (event.type === "turn_end" && event.message.role === "assistant") {
					events.push(`turn_end:${event.message.stopReason}`);
					if (phase === "turn_end") {
						await Promise.resolve();
						agent.abort();
					}
				}
			});
			await agent.prompt(createUserMessage("start"));
			expect(events).toEqual([
				"turn_start",
				"prepare request",
				"request",
				"tool result",
				"finish:toolUse",
				"turn_end:toolUse",
				...(phase === "tool execution" ? ["turn_start", "finish:aborted", "turn_end:aborted"] : []),
				"agent_end",
			]);
			expect(agent.getQueuedMessages()).toEqual({ steering: [steering], followUp: [followUp] });
			expect(extractUserTexts(identityConverter(agent.state.messages))).toEqual(["start"]);
		},
	);

	it.each(["all", "one-at-a-time"] as const)("stages then closes request admission in %s mode", async (mode) => {
		const selected = createUserMessage("first correction");
		const late = createUserMessage("late correction");
		const next = createUserMessage("next turn");
		const requests: string[][] = [];
		const admissions: {
			prepared: readonly AgentMessage[];
			repeated: readonly AgentMessage[];
			preview: readonly AgentMessage[] | undefined;
			lateStillQueued: boolean;
			admitted: readonly AgentMessage[];
		}[] = [];
		const agent = new Agent({
			steeringMode: mode,
			prepareRequest: async () => {
				if (requests.length !== 0) {
					return;
				}
				agent.steer(selected);
				const prepared = await agent.preparePendingRequestSteering();
				const repeated = await agent.preparePendingRequestSteering();
				const preview = agent.peekPendingRequestInput();
				const admission = agent.admitPendingRequestSteering();
				const lateStillQueued = agent.getQueuedMessages().steering.includes(late);
				admissions.push({ prepared, repeated, preview, lateStillQueued, admitted: await admission });
			},
			streamFn: createTurnStreamFn([() => createDoneStream(createTextAssistantMessage("done"))], (_index, context) =>
				requests.push(extractUserTexts(context.messages)),
			),
		});
		agent.subscribe(async (event) => {
			if (event.type !== "message_start") {
				return;
			}
			if (event.message === selected) {
				await Promise.resolve();
				agent.steer(late);
			}
			if (event.message === late) {
				agent.steer(next);
			}
		});
		await agent.prompt(createUserMessage("start"));
		expect(admissions).toEqual([
			{
				prepared: [selected],
				repeated: [],
				preview: mode === "all" ? [late] : [],
				lateStillQueued: mode === "one-at-a-time",
				admitted: mode === "all" ? [late] : [],
			},
		]);
		expect(requests).toEqual([
			...(mode === "one-at-a-time" ? [["start", "first correction"]] : []),
			["start", "first correction", "late correction"],
			["start", "first correction", "late correction", "next turn"],
		]);
	});
});
