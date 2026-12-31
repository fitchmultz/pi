// Naming rules for tools a session's agent can discover in code mode (target §6, names.md). Built-in, recipe, and test
// plugins contribute tools under a declared agent form or as `<noun>__<verb>` for always-installed tools. The MCP
// resource helpers keep their documented names. A name rejected during installation is reported, even if the tool
// does not reach the catalog.

import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { after, before, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { discoveryCatalog } from "@earendil-works/pi-durable/codemode";
import {
	BACKGROUND_CONTEXT as context,
	ThingKindsView,
	toolOfAgent,
	until,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { PortsKind } from "@earendil-works/pi-roam/v1/ports";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	owner as machineOwner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import {
	LIST_MCP_RESOURCES_TOOL,
	READ_MCP_RESOURCE_TOOL,
	SAVE_MCP_OUTPUT_TOOL,
} from "../plugins/mcp/code-mode-tools.ts";
import { CounterKind } from "./plugins/harness-probe/contract.ts";

/** A plugin's folder, from `apps/roam`. */
const folder = (path: string) => fileURLToPath(new URL(`../${path}/`, import.meta.url));

/**
 * Every built-in plugin with a worker facet, read from the folder, so a new one is checked without being named
 * here; the base brings its own two (the harness, the sessions plugin).
 */
const BUILT_IN = readdirSync(folder("plugins"), { withFileTypes: true })
	.filter((entry) => entry.isDirectory() && entry.name !== "harness" && entry.name !== "sessions")
	.map(({ name }) => folder(`plugins/${name}`))
	.filter((path) => existsSync(`${path}worker.ts`));

/**
 * The recipes' and the test plugins' that give the agent tools or hooks: the test server loads them besides the
 * built-in ones.
 */
const ADDED = [
	"docs/recipes/rc-dice",
	"docs/recipes/rc-tally",
	"docs/recipes/rc-gauge",
	"test/plugins/harness-probe",
	"test/plugins/harness-hook-probe",
	"test/plugins/transcript-probe",
	"test/plugins/walk",
]
	.map(folder)
	.concat(TEST_PLACES);

// These MCP helpers have documented names outside kind namespaces. Their own tests pin their exact names.
const MCP_HELPERS = new Set<string>([LIST_MCP_RESOURCES_TOOL, READ_MCP_RESOURCE_TOOL, SAVE_MCP_OUTPUT_TOOL]);

/** The namespace of the plugin tools, no kind's: they kept it when the plugin tools kind (`pi.control.tools`) came to give them. */
const PLUGIN_TOOLS = "pi.control.plugins";

/** A free tool name: `<noun>__<verb>`, each an identifier part of lower-case letters, digits and `_` inside. */
const NOUN_VERB = /^[a-z][a-z0-9]*(_[a-z0-9]+)*__[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

let t: TestServer;
let h: TestHarness;

/** What was reported while the tools were installed. */
const said: string[] = [];

before(async () => {
	mock.method(console, "error", (...args: unknown[]) => void said.push(args.map(String).join(" ")));
	t = await testServer({ plugins: [TEST_MODEL_PROVIDER, ...ADDED] }, context);
	h = await testHarness(t, { plugins: [...BUILT_IN, ...ADDED] }, context);
});

after(async () => {
	mock.restoreAll();
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
	}
});

describe("the agent's tool names", () => {
	it("uses the declared agent form or free tool convention for discoverable tools, without rejecting names", async () => {
		// A counter the agents may count: the harness probe gives its list and add only then.
		const { person } = await machineOwner(t, context);
		const counter = await t.host.root(async (ctx) => {
			const author = { kind: "person", person } as const;
			const made = await makeThing(
				await ctx.get(Things, {}),
				CounterKind,
				{ workspace: h.workspace, name: "Laps", input: {}, by: author },
				ctx,
			);
			return made.thing;
		}, context);
		await h.held(counter, (held) => held.granted.has("count"), within("the counter held", context));
		// Port forwards, seeded in Pi: their part gives the forward tools while held with Use.
		const ports = await until(
			(await t.host.get(OneThing, { kind: PortsKind.name }, context)).thing,
			(id) => id !== "",
			within("port forwards", context),
		);
		await h.held(ports, (held) => held.granted.has("use"), within("port forwards held", context));
		const harness = await h.harness(context);
		const agent = await (await harness.durable.root(context)).agent(context);
		const kinds = await t.host.root(async (ctx) => {
			const view = await ctx.get(ThingKindsView, {});
			return new Set([
				...Object.keys(view.kinds.value),
				...Object.keys(view.workspaceKinds.value),
				...Object.keys(view.interfaces.value),
				Workspace.name,
				PLUGIN_TOOLS,
			]);
		}, context);
		const { tools } = discoveryCatalog(agent);
		const behind = tools
			.map(({ name }) => name)
			.filter((name) => name !== "codemode" && !agent.tools.some((tool) => tool.name === name));
		for (const name of ["roam_test_harness_probe__counter__add", "pi__ports__forwards__open", "walk__wait"]) {
			assert.ok(behind.includes(name), `${name} is discoverable`);
		}
		const declared = (name: string) => {
			const kind = toolOfAgent(name)?.name;
			return kind !== undefined && kinds.has(kind);
		};
		assert.deepEqual(
			behind.filter((name) => !declared(name) && !NOUN_VERB.test(name) && !MCP_HELPERS.has(name)).sort(),
			[],
		);
		assert.deepEqual([h.errors, t.errors], [[], []]);
		assert.deepEqual(
			said.filter((line) => line.includes("the tool")),
			[],
			"no tool left out for its name",
		);
	});
});
