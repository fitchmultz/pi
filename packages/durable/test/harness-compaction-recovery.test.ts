import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	CompactionTask,
	createSession,
	defineDoc,
	type JsonObject,
	LiveDoc,
	type LiveState,
	MemoryStorage,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { allEntries, type ChatSetup, chatSetup, ON_STORE_STORAGE, openChat, waitFor } from "./chat-support.ts";
import {
	answer,
	BLOCKING,
	type Chat,
	failure,
	gated,
	history,
	kinds,
	live,
	MANUAL,
	OVERFLOW,
	open,
	result,
	type Script,
	script,
	summary,
	text,
	userText,
} from "./harness-compaction-support.ts";
import { addHooks, addSection } from "./harness-support.ts";
import { viewHistory } from "./live-support.ts";
import { context } from "./session-support.ts";
import { aborted, deferred, required } from "./task-support.ts";
import { temporaryDirectory } from "./temp-support.ts";

async function sqlitePath(): Promise<string> {
	return join(await temporaryDirectory("pi-durable-compaction-"), "session.sqlite");
}

describe("compaction live status", () => {
	it("lists a compaction from start to end, with its retry backoff in a late joiner's view", async () => {
		const chat = await open();
		await history(chat);
		chat.setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 60_000 };
		const views = await viewHistory(chat.harness, chat.root.id);
		chat.faux.summaries.push(failure("overloaded"));
		const id = await chat.root.compact(undefined, context);
		await waitFor(async () => (await live(chat)).compactions?.[0]?.retry !== undefined);
		const late = await chat.root.watch(context);
		expect((late.value.docs["pi.live"] as LiveState).compactions).toEqual([
			{
				taskId: id,
				trigger: "manual",
				blocking: false,
				attempt: 1,
				retry: { from: expect.any(Number) as unknown, at: expect.any(Number) as unknown, error: "overloaded" },
			},
		]);
		// The backoff's length, so a late joiner shows how much of it has passed.
		const { from, at } = required(required((late.value.docs["pi.live"] as LiveState).compactions)[0].retry);
		expect(at - from).toBe(60_000);
		await late.stop();
		await chat.harness.abortTask(id, context);
		await waitFor(async () => (await live(chat)).compactions === undefined);
		views.detach();
		const listed = views.live().flatMap((state) => state.compactions ?? []);
		expect(listed[0]).toEqual({ taskId: id, trigger: "manual", blocking: false, attempt: 1 });
		// An abort is not a failure.
		expect(required(views.live().at(-1)).compactionFailure).toBeUndefined();
		await chat.harness.close(context);
	});

	it("lists concurrent compactions in task ID order", async () => {
		const chat = await open();
		await history(chat);
		const first = deferred();
		const second = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), first), gated(deferred(), summary(), second));
		const a = await chat.root.compact(undefined, context);
		const b = await chat.root.compact(undefined, context);
		await Promise.all([first.promise, second.promise]);
		expect((await live(chat)).compactions?.map((status) => status.taskId)).toEqual([a, b]);
		await chat.root.abort(context);
		expect((await live(chat)).compactions).toBeUndefined();
		await chat.harness.close(context);
	});
});

