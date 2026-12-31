import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
	type CompactionResult,
	CompactionTask,
	defineTool,
	type EntryRecord,
	MemoryStorage,
	ProviderDoc,
	type TaskId,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { allEntries, chatSetup, openChat, toolsNamed, waitFor } from "./chat-support.ts";
import {
	answer,
	BLOCKING,
	type Chat,
	compactionTasks,
	failure,
	firstUserText,
	gated,
	history,
	kinds,
	live,
	MANUAL,
	open,
	result,
	script,
	summary,
	text,
	turn,
	user,
	userText,
} from "./harness-compaction-support.ts";
import { addHooks, addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { deferred, settled } from "./task-support.ts";

describe("manual compaction", () => {
	it("places the summary at once when idle and keeps raw history", async () => {
		const chat = await open();
		await history(chat);
		const before = await allEntries(chat.root);
		const usageBefore = (await chat.harness.snapshot(UsageDoc, chat.root.id, context))!.models["faux/faux-1"]!;
		chat.faux.summaries.push(summary());

		const id = await chat.root.compact("focus on files", context);
		const outcome = await result(chat, id);
		expect(outcome.status).toBe("completed");
		const submissionId = outcome.status === "completed" ? outcome.result.submissionId : undefined;
		const placed = await (await chat.harness.submission(submissionId!, context))!.wait(context);
		expect(placed.status).toBe("done");

		// Raw history is unchanged; one summary entry heads the first kept entry, u3.
		const after = await allEntries(chat.root);
		expect(after.slice(0, before.length)).toEqual(before);
		const marker = after.at(-1)!;
		const u3 = before.find((record) => userText(record.model?.[0]).startsWith("u3"))!;
		expect(marker).toMatchObject({ kind: "pi.compaction", head: u3.id, data: { reason: "manual" } });
		expect(placed.status === "done" && placed.entry).toBe(marker.id);
		expect(userText(marker.model?.[0])).toBe(
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\nSUMMARY\n</summary>",
		);

		// The model context is the summary followed by the kept entries.
		const view = await chat.root.context(context);
		expect(view.messages.map(userText)).toEqual([userText(marker.model?.[0]), text("u3", 100), text("a3", 100)]);

		// The summarizer saw the serialized prefix, the prompt, and the instructions, without tools or caching.
		const request = chat.faux.summaryRequests[0]!;
		expect(request.messages).toHaveLength(2);
		const prompt = userText(request.messages[1]);
		expect(prompt).toMatch(/^<conversation>\n\[User\]: u1 /);
		expect(prompt).toContain("[Assistant]: a2 ");
		expect(prompt).not.toContain("u3 ");
		expect(prompt).toContain("## Goal");
		expect(prompt.endsWith("\n\nAdditional focus: focus on files")).toBe(true);
		expect(request.options).toMatchObject({
			cacheRetention: "none",
			disableContinuation: true,
			sessionId: (await chat.harness.snapshot(ProviderDoc, chat.root.id, context))!.sessionId,
		});
		expect(request.options?.connectionKey).toBeUndefined();
		expect(request.options?.deferred).toBeUndefined();

		// The summarizer's spend is in the ledger, and nothing counts it again later.
		const usage = (await chat.harness.snapshot(UsageDoc, chat.root.id, context))!.models["faux/faux-1"]!;
		expect(usage.input).toBeGreaterThan(usageBefore.input);
		await turn(chat, "next", "done");
		const agent = chat.faux.agentRequests.at(-1)!.messages;
		// The next request: one complete system baseline leading the summary, the kept turn, and the new input (#10904).
		expect(agent.map((message) => message.role)).toEqual(["system", "user", "user", "assistant", "user"]);
		expect(agent[0]).toMatchObject({ sections: { preamble: "You are helpful." } });
	});

	// Regression coverage for #10424.
	it("creates provider state before a legacy conversation's summarization request", async () => {
		const chat = await open();
		await history(chat);
		await chat.root.commit((tx) => tx.retireDoc(ProviderDoc, chat.root.id), context);
		expect(await chat.harness.snapshot(ProviderDoc, chat.root.id, context)).toBeUndefined();
		chat.faux.summaries.push(summary());
		expect((await result(chat, await chat.root.compact(undefined, context))).status).toBe("completed");
		const stored = await chat.harness.snapshot(ProviderDoc, chat.root.id, context);
		expect(stored?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
		expect(chat.faux.summaryRequests[0]!.options?.sessionId).toBe(stored?.sessionId);
	});

	it("keeps working while busy and places the summary at the next final boundary", async () => {
		const chat = await open();
		await history(chat);
		const gate = deferred();
		const reached = deferred();
		chat.faux.agent.push(gated(gate, answer("late answer"), reached));
		const input = await chat.root.submit({ type: "input", content: "busy" }, context);
		await reached.promise;
		chat.faux.summaries.push(summary());
		const outcome = await result(chat, await chat.root.compact(undefined, context));
		const submissionId = outcome.status === "completed" ? outcome.result.submissionId! : undefined;
		expect((await (await chat.harness.submission(submissionId!, context))!.status(context)).status).toBe("queued");
		gate.resolve();
		expect((await input.wait(context)).status).toBe("done");
		const placed = await (await chat.harness.submission(submissionId!, context))!.wait(context);
		expect(placed.status).toBe("done");
		// The summary follows the answer; the kept range still includes the busy turn.
		expect((await kinds(chat.root)).slice(-3)).toEqual(["pi.user", "pi.assistant", "pi.compaction"]);
	});

	it("places a queued summary at postTools and the run continues in the compacted context", async () => {
		const chat = await open();
		addTool(
			chat.setup.registry,
			defineTool({
				name: "wait",
				description: "wait",
				parameters: obj({}),
				execute: async () => ({ output: [{ type: "text", text: "waited" }] }),
			}),
		);
		await chat.root.configure({ tools: toolsNamed(chat.setup, "wait") }, context);
		await history(chat);
		const gate = deferred();
		const reached = deferred();
		chat.faux.agent.push(
			gated(gate, fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }), reached),
		);
		chat.faux.agent.push(answer("after tools"));
		const input = await chat.root.submit({ type: "input", content: "use a tool" }, context);
		await reached.promise;
		chat.faux.summaries.push(summary());
		await result(chat, await chat.root.compact(undefined, context));
		gate.resolve();
		expect((await input.wait(context)).status).toBe("done");
		// The continuation request starts with the new baseline, then the summary, ahead of the kept tool call (#10904).
		const continuation = chat.faux.agentRequests.at(-1)!.messages;
		expect(continuation[0]?.role).toBe("system");
		expect(userText(continuation[1])).toContain("<summary>\nSUMMARY\n</summary>");
		expect((await kinds(chat.root)).slice(-4)).toEqual([
			"pi.tool-result",
			"pi.compaction",
			"pi.system",
			"pi.assistant",
		]);
	});

	it("runs follow-ups left by a failed run after placing the summary", async () => {
		const chat = await open();
		await history(chat);
		const gate = deferred();
		const reached = deferred();
		chat.faux.agent.push(gated(gate, failure("bad request"), reached));
		const failed = await chat.root.submit({ type: "input", content: "fails" }, context);
		await reached.promise;
		const followUp = await chat.root.submit({ type: "input", content: "follow-up" }, context);
		gate.resolve();
		expect((await failed.wait(context)).status).toBe("unanswered");
		expect((await followUp.status(context)).status).toBe("queued");

		chat.faux.summaries.push(summary());
		chat.faux.agent.push(answer("followed"));
		await result(chat, await chat.root.compact(undefined, context));
		expect((await followUp.wait(context)).status).toBe("done");
		const request = chat.faux.agentRequests.at(-1)!.messages;
		expect(firstUserText(request)).toContain("SUMMARY");
		expect(request.some((message) => userText(message) === "follow-up")).toBe(true);
	});

	it("does not make the conversation busy: a submission during summarization starts its run at once", async () => {
		const chat = await open();
		await history(chat);
		const summaryGate = deferred();
		const summaryReached = deferred();
		chat.faux.summaries.push(gated(summaryGate, summary(), summaryReached));
		const id = await chat.root.compact(undefined, context);
		await summaryReached.promise;
		const answerGate = deferred();
		const answerReached = deferred();
		chat.faux.agent.push(gated(answerGate, answer("a4"), answerReached));
		const input = await chat.root.submit({ type: "input", content: "u4" }, context);
		// Placed and answered immediately with the uncompacted context, not queued behind the compaction.
		expect((await input.status(context)).status).toBe("placed");
		await answerReached.promise;
		expect(firstUserText(chat.faux.agentRequests.at(-1)!.messages)).toBe(text("u1", 100));
		// The summary is ready while the run is busy, so it queues and lands after the answer.
		summaryGate.resolve();
		const outcome = await result(chat, id);
		const submission = (await chat.harness.submission(
			(outcome.status === "completed" ? outcome.result.submissionId : undefined)!,
			context,
		))!;
		expect((await submission.status(context)).status).toBe("queued");
		answerGate.resolve();
		expect((await input.wait(context)).status).toBe("done");
		expect((await submission.wait(context)).status).toBe("done");
		expect((await kinds(chat.root)).slice(-3)).toEqual(["pi.user", "pi.assistant", "pi.compaction"]);
	});

	it("settles stale on reset and counts its spend without placing the summary", async () => {
		const chat = await open();
		await history(chat);
		const input = async () =>
			(await chat.harness.snapshot(UsageDoc, chat.root.id, context))!.models["faux/faux-1"]!.input;
		const before = await input();
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		const id = await chat.root.compact(undefined, context);
		await reached.promise;
		await chat.root.reset(undefined, context);
		gate.resolve();
		const outcome = await result(chat, id);
		const submission = (await chat.harness.submission(
			(outcome.status === "completed" ? outcome.result.submissionId : undefined)!,
			context,
		))!;
		expect(await submission.status(context)).toMatchObject({ status: "unanswered", reason: "stale" });
		expect(await input()).toBeGreaterThan(before);
		expect(await kinds(chat.root)).not.toContain("pi.compaction");
		expect((await chat.root.context(context)).head?.kind).toBe("pi.reset");
	});

	it("lets the compaction that cuts furthest win, whatever finishes first", async () => {
		const chat = await open();
		await history(chat);
		const first = deferred();
		const firstReached = deferred();
		chat.faux.summaries.push(gated(first, summary("FIRST"), firstReached));
		const early = await chat.root.compact(undefined, context);
		await firstReached.promise;
		await turn(chat, text("u4", 100), text("a4", 100));
		chat.faux.summaries.push(summary("SECOND"));
		const later = await result(chat, await chat.root.compact(undefined, context));
		expect(later.status).toBe("completed");
		first.resolve();
		const outcome = await result(chat, early);
		const submissionId = outcome.status === "completed" ? outcome.result.submissionId! : undefined;
		// The early compaction cut at u3, before the later cut at u4.
		expect(await (await chat.harness.submission(submissionId!, context))!.status(context)).toMatchObject({
			status: "unanswered",
			reason: "stale",
		});
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("SECOND");
	});

	it("places an older-selected summary that cuts later than the newer one", async () => {
		const chat = await open();
		await history(chat);
		// A: small budget, late cut; selected first, finishes last.
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary("A"), reached));
		const a = await chat.root.compact(undefined, context);
		await reached.promise;
		// B: larger budget, earlier cut; placed first.
		chat.setup.settings.compaction = { ...MANUAL, keepRecentTokens: 350 };
		chat.faux.summaries.push(summary("B"));
		await result(chat, await chat.root.compact(undefined, context));
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("B");
		gate.resolve();
		const outcome = await result(chat, a);
		const submissionId = outcome.status === "completed" ? outcome.result.submissionId! : undefined;
		expect((await (await chat.harness.submission(submissionId!, context))!.status(context)).status).toBe("done");
		const messages = (await chat.root.context(context)).messages;
		expect(firstUserText(messages)).toContain("<summary>\nA\n</summary>");
		expect(messages.slice(1).map(userText)).toEqual([text("u3", 100), text("a3", 100)]);
	});

	for (const [order, keeps, stale] of [
		["before", [150, 350], true],
		["at", [150, 150], false],
		["after", [350, 150], false],
	] as const) {
		it(`places two queued summaries in one boundary when the second cuts ${order} the first`, async () => {
			const chat = await open();
			await history(chat);
			const gate = deferred();
			const reached = deferred();
			chat.faux.agent.push(gated(gate, answer("done"), reached));
			const input = await chat.root.submit({ type: "input", content: "busy" }, context);
			await reached.promise;
			const submissions = [];
			for (const [index, keep] of keeps.entries()) {
				chat.setup.settings.compaction = { ...MANUAL, keepRecentTokens: keep };
				chat.faux.summaries.push(summary(`S${index}`));
				const outcome = await result(chat, await chat.root.compact(undefined, context));
				submissions.push(outcome.status === "completed" ? outcome.result.submissionId! : undefined);
			}
			gate.resolve();
			await input.wait(context);
			const statuses = [];
			for (const id of submissions)
				statuses.push((await (await chat.harness.submission(id!, context))!.wait(context)).status);
			expect(statuses).toEqual(["done", stale ? "unanswered" : "done"]);
		});
	}

	it("is aborted by Conversation.abort(); an already queued summary survives it", async () => {
		const chat = await open();
		await history(chat);
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		const id = await chat.root.compact(undefined, context);
		await reached.promise;
		expect((await live(chat)).compactions).toHaveLength(1);
		await chat.root.abort(context);
		expect((await result(chat, id)).status).toBe("aborted");
		expect((await live(chat)).compactions).toBeUndefined();
		expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);

		// Queued while busy, then Esc: the queued write stays and lands with the next run's boundary.
		const gate = deferred();
		const busy = deferred();
		chat.faux.agent.push(gated(gate, answer("never"), busy));
		await chat.root.submit({ type: "input", content: "busy" }, context);
		await busy.promise;
		chat.faux.summaries.push(summary());
		const queued = await result(chat, await chat.root.compact(undefined, context));
		await chat.root.abort(context);
		const submissionId = queued.status === "completed" ? queued.result.submissionId! : undefined;
		const submission = (await chat.harness.submission(submissionId!, context))!;
		expect((await submission.status(context)).status).toBe("queued");
		expect(await submission.abort(context)).toBe("aborted");
		await turn(chat, "next", "ok");
		expect(await submission.status(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);
	});

	it("is ordinary work: idle waits include it", async () => {
		const chat = await open();
		await history(chat);
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		const id = await chat.root.compact(undefined, context);
		await reached.promise;
		const wait = chat.root.waitForIdle(context);
		expect(await settled(wait)).toBe(false);
		gate.resolve();
		await wait;
		expect((await chat.harness.getTask(id, context))?.state.status).toBe("terminal");
	});

	it("enables scheduling right after open", async () => {
		const setup = chatSetup();
		const faux = script(setup);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		setup.settings.compaction = { ...MANUAL, keepRecentTokens: 10 };
		const id = await root.compact(undefined, context);
		// getTask() only reads, so progress here comes from compact() itself.
		await waitFor(async () => (await harness.getTask(id, context))?.state.status === "terminal");
		expect((await harness.getTask(id, context))?.state).toMatchObject({
			outcome: { status: "completed", result: {} },
		});
		expect(faux.summaryRequests).toHaveLength(0);
		await harness.close(context);
	});
});

