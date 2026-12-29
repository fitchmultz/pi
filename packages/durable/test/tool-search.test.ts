import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type Model,
	type MutableModels,
} from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
	AgentDoc,
	type Conversation,
	defineExtension,
	defineTool,
	type EntryRecord,
	type JsonObject,
	MemoryStorage,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { num, obj, opt } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { createCodemodeExtension } from "../src/codemode/index.ts";
import { createToolSearchExtension } from "../src/tool-search/index.ts";
import { allEntries, type ChatSetup, chatSetup, openChat } from "./chat-support.ts";
import { addTool } from "./harness-support.ts";
import { context } from "./session-support.ts";

function tool(name: string, description: string, extra: Partial<ToolRegistration> = {}): ToolRegistration {
	return defineTool({
		name,
		description,
		parameters: obj({ number: opt(num({ description: "Issue number" })) }),
		execute: async () => ({ output: [{ type: "text", text: `${name} ran` }] }),
		...extra,
	});
}

const DONE = fauxAssistantMessage([fauxText("done")]);

function call(name: string, args: JsonObject = {}, id = "c1"): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
}

/** `alpha`, the deferred `github_get_issue` and `github_list_repos`, then `omega`, and `tool_search` last. */
function setup(loads = true): ChatSetup {
	const chat = chatSetup(loads ? { api: "openai-responses" } : {});
	if (loads) {
		const model: Model<"openai-responses"> = {
			...chat.faux.getModel(),
			api: "openai-responses",
			compat: { supportsToolSearch: true },
		};
		(chat.models as MutableModels).setProvider({
			...chat.faux.provider,
			getModels: () => [model],
			getAllModels: () => [model],
		});
	}
	addTool(chat.registry, tool("alpha", "Alpha tool"));
	addTool(chat.registry, tool("github_get_issue", "Get a GitHub issue by number", { deferred: true }));
	addTool(chat.registry, tool("github_list_repos", "List the repositories of a user", { deferred: true }));
	addTool(chat.registry, tool("omega", "Omega tool"));
	chat.registry.install(createToolSearchExtension());
	return chat;
}

async function offered(root: Conversation): Promise<string[]> {
	return (await root.agent(context)).tools.map((each) => each.name);
}

/** The model messages of the `pi.system` entries, oldest first. */
function systemMessages(entries: readonly EntryRecord[]) {
	return entries
		.filter((entry) => entry.kind === "pi.system")
		.map((entry) => entry.model![0] as { toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] });
}

function toolResultTexts(entries: readonly EntryRecord[]): string[] {
	return entries
		.filter((entry) => entry.kind === "pi.tool-result")
		.map((entry) => (entry.model![0] as { content: { text?: string }[] }).content.map((item) => item.text).join(""));
}

