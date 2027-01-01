import type { ChatCompletionCreateParamsStreaming } from "openai/resources/chat/completions.js";
import { assert, describe, expect, it } from "vitest";
import { streamSimple as streamMistral } from "../src/api/mistral-conversations.ts";
import { streamSimple } from "../src/api/openai-completions.ts";
import { buildBaseOptions } from "../src/api/simple-options.ts";
import type { AssistantMessage, Message, Model, SystemMessage, Tool, TranscriptContext, Usage } from "../src/types.ts";
import {
	budgetTranscript,
	calculateReplayContextTokens,
	estimateContextTokens,
	projectToolBudget,
	withoutContextUsageAnchor,
} from "../src/utils/estimate.ts";
import { normalizeContext, resolveTranscript } from "../src/utils/transcript.ts";
import { transformMessages } from "../src/utils/transform-messages.ts";

function createUsage(totalTokens: number): Usage {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistant(timestamp: number, totalTokens: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "kept" }],
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: createUsage(totalTokens),
		stopReason: "stop",
		timestamp,
	};
}

const model: Model<"openai-responses"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10_000,
	maxTokens: 8_000,
};

const lookup: Tool = {
	name: "lookup",
	description: "Find it",
	parameters: { type: "object", properties: {} },
};
const inline = { ...lookup, name: "inline" };

it("charges sender attribution after a measured reply even with no budget replay", () => {
	const messages: Message[] = [
		createAssistant(1, 8_000),
		{ role: "user", content: "ok", timestamp: 2, origin: { kind: "agent", name: "review agent" } },
	];
	const expected = { tokens: 8_010, usageTokens: 8_000, trailingTokens: 10, lastUsageIndex: 0 };
	expect(estimateContextTokens(messages, model)).toEqual(expected);
	expect(estimateContextTokens(normalizeContext({ messages }), model)).toEqual(expected);
});

function completionResponse(modelId: string, reasoning: string, outputTokens: number): Response {
	const chunk = {
		id: "chatcmpl-context-estimate",
		object: "chat.completion.chunk",
		created: 0,
		model: modelId,
	};
	const events = [
		{
			...chunk,
			choices: [{ index: 0, delta: { role: "assistant", reasoning_content: reasoning, content: "Done." } }],
		},
		{
			...chunk,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: outputTokens, total_tokens: 5 + outputTokens },
		},
	];
	return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

it("prices folded tools once while preserving system content, metadata, and true inline changes", () => {
	const original = { ...lookup, description: "old" };
	const summary = {
		provider: "openai",
		api: "openai-responses",
		model: model.id,
		block: { type: "compaction", content: "summary" },
		timestamp: 1,
	} as const;
	const head: SystemMessage = {
		role: "system",
		content: "System",
		sections: { stable: "Initial" },
		providerSummary: summary,
		toolsAdded: [original],
		timestamp: 1,
	};
	const user = { role: "user", content: "Continue", timestamp: 2 } as const;
	const update: SystemMessage = {
		role: "system",
		content: "Updated",
		sections: { stable: "Revised" },
		toolsAdded: [lookup],
		timestamp: 3,
	};
	const later: SystemMessage = { role: "system", content: "More", toolsAdded: [inline], timestamp: 4 };
	const context = resolveTranscript(normalizeContext({ messages: [head, user, update, later] }), true);
	expect(budgetTranscript(context, "changes")).toBe(context.messages);
	const additive = budgetTranscript(context, "additions");
	expect(additive).toEqual([
		{ ...head, toolsAdded: [lookup] },
		user,
		{ role: "system", content: "Updated", sections: update.sections, timestamp: 3 },
		later,
	]);
	const first = additive[0];
	assert(first.role === "system");
	expect(first.toolsAdded?.[0]).toBe(lookup);
	expect(first.sections).toBe(head.sections);
	expect(first.providerSummary).toBe(summary);
	expect(additive[1]).toBe(user);
	expect(additive[3]).toBe(later);
	expect(budgetTranscript(context, "none")).toEqual([
		{ ...head, toolsAdded: [lookup, inline] },
		user,
		additive[2],
		{ role: "system", content: "More", timestamp: 4 },
	]);
	const unchanged = normalizeContext({ messages: [head, user] });
	expect(budgetTranscript(unchanged, "none")).toBe(unchanged.messages);
});

