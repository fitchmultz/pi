import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it, vi } from "vitest";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { processResponsesStream } from "../src/api/openai-responses-shared.ts";
import type { Api, AssistantMessage, AssistantMessageEvent, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

vi.mock("openai", () => {
	async function* createMockResponsesStream(): AsyncIterable<ResponseStreamEvent> {
		yield {
			type: "response.created",
			sequence_number: 0,
			response: { id: "resp_wrapper_early_eof" },
		} as ResponseStreamEvent;
		yield {
			type: "response.output_item.added",
			sequence_number: 1,
			output_index: 0,
			item: { type: "reasoning", id: "rs_wrapper_early_eof", summary: [] },
		} as ResponseStreamEvent;
		yield {
			type: "response.reasoning_text.delta",
			sequence_number: 2,
			output_index: 0,
			content_index: 0,
			item_id: "rs_wrapper_early_eof",
			delta: "partial reasoning before the wrapper stream ends",
		} as ResponseStreamEvent;
	}

	class FakeOpenAI {
		responses = {
			create: () => {
				const responseStream = createMockResponsesStream();
				const promise = Promise.resolve(responseStream) as Promise<AsyncIterable<ResponseStreamEvent>> & {
					withResponse: () => Promise<{
						data: AsyncIterable<ResponseStreamEvent>;
						response: { status: number; headers: Headers };
					}>;
				};
				promise.withResponse = async () => ({
					data: responseStream,
					response: { status: 200, headers: new Headers() },
				});
				return promise;
			},
		};
	}

	return { default: FakeOpenAI };
});

function createModel(): Model<"openai-responses"> {
	return {
		id: "gpt-5-mini",
		name: "GPT-5 Mini",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
	};
}

function createOutput(model: Model<"openai-responses">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

async function* createEarlyEofEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.created",
		sequence_number: 0,
		response: { id: "resp_early_eof" },
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.added",
		sequence_number: 1,
		output_index: 0,
		item: { type: "reasoning", id: "rs_early_eof", summary: [] },
	} as ResponseStreamEvent;
	yield {
		type: "response.reasoning_text.delta",
		sequence_number: 2,
		output_index: 0,
		content_index: 0,
		item_id: "rs_early_eof",
		delta: "partial reasoning before the stream ends",
	} as ResponseStreamEvent;
}

async function* createCompletedEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.completed",
		sequence_number: 0,
		response: {
			id: "resp_completed",
			status: "completed",
			usage: {
				input_tokens: 20,
				output_tokens: 7,
				total_tokens: 27,
				input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
			},
		},
	} as unknown as ResponseStreamEvent;
}

async function* createIncompleteEvents(reason = "max_output_tokens"): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.incomplete",
		sequence_number: 0,
		response: {
			id: "resp_incomplete",
			status: "incomplete",
			incomplete_details: { reason },
			usage: {
				input_tokens: 30,
				output_tokens: 12,
				total_tokens: 42,
				input_tokens_details: { cached_tokens: 5 },
			},
		},
	} as ResponseStreamEvent;
}

async function* createFailedEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.failed",
		sequence_number: 0,
		response: {
			id: "resp_failed",
			status: "failed",
			error: { code: "server_error", message: "boom" },
			usage: {
				input_tokens: 20,
				output_tokens: 7,
				total_tokens: 27,
				input_tokens_details: { cached_tokens: 2 },
			},
		},
	} as ResponseStreamEvent;
}

async function* createPhasedMessageEvents(
	phases: readonly ["commentary" | "final_answer", "commentary" | "final_answer"],
	terminalStatus: "completed" | "incomplete" = "completed",
): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: {
			type: "message",
			id: "msg_phase",
			role: "assistant",
			status: "in_progress",
			content: [],
			phase: phases[0],
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		sequence_number: 1,
		output_index: 0,
		item: {
			type: "message",
			id: "msg_phase",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "answer", annotations: [] }],
			phase: phases[1],
		},
	} as ResponseStreamEvent;
	if (terminalStatus === "incomplete") {
		yield {
			type: "response.incomplete",
			sequence_number: 2,
			response: {
				id: "resp_phase",
				status: "incomplete",
				incomplete_details: { reason: "max_output_tokens" },
			},
		} as ResponseStreamEvent;
		return;
	}
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_phase", status: "completed" },
	} as ResponseStreamEvent;
}

async function* createUnfinishedToolCallEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "" },
	} as ResponseStreamEvent;
	yield {
		type: "response.function_call_arguments.delta",
		sequence_number: 1,
		output_index: 0,
		item_id: "fc_1",
		delta: '{"command":"rm -rf /tmp/build',
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_unfinished", status: "completed" },
	} as ResponseStreamEvent;
}

// llama.cpp omits output_index from every event and sends both done events after all deltas.
async function* createToolCallsWithoutOutputIndexEvents(): AsyncIterable<ResponseStreamEvent> {
	const call = (n: string) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "bash" });
	const events = [
		{ type: "response.output_item.added", item: { ...call("a"), arguments: "" } },
		{ type: "response.function_call_arguments.delta", item_id: "fc_a", delta: '{"command":"echo a"}' },
		{ type: "response.output_item.added", item: { ...call("b"), arguments: "" } },
		{ type: "response.function_call_arguments.delta", item_id: "fc_b", delta: '{"command":"echo b"}' },
		{ type: "response.output_item.done", item: { ...call("a"), arguments: '{"command":"echo a"}' } },
		{ type: "response.output_item.done", item: { ...call("b"), arguments: '{"command":"echo b"}' } },
		{ type: "response.completed", response: { id: "resp_no_output_index", status: "completed" } },
	];
	for (const event of events) yield event as unknown as ResponseStreamEvent;
}

// OpenRouter finishes output items out of order: the function call is done before the reasoning item (#6009).
async function* createOutOfOrderItemEvents(): AsyncIterable<ResponseStreamEvent> {
	const reasoning = { type: "reasoning", id: "reasoning_1", summary: [] };
	const call = { type: "function_call", id: "function_call_1", call_id: "call_1", name: "bash" };
	const events = [
		{ type: "response.output_item.added", sequence_number: 2, output_index: 0, item: reasoning },
		{ type: "response.output_item.added", sequence_number: 81, output_index: 1, item: { ...call, arguments: "" } },
		{
			type: "response.output_item.done",
			sequence_number: 89,
			output_index: 1,
			item: { ...call, arguments: '{"command":"ls"}' },
		},
		{
			type: "response.output_item.done",
			sequence_number: 90,
			output_index: 0,
			item: { ...reasoning, encrypted_content: "encrypted_reasoning_1" },
		},
		{ type: "response.completed", sequence_number: 91, response: { id: "resp_out_of_order", status: "completed" } },
	];
	for (const event of events) yield event as unknown as ResponseStreamEvent;
}

