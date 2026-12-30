import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/api/openai-responses.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessageEvent, Message, Model, SimpleStreamOptions, UserMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { emitSimpleReply, type FakeSocketControl, FakeWebSocketHarness } from "./responses-websocket.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-6.3-astra",
	name: "Astra",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text", "image", "document"],
	cost: { input: 2, output: 15, cacheRead: 0.1, cacheWrite: 2.5 },
	contextWindow: 272000,
	maxTokens: 128000,
	compat: { supportsMidConvoSystemMessages: true, supportsMidConvoEffort: true, supportsPersistentMode: true },
};
const prompt: UserMessage = { role: "user", content: "Start", timestamp: 1 };
const update: UserMessage = { role: "user", content: "Change direction", timestamp: 2 };
const steerInput = [{ role: "user", content: [{ type: "input_text", text: update.content }] }];
const steer = { id: "steer_1", previous_response_id: "parent" };
const accepted = { type: "response.steer.accepted", steer };
const failed = {
	type: "response.steer.failed",
	steer: { ...steer, input: steerInput },
	error: { code: "successor_creation_failed" },
};
const call = {
	type: "function_call",
	name: "inspect",
	id: "fc_1",
	call_id: "call_1",
	arguments: '{ "x": 1 }',
	status: "completed",
};
const result: Message = {
	role: "toolResult",
	toolCallId: "call_1|fc_1",
	toolName: "inspect",
	content: [{ type: "text", text: "saved" }],
	timestamp: 3,
	isError: false,
};
const pending = {
	type: "response.steer.pending",
	steer,
	reason: "waiting_for_required_input",
	required_input: [{ type: "function_call_output", call_id: "call_1", name: "inspect" }],
};

function eventType(event: unknown): string | undefined {
	return typeof event === "object" && event !== null && "type" in event && typeof event.type === "string"
		? event.type
		: undefined;
}

function queue(...batches: UserMessage[][]) {
	const restore = vi.fn<() => void>();
	const steering: NonNullable<SimpleStreamOptions["steering"]> = {
		get signal() {
			return batches.length > 0 ? AbortSignal.abort() : new AbortController().signal;
		},
		async offer(send) {
			const batch = batches[0];
			if (
				send(batch, () => {
					batches.unshift(batch);
					restore();
				})
			) {
				batches.shift();
			}
		},
	};
	return { steering, batches, restore };
}

function request(messages: Message[], options?: SimpleStreamOptions) {
	return streamSimple(model, normalizeContext({ messages }), {
		apiKey: "sk-test",
		sessionId: "steering",
		reasoning: "medium",
		timeoutMs: 300,
		...options,
	});
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>) {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) {
		events.push(event);
	}
	return events;
}

function created(socket: FakeSocketControl, id = "parent") {
	socket.emitMessage({ type: "response.created", response: { id } });
}

function complete(socket: FakeSocketControl, id: string, output: object[], interrupted = false) {
	for (const [output_index, item] of output.entries()) {
		socket.emitMessage({ type: "response.output_item.done", output_index, item });
	}
	const status = interrupted ? "incomplete" : "completed";
	socket.emitMessage({
		type: `response.${status}`,
		response: {
			id,
			status,
			output,
			...(interrupted ? { incomplete_details: { reason: "steered" } } : {}),
			usage: { input_tokens: 14, output_tokens: 3, total_tokens: 17 },
		},
	});
}

