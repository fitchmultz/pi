import type { Interactions } from "@google/genai";
import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/api/google-interactions.ts";
import type { ToolResultMessage, UserMessage } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import {
	answer,
	begin,
	billedInputCost,
	billedOutputCost,
	billedUsage,
	completed,
	delta,
	end,
	imageData,
	initial,
	model,
	next,
	providerEventType,
	rejection,
	sendInteraction,
	sse,
	stub,
	tool,
	toolAnswer,
	toolResult,
} from "./google-interactions-fixtures.ts";

describe("Google Interactions foreground stream", () => {
	// PIF-315: InteractionSteps must use ToolCallArgumentsStream so non-object deltas never expose null/array/primitive arguments.
	it("keeps partial toolCall.arguments as a plain object when arguments_delta streams null or non-object JSON", async () => {
		const { send } = stub(
			sse(
				{ event_type: "interaction.created", interaction: { id: "null-args", status: "in_progress" } },
				begin(0, { type: "function_call", name: "lookup", id: "call-null", arguments: {} }),
				delta(0, { type: "arguments_delta", arguments: "nu" }),
				delta(0, { type: "arguments_delta", arguments: "ll" }),
				end(0),
				begin(1, { type: "function_call", name: "lookup", id: "call-arr", arguments: {} }),
				delta(1, { type: "arguments_delta", arguments: "[1,2]" }),
				end(1),
				completed("null-args", "requires_action"),
			),
		);
		const events = send([initial], { store: false });
		const observedDeltaArgs: unknown[] = [];
		for await (const event of events) {
			if (event.type === "toolcall_delta") {
				const block = event.partial.content[event.contentIndex];
				if (block.type === "toolCall") {
					observedDeltaArgs.push(block.arguments);
				}
			}
		}
		const result = await events.result();
		const argumentsError: unknown = expect.stringContaining("Tool arguments must be a JSON object");
		expect(observedDeltaArgs).toEqual([{}, {}, {}]);
		expect(result.content).toEqual([
			{
				type: "toolCall",
				name: "lookup",
				id: "call-null",
				arguments: {},
				argumentsError,
			},
			{
				type: "toolCall",
				name: "lookup",
				id: "call-arr",
				arguments: {},
				argumentsError,
			},
		]);
	});

	it("preserves billed tokens and cost when aborted as the completion snapshot arrives", async () => {
		const controller = new AbortController();
		const { send } = stub(sse(completed("aborted", "completed", { usage: billedUsage })));
		const result = await send([initial], {
			signal: controller.signal,
			onProviderStreamEvent: (event) => {
				if (providerEventType(event) === "interaction.completed") {
					controller.abort();
				}
			},
		}).result();
		expect(result).toMatchObject({
			stopReason: "aborted",
			usage: { totalTokens: 795 },
		});
		expect(result.usage.cost.input).toBeCloseTo(billedInputCost, 13);
		expect(result.usage.cost.output).toBeCloseTo(billedOutputCost, 13);
		expect(result.usage.cost.total).toBeCloseTo(billedInputCost + billedOutputCost, 13);
	});

	it("marks SSE deadline_exceeded errors retryable and recovers through retryAssistantCall", async () => {
		const { send, requests } = stub(
			sse({
				event_type: "error",
				error: { code: "deadline_exceeded", message: "Deadline expired before operation could complete." },
			}),
			answer("recovered"),
		);
		let attempts = 0;
		const firstErrors: boolean[] = [];
		const result = await retryAssistantCall(
			async () => {
				attempts++;
				const message = await send([initial]).result();
				if (attempts === 1) {
					firstErrors.push(isRetryableAssistantError(message));
				}
				return message;
			},
			{ enabled: true, maxRetries: 2, baseDelayMs: 0 },
			undefined,
		);
		expect(firstErrors).toEqual([true]);
		expect(attempts).toBe(2);
		expect(requests).toHaveLength(2);
		expect(result).toMatchObject({ stopReason: "stop", responseId: "recovered" });
	});

	it.each<{ name: string; events: Interactions.InteractionSSEEvent[] }>([
		{ name: "zero events", events: [] },
		{
			name: "cutoff after interaction.created",
			events: [{ event_type: "interaction.created", interaction: { id: "cut-1", status: "in_progress" } }],
		},
		{
			name: "cutoff after step delta without interaction.completed",
			events: [
				{ event_type: "interaction.created", interaction: { id: "cut-2", status: "in_progress" } },
				begin(0, { type: "model_output" }),
				delta(0, { type: "text", text: "Partial" }),
			],
		},
	])("classifies premature HTTP 200 SSE EOF as a retryable terminal-event error ($name)", async ({ events }) => {
		const { send } = stub(sse(...events));
		const message = await send([initial]).result();
		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBeUndefined();
		expect(message.errorMessage).toBe("Google Interactions stream ended before a terminal response event");
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it.each([
		{
			name: "retryable deadline_exceeded",
			errors: [{ code: "deadline_exceeded", message: "Deadline expired before operation could complete." }],
			expectedRawStopReason: "deadline_exceeded",
			expectedMessage: "Deadline expired before operation could complete.",
			expectedRetryable: true,
		},
		{
			name: "retryable service_unavailable",
			errors: [{ code: "service_unavailable", message: "The service is currently down." }],
			expectedRawStopReason: "service_unavailable",
			expectedMessage: "The service is currently down.",
			expectedRetryable: true,
		},
		{
			name: "retryable unavailable message",
			errors: [{ code: "unavailable", message: "The service is temporarily unavailable." }],
			expectedRawStopReason: "unavailable",
			expectedMessage: "The service is temporarily unavailable.",
			expectedRetryable: true,
		},
		{
			name: "non-retryable invalid_argument",
			errors: [{ code: "invalid_argument", message: "Invalid video format." }],
			expectedRawStopReason: "invalid_argument",
			expectedMessage: "Invalid video format.",
			expectedRetryable: false,
		},
		{
			name: "code-only non-retryable invalid_argument does not fall back to retryable failed message",
			errors: [{ code: "invalid_argument" }],
			expectedRawStopReason: "invalid_argument",
			expectedMessage: "Google Interactions error: invalid_argument",
			expectedRetryable: false,
		},
		{
			name: "code-only retryable deadline_exceeded surfaces code and stays retryable",
			errors: [{ code: "deadline_exceeded" }],
			expectedRawStopReason: "deadline_exceeded",
			expectedMessage: "Google Interactions error: deadline_exceeded",
			expectedRetryable: true,
		},
		{
			name: "missing error code preserves status",
			errors: [{ message: "Opaque failure without code." }],
			expectedRawStopReason: "failed",
			expectedMessage: "Opaque failure without code.",
			expectedRetryable: false,
		},
		{
			name: "absent errors on status failed is retryable",
			errors: undefined,
			expectedRawStopReason: "failed",
			expectedMessage: "Google Interactions stream ended with status: failed",
			expectedRetryable: true,
		},
	])(
		"extracts interaction.errors on failed interaction.completed ($name)",
		async ({ errors, expectedRawStopReason, expectedMessage, expectedRetryable }) => {
			const { send } = stub(sse(completed("failed-1", "failed", errors ? { errors } : undefined)));
			const message = await send([initial]).result();
			expect(message).toMatchObject({
				stopReason: "error",
				rawStopReason: expectedRawStopReason,
				errorMessage: expectedMessage,
			});
			expect(isRetryableAssistantError(message)).toBe(expectedRetryable);
		},
	);

	it("keeps status cancelled without interaction.errors non-retryable", async () => {
		const { send } = stub(sse(completed("cancelled-1", "cancelled")));
		const message = await send([initial]).result();
		expect(message).toMatchObject({
			stopReason: "error",
			rawStopReason: "cancelled",
			errorMessage: "Google Interactions stream ended with status: cancelled",
		});
		expect(isRetryableAssistantError(message)).toBe(false);
	});

	it("retries opaque mid-stream status: failed through retryAssistantCall without corrupting the stored anchor", async () => {
		const { send, bodies } = stub(
			answer("turn-1"),
			sse(
				{ event_type: "interaction.created", interaction: { id: "turn-2-failed", status: "in_progress" } },
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_signature", signature: "partial-sig" }),
				begin(1, { type: "model_output" }),
				delta(1, { type: "text", text: "Partial reply" }),
				completed("turn-2-failed", "failed"),
			),
			answer("turn-2-recovered"),
		);
		const first = await send([initial]).result();
		expect(first).toMatchObject({ stopReason: "stop", responseId: "turn-1" });
		const followUp: UserMessage = { role: "user", content: "continue", timestamp: 2 };
		let attempts = 0;
		const result = await retryAssistantCall(
			async () => {
				attempts++;
				return send([initial, first, followUp]).result();
			},
			{ enabled: true, maxRetries: 2, baseDelayMs: 0 },
			undefined,
		);
		expect(attempts).toBe(2);
		expect(result).toMatchObject({ stopReason: "stop", responseId: "turn-2-recovered" });
		expect(bodies).toHaveLength(3);
		expect(bodies[1]).toMatchObject({ previous_interaction_id: "turn-1" });
		expect(bodies[2]).toMatchObject({ previous_interaction_id: "turn-1" });
	});
});

describe("Google Interactions stored result recovery", () => {
	const created: Interactions.InteractionCreatedEvent = {
		event_type: "interaction.created",
		interaction: { id: "fg", status: "in_progress" },
	};

	it("confirms a closed signed thought and tool once when GET splits the streamed summary", async () => {
		const thought: Interactions.ThoughtStep = {
			type: "thought",
			signature: "signed",
			summary: [
				{ type: "text", text: "Checking " },
				{ type: "text", text: "the result" },
			],
		};
		const call: Interactions.FunctionCallStep = {
			type: "function_call",
			id: "edit",
			name: tool.name,
			arguments: { region: "west" },
		};
		const { send, requests } = stub(
			sse(
				created,
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "Checking the " } }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "result" } }),
				delta(0, { type: "thought_signature", signature: "signed" }),
				end(0),
				begin(1, call),
				end(1),
			),
			Response.json({ id: "fg", status: "requires_action", steps: [thought, call] }),
		);
		const events = send([initial]);
		const received = [];
		for await (const event of events) {
			received.push(event.type);
		}
		const result = await events.result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.googleInteractionsReplay?.steps).toEqual([thought, call]);
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "Checking the result", thinkingSignature: "signed" },
			{ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments },
		]);
		expect(received).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"toolcall_start",
			"toolcall_end",
			"done",
		]);
		expect(requests.map((request) => request.method)).toEqual(["POST", "GET"]);
	});

	it.each(["text", "metadata", "image", "signature"])("rejects a stored thought with different %s", async (change) => {
		const { send, requests } = stub(
			sse(
				created,
				begin(0, { type: "thought", signature: "signed", summary: [{ type: "text", text: "one two" }] }),
				end(0),
			),
			Response.json({
				id: "fg",
				status: "completed",
				steps: [
					{
						type: "thought",
						signature: change === "signature" ? "other" : "signed",
						summary: [
							{ type: "text", text: "one " },
							...(change === "image" ? [{ type: "image", data: imageData, mime_type: "image/png" }] : []),
							{
								type: "text",
								text: change === "text" ? "too" : "two",
								...(change === "metadata" && { annotations: [] }),
							},
						],
					},
				],
			}),
		);
		const result = await send([initial]).result();
		expect(isRetryableAssistantError(result)).toBe(true);
		expect(result.googleInteractionsReplay).toBeUndefined();
		expect(requests).toHaveLength(2);
	});

	it("recovers the missing suffix and terminal usage from the same job, even when the first GET arrives too early", async () => {
		const notReady = rejection(500, "Result not ready");
		notReady.headers.set("retry-after", "0");
		const { fetch, requests, bodies, sessionId } = stub(
			sse(created, begin(0, { type: "model_output" }), delta(0, { type: "text", text: "first" })),
			notReady,
			Response.json({
				id: "fg",
				status: "completed",
				usage: billedUsage,
				steps: [
					{
						type: "model_output",
						content: [
							{ type: "text", text: "fir" },
							{ type: "text", text: "st last" },
						],
					},
				],
			}),
			answer("following"),
		);
		const stream = streamSimple(model, normalizeContext({ messages: [initial] }), {
			apiKey: "offline",
			fetch,
			sessionId,
		});
		const deltas = [];
		for await (const event of stream) {
			if (event.type === "text_delta") {
				deltas.push(event.delta);
			}
		}
		const result = await stream.result();
		expect(deltas).toEqual(["first", " last"]);
		expect(result.recoveryDurationMs).toBeUndefined();
		expect(result).toMatchObject({
			stopReason: "stop",
			responseId: "fg",
			content: [{ type: "text", text: "first last" }],
			usage: { totalTokens: 795 },
		});
		expect(requests.map((request) => request.method)).toEqual(["POST", "GET", "GET"]);
		expect(new URL(requests[1].url).pathname).toBe("/v1beta/interactions/fg");
		expect(new URL(requests[1].url).searchParams.get("stream")).not.toBe("true");
		expect(bodies[0]).toMatchObject({ background: false, stream: true });
		await streamSimple(model, normalizeContext({ messages: [initial, result, next] }), {
			apiKey: "offline",
			fetch,
			sessionId,
		}).result();
		expect(bodies[1].previous_interaction_id).toBe("fg");
	});

	it("confirms a completed streamed tool once, excluding historical calls from the stored result", async () => {
		const call: Interactions.FunctionCallStep = {
			type: "function_call",
			name: tool.name,
			id: "new",
			arguments: { region: "west" },
		};
		const prior = await stub(toolAnswer("prior")).send([initial], { store: false }).result();
		const resultMessage: ToolResultMessage = {
			...toolResult(),
			isError: false,
			content: [{ type: "text", text: "done" }],
		};
		const { send, requests } = stub(
			sse(
				created,
				begin(0, { ...call, arguments: {} }),
				delta(0, { type: "arguments_delta", arguments: '{"region":"west"}' }),
				end(0),
			),
			Response.json({
				id: "fg",
				status: "requires_action",
				steps: [
					{ type: "user_input", content: [{ type: "text", text: "initial prompt" }] },
					{ ...call, id: "call-1" },
					{ type: "function_result", call_id: "call-1", name: tool.name, result: resultMessage.content },
					call,
				],
			}),
		);
		const events = send([initial, prior, resultMessage]);
		const calls = [];
		for await (const event of events) {
			if (event.type === "toolcall_end") {
				calls.push(event.toolCall);
			}
		}
		const result = await events.result();
		expect(result).toMatchObject({ stopReason: "toolUse", googleInteractionsReplay: { steps: [call] } });
		expect(calls).toEqual([{ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments }]);
		expect(requests).toHaveLength(2);
	});

	it("finishes an open model step and a partial thought summary without repeating emitted text", async () => {
		const thought: Interactions.ThoughtStep = {
			type: "thought",
			summary: [
				{ type: "text", text: "che" },
				{ type: "text", text: "cking" },
			],
			signature: "signed",
		};
		const text = { type: "model_output", content: [{ type: "text", text: "answer" }] };
		const { send } = stub(
			sse(created, begin(0, { type: "model_output" })),
			Response.json({ id: "fg", status: "completed", steps: [text] }),
			sse(
				created,
				begin(0, { type: "thought" }),
				delta(0, { type: "thought_summary", content: { type: "text", text: "check" } }),
			),
			Response.json({ id: "fg", status: "completed", steps: [thought, text] }),
		);
		expect((await send([initial]).result()).content).toEqual([{ type: "text", text: "answer" }]);
		const events = send([initial]);
		const deltas = [];
		for await (const event of events) {
			if (event.type === "thinking_delta") {
				deltas.push(event.delta);
			}
		}
		expect(deltas).toEqual(["check", "ing"]);
		expect((await events.result()).content).toEqual([
			{ type: "thinking", thinking: "checking", thinkingSignature: "signed" },
			{ type: "text", text: "answer" },
		]);
	});

	it.each(["west", "east"])("publishes only a proven completion of partial arguments for %s", async (region) => {
		const call: Interactions.FunctionCallStep = {
			type: "function_call",
			name: tool.name,
			id: "call",
			arguments: { region },
		};
		const { send } = stub(
			sse(
				created,
				begin(0, { ...call, arguments: {} }),
				delta(0, { type: "arguments_delta", arguments: '{"region":"we' }),
			),
			Response.json({ id: "fg", status: "requires_action", steps: [call] }),
		);
		const events = send([initial]);
		const calls = [];
		for await (const event of events) {
			if (event.type === "toolcall_end") {
				calls.push(event.toolCall);
			}
		}
		const result = await events.result();
		const matchesPrefix = region === "west";
		expect(result.stopReason).toBe(matchesPrefix ? "toolUse" : "error");
		expect(isRetryableAssistantError(result)).toBe(!matchesPrefix);
		expect(calls).toEqual(
			matchesPrefix ? [{ type: "toolCall", name: tool.name, id: "call", arguments: { region } }] : [],
		);
	});

	it.each(["cancelled", "mismatched", "missing", "wrong input"])(
		"preserves ordinary retry on a %s stored result without replaying an older anchor",
		async (mode) => {
			const { send, bodies, requests } = stub(
				answer("prior"),
				sse(created, begin(0, { type: "model_output" }), delta(0, { type: "text", text: "started" })),
				mode === "missing"
					? rejection(404, "not found")
					: Response.json({
							id: "fg",
							status: mode === "cancelled" ? "cancelled" : "completed",
							steps:
								mode === "wrong input"
									? [
											{ type: "user_input", content: [{ type: "text", text: "other" }] },
											{ type: "model_output", content: [{ type: "text", text: "started here" }] },
										]
									: [{ type: "model_output", content: [{ type: "text", text: "different" }] }],
						}),
			);
			const first = await send([initial]).result();
			const result = await send([initial, first, next]).result();
			expect(result.stopReason).toBe("error");
			expect(isRetryableAssistantError(result)).toBe(true);
			expect(result.recoveryDurationMs).toBeGreaterThanOrEqual(0);
			expect(result.content).toEqual([{ type: "text", text: "started" }]);
			expect(result.googleInteractionsReplay).toBeUndefined();
			expect(bodies.map((body) => body.previous_interaction_id)).toEqual([undefined, "prior"]);
			expect(requests.map((request) => request.method)).toEqual(["POST", "POST", "GET"]);
		},
	);

	it("bounds an unresponsive readback even when the injected fetch ignores abort", async () => {
		let reads = 0;
		const result = await sendInteraction(
			async (input, init) => {
				if (new Request(input, init).method !== "GET") {
					return sse(created);
				}
				reads++;
				return new Promise<Response>(() => {});
			},
			[initial],
			{ timeoutMs: 25 },
		).result();
		expect(reads).toBe(1);
		expect(isRetryableAssistantError(result)).toBe(true);
		expect(result.errorMessage).toContain("stream ended before a terminal response event");
	});
});
