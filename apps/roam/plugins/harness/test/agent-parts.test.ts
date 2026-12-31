// Part and extension registration, install order, interface slots, and hooks held with a kind.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentTool, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { defineExtension, fauxProvider, hook, ToolTask } from "@earendil-works/pi-roam/v1/worker";
import { obj } from "@earendil-works/pi-schema";
import { collected } from "../../../test/until.ts";
import type { InterfaceParts } from "../agent-parts.ts";
import type { HarnessPart, HeldThing } from "../harness-part.ts";
import { defineTool } from "../harness-part.ts";
import { interfaceSlot } from "../thing-harness.ts";
import {
	CHOSEN,
	directTool,
	held,
	holdingOf,
	interfacesOf,
	NO_INTERFACES,
	partsFixture,
	partsOf,
	pluginsOf,
	task,
	tool,
} from "./parts-fixture.ts";

describe("the kinds' extensions", () => {
	it("installs a part's extension under its kind's name, also with nothing held, with its namespace and tasks", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const run = task("test.board.sweep");
		const seen: (readonly HeldThing[])[] = [];
		parts.apply(
			holdingOf({}),
			tablesOf(
				partsOf({
					"test.board": (things) => {
						seen.push(things);
						return { description: "Boards.", tasks: [run] };
					},
				}),
				NO_INTERFACES,
			),
		);
		assert.deepEqual(seen, [[]]);
		const installed = registry.snapshot().extension("test.board");
		assert.deepEqual(installed?.namespace, { name: "test__board", description: "Boards." });
		assert.deepEqual(installed?.tasks, [run]);
		assert.deepEqual(installed?.tools, undefined);
	});

	it("replaces only the kind whose held things changed, in place, keeping its position; the others not called", async (t) => {
		const { agentParts, counts, names, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const calls: string[] = [];
		const part = (kind: string) => (things: readonly HeldThing[]) => {
			calls.push(kind);
			return { tools: things.map(({ thing }) => directTool(`${kind}_${thing}`)) };
		};
		const table = partsOf({ a: part("a"), b: part("b"), c: part("c") });
		// The holding keeps an unchanged kind's array: the same arrays for a and c.
		const [a, c] = [[], []];
		parts.apply(holdingOf({ a, b: [held("one")], c }), tablesOf(table, NO_INTERFACES));
		const [beforeA, beforeC] = [registry.snapshot().extension("a"), registry.snapshot().extension("c")];
		calls.length = 0;
		counts.publications = 0;
		parts.apply(holdingOf({ a, b: [held("one"), held("two")], c }), tablesOf(table, NO_INTERFACES));
		assert.deepEqual(calls, ["b"]);
		assert.equal(counts.publications, 1);
		assert.deepEqual(names(), ["a", "b", "c"]);
		assert.equal(registry.snapshot().extension("a"), beforeA);
		assert.equal(registry.snapshot().extension("c"), beforeC);
		assert.deepEqual(
			registry
				.snapshot()
				.extension("b")
				?.tools?.map(({ name }) => name),
			["b_one", "b_two"],
		);
	});

	it("changes nothing for the same holding and parts, and installs no new object for an equal result", async (t) => {
		const { agentParts, counts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const same = directTool("same");
		const table = partsOf({ a: () => ({ tools: [same] }) });
		parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
		const installed = registry.snapshot().extension("a");
		counts.publications = 0;
		parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
		assert.equal(counts.publications, 0);
		assert.equal(registry.snapshot().extension("a"), installed);
	});

	it("keeps the extension for an equivalent prompt: the same sections in a new list, no prompt and an empty list", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const section = { key: "hello", render: () => "" };
		const prompts: HarnessPart["prompt"][] = [[section], [section], undefined, [], undefined];
		let i = 0;
		const table = partsOf({ a: () => ({ prompt: prompts[i] }) });
		parts.apply(holdingOf({ a: [held("0")] }), tablesOf(table, NO_INTERFACES));
		const first = registry.snapshot().extension("a");
		parts.apply(holdingOf({ a: [held(String(++i))] }), tablesOf(table, NO_INTERFACES));
		assert.equal(registry.snapshot().extension("a"), first);
		parts.apply(holdingOf({ a: [held(String(++i))] }), tablesOf(table, NO_INTERFACES));
		const none = registry.snapshot().extension("a");
		assert.notEqual(none, first);
		for (i = 3; i < 5; i++) parts.apply(holdingOf({ a: [held(String(i))] }), tablesOf(table, NO_INTERFACES));
		assert.equal(registry.snapshot().extension("a"), none);
	});

	it("appends a kind registered later and uninstalls one whose part is gone", async (t) => {
		const { agentParts, names, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		parts.apply(holdingOf({}), tablesOf(partsOf({ a: () => ({}), b: () => ({}) }), NO_INTERFACES));
		parts.apply(holdingOf({}), tablesOf(partsOf({ b: () => ({}), c: () => ({}), a: () => ({}) }), NO_INTERFACES));
		assert.deepEqual(names(), ["a", "b", "c"]);
		parts.apply(holdingOf({}), tablesOf(partsOf({ c: () => ({}) }), NO_INTERFACES));
		assert.deepEqual(names(), ["c"]);
	});

	it("leaves a kind out when Durable refuses its extension, and reports it once", async (t) => {
		const { agentParts, errors, names, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const shared = task("test.shared");
		const ok = { a: () => ({ tasks: [shared] }), b: () => ({}) };
		parts.apply(holdingOf({}), tablesOf(partsOf(ok), NO_INTERFACES));
		// b's new extension takes a's task name: refused; b was installed before and is left out now.
		const refusing = { ...ok, b: () => ({ tasks: [task("test.shared")] }) };
		parts.apply(holdingOf({ b: [held("x")] }), tablesOf(partsOf(refusing), NO_INTERFACES));
		parts.apply(holdingOf({ b: [held("y")] }), tablesOf(partsOf(refusing), NO_INTERFACES));
		assert.deepEqual(names(), ["a"]);
		assert.equal(errors.filter((line) => String(line).includes("b:")).length, 1);
	});

	it("gives a kind whose part throws nothing, reported, and keeps the others", async (t) => {
		const { agentParts, errors, names, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const table = (fail: boolean) =>
			partsOf({
				a: () => ({}),
				b: () => {
					if (fail) throw new Error("broken part");
					return {};
				},
			});
		parts.apply(holdingOf({}), tablesOf(table(false), NO_INTERFACES));
		parts.apply(holdingOf({ b: [held("x")] }), tablesOf(table(true), NO_INTERFACES));
		assert.deepEqual(names(), ["a"]);
		assert.ok(errors.some((line) => String(line).includes("broken part")));
	});

	it("reports a part that stays broken once, and again when it breaks after working in between", async (t) => {
		const { agentParts, errors, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const table = (fail: boolean) =>
			partsOf({
				b: () => {
					if (fail) throw new Error("broken part");
					return {};
				},
			});
		const reports = () => errors.filter((line) => String(line).includes("broken part")).length;
		parts.apply(holdingOf({ b: [held("1")] }), tablesOf(table(true), NO_INTERFACES));
		parts.apply(holdingOf({ b: [held("2")] }), tablesOf(table(true), NO_INTERFACES));
		assert.equal(reports(), 1, "broken twice in a row: once");
		parts.apply(holdingOf({ b: [held("3")] }), tablesOf(table(false), NO_INTERFACES));
		parts.apply(holdingOf({ b: [held("4")] }), tablesOf(table(true), NO_INTERFACES));
		assert.equal(reports(), 2, "broken again after working: reported again");
	});

	it("installs code mode's slot, the always-installed ones, the kinds, and image fitting last", async (t) => {
		const { agentParts, counts, names, registry, tablesOf } = await partsFixture(t);
		const fit = defineExtension({ name: "fit-images" });
		const parts = agentParts(
			{ before: [defineExtension({ name: "codemode" })], after: [fit] },
			pluginsOf(defineExtension({ name: "dispatcher" })),
		);
		assert.deepEqual(names(), ["codemode", "dispatcher", "fit-images"]);
		assert.equal(counts.publications, 3, "one publication per extension at open");
		parts.apply(holdingOf({}), tablesOf(partsOf({ a: () => ({}) }), NO_INTERFACES));
		assert.deepEqual(names(), ["codemode", "dispatcher", "a", "fit-images"], "fit-images moved behind the kind");
		// An always-installed extension contributed later appends, and image fitting moves back behind it.
		parts.plugins(pluginsOf(defineExtension({ name: "dispatcher" }), defineExtension({ name: "late" })));
		assert.deepEqual(names(), ["codemode", "dispatcher", "a", "late", "fit-images"]);
		assert.equal(registry.snapshot().extension("fit-images"), fit);
	});

	it("moves image fitting only when a name is appended: a kind replaced in place moves nothing", async (t) => {
		const { agentParts, counts, names, tablesOf } = await partsFixture(t);
		const parts = agentParts({ after: [defineExtension({ name: "fit-images" })] });
		const table = partsOf({ a: (things) => ({ tools: things.map(({ thing }) => directTool(`a_${thing}`)) }) });
		parts.apply(holdingOf({}), tablesOf(table, NO_INTERFACES));
		counts.publications = 0;
		parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
		assert.equal(counts.publications, 1, "one publication for a replacement");
		assert.deepEqual(names(), ["a", "fit-images"]);
	});
});

describe("a kind's hooks", () => {
	const guard = hook(ToolTask, { beforeTool: () => ({ block: "guarded" }) });
	const GUARD = [guard];

	it("installs a kind's hooks only while one of its things is held; letting the last go removes them", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const table = partsOf({ a: () => ({ hooks: GUARD }) });
		parts.apply(holdingOf({}), tablesOf(table, NO_INTERFACES));
		assert.deepEqual(registry.snapshot().extension("a")?.hooks, undefined, "no hooks with nothing held");
		parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
		assert.deepEqual(registry.snapshot().extension("a")?.hooks, GUARD, "the hooks while held");
		parts.apply(holdingOf({ a: [] }), tablesOf(table, NO_INTERFACES));
		assert.deepEqual(registry.snapshot().extension("a")?.hooks, undefined, "no hooks once let go");
	});

	it("installs nothing again for the same hook objects; new hooks replace in place, keeping the place", async (t) => {
		const { agentParts, counts, names, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const table = partsOf({ a: () => ({ hooks: GUARD }), b: () => ({}) });
		parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
		const installed = registry.snapshot().extension("a");
		counts.publications = 0;
		parts.apply(holdingOf({ a: [held("x"), held("y")] }), tablesOf(table, NO_INTERFACES));
		assert.equal(counts.publications, 0, "the same hooks reinstall nothing");
		assert.equal(registry.snapshot().extension("a"), installed);
		// A reload: a new part function with new hook objects.
		const other = [hook(ToolTask, { beforeTool: () => undefined })];
		parts.apply(
			holdingOf({ a: [held("x")] }),
			tablesOf(partsOf({ a: () => ({ hooks: other }), b: () => ({}) }), NO_INTERFACES),
		);
		assert.equal(counts.publications, 1);
		assert.deepEqual(registry.snapshot().extension("a")?.hooks, other, "the new hooks replace the old");
		assert.deepEqual(names(), ["a", "b"]);
	});

	it("gives an interface-wide part's hooks only while one of its things is held", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const interfaces: InterfaceParts = new Map([
			[
				"test.machine",
				[
					{
						value: {
							interface: { name: ids.kind("test.machine"), version: 1, fingerprint: "f" },
							part: () => ({ hooks: GUARD }),
						},
						plugin: "p",
					},
				],
			],
		]);
		const box = { thing: "x", kind: "test.box", implements: "test.machine", depth: 0 } as unknown as HeldThing;
		parts.apply(holdingOf({}), tablesOf(new Map(), interfaces));
		assert.deepEqual(registry.snapshot().extension("test.machine@p")?.hooks, undefined, "none with nothing held");
		// The holding lists the part's things at its slot.
		parts.apply(holdingOf({ [interfaceSlot("test.machine", "p")]: [box] }), tablesOf(new Map(), interfaces));
		assert.deepEqual(registry.snapshot().extension("test.machine@p")?.hooks, GUARD, "the hooks while held");
	});

	it("keeps the hooks while an effect holds the new tasks back, and once every task is installed", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const ran = Promise.withResolvers<void>();
		const table = partsOf({ a: () => ({ hooks: GUARD, tasks: [task("test.new")], effect: () => ran.promise }) });
		parts.apply(holdingOf({ a: [held("x")] }), tablesOf(table, NO_INTERFACES));
		assert.deepEqual(registry.snapshot().extension("a")?.tasks, []);
		assert.deepEqual(registry.snapshot().extension("a")?.hooks, GUARD, "the hooks while the effect runs");
		ran.resolve();
		await parts.ready(context, () => CHOSEN);
		assert.equal(registry.snapshot().extension("a")?.tasks?.length, 1);
		assert.deepEqual(registry.snapshot().extension("a")?.hooks, GUARD, "the hooks once every task is installed");
	});
});

describe("the always-installed extensions", () => {
	it("replaces a new object of a name in place, appends a new name, uninstalls one gone, leaves a refused one out", async (t) => {
		const { agentParts, errors, names, registry } = await partsFixture(t);
		const parts = agentParts();
		const one = defineExtension({ name: "one", tasks: [task("test.one")] });
		parts.plugins(pluginsOf(one, defineExtension({ name: "two" })));
		const again = defineExtension({ name: "one" });
		parts.plugins(pluginsOf(again, defineExtension({ name: "two" }), defineExtension({ name: "three" })));
		assert.deepEqual(names(), ["one", "two", "three"]);
		assert.equal(registry.snapshot().extension("one"), again);
		parts.plugins(pluginsOf(again, defineExtension({ name: "bad", tasks: [task("pi.generation")] })));
		assert.deepEqual(names(), ["one"]);
		assert.ok(errors.some((line) => String(line).includes("plugin bad")));
	});
});

describe("one owner per name, departures before arrivals", () => {
	it("keeps a task that moves to a renamed kind in one change (the old kind leaves first)", async (t) => {
		const { agentParts, errors, names, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const sweep = task("test.sweep");
		parts.apply(holdingOf({}), tablesOf(partsOf({ "test.old": () => ({ tasks: [sweep] }) }), NO_INTERFACES));
		parts.apply(holdingOf({}), tablesOf(partsOf({ "test.new": () => ({ tasks: [sweep] }) }), NO_INTERFACES));
		assert.deepEqual(names(), ["test.new"]);
		assert.deepEqual(errors, []);
	});

	it("installs a task moving between two kinds in one change, whichever comes first", async (t) => {
		const { agentParts, errors, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const moving = task("test.moving");
		const table = (owner: "a" | "b") =>
			partsOf({
				b: () => ({ tasks: owner === "b" ? [moving] : [] }),
				a: () => ({ tasks: owner === "a" ? [moving] : [] }),
			});
		parts.apply(holdingOf({}), tablesOf(table("a"), NO_INTERFACES));
		parts.apply(holdingOf({ a: [held("x")], b: [held("x")] }), tablesOf(table("b"), NO_INTERFACES));
		assert.deepEqual(registry.snapshot().extension("b")?.tasks, [moving]);
		assert.deepEqual(registry.snapshot().extension("a")?.tasks, []);
		assert.deepEqual(errors, []);
	});

	it("installs a refused kind once what blocked it leaves, without calling it again", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const shared = task("test.shared");
		const calls: string[] = [];
		const b = (): HarnessPart => {
			calls.push("b");
			return { tasks: [shared] };
		};
		const table = (aHas: boolean) => partsOf({ a: () => ({ tasks: aHas ? [shared] : [] }), b });
		const things = [held("b")];
		parts.apply(holdingOf({ b: things }), tablesOf(table(true), NO_INTERFACES));
		assert.equal(registry.snapshot().extension("b"), undefined);
		parts.apply(holdingOf({ a: [held("x")], b: things }), tablesOf(table(false), NO_INTERFACES));
		assert.deepEqual(calls, ["b"]);
		assert.deepEqual(registry.snapshot().extension("b")?.tasks, [shared]);
	});

	it("refuses an always-installed extension named like a kind, and its removal leaves the kind", async (t) => {
		const { agentParts, errors, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		parts.apply(
			holdingOf({}),
			tablesOf(partsOf({ "test.a": () => ({ tasks: [task("test.a.sweep")] }) }), NO_INTERFACES),
		);
		const kinds = registry.snapshot().extension("test.a");
		parts.plugins(pluginsOf(defineExtension({ name: "test.a" })));
		assert.equal(registry.snapshot().extension("test.a"), kinds);
		assert.ok(errors.some((line) => String(line).includes("plugin test.a")));
		parts.plugins(pluginsOf());
		assert.equal(registry.snapshot().extension("test.a"), kinds);
		// The kind still owns its name: the plugin's extension, given again, waits again.
		parts.plugins(pluginsOf(defineExtension({ name: "test.a" })));
		assert.equal(registry.snapshot().extension("test.a"), kinds);
	});

	it("never lets another source replace or uninstall the harness's own extension", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const fit = defineExtension({ name: "fit-images" });
		const parts = agentParts({ after: [fit] }, pluginsOf(defineExtension({ name: "fit-images", tasks: [] })));
		assert.equal(registry.snapshot().extension("fit-images"), fit);
		parts.plugins(pluginsOf());
		parts.apply(holdingOf({}), tablesOf(partsOf({ "fit-images": () => ({}) }), NO_INTERFACES));
		parts.apply(holdingOf({}), tablesOf(partsOf({}), NO_INTERFACES));
		assert.equal(registry.snapshot().extension("fit-images"), fit);
	});

	it("gives a name back to the waiting source once its owner leaves", async (t) => {
		const { agentParts, registry, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		parts.apply(holdingOf({}), tablesOf(partsOf({ shared: () => ({}) }), NO_INTERFACES));
		const plugin = defineExtension({ name: "shared" });
		parts.plugins(pluginsOf(plugin));
		assert.notEqual(registry.snapshot().extension("shared"), plugin);
		parts.apply(holdingOf({}), tablesOf(partsOf({}), NO_INTERFACES));
		assert.equal(registry.snapshot().extension("shared"), plugin);
	});

	it("installs an always-installed extension's tools as a part's, one installed object per contribution", async (t) => {
		const { agentParts, counts, registry } = await partsFixture(t);
		const direct = defineTool({
			name: "p_direct",
			description: "Direct.",
			parameters: obj({}),
			direct: true,
			execute: async () => ({ output: [] }),
		});
		const plugin = defineExtension({ name: "p", tools: [tool("p_hidden"), direct] });
		const parts = agentParts({}, pluginsOf(plugin));
		const installed = registry.snapshot().extension("p")!;
		const [hidden, offered] = installed.tools!;
		assert.deepEqual([hidden!.deferred, hidden!.callers], [true, ["tools"]]);
		const { execute, ...offeredFields } = offered!;
		const { execute: original, ...directFields } = direct;
		assert.notEqual(execute, original, "the harness binds the invocation when the tool executes");
		assert.deepEqual(offeredFields, directFields);
		// The same contribution again: the same installed object, nothing published (Installs compares by identity).
		counts.publications = 0;
		parts.plugins(pluginsOf(plugin));
		assert.equal(counts.publications, 0);
		assert.equal(registry.snapshot().extension("p"), installed);
	});

	it("lets go of an always-installed extension's installed object once it is no longer contributed", async (t) => {
		const { agentParts, registry } = await partsFixture(t);
		const parts = agentParts();
		const installed = (() => {
			parts.plugins(pluginsOf(defineExtension({ name: "p", tools: [tool("p_hidden")] })));
			return new WeakRef(registry.snapshot().extension("p")!);
		})();
		parts.plugins(pluginsOf());
		assert.ok(await collected([installed]));
	});
});

describe("interface-wide parts", () => {
	/** A held thing of `kind` implementing `face`, linked `depth` above. */
	const implementing = (thing: string, kind: string, face: string, depth = 0): HeldThing =>
		({ thing, kind, implements: face, depth }) as unknown as HeldThing;
	/** The interface parts table: per interface name, each plugin's part. */
	it("gives each plugin's part the things the holding lists at its slot, not a kind's list", async (t) => {
		const { agentParts, names, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const seen: string[][] = [];
		const watching = (things: readonly Pick<HeldThing, "thing">[]) => {
			seen.push(things.map(({ thing }) => thing));
			return { description: "Models." };
		};
		const slot = interfaceSlot("test.provider", "test-models");
		parts.apply(
			holdingOf({
				// The kinds' lists (their own parts' things) and the slot's: the things implementing the interface, of
				// every kind, at the binding the holding selected for this part, nearest last.
				"test.anthropic": [implementing("b", "test.anthropic", "test.provider", 1)],
				"test.box": [implementing("x", "test.box", "test.machine")],
				[slot]: [
					implementing("a", "test.openai", "test.provider", 1),
					implementing("b", "test.anthropic", "test.provider", 1),
					implementing("c", "test.anthropic", "test.provider"),
				],
			}),
			tablesOf(new Map(), interfacesOf({ "test.provider": { "test-models": watching } })),
		);
		assert.deepEqual(seen, [["a", "b", "c"]]);
		assert.deepEqual(names(), ["test.provider@test-models"]);
	});

	it("applies every plugin's part for one interface, each under its own name, also with nothing held", async (t) => {
		const { agentParts, names, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		parts.apply(
			holdingOf({}),
			tablesOf(
				new Map(),
				interfacesOf({
					"test.provider": {
						one: () => ({ tools: [tool(agentTool("test.provider", "one"))] }),
						two: () => ({ tools: [tool(agentTool("test.provider", "two"))] }),
					},
				}),
			),
		);
		assert.deepEqual(names(), ["test.provider@one", "test.provider@two"]);
	});

	it("calls the part again only when its slot's list changes, not when a kind's does", async (t) => {
		const { agentParts, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		let calls = 0;
		const table = interfacesOf({
			"test.provider": {
				p: () => {
					calls++;
					return {};
				},
			},
		});
		const slot = interfaceSlot("test.provider", "p");
		// The holding keeps a slot's array while its things stay the same.
		const listed = [implementing("a", "test.anthropic", "test.provider")];
		parts.apply(holdingOf({ [slot]: listed }), tablesOf(new Map(), table));
		parts.apply(
			holdingOf({ [slot]: listed, "test.box": [implementing("x", "test.box", "")] }),
			tablesOf(new Map(), table),
		);
		assert.equal(calls, 1);
		parts.apply(
			holdingOf({ [slot]: [...listed, implementing("b", "test.anthropic", "test.provider")] }),
			tablesOf(new Map(), table),
		);
		assert.equal(calls, 2);
	});

	it("composes the providers an interface part gives, and drops them with its plugin's part", async (t) => {
		const { agentParts, names, tablesOf } = await partsFixture(t);
		const parts = agentParts();
		const one = fauxProvider({ provider: "thing-1" });
		parts.apply(
			holdingOf({}),
			tablesOf(new Map(), interfacesOf({ "test.provider": { p: () => ({ providers: [one.provider] }) } })),
		);
		assert.equal(parts.models.getProvider("thing-1"), one.provider);
		parts.apply(holdingOf({}), tablesOf(new Map(), new Map()));
		assert.deepEqual(parts.models.getProviders(), []);
		assert.deepEqual(names(), []);
	});
});
