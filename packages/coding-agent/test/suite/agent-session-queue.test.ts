import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSettledEvent, ExtensionAPI, InputEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, getMessageText, getUserTexts, type Harness } from "./harness.ts";

// Image processing omits images it cannot decode, so the fixture must be a real PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

async function createWaitingHarness(
	options: {
		tools?: AgentTool[];
		extensionFactories?: Harness["session"]["extensionRunner"] extends never
			? never
			: Array<(pi: ExtensionAPI) => void>;
	} = {},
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
		const commandRuns: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							commandRuns.push(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("/testcmd hello world");

		expect(commandRuns).toEqual(["hello world"]);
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
		const observed = Promise.withResolvers<void>();
		harness.session.extensionRunner.onError(({ error }) => events.push(error));
		harness.setResponses([
			() => {
				events.push("provider");
				return fauxAssistantMessage("done");
			},
		]);
		const result = api.sendUserMessage("start", {
			onResult: (value) => {
				events.push(value);
				observed.resolve();
				throw new Error("observer failed");
			},
		});
		expect(result).toBeUndefined();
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
		const send = (text: string) => new Promise<string>((onResult) => api.sendUserMessage(text, { onResult }));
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
						if (sent) return;
						sent = true;
						pi.sendUserMessage("next", { onResult: (value) => results.push(value) });
						pi.sendUserMessage("last", { onResult: (value) => results.push(value) });
					});
					pi.on("input", ({ text }) => {
						if (text === "last") harness.session.workingSessionGate.closeTurnAdmission();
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
			if (event.type === "queue_update" && event.steering.length) throw new Error("queue listener failed");
		});
		harness.setResponses([fauxAssistantMessage("reply")]);
		await harness.session.prompt("start");
		expect(getUserTexts(harness)).toEqual(["start", "steer"]);
		expect(errors).toEqual(["queue listener failed"]);
		expect(results).toEqual(["queued"]);
	});

	it("delivers extension-origin steering messages before the next LLM call", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const waiting = await createWaitingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const sawSteer = context.messages.some(
					(message) => message.role === "user" && getMessageText(message) === "steer now",
				);
				return fauxAssistantMessage(sawSteer ? "saw steer" : "missing steer");
			},
		]);

		await waitForToolStart;
		const results: string[] = [];
		extensionApi?.sendUserMessage("steer now", { deliverAs: "steer", onResult: (value) => results.push(value) });
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "steer now"]);
		expect(getAssistantTexts(harness)).toContain("saw steer");
		expect(results).toEqual(["queued"]);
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
						if (event.text.startsWith("handle")) return { action: "handled" };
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

	it("delivers all steering messages in one batch in all mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setSteeringMode("all");
		let batchedUserMessages: string[] = [];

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
		await harness.session.steer("steer 1");
		await harness.session.steer("steer 2");
		releaseToolExecution();
		await promptPromise;

		expect(batchedUserMessages).toEqual(["start", "steer 1", "steer 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "batched steer response"]);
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
						message.content.some((part) => part.type === "text" && part.text === "steer custom"),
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
						message.content.some((part) => part.type === "text" && part.text === "follow-up custom"),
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
						message.content.some((part) => part.type === "text" && part.text === "carry this"),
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
			steering: [{ text: "listen", attachments: [image, audio] }],
			followUp: [{ text: "", attachments: [audio] }],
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
						if (sent) return;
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
				settings: { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" },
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
					if (event.type !== "turn_end") return;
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
						if (message.role !== "assistant" || compaction) return;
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
		const started = Promise.withResolvers<void>();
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
				started.resolve();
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

			api!.sendMessage({ customType: "ext-queued", content: "queued custom", display: false }, options);
			expect(ctx.hasPendingMessages()).toBe(true);
			expect(harness.session.hasPendingMessages).toBe(true);

			releaseToolExecution();
			await promptPromise;

			expect(ctx.hasPendingMessages()).toBe(false);
			expect(harness.session.hasPendingMessages).toBe(false);
		},
	);
});
