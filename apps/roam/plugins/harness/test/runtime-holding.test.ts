// Live holding changes, reference failures and recovery, and release of old references and callers.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createContextKey, withContextValue } from "@earendil-works/chord/context";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	obj,
	type Reference,
	until,
	type Writable,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall, hold } from "@earendil-works/pi-roam/v1/worker";
import { defined } from "../../../test/defined.ts";
import { collected, eventually } from "../../../test/until.ts";
import { againWhen } from "../again-when.ts";
import { HeldThings } from "../contract.worker.ts";
import { defineTool, type HarnessPart, type SessionObjects } from "../harness-part.ts";
import { AppliedHolding, LOADING_MS } from "../pair.ts";
import { interfaceSlot, thingHarness } from "../thing-harness.ts";
import { thingTools } from "../thing-tools.ts";
import { extensions, type OpenRuntimeWorld, runtimeWorlds, settled, testNames, turn } from "./runtime-world.ts";
import {
	gate as completion,
	FAUX,
	HARNESS,
	heldId,
	holdingOf,
	ModelProviderKind,
	PROVIDER,
	partFacet,
	SENDER,
	SETTINGS,
} from "./world.ts";

const openWorlds = runtimeWorlds();

/** A caller's own value in its context (a GC case's marker). */
const CALLER = createContextKey<object>("test caller");

const suites: Promise<void>[] = [];
suites.push(
	describe("interface-wide parts", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("are called with the things the holding lists at their slot, installed under it, called again with none once the holding drops them", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Gadget = testNames.interface("gadget", { version: 1, ticks: {} });
				const seen: (readonly string[])[] = [];
				const gadgets = defineFacet((_host, self) =>
					thingHarness(self, Gadget, (things) => {
						seen.push(things.map(({ thing }) => thing));
						return { description: "Gadgets." };
					}),
				);
				const slot = interfaceSlot(Gadget.name, "test.gadgets");
				const gadget = heldId("g1");
				const world = await harnessWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [slot]: [gadget] }),
					settings: SETTINGS,
					facets: [{ name: "test.gadgets", facet: gadgets }],
				});
				const harness = await world.harness(context);
				await eventually(
					async () => (await extensions(harness)).map(({ name }) => name),
					(names) => names.includes(slot),
				);
				assert.deepEqual(seen.at(-1), ["g1"]);
				world.hold(holdingOf({ [ModelProviderKind.name]: [PROVIDER] }));
				await eventually(
					() => seen.at(-1),
					(things) => things?.length === 0,
				);
			}),
		);
		await Promise.all(cases);
	}),
);

/** A source a part follows (`againWhen`): a writable of a host-lifetime object, served on the test worker. */
const Source = testNames.local("source", { version: 1, params: {}, members: {} });

/** A kind whose part follows `Source` and holds it through the session. */
const Followed = testNames.thing("followed", { version: 1, ticks: {}, input: obj({}) });

