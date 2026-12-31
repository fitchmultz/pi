// Part effects, watches, and the lifetime of an applied pair.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, untilAborted } from "@earendil-works/pi-roam/v1";
import { defineExtension, type Extension, fauxProvider } from "@earendil-works/pi-roam/v1/worker";
import { defined } from "../../../test/defined.ts";
import { collected } from "../../../test/until.ts";
import type { HarnessPart, SessionObjects } from "../harness-part.ts";
import type { KindPart } from "../thing-harness.ts";
import {
	CHOSEN,
	directTool,
	held,
	holdingOf,
	LIVE,
	NO_INTERFACES,
	OTHER_PAIR,
	PAIR,
	partsFixture,
	partsOf,
	pluginsOf,
	tablesWith,
	task,
} from "./parts-fixture.ts";
import { turn as settled } from "./runtime-world.ts";
import { gate as completion, pairStates } from "./world.ts";

const suites: Promise<void>[] = [];
suites.push(
	describe("effects", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("runs a part's effect once before its new tasks are installed; ready waits for it", async (t) => {
				const { agentParts, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const old = task("test.old");
				const renamed = task("test.renamed");
				const ran = completion();
				let effects = 0;
				const effect: NonNullable<HarnessPart["effect"]> = async (h, ctx) => {
					effects++;
					assert.equal(
						Reflect.has(h, "submit"),
						false,
						"startup effects cannot submit work before the harness is ready",
					);
					await h.inspect(ctx);
					await ran.promise;
				};
				parts.apply(holdingOf({}), tablesOf(partsOf({ a: () => ({ tasks: [old] }) }), NO_INTERFACES));
				const table = partsOf({ a: () => ({ tasks: [old, renamed], effect }) });
				parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
				assert.deepEqual(registry.snapshot().extension("a")?.tasks, [old]);
				let ready = false;
				const waiting = parts
					.ready(context, () => CHOSEN)
					.then(() => {
						ready = true;
						return ready;
					});
				await Promise.resolve();
				assert.equal(ready, false);
				ran.resolve();
				await waiting;
				assert.deepEqual(registry.snapshot().extension("a")?.tasks, [old, renamed]);
				parts.apply(holdingOf({ a: [held("y")] }), tablesOf(table, NO_INTERFACES));
				assert.equal(effects, 1);
			}),
		);

		cases.push(
			it("reports a failed effect, keeps the new tasks out, and runs it again at the part's next call", async (t) => {
				const { agentParts, errors, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				let fail = true;
				const effect: NonNullable<HarnessPart["effect"]> = async () => {
					if (fail) {
						throw new Error("effect failed");
					}
				};
				const table = partsOf({ a: () => ({ tasks: [task("test.new")], effect }) });
				parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
				await parts.ready(context, () => CHOSEN);
				assert.deepEqual(registry.snapshot().extension("a")?.tasks, []);
				assert.ok(errors.some((line) => line.includes("effect failed")));
				fail = false;
				parts.apply(holdingOf({ a: [held("y")] }), tablesOf(table, NO_INTERFACES));
				await parts.ready(context, () => CHOSEN);
				assert.deepEqual(
					registry
						.snapshot()
						.extension("a")
						?.tasks?.map(({ definition }) => definition.name),
					["test.new"],
				);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("again", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("calls only that part again when it asks, and stops following once replaced or closed", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const calls: string[] = [];
				let refresh: (() => void) | undefined;
				let stops = 0;
				const table = partsOf({
					a: () => {
						calls.push("a");
						return {
							again: (r) => {
								refresh = r;
								return () => {
									stops++;
								};
							},
						};
					},
					b: () => {
						calls.push("b");
						return {};
					},
				});
				parts.apply(holdingOf({}), tablesOf(table, NO_INTERFACES));
				calls.length = 0;
				refresh?.();
				assert.deepEqual(calls, ["a"]);
				assert.equal(stops, 1);
				parts.close();
				assert.equal(stops, 2);
				refresh?.();
				assert.deepEqual(calls, ["a"]);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("a part given anew by its plugin", async () => {
		const cases: Promise<void>[] = [];
		// Hot swap: a slot whose build was kept (nothing it is built from changed) kept the build's whole part result, that
		// plugin's first generation, for good.
		cases.push(
			it("keeps nothing of its old result when its slot's extension stays the same", async (t) => {
				const { agentParts, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const holding = holdingOf({});
				const first = (() => {
					const result = { ready: async () => {} };
					parts.apply(holding, tablesOf(partsOf({ a: () => result }), NO_INTERFACES));
					return new WeakRef(result);
				})();
				const installed = registry.snapshot().extension("a");
				parts.apply(holding, tablesOf(partsOf({ a: () => ({ ready: async () => {} }) }), NO_INTERFACES));
				assert.equal(registry.snapshot().extension("a"), installed, "the same extension: the build kept");
				assert.ok(await collected([first]), "the old result collected");
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("calls into a part, guarded per kind", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("gives a kind whose `again` throws nothing; the others keep theirs", async (t) => {
				const { agentParts, errors, names, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => ({
								tools: [directTool("a_tool")],
								again: () => {
									throw new Error("again broke");
								},
							}),
							b: () => ({}),
						}),
						NO_INTERFACES,
					),
				);
				assert.deepEqual(names(), ["b"]);
				assert.ok(errors.some((line) => line.includes("again broke")));
			}),
		);

		cases.push(
			it("takes a refresh `again` asks for while it attaches, after the apply", async (t) => {
				const { agentParts, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				let value = "old";
				let calls = 0;
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => {
								calls++;
								return {
									description: value,
									again: (refresh) => {
										if (value === "old") {
											value = "new";
											refresh();
										}
										return () => {};
									},
								};
							},
						}),
						NO_INTERFACES,
					),
				);
				assert.equal(calls, 2);
				assert.equal(registry.snapshot().extension("a")?.namespace?.description, "new");
			}),
		);

		cases.push(
			it("reports a throwing stop and goes on", async (t) => {
				const { agentParts, errors, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const table = (description: string) =>
					partsOf({
						a: () => ({
							description,
							again: () => () => {
								throw new Error("stop broke");
							},
						}),
						b: () => ({}),
					});
				parts.apply(holdingOf({}), tablesOf(table("one"), NO_INTERFACES));
				parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table("two"), NO_INTERFACES));
				assert.equal(registry.snapshot().extension("a")?.namespace?.description, "two");
				parts.close();
				assert.ok(errors.some((line) => line.includes("stop broke")));
			}),
		);

		cases.push(
			it("calls nothing for a refresh of a result already replaced", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const refreshes: (() => void)[] = [];
				let calls = 0;
				const table = partsOf({
					a: () => {
						calls++;
						return {
							again: (refresh) => {
								refreshes.push(refresh);
								return () => {};
							},
						};
					},
				});
				parts.apply(holdingOf({}), tablesOf(table, NO_INTERFACES));
				parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
				calls = 0;
				defined(refreshes[0])();
				assert.equal(calls, 0);
				defined(refreshes[1])();
				assert.equal(calls, 1);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("effects, once per kind and part", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("runs an effect written inline in the part once, after its install, then installs every task", async (t) => {
				const { agentParts, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const work = task("test.work");
				let runs = 0;
				let installedAtRun: Extension | undefined;
				const table = partsOf({
					a: () => ({
						tasks: [work],
						effect: async () => {
							runs++;
							installedAtRun = registry.snapshot().extension("a");
						},
					}),
				});
				parts.apply(holdingOf({}), tablesOf(table, NO_INTERFACES));
				await parts.ready(context, () => CHOSEN);
				await settled();
				assert.equal(runs, 1);
				assert.deepEqual(installedAtRun?.tasks, []);
				assert.deepEqual(registry.snapshot().extension("a")?.tasks, [work]);
				parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
				await parts.ready(context, () => CHOSEN);
				assert.equal(runs, 1);
				assert.deepEqual(registry.snapshot().extension("a")?.tasks, [work]);
			}),
		);

		cases.push(
			it("runs no effect for a refused install, and catches an effect's synchronous throw", async (t) => {
				const { agentParts, errors, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				let refused = 0;
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => ({
								tasks: [task("test.a")],
								effect: () => {
									throw new Error("effect threw");
								},
							}),
							b: () => ({
								prompt: [{ key: "Bad Key", render: () => "" }],
								effect: async () => {
									refused++;
								},
							}),
						}),
						NO_INTERFACES,
					),
				);
				await parts.ready(context, () => CHOSEN);
				assert.equal(refused, 0);
				assert.ok(errors.some((line) => line.includes("effect threw")));
				assert.deepEqual(registry.snapshot().extension("a")?.tasks, []);
			}),
		);

		cases.push(
			it("installs nothing for an effect that returns after the harness closed", async (t) => {
				const { agentParts, registry, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				let cancelled = false;
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							k: () => ({
								tasks: [task("test.work")],
								// Returns normally once aborted, as an effect that ignores its signal's reason would.
								effect: async (_h, ctx) => {
									await untilAborted(ctx);
									cancelled = true;
								},
							}),
						}),
						NO_INTERFACES,
					),
				);
				assert.deepEqual(registry.snapshot().extension("k")?.tasks, []);
				parts.close();
				await settled();
				assert.deepEqual(
					{ cancelled, tasks: registry.snapshot().extension("k")?.tasks },
					{ cancelled: true, tasks: [] },
				);
			}),
		);

		cases.push(
			it("runs the effect again for a new part function (a reload), ending the old one's", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const aborted: boolean[] = [];
				const latch = completion();
				const part = () => (): HarnessPart => ({
					effect: async (_h, ctx) => {
						await Promise.race([latch.promise, untilAborted(ctx)]);
						aborted.push(ctx.abortSignal?.aborted === true);
					},
				});
				parts.apply(holdingOf({}), tablesOf(partsOf({ a: part() }), NO_INTERFACES));
				parts.apply(holdingOf({}), tablesOf(partsOf({ a: part() }), NO_INTERFACES));
				await settled();
				latch.resolve();
				await parts.ready(context, () => CHOSEN);
				assert.deepEqual(aborted, [true, false]);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("a withdrawn holding", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("uninstalls the kinds, ends their watches and effects, drops their models; the harness's own stay", async (t) => {
				const { agentParts, names, tablesOf } = await partsFixture(t);
				const fit = defineExtension({ name: "fit-images" });
				const parts = agentParts({ after: [fit] });
				let stops = 0;
				let effectAborted = false;
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => ({
								providers: [fauxProvider({ provider: "provider-a" }).provider],
								again: () => () => {
									stops++;
								},
								effect: async (_h, ctx) => {
									await untilAborted(ctx);
									effectAborted = true;
								},
							}),
						}),
						NO_INTERFACES,
					),
				);
				parts.withdraw();
				await settled();
				assert.deepEqual(names(), ["fit-images"]);
				assert.deepEqual([stops, effectAborted], [1, true]);
				assert.deepEqual(parts.models.getProviders(), []);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("a pair only loading: what is installed stays, nothing is given anew until live", async () => {
		const cases: Promise<void>[] = [];
		/** A pair whose `here` state the case sets. */
		const settable = () => {
			const state = { value: { kind: "live" } };
			const pair = pairStates(state, LIVE);
			return { state, holding: { ...pair, things: new Map() } };
		};

		cases.push(
			it("defers a part's refresh while loading and gives it once, when the pair is applied live again", async (t) => {
				const { agentParts, registry } = await partsFixture(t);
				const parts = agentParts();
				const { state, holding } = settable();
				const calls: string[] = [];
				let refresh!: () => void;
				const tables = tablesWith({
					parts: partsOf({
						"test.board": (_things, objects) => {
							calls.push(objects.here.state.value.kind);
							return {
								again: (asked) => {
									refresh = asked;
									return () => {};
								},
							};
						},
					}),
				});
				parts.apply(holding, tables);
				const installed = registry.snapshot().extension("test.board");
				state.value = { kind: "loading" };
				refresh();
				assert.deepEqual(calls, ["live"], "not called with a loading pair");
				assert.equal(registry.snapshot().extension("test.board"), installed, "what is installed stays");
				state.value = { kind: "live" };
				parts.apply(holding, tables);
				assert.deepEqual(calls, ["live", "live"], "the refresh given once, live");
			}),
		);

		cases.push(
			it("starts an effect whose extension got in while the pair was loading only once it is live again", async (t) => {
				const { agentParts, registry } = await partsFixture(t);
				const parts = agentParts({}, pluginsOf(defineExtension({ name: "test.board" })));
				const { state, holding } = settable();
				let ran = 0;
				const tables = tablesWith({
					parts: partsOf({
						"test.board": () => ({
							effect: async () => {
								ran++;
							},
						}),
					}),
				});
				// The kind's name is an always-installed extension's: its give waits out of the registry, its effect with it.
				parts.apply(holding, tables);
				assert.equal(ran, 0);
				state.value = { kind: "loading" };
				parts.plugins(new Map());
				assert.equal(
					registry.snapshot().extension("test.board") !== undefined,
					true,
					"installed once the name is free",
				);
				assert.equal(ran, 0, "no effect starts with a loading pair");
				state.value = { kind: "live" };
				parts.apply(holding, tables);
				assert.equal(ran, 1, "started once the pair is live again");
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("effect and pair lifetime", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("ends the old pair's effect and again watch on a new pair, and runs the effect again with the new objects", async (t) => {
				const { agentParts } = await partsFixture(t);
				const parts = agentParts();
				const effects: SessionObjects[] = [];
				const signals: AbortSignal[] = [];
				let stops = 0;
				const part: KindPart = (_things, objects) => ({
					effect: async (_h, ctx) => {
						effects.push(objects);
						signals.push(defined(ctx.abortSignal));
					},
					again: () => () => {
						stops++;
					},
				});
				const tables = tablesWith({ parts: partsOf({ "test.board": part }) });
				parts.apply(holdingOf({}), tables);
				await parts.ready(context, () => CHOSEN);
				parts.apply({ ...OTHER_PAIR, things: new Map() }, tables);
				await parts.ready(context, () => CHOSEN);
				assert.equal(stops, 1, "the old give's again stopped");
				assert.equal(effects.length, 2, "the effect ran again for the new objects");
				assert.deepEqual([defined(effects[0]).here, defined(effects[1]).here], [PAIR.here, OTHER_PAIR.here]);
				assert.equal(defined(signals[0]).aborted, true, "the old pair's effect context ended");
			}),
		);

		cases.push(
			it("calls no part through again and starts no effect once the applied pair is not live", async (t) => {
				const { agentParts, names } = await partsFixture(t);
				const parts = agentParts();
				const state = { value: { kind: "live" } };
				const pair = pairStates(state, LIVE);
				let calls = 0;
				let refresh!: () => void;
				parts.apply(
					{ ...pair, things: new Map() },
					tablesWith({
						parts: partsOf({
							"test.board": () => {
								calls++;
								return {
									again: (asked) => {
										refresh = asked;
										return () => {};
									},
								};
							},
						}),
					}),
				);
				state.value = { kind: "ended" };
				refresh();
				assert.equal(calls, 1, "the part is not called with an ended pair");
				assert.deepEqual(names(), [], "everything withdrawn");
			}),
		);

		cases.push(
			it("ends a failed effect's context, so what it held goes with it", async (t) => {
				const { agentParts } = await partsFixture(t);
				const parts = agentParts();
				let signal: AbortSignal | undefined;
				parts.apply(
					holdingOf({}),
					tablesWith({
						parts: partsOf({
							"test.board": () => ({
								effect: async (_h, ctx) => {
									signal = ctx.abortSignal;
									throw new Error("after holding");
								},
							}),
						}),
					}),
				);
				await parts.ready(context, () => CHOSEN);
				assert.equal(signal?.aborted, true);
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