describe("OpenAI Responses terminal event handling", () => {
	it.each([undefined, 0])("normalizes absent or zero cached tokens to zero cache reads: %s", async (cached) => {
		const model = createModel();
		const output = createOutput(model);
		async function* events(): AsyncIterable<ResponseStreamEvent> {
			yield {
				type: "response.completed",
				sequence_number: 3,
				response: {
					status: "completed",
					usage: {
						input_tokens: 20,
						output_tokens: 7,
						total_tokens: 27,
						input_tokens_details: cached === undefined ? {} : { cached_tokens: cached },
					},
				},
			} as ResponseStreamEvent;
		}
		await processResponsesStream(events(), output, new AssistantMessageEventStream(), model);
		expect(output.usage.cacheRead).toBe(0);
	});

	it("rejects streams that end before a terminal response event", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createEarlyEofEvents(), output, stream, model)).rejects.toThrow(
			"OpenAI Responses stream ended before a terminal response event",
		);
	});

	it("rejects completed streams whose tool call never received output_item.done", async () => {
		const model = createModel();

		await expect(
			processResponsesStream(
				createUnfinishedToolCallEvents(),
				createOutput(model),
				new AssistantMessageEventStream(),
				model,
			),
		).rejects.toThrow("OpenAI Responses stream completed with an unfinished tool call: bash (call_1|fc_1)");
	});

	// https://github.com/earendil-works/pi/issues/9974
	it("rejects parallel tool calls without output_index instead of running mixed-up calls", async () => {
		const model = createModel();

		await expect(
			processResponsesStream(
				createToolCallsWithoutOutputIndexEvents(),
				createOutput(model),
				new AssistantMessageEventStream(),
				model,
			),
		).rejects.toThrow("OpenAI Responses stream completed with an unfinished tool call: bash (call_a|fc_a)");
	});

	// https://github.com/earendil-works/pi/issues/6009
	it("keeps reasoning and a tool call apart when their output items finish out of order", async () => {
		const model = createModel();
		const output = createOutput(model);

		await processResponsesStream(createOutOfOrderItemEvents(), output, new AssistantMessageEventStream(), model);

		expect(output.stopReason).toBe("toolUse");
		expect(output.content).toMatchObject([
			{
				type: "thinking",
				thinkingSignature: expect.stringContaining('"encrypted_content":"encrypted_reasoning_1"'),
			},
			{ type: "toolCall", id: "call_1|function_call_1", name: "bash", arguments: { command: "ls" } },
		]);
	});

	it("forwards parsed provider stream events in order", async () => {
		const model = createModel();
		const context = normalizeContext({
			systemPrompt: "",
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
			tools: [],
		});
		const providerEvents: unknown[] = [];
		const eventModels: Model<Api>[] = [];
		const stream = streamOpenAIResponses(model, context, {
			apiKey: "test",
			transport: "sse",
			onProviderStreamEvent: async (event, eventModel) => {
				await Promise.resolve();
				providerEvents.push(event);
				eventModels.push(eventModel);
			},
		});

		await stream.result();

		expect(providerEvents).toHaveLength(3);
		expect(providerEvents.map((event) => (event as ResponseStreamEvent).type)).toEqual([
			"response.created",
			"response.output_item.added",
			"response.reasoning_text.delta",
		]);
		expect(eventModels).toEqual([model, model, model]);
	});

	it("emits an error final result when the wrapper stream ends before a terminal response event", async () => {
		const model = createModel();
		const context = normalizeContext({
			systemPrompt: "",
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
			tools: [],
		});
		const stream = streamOpenAIResponses(model, context, { apiKey: "test", transport: "sse" });
		const events: AssistantMessageEvent[] = [];
		let initialStopReason: AssistantMessage["stopReason"] | undefined;

		for await (const event of stream) {
			if (event.type === "start") initialStopReason = event.partial.stopReason;
			events.push(event);
		}

		const result = await stream.result();
		const lastEvent = events.at(-1);
		expect(initialStopReason).toBe("pending");
		expect(lastEvent?.type).toBe("error");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("OpenAI Responses stream ended before a terminal response event");
	});

	it.each([
		{ phases: ["commentary", "commentary"], expected: ["pending", "pending"] },
		{ phases: ["final_answer", "final_answer"], expected: ["stop", "stop"] },
		{ phases: ["commentary", "final_answer"], expected: ["pending", "stop"] },
	] as const)("tracks message phases $phases", async ({ phases, expected }) => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const observedStopReasons: AssistantMessage["stopReason"][] = [];
		const push = stream.push.bind(stream);
		stream.push = (event) => {
			if ("partial" in event) observedStopReasons.push(event.partial.stopReason);
			push(event);
		};

		await processResponsesStream(createPhasedMessageEvents(phases), output, stream, model);

		expect(observedStopReasons).toEqual(expected);
		expect(output.stopReason).toBe("stop");
	});

	it("replaces a provisional final-answer stop with an incomplete terminal reason", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const observedStopReasons: AssistantMessage["stopReason"][] = [];
		const push = stream.push.bind(stream);
		stream.push = (event) => {
			if ("partial" in event) observedStopReasons.push(event.partial.stopReason);
			push(event);
		};

		await processResponsesStream(
			createPhasedMessageEvents(["final_answer", "final_answer"], "incomplete"),
			output,
			stream,
			model,
		);

		expect(observedStopReasons).toEqual(["stop", "stop"]);
		expect(output.stopReason).toBe("length");
	});

	it("finalizes completed terminal events as stop", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createCompletedEvents(), output, stream, model);

		expect(output.responseId).toBe("resp_completed");
		expect(output.stopReason).toBe("stop");
		expect(output.rawStopReason).toBe("completed");
		expect(output.usage).toMatchObject({
			input: 15,
			output: 7,
			cacheRead: 2,
			cacheWrite: 3,
			totalTokens: 27,
		});
	});

	it("finalizes incomplete terminal events as length stops", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createIncompleteEvents(), output, stream, model);

		expect(output.responseId).toBe("resp_incomplete");
		expect(output.stopReason).toBe("length");
		expect(output.rawStopReason).toBe("incomplete.max_output_tokens");
		expect(output.usage).toMatchObject({
			input: 25,
			output: 12,
			cacheRead: 5,
			cacheWrite: 0,
			totalTokens: 42,
		});
	});

	it("finalizes content-filtered incomplete responses as non-retryable errors", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createIncompleteEvents("content_filter"), output, stream, model);

		expect(output.stopReason).toBe("error");
		expect(output.rawStopReason).toBe("incomplete.content_filter");
		expect(output.errorMessage).toBe("Response incomplete: content_filter");
	});

	it("preserves unknown provider incomplete reasons as non-retryable errors", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await processResponsesStream(createIncompleteEvents("max_time_limit"), output, stream, model);

		expect(output.stopReason).toBe("error");
		expect(output.rawStopReason).toBe("incomplete.max_time_limit");
		expect(output.errorMessage).toBe("Response incomplete: max_time_limit");
	});

	it("rejects failed terminal events with the provider error", async () => {
		const model = createModel();
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();

		await expect(processResponsesStream(createFailedEvents(), output, stream, model)).rejects.toThrow(
			"server_error: boom",
		);
		expect(output.rawStopReason).toBe("failed");
		expect(output.responseId).toBe("resp_failed");
		expect(output.usage).toMatchObject({ input: 18, output: 7, cacheRead: 2, totalTokens: 27 });
	});

	it.each([
		{
			name: "missing status with max_output_tokens reason",
			response: { id: "resp_inc_missing", incomplete_details: { reason: "max_output_tokens" } },
			stopReason: "length",
			rawStopReason: "incomplete.max_output_tokens",
		},
		{
			name: "unknown status with max_output_tokens reason",
			response: { id: "resp_inc_unknown", status: "paused", incomplete_details: { reason: "max_output_tokens" } },
			stopReason: "length",
			rawStopReason: "paused.max_output_tokens",
		},
		{
			name: "missing status without incomplete_details",
			response: { id: "resp_inc_empty" },
			stopReason: "error",
			rawStopReason: "incomplete",
		},
	] as const)("preserves response.incomplete semantics for $name", async ({ response, stopReason, rawStopReason }) => {
		const model = createModel();
		const output = createOutput(model);
		async function* events(): AsyncIterable<ResponseStreamEvent> {
			yield { type: "response.incomplete", sequence_number: 0, response } as unknown as ResponseStreamEvent;
		}
		await processResponsesStream(events(), output, new AssistantMessageEventStream(), model);
		expect(output.stopReason).toBe(stopReason);
		expect(output.rawStopReason).toBe(rawStopReason);
	});

	it.each([
		{
			name: "missing status",
			response: { id: "resp_missing_status" },
			expectedRaw: undefined,
			expectedError: "Response ended without a status",
		},
		{
			name: "unrecognized status",
			response: { id: "resp_unknown_status", status: "expired" },
			expectedRaw: "expired",
			expectedError: "Unhandled response status: expired",
		},
	] as const)(
		"maps response.completed with $name to error while retaining rawStopReason",
		async ({ response, expectedRaw, expectedError }) => {
			const model = createModel();
			const output = createOutput(model);
			async function* events(): AsyncIterable<ResponseStreamEvent> {
				yield { type: "response.completed", sequence_number: 0, response } as unknown as ResponseStreamEvent;
			}
			await processResponsesStream(events(), output, new AssistantMessageEventStream(), model);
			expect(output.stopReason).toBe("error");
			expect(output.rawStopReason).toBe(expectedRaw);
			expect(output.errorMessage).toBe(expectedError);
		},
	);
});
