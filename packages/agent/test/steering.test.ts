import {
	cleanupSessionResources,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitSimpleReply, FakeWebSocketHarness } from "../../ai/test/responses-websocket.ts";
import { Agent, type AgentEvent, type AgentMessage } from "../src/index.ts";

const model = getModel("openai", "gpt-6.3-astra");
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
		agent.transformContext = async (messages) => structuredClone(messages);
		const convert = agent.convertToLlm;
		agent.convertToLlm = async (messages) =>
			(await convert(messages)).map((m) =>
				m.role === "user" && typeof m.content !== "string" && m.content.some((p) => p.type === "image")
					? { ...m, content: "blocked" }
					: m,
			);
		const events: AgentEvent[] = [];
		const turns: string[] = [];
		const changes: string[] = [];
		const pending: boolean[] = [];
		agent.onSteeringChange = ({ kind }) => changes.push(kind);
		agent.subscribe((event) => {
			events.push(event);
			if (event.type === "message_end" && event.message.role === "assistant")
				pending.push(agent.hasPendingPersistentRequest);
		});
		agent.finishTurn = ({ message }) => {
			turns.push(message.responseId!);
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

	it("answers pending tools once and continues with the saved output, not a duplicate steer", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "saved" }], details: undefined }));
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

	it("restores an aborted submission, including original attachments, ahead of later input", async () => {
		agent.steeringMode = "all";
		const first = user([{ type: "image", mimeType: "image/png", data: "raw" }]);
		const second = user("same");
		const later = user("same");
		agent.prepareSteering = async (batch) => batch.map((message) => (message === first ? user("prepared") : message));
		agent.transformContext = async (messages) => {
			for (const message of messages) {
				if (message.role === "user" && message.content === "same") message.content = "projected";
			}
			return messages;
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
});

it.each(["withdrawn", "model changed", "preparation error", "prefix changed", "filtered", "non-user"] as const)(
	"leaves %s steering to ordinary delivery",
	async (reason) => {
		const stream = createAssistantMessageEventStream();
		const ready = Promise.withResolvers<SimpleStreamOptions>();
		const agent = new Agent({
			initialState: { model },
			streamFn: (_model, _context, options) => {
				ready.resolve(options!);
				return stream;
			},
			finishTurn: () => ({ action: "end" }),
			transformContext: async (messages) => {
				if (messages.length > 1 && reason === "prefix changed" && messages[0].role === "user")
					messages[0].content = "changed";
				if (reason === "filtered") return messages.slice(0, 1);
				return messages;
			},
		});
		const run = agent.prompt("start");
		const { steering } = await ready.promise;
		const original = user("same");
		const replacement = user("same");
		const barrier = Promise.withResolvers<void>();
		agent.prepareSteering = async (batch) => {
			await barrier.promise;
			if (reason === "preparation error") throw new Error("could not normalize");
			return [...batch];
		};
		const custom: AgentMessage = { role: "system", content: "update", timestamp: 2 };
		if (reason === "non-user") agent.steer(custom);
		agent.steer(original);
		const send = vi.fn(() => true);
		const offer = steering?.offer(send);
		if (reason === "withdrawn") {
			agent.clearSteeringQueue();
			agent.steer(replacement);
		}
		if (reason === "model changed") agent.state.model = getModel("openai", "gpt-6.2-sol");
		barrier.resolve();
		await offer;
		stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
		await run;
		expect(steering).toBeDefined();
		expect(send).not.toHaveBeenCalled();
		expect(agent.state.messages[0]).toMatchObject({ content: [{ type: "text", text: "start" }] });
		expect(agent.submittedSteering).toEqual([]);
		expect(agent.getQueuedMessages().steering.at(-1)).toBe(reason === "withdrawn" ? replacement : original);
		if (reason === "non-user") expect(agent.peekQueuedMessages()).toEqual([custom]);
	},
);
