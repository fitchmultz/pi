import assert from "node:assert/strict";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSettledEvent, ExtensionAPI, InputEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	createHarness,
	getAssistantTexts,
	getMessageText,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

// Image processing omits images it cannot decode, so the fixture must be a real PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function peerReport(body: string): string {
	return `[agent:peer] ${body} [/agent]`;
}

async function createWaitingHarness(
	options: { tools?: AgentTool[]; extensionFactories?: HarnessOptions["extensionFactories"] } = {},
): Promise<{
	harness: Harness;
	releaseToolExecution: () => void;
	promptPromise: Promise<void>;
	waitForToolStart: Promise<void>;
}> {
	let releaseToolExecution: (() => void) | undefined;
	const toolRelease = new Promise<void>((resolve) => {
		releaseToolExecution = resolve;
	});
	const waitTool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for release",
		parameters: Type.Object({}),
		execute: async () => {
			await toolRelease;
			return {
				content: [{ type: "text", text: "released" }],
				details: {},
			};
		},
	};
	const harness = await createHarness({
		tools: [waitTool, ...(options.tools ?? [])],
		extensionFactories: options.extensionFactories,
	});

	const waitForToolStart = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") {
				unsubscribe();
				resolve();
			}
		});
	});

	return {
		harness,
		releaseToolExecution: () => releaseToolExecution?.(),
		promptPromise: harness.session.prompt("start"),
		waitForToolStart,
	};
}

