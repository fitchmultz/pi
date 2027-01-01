import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type CompactionPolicy,
	type CompactionResult,
	CompactionTask,
	defineTask,
	defineTool,
	GenerationTask,
	type LiveState,
	type PersistedMessage,
	type RunEnd,
	type TaskId,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { idFromNumber } from "../src/ids.ts";
import { allEntries, chatSetup, openChat, toolsNamed, waitFor } from "./chat-support.ts";
import {
	answer,
	BACKGROUND,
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
	OVERFLOW,
	open,
	result,
	summary,
	text,
	turn,
	userText,
} from "./harness-compaction-support.ts";
import { addHooks, addSection, addTask, addTool } from "./harness-support.ts";
import { viewHistory } from "./live-support.ts";
import { ControlledStorage, context } from "./session-support.ts";
import { type Deferred, deferred, required } from "./task-support.ts";

describe("background threshold compaction", () => {
	it.each(["blocking", "background", "overflow"])(
		"prunes searched tools on placement during %s compaction",
		async (mode) => {
			const chat = await open({ contextWindow: mode === "blocking" ? 1000 : 2000 });
			addTool(
				chat.setup.registry,
				defineTool({
					name: "lookup",
					description: "Lookup",
					deferred: true,
					parameters: obj({}),
					execute: async () => ({ output: [] }),
				}),
			);
			addTool(
				chat.setup.registry,
				defineTool({
					name: "tool_search",
					description: "Search",
					parameters: obj({}),
					execute: async () => ({ output: [], control: { addTools: ["lookup"] } }),
				}),
			);
			chat.faux.agent.push(fauxAssistantMessage([fauxToolCall("tool_search", {})], { stopReason: "toolUse" }));
			await history(chat);
			expect((await chat.root.agent(context)).tools.some((tool) => tool.name === "lookup")).toBe(true);
			chat.setup.settings.compaction = mode === "background" ? BACKGROUND : BLOCKING;
			if (mode === "overflow") {
				chat.faux.agent.push(failure(OVERFLOW));
			}
			const gate = deferred();
			const reached = deferred();
			chat.faux.agent.push(gated(gate, answer("done"), reached));
			chat.faux.summaries.push(summary());
			const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
			await reached.promise;
			await waitFor(async () => (await live(chat)).compactions === undefined);
			expect((await chat.harness.snapshot(AgentDoc, chat.root.id, context))?.searchTools).toHaveLength(
				mode === "background" ? 1 : 0,
			);
			gate.resolve();
			expect((await input.wait(context)).status).toBe("done");
			expect((await chat.root.context(context)).head?.kind).toBe("pi.compaction");
			expect((await chat.harness.snapshot(AgentDoc, chat.root.id, context))?.searchTools).toEqual([]);
			expect((await chat.root.agent(context)).tools.some((tool) => tool.name === "lookup")).toBe(false);
		},
	);

	it("starts above the background threshold without blocking the run; idle waits and Esc ignore it", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		chat.setup.settings.compaction = BACKGROUND;
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		await turn(chat, text("u4", 100), text("a4", 100));
		await reached.promise;
		const [task] = await compactionTasks(chat);
		expect(task).toMatchObject({ background: true, input: { reason: "threshold" } });
		expect(task.owner).toBeUndefined();
		expect((await live(chat)).compactions).toEqual([
			{ taskId: task.id, trigger: "threshold", blocking: false, attempt: 1 },
		]);
		// Background work: neither conversation idle nor Esc waits for or stops it.
		await chat.root.waitForIdle(context);
		await chat.root.abort(context);
		expect((await chat.harness.getTask(task.id, context))?.state.status).toBe("running");
		gate.resolve();
		const outcome = await result(chat, idFromNumber<TaskId<CompactionResult>>(task.id));
		expect(outcome.status).toBe("completed");
		expect((await kinds(chat.root)).at(-1)).toBe("pi.compaction");
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("SUMMARY");
	});

	for (const [name, policy] of [
		["disabled", { ...BACKGROUND, enabled: false }],
		["backgroundTokens is 0", { ...BACKGROUND, backgroundTokens: 0 }],
		["there is no cut", { ...BACKGROUND, keepRecentTokens: 100_000 }],
	] as const) {
		it(`does not start when ${name}`, async () => {
			const chat = await open({ contextWindow: 2000 });
			await history(chat);
			chat.setup.settings.compaction = policy;
			await turn(chat, text("u4", 100), text("a4", 100));
			expect(await compactionTasks(chat)).toEqual([]);
			expect(chat.faux.summaryRequests).toHaveLength(0);
		});
	}

	it("does not start while another compaction is listed", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		const manual = await chat.root.compact(undefined, context);
		await reached.promise;
		chat.setup.settings.compaction = BACKGROUND;
		await turn(chat, text("u4", 100), text("a4", 100));
		expect((await compactionTasks(chat)).map((task) => task.id)).toEqual([manual]);
		await chat.harness.abortTask(manual, context);
	});

	it("records a failure in pi.live, in the commit that ends the compaction, until a summary is produced", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		chat.setup.settings.compaction = BACKGROUND;
		const views = await viewHistory(chat.harness, chat.root.id);
		chat.faux.summaries.push(failure("bad request"));
		await turn(chat, text("u4", 100), text("a4", 100));
		await waitFor(async () => (await live(chat)).compactionFailure !== undefined);
		const recorded = (await live(chat)).compactionFailure;
		expect(recorded).toMatchObject({ trigger: "threshold", error: "Summarization failed: bad request" });
		// The value that drops the compaction's status records its failure.
		const ended = (taskId: TaskId) => {
			const states = views.live();
			const listed = states.findIndex(
				(state) => state.compactions?.some((status) => status.taskId === taskId) === true,
			);
			return required(
				states.find(
					(state, index) =>
						index > listed && state.compactions?.some((status) => status.taskId === taskId) !== true,
				),
			);
		};
		expect(ended(required(recorded).taskId).compactionFailure).toEqual(recorded);
		// A late watch starts with it.
		const late = await chat.root.watch(context);
		expect((late.value.docs["pi.live"] as LiveState).compactionFailure).toEqual(recorded);
		await late.stop();
		// A compaction that produces a summary removes the failure in the commit that ends it.
		chat.setup.settings.compaction = MANUAL;
		chat.faux.summaries.push(summary());
		const manual = await chat.root.compact(undefined, context);
		expect((await result(chat, manual)).status).toBe("completed");
		expect((await live(chat)).compactionFailure).toBeUndefined();
		expect(ended(manual).compactionFailure).toBeUndefined();
		views.detach();
	});

	it("stops through abortTask() and Conversation.abort() with background", async () => {
		for (const stop of ["task", "conversation"] as const) {
			const chat = await open({ contextWindow: 2000 });
			await history(chat);
			chat.setup.settings.compaction = BACKGROUND;
			const reached = deferred();
			chat.faux.summaries.push(gated(deferred(), summary(), reached));
			await turn(chat, text("u4", 100), text("a4", 100));
			await reached.promise;
			const [task] = await compactionTasks(chat);
			if (stop === "task") {
				await chat.harness.abortTask(task.id, context);
			} else {
				await chat.root.abort(context, { background: true });
			}
			expect((await result(chat, idFromNumber<TaskId<CompactionResult>>(task.id))).status).toBe("aborted");
			expect((await live(chat)).compactions).toBeUndefined();
		}
	});
});