suites.push(
	describe("GC", async () => {
		const cases: Promise<void>[] = [];
		for (const hang of ["effect", "ready"] as const) {
			cases.push(
				it(`lets go of cancelled submits at once, while the ${hang} they waited for still runs`, async (t) => {
					const { harnessWorld } = openWorlds(t);
					// Astra's repros (review rounds 2 and 3): a hanging effect, a part's shared `ready: () => loading`.
					const Hang = testNames.thing("hang", { version: 1, ticks: {}, input: obj({}) });
					const loading = completion();
					const started = completion();
					const waits = async () => {
						started.resolve();
						await loading.promise;
					};
					const world = await harnessWorld(context, {
						holding: holdingOf({ [Hang.name]: [] }),
						settings: SETTINGS,
						facets: [
							partFacet("test.hang", Hang, () => (hang === "effect" ? { effect: waits } : { ready: waits })),
						],
					});
					try {
						const harness = await world.harness(context);
						await started.promise;
						const submitted = async (i: number) => {
							const caller = { i };
							const { context: own, cancel } = withCancel(withContextValue(CALLER, caller, context));
							const submitting = harness.submit(
								undefined,
								{ text: "hi", requestId: `r-gone-${i}`, author: SENDER },
								own,
							);
							await turn();
							// The reason carries the caller too: what a waiter left on the shared work would keep.
							cancel(Object.assign(new Error("the caller went"), { caller }));
							await assert.rejects(submitting, /the caller went/);
							return new WeakRef(caller);
						};
						const refs: WeakRef<object>[] = [];
						for (let i = 0; i < 12; i++) {
							refs.push(await submitted(i));
						}
						assert.ok(await collected(refs), `${refs.filter((ref) => ref.deref()).length} of 12 callers kept`);
					} finally {
						loading.resolve();
					}
				}),
			);
		}

		const follow = () => {
			const given: {
				result: WeakRef<HarnessPart>;
				tool: WeakRef<object>;
				refresh?: WeakRef<object>;
				objects: WeakRef<SessionObjects>;
			}[] = [];
			let source: Writable<number> | undefined;
			let held: WeakRef<Reference<typeof Source>> | undefined;
			const followed = {
				name: "test.followed",
				facet: defineFacet((host, self) => {
					host.serve(Source, (_params, object) => {
						source = object.writable(0);
						return {};
					});
					thingHarness(self, Followed, (_things, objects) => {
						const tool = defineTool({
							name: "followed_read",
							direct: true,
							description: "Reads.",
							parameters: obj({}),
							execute: async () => ({ output: [] }),
						});
						const entry: Omit<(typeof given)[number], "result"> = {
							tool: new WeakRef(tool),
							objects: new WeakRef(objects),
						};
						const result: HarnessPart = {
							tools: [tool],
							// Held for the effect's context: released when the part function goes or the harness closes.
							effect: async (_h, ctx) => {
								held ??= new WeakRef(hold(Source, {}, ctx));
							},
							...(source === undefined
								? {}
								: {
										again: (refresh: () => void) => {
											entry.refresh = new WeakRef(refresh);
											return againWhen([defined(source)], (value) => value)(refresh);
										},
									}),
						};
						given.push({ ...entry, result: new WeakRef(result) });
						return result;
					});
				}),
			};
			return {
				followed,
				given,
				source: () => source,
				held: () => held,
				clear: () => {
					source = undefined;
					held = undefined;
				},
			};
		};

		cases.push(
			it("lets go of what a kind gave before, its watch included, once it is given again", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const { followed, given, source } = follow();
				const world = await harnessWorld(context, {
					holding: holdingOf({ [Followed.name]: [] }),
					settings: SETTINGS,
					facets: [followed],
				});
				await world.harness(context);
				await world.host.get(Source, {}, context);
				world.hold(holdingOf({ [Followed.name]: [PROVIDER] }));
				await eventually(
					async () => given.some(({ refresh }) => refresh !== undefined),
					(held) => held,
				);
				const first = defined(given.at(-1));
				// A change of what it follows gives the kind again: the first give's result, tool and watch are let go.
				defined(source()).set(1);
				await eventually(
					async () => given.at(-1) !== first,
					(held) => held,
				);
				assert.ok(await collected([first.result, first.tool, defined(first.refresh)]));
			}),
		);

		cases.push(
			it("releases what a part held with `hold` when the harness closes (a reload), the worker still running", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const { followed, given, held } = follow();
				const world = await harnessWorld(context, {
					holding: holdingOf({ [Followed.name]: [] }),
					settings: SETTINGS,
					facets: [followed],
				});
				await world.harness(context);
				await world.host.get(Source, {}, context);
				await eventually(
					async () => given.length > 0,
					(found) => found,
				);
				// The part's effect held it with its context, which the harness's close aborts.
				await eventually(
					async () => held()?.deref() !== undefined,
					(found) => found,
				);
				const ref = defined(defined(held()).deref());
				await until(ref.state, (state) => state.kind === "live", context);
				await world.reload(HARNESS.name, context);
				// The old harness's close runs after the reload answered (its Durable closes first); an ended reference's watch
				// ends with it.
				await until(ref.state, (state) => state.kind === "ended", within("the session's hold ends", context)).catch(
					() => {},
				);
				assert.equal(ref.state.value.kind, "ended");
			}),
		);

		cases.push(
			it("ends a hold a part made with its give's ready context once that give ends (the part given again)", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Keeper = testNames.thing("keeper", { version: 1, ticks: {}, input: obj({}) });
				const holds: Reference<typeof Source>[] = [];
				const keeper = {
					name: "test.keeper",
					facet: defineFacet((host, self) => {
						host.serve(Source, () => ({}));
						thingHarness(self, Keeper, () => ({
							ready: async (ctx) => {
								holds.push(hold(Source, {}, ctx));
							},
						}));
					}),
				};
				const world = await harnessWorld(context, {
					holding: holdingOf({ [Keeper.name]: [] }),
					settings: SETTINGS,
					facets: [keeper],
				});
				await world.harness(context);
				await eventually(
					async () => holds.length === 1,
					(held) => held,
				);
				await until(defined(holds[0]).state, (state) => state.kind === "live", context);
				world.hold(holdingOf({ [Keeper.name]: [PROVIDER] }));
				await eventually(
					async () => defined(holds[0]).state.value.kind === "ended",
					(held) => held,
				);
			}),
		);

		cases.push(
			it("lets go of the harness, the session's objects given and what a part held once the worker closes", async (t) => {
				const { harnessWorld, closeWorld } = openWorlds(t);
				const refs = await (async () => {
					const { followed, given, held, clear } = follow();
					const world = await harnessWorld(context, {
						holding: holdingOf({ [Followed.name]: [] }),
						settings: SETTINGS,
						facets: [followed],
					});
					const harness = new WeakRef(await world.harness(context));
					await world.host.get(Source, {}, context);
					world.hold(holdingOf({ [Followed.name]: [PROVIDER] }));
					await eventually(
						async () => held() !== undefined,
						(found) => found,
					);
					const weak = [harness, defined(held()), ...given.flatMap(({ result, objects }) => [result, objects])];
					await closeWorld(world);
					clear();
					return weak;
				})();
				assert.ok(await collected(refs));
			}),
		);
		await Promise.all(cases);
	}),
);