it("compares host tool placement without transforming custom messages or dropping system metadata", () => {
	const custom = { role: "fixture-custom", label: "Keep this" };
	const receipt = createAssistant(3, 8_000);
	const head: SystemMessage = {
		role: "system",
		content: "Prompt",
		sections: { guide: "Keep this too" },
		toolsAdded: [lookup, inline],
		timestamp: 2,
	};
	const change: SystemMessage = {
		role: "system",
		content: "Update",
		toolsAdded: [{ ...lookup, description: "Replacement" }],
		timestamp: 4,
	};
	const source = [custom, head, receipt, change];
	const options = { receiptIndex: 2, hidden: new Set([inline.name]) };
	const folded = projectToolBudget(source, completionModel, options);
	expect(folded.receiptIndex).toBeUndefined();
	expect(folded.messages).toEqual([
		{ role: "system", content: "", toolsAdded: change.toolsAdded, timestamp: 0 },
		custom,
		{ role: "system", content: "Prompt", sections: head.sections, timestamp: 2 },
		receipt,
		{ role: "system", content: "Update", timestamp: 4 },
	]);
	expect(folded.messages[1]).toBe(custom);
	expect(folded.messages[3]).toBe(receipt);

	const restored = [...source, { ...change, toolsAdded: [{ ...lookup }], timestamp: 5 }];
	const stable = projectToolBudget(restored, completionModel, options);
	expect(stable.receiptIndex).toBe(3);
	expect(stable.messages[3]).toBe(receipt);
	const native = { ...completionModel, compat: { ...completionModel.compat, supportsMidConvoToolChanges: true } };
	expect(projectToolBudget(source, native, { receiptIndex: 2 })).toEqual({ messages: source, receiptIndex: 2 });
	expect(projectToolBudget(source, native, { receiptIndex: 2 }).messages).toBe(source);
});

type ChatBudgetModel = Model<"openai-completions"> | Model<"mistral-conversations">;
type ChatBudgetPayload = Pick<ChatCompletionCreateParamsStreaming, "max_completion_tokens" | "max_tokens" | "tools"> & {
	messages: Array<{ role: string; tools?: ChatCompletionCreateParamsStreaming["tools"] }>;
};

async function captureBudgetRequest(target: ChatBudgetModel, context: TranscriptContext, maxTokens?: number) {
	let payload: ChatBudgetPayload | undefined;
	const options = {
		apiKey: "offline-test-key",
		maxTokens,
		fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
			payload = JSON.parse(String(init?.body)) as ChatBudgetPayload;
			return completionResponse(target.id, "", 2);
		},
	};
	const stream =
		target.api === "openai-completions"
			? streamSimple(target, context, options)
			: streamMistral(target, context, options);
	const result = await stream.result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
	assert.isDefined(payload);
	const { max_completion_tokens, max_tokens, ...wire } = payload;
	return { cap: max_completion_tokens ?? max_tokens, wire };
}

const chatModel = { ...model, contextWindow: 32_000, maxTokens: 8_000 };
const completionModel: Model<"openai-completions"> = {
	...chatModel,
	api: "openai-completions",
	compat: { supportsMidConvoSystemMessages: true },
};
const mistralModel: Model<"mistral-conversations"> = {
	...chatModel,
	api: "mistral-conversations",
	provider: "mistral",
	baseUrl: "https://api.mistral.ai/v1",
	compat: { supportsMidConvoSystemMessages: true },
};

it("folds leading tool changes in a host projection without shifting retained conversation messages", async () => {
	const target: Model<"openai-completions"> = {
		...completionModel,
		compat: { ...completionModel.compat, supportsMidConvoToolChanges: true },
	};
	const old = { ...lookup, description: "obsolete ".repeat(8_000) };
	const lead: SystemMessage = { role: "system", content: "Instructions.", toolsAdded: [old], timestamp: 1 };
	const update: SystemMessage = { role: "system", content: "Checkpoint.", toolsAdded: [lookup], timestamp: 2 };
	const user = { role: "user", content: "Continue.", timestamp: 3 } as const;
	const source = [lead, update, user];
	const { messages } = projectToolBudget(source, target);
	expect(messages).toEqual([
		{ ...lead, toolsAdded: [lookup] },
		{ role: "system", content: "Checkpoint.", timestamp: 2 },
		user,
	]);
	expect(messages[2]).toBe(user);
	const request = await captureBudgetRequest(target, normalizeContext({ messages: source }));
	expect(request.cap).toBe(8_000);
	expect(request.wire.messages.flatMap(({ tools }) => tools ?? [])).toEqual([{ type: "function", function: lookup }]);
});

