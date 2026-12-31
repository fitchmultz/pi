// Case-local AgentParts state, holding builders, and registry assertions.

import type { TestContext } from "node:test";
import { Harness, MemoryStorage, type Registry, type Task } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context, plugin, type TableItem } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { createModels, createRegistry, defineTask, type Extension } from "@earendil-works/pi-roam/v1/worker";
import { obj } from "@earendil-works/pi-schema";
import { atEnd } from "../../../test/case-end.ts";
import {
	AgentParts,
	type InterfaceParts,
	type KindToolsTable,
	type Parts,
	type Plugins,
	type Tables,
} from "../agent-parts.ts";
import type { Holding } from "../contract.worker.ts";
import { effectsOf } from "../effects.ts";
import { type CodeModeTool, type DirectTool, defineTool, type HeldThing } from "../harness-part.ts";
import type { Own } from "../installs.ts";
import type { InterfaceHarness, KindPart } from "../thing-harness.ts";
import type { KindToolsEntry } from "../thing-tools.ts";
import { heldId, pairStates } from "./world.ts";

export const testNames = plugin("test");

/** A live reference's state, as the agent parts read it. */
export const LIVE = { value: { kind: "live" } };

/**
 * The session's objects the holdings here carry: the agent parts read only their states (the harness gives parts real
 * ones, only while both are live: `runtime.test.ts`), and compare them by identity.
 */
export const PAIR = pairStates(LIVE, LIVE);

/** A tool named `name` (behind code mode by default: it declares a schema). */
export const tool = (name: string): CodeModeTool =>
	defineTool({
		name,
		description: name,
		parameters: obj({}),
		structuredOutputSchema: obj({}),
		execute: async () => ({ output: [], structuredOutput: {} }),
	});

/** A direct tool named `name` (a kind's name with no agent form keeps no tool behind code mode: `tool-names.ts`). */
export const directTool = (name: string): DirectTool =>
	defineTool({
		name,
		description: name,
		parameters: obj({}),
		direct: true,
		execute: async () => ({ output: [] }),
	});

/** A task named `name` that never runs here. */
export const task = (name: string): Task<null, { phase: "run" }, null, object> =>
	defineTask<null, { phase: "run" }, null>({
		name,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: { run: async () => {} },
		abort: async () => {},
	});

/** A held thing of `kind` (the parts here read only its id). */
export const held = heldId;

/** The session's settings the readiness is asked with (one value throughout, unless a case changes it). */
export const CHOSEN = Symbol("the settings");

/** No interface-wide parts. */
export const NO_INTERFACES: InterfaceParts = new Map();

/**
 * The parts table with `parts` by kind name (`test.a`, or a bare `a`: the harness reads no kind's info), each from
 * plugin `test`.
 */
export const partsOf = (parts: Record<string, KindPart>): Parts =>
	new Map(
		Object.entries(parts).map(([kind, part]) => [
			kind,
			{
				value: {
					kind: ids.kind(kind),
					info: testNames.thing(kind.replace(/^test\./, ""), { version: 1, ticks: {} }).info,
					part,
				},
				plugin: "test",
			},
		]),
	);

/** The plugins table with `extensions` by name. */
export const pluginsOf = (...extensions: Extension[]): Plugins =>
	new Map(extensions.map((value): [string, TableItem<Extension>] => [value.name, { value, plugin: "test" }]));

/** A holding of `things` by kind. */
export const holdingOf = (things: Record<string, readonly HeldThing[]>): Holding => ({
	...PAIR,
	things: new Map(Object.entries(things)),
});

/** The interface-wide parts by interface name, then by plugin. */
export const interfacesOf = (parts: Record<string, Record<string, InterfaceHarness["part"]>>): InterfaceParts =>
	new Map(
		Object.entries(parts).map(([name, byPlugin]) => [
			name,
			Object.entries(byPlugin).map(([source, part]) => ({
				value: {
					interface: { name: ids.kind(name), version: 1, fingerprint: "f" },
					part,
				},
				plugin: source,
			})),
		]),
	);

/** The kinds' tools table of `entries` (each from plugin `test`). */
export const kindToolsOf = (...entries: KindToolsEntry[]): KindToolsTable =>
	new Map(entries.map((value) => [value.kind, { value, plugin: "test" }]));

/** Tables of `parts`, `interfaces`, kind `tools` and interface `owners` (a new object each call). */
export const tablesWith = (given: Partial<Tables>): Tables => ({
	parts: given.parts ?? new Map(),
	interfaces: given.interfaces ?? new Map(),
	tools: given.tools ?? new Map(),
	owners: given.owners ?? {},
});

/** Another pair of the session's objects (a new holding plugin's, after a reload). */
export const OTHER_PAIR = pairStates(LIVE, LIVE);

export type PartsFixture = {
	agentParts: (own?: Partial<Own>, plugins?: Plugins, readyMs?: number) => AgentParts;
	counts: { publications: number; composed: number };
	errors: string[];
	names: () => string[];
	registry: Registry;
	reports: (text: string) => number;
	tablesOf: (parts: Parts, interfaces: InterfaceParts) => Tables;
	toolsOf: (name: string) => string[] | undefined;
};

/** A Durable-backed registry and every AgentParts instance opened by one case. */
export async function partsFixture(t: TestContext): Promise<PartsFixture> {
	const registry = createRegistry();
	const durable = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	atEnd(t, () => durable.close(context));
	const counts = { publications: 0, composed: 0 };
	const errors: string[] = [];
	registry.subscribe(() => {
		counts.publications++;
	});
	t.mock.method(console, "error", (...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	});
	const tablesFor = new WeakMap<Parts, WeakMap<InterfaceParts, Tables>>();
	const tablesOf = (parts: Parts, interfaces: InterfaceParts): Tables => {
		const byInterfaces = tablesFor.get(parts) ?? new WeakMap<InterfaceParts, Tables>();
		tablesFor.set(parts, byInterfaces);
		let tables = byInterfaces.get(interfaces);
		if (tables === undefined) {
			tables = { parts, interfaces, tools: new Map(), owners: {} };
			byInterfaces.set(interfaces, tables);
		}
		return tables;
	};
	const agentParts = (own: Partial<Own> = {}, plugins: Plugins = new Map(), readyMs = 10_000) => {
		const parts = new AgentParts(
			{
				registry,
				session: ids.session("s1"),
				own: { before: own.before ?? [], after: own.after ?? [] },
				plugins,
				effects: effectsOf(durable),
				composed: () => {
					counts.composed++;
				},
				readyMs,
			},
			context,
		);
		atEnd(t, () => parts.close());
		return parts;
	};
	const names = () =>
		registry
			.snapshot()
			.installed()
			.map(({ name }) => name);
	const toolsOf = (name: string) =>
		registry
			.snapshot()
			.extension(name)
			?.tools?.map((each) => each.name);
	const reports = (text: string) => errors.filter((line) => line.includes(text)).length;
	return { agentParts, counts, errors, names, registry, reports, tablesOf, toolsOf };
}