/** A board tool behind code mode (a kind's tool: a verb). */
const boardRead = defineTool({
	name: "read",
	description: "Reads a board.",
	parameters: obj({}),
	structuredOutputSchema: obj({}),
	execute: async () => ({ output: [], structuredOutput: {} }),
});

suites.push(
	describe("the session's objects (the pair)", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("withdraws every part and kind tool while a reference of the pair is not live, and gives them anew once it is", async (t) => {
				const { ownWorld } = openWorlds(t);
				const Leased = testNames.thing("leased", { version: 1, ticks: {}, input: obj({}) });
				const Board = testNames.thing("board", { version: 1, ticks: {}, input: obj({}) });
				let calls = 0;
				const seen: SessionObjects[] = [];
				const world = await ownWorld(context, {
					holding: holdingOf({ [Leased.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.leased", Leased, (_things, objects) => {
							calls++;
							seen.push(objects);
							return {};
						}),
						{
							name: "test.board",
							facet: defineFacet((_host, self) =>
								thingTools(self, Board, { description: "Boards.", tools: () => [boardRead] }),
							),
						},
					],
				});
				const harness = await world.harness(context);
				const installed = async () => (await extensions(harness)).map(({ name }) => name);
				await eventually(installed, (names) => names.includes(Leased.name) && names.includes(Board.name));
				assert.deepEqual(
					[defined(seen[0]).here, defined(seen[0]).agent],
					[defined(world.pair).here, defined(world.pair).agent],
				);
				const before = calls;
				// The session's own agents' row unset: neither their workspace nor their agent thing admits them any more.
				const things = defined(world.sessions).n.things;
				const party = { kind: "agent", session: world.session } as const;
				await things.unsetRole({ workspace: world.session, party }, context);
				await until(
					defined(world.pair).here.state,
					(state) => state.kind !== "live",
					within("the workspace denied", context),
				);
				await eventually(installed, (names) => !names.includes(Leased.name) && !names.includes(Board.name));
				assert.equal(calls, before, "no part is called while the pair is down");
				const own = { kind: "system", as: "own-agents" } as const;
				await things.setRole({ workspace: world.session, party, role: "editor", source: own, by: own }, context);
				await eventually(installed, (names) => names.includes(Leased.name) && names.includes(Board.name));
				assert.ok(calls > before, "every part given anew");
				assert.equal(seen.at(-1), seen[0], "the same pair: the same objects");
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("a withdrawn holding", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("uninstalls the kinds and stops their watches when the holding's plugin goes", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Leased = testNames.thing("leased", { version: 1, ticks: {}, input: obj({}) });
				let stops = 0;
				let calls = 0;
				const world = await harnessWorld(context, {
					holding: holdingOf({ [Leased.name]: [PROVIDER] }),
					settings: SETTINGS,
					facets: [
						partFacet("test.leased", Leased, () => {
							calls++;
							return {
								again: () => () => {
									stops++;
								},
							};
						}),
					],
				});
				const harness = await world.harness(context);
				await eventually(
					() => extensions(harness),
					(installed) => installed.some(({ name }) => name === Leased.name),
				);
				await world.reload(
					"test.session",
					context,
					defineFacet(() => {}),
				);
				await eventually(
					() => extensions(harness),
					(installed) => !installed.some(({ name }) => name === Leased.name),
				);
				assert.equal(stops, 1);
				assert.ok((await extensions(harness)).some(({ name }) => name === "fit-images"));
				// Nothing is given while there is no holding: the part is not called again.
				assert.equal(calls, 1);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("the pair across a hand-over (Unit A review r1547a)", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("withdraws every part once the applied pair goes down while no new holding is published (Opus M1)", async (t) => {
				const { ownWorld } = openWorlds(t);
				const Leased = testNames.thing("leased", { version: 1, ticks: {}, input: obj({}) });
				const world = await ownWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Leased.name]: [] }),
					settings: SETTINGS,
					facets: [partFacet("test.leased", Leased, () => ({}))],
				});
				const harness = await world.harness(context);
				const installed = async () => (await extensions(harness)).map(({ name }) => name);
				await eventually(installed, (names) => names.includes(Leased.name));
				// A successor that has not published yet: the registry's value is undefined; the applied pair then goes down.
				world.hold(undefined);
				const party = { kind: "agent", session: world.session } as const;
				await defined(world.sessions).n.things.unsetRole({ workspace: world.session, party }, context);
				await until(
					defined(world.pair).here.state,
					(state) => state.kind !== "live",
					within("the workspace denied", context),
				);
				await eventually(installed, (names) => !names.includes(Leased.name));
			}),
		);

		cases.push(
			it("withdraws once the old holding releases its pair while its successor contributes nothing yet, and calls no part again (Astra 1)", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Handover = testNames.thing("handover", { version: 1, ticks: {}, input: obj({}) });
				let stops = 0;
				let again: (() => void) | undefined;
				const states: string[] = [];
				const world = await harnessWorld(context, {
					holding: holdingOf({}),
					settings: SETTINGS,
					facets: [
						partFacet("test.handover", Handover, (_things, objects) => {
							states.push(objects.here.state.value.kind);
							return {
								again: (asked) => {
									again = asked;
									return () => {
										stops++;
									};
								},
							};
						}),
					],
				});
				const harness = await world.harness(context);
				const installed = async () => (await extensions(harness)).some(({ name }) => name === Handover.name);
				await eventually(installed, (has) => has);
				const old = defined(world.pair);
				// The stand-in's successor publishes nothing; the old one released its pair at its close (no hand-over here).
				await world.reload(
					"test.session",
					context,
					defineFacet((_host, self) => self.contribute(HeldThings, undefined)),
				);
				assert.equal(old.here.state.value.kind, "ended");
				await eventually(installed, (has) => !has);
				again?.();
				assert.deepEqual({ stops, states }, { stops: 1, states: ["live"] });
			}),
		);

		cases.push(
			it("ends what a failed effect held once its part goes (Astra 5)", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const BadEffect = testNames.thing("bad-effect", { version: 1, ticks: {}, input: obj({}) });
				let held: Reference<typeof Source> | undefined;
				let signal: AbortSignal | undefined;
				const world = await harnessWorld(context, {
					holding: holdingOf({}),
					settings: SETTINGS,
					facets: [
						{ name: "test.source", facet: defineFacet((host) => host.serve(Source, () => ({}))) },
						partFacet("test.bad-effect", BadEffect, () => ({
							effect: async (_h, ctx) => {
								signal = ctx.abortSignal;
								held = hold(Source, {}, ctx);
								throw new Error("after holding");
							},
						})),
					],
				});
				await world.harness(context);
				await eventually(
					async () => held !== undefined && signal?.aborted === true,
					(done) => done,
				);
				assert.equal(defined(held).state.value.kind, "ended");
			}),
		);

		cases.push(
			it("stops following a pair whose watches still attach when it closes: no rejection, nothing told (Astra 2)", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const world = await harnessWorld(context, { holding: holdingOf({}), settings: SETTINGS });
				let told = 0;
				const applied = new AppliedHolding(
					() => {
						told++;
					},
					context,
					LOADING_MS,
				);
				assert.ok(applied.choose({ ...defined(world.pair), things: new Map() }) !== undefined);
				applied.close();
				await turn();
				assert.equal(told, 0);
			}),
		);

		cases.push(
			it("answers a submit sent while the things plugin's reload has the pair loading, on the give it keeps (roles-1503 S2)", async (t) => {
				const { ownWorld } = openWorlds(t);
				const Leased = testNames.thing("leased", { version: 1, ticks: {}, input: obj({}) });
				const world = await ownWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Leased.name]: [] }),
					settings: SETTINGS,
					facets: [partFacet("test.leased", Leased, () => ({}))],
				});
				const harness = await world.harness(context);
				await eventually(
					async () => (await extensions(harness)).some(({ name }) => name === Leased.name),
					(has) => has,
				);
				const states: string[] = [];
				const watch = await defined(world.pair).here.state.watch(context);
				watch.start(async (call) => {
					if (call.kind === "value") {
						states.push(call.value.kind);
					}
				});
				const reloading = defined(world.sessions).n.world.reload("pi.things", context);
				await until(
					defined(world.pair).here.state,
					(state) => state.kind !== "live",
					within("the pair loading", context),
				);
				// A pair only loading keeps its give for a bounded time (pair.ts): a submit now runs on the model and tools it
				// kept, and the run answers.
				FAUX.setResponses([fauxAssistantMessage([fauxText("ok")])]);
				const id = await harness.submit(
					undefined,
					{ text: "hi", requestId: "r-things-reload", author: SENDER },
					context,
				);
				assert.ok(
					(await extensions(harness)).some(({ name }) => name === Leased.name),
					"the give kept while loading",
				);
				await reloading;
				assert.equal(await settled(harness, id), "done");
				await watch.stop();
				assert.deepEqual(states.slice(0, 2), ["loading", "live"]);
			}),
		);
		cases.push(
			it("starts no submitted request while the pair is down: the submit waits until it is live again (its model's provider given)", async (t) => {
				const { ownWorld } = openWorlds(t);
				const world = await ownWorld(context, {
					holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER] }),
					settings: SETTINGS,
				});
				const harness = await world.harness(context);
				// A first run: the conversation's model is configured (a later submit has no model change to wait for).
				FAUX.setResponses([fauxAssistantMessage([fauxText("first")])]);
				const first = await harness.submit(undefined, { text: "hi", requestId: "r-up", author: SENDER }, context);
				assert.equal(await settled(harness, first), "done");
				const things = defined(world.sessions).n.things;
				const party = { kind: "agent", session: world.session } as const;
				await things.unsetRole({ workspace: world.session, party }, context);
				await eventually(
					async () => (await extensions(harness)).some(({ name }) => name === ModelProviderKind.name),
					(has) => !has,
				);
				FAUX.setResponses([fauxAssistantMessage([fauxText("ok")])]);
				let submitted = false;
				const submitting = harness
					.submit(undefined, { text: "hi", requestId: "r-down", author: SENDER }, context)
					.then((id) => {
						submitted = true;
						return id;
					});
				await turn();
				assert.equal(submitted, false, "the submit waits while the pair is down");
				const own = { kind: "system", as: "own-agents" } as const;
				await things.setRole({ workspace: world.session, party, role: "editor", source: own, by: own }, context);
				assert.equal(await settled(harness, await submitting), "done");
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("a pair only loading keeps its give, for a bounded time", async () => {
		const cases: Promise<void>[] = [];
		const Waits = testNames.thing("waits", { version: 1, ticks: {}, input: obj({}) });

		/**
		 * A world whose `wait_loading` tool returns once `here` is `loading`, with the extensions installed at that moment
		 * (what the run's next request is built from).
		 */
		const loadingWorld = async (ownWorld: OpenRuntimeWorld) => {
			const whileLoading: string[][] = [];
			let entered = completion();
			const tool = defineTool({
				name: "wait_loading",
				direct: true,
				description: "Waits until the session's workspace is loading.",
				parameters: obj({}),
				execute: async (_args, _api, ctx) => {
					entered.resolve();
					await until(defined(defined(world).pair).here.state, (state) => state.kind === "loading", ctx);
					whileLoading.push((await extensions(await defined(world).harness(ctx))).map(({ name }) => name));
					return { output: [{ type: "text", text: "loading" }] };
				},
			});
			const world = await ownWorld(context, {
				holding: holdingOf({ [ModelProviderKind.name]: [PROVIDER], [Waits.name]: [] }),
				settings: SETTINGS,
				facets: [partFacet("test.waits", Waits, () => ({ tools: [tool] }))],
			});
			return {
				world,
				harness: await world.harness(context),
				whileLoading,
				entered: () => entered.promise,
				run: async (requestId: string) => {
					entered = completion();
					FAUX.setResponses([
						fauxAssistantMessage([fauxToolCall("wait_loading", {})], { stopReason: "toolUse" }),
						fauxAssistantMessage([fauxText("done")]),
					]);
					return defined(world)
						.harness(context)
						.then((harness) => harness.submit(undefined, { text: "go", requestId, author: SENDER }, context));
				},
			};
		};

		cases.push(
			it("keeps a running request's model and tools while the things plugin's reload has the pair loading", async (t) => {
				const { ownWorld } = openWorlds(t);
				const w = await loadingWorld(ownWorld);
				const { world } = w;
				const id = await w.run("r-reload");
				await w.entered();
				// The things plugin reloads on the server: `here` goes `loading`, the tool returns, the next request follows.
				const reloading = defined(defined(world).sessions).n.world.reload("pi.things", context);
				assert.equal(await settled(w.harness, id), "done", "the run's next request had its model");
				await reloading;
				assert.ok(
					[Waits.name, ModelProviderKind.name].every((name) => defined(w.whileLoading[0]).includes(name)),
					"its tools and its model provider stayed while the pair was loading",
				);
			}),
		);

		// Keep the real LOADING_MS (5 s) here; the sessions tests advance this timer on link loss.
		cases.push(
			it("withdraws once the pair stays loading past the bound (slow)", async (t) => {
				const { ownWorld } = openWorlds(t);
				const w = await loadingWorld(ownWorld);
				const { world } = w;
				const installed = async () => (await extensions(w.harness)).some(({ name }) => name === Waits.name);
				await eventually(installed, (has) => has);
				defined(world).disconnect();
				await until(
					defined(defined(world).pair).here.state,
					(state) => state.kind === "loading",
					within("the pair loading", context),
				);
				assert.equal(await installed(), true, "kept while only loading");
				const since = performance.now();
				await eventually(installed, (has) => !has);
				assert.ok(performance.now() - since >= LOADING_MS - 100, "withdrawn at the bound, not before");
			}),
		);

		cases.push(
			it("withdraws at once when a reference of the pair is denied, the bound not waited for", async (t) => {
				const { ownWorld } = openWorlds(t);
				const w = await loadingWorld(ownWorld);
				const { world } = w;
				const installed = async () => (await extensions(w.harness)).some(({ name }) => name === Waits.name);
				await eventually(installed, (has) => has);
				const party = { kind: "agent", session: defined(world).session } as const;
				await defined(defined(world).sessions).n.things.unsetRole(
					{ workspace: defined(world).session, party },
					context,
				);
				await until(
					defined(defined(world).pair).here.state,
					(state) => state.kind !== "live" && state.kind !== "loading",
					within("the workspace denied", context),
				);
				const since = performance.now();
				await eventually(installed, (has) => !has);
				assert.ok(performance.now() - since < LOADING_MS, "not held for the loading bound");
			}),
		);

		cases.push(
			it("keeps the last give when its part asks again during the loading grace, and gives it again once live (Astra recheck R3)", async (t) => {
				const { harnessWorld } = openWorlds(t);
				const Live = testNames.thing("r3-live", { version: 1, ticks: {}, input: obj({}) });
				let refresh!: () => void;
				const calls: string[] = [];
				const run = defineTool({
					name: "r3_run",
					direct: true,
					description: "Runs.",
					parameters: obj({}),
					execute: async () => ({ output: [] }),
				});
				const world = await harnessWorld(context, {
					holding: holdingOf({}),
					settings: SETTINGS,
					facets: [
						partFacet("test.r3-live", Live, (_things, objects) => {
							const state = objects.here.state.value.kind;
							calls.push(state);
							return {
								tools: state === "live" ? [run] : [],
								again: (asked) => {
									refresh = asked;
									return () => {};
								},
							};
						}),
					],
				});
				const harness = await world.harness(context);
				const has = async () =>
					(await extensions(harness))
						.find(({ name }) => name === Live.name)
						?.tools?.some(({ name }) => name === "r3_run") === true;
				await eventually(has, (given) => given);
				world.disconnect();
				await until(
					defined(world.pair).here.state,
					(state) => state.kind === "loading",
					within("the pair loading", context),
				);
				refresh();
				const during = await has();
				world.reconnect();
				await until(defined(world.pair).here.state, (state) => state.kind === "live", within("here live", context));
				await until(
					defined(world.pair).agent.state,
					(state) => state.kind === "live",
					within("the agent live", context),
				);
				await eventually(
					() => calls.length,
					(count) => count >= 2,
				);
				assert.deepEqual(
					{ calls, during, after: await has() },
					{ calls: ["live", "live"], during: true, after: true },
				);
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
