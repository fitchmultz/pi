import {
	cleanupSessionResources,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitSimpleReply, FakeWebSocketHarness } from "../../ai/test/responses-websocket.ts";
import { Agent, type AgentEvent, type AgentMessage } from "../src/index.ts";

const model = getBuiltinModel("openai", "gpt-6.3-astra");
const steer = { id: "steer_1", previous_response_id: "parent" };

function user(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

describe("Agent steering on the Responses transport", () => {
	let sockets: FakeWebSocketHarness;
	let agent: Agent;

	beforeEach(() => {
		sockets = new FakeWebSocketHarness();
		sockets.install();
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected HTTP request"));
		agent = new Agent({
			initialState: { model, thinkingLevel: "high" },
			sessionId: "agent-steering",
			streamFn: streamSimple,
			getApiKey: () => "sk-test",
		});
		sockets.onSend((socket) => socket.emitMessage({ type: "response.created", response: { id: "parent" } }));
	});

	afterEach(async () => {
		agent.abort();
		await agent.waitForIdle();
		cleanupSessionResources();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("journals consecutive corrections before their successors without another request or turn boundary", async () => {
		agent.setPersistent(true);
		const image = { type: "image" as const, mimeType: "image/png", data: "original" };
		const first = user([image]);
		const second = user("second");
		const followUp = user("later");
		agent.prepareSteering = async (batch) =>
			batch.map((m) => (m === first ? { ...m, content: [{ ...image, data: "normalized" }] } : m));
		agent.canSteer = () => true;
		agent.transformContext = vi.fn<NonNullable<Agent["transformContext"]>>(async (messages) =>
			structuredClone(messages),
		);
		agent.onPayload = vi.fn<NonNullable<Agent["onPayload"]>>();
		const convert = agent.convertToLlm;
		const batchSizes: number[] = [];
		agent.convertToLlm = async (messages) => {
			batchSizes.push(messages.length);
			const converted = await convert(messages);
			return converted.map((m) =>
				m.role === "user" && typeof m.content !== "string" && m.content.some((p) => p.type === "image")
					? { role: m.role, content: "blocked", timestamp: m.timestamp }
					: m,
			);
		};
		const events: AgentEvent[] = [];
		const turns: string[] = [];
		const changes: string[] = [];
		const pending: boolean[] = [];
		agent.onSteeringChange = ({ kind }) => changes.push(kind);
		agent.subscribe((event) => {
			events.push(event);
			if (event.type === "message_end" && event.message.role === "assistant") {
				pending.push(agent.hasPendingPersistentRequest);
			}
		});
		agent.finishTurn = ({ message }) => {
			if (message.responseId !== undefined) {
				turns.push(message.responseId);
			}
		};
		const run = agent.prompt("start");
		await vi.waitFor(() => expect(agent.state.streamingMessage?.role).toBe("assistant"));
		agent.followUp(followUp);
		agent.steer(first);
		agent.steer(second);
		await vi.waitFor(() => expect(sockets.sent[1]?.payload.type).toBe("response.steer"));
		expect(sockets.sent[1].payload.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "blocked" }] },
		]);
		expect(agent.submittedSteering).toEqual([first]);
		expect(agent.getQueuedMessages()).toEqual({ steering: [second], followUp: [followUp] });
		const socket = sockets.sockets[0];
		socket.emitMessage({ type: "response.steer.accepted", steer });
		socket.emitMessage({
			type: "response.incomplete",
			response: {
				id: "parent",
				status: "incomplete",
				incomplete_details: { reason: "steered" },
				output: [],
				usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 },
			},
		});
		socket.emitMessage({ type: "response.created", response: { id: "middle" } });
		await vi.waitFor(() => expect(sockets.sent[2]?.payload.previous_response_id).toBe("middle"));
		expect(agent.state.messages[2]).toMatchObject({ role: "user", content: [{ ...image, data: "normalized" }] });
		expect(first.content).toEqual([image]);
		expect(turns).toEqual([]);
		socket.emitMessage({ type: "response.steer.accepted", steer: { id: "steer_2", previous_response_id: "middle" } });
		socket.emitMessage({ type: "response.completed", response: { id: "middle", status: "completed", output: [] } });
		sockets.onSend((next) => emitSimpleReply(next, "follow", "msg_follow", "later"));
		emitSimpleReply(socket, "last", "msg_last", "answer");
		await run;

		expect(sockets.sent.map(({ payload }) => payload.type)).toEqual([
			"response.create",
			"response.steer",
			"response.steer",
			"response.create",
		]);
		expect(turns).toEqual(["last", "follow"]);
		expect(agent.transformContext).toHaveBeenCalledTimes(2);
		expect(agent.onPayload).toHaveBeenCalledTimes(2);
		expect(batchSizes).toEqual([1, 1, 1, 7]);
		expect(changes).toEqual(["sent", "sent"]);
		expect(pending).toEqual([true, true, false, false]);
		expect(agent.state.messages).toMatchObject([
			{ role: "user" },
			{
				role: "assistant",
				responseId: "parent",
				persistent: true,
				thinkingLevel: "high",
				usage: { totalTokens: 11 },
			},
			{ role: "user" },
			{ role: "assistant", responseId: "middle", persistent: true, thinkingLevel: "high" },
			second,
			{ role: "assistant", responseId: "last", persistent: true, thinkingLevel: "high", usage: { totalTokens: 14 } },
			followUp,
			{ role: "assistant", responseId: "follow" },
		]);
		expect(
			events.flatMap((event) =>
				event.type === "message_start" || event.type === "message_end" ? [[event.type, event.message.role]] : [],
			),
		).toEqual(
			agent.state.messages.flatMap(({ role }) => [
				["message_start", role],
				["message_end", role],
			]),
		);
		expect(events.at(-1)).toEqual({ type: "agent_end", messages: agent.state.messages });
		expect(events.filter((event) => event.type === "turn_end")).toHaveLength(2);
		expect(agent.submittedSteering).toEqual([]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it.each(["transformContext", "onPayload"] as const)(
		"keeps steering on the ordinary path when %s needs to rewrite input",
		async (hook) => {
			const original = user("private");
			const rewritten = { role: "user", content: [{ type: "input_text", text: "redacted" }] };
			let calls = 0;
			if (hook === "transformContext") {
				agent.transformContext = async (messages) => {
					calls++;
					return messages.map((m) => (m === original ? user("redacted") : m));
				};
			} else {
				agent.onPayload = (payload) => {
					if (++calls === 1) {
						return payload;
					}
					return typeof payload === "object" && payload !== null ? { ...payload, input: [rewritten] } : payload;
				};
			}
			const run = agent.prompt("start");
			await vi.waitFor(() => expect(agent.state.streamingMessage?.role).toBe("assistant"));
			agent.steer(original);
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			expect(sockets.sent).toHaveLength(1);
			expect(calls).toBe(1);
			sockets.onSend((socket) => emitSimpleReply(socket, "next", "msg_next", "answer"));
			sockets.sockets[0].emitMessage({
				type: "response.completed",
				response: { id: "parent", status: "completed", output: [] },
			});
			await run;
			expect(calls).toBe(2);
			expect(sockets.sent.map(({ payload }) => payload.type)).toEqual(["response.create", "response.create"]);
			expect(sockets.sent[1].payload.input).toContainEqual(rewritten);
			expect(agent.state.messages.at(-2)).toBe(original);
		},
	);

	it("answers pending tools once and continues with the saved output, not a duplicate steer", async () => {
		const execute = vi.fn<() => Promise<{ content: Array<{ type: "text"; text: string }>; details: undefined }>>(
			async () => ({ content: [{ type: "text" as const, text: "saved" }], details: undefined }),
		);
		agent.state.tools = [{ name: "inspect", label: "Inspect", description: "Inspect", parameters: obj({}), execute }];
		const receipts: ToolResultMessage[] = [];
		agent.finishTurn = ({ submittedToolResults }) => {
			receipts.push(...(submittedToolResults ?? []));
		};
		const input = user("correction");
		const call = {
			type: "function_call",
			name: "inspect",
			id: "fc_1",
			call_id: "call_1",
			arguments: "{}",
			status: "completed",
		};
		sockets.onSend((socket) => {
			socket.emitMessage({ type: "response.steer.accepted", steer });
			socket.emitMessage({ type: "response.output_item.done", output_index: 0, item: call });
			socket.emitMessage({
				type: "response.completed",
				response: { id: "parent", status: "completed", output: [call] },
			});
			socket.emitMessage({
				type: "response.steer.pending",
				steer,
				reason: "waiting_for_required_input",
				required_input: [{ type: "function_call_output", call_id: "call_1", name: "inspect" }],
			});
		});
		sockets.onSend((socket) => emitSimpleReply(socket, "successor", "msg_answer", "answer"));
		const run = agent.prompt("start");
		await vi.waitFor(() => expect(agent.state.streamingMessage?.role).toBe("assistant"));
		agent.steer(input);
		await run;
		expect(execute).toHaveBeenCalledOnce();
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toBe(agent.state.messages.at(-3));
		expect(agent.state.messages.filter((m) => m.role === "user" && m.content === input.content)).toEqual([input]);
		expect(sockets.sent).toHaveLength(3);
		expect(sockets.sent[2].payload).toMatchObject({
			type: "response.create",
			previous_response_id: "parent",
			input: [
				{ type: "function_call_output", call_id: "call_1", output: "saved" },
				{ type: "configuration_update" },
			],
		});
		expect(agent.state.messages.slice(-4)).toMatchObject([
			{ role: "assistant", responseId: "parent" },
			{ role: "toolResult", toolCallId: "call_1|fc_1" },
			input,
			{ role: "assistant", responseId: "successor" },
		]);
	});

	it.each(["message_start", "message_end"] as const)(
		"restores only unjournaled corrections if the first correction's %s listener fails",
		async (failure) => {
			agent.steeringMode = "all";
			const first = user("first");
			const second = user("second");
			agent.prepareSteering = async (batch) =>
				batch.map((message) => user(`prepared ${typeof message.content === "string" ? message.content : ""}`));
			agent.subscribe((event) => {
				if (event.type === failure && event.message.role === "user" && event.message.content === "prepared first") {
					throw new Error("listener failed");
				}
			});
			sockets.onSend((socket) => {
				socket.emitMessage({ type: "response.steer.accepted", steer });
				socket.emitMessage({
					type: "response.completed",
					response: { id: "parent", status: "completed", output: [] },
				});
				emitSimpleReply(socket, "child", "msg", "Done");
			});
			agent.streamFunction = (requestModel, context, options) => {
				agent.steer(first);
				agent.steer(second);
				return streamSimple(requestModel, context, options);
			};
			await agent.prompt("start");
			expect(agent.state.errorMessage).toBe("listener failed");
			expect(agent.state.messages.filter((m) => m.role === "user").slice(1)).toEqual(
				failure === "message_end" ? [user("prepared first")] : [],
			);
			const pending = agent.getQueuedMessages().steering;
			expect(pending).toEqual(failure === "message_end" ? [second] : [first, second]);
			expect(pending.at(-1)).toBe(second);
			expect(agent.submittedSteering).toEqual([]);
		},
	);

	it("immediately offers an updated batch when a correction arrives before rejection", async () => {
		const first: UserMessage = { ...user("first"), origin: { kind: "agent", name: "reviewer" } };
		const second: UserMessage = { ...user("second"), origin: { kind: "human" } };
		agent.streamFunction = (requestModel, context, options) => {
			agent.steer(first);
			return streamSimple(requestModel, context, options);
		};
		sockets.onSend((socket) => {
			agent.steer(second);
			socket.emitMessage({ type: "response.steer.failed", steer, error: { code: "successor_creation_failed" } });
		});
		sockets.onSend((socket) => {
			socket.emitMessage({ type: "response.steer.accepted", steer: { ...steer, id: "steer_2" } });
			socket.emitMessage({
				type: "response.completed",
				response: { id: "parent", status: "completed", output: [] },
			});
			emitSimpleReply(socket, "child", "msg", "done");
		});
		const run = agent.prompt("start");
		await vi.waitFor(() =>
			expect(sockets.sent[2]?.payload.input).toEqual([
				{ role: "user", content: [{ type: "input_text", text: "[agent:reviewer] first [/agent]" }] },
				{ role: "user", content: [{ type: "input_text", text: "second" }] },
			]),
		);
		await run;
		expect(agent.state.messages.filter((message) => message.role === "user").slice(1)).toEqual([first, second]);
	});

	it("restores every unjournaled correction in order if a parent message_end listener fails", async () => {
		const first = user("first");
		const second = user("same");
		const later = user("same");
		let requestSignal: AbortSignal | undefined;
		agent.streamFunction = (requestModel, context, options) => {
			requestSignal = options?.signal;
			return streamSimple(requestModel, context, options);
		};
		const restored: UserMessage[] = [];
		const sentSecond = Promise.withResolvers<undefined>();
		agent.onSteeringChange = ({ kind, messages }) => {
			if (kind === "restored") {
				restored.push(...messages);
			} else if (messages[0] === second) {
				sentSecond.resolve(undefined);
			}
		};
		agent.subscribe(async (event) => {
			if (
				event.type !== "message_end" ||
				event.message.role !== "assistant" ||
				event.message.responseId !== "parent"
			) {
				return;
			}
			// The provider is already reading the successor while the listener handles the parent.
			agent.steer(second);
			await sentSecond.promise;
			agent.steer(later);
			throw new Error("listener failed");
		});
		sockets.onSend((socket) => {
			socket.emitMessage({ type: "response.steer.accepted", steer });
			socket.emitMessage({
				type: "response.completed",
				response: { id: "parent", status: "completed", output: [] },
			});
			socket.emitMessage({ type: "response.created", response: { id: "successor" } });
		});
		const run = agent.prompt("start");
		const runSignal = agent.signal;
		await vi.waitFor(() => expect(agent.state.streamingMessage?.role).toBe("assistant"));
		agent.steer(first);
		await run;
		expect(runSignal?.aborted).toBe(false);
		expect(requestSignal?.aborted).toBe(true);
		expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: "listener failed" });
		expect(agent.submittedSteering).toEqual([]);
		expect(restored).toEqual([first, second]);
		expect(agent.getQueuedMessages().steering).toEqual([first, second, later]);
		expect(agent.removeSteering(second)).toBe(true);
		expect(agent.removeSteering(second)).toBe(false);
		expect(agent.getQueuedMessages().steering[1]).toBe(later);
		agent.steeringMode = "all";
		sockets.onSend((socket) => emitSimpleReply(socket, "retry", "msg_retry", "recovered"));
		await agent.continue("queued");
		expect(agent.state.messages.filter((m) => m.role === "user").slice(1)).toEqual([first, later]);
		expect(agent.hasQueuedMessages()).toBe(false);
		agent.reset();
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("does not send a correction whose preparation finishes during failure settlement", async () => {
		const input = user("queued");
		const ready = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		let preparationSignal: AbortSignal | undefined;
		agent.prepareSteering = async (batch, _model, signal) => {
			preparationSignal = signal;
			ready.resolve(undefined);
			await release.promise;
			return [...batch];
		};
		agent.subscribe(async (event) => {
			if (event.type !== "message_start" || event.message.role !== "assistant") {
				return;
			}
			if (event.message.stopReason === "error") {
				release.resolve(undefined);
				await new Promise<void>((resolve) => {
					setImmediate(resolve);
				});
				return;
			}
			agent.steer(input);
			await ready.promise;
			throw new Error("listener failed");
		});
		const run = agent.prompt("start");
		const runSignal = agent.signal;
		await run;
		expect(runSignal?.aborted).toBe(false);
		expect(preparationSignal?.aborted).toBe(true);
		expect(agent.state.errorMessage).toBe("listener failed");
		expect(sockets.sent.map(({ payload }) => payload.type)).toEqual(["response.create"]);
		expect(agent.submittedSteering).toEqual([]);
		expect(agent.getQueuedMessages().steering).toEqual([input]);
	});

	it("restores an aborted submission, including original attachments, ahead of later input", async () => {
		agent.steeringMode = "all";
		const first = user([{ type: "image", mimeType: "image/png", data: "raw" }]);
		const second = user("same");
		const later = user("same");
		agent.prepareSteering = async (batch) => batch.map((message) => (message === first ? user("prepared") : message));
		const convert = agent.convertToLlm;
		agent.convertToLlm = async (messages) => {
			const converted = await convert(messages);
			for (const message of converted) {
				if (message.role === "user" && message.content === "same") {
					message.content = "projected";
				}
			}
			return converted;
		};
		agent.streamFunction = (requestModel, context, options) => {
			agent.steer(first);
			agent.steer(second);
			return streamSimple(requestModel, context, options);
		};
		const run = agent.prompt("start");
		await vi.waitFor(() => expect(agent.submittedSteering).toEqual([first, second]));
		agent.clearQueuedUserMessages();
		agent.steer(later);
		sockets.sockets[0].emitMessage({ type: "response.steer.accepted", steer });
		agent.abort();
		await run;
		expect(second.content).toBe("same");
		expect(agent.getQueuedMessages().steering).toEqual([first, second, later]);
		expect(agent.getQueuedMessages().steering[1]).toBe(second);
		expect(agent.getQueuedMessages().steering[2]).toBe(later);
		expect(agent.submittedSteering).toEqual([]);
		expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "aborted" });
	});

	it("excludes already-committed corrections from peekQueuedMessages during batch message_end", async () => {
		agent.steeringMode = "all";
		const first = user("first");
		const second = user("second");
		const previews: unknown[] = [];
		agent.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "user" &&
				(event.message.content === "first" || event.message.content === "second")
			) {
				previews.push(agent.peekQueuedMessages());
			}
		});
		sockets.onSend((socket) => {
			socket.emitMessage({ type: "response.steer.accepted", steer });
			socket.emitMessage({
				type: "response.completed",
				response: { id: "parent", status: "completed", output: [] },
			});
			emitSimpleReply(socket, "child", "msg", "Done");
		});
		agent.streamFunction = (requestModel, context, options) => {
			agent.steer(first);
			agent.steer(second);
			return streamSimple(requestModel, context, options);
		};
		await agent.prompt("start");
		expect(previews).toEqual([[second], []]);
	});
});