describe("Responses WebSocket steering", () => {
	let harness: FakeWebSocketHarness;

	beforeEach(() => {
		harness = new FakeWebSocketHarness();
		harness.install();
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected HTTP request"));
	});
	afterEach(() => {
		cleanupSessionResources();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("commits batches on automatic successor creation only, with independent responses and one terminal result", async () => {
		const first = [update];
		const second: UserMessage[] = [
			{ ...update, content: "Now finish" },
			{ ...update, content: "Just one word" },
		];
		const { steering, restore } = queue(first, second);
		const raw: string[] = [];
		const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "signed" };
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [], true);
			created(socket, "child");
		});
		harness.onSend((socket) => {
			socket.emitMessage({ ...accepted, steer: { id: "steer_2", previous_response_id: "child" } });
			complete(socket, "child", [reasoning]);
			emitSimpleReply(socket, "last", "msg_last", "Done");
		});
		const stream = request([prompt], {
			steering,
			onProviderStreamEvent(event) {
				const type = eventType(event);
				if (type !== undefined) {
					raw.push(type);
				}
			},
		});
		const events = await collectEvents(stream);
		const last = await stream.result();
		expect(last.stopReason, last.errorMessage).toBe("stop");
		expect(events.map((e) => e.type)).toEqual([
			"start",
			"steered",
			"thinking_start",
			"thinking_end",
			"steered",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		const boundaries = events.filter((e) => e.type === "steered");
		expect(boundaries[0].input).toBe(first);
		expect(boundaries[1].input).toBe(second);
		expect(boundaries[0].message).toMatchObject({
			responseId: "parent",
			rawStopReason: "incomplete.steered",
			stopReason: "stop",
			usage: { totalTokens: 17 },
			content: [],
		});
		expect(boundaries[0].partial).toBe(boundaries[1].message);
		expect(boundaries[1].message).toMatchObject({
			responseId: "child",
			rawStopReason: "completed",
			usage: { totalTokens: 17 },
			content: [{ type: "thinking" }],
		});
		expect(boundaries[1].partial).toBe(last);
		expect(last).toMatchObject({
			responseId: "last",
			usage: { totalTokens: 14 },
			content: [{ type: "text", text: "Done" }],
		});
		expect(raw.slice(0, 4)).toEqual([
			"response.created",
			"response.steer.accepted",
			"response.incomplete",
			"response.created",
		]);
		expect(restore).not.toHaveBeenCalled();
		expect(harness.sent[1].payload).toEqual({
			type: "response.steer",
			previous_response_id: "parent",
			input: steerInput,
		});
		expect(harness.sent[2].payload).toMatchObject({ type: "response.steer", previous_response_id: "child" });
		const history = [prompt, boundaries[0].message, ...first, boundaries[1].message, ...second, last, prompt];
		harness.onSend((socket) => emitSimpleReply(socket, "next", "msg_next", "Next"));
		await request(history).result();
		expect(harness.sent[3].payload).toMatchObject({
			previous_response_id: "last",
			input: [{ role: "user" }, { type: "configuration_update" }],
		});
		cleanupSessionResources();
		harness.onSend((socket) => emitSimpleReply(socket, "replay", "msg_replay", "Replay"));
		await request(history).result();
		expect(harness.sent[4].payload.input).toMatchObject([
			{ role: "user" },
			{ type: "configuration_update" },
			...steerInput,
			reasoning,
			{ role: "user" },
			{ role: "user" },
			{ id: "msg_last" },
			{ role: "user" },
			{ type: "configuration_update" },
		]);
	});

	it("steers on Cloudflare's default BYOK socket without adding a provider credential", async () => {
		const { steering, restore } = queue([update]);
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [], true);
			emitSimpleReply(socket, "child", "msg_child", "Updated");
		});
		const stream = streamSimple(
			{ ...model, provider: "cloudflare-ai-gateway", baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/gw/openai" },
			normalizeContext({ messages: [prompt] }),
			{
				headers: {
					Authorization: null,
					"cf-aig-authorization": "Bearer gateway-token",
					"cf-aig-byok-alias": "default",
				},
				steering,
				timeoutMs: 300,
			},
		);
		const events = await collectEvents(stream);
		expect(await stream.result()).toMatchObject({ stopReason: "stop", responseId: "child" });
		expect(events.find((event) => event.type === "steered")?.input).toEqual([update]);
		expect(harness.sockets).toHaveLength(1);
		const [socket] = harness.sockets;
		expect(socket.url).toBe("wss://gateway.ai.cloudflare.com/v1/acc/gw/openai/responses");
		expect(socket.headers["cf-aig-authorization"]).toBe("Bearer gateway-token");
		expect(socket.headers.authorization).toBeUndefined();
		expect(socket.headers["cf-aig-byok-alias"]).toBeUndefined();
		expect(harness.sent.map(({ payload }) => payload)).toMatchObject([
			{ type: "response.create", model: model.id },
			{ type: "response.steer", previous_response_id: "parent", input: steerInput },
		]);
		expect(restore).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("commits an identified successor even if its acceptance notification was missed", async () => {
		const { steering, restore } = queue([update]);
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			complete(socket, "parent", [], true);
			socket.emitMessage({ type: "response.created", response: { id: "child", previous_response_id: "parent" } });
			complete(socket, "child", []);
		});
		const stream = request([prompt], { steering });
		expect((await collectEvents(stream)).map((e) => e.type)).toEqual(["start", "steered", "done"]);
		expect((await stream.result()).responseId).toBe("child");
		expect(restore).not.toHaveBeenCalled();
	});

	it("steers during live output with inline media and keeps the hosted clock on replay", async () => {
		const batch: UserMessage[] = [
			{
				role: "user",
				timestamp: 3,
				content: [
					{ type: "text", text: "Compare" },
					{ type: "image", data: "YQ==", mimeType: "image/png" },
					{ type: "document", data: "Yg==", mimeType: "application/pdf", filename: "two.pdf" },
				],
			},
		];
		const wake = new AbortController();
		const { steering, restore } = queue(batch);
		const deadline = {
			type: "reasoning_deadline",
			id: "rd_1",
			reason: "activated",
			deadline: "2026-12-18T00:00:00Z",
		};
		harness.onSend((socket) => {
			created(socket);
			socket.emitMessage({ type: "response.output_item.done", output_index: 0, item: deadline });
		});
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			socket.emitMessage({
				type: "response.incomplete",
				response: {
					id: "parent",
					status: "incomplete",
					incomplete_details: { reason: "steered" },
					output: [deadline],
				},
			});
			emitSimpleReply(socket, "child", "msg_child", "Done");
		});
		const stream = request([prompt], {
			persistent: true,
			steering: {
				get signal() {
					return wake.signal.aborted ? steering.signal : wake.signal;
				},
				offer: (send) => steering.offer(send),
			},
			onProviderStreamEvent(event) {
				if (eventType(event) === "response.output_item.done") {
					wake.abort();
				}
			},
		});
		const events = await collectEvents(stream);
		const steered = events.find((e) => e.type === "steered");
		if (!steered) {
			throw new Error("Expected steered event");
		}
		const parent = steered.message;
		const child = await stream.result();
		expect(restore).not.toHaveBeenCalled();
		expect(parent.persistentDeadline?.deadline).toBe(deadline.deadline);
		expect(child.providerThinkingLevel).toBe("persistent");
		expect(child.persistentDeadline).toBeUndefined();
		expect(harness.sent[1].payload.input).toMatchObject([
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Compare" },
					{ type: "input_image", image_url: "data:image/png;base64,YQ==" },
					{ type: "input_file", file_data: "data:application/pdf;base64,Yg==" },
				],
			},
		]);
		harness.onSend((socket) => emitSimpleReply(socket, "next", "msg_next", "OK"));
		await request([prompt, parent, ...batch, child, prompt], { persistent: true }).result();
		expect(harness.sent[2].payload).toMatchObject({ previous_response_id: "child", input: [{ role: "user" }] });
	});

	async function runUncommittedFailure(
		failure: "rejected" | "accepted then failed" | "late failure" | "disconnected" | "timeout",
	) {
		const { steering, restore, batches } = queue([update]);
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			if (failure === "rejected") {
				socket.emitMessage({ ...failed, steer: { previous_response_id: "parent", input: steerInput } });
			}
			if (failure === "accepted then failed") {
				socket.emitMessage(accepted);
			}
			complete(socket, "parent", [], failure === "accepted then failed");
			if (failure === "late failure") {
				socket.emitMessage(accepted);
			}
			if (failure === "accepted then failed" || failure === "late failure") {
				socket.emitMessage(failed);
			}
			if (failure === "disconnected") {
				socket.emitClose(1006);
			}
		});
		const response = await request([prompt], { steering, timeoutMs: 30 }).result();
		return { response, restore, batches };
	}

	it.each(["rejected", "accepted then failed", "late failure"] as const)(
		"restores uncommitted input once on %s without discarding a finished parent",
		async (failure) => {
			const { response, restore, batches } = await runUncommittedFailure(failure);
			expect(response.stopReason, response.errorMessage).toBe("stop");
			expect(restore).toHaveBeenCalledTimes(1);
			expect(batches).toEqual([[update]]);
			expect(harness.sent).toHaveLength(2);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it.each(["disconnected", "timeout"] as const)(
		"restores uncommitted input once and closes socket on %s without discarding a finished parent",
		async (failure) => {
			const { response, restore, batches } = await runUncommittedFailure(failure);
			expect(response.stopReason, response.errorMessage).toBe("stop");
			expect(restore).toHaveBeenCalledTimes(1);
			expect(batches).toEqual([[update]]);
			expect(harness.sent).toHaveLength(2);
			expect(fetch).not.toHaveBeenCalled();
			expect(harness.sockets[0].closed).toBe(true);
		},
	);

	it.each(["abort", "disconnect", "after commit"] as const)(
		"settles reservation on %s mid-generation",
		async (failure) => {
			const { steering, restore } = queue([update]);
			const controller = new AbortController();
			harness.onSend((socket) => created(socket));
			harness.onSend((socket) => {
				socket.emitMessage(accepted);
				if (failure === "after commit") {
					complete(socket, "parent", [], true);
					created(socket, "child");
				}
				if (failure === "abort") {
					controller.abort();
				} else {
					socket.emitClose(1006);
				}
			});
			const stream = request([prompt], { steering, signal: controller.signal });
			const events = await collectEvents(stream);
			expect((await stream.result()).stopReason).toBe(failure === "abort" ? "aborted" : "error");
			expect(events.filter((e) => e.type === "steered")).toHaveLength(failure === "after commit" ? 1 : 0);
			expect(restore).toHaveBeenCalledTimes(failure === "after commit" ? 0 : 1);
			expect(harness.sockets[0].closed).toBe(true);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("reconciles pending steering and saved tool results: matching", async () => {
		const { steering, restore } = queue([update]);
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [call]);
			socket.emitMessage(pending);
		});
		const parent = await request([prompt], { steering }).result();
		expect(parent.stopReason, parent.errorMessage).toBe("toolUse");
		expect(restore).toHaveBeenCalledTimes(1);
		const history = [prompt, parent, result, update];
		harness.onSend((socket) => emitSimpleReply(socket, "child", "msg_child", "Done"));
		const child = await request(history, { serviceTier: "priority" }).result();
		expect(child.stopReason, child.errorMessage).toBe("stop");
		const frame = harness.sent[2];
		expect(frame.payload.type).toBe("response.create");
		expect(frame.socketId).toBe(harness.sent[0].socketId);
		expect(frame.payload).toMatchObject({
			service_tier: "priority",
			previous_response_id: "parent",
			input: [
				{ type: "function_call_output", call_id: "call_1", output: "saved" },
				{ type: "configuration_update" },
			],
		});
		harness.onSend((socket) => emitSimpleReply(socket, "delta", "msg_delta", "Next"));
		await request([...history, child, prompt], { serviceTier: "priority" }).result();
		expect(harness.sent[3].payload.previous_response_id).toBe("child");
		cleanupSessionResources();
		harness.onSend((socket) => emitSimpleReply(socket, "replay", "msg_replay", "Replay"));
		await request([...history, child, prompt]).result();
		expect(harness.sent[4].payload.input).toMatchObject([
			{ role: "user" },
			{ type: "configuration_update" },
			call,
			...steerInput,
			{ type: "function_call_output", call_id: "call_1", output: "saved" },
			{ type: "configuration_update" },
			{ id: "msg_child" },
			{ role: "user" },
			{ type: "configuration_update" },
		]);
	});

	it("reconciles pending steering and saved tool results: withdrawn", async () => {
		const { steering, restore } = queue([update]);
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [call]);
			socket.emitMessage(pending);
		});
		const parent = await request([prompt], { steering }).result();
		expect(parent.stopReason, parent.errorMessage).toBe("toolUse");
		expect(restore).toHaveBeenCalledTimes(1);
		const history = [prompt, parent, result];
		harness.onSend((socket) => emitSimpleReply(socket, "child", "msg_child", "Done"));
		const child = await request(history, { serviceTier: "priority" }).result();
		expect(child.stopReason, child.errorMessage).toBe("stop");
		const frame = harness.sent[2];
		expect(frame.payload.type).toBe("response.create");
		expect(frame.payload.previous_response_id).toBeUndefined();
		expect(frame.payload.input).not.toContainEqual(steerInput[0]);
	});

	it("reconciles pending steering and saved tool results: late rejection", async () => {
		const { steering, restore } = queue([update]);
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [call]);
			socket.emitMessage(pending);
		});
		const parent = await request([prompt], { steering }).result();
		expect(parent.stopReason, parent.errorMessage).toBe("toolUse");
		expect(restore).toHaveBeenCalledTimes(1);
		harness.sockets[0].emitMessage(failed);
		const history = [prompt, parent, result, update];
		harness.onSend((socket) => emitSimpleReply(socket, "child", "msg_child", "Done"));
		const child = await request(history, { serviceTier: "priority" }).result();
		expect(child.stopReason, child.errorMessage).toBe("stop");
		const frame = harness.sent[2];
		expect(frame.payload.type).toBe("response.create");
		expect(frame.payload.input).toContainEqual(steerInput[0]);
	});

	it("IMP-131: retries on a fresh WebSocket when pending steering fails before continuation", async () => {
		const { steering } = queue([update]);
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [call]);
			socket.emitMessage(pending);
		});
		const parent = await request([prompt], { steering }).result();
		expect(parent.stopReason, parent.errorMessage).toBe("toolUse");

		harness.onSend((socket) => socket.emitMessage(failed));
		harness.onSend((socket) => emitSimpleReply(socket, "child", "msg_child", "Done"));
		const child = await request([prompt, parent, result, update]).result();
		expect(child.stopReason, child.errorMessage).toBe("stop");
		expect(fetch).not.toHaveBeenCalled();
		expect(harness.sent[2].socketId).toBe(harness.sent[0].socketId);
		expect(harness.sent[2].payload.previous_response_id).toBe("parent");
		expect(harness.sent[3].socketId).not.toBe(harness.sent[2].socketId);
		expect(harness.sent[3].payload.previous_response_id).toBeUndefined();
		expect(harness.sent[3].payload.input).toContainEqual(steerInput[0]);
	});

	it.each(["missing result", "lost socket"] as const)(
		"reconciles pending steering and saved tool results: %s",
		async (scenario) => {
			const { steering, restore } = queue([update]);
			harness.onSend((socket) => created(socket));
			harness.onSend((socket) => {
				socket.emitMessage(accepted);
				complete(socket, "parent", [call]);
				socket.emitMessage(pending);
			});
			const parent = await request([prompt], { steering }).result();
			expect(parent.stopReason, parent.errorMessage).toBe("toolUse");
			expect(restore).toHaveBeenCalledTimes(1);
			if (scenario === "lost socket") {
				harness.sockets[0].emitClose(1006);
			}
			const history = [prompt, parent, ...(scenario === "missing result" ? [] : [result]), update];
			harness.onSend((socket) => emitSimpleReply(socket, "child", "msg_child", "Done"));
			const child = await request(history, { serviceTier: "priority" }).result();
			expect(child.stopReason, child.errorMessage).toBe("stop");
			const frame = harness.sent[2];
			expect(frame.payload.type).toBe("response.create");
			expect(frame.payload.previous_response_id).toBeUndefined();
			expect(frame.payload.input).toContainEqual(steerInput[0]);
		},
	);

	it.each(["empty", "refused", "rejected", "failed"])("listens for a fresh offer after %s", async (failure) => {
		const wake = new AbortController();
		const initial = AbortSignal.abort();
		let attempts = 0;
		const restore = vi.fn<() => void>();
		harness.onSend((socket) => created(socket));
		if (failure === "failed") {
			harness.onSend((socket) => socket.emitMessage(failed));
		}
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [], true);
			emitSimpleReply(socket, "child", "msg", "ok");
		});
		const response = request([prompt], {
			steering: {
				get signal() {
					if (attempts === 0) {
						return initial;
					}
					if (attempts > 1) {
						return new AbortController().signal;
					}
					queueMicrotask(() => wake.abort());
					return wake.signal;
				},
				async offer(send) {
					if (++attempts === 1) {
						if (failure === "empty") {
							return;
						}
						if (failure === "rejected") {
							throw new Error("withdrawn");
						}
						if (failure === "refused") {
							send([], restore);
							return;
						}
					}
					send([update], restore);
				},
			},
		});
		const child = await response.result();
		expect(child.responseId, child.errorMessage).toBe("child");
		expect(attempts).toBe(2);
		expect(restore).toHaveBeenCalledTimes(failure === "failed" ? 1 : 0);
	});

	it("does not spin on a refused batch while the public queue remains aborted", async () => {
		const controller = new AbortController();
		const audio: UserMessage = {
			role: "user",
			timestamp: 2,
			content: [{ type: "audio", mimeType: "audio/wav", data: "AA==" }],
		};
		let attempts = 0;
		harness.onSend((socket) => created(socket));
		const response = request([prompt], {
			signal: controller.signal,
			steering: {
				get signal() {
					return attempts >= 1000 ? new AbortController().signal : AbortSignal.abort();
				},
				async offer(send) {
					attempts++;
					send([audio], () => {});
				},
			},
		});
		const attemptsBeforeImmediate = await new Promise<number>((resolve) => {
			setImmediate(() => resolve(attempts));
		});
		expect(attemptsBeforeImmediate).toBe(1);
		expect(attempts).toBe(1);
		controller.abort();
		await response.result();
	});

	it("re-arms on a genuine signal change after refusing audio", async () => {
		const wake = new AbortController();
		let phase: "audio" | "ready" = "audio";
		let delivered = false;
		const firstOffer = Promise.withResolvers<undefined>();
		const restore = vi.fn<() => void>();
		harness.onSend((socket) => created(socket));
		harness.onSend((socket) => {
			socket.emitMessage(accepted);
			complete(socket, "parent", [], true);
			emitSimpleReply(socket, "child", "msg", "ok");
		});
		const response = request([prompt], {
			steering: {
				get signal() {
					if (phase === "audio") {
						return AbortSignal.abort();
					}
					if (delivered) {
						return new AbortController().signal;
					}
					return wake.signal;
				},
				async offer(send) {
					if (phase === "audio") {
						phase = "ready";
						send(
							[
								{
									role: "user",
									timestamp: 2,
									content: [{ type: "audio", mimeType: "audio/wav", data: "AA==" }],
								},
							],
							() => {},
						);
						firstOffer.resolve(undefined);
						return;
					}
					if (send([update], restore)) {
						delivered = true;
					}
				},
			},
		});
		await firstOffer.promise;
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		wake.abort();
		const child = await response.result();
		expect(child.responseId, child.errorMessage).toBe("child");
		expect(restore).not.toHaveBeenCalled();
	});

	it("does not re-offer a rejected wake after its revision advanced before abort", async () => {
		const wake = new AbortController();
		let revision = 0;
		let offers = 0;
		harness.onSend((socket) => {
			created(socket);
			revision++;
			wake.abort();
		});
		const response = request([prompt], {
			steering: {
				get signal() {
					return wake.signal;
				},
				get revision() {
					return revision;
				},
				async offer() {
					offers++;
					throw new Error("withdrawn");
				},
			},
		});
		await vi.waitFor(() => expect(offers).toBe(1));
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		expect(offers).toBe(1);
		const socket = harness.sockets[0];
		complete(socket, "parent", []);
		await response.result();
	});

	it("refuses late offers and removes the old listener on socket reuse", async () => {
		const wake = new AbortController();
		let late!: Parameters<NonNullable<SimpleStreamOptions["steering"]>["offer"]>[0];
		const offer = vi.fn<(send: typeof late) => Promise<void>>(async (send) => {
			late = send;
		});
		harness.onSend((socket) => emitSimpleReply(socket, "parent", "msg_1", "original"));
		await request([prompt], { steering: { signal: wake.signal, offer } }).result();
		wake.abort();
		expect(offer).not.toHaveBeenCalled();
		harness.onSend((socket) => emitSimpleReply(socket, "next", "msg_2", "next"));
		await request([prompt], { steering: { signal: wake.signal, offer } }).result();
		expect(offer).toHaveBeenCalledTimes(1);
		expect(late([update], vi.fn<() => void>())).toBe(false);
		expect(harness.sent).toHaveLength(2);
	});

	it.each([
		{ apiKey: "chatgpt-subscription" },
		{ samplingParams: { model: "gpt-5.6-sol" } },
		{ samplingParams: { conversation: "conv_1" } },
		{ samplingParams: { context_management: [{ type: "compaction" }] } },
		{ samplingParams: { multi_agent: true } },
		{ disableContinuation: true },
		{ cacheWarm: true },
	])("does not reserve user input on incompatible requests: %j", async (options) => {
		const { steering } = queue([update]);
		const offer = vi.spyOn(steering, "offer");
		harness.onSend((socket) => emitSimpleReply(socket, "parent", "msg_1", "original"));
		const answer = await request([prompt], { ...options, steering }).result();
		expect(answer.stopReason, answer.errorMessage).toBe("stop");
		expect(offer).not.toHaveBeenCalled();
		expect(harness.sent).toHaveLength(1);
	});

	it("still closes frames, clears continuation, and releases the lease when steering restore throws", async () => {
		// Seed a cached continuation on the session socket first.
		harness.onSend((socket) => emitSimpleReply(socket, "seed", "msg_seed", "Seeded"));
		const seeded = await request([prompt]).result();
		expect(seeded.stopReason, seeded.errorMessage).toBe("stop");
		expect(harness.sockets).toHaveLength(1);

		const restore = vi.fn<() => void>(() => {
			throw new Error("onSteeringChange exploded");
		});
		const steering: NonNullable<SimpleStreamOptions["steering"]> = {
			get signal() {
				return AbortSignal.abort();
			},
			async offer(send) {
				send([update], restore);
			},
		};
		// Second turn sends a steer, then drops the socket mid-response so teardown runs restore() with keepConnection=false.
		harness.onSend((socket) => created(socket, "steered_turn"));
		harness.onSend((socket) => {
			socket.emitMessage({
				type: "response.steer.accepted",
				steer: { id: "steer_boom", previous_response_id: "steered_turn" },
			});
			socket.emitClose(1006, "socket dropped");
		});

		const failedTurn = await request([prompt, seeded, prompt], { steering }).result();
		expect(failedTurn.stopReason).toBe("error");
		expect(failedTurn.errorMessage).toContain("onSteeringChange exploded");
		expect(restore).toHaveBeenCalledOnce();

		// A follow-up request on the same session must acquire cleanly (lease was released)
		// and send full input without previous_response_id (continuation was cleared).
		harness.onSend((socket) => emitSimpleReply(socket, "recovered", "msg_recovered", "Recovered"));
		const recovered = await request([prompt, seeded, prompt]).result();
		expect(recovered.stopReason, recovered.errorMessage).toBe("stop");
		expect(recovered.responseId).toBe("recovered");
		expect(harness.sent.at(-1)?.payload).not.toHaveProperty("previous_response_id");
	});
});