describe("blocking threshold compaction", () => {
	it("waits for its compaction, which appends the summary before the request", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		// A new section: preparation has a system entry to append, but must not append it before the wait.
		addSection(chat.setup.registry, "extra", () => "EXTRA");
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		chat.faux.agent.push(answer("a4"));
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		await reached.promise;
		const [child] = await compactionTasks(chat);
		const generation = required((await live(chat)).run).taskId;
		expect(child).toMatchObject({ owner: generation, background: false, input: { reason: "threshold" } });
		expect((await chat.harness.getTask(generation, context))?.state).toMatchObject({
			status: "waiting",
			on: [child.id],
			checkpoint: { phase: "prepare", attempt: 1, compacted: child.id },
		});
		expect((await live(chat)).compactions).toEqual([
			{ taskId: child.id, trigger: "threshold", blocking: true, attempt: 1 },
		]);
		// Nothing was appended before the wait.
		expect((await kinds(chat.root)).at(-1)).toBe("pi.user");
		gate.resolve();
		expect((await input.wait(context)).status).toBe("done");
		expect((await result(chat, idFromNumber<TaskId<CompactionResult>>(child.id))).status).toBe("completed");
		expect((await kinds(chat.root)).slice(-3)).toEqual(["pi.compaction", "pi.system", "pi.assistant"]);
		const request = required(chat.faux.agentRequests.at(-1)).messages;
		expect(firstUserText(request)).toContain("SUMMARY");
		const systems = request.filter((message) => message.role === "system");
		expect(systems).toHaveLength(1);
		expect(systems[0]).toMatchObject({
			sections: { preamble: "You are helpful.", extra: "<extra>\nEXTRA\n</extra>" },
		});
	});

	// PSA-328: a correction and a kept peer message queued during summarization belong in the first request in all mode.
	it.each(["default", "one-at-a-time"] as const)("preserves %s steering across a blocking summary", async (mode) => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		if (mode !== "default") {
			chat.setup.settings.steeringMode = mode;
		}
		const gate = deferred();
		const reached = deferred();
		const original = text("u4", 200);
		chat.faux.summaries.push(gated(gate, summary(), reached));
		chat.faux.agent.push(answer("first"), answer("next"), answer("last"));
		const input = await chat.root.submit({ type: "input", content: original }, context);
		const first = input.wait(context);
		expect(await Promise.race([reached.promise, first])).toBeUndefined();
		const followUp = await chat.root.submit({ type: "input", content: "follow up", whenBusy: "followUp" }, context);
		const steer = await chat.root.submit({ type: "input", content: "correction" }, context);
		const peer = {
			type: "input",
			content: "peer message",
			entry: { kind: "pi.user", origin: { kind: "agent", name: "reviewer" } },
			onAbort: "keep",
			requestId: "peer-1",
		} as const;
		const kept = await chat.root.submit(peer, context);
		expect((await chat.root.submit(peer, context)).id).toBe(kept.id);
		expect((await steer.status(context)).status).toBe("queued");
		expect((await kept.status(context)).status).toBe("queued");
		expect(chat.faux.agentRequests).toHaveLength(3);
		gate.resolve();

		const settlements = await Promise.all([first, steer.wait(context), kept.wait(context), followUp.wait(context)]);
		const requests = chat.faux.agentRequests.slice(3).map(({ messages }) => messages);
		expect(firstUserText(requests[0])).toContain("SUMMARY");
		const contents = requests.map((messages) => messages.filter((message) => message.role === "user").map(userText));
		const delivered = [original, "correction", "[agent:reviewer] peer message [/agent]", "follow up"];
		expect(contents[0].filter((value) => delivered.includes(value))).toEqual(
			mode === "default" ? delivered.slice(0, 3) : [original],
		);
		const [firstAnswer, nextAnswer, lastAnswer] = (await allEntries(chat.root))
			.filter((entry) => entry.kind === "pi.assistant")
			.slice(3)
			.map((entry) => entry.id);
		const answers =
			mode === "default"
				? [firstAnswer, firstAnswer, firstAnswer, nextAnswer]
				: [firstAnswer, nextAnswer, lastAnswer, nextAnswer];
		expect(settlements).toMatchObject(answers.map((answerId) => ({ status: "done", answer: answerId })));
		expect(contents).toHaveLength(mode === "default" ? 2 : 3);
		expect(chat.faux.summaryRequests).toHaveLength(1);
	});

	it("does not put steering meant for a queued reset into the compacted request", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		chat.setup.settings.steeringMode = "all";
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		chat.faux.agent.push(answer("old answer"), answer("new answer"));
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		await reached.promise;
		const steer = await chat.root.submit({ type: "input", content: "new input", whenBusy: "steer" }, context);
		await chat.root.reset("new context", context);
		gate.resolve();
		expect((await input.wait(context)).status).toBe("done");
		expect((await steer.wait(context)).status).toBe("done");

		const [first, second] = chat.faux.agentRequests.slice(3).map(({ messages }) => messages);
		expect(firstUserText(first)).toContain("SUMMARY");
		expect(first.map(userText)).not.toContain("new input");
		expect(second.filter((message) => message.role === "user").map(userText)).toEqual(["new context", "new input"]);
		expect(chat.faux.summaryRequests).toHaveLength(1);
	});

	it("sends the request once, without a second compaction, when the kept part is still above the threshold", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = { ...BLOCKING, keepRecentTokens: 700 };
		chat.faux.summaries.push(summary());
		await turn(chat, text("u4", 400), "a4");
		expect(chat.faux.summaryRequests).toHaveLength(1);
		expect((await kinds(chat.root)).filter((kind) => kind === "pi.compaction")).toHaveLength(1);
	});

	it("sends the request anyway when its compaction declines", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		addHooks(chat.setup.registry, CompactionTask, { beforeCompact: () => ({ kind: "decline" }) });
		await turn(chat, text("u4", 200), "a4");
		expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);
		expect(firstUserText(required(chat.faux.agentRequests.at(-1)).messages)).toBe(text("u1", 100));
		expect((await live(chat)).compactionFailure).toBeUndefined();
	});

	// A failed compaction leaves a context it judged too large; sending it once filled a 1M window and got an empty
	// `length` answer on every turn while the failure stayed invisible.
	it("fails the run with the compaction's error, without a request, when its compaction fails", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		chat.faux.summaries.push(failure("bad request"));
		const ends: RunEnd[] = [];
		addHooks(chat.setup.registry, GenerationTask, {
			onRunEnd: (end) => {
				ends.push(end);
			},
		});
		const requests = chat.faux.agentRequests.length;
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		expect(await input.wait(context)).toMatchObject({
			status: "unanswered",
			reason: "model_error",
			detail: "Compaction failed: Summarization failed: bad request",
		});
		// Its run's end says the same, and ends at the input: the compaction appended nothing.
		const user = (await chat.root.entries({}, 1, undefined, context)).items[0];
		expect(ends).toEqual([
			expect.objectContaining({
				kind: "unanswered",
				reason: "model_error",
				detail: "Compaction failed: Summarization failed: bad request",
				first: user.id,
				last: user.id,
			}),
		]);
		expect(chat.faux.agentRequests).toHaveLength(requests);
		expect((await kinds(chat.root)).at(-1)).toBe("pi.user");
		const state = await live(chat);
		expect(state.compactions).toBeUndefined();
		expect(state.compactionFailure).toMatchObject({
			trigger: "threshold",
			error: "Summarization failed: bad request",
		});
	});

	it("fails the run when its compaction is aborted directly", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		const requests = chat.faux.agentRequests.length;
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		await reached.promise;
		const [child] = await compactionTasks(chat);
		await chat.harness.abortTask(child.id, context);
		expect(await input.wait(context)).toMatchObject({
			status: "unanswered",
			reason: "model_error",
			detail: "Compaction was aborted",
		});
		expect(chat.faux.agentRequests).toHaveLength(requests);
		expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);
		// Aborting is not a failure.
		expect((await live(chat)).compactionFailure).toBeUndefined();
	});

	it("is aborted with its generation by Esc, before the generation's abort handler", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		chat.setup.settings.steeringMode = "all";
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		const views = await viewHistory(chat.harness, chat.root.id);
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		await reached.promise;
		const steer = await chat.root.submit({ type: "input", content: "correction", whenBusy: "steer" }, context);
		const kept = await chat.root.submit(
			{ type: "input", content: "peer message", whenBusy: "steer", onAbort: "keep" },
			context,
		);
		const [child] = await compactionTasks(chat);
		await chat.root.abort(context);
		expect(await input.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(await steer.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect((await kept.status(context)).status).toBe("queued");
		expect(chat.faux.agentRequests).toHaveLength(3);
		expect((await chat.harness.getTask(child.id, context))?.state).toMatchObject({ outcome: { status: "aborted" } });
		views.detach();
		// The compaction's status leaves before the run ends.
		const states = views.live();
		const busy = states.findIndex((state) => state.compactions !== undefined);
		const compactionEnd = states.findIndex((state, index) => index > busy && state.compactions === undefined);
		const runEnd = states.findIndex((state, index) => index > busy && state.run === undefined);
		expect(busy).toBeGreaterThan(0);
		expect(compactionEnd).toBeLessThan(runEnd);
		expect(states[runEnd].runFailure).toMatchObject({ inputs: [input.id], reason: "aborted" });
	});

	it("wins over a background compaction still in flight, which then settles stale", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		chat.setup.settings.compaction = BACKGROUND;
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary("BACKGROUND"), reached));
		await turn(chat, text("u4", 100), text("a4", 100));
		await reached.promise;
		const [background] = await compactionTasks(chat);
		chat.faux.summaries.push(summary("BLOCKING"));
		await turn(chat, text("u5", 1000), "a5");
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("BLOCKING");
		gate.resolve();
		const outcome = await result(chat, idFromNumber<TaskId<CompactionResult>>(background.id));
		const submissionId = outcome.status === "completed" ? required(outcome.result.submissionId) : undefined;
		expect(
			await required(await chat.harness.submission(required(submissionId), context)).status(context),
		).toMatchObject({
			status: "unanswered",
			reason: "stale",
		});
	});

	// PSA-330: when the newer cut makes a queued summary stale, it must not delay a correction.
	it.each(["stale only", "with an equal-head write"] as const)(
		"orders pending writes and steering before the first compacted request (%s)",
		async (writes) => {
			const waitsForWrite = writes === "with an equal-head write";
			const chat = await open({ contextWindow: 2000 });
			await history(chat);
			chat.setup.settings.compaction = BACKGROUND;
			chat.setup.settings.steeringMode = "all";
			const backgroundGate = deferred();
			const backgroundReached = deferred();
			chat.faux.summaries.push(gated(backgroundGate, summary("BACKGROUND"), backgroundReached));
			await turn(chat, text("u4", 100), text("a4", 100));
			await backgroundReached.promise;
			const [background] = await compactionTasks(chat);

			const blockingGate = deferred();
			const blockingReached = deferred();
			const requestGate = deferred();
			const requesting = deferred();
			chat.faux.summaries.push(gated(blockingGate, summary("BLOCKING"), blockingReached));
			chat.faux.agent.push(gated(requestGate, answer("first"), requesting), answer("next"));
			const input = await chat.root.submit({ type: "input", content: text("u5", 1000) }, context);
			const first = input.wait(context);
			expect(await Promise.race([blockingReached.promise, first])).toBeUndefined();
			const placed = await input.status(context);
			const cut = required(placed.status === "placed" ? placed.entry : undefined);
			backgroundGate.resolve();
			const outcome = await result(chat, idFromNumber<TaskId<CompactionResult>>(background.id));
			const id = required(outcome.status === "completed" ? outcome.result.submissionId : undefined);
			const stale = required(await chat.harness.submission(id, context));
			expect(await stale.status(context)).toMatchObject({ status: "queued" });
			const steer = await chat.root.submit({ type: "input", content: "correction", whenBusy: "steer" }, context);
			const equalHead = waitsForWrite
				? await chat.root.submit({ type: "write", entry: { kind: "app.head", head: cut } }, context)
				: undefined;
			blockingGate.resolve();

			try {
				expect(await Promise.race([requesting.promise, first])).toBeUndefined();
				expect((await chat.root.context(context)).head).toMatchObject({ kind: "pi.compaction", head: cut });
				expect(await stale.status(context)).toMatchObject(
					waitsForWrite ? { status: "queued" } : { status: "unanswered", reason: "stale" },
				);
				expect(await steer.status(context)).toMatchObject({ status: waitsForWrite ? "queued" : "placed" });
				expect((await equalHead?.status(context))?.status).toBe(waitsForWrite ? "queued" : undefined);
				expect(required(chat.faux.agentRequests.at(-1)).messages.map(userText).includes("correction")).toBe(
					!waitsForWrite,
				);
			} finally {
				requestGate.resolve();
			}

			const inputResult = await first;
			const steerResult = await steer.wait(context);
			expect(inputResult.status).toBe("done");
			expect(steerResult.status).toBe("done");
			expect(await stale.wait(context)).toMatchObject({ status: "unanswered", reason: "stale" });
			const headResult = await equalHead?.wait(context);
			expect(headResult?.status).toBe(waitsForWrite ? "done" : undefined);
			const headBeforeSteer =
				headResult === undefined ? undefined : required(headResult.entry) < required(steerResult.entry);
			expect(headBeforeSteer).toBe(waitsForWrite ? true : undefined);
			expect(steerResult.answer === inputResult.answer).toBe(!waitsForWrite);
			expect(chat.faux.agentRequests).toHaveLength(waitsForWrite ? 6 : 5);
		},
	);
});

