// Worker end, restart, parked work, and the runner’s idle stop, over real Durable storage.

import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	isChordError,
	obj,
	until,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import { builtInPlugin, pluginFacet, within } from "@earendil-works/pi-roam/v1/testing";
import {
	defineExtension,
	defineTask,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	ROOT_CONVERSATION_ID,
	WorkerBusy,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { caseFolder } from "../../../test/case-end.ts";
import { defined } from "../../../test/defined.ts";
import { eventually } from "../../../test/until.ts";
import { HarnessPlugins, SessionSettings } from "../contract.worker.ts";
import { defineTool } from "../harness-part.ts";
import { runtimeTools } from "./runtime-tools.ts";
import {
	Napper,
	runtimeWorlds,
	Sleeper,
	scheduling,
	settled,
	sleeping,
	testNames,
	transcript,
	turn,
} from "./runtime-world.ts";
import {
	CHOICE,
	gate as completion,
	FAUX,
	type HarnessWorld,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	partFacet,
	SENDER,
	SETTINGS,
} from "./world.ts";

const openWorlds = runtimeWorlds();

const Dozer = sleeping("test.dozer", 1_800_000);

/** The runner plugin on the worker: it stops the worker once idle for its idle time. */
const RUNNER = await pluginFacet(builtInPlugin("runner"), "worker", context);

const suites: Promise<void>[] = [];
suites.push(
	describe("busy", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("counts busy while a sleep is armed, idle once none is", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const plugin = defineFacet((_host, self) =>
					self.contribute(HarnessPlugins, [defineExtension({ name: "test.sleeps", tasks: [Sleeper, Dozer] })]),
				);
				const world = await harnessWorld(context, {
					standIn: false,
					facets: [{ name: "test.plugin", facet: plugin }],
				});
				const harness = await world.harness(context);
				const busy = await world.host.registry(WorkerBusy, context);
				const late = await harness.durable.commit(
					(tx) =>
						tx.createTask(Sleeper, null, {
							ownership: { kind: "conversation" },
							conversationId: ROOT_CONVERSATION_ID,
						}),
					context,
				);
				const first = await until(harness.deadline, ({ wakeAt }) => wakeAt !== undefined, context);
				await eventually(
					() => busy.value,
					(value) => value === 1,
				);
				// An earlier sleep is a new deadline, still busy.
				const early = await harness.durable.commit(
					(tx) =>
						tx.createTask(Dozer, null, {
							ownership: { kind: "conversation" },
							conversationId: ROOT_CONVERSATION_ID,
						}),
					context,
				);
				await until(harness.deadline, (value) => value !== first && value.wakeAt !== undefined, context);
				assert.equal(busy.value, 1);
				await harness.durable.abortTask(early, context);
				await harness.durable.abortTask(late, context);
				await until(harness.deadline, ({ wakeAt }) => wakeAt === undefined, context);
				await eventually(
					() => busy.value,
					(value) => value === 0,
				);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("the session's work ended", async () => {
		const cases: Promise<void>[] = [];
		// Restored, a new worker resumes the run mid-tool and the queued input.
		cases.push(
			it("freezes the work: Durable closed, the worker stopped, sends refused; a new worker resumes", async (t) => {
				const { harnessWorld, closeWorld } = openWorlds(t);
				const work = runtimeTools(harnessWorld);
				const first = await work.open();
				const harness = await first.harness(context);
				const id = await work.submit(harness, "r-frozen");
				await work.entered();
				// Queued behind the run (a follow-up): kept across the archive.
				const queued = await harness.submit(
					undefined,
					{ text: "and then", requestId: "r-queued", author: SENDER },
					context,
				);
				first.settle({ ...SETTINGS, ended: true });
				await eventually(
					() => first.closes(),
					(count) => count === 1,
				);
				await assert.rejects(
					harness.submit(undefined, { text: "again", requestId: "r-again", author: SENDER }, context),
					(error) => isChordError(error, "forbidden") && /work ended/.test(error.message),
				);
				// Closed: Durable takes no further work.
				await assert.rejects(harness.durable.inspect(context));
				await first.stop(context);
				// Restored: the next worker opens the store and resumes where the work was (the interrupted call answered as
				// interrupted, the run to its answer, then the queued input).
				FAUX.setResponses([fauxAssistantMessage([fauxText("done")]), fauxAssistantMessage([fauxText("then")])]);
				const world = await work.open({ at: first.path });
				try {
					const resumed = await world.harness(context);
					assert.equal(await settled(resumed, id), "done");
					assert.equal(await settled(resumed, queued), "done");
					assert.deepEqual((await transcript(resumed)).answers.slice(-2), ["done", "then"]);
				} finally {
					await world.stop(context);
					await closeWorld(first);
				}
			}),
		);

		cases.push(
			it("runs nothing after the end on a harness not resumed yet: a background task waits for the restore", async (t) => {
				const { harnessWorld, closeWorld } = openWorlds(t);
				const plugin = {
					name: "test.napping",
					facet: defineFacet((_host, self) =>
						self.contribute(HarnessPlugins, [defineExtension({ name: "test.napping", tasks: [Napper] })]),
					),
				};
				// No holding yet: the harness waits for it, so nothing resumed.
				const first = await harnessWorld(context, { settings: SETTINGS, facets: [plugin] });
				const harness = await first.harness(context);
				const task = await harness.durable.commit(
					(tx) =>
						tx.createTask(Napper, null, {
							ownership: { kind: "conversation" },
							conversationId: ROOT_CONVERSATION_ID,
							background: true,
						}),
					context,
				);
				assert.equal((await harness.durable.inspect(context)).scheduling, "paused");
				first.settle({ ...SETTINGS, ended: true });
				await eventually(
					() => first.closes(),
					(count) => count === 1,
				);
				await first.stop(context);
				// The next worker, before it resumes: the task never ran (it would be asleep or done).
				const world = await harnessWorld(context, { settings: SETTINGS, facets: [plugin], at: first.path });
				try {
					const next = await world.harness(context);
					const inspected = await next.durable.inspect(context);
					assert.deepEqual(
						[inspected.scheduling, inspected.tasks.find(({ record }) => record.id === task)?.state.kind],
						["paused", "pending"],
					);
					world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
					await eventually(
						() => next.durable.getTask(task, context),
						(record) => record?.state.status === "terminal",
					);
				} finally {
					await world.stop(context);
					await closeWorld(first);
				}
			}),
		);

		cases.push(
			it("resumes nothing when the work ended while the harness waited for readiness", async (t) => {
				const { harnessWorld } = openWorlds(t);
				// No holding: the harness and a send wait for it.
				const world = await harnessWorld(context, { settings: SETTINGS });
				const harness = await world.harness(context);
				const resume = t.mock.method(harness.durable, "resume");
				// The end's close held, so a resume made at readiness's end would still reach an open Durable.
				const closing = completion();
				const release = completion();
				const close = harness.durable.close.bind(harness.durable);
				t.mock.method(harness.durable, "close", async (...args: Parameters<typeof close>) => {
					closing.resolve();
					await release.promise;
					return close(...args);
				});
				try {
					const pending = harness.submit(
						undefined,
						{ text: "while waiting", requestId: "r-waiting", author: SENDER },
						context,
					);
					world.settle({ ...SETTINGS, ended: true });
					await closing.promise;
					// The send's wait ended with the harness's own (both end at the end): the harness's went on before it.
					await assert.rejects(
						pending,
						(error) => isChordError(error, "forbidden") && /work ended/.test(error.message),
					);
					assert.equal(resume.mock.callCount(), 0);
				} finally {
					release.resolve();
				}
			}),
		);

		cases.push(
			it("ends a send's wait for readiness at the end: refused at once, not after the ready bound", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, { settings: SETTINGS });
				const harness = await world.harness(context);
				// Freeze only the send's wait for the missing holding. It must end without the ready timer firing.
				t.mock.timers.enable({ apis: ["setTimeout"] });
				const pending = harness.submit(
					undefined,
					{ text: "while waiting", requestId: "r-waiting", author: SENDER },
					context,
				);
				world.settle({ ...SETTINGS, ended: true });
				await assert.rejects(
					pending,
					(error) => isChordError(error, "forbidden") && /work ended/.test(error.message),
				);
				t.mock.timers.reset();
			}),
		);

		// Astra, ERNDL-1250 close delta: a restore while the close waited for a tool's cleanup made the settings follower
		// commit to the closed Durable.
		for (const replay of ["safe", "unsafe"] as const) {
			cases.push(
				it(`stays ended for this Durable's life: a restore during the close writes nothing (${replay} tool)`, async (t) => {
					const { harnessWorld, closeWorld } = openWorlds(t);
					let world: HarnessWorld;
					let calls = 0;
					const entered = completion();
					const cancelled = completion();
					const cleanup = completion();
					const Echo = testNames.thing("echo", { version: 1, ticks: {}, input: obj({}) });
					const echo = defineTool({
						name: "echo_call",
						description: "Records a call.",
						direct: true,
						replay,
						parameters: obj({}),
						execute: async (_args, _api, ctx) => {
							const call = ++calls;
							if (call === 1) {
								entered.resolve();
								await untilAborted(ctx);
								cancelled.resolve();
								await cleanup.promise;
							}
							return { output: [{ type: "text", text: `call ${call}` }] };
						},
					});
					const worldAt = (at?: string) =>
						harnessWorld(context, {
							settings: SETTINGS,
							holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Echo.name]: [] }),
							facets: [partFacet("test.echo", Echo, () => ({ tools: [echo] }))],
							...(at === undefined ? {} : { at }),
						});
					const first = await worldAt();
					world = first;
					try {
						const harness = await first.harness(context);
						FAUX.setResponses([fauxAssistantMessage([fauxToolCall("echo_call", {})], { stopReason: "toolUse" })]);
						const running = await harness.submit(
							undefined,
							{ text: "call", requestId: "r-call", author: SENDER },
							context,
						);
						await entered.promise;
						const queued = await harness.submit(
							undefined,
							{ text: "after it", requestId: "r-after", author: SENDER },
							context,
						);
						first.settle({ ...SETTINGS, ended: true });
						await cancelled.promise;
						// Restored while the close waits for the tool: new settings, which this harness must not write.
						first.settle({ ...SETTINGS, model: { ...CHOICE, thinking: "high" } });
						await assert.rejects(
							harness.submit(undefined, { text: "late", requestId: "r-late", author: SENDER }, context),
							(error) => isChordError(error, "forbidden") && /work ended/.test(error.message),
						);
						cleanup.resolve();
						await eventually(
							() => first.closes(),
							(count) => count === 1,
						);
						assert.deepEqual(
							first.errors.filter((error) => error.kind === "routine_failed"),
							[],
						);
						await first.stop(context);
						FAUX.setResponses([fauxAssistantMessage("resumed"), fauxAssistantMessage("after")]);
						world = await worldAt(first.path);
						const resumed = await world.harness(context);
						assert.equal(await settled(resumed, running), "done");
						assert.equal(await settled(resumed, queued), "done");
						assert.equal(calls, replay === "safe" ? 2 : 1);
					} finally {
						cleanup.resolve();
						await world.stop(context);
						if (world !== first) {
							await closeWorld(first);
						}
					}
				}),
			);
		}

		// Astra, ERNDL-1250 worker-end recheck: the end step and the harness's own close each stopped a part's `again`.
		cases.push(
			it("ends a running part effect at the end and stops each part's again subscription once", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Effects = testNames.thing("effects", { version: 1, ticks: {}, input: obj({}) });
				const started = completion();
				const cancelled = completion();
				const finish = completion();
				let runs = 0;
				let stops = 0;
				const world = await harnessWorld(context, {
					settings: SETTINGS,
					holding: holdingOf({ [Effects.name]: [] }),
					facets: [
						partFacet("test.effects", Effects, () => ({
							again: () => () => {
								stops++;
							},
							effect: async (_effects, ctx) => {
								runs++;
								started.resolve();
								await untilAborted(ctx);
								cancelled.resolve();
								await finish.promise;
							},
						})),
					],
				});
				try {
					await world.harness(context);
					await started.promise;
					world.settle({ ...SETTINGS, ended: true });
					await cancelled.promise;
					// Restored and given again while it ends: nothing starts.
					world.settle(SETTINGS);
					world.hold(holdingOf({ [Effects.name]: [] }));
					finish.resolve();
					await eventually(
						() => defined(world).closes(),
						(count) => count === 1,
					);
					await world.stop(context);
					assert.deepEqual([runs, stops], [1, 1]);
				} finally {
					finish.resolve();
				}
			}),
		);

		// Astra, ERNDL-1250 worker-end recheck: a worker whose session had ended before it started still started a part's
		// effect (a part's migration) on that harness.
		cases.push(
			it("starts no part effect when the work has ended before the harness opened", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Effects = testNames.thing("effects", { version: 1, ticks: {}, input: obj({}) });
				let calls = 0;
				const world = await harnessWorld(context, {
					settings: { ...SETTINGS, ended: true },
					holding: holdingOf({ [Effects.name]: [] }),
					facets: [
						partFacet("test.effects", Effects, () => ({
							effect: async () => {
								calls++;
							},
						})),
					],
				});
				const opened = await world.harness(context);
				await eventually(
					() => defined(world).closes(),
					(count) => count === 1,
				);
				assert.equal(calls, 0);
				await assert.rejects(opened.durable.inspect(context));
			}),
		);

		// Astra, ERNDL-1250 close delta: a send whose lookup returned after the end and a restore fell through to Durable's
		// plain "Session is closed".
		cases.push(
			it("refuses, typed, a send whose conversation lookup returns after the end and a restore", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, { settings: SETTINGS, holding: holdingOf({}) });
				const harness = await world.harness(context);
				const looked = completion();
				const unblock = completion();
				const lookup = harness.durable.conversation.bind(harness.durable);
				t.mock.method(harness.durable, "conversation", async (...args: Parameters<typeof lookup>) => {
					const target = await lookup(...args);
					looked.resolve();
					await unblock.promise;
					return target;
				});
				try {
					const pending = harness.submit(
						undefined,
						{ text: "across the end", requestId: "r-across", author: SENDER },
						context,
					);
					await looked.promise;
					world.settle({ ...SETTINGS, ended: true });
					await eventually(
						() => defined(world).closes(),
						(count) => count === 1,
					);
					world.settle(SETTINGS);
					unblock.resolve();
					await assert.rejects(
						pending,
						(error) => isChordError(error, "forbidden") && /work ended/.test(error.message),
					);
				} finally {
					unblock.resolve();
				}
			}),
		);

		// Astra, ERNDL-1250 non-core round: a send whose conversation lookup returned after the end was submitted and ran.
		cases.push(
			it("refuses a send whose conversation lookup returns after the work ended", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, { holding: holdingOf({}), settings: SETTINGS });
				const harness = await world.harness(context);
				const looked = completion();
				const unblock = completion();
				const lookup = harness.durable.conversation.bind(harness.durable);
				t.mock.method(harness.durable, "conversation", async (...args: Parameters<typeof lookup>) => {
					const target = await lookup(...args);
					looked.resolve();
					await unblock.promise;
					return target;
				});
				const pending = harness.submit(
					undefined,
					{ text: "across the end", requestId: "r-across", author: SENDER },
					context,
				);
				await looked.promise;
				world.settle({ ...SETTINGS, ended: true });
				await until(
					await world.host.registry(SessionSettings, context),
					(value) => value?.ended === true,
					within("the end", context),
				);
				unblock.resolve();
				await assert.rejects(
					pending,
					(error) => isChordError(error, "forbidden") && /work ended/.test(error.message),
				);
			}),
		);
		await Promise.all(cases);
	}),
);

