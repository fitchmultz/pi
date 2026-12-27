import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactionEntry } from "../../src/core/session-manager.ts";
import { createToolSearchExtension, type ExtensionAPI } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const block: JsonObject = { type: "compaction", content: "Read the task note.", signature: "EuYBCkQY" };

const lookup: AgentTool = {
	name: "lookup",
	label: "Lookup",
	description: "Look up a value",
	parameters: Type.Object({ key: Type.String() }),
	execute: async (_id, params) => {
		const key =
			typeof params === "object" && params !== null && "key" in params && typeof params.key === "string"
				? params.key
				: "";
		return {
			content: [{ type: "text", text: `value of ${key}` }],
			details: undefined,
		};
	},
};

const ring: AgentTool = {
	name: "ring",
	label: "Ring",
	description: "Ring the bell",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "rang" }], details: undefined }),
};

function callLookup(key: string): FauxResponseStep {
	return fauxAssistantMessage(fauxToolCall("lookup", { key }), { stopReason: "toolUse" });
}

interface SessionRequest {
	messages: Message[];
	options: SimpleStreamOptions | undefined;
}

/**
 * Give the session a model that supports summary blocks, and record its requests. They go through
 * the model runtime to the faux provider, whose queue also holds the reply to each summary request.
 */
interface ParsedResponsesRequest extends Record<string, unknown> {
	input: JsonObject[];
}

function parseResponsesRequest(body: RequestInit["body"]): ParsedResponsesRequest {
	if (typeof body !== "string") {
		throw new Error("Expected string request body");
	}
	const parsed: unknown = JSON.parse(body);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object request body");
	}
	if (!("input" in parsed) || !Array.isArray(parsed.input)) {
		throw new Error("Expected Responses request with input array");
	}
	const input = parsed.input.filter(
		(item): item is JsonObject => typeof item === "object" && item !== null && !Array.isArray(item),
	);
	if (input.length !== parsed.input.length) {
		throw new Error("Expected input entries to be JSON objects");
	}
	return { ...Object.fromEntries(Object.entries(parsed)), input };
}