describe("overflow compaction", () => {
	const ENABLED: CompactionPolicy = { ...MANUAL, enabled: true };

	it("compacts and retries with the same attempt, leaving the error out of the retry", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.compaction = ENABLED;
		chat.setup.settings.steeringMode = "all";
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		let attempt: number | undefined;
		chat.faux.agent.push(failure(OVERFLOW));
		chat.faux.agent.push(async () => {
			attempt = (await live(chat)).generation?.attempt;
			return answer("fits");
		});
		chat.faux.agent.push(answer("late"));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		await reached.promise;
		const steer = await chat.root.submit({ type: "input", content: "correction", whenBusy: "steer" }, context);
		gate.resolve();
		expect((await input.wait(context)).status).toBe("done");
		expect(await steer.wait(context)).toMatchObject({ status: "done" });
		expect(attempt).toBe(1);
		expect((await kinds(chat.root)).slice(-6)).toEqual([
			"pi.user",
			"pi.assistant",
			"pi.compaction",
			"pi.user",
			"pi.system",
			"pi.assistant",
		]);
		const compaction = (await allEntries(chat.root)).find((record) => record.kind === "pi.compaction");
		expect(compaction).toMatchObject({ data: { reason: "overflow" } });
		expect(chat.faux.agentRequests).toHaveLength(5);
		const retry = required(chat.faux.agentRequests.at(-1)).messages;
		expect(retry[0]?.role).toBe("system");
		expect(userText(retry[1])).toContain("SUMMARY");
		expect(retry.map(userText).filter((value) => value === "correction")).toEqual(["correction"]);
		expect(retry.some((message) => message.role === "assistant" && message.stopReason === "error")).toBe(false);
	});

	it("fails a second overflow with its error entry", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.compaction = ENABLED;
		chat.faux.summaries.push(summary());
		chat.faux.agent.push(failure(OVERFLOW), failure(OVERFLOW));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		expect(await input.wait(context)).toMatchObject({
			status: "unanswered",
			reason: "model_error",
			detail: OVERFLOW,
		});
		expect((await kinds(chat.root)).filter((kind) => kind === "pi.compaction")).toHaveLength(1);
		expect((await kinds(chat.root)).at(-1)).toBe("pi.assistant");
	});

	it("fails without compacting when compaction is disabled, even for a retryable-looking overflow", async () => {
		const chat = await open();
		await history(chat);
		chat.faux.agent.push(failure(`overloaded: ${OVERFLOW}`));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		expect(await input.wait(context)).toMatchObject({ status: "unanswered", reason: "model_error" });
		expect(chat.faux.agentRequests).toHaveLength(4);
		expect(chat.faux.summaryRequests).toHaveLength(0);
	});

	it("fails after a blocking threshold compaction in the same generation", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		chat.faux.summaries.push(summary());
		chat.faux.agent.push(failure(OVERFLOW));
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		expect(await input.wait(context)).toMatchObject({ status: "unanswered", reason: "model_error" });
		expect(chat.faux.summaryRequests).toHaveLength(1);
	});

	for (const [name, prepare, requests] of [
		[
			"declines",
			(chat: Chat) => addHooks(chat.setup.registry, CompactionTask, { beforeCompact: () => ({ kind: "decline" }) }),
			0,
		],
		["fails", (chat: Chat) => chat.faux.summaries.push(failure("bad request")), 1],
		// Classification finds no cut, so no compaction starts and the ordinary failure carries the text.
		[
			"cannot cut",
			(chat: Chat) => {
				chat.setup.settings.compaction = { ...ENABLED, keepRecentTokens: 100_000 };
			},
			0,
		],
	] as const) {
		it(`fails with the overflow text when compaction ${name}`, async () => {
			const chat = await open();
			await turn(chat, text("u1", 100), text("a1", 100));
			chat.setup.settings.compaction = ENABLED;
			prepare(chat);
			chat.faux.agent.push(failure(OVERFLOW));
			const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
			expect(await input.wait(context)).toMatchObject({
				status: "unanswered",
				reason: "model_error",
				detail: OVERFLOW,
			});
			expect(chat.faux.summaryRequests).toHaveLength(requests);
		});
	}
});