/** A `HarnessPlugins` extension with the napper's task. */
const napping = {
	name: "test.napping",
	facet: defineFacet((_host, self) =>
		self.contribute(HarnessPlugins, [defineExtension({ name: "test.napping", tasks: [Napper] })]),
	),
};

suites.push(
	describe("a worker restart", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("resumes the stored run to its answer, and a subagent's stored task of an always-installed extension", async (t) => {
				const { harnessWorld, closeWorld } = openWorlds(t);
				const work = runtimeTools(harnessWorld);
				const first = await work.open({ facets: [napping] });
				const harness = await first.harness(context);
				// A subagent's conversation, owned by a task of the root; the napper runs in it.
				const { child, napper } = await harness.durable.commit(async (tx) => {
					const owner = await tx.createTask(Sleeper, null, {
						ownership: { kind: "conversation" },
						conversationId: ROOT_CONVERSATION_ID,
					});
					const childId = (await tx.createConversation({ ownership: { kind: "task", taskId: owner } })).id;
					const taskId = await tx.createTask(Napper, null, {
						ownership: { kind: "conversation" },
						conversationId: childId,
					});
					return { child: childId, napper: taskId };
				}, context);
				const names = (
					await defined(await harness.durable.conversation(child, context)).agent(context)
				).extensions.map(({ name }) => name);
				assert.ok(names.includes("test.napping") && names.includes("fit-images"), names.join());
				const id = await work.submit(harness, "r-restart");
				await work.entered();
				await first.stop(context);
				const world = await work.open({ facets: [napping], at: first.path });
				try {
					const resumed = await world.harness(context);
					assert.equal(await settled(resumed, id), "done");
					assert.equal((await transcript(resumed)).answers.at(-1), "done");
					await eventually(
						() => resumed.durable.commit((tx) => tx.task(napper), context),
						(task) => task?.state.status === "terminal",
					);
				} finally {
					await world.stop(context);
					await closeWorld(first);
				}
			}),
		);

		cases.push(
			it("after a crash mid-run, Durable's open reads the harness's settings without a report", async (t) => {
				const { harnessWorld, closeWorld } = openWorlds(t);
				const work = runtimeTools(harnessWorld);
				// Durable's open publishes the commit that puts the cut-off run back to pending, and reads the harness's settings
				// for it: their selection names code mode, which must exist by then (else a reported TypeError).
				const first = await work.open();
				const id = await work.submit(await first.harness(context), "r-crash");
				await work.entered();
				// What a crash now leaves on disk: the store as it is, the run's tasks running.
				const crashed = join(await caseFolder(t, "pi-roam-crash-"), "store.sqlite");
				{
					using db = new DatabaseSync(first.path, { readOnly: true });
					db.exec(`VACUUM INTO '${crashed.replaceAll("'", "''")}'`);
				}
				await closeWorld(first);
				const reported: string[] = [];
				t.mock.method(console, "error", (...args: unknown[]) => {
					reported.push(args.join(" "));
				});
				try {
					const world = await work.open({ at: crashed });
					assert.equal(await settled(await world.harness(context), id), "done");
					assert.deepEqual(
						reported.filter((line) => line.includes("pi-roam harness")),
						[],
						"no harness report while Durable opens on a crash's store",
					);
				} finally {
					t.mock.restoreAll();
				}
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("deadlines at a restart", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("resume nothing before work resumes: a due sleep waits for the holding", async (t) => {
				const { harnessWorld, closeWorld } = openWorlds(t);
				const first = await harnessWorld(context, { standIn: false, facets: [napping] });
				const harness = await first.harness(context);
				const napper = await harness.durable.commit(
					(tx) =>
						tx.createTask(Napper, null, {
							ownership: { kind: "conversation" },
							conversationId: ROOT_CONVERSATION_ID,
						}),
					context,
				);
				const { wakeAt } = await until(harness.deadline, (deadline) => deadline.wakeAt !== undefined, context);
				await first.stop(context);
				// Durable takes its clock at open. Restart just before the stored deadline, then cross only that
				// deadline: 500 ms is short of the activation and ready bounds, no other task is running.
				t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: defined(wakeAt) - 300 });
				const world = await harnessWorld(context, { facets: [napping], at: first.path });
				try {
					const resumed = await world.harness(context);
					const status = async () =>
						(await resumed.durable.commit((tx) => tx.task(napper), context))?.state.status;
					const busy = await world.host.registry(WorkerBusy, context);
					await until(busy, (value) => value === 1, within("sleep restored", context));
					assert.equal(resumed.deadline.value.wakeAt, wakeAt);
					// Past the nap's deadline, with no holding yet: the sleep stays.
					t.mock.timers.tick(500);
					assert.equal(await scheduling(world), "paused");
					assert.equal(await status(), "sleeping");
					world.hold(holdingOf({}));
					world.settle(SETTINGS);
					await until(busy, (value) => value === 0, within("sleep finished", context));
					assert.equal(await status(), "terminal");
				} finally {
					// Durable captured Date.now at open. Stop it before resetting the clock it uses.
					await world.stop(context);
					t.mock.timers.reset();
					await closeWorld(first);
				}
			}),
		);
		await Promise.all(cases);
	}),
);

