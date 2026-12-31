// Harness startup and readiness: a worker resumes and handles its first input with the current holding and settings.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Context, BACKGROUND_CONTEXT as context, defineFacet, obj, withCancel } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import {
	fauxAssistantMessage,
	fauxProvider,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
} from "@earendil-works/pi-roam/v1/worker";
import { eventually } from "../../../test/until.ts";
import { HeldThings, SessionSettings } from "../contract.worker.ts";
import { READY_MS } from "../runtime.ts";
import { ConversationSettings } from "../settings.ts";
import { thingHarness } from "../thing-harness.ts";
import { extensions, runtimeWorlds, scheduling, settled, sleeping, testNames, turn } from "./runtime-world.ts";
import {
	CHOICE,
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

/** A model provider the models get later (its thing's id is its provider's name). */
const LATE = ids.thing("late-1", ModelProvider);

describe("opening and resuming", () => {
	it("opens Durable with the root conversation and resumes at once when nothing gives a holding", async (t) => {
		const { harnessWorld } = openWorlds(t);
		const world = await harnessWorld(context, { standIn: false });
		const harness = await world.harness(context);
		assert.ok(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
		await eventually(
			() => scheduling(world!),
			(state) => state === "running",
		);
	});

	for (const holdingFirst of [true, false]) {
		it(`resumes only after the holding and settings apply (${holdingFirst ? "holding" : "settings"} first)`, async (t) => {
			const { harnessWorld } = openWorlds(t);
			const world = await harnessWorld(context);
			await world.harness(context);
			await turn();
			assert.equal(await scheduling(world), "paused");
			if (holdingFirst) world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
			else world.settle(SETTINGS);
			await turn();
			assert.equal(await scheduling(world), "paused");
			if (holdingFirst) world.settle(SETTINGS);
			else world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
			await eventually(
				() => scheduling(world!),
				(state) => state === "running",
			);
		});
	}
});

describe("a worker's first input", () => {
	for (const order of [
		"settings first",
		"holding first",
		"settings a turn later",
		"settings after the submit",
	] as const)
		it(`runs on the session's model whatever order the holding and the settings come in: ${order}`, async (t) => {
			const { harnessWorld } = openWorlds(t);
			// Opus's H and Astra's must 1 (review round 4): the first message ended `unanswered/no_model`.
			const world = await harnessWorld(context);
			const harness = await world.harness(context);
			const held = holdingOf({ [ModelProviderKind.name]: [PROVIDER] });
			FAUX.setResponses([fauxAssistantMessage("hello")]);
			let submitting: Promise<SubmissionId> | undefined;
			if (order === "settings after the submit") {
				world.hold(held);
				submitting = harness.submit(undefined, { text: "hi", requestId: "r-first", author: SENDER }, context);
				await turn();
				world.settle(SETTINGS);
			} else if (order === "settings first") {
				world.settle(SETTINGS);
				world.hold(held);
			} else {
				world.hold(held);
				if (order === "settings a turn later") await turn();
				world.settle(SETTINGS);
			}
			submitting ??= harness.submit(undefined, { text: "hi", requestId: "r-first", author: SENDER }, context);
			assert.equal(await settled(harness, await submitting), "done");
		});

	it("names Pi Roam in its model request's identity, its attribution pi's", async (t) => {
		const { harnessWorld } = openWorlds(t);
		const world = await harnessWorld(context);
		const harness = await world.harness(context);
		const seen: { client: string | undefined; attribution: string | undefined }[] = [];
		FAUX.setResponses([
			(_context, options) => {
				seen.push({ client: options?.identity?.client, attribution: options?.identity?.attribution?.name });
				return fauxAssistantMessage("ok");
			},
		]);
		world.settle(SETTINGS);
		world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
		const id = await harness.submit(undefined, { text: "hi", requestId: "r-identity", author: SENDER }, context);
		assert.equal(await settled(harness, id), "done");
		assert.deepEqual(seen, [{ client: "pi-roam", attribution: "pi" }]);
	});

	it("after a restart, runs on a model changed while the worker was down", async (t) => {
		const { harnessWorld, closeWorld } = openWorlds(t);
		let world: HarnessWorld;
		// Astra's repro (review round 4): the first answer came from the old model.
		const first = await harnessWorld(context, {
			holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
			settings: SETTINGS,
		});
		world = first;
		const root = (await (await first.harness(context)).durable.conversation(ROOT_CONVERSATION_ID, context))!;
		await eventually(
			() => root.agent(context),
			(agent) => agent.model?.modelId === "m1",
		);
		await first.stop(context);
		world = await harnessWorld(context, { at: first.path });
		try {
			const harness = await world.harness(context);
			const seen: string[] = [];
			FAUX.setResponses([
				(_context, _options, _state, model) => {
					seen.push(model.id);
					return fauxAssistantMessage("ok");
				},
			]);
			const submitting = harness.submit(
				undefined,
				{ text: "after", requestId: "r-restart", author: SENDER },
				context,
			);
			world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
			await turn();
			world.settle({
				...SETTINGS,
				conversations: new Map([[ROOT_CONVERSATION, { model: { ...CHOICE, model: ids.model("m2") } }]]),
			});
			assert.equal(await settled(harness, await submitting), "done");
			assert.deepEqual(seen, ["m2"]);
		} finally {
			await world.stop(context);
			await closeWorld(first);
		}
	});

	it("waits for a model provider given while it waited for the settings: its ready, then the settings again", async (t) => {
		const { harnessWorld } = openWorlds(t);
		// Astra's must 1 (review round 5): the give's ready was never asked and the first input ended `no_model`.
		const Late = testNames.thing("late", { version: 1, ticks: {}, input: obj({}) });
		const late = fauxProvider({ provider: LATE, models: [{ id: "m1" }] });
		const given = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		let offered = false;
		let refresh: (() => void) | undefined;
		const askedReady = Promise.withResolvers<void>();
		let readies = 0;
		const world = await harnessWorld(context, {
			holding: holdingOf({}),
			facets: [
				partFacet("test.late", Late, (things) => {
					if (things.length === 0) return {};
					given.resolve();
					return {
						providers: offered ? [late.provider] : [],
						again: (asked) => {
							refresh = asked;
							return () => {};
						},
						ready: () => {
							askedReady.resolve();
							readies++;
							return loaded.promise;
						},
					};
				}),
			],
		});
		try {
			const harness = await world.harness(context);
			// The submit is in the settings wait (nothing gives them yet) when the holding changes.
			const waiting = Promise.withResolvers<void>();
			const applied = ConversationSettings.prototype.applied;
			t.mock.method(ConversationSettings.prototype, "applied", function (this: ConversationSettings, ctx: Context) {
				waiting.resolve();
				return applied.call(this, ctx);
			});
			const submitting = harness.submit(undefined, { text: "first", requestId: "r-given", author: SENDER }, context);
			await waiting.promise;
			t.mock.restoreAll();
			world.hold(holdingOf({ [Late.name]: [PROVIDER] }));
			await given.promise;
			world.settle({ ...SETTINGS, model: { ...CHOICE, provider: LATE } });
			late.setResponses([fauxAssistantMessage("from late")]);
			await askedReady.promise;
			offered = true;
			refresh!();
			loaded.resolve();
			assert.equal(await settled(harness, await submitting), "done");
			// Asked for the give made during the settings wait, and for the one its refresh made.
			assert.equal(readies, 2);
		} finally {
			t.mock.restoreAll();
			loaded.resolve();
		}
	});

	it("waits for a model provider given while it waited for the settings, the settings unchanged: its ready", async (t) => {
		const { harnessWorld } = openWorlds(t);
		// The parts changed during the settings wait, nothing else did: readiness goes round for the parts alone.
		const Late = testNames.thing("late", { version: 1, ticks: {}, input: obj({}) });
		const late = fauxProvider({ provider: LATE, models: [{ id: "m1" }] });
		const given = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		let offered = false;
		let refresh: (() => void) | undefined;
		const askedReady = Promise.withResolvers<void>();
		let readies = 0;
		const world = await harnessWorld(context, {
			holding: holdingOf({}),
			settings: { ...SETTINGS, model: { ...CHOICE, provider: LATE } },
			facets: [
				partFacet("test.late", Late, (things) => {
					if (things.length === 0) return {};
					given.resolve();
					return {
						providers: offered ? [late.provider] : [],
						again: (asked) => {
							refresh = asked;
							return () => {};
						},
						ready: () => {
							askedReady.resolve();
							readies++;
							return loaded.promise;
						},
					};
				}),
			],
		});
		const gate = Promise.withResolvers<void>();
		try {
			const harness = await world.harness(context);
			// The submit is held in the settings wait while the holding changes; the settings stay the same object.
			const waiting = Promise.withResolvers<void>();
			const applied = ConversationSettings.prototype.applied;
			t.mock.method(
				ConversationSettings.prototype,
				"applied",
				async function (this: ConversationSettings, ctx: Context) {
					waiting.resolve();
					await gate.promise;
					return applied.call(this, ctx);
				},
			);
			const submitting = harness.submit(undefined, { text: "first", requestId: "r-parts", author: SENDER }, context);
			await waiting.promise;
			world.hold(holdingOf({ [Late.name]: [PROVIDER] }));
			await given.promise;
			gate.resolve();
			t.mock.restoreAll();
			late.setResponses([fauxAssistantMessage("from late")]);
			await askedReady.promise;
			offered = true;
			refresh!();
			loaded.resolve();
			assert.equal(await settled(harness, await submitting), "done");
			// Asked for the give made during the settings wait, and for the one its refresh made.
			assert.equal(readies, 2);
		} finally {
			t.mock.restoreAll();
			gate.resolve();
			loaded.resolve();
		}
	});

	it("runs on the session's model after a sessions contributor joins a started worker", async (t) => {
		const { harnessWorld } = openWorlds(t);
		// Opus's probe I (review round 5), with the model provider's part the reloaded facet must keep.
		const world = await harnessWorld(context, { standIn: false });
		const harness = await world.harness(context);
		await eventually(
			() => scheduling(world!),
			(state) => state === "running",
		);
		await world.reload(
			"test.session",
			context,
			defineFacet((_host, self) => {
				thingHarness(self, ModelProviderKind, (things) => ({
					providers: things.some(({ thing }) => thing === FAUX.provider.id) ? [FAUX.provider] : [],
				}));
				self.contribute(SessionSettings, SETTINGS);
				self.contribute(HeldThings, { ...world!.pair!, things: new Map([[ModelProviderKind.name, [PROVIDER]]]) });
			}),
		);
		FAUX.setResponses([fauxAssistantMessage("hello")]);
		const id = await harness.submit(undefined, { text: "hi", requestId: "r-joined", author: SENDER }, context);
		assert.equal(await settled(harness, id), "done");
	});

	it("after a restart, returns a conversation to the run settings when its compaction was cleared meanwhile", async (t) => {
		const { harnessWorld, closeWorld } = openWorlds(t);
		let world: HarnessWorld;
		// Astra's must 4 (review round 5): the old compaction stayed.
		const compaction = { reserveTokens: 512, keepRecentTokens: 1000 };
		const held = holdingOf({ [ModelProviderKind.name]: [PROVIDER] });
		const first = await harnessWorld(context, {
			holding: held,
			settings: { ...SETTINGS, conversations: new Map([[ROOT_CONVERSATION, { model: CHOICE, compaction }]]) },
		});
		world = first;
		const root = (await (await first.harness(context)).durable.conversation(ROOT_CONVERSATION_ID, context))!;
		await eventually(
			() => root.agent(context),
			(agent) => agent.compaction?.reserveTokens === 512,
		);
		await first.stop(context);
		world = await harnessWorld(context, {
			at: first.path,
			holding: held,
			settings: {
				...SETTINGS,
				conversations: new Map([
					[ROOT_CONVERSATION, { model: { ...CHOICE, model: ids.model("m2") }, compaction: null }],
				]),
			},
		});
		try {
			const harness = await world.harness(context);
			const again = (await harness.durable.conversation(ROOT_CONVERSATION_ID, context))!;
			await eventually(
				() => again.agent(context),
				(agent) => agent.model?.modelId === "m2",
			);
			assert.equal((await again.agent(context)).compaction, undefined);
		} finally {
			await world.stop(context);
			await closeWorld(first);
		}
	});
});

describe("the ready bound", () => {
	// Waits out `READY_MS` (10 s): a slow case, every gate runs it in a lane of its own.
	it(
		"bounds the whole wait: past READY_MS work resumes and a submit goes on, reported (slow)",
		{ timeout: 30_000 },
		async (t) => {
			const { harnessWorld } = openWorlds(t);
			const reported: string[] = [];
			t.mock.method(console, "error", (...args: unknown[]) => void reported.push(args.join(" ")));
			const Stuck = testNames.thing("stuck", { version: 1, ticks: {}, input: obj({}) });
			const effect = Promise.withResolvers<void>();
			const world = await harnessWorld(context, {
				holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Stuck.name]: [] }),
				settings: SETTINGS,
				facets: [
					partFacet("test.stuck", Stuck, () => ({
						tasks: [sleeping("test.stuck.task", 1000)],
						ready: () => new Promise<void>(() => {}),
						// It must outlive any one submit: it runs in the harness's context, which no caller cancels.
						effect: () => effect.promise,
					})),
				],
			});
			try {
				const harness = await world.harness(context);
				FAUX.setResponses([fauxAssistantMessage("late")]);
				const started = performance.now();
				const id = await harness.submit(undefined, { text: "hi", requestId: "r-late", author: SENDER }, context);
				assert.ok(performance.now() - started >= READY_MS - 100);
				assert.equal(await scheduling(world), "running");
				assert.equal(await settled(harness, id), "done");
				assert.ok(
					reported.some((line) =>
						line.includes(`the parts not ready in ${READY_MS} ms (${Stuck.name} ready, ${Stuck.name} effect)`),
					),
					reported.join("\n"),
				);
				// The effect hasn't run: the part's new task stays out.
				assert.deepEqual((await extensions(harness)).find(({ name }) => name === Stuck.name)?.tasks, []);
			} finally {
				effect.resolve();
				t.mock.restoreAll();
			}
		},
	);

	it("rejects at once when the caller cancels, whatever a part's effect does", async (t) => {
		const { harnessWorld } = openWorlds(t);
		const Stuck = testNames.thing("stuck", { version: 1, ticks: {}, input: obj({}) });
		const effect = Promise.withResolvers<void>();
		const world = await harnessWorld(context, {
			holding: holdingOf({ [Stuck.name]: [] }),
			settings: SETTINGS,
			facets: [partFacet("test.stuck", Stuck, () => ({ effect: () => effect.promise }))],
		});
		try {
			const harness = await world.harness(context);
			const reported: string[] = [];
			t.mock.method(console, "error", (...args: unknown[]) => void reported.push(args.join(" ")));
			const gone = new Error("the caller went");
			const { context: cancelled, cancel } = withCancel(context);
			const started = performance.now();
			const submitting = assert.rejects(
				harness.submit(undefined, { text: "hi", requestId: "r-cancel", author: SENDER }, cancelled),
				(error) => error === gone,
			);
			await turn();
			cancel(gone);
			await submitting;
			assert.ok(performance.now() - started < 1000);
			assert.ok(!reported.some((line) => line.includes("not ready")), reported.join("\n"));
		} finally {
			effect.resolve();
			t.mock.restoreAll();
		}
	});

	it("waits for the holding's current value: one published during the wait is waited for too", async (t) => {
		const { harnessWorld } = openWorlds(t);
		const Part = testNames.thing("part", { version: 1, ticks: {}, input: obj({}) });
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const updated = Promise.withResolvers<void>();
		const world = await harnessWorld(context, {
			holding: holdingOf({ [Part.name]: [] }),
			settings: SETTINGS,
			facets: [
				partFacet("test.part", Part, (things) => {
					if (things.length > 0) updated.resolve();
					return { ready: () => (things.length > 0 ? second : first).promise };
				}),
			],
		});
		try {
			await world.harness(context);
			world.hold(holdingOf({ [Part.name]: [PROVIDER] }));
			await updated.promise;
			first.resolve();
			await turn();
			assert.equal(await scheduling(world), "paused");
			second.resolve();
			await eventually(
				() => scheduling(world!),
				(state) => state === "running",
			);
		} finally {
			first.resolve();
			second.resolve();
		}
	});

	it("waits for a kind a holding applied during the wait gives: its new part's ready before resume", async (t) => {
		const { harnessWorld } = openWorlds(t);
		// Astra's repro (review round 2), with the parts' wait in the place of the settings drain.
		const First = testNames.thing("first", { version: 1, ticks: {}, input: obj({}) });
		const Gate = testNames.thing("gate", { version: 1, ticks: {}, input: obj({}) });
		const first = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const given = Promise.withResolvers<void>();
		const world = await harnessWorld(context, {
			holding: holdingOf({ [First.name]: [] }),
			settings: SETTINGS,
			facets: [
				partFacet("test.first", First, () => ({ ready: () => first.promise })),
				partFacet("test.gate", Gate, (things) => {
					if (things.length === 0) return {};
					given.resolve();
					return { ready: () => gate.promise };
				}),
			],
		});
		try {
			await world.harness(context);
			world.hold(holdingOf({ [First.name]: [], [Gate.name]: [PROVIDER] }));
			await given.promise;
			first.resolve();
			await turn();
			assert.equal(await scheduling(world), "paused", "the new kind's part not ready");
			gate.resolve();
			await eventually(
				() => scheduling(world!),
				(state) => state === "running",
			);
		} finally {
			first.resolve();
			gate.resolve();
		}
	});

	it("isolates a part whose ready fails: another part's effect is still waited for", async (t) => {
		const { harnessWorld } = openWorlds(t);
		const Bad = testNames.thing("bad", { version: 1, ticks: {}, input: obj({}) });
		const Slow = testNames.thing("slow", { version: 1, ticks: {}, input: obj({}) });
		const entered = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const world = await harnessWorld(context, {
			holding: holdingOf({ [Bad.name]: [], [Slow.name]: [] }),
			settings: SETTINGS,
			facets: [
				partFacet("test.bad", Bad, () => ({ ready: () => Promise.reject(new Error("ready failed")) })),
				partFacet("test.slow", Slow, () => ({
					effect: async () => {
						entered.resolve();
						await done.promise;
					},
				})),
			],
		});
		try {
			await world.harness(context);
			await entered.promise;
			await turn();
			assert.equal(await scheduling(world), "paused");
			done.resolve();
			await eventually(
				() => scheduling(world!),
				(state) => state === "running",
			);
		} finally {
			done.resolve();
		}
	});
});