it("keeps opening tool changes inline for an Anthropic anchor or matching Responses summary", () => {
	const lead: SystemMessage = { role: "system", content: "Instructions.", toolsAdded: [lookup], timestamp: 1 };
	const update: SystemMessage = {
		role: "system",
		content: "Checkpoint.",
		toolsAdded: [inline],
		toolsRemoved: [{ name: lookup.name }],
		timestamp: 2,
	};
	const anthropic: Model<"anthropic-messages"> = {
		...chatModel,
		api: "anthropic-messages",
		provider: "anthropic",
		compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
	};
	const responses: Model<"openai-responses"> = {
		...chatModel,
		compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
	};
	const anthropicSource = [lead, update];
	expect(projectToolBudget(anthropicSource, anthropic).messages).toBe(anthropicSource);
	const hidden = projectToolBudget(anthropicSource, anthropic, { hidden: new Set([lookup.name]) });
	expect(hidden.messages[0]).toEqual({ ...lead, toolsAdded: [inline] });
	expect(hidden.messages[1]).not.toHaveProperty("toolsAdded");

	const summary: NonNullable<SystemMessage["providerSummary"]> = {
		provider: responses.provider,
		api: responses.api,
		model: responses.id,
		timestamp: 1,
		block: { type: "compaction", content: "Summary" },
	};
	const responsesSource = [{ ...lead, providerSummary: summary }, update];
	expect(projectToolBudget(responsesSource, responses).messages).toBe(responsesSource);
	const foreign = projectToolBudget(responsesSource, { ...responses, id: "different" });
	expect(foreign.messages[0]).toEqual({ ...lead, providerSummary: summary, toolsAdded: [inline] });
	expect(foreign.messages[1]).not.toHaveProperty("toolsAdded");
});

it.each([
	{ name: "Completions with current tools", target: completionModel, inlineNames: [], current: ["lookup", "inline"] },
	{
		name: "Completions with native additions",
		target: { ...completionModel, compat: { ...completionModel.compat, supportsMidConvoToolAdditions: true } },
		inlineNames: ["inline"],
		current: ["lookup"],
	},
	{
		name: "Mistral with native system messages",
		target: mistralModel,
		inlineNames: [],
		current: ["lookup", "inline"],
	},
])("prices only the tool declarations sent by $name", async ({ target, inlineNames, current }) => {
	const replay = (includeHistoric: boolean) =>
		normalizeContext({
			messages: [
				{
					role: "system",
					content: "Initial.",
					toolsAdded: includeHistoric ? [{ ...lookup, description: "x".repeat(400_000) }] : [],
					timestamp: 1,
				},
				{ role: "user", content: "Before.", timestamp: 2 },
				{
					role: "system",
					content: "Updated.",
					toolsRemoved: [{ name: lookup.name }],
					toolsAdded: [lookup],
					timestamp: 3,
				},
				{ role: "user", content: "After.", timestamp: 4 },
				{ role: "system", content: "More.", toolsAdded: [inline], timestamp: 5 },
				{ role: "user", content: "Continue.", timestamp: 6 },
			],
		});
	const control = await captureBudgetRequest(target, replay(false));
	const historic = await captureBudgetRequest(target, replay(true));
	expect(control.cap).toBe(8_000);
	expect(historic).toEqual(control);
	expect(historic.wire.tools?.map((tool) => (tool.type === "function" ? tool.function.name : tool.type))).toEqual(
		current,
	);
	expect(
		historic.wire.messages.flatMap(({ tools }) =>
			(tools ?? []).map((tool) => (tool.type === "function" ? tool.function.name : tool.type)),
		),
	).toEqual(inlineNames);
	expect(await captureBudgetRequest(target, replay(true), 1234)).toEqual({ ...control, cap: 1234 });
});

