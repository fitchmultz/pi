// Harness submissions, model reconciliation, run settings, and the active conversation’s tool location.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import {
	type Context,
	BACKGROUND_CONTEXT as context,
	contribute,
	defineFacet,
	obj,
	until,
	type Writable,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { ids, ROOT_CONVERSATION, refused, within } from "@earendil-works/pi-roam/v1/testing";
import {
	AgentDoc,
	type ConversationId,
	createCodingTools,
	defineExtension,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	isTransportFetch,
	NodeExecutionEnv,
	ROOT_CONVERSATION_ID,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import { defined } from "../../../test/defined.ts";
import { eventually } from "../../../test/until.ts";
import { type ConversationKey, conversationKey, INPUT_ENTRY } from "../contract.ts";
import { HarnessPlugins, HarnessSettings, type KnownSettings, type RunSettings } from "../contract.worker.ts";
import { defineTool } from "../harness-part.ts";
import { READY_MS } from "../runtime.ts";
import { runtimeWorlds, scheduling, settled, testNames, transcript, turn } from "./runtime-world.ts";
import {
	CHOICE,
	gate as completion,
	FAUX,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	partFacet,
	SENDER,
	SETTINGS,
} from "./world.ts";

const openWorlds = runtimeWorlds();

type ExpectFalse<T extends false> = T;
/** A plugin can set stream options, but cannot control which extensions Durable selects. */
export type RunSettingsDoNotSelectExtensions = ExpectFalse<"extensions" extends keyof RunSettings ? true : false>;

/** One conversation's own choices in the session's settings. */
type Own = NonNullable<ReturnType<KnownSettings["conversations"]["get"]>>;
/** A model provider the models get later (its thing's id is its provider's name). */
const LATE = ids.thing("late-1", ModelProvider);

const suites: Promise<void>[] = [];
suites.push(
	describe("a submit", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("waits for the picked provider and thinking level even when the old settings are ready", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Other = testNames.thing("other", { version: 1, ticks: {}, input: obj({}) });
				const other = fauxProvider({ provider: LATE, models: [{ id: "m1", reasoning: true }] });
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Other.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [partFacet("test.other", Other, () => ({ providers: [other.provider] }))],
				});
				const harness = await world.harness(context);
				await harness.ready(context);
				const requests: unknown[] = [];
				for (const provider of [FAUX, other]) {
					provider.setResponses([
						(_context, options, _state, model) => {
							requests.push([model.provider, model.id, options?.reasoning]);
							return fauxAssistantMessage("ok");
						},
					]);
				}
				const model = {
					...CHOICE,
					provider: LATE,
					thinking: "high",
					persistence: "standard",
					renewPersistentDeadline: false,
				} as const;
				const input = { text: "hi", requestId: "pick", author: SENDER, expectedModel: model };
				const submitted = harness.submit(ROOT_CONVERSATION, input, context);
				await turn();
				world.settle({ ...SETTINGS, conversations: new Map([[ROOT_CONVERSATION, { model }]]) });
				assert.equal(await settled(harness, await submitted), "done");
				assert.deepEqual(requests, [[LATE, "m1", "high"]]);
			}),
		);

		cases.push(
			it("refuses an unapplied pick at the readiness deadline instead of using the old provider", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const model = { ...CHOICE, provider: LATE };
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				await harness.ready(context);
				world.settle({ ...SETTINGS, conversations: new Map([[ROOT_CONVERSATION, { model }]]) });
				await harness.ready(context);
				t.mock.timers.enable({ apis: ["setTimeout"] });
				try {
					const submitted = harness.submit(
						ROOT_CONVERSATION,
						{ text: "hi", requestId: "missing", author: SENDER, expectedModel: model },
						context,
					);
					await turn();
					t.mock.timers.tick(READY_MS);
					await assert.rejects(submitted, /selected model was not applied/);
				} finally {
					t.mock.timers.reset();
				}
			}),
		);

		cases.push(
			it("reports stalled parts separately from an unapplied pick", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Slow = testNames.thing("slow", { version: 1, ticks: {}, input: obj({}) });
				const loading = completion();
				const started = completion();
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Slow.name]: [PROVIDER] }),
					settings: { ...SETTINGS, conversations: new Map([[ROOT_CONVERSATION, { model: CHOICE }]]) },
					facets: [
						partFacet("test.slow", Slow, () => ({
							ready: () => {
								started.resolve();
								return loading.promise;
							},
						})),
					],
				});
				const harness = await world.harness(context);
				await started.promise;
				const reported = t.mock.method(console, "error", () => {});
				t.mock.timers.enable({ apis: ["setTimeout"] });
				try {
					const submitted = harness.submit(
						ROOT_CONVERSATION,
						{ text: "hi", requestId: "stalled", author: SENDER, expectedModel: CHOICE },
						context,
					);
					await turn();
					t.mock.timers.tick(READY_MS);
					await assert.rejects(submitted, /session is not ready/);
					assert.match(String(reported.mock.calls[0]?.arguments[0]), /the parts not ready/);
				} finally {
					t.mock.timers.reset();
					loading.resolve();
				}
			}),
		);

		cases.push(
			it("refuses a pick superseded during expansion, even on the same provider and model", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: { ...SETTINGS, conversations: new Map([[ROOT_CONVERSATION, { model: CHOICE }]]) },
				});
				const harness = await world.harness(context);
				await assert.rejects(
					harness.submit(
						ROOT_CONVERSATION,
						{
							text: "hi",
							requestId: "superseded",
							author: SENDER,
							expectedModel: CHOICE,
							mentions: async () => {
								const model = { ...CHOICE, thinking: "high" } as const;
								defined(world).settle({
									...SETTINGS,
									conversations: new Map([[ROOT_CONVERSATION, { model }]]),
								});
								await harness.ready(context);
								return { text: "hi", mentions: [] };
							},
						},
						context,
					),
					/selected model was not applied/,
				);
			}),
		);

		cases.push(
			it("refuses to continue with an unapplied pick and continues with the applied one", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const model = { ...CHOICE, provider: LATE };
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				await harness.ready(context);
				world.settle({ ...SETTINGS, conversations: new Map([[ROOT_CONVERSATION, { model }]]) });
				await harness.ready(context);
				t.mock.timers.enable({ apis: ["setTimeout"] });
				try {
					const continuing = harness.continueRun(ROOT_CONVERSATION, { expectedModel: model }, context);
					await turn();
					t.mock.timers.tick(READY_MS);
					await assert.rejects(continuing, /selected model was not applied/);
				} finally {
					t.mock.timers.reset();
				}
				world.settle({ ...SETTINGS, conversations: new Map([[ROOT_CONVERSATION, { model: CHOICE }]]) });
				await harness.ready(context);
				await harness.continueRun(ROOT_CONVERSATION, { expectedModel: CHOICE }, context);
				await turn();
			}),
		);

		cases.push(
			it("asks the parts' readiness again when the settings change while it waits, and waits for that one", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Slow = testNames.thing("slow", { version: 1, ticks: {}, input: obj({}) });
				const gates = [completion(), completion()];
				const asked = [completion(), completion()];
				let readies = 0;
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Slow.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.slow", Slow, () => ({
							ready: async () => {
								const at = readies++;
								asked[at]?.resolve();
								await gates[at]?.promise;
							},
						})),
					],
				});
				const harness = await world.harness(context);
				FAUX.setResponses([fauxAssistantMessage("hello")]);
				let submitted = false;
				const submitting = harness
					.submit(undefined, { text: "hi", requestId: "r-settings", author: SENDER }, context)
					.then((id) => {
						submitted = true;
						return id;
					});
				await defined(asked[0]).promise;
				// New settings while the part's readiness for the old ones runs: its readiness is asked again for them.
				world.settle({ ...SETTINGS, conversations: new Map() });
				defined(gates[0]).resolve();
				await defined(asked[1]).promise;
				await turn();
				assert.equal(submitted, false, "the submit waits for the readiness of the settings it runs on");
				defined(gates[1]).resolve();
				const result = await defined(await harness.durable.submission(await submitting, context)).wait(context);
				assert.equal(result.status, "done");
			}),
		);

		cases.push(
			it("as its own entry takes none of the kinds the transcript draws itself", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				for (const kind of [INPUT_ENTRY, "pi.user", "pi.assistant", "pi.tool-result", "pi.system"]) {
					await refused(
						harness.submit(
							undefined,
							{ text: "x", requestId: `r-${kind}`, author: SENDER, entry: { kind, data: {} } },
							context,
						),
						"invalid",
					);
				}
			}),
		);
		cases.push(
			it("scopes per-submission maxTurns to that run without mutating AgentDoc.maxTurns or leaking to the next send", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const ping = defineTool({
					name: "ping",
					direct: true,
					description: "ping",
					parameters: obj({}),
					execute: async () => ({ output: [{ type: "text", text: "pong" }] }),
				});
				const plugin = defineFacet((_host, self) =>
					self.contribute(HarnessPlugins, [defineExtension({ name: "test.ping", tools: [ping] })]),
				);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [{ name: "test.ping", facet: plugin }],
				});
				const harness = await world.harness(context);
				await refused(
					harness.submit(
						undefined,
						{ text: "bad", requestId: "r-bad-turns", author: SENDER, maxTurns: 0 },
						context,
					),
					"invalid",
				);
				const toolCall = () =>
					fauxAssistantMessage([{ type: "toolCall", id: "c1", name: "ping", arguments: {} }], {
						stopReason: "toolUse",
					});
				// First send caps at 1 tool turn -> hits turn_limit after 1 tool round.
				FAUX.setResponses([toolCall(), toolCall(), fauxAssistantMessage("done")]);
				const first = await harness.submit(
					undefined,
					{ text: "capped", requestId: "r-capped", author: SENDER, maxTurns: 1 },
					context,
				);
				const firstSettled = await defined(await harness.durable.submission(first, context)).wait(context);
				assert.equal(firstSettled.status, "unanswered");
				assert.equal(firstSettled.reason, "turn_limit");
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				assert.equal(
					(await root.agent(context)).maxTurns,
					undefined,
					"per-submission maxTurns never mutates AgentDoc",
				);

				// Second send omits maxTurns -> completes 2 tool rounds without inheriting maxTurns: 1.
				FAUX.setResponses([toolCall(), toolCall(), fauxAssistantMessage("completed")]);
				const second = await harness.submit(
					undefined,
					{ text: "uncapped", requestId: "r-uncapped", author: SENDER },
					context,
				);
				const secondSettled = await defined(await harness.durable.submission(second, context)).wait(context);
				assert.equal(secondSettled.status, "done");
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("the models", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("gives the root the session's model once its provider offers it, not before", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, { holding: holdingOf({}), settings: SETTINGS });
				const harness = await world.harness(context);
				await eventually(
					() => scheduling(defined(world)),
					(state) => state === "running",
				);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				assert.equal((await root.agent(context)).model, undefined);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
				await eventually(
					() => root.agent(context),
					(agent) => agent.model?.provider === FAUX.provider.id,
				);
			}),
		);

		cases.push(
			it("changes a running conversation's model only once the models have it: its next request uses it", async (t) => {
				const { harnessWorld } = openWorlds(t);
				// Astra's must 2 (review round 4): an on-demand model configured before it existed failed `no_model`.
				const Late = testNames.thing("late", { version: 1, ticks: {}, input: obj({}) });
				const paused = completion();
				const resume = completion();
				const pause = defineTool({
					name: "late_pause",
					direct: true,
					description: "Pauses.",
					parameters: obj({}),
					execute: async () => {
						paused.resolve();
						await resume.promise;
						return { output: [{ type: "text", text: "ok" }] };
					},
				});
				const late = fauxProvider({ provider: LATE, models: [{ id: "m9" }] });
				let offered = false;
				let refresh: (() => void) | undefined;
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Late.name]: [] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.late", Late, () => ({
							tools: [pause],
							providers: offered ? [late.provider] : [],
							again: (asked) => {
								refresh = asked;
								return () => {};
							},
						})),
					],
				});
				try {
					const harness = await world.harness(context);
					const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
					FAUX.setResponses([fauxAssistantMessage([fauxToolCall("late_pause", {})], { stopReason: "toolUse" })]);
					late.setResponses([fauxAssistantMessage("from m9")]);
					const id = await harness.submit(undefined, { text: "go", requestId: "r-late", author: SENDER }, context);
					await paused.promise;
					world.settle({
						...SETTINGS,
						conversations: new Map([
							[ROOT_CONVERSATION, { model: { ...CHOICE, provider: LATE, model: ids.model("m9") } }],
						]),
					});
					await harness.ready(context);
					// The models don't have it yet: the conversation keeps its model.
					assert.equal((await root.agent(context)).model?.modelId, "m1");
					offered = true;
					defined(refresh)();
					await eventually(
						() => root.agent(context),
						(agent) => agent.model?.modelId === "m9",
					);
					resume.resolve();
					assert.equal(await settled(harness, id), "done");
					assert.equal((await transcript(harness)).answers.at(-1), "from m9");
				} finally {
					resume.resolve();
				}
			}),
		);

		for (const offered of [false, true]) {
			cases.push(
				it(`never writes a choice withdrawn ${offered ? "after" : "before"} its model was offered while a follow was held up`, async (t) => {
					const { harnessWorld } = openWorlds(t);
					// Astra's must 2 of review round 5 and must 1 of round 6: a follow held up behind another write wrote a choice
					// a newer row had withdrawn (and, in round 6, whose definition was gone): the next request ended `no_model`.
					const Late = testNames.thing("late", { version: 1, ticks: {}, input: obj({}) });
					const late = fauxProvider({ provider: LATE, models: [{ id: "b" }] });
					let given = offered;
					let refresh: (() => void) | undefined;
					const world = await harnessWorld(context, {
						holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Late.name]: [] }),
						settings: SETTINGS,
						facets: [
							partFacet("test.late", Late, () => ({
								providers: given ? [late.provider] : [],
								again: (asked) => {
									refresh = asked;
									return () => {};
								},
							})),
						],
					});
					const harness = await world.harness(context);
					const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
					await eventually(
						() => root.agent(context),
						(agent) => agent.model?.modelId === "m1",
					);
					const other = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
					// The follow's write of the other conversation's compaction waits behind another commit until released.
					const entered = completion();
					const release = completion();
					const commit = harness.durable.commit.bind(harness.durable);
					let gate = true;
					t.mock.method(harness.durable, "commit", async (...args: Parameters<typeof commit>) => {
						if (gate) {
							gate = false;
							entered.resolve();
							await release.promise;
						}
						return commit(...args);
					});
					try {
						const compaction = { reserveTokens: 512, keepRecentTokens: 1000 };
						const b = { ...CHOICE, provider: LATE, model: ids.model("b") };
						world.settle({
							...SETTINGS,
							conversations: new Map([
								[ROOT_CONVERSATION, { model: b }],
								[conversationKey(other.id), { compaction }],
							]),
						});
						await entered.promise;
						world.settle({
							...SETTINGS,
							conversations: new Map([
								[conversationKey(other.id), { compaction: { ...compaction, reserveTokens: 513 } }],
							]),
						});
						given = !offered;
						defined(refresh)();
						release.resolve();
						await eventually(
							() => other.agent(context),
							(agent) => agent.compaction?.reserveTokens === 513,
						);
						const asked: string[] = [];
						FAUX.setResponses([
							(_context, _options, _state, model) => {
								asked.push(model.id);
								return fauxAssistantMessage("ok");
							},
						]);
						const id = await harness.submit(
							undefined,
							{ text: "trace", requestId: "r-withdrawn", author: SENDER },
							context,
						);
						assert.equal(await settled(harness, id), "done");
						assert.deepEqual(asked, ["m1"]);
					} finally {
						release.resolve();
						t.mock.restoreAll();
					}
				}),
			);
		}

		cases.push(
			it("gives a root without a model the session's model as it is when the models have it, not the one it was made with", async (t) => {
				const { harnessWorld } = openWorlds(t);
				// Astra's must 1 (review round 8): the root took both the session's new model and the one it was made with in one
				// pass, the latter last, and kept the old model.
				const world = await harnessWorld(context, { holding: holdingOf({}), settings: SETTINGS });
				const harness = await world.harness(context);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				const other = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
				assert.equal((await root.agent(context)).model, undefined);
				world.settle({ ...SETTINGS, model: { ...CHOICE, model: ids.model("m2") } });
				await turn();
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
				const asked: string[] = [];
				FAUX.setResponses([
					(_context, _options, _state, model) => {
						asked.push(model.id);
						return fauxAssistantMessage("ok");
					},
				]);
				const id = await harness.submit(undefined, { text: "hi", requestId: "r-root", author: SENDER }, context);
				assert.equal(await settled(harness, id), "done");
				assert.deepEqual(asked, ["m2"]);
				// Another top-level conversation keeps the model it was made with.
				assert.equal((await other.agent(context)).model?.modelId, "m1");
			}),
		);

		cases.push(
			it("writes nothing of a pass whose choice is withdrawn while it stages its writes", async (t) => {
				const { harnessWorld } = openWorlds(t);
				// Astra's must 2 (review round 8): the pair was checked before staging; a withdrawal during it still committed B,
				// and the next request ended `no_model` though m1 was there.
				const Late = testNames.thing("late", { version: 1, ticks: {}, input: obj({}) });
				const late = fauxProvider({ provider: LATE, models: [{ id: "b" }] });
				let given = true;
				let refresh: (() => void) | undefined;
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Late.name]: [] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.late", Late, () => ({
							providers: given ? [late.provider] : [],
							again: (asked) => {
								refresh = asked;
								return () => {};
							},
						})),
					],
				});
				const harness = await world.harness(context);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				await eventually(
					() => root.agent(context),
					(agent) => agent.model?.modelId === "m1",
				);
				const made = await harness.durable.commit(async (tx) => {
					const conversations: ConversationId[] = [];
					for (let i = 0; i < 64; i++) {
						conversations.push((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
					}
					return conversations;
				}, context);
				const compaction = { reserveTokens: 512, keepRecentTokens: 1000 };
				const entries = made.map((id): [ConversationKey, Own] => [conversationKey(id), { compaction }]);
				// The pass's first agent document opened: it stages its writes.
				const staging = completion();
				const commit = harness.durable.commit.bind(harness.durable);
				let first = true;
				t.mock.method(harness.durable, "commit", <T>(change: (tx: Tx) => T | Promise<T>, ctx: Context) => {
					if (!first) {
						return commit(change, ctx);
					}
					first = false;
					return commit((tx) => {
						// The transaction's document reads, observed (neither delayed nor reordered).
						return change(
							new Proxy(tx, {
								get(target, property): unknown {
									if (property !== "doc") {
										const value: unknown = Reflect.get(target, property);
										return typeof value === "function" ? value.bind(target) : value;
									}
									return (...args: unknown[]): unknown => {
										if (args[0] === AgentDoc) {
											staging.resolve();
										}
										return Reflect.apply(target.doc.bind(target), target, args);
									};
								},
							}),
						);
					}, ctx);
				});
				try {
					world.settle({
						...SETTINGS,
						conversations: new Map([
							...entries,
							[ROOT_CONVERSATION, { model: { ...CHOICE, provider: LATE, model: ids.model("b") } }],
						]),
					});
					await staging.promise;
					world.settle({ ...SETTINGS, conversations: new Map(entries) });
					given = false;
					defined(refresh)();
					await eventually(
						async () => defined(await harness.durable.conversation(defined(made[0]), context)).agent(context),
						(agent) => agent.compaction?.reserveTokens === 512,
					);
					const asked: string[] = [];
					FAUX.setResponses([
						(_context, _options, _state, model) => {
							asked.push(model.id);
							return fauxAssistantMessage("ok");
						},
					]);
					const id = await harness.submit(
						undefined,
						{ text: "hi", requestId: "r-staged", author: SENDER },
						context,
					);
					assert.equal(await settled(harness, id), "done");
					assert.deepEqual(asked, ["m1"]);
				} finally {
					t.mock.restoreAll();
				}
			}),
		);

		cases.push(
			it("runs a submit made while a pass commits on what that pass writes", async (t) => {
				const { harnessWorld } = openWorlds(t);
				// Astra's must 1 (review round 7): a submit right after the pass began writing ran on the old model.
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				await eventually(
					() => root.agent(context),
					(agent) => agent.model?.modelId === "m1",
				);
				const m2 = { ...CHOICE, model: ids.model("m2") };
				const entries: [ConversationKey, { model: typeof m2 }][] = [];
				for (let i = 0; i < 32; i++) {
					entries.push([
						conversationKey(
							(await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
						),
						{ model: m2 },
					]);
				}
				entries.push([ROOT_CONVERSATION, { model: m2 }]);
				// Observed only: the pass's commit is neither delayed nor reordered.
				const committing = completion();
				const commit = harness.durable.commit.bind(harness.durable);
				t.mock.method(harness.durable, "commit", (...args: Parameters<typeof commit>) => {
					const committed = commit(...args);
					committing.resolve();
					return committed;
				});
				try {
					const asked: string[] = [];
					FAUX.setResponses([
						(_context, _options, _state, model) => {
							asked.push(model.id);
							return fauxAssistantMessage("ok");
						},
					]);
					world.settle({ ...SETTINGS, conversations: new Map(entries) });
					await committing.promise;
					const id = await harness.submit(
						undefined,
						{ text: "trace", requestId: "r-during", author: SENDER },
						context,
					);
					assert.equal(await settled(harness, id), "done");
					assert.deepEqual(asked, ["m2"]);
				} finally {
					t.mock.restoreAll();
				}
			}),
		);

		cases.push(
			it("looks up no model at a submit while the settings and models stay as the follower reconciled them", async (t) => {
				const { harnessWorld } = openWorlds(t);
				// Astra's should (review round 6): each submit looked up every waiting choice, here 32 for another provider.
				const Lookups = testNames.thing("lookups", { version: 1, ticks: {}, input: obj({}) });
				const provider = fauxProvider({ provider: LATE, models: [{ id: "else" }] }).provider;
				let lookups = 0;
				const counted = {
					...provider,
					getModels: () => {
						lookups++;
						return provider.getModels();
					},
				};
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Lookups.name]: [] }),
					settings: SETTINGS,
					facets: [partFacet("test.lookups", Lookups, () => ({ providers: [counted] }))],
				});
				const harness = await world.harness(context);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				await eventually(
					() => root.agent(context),
					(agent) => agent.model?.modelId === "m1",
				);
				// New conversations wait for a model the other provider doesn't have.
				world.settle({ ...SETTINGS, model: { ...CHOICE, provider: LATE, model: ids.model("b") } });
				FAUX.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("ok")));
				const run = async (i: number) =>
					assert.equal(
						await settled(
							harness,
							await harness.submit(undefined, { text: "hi", requestId: `r-${i}`, author: SENDER }, context),
						),
						"done",
					);
				await run(0);
				for (let i = 0; i < 32; i++) {
					await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
				}
				lookups = 0;
				for (let i = 1; i <= 4; i++) {
					await run(i);
				}
				assert.equal(lookups, 0);
			}),
		);

		cases.push(
			it("lets a submit right after a model provider is held reach the model the root has", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, { holding: holdingOf({}), settings: SETTINGS });
				const harness = await world.harness(context);
				await eventually(
					() => scheduling(defined(world)),
					(state) => state === "running",
				);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
				FAUX.setResponses([fauxAssistantMessage("held")]);
				const id = await harness.submit(undefined, { text: "hi", requestId: "r-join", author: SENDER }, context);
				assert.equal(await settled(harness, id), "done");
			}),
		);

		cases.push(
			it("writes a conversation's changed own choice into its agent at once, also mid-run; a submit configures nothing", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				await eventually(
					() => root.agent(context),
					(agent) => agent.model?.modelId === "m1",
				);
				const entered = completion();
				const gate = completion();
				FAUX.setResponses([
					async () => {
						entered.resolve();
						await gate.promise;
						return fauxAssistantMessage("first");
					},
				]);
				const id = await harness.submit(undefined, { text: "hi", requestId: "r-mid", author: SENDER }, context);
				await entered.promise;
				world.settle({
					...SETTINGS,
					conversations: new Map([[ROOT_CONVERSATION, { model: { ...CHOICE, model: ids.model("m2") } }]]),
				});
				await eventually(
					() => root.agent(context),
					(agent) => agent.model?.modelId === "m2",
				);
				gate.resolve();
				await settled(harness, id);
				// A changed session model is for new top-level conversations: the root keeps its agent, also at a submit.
				world.settle({ ...SETTINGS, model: { ...CHOICE, model: ids.model("m3") }, conversations: new Map() });
				FAUX.setResponses([fauxAssistantMessage("second")]);
				await settled(
					harness,
					await harness.submit(undefined, { text: "again", requestId: "r-kept", author: SENDER }, context),
				);
				assert.equal((await root.agent(context)).model?.modelId, "m2");
			}),
		);

		cases.push(
			it("leaves a running stream its Models when the providers change", async (t) => {
				const { harnessWorld } = openWorlds(t);
				// A kind given in the same apply as the model provider: once it is given again, so is the model provider's part.
				const Probe = testNames.thing("probe", { version: 1, ticks: {}, input: obj({}) });
				const given: number[] = [];
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Probe.name]: [] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.probe", Probe, (things) => {
							given.push(things.length);
							return {};
						}),
					],
				});
				const harness = await world.harness(context);
				const entered = completion();
				const gate = completion();
				FAUX.setResponses([
					async () => {
						entered.resolve();
						await gate.promise;
						return fauxAssistantMessage("kept");
					},
				]);
				const id = await harness.submit(undefined, { text: "hi", requestId: "r-stream", author: SENDER }, context);
				await entered.promise;
				world.hold(holdingOf({ [Probe.name]: [PROVIDER] }));
				await eventually(
					async () => given.includes(1),
					(held) => held,
				);
				gate.resolve();
				assert.equal(await settled(harness, id), "done");
				assert.equal((await transcript(harness)).answers.at(-1), "kept");
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("Durable's run settings", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("bounds stalled HTTP bodies with the session's transport without disabling WebSockets", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const server = createServer((_req, response) => response.write("first chunk"));
				await new Promise<void>((resolve) => {
					server.listen(0, "127.0.0.1", resolve);
				});
				t.after(() => {
					server.closeAllConnections();
					server.close();
				});
				const address = server.address();
				assert.ok(address !== null && typeof address !== "string");
				const facet = defineFacet((_host, self) =>
					self.contribute(HarnessSettings, { stream: { timeoutMs: 100 } }),
				);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [{ name: "test.timeout", facet }],
				});
				const harness = await world.harness(context);
				let transport: typeof fetch | undefined;
				FAUX.setResponses([
					(_request, options) => {
						transport = options?.fetch;
						return fauxAssistantMessage("ok");
					},
				]);
				assert.equal(
					await settled(
						harness,
						await harness.submit(undefined, { text: "hello", requestId: "timeout", author: SENDER }, context),
					),
					"done",
				);
				assert.ok(transport && isTransportFetch(transport));
				const response = await transport(`http://127.0.0.1:${address.port}`, { signal: AbortSignal.timeout(5000) });
				await assert.rejects(
					response.text(),
					(error: unknown) =>
						error instanceof TypeError &&
						error.cause instanceof Error &&
						"code" in error.cause &&
						error.cause.code === "UND_ERR_BODY_TIMEOUT",
				);
			}),
		);

		cases.push(
			it("reach the next request from a watchable contribution, without a commit", async (t) => {
				const { harnessWorld } = openWorlds(t);
				let given: Writable<RunSettings> | undefined;
				const plugin = defineFacet((host) =>
					contribute(host, "test.run", (object) => {
						given = object.writable<RunSettings>({ stream: { headers: { "x-test": "one" } } });
						object.contribute(HarnessSettings, given);
					}),
				);
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [{ name: "test.run", facet: plugin }],
				});
				const harness = await world.harness(context);
				const seen: (string | undefined)[] = [];
				const answer = (_context: unknown, options: { headers?: Record<string, string | null> } | undefined) => {
					seen.push(options?.headers?.["x-test"] ?? undefined);
					return fauxAssistantMessage("ok");
				};
				FAUX.setResponses([answer]);
				assert.equal(
					await settled(
						harness,
						await harness.submit(undefined, { text: "1", requestId: "h1", author: SENDER }, context),
					),
					"done",
				);
				defined(given).set({ stream: { headers: { "x-test": "two" } } });
				FAUX.setResponses([answer]);
				assert.equal(
					await settled(
						harness,
						await harness.submit(undefined, { text: "2", requestId: "h2", author: SENDER }, context),
					),
					"done",
				);
				assert.deepEqual(seen, ["one", "two"]);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("a tool's environment", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("is none where no kind gives one: Durable's tools answer an error result", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Files = testNames.thing("files", { version: 1, ticks: {}, input: obj({}) });
				const read = defined(defined(createCodingTools().tools).find(({ name }) => name === "read"));
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Files.name]: [] }),
					settings: {
						...SETTINGS,
						location: { machine: ids.thing("nowhere", Machine), folder: ids.folder("/w") },
					},
					facets: [partFacet("test.files", Files, () => ({ tools: [{ ...read, direct: true }] }))],
				});
				const harness = await world.harness(context);
				FAUX.setResponses([
					fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("ok")]),
				]);
				const id = await harness.submit(undefined, { text: "read", requestId: "r-env", author: SENDER }, context);
				assert.equal(await settled(harness, id), "done");
				const root = defined(await harness.durable.conversation(ROOT_CONVERSATION_ID, context));
				const result = (await root.context(context)).messages.find((message) => message.role === "toolResult");
				assert.ok(result?.role === "toolResult" && result.isError, JSON.stringify(result));
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("where a conversation works", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("moves at once: a run under way takes the new place from its next tool call, and the next run starts there", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Files = testNames.thing("files", { version: 1, ticks: {}, input: obj({}) });
				const START = { machine: ids.thing("box", Machine), folder: ids.folder("/start") };
				const MOVED = { machine: ids.thing("box", Machine), folder: ids.folder("/moved") };
				// Each call's environment: its folder as its id and working folder (no tool here reads a file).
				const seen: (string | undefined)[] = [];
				// Where the harness says the main conversation works, as each call saw it.
				const said: (string | undefined)[] = [];
				const where = defineTool({
					name: "where",
					direct: true,
					description: "Where this call runs.",
					parameters: obj({}),
					execute: async (_args, api) => {
						seen.push(api.env?.cwd);
						said.push((await defined(world).harness(context)).locations.value[ROOT_CONVERSATION]?.folder);
						// The first call moves the session: the run's next call works in the new place.
						if (seen.length === 1) {
							defined(world).settle({ ...SETTINGS, location: MOVED });
						}
						return { output: [{ type: "text", text: "ok" }] };
					},
				});
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Files.name]: [] }),
					settings: { ...SETTINGS, location: START },
					facets: [
						partFacet("test.files", Files, () => ({
							tools: [where],
							env: (location) => new NodeExecutionEnv({ cwd: location.folder }),
						})),
					],
				});
				const harness = await world.harness(context);
				const call = fauxAssistantMessage([fauxToolCall("where", {})], { stopReason: "toolUse" });
				FAUX.setResponses([
					call,
					call,
					fauxAssistantMessage([fauxText("ok")]),
					call,
					fauxAssistantMessage([fauxText("ok")]),
				]);
				const first = await harness.submit(undefined, { text: "one", requestId: "run-1", author: SENDER }, context);
				assert.equal(await settled(harness, first), "done");
				assert.deepEqual(
					seen,
					["/start", "/moved"],
					"the run under way works in the new folder from its next call",
				);
				assert.deepEqual(said, ["/start", "/moved"], "`locations` names where it works now");
				const second = await harness.submit(
					undefined,
					{ text: "two", requestId: "run-2", author: SENDER },
					context,
				);
				assert.equal(await settled(harness, second), "done");
				assert.deepEqual(seen, ["/start", "/moved", "/moved"], "the next run starts in the new folder");
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("the main conversation (the settings' `main`)", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("is the one the settings name: a send without a conversation and the session's location follow it", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const location = { machine: ids.thing("this-device", Machine), folder: ids.folder("/work") };
				const settings = { ...SETTINGS, location };
				const world = await harnessWorld(context, { settings, holding: holdingOf({}) });
				const harness = await world.harness(context);
				// A branch of the session's tree made main, as a switch will: A's `main` reaches the worker in its settings.
				const branch = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
				const moved = conversationKey(branch.id);
				world.settle({ ...settings, main: moved });
				await until(
					harness.locations,
					(at) => Object.hasOwn(at, moved) && !Object.hasOwn(at, ROOT_CONVERSATION),
					within("the session's location on the moved main", context),
				);
				const id = await harness.submit(
					undefined,
					{ text: "to main", requestId: "r-main", author: SENDER },
					context,
				);
				const record = await harness.durable.commit((tx) => tx.submission(id), context);
				assert.equal(record?.conversationId, branch.id, "a send without a conversation goes to main");
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
