import { describe, expect, it, vi } from "vitest";
import { isRecord } from "../src/api/json-request.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { SESSION_WEBSOCKET_IDLE_TTL_MS } from "../src/api/openai-responses-websocket.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	createOpenAIModel,
	createSseReplyResponse,
	installResponsesWebSocketHarness,
} from "./openai-responses-websocket-fixtures.ts";
import { emitSimpleReply } from "./responses-websocket.ts";

function isRefTimer(value: unknown): value is { hasRef: () => boolean } {
	return isRecord(value) && typeof value.hasRef === "function";
}

describe("Responses WebSocket socket lifetime", () => {
	it("PIF-455: cleanup closes a cold socket before it can enter the pool", async () => {
		const harness = installResponsesWebSocketHarness();
		const timers = vi.spyOn(globalThis, "setTimeout");
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSseReplyResponse("unexpected", "SSE"));
		const request = () =>
			streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages: [] }), {
				sessionId: "pending",
				apiKey: "sk-test",
				maxRetries: 0,
			}).result();
		const connecting = Promise.withResolvers<undefined>();
		harness.onConnect(() => connecting.resolve(undefined));
		const pending = request();
		await connecting.promise;
		cleanupSessionResources("pending");
		const [socket] = harness.sockets;
		expect(socket.closed).toBe(true);
		expect((await pending).stopReason).not.toBe("stop");
		expect(fetch).not.toHaveBeenCalled();
		harness.onSend((ws) => emitSimpleReply(ws, "next", "msg", "ok"));
		expect((await request()).responseId).toBe("next");
		const idle = timers.mock.calls.findLastIndex(([, ms]) => ms === SESSION_WEBSOCKET_IDLE_TTL_MS);
		expect(idle).toBeGreaterThanOrEqual(0);
		if (idle < 0) {
			throw new Error("Expected idle timer");
		}
		const timerResult = timers.mock.results[idle];
		const timerValue: unknown = timerResult.type === "return" ? timerResult.value : undefined;
		expect(isRefTimer(timerValue) ? timerValue.hasRef() : undefined).toBe(false);
	});

	it("PIF-371: pools only one concurrent cold handshake and cleans up both sockets", async () => {
		const harness = installResponsesWebSocketHarness();
		vi.useFakeTimers();
		const sessionId = "cold-race";
		const request = () =>
			streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages: [] }), {
				apiKey: "sk-test",
				sessionId,
			}).result();
		// Neither handshake can finish until both requests have missed the pool.
		harness.onConnect(() => undefined);
		harness.onConnect((socket) => {
			socket.emitOpen();
			harness.sockets[0].emitOpen();
		});
		harness.onSend((socket) => emitSimpleReply(socket, "resp_a", "msg_a", "A"));
		harness.onSend((socket) => emitSimpleReply(socket, "resp_b", "msg_b", "B"));
		const results = await Promise.all([request(), request()]);
		expect(results.map((result) => result.stopReason)).toEqual(["stop", "stop"]);
		expect(harness.sockets).toHaveLength(2);
		expect.soft(harness.sockets.filter((socket) => !socket.closed)).toHaveLength(1);
		cleanupSessionResources(sessionId);
		expect.soft(harness.sockets.map((socket) => socket.closed)).toEqual([true, true]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("lets a leased response finish after session cleanup without re-pooling its socket", async () => {
		const harness = installResponsesWebSocketHarness();
		const options = { apiKey: "sk-test", sessionId: "shared" };
		const request = () => streamOpenAIResponses(createOpenAIModel(), normalizeContext({ messages: [] }), options);
		harness.onSend((socket) => socket.emitMessage({ type: "response.created", response: { id: "active" } }));
		const active = request();
		const firstStep = await active[Symbol.asyncIterator]().next();
		expect(firstStep.done).toBe(false);
		expect(firstStep.value).toMatchObject({ type: "start" });
		const [leased] = harness.sockets;
		cleanupSessionResources(options.sessionId);
		expect(leased.closed).toBe(false);
		harness.onSend((socket) => emitSimpleReply(socket, "next", "msg", "ok"));
		expect((await request().result()).responseId).toBe("next");
		leased.emitMessage({ type: "response.completed", response: { id: "active", status: "completed", output: [] } });
		expect((await active.result()).stopReason).toBe("stop");
		expect(harness.sockets.map((socket) => socket.closed)).toEqual([true, false]);
	});

	it("closes and evicts the pooled socket when the consumer exits mid-stream", async () => {
		const harness = installResponsesWebSocketHarness();
		harness.onSend((socket) => {
			socket.emitMessage({ type: "response.created", sequence_number: 0, response: { id: "resp_abandoned" } });
		});
		harness.onSend((socket) => {
			emitSimpleReply(socket, "resp_fresh", "msg_fresh", "Fresh reply");
		});

		const first = await streamOpenAIResponses(
			createOpenAIModel(),
			normalizeContext({ messages: [{ role: "user", content: "first", timestamp: 1 }] }),
			{
				apiKey: "sk-test",
				sessionId: "sess-early-exit",
				transport: "auto",
				onProviderStreamEvent: () => {
					throw new Error("consumer aborted mid-stream");
				},
			},
		).result();
		expect(first.stopReason).toBe("error");
		expect(first.errorMessage).toContain("consumer aborted mid-stream");
		expect(harness.sockets).toHaveLength(1);
		expect(harness.sockets[0]?.closed).toBe(true);

		const second = await streamOpenAIResponses(
			createOpenAIModel(),
			normalizeContext({ messages: [{ role: "user", content: "second", timestamp: 2 }] }),
			{
				apiKey: "sk-test",
				sessionId: "sess-early-exit",
				transport: "auto",
			},
		).result();
		expect(second.stopReason).toBe("stop");
		expect(second.responseId).toBe("resp_fresh");
		expect(harness.sockets).toHaveLength(2);
	});
});