describe("AgentSession queue characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("dispatches extension commands immediately when prompted while idle", async () => {
		const commandRuns: Array<{ args: string; origin: unknown }> = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args, ctx) => {
							commandRuns.push({ args, origin: ctx.inputOrigin });
						},
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("/testcmd hello world");
		await harness.session.runPromptCommand("/testcmd from client", { origin: { kind: "client" } });

		expect(commandRuns).toEqual([
			{ args: "hello world", origin: { kind: "human" } },
			{ args: "from client", origin: { kind: "client" } },
		]);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.messages).toEqual([]);
	});

	it("reports a started extension prompt before the provider responds and isolates observer errors", async () => {
		let api!: ExtensionAPI;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					api = pi;
				},
			],
		});
		harnesses.push(harness);
		const events: string[] = [];
		const observed = Promise.withResolvers<undefined>();
		harness.session.extensionRunner.onError(({ error }) => events.push(error));
		harness.setResponses([
			() => {
				events.push("provider");
				return fauxAssistantMessage("done");
			},
		]);
		api.sendUserMessage("start", {
			onResult: (value) => {
				events.push(value);
				observed.resolve(undefined);
				throw new Error("observer failed");
			},
		});
		await observed.promise;
		await harness.session.waitForIdle();
		expect(events[0]).toBe("started");
		expect(events).toContain("observer failed");
		expect(events).toContain("provider");
		expect(getAssistantTexts(harness)).toEqual(["done"]);
	});

	it("distinguishes handled input from a rejected extension prompt and still reports the error", async () => {
		let api!: ExtensionAPI;
		const harness = await createHarness({
			withConfiguredAuth: false,
			extensionFactories: [
				(pi) => {
					api = pi;
					pi.on("input", ({ text }) => (text === "consume" ? { action: "handled" } : { action: "continue" }));
				},
			],
		});
		harnesses.push(harness);
		const errors: string[] = [];
		harness.session.extensionRunner.onError(({ event }) => errors.push(event));
		const send = (text: string) =>
			new Promise<string>((onResult) => {
				api.sendUserMessage(text, { onResult });
			});
		expect(await send("consume")).toBe("handled");
		expect(await send("no auth")).toBe("rejected");
		expect(errors).toEqual(["send_user_message"]);
		expect(getUserTexts(harness)).toEqual([]);
	});

	it("reports a compaction queue receipt once even when the later dispatch is handled", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => {
						pi.sendUserMessage("queued", { deliverAs: "followUp", onResult: (value) => events.push(value) });
						return {
							compaction: {
								summary: "summary",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
								details: {},
							},
						};
					});
					pi.on("input", ({ source }) => {
						if (source === "extension") {
							events.push("dispatch");
							return { action: "handled" };
						}
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await harness.session.compact();
		await harness.session.waitForIdle();
		expect(events).toEqual(["queued", "dispatch"]);
	});

	it("reports deferred submissions at dispatch, including a rejection after settlement", async () => {
		const results: string[] = [];
		let sent = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", () => {
						if (sent) {
							return;
						}
						sent = true;
						pi.sendUserMessage("next", { onResult: (value) => results.push(value) });
						pi.sendUserMessage("last", { onResult: (value) => results.push(value) });
					});
					pi.on("input", ({ text }) => {
						if (text === "last") {
							harness.session.workingSessionGate.closeTurnAdmission();
						}
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await harness.session.prompt("start");
		expect(getUserTexts(harness)).toEqual(["start", "next"]);
		expect(results).toEqual(["started", "rejected"]);
	});

	it("reports queued once during preparation even if a queue listener fails after submission", async () => {
		const results: string[] = [];
		const errors: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => {
						pi.sendUserMessage("steer", { deliverAs: "steer", onResult: (value) => results.push(value) });
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.extensionRunner.onError(({ error }) => errors.push(error));
		harness.session.subscribe((event) => {
			if (event.type === "queue_update" && event.steering.length > 0) {
				throw new Error("queue listener failed");
			}
		});
		harness.setResponses([fauxAssistantMessage("reply")]);
		await harness.session.prompt("start");
		expect(getUserTexts(harness)).toEqual(["start", "steer"]);
		expect(errors).toEqual(["queue listener failed"]);
		expect(results).toEqual(["queued"]);
	});

	it("attributes an extension send by its loaded source and steers by default (PIF-494)", async () => {
		let extensionApi!: ExtensionAPI;
		const inputEvents: InputEvent[] = [];
		const waiting = await createWaitingHarness({
			extensionFactories: [
				{
					name: "build-reporter",
					factory: (pi) => {
						extensionApi = pi;
						pi.on("input", (event) => {
							inputEvents.push(event);
						});
					},
				},
			],
		});
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const inputs = context.messages.filter((message) => message.role === "user").map(getMessageText);
				expect(inputs.slice(-2)).toEqual([
					"[extension:build-reporter] steer now [/extension]",
					"[extension:build-reporter] build report [/extension]",
				]);
				return fauxAssistantMessage("saw steer");
			},
		]);

		await waitForToolStart;
		const result = Promise.withResolvers<string>();
		try {
			extensionApi.sendUserMessage("steer now", { onResult: result.resolve });
			expect(await result.promise).toBe("queued");
			expect(inputEvents.at(-1)).toMatchObject({
				source: "extension",
				streamingBehavior: "steer",
				origin: { kind: "extension", name: "build-reporter" },
			});
			const rejected = Promise.withResolvers<string>();
			extensionApi.sendUserMessage("idle only", { rejectWhenBusy: true, onResult: rejected.resolve });
			expect(await rejected.promise).toBe("rejected");
			extensionApi.sendMessage({ customType: "build-complete", content: "build report", display: true });
		} finally {
			releaseToolExecution();
			await promptPromise;
		}

		expect(getUserTexts(harness)).toEqual(["start", "steer now"]);
		expect(getAssistantTexts(harness)).toContain("saw steer");
	});

	it("delivers follow-up messages only after the current run finishes", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		const assistantSeenBeforeFollowUp: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				assistantSeenBeforeFollowUp.push(
					...context.messages
						.filter((message) => message.role === "assistant")
						.map((message) =>
							message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n"),
						),
				);
				return fauxAssistantMessage("follow-up response");
			},
		]);

		await waitForToolStart;
		await harness.session.followUp("after current run");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "after current run"]);
		expect(assistantSeenBeforeFollowUp).toContain("");
		expect(getAssistantTexts(harness)).toContain("follow-up response");
	});

	// Regression test for #8718.
	it("runs direct steering and follow-up messages through input handlers", async () => {
		const inputEvents: Array<Pick<InputEvent, "text" | "source" | "streamingBehavior">> = [];
		const waiting = await createWaitingHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						inputEvents.push({
							text: event.text,
							source: event.source,
							streamingBehavior: event.streamingBehavior,
						});
						if (event.text.startsWith("handle")) {
							return { action: "handled" };
						}
						return { action: "transform", text: `transformed: ${event.text}` };
					});
				},
			],
		});
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("followed up"),
		]);

		await waitForToolStart;
		inputEvents.length = 0;
		try {
			await harness.session.steer("steer me", undefined, { source: "rpc" });
			await harness.session.steer("handle steer", undefined, { source: "rpc" });
			await harness.session.followUp("follow me", undefined, { source: "rpc" });
			await harness.session.followUp("handle follow", undefined, { source: "rpc" });

			expect(inputEvents).toEqual([
				{ text: "steer me", source: "rpc", streamingBehavior: "steer" },
				{ text: "handle steer", source: "rpc", streamingBehavior: "steer" },
				{ text: "follow me", source: "rpc", streamingBehavior: "followUp" },
				{ text: "handle follow", source: "rpc", streamingBehavior: "followUp" },
			]);
			expect(harness.session.getSteeringMessages()).toEqual(["transformed: steer me"]);
			expect(harness.session.getFollowUpMessages()).toEqual(["transformed: follow me"]);
		} finally {
			releaseToolExecution();
		}
		await promptPromise;
	});

	it("delivers multiple steering messages in order in one-at-a-time mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setSteeringMode("one-at-a-time");

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("handled steer 1"),
			fauxAssistantMessage("handled steer 2"),
		]);

		await waitForToolStart;
		await harness.session.steer("steer 1");
		await harness.session.steer("steer 2");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "steer 1", "steer 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "handled steer 1", "handled steer 2"]);
	});

	it("delivers multiple follow-up messages in order in one-at-a-time mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			fauxAssistantMessage("handled follow-up 1"),
			fauxAssistantMessage("handled follow-up 2"),
		]);

		await waitForToolStart;
		await harness.session.followUp("follow-up 1");
		await harness.session.followUp("follow-up 2");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "follow-up 1", "follow-up 2"]);
		expect(getAssistantTexts(harness)).toEqual([
			"",
			"original turn complete",
			"handled follow-up 1",
			"handled follow-up 2",
		]);
	});

	it("delivers a mixed FIFO steering batch with model-only attribution by default (PIF-494)", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let batchedUserMessages: string[] = [];
		const direct = "[agent:reviewer] is text I typed";
		const report = "  Review complete.\n";

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				batchedUserMessages = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				return fauxAssistantMessage("batched steer response");
			},
		]);

		await waitForToolStart;
		try {
			await harness.session.prompt(direct);
			await harness.session.sendCustomMessage({
				customType: "review-result",
				content: report,
				display: true,
				origin: { kind: "agent", name: "reviewer" },
			});
			await harness.session.prompt("Job finished", { origin: { kind: "job", name: "test" } });
		} finally {
			releaseToolExecution();
			await promptPromise;
		}

		expect(batchedUserMessages).toEqual([
			"start",
			direct,
			expect.stringMatching(/\[agent:reviewer\][\s\S]* {2}Review complete\.\n[\s\S]*\[\/agent\]/),
			expect.stringMatching(/\[job:test\][\s\S]*Job finished[\s\S]*\[\/job\]/),
		]);
		expect(getAssistantTexts(harness)).toEqual(["", "batched steer response"]);
		expect(
			harness.session.messages
				.filter((message) => message.role === "user" || message.role === "custom")
				.map((message) => [getMessageText(message), message.origin]),
		).toEqual([
			["start", { kind: "human" }],
			[direct, { kind: "human" }],
			[report, { kind: "agent", name: "reviewer" }],
			["Job finished", { kind: "job", name: "test" }],
		]);
	});

	it("delivers all follow-up messages in one batch in all mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setFollowUpMode("all");
		let batchedUserMessages: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			(context) => {
				batchedUserMessages = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				return fauxAssistantMessage("batched follow-up response");
			},
		]);

		await waitForToolStart;
		await harness.session.followUp("follow-up 1");
		await harness.session.followUp("follow-up 2");
		releaseToolExecution();
		await promptPromise;

		expect(batchedUserMessages).toEqual(["start", "follow-up 1", "follow-up 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "original turn complete", "batched follow-up response"]);
	});

	it("clears only human-origin input when taking queued prompts back to the editor (PIF-494)", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
		harnesses.push(harness);
		const { session } = harness;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("followed up"),
		]);
		const automation = { origin: { kind: "automation", name: "scheduler" } } as const;
		await waitForToolStart;
		try {
			await session.steer("edit this");
			await session.steer("scheduled correction", undefined, automation);
			await session.followUp("edit this too");
			await session.followUp("scheduled follow-up", undefined, automation);
			expect(session.clearQueue("user")).toEqual({ steering: ["edit this"], followUp: ["edit this too"] });
		} finally {
			releaseToolExecution();
			await promptPromise;
		}
		expect(getUserTexts(harness)).toEqual(["start", "scheduled correction", "scheduled follow-up"]);
	});

	it.each(["all", "one-at-a-time"] as const)(
		"keeps retained steers ahead of a new custom wake after Stop (%s, PIF-494)",
		async (mode) => {
			const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
			harnesses.push(harness);
			const { session } = harness;
			session.setSteeringMode(mode);
			const requests: string[][] = [];
			const recordRequest: FauxResponseStep = (context) => {
				requests.push(context.messages.filter((message) => message.role === "user").map(getMessageText));
				return fauxAssistantMessage("handled peer reports");
			};
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				...Array.from({ length: mode === "all" ? 1 : 3 }, () => recordRequest),
			]);
			const send = (content: string) =>
				session.sendCustomMessage(
					{ customType: "peer-report", content, display: true, origin: { kind: "agent", name: "peer" } },
					{ triggerTurn: true },
				);
			await waitForToolStart;
			await send("first");
			await send("second");
			const stopped = session.abort();
			releaseToolExecution();
			await promptPromise;
			await stopped;
			expect(harness.faux.state.callCount).toBe(1);
			expect(session.agent.getQueuedMessages().steering.map(getMessageText)).toEqual(["first", "second"]);

			await send("fresh");

			expect(requests).toEqual(
				mode === "all"
					? [["start", peerReport("first"), peerReport("second"), peerReport("fresh")]]
					: [
							["start", peerReport("first")],
							["start", peerReport("first"), peerReport("second")],
							["start", peerReport("first"), peerReport("second"), peerReport("fresh")],
						],
			);
		},
	);

	it.each([false, true])(
		"keeps a fresh explicit follow-up behind retained input after Stop (steer present: %s, PIF-494)",
		async (withSteer) => {
			const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", (event) => {
							if (event.messageType !== "custom") {
								return;
							}
							return {
								message: { customType: "startup-context", content: "fresh run context", display: false },
							};
						});
					},
				],
			});
			harnesses.push(harness);
			const { session } = harness;
			session.setFollowUpMode("one-at-a-time");
			const requests: string[][] = [];
			const recordRequest: FauxResponseStep = (context) => {
				requests.push(context.messages.filter((message) => message.role === "user").map(getMessageText));
				return fauxAssistantMessage("handled peer report");
			};
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				...Array.from({ length: withSteer ? 3 : 2 }, () => recordRequest),
			]);
			const send = (content: string, deliverAs: "steer" | "followUp") =>
				session.sendCustomMessage(
					{ customType: "peer-report", content, display: true, origin: { kind: "agent", name: "peer" } },
					{ triggerTurn: true, deliverAs },
				);
			await waitForToolStart;
			if (withSteer) {
				await send("correction", "steer");
			}
			await send("older follow-up", "followUp");
			const stopped = session.abort();
			releaseToolExecution();
			await promptPromise;
			await stopped;
			expect(harness.faux.state.callCount).toBe(1);

			await send("new follow-up", "followUp");

			const prefix = [
				"start",
				"[extension] fresh run context [/extension]",
				...(withSteer ? [peerReport("correction")] : []),
			];
			expect(requests).toEqual([
				...(withSteer ? [prefix] : []),
				[...prefix, peerReport("older follow-up")],
				[...prefix, peerReport("older follow-up"), peerReport("new follow-up")],
			]);
		},
	);

	it.each(["steer", "followUp"] as const)(
		"does not keep a rejected custom %s wake in the queue (PIF-494)",
		async (deliverAs) => {
			let failWake = false;
			const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", (event) => {
							if (failWake && event.messageType === "custom") {
								throw new Error("custom wake preparation failed");
							}
						});
					},
				],
			});
			harnesses.push(harness);
			const { session } = harness;
			await session.bindExtensions({
				onError: ({ error }) => {
					throw new Error(error);
				},
			});
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("handled peer reports"),
				fauxAssistantMessage("handled another report"),
			]);
			const send = () =>
				session.sendCustomMessage(
					{
						customType: "peer-report",
						content: "same report",
						display: true,
						origin: { kind: "agent", name: "peer" },
					},
					{ triggerTurn: true, deliverAs },
				);
			await waitForToolStart;
			await send();
			const stopped = session.abort();
			releaseToolExecution();
			await promptPromise;
			await stopped;
			const lane = deliverAs === "steer" ? "steering" : "followUp";
			const retained = session.agent.getQueuedMessages()[lane];
			expect(retained).toHaveLength(1);

			failWake = true;
			await expect(send()).rejects.toThrow("custom wake preparation failed");
			expect(harness.faux.state.callCount).toBe(1);
			expect(session.agent.getQueuedMessages()[lane]).toHaveLength(1);
			expect(session.agent.getQueuedMessages()[lane][0]).toBe(retained[0]);

			failWake = false;
			await send();
			expect(session.messages.filter((message) => message.role === "custom").map(getMessageText)).toEqual([
				"same report",
				"same report",
			]);
		},
	);

	it("queues custom messages with deliverAs steer while streaming", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawCustomMessage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some(
							(part) => part.type === "text" && part.text === "[extension] steer custom [/extension]",
						),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "steer custom", display: true, details: { value: 1 } },
			{ deliverAs: "steer" },
		);
		releaseToolExecution();
		await promptPromise;

		expect(sawCustomMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "queue-test"),
		).toBe(true);
	});

	it("queues custom messages with deliverAs followUp while streaming", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawCustomMessage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some(
							(part) => part.type === "text" && part.text === "[extension] follow-up custom [/extension]",
						),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "follow-up custom", display: true, details: { value: 1 } },
			{ deliverAs: "followUp" },
		);
		releaseToolExecution();
		await promptPromise;

		expect(sawCustomMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "queue-test"),
		).toBe(true);
	});

	it("injects nextTurn custom messages into the next prompt", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let sawCustomMessage = false;

		await harness.session.sendCustomMessage(
			{ customType: "next-turn", content: "carry this", display: true, details: {} },
			{ deliverAs: "nextTurn" },
		);

		harness.setResponses([
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some(
							(part) => part.type === "text" && part.text === "[extension] carry this [/extension]",
						),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("normal prompt");

		expect(sawCustomMessage).toBe(true);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"custom",
			"assistant",
		]);
	});

	it("updates pendingMessageCount and removes queued text before message_start is emitted", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		const countsAtQueuedMessageStart: number[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		harness.session.subscribe((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				getMessageText(event.message) === "queued"
			) {
				countsAtQueuedMessageStart.push(harness.session.pendingMessageCount);
			}
		});

		await waitForToolStart;
		await harness.session.steer("queued");
		expect(harness.session.pendingMessageCount).toBe(1);
		releaseToolExecution();
		await promptPromise;

		expect(countsAtQueuedMessageStart).toEqual([0]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("removes an image-only steering message after delivery", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawImage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const user = [...context.messages].reverse().find((message) => message.role === "user");
				sawImage =
					user?.role === "user" &&
					typeof user.content !== "string" &&
					user.content.some((part) => part.type === "image");
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.steer("", [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }]);
		expect(harness.session.pendingMessageCount).toBe(1);
		releaseToolExecution();
		await promptPromise;

		expect(sawImage).toBe(true);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("keeps audio in order when editing and delivering queued prompts", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
		harnesses.push(harness);
		const audio = { type: "audio" as const, data: "YXVk", mimeType: "audio/wav" };
		const image = { type: "image" as const, mimeType: "image/png", data: TINY_PNG_BASE64 };
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("done"),
		]);
		await waitForToolStart;
		await harness.session.prompt("listen", { attachments: [image, audio], streamingBehavior: "steer" });
		await harness.session.followUp("", [audio]);
		const pending = harness.session.getQueuedUserPrompts();
		harness.session.clearQueue("user");
		await harness.session.steer("edited", pending.steering[0].attachments);
		await harness.session.followUp("", pending.followUp[0].attachments);
		releaseToolExecution();
		await promptPromise;

		expect(pending).toStrictEqual({
			steering: [{ text: "listen", attachments: [image, audio], origin: { kind: "human" } }],
			followUp: [{ text: "", attachments: [audio], origin: { kind: "human" } }],
		});
		expect(harness.session.messages.filter((m) => m.role === "user").slice(-2)).toMatchObject([
			{ content: [{ type: "text", text: "edited" }, { type: "image" }, audio] },
			{ content: [{ type: "text", text: "" }, audio] },
		]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("throws when queueing an extension command with steer", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async () => {},
					});
				},
			],
		});
		harnesses.push(harness);

		await expect(harness.session.steer("/testcmd queued")).rejects.toThrow(
			'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.',
		);
	});

	it("throws when queueing an extension command with followUp", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async () => {},
					});
				},
			],
		});
		harnesses.push(harness);

		await expect(harness.session.followUp("/testcmd queued")).rejects.toThrow(
			'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.',
		);
	});

	it("delivers follow-ups queued during agent_end", async () => {
		let sent = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("agent_end", async () => {
						if (sent) {
							return;
						}
						sent = true;
						pi.sendUserMessage("conflict report", { deliverAs: "followUp" });
					});
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("reply"), fauxAssistantMessage("follow-up reply")]);

		await harness.session.prompt("hello");
		await harness.session.agent.waitForIdle();

		expect(getUserTexts(harness)).toEqual(["hello", "conflict report"]);
	});

	it.each(["during request preparation", "after turn_end observers"] as const)(
		"reports the retained queues when Stop happens %s",
		async (boundary) => {
			const retained = boundary === "during request preparation";
			const turns: string[][] = [];
			const settled: AgentSettledEvent[] = [];
			let api!: ExtensionAPI;
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						api = pi;
						pi.on("turn_end", (event) => {
							turns.push(event.context.pendingMessages.map(getMessageText));
						});
						// A later settled handler still sees the queue as it was before notification.
						pi.on("agent_settled", () => {
							harness.session.clearQueue();
						});
						pi.on("agent_settled", (event) => {
							settled.push(event);
						});
					},
				],
			});
			harnesses.push(harness);
			const { session } = harness;
			session.setSteeringMode("one-at-a-time");
			let stop: Promise<void> | undefined;
			let waitingSteering: string[] | undefined;
			if (retained) {
				const prepare = session.agent.prepareNextTurnWithContext;
				session.agent.prepareNextTurnWithContext = async (...args) => {
					waitingSteering = session.agent.getQueuedMessages().steering.map(getMessageText);
					session.clearQueue("user");
					stop = session.abort();
					return prepare?.(...args);
				};
			} else {
				session.subscribe((event) => {
					// Public turn_end runs after all extension turn_end handlers.
					if (event.type !== "turn_end") {
						return;
					}
					session.clearQueue();
					stop = session.abort();
				});
			}
			harness.setResponses([
				() => {
					for (const deliverAs of ["steer", "followUp"] as const) {
						for (const index of [1, 2]) {
							const id = `${deliverAs} ${index}`;
							api.sendMessage(
								{ customType: "report", content: id, display: false, details: { id } },
								{ triggerTurn: true, deliverAs },
							);
						}
					}
					return fauxAssistantMessage("first reply");
				},
				fauxAssistantMessage("must not run"),
			]);

			await session.prompt("start");
			await stop;

			expect(turns).toEqual([["steer 1"]]);
			expect(waitingSteering).toEqual(retained ? ["steer 2"] : undefined);
			expect(harness.getPendingResponseCount()).toBe(1);
			const expected = retained ? ["steer 1", "steer 2", "followUp 1", "followUp 2"] : [];
			expect(settled).toEqual([
				{
					type: "agent_settled",
					aborted: true,
					pendingCustomMessages: expected.map((id) => ({ customType: "report", details: { id } })),
				},
			]);
			expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
		},
	);

	it("reports held custom input outside the ordinary queues when manual compaction interrupts a run", async () => {
		const settled: AgentSettledEvent[] = [];
		let compaction: ReturnType<Harness["session"]["compact"]> | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("message_end", ({ message }) => {
						if (message.role !== "assistant" || compaction) {
							return;
						}
						// Compaction aborts the foreground first and holds new custom input before its hooks fire.
						compaction = harness.session.compact();
						void compaction.catch(() => {});
						pi.sendMessage(
							{ customType: "report", content: "compaction", details: { id: "compaction" }, display: false },
							{ triggerTurn: true, deliverAs: "steer" },
						);
						pi.sendMessage(
							{ customType: "report", content: "next", details: { id: "next" }, display: false },
							{ triggerTurn: false, deliverAs: "nextTurn" },
						);
					});
					pi.on("agent_settled", (event) => {
						settled.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("interrupted"), fauxAssistantMessage("reports handled")]);

		await harness.session.prompt("start");
		await expect(compaction).rejects.toThrow("Nothing to compact");
		await harness.session.waitForSettled();

		expect(settled).toEqual([
			{
				type: "agent_settled",
				aborted: true,
				pendingCustomMessages: [
					{ customType: "report", details: { id: "compaction" } },
					{ customType: "report", details: { id: "next" } },
				],
			},
			{ type: "agent_settled", aborted: false },
		]);
		expect(getAssistantTexts(harness)).toEqual(["interrupted", "reports handled"]);
	});

	it("reports deferred custom wakes that a stopped sibling has not handed off", async () => {
		const started = Promise.withResolvers<undefined>();
		const pending: AgentSettledEvent["pendingCustomMessages"][] = [];
		let first = true;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					const send = (id: string) =>
						pi.sendMessage(
							{ customType: "report", content: id, details: { id }, display: false },
							{ triggerTurn: true },
						);
					pi.on("agent_settled", (event) => {
						if (first) {
							first = false;
							send("first wake");
							send("second wake");
						} else if (event.aborted) {
							pending.push(event.pendingCustomMessages);
						}
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("initial"),
			async (_context, { signal } = {}) => {
				started.resolve(undefined);
				if (signal && !signal.aborted) {
					await new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => resolve(), { once: true });
					});
				}
				return fauxAssistantMessage("", { stopReason: "aborted" });
			},
			fauxAssistantMessage("resumed"),
		]);

		const turn = harness.session.prompt("start");
		await started.promise;
		await harness.session.abort();
		await turn;

		expect(pending).toEqual([[{ customType: "report", details: { id: "second wake" } }]]);
		expect(harness.session.messages.filter((message) => message.role === "custom").map(getMessageText)).toEqual([
			"first wake",
			"second wake",
		]);
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.session.hasPendingMessages).toBe(false);
	});

	it.each([
		{ mode: "steer", options: { triggerTurn: true, deliverAs: "steer" as const }, responses: 2 },
		{ mode: "followUp", options: { triggerTurn: true, deliverAs: "followUp" as const }, responses: 3 },
		{ mode: "context-only", options: { triggerTurn: false }, responses: 2 },
	])(
		"reports ctx.hasPendingMessages() for extension-queued $mode custom messages until drained",
		async ({ options, responses }) => {
			let api: ExtensionAPI | undefined;
			const waiting = await createWaitingHarness({
				extensionFactories: [
					(pi) => {
						api = pi;
					},
				],
			});
			const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
			harnesses.push(harness);

			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				...Array.from({ length: responses - 1 }, (_, i) => fauxAssistantMessage(`done-${i + 1}`)),
			]);

			await waitForToolStart;
			const ctx = harness.session.extensionRunner.createContext();
			expect(ctx.hasPendingMessages()).toBe(false);
			expect(harness.session.hasPendingMessages).toBe(false);

			assert(api, "Expected the extension to load");
			api.sendMessage({ customType: "ext-queued", content: "queued custom", display: false }, options);
			expect(ctx.hasPendingMessages()).toBe(true);
			expect(harness.session.hasPendingMessages).toBe(true);

			releaseToolExecution();
			await promptPromise;

			expect(ctx.hasPendingMessages()).toBe(false);
			expect(harness.session.hasPendingMessages).toBe(false);
		},
	);
});
