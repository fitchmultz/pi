// Reports are deduplicated while the same failure lasts and resume on a new failure.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentTool, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { defineExtension, fauxProvider } from "@earendil-works/pi-roam/v1/worker";
import type { Plugins } from "../agent-parts.ts";
import type { HarnessPart } from "../harness-part.ts";
import type { KindPart } from "../thing-harness.ts";
import type { KindToolsEntry } from "../thing-tools.ts";
import {
	CHOSEN,
	directTool,
	held,
	holdingOf,
	kindToolsOf,
	NO_INTERFACES,
	partsFixture,
	partsOf,
	pluginsOf,
	tablesWith,
	task,
	tool,
} from "./parts-fixture.ts";
import { turn as settled } from "./runtime-world.ts";
import { gate as completion } from "./world.ts";

const suites: Promise<void>[] = [];
suites.push(
	describe("reports: once while a failure lasts, again once it worked in between", async () => {
		const cases: Promise<void>[] = [];
		/** A function that throws `text`. */
		const fails = (text: string) => () => {
			throw new Error(text);
		};
		const AT = { machine: ids.thing("m"), folder: ids.folder("/w") };

		cases.push(
			it("takes no success of an env a replacement took over as the current one's recovery", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const old = Promise.withResolvers<undefined>();
				parts.apply(holdingOf({}), tablesOf(partsOf({ a: () => ({ env: () => old.promise }) }), NO_INTERFACES));
				const waiting = parts.env(AT, context);
				parts.apply(
					holdingOf({}),
					tablesOf(partsOf({ a: () => ({ env: fails("env broke now") }) }), NO_INTERFACES),
				);
				await parts.env(AT, context);
				old.resolve(undefined);
				await waiting;
				await parts.env(AT, context);
				assert.equal(reports("env broke now"), 1);
			}),
		);

		cases.push(
			it("takes no success of a readiness that ended as the current one's recovery", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const old = completion();
				parts.apply(holdingOf({}), tablesOf(partsOf({ a: () => ({ ready: () => old.promise }) }), NO_INTERFACES));
				const waiting = parts.ready(context, () => CHOSEN);
				parts.apply(
					holdingOf({}),
					tablesOf(partsOf({ a: () => ({ ready: fails("ready broke now") }) }), NO_INTERFACES),
				);
				await waiting;
				old.resolve();
				await settled();
				await parts.ready(context, () => "other settings");
				assert.equal(reports("ready broke now"), 1);
			}),
		);

		cases.push(
			it("reports an env, a ready and an effect again when they fail after working", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				let broken = true;
				const effect: NonNullable<HarnessPart["effect"]> = async () => {
					if (broken) {
						throw new Error("effect broke now");
					}
				};
				for (const [step, now] of [true, false, true].entries()) {
					broken = now;
					// A new part function each step (a reload): its effect runs again.
					const part: KindPart = () => ({
						env: async () => {
							if (broken) {
								throw new Error("env broke now");
							}
							return;
						},
						ready: async () => {
							if (broken) {
								throw new Error("ready broke now");
							}
						},
						tasks: [task("test.later")],
						effect,
					});
					parts.apply(holdingOf({}), tablesOf(partsOf({ a: part }), NO_INTERFACES));
					await parts.ready(context, () => step);
					await parts.env(AT, context);
				}
				assert.deepEqual(
					[reports("env broke now"), reports("ready broke now"), reports("effect broke now")],
					[2, 2, 2],
				);
			}),
		);

		cases.push(
			it("reports a stop again after a stop that worked, never after a give with no stop", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const stops = [
					fails("stop broke now"),
					undefined,
					fails("stop broke now"),
					() => {},
					fails("stop broke now"),
					() => {},
				];
				for (const stop of stops) {
					parts.apply(
						holdingOf({}),
						tablesOf(partsOf({ a: () => (stop === undefined ? {} : { again: () => stop }) }), NO_INTERFACES),
					);
				}
				// Stopped: the first (broken), the third (broken; the give between had no stop), the fourth (works), the fifth.
				assert.equal(reports("stop broke now"), 2);
			}),
		);

		cases.push(
			it("reports a refused tool name again once it was given right in between; one no longer given is forgotten", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				// A name of the kind's agent form with a `-` in it: no identifier a script calls as it is.
				const give = (name: string) =>
					parts.apply(
						holdingOf({}),
						tablesOf(
							partsOf({
								"test.board": () => ({ description: "Boards.", tools: [tool(`test__board__${name}`)] }),
							}),
							NO_INTERFACES,
						),
					);
				give("bad-x");
				give("bad-x");
				give("good");
				give("bad-x");
				assert.equal(reports("test__board__bad-x "), 2, "broken, right, broken: twice");
				for (let i = 0; i < 32; i++) {
					give(`bad-${i}`);
				}
				give("good");
				give("bad-0");
				assert.equal(reports("test__board__bad-0 "), 2, "not given in between: forgotten, so reported anew");
			}),
		);

		cases.push(
			it("reports a refused provider id and a missing namespace again once given right in between", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const one = fauxProvider({ provider: "one" }).provider;
				const two = fauxProvider({ provider: "two" }).provider;
				const give = (second: typeof one, description: string | undefined) =>
					parts.apply(
						holdingOf({}),
						tablesOf(
							partsOf({
								a: () => ({ providers: [one] }),
								"test.board": () => ({
									providers: [second],
									tools: [tool(agentTool("test.board", "list"))],
									...(description === undefined ? {} : { description }),
								}),
							}),
							NO_INTERFACES,
						),
					);
				give(one, undefined);
				give(two, "Boards.");
				give(one, undefined);
				assert.deepEqual([reports("provider one"), reports("no namespace")], [2, 2]);
			}),
		);

		cases.push(
			it("keeps nothing of a kind gone: back, still broken, it is reported anew", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const broken = partsOf({ a: fails("part broke now") });
				parts.apply(holdingOf({}), tablesOf(broken, NO_INTERFACES));
				parts.apply(holdingOf({}), tablesOf(partsOf({}), NO_INTERFACES));
				parts.apply(holdingOf({}), tablesOf(partsOf({ a: fails("part broke now") }), NO_INTERFACES));
				assert.equal(reports("part broke now"), 2);
			}),
		);

		cases.push(
			it("reports a kind's tools' declaration again once it worked in between", async (t) => {
				const { agentParts, reports } = await partsFixture(t);
				const parts = agentParts();
				const entry = (broken: boolean): KindToolsEntry => ({
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: broken ? fails("tools broke now") : () => [tool("read")],
				});
				for (const broken of [true, true, false, true]) {
					parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(entry(broken)) }));
				}
				assert.equal(reports("tools broke now"), 2, "the declaration broken again after working: reported again");
			}),
		);

		cases.push(
			it("reports an install refusal again after its part threw, recovered and installed", async (t) => {
				const { agentParts, names, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const a = () => ({ tasks: [task("test.shared")] });
				const clashing = () => ({ tasks: [task("test.shared")] });
				const working = () => ({});
				for (const b of [clashing, fails("part broke now"), working, clashing]) {
					parts.apply(holdingOf({}), tablesOf(partsOf({ a, b }), NO_INTERFACES));
					assert.equal(names().includes("b"), b === working);
				}
				assert.equal(reports("session s1: b") - reports("part broke now"), 2);
			}),
		);

		cases.push(
			it("reports a kind's name taken again once the kind was installed in between", async (t) => {
				const { agentParts, names, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const p = defineExtension({ name: "b" });
				const working = () => ({});
				const step = (b: KindPart, plugins: Plugins) => {
					parts.plugins(plugins);
					parts.apply(holdingOf({}), tablesOf(partsOf({ b }), NO_INTERFACES));
				};
				// The name is p's: b waits. p goes: b gets in. b's part throws (it leaves the registry), p takes the name back,
				// and b, working again, waits again.
				step(working, pluginsOf(p));
				step(working, pluginsOf());
				assert.ok(names().includes("b"));
				step(fails("part broke now"), pluginsOf());
				step(fails("part broke now"), pluginsOf(p));
				step(working, pluginsOf(p));
				assert.equal(reports("session s1: b") - reports("part broke now"), 2);
			}),
		);

		cases.push(
			it("reports a refused tool name of an always-installed extension again when a cached good one came in between", async (t) => {
				const { agentParts, reports } = await partsFixture(t);
				const good = defineExtension({ name: "p", tools: [directTool("valid")] });
				const parts = agentParts({}, pluginsOf(good));
				const bad = () => defineExtension({ name: "p", tools: [directTool("bad-x")] });
				for (const p of [bad(), good, bad()]) {
					parts.plugins(pluginsOf(p));
				}
				assert.equal(reports("bad-x "), 2, "a cached good extension in between: the bad name reported again");
			}),
		);

		cases.push(
			it("reports a cached always-installed extension's refused tool name again when it comes back", async (t) => {
				const { agentParts, reports } = await partsFixture(t);
				const p = defineExtension({ name: "p", tools: [directTool("bad-x")] });
				const parts = agentParts({}, pluginsOf(p));
				parts.plugins(pluginsOf());
				parts.plugins(pluginsOf(p));
				assert.equal(reports("bad-x "), 2, "back after leaving: the cached bad name reported again");
			}),
		);

		cases.push(
			it("reports a cached kind's refused verb again when the same holding is applied after a withdrawal", async (t) => {
				const { agentParts, reports } = await partsFixture(t);
				const parts = agentParts();
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => [tool("Read")],
				};
				const holding = holdingOf({});
				const tables = tablesWith({ tools: kindToolsOf(entry) });
				parts.apply(holding, tables);
				parts.withdraw();
				parts.apply(holding, tables);
				assert.equal(reports("Read "), 2);
			}),
		);

		cases.push(
			it("reports a part's refused tool name again after a reload without the part, the kind's tools staying", async (t) => {
				const { agentParts, reports } = await partsFixture(t);
				const parts = agentParts();
				const tools = kindToolsOf({
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => [tool("read")],
				});
				const broken = () => ({ tools: [directTool("bad-x")] });
				for (const table of [partsOf({ "test.board": broken }), partsOf({}), partsOf({ "test.board": broken })]) {
					parts.apply(holdingOf({}), tablesWith({ parts: table, tools }));
				}
				assert.equal(reports("bad-x "), 2);
			}),
		);

		cases.push(
			it("reports a kind's refused verb again after a reload with the part alone", async (t) => {
				const { agentParts, reports } = await partsFixture(t);
				const parts = agentParts();
				const entry = (): KindToolsEntry => ({
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => [tool("Read")],
				});
				const table = partsOf({ "test.board": () => ({}) });
				for (const tools of [kindToolsOf(entry()), kindToolsOf(), kindToolsOf(entry())]) {
					parts.apply(holdingOf({}), tablesWith({ parts: table, tools }));
				}
				assert.equal(reports("Read "), 2);
			}),
		);

		cases.push(
			it("reports a cached kind's tools' failure again when the same holding is applied after a withdrawal", async (t) => {
				const { agentParts, reports } = await partsFixture(t);
				const parts = agentParts();
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: fails("tools broke now"),
				};
				const holding = holdingOf({});
				const tables = tablesWith({ tools: kindToolsOf(entry) });
				parts.apply(holding, tables);
				parts.withdraw();
				parts.apply(holding, tables);
				assert.equal(reports("tools broke now"), 2);
			}),
		);

		cases.push(
			it("reports an install Durable refused, and a tool withheld, again once installed whole in between", async (t) => {
				const { agentParts, reports, tablesOf } = await partsFixture(t);
				const parts = agentParts();
				const shared = task("test.shared");
				const refusing = (clash: boolean) => ({
					a: () => ({ tasks: [shared] }),
					b: () => ({ tasks: clash ? [task("test.shared")] : [] }),
				});
				for (const [step, clash] of [false, true, true, false, true].entries()) {
					parts.apply(holdingOf({ b: [held(String(step))] }), tablesOf(partsOf(refusing(clash)), NO_INTERFACES));
				}
				assert.equal(reports("session s1: b"), 2, "refused, installed, refused");
				// Withheld: p owns the tool the kind brings, lets it go, takes it back while the kind goes without it a while.
				const p = defineExtension({ name: "p", tools: [tool("test__board__read")] });
				const board = (read: boolean): KindToolsEntry => ({
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => (read ? [tool("read"), tool("list")] : [tool("list")]),
				});
				parts.plugins(pluginsOf(p));
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(board(true)) }));
				parts.plugins(new Map());
				parts.plugins(pluginsOf(p));
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(board(false)) }));
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(board(true)) }));
				assert.equal(reports("test__board__read (p)"), 2);
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