describe("compaction recovery", () => {
	async function reopen(path: string, setup: ChatSetup, faux: Script): Promise<Chat> {
		const { harness, root } = await openChat(await openNodeSqliteStorage(path), setup);
		harness.resume();
		return { harness, root, setup, faux };
	}

	async function first(path: string) {
		const setup = chatSetup();
		addSection(setup.registry, "preamble", () => "You are helpful.", { tag: false });
		const faux = script(setup);
		const { harness, root } = await openChat(await openNodeSqliteStorage(path), setup);
		setup.settings.compaction = MANUAL;
		setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 1 };
		harness.resume();
		const chat = { harness, root, setup, faux };
		await history(chat);
		return chat;
	}

	it("repeats nothing after reopen once the summary is placed", async () => {
		const path = await sqlitePath();
		let chat = await first(path);
		chat.faux.summaries.push(summary());
		await result(chat, await chat.root.compact(undefined, context));
		const entries = await allEntries(chat.root);
		const usage = await chat.harness.snapshot(UsageDoc, chat.root.id, context);
		await chat.harness.close(context);
		chat = await reopen(path, chat.setup, chat.faux);
		await chat.harness.waitForIdle(context);
		expect(chat.faux.summaryRequests).toHaveLength(1);
		expect(await allEntries(chat.root)).toEqual(entries);
		expect(await chat.harness.snapshot(UsageDoc, chat.root.id, context)).toEqual(usage);
		const inspection = await chat.harness.inspect(context);
		expect([inspection.tasks, inspection.submissions]).toEqual([[], []]);
		await chat.harness.close(context);
	});

	it("fails an overflow run with its text when its compaction fails after reopen", async () => {
		const path = await sqlitePath();
		let chat = await first(path);
		chat.setup.settings.compaction = { ...MANUAL, enabled: true };
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		chat.faux.agent.push(failure(OVERFLOW));
		const input = await chat.root.submit({ type: "input", content: text("u4", 100) }, context);
		await reached.promise;
		const generation = required((await live(chat)).run).taskId;
		expect((await chat.harness.getTask(generation, context))?.state).toMatchObject({
			status: "waiting",
			checkpoint: { phase: "prepare", overflow: OVERFLOW },
		});
		await chat.harness.close(context);
		chat = await reopen(path, chat.setup, chat.faux);
		chat.faux.summaries.push(failure("bad request"));
		const settled = await required(await chat.harness.submission(input.id, context)).wait(context);
		expect(settled).toMatchObject({ status: "unanswered", reason: "model_error", detail: OVERFLOW });
		await chat.harness.close(context);
	});

	it("reruns select and its hook after a crash in select", async () => {
		const path = await sqlitePath();
		let chat = await first(path);
		let calls = 0;
		const reached = deferred();
		addHooks(chat.setup.registry, CompactionTask, {
			beforeCompact: async (_compaction, _api, hookContext) => {
				calls++;
				if (calls === 1) {
					reached.resolve();
					await aborted(required(hookContext.abortSignal));
				}
				return;
			},
		});
		const id = await chat.root.compact(undefined, context);
		await reached.promise;
		await chat.harness.close(context);
		chat = await reopen(path, chat.setup, chat.faux);
		chat.faux.summaries.push(summary());
		expect((await result(chat, id)).status).toBe("completed");
		expect(calls).toBe(2);
		await chat.harness.close(context);
	});

	it("resends an interrupted summarization once and counts only the answered attempt", async () => {
		const path = await sqlitePath();
		let chat = await first(path);
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		const id = await chat.root.compact(undefined, context);
		await reached.promise;
		const usageBefore = required(await chat.harness.snapshot(UsageDoc, chat.root.id, context)).models["faux/faux-1"];
		expect((await chat.harness.getTask(id, context))?.state).toMatchObject({ checkpoint: { phase: "summarize" } });
		await chat.harness.close(context);
		chat = await reopen(path, chat.setup, chat.faux);
		chat.faux.summaries.push(summary());
		expect((await result(chat, id)).status).toBe("completed");
		expect(chat.faux.summaryRequests).toHaveLength(2);
		const [, resent] = chat.faux.summaryRequests;
		expect(resent.messages.map(({ timestamp: _timestamp, ...message }) => message)).toEqual(
			chat.faux.summaryRequests[0].messages.map(({ timestamp: _timestamp, ...message }) => message),
		);
		const usage = required(await chat.harness.snapshot(UsageDoc, chat.root.id, context)).models["faux/faux-1"];
		expect(usage.input).toBeGreaterThan(usageBefore.input);
		expect(usage.output - usageBefore.output).toBe(2);
		await chat.harness.close(context);
	});

	it.skipIf(ON_STORE_STORAGE)("resumes a retry backoff after reopen", async () => {
		const path = await sqlitePath();
		let chat = await first(path);
		let now = Date.now();
		chat.setup.now = () => now;
		chat.setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 60_000 };
		chat.faux.summaries.push(failure("overloaded"));
		const id = await chat.root.compact(undefined, context);
		await waitFor(async () => (await chat.harness.getTask(id, context))?.state.status === "sleeping");
		const until = now + 60_000;
		expect((await chat.harness.getTask(id, context))?.state).toMatchObject({
			status: "sleeping",
			checkpoint: { phase: "retry", attempt: 1, until },
			until,
		});
		await chat.harness.close(context);
		// Earlier versions slept inside a running `retry` phase: reopened before its time, it sleeps again.
		const database = new DatabaseSync(path);
		database
			.prepare(
				"UPDATE tasks SET status = 'running', record = json_set(json_remove(record, '$.state.until'), '$.state.status', 'running') WHERE id = ?",
			)
			.run(id);
		database.close();
		chat = await reopen(path, chat.setup, chat.faux);
		await waitFor(async () => (await chat.harness.getTask(id, context))?.state.status === "sleeping");
		expect(chat.faux.summaryRequests).toHaveLength(1);
		await chat.harness.close(context);
		now += 120_000;
		chat = await reopen(path, chat.setup, chat.faux);
		chat.faux.summaries.push(summary());
		expect((await result(chat, id)).status).toBe("completed");
		expect(chat.faux.summaryRequests).toHaveLength(2);
		await chat.harness.close(context);
	});

	// PSA-330: recovered steering joins the compacted request even with an older queued head write.
	it("settles a stale head and places queued steering after reopen, then replays the same request", async () => {
		const path = await sqlitePath();
		let chat = await first(path);
		const setup = chat.setup;
		const reached = deferred();
		chat.faux.summaries.push(gated(deferred(), summary(), reached));
		// The faux model window is 128k; this blocking threshold needs a small context window.
		chat.setup.settings.compaction = { ...BLOCKING, reserveTokens: 128_000 - 700 };
		chat.setup.settings.steeringMode = "all";
		const older = required((await allEntries(chat.root)).find((entry) => entry.kind === "pi.user"));
		const input = await chat.root.submit({ type: "input", content: text("u4", 200) }, context);
		await reached.promise;
		const stale = await chat.root.submit({ type: "write", entry: { kind: "app.head", head: older.id } }, context);
		expect(await stale.status(context)).toMatchObject({ status: "queued" });
		const steer = await chat.root.submit(
			{ type: "input", content: "queued peer message", whenBusy: "steer", onAbort: "keep", requestId: "peer-1" },
			context,
		);
		await chat.harness.close(context);

		const requesting = deferred();
		chat.faux.summaries.push(summary());
		chat.faux.agent.push(gated(deferred(), answer("discarded"), requesting));
		chat = await reopen(path, setup, chat.faux);
		try {
			await requesting.promise;
			expect(await required(await chat.harness.submission(stale.id, context)).status(context)).toMatchObject({
				status: "unanswered",
				reason: "stale",
			});
		} finally {
			await chat.harness.close(context);
		}

		chat.faux.agent.push(answer("a4"), answer("late"));
		chat = await reopen(path, setup, chat.faux);
		try {
			const inputSettlement = await required(await chat.harness.submission(input.id, context)).wait(context);
			const steerSettlement = await required(await chat.harness.submission(steer.id, context)).wait(context);
			expect(inputSettlement.status).toBe("done");
			expect(steerSettlement.status).toBe("done");
			expect(chat.faux.summaryRequests).toHaveLength(2);
			expect(chat.faux.agentRequests).toHaveLength(5);
			const requests = chat.faux.agentRequests.slice(3).map(({ messages }) => messages);
			expect(requests[0].map(userText).filter((value) => value === "queued peer message")).toEqual([
				"queued peer message",
			]);
			expect(requests[1]).toEqual(requests[0]);
			expect((await kinds(chat.root)).slice(-4)).toEqual(["pi.compaction", "pi.user", "pi.system", "pi.assistant"]);
		} finally {
			await chat.harness.close(context);
		}
	});

	it("keeps a queued summary across reopen and places it at the next boundary", async () => {
		const path = await sqlitePath();
		let chat = await first(path);
		const reached = deferred();
		chat.faux.agent.push(gated(deferred(), answer("never"), reached));
		const input = await chat.root.submit({ type: "input", content: "busy" }, context);
		await reached.promise;
		chat.faux.summaries.push(summary());
		const outcome = await result(chat, await chat.root.compact(undefined, context));
		await chat.harness.close(context);
		chat = await reopen(path, chat.setup, chat.faux);
		chat.faux.agent.push(answer("answered"));
		expect((await required(await chat.harness.submission(input.id, context)).wait(context)).status).toBe("done");
		const submissionId = outcome.status === "completed" ? required(outcome.result.submissionId) : undefined;
		expect(
			(await required(await chat.harness.submission(required(submissionId), context)).wait(context)).status,
		).toBe("done");
		await chat.harness.close(context);
	});
});