it("keeps the oversized historical declaration in native Completions changes", async () => {
	const historic = { ...lookup, description: "x".repeat(400_000) };
	const target = {
		...completionModel,
		compat: { ...completionModel.compat, supportsMidConvoToolChanges: true },
	};
	const { cap, wire } = await captureBudgetRequest(
		target,
		normalizeContext({
			messages: [
				{ role: "system", content: "Initial.", toolsAdded: [historic], timestamp: 1 },
				{ role: "user", content: "Before.", timestamp: 2 },
				{ role: "system", content: "Updated.", toolsAdded: [lookup], timestamp: 3 },
				{ role: "user", content: "After.", timestamp: 4 },
			],
		}),
	);
	expect(cap).toBe(1);
	expect(wire.tools).toBeUndefined();
	expect(wire.messages.flatMap(({ tools }) => tools ?? [])).toEqual([
		expect.objectContaining({ type: "function", function: expect.objectContaining(historic) }),
		expect.objectContaining({ type: "function", function: expect.objectContaining(lookup) }),
	]);
});

it("recovers the earlier measured Completions request when its tool list is restored", async () => {
	const target = { ...completionModel, contextWindow: 20_000, maxTokens: 8192 };
	const original = { ...lookup, description: "slot".repeat(700) };
	const temporary = { ...lookup, description: " new".repeat(1100) };
	const a1: AssistantMessage = {
		...createAssistant(3, 14_402),
		api: target.api,
		content: [{ type: "text", text: "Done." }],
	};
	const a2: AssistantMessage = { ...a1, timestamp: 6, usage: createUsage(14_802) };
	const replay = (first: AssistantMessage, second: AssistantMessage): Message[] => [
		{ role: "system", content: "Initial.", toolsAdded: [original], timestamp: 1 },
		{ role: "user", content: " cat".repeat(13_500), timestamp: 2, origin: { kind: "automation" } },
		first,
		{ role: "system", content: "", toolsAdded: [temporary], timestamp: 4 },
		{ role: "user", content: "Next.", timestamp: 5 },
		second,
		{ role: "system", content: "", toolsAdded: [{ ...original }], timestamp: 7 },
		{ role: "user", content: "Continue now.", timestamp: 8 },
	];
	const staleA2 = { ...a2, contextUsage: "stale-prefix" } as const;
	const neither = await captureBudgetRequest(
		target,
		normalizeContext({ messages: replay({ ...a1, contextUsage: "stale-prefix" }, staleA2) }),
	);
	const earlier = await captureBudgetRequest(target, normalizeContext({ messages: replay(a1, staleA2) }));
	expect(neither.cap).toBe(1);
	expect(earlier).toEqual({ ...neither, cap: 1494 });
	const raw = replay(a1, a2);
	const automatic = normalizeContext({ messages: raw });
	expect(await captureBudgetRequest(target, automatic)).toEqual(earlier);
	expect(await captureBudgetRequest(target, automatic, 1234)).toEqual({ ...earlier, cap: 1234 });
	for (const context of [raw, automatic]) {
		expect(
			estimateContextTokens(context, target, (source) => budgetTranscript(resolveTranscript(source, true), "none")),
		).toEqual({ tokens: 14_410, usageTokens: 14_402, trailingTokens: 8, lastUsageIndex: 2 });
	}
});

it("does not recover an older Completions receipt whose inline tool moved to the top level", async () => {
	const target: Model<"openai-completions"> = {
		...completionModel,
		contextWindow: 20_000,
		maxTokens: 8192,
		compat: { ...completionModel.compat, supportsMidConvoToolAdditions: true },
	};
	const keep = { ...lookup, name: "stable" };
	const former = { ...lookup, description: "slot".repeat(700) };
	const a1: AssistantMessage = { ...createAssistant(5, 14_402), api: target.api };
	const a2 = { ...a1, timestamp: 8, usage: createUsage(14_802) };
	const start = [
		{ role: "system", content: "Initial.", toolsAdded: [keep], timestamp: 1 },
		{ role: "user", content: " cat".repeat(13_500), timestamp: 2 },
		{ role: "system", content: "", toolsAdded: [former], timestamp: 3 },
		{ role: "user", content: "Next.", timestamp: 4 },
	] satisfies TranscriptContext["messages"];
	const replay = (first: AssistantMessage, second: AssistantMessage) =>
		normalizeContext({
			messages: [
				...start,
				first,
				{ role: "system", content: "", toolsAdded: [lookup], timestamp: 6 },
				{ role: "user", content: "Next.", timestamp: 7 },
				second,
				{ role: "system", content: "", toolsAdded: [former], timestamp: 9 },
				{ role: "user", content: "Continue.", timestamp: 10 },
			],
		});
	const first = await captureBudgetRequest(target, normalizeContext({ messages: start }));
	const retry = await captureBudgetRequest(target, replay(a1, a2));
	expect(first.wire.tools).toHaveLength(1);
	expect(first.wire.messages.flatMap(({ tools }) => tools ?? [])).toHaveLength(1);
	expect(retry.wire.tools).toHaveLength(2);
	expect(retry.wire.messages.flatMap(({ tools }) => tools ?? [])).toHaveLength(0);
	expect(retry).toEqual(
		await captureBudgetRequest(
			target,
			replay({ ...a1, contextUsage: "stale-prefix" }, { ...a2, contextUsage: "stale-prefix" }),
		),
	);
});