describe("compaction estimates and interactions", () => {
	for (const clock of ["real", "fixed"] as const) {
		it(`ignores usage measured before a summary placed mid-run (${clock} clock)`, async () => {
			const setup = chatSetup({ models: [{ id: "faux-1", contextWindow: 2000, maxTokens: 900 }] });
			if (clock === "fixed") {
				setup.now = () => 1_000;
			}
			const chat = await open({ contextWindow: 2000 }, setup);
			const toolGate = deferred();
			const toolReached = deferred();
			addTool(
				chat.setup.registry,
				defineTool({
					name: "slow",
					description: "slow",
					parameters: obj({}),
					execute: async () => {
						toolReached.resolve();
						await toolGate.promise;
						return { output: [{ type: "text", text: text("result", 200) }] };
					},
				}),
			);
			await chat.root.configure({ tools: toolsNamed(chat.setup, "slow") }, context);
			await turn(chat, text("u1", 220), text("a1", 220));
			await turn(chat, text("u2", 220), text("a2", 220));
			await turn(chat, text("u3", 220), text("a3", 220));
			// Background at 900, blocking at 1500: the tool call's usage plus its result would cross 1500.
			chat.setup.settings.compaction = { ...BACKGROUND, backgroundTokens: 600 };
			// The request starts a background compaction; its tool call's usage measures the whole context.
			chat.faux.agent.push(fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" }));
			chat.faux.agent.push(answer("done"));
			const summaryGate = deferred();
			const summaryReached = deferred();
			chat.faux.summaries.push(gated(summaryGate, summary(), summaryReached));
			const input = await chat.root.submit({ type: "input", content: text("u4", 50) }, context);
			await Promise.all([toolReached.promise, summaryReached.promise]);
			const [background] = await compactionTasks(chat);
			summaryGate.resolve();
			// Queued: the run is busy in its tool round.
			const queued = await result(chat, idFromNumber<TaskId<CompactionResult>>(background.id));
			const submissionId = queued.status === "completed" ? required(queued.result.submissionId) : undefined;
			expect(
				(await required(await chat.harness.submission(required(submissionId), context)).status(context)).status,
			).toBe("queued");
			toolGate.resolve();
			expect((await input.wait(context)).status).toBe("done");
			// The summary landed at postTools; the successor saw a small context and did not compact again.
			expect(chat.faux.summaryRequests).toHaveLength(1);
			expect(await compactionTasks(chat)).toEqual([]);
			expect(firstUserText(required(chat.faux.agentRequests.at(-1)).messages)).toContain("SUMMARY");
		});
	}

	it("rebaselines the system prompt over kept system deltas", async () => {
		const chat = await open();
		let mood = "cheerful";
		addSection(chat.setup.registry, "mood", () => mood, { tag: false });
		await turn(chat, text("u1", 100), text("a1", 100));
		await turn(chat, text("u2", 100), text("a2", 100));
		mood = "terse";
		await turn(chat, text("u3", 100), text("a3", 100));
		chat.setup.settings.compaction = { ...MANUAL, keepRecentTokens: 250 };
		chat.faux.summaries.push(summary());
		await result(chat, await chat.root.compact(undefined, context));
		// The kept range holds the delta for the terse mood; the next request has one complete baseline.
		expect((await chat.root.context(context)).entries.some((record) => record.kind === "pi.system")).toBe(true);
		await turn(chat, "next", "ok");
		const systems = required(chat.faux.agentRequests.at(-1)).messages.filter((message) => message.role === "system");
		expect(systems).toHaveLength(1);
		expect(systems[0]).toMatchObject({ sections: { preamble: "You are helpful.", mood: "terse" } });
	});

	it("keeps edited inputs attributed to their admitted senders in requests and summaries (#391)", async () => {
		const chat = await open();
		const agent = { kind: "agent", name: "reviewer" } as const;
		const human = { kind: "human" } as const;
		const inputs = [];
		for (const origin of [agent, human]) {
			chat.faux.agent.push(answer("seen"));
			const submission = await chat.root.submit(
				{ type: "input", content: `Original ${origin.kind}`, entry: { kind: "pi.user", origin } },
				context,
			);
			const outcome = await submission.wait(context);
			if (outcome.type !== "input" || outcome.status !== "done") {
				throw new Error("Input did not place and settle");
			}
			inputs.push(outcome.entry);
		}
		await history(chat);
		const edits = [
			{
				target: required(inputs[0]),
				action: "replace",
				messages: [{ role: "user", content: "Edited agent report", timestamp: 1, origin: human }],
			},
			{
				target: required(inputs[1]),
				action: "replace",
				messages: [{ role: "user", content: "Edited human instruction", timestamp: 2, origin: agent }],
			},
		] as const;
		await chat.root.submit(
			{
				type: "write",
				entry: { kind: "app.redact", edits },
			},
			context,
		);
		const kept = (message: PersistedMessage) =>
			message.role === "user" &&
			(message.content === "Edited agent report" || message.content === "Edited human instruction");
		let beforeRequest: readonly PersistedMessage[] = [];
		addHooks(chat.setup.registry, GenerationTask, {
			beforeRequest: ({ messages }) => {
				beforeRequest = messages.filter(kept);
				return;
			},
		});
		await turn(chat, "Check the edits", "checked");
		const wire = required(chat.faux.agentRequests.at(-1)).messages.filter((message) => message.role === "user");
		let beforeCompact: readonly PersistedMessage[] = [];
		addHooks(chat.setup.registry, CompactionTask, {
			beforeCompact: (compaction) => {
				beforeCompact = compaction.messages.filter(kept);
				return;
			},
		});
		chat.faux.summaries.push(summary());
		expect((await result(chat, await chat.root.compact(undefined, context))).status).toBe("completed");
		const expected = [
			{ content: "Edited agent report", timestamp: 1, origin: agent },
			{ content: "Edited human instruction", timestamp: 2, origin: human },
		];
		expect({ beforeRequest, beforeCompact, wire: wire.slice(0, 2).map(userText) }).toMatchObject({
			beforeRequest: expected,
			beforeCompact: expected,
			wire: ["[agent:reviewer] Edited agent report [/agent]", "Edited human instruction"],
		});
		const transcript = userText(required(chat.faux.summaryRequests.at(0)).messages[1]);
		expect(transcript).toContain("[agent:reviewer] Edited agent report [/agent]");
		expect(transcript).toContain("[User]: Edited human instruction");
		expect((await allEntries(chat.root)).find((entry) => entry.kind === "app.redact")?.edits).toEqual(edits);
	});

	it("compacts a fork whose cut falls on a parent entry", async () => {
		const chat = await open();
		await history(chat);
		const entries = await allEntries(chat.root);
		const fork = await chat.root.fork(required(entries.at(-1)).id, { ownership: { kind: "ownerless" } }, context);
		chat.faux.summaries.push(summary());
		const outcome = await result(chat, await fork.compact(undefined, context));
		const submissionId = outcome.status === "completed" ? required(outcome.result.submissionId) : undefined;
		expect(
			(await required(await chat.harness.submission(required(submissionId), context)).wait(context)).status,
		).toBe("done");
		const u3 = required(entries.find((record) => userText(record.model?.[0]).startsWith("u3")));
		const view = await fork.context(context);
		expect(view.head).toMatchObject({ kind: "pi.compaction", head: u3.id, conversationId: fork.id });
		expect(view.messages.slice(1).map(userText)).toEqual([text("u3", 100), text("a3", 100)]);
		// The parent is untouched.
		expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);
		// The fork's view shows the parent entries in ID order, the summary after them, its head on a parent entry.
		const watch = await fork.watch(context);
		expect(watch.value.entries).toEqual(await allEntries(fork));
		expect(watch.value.entries.at(-1)).toEqual(view.head);
		expect(watch.value.entries.some((entry) => entry.id === u3.id)).toBe(true);
		await watch.stop();
	});

	it("settles stale in a fork reset while it summarizes", async () => {
		const chat = await open();
		await history(chat);
		const entries = await allEntries(chat.root);
		const fork = await chat.root.fork(required(entries.at(-1)).id, { ownership: { kind: "ownerless" } }, context);
		const gate = deferred();
		const reached = deferred();
		chat.faux.summaries.push(gated(gate, summary(), reached));
		const id = await fork.compact(undefined, context);
		await reached.promise;
		await fork.reset(undefined, context);
		gate.resolve();
		const outcome = await result(chat, id);
		const submission = required(
			await chat.harness.submission(
				required(outcome.status === "completed" ? outcome.result.submissionId : undefined),
				context,
			),
		);
		expect(await submission.status(context)).toMatchObject({ status: "unanswered", reason: "stale" });
		expect((await fork.context(context)).head?.kind).toBe("pi.reset");
	});

	it("places an older queued summary and the current one together when idle admission drains the inbox", async () => {
		const chat = await open();
		await history(chat);
		const gate = deferred();
		const reached = deferred();
		chat.faux.agent.push(gated(gate, failure("bad request"), reached));
		const failed = await chat.root.submit({ type: "input", content: "fails" }, context);
		await reached.promise;
		chat.faux.summaries.push(summary("OLDER"));
		const older = await result(chat, await chat.root.compact(undefined, context));
		gate.resolve();
		await failed.wait(context);
		// Idle now, with the older summary still queued; the current one queues behind it and a final boundary runs.
		chat.faux.summaries.push(summary("CURRENT"));
		const current = await result(chat, await chat.root.compact(undefined, context));
		const statuses = [];
		for (const outcome of [older, current]) {
			const id = outcome.status === "completed" ? required(outcome.result.submissionId) : undefined;
			statuses.push((await required(await chat.harness.submission(required(id), context)).status(context)).status);
		}
		expect(statuses).toEqual(["done", "done"]);
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("CURRENT");
	});

	it("places a hook's summary and holds while work the hook created runs", async () => {
		const chat = await open();
		const childGate = deferred();
		const Child = defineChildTask(childGate);
		addTask(chat.setup.registry, Child);
		addHooks(chat.setup.registry, CompactionTask, {
			beforeCompact: async (_compaction, api, hookContext) => {
				await chat.harness.commit(async (tx) => {
					await tx.createTask(
						Child,
						{},
						{ ownership: { kind: "task", taskId: api.taskId }, conversationId: chat.root.id },
					);
				}, hookContext);
				return { kind: "summary", summary: "HOOK" };
			},
		});
		await history(chat);
		const id = await chat.root.compact(undefined, context);
		await waitFor(async () => (await chat.harness.getTask(id, context))?.state.status === "completing");
		// The summary and the status removal landed at the hold.
		expect((await kinds(chat.root)).at(-1)).toBe("pi.compaction");
		expect((await live(chat)).compactions).toBeUndefined();
		childGate.resolve();
		expect((await result(chat, id)).status).toBe("completed");
	});

	it("removes the status of a faulted compaction", async () => {
		const chat = await open();
		await history(chat);
		const getModel = chat.setup.models.getModel.bind(chat.setup.models);
		chat.setup.models.getModel = () => {
			throw new Error("models broke");
		};
		const outcome = await result(chat, await chat.root.compact(undefined, context));
		chat.setup.models.getModel = getModel;
		expect(outcome).toMatchObject({ status: "faulted", error: { message: "models broke" } });
		expect((await live(chat)).compactions).toBeUndefined();
	});
});