/** A task that sleeps until its input (an epoch time), then ends. */
const SleepUntil = defineTask<number, { phase: "sleep" } | { phase: "end" }, null>({
	name: "test.sleep-until",
	version: 1,
	initial: () => ({ phase: "sleep" }),
	phases: {
		sleep: (task, runtime, ctx) => runtime.sleepUntil(task.input, { phase: "end" }, ctx),
		end: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

suites.push(
	describe("the runner's idle stop", async () => {
		const cases: Promise<void>[] = [];
		// Astra, ERNDL-1250 worker-end recheck: the idle stop's timer, armed before the worker started ending, fired and
		// stopped it while its end still owed a step; an idle worker that isn't ending still stops.
		cases.push(
			it("never stops an ending worker, a timer armed before the end included; an idle one stops", async (t) => {
				const { harnessWorld, closeWorld } = openWorlds(t);
				// The runner arms at startup. Move its clock only after startup, with no pending holds or calls.
				const idleMs = 100;
				t.mock.timers.enable({ apis: ["setTimeout"] });
				const world = await harnessWorld(context, { standIn: false, idleMs, facets: [RUNNER] });
				await world.harness(context);
				const runtime = (await world.host.registry(WorkerRuntime, context)).value;
				// Idle from the start (nothing held or busy): let the idle check arm its timer before the end.
				await turn();
				const step = completion();
				runtime.atEnd(() => step.promise);
				runtime.end();
				try {
					t.mock.timers.tick(idleMs * 5);
					assert.equal(world.closes(), 0, "the idle stop stood down: the end owes its step");
				} finally {
					t.mock.timers.reset();
					step.resolve();
				}
				await eventually(
					() => defined(world).closes(),
					(count) => count === 1,
				);
				// The control: an idle worker that isn't ending stops after its idle time.
				await closeWorld(world);
				const idle = await harnessWorld(context, { standIn: false, idleMs, facets: [RUNNER] });
				await idle.harness(context);
				await eventually(
					() => idle.closes(),
					(count) => count === 1,
				);
			}),
		);

		cases.push(
			it("waits while a sleep is armed, and stops the worker once none is", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const plugin = defineFacet((_host, self) =>
					self.contribute(HarnessPlugins, [defineExtension({ name: "test.sleeps", tasks: [Sleeper] })]),
				);
				const idleMs = 100;
				// Capture the runner's first timer too. The worker's only deadline at the tick is an hour away.
				t.mock.timers.enable({ apis: ["setTimeout"] });
				const world = await harnessWorld(context, {
					standIn: false,
					idleMs,
					facets: [{ name: "test.plugin", facet: plugin }, RUNNER],
				});
				const harness = await world.harness(context);
				const sleeper = await harness.durable.commit(
					(tx) =>
						tx.createTask(Sleeper, null, {
							ownership: { kind: "conversation" },
							conversationId: ROOT_CONVERSATION_ID,
						}),
					context,
				);
				await until(harness.deadline, ({ wakeAt }) => wakeAt !== undefined, context);
				// Several idle times pass with every task parked: the armed sleep keeps the worker.
				await turn();
				t.mock.timers.tick(idleMs * 5);
				assert.equal(world.closes(), 0);
				t.mock.timers.reset();
				await harness.durable.abortTask(sleeper, context);
				await eventually(
					() => defined(world).closes(),
					(count) => count === 1,
				);
			}),
		);

		cases.push(
			it("stops a worker once its last sleep ran", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const plugin = defineFacet((_host, self) =>
					self.contribute(HarnessPlugins, [defineExtension({ name: "test.sleeps", tasks: [SleepUntil] })]),
				);
				const world = await harnessWorld(context, {
					standIn: false,
					idleMs: 50,
					facets: [{ name: "test.plugin", facet: plugin }, RUNNER],
				});
				const harness = await world.harness(context);
				await harness.durable.commit(
					(tx) =>
						tx.createTask(SleepUntil, Date.now() + 100, {
							ownership: { kind: "conversation" },
							conversationId: ROOT_CONVERSATION_ID,
						}),
					context,
				);
				await until(harness.deadline, ({ wakeAt }) => wakeAt !== undefined, context);
				const closes = world.closes();
				await eventually(
					() => defined(world).closes(),
					(count) => count > closes,
				);
				assert.equal(harness.deadline.value.wakeAt, undefined);
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