it.each([completionModel, mistralModel])("reprices a rewritten measured tool list in $api", async (target) => {
	const constrained = { ...target, contextWindow: 20_000, maxTokens: 8192 };
	const historic = { ...lookup, description: "x".repeat(40_000) };
	const receipt: AssistantMessage = {
		...createAssistant(3, 12_000),
		api: target.api,
		provider: target.provider,
	};
	const replay = (assistant: AssistantMessage) =>
		normalizeContext({
			messages: [
				{ role: "system", content: "Initial.", toolsAdded: [historic], timestamp: 1 },
				{ role: "user", content: "Before.", timestamp: 2 },
				assistant,
				{ role: "system", content: "", toolsAdded: [lookup], timestamp: 4 },
				{ role: "user", content: "Continue.", timestamp: 5 },
			],
		});
	const rewritten = await captureBudgetRequest(constrained, replay(receipt));
	const unmeasured = await captureBudgetRequest(constrained, replay({ ...receipt, contextUsage: "stale-prefix" }));
	expect(rewritten).toEqual(unmeasured);
	expect(rewritten.cap).toBe(8192);
});

it.each([completionModel, mistralModel])(
	"retains a measured tool list after a failed change is restored in $api",
	async (target) => {
		const constrained = { ...target, contextWindow: 20_000, maxTokens: 8192 };
		const receipt: AssistantMessage = {
			...createAssistant(3, 8_000),
			api: target.api,
			provider: target.provider,
		};
		const user = { role: "user", content: "a", timestamp: 5 } as const;
		const tail = { role: "user", content: "b", timestamp: 8 } as const;
		const history = [
			{ role: "system", content: "Initial.", toolsAdded: [lookup], timestamp: 1 },
			{ role: "user", content: "Before.", timestamp: 2 },
			receipt,
		] satisfies TranscriptContext["messages"];
		const replay = normalizeContext({
			messages: [
				...history,
				{
					role: "system",
					content: "",
					toolsAdded: [{ ...lookup, description: "x".repeat(40_000) }],
					timestamp: 4,
				},
				user,
				{ ...receipt, content: [], usage: createUsage(0), stopReason: "error", timestamp: 6 },
				{ role: "system", content: "", toolsAdded: [{ ...lookup }], timestamp: 7 },
				tail,
			],
		});
		const restored = await captureBudgetRequest(constrained, replay);
		const control = await captureBudgetRequest(constrained, normalizeContext({ messages: [...history, user, tail] }));
		expect(restored).toEqual(control);
		expect(restored.cap).toBe(20_000 - 8_000 - 4096 - 2);
	},
);