function defineChildTask(gate: Deferred) {
	return defineTask<Record<string, never>, { phase: "run" }, null>({
		name: "test.child",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (_task, runtime, taskContext) => {
				await gate.promise;
				await runtime.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
					taskContext,
				);
			},
		},
		abort: async (_task, runtime, taskContext) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext);
		},
	});
}

describe("compaction edge cases", () => {
	it("keeps the one-compaction limit through a retry backoff", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		let asked = 0;
		addHooks(chat.setup.registry, CompactionTask, {
			beforeCompact: () => {
				asked++;
				return { kind: "decline" };
			},
		});
		chat.faux.agent.push(failure("overloaded"));
		await turn(chat, text("u4", 200), "a4");
		// One blocking compaction, declined; the retried preparation, still above the threshold, started no other.
		expect(asked).toBe(1);
		expect(chat.faux.agentRequests).toHaveLength(5);
	});

	it("does not start a background compaction when a manual one was admitted during preparation", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		chat.setup.settings.compaction = BACKGROUND;
		const rendering = deferred();
		const release = deferred();
		let hold = true;
		addSection(chat.setup.registry, "slow", async () => {
			if (hold) {
				hold = false;
				rendering.resolve();
				await release.promise;
			}
			return "slow";
		});
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		chat.faux.agent.push(answer("a4"));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		await rendering.promise;
		const manual = await chat.root.compact(undefined, context);
		await reached.promise;
		release.resolve();
		expect((await input.wait(context)).status).toBe("done");
		expect((await compactionTasks(chat)).map((task) => task.id)).toEqual([manual]);
		// A background compaction would have sent its own summarization request.
		expect(chat.faux.summaryRequests).toHaveLength(1);
		await chat.harness.abortTask(manual, context);
	});

	it("starts no background compaction after a blocking one in the same generation", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		// Blocking at 1500, background at 200: the kept part stays above the background threshold.
		chat.setup.settings.compaction = { ...BACKGROUND, backgroundTokens: 1300, keepRecentTokens: 400 };
		chat.faux.summaries.push(summary());
		await turn(chat, text("u4", 1000), "a4");
		expect(chat.faux.summaryRequests).toHaveLength(1);
		expect(await compactionTasks(chat)).toEqual([]);
	});

	it("fails the run when its blocking compaction faults, and records the fault", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		const completeSimple = chat.setup.models.completeSimple.bind(chat.setup.models);
		chat.setup.models.completeSimple = () => {
			throw new Error("no credentials");
		};
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		expect(await input.wait(context)).toMatchObject({
			status: "unanswered",
			reason: "model_error",
			detail: "Compaction failed: no credentials",
		});
		chat.setup.models.completeSimple = completeSimple;
		expect((await kinds(chat.root)).includes("pi.compaction")).toBe(false);
		const state = await live(chat);
		expect(state.compactions).toBeUndefined();
		expect(state.compactionFailure).toMatchObject({ trigger: "threshold", error: "no credentials" });
	});

	it("fails an overflow run with its text when its compaction is aborted directly or itself overflows", async () => {
		for (const how of ["abort", "overflow"] as const) {
			const chat = await open();
			await history(chat);
			chat.setup.settings.compaction = { ...MANUAL, enabled: true };
			const reached = deferred();
			if (how === "abort") {
				chat.faux.summaries.push(gated(deferred(), summary(), reached));
			} else {
				chat.faux.summaries.push(failure("prompt is too long for the summary"));
			}
			chat.faux.agent.push(failure(OVERFLOW));
			const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
			if (how === "abort") {
				await reached.promise;
				const [child] = await compactionTasks(chat);
				await chat.harness.abortTask(child.id, context);
			}
			expect(await input.wait(context)).toMatchObject({
				status: "unanswered",
				reason: "model_error",
				detail: OVERFLOW,
			});
			expect((await live(chat)).compactions).toBeUndefined();
		}
	});

	it("leaves an explicit provider continuation alone", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.compaction = { ...MANUAL, enabled: true };
		chat.faux.agent.push({
			...fauxAssistantMessage("cut short", { stopReason: "length" }),
			rawStopReason: "CONTINUATION",
		});
		const input = await chat.root.submit({ type: "input", content: "go" }, context);
		expect((await input.wait(context)).status).toBe("done");
		expect(chat.faux.summaryRequests).toHaveLength(0);
	});

	it("places a summary at once in the commit that ends its compaction", async () => {
		const chat = await open();
		await history(chat);
		const views = await viewHistory(chat.harness, chat.root.id);
		chat.faux.summaries.push(summary());
		await result(chat, await chat.root.compact(undefined, context));
		views.detach();
		const states = views.live();
		const listed = states.findIndex((state) => state.compactions !== undefined);
		const ended = states.findIndex((state, index) => index > listed && state.compactions === undefined);
		const before = views.views[ended - 1];
		const after = views.views[ended];
		expect(after.entries.slice(before.entries.length).map((entry) => entry.kind)).toEqual(["pi.compaction"]);
	});

	it("lists a background compaction in the preparation commit, with the entries it appends", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		chat.setup.settings.compaction = BACKGROUND;
		const views = await viewHistory(chat.harness, chat.root.id);
		// A new section makes the preparation commit append a system entry next to the compaction's status.
		addSection(chat.setup.registry, "extra", () => "extra");
		chat.faux.summaries.push(gated(deferred(), summary()));
		await turn(chat, text("u4", 100), "a4");
		await waitFor(async () => (await live(chat)).compactions !== undefined);
		views.detach();
		const started = views.live().findIndex((state) => state.compactions !== undefined);
		const appended = views.views[started].entries.slice(views.views[started - 1].entries.length);
		expect(appended.map((entry) => entry.kind)).toEqual(["pi.system"]);
		await chat.harness.abortTask((await compactionTasks(chat))[0].id, context);
	});

	it("keeps the run policy through a retry even when a later setting would block", async () => {
		const chat = await open({ contextWindow: 2000 });
		await history(chat);
		chat.setup.settings.compaction = BACKGROUND;
		chat.setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 300 };
		const summaryGate = deferred();
		const summaryReached = deferred();
		chat.faux.summaries.push(gated(summaryGate, summary("BACKGROUND"), summaryReached));
		chat.faux.summaries.push(summary("BLOCKING"));
		const failed = deferred();
		chat.faux.agent.push(async () => {
			failed.resolve();
			return failure("overloaded");
		});
		chat.faux.agent.push(answer("a4"));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		await Promise.all([failed.promise, summaryReached.promise]);
		// The pending request retains its policy even when the host changes the next run’s thresholds.
		await waitFor(async () => (await live(chat)).generation?.retry !== undefined);
		const [background] = await compactionTasks(chat);
		summaryGate.resolve();
		const queued = await result(chat, idFromNumber<TaskId<CompactionResult>>(background.id));
		const submission = required(
			await chat.harness.submission(
				required(queued.status === "completed" ? queued.result.submissionId : undefined),
				context,
			),
		);
		expect((await submission.status(context)).status).toBe("queued");
		chat.setup.settings.compaction = { ...BACKGROUND, reserveTokens: 1500, keepRecentTokens: 50 };
		expect((await input.wait(context)).status).toBe("done");
		expect(firstUserText(required(chat.faux.agentRequests.at(-1)).messages)).toContain("u1");
		expect(await submission.wait(context)).toMatchObject({ status: "done" });
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("BACKGROUND");
	});

	it("summarizes the previous summary in a second compaction", async () => {
		const chat = await open();
		await history(chat);
		chat.faux.summaries.push(summary("FIRST"));
		await result(chat, await chat.root.compact(undefined, context));
		await turn(chat, text("u4", 100), text("a4", 100));
		await turn(chat, text("u5", 100), text("a5", 100));
		chat.faux.summaries.push(summary("SECOND"));
		await result(chat, await chat.root.compact(undefined, context));
		const prompt = userText(chat.faux.summaryRequests[1].messages[1]);
		expect(prompt).toMatch(/^<conversation>\n\[pi\] The conversation history before this point was compacted/);
		expect(prompt).toContain("FIRST");
		expect(firstUserText((await chat.root.context(context)).messages)).toContain("SECOND");
	});

	it("leaves no usage, submission, or summary when the classifying commit fails, which fails the Harness", async () => {
		const storage = new ControlledStorage();
		const chat = await open({ storage });
		await history(chat);
		const usage = async () =>
			required(await chat.harness.snapshot(UsageDoc, chat.root.id, context)).models["faux/faux-1"];
		const before = await usage();
		const diskError = new Error("disk gone");
		chat.faux.summaries.push(async () => {
			storage.failNextCommit(diskError);
			return summary();
		});
		const id = await chat.root.compact(undefined, context);
		expect(await chat.harness.closed).toEqual({ kind: "failed", error: diskError });
		await chat.harness.close(context);
		// Nothing of the failed commit landed: the task is still live, without usage, entry, or submission.
		storage.reopen();
		expect(await storage.submissionByRequest(chat.root.id, `compaction:${id}`, context)).toBeUndefined();
		expect((await storage.task(id, context))?.state.status).not.toBe("terminal");
		const reopened = await openChat(storage, chat.setup);
		expect(
			required(await reopened.harness.snapshot(UsageDoc, reopened.root.id, context)).models["faux/faux-1"],
		).toEqual(before);
		expect((await kinds(reopened.root)).includes("pi.compaction")).toBe(false);
		await reopened.harness.close(context);
	});
});

