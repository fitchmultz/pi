import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	type ContextView,
	type ConversationId,
	calculateContextTokens,
	defineTool,
	type EntryId,
	type EntryRecord,
	estimateContentTokens,
	GenerationTask,
	type JsonObject,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { selectCut, serializeConversation } from "../src/harness/compaction.ts";
import { orderToolResults } from "../src/harness/context.ts";
import { idFromNumber } from "../src/ids.ts";
import { chatSetup } from "./chat-support.ts";
import {
	answer,
	failure,
	firstUserText,
	history,
	MANUAL,
	OVERFLOW,
	open,
	result,
	summary,
	text,
	turn,
	user,
	userText,
} from "./harness-compaction-support.ts";
import { addHooks, addSection, addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { required } from "./task-support.ts";

// ─── Range selection ──────────────────────────────────────────────────────

let nextId: number;
beforeEach(() => {
	nextId = 1;
});
function entry(kind: string, model: Message[], head?: number): EntryRecord {
	return {
		id: idFromNumber<EntryId>(nextId++),
		conversationId: idFromNumber<ConversationId>(1),
		kind,
		model,
		...(head === undefined ? {} : { head: idFromNumber<EntryId>(head) }),
	};
}
const assistant = (
	content: string,
	calls: string[] = [],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage => ({
	...fauxAssistantMessage([{ type: "text", text: content }, ...calls.map((id) => fauxToolCall("read", {}, { id }))]),
	stopReason,
});
const toolResult = (callId: string, content: string): Message => ({
	role: "toolResult",
	toolCallId: callId,
	toolName: "read",
	content: [{ type: "text", text: content }],
	isError: false,
	timestamp: 0,
});

/** A view over `entries` whose contributions are their models, with excluded assistants removed. */
function view(entries: EntryRecord[], head?: EntryRecord): ContextView {
	const all = head === undefined ? entries : [head, ...entries];
	const contributions = all.map((record) =>
		(record.model ?? []).filter(
			(message) => message.role !== "assistant" || !["error", "aborted", "deferred"].includes(message.stopReason),
		),
	);
	return { head, entries: all, contributions, messages: orderToolResults(contributions.flat()) };
}

describe("range selection", () => {
	it("prices only replayable signatures and keeps an unsent media turn together", () => {
		const signed = assistant("ok");
		signed.content.unshift({ type: "thinking", thinking: "plan", thinkingSignature: "x".repeat(350) });
		const visible = estimateContentTokens(signed);
		expect(calculateContextTokens([signed])).toBe(visible + 400);
		expect(calculateContextTokens([signed], { provider: "another" })).toBe(visible);
		const entries = [
			entry("pi.user", [user("old")]),
			entry("pi.assistant", [assistant("accepted")]),
			entry("pi.user", [user("description")]),
			entry("pi.user", [
				{ role: "user", timestamp: 1, content: [{ type: "image", mimeType: "image/png", data: "AA==" }] },
			]),
			entry("pi.user", [user(text("caption", 200))]),
		];
		expect(selectCut(view(entries), 50)).toBe(2);
	});

	it("keeps about keepRecentTokens and cuts at the first candidate at or after the budget (spec §8.7 example)", () => {
		const entries = [
			entry("pi.user", [user(text("1", 10))]),
			entry("pi.assistant", [assistant("2", ["c1"])]),
			entry("pi.tool-result", [toolResult("c1", text("3", 3000))]),
			entry("pi.assistant", [assistant(text("4", 10))]),
			entry("pi.user", [user(text("5", 10))]),
			entry("pi.assistant", [assistant(text("6", 10))]),
		];
		expect(selectCut(view(entries), 2000)).toBe(3);
	});

	it("cuts at a user entry", () => {
		const entries = [
			entry("pi.user", [user(text("u1", 100))]),
			entry("pi.assistant", [assistant(text("a1", 100))]),
			entry("pi.user", [user(text("u2", 100))]),
			entry("pi.assistant", [assistant(text("a2", 100))]),
		];
		expect(selectCut(view(entries), 150)).toBe(2);
	});

	it("cuts at an assistant in the middle of one long run and never at a tool result", () => {
		const entries = [entry("pi.user", [user("do it")])];
		for (let index = 0; index < 5; index++) {
			entries.push(entry("pi.assistant", [assistant(`step ${index}`, [`c${index}`])]));
			entries.push(entry("pi.tool-result", [toolResult(`c${index}`, text(`r${index}`, 100))]));
		}
		const cut = required(selectCut(view(entries), 150));
		// The budget is reached at the fourth result; the cut is the last call, whose result it keeps.
		expect(entries[cut].kind).toBe("pi.assistant");
		expect(cut).toBe(9);
	});

	it("never cuts at a display-only entry where the budget is reached (#10407)", () => {
		const entries = [
			entry("pi.user", [user(text("u1", 100))]),
			entry("pi.assistant", [assistant(text("a1", 100))]),
			entry("chat.message", []),
			entry("pi.assistant", [assistant(text("a2", 100))]),
		];
		// The budget is reached at a1; the display-only entry after it is skipped for the assistant a2.
		expect(selectCut(view(entries), 150)).toBe(1);
		expect(selectCut(view(entries), 50)).toBe(3);
	});

	it("declines a cut when the last signed call and result exceed the replay ceiling", () => {
		const signed = assistant("a", ["c"]);
		signed.content.unshift({ type: "thinking", thinking: "brief", thinkingSignature: "s".repeat(5000) });
		const entries = [
			entry("pi.user", [user("go")]),
			entry("pi.assistant", [signed]),
			entry("pi.tool-result", [toolResult("c", "result")]),
		];
		expect(selectCut(view(entries), 100)).toBeUndefined();
		entries[2] = entry("pi.tool-result", [toolResult("c", text("large", 200))]);
		expect(selectCut(view(entries), 100)).toBeUndefined();
		entries.push(entry("pi.user", [user("next")]));
		expect(selectCut(view(entries), 100)).toBe(3);
	});

	it("uses the same signature charge for the cut as for replay", () => {
		const signed = assistant("reply");
		signed.content.push({ type: "thinking", thinking: "plan", thinkingSignature: "x".repeat(140) });
		const next = user("next");
		expect(calculateContextTokens([signed, next])).toBeGreaterThan(100);
		expect(
			selectCut(
				view([
					entry("pi.user", [user(text("old", 200))]),
					entry("pi.assistant", [signed]),
					entry("pi.user", [next]),
				]),
				100,
			),
		).toBe(2);
	});

	it("keeps an unseen tool attachment and its call before later user input", () => {
		const entries = [
			entry("pi.user", [user("read")]),
			entry("pi.assistant", [assistant("reading", ["c"], "toolUse")]),
			entry("pi.tool-result", [
				{
					role: "toolResult",
					toolCallId: "c",
					toolName: "read",
					timestamp: 1,
					isError: false,
					content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
				},
			]),
			entry("pi.user", [user(text("compare", 200))]),
		];
		expect(selectCut(view(entries), 50)).toBe(1);
	});

	it("keeps a huge last tool result together with its assistant", () => {
		const entries = [
			entry("pi.user", [user("u")]),
			entry("pi.assistant", [assistant("a", ["c"])]),
			entry("pi.tool-result", [toolResult("c", text("big", 5000))]),
		];
		expect(selectCut(view(entries), 100)).toBe(1);
	});

	it("never cuts at a system entry or an excluded error or aborted answer", () => {
		const entries = [
			entry("pi.user", [user(text("u1", 100))]),
			entry("pi.assistant", [assistant(text("a1", 100))]),
			entry("pi.system", [{ role: "system", content: "", sections: { s: text("s", 100) }, timestamp: 0 }]),
			entry("pi.assistant", [assistant(text("err", 100), [], "error")]),
			entry("pi.assistant", [assistant(text("stopped", 100), [], "aborted")]),
			entry("pi.assistant", [assistant(text("a2", 100))]),
		];
		// The walk reaches 150 at the system entry; the excluded answers after it contribute nothing.
		expect(selectCut(view(entries), 150)).toBe(5);
	});

	it("follows edited contributions: an omitted entry adds nothing and is no candidate", () => {
		const entries = [
			entry("pi.user", [user(text("u1", 100))]),
			entry("pi.assistant", [assistant(text("a1", 100))]),
			entry("pi.user", [user(text("u2", 100))]),
			entry("pi.assistant", [assistant(text("a2", 100))]),
		];
		const plain = view(entries);
		expect(selectCut(plain, 150)).toBe(2);
		const contributions = plain.contributions.map((messages, index) => (index === 2 ? [] : messages));
		const omitted = { ...plain, contributions, messages: orderToolResults(contributions.flat()) };
		expect(selectCut(omitted, 150)).toBe(1);
	});

	it("does not cut at a user entry that a result of the preceding call still follows", () => {
		const entries = [
			entry("pi.user", [user(text("u1", 100))]),
			entry("pi.assistant", [assistant("a", ["c"])]),
			entry("pi.user", [user(text("steer", 100))]),
			entry("pi.tool-result", [toolResult("c", text("r", 100))]),
			entry("pi.assistant", [assistant(text("a2", 100))]),
		];
		// The budget is reached at the steer; its result follows it, so the cut moves to the next assistant.
		expect(selectCut(view(entries), 250)).toBe(4);
	});

	it("finds nothing when the budget is never reached or only the marker precedes the cut", () => {
		const small = [entry("pi.user", [user("hi")]), entry("pi.assistant", [assistant("hello")])];
		expect(selectCut(view(small), 150)).toBeUndefined();
		const marker = entry("pi.compaction", [user("summary")], nextId + 1);
		// The budget is reached at the only entry after the marker, so the marker alone would be summarized.
		expect(selectCut(view([entry("pi.user", [user(text("u", 200))])], marker), 150)).toBeUndefined();
	});

	it("summarizes an earlier summary marker first", () => {
		const marker = entry("pi.compaction", [user("EARLIER")], nextId + 1);
		const kept = [
			entry("pi.user", [user(text("u1", 100))]),
			entry("pi.assistant", [assistant(text("a1", 100))]),
			entry("pi.user", [user(text("u2", 100))]),
			entry("pi.assistant", [assistant(text("a2", 100))]),
		];
		const selected = view(kept, marker);
		expect(selectCut(selected, 150)).toBe(3);
		expect(serializeConversation(selected.contributions.slice(0, 3).flat())).toMatch(/^\[Input\]: EARLIER/);
	});
});

describe("native summaries", () => {
	it("pins one policy for the prompt and tools, then resolves the next run afresh", async () => {
		const chat = await open();
		const seen: number[] = [];
		addSection(chat.setup.registry, "budget", ({ agent, policy }) => {
			seen.push(agent.policy.keepRecentTokens, policy.keepRecentTokens);
			chat.setup.settings.compaction = { ...MANUAL, keepRecentTokens: 500 };
			return;
		});
		addTool(
			chat.setup.registry,
			defineTool({
				name: "inspect_budget",
				description: "Read budget",
				parameters: obj({}),
				async execute(_args, api, ctx) {
					seen.push(api.policy.keepRecentTokens, (await api.agent(ctx)).policy.keepRecentTokens);
					return { output: [] };
				},
			}),
		);
		chat.faux.agent.push(fauxAssistantMessage([fauxToolCall("inspect_budget", {})], { stopReason: "toolUse" }));
		await turn(chat, "read the budget", "done");
		await turn(chat, "and now?", "new run");
		expect(seen).toEqual([150, 150, 150, 150, 150, 150, 500, 500]);
	});

	for (const [api, mode] of [
		["anthropic-messages", "prefix"],
		["openai-responses", "window"],
	] as const) {
		it.each([mode, "auto"] as const)(`projects a ${mode} block once with %s`, async (providerSummary) => {
			const setup = chatSetup({ api });
			const model = required(setup.models.getModel("faux", "faux-1"));
			Object.assign(model, {
				underlyingProvider: "wire",
				input: ["text", "document"],
				compat: {
					supportsMidConvoEffort: true,
					supportsMidConvoSystemMessages: true,
					supportsAdditionalTools: true,
					supportsMidConvoToolChanges: true,
				},
			});
			const chat = await open({ policy: { ...MANUAL, providerSummary, keepRecentTokens: 250 } }, setup);
			const document = {
				type: "document",
				mimeType: "application/pdf",
				filename: "note.pdf",
				data: btoa("%PDF-1.7\n%%EOF"),
			} as const;
			chat.faux.agent.push(answer("read it"));
			await (await chat.root.submit({ type: "input", content: [document] }, context)).wait(context);
			expect((await chat.root.context(context)).messages.find((m) => m.role === "user")?.content).toMatchObject([
				{ blobRef: expect.stringMatching(/^sha256-/) as unknown },
			]);
			await chat.root.submit(
				{
					type: "write",
					entry: { kind: "app.update", model: [{ role: "system", content: "later", timestamp: 1 }] },
				},
				context,
			);
			await history(chat);
			const block: JsonObject =
				mode === "prefix"
					? { type: "compaction", content: "summary", signature: "sig" }
					: { type: "compaction", encrypted_content: "opaque" };
			chat.faux.summaries.push({
				...answer(""),
				providerSummary: { provider: "wire", api, model: model.id, block },
			});
			const outcome = await result(chat, await chat.root.compact("focus", context));
			expect(outcome.status).toBe("completed");
			const options = required(chat.faux.summaryRequests[0].options);
			expect(chat.faux.summaryRequests[0].messages.find((m) => m.role === "user")?.content).toEqual([document]);
			expect(options.providerSummary).toEqual({ instructions: "focus" });
			expect(chat.faux.summaryRequests[0].messages[0]?.role).toBe("system");
			expect(options.disableContinuation).toBe(true);
			const live = required(required(chat.faux.agentRequests.at(-1)).options);
			expect(options.sessionId).toBe(live.sessionId);
			expect(options.connectionKey).toBe(
				mode === "window" ? `compaction:${required(live.connectionKey)}` : undefined,
			);
			const compacted = await chat.root.context(context);
			expect(compacted.messages[0]).toMatchObject({
				role: "system",
				sections: { preamble: "You are helpful." },
				providerSummary: { block, scope: mode },
			});
			expect(
				compacted.messages.filter(
					(message) => message.role === "system" && message.providerSummaryBoundary === true,
				),
			).toHaveLength(mode === "window" ? 1 : 0);
			expect(firstUserText(compacted.messages)).toContain("u3");
			expect(compacted.messages.some((m) => m.role === "system" && m.content === "later")).toBe(false);
			await turn(chat, "next", "ok");
			const next = required(chat.faux.agentRequests.at(-1)).messages;
			expect(next[0]).toMatchObject({ providerSummary: { block } });
			expect(
				next.filter((message) => message.role === "system" && message.sections?.preamble !== undefined),
			).toHaveLength(1);
			expect(next.at(-1)).toMatchObject({ role: "user", content: "next" });
			let hookStandIn: unknown;
			addHooks(setup.registry, GenerationTask, {
				beforeRequest: ({ messages }) => {
					hookStandIn = messages.find((message) => message.role === "user");
				},
			});
			Object.assign(model, { underlyingProvider: "another" });
			await turn(chat, "after switch", "ok");
			const switched = required(chat.faux.agentRequests.at(-1)).messages;
			expect(
				switched.some(
					(m) => m.role === "system" && (m.providerSummary !== undefined || m.providerSummaryBoundary === true),
				),
			).toBe(false);
			const fallback =
				mode === "prefix"
					? "Summary of the earlier conversation:\n\nsummary"
					: "The earlier conversation was summarized. Its summary is not available to this model.";
			expect(hookStandIn).toMatchObject({ role: "user", content: fallback, origin: { kind: "pi" } });
			expect(firstUserText(switched)).toBe(`[pi] ${fallback} [/pi]`);
			expect((await chat.root.context(context)).messages[0]).toMatchObject({ providerSummary: { block } });
		});
	}

	it.each(["empty", "error", "abort", "throw", "timeout"] as const)(
		"falls back to a text summary on native %s",
		async (how) => {
			const setup = chatSetup({ api: "openai-responses" });
			Object.assign(required(setup.models.getModel("faux", "faux-1")), {
				compat: {
					supportsMidConvoEffort: true,
					supportsMidConvoSystemMessages: true,
					supportsAdditionalTools: true,
				},
			});
			const chat = await open({ policy: { ...MANUAL, providerSummary: "window" } }, setup);
			await history(chat);
			const before = required(await chat.harness.snapshot(UsageDoc, chat.root.id, context)).models["faux/faux-1"]
				.input;
			const calls = vi.spyOn(setup.models, "completeSimple");
			const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
			if (how === "throw") {
				calls.mockRejectedValueOnce(new Error("unsupported"));
			} else if (how === "timeout") {
				const timeout = new AbortController();
				timeoutSpy.mockReturnValueOnce(timeout.signal);
				chat.faux.summaries.push(({ options }) => {
					timeout.abort();
					required(required(options).signal).throwIfAborted();
					return failure("timed out");
				});
			} else {
				chat.faux.summaries.push(
					{
						empty: answer(""),
						error: failure("bad request"),
						abort: fauxAssistantMessage("", { stopReason: "aborted" }),
					}[how],
				);
			}
			chat.faux.summaries.push(summary("fallback"));
			await result(chat, await chat.root.compact(undefined, context));
			expect(timeoutSpy).toHaveBeenCalledWith(120_000);
			expect(chat.faux.summaryRequests.map(({ options }) => options?.signal?.aborted).includes(true)).toBe(
				how === "timeout",
			);
			expect(chat.faux.summaryRequests.at(-1)?.options?.signal?.aborted).toBe(false);
			expect(chat.faux.summaryRequests).toHaveLength(how === "throw" ? 1 : 2);
			expect(firstUserText((await chat.root.context(context)).messages)).toContain("fallback");
			const after = required(await chat.harness.snapshot(UsageDoc, chat.root.id, context)).models["faux/faux-1"]
				.input;
			const billed = calls.mock.settledResults.reduce(
				(total, call) => (call.type === "fulfilled" ? total + call.value.usage.input : total),
				0,
			);
			expect(after - before).toBe(billed);
		},
	);

	it.each(["user cut", "overflow"])("skips native compaction on %s", async (reason) => {
		const setup = chatSetup({ api: "anthropic-messages" });
		Object.assign(required(setup.models.getModel("faux", "faux-1")), {
			compat: {
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
			},
		});
		const chat = await open({ policy: { ...MANUAL, providerSummary: "prefix", enabled: true } }, setup);
		await history(chat);
		chat.faux.summaries.push(summary());
		if (reason === "overflow") {
			chat.faux.agent.push(failure(OVERFLOW));
			await turn(chat, text("u4", 100), "fits");
		} else {
			await result(chat, await chat.root.compact(undefined, context));
		}
		expect(chat.faux.summaryRequests).toHaveLength(1);
		expect(chat.faux.summaryRequests[0].options?.providerSummary).toBeUndefined();
	});

	it("keeps a window checkpoint on a recoverable length stop", async () => {
		const setup = chatSetup({ api: "openai-responses" });
		const model = required(setup.models.getModel("faux", "faux-1"));
		Object.assign(model, {
			underlyingProvider: "wire",
			compat: {
				supportsMidConvoEffort: true,
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
			},
		});
		const chat = await open(
			{
				policy: {
					...MANUAL,
					providerSummary: "auto",
					enabled: true,
					reserveTokens: -100_000,
					keepRecentTokens: 250,
				},
			},
			setup,
		);
		await history(chat);
		const first: JsonObject = { type: "compaction", encrypted_content: "first" };
		chat.faux.summaries.push({
			...answer(""),
			providerSummary: { provider: "wire", api: "openai-responses", model: model.id, block: first },
		});
		expect((await result(chat, await chat.root.compact(undefined, context))).status).toBe("completed");
		expect(chat.faux.summaryRequests).toHaveLength(1);
		await turn(chat, text("u4", 100), text("a4", 100));

		const refreshed: JsonObject = { type: "compaction", encrypted_content: "refreshed" };
		chat.faux.summaries.push({
			...answer(""),
			providerSummary: { provider: "wire", api: "openai-responses", model: model.id, block: refreshed },
		});
		chat.faux.agent.push(fauxAssistantMessage("partial", { stopReason: "length" }));
		chat.faux.agent.push(answer("retried"));
		const input = await chat.root.submit({ type: "input", content: "go" }, context);
		expect((await input.wait(context)).status).toBe("done");

		expect(chat.faux.summaryRequests).toHaveLength(2);
		const request = chat.faux.summaryRequests[1];
		expect(request.options?.providerSummary).toEqual({});
		expect(request.options?.connectionKey).toMatch(/^compaction:/u);
		expect(request.messages[0]).toMatchObject({ role: "system", providerSummary: { block: first } });
		expect(
			request.messages.some(
				(message) => message.role === "user" && userText(message).includes("not available to this model"),
			),
		).toBe(false);
		expect(required(chat.faux.agentRequests.at(-1)).messages[0]).toMatchObject({
			role: "system",
			providerSummary: { block: refreshed },
		});
		expect((await chat.root.context(context)).messages[0]).toMatchObject({
			providerSummary: { block: refreshed },
		});
	});
});

describe("serialization", () => {
	it("writes a transcript, truncates tool results, and omits system messages and thinking", () => {
		const call = fauxToolCall("read", { path: "a.ts" }, { id: "c" });
		const messages: Message[] = [
			{ role: "system", content: "", sections: { s: "hidden" }, timestamp: 0 },
			{ ...user("hello"), origin: { kind: "human" } },
			user("no sender"),
			{ ...user("build passed"), origin: { kind: "agent", name: "reviewer" } },
			{
				...fauxAssistantMessage([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "sure" }, call]),
			},
			toolResult("c", "y".repeat(2500)),
		];
		const serialized = serializeConversation(messages);
		expect(serialized).not.toContain("hidden");
		expect(serialized).toContain("[User]: hello");
		expect(serialized).toContain("[Input]: no sender");
		expect(serialized).toContain("\n\n[agent:reviewer] build passed [/agent]\n\n");
		expect(serialized).not.toContain("hmm");
		expect(serialized).not.toContain("[Assistant thinking]");
		expect(serialized).toContain("[Assistant]: sure");
		expect(serialized).toContain('[Assistant tool calls]: read(path="a.ts")');
		expect(serialized).toContain(`[Tool result]: ${"y".repeat(2000)}\n\n[... 500 more characters truncated]`);
	});
});

describe("context contributions", () => {
	it("apply edits carried by an older head marker in the range", async () => {
		const chat = await open();
		const sender = '<sender kind="agent" session="s2" name="Reviewer"/>';
		const said = "The build passed.";
		const ids = await chat.root.commit(async (tx) => {
			const a = await tx.appendEntry(chat.root.id, {
				kind: "pi.harness.input",
				data: { author: { kind: "agent", session: "s2", name: "Reviewer" } },
				model: [
					{
						...user(""),
						content: [
							{ type: "text", text: sender },
							{ type: "text", text: said },
						],
					},
				],
			});
			const b = await tx.appendEntry(chat.root.id, { kind: "app.note", model: [user("b")] });
			// An older marker that omits b, then a newer one whose range still contains the older marker.
			await tx.appendEntry(chat.root.id, {
				kind: "app.head",
				head: a.id,
				edits: [{ target: b.id, action: "omit" }],
			});
			const c = await tx.appendEntry(chat.root.id, { kind: "app.note", model: [user("c")] });
			await tx.appendEntry(chat.root.id, { kind: "app.head", head: a.id, model: [user("H")] });
			return { a: a.id, b: b.id, c: c.id };
		}, context);
		const state = await chat.root.context(context);
		expect(state.entries.map((record) => record.id).slice(1)).toEqual([ids.a, ids.b, ids.c]);
		const report = `${sender}\n${said}`;
		expect(state.contributions.map((messages) => messages.map(userText))).toEqual([["H"], [report], [], ["c"]]);
		expect(state.messages.map(userText)).toEqual(["H", report, "c"]);
		// The summarizer sees the same contributions: the omitted entry stays out.
		chat.setup.settings.compaction = { ...MANUAL, keepRecentTokens: 1 };
		chat.faux.summaries.push(summary());
		await result(chat, await chat.root.compact(undefined, context));
		const prompt = userText(chat.faux.summaryRequests[0].messages[1]);
		expect(prompt).toContain(`<conversation>\n[Input]: H\n\n[Input]: ${report}\n</conversation>`);
	});
});