describe("blocked compaction", () => {
	it("survives reopen blocked and is orphaned on abort with its status removed", async () => {
		const path = await sqlitePath();
		const setup = chatSetup();
		let { harness, root } = await openChat(await openNodeSqliteStorage(path), setup);
		// A compaction stored by a newer version than this process registers, for example after a downgrade.
		const newer: typeof CompactionTask = { definition: { ...CompactionTask.definition, version: 2 } };
		const id = await root.commit(async (tx) => {
			const taskId = await tx.createTask(newer, { reason: "manual" }, { ownership: { kind: "conversation" } });
			const storedLive = await tx.doc(LiveDoc, root.id);
			storedLive.compactions = [{ taskId, trigger: "manual", blocking: false, attempt: 1 }];
			return taskId;
		}, context);
		await harness.close(context);
		({ harness, root } = await openChat(await openNodeSqliteStorage(path), setup));
		harness.resume();
		const chat = { harness, root, setup, faux: script(setup) };
		const inspection = await chat.harness.inspect(context);
		expect(inspection.tasks.find((task) => task.record.id === id)?.state).toEqual({
			kind: "blocked",
			reason: "task_too_old",
		});
		await chat.harness.abortTask(id, context);
		expect((await chat.harness.waitForTask(id, context)).state.outcome).toEqual({
			status: "orphaned",
			reason: "task_too_old",
		});
		expect((await live(chat)).compactions).toBeUndefined();
		expect((await live(chat)).compactionFailure).toEqual({ taskId: id, trigger: "manual", error: "task_too_old" });
		await chat.harness.close(context);
	});
});