describe.each([
	{ name: "without a target", target: undefined },
	{ name: "with the same target", target: model },
])("context token estimation $name", ({ target }) => {
	it("counts encrypted thinking, text, and tool replay signatures without reported usage", () => {
		const assistant = createAssistant(1, 0);
		assistant.content = [
			{ type: "thinking", thinking: "", thinkingSignature: "x".repeat(40_000) },
			{ type: "toolCall", id: "call", name: "test", arguments: {}, thoughtSignature: "x".repeat(4_000) },
		];
		expect(
			estimateContextTokens(
				[
					assistant,
					{
						role: "toolResult",
						toolCallId: "call",
						toolName: "test",
						content: [],
						isError: false,
						timestamp: 2,
					},
				],
				target,
			).tokens,
		).toBe(12_574);

		const signedText = createAssistant(3, 0);
		signedText.content = [{ type: "text", text: "ok", textSignature: "x".repeat(3_500) }];
		expect(estimateContextTokens([signedText], target).tokens).toBe(1_001);

		const withSummaryBlock = normalizeContext({ systemPrompt: "sys", messages: [] });
		const baseTokens = estimateContextTokens(withSummaryBlock, target).tokens;
		const leadWithSummary = {
			...withSummaryBlock.messages[0],
			providerSummary: {
				provider: "openai",
				api: "openai-responses" as const,
				model: "gpt-6.2-sol",
				block: { type: "compaction", id: "cmp_1", encrypted_content: "enc" },
				outputTokens: 3_200,
				timestamp: 10,
			},
		};
		expect(estimateContextTokens([leadWithSummary], target).tokens).toBe(baseTokens + 3_200);
	});

	// Regression for #10497: large new inputs need more room than chars/4 allows.
	it("reserves 3.5 characters per token for new text when limiting output", () => {
		const context = normalizeContext({
			messages: [createAssistant(100, 2_000), { role: "user", content: "x".repeat(3_500), timestamp: 200 }],
		});

		expect(estimateContextTokens(context, target)).toEqual({
			tokens: 3_000,
			usageTokens: 2_000,
			trailingTokens: 1_000,
			lastUsageIndex: 0,
		});
		expect(buildBaseOptions(model, context).maxTokens).toBe(2_904);
	});

	it("ignores stale assistant usage after a newer message is inserted before it", () => {
		const context = normalizeContext({
			systemPrompt: "system",
			messages: [
				{ role: "user", content: "summary", timestamp: 200 },
				createAssistant(100, 9_500),
				{ role: "user", content: "x".repeat(4_000), timestamp: 300 },
			],
		});

		expect(estimateContextTokens(context, target)).toEqual({
			tokens: 1_149,
			usageTokens: 0,
			trailingTokens: 1_149,
			lastUsageIndex: null,
		});
		expect(buildBaseOptions(model, context).maxTokens).toBe(4_755);
	});

	it("ignores the usage of a reply that a summary block kept from the conversation it replaced", () => {
		const context = normalizeContext({
			messages: [
				{
					role: "system",
					content: "system",
					providerSummary: {
						provider: "openai",
						api: "openai-responses",
						model: "test-model",
						block: { type: "compaction", content: "summary" },
						timestamp: 200,
					},
					timestamp: 50,
				},
				createAssistant(100, 9_500),
				{ role: "user", content: "x".repeat(4_000), timestamp: 200 },
			],
		});

		expect(estimateContextTokens(context, target)).toEqual({
			tokens: 1_147,
			usageTokens: 0,
			trailingTokens: 1_147,
			lastUsageIndex: null,
		});
		expect(buildBaseOptions(model, context).maxTokens).toBe(4_757);
	});

	it("uses assistant usage again after a response to the inserted context", () => {
		const context = normalizeContext({
			messages: [
				{ role: "user", content: "summary", timestamp: 200 },
				createAssistant(100, 9_500),
				{ role: "user", content: "new prompt", timestamp: 300 },
				createAssistant(400, 2_000),
				{ role: "user", content: "tail", timestamp: 500 },
			],
		});

		expect(estimateContextTokens(context, target)).toEqual({
			tokens: 2_002,
			usageTokens: 2_000,
			trailingTokens: 2,
			lastUsageIndex: 3,
		});
	});

	it.each(["error", "aborted", "stop"] as const)(
		"does not replace valid usage with a failed or zero-usage %s",
		(reason) => {
			const retry = createAssistant(200, reason === "stop" ? 0 : 9_500);
			retry.stopReason = reason;
			retry.content = [];
			expect(
				estimateContextTokens(
					[createAssistant(100, 2_000), retry, { role: "user", content: "tail", timestamp: 300 }],
					target,
				),
			).toEqual({ tokens: 2_002, usageTokens: 2_000, trailingTokens: 2, lastUsageIndex: 0 });
		},
	);
});