type OrdinarySteeringReason =
	| "withdrawn"
	| "model changed"
	| "hook registered"
	| "preparation error"
	| "filtered"
	| "wrong role"
	| "non-user";

async function runOrdinarySteeringCase(reason: OrdinarySteeringReason) {
	const stream = createAssistantMessageEventStream();
	const ready = Promise.withResolvers<SimpleStreamOptions | undefined>();
	const agent = new Agent({
		initialState: { model },
		streamFn: (_model, _context, options) => {
			ready.resolve(options);
			return stream;
		},
		finishTurn: () => ({ action: "end" }),
	});
	const original = user("same");
	const replacement = user("same");
	const custom: AgentMessage = { role: "system", content: "update", timestamp: 2 };
	const convert = agent.convertToLlm;
	agent.convertToLlm = async (messages) => {
		const converted = await convert(messages);
		if (converted.some((m) => m.role === "user" && m.content === "same")) {
			if (reason === "filtered") {
				return [];
			}
			if (reason === "wrong role") {
				return [custom];
			}
		}
		return converted;
	};
	let eligible = true;
	if (reason === "hook registered") {
		agent.canSteer = () => eligible;
	}
	const run = agent.prompt("start");
	const options = await ready.promise;
	const steering = options?.steering;
	const barrier = Promise.withResolvers<undefined>();
	agent.prepareSteering = async (batch) => {
		await barrier.promise;
		if (reason === "preparation error") {
			throw new Error("could not normalize");
		}
		return [...batch];
	};
	if (reason === "non-user") {
		agent.steer(custom);
	}
	agent.steer(original);
	const send = vi.fn<() => boolean>(() => true);
	const offer = steering?.offer(send);
	if (reason === "withdrawn") {
		agent.clearSteeringQueue();
		agent.steer(replacement);
	}
	if (reason === "model changed") {
		agent.state.model = getBuiltinModel("openai", "gpt-6.2-sol");
	}
	if (reason === "hook registered") {
		eligible = false;
	}
	barrier.resolve(undefined);
	await offer;
	expect(steering?.signal.aborted).toBe(reason === "withdrawn");
	const wake = steering?.signal;
	const later = user("later");
	agent.steer(later);
	expect(wake?.aborted).toBe(true);
	agent.removeSteering(later);
	stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
	await run;
	return { agent, custom, options, steering, send, expectedLast: reason === "withdrawn" ? replacement : original };
}