describe("pi.live migrations", () => {
	it("reads a version 1 value with each compaction's `reason` as `trigger`, and stores it migrated on its next write", async () => {
		const storage = new MemoryStorage();
		const session = createSession(storage);
		// `pi.live` as version 1 wrote it.
		const LiveV1 = defineDoc<JsonObject>({
			kind: "pi.live",
			version: 1,
			scope: "conversation",
			history: "latest",
			fork: "initial",
			initial: () => ({}),
			checkpointWhen: () => false,
		});
		const conversationId = await session.commit(
			async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
			context,
		);
		await session.commit(async (tx) => {
			const storedLive = await tx.doc(LiveV1, conversationId);
			storedLive.run = { taskId: 9, inputs: [4] };
			storedLive.compactions = [{ taskId: 7, reason: "threshold", blocking: true, attempt: 2 }];
			storedLive.compactionFailure = { taskId: 5, reason: "manual", error: "no model" };
		}, context);
		// The version 2 token reloads the stored value and migrates it.
		const stored = async () => {
			const record = await storage.findDocument(
				{ kind: "pi.live", scope: { kind: "conversation", conversationId } },
				"current",
				context,
			);
			return required(await storage.document(required(record).id, "current", context));
		};
		const migrated = {
			// A run in flight across the upgrade counts its turns from 0 (#11043).
			run: { taskId: 9, inputs: [4], turns: 0 },
			compactions: [{ taskId: 7, trigger: "threshold", blocking: true, attempt: 2 }],
			compactionFailure: { taskId: 5, trigger: "manual", error: "no model" },
		};
		const read = await session.snapshot(LiveDoc, conversationId, context);
		expect(read).toEqual(migrated);
		// A read migrates in memory only: Storage keeps the version 1 value.
		expect(await stored()).toMatchObject({
			version: 1,
			value: { compactions: [{ reason: "threshold" }], compactionFailure: { reason: "manual" } },
		});
		await session.commit(async (tx) => {
			required((await tx.doc(LiveDoc, conversationId)).compactions)[0].attempt = 3;
		}, context);
		expect(await stored()).toMatchObject({
			version: 4,
			value: { compactions: [{ trigger: "threshold", attempt: 3 }], compactionFailure: { trigger: "manual" } },
		});
		await session.close(context);
	});

	// #11043: an unreleased build stored version 2 without `run.turns`; a run in flight then counted NaN turns.
	it("gives a version 2 run without turns a count of 0", async () => {
		const storage = new MemoryStorage();
		const session = createSession(storage);
		const LiveV2 = defineDoc<JsonObject>({
			kind: "pi.live",
			version: 2,
			scope: "conversation",
			history: "latest",
			fork: "initial",
			initial: () => ({}),
			checkpointWhen: () => false,
		});
		const conversationId = await session.commit(
			async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
			context,
		);
		await session.commit(async (tx) => {
			const storedLive = await tx.doc(LiveV2, conversationId);
			storedLive.run = { taskId: 9, inputs: [4] };
			storedLive.compactions = [{ taskId: 7, trigger: "threshold", blocking: true, attempt: 2 }];
		}, context);
		expect(await session.snapshot(LiveDoc, conversationId, context)).toEqual({
			run: { taskId: 9, inputs: [4], turns: 0 },
			compactions: [{ taskId: 7, trigger: "threshold", blocking: true, attempt: 2 }],
		});
		// A version 2 run that has a count keeps it.
		await session.commit(async (tx) => {
			(await tx.doc(LiveV2, conversationId)).run = { taskId: 9, inputs: [4], turns: 3 };
		}, context);
		expect((await session.snapshot(LiveDoc, conversationId, context))?.run?.turns).toBe(3);
		await session.close(context);
	});

	it("gives a version 3 pending retry its start `from` as its `at`", async () => {
		const session = createSession(new MemoryStorage());
		const LiveV3 = defineDoc<JsonObject>({
			kind: "pi.live",
			version: 3,
			scope: "conversation",
			history: "latest",
			fork: "initial",
			initial: () => ({}),
			checkpointWhen: () => false,
		});
		const conversationId = await session.commit(
			async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
			context,
		);
		await session.commit(async (tx) => {
			const storedLive = await tx.doc(LiveV3, conversationId);
			storedLive.run = { taskId: 9, inputs: [4], turns: 1 };
			storedLive.generation = { attempt: 2, retry: { at: 61_000, error: "overloaded" } };
			storedLive.compactions = [
				{ taskId: 7, trigger: "manual", blocking: false, attempt: 1, retry: { at: 5_000, error: "busy" } },
				{ taskId: 8, trigger: "threshold", blocking: false, attempt: 1 },
			];
		}, context);
		const read = await session.snapshot(LiveDoc, conversationId, context);
		expect(read).toEqual({
			run: { taskId: 9, inputs: [4], turns: 1 },
			generation: { attempt: 2, retry: { from: 61_000, at: 61_000, error: "overloaded" } },
			compactions: [
				{
					taskId: 7,
					trigger: "manual",
					blocking: false,
					attempt: 1,
					retry: { from: 5_000, at: 5_000, error: "busy" },
				},
				{ taskId: 8, trigger: "threshold", blocking: false, attempt: 1 },
			],
		});
		// A generation without a backoff is left as it was.
		await session.commit(async (tx) => {
			(await tx.doc(LiveV3, conversationId)).generation = { attempt: 1 };
		}, context);
		expect((await session.snapshot(LiveDoc, conversationId, context))?.generation).toEqual({ attempt: 1 });
		await session.close(context);
	});
});
