import assert from "node:assert/strict";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	createModels,
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { transformMessages } from "@earendil-works/pi-ai/utils/transform-messages";
import {
	type ContextEdit,
	type ContextView,
	type Conversation,
	calculateContextTokens,
	createRegistry,
	defineExtension,
	defineTool,
	estimateContext,
	GenerationTask,
	Harness,
	hook,
	MemoryStorage,
	matchesContextModel,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { chatSetup, openChat, toolsNamed } from "./chat-support.ts";
import { addHooks, addSection, addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";

const WINDOW = 272_000;
const RESERVE = 64_000;
const BLOCKING = WINDOW - RESERVE;
const POLICY = {
	enabled: true,
	providerSummary: "off",
	reserveTokens: RESERVE,
	keepRecentTokens: 30_000,
	backgroundTokens: 0,
} as const;

function text(label: string, tokens: number): string {
	return label.padEnd(tokens * 4, "x");
}

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function required<T>(value: T | undefined): T {
	assert(value !== undefined, "Missing fixture data");
	return value;
}

function lastUser(view: ContextView) {
	return required(view.entries.findLast((entry) => entry.kind === "pi.user"));
}

function lastAssistant(view: ContextView) {
	return required(view.messages.findLast((message) => message.role === "assistant"));
}

async function open(api?: "openai-responses") {
	const setup = chatSetup({
		models: [
			{ id: "faux-1", contextWindow: WINDOW, maxTokens: 900 },
			{ id: "faux-2", contextWindow: WINDOW, maxTokens: 900 },
		],
		...(api === undefined ? {} : { api }),
	});
	addSection(setup.registry, "preamble", () => "You are helpful.", { tag: false });
	setup.settings.stream = { cacheRetention: "none" };
	setup.settings.compaction = POLICY;
	const requests: Message[][] = [];
	const summaries: Message[][] = [];
	let summary = fauxAssistantMessage("SUMMARY");
	let nextReply: AssistantMessage | undefined;
	setup.faux.setResponses(
		Array.from({ length: 16 }, () => (request, options) => {
			const lead = request.messages.at(0);
			if (
				options?.providerSummary !== undefined ||
				(lead?.role === "system" &&
					typeof lead.content === "string" &&
					lead.content.startsWith("You are a context summarization assistant"))
			) {
				summaries.push([...request.messages]);
				return summary;
			}
			requests.push([...request.messages]);
			const reply = nextReply ?? fauxAssistantMessage("ANSWER");
			nextReply = undefined;
			return reply;
		}),
	);
	const { harness, root } = await openChat(new MemoryStorage(), setup);
	harness.resume();
	return {
		harness,
		root,
		setup,
		requests,
		summaries,
		replyOnce: (message: AssistantMessage) => {
			nextReply = message;
		},
		setSummary: (message: AssistantMessage) => {
			summary = message;
		},
	};
}

async function turn(conversation: Conversation, content: string) {
	const submission = await conversation.submit({ type: "input", content }, context);
	const settled = await submission.wait(context);
	expect(settled).toMatchObject({ status: "done" });
	return conversation.context(context);
}

async function edit(conversation: Conversation, ...edits: ContextEdit[]) {
	const write = await conversation.submit({ type: "write", entry: { kind: "app.edit", edits } }, context);
	expect((await write.wait(context)).status).toBe("done");
}

function measuredTokens(message: AssistantMessage): number {
	return message.usage.totalTokens;
}

describe("threshold compaction measures the active Durable context", () => {
	// PSA-330: the meter and the next threshold check share the provider's replay, not its bill.
	it.each(["prompt receipt", "output only"] as const)("does not budget omitted length output (%s)", async (usage) => {
		const chat = await open();
		try {
			chat.setup.settings.compaction = { ...POLICY, reserveTokens: WINDOW - 300, keepRecentTokens: 120 };
			if (usage === "output only") {
				addHooks(chat.setup.registry, GenerationTask, {
					afterResponse: (message) => {
						if (message.stopReason === "length") {
							message.usage = { ...message.usage, input: 0, totalTokens: message.usage.output };
						}
					},
				});
			}
			const model = required(chat.setup.models.getModel("faux", "faux-1"));
			const first = await turn(chat.root, text("first", 40));
			const pending = text("pending", 40);
			chat.replyOnce(
				fauxAssistantMessage(
					{ type: "thinking", thinking: text("discarded", 900), thinkingSignature: "opaque".repeat(100) },
					{ stopReason: "length" },
				),
			);
			const view = await turn(chat.root, pending);
			const omitted = lastAssistant(view);
			expect(omitted).toMatchObject({ stopReason: "length", usage: { output: 900 } });
			const billed = await chat.harness.snapshot(UsageDoc, chat.root.id, context);
			expect(billed?.models["faux/faux-1"]?.output).toBe(lastAssistant(first).usage.output + 900);
			const next = await turn(chat.root, text("next", 80));
			const sent = transformMessages(required(chat.requests.at(-1)), model);
			expect(sent).toContainEqual(expect.objectContaining({ role: "user", content: pending }));
			expect(sent).not.toContainEqual(expect.objectContaining({ role: "assistant", stopReason: "length" }));
			expect(chat.summaries).toHaveLength(0);
			expect(next.head).toBeUndefined();
			expect(estimateContext(view, [], model)).toBe(
				usage === "prompt receipt"
					? omitted.usage.input
					: measuredTokens(lastAssistant(first)) + calculateContextTokens([user(pending)], { model }),
			);
		} finally {
			await chat.harness.close(context);
		}
	});

	// PSA-330: an omitted reply is neither a cut candidate nor a reason to cut its pending input.
	it("does not use a reasoning-only length stop to select a manual cut", async () => {
		const chat = await open();
		try {
			chat.setup.settings.compaction = { ...POLICY, keepRecentTokens: 120 };
			chat.replyOnce(
				fauxAssistantMessage({ type: "thinking", thinking: text("omitted", 900) }, { stopReason: "length" }),
			);
			const view = await turn(chat.root, "Keep this question");
			expect(lastAssistant(view).stopReason).toBe("length");
			const id = await chat.root.compact(undefined, context);
			expect((await chat.harness.waitForTask(id, context)).state.outcome).toEqual({
				status: "completed",
				result: {},
			});
			expect(chat.summaries).toHaveLength(0);
			expect((await chat.root.context(context)).head).toBeUndefined();
		} finally {
			await chat.harness.close(context);
		}
	});

	it.each(["declared API", "stamped route"] as const)(
		"uses a stored receipt from a %s only for its model",
		async (mode) => {
			const setup = chatSetup({ api: "openai-responses", models: [{ id: "faux-1", contextWindow: WINDOW }] });
			setup.settings.compaction = POLICY;
			const base = setup.faux.getModel();
			const provider = mode === "declared API" ? base.provider : "router";
			const nativeApi = "openai-codex-responses";
			const catalog: Model<Api> =
				mode === "declared API"
					? { ...base, contextUsageApis: [base.api, nativeApi] }
					: { ...base, underlyingProvider: provider };
			const inputTokens = BLOCKING - 20_000;
			const reply = fauxAssistantMessage("Answer");
			const receipt: AssistantMessage = {
				...reply,
				provider: mode === "declared API" ? provider : "native",
				api: nativeApi,
				model: mode === "declared API" ? catalog.id : "native-model",
				usage: { ...reply.usage, input: inputTokens, output: 1, totalTokens: inputTokens + 1 },
				...(mode === "stamped route" ? { contextModel: { provider, api: catalog.api, model: catalog.id } } : {}),
			};
			let offered = catalog;
			const models = createModels();
			models.setProvider({
				...setup.faux.provider,
				getModels: () => [offered],
				streamSimple: () => {
					const stream = createAssistantMessageEventStream();
					const message = structuredClone(receipt);
					stream.push({ type: "done", reason: "stop", message });
					stream.end(message);
					return stream;
				},
			});
			const { harness, root } = await openChat(new MemoryStorage(), { ...setup, models });
			harness.resume();
			try {
				const model = () => required(models.getModel(base.provider, base.id));
				const view = await turn(root, text("Original", 40_000));
				const input = lastUser(view);
				const stored = lastAssistant(view);
				expect(stored).toMatchObject(receipt);
				expect(estimateContext(view, [], model())).toBe(receipt.usage.totalTokens);

				const direct = { ...base, api: receipt.api, provider: receipt.provider, id: receipt.model };
				const unrelated = { ...direct, provider: "unrelated", contextUsageApis: [base.api, nativeApi] };
				const replay = estimateContext(view, [], unrelated);
				expect(replay).toBeLessThan(80_000);
				expect(estimateContext(view, [], direct)).toBe(
					mode === "stamped route" ? replay : receipt.usage.totalTokens,
				);
				expect(estimateContext(view, [], { ...catalog, id: "different-model" })).toBeLessThan(80_000);

				// The catalog can change while this exact committed tail stays visible.
				offered =
					mode === "declared API" ? { ...catalog, contextUsageApis: [base.api] } : { ...catalog, api: nativeApi };
				expect(estimateContext(view, [], model())).toBeLessThan(80_000);
				offered = catalog;
				await edit(root, { target: input.id, action: "omit" });
				const edited = await root.context(context);
				const stale = lastAssistant(edited);
				expect(stale).toEqual({ ...stored, contextUsage: "stale-prefix" });
				expect(matchesContextModel(stale, model())).toBe(true);
				expect(edited.entries.findLast((entry) => entry.kind === "pi.assistant")?.model).toEqual([stored]);
				expect(estimateContext(edited, [], model())).toBeLessThan(1_000);
				await edit(root, { target: input.id, action: "replace", messages: required(input.model) });
				expect(estimateContext(await root.context(context), [], model())).toBe(receipt.usage.totalTokens);

				// Replay alone is below the unchanged threshold; the provider measurement crosses it on this turn.
				const next = await turn(root, text("Continue", 40_000));
				expect(next.head?.kind).toBe("pi.compaction");
			} finally {
				await harness.close(context);
			}
		},
	);

	it.each([
		["omit", 180_000, false],
		["expand", 40_000, true],
		["unchanged", 180_000, true],
		["replace assistant", 130_000, true],
	] as const)("uses the current prefix after %s", async (mode, size, compacted) => {
		const chat = await open();
		try {
			const view = await turn(chat.root, text("original", size));
			const input = lastUser(view);
			if (mode === "omit") {
				await edit(chat.root, { target: input.id, action: "omit" });
			}
			if (mode === "expand") {
				await edit(chat.root, { target: input.id, action: "replace", messages: [user(text("expanded", 180_000))] });
			}
			if (mode === "replace assistant") {
				const original = required(view.entries.findLast((entry) => entry.kind === "pi.assistant"));
				await edit(chat.root, {
					target: original.id,
					action: "replace",
					messages: [{ ...lastAssistant(view), content: [{ type: "text", text: text("rewritten", 60_000) }] }],
				});
			}
			const active = await turn(chat.root, text("next", 40_000));
			expect(chat.summaries).toHaveLength(compacted ? 1 : 0);
			expect(active.head?.kind).toBe(compacted ? "pi.compaction" : undefined);
		} finally {
			await chat.harness.close(context);
		}
	});

	it.each(["trailing edit", "new anchor", "restored edit", "fork before edit", "original cutoff"] as const)(
		"keeps provider usage with %s",
		async (mode) => {
			const chat = await open();
			try {
				const before = await turn(chat.root, text("original", 40_000));
				const input = lastUser(before);
				const cutoff = required(before.entries.at(-1)).id;
				let branch = chat.root;
				let measured = before;
				if (mode === "trailing edit") {
					await chat.root.submit(
						{ type: "write", entry: { kind: "app.trailing", model: [user("trailing")] } },
						context,
					);
					const trailing = required((await chat.root.context(context)).entries.at(-1));
					await edit(chat.root, { target: trailing.id, action: "omit" });
				} else {
					await edit(chat.root, { target: input.id, action: "omit" });
					if (mode === "new anchor") {
						measured = await turn(chat.root, text("fresh", 40_000));
					}
					if (mode === "restored edit") {
						const original = required(input.model?.[0]);
						assert(original.role === "user");
						const { timestamp, content, role } = original;
						await edit(chat.root, {
							target: input.id,
							action: "replace",
							messages: [{ timestamp, content, role }],
						});
					}
					if (mode === "fork before edit") {
						branch = await chat.root.fork(cutoff, { ownership: { kind: "ownerless" } }, context);
					}
				}
				const anchor = lastAssistant(measured);
				const model = required(chat.setup.models.getModel("faux", "faux-1"));
				const view =
					mode === "original cutoff"
						? await branch.context(context, { at: cutoff })
						: await branch.context(context);
				const extra = user(text("next", 10));
				expect(estimateContext(view, [extra], model)).toBe(
					measuredTokens(anchor) + calculateContextTokens([extra], { model }),
				);
			} finally {
				await chat.harness.close(context);
			}
		},
	);

	it.each(["omit the second input", "restore the first input"] as const)(
		"retains an earlier matching measurement when edits %s",
		async (mode) => {
			const chat = await open();
			try {
				const first = await turn(chat.root, text("first", 2_000));
				const input = lastUser(first);
				const anchor = lastAssistant(first);
				const secondInput = text("second", 40_000);
				if (mode === "restore the first input") {
					await edit(chat.root, { target: input.id, action: "omit" });
				}
				const second = await turn(chat.root, secondInput);
				const suffix: Message[] = [lastAssistant(second)];
				if (mode === "restore the first input") {
					await edit(chat.root, { target: input.id, action: "replace", messages: required(input.model) });
					suffix.unshift(user(secondInput));
				} else {
					await edit(chat.root, { target: lastUser(second).id, action: "omit" });
				}
				const model = required(chat.setup.models.getModel("faux", "faux-1"));
				const active = await chat.root.context(context);
				expect(estimateContext(active, [], model)).toBe(
					measuredTokens(anchor) + calculateContextTokens(suffix, { model }),
				);
				expect(estimateContext(structuredClone(active), [], model)).toBe(estimateContext(active, [], model));
			} finally {
				await chat.harness.close(context);
			}
		},
	);

	it("keeps a fork's old cutoff and starts a fresh measurement after a reset", async () => {
		const chat = await open();
		try {
			const original = await turn(chat.root, text("original", 180_000));
			const entry = lastUser(original);
			await edit(chat.root, { target: entry.id, action: "omit" });
			const edited = await chat.root.context(context);
			const fork = await chat.root.fork(
				required(edited.entries.at(-1)).id,
				{ ownership: { kind: "ownerless" } },
				context,
			);
			await chat.root.reset("Handoff", context);
			const reset = await chat.root.context(context);
			expect(reset.head?.kind).toBe("pi.reset");
			const after = await turn(chat.root, text("fresh", 40_000));
			const model = required(chat.setup.models.getModel("faux", "faux-1"));
			expect(estimateContext(after, [], model)).toBe(measuredTokens(lastAssistant(after)));
			await turn(fork, text("fork", 40_000));
			expect(chat.summaries).toHaveLength(0);
		} finally {
			await chat.harness.close(context);
		}
	});

	it.each(["reorder results", "add an ignored duplicate", "change the first result"])(
		"compares the tool replay after an edit can %s",
		async (mode) => {
			const chat = await open();
			try {
				addTool(
					chat.setup.registry,
					defineTool({
						name: "lookup",
						description: "Returns one result",
						parameters: obj({}),
						execute: async () => ({ output: [{ type: "text", text: "Found" }] }),
					}),
				);
				await chat.root.configure({ tools: toolsNamed(chat.setup, "lookup") }, context);
				chat.replyOnce(
					fauxAssistantMessage(
						[fauxToolCall("lookup", {}, { id: "c1" }), fauxToolCall("lookup", {}, { id: "c2" })],
						{ stopReason: "toolUse" },
					),
				);
				const initial = await turn(chat.root, "Call both tools");
				const entries = initial.entries.filter((entry) => entry.kind === "pi.tool-result");
				const first = required(entries.at(0));
				const second = required(entries.at(1));
				const a = required(first.model?.[0]);
				const b = required(second.model?.[0]);
				assert(a.role === "toolResult" && b.role === "toolResult" && a.toolCallId !== b.toolCallId);
				await edit(
					chat.root,
					{ target: first.id, action: "replace", messages: [b, a] },
					{ target: second.id, action: "omit" },
				);
				const measured = await turn(chat.root, "Measure this replay");
				const changed = mode === "change the first result";
				const different = { ...a, content: [{ type: "text" as const, text: "Different result" }] };
				let replacement = [a, b];
				if (mode === "add an ignored duplicate") {
					replacement = [b, a, different];
				}
				if (changed) {
					replacement = [b, different, a];
				}
				await edit(chat.root, { target: first.id, action: "replace", messages: replacement });
				const active = await chat.root.context(context);
				expect(active.messages.filter((message) => message.role === "toolResult")).toEqual(
					changed ? [different, b] : [a, b],
				);
				const model = required(chat.setup.models.getModel("faux", "faux-1"));
				expect(estimateContext(active, [], model) === measuredTokens(lastAssistant(measured))).toBe(!changed);
			} finally {
				await chat.harness.close(context);
			}
		},
	);

	it.each(["faux-1", "faux-2"])("prices a native window summary as sent to %s", async (modelId) => {
		const chat = await open("openai-responses");
		try {
			const writer = required(chat.setup.models.getModel("faux", "faux-1"));
			Object.assign(writer, {
				compat: {
					supportsMidConvoEffort: true,
					supportsMidConvoSystemMessages: true,
					supportsAdditionalTools: true,
					supportsMidConvoToolChanges: true,
				},
			});
			await turn(chat.root, text("old", 40_000));
			await turn(chat.root, text("kept", 40_000));
			chat.setup.settings.compaction = { ...POLICY, providerSummary: "window" };
			chat.setSummary({
				...fauxAssistantMessage(""),
				providerSummary: {
					api: "openai-responses",
					provider: "faux",
					model: writer.id,
					outputTokens: 12_000,
					block: { type: "compaction", encrypted_content: "opaque" },
				},
			});
			const compact = await chat.harness.waitForTask(await chat.root.compact(undefined, context), context);
			const outcome = compact.state.outcome;
			expect(outcome.status, JSON.stringify(outcome)).toBe("completed");
			assert(outcome.status === "completed", "No summary submission");
			const written = await chat.harness.submission(required(outcome.result.submissionId), context);
			expect((await written?.wait(context))?.status).toBe("done");
			const view = await chat.root.context(context);
			expect(view.messages[0]).toMatchObject({ role: "system", providerSummary: { outputTokens: 12_000 } });
			chat.setup.settings.compaction = POLICY;
			chat.setSummary(fauxAssistantMessage("SUMMARY"));
			await chat.root.configure({ model: { provider: "faux", modelId } }, context);
			await turn(chat.root, text("next", 138_000));
			const switched = modelId !== writer.id;
			expect(chat.summaries).toHaveLength(switched ? 1 : 2);
			const sent = required(chat.requests.at(-1));
			expect(
				sent.some(
					(message) =>
						message.role === "system" &&
						(message.providerSummary !== undefined || message.providerSummaryBoundary === true),
				),
			).toBe(false);
			expect(
				calculateContextTokens(sent, { model: required(chat.setup.models.getModel("faux", modelId)) }),
			).toBeLessThanOrEqual(BLOCKING);
			expect(
				sent.some(
					(message) =>
						message.role === "user" &&
						typeof message.content === "string" &&
						message.content.includes("summary is not available"),
				),
			).toBe(switched);
		} finally {
			await chat.harness.close(context);
		}
	});
});

it.each([
	["unchanged", 45_900],
	["omitted", 64_000],
	["restored", 45_887],
	["trailing edit", 45_900],
] as const)("dispatches the correct provider output budget when history is %s", async (mode, maxTokens) => {
	const provider = "anthropic";
	const modelId = "claude-opus-4-6";
	const budget = 64_000;
	const models = createModels({
		credentials: {
			read: async (name) => (name === provider ? { type: "api_key", key: "sk-ant-test" } : undefined),
			list: async () => [],
			modify: async (_name, update) => update(undefined),
			delete: async () => undefined,
		},
	});
	models.setProvider(anthropicProvider());
	Object.assign(required(models.getModel(provider, modelId)), {
		baseUrl: "https://durable-test.invalid",
		contextWindow: 230_000,
		maxTokens: budget,
	});
	const requests: string[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		requests.push(await new Request(input, init).text());
		const usage = { input_tokens: requests.length === 2 ? 180_000 : 40, output_tokens: 1 };
		const events = [
			{
				type: "message_start",
				message: {
					id: "msg_test",
					type: "message",
					role: "assistant",
					model: modelId,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage,
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "OK" } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		];
		return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "copy-request",
			hooks: [hook(GenerationTask, { beforeRequest: ({ messages }) => ({ messages: structuredClone(messages) }) })],
		}),
	);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { compaction: { ...POLICY, enabled: false }, stream: { cacheRetention: "none", maxRetries: 0 } },
		},
		context,
	);
	vi.stubGlobal("fetch", fetch);
	try {
		const root = await harness.root(context, { agent: { model: { provider, modelId } } });
		await turn(root, "Start");
		const before = await turn(root, text("long input", 180_000));
		const entry = lastUser(before);
		const receipt = required(before.entries.findLast((record) => record.kind === "pi.assistant"));
		if (mode === "omitted" || mode === "restored") {
			await edit(root, { target: entry.id, action: "omit" });
		}
		if (mode === "restored") {
			await turn(root, "Transient request without the long input");
			await edit(root, { target: entry.id, action: "replace", messages: required(entry.model) });
		}
		if (mode === "trailing edit") {
			await root.submit({ type: "write", entry: { kind: "app.trailing", model: [user("trailing")] } }, context);
			const trailing = required((await root.context(context)).entries.at(-1));
			await edit(root, { target: trailing.id, action: "omit" });
		}
		const settled = await turn(root, "Continue");
		expect(requests).toHaveLength(mode === "restored" ? 4 : 3);
		const sent = required(requests.at(-1));
		expect(requests[1]).toContain("long inputxxxx");
		expect(sent.includes("long inputxxxx")).toBe(mode !== "omitted");
		const payload: unknown = JSON.parse(sent);
		expect(payload).toMatchObject({ max_tokens: maxTokens });
		expect(sent.includes("contextUsage")).toBe(false);
		const original = settled.entries.find((record) => record.id === receipt.id);
		expect(original?.model?.[0]).toMatchObject({ usage: { input: 180_000 } });
		expect(original?.model?.[0]).not.toHaveProperty("contextUsage");
	} finally {
		await harness.close(context);
	}
});