describe("deferred tools and tool_search", () => {
	it.each(["same", "later"])("keeps a deferred tool activated by an ordinary tool in the %s round", async (round) => {
		const chat = setup();
		addTool(
			chat.registry,
			tool("activate", "Activate", {
				execute: async () => ({ output: [], control: { addTools: ["github_get_issue"] } }),
			}),
		);
		chat.settings.compaction = { enabled: false, keepRecentTokens: 1 };
		const search = fauxToolCall("tool_search", { query: "github issue", limit: 1 }, { id: "a" });
		const activate = fauxToolCall("activate", {}, { id: "b" });
		const rounds = round === "same" ? [[search, activate]] : [[search], [activate]];
		chat.faux.setResponses([
			...rounds.map((calls) => fauxAssistantMessage(calls, { stopReason: "toolUse" })),
			DONE,
			fauxAssistantMessage("summary"),
		]);
		const { root, harness } = await openChat(new MemoryStorage(), chat);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect((await harness.snapshot(AgentDoc, root.id, context))?.searchTools ?? []).toEqual([]);
		await harness.waitForTask(await root.compact(undefined, context), context);
		expect((await root.context(context)).head?.kind).toBe("pi.compaction");
		expect(await offered(root)).toContain("github_get_issue");
		await harness.close(context);
	});

	it("prunes only newly loaded search tools and restores their provenance on a fork before compaction", async () => {
		const chat = setup();
		chat.registry.install(
			defineExtension({
				name: "search-override",
				tools: [
					tool("tool_search", "Search", {
						execute: async () => ({
							output: [],
							control: { addTools: ["github_get_issue", "github_list_repos"] },
						}),
					}),
				],
			}),
		);
		chat.settings.compaction = { enabled: false, keepRecentTokens: 1 };
		chat.faux.setResponses([call("tool_search"), DONE, fauxAssistantMessage("summary")]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		const pinned = (await root.agent(context)).deferred.find((item) => item.name === "github_get_issue")!;
		await root.configure({ modelTools: { add: [pinned] } }, context);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const before = (await allEntries(root)).at(-1)!;
		const loaded = (await harness.snapshot(AgentDoc, root.id, context))?.searchTools;
		expect(loaded).toEqual([
			expect.objectContaining({
				name: "github_list_repos",
				schemaHash: expect.any(String),
				loadedAt: expect.any(Number),
			}),
		]);
		await harness.waitForTask(await root.compact(undefined, context), context);
		expect(await offered(root)).toContain("github_get_issue");
		expect(await offered(root)).not.toContain("github_list_repos");
		expect((await harness.snapshot(AgentDoc, root.id, context))?.searchTools).toEqual([]);
		const fork = await root.fork(before.id, { ownership: { kind: "ownerless" } }, context);
		expect((await harness.snapshot(AgentDoc, fork.id, context))?.searchTools).toEqual(loaded);
		expect(await offered(fork)).toContain("github_list_repos");
		await harness.close(context);
	});

	it("offers a deferred tool only once tool_search loads it, by appending its declaration", async () => {
		const chat = setup();
		chat.faux.setResponses([
			call("tool_search", { query: "github issue", limit: 1 }),
			call("github_get_issue", { number: 42 }, "c2"),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		expect(await offered(root)).toEqual(["alpha", "omega", "tool_search"]);
		expect((await root.agent(context)).deferred.map((each) => each.name)).toEqual([
			"github_get_issue",
			"github_list_repos",
		]);
		// Deferred tools stay callable by other tools, such as code mode scripts.
		expect((await root.agent(context)).callable.map((each) => each.name)).toContain("github_get_issue");
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const entries = await allEntries(root);
		const [search, issue] = toolResultTexts(entries);
		expect(search).toBe(
			"Loaded 1 tool. They are available from your next call:\n- github_get_issue: Get a GitHub issue by number",
		);
		expect(issue).toBe("github_get_issue ran");
		expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toEqual({ add: ["github_get_issue"] });
		expect(await offered(root)).toEqual(["alpha", "omega", "tool_search", "github_get_issue"]);
		// A later search sees only the tools not loaded yet.
		expect((await root.agent(context)).deferred.map((each) => each.name)).toEqual(["github_list_repos"]);
		// The load appended the declaration: no tool was removed and declared again, so the cached prefix holds.
		const [baseline, load] = systemMessages(entries);
		expect(baseline!.toolsAdded!.map((each) => each.name)).toEqual(["alpha", "omega", "tool_search"]);
		expect(load).toEqual(
			expect.objectContaining({ toolsAdded: [expect.objectContaining({ name: "github_get_issue" })] }),
		);
		expect(load!.toolsRemoved).toBeUndefined();
		await harness.close(context);
	});

	it("appends each loaded tool in load order, not registry order", async () => {
		const chat = setup();
		chat.faux.setResponses([
			call("tool_search", { query: "repositories", limit: 1 }),
			call("tool_search", { query: "issue", limit: 1 }, "c2"),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(await offered(root)).toEqual(["alpha", "omega", "tool_search", "github_list_repos", "github_get_issue"]);
		const loads = systemMessages(await allEntries(root)).slice(1);
		expect(loads.map((message) => message.toolsAdded?.map((each) => each.name))).toEqual([
			["github_list_repos"],
			["github_get_issue"],
		]);
		expect(loads.every((message) => message.toolsRemoved === undefined)).toBe(true);
		await harness.close(context);
	});

	it("uses scoped, exact, and required names without opening a neighboring server's tool", async () => {
		const chat = setup();
		for (const server of ["dev-docs", "prod-docs"]) {
			chat.registry.install(
				defineExtension({
					name: server,
					namespace: { name: `mcp__${server}`, description: "Document archive" },
					tools: [tool(`mcp__${server}__read_record`, "Read the archive record.", { deferred: true })],
				}),
			);
		}
		chat.faux.setResponses([
			call("tool_search", { query: "+dev archive record", namespace: "prod-docs" }),
			call("tool_search", { query: "mcp__dev-docs__missing_record" }, "missing"),
			call("tool_search", { query: "+prod archive record", namespace: "prod-docs" }, "load"),
			call("tool_search", { query: "mcp__prod_docs__read_record" }, "active"),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		try {
			await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
			const [wrongScope, unknown, loaded, active] = toolResultTexts(await allEntries(root));
			expect(wrongScope).toContain("No tool or server in this session has dev");
			expect(unknown).toContain("No tool or server in this session has mcp__dev-docs__missing_record");
			expect(loaded).toContain("Loaded 1 tool");
			expect(active).toBe("mcp__prod-docs__read_record is already declared; call directly.");
			expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toEqual({
				add: ["mcp__prod-docs__read_record"],
			});
		} finally {
			await harness.close(context);
		}
	});

	it("lists weak matches and diagnoses already-active and unavailable names without loading substitutes", async () => {
		const chat = setup();
		addTool(chat.registry, tool("weather", "Local weather", { callers: ["tools"] }));
		addTool(chat.registry, tool("backup", "Alpha tool; backs up archives", { deferred: true }));
		chat.faux.setResponses([
			call("tool_search", { query: "alpha" }),
			call("tool_search", { query: "weather" }, "unavailable"),
			call("tool_search", { query: "issue forecast tomorrow" }, "weak"),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		try {
			await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
			const [active, unavailable, weak] = toolResultTexts(await allEntries(root));
			expect(active).toBe("alpha is already declared; call directly.");
			expect(unavailable).toBe("weather is not available in this session; tool_search cannot load it.");
			expect(weak).toContain(
				'No tool was loaded. To use one of these, call `tool_search({ query: "github_get_issue" })`',
			);
			expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toBeUndefined();
		} finally {
			await harness.close(context);
		}
	});

	it.each(["active", "unavailable"] as const)(
		"does not load a suffix alias when the exact named tool is %s",
		async (state) => {
			const chat = setup();
			addTool(chat.registry, tool("read", "Read a local file", state === "active" ? {} : { callers: ["tools"] }));
			addTool(chat.registry, tool("mcp__docs__read", "Read a document", { deferred: true }));
			chat.faux.setResponses([call("tool_search", { query: "read" }), DONE]);
			const { harness, root } = await openChat(new MemoryStorage(), chat);
			try {
				await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
				expect(toolResultTexts(await allEntries(root))).toEqual([
					state === "active"
						? "read is already declared; call directly."
						: "read is not available in this session; tool_search cannot load it.",
				]);
				expect(await offered(root)).not.toContain("mcp__docs__read");
				expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toBeUndefined();
			} finally {
				await harness.close(context);
			}
		},
	);

	it("loads a granted suffix match without exposing an excluded exact name", async () => {
		const chat = setup();
		const excluded = tool("read", "Read a local file");
		const allowed = tool("mcp__docs__read", "Read a document", { deferred: true });
		chat.registry.install(defineExtension({ name: "readers", tools: [excluded, allowed] }));
		chat.faux.setResponses([call("tool_search", { query: "read" }), DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		try {
			await root.configure({ tools: { remove: [excluded] } }, context);
			await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
			expect(toolResultTexts(await allEntries(root))).toEqual([
				"Loaded 1 tool. They are available from your next call:\n- mcp__docs__read: Read a document",
			]);
			expect(await offered(root)).toContain("mcp__docs__read");
		} finally {
			await harness.close(context);
		}
	});

	it.each([true, false])(
		"inlines callable matches when model tool changes are unsupported (codemode: %s)",
		async (codemode) => {
			const chat = setup(false);
			const sandbox = new CodemodeSandbox({});
			if (codemode) chat.registry.install(createCodemodeExtension({ sandbox, models: false }));
			addTool(chat.registry, tool("private_lookup", "Look up a private reference.", { callers: ["tools"] }));
			addTool(
				chat.registry,
				tool("model_lookup", "Look up a model reference.", { callers: ["model"], deferred: true }),
			);
			chat.faux.setResponses([
				call("tool_search", { query: "github_get_issue" }),
				call("tool_search", { query: "private_lookup" }, "script-only"),
				call("tool_search", { query: "model_lookup" }, "direct-only"),
				call("tool_search", { query: "model reference tomorrow forecast" }, "weak-no-route"),
				...(codemode ? [call("codemode", { code: "return await tools.private_lookup({});" }, "use-inline")] : []),
				DONE,
			]);
			const { harness, root } = await openChat(new MemoryStorage(), chat);
			try {
				const before = await offered(root);
				await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
				const [regular, scriptOnly, directOnly, weak, result] = toolResultTexts(await allEntries(root));
				if (codemode) {
					expect(regular).toContain("top-level tool declarations were not modified");
					expect(regular).toContain("tools.github_get_issue");
					expect(scriptOnly).toContain("return await tools.private_lookup");
					expect(scriptOnly).toContain("number?: number");
					expect(result).toContain("private_lookup ran");
				} else {
					expect(regular).toBe("github_get_issue cannot be loaded for this model or called through codemode.");
					expect(scriptOnly).toContain("private_lookup is not available in this session");
					expect(weak).toContain("no additional tools available for this model");
				}
				expect(directOnly).toBe("model_lookup cannot be loaded for this model or called through codemode.");
				expect(weak).not.toContain('query: "model_lookup"');
				expect(await offered(root)).toEqual(before);
				expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toBeUndefined();
			} finally {
				await harness.close(context);
				await sandbox.close();
			}
		},
	);

	it("records loads by name: unknown and non-deferred names change nothing, remove wins, and a load lifts it", async () => {
		const chat = setup();
		const grow = defineTool({
			name: "grow",
			description: "grow",
			parameters: obj({}),
			execute: async () => ({ output: [], control: { addTools: ["github_get_issue", "alpha", "ghost"] } }),
		});
		addTool(chat.registry, grow);
		chat.faux.setResponses([call("grow"), DONE, call("grow"), DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toEqual({
			add: ["github_get_issue", "alpha", "ghost"],
		});
		expect(await offered(root)).toEqual(["alpha", "omega", "tool_search", "grow", "github_get_issue"]);
		// A name in both remove and add is not offered.
		const [getIssue] = (await root.agent(context)).callable.filter((each) => each.name === "github_get_issue");
		await root.configure({ modelTools: { remove: [getIssue!], add: [getIssue!] } }, context);
		expect(await offered(root)).not.toContain("github_get_issue");
		// Loading it again drops it from remove.
		await (await root.submit({ type: "input", content: "again" }, context)).wait(context);
		expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toEqual({
			add: ["github_get_issue", "alpha", "ghost"],
		});
		expect(await offered(root)).toContain("github_get_issue");
		await harness.close(context);
	});

	it("keeps a loaded tool when its extension is gone for a while, and appends to an explicit array", async () => {
		const chat = setup();
		const issue = tool("github_get_issue", "Get a GitHub issue by number", { deferred: true });
		chat.faux.setResponses([call("tool_search", { query: "github issue", limit: 1 }), DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		// The server goes away: its extension is installed again without the tool.
		chat.registry.install(defineExtension({ name: "tool:github_get_issue", tools: [] }));
		expect(await offered(root)).not.toContain("github_get_issue");
		chat.registry.install(defineExtension({ name: "tool:github_get_issue", tools: [issue] }));
		expect(await offered(root)).toContain("github_get_issue");
		// With an explicit array, a load appends to it as before.
		const alpha = (await root.agent(context)).tools.find((each) => each.name === "alpha")!;
		const search = (await root.agent(context)).tools.find((each) => each.name === "tool_search")!;
		await root.configure({ modelTools: [alpha, search] }, context);
		chat.faux.setResponses([call("tool_search", { query: "repositories", limit: 1 }), DONE]);
		await (await root.submit({ type: "input", content: "more" }, context)).wait(context);
		expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toEqual([
			"alpha",
			"tool_search",
			"github_list_repos",
		]);
		await harness.close(context);
	});

	it("keeps loaded tools per branch and in the baseline after a reset", async () => {
		const chat = setup();
		chat.faux.setResponses([call("tool_search", { query: "github issue", limit: 1 }), DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const entries = await allEntries(root);
		const before = await root.fork(entries[0]!.id, { ownership: { kind: "ownerless" } }, context);
		const after = await root.fork(entries.at(-1)!.id, { ownership: { kind: "ownerless" } }, context);
		expect(await offered(before)).not.toContain("github_get_issue");
		expect(await offered(after)).toContain("github_get_issue");
		await root.reset(undefined, context);
		chat.faux.setResponses([DONE]);
		await (await root.submit({ type: "input", content: "fresh" }, context)).wait(context);
		const baseline = systemMessages(await allEntries(root)).at(-1)!;
		expect(baseline.toolsAdded!.map((each) => each.name)).toEqual([
			"alpha",
			"omega",
			"tool_search",
			"github_get_issue",
		]);
		await harness.close(context);
	});

	// #11803
	it("finds a tool by a parameter description behind a local reference, and not by unreferenced definitions", async () => {
		const chat = setup();
		addTool(
			chat.registry,
			tool("ledger_inspect", "Inspect records", {
				deferred: true,
				parameters: {
					type: "object",
					properties: { options: { $ref: "#/$defs/options" } },
					$defs: {
						options: { type: "object", properties: { mode: { type: "string", description: "reconciliation" } } },
						unused: { description: "forecast" },
					},
				},
			}),
		);
		chat.faux.setResponses([
			call("tool_search", { query: "forecast" }),
			call("tool_search", { query: "reconciliation" }, "c2"),
			DONE,
		]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(toolResultTexts(await allEntries(root))).toEqual([
			"No tool or server in this session has forecast in its name.",
			"Loaded 1 tool. They are available from your next call:\n- ledger_inspect: Inspect records",
		]);
		await harness.close(context);
	});

	it("finds nothing for an unrelated query and loads nothing", async () => {
		const chat = setup();
		chat.faux.setResponses([call("tool_search", { query: "weather forecast" }), DONE]);
		const { harness, root } = await openChat(new MemoryStorage(), chat);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(toolResultTexts(await allEntries(root))).toEqual(["No matching tools found."]);
		expect((await harness.snapshot(AgentDoc, root.id, context))?.modelTools).toBeUndefined();
		await harness.close(context);
	});
});
