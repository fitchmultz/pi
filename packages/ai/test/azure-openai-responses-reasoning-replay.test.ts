import type { ResponseReasoningItem, ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { stream as streamAzureOpenAIResponses } from "../src/api/azure-openai-responses.ts";
import { convertResponsesMessages, processResponsesStream } from "../src/api/openai-responses-shared.ts";
import { getModel } from "../src/compat.ts";
import type { AssistantMessage, Message, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function createModel(): Model<"azure-openai-responses"> {
	return {
		id: "gpt-5-mini",
		name: "GPT-5 Mini",
		api: "azure-openai-responses",
		provider: "azure",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
	};
}

function createOutput(model: Model<"azure-openai-responses">): AssistantMessage {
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

async function* createEvents(
	doneItem: ResponseReasoningItem,
	completedItem: ResponseReasoningItem,
): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		output_index: 0,
		sequence_number: 0,
		item: { type: "reasoning", id: doneItem.id, summary: [] },
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		output_index: 0,
		sequence_number: 1,
		item: doneItem,
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: {
			id: "resp_test",
			status: "completed",
			output: [completedItem],
		},
	} as ResponseStreamEvent;
}

function getReplayedReasoning(model: Model<"azure-openai-responses">, assistant: AssistantMessage) {
	const context = normalizeContext({
		messages: [
			{ role: "user", content: "first", timestamp: Date.now() - 1 },
			assistant,
			{ role: "user", content: "follow-up", timestamp: Date.now() },
		],
	});
	const input = convertResponsesMessages(model, context, new Set(["azure"]));
	return input.find((item) => item.type === "reasoning");
}

describe("Azure OpenAI Responses reasoning replay", () => {
	it("preserves existing encrypted_content from output_item.done", async () => {
		const model = createModel();
		const output = createOutput(model);
		const doneItem: ResponseReasoningItem = {
			type: "reasoning",
			id: "rs_done",
			summary: [],
			encrypted_content: "from-output-item-done",
		};
		const completedItem: ResponseReasoningItem = {
			...doneItem,
			encrypted_content: "from-response-completed",
		};

		await processResponsesStream(
			createEvents(doneItem, completedItem),
			output,
			new AssistantMessageEventStream(),
			model,
		);

		expect(getReplayedReasoning(model, output)).toMatchObject({
			type: "reasoning",
			id: "rs_done",
			encrypted_content: "from-output-item-done",
		});
	});

	it("fills encrypted_content when output_item.done omitted it", async () => {
		const model = createModel();
		const output = createOutput(model);
		const doneItem: ResponseReasoningItem = {
			type: "reasoning",
			id: "rs_missing",
			summary: [],
		};
		const completedItem: ResponseReasoningItem = {
			...doneItem,
			encrypted_content: "from-response-completed",
		};

		await processResponsesStream(
			createEvents(doneItem, completedItem),
			output,
			new AssistantMessageEventStream(),
			model,
		);

		expect(getReplayedReasoning(model, output)).toMatchObject({
			type: "reasoning",
			id: "rs_missing",
			encrypted_content: "from-response-completed",
		});
	});
});

describe("Azure OpenAI Responses parity with OpenAI Responses", () => {
	const env = { AZURE_OPENAI_BASE_URL: "https://example.openai.azure.com/openai/v1" };

	function sseBody(responseId: string): string {
		const item = {
			type: "message",
			id: `msg_${responseId}`,
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "ok", annotations: [] }],
		};
		return [
			{ type: "response.created", response: { id: responseId } },
			{ type: "response.output_item.added", output_index: 0, item },
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { id: responseId, status: "completed" } },
		]
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join("");
	}

	it("does not write a clock to the shared Azure model or opt it into mid-conversation effort updates", async () => {
		const tools = [{ type: "web_search" }];
		const model = { ...getModel("azure", "gpt-6.3-astra"), samplingParams: { tools } };
		const payloads: unknown[] = [];
		const send = async (messages: Message[], persistent: boolean) =>
			streamAzureOpenAIResponses(model, normalizeContext({ messages }), {
				apiKey: "azure-test-key",
				env,
				fetch: async () => new Response(sseBody("resp"), { headers: { "content-type": "text/event-stream" } }),
				onPayload: (body) => {
					payloads.push(body);
				},
				persistent,
			}).result();
		const user: Message = { role: "user", content: "hi", timestamp: 0 };
		await send([user], true);
		expect(payloads[0]).toMatchObject({ tools: [{ type: "web_search" }, { type: "clock" }] });
		expect(tools).toEqual([{ type: "web_search" }]);
		const fixed = await send([user], false);
		await send([user, fixed, user], true);
		expect(payloads[2]).toMatchObject({ reasoning: { effort: "disabled" } });
		expect(payloads[2]).not.toMatchObject({
			input: expect.arrayContaining([expect.objectContaining({ type: "configuration_update" })]),
		});
	});

	it("emits configuration_update for mid-convo effort changes and records providerThinkingLevel", async () => {
		const baseModel = getModel("azure", "gpt-6.2-sol");
		const model: Model<"azure-openai-responses"> = {
			...baseModel,
			compat: { ...baseModel.compat, supportsMidConvoEffort: true },
		};
		const payloads: Array<{ input: Array<Record<string, unknown>>; reasoning?: { effort?: string } }> = [];
		const mockFetch: typeof globalThis.fetch = async (_url, init) => {
			payloads.push(JSON.parse(String(init?.body)));
			return new Response(sseBody(`resp_${payloads.length}`), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const user = { role: "user", content: "one", timestamp: 1 } as const;
		const options = { apiKey: "azure-test-key", env, fetch: mockFetch };

		const first = await streamAzureOpenAIResponses(model, normalizeContext({ messages: [user] }), {
			...options,
			reasoningEffort: "high",
		}).result();
		expect(first.stopReason).not.toBe("error");
		expect(first.providerThinkingLevel).toBe("high");

		const second = await streamAzureOpenAIResponses(
			model,
			normalizeContext({ messages: [user, first, { role: "user", content: "two", timestamp: 2 }] }),
			{ ...options, reasoningEffort: "low" },
		).result();
		expect(second.stopReason).not.toBe("error");
		expect(second.providerThinkingLevel).toBe("low");

		expect(payloads[0]?.reasoning?.effort).toBe("medium");
		expect(payloads[1]?.reasoning?.effort).toBe("medium");
		expect(payloads[1]?.input.filter((item) => item.type === "configuration_update")).toEqual([
			{ type: "configuration_update", reasoning: { effort: "high" } },
			{ type: "configuration_update", reasoning: { effort: "low" } },
		]);
	});

	it.each([
		{ cacheRetention: "long", optIn: false, cacheOptions: undefined },
		{ cacheRetention: "none", optIn: true, cacheOptions: { mode: "explicit" } },
		{ cacheRetention: "long", optIn: true, cacheOptions: { ttl: "12h" } },
	] as const)(
		"configures $cacheRetention cache retention and affinity with opt-in=$optIn",
		async ({ cacheRetention, optIn, cacheOptions }) => {
			const baseModel = getModel("azure", "gpt-6.2-sol");
			const model = optIn
				? {
						...baseModel,
						compat: {
							...baseModel.compat,
							supportsLongCacheRetention: true,
							supportsExplicitPromptCacheMode: true,
						},
					}
				: baseModel;
			const sessionId = "sess-azure-1";
			let payload: Record<string, unknown> | undefined;
			let headers = new Headers();
			const result = await streamAzureOpenAIResponses(
				model,
				normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
				{
					apiKey: "azure-test-key",
					sessionId,
					cacheRetention,
					env,
					fetch: async (_url, init) => {
						payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
						headers = new Headers(init?.headers);
						return new Response(sseBody("resp_cache"), { headers: { "content-type": "text/event-stream" } });
					},
				},
			).result();

			expect(result.stopReason).toBe("stop");
			const affinity = cacheRetention === "none" ? null : sessionId;
			expect(payload?.prompt_cache_key).toBe(affinity ?? undefined);
			// Azure must not emit the legacy 24h flag.
			expect(payload?.prompt_cache_retention).toBeUndefined();
			expect(payload?.prompt_cache_options).toEqual(cacheOptions);
			expect(headers.get("session-id")).toBe(affinity);
			expect(headers.get("x-client-request-id")).toBe(affinity);
		},
	);
});