describe("compaction outcomes", () => {
	it("completes without a summary when there is nothing to compact", async () => {
		const chat = await open();
		await turn(chat, "hi", "hello");
		const outcome = await result(chat, await chat.root.compact(undefined, context));
		expect(outcome).toEqual({ status: "completed", result: {} });
		expect(chat.faux.summaryRequests).toHaveLength(0);
		expect((await live(chat)).compactions).toBeUndefined();
	});

	it("asks beforeCompact: the first decision wins, a throw is reported and skipped", async () => {
		const chat = await open();
		const seen: unknown[] = [];
		addHooks(chat.setup.registry, CompactionTask, {
			beforeCompact: () => {
				throw new Error("hook broke");
			},
		});
		addHooks(chat.setup.registry, CompactionTask, {
			beforeCompact: (compaction) => {
				seen.push(compaction);
				return { kind: "summary", summary: "FROM HOOK" };
			},
		});
		addHooks(chat.setup.registry, CompactionTask, { beforeCompact: () => ({ kind: "decline" }) });
		await history(chat);
		const outcome = await result(chat, await chat.root.compact("why", context));
		expect(outcome.status).toBe("completed");
		expect(chat.faux.summaryRequests).toHaveLength(0);
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("<summary>\nFROM HOOK\n</summary>");
		expect(chat.setup.reports).toEqual([expect.objectContaining({ message: "hook broke" })]);
		const compaction = seen[0] as { entries: EntryRecord[]; messages: Message[]; firstKept: number };
		expect(compaction).toMatchObject({ reason: "manual", instructions: "why" });
		expect(compaction.entries.map((record) => record.kind)).toEqual([
			"pi.user",
			"pi.system",
			"pi.assistant",
			"pi.user",
			"pi.assistant",
		]);
		expect(compaction.messages.filter((message) => message.role !== "system").map(userText)).toEqual([
			text("u1", 100),
			text("a1", 100),
			text("u2", 100),
			text("a2", 100),
		]);
	});

	it("fails with no_model without a configured model", async () => {
		const chat = await open();
		await history(chat);
		await chat.root.configure({ model: null }, context);
		const outcome = await result(chat, await chat.root.compact(undefined, context));
		expect(outcome).toMatchObject({ status: "failed", error: { detail: { reason: "no_model" } } });
		expect((await live(chat)).compactions).toBeUndefined();
	});

	/** Input tokens a compaction added to the ledger. */
	async function compactionInput(chat: Chat, run: () => Promise<unknown>): Promise<number> {
		const input = async () =>
			(await chat.harness.snapshot(UsageDoc, chat.root.id, context))!.models["faux/faux-1"]!.input;
		const before = await input();
		await run();
		return (await input()) - before;
	}

	it("retries a retryable error with the pinned request and counts every attempt once", async () => {
		const single = await open();
		await history(single);
		await single.root.configure({ thinkingLevel: "high" }, context);
		single.faux.summaries.push(summary());
		const once = await compactionInput(single, async () =>
			result(single, await single.root.compact(undefined, context)),
		);
		expect(once).toBeGreaterThan(0);

		const chat = await open();
		await history(chat);
		await chat.root.configure({ thinkingLevel: "high" }, context);
		chat.setup.settings.stream = { timeoutMs: 1234, deferred: true };
		chat.faux.summaries.push(async () => {
			// Changed during the attempt: the retry still uses the pinned request.
			await chat.root.configure({ thinkingLevel: "low" }, context);
			chat.setup.settings.stream = { timeoutMs: 1 };
			return failure("overloaded");
		});
		chat.faux.summaries.push(summary());
		const twice = await compactionInput(chat, async () => {
			expect((await result(chat, await chat.root.compact(undefined, context))).status).toBe("completed");
		});
		expect(chat.faux.summaryRequests).toHaveLength(2);
		expect(twice).toBe(2 * once);
		const sessionId = (await chat.harness.snapshot(ProviderDoc, chat.root.id, context))!.sessionId;
		for (const request of chat.faux.summaryRequests) {
			expect(request.options).toMatchObject({
				reasoning: "high",
				timeoutMs: 1234,
				cacheRetention: "none",
				sessionId,
			});
			expect(request.options?.deferred).toBeUndefined();
		}
	});

	it.each([
		{ decision: { kind: "decline" }, placesSummary: false },
		{ decision: { kind: "summary", summary: "HOOK" }, placesSummary: true },
	] as const)(
		"does not call or bill the model when beforeCompact returns $decision.kind",
		async ({ decision, placesSummary }) => {
			const chat = await open();
			addHooks(chat.setup.registry, CompactionTask, { beforeCompact: () => decision });
			await history(chat);
			expect(
				await compactionInput(chat, async () => {
					const outcome = await result(chat, await chat.root.compact(undefined, context));
					expect(outcome).toMatchObject({ status: "completed", result: {} });
				}),
			).toBe(0);
			expect(chat.faux.summaryRequests).toHaveLength(0);
			expect((await chat.root.context(context)).head?.kind === "pi.compaction").toBe(placesSummary);
		},
	);

	// #13546: a cap at 0.8 * reserveTokens left too little room for thinking at high levels.
	it("sets no maxTokens and sends no tools", async () => {
		const chat = await open();
		addTool(
			chat.setup.registry,
			defineTool({
				name: "read",
				description: "read",
				parameters: obj({}),
				execute: async () => ({ output: [] }),
			}),
		);
		await chat.root.configure({ tools: toolsNamed(chat.setup, "read") }, context);
		await history(chat);
		chat.setup.settings.compaction = { ...MANUAL, reserveTokens: 2000 };
		chat.faux.summaries.push(summary());
		await result(chat, await chat.root.compact(undefined, context));
		const request = chat.faux.summaryRequests[0]!;
		expect(request.options?.maxTokens).toBeUndefined();
		expect(request.messages).toHaveLength(2);
		expect(request.messages.some((message) => message.role === "system" && message.toolsAdded !== undefined)).toBe(
			false,
		);
	});

	for (const [name, response, message] of [
		["retries run out", failure("overloaded"), "Summarization failed: overloaded"],
		["a non-retryable error", failure("bad request"), "Summarization failed: bad request"],
		[
			"a length stop",
			fauxAssistantMessage("partial", { stopReason: "length" }),
			"Summarization hit the token limit; the summary is incomplete",
		],
		[
			"a tool call",
			fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "stop" }),
			"Summarization attempted to call a tool",
		],
		["empty text", answer("  "), "Summarization produced no text"],
	] as const) {
		it(`fails with model_error on ${name}`, async () => {
			const chat = await open();
			await history(chat);
			for (let index = 0; index < 3; index++) chat.faux.summaries.push(response);
			const outcome = await result(chat, await chat.root.compact(undefined, context));
			expect(outcome).toMatchObject({ status: "failed", error: { message, detail: { reason: "model_error" } } });
			// The retry policy allows two retries after the first attempt.
			expect(chat.faux.summaryRequests).toHaveLength(name === "retries run out" ? 3 : 1);
			expect((await live(chat)).compactions).toBeUndefined();
			expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);
		});
	}
});

