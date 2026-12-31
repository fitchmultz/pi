// Readiness follows the current give and settings; only installed parts supply models and environments.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { defineExtension, fauxProvider, NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { defined } from "../../../test/defined.ts";
import { collected } from "../../../test/until.ts";
import {
	CHOSEN,
	directTool,
	held,
	holdingOf,
	NO_INTERFACES,
	partsFixture,
	partsOf,
	pluginsOf,
	task,
} from "./parts-fixture.ts";
import { turn as settled } from "./runtime-world.ts";
import { gate as completion } from "./world.ts";

const suites: Promise<void>[] = [];
suites.push(
	describe("part readiness", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("reports a part whose ready fails and still waits for the others", async (t) => {
				const { agentParts, errors, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const slow = completion();
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => ({ ready: () => Promise.reject(new Error("ready broke")) }),
							b: () => ({
								ready: () => {
									throw new Error("ready threw");
								},
							}),
							c: () => ({ ready: () => slow.promise }),
						}),
						NO_INTERFACES,
					),
				);
				let done = false;
				const waiting = parts
					.ready(context, () => CHOSEN)
					.then(() => {
						done = true;
						return done;
					});
				await settled();
				assert.equal(done, false);
				slow.resolve();
				await waiting;
				assert.ok(errors.some((line) => line.includes("ready broke")));
				assert.ok(errors.some((line) => line.includes("ready threw")));
			}),
		);

		cases.push(
			it("lets the caller leave a part's ready that ignores its context", { timeout: 5000 }, async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				parts.apply(
					holdingOf({}),
					tablesOf(partsOf({ a: () => ({ ready: () => completion().promise }) }), NO_INTERFACES),
				);
				const { context: own, cancel } = withCancel(context);
				const rejected = assert.rejects(
					parts.ready(own, () => CHOSEN),
					/the caller went/,
				);
				cancel(new Error("the caller went"));
				await rejected;
			}),
		);

		cases.push(
			it("waits for what the parts were given last: a give during the wait is waited for too", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const first = completion();
				const second = completion();
				const table = partsOf({ a: (things) => ({ ready: () => (things.length === 0 ? first : second).promise }) });
				parts.apply(holdingOf({}), tablesOf(table, NO_INTERFACES));
				let done = false;
				const waiting = parts
					.ready(context, () => CHOSEN)
					.then(() => {
						done = true;
						return done;
					});
				parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
				first.resolve();
				await settled();
				assert.equal(done, false);
				second.resolve();
				await waiting;
			}),
		);

		cases.push(
			it("waits for an effect started during the wait without a new give (a name an always-installed one released)", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts({}, pluginsOf(defineExtension({ name: "k" })));
				const effect = completion();
				const ready = completion();
				let ran = false;
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							k: () => ({
								ready: () => ready.promise,
								effect: () => {
									ran = true;
									return effect.promise;
								},
							}),
						}),
						NO_INTERFACES,
					),
				);
				let done = false;
				const waiting = parts
					.ready(context, () => CHOSEN)
					.then(() => {
						done = true;
						return done;
					});
				parts.plugins(new Map());
				assert.equal(ran, true);
				ready.resolve();
				await settled();
				assert.equal(done, false);
				effect.resolve();
				await waiting;
			}),
		);

		cases.push(
			it("stops waiting for an effect that ended: its kind left while it hangs", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				parts.apply(
					holdingOf({}),
					tablesOf(partsOf({ a: () => ({ effect: () => completion().promise }) }), NO_INTERFACES),
				);
				const waiting = parts.ready(context, () => CHOSEN);
				parts.apply(holdingOf({}), tablesOf(partsOf({}), NO_INTERFACES));
				await waiting;
			}),
		);

		for (const hang of ["effect", "ready"] as const) {
			cases.push(
				it(`keeps nothing of the callers that left a wait on ${hang === "effect" ? "an effect" : "a part's shared ready"} that hangs`, async (t) => {
					const { agentParts, tablesOf } = await partsFixture(t);
					// Astra's repros (review rounds 2 and 3): `ready: () => loading`, one promise every caller waited on.
					const loading = completion().promise;
					const parts = agentParts();
					parts.apply(
						holdingOf({}),
						tablesOf(
							partsOf({ a: () => (hang === "effect" ? { effect: () => loading } : { ready: () => loading }) }),
							NO_INTERFACES,
						),
					);
					const left = async () => {
						const { context: own, cancel } = withCancel(context);
						const waiting = parts.ready(own, () => CHOSEN);
						cancel(new Error("left"));
						await assert.rejects(waiting, /left/);
						// A caller's context's signal: what a waiter still registered on the effect would keep.
						return new WeakRef(defined(own.abortSignal));
					};
					const refs: WeakRef<object>[] = [];
					for (let i = 0; i < 12; i++) {
						refs.push(await left());
					}
					assert.ok(
						await collected(refs),
						`${refs.filter((ref) => ref.deref() !== undefined).length} of 12 callers kept`,
					);
				}),
			);
		}

		cases.push(
			it("stops waiting for a part whose ready is parked once its give ends: the holding withdrawn", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				// Astra's repro (review round 3): a new caller was ready at once while the old one waited for the gone part.
				const parts = agentParts();
				const loading = completion();
				parts.apply(
					holdingOf({}),
					tablesOf(partsOf({ provider: () => ({ ready: () => loading.promise }) }), NO_INTERFACES),
				);
				const old = parts.ready(context, () => CHOSEN);
				parts.withdraw();
				await parts.ready(context, () => CHOSEN);
				await old;
				loading.resolve();
			}),
		);

		cases.push(
			it("calls a give's ready once, shared by every caller", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				let calls = 0;
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => ({
								ready: async () => {
									calls++;
								},
							}),
						}),
						NO_INTERFACES,
					),
				);
				await Promise.all([parts.ready(context, () => CHOSEN), parts.ready(context, () => CHOSEN)]);
				await parts.ready(context, () => CHOSEN);
				assert.equal(calls, 1);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("readiness for the settings", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("asks a give's ready again for other settings, once each, and waits for that one", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const asked: unknown[] = [];
				const gate = completion();
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => ({
								ready: async () => {
									asked.push(asked.length);
									if (asked.length === 2) {
										await gate.promise;
									}
								},
							}),
						}),
						NO_INTERFACES,
					),
				);
				await parts.ready(context, () => "first");
				await parts.ready(context, () => "first");
				let done = false;
				const waiting = parts
					.ready(context, () => "second")
					.then(() => {
						done = true;
						return done;
					});
				await settled();
				assert.equal(done, false, "waits for the readiness of the new settings");
				gate.resolve();
				await waiting;
				await parts.ready(context, () => "second");
				assert.equal(asked.length, 2);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("models and environments", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("composes the providers into a new Models when they change; a duplicate id is reported, the first kept", async (t) => {
				const { agentParts, errors, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const one = fauxProvider({ provider: "one" });
				const two = fauxProvider({ provider: "one" });
				const first = parts.models;
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({ a: () => ({ providers: [one.provider] }), b: () => ({ providers: [two.provider] }) }),
						NO_INTERFACES,
					),
				);
				assert.notEqual(parts.models, first);
				assert.equal(parts.models.getProvider("one"), one.provider);
				assert.ok(errors.some((line) => line.includes("provider one")));
				const before = parts.models;
				parts.apply(holdingOf({ c: [] }), tablesOf(partsOf({ a: () => ({ providers: [] }) }), NO_INTERFACES));
				assert.notEqual(parts.models, before);
				assert.equal(before.getProvider("one"), one.provider, "a running stream keeps the Models it took");
				assert.deepEqual(parts.models.getProviders(), []);
			}),
		);

		cases.push(
			it("composes a new Models only when the installed kinds' providers change", async (t) => {
				const { agentParts, counts, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const one = fauxProvider({ provider: "one" });
				const providers = [one.provider];
				const table = partsOf({
					a: () => ({ providers }),
					b: (things) => ({ tools: things.map(({ thing }) => directTool(thing)) }),
				});
				parts.apply(holdingOf({}), tablesOf(table, NO_INTERFACES));
				const models = parts.models;
				parts.apply(holdingOf({ b: [held("x")] }), tablesOf(table, NO_INTERFACES));
				assert.equal(parts.models, models);
				// Each new Models is told (the settings follower writes a model once the models have it).
				assert.equal(counts.composed, 1);
			}),
		);

		cases.push(
			it("takes no provider from a kind left out: a refused install, a losing name", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				const parts = agentParts({}, pluginsOf(defineExtension({ name: "taken" })));
				const provider = (id: string) => [fauxProvider({ provider: id }).provider];
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							refused: () => ({
								prompt: [{ key: "Bad Key", render: () => "" }],
								providers: provider("l1"),
							}),
							taken: () => ({ providers: provider("l2") }),
						}),
						NO_INTERFACES,
					),
				);
				assert.deepEqual(parts.models.getProviders(), []);
			}),
		);

		cases.push(
			it("asks the next kind for an environment when one throws, reported", async (t) => {
				const { agentParts, errors, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							a: () => ({
								env: () => {
									throw new Error("env broke");
								},
							}),
							b: () => ({ env: async () => new NodeExecutionEnv({ cwd: "/b" }) }),
						}),
						NO_INTERFACES,
					),
				);
				assert.equal((await parts.env({ machine: ids.thing("m"), folder: ids.folder("/w") }, context))?.cwd, "/b");
				assert.ok(errors.some((line) => line.includes("env broke")));
			}),
		);

		cases.push(
			it("asks no part replaced before its turn for an environment: the second kind replaced while the first answers", async (t) => {
				const { agentParts, tablesOf } = await partsFixture(t);
				// Astra's repro (review round 3): the walk read the old gives and called the removed part after its replacement.
				const parts = agentParts();
				const gate = completion();
				let old = 0;
				const first = () => ({
					env: async (): Promise<undefined> => {
						await gate.promise;
						return;
					},
				});
				const third = () => ({ env: () => new NodeExecutionEnv({ cwd: "third" }) });
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({
							first,
							second: () => ({
								env: (): undefined => {
									old++;
									return;
								},
							}),
							third,
						}),
						NO_INTERFACES,
					),
				);
				const resolving = parts.env({ machine: ids.thing("m"), folder: ids.folder("/") }, context);
				parts.apply(
					holdingOf({}),
					tablesOf(
						partsOf({ first, second: () => ({ env: () => new NodeExecutionEnv({ cwd: "new" }) }), third }),
						NO_INTERFACES,
					),
				);
				gate.resolve();
				// The gives of the call's start: the replaced one is skipped, the next kind answers.
				assert.equal((await resolving)?.cwd, "third");
				assert.equal(old, 0);
			}),
		);

		for (const answer of ["resolves", "rejects"] as const) {
			cases.push(
				it(`takes no answer of a part replaced while it answered (it ${answer}): the next kind is asked`, async (t) => {
					const { agentParts, errors, tablesOf } = await partsFixture(t);
					// Astra's backlog probe (review round 4): a rejected old lookup moved on to nothing.
					const parts = agentParts();
					const gate = completion();
					const slow = () => ({
						env: async () => {
							await gate.promise;
							if (answer === "rejects") {
								throw new Error("the old environment went");
							}
							return new NodeExecutionEnv({ cwd: "old" });
						},
					});
					const next = () => ({ env: () => new NodeExecutionEnv({ cwd: "next" }) });
					parts.apply(holdingOf({}), tablesOf(partsOf({ a: slow, b: next }), NO_INTERFACES));
					const resolving = parts.env({ machine: ids.thing("m"), folder: ids.folder("/") }, context);
					parts.apply(
						holdingOf({}),
						tablesOf(
							partsOf({ a: () => ({ env: () => new NodeExecutionEnv({ cwd: "new" }) }), b: next }),
							NO_INTERFACES,
						),
					);
					gate.resolve();
					assert.equal((await resolving)?.cwd, "next");
					assert.ok(!errors.some((line) => line.includes("the old environment went")));
				}),
			);
		}

		for (const { reason, tasks, plugin, includeFallback, expected } of [
			{
				reason: "name held by a plugin",
				tasks: [],
				plugin: defineExtension({ name: "test.machine" }),
				includeFallback: true,
				expected: "/present",
			},
			{
				reason: "task held by a plugin",
				tasks: [task("test.t")],
				plugin: defineExtension({ name: "p", tasks: [task("test.t")] }),
				includeFallback: false,
				expected: undefined,
			},
		]) {
			cases.push(
				it(`skips an environment refused at install: ${reason}`, async (t) => {
					const { agentParts, tablesOf } = await partsFixture(t);
					const parts = agentParts({}, pluginsOf(plugin));
					parts.apply(
						holdingOf({}),
						tablesOf(
							partsOf({
								"test.machine": () => ({ tasks, env: () => new NodeExecutionEnv({ cwd: "/refused" }) }),
								...(includeFallback
									? { ok: () => ({ env: () => new NodeExecutionEnv({ cwd: "/present" }) }) }
									: {}),
							}),
							NO_INTERFACES,
						),
					);
					assert.equal(
						(await parts.env({ machine: ids.thing("m"), folder: ids.folder("/w") }, context))?.cwd,
						expected,
					);
				}),
			);
		}
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