describe("cross-model context estimation", () => {
	// #1023: the rotating provider's catalog advertises Responses, but the reply reports its native Codex API.
	it("reuses a fresh receipt only for the declared APIs of the same model", () => {
		const native = { ...createAssistant(1, 8_000), api: "openai-codex-responses" };
		const target = { ...model, contextWindow: 16_000, contextUsageApis: [model.api, native.api] };
		const tail = { role: "user", content: "next", timestamp: 2 } as const;
		const context = normalizeContext({ messages: [native, tail] });
		expect(estimateContextTokens(context, target)).toEqual({
			tokens: 8_002,
			usageTokens: 8_000,
			trailingTokens: 2,
			lastUsageIndex: 0,
		});
		expect(buildBaseOptions(target, context).maxTokens).toBe(3_902);
		expect(buildBaseOptions({ ...model, contextWindow: target.contextWindow }, context).maxTokens).toBe(8_000);
		const alias = { ...target, provider: "catalog-alias", underlyingProvider: target.provider };
		expect(estimateContextTokens(context, alias).usageTokens).toBe(8_000);
		for (const unmatched of [
			model,
			{ ...target, contextUsageApis: [model.api] },
			{ ...target, contextUsageApis: [native.api] },
			{ ...target, provider: "another-provider" },
			{ ...target, id: "another-model" },
		]) {
			expect(estimateContextTokens([native, tail], unmatched).usageTokens).toBe(0);
		}
		expect(estimateContextTokens([createAssistant(1, 8_000), tail], model).usageTokens).toBe(8_000);
	});

	it("requires the exact stamped model identity, even when the native route or API declaration matches", () => {
		const native = { ...createAssistant(1, 8_000), api: "openai-codex-responses" };
		const contextModel = { provider: "router", api: model.api, model: model.id };
		const answer = { ...native, contextModel };
		const alias = {
			...model,
			provider: "catalog-alias",
			underlyingProvider: contextModel.provider,
			contextUsageApis: [contextModel.api, native.api],
		};
		expect(estimateContextTokens([answer], alias).usageTokens).toBe(8_000);
		expect(estimateContextTokens([answer], { ...alias, api: native.api }).usageTokens).toBe(0);
		expect(estimateContextTokens([answer], { ...alias, id: "another-model" }).usageTokens).toBe(0);
		expect(estimateContextTokens([answer], { ...alias, underlyingProvider: "another-router" }).usageTokens).toBe(0);
		expect(estimateContextTokens([answer], { ...model, api: native.api }).usageTokens).toBe(0);
		expect(estimateContextTokens([withoutContextUsageAnchor(answer)], alias).usageTokens).toBe(0);
	});

	it("budgets stale reasoning on matching routes without changing provider replay", () => {
		const answer = createAssistant(2, 8_000);
		const thinking = { type: "thinking", thinking: "x".repeat(3_500), thinkingSignature: "s".repeat(3_500) } as const;
		const text = { type: "text", text: "kept" } as const;
		const native = { ...answer, api: "openai-codex-responses", content: [thinking, text] };
		const equivalent = { ...model, contextUsageApis: [model.api, native.api] };
		const stamped = { ...native, contextModel: { provider: "router", api: model.api, model: model.id } };
		const alias = { ...model, provider: "catalog-alias", underlyingProvider: "router" };
		const aborted = { ...createAssistant(1, 12_000), stopReason: "aborted" as const };
		for (const [source, target] of [
			[native, equivalent],
			[stamped, alias],
		] as const) {
			const stale = withoutContextUsageAnchor(source);
			expect(estimateContextTokens([aborted, stale], target)).toEqual({
				tokens: 2_002,
				usageTokens: 0,
				trailingTokens: 2_002,
				lastUsageIndex: null,
			});
			expect(estimateContextTokens([{ ...source, usage: createUsage(0) }], target).tokens).toBe(2_002);
			expect(calculateReplayContextTokens([stale], { model: target })).toBe(5_002);
			expect(estimateContextTokens([stale], model).tokens).toBe(2);
			expect(transformMessages([stale], target)).toEqual([{ ...stale, content: [text] }]);
			expect(stale.content).toEqual([thinking, text]);
			expect(stale.usage).toBe(answer.usage);
		}
		const physical = { ...model, api: native.api };
		expect(estimateContextTokens([stamped], physical)).toEqual({
			tokens: 2_002,
			usageTokens: 0,
			trailingTokens: 2_002,
			lastUsageIndex: null,
		});
		expect(calculateReplayContextTokens([stamped], { model: physical })).toBe(5_002);
	});

	it("budgets normally replayed Google thoughts without making their usage interchangeable", () => {
		const target: Model<"google-interactions"> = {
			...model,
			provider: "google",
			api: "google-interactions",
			id: "gemini-3.5-flash",
			compat: undefined,
		};
		const answer: AssistantMessage = {
			...createAssistant(1, 8_000),
			provider: target.provider,
			api: "google-generative-ai",
			model: target.id,
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: "s".repeat(3_500) },
				{ type: "text", text: "kept" },
			],
		};
		expect(estimateContextTokens([answer], target)).toEqual({
			tokens: 1_002,
			usageTokens: 0,
			trailingTokens: 1_002,
			lastUsageIndex: null,
		});
	});

	it.each([
		{ name: "provider", origin: { provider: "other" } },
		{ name: "API", origin: { api: "anthropic-messages" as const } },
		{ name: "model", origin: { model: "other" } },
	])("does not use foreign $name usage or thinking for the target", ({ origin }) => {
		const assistant: AssistantMessage = {
			...createAssistant(100, 9_500),
			...origin,
			content: [
				{ type: "thinking", thinking: "private".repeat(10_000), thinkingSignature: "opaque" },
				{ type: "text", text: "kept" },
			],
		};
		expect(estimateContextTokens([assistant], model)).toEqual({
			tokens: 2,
			usageTokens: 0,
			trailingTokens: 2,
			lastUsageIndex: null,
		});
		expect(estimateContextTokens([assistant]).usageTokens).toBe(9_500);
	});

	it("keeps an earlier matching anchor's original index when switching back", () => {
		const omitted = { ...createAssistant(50, 9_500), stopReason: "aborted" as const };
		const foreign: AssistantMessage = {
			...createAssistant(300, 20_000),
			model: "other",
			content: [
				{ type: "thinking", thinking: "private".repeat(10_000) },
				{ type: "text", text: "kept" },
			],
		};
		const messages = [
			omitted,
			createAssistant(100, 2_000),
			{ role: "user" as const, content: "next", timestamp: 200 },
			foreign,
			{ role: "user" as const, content: "tail", timestamp: 400 },
		];
		expect(estimateContextTokens(messages, model)).toEqual({
			tokens: 2_006,
			usageTokens: 2_000,
			trailingTokens: 6,
			lastUsageIndex: 1,
		});
		expect(estimateContextTokens(messages)).toEqual({
			tokens: 20_002,
			usageTokens: 20_000,
			trailingTokens: 2,
			lastUsageIndex: 3,
		});
	});

	// Model switching drops foreign thinking (#10995); its old usage must not consume the new answer budget.
	it("preserves native output allowance when foreign reasoning is stripped from replay", async () => {
		const source: Model<"openai-completions"> = {
			...model,
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			id: "reasoning-source",
			reasoning: true,
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		};
		const target: Model<"openai-completions"> = {
			...source,
			id: "plain-target",
			reasoning: false,
			contextWindow: 16_385,
			maxTokens: 4_096,
		};
		const user = { role: "user" as const, content: "Say done after thinking.", timestamp: 1 };
		const payloads: ChatCompletionCreateParamsStreaming[] = [];

		for (const outputTokens of [20_000, 2]) {
			const reasoning = outputTokens === 20_000 ? "private ".repeat(10_000) : "";
			const assistant = await streamSimple(source, normalizeContext({ messages: [user] }), {
				apiKey: "offline-test-key",
				fetch: async () => completionResponse(source.id, reasoning, outputTokens),
			}).result();
			expect(assistant.stopReason).toBe("stop");
			expect(assistant.usage).toMatchObject({ input: 5, output: outputTokens, totalTokens: 5 + outputTokens });
			expect(assistant.content.some((block) => block.type === "thinking")).toBe(reasoning.length > 0);

			const result = await streamSimple(
				target,
				normalizeContext({
					messages: [user, assistant, { role: "user", content: "Continue.", timestamp: assistant.timestamp + 1 }],
				}),
				{
					apiKey: "offline-test-key",
					fetch: async (_input, init) => {
						payloads.push(JSON.parse(String(init?.body)) as ChatCompletionCreateParamsStreaming);
						return completionResponse(target.id, "", 2);
					},
				},
			).result();
			expect(result.stopReason).toBe("stop");
		}

		expect(payloads).toHaveLength(2);
		for (const payload of payloads) {
			expect(payload.messages).toEqual([
				{ role: "user", content: "Say done after thinking." },
				{ role: "assistant", content: "Done." },
				{ role: "user", content: "Continue." },
			]);
			expect(payload.max_completion_tokens ?? payload.max_tokens).toBe(4_096);
		}
	});
});