describe("compaction and the inbox", () => {
	async function queuedSummary(chat: Chat, content = "SUMMARY") {
		chat.faux.summaries.push(summary(content));
		const outcome = await result(chat, await chat.root.compact(undefined, context));
		return (await chat.harness.submission(
			(outcome.status === "completed" ? outcome.result.submissionId : undefined)!,
			context,
		))!;
	}

	async function busy(chat: Chat, reply = answer("done")) {
		const gate = deferred();
		const reached = deferred();
		chat.faux.agent.push(gated(gate, reply, reached));
		const input = await chat.root.submit({ type: "input", content: "busy" }, context);
		await reached.promise;
		return { input, release: () => gate.resolve() };
	}

	it("places a reset queued after the summary last, and makes a summary queued after a reset stale", async () => {
		for (const order of ["summary first", "reset first"] as const) {
			const chat = await open();
			await history(chat);
			const run = await busy(chat);
			let submission: Awaited<ReturnType<typeof queuedSummary>>;
			if (order === "summary first") {
				submission = await queuedSummary(chat);
				await chat.root.reset(undefined, context);
			} else {
				await chat.root.reset(undefined, context);
				submission = await queuedSummary(chat);
			}
			run.release();
			await run.input.wait(context);
			const settled = await submission.wait(context);
			expect(settled.status).toBe(order === "summary first" ? "done" : "unanswered");
			expect((await kinds(chat.root)).at(-1)).toBe("pi.reset");
			expect((await chat.root.context(context)).head?.kind).toBe("pi.reset");
		}
	});

	it("places a summary left queued by a failed run at the next submission, before its input", async () => {
		const chat = await open();
		await history(chat);
		const run = await busy(chat, failure("bad request"));
		const submission = await queuedSummary(chat);
		run.release();
		expect((await run.input.wait(context)).status).toBe("unanswered");
		expect((await submission.status(context)).status).toBe("queued");
		await turn(chat, "again", "ok");
		expect((await submission.status(context)).status).toBe("done");
		const request = chat.faux.agentRequests.at(-1)!.messages;
		expect(firstUserText(request)).toContain("SUMMARY");
		expect(request.map(userText)).toContain("again");
	});

	it("keeps the full retry budget after an overflow compaction", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.compaction = { ...MANUAL, enabled: true };
		chat.faux.summaries.push(summary());
		chat.faux.agent.push(
			failure("prompt is too long"),
			failure("overloaded"),
			failure("overloaded"),
			answer("finally"),
		);
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		expect((await input.wait(context)).status).toBe("done");
	});

	it("loses an application edit placed while a compaction summarizes (spec §12)", async () => {
		const chat = await open();
		await history(chat);
		const [u1] = await allEntries(chat.root);
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		const id = await chat.root.compact(undefined, context);
		await reached.promise;
		const edit = { target: u1!.id, action: "replace", messages: [user("REDACTED")] } as const;
		await chat.root.submit({ type: "write", entry: { kind: "app.redact", edits: [edit] } }, context);
		gate.resolve();
		await result(chat, id);
		// The summary was made from the unredacted entry, and the edit's target left the range.
		expect(userText(chat.faux.summaryRequests[0]!.messages[1])).toContain("[User]: u1 ");
		expect((await chat.root.context(context)).messages.map(userText)).not.toContain("REDACTED");
	});

	it("appends the summary to the conversation view in place, its head on a kept entry", async () => {
		const chat = await open();
		await history(chat);
		const watch = await chat.root.watch(context);
		const before = watch.value.entries;
		watch.start(async () => {});
		chat.faux.summaries.push(summary());
		await result(chat, await chat.root.compact(undefined, context));
		await waitFor(() => watch.value.entries.at(-1)?.kind === "pi.compaction");
		// Nothing leaves the window: the summary is appended where it was written.
		expect(watch.value.entries.slice(0, before.length)).toEqual(before);
		expect(watch.value.entries).toEqual(await allEntries(chat.root));
		const head = (await chat.root.context(context)).head!;
		expect(watch.value.entries.at(-1)).toEqual(head);
		expect(watch.value.entries.some((entry) => entry.id === head.head)).toBe(true);
		await watch.stop();
	});
});

