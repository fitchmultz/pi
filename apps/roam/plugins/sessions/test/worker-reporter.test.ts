// The sessions worker's reporter: whole/incremental reports, deadlines, active tasks, answers, locations,
// task-owned conversation spend, and main-conversation tracking.

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type JsonValue,
	type Link,
	memoryLinkPair,
	obj,
	plugin,
	type SessionId,
	STAY_SILENT_TOOL_NAME,
	until,
} from "@earendil-works/pi-roam/v1";
import { conversationKey, type InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { isJsonValue, Things } from "@earendil-works/pi-roam/v1/server";
import { ids, ROOT_CONVERSATION, within } from "@earendil-works/pi-roam/v1/testing";
import {
	defineExtension,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	ROOT_CONVERSATION_ID,
	recordUsage,
	WorkerBusy,
} from "@earendil-works/pi-roam/v1/worker";
import { defineTool, HarnessPlugins, type OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { defined } from "../../../test/defined.ts";
import {
	FAUX,
	type HarnessWorld,
	harnessWorld,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	partFacet,
	SENDER,
	SETTINGS,
} from "../../../test/harness-world.ts";
import { eventually } from "../../../test/until.ts";
import { SessionActivities } from "../activity.ts";
import { ReadAt, SessionControl } from "../contract.ts";
import type { Report } from "../own.ts";
import { serveReporter } from "../reporter.ts";
import { serveSessionControl } from "../session-control.ts";
import { Spent } from "../spend.ts";
import { markOf } from "../status.ts";
import { SESSIONS, type SessionsServer } from "./sessions.ts";
import {
	AT,
	called,
	FixedSleeper,
	gate,
	Holder,
	holdingAnew,
	Sleeper,
	startSessionsWorkerServer,
	startWorkerOf,
	taskState,
} from "./worker-fixture.ts";

let shared: SessionsServer | undefined;
let currentServer: SessionsServer | undefined;
let currentWorld: HarnessWorld | undefined;

function server(): SessionsServer {
	return defined(currentServer, "sessions server");
}

async function workerOf(session: SessionId): Promise<HarnessWorld> {
	currentWorld = await startWorkerOf(server(), session);
	return currentWorld;
}

function summaryRecord(summary: unknown): Record<string, JsonValue> | null {
	if (typeof summary !== "object" || summary === null || Array.isArray(summary)) {
		return null;
	}
	const out: Record<string, JsonValue> = {};
	for (const [key, value] of Object.entries(summary)) {
		if (isJsonValue(value)) {
			out[key] = value;
		}
	}
	return out;
}

function summaryNumber(summary: unknown, key: string): number {
	const record = summaryRecord(summary);
	const value = record?.[key];
	return typeof value === "number" ? value : 0;
}

function summaryString(summary: unknown, key: string): string | undefined {
	const record = summaryRecord(summary);
	const value = record?.[key];
	return typeof value === "string" ? value : undefined;
}

async function askAndWait(
	harness: OpenHarness,
	text: string,
	author: InputAuthor = SENDER,
): Promise<Awaited<ReturnType<NonNullable<Awaited<ReturnType<OpenHarness["durable"]["submission"]>>>["wait"]>>> {
	const id = await harness.submit(undefined, { text, requestId: text, author }, context);
	const submission = defined(await harness.durable.submission(id, context), `submission ${id}`);
	return submission.wait(context);
}

await describe("sessions worker: reporter", async () => {
	before(async () => {
		shared = await startSessionsWorkerServer();
	});

	after(async () => {
		await shared?.close();
	});

	beforeEach(() => {
		currentServer = shared;
		called.devices = [];
	});

	afterEach(async () => {
		await currentWorld?.close(context);
		currentWorld = undefined;
	});

	await describe("the reporter", async () => {
		await it("publishes a shared ask at the code point limit without splitting its final emoji", async () => {
			const s = server();
			const session = await s.session("Robot");
			const lead = "a".repeat(159);
			const reporter = defineFacet((host, self) => {
				serveReporter(host);
				self.contribute(SessionActivities, { ask: `  ${lead}😀 more\nwords  ` });
			});
			currentWorld = await harnessWorld(context, {
				session,
				server: s.n.host,
				settings: SETTINGS,
				facets: [{ name: SESSIONS, facet: reporter }],
			});
			s.current.set(session, currentWorld.host.incarnation);
			await currentWorld.harness(context);
			const things = await s.n.host.get(Things, {}, context);
			const ask = await eventually(
				async () => {
					const row = (await things.factsOf({ rows: [session] }, context)).at(0);
					return summaryString(row?.summary, "ask");
				},
				(value) => value !== undefined,
			);
			assert.equal(ask, `${lead}😀`);
		});

		await it("sends a whole first report fenced by the worker's incarnation, then a run's failure, published", async () => {
			const s = server();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			const worker = await workerOf(session);
			await eventually(
				async () => (await s.store.agents.one.page({ agentThing: agent }, 1, context)).items.at(0),
				(row) => row?.incarnation === worker.host.incarnation && row.seq >= 1,
			);
			const harness = await worker.harness(context);
			await askAndWait(harness, "hi");
			const things = await s.n.host.get(Things, {}, context);
			await eventually(
				async () => (await things.factsOf({ rows: [session] }, context)).at(0),
				(facts) => facts?.attention === "failed",
			);
			const conversations = (await s.store.conversations.ofAgentThing.page({ agentThing: agent }, 10, context))
				.items;
			assert.deepEqual(
				conversations.map(({ conversation, run }) => [conversation, run.kind]),
				[[ROOT_CONVERSATION, "failed"]],
			);
		});

		await it("reports each change of the deadline as the next wake (cleared: none); the worker is busy while it sleeps", async () => {
			const s = server();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			const worker = await workerOf(session);
			const harness = await worker.harness(context);
			const busy = await worker.host.registry(WorkerBusy, context);
			const wakeAt = async (): Promise<number | undefined> =>
				(await s.store.agents.one.page({ agentThing: agent }, 1, context)).items.at(0)?.wakeAt;
			const sleeper = await harness.durable.commit(
				(tx) =>
					tx.createTask(Sleeper, null, {
						ownership: { kind: "conversation" },
						conversationId: ROOT_CONVERSATION_ID,
					}),
				context,
			);
			const { wakeAt: at } = await until(
				harness.deadline,
				(value) => value.wakeAt !== undefined,
				within("the deadline", context),
			);
			await eventually(wakeAt, (stored) => stored === at);
			assert.equal(busy.value, 1);
			await harness.durable.abortTask(sleeper, context);
			await eventually(wakeAt, (stored) => stored === 0);
			await eventually(
				() => busy.value,
				(value) => value === 0,
			);
		});

		await it("reports a task that can run outside a run as active: A's row pending and the worker busy until it ends", async () => {
			const s = server();
			holdingAnew();
			taskState.holding.release.resolve();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			const worker = await workerOf(session);
			const harness = await worker.harness(context);
			const busy = await worker.host.registry(WorkerBusy, context);
			const row = async () => (await s.store.agents.one.page({ agentThing: agent }, 1, context)).items.at(0);
			const pending = async (): Promise<boolean> =>
				(await s.store.agents.pending.page({}, 100, context)).items.some((r) => r.agentThing === agent);
			const task = await harness.durable.commit(
				(tx) =>
					tx.createTask(Holder, null, {
						ownership: { kind: "conversation" },
						conversationId: ROOT_CONVERSATION_ID,
					}),
				context,
			);
			await taskState.holding.entered.promise;
			await until(busy, (count) => count === 1, within("busy with the holder", context));
			await eventually(pending, (now) => now);
			const stored = await row();
			assert.deepEqual([stored?.busy, stored?.wakeAt], [0, 0], "no run, no wake: the task alone makes it pending");
			await harness.durable.abortTask(task, context);
			await eventually(pending, (now) => !now);
			await until(busy, (count) => count === 0, within("no task", context));
		});

		await it("clears an older worker's active with its first whole report: A's row not pending, nothing else at work", async () => {
			const s = server();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			s.current.set(session, "old");
			const stale: Report = {
				kind: "whole",
				seq: 1,
				run: { kind: "idle" },
				busy: 0,
				conversations: [],
				lastMessageAt: ids.epochMs(0),
				answeredAt: ids.epochMs(0),
				wakeAt: null,
				active: true,
			};
			assert.equal((await s.store.report({ session, incarnation: "old", report: stale }, context)).kind, "applied");
			const pending = async (): Promise<boolean> =>
				(await s.store.agents.pending.page({}, 100, context)).items.some((r) => r.agentThing === agent);
			assert.equal(await pending(), true);
			const worker = await workerOf(session);
			await eventually(
				async () => (await s.store.agents.one.page({ agentThing: agent }, 1, context)).items.at(0),
				(now) => now?.incarnation === worker.host.incarnation,
			);
			await eventually(pending, (now) => !now);
		});

		await it("sends a whole report after one whose answer didn't arrive: a sleep armed again at the same deadline reaches A", async (t) => {
			const s = server();
			const session = await s.session("Robot");
			let link: Link | undefined;
			let withheld = false;
			const accept = s.n.host.accept.bind(s.n.host);
			t.mock.method(
				s.n.host,
				"accept",
				(to: Link, ...rest: Parameters<typeof accept> extends [Link, ...infer R] ? R : never) => {
					link = to;
					const gated: Link = {
						send: (bytes) => {
							if (!withheld) {
								to.send(bytes);
							}
						},
						onMessage: (listener) => to.onMessage(listener),
						onClose: (listener) => to.onClose(listener),
						close: () => to.close(),
					};
					accept(gated, ...rest);
				},
			);
			const worker = await workerOf(session);
			const harness = await worker.harness(context);
			const row = async () =>
				defined((await s.store.agents.ofSession.page({ session }, 1, context)).items.at(0), "agent row");
			const sleep = () =>
				harness.durable.commit(
					(tx) =>
						tx.createTask(FixedSleeper, null, {
							ownership: { kind: "conversation" },
							conversationId: ROOT_CONVERSATION_ID,
						}),
					context,
				);
			const first = await sleep();
			await eventually(row, (now) => now.wakeAt === AT);
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			withheld = true;
			await harness.durable.abortTask(first, context);
			await eventually(row, (now) => now.wakeAt === 0);
			defined(link, "server link").close();
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			withheld = false;
			const second = await sleep();
			await until(harness.deadline, (value) => value.wakeAt === AT, within("armed again", context));
			const [up, down] = memoryLinkPair();
			worker.host.connect(up, { principal: { kind: "server" }, trusted: true }, context);
			s.n.host.accept(down, { principal: { kind: "worker", session }, trusted: true }, context);
			try {
				await eventually(row, (now) => now.wakeAt === AT);
			} finally {
				await harness.durable.abortTask(second, context);
			}
		});
	});

	await describe("the reporter's answers", async () => {
		await it("moves answeredAt with a run's final answer only: a step and a long tool call read working, unread after", async () => {
			const s = server();
			const session = await s.session("Robot");
			const slept = { entered: gate(), release: gate() };
			const Sleep = plugin("test").thing("sleep", { version: 1, ticks: {}, input: obj({}) });
			const sleep = defineTool({
				name: "sleep_call",
				description: "Sleeps until the test releases it.",
				direct: true,
				replay: "safe",
				parameters: obj({}),
				execute: async () => {
					slept.entered.resolve();
					await slept.release.promise;
					return { output: [{ type: "text", text: "slept" }] };
				},
			});
			const reporter = defineFacet((host) => {
				serveReporter(host);
			});
			currentWorld = await harnessWorld(context, {
				session,
				server: s.n.host,
				settings: SETTINGS,
				holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Sleep.name]: [] }),
				facets: [{ name: SESSIONS, facet: reporter }, partFacet("test.sleep", Sleep, () => ({ tools: [sleep] }))],
			});
			s.current.set(session, currentWorld.host.incarnation);
			const harness = await currentWorld.harness(context);
			const things = await s.n.host.get(Things, {}, context);
			const facts = async () => {
				const row = defined((await things.factsOf({ rows: [session] }, context)).at(0), "session facts");
				return {
					...row,
					summary: summaryRecord(row.summary),
					answeredAt: summaryNumber(row.summary, "answeredAt"),
				};
			};
			FAUX.setResponses([fauxAssistantMessage("Hello.")]);
			await askAndWait(harness, "hi");
			const first = await eventually(facts, (row) => row.attention === "none" && row.answeredAt > 0);
			const read = first.answeredAt;
			const stepAt = Date.now() + 3_600_000;
			FAUX.setResponses([
				fauxAssistantMessage([fauxText("Sleeping for 60 seconds."), fauxToolCall("sleep_call", {})], {
					stopReason: "toolUse",
					timestamp: stepAt,
				}),
				fauxAssistantMessage("Slept 60 seconds."),
			]);
			const asked = askAndWait(harness, "sleep for 60 seconds");
			await slept.entered.promise;
			const agent = await s.agentOf(session);
			await eventually(
				async () =>
					(await s.store.conversations.ofAgentThing.page({ agentThing: agent }, 2, context)).items.at(0)?.run,
				(run) => run?.kind === "busy" && run.work?.step.kind === "tools",
			);
			const during = await eventually(
				facts,
				(row) => row.attention === "working" && row.touchedAt > first.touchedAt,
			);
			assert.ok(during.touchedAt < stepAt);
			assert.equal(during.answeredAt, read);
			for (const mark of [read, read - 1]) {
				assert.equal(markOf({ ...during, marks: { [ReadAt.name]: mark } }), "working", `read at ${mark - read}`);
			}
			slept.release.resolve();
			await asked;
			const settled = await eventually(facts, (row) => row.attention === "none" && row.answeredAt > read);
			assert.ok(settled.touchedAt < stepAt);
			assert.equal(markOf({ ...settled, marks: { [ReadAt.name]: read } }), "unread");
			assert.equal(markOf({ ...settled, marks: { [ReadAt.name]: settled.answeredAt } }), "idle");

			FAUX.setResponses([
				fauxAssistantMessage([{ type: "thinking", thinking: "Nothing to report." }], { timestamp: stepAt }),
			]);
			await askAndWait(harness, "check again");
			const quiet = await eventually(facts, (row) => row.attention === "none" && row.touchedAt > settled.touchedAt);
			assert.equal(quiet.answeredAt, settled.answeredAt);
			assert.ok(quiet.touchedAt < stepAt, "thinking does not become the newest message");
		});

		await it("reports a visible length-limited answer while keeping length-limited thinking private", async () => {
			const s = server();
			const session = await s.session("Robot");
			const facet = defineFacet((host) => {
				serveReporter(host);
				serveSessionControl(host);
			});
			const world = await harnessWorld(context, {
				session,
				server: s.n.host,
				settings: SETTINGS,
				holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
				facets: [{ name: SESSIONS, facet }],
			});
			currentWorld = world;
			s.current.set(session, world.host.incarnation);
			const harness = await world.harness(context);
			const things = await s.n.host.get(Things, {}, context);
			const facts = async () => defined((await things.factsOf({ rows: [session] }, context)).at(0), "session facts");
			const answer = () =>
				world.host.root(async (ctx) => (await ctx.get(SessionControl, { session })).answer({}, ctx), context, {
					principal: { kind: "server" },
				});
			const at = Date.now();
			const text = "The checks that ran passed.";
			FAUX.setResponses([fauxAssistantMessage(text, { stopReason: "length", timestamp: at })]);
			assert.equal((await askAndWait(harness, "Check the build")).status, "done");
			assert.deepEqual((await answer()).answers, [{ text, at, author: SENDER }]);
			await eventually(facts, (row) => row.attention === "none" && summaryNumber(row.summary, "answeredAt") === at);

			const ready = gate();
			const privateAt = at + 3_600_000;
			FAUX.setResponses([
				async () => {
					await ready.promise;
					return fauxAssistantMessage([{ type: "thinking", thinking: "No finished answer." }], {
						stopReason: "length",
						timestamp: privateAt,
					});
				},
			]);
			const thinking = askAndWait(harness, "Check it again");
			try {
				await eventually(facts, (row) => row.attention === "working");
			} finally {
				ready.resolve();
			}
			assert.equal((await thinking).status, "done");
			const quiet = await eventually(facts, (row) => row.attention === "none");
			assert.equal(summaryNumber(quiet.summary, "answeredAt"), at);
			assert.ok(quiet.touchedAt < privateAt);
			assert.deepEqual((await answer()).answers, []);
		});

		await it("reports a silent reply only after its entire tool batch succeeds", async () => {
			const s = server();
			const session = await s.session("Quiet worker");
			const tail = { entered: gate(), release: gate() };
			const workGate = { entered: gate(), release: gate() };
			let steerIntoWork = false;
			const start = defineTool({
				name: "start_work",
				description: "Start background work.",
				direct: true,
				parameters: obj({}),
				execute: async (_args, api, ctx) => {
					await api.createTask(Sleeper, null, { ownership: { kind: "conversation" }, background: true }, ctx);
					if (steerIntoWork) {
						workGate.entered.resolve();
						await workGate.release.promise;
					}
					return { output: [{ type: "text", text: "Started." }] };
				},
			});
			const late = defineTool({
				name: "last_receipt",
				description: "Finish after the silence receipt.",
				direct: true,
				parameters: obj({}),
				executionMode: "after-batch",
				execute: async () => {
					tail.entered.resolve();
					await tail.release.promise;
					return { output: [{ type: "text", text: "Ready." }] };
				},
			});
			const fail = defineTool({
				name: "fail_work",
				description: "Return a tool error.",
				direct: true,
				parameters: obj({}),
				execute: async () => ({ isError: true, output: [{ type: "text", text: "Failed." }] }),
			});
			const facet = defineFacet((host, self) => {
				serveReporter(host);
				serveSessionControl(host);
				self.contribute(HarnessPlugins, [
					defineExtension({ name: "test.silence", tools: [start, late, fail], tasks: [Sleeper] }),
				]);
			});
			const world = await harnessWorld(context, {
				session,
				server: s.n.host,
				settings: SETTINGS,
				holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
				facets: [{ name: SESSIONS, facet }],
			});
			currentWorld = world;
			s.current.set(session, world.host.incarnation);
			const harness = await world.harness(context);
			const things = await s.n.host.get(Things, {}, context);
			const facts = async () => {
				const row = defined((await things.factsOf({ rows: [session] }, context)).at(0), "session facts");
				return {
					...row,
					summary: summaryRecord(row.summary),
					answeredAt: summaryNumber(row.summary, "answeredAt"),
				};
			};
			const answer = (entries?: number) =>
				world.host.root(
					async (ctx) =>
						(await ctx.get(SessionControl, { session })).answer(entries === undefined ? {} : { entries }, ctx),
					context,
					{ principal: { kind: "server" } },
				);
			const silent = () => fauxToolCall(STAY_SILENT_TOOL_NAME, {});
			const replied = "I started the job.";
			const stamp = Date.now() + 60_000;
			FAUX.setResponses([
				fauxAssistantMessage(
					[fauxText(replied), fauxToolCall(start.name, {}), silent(), fauxToolCall(late.name, {})],
					{ stopReason: "toolUse", timestamp: stamp },
				),
				fauxAssistantMessage("Unexpected follow-up."),
			]);
			const asked = askAndWait(harness, "Start a job");
			try {
				await tail.entered.promise;
				const working = await eventually(facts, (row) => row.attention === "working");
				assert.equal(working.answeredAt, 0, "stay_silent's receipt cannot finalize an unfinished batch");
				assert.ok(working.touchedAt < stamp);
				assert.deepEqual((await answer(20)).answers, []);
			} finally {
				tail.release.resolve();
				await asked;
			}
			const complete = await eventually(facts, (row) => row.answeredAt === stamp);
			assert.equal(complete.touchedAt, stamp);
			assert.deepEqual((await answer()).answers, [{ text: replied, at: complete.answeredAt, author: SENDER }]);

			const earlierReply = "I started the next job.";
			const earlierStamp = stamp + 1;
			const bot: InputAuthor = {
				kind: "subagent",
				conversation: ROOT_CONVERSATION,
				name: "Worker",
				outcome: "answered",
			};
			FAUX.setResponses([
				fauxAssistantMessage([fauxText(earlierReply), fauxToolCall(start.name, {})], {
					stopReason: "toolUse",
					timestamp: earlierStamp,
				}),
				fauxAssistantMessage([silent()], { stopReason: "toolUse" }),
				fauxAssistantMessage("Unexpected follow-up after the earlier reply."),
			]);
			steerIntoWork = true;
			const multiRound = askAndWait(harness, "Start another job");
			try {
				await workGate.entered.promise;
				await harness.submit(
					undefined,
					{
						text: "The first job finished",
						requestId: "completion-steer",
						author: bot,
						whenBusy: "steer",
					},
					context,
				);
			} finally {
				steerIntoWork = false;
				workGate.release.resolve();
				await multiRound;
			}
			const multi = await eventually(facts, (row) => row.answeredAt === earlierStamp);
			assert.equal(multi.touchedAt, earlierStamp);
			const expected = [
				{ text: replied, at: complete.answeredAt, author: SENDER },
				{ text: earlierReply, at: earlierStamp, author: SENDER },
			];
			assert.deepEqual((await answer()).answers, expected.slice(-1));
			assert.deepEqual((await answer(20)).answers, expected);

			FAUX.setResponses([
				fauxAssistantMessage([fauxText("I can try."), fauxToolCall(fail.name, {}), silent()], {
					stopReason: "toolUse",
					timestamp: stamp + 2,
				}),
				fauxAssistantMessage([{ type: "thinking", thinking: "No visible reply." }], { timestamp: stamp + 3 }),
			]);
			await askAndWait(harness, "Try a failing job");
			assert.deepEqual((await answer()).answers, []);
			assert.deepEqual((await answer(20)).answers, expected);

			FAUX.setResponses([
				fauxAssistantMessage([fauxToolCall(start.name, {}), silent()], {
					stopReason: "toolUse",
					timestamp: stamp + 4,
				}),
				fauxAssistantMessage("Unexpected follow-up after an automated wake."),
			]);
			await askAndWait(harness, "A job finished", bot);
			assert.deepEqual((await answer()).answers, []);
			assert.deepEqual((await answer(20)).answers, expected);
			const quiet = await eventually(facts, (row) => row.attention === "none");
			assert.equal(quiet.answeredAt, earlierStamp);
			assert.equal(quiet.touchedAt, earlierStamp);
			const { tasks } = await harness.durable.inspect(context);
			for (const { record } of tasks) {
				if (record.kind === Sleeper.definition.name) {
					await harness.durable.abortTask(record.id, context);
				}
			}
		});
	});

	await describe("the reporter's locations", async () => {
		await it("reports a move of an idle conversation, with nothing else happening", async () => {
			const s = server();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			const worker = await workerOf(session);
			const harness = await worker.harness(context);
			const reported = async () =>
				(await s.store.conversations.ofAgentThing.page({ agentThing: agent }, 2, context)).items.at(0);
			await eventually(reported, (row) => row?.conversation === ROOT_CONVERSATION);
			const agentRow = defined(
				(await s.store.agents.one.page({ agentThing: agent }, 1, context)).items.at(0),
				"agent row",
			);
			const machine = defined(agentRow.location, "agent location").machine;
			const to = { machine, folder: await s.folder("/work") };
			const ann = await s.n.person("Ann");
			await s.n.holding(ann, session, agent, (ref, ctx) =>
				defined(ref.moveLocation, "moveLocation")({ conversation: ROOT_CONVERSATION, location: to }, ctx),
			);
			await eventually(
				() => harness.location(ROOT_CONVERSATION, context),
				(at) => at?.folder === to.folder,
			);
			await eventually(reported, (row) => row?.location?.folder === to.folder);
		});
	});

	await describe("the reporter's conversations", async () => {
		await it("counts a task-owned conversation's spend without registering it as an agent", async () => {
			const s = server();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			const worker = await workerOf(session);
			const harness = await worker.harness(context);
			const spent = await worker.host.registry(Spent, context);
			await until(spent, (value) => value !== null, within("main spend", context));
			const child = await harness.durable.commit(async (tx) => {
				const taskId = await tx.createTask(Sleeper, null, {
					ownership: { kind: "conversation" },
					conversationId: ROOT_CONVERSATION_ID,
				});
				return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
			}, context);
			const key = conversationKey(child);
			await harness.durable.commit(async (tx) => {
				await recordUsage(tx, child, "models", "test/model", {
					input: 10,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 10,
					cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
				});
			}, context);
			await until(
				spent,
				(value) =>
					value?.conversations.some((row) => row.conversation === key && row.costs.total === 0.25) === true,
				within("child spend", context),
			);
			const rows = await s.store.conversations.ofAgentThing.page({ agentThing: agent }, 10, context);
			assert.deepEqual(
				rows.items.map((row) => row.conversation),
				[ROOT_CONVERSATION],
			);
			await s.store.addAgent({ agentThing: agent, agent: { conversation: key, name: "helper" } }, context);
			await until(
				spent,
				(value) => value?.conversations.some((row) => row.name === "helper") === true,
				within("named spend", context),
			);
			assert.deepEqual(
				spent.value?.conversations.map((row) => row.costs.total),
				[0, 0.25],
			);
		});

		await it("reports a subagent A registers (its name on A's row), from the settings the worker follows", async () => {
			const s = server();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			const worker = await workerOf(session);
			const harness = await worker.harness(context);
			const child = await harness.durable.commit(async (tx) => {
				const taskId = await tx.createTask(Sleeper, null, {
					ownership: { kind: "conversation" },
					conversationId: ROOT_CONVERSATION_ID,
				});
				return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
			}, context);
			const key = conversationKey(child);
			const keys = async (): Promise<readonly string[]> =>
				(await s.store.conversations.ofAgentThing.page({ agentThing: agent }, 10, context)).items.map(
					({ conversation }) => conversation,
				);
			await s.store.addAgent({ agentThing: agent, agent: { conversation: key, name: "helper" } }, context);
			await eventually(keys, (found) => found.includes(key) && found.includes(ROOT_CONVERSATION));
		});
	});

	await describe("the reporter's main conversation", async () => {
		await it("reports the main conversation A names, follows a moved one and no longer the root", async () => {
			const s = server();
			const session = await s.session("Robot");
			const agent = await s.agentOf(session);
			const worker = await workerOf(session);
			const harness = await worker.harness(context);
			const row = async () => (await s.store.agents.one.page({ agentThing: agent }, 1, context)).items.at(0);
			const keys = async (): Promise<readonly string[]> =>
				(await s.store.conversations.ofAgentThing.page({ agentThing: agent }, 10, context)).items.map(
					({ conversation, name }) => `${conversation} ${name}`,
				);
			await eventually(keys, (found) => found.join() === `${ROOT_CONVERSATION} main`);
			const branch = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
			const moved = conversationKey(branch.id);
			await s.store.setMain({ agentThing: agent, conversation: moved }, context);
			assert.equal((await row())?.main, moved);
			await eventually(keys, (found) => found.join() === `${moved} main`);
		});
	});
});