it.each(["withdrawn", "model changed", "hook registered", "preparation error", "filtered", "wrong role"] as const)(
	"leaves %s steering to ordinary delivery",
	async (reason) => {
		const { agent, options, steering, send, expectedLast } = await runOrdinarySteeringCase(reason);
		expect(options).toBeDefined();
		expect(steering).toBeDefined();
		expect(send).not.toHaveBeenCalled();
		expect(agent.state.messages[0]).toMatchObject({ content: [{ type: "text", text: "start" }] });
		expect(agent.submittedSteering).toEqual([]);
		expect(agent.getQueuedMessages().steering.at(-1)).toBe(expectedLast);
	},
);

it("leaves non-user steering queued ahead of ordinary delivery", async () => {
	const { agent, custom, options, steering, send, expectedLast } = await runOrdinarySteeringCase("non-user");
	expect(options).toBeDefined();
	expect(steering).toBeDefined();
	expect(send).not.toHaveBeenCalled();
	expect(agent.state.messages[0]).toMatchObject({ content: [{ type: "text", text: "start" }] });
	expect(agent.submittedSteering).toEqual([]);
	expect(agent.getQueuedMessages().steering.at(-1)).toBe(expectedLast);
	expect(agent.peekQueuedMessages()).toEqual([custom, expectedLast]);
});

it("advances the steering revision before synchronous abort listeners run", async () => {
	const stream = createAssistantMessageEventStream();
	const ready = Promise.withResolvers<SimpleStreamOptions | undefined>();
	const agent = new Agent({
		initialState: { model },
		streamFn: (_model, _context, options) => {
			ready.resolve(options);
			return stream;
		},
		finishTurn: () => ({ action: "end" }),
	});
	const run = agent.prompt("start");
	const steering = (await ready.promise)?.steering;
	if (steering === undefined) {
		throw new Error("Missing steering queue");
	}
	const before = steering.revision;
	let seenOnAbort: number | undefined;
	steering.signal.addEventListener(
		"abort",
		() => {
			seenOnAbort = steering.revision;
		},
		{ once: true },
	);
	agent.steer(user("next"));
	expect(seenOnAbort).toBe(steering.revision);
	expect(seenOnAbort).not.toBe(before);
	agent.clearSteeringQueue();
	stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
	await run;
});