describe("compaction pinning, silent overflow, and late policy changes", () => {
	it("keeps the pinned model through a retry and advances the live attempt", async () => {
		const setup = chatSetup({
			models: [
				{ id: "faux-1", contextWindow: 100_000, maxTokens: 900 },
				{ id: "faux-2", contextWindow: 100_000, maxTokens: 900 },
			],
		});
		const chat = await open({}, setup);
		await history(chat);
		let attempt: number | undefined;
		chat.faux.summaries.push(async () => {
			// Switched during the attempt: the retry still uses the pinned model.
			await chat.root.configure({ model: { provider: "faux", modelId: "faux-2" } }, context);
			return failure("overloaded");
		});
		chat.faux.summaries.push(async () => {
			attempt = (await live(chat)).compactions?.[0]?.attempt;
			return summary();
		});
		expect((await result(chat, await chat.root.compact(undefined, context))).status).toBe("completed");
		expect(chat.faux.summaryRequests.map((request) => request.model)).toEqual(["faux-1", "faux-1"]);
		expect(attempt).toBe(2);
		const usage = required(await chat.harness.snapshot(UsageDoc, chat.root.id, context)).models;
		expect(Object.keys(usage)).toEqual(["faux/faux-1"]);
	});

	it("shows a late joiner a compaction that is summarizing", async () => {
		const chat = await open();
		await history(chat);
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		const id = await chat.root.compact(undefined, context);
		await reached.promise;
		const watch = await chat.root.watch(context);
		expect((watch.value.docs["pi.live"] as LiveState).compactions).toEqual([
			{ taskId: id, trigger: "manual", blocking: false, attempt: 1 },
		]);
		await watch.stop();
		await chat.harness.abortTask(id, context);
	});

	for (const [name, response, expectedError] of [
		["a stop whose input exceeds the window", answer("fine"), "Context overflow"],
		[
			"a length stop short of the requested output",
			{
				...fauxAssistantMessage("partial", { stopReason: "length" }),
				rawStopReason: "MAX_TOKENS",
			},
			"Response reached the output token limit (2 output tokens used).",
		],
		[
			"a length stop that fills the window without output",
			fauxAssistantMessage("", { stopReason: "length" }),
			"Context overflow",
		],
	] as const) {
		it(`compacts and retries once for ${name}`, async () => {
			const chat = await open({ contextWindow: 300 });
			await history(chat);
			// Thresholds out of reach, so only overflow classification could compact.
			chat.setup.settings.compaction = {
				enabled: true,
				reserveTokens: -100_000,
				keepRecentTokens: 150,
				backgroundTokens: 0,
			};
			chat.faux.summaries.push(summary());
			chat.faux.agent.push(response, answer("retried"));
			const input = await chat.root.submit({ type: "input", content: "go" }, context);
			expect((await input.wait(context)).status).toBe("done");
			expect(chat.faux.summaryRequests).toHaveLength(1);
			expect(chat.faux.agentRequests).toHaveLength(5);
			expect(chat.faux.agentRequests.at(-1)?.messages.at(-1)).toMatchObject({ role: "user", content: "go" });
			const { items: entries } = await chat.root.entries({}, 100, undefined, context);
			expect(entries.filter((entry) => entry.kind === "pi.compaction")).toHaveLength(1);
			const replaced = entries.find(
				(entry) =>
					entry.kind === "pi.assistant" &&
					entry.model?.[0]?.role === "assistant" &&
					entry.model[0].stopReason === "error",
			);
			expect(replaced?.model?.[0]).toMatchObject({ errorMessage: expectedError });
		});
	}

	it("uses the same policy in prompt assembly and blocking compaction", async () => {
		const chat = await open({ contextWindow: 1000 });
		await history(chat);
		chat.setup.settings.compaction = BLOCKING;
		let changed = false;
		let window: number | undefined;
		addSection(chat.setup.registry, "policy", async ({ model }) => {
			window = model?.contextWindow;
			// Rendering changes the host settings, not this run’s policy.
			if (!changed) {
				changed = true;
				chat.setup.settings.compaction = { ...BLOCKING, keepRecentTokens: 100_000 };
			}
			return "p";
		});
		chat.faux.summaries.push(summary("PINNED"));
		await turn(chat, text("u4", 200), "a4");
		const compactions = (await chat.harness.inspect(context)).tasks.filter(
			(task) => task.record.kind === "pi.compaction",
		);
		expect(compactions).toEqual([]);
		expect(chat.faux.summaryRequests).toHaveLength(1);
		expect(window).toBe(1000);
		expect(firstUserText(required(chat.faux.agentRequests.at(-1)).messages)).toContain("PINNED");
	});
});
