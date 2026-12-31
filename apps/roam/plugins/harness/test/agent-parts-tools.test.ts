// Kind tool installation, namespace choice, and conflicts over tool names.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentTool } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-roam/v1/worker";
import { defined } from "../../../test/defined.ts";
import type { SessionObjects } from "../harness-part.ts";
import type { KindToolsEntry } from "../thing-tools.ts";
import {
	directTool,
	held,
	holdingOf,
	interfacesOf,
	kindToolsOf,
	OTHER_PAIR,
	partsFixture,
	partsOf,
	pluginsOf,
	tablesWith,
	tool,
} from "./parts-fixture.ts";

const suites: Promise<void>[] = [];
suites.push(
	describe("the kinds' tools (thingTools, workspaceTools)", async () => {
		const cases: Promise<void>[] = [];
		const guard = hook(ToolTask, { beforeTool: () => ({ block: "guarded" }) });

		cases.push(
			it("installs a kind with tools only from the first holding on: its agent form, the declaration's namespace and hooks", async (t) => {
				const { agentParts, registry, toolsOf } = await partsFixture(t);
				const parts = agentParts();
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards: lists of cards.",
					instructions: "Ids come from things.",
					tools: () => [tool("read"), tool("cast-vote")],
					hooks: [guard],
				};
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(entry) }));
				const installed = defined(registry.snapshot().extension("test.board"));
				assert.deepEqual(installed.namespace, {
					name: "test__board",
					description: "Boards: lists of cards.",
					instructions: "Ids come from things.",
				});
				assert.deepEqual(toolsOf("test.board"), ["test__board__read", "test__board__cast_vote"]);
				const [read] = defined(installed.tools);
				assert.deepEqual([defined(read).deferred, defined(read).callers], [true, ["tools"]]);
				// Nothing of the kind is held: its tools' hooks are installed all the same.
				assert.deepEqual(installed.hooks, [guard]);
			}),
		);

		cases.push(
			it("declares no namespace for a kind none of whose own tools are listed in it: elsewhere, or none at all (a gate)", async (t) => {
				const { agentParts, registry, toolsOf } = await partsFixture(t);
				const parts = agentParts();
				const kind = ids.kind("test.board");
				const elsewhere = { ...tool("read"), namespace: { name: "test__shelf", description: "Shelves." } };
				const declared = (tools: KindToolsEntry["tools"]): KindToolsEntry => ({
					kind,
					description: "Boards.",
					tools,
					hooks: [guard],
				});
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(declared(() => [elsewhere])) }));
				const listed = defined(registry.snapshot().extension(kind));
				assert.deepEqual(
					[listed.namespace, listed.hooks, toolsOf(kind)],
					[undefined, [guard], ["test__board__read"]],
				);
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(declared(() => [])) }));
				const gate = defined(registry.snapshot().extension(kind));
				assert.deepEqual([gate.namespace, gate.hooks], [undefined, [guard]]);
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(declared(() => [elsewhere, tool("vote")])) }));
				assert.equal(registry.snapshot().extension(kind)?.namespace?.description, "Boards.");
				// A part without the kind's own tools keeps its namespace while it has no tool yet: its tools may still come.
				parts.apply(
					holdingOf({ [kind]: [held("b1")] }),
					tablesWith({ parts: partsOf({ [kind]: () => ({ description: "Boards held." }) }) }),
				);
				assert.equal(registry.snapshot().extension(kind)?.namespace?.description, "Boards held.");
			}),
		);

		cases.push(
			it("merges a kind's part and its tools in one extension: the part's tools first, its hooks only while held", async (t) => {
				const { agentParts, names, registry, toolsOf } = await partsFixture(t);
				const parts = agentParts();
				const partHook = hook(ToolTask, { beforeTool: () => undefined });
				const peek = directTool("peek");
				const current: { description?: string } = {};
				const part = () => ({ tools: [peek], hooks: [partHook], description: current.description });
				const table = partsOf({ "test.board": part });
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => [tool("read")],
					hooks: [guard],
				};
				const tables = tablesWith({ parts: table, tools: kindToolsOf(entry) });
				parts.apply(holdingOf({}), tables);
				assert.deepEqual(toolsOf("test.board"), ["peek", "test__board__read"]);
				assert.deepEqual(registry.snapshot().extension("test.board")?.hooks, [guard]);
				assert.equal(registry.snapshot().extension("test.board")?.namespace?.description, "Boards.");
				parts.apply(holdingOf({ "test.board": [held("b1")] }), tables);
				assert.deepEqual(registry.snapshot().extension("test.board")?.hooks, [partHook, guard]);
				assert.deepEqual(names(), ["test.board"]);
				// A part that says what its namespace holds now (a set with every tool off) is heard before the declaration.
				current.description = "Settings only.";
				parts.apply(holdingOf({ "test.board": [held("b2")] }), tables);
				assert.equal(registry.snapshot().extension("test.board")?.namespace?.description, "Settings only.");
			}),
		);

		cases.push(
			it("leaves out a part's tool named as one of its kind's own, reported once, and keeps the others of both", async (t) => {
				const { agentParts, errors, toolsOf } = await partsFixture(t);
				const parts = agentParts();
				const named = (name: string) => ({ ...tool("x"), name: `test__board__${name}` });
				const [taken, other] = [named("read"), named("roll")];
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => [tool("read"), tool("switch")],
				};
				let withheld = false;
				const part = () => ({ tools: [taken, other], ...(withheld ? { kindTools: "withheld" as const } : {}) });
				const tables = tablesWith({ parts: partsOf({ "test.board": part }), tools: kindToolsOf(entry) });
				parts.apply(holdingOf({ "test.board": [held("b1")] }), tables);
				assert.deepEqual(toolsOf("test.board"), ["test__board__roll", "test__board__read", "test__board__switch"]);
				const told = errors.map(String).filter((line) => line.includes("is taken by"));
				assert.equal(told.length, 1);
				assert.match(defined(told[0]), /the tool name test__board__read is taken by the set's own read tool/);
				// With the kind's own withheld the name stays theirs: no tool changes its meaning with a switch.
				withheld = true;
				parts.apply(holdingOf({ "test.board": [held("b2")] }), tables);
				assert.deepEqual(toolsOf("test.board"), ["test__board__roll"]);
				assert.equal(errors.map(String).filter((line) => line.includes("is taken by")).length, 1, "told once");
			}),
		);

		cases.push(
			it("builds a kind's tools once per declaration and objects: an unchanged apply installs nothing", async (t) => {
				const { agentParts, counts, registry } = await partsFixture(t);
				const parts = agentParts();
				let built = 0;
				const seen: SessionObjects[] = [];
				const declare = (): KindToolsEntry => ({
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: (objects) => {
						built++;
						seen.push(objects);
						return [tool("read")];
					},
				});
				const tables = tablesWith({ tools: kindToolsOf(declare()), parts: partsOf({ "test.board": () => ({}) }) });
				parts.apply(holdingOf({}), tables);
				const installed = registry.snapshot().extension("test.board");
				counts.publications = 0;
				// The kind's part given again (its things changed): its tools are not built again.
				parts.apply(holdingOf({ "test.board": [held("x")] }), tables);
				assert.deepEqual([built, counts.publications], [1, 0]);
				assert.equal(registry.snapshot().extension("test.board"), installed);
				// A new pair (the holding's plugin reloaded): new objects, built again.
				parts.apply({ ...OTHER_PAIR, things: new Map() }, tables);
				assert.equal(built, 2);
				assert.notEqual(seen[0], seen[1]);
				assert.deepEqual([defined(seen[1]).here, defined(seen[1]).agent], [OTHER_PAIR.here, OTHER_PAIR.agent]);
				// A new declaration (the kind's plugin reloaded): built again.
				parts.apply({ ...OTHER_PAIR, things: new Map() }, tablesWith({ tools: kindToolsOf(declare()) }));
				assert.equal(built, 3);
			}),
		);

		cases.push(
			it("gives a kind whose tools throw none of its own, reported once; its part's tools and the hooks stay", async (t) => {
				const { agentParts, errors, registry, toolsOf } = await partsFixture(t);
				const parts = agentParts();
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => {
						throw new Error("tools broke");
					},
					hooks: [guard],
				};
				const table = partsOf({ "test.board": () => ({ tools: [directTool("peek")] }) });
				parts.apply(holdingOf({}), tablesWith({ parts: table, tools: kindToolsOf(entry) }));
				parts.apply(holdingOf({ x: [] }), tablesWith({ parts: table, tools: kindToolsOf(entry) }));
				assert.deepEqual(toolsOf("test.board"), ["peek"]);
				assert.deepEqual(registry.snapshot().extension("test.board")?.hooks, [guard]);
				assert.equal(errors.filter((line) => line.includes("tools broke")).length, 1);
			}),
		);

		cases.push(
			it("leaves out each tool whose name fails a check, reported once; direct tools keep their names", async (t) => {
				const { agentParts, errors, toolsOf } = await partsFixture(t);
				const parts = agentParts({}, pluginsOf(defineExtension({ name: "p", tools: [tool("p-x"), tool("p_ok")] })));
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => [tool("Read"), tool("cast_vote"), tool("read")],
				};
				const table = partsOf({
					"test.board": () => ({
						tools: [
							tool(agentTool("test.board", "list")),
							tool("test__board__a-b"),
							tool(agentTool("test.other", "list")),
							tool("board_list"),
							directTool("bash"),
						],
					}),
				});
				parts.apply(holdingOf({}), tablesWith({ parts: table, tools: kindToolsOf(entry) }));
				parts.apply(holdingOf({ x: [] }), tablesWith({ parts: table, tools: kindToolsOf(entry) }));
				assert.deepEqual(toolsOf("test.board"), ["test__board__list", "bash", "test__board__read"]);
				assert.deepEqual(toolsOf("p"), ["p_ok"]);
				for (const left of ["Read", "cast_vote", "test__board__a-b", "test__other__list", "board_list", "p-x"]) {
					assert.equal(errors.filter((line) => line.includes(`${left} `)).length, 1, left);
				}
			}),
		);

		cases.push(
			it("keeps a tool name with the first extension that brings it; a later one goes without it until the first lets go", async (t) => {
				const { agentParts, errors, toolsOf } = await partsFixture(t);
				const parts = agentParts({}, pluginsOf(defineExtension({ name: "p", tools: [tool("test__board__read")] })));
				const entry: KindToolsEntry = {
					kind: ids.kind("test.board"),
					description: "Boards.",
					tools: () => [tool("read"), tool("list")],
				};
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(entry) }));
				assert.deepEqual(toolsOf("p"), ["test__board__read"]);
				assert.deepEqual(toolsOf("test.board"), ["test__board__list"], "the kind goes without the tool p owns");
				assert.ok(errors.some((line) => line.includes("test__board__read (p)")));
				// Two plugins' parts over one interface giving one tool: the first slot keeps it.
				const both = (plugins: readonly string[]) =>
					interfacesOf({
						"test.provider": Object.fromEntries(
							plugins.map((plugin) => [plugin, () => ({ tools: [tool(agentTool("test.provider", "models"))] })]),
						),
					});
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(entry), interfaces: both(["a", "b"]) }));
				assert.deepEqual(
					[toolsOf("test.provider@a"), toolsOf("test.provider@b")],
					[["test__provider__models"], []],
				);
				parts.apply(holdingOf({}), tablesWith({ tools: kindToolsOf(entry), interfaces: both(["b"]) }));
				assert.deepEqual(toolsOf("test.provider@b"), ["test__provider__models"]);
				// The always-installed one goes: the kind gets its tool.
				parts.plugins(new Map());
				assert.deepEqual(toolsOf("test.board"), ["test__board__read", "test__board__list"]);
			}),
		);

		cases.push(
			it("names every slot of an interface after it, with its owner plugin's part's description", async (t) => {
				const { agentParts, registry } = await partsFixture(t);
				const parts = agentParts();
				const interfaces = interfacesOf({
					"test.provider": { a: () => ({ description: "Ignored." }), b: () => ({ description: "Providers." }) },
				});
				parts.apply(holdingOf({}), tablesWith({ interfaces }));
				// Owners not known yet: no namespace.
				assert.equal(registry.snapshot().extension("test.provider@a")?.namespace, undefined);
				parts.apply(holdingOf({}), tablesWith({ interfaces, owners: { "test.provider": { plugin: "b" } } }));
				for (const slot of ["test.provider@a", "test.provider@b"]) {
					assert.deepEqual(
						registry.snapshot().extension(slot)?.namespace,
						{ name: "test__provider", description: "Providers." },
						"every slot takes the owner's description",
					);
				}
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("tool claims across a reload, cost, late namespaces", async () => {
		const cases: Promise<void>[] = [];
		const owns = (name: string) => defineExtension({ name, tools: [directTool("run")] });

		cases.push(
			it("gives a freed tool name to the first claimant though it is replaced in place in the same reload", async (t) => {
				const { agentParts, toolsOf } = await partsFixture(t);
				const parts = agentParts({}, pluginsOf(owns("original"), owns("middle")));
				assert.deepEqual([toolsOf("original"), toolsOf("middle")], [["run"], []]);
				// One facet reload: `original` renamed `newcomer`; `middle` a new extension object under its name.
				parts.plugins(pluginsOf(owns("newcomer"), owns("middle")));
				assert.deepEqual([toolsOf("middle"), toolsOf("newcomer")], [["run"], []]);
			}),
		);

		cases.push(
			it("gives a freed tool name to an earlier claimant replaced in place before a later one left unchanged", async (t) => {
				const { agentParts, toolsOf } = await partsFixture(t);
				const youngest = owns("youngest");
				const parts = agentParts({}, pluginsOf(owns("original"), owns("middle"), youngest));
				assert.deepEqual([toolsOf("original"), toolsOf("middle"), toolsOf("youngest")], [["run"], [], []]);
				parts.plugins(pluginsOf(owns("middle"), youngest));
				assert.deepEqual([toolsOf("middle"), toolsOf("youngest")], [["run"], []]);
			}),
		);

		cases.push(
			it("reads no element of a kept interface slot's tools when another slot asks to be given again", async (t) => {
				const { agentParts, counts } = await partsFixture(t);
				let reads = 0;
				let refresh!: () => void;
				const tools = new Proxy(
					Array.from({ length: 128 }, (_, i) => tool(agentTool("test.provider", `read-${i}`))),
					{
						get(array, key, receiver): unknown {
							if (typeof key === "string" && /^\d+$/.test(key)) {
								reads++;
							}
							return Reflect.get(array, key, receiver);
						},
					},
				);
				const parts = agentParts();
				const table = partsOf({
					"test.other": () => ({
						again: (asked) => {
							refresh = asked;
							return () => {};
						},
					}),
				});
				const interfaces = interfacesOf({ "test.provider": { p: () => ({ description: "Provider.", tools }) } });
				parts.apply(
					holdingOf({}),
					tablesWith({ parts: table, interfaces, owners: { "test.provider": { plugin: "p" } } }),
				);
				reads = 0;
				counts.publications = 0;
				refresh();
				assert.deepEqual({ publications: counts.publications, reads }, { publications: 0, reads: 0 });
			}),
		);

		cases.push(
			it("reports an interface slot's tools with no namespace once its owner is known, not before", async (t) => {
				const { agentParts, errors } = await partsFixture(t);
				const parts = agentParts();
				const interfaces = interfacesOf({
					"test.provider": { p: () => ({ tools: [tool(agentTool("test.provider", "models"))] }) },
				});
				const holding = holdingOf({});
				const reported = () =>
					errors.filter((line) => line.includes("tools behind code mode with no namespace")).length;
				parts.apply(holding, tablesWith({ interfaces }));
				assert.equal(reported(), 0, "the owner unknown: nothing to say yet");
				parts.apply(holding, tablesWith({ interfaces, owners: { "test.provider": { plugin: "p" } } }));
				assert.equal(reported(), 1);
			}),
		);
		await Promise.all(cases);
	}),
);

suites.push(
	describe("tool ownership and refresh work", async () => {
		const cases: Promise<void>[] = [];
		cases.push(
			it("gives a freed tool name to the extension already waiting for it before a newcomer", async (t) => {
				const { agentParts, toolsOf } = await partsFixture(t);
				const owns = (name: string) => defineExtension({ name, tools: [directTool("run")] });
				const parts = agentParts({}, pluginsOf(owns("original")));
				parts.apply(
					holdingOf({}),
					tablesWith({ parts: partsOf({ "test.middle": () => ({ tools: [directTool("run")] }) }) }),
				);
				assert.deepEqual(toolsOf("test.middle"), []);
				// The plugin giving `original` reloads with an extension of another name, bringing the same tool.
				parts.plugins(pluginsOf(owns("newcomer")));
				assert.deepEqual([toolsOf("test.middle"), toolsOf("newcomer")], [["run"], []]);
			}),
		);

		cases.push(
			it("checks no unchanged slot's tool names again when another slot asks to be given again", async (t) => {
				const { agentParts, counts } = await partsFixture(t);
				let reads = 0;
				let refresh!: () => void;
				const tools = Array.from({ length: 128 }, (_, i) => {
					const name = agentTool("test.board", `read-${i}`);
					return {
						...tool(name),
						get name() {
							reads++;
							return name;
						},
					};
				});
				const parts = agentParts();
				parts.apply(
					holdingOf({}),
					tablesWith({
						parts: partsOf({
							"test.board": () => ({ description: "Board.", tools }),
							"test.other": () => ({
								again: (asked) => {
									refresh = asked;
									return () => {};
								},
							}),
						}),
					}),
				);
				reads = 0;
				counts.publications = 0;
				refresh();
				assert.deepEqual({ publications: counts.publications, reads }, { publications: 0, reads: 0 });
			}),
		);
		await Promise.all(cases);
	}),
);

await Promise.all(suites);