describe("blocking and manual compaction together", () => {
	/** A run whose generation waits on a blocking compaction whose summary is held; returns the input and gate. */
	async function blockingRun(chat: Chat) {
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary("BLOCKING"), reached));
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		await reached.promise;
		const [blocking] = await compactionTasks(chat);
		return { input, gate, blocking: blocking!.id as TaskId<CompactionResult> };
	}

	it("places a manual summary selected before the blocking one landed; its equal cut replaces it", async () => {
		const chat = await open({ contextWindow: 1000 });
		const run = await blockingRun(chat);
		// Selected from the same context as the blocking compaction, so it cuts at the same entry.
		chat.faux.summaries.push(summary("MANUAL"));
		const manual = await result(chat, await chat.root.compact(undefined, context));
		const submission = (await chat.harness.submission(
			(manual.status === "completed" ? manual.result.submissionId : undefined)!,
			context,
		))!;
		expect((await submission.status(context)).status).toBe("queued");
		chat.faux.agent.push(answer("a4"));
		run.gate.resolve();
		expect((await run.input.wait(context)).status).toBe("done");
		// The request after the blocking compaction used its summary; the manual one landed at the final boundary.
		expect(firstUserText(chat.faux.agentRequests.at(-1)!.messages)).toContain("BLOCKING");
		expect((await submission.wait(context)).status).toBe("done");
		const markers = (await allEntries(chat.root)).filter((record) => record.kind === "pi.compaction");
		expect(markers).toHaveLength(2);
		expect(markers[1]!.head).toBe(markers[0]!.head);
		const messages = (await chat.root.context(context)).messages;
		expect(firstUserText(messages)).toContain("MANUAL");
		expect(messages.some((message) => userText(message).includes("BLOCKING"))).toBe(false);
	});

	it("finds nothing to compact for a manual compaction selected after the blocking summary landed", async () => {
		const chat = await open({ contextWindow: 1000 });
		const run = await blockingRun(chat);
		const answerGate = deferred();
		const answerReached = deferred();
		chat.faux.agent.push(gated(answerGate, answer("a4"), answerReached));
		run.gate.resolve();
		await answerReached.promise;
		expect(await result(chat, await chat.root.compact(undefined, context))).toEqual({
			status: "completed",
			result: {},
		});
		expect(chat.faux.summaryRequests).toHaveLength(1);
		answerGate.resolve();
		expect((await run.input.wait(context)).status).toBe("done");
	});

	it("aborts the run and both compactions on Esc and appends nothing", async () => {
		const chat = await open({ contextWindow: 1000 });
		const run = await blockingRun(chat);
		const manualReached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary("MANUAL"), manualReached));
		const manual = await chat.root.compact(undefined, context);
		await manualReached.promise;
		expect((await live(chat)).compactions?.map((status) => status.blocking)).toEqual([true, false]);
		await chat.root.abort(context);
		expect(await run.input.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect((await result(chat, run.blocking)).status).toBe("aborted");
		expect((await result(chat, manual)).status).toBe("aborted");
		expect((await live(chat)).compactions).toBeUndefined();
		expect((await live(chat)).run).toBeUndefined();
		expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);
		expect((await chat.harness.inspect(context)).submissions).toEqual([]);
	});

	it("places a summary that survived Esc at the next submission, before its input", async () => {
		const chat = await open();
		await history(chat);
		const reached = deferred();
		chat.faux.agent.push(gated(deferred(), answer("never"), reached));
		const busy = await chat.root.submit({ type: "input", content: "busy" }, context);
		await reached.promise;
		chat.faux.summaries.push(summary());
		const outcome = await result(chat, await chat.root.compact(undefined, context));
		const submission = (await chat.harness.submission(
			(outcome.status === "completed" ? outcome.result.submissionId : undefined)!,
			context,
		))!;
		await chat.root.abort(context);
		expect(await busy.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect((await submission.status(context)).status).toBe("queued");
		await turn(chat, "u5", "a5");
		expect((await submission.status(context)).status).toBe("done");
		const request = chat.faux.agentRequests.at(-1)!.messages;
		expect(firstUserText(request)).toContain("SUMMARY");
		expect(request.map(userText)).toContain("u5");
		const tail = (await allEntries(chat.root)).slice(-4).map((record) => record.kind);
		expect(tail).toEqual(["pi.compaction", "pi.user", "pi.system", "pi.assistant"]);
	});
});