function useSummaryModel(harness: Harness): SessionRequest[] {
	const requests: SessionRequest[] = [];
	const faux = harness.getModel();
	const { agent, modelRuntime } = harness.session;
	const summaryModel: Model<"anthropic-messages"> = {
		...faux,
		api: "anthropic-messages",
		compat: { supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
	};
	agent.state.model = summaryModel;
	agent.streamFunction = (model, context, options) => {
		requests.push({ messages: structuredClone(context.messages), options });
		return modelRuntime.streamSimple(harness.getModel(model.id) ?? faux, context, options);
	};
	return requests;
}

/** Record the requests of a session whose model cannot write summary blocks. */
function recordRequests(harness: Harness): SessionRequest[] {
	const requests: SessionRequest[] = [];
	const { agent, modelRuntime } = harness.session;
	agent.streamFunction = (model, context, options) => {
		requests.push({ messages: structuredClone(context.messages), options });
		return modelRuntime.streamSimple(model, context, options);
	};
	return requests;
}

/** The model that the faux provider reports as the writer of its blocks. */
function writer(harness: Harness): { provider: string; api: string; model: string } {
	const { provider, api, id } = harness.getModel();
	return { provider, api, model: id };
}

/** The reply of a provider that wrote a block. */
function blockReply(harness: Harness): AssistantMessage {
	return {
		...fauxAssistantMessage([]),
		rawStopReason: "compaction",
		providerSummary: { ...writer(harness), block },
	};
}

function getCompactions(harness: Harness): CompactionEntry[] {
	return harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
}

function describeMessages(messages: Message[]): string[] {
	return messages.map((message) => {
		if (message.role === "system") {
			const added = message.toolsAdded?.map((tool) => tool.name).join(",");
			const summarySuffix = message.providerSummary !== undefined ? "+block" : "";
			const addedSuffix = added !== undefined && added !== "" ? ` +${added}` : "";
			return `system${summarySuffix}${addedSuffix}`;
		}
		if (message.role === "assistant") {
			const calls = message.content.flatMap((part) =>
				part.type === "toolCall" ? [`${part.name}(${JSON.stringify(part.arguments)})`] : [],
			);
			const joinedCalls = calls.join(" ");
			return `assistant: ${joinedCalls !== "" ? joinedCalls : getMessageText(message)}`;
		}
		return `${message.role}: ${getMessageText(message)}`;
	});
}

/** A `turn_end` handler that compacts at the listed turns of the session, keeping each of those turns. */
function compactAtTurns(turns: number[], draft: { providerSummary?: { instructions?: string } }) {
	let turn = 0;
	return (pi: ExtensionAPI) => {
		pi.on("turn_end", (event) => {
			turn++;
			if (!turns.includes(turn)) {
				return;
			}
			return {
				entries: [
					...event.entries,
					{
						type: "compaction",
						summary: `summary before turn ${turn}`,
						firstKeptEntryId: event.messageEntryId,
						...draft,
					},
				],
			};
		});
	};
}

describe("AgentSession provider summary block", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it.each(["user", "none"] as const)("summarizes the whole Responses window for a %s cut", async (keep) => {
		const harness = await createHarness({
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (_event, ctx) => {
						const users = ctx.sessionManager
							.getBranch()
							.filter((entry) => entry.type === "message" && entry.message.role === "user");
						if (users.length !== 2) {
							return;
						}
						return {
							entries: [
								{
									type: "compaction",
									summary: "recovery",
									firstKeptEntryId: keep === "user" ? users[1].id : null,
									providerSummary: {},
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		const model = { ...getBuiltinModel("openai", "gpt-6.3-astra"), provider: harness.getModel().provider };
		await harness.session.setModel(model);
		harness.setResponses([
			fauxAssistantMessage("answer one"),
			fauxAssistantMessage("answer two"),
			blockReply(harness),
		]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");

		const summary = requests.find((request) => request.options?.providerSummary);
		expect(summary?.messages.map(getMessageText)).toEqual(
			expect.arrayContaining(["one", "answer one", "two", "answer two"]),
		);
		expect(getCompactions(harness)[0].providerSummary).toMatchObject({ block, scope: "window" });
		const projected = harness.sessionManager.buildSessionProjection().messages;
		expect(projected[0]).toMatchObject({ providerSummary: { scope: "window" } });
		expect(projected.slice(-2)).toMatchObject([{ providerSummaryBoundary: true }, { role: "compactionSummary" }]);
		expect(projected.filter((message) => message.role === "user").map(getMessageText)).toEqual(
			keep === "user" ? ["two"] : [],
		);
	});

	it("uses the last completed reply's settings for a window summary after a failed retry", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						const first = event.branchEntries.find(
							(entry) => entry.type === "message" && entry.message.role === "assistant",
						);
						if (!first) {
							throw new Error("expected a retained reply");
						}
						return {
							compaction: {
								summary: "recovery",
								firstKeptEntryId: first.id,
								tokensBefore: event.preparation.tokensBefore,
								providerSummary: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		const model = { ...getBuiltinModel("openai-codex", "gpt-6.3-astra"), provider: harness.getModel().provider };
		await harness.session.setModel(model);
		const replyWriter = { provider: model.provider, api: model.api, model: model.id };
		harness.sessionManager.appendMessage({ role: "system", content: "Test", timestamp: 1 });
		harness.sessionManager.appendMessage({ role: "user", content: "one", timestamp: 2 });
		harness.sessionManager.appendMessage({ ...fauxAssistantMessage("first"), ...replyWriter, thinkingLevel: "low" });
		harness.sessionManager.appendMessage({ role: "user", content: "two", timestamp: 3 });
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("last"),
			...replyWriter,
			thinkingLevel: "high",
			serviceTier: "priority",
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage([], { stopReason: "error", errorMessage: "network error" }),
			...replyWriter,
			thinkingLevel: "medium",
		});
		harness.session.refreshContext();
		harness.session.setThinkingLevel("low");
		harness.setResponses([blockReply(harness)]);
		await harness.session.compact();
		expect(requests[0].options).toMatchObject({ providerSummary: {}, reasoning: "high", serviceTier: "priority" });
	});

	it("PIF-443: compacts the whole Astra window and replays the checkpoint after its literal tail", async () => {
		const harness = await createHarness({
			settings: { compaction: { enabled: false } },
			extensionFactories: [compactAtTurns([2, 4], { providerSummary: {} })],
		});
		harnesses.push(harness);
		const model = { ...getBuiltinModel("openai", "gpt-6.3-astra"), baseUrl: "https://responses.test" };
		harness.session.agent.state.model = model;
		await harness.authStorage.modify("openai", async () => ({ type: "api_key", key: "sk-test-key" }));
		const requests: JsonObject[][] = [];
		let turn = 0;
		const fetch: typeof globalThis.fetch = async (_url, init) => {
			const { input } = parseResponsesRequest(init?.body);
			requests.push(input);
			const compact = input.at(-1)?.type === "compaction_trigger";
			if (!compact) {
				turn++;
			}
			const output = compact
				? [{ type: "compaction", id: `cmp_${turn}`, encrypted_content: `summary_${turn}` }]
				: [
						{ type: "reasoning", id: `rs_${turn}`, encrypted_content: `thought_${turn}`, summary: [] },
						{
							type: "message",
							id: `msg_${turn}`,
							role: "assistant",
							status: "completed",
							phase: "final_answer",
							content: [{ type: "output_text", text: `answer ${turn}` }],
						},
					];
			const events = [
				...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
				{ type: "response.completed", response: { id: `resp_${requests.length}`, status: "completed", output } },
			];
			return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		};
		harness.session.agent.streamFunction = (target, context, options) =>
			streamSimple(target, context, { ...options, apiKey: "sk-test-key", transport: "sse", fetch });

		for (const question of ["one", "two", "three", "four", "five"]) {
			harness.session.refreshContext();
			await harness.session.prompt(question);
		}
		const ids = requests.map((input) =>
			input.flatMap((item) => ("id" in item && item.id !== null && item.id !== "" ? [item.id] : [])),
		);
		expect(ids).toEqual([
			[],
			["rs_1", "msg_1"],
			["rs_1", "msg_1", "rs_2", "msg_2"],
			["msg_2", "cmp_2"],
			["msg_2", "cmp_2", "rs_3", "msg_3"],
			["msg_2", "cmp_2", "rs_3", "msg_3", "rs_4", "msg_4"],
			["msg_4", "cmp_4"],
		]);
		for (const index of [3, 6]) {
			const input = requests[index];
			const checkpoint = input.findIndex((item) => item.type === "compaction");
			const summaryItem = input[checkpoint + 1];
			expect(summaryItem).toMatchObject({ role: "user" });
			const content: unknown = summaryItem.content;
			expect(Array.isArray(content)).toBe(true);
			expect(content).toHaveLength(1);
			const blockItem: unknown = Array.isArray(content) ? content[0] : undefined;
			const summaryText =
				typeof blockItem === "object" &&
				blockItem !== null &&
				"text" in blockItem &&
				typeof blockItem.text === "string"
					? blockItem.text
					: undefined;
			expect(summaryText).toContain("summary before turn");
		}
		const retained = harness.sessionManager.buildSessionProjection().messages.find((m) => m.role === "assistant");
		const firstBlock = retained?.content[0];
		expect(firstBlock).toMatchObject({ type: "thinking" });
		expect(firstBlock?.type === "thinking" ? firstBlock.thinkingSignature : undefined).toContain("rs_4");
	});

	it("asks for the block with the request that produced the first kept turn, and replays that turn after it", async () => {
		const harness = await createHarness({
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [compactAtTurns([2], { providerSummary: { instructions: "One line." } })],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([callLookup("a"), callLookup("b"), blockReply(harness), fauxAssistantMessage("done")]);

		await harness.session.prompt("start");

		const [first, second, summary, third] = requests;
		expect(requests).toHaveLength(4);
		expect(summary.options).toMatchObject({
			providerSummary: { instructions: "One line." },
			disableContinuation: true,
			sessionId: first.options?.sessionId,
		});
		expect(summary.messages).toEqual(second.messages);

		const [compaction] = getCompactions(harness);
		const { provider, api, id } = harness.getModel();
		expect(compaction.providerSummary).toMatchObject({ provider, api, model: id, block });
		expect(compaction.providerSummary).not.toHaveProperty("reason");
		// The leading system message stays the one the kept turn was written under.
		expect(compaction.systemMessage).toEqual(second.messages[0]);
		expect(compaction.usage).toEqual(compaction.providerSummary?.usage);
		expect(compaction.usage?.input).toBeGreaterThan(0);

		expect(describeMessages(third.messages)).toEqual([
			"system+block +lookup",
			'assistant: lookup({"key":"b"})',
			"toolResult: value of b",
			expect.stringContaining("summary before turn 2"),
		]);
		// The kept turn reported its usage before the compaction: it is not the size of this request.
		expect(estimateContextTokens(third.messages)).toMatchObject({ usageTokens: 0, lastUsageIndex: null });
		expect(third.messages[0]).toEqual({
			...second.messages[0],
			providerSummary: { provider, api, model: id, block, timestamp: new Date(compaction.timestamp).getTime() },
		});
		expect(getMessageText(harness.session.messages.at(-1))).toBe("done");
	});

	it("declares a tool loaded in the summarized conversation once, directly after the leading system message", async () => {
		let runs = 0;
		const harness = await createHarness({
			tools: [lookup, ring],
			initialActiveToolNames: ["lookup"],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				compactAtTurns([2], { providerSummary: {} }),
				(pi) => {
					// A prompt section that changes in the conversation the block summarizes.
					pi.on("before_agent_start", (event) => {
						if (++runs === 2) {
							event.systemPromptOptions.sections.note = "second";
						}
					});
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			callLookup("b"),
			blockReply(harness),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("one");
		harness.session.setActiveToolsByName(["lookup", "ring"]);
		await harness.session.prompt("two");

		const [, second, summary, third] = requests;
		expect(describeMessages(second.messages)).toEqual([
			"system +lookup",
			"user: one",
			"assistant: first",
			"system +ring",
			"user: two",
		]);
		expect(summary.messages).toEqual(second.messages);

		const [compaction] = getCompactions(harness);
		expect(compaction.systemMessage?.toolsAdded?.map((tool) => tool.name)).toEqual(["lookup"]);
		expect(compaction.providerSummary?.toolsAdded?.map((tool) => tool.name)).toEqual(["ring"]);
		expect(compaction.providerSummary).not.toHaveProperty("toolsRemoved");

		// The tool is declared before the kept turn and not again after it. The block does not carry
		// the prompt section, so it is stated again after the summary and the leading message stays.
		expect(describeMessages(third.messages)).toEqual([
			"system+block +lookup",
			"system +ring",
			'assistant: lookup({"key":"b"})',
			"toolResult: value of b",
			expect.stringContaining("summary before turn 2"),
			"system",
		]);
		expect(getCurrentTools(third.messages).map((tool) => tool.name)).toEqual(["lookup", "ring"]);
		const trailingSystem = third.messages.at(-1);
		expect(trailingSystem?.role === "system" ? trailingSystem.sections?.note : undefined).toContain("second");
		expect(third.messages[0]).toEqual({
			...second.messages[0],
			providerSummary: { ...writer(harness), block, timestamp: new Date(compaction.timestamp).getTime() },
		});
	});

	it("asks for a block on top of a compaction that stored a tool update, and keeps its leading system message", async () => {
		const harness = await createHarness({
			tools: [lookup, ring],
			initialActiveToolNames: ["lookup"],
			settings: { compaction: { enabled: false } },
			// The compaction at turn 2 asks for no block: it stores the tool loaded before it as a tool update.
			extensionFactories: [compactAtTurns([2], {}), compactAtTurns([4], { providerSummary: {} })],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			callLookup("b"),
			callLookup("c"),
			callLookup("d"),
			blockReply(harness),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("one");
		harness.session.setActiveToolsByName(["lookup", "ring"]);
		await harness.session.prompt("two");

		const [, , , fourth, summary, fifth] = requests;
		// The request that produced the kept turn starts with the first tool list and the tool update.
		expect(describeMessages(fourth.messages)).toEqual([
			"system +lookup",
			"system +ring",
			expect.stringContaining("summary before turn 2"),
			'assistant: lookup({"key":"b"})',
			"toolResult: value of b",
			'assistant: lookup({"key":"c"})',
			"toolResult: value of c",
		]);
		expect(summary.options).toMatchObject({ providerSummary: {} });
		expect(summary.messages).toEqual(fourth.messages);

		const [plain, withBlock] = getCompactions(harness);
		expect(plain.toolUpdate?.toolsAdded?.map((tool) => tool.name)).toEqual(["ring"]);
		// The kept turn was written under this leading system message: same prompt, same first tool list.
		expect(withBlock.systemMessage).toEqual(plain.systemMessage);
		expect(withBlock.systemMessage?.toolsAdded?.map((tool) => tool.name)).toEqual(["lookup"]);
		expect(withBlock).not.toHaveProperty("toolUpdate");
		expect(withBlock.providerSummary?.block).toEqual(block);
		expect(withBlock.providerSummary?.toolsAdded?.map((tool) => tool.name)).toEqual(["ring"]);

		expect(describeMessages(fifth.messages)).toEqual([
			"system+block +lookup",
			"system +ring",
			'assistant: lookup({"key":"d"})',
			"toolResult: value of d",
			expect.stringContaining("summary before turn 4"),
		]);
		expect(fifth.messages[0]).toEqual({
			...fourth.messages[0],
			providerSummary: { ...writer(harness), block, timestamp: new Date(withBlock.timestamp).getTime() },
		});
		expect(getCurrentTools(fifth.messages).map((tool) => tool.name)).toEqual(["lookup", "ring"]);
	});

	it("chains a second block on the first and keeps the first leading system message", async () => {
		const harness = await createHarness({
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [compactAtTurns([2, 4], { providerSummary: {} })],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		const secondBlock = { ...block, content: "Second summary." };
		harness.setResponses([
			callLookup("a"),
			callLookup("b"),
			blockReply(harness),
			callLookup("c"),
			callLookup("d"),
			{ ...blockReply(harness), providerSummary: { ...writer(harness), block: secondBlock } },
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("start");

		const [, , , , fourth, secondSummary, fifth] = requests;
		// The second block is asked for on top of the first: block, kept turn, first summary, next turn.
		expect(describeMessages(secondSummary.messages)).toEqual([
			"system+block +lookup",
			'assistant: lookup({"key":"b"})',
			"toolResult: value of b",
			expect.stringContaining("summary before turn 2"),
			'assistant: lookup({"key":"c"})',
			"toolResult: value of c",
		]);
		expect(secondSummary.messages).toEqual(fourth.messages);

		const [first, second] = getCompactions(harness);
		expect(second.systemMessage).toEqual(first.systemMessage);
		expect(second.providerSummary?.block).toEqual(secondBlock);
		expect(describeMessages(fifth.messages)).toEqual([
			"system+block +lookup",
			'assistant: lookup({"key":"d"})',
			"toolResult: value of d",
			expect.stringContaining("summary before turn 4"),
		]);
		expect(fifth.messages[0]).toMatchObject({ providerSummary: { block: secondBlock } });
	});

	it.each([
		{ name: "the model cannot write one", reason: "model", capable: false, keep: "turn", reply: undefined },
		{
			name: "the kept part starts with a user message",
			reason: "cut",
			capable: true,
			keep: "prompt",
			reply: undefined,
		},
		{
			name: "the provider declines",
			reason: "stop: refusal",
			capable: true,
			keep: "turn",
			reply: {
				...fauxAssistantMessage([], { stopReason: "error", errorMessage: "refused" }),
				rawStopReason: "refusal",
			},
		},
		{
			name: "the request fails",
			reason: "error: overloaded",
			capable: true,
			keep: "turn",
			reply: fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded" }),
		},
	] as const)("stores the compaction without a block when $name", async ({ reason, capable, keep, reply }) => {
		let turn = 0;
		const harness = await createHarness({
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event, ctx) => {
						turn++;
						if (turn !== 2) {
							return;
						}
						const prompt = ctx.sessionManager
							.getEntries()
							.findLast((entry) => entry.type === "message" && entry.message.role === "user");
						return {
							entries: [
								{
									type: "compaction",
									summary: "summary before turn 2",
									firstKeptEntryId: keep === "turn" ? event.messageEntryId : (prompt?.id ?? null),
									providerSummary: {},
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const requests = capable ? useSummaryModel(harness) : recordRequests(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			callLookup("b"),
			...(reply ? [reply] : []),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("one");
		await harness.session.prompt("two");

		const [compaction] = getCompactions(harness);
		expect(compaction.providerSummary).toMatchObject({ reason });
		expect(compaction.providerSummary).not.toHaveProperty("block");
		// No request, no usage.
		expect(compaction.providerSummary?.usage !== undefined).toBe(reply !== undefined);
		expect(requests.filter((request) => request.options?.providerSummary)).toHaveLength(reply ? 1 : 0);
		// The compaction is the one Pi stores without the opt-in: system state, summary, kept entries.
		expect(describeMessages(requests.at(-1)?.messages ?? [])).toEqual([
			"system +lookup",
			expect.stringContaining("summary before turn 2"),
			...(keep === "prompt" ? ["user: two"] : []),
			'assistant: lookup({"key":"b"})',
			"toolResult: value of b",
		]);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("done");
	});

	it("stores the compaction without a block when it keeps from the first kept turn of the block before it", async () => {
		let turn = 0;
		let firstKeptEntryId: string | undefined;
		const harness = await createHarness({
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) => {
						turn++;
						if (turn !== 2 && turn !== 3) {
							return;
						}
						firstKeptEntryId ??= event.messageEntryId;
						return {
							entries: [
								...event.entries,
								{
									type: "compaction",
									summary: `summary at turn ${turn}`,
									firstKeptEntryId,
									providerSummary: {},
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([
			callLookup("a"),
			callLookup("b"),
			blockReply(harness),
			callLookup("c"),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("start");

		// Only the first block stands before the kept turns of the second compaction: nothing to summarize.
		const [first, second] = getCompactions(harness);
		expect(first.providerSummary?.block).toEqual(block);
		expect(second.providerSummary).toMatchObject({ reason: "cut", seconds: 0 });
		expect(second.providerSummary).not.toHaveProperty("block");
		expect(requests.filter((request) => request.options?.providerSummary)).toHaveLength(1);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("done");
	});

	it("stores the compaction without a block in a run whose system prompt a handler replaced", async () => {
		const harness = await createHarness({
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				compactAtTurns([2], { providerSummary: {} }),
				(pi) => {
					pi.on("before_agent_start", () => ({ systemPrompt: "forced prompt" }));
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([callLookup("a"), callLookup("b"), fauxAssistantMessage("done")]);

		await harness.session.prompt("start");

		// Every request of the run leads with the forced prompt, below which no block can be read.
		const [compaction] = getCompactions(harness);
		expect(compaction.providerSummary).toMatchObject({ reason: "prompt", seconds: 0 });
		expect(compaction.providerSummary).not.toHaveProperty("block");
		expect(requests.filter((request) => request.options?.providerSummary)).toHaveLength(0);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("done");
	});

	it("stores an overflow compaction without a block and sends no summary request", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							providerSummary: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("completed response"),
		]);

		await harness.session.prompt("x".repeat(5000));

		// The context did not fit the model, so the same messages cannot be summarized by it either.
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({ reason: "overflow", aborted: false });
		const [compaction] = getCompactions(harness);
		expect(compaction.providerSummary).toMatchObject({ reason: "overflow", seconds: 0 });
		expect(compaction.providerSummary).not.toHaveProperty("block");
		expect(requests.filter((request) => request.options?.providerSummary)).toHaveLength(0);
		expect(harness.session.getLastAssistantText()).toBe("completed response");
	});

	it("keeps the hosted clock on summary requests for prefixes with a server deadline", async () => {
		const harness = await createHarness({
			extensionFactories: [compactAtTurns([1], { providerSummary: {} })],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		const model = { ...getBuiltinModel("openai", "gpt-6.3-astra"), provider: harness.getModel().provider };
		await harness.session.setModel(model);
		harness.session.setThinkingLevel("high");
		harness.sessionManager.appendMessage({ role: "system", content: "Test", timestamp: 1 });
		harness.sessionManager.appendMessage({ role: "user", content: "First", timestamp: 2 });
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("prior"),
			provider: model.provider,
			model: model.id,
			api: model.api,
			persistentDeadline: { deadline: "2026-12-14T08:33:20.123456789Z", reason: "activated" },
		});
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("kept"), blockReply(harness)]);
		await harness.session.prompt("next");
		const summary = requests.find((request) => request.options?.providerSummary);
		expect(summary?.options?.persistent).toBe(true);
		expect(summary?.options?.reasoning).toBeUndefined();
		const deadlineMessage = summary?.messages.find(
			(message) =>
				message.role === "assistant" && message.persistentDeadline?.deadline === "2026-12-14T08:33:20.123456789Z",
		);
		expect(deadlineMessage).toBeDefined();
	});

	it("asks for the block at the thinking level of the first kept turn after the level changed", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", reasoning: true }],
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						const lastReply = event.branchEntries.findLast(
							(entry) => entry.type === "message" && entry.message.role === "assistant",
						);
						if (!lastReply) {
							throw new Error("expected an assistant message");
						}
						return {
							compaction: {
								summary: "manual summary",
								firstKeptEntryId: lastReply.id,
								tokensBefore: event.preparation.tokensBefore,
								providerSummary: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([fauxAssistantMessage("first done"), blockReply(harness)]);

		harness.session.setThinkingLevel("high");
		await harness.session.prompt("one");
		harness.session.setThinkingLevel("low");
		await harness.session.compact();

		const [kept, summary] = requests;
		expect(kept.options?.reasoning).toBe("high");
		// The block stands for the request that the kept reply answered, effort included.
		expect(summary.options).toMatchObject({ providerSummary: {}, reasoning: "high" });
		expect(getCompactions(harness)[0].providerSummary).toMatchObject({ block });
	});

	it("replays a non-default firstKept serviceTier on providerSummary and omits Standard/default", async () => {
		const compactOnLastReply = () => (pi: ExtensionAPI) => {
			pi.on("session_before_compact", (event) => {
				const lastReply = event.branchEntries.findLast(
					(entry) => entry.type === "message" && entry.message.role === "assistant",
				);
				if (!lastReply) {
					throw new Error("expected an assistant message");
				}
				return {
					compaction: {
						summary: "manual summary",
						firstKeptEntryId: lastReply.id,
						tokensBefore: event.preparation.tokensBefore,
						providerSummary: {},
					},
				};
			});
		};

		// Steady Priority turn: summary request replays serviceTier: "priority".
		const priorityHarness = await createHarness({
			models: [{ id: "faux-1", reasoning: true }],
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [compactOnLastReply()],
		});
		harnesses.push(priorityHarness);
		const priorityRequests = useSummaryModel(priorityHarness);
		priorityHarness.setResponses([
			{ ...fauxAssistantMessage("priority done"), serviceTier: "priority" },
			blockReply(priorityHarness),
		]);
		await priorityHarness.session.prompt("one");
		await priorityHarness.session.compact();
		expect(priorityRequests[1]?.options).toMatchObject({ providerSummary: {}, serviceTier: "priority" });

		// Standard ("default") turn: summary request omits serviceTier.
		const standardHarness = await createHarness({
			models: [{ id: "faux-1", reasoning: true }],
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [compactOnLastReply()],
		});
		harnesses.push(standardHarness);
		const standardRequests = useSummaryModel(standardHarness);
		standardHarness.setResponses([
			{ ...fauxAssistantMessage("standard done"), serviceTier: "default" },
			blockReply(standardHarness),
		]);
		await standardHarness.session.prompt("one");
		await standardHarness.session.compact();
		expect(standardRequests[1]?.options).toMatchObject({ providerSummary: {} });
		expect(standardRequests[1]?.options?.serviceTier).toBeUndefined();

		// Cross-model switch: do not replay an older model's premium serviceTier onto a different model.
		const switchedHarness = await createHarness({
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: true },
			],
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [compactOnLastReply()],
		});
		harnesses.push(switchedHarness);
		const switchedRequests = useSummaryModel(switchedHarness);
		switchedHarness.setResponses([
			{ ...fauxAssistantMessage("older model ultrafast"), serviceTier: "ultrafast" },
			blockReply(switchedHarness),
		]);
		await switchedHarness.session.prompt("one");
		const targetModel = switchedHarness.getModel("faux-2");
		if (!targetModel) {
			throw new Error("expected faux-2");
		}
		switchedHarness.session.agent.state.model = {
			...targetModel,
			api: "anthropic-messages",
			compat: {
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
			},
		};
		await switchedHarness.session.compact();
		expect(switchedRequests[1]?.options).toMatchObject({ providerSummary: {} });
		expect(switchedRequests[1]?.options?.serviceTier).toBeUndefined();
	});

	it.each([
		["openai", "default", "priority", "default"],
		["openai", "priority", "default", "priority"],
		["openai-codex", "default", "priority", undefined],
		["openai-codex", "priority", undefined, "priority"],
		["chatgpt-rotate", "default", "priority", undefined],
	] as const)(
		"pins %s's recorded %s tier on the wire after a hook switches to %s",
		async (provider, recorded, changed, expected) => {
			const baseModel =
				provider === "chatgpt-rotate"
					? { ...getBuiltinModel("openai", "gpt-6.2-sol"), provider: "chatgpt-rotate" }
					: getBuiltinModel(provider, "gpt-6.2-sol");
			const model = { ...baseModel, baseUrl: "https://responses.test" };
			const token = Buffer.from(
				JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" } }),
			).toString("base64url");
			const apiKey =
				provider === "openai-codex" || provider === "chatgpt-rotate" ? `e30.${token}.sig` : "sk-test-key";
			let tier: "default" | "priority" | undefined = expected;
			const harness = await createHarness({
				settings: { compaction: { enabled: false } },
				extensionFactories: [
					(pi) => {
						if (provider === "chatgpt-rotate") {
							pi.registerProvider("chatgpt-rotate", {
								api: "openai-responses",
								apiKey,
								baseUrl: model.baseUrl,
								models: [
									{
										id: model.id,
										name: model.name,
										reasoning: model.reasoning,
										input: model.input,
										cost: model.cost,
										contextWindow: model.contextWindow,
										maxTokens: model.maxTokens,
										compat: model.compat,
									},
								],
							});
						}
						pi.on("before_provider_request", (event) => {
							if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) {
								throw new Error("Expected object payload");
							}
							const { service_tier: _tier, ...payload } = Object.fromEntries(Object.entries(event.payload));
							return Object.freeze({
								...payload,
								parallel_tool_calls: false,
								...(tier === undefined ? {} : { service_tier: tier }),
							});
						});
					},
					compactAtTurns([1], { providerSummary: {} }),
				],
			});
			harnesses.push(harness);
			harness.session.agent.state.model = model;
			if (provider !== "chatgpt-rotate") {
				await harness.authStorage.modify(provider, async () =>
					provider === "openai-codex"
						? { type: "oauth", access: apiKey, refresh: "unused", expires: Date.now() + 60_000 }
						: { type: "api_key", key: apiKey },
				);
			}
			const requests: ParsedResponsesRequest[] = [];
			const summaryBlock = { type: "compaction", id: "cmp_1", encrypted_content: "encrypted" };
			const fetch: typeof globalThis.fetch = async (_url, init) => {
				requests.push(parseResponsesRequest(init?.body));
				const summary = requests.length === 2;
				const item = summary
					? summaryBlock
					: {
							type: "message",
							id: "msg_1",
							role: "assistant",
							content: [{ type: "output_text", text: "first reply" }],
						};
				const events = [
					{ type: "response.output_item.done", output_index: 0, item },
					{
						type: "response.completed",
						response: {
							id: `resp_${requests.length}`,
							status: "completed",
							output: [item],
							service_tier: recorded,
						},
					},
				];
				tier = changed;
				return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
					headers: { "content-type": "text/event-stream" },
				});
			};
			const codexRouteModel =
				provider === "chatgpt-rotate"
					? { ...getBuiltinModel("openai-codex", "gpt-6.2-sol"), baseUrl: model.baseUrl }
					: undefined;
			harness.session.agent.streamFunction = (reqModel, context, options) => {
				if (!codexRouteModel) {
					return streamSimple(reqModel, context, { ...options, apiKey, fetch, transport: "sse" });
				}
				const onPayload = options?.onPayload;
				// Routing providers expose api: "openai-responses" on the virtual model while dispatching to openai-codex-responses.
				const inner = streamSimple(codexRouteModel, context, {
					...options,
					apiKey,
					fetch,
					transport: "sse",
					onPayload: onPayload ? (payload) => onPayload(payload, reqModel) : undefined,
				});
				const originalResult = inner.result.bind(inner);
				inner.result = async () => ({
					...(await originalResult()),
					provider: reqModel.provider,
					api: reqModel.api,
					model: reqModel.id,
				});
				return inner;
			};

			await harness.session.prompt("one");

			expect(requests).toHaveLength(2);
			expect(requests[0].service_tier).toBe(expected);
			expect(harness.session.messages.find((message) => message.role === "assistant")).toMatchObject({
				serviceTier: recorded,
			});
			expect(requests[1]).toMatchObject({ parallel_tool_calls: false });
			expect(requests[1].input.at(-1)).toEqual({ type: "compaction_trigger" });
			expect("service_tier" in requests[1]).toBe(expected !== undefined);
			expect(requests[1].service_tier).toBe(expected);
			expect(getCompactions(harness)[0].providerSummary).toMatchObject({ block: summaryBlock });
		},
	);

	it("asks for the block of a session_before_compact result, and Escape stops only that request", async () => {
		const harness = await createHarness({
			tools: [lookup],
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						const lastReply = event.branchEntries.findLast(
							(entry) => entry.type === "message" && entry.message.role === "assistant",
						);
						if (!lastReply) {
							throw new Error("expected an assistant message");
						}
						return {
							compaction: {
								summary: "manual summary",
								firstKeptEntryId: lastReply.id,
								tokensBefore: event.preparation.tokensBefore,
								providerSummary: { instructions: "One line." },
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);
		harness.setResponses([
			callLookup("a"),
			fauxAssistantMessage("first done"),
			blockReply(harness),
			fauxAssistantMessage("second done"),
			() => {
				harness.session.abortCompaction();
				return blockReply(harness);
			},
			fauxAssistantMessage("third done"),
		]);

		await harness.session.prompt("one");
		const result = await harness.session.compact();
		await harness.session.prompt("two");

		const [stored] = getCompactions(harness);
		expect(stored.providerSummary).toMatchObject({ block });
		// The result reports the cost of the block request too, as the stored entry does.
		expect(result.usage).toEqual(stored.providerSummary?.usage);
		expect(result.usage).toEqual(stored.usage);
		expect(describeMessages(requests[3].messages)).toEqual([
			"system+block +lookup",
			"assistant: first done",
			expect.stringContaining("manual summary"),
			"user: two",
		]);
		expect(requests[2].messages).toEqual(requests[1].messages);

		await harness.session.compact();
		await harness.session.prompt("three");

		const aborted = getCompactions(harness)[1];
		expect(aborted.summary).toBe("manual summary");
		expect(aborted.providerSummary).toMatchObject({ reason: "aborted" });
		expect(aborted.providerSummary).not.toHaveProperty("block");
		expect(getMessageText(harness.session.messages.at(-1))).toBe("third done");
	});

	it.each(["another model", "a changed conversation", "a forced system prompt"] as const)(
		"sends the summary text in place of the block with %s",
		async (reader) => {
			let changeContext = false;
			let forcePrompt = false;
			const harness = await createHarness({
				models: [{ id: "writer" }, { id: "other" }],
				tools: [lookup],
				settings: { compaction: { enabled: false } },
				extensionFactories: [
					compactAtTurns([2], { providerSummary: {} }),
					(pi) => {
						pi.on("context", (event) =>
							changeContext
								? { messages: event.messages.filter((message) => message.role !== "toolResult") }
								: undefined,
						);
						pi.on("before_agent_start", () => (forcePrompt ? { systemPrompt: "forced prompt" } : undefined));
					},
				],
			});
			harnesses.push(harness);
			useSummaryModel(harness);
			let received: Message[] = [];
			harness.setResponses([
				callLookup("a"),
				callLookup("b"),
				blockReply(harness),
				fauxAssistantMessage("done"),
				(context) => {
					received = context.messages;
					return fauxAssistantMessage("answered");
				},
			]);

			await harness.session.prompt("start");
			if (reader === "another model") {
				const other = harness.getModel("other");
				if (!other) {
					throw new Error("missing model");
				}
				harness.session.agent.state.model = other;
			}
			changeContext = reader === "a changed conversation";
			forcePrompt = reader === "a forced system prompt";
			await harness.session.prompt("next");

			expect(describeMessages(received)).toEqual([
				"system +lookup",
				"user: Summary of the earlier conversation:\n\nRead the task note.",
				'assistant: lookup({"key":"b"})',
				...(reader === "a changed conversation" ? [] : ["toolResult: value of b"]),
				expect.stringContaining("summary before turn 2"),
				"assistant: done",
				...(reader === "another model" ? ["system"] : []),
				"user: next",
			]);
			expect(received[0]).not.toHaveProperty("providerSummary");
			expect(received[0]).toMatchObject(
				reader === "a forced system prompt" ? { role: "system", content: "forced prompt" } : { role: "system" },
			);
		},
	);

	it("preserves providerSummary.toolsAdded, persists post-summary toolsRemoved across immediate resume, and restores on tree navigation", async () => {
		const idleTool = {
			name: "idle_search_tool",
			label: "Idle Search Tool",
			description: "Search-loaded tool that is never called",
			exposure: "deferred" as const,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "idle ok" }], details: undefined }),
		};
		let compactNext = false;
		const harness = await createHarness({
			initialActiveToolNames: ["tool_search"],
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				createToolSearchExtension(),
				(pi) => {
					pi.registerTool(idleTool);
					pi.on("turn_end", (event) => {
						if (!compactNext) {
							return;
						}
						compactNext = false;
						const firstKept = event.context.contextEntries.findLast(
							(entry) => entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant",
						)?.sourceEntry.id;
						return {
							entries: [
								{
									type: "compaction",
									summary: "Rollover with signed summary block.",
									firstKeptEntryId: firstKept ?? null,
									providerSummary: {},
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		useSummaryModel(harness);

		let nextTurnMessages: Message[] = [];
		harness.setResponses([
			// Turn 1: load idle_search_tool via tool_search, never call it.
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "idle search tool" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("loaded idle tool"),
			// Turn 2: ordinary reply; turn_end triggers compaction with providerSummary block keeping this assistant reply.
			fauxAssistantMessage("kept assistant reply"),
			blockReply(harness),
			// Turn 3: capture outgoing messages after rollover.
			(context) => {
				nextTurnMessages = context.messages;
				return fauxAssistantMessage("after rollover");
			},
		]);

		await harness.session.prompt("load idle tool");
		expect(harness.session.getActiveToolNames()).toContain("idle_search_tool");
		const preCompactionLeafId = harness.sessionManager.getLeafId();
		expect(preCompactionLeafId).toBeTruthy();

		compactNext = true;
		await harness.session.prompt("continue without calling idle tool");

		const [stored] = getCompactions(harness);
		expect(stored.providerSummary?.block).toEqual(block);
		// Signed block reflects what was declared before firstKeptEntryId, keeping kept thinking valid.
		expect(stored.providerSummary?.toolsAdded?.map((tool) => tool.name)).toEqual(["idle_search_tool"]);
		// Pruned idle tool removal is persisted on toolUpdate immediately after the compaction summary.
		expect(stored.toolUpdate?.toolsRemoved).toEqual([{ name: "idle_search_tool" }]);
		// Active tool set immediately drops the idle search-loaded tool.
		expect(harness.session.getActiveToolNames()).not.toContain("idle_search_tool");

		// Resume immediately after compaction (before any later turn) with default transcript restore (`usesDefaultTools: true`):
		// the pruned tool must stay unloaded and tree navigation back before compaction restores it.
		const resumed = await createHarness({
			sessionManager: harness.sessionManager,
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [
				createToolSearchExtension(),
				(pi) => {
					pi.registerTool(idleTool);
				},
			],
		});
		harnesses.push(resumed);
		await resumed.session.bindExtensions({});
		expect(resumed.session.getActiveToolNames()).toEqual(["tool_search"]);
		if (preCompactionLeafId === null) {
			throw new Error("Expected pre-compaction leaf id");
		}
		await resumed.session.navigateTree(preCompactionLeafId);
		expect(resumed.session.getActiveToolNames()).toEqual(expect.arrayContaining(["tool_search", "idle_search_tool"]));
		// Restore leaf back to the compaction entry so the next turn test runs on the compacted branch.
		await resumed.session.navigateTree(stored.id);
		expect(resumed.session.getActiveToolNames()).toEqual(["tool_search"]);

		await harness.session.prompt("next window prompt");
		// Next turn keeps the signed block prefix untouched and carries toolsRemoved after the compaction summary.
		expect(getCurrentTools(nextTurnMessages).map((tool) => tool.name)).toEqual(["tool_search"]);
		const summaryIdx = nextTurnMessages.findIndex(
			(message) =>
				message.role === "user" && getMessageText(message).includes("Rollover with signed summary block."),
		);
		const removalIdx = nextTurnMessages.findIndex(
			(message) =>
				message.role === "system" &&
				(message.toolsRemoved?.some((tool) => tool.name === "idle_search_tool") ?? false),
		);
		expect(summaryIdx).toBeGreaterThan(0);
		expect(removalIdx).toBeGreaterThan(summaryIdx);
	});

	it("requests provider summary with maxRetries: 0 and preserves cacheIdentity and outputTokens", async () => {
		const harness = await createHarness({
			tools: [lookup],
			settings: { compaction: { enabled: false } },
			extensionFactories: [compactAtTurns([1], { providerSummary: { instructions: "One line." } })],
		});
		harnesses.push(harness);
		const requests = useSummaryModel(harness);

		harness.setResponses([
			fauxAssistantMessage("kept reply"),
			{
				...fauxAssistantMessage("compact summary payload text"),
				rawStopReason: "compaction",
				providerSummary: { ...writer(harness), block, cacheIdentity: "acct-hash-1" },
			},
		]);

		await harness.session.prompt("turn one");

		const summaryReq = requests.find((req) => req.options?.providerSummary !== undefined);
		expect(summaryReq?.options?.maxRetries).toBe(0);
		expect(summaryReq?.options?.disableContinuation).toBe(true);
		const [stored] = getCompactions(harness);
		expect(stored.providerSummary?.cacheIdentity).toBe("acct-hash-1");
		expect(stored.providerSummary?.usage?.output).toBeGreaterThan(0);
		const lead = harness.sessionManager.buildSessionProjection().messages[0];
		expect(lead.role === "system" ? lead.providerSummary : undefined).toMatchObject({
			cacheIdentity: "acct-hash-1",
			outputTokens: stored.providerSummary?.usage?.output,
		});
	});
});
