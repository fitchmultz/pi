import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { wrapToolDefinition } from "../../src/core/tools/tool-definition-wrapper.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createCodemodeToolDefinition } from "../../src/extensions/codemode/tool.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

/**
 * A tool that calls other tools, built only on the extension API: its own name, exposure, loadout
 * hook, and ctx.executeTool(). Codemode and tool search use the same mechanisms.
 */
function orchestratorExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "echo",
		label: "echo",
		description: "Echo text.",
		parameters: Type.Object({ text: Type.String() }),
		execute: async (_id, { text }) => ({ content: [{ type: "text", text: `echo: ${text}` }], details: {} }),
	});
	pi.registerTool({
		name: "helper",
		label: "helper",
		description: "Only reachable from other tools.",
		parameters: Type.Object({}),
		exposure: "codemode",
		execute: async () => ({ content: [{ type: "text", text: "helped" }], details: {} }),
	});
	pi.registerTool({
		name: "run_tools",
		label: "run_tools",
		description: "Runs tools.",
		parameters: Type.Object({}),
		exposure: "model-only",
		prepareLoadout: (loadout) => ({
			descriptions: {
				run_tools: `Runs tools: ${loadout.callable.map((tool) => tool.name).join(", ")}`,
				echo: "Echo text (also callable from run_tools).",
			},
			hiddenDeclarations: ["echo"],
		}),
		execute: async (_id, _params, _signal, _onUpdate, ctx) => {
			const helper = await ctx.executeTool("helper", {});
			const echo = await ctx.executeTool("echo", { text: "hi" });
			const self = await ctx.executeTool("run_tools", {});
			const text = [helper, echo, self]
				.map((outcome) => (outcome.result.content[0] as { text: string }).text)
				.join(" | ");
			return { content: [{ type: "text", text }], details: {} };
		},
	});
}

describe("AgentSession tool orchestration", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it.each(["offset", "limit"])("PIF-387: rejects invalid read %s values without rounding", async (field) => {
		const h = await createHarness({ initialActiveToolNames: ["read"] });
		harnesses.push(h);
		const path = join(h.tempDir, "paging.txt");
		writeFileSync(path, "one\ntwo\nthree\n");
		const calls = [0, -1, 1.5].map((value) => fauxToolCall("read", { path, [field]: value }));
		h.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await h.session.prompt("Read fractional lines");
		const results = h.session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(calls.length);
		for (const result of results) {
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain(`${field} must be a positive integer`);
		}
	});

	it("PIF-364: journals final nested Bash exits and cancellation independently of the error preview", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-nested-outcomes-"));
		try {
			const harness = await createHarness({
				sessionManager: SessionManager.create(dir, dir),
				initialActiveToolNames: ["bash", "probe"],
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "probe",
							label: "Probe",
							description: "Call Bash without forwarding its results.",
							parameters: Type.Object({}),
							async execute(_id, _params, _signal, _onUpdate, ctx) {
								await ctx.executeTool("bash", { command: "printf '%0600d' 0; exit 37" });
								await ctx.executeTool("bash", { command: "exit 0" });
								await ctx.executeTool("bash", { command: "sleep 2", timeout: 0.05 });
								await ctx.executeTool("bash", { command: "exit 1" }, { signal: AbortSignal.abort() });
								await ctx.executeTool("bash", { command: "exit 8" });
								await ctx.executeTool("bash", { command: "exit 9" });
								return { content: [], details: {} };
							},
						});
						pi.on("tool_result", (event) => {
							if (event.toolName !== "bash") return;
							if (event.input.command === "exit 8") {
								return { structuredContent: { exit_code: 66, output: "private result body" } };
							}
							if (event.input.command === "exit 9") return { content: [{ type: "text", text: "redacted" }] };
						});
					},
				],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({});
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("probe", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			const persisted = SessionManager.open(harness.sessionManager.getSessionFile()!, dir)
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
			if (persisted?.type !== "message" || persisted.message.role !== "toolResult")
				throw new Error("Missing result");
			const calls = persisted.message.nestedCalls?.calls;
			expect(calls?.map(({ status, exitCode, cancelled }) => [status, exitCode, cancelled])).toEqual([
				["error", 37, false],
				["ok", 0, undefined],
				["error", undefined, false],
				["error", undefined, true],
				["error", 66, false],
				["error", undefined, false],
			]);
			expect(calls?.[0].error?.length).toBeLessThanOrEqual(500);
			expect(calls?.[0].error).toContain("\n...\n");
			expect(calls?.[0].error).toContain("Command exited with code 37");
			expect(calls?.[2].error).toContain("timed out");
			expect(calls?.[5].error).toBe("redacted");
			expect(calls?.[4]).not.toHaveProperty("structuredContent");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("supports tools that call other tools under any name through the extension API", async () => {
		const toolCalls: string[] = [];
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				orchestratorExtension,
				(pi) => {
					pi.on("tool_call", (event) => {
						toolCalls.push(`${event.toolName}:${event.parentToolCallId ?? "top"}`);
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});

		expect(harness.session.getActiveToolNames()).toEqual(["echo", "run_tools"]);
		expect(harness.session.getCallableToolNames()).toEqual(["echo", "helper"]);
		const find = (name: string) => harness.session.agent.state.tools.find((tool) => tool.name === name);
		expect(find("run_tools")?.description).toBe("Runs tools: echo, helper");
		expect(find("echo")?.description).toBe("Echo text (also callable from run_tools).");

		const requestTools: string[][] = [];
		harness.setResponses([
			(context: TranscriptContext) => {
				requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage([fauxToolCall("run_tools", {})], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		// echo stays active, but its declaration is left out of requests.
		expect(requestTools[0]).toEqual(["run_tools"]);
		const result = harness.session.messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		if (!result) throw new Error("No tool result");
		expect(result.content).toEqual([{ type: "text", text: "helped | echo: hi | Tool run_tools not found" }]);
		const parent = result.toolCallId;
		expect(toolCalls).toEqual(["run_tools:top", `helper:${parent}`, `echo:${parent}`]);
		expect(result.nestedCalls?.calls.map((call) => [call.id, call.name, call.status])).toEqual([
			[`${parent}/1`, "helper", "ok"],
			[`${parent}/2`, "echo", "ok"],
			[`${parent}/3`, "run_tools", "error"],
		]);
		// The record is persisted with the session.
		const persisted = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		expect(persisted?.type === "message" && persisted.message).toMatchObject({ nestedCalls: result.nestedCalls });
	});

	it("answers the model's direct call of a tool it does not have with an active tool's directCallError", async () => {
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				orchestratorExtension,
				(pi) => {
					// A replacement gateway may accept structured calls, not JavaScript.
					pi.registerTool({
						name: "codemode",
						label: "codemode",
						description: "Run another tool by name",
						parameters: Type.Object({ tool: Type.String() }),
						reachesTools: () => "all",
						execute: async (_id, { tool }, _signal, _onUpdate, ctx) => (await ctx.executeTool(tool, {})).result,
					});
					pi.registerTool({
						name: "guide",
						label: "guide",
						description: "Says where tools are.",
						parameters: Type.Object({}),
						exposure: "model-only",
						directCallError: (name, loadout) => {
							if (name === "boom") throw new Error("guide failed");
							if (name === "ghost") return "ghost is elsewhere";
							return loadout.callable.some((tool) => tool.name === name)
								? `Call ${name} through run_tools`
								: undefined;
						},
						execute: async (_id, _params, _signal, _onUpdate, ctx) => {
							const nested = await ctx.executeTool("ghost", {});
							return { content: nested.result.content, details: {} };
						},
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const errors: string[] = [];
		harness.session.extensionRunner.onError((error) => errors.push(`${error.event}: ${error.error}`));
		const call = async (name: string) => {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall(name, {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			const result = harness.session.messages.findLast(
				(message): message is ToolResultMessage => message.role === "toolResult",
			);
			return (result?.content[0] as { text: string }).text;
		};

		expect(await call("helper")).toBe("Call helper through run_tools");
		expect(await call("nope")).toBe("Tool nope not found");
		// A throw is reported, and the call gets the loop's text.
		expect(await call("boom")).toBe("Tool boom not found");
		expect(errors).toEqual(["direct_call_error: guide failed"]);
		// Calls tools make keep the loop's text: the hook answers only the model.
		expect(await call("ghost")).toBe("ghost is elsewhere");
		expect(await call("guide")).toBe("Tool ghost not found");
	});

	it("registers codemode and tool_search inactive until they are named", async () => {
		const extensionFactories = [createCodemodeExtension(), createToolSearchExtension()];
		const plain = await createHarness({ extensionFactories });
		harnesses.push(plain);
		expect(plain.session.getAllTools().map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["codemode", "tool_search"]),
		);
		expect(plain.session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write"]);

		// --tools and the defaultTools setting name them explicitly.
		const allowed = await createHarness({ allowedToolNames: ["read", "codemode"], extensionFactories });
		harnesses.push(allowed);
		expect(allowed.session.getActiveToolNames()).toEqual(["read", "codemode"]);
		const initial = await createHarness({ initialActiveToolNames: ["tool_search"], extensionFactories });
		harnesses.push(initial);
		expect(initial.session.getActiveToolNames()).toEqual(["tool_search"]);
	});

	it("respects explicit callers through an allowlist, activation, and reload", async () => {
		const harness = await createHarness({
			tools: [wrapToolDefinition(createCodemodeToolDefinition())],
			allowedToolNames: ["codemode", "script_only", "off"],
			extensionFactories: [
				(pi) => {
					registerCallerTool(pi, "script_only", ["tools"]);
					registerCallerTool(pi, "off", []);
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});

		expect(harness.session.getAllTools().find((tool) => tool.name === "codemode")?.callers).toEqual(["model"]);
		expect(harness.session.getAllTools().find((tool) => tool.name === "off")?.callers).toEqual([]);
		const expectSelection = () => {
			expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
			expect(harness.session.getCallableToolNames()).toEqual(["script_only"]);
		};
		expectSelection();
		harness.session.setActiveToolsByName(["codemode", "script_only", "off"]);
		expectSelection();
		await harness.session.reload();
		expectSelection();
	});

	it("leaves results without nested calls unchanged", async () => {
		const harness = await createHarness({ initialActiveToolNames: [], extensionFactories: [orchestratorExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "x" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result && "nestedCalls" in result).toBe(false);
	});
});

function registerCallerTool(
	pi: ExtensionAPI,
	name: string,
	callers: ToolDefinition["callers"],
	exposure?: ToolDefinition["exposure"],
): void {
	pi.registerTool({
		name,
		label: name,
		description: `Call ${name}.`,
		parameters: Type.Object({}),
		callers,
		exposure,
		execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
	});
}

const reportDescription = `Fetch a report. ${"Detailed usage notes. ".repeat(300).trimEnd()}`;
const chartDescription = `${"x".repeat(598)}📊${"x".repeat(1000)}`;

/** Tools as a session with MCP servers has them: some loadable by `tool_search`, one active, one unreachable. */
function searchCatalogExtension(pi: ExtensionAPI): void {
	const register = (name: string, description: string, exposure?: "deferred" | "hidden") =>
		pi.registerTool({
			name,
			label: name,
			description,
			parameters: Type.Object({}),
			...(exposure ? { exposure } : {}),
			execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
		});
	register("tracker_list_issues", "List the issues of a project.\nSupports paging.", "deferred");
	register("tracker_save_issue", "Create or update an issue.", "deferred");
	register("metrics_query", "Query metrics. Set start and end to choose the command interval.", "deferred");
	register("agent_browser", "Open a browser tab, click, eval, or take a screenshot.", "deferred");
	register("fetch_report", reportDescription, "deferred");
	register("render_chart", chartDescription, "deferred");
	// Their descriptions hold the words of names they do not have: `board_status`, and the built-in `write`.
	register("sprint_report", "Write the status of each board to a report.", "deferred");
	register("team_digest", "Summarize the board status of a team.", "deferred");
	register("board_status", "Show the board.");
	register("fleet_runs", "Inspect runs.", "hidden");
}

describe("tool_search", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("waits until the next turn for a tool loaded earlier in a sequential batch", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["tool_search"],
			extensionFactories: [
				createToolSearchExtension(),
				(pi) => registerCallerTool(pi, "report_load", undefined, "deferred"),
			],
		});
		harnesses.push(h);
		h.session.agent.toolExecution = "sequential";
		const report = () => fauxToolCall("report_load", {});
		h.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "report_load" }), report()], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(report(), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Load and use the report");
		expect(getToolResult(h, "tool_search").details).toEqual({ loaded: ["report_load"] });
		const results = h.session.messages.filter((m) => m.role === "toolResult" && m.toolName === "report_load");
		expect(results).toMatchObject([{ isError: true }, { isError: false }]);
		expect(getMessageText(results[0])).toBe(
			"Tool report_load is already loaded and will be available on your next turn. Call it directly on your next turn instead of searching again.",
		);
		expect(getMessageText(results[1])).toBe("report_load");
	});

	it("uses the raw script name when the normalized identifier calls another tool", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["tool_search", "codemode", "report_lookup"],
			extensionFactories: [
				createToolSearchExtension(),
				createCodemodeExtension(),
				(pi) => {
					registerCallerTool(pi, "report_lookup", undefined, "deferred");
					registerCallerTool(pi, "report-lookup", ["tools"], "deferred");
				},
			],
		});
		harnesses.push(h);
		const code = 'return await tools["report-lookup"]({})';
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("report-lookup", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "report-lookup" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Find and call report-lookup");
		expect(getMessageText(getToolResult(h, "codemode"))).toContain("report-lookup");
		const direct = getToolResult(h, "report-lookup");
		expect(direct.isError).toBe(true);
		const search = getToolResult(h, "tool_search");
		expect(search.details).toMatchObject({ inline: ["report-lookup"] });
		for (const result of [direct, search]) {
			expect.soft(getMessageText(result)).toContain('return await tools["report-lookup"]({ ... })');
		}
	});

	it.each(["report-lookup", "report_lookup"])(
		"keeps exact calls and declarations aligned after loading a second tool (%s first, PIF-401)",
		async (first) => {
			const second = first === "report-lookup" ? "report_lookup" : "report-lookup";
			const h = await createHarness({
				initialActiveToolNames: ["tool_search", "codemode", "load_reports"],
				extensionFactories: [
					createToolSearchExtension(),
					createCodemodeExtension(),
					(pi) => {
						registerCallerTool(pi, first, ["tools"], "deferred");
						pi.registerTool({
							name: "load_reports",
							label: "Load reports",
							description: "Load another report tool.",
							parameters: Type.Object({}),
							execute: async () => {
								registerCallerTool(pi, second, ["tools"], "deferred");
								return { content: [], details: {} };
							},
						});
					},
				],
			});
			harnesses.push(h);
			const code = `
				const hits = await searchTools("report_lookup", { limit: 1 });
				return {
					calls: [await tools.report_lookup({}), await tools["report-lookup"]({}), await tools[hits[0].name]({})],
					all: ALL_TOOLS.filter(t => t.name.startsWith("report")),
					lookup: await describeTool("report_lookup"),
					api: await api("report-lookup", "report_lookup")
				};`;
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("codemode", { code: "return await tools.report_lookup({})" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("load_reports", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("tool_search", { query: second, limit: 1 }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("Load and use both reports");
			const results = h.session.messages.filter((m) => m.role === "toolResult" && m.toolName === "codemode");
			expect(getMessageText(results[0])).toContain(first);
			const result = JSON.parse(getMessageText(results[1]).split("Output:\n")[1]);
			expect(result.calls).toEqual(["report_lookup", "report-lookup", "report_lookup"]);
			expect(result.lookup).toContain("Call report_lookup.");
			expect(result.all).toEqual(
				expect.arrayContaining([
					{ name: "report-lookup", description: expect.stringContaining('["report-lookup"](args:') },
					{ name: "report_lookup", description: expect.stringContaining("report_lookup(args:") },
				]),
			);
			expect(result.api).toContain('// Call report-lookup.\ntools["report-lookup"](args:');
			expect(result.api).toContain("// Call report_lookup.\ntools.report_lookup(args:");
			const search = getToolResult(h, "tool_search");
			expect(search.details).toMatchObject({ inline: [second] });
			const target = second === "report_lookup" ? "tools.report_lookup" : 'tools["report-lookup"]';
			expect(getMessageText(search)).toContain(`return await ${target}({ ... })`);
			expect(getMessageText(search)).toContain(`${target.replace(/^tools\.?/, "")}(args:`);
		},
	);

	it("suggests a working exact search for a stop-word tool name", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["tool_search"],
			extensionFactories: [
				createToolSearchExtension(),
				(pi) => {
					pi.registerTool({
						name: "at",
						label: "Schedule",
						description: "Schedule a reminder.",
						parameters: Type.Object({}),
						exposure: "deferred",
						execute: async () => ({ content: [], details: {} }),
					});
				},
			],
		});
		harnesses.push(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("at", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "schedule missing" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "+at" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Find the scheduling tool");
		const results = h.session.messages.filter((m) => m.role === "toolResult");
		expect(results[0].isError).toBe(true);
		expect(results[1].details).toEqual({ loaded: [], listed: ["at"] });
		expect(results[2].details).toEqual({ loaded: ["at"] });
		for (const result of results.slice(0, 2)) {
			expect.soft(getMessageText(result)).toContain('tool_search({ query: "+at" })');
		}
	});

	it("does not invent query arguments for a replacement tool_search", async () => {
		const h = await createHarness({
			initialActiveToolNames: ["tool_search"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "tool_search",
						label: "Search",
						description: "Find tools by keyword.",
						parameters: Type.Object({ keyword: Type.String() }),
						reachesTools: () => "all",
						execute: async () => ({ content: [], details: {} }),
					});
					registerCallerTool(pi, "report_load", undefined, "deferred");
				},
			],
		});
		harnesses.push(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("report_load", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Load a report");
		const result = getToolResult(h, "report_load");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("Use `tool_search` to load it before calling it directly.");
		expect(getMessageText(result)).not.toContain("query:");
	});

	it.each([false, true])("finds and calls only agent_browser for a browser query (inline: %s)", async (inline) => {
		const query = "browser open page screenshot click evaluate javascript web page";
		const active = inline ? ["tool_search", "codemode", "board_status"] : ["tool_search", "board_status"];
		const h = await createHarness({
			initialActiveToolNames: active,
			extensionFactories: [createToolSearchExtension(), createCodemodeExtension(), searchCatalogExtension],
		});
		harnesses.push(h);
		await h.session.bindExtensions({});
		const call = inline
			? fauxToolCall("codemode", { code: "return await tools.agent_browser({})" })
			: fauxToolCall("agent_browser", {});
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query }), { stopReason: "toolUse" }),
			fauxAssistantMessage(call, { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Find and use the browser");
		const result = getToolResult(h, "tool_search");
		expect(result.details).toEqual(
			inline ? { loaded: [], inline: ["agent_browser"] } : { loaded: ["agent_browser"] },
		);
		if (inline) expect(getMessageText(result)).toContain("return await tools.agent_browser({ ... })");
		expect(h.session.getActiveToolNames()).toEqual(inline ? active : [...active, "agent_browser"]);
		const called = getToolResult(h, call.name);
		expect(called.isError).toBe(false);
		expect(getMessageText(called)).toContain("agent_browser");
	});

	it.each([
		{ gateways: ["tool_search", "codemode"], hidden: [] },
		{ gateways: ["codemode", "tool_search"], hidden: [] },
		{ gateways: ["codemode"], hidden: [] },
		{ gateways: ["tool_search"], hidden: [] },
		{ gateways: [], hidden: [] },
		{ gateways: ["tool_search", "codemode"], hidden: ["tool_search", "codemode"] },
	])(
		"hints only at declared routes for direct calls (active: $gateways, hidden: $hidden)",
		async ({ gateways, hidden }) => {
			const active = ["loadout", ...gateways];
			const calls: string[] = [];
			const h = await createHarness({
				initialActiveToolNames: active,
				settings: { toolExposure: { settings_hidden: "hidden" } },
				extensionFactories: [
					createToolSearchExtension(),
					createCodemodeExtension(),
					(pi) => {
						pi.registerTool({
							name: "loadout",
							label: "Loadout",
							description: "Hide selected declarations.",
							parameters: Type.Object({}),
							prepareLoadout: () => ({ hiddenDeclarations: ["loadout_hidden", "script_hidden", ...hidden] }),
							execute: async () => ({ content: [], details: {} }),
						});
						registerCallerTool(pi, "metrics_query", undefined, "deferred");
						registerCallerTool(pi, "script-lookup", ["tools"]);
						registerCallerTool(pi, "registered_hidden", undefined, "hidden");
						registerCallerTool(pi, "settings_hidden", undefined, "deferred");
						registerCallerTool(pi, "loadout_hidden", undefined, "deferred");
						registerCallerTool(pi, "script_hidden", ["tools"], "deferred");
						registerCallerTool(pi, "disabled", [], "deferred");
						pi.on("tool_call", (event) => {
							calls.push(event.toolName);
						});
					},
				],
			});
			harnesses.push(h);
			await h.session.bindExtensions({});
			const unavailable = [
				"registered_hidden",
				"settings_hidden",
				"loadout_hidden",
				"script_hidden",
				"disabled",
				"unknown",
			];
			const names = ["metrics_query", "script-lookup", ...unavailable];
			h.setResponses([
				fauxAssistantMessage(
					names.map((name) => fauxToolCall(name, {})),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("Try calling undeclared tools directly");
			expect(calls).toEqual([]);
			expect(h.session.getActiveToolNames()).toEqual(active);
			for (const name of names) expect(getToolResult(h, name).isError, name).toBe(true);
			for (const name of unavailable) expect(getMessageText(getToolResult(h, name))).toBe(`Tool ${name} not found`);
			const declared = gateways.filter((name) => !hidden.includes(name));
			const metrics = getMessageText(getToolResult(h, "metrics_query"));
			const script = getMessageText(getToolResult(h, "script-lookup"));
			if (declared.includes("tool_search")) {
				expect(metrics).toContain('tool_search({ query: "metrics_query" })');
			} else if (declared.includes("codemode")) {
				expect(metrics).toContain("return await tools.metrics_query({ ... })");
				expect(metrics).toContain('return await api("metrics_query")');
			} else {
				expect(metrics).toBe("Tool metrics_query not found");
			}
			if (declared.includes("codemode")) {
				expect(script).toContain("return await tools.script_lookup({ ... })");
				expect(script).toContain('return await api("script-lookup")');
			} else {
				expect(script).toBe("Tool script-lookup not found");
			}
		},
	);

	it.each(["only", "on", "off"] as const)(
		"PIF-384: routes read according to the next provider request with codemode %s",
		async (mode) => {
			const active = mode === "off" ? ["read", "tool_search"] : ["read", "codemode", "tool_search"];
			const h = await createHarness({
				initialActiveToolNames: active,
				extensionFactories: [createCodemodeExtension(), createToolSearchExtension()],
				settings: { codemode: { mode: mode === "off" ? "only" : mode } },
			});
			harnesses.push(h);
			await h.session.bindExtensions({});
			let declared: string[] = [];
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("tool_search", { query: "read" }), { stopReason: "toolUse" }),
				(context: TranscriptContext) => {
					declared = getCurrentTools(context.messages).map((tool) => tool.name);
					return fauxAssistantMessage("done");
				},
			]);
			await h.session.prompt("Find read");
			const result = getToolResult(h, "tool_search");
			expect(h.session.getActiveToolNames()).toEqual(active);
			expect(h.session.getCallableToolNames()).toContain("read");
			if (mode === "only") {
				expect(declared).toEqual(["codemode", "tool_search"]);
				expect(result.details).toEqual({ loaded: [], inline: ["read"] });
				expect(getMessageText(result)).toContain("through `codemode`");
				expect(getMessageText(result)).toContain("declare const tools: { read(");
				expect(getMessageText(result)).not.toContain("call directly");
			} else {
				expect(declared).toEqual(active);
				expect(result.details).toEqual({ loaded: [], active: ["read"] });
				expect(getMessageText(result)).toContain("read is already declared; call directly.");
			}
		},
	);

	it.each(["unhide", "hide"])(
		"PIF-384: tool_search follows a mid-run %s before and after the next request",
		async (change) => {
			const hide = change === "hide";
			const name = hide ? "metrics_query" : "read";
			const h = await createHarness({
				initialActiveToolNames: ["tool_search", "codemode", "toggle_tool", ...(hide ? [] : ["read"])],
				settings: { codemode: { mode: hide ? "on" : "only" } },
				extensionFactories: [
					createCodemodeExtension(),
					createToolSearchExtension(),
					searchCatalogExtension,
					(pi) => {
						pi.registerTool({
							name: "toggle_tool",
							label: "Toggle",
							description: "Change the active tools",
							parameters: Type.Object({}),
							exposure: "model-only",
							executionMode: "sequential",
							prepareLoadout: ({ declared }) => ({
								hiddenDeclarations: declared.some((tool) => tool.name === "metrics_query")
									? ["metrics_query"]
									: [],
							}),
							execute: async () => {
								pi.setActiveTools(hide ? [...pi.getActiveTools(), name] : [name, "tool_search"]);
								return { content: [{ type: "text", text: "changed" }], details: {} };
							},
						});
					},
				],
			});
			harnesses.push(h);
			await h.session.bindExtensions({});
			const requests: string[][] = [];
			const capture = (response: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
				requests.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return response;
			};
			const search = () => fauxToolCall("tool_search", { query: name });
			h.setResponses([
				capture(fauxAssistantMessage([fauxToolCall("toggle_tool", {}), search()], { stopReason: "toolUse" })),
				capture(fauxAssistantMessage([search()], { stopReason: "toolUse" })),
				capture(fauxAssistantMessage("done")),
			]);
			await h.session.prompt("Change the loadout and find the tool");
			expect(requests[0]).not.toContain(name);
			expect(requests[1]!.includes(name)).toBe(!hide);
			expect(requests[2]!.includes(name)).toBe(!hide);
			const results = h.session.messages.filter((m) => m.role === "toolResult" && m.toolName === "tool_search");
			expect(results).toHaveLength(2);
			// The second search follows the regular turn refresh. The first follows only the
			// sequential call's loadout change and must agree with that next request too.
			const expected = hide ? "declare const tools: { metrics_query(" : "read is already declared; call directly.";
			expect(getMessageText(results[1]!)).toContain(expected);
			expect(getMessageText(results[0]!)).toContain(expected);
		},
	);

	it("PIF-384: flushes pending tool registrations before a mid-run prompt snapshot", async () => {
		const snapshots: string[][] = [];
		const h = await createHarness({
			initialActiveToolNames: ["read", "register"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "register",
						label: "Register",
						description: "Change visibility when a deferred tool arrives",
						parameters: Type.Object({}),
						prepareLoadout: ({ registered }) => ({
							hiddenDeclarations: registered.some((tool) => tool.name === "late") ? ["read"] : [],
						}),
						execute: async (_id, _args, _signal, _update, ctx) => {
							snapshots.push(ctx.getEffectiveSystemPromptOptions!().hiddenTools!);
							registerCallerTool(pi, "late", ["tools"], "deferred");
							snapshots.push(ctx.getEffectiveSystemPromptOptions!().hiddenTools!);
							return { content: [], details: {} };
						},
					});
				},
			],
		});
		harnesses.push(h);
		await h.session.bindExtensions({});
		h.setResponses([
			fauxAssistantMessage([fauxToolCall("register", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Register late");
		expect(snapshots).toHaveLength(2);
		expect(snapshots[0]).not.toContain("read");
		expect(snapshots[1]).toContain("read");
	});

	/** Runs the searches in one prompt and returns each result's text and details. */
	async function search(...queries: { query: string; limit?: number }[]) {
		const harness = await createHarness({
			initialActiveToolNames: ["tool_search", "board_status"],
			extensionFactories: [createToolSearchExtension(), searchCatalogExtension],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			...queries.map((args) => fauxAssistantMessage([fauxToolCall("tool_search", args)], { stopReason: "toolUse" })),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const results = harness.session.messages
			.filter((message): message is ToolResultMessage => message.role === "toolResult")
			.map((message) => ({ text: (message.content[0] as { text: string }).text, details: message.details }));
		return { results, active: harness.session.getActiveToolNames(), messages: harness.session.messages };
	}

	it("lists the closest tools without loading them when none is a good match, and loads one by its name", async () => {
		// A search for a tool that does not exist: `metrics_query` shares three of its four words, in its description.
		const { results, active } = await search(
			{ query: "background job start command interval", limit: 2 },
			{ query: "metrics_query" },
			{ query: "background job start command interval", limit: 2 },
		);
		expect(results[0]).toEqual({
			text: [
				'No tool was loaded. To use one of these, call `tool_search({ query: "metrics_query" })`:',
				"- metrics_query: Query metrics. Set start and end to choose the command interval.",
			].join("\n"),
			details: { loaded: [], listed: ["metrics_query"] },
		});
		expect(results[1]).toEqual({
			text: ["Loaded 1 tool. They are available from your next call:", "- metrics_query: Query metrics."].join("\n"),
			details: { loaded: ["metrics_query"] },
		});
		expect(results[2].text).toContain("- metrics_query: already declared; call directly");
		expect(active).toEqual(["tool_search", "board_status", "metrics_query"]);
	});

	// PIF-358
	it("shortens only loaded previews and keeps the full descriptions in the next request", async () => {
		const { results, messages } = await search(
			{ query: "usage missing unrelated", limit: 1 },
			{ query: "fetch_report" },
			{ query: "render_chart" },
		);
		expect(results[0].details).toEqual({ loaded: [], listed: ["fetch_report"] });
		expect(results[0].text).toContain(reportDescription);
		expect(results[1].text.split("\n").at(-1)).toBe("- fetch_report: Fetch a report.");
		expect(results[2].text.split("\n").at(-1)).toBe(`- render_chart: ${"x".repeat(598)}…`);
		const declared = messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []));
		expect(declared.find((tool) => tool.name === "fetch_report")?.description).toBe(reportDescription);
		expect(declared.find((tool) => tool.name === "render_chart")?.description).toBe(chartDescription);
	});

	it("loads the tools that match most of the query, within the names a +word requires", async () => {
		// `metrics_query` has `query`, but `+tracker` leaves it out.
		const { results, active } = await search({ query: "+tracker issues query" });
		expect(results[0].text).toBe(
			[
				"Loaded 2 tools. They are available from your next call:",
				"- tracker_save_issue: Create or update an issue.",
				"- tracker_list_issues: List the issues of a project.",
			].join("\n"),
		);
		expect(results[0].details).toEqual({ loaded: ["tracker_save_issue", "tracker_list_issues"] });
		expect(active).toEqual(["tool_search", "board_status", "tracker_save_issue", "tracker_list_issues"]);
	});

	it("says when a tool it found or the query names is already declared", async () => {
		const { results, active } = await search(
			{ query: "tracker_save_issue" },
			// Once loaded, the tool is not replaced by the next best match.
			{ query: "tracker save issue", limit: 1 },
			{ query: "+board_status show" },
			{ query: "tracker_save_issue board_status" },
		);
		expect(results[1]).toEqual({
			text: "tracker_save_issue is already declared; call directly.",
			details: { loaded: [], active: ["tracker_save_issue"] },
		});
		expect(results[2]).toEqual({
			text: "board_status is already declared; call directly.",
			details: { loaded: [], active: ["board_status"] },
		});
		expect(results[3].text).toBe("tracker_save_issue, board_status are already declared; call directly.");
		expect(active).toEqual(["tool_search", "board_status", "tracker_save_issue"]);
	});

	// PIF-203
	it("loads no other tool when the query is the name of a tool it does not search", async () => {
		const { results, active } = await search(
			// An active tool that is declared from the start.
			{ query: "board_status" },
			// A built-in tool that this session does not select.
			{ query: "write" },
		);
		expect(results[0]).toEqual({
			text: "board_status is already declared; call directly.",
			details: { loaded: [], active: ["board_status"] },
		});
		expect(results[1]).toEqual({
			text: [
				"write is not available in this session; tool_search cannot load it.",
				'No tool was loaded. To use one of these, call `tool_search({ query: "sprint_report" })`:',
				"- sprint_report: Write the status of each board to a report.",
			].join("\n"),
			details: { loaded: [], listed: ["sprint_report"], unavailable: ["write"] },
		});
		expect(active).toEqual(["tool_search", "board_status"]);
	});

	it("says when the query names a tool it cannot load or that is not registered", async () => {
		const { results, active } = await search(
			{ query: "fleet_runs inspect", limit: 1 },
			{ query: "+background_command start command", limit: 2 },
			{ query: "background_command start command", limit: 1 },
			{ query: "+café query" },
			{ query: "fleet runs" },
		);
		const notAvailable = {
			text: "fleet_runs is not available in this session; tool_search cannot load it.",
			details: { loaded: [], unavailable: ["fleet_runs"] },
		};
		expect(results[0]).toEqual(notAvailable);
		// The whole query is the name, written with a space.
		expect(results[4]).toEqual(notAvailable);
		expect(results[1]).toEqual({
			text: "No tool or server in this session has background_command in its name.",
			details: { loaded: [], unavailable: ["background_command"] },
		});
		expect(results[2]).toEqual({
			text: [
				"No tool or server in this session has background_command in its name.",
				'No tool was loaded. To use one of these, call `tool_search({ query: "metrics_query" })`:',
				"- metrics_query: Query metrics. Set start and end to choose the command interval.",
			].join("\n"),
			details: { loaded: [], listed: ["metrics_query"], unavailable: ["background_command"] },
		});
		expect(results[3]).toEqual({
			text: "No tool or server in this session has café in its name.",
			details: { loaded: [], unavailable: ["café"] },
		});
		expect(active).toEqual(["tool_search", "board_status"]);
	});

	it("returns inline codemode declarations without mutating active tools when codemode is active on a model without mid-convo tool additions", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "tool_search", "board_status"],
			extensionFactories: [createCodemodeExtension(), createToolSearchExtension(), searchCatalogExtension],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "metrics_query" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.metrics_query({});" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		const results = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		expect(results[0]?.details).toEqual({ loaded: [], inline: ["metrics_query"] });
		const searchText = (results[0]?.content[0] as { text: string }).text;
		expect(searchText).toContain("codemode");
		expect(searchText).toContain("declare const tools: { metrics_query(");
		expect(searchText).toContain("Query metrics. Set start and end to choose the command interval.");
		expect(searchText).toContain("top-level tool declarations were not modified");
		expect(getMessageText(results[1])).toContain("metrics_query");
		expect(harness.session.getActiveToolNames()).toEqual(["codemode", "tool_search", "board_status"]);
	});

	it("plans discovery for the effective Google API without replacing the selected model", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-search-google-api-"));
		try {
			const harness = await createHarness({
				provider: "google",
				models: [{ id: "gemini-4-carbon" }],
				sessionManager: SessionManager.inMemory(agentDir, { agentDir }),
				initialActiveToolNames: ["codemode", "tool_search"],
				extensionFactories: [createCodemodeExtension(), createToolSearchExtension(), searchCatalogExtension],
			});
			harnesses.push(harness);
			const faux = harness.getModel();
			harness.session.agent.state.model = { ...faux, api: "google-interactions" };
			const declarations: string[][] = [];
			harness.session.agent.streamFunction = (_model, context, options) => {
				declarations.push(getCurrentTools(context.messages).map(({ name }) => name));
				return harness.session.modelRuntime.streamSimple(faux, context, options);
			};
			await harness.session.bindExtensions({});
			const search = async (api: string) => {
				writeFileSync(join(agentDir, "google-api.json"), JSON.stringify({ api }));
				harness.setResponses([
					fauxAssistantMessage([fauxToolCall("tool_search", { query: "metrics_query" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("done"),
				]);
				await harness.session.prompt("Find metrics_query");
				return harness.session.messages.findLast((message) => message.role === "toolResult")?.details;
			};
			expect(await search("generate-content")).toEqual({ loaded: [], inline: ["metrics_query"] });
			expect(declarations[1]).toEqual(declarations[0]);
			expect(declarations[1]).not.toContain("metrics_query");
			expect(await search("interactions")).toEqual({ loaded: ["metrics_query"] });
			expect(declarations[3]).toContain("metrics_query");
			expect(harness.session.model?.api).toBe("google-interactions");
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("requires codemode to be declared for script-only matches, even when active", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "tool_search"],
			extensionFactories: [
				createToolSearchExtension(),
				(pi) => {
					pi.registerTool({
						...createCodemodeToolDefinition(),
						prepareLoadout: () => ({ hiddenDeclarations: ["codemode"] }),
					});
					registerCallerTool(pi, "script_lookup", ["tools"], "deferred");
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		let declared: ReturnType<typeof getCurrentTools> = [];
		harness.setResponses([
			(context: TranscriptContext) => {
				declared = getCurrentTools(context.messages);
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "script_lookup" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("find the script-only tool");
		expect(harness.session.getActiveToolNames()).toContain("codemode");
		expect(declared.map((tool) => tool.name)).toEqual(["tool_search"]);
		expect(declared[0]?.description).toContain("Script-only tools require `codemode` to be declared to the model");
		expect(getToolResult(harness, "tool_search").details).toEqual({ loaded: [], unavailable: ["script_lookup"] });
	});

	it.each([false, true])("respects deferred callers in tool_search with codemode active: %s", async (codemode) => {
		const active = codemode ? ["codemode", "tool_search"] : ["tool_search"];
		const harness = await createHarness({
			initialActiveToolNames: active,
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				(pi) => {
					registerCallerTool(pi, "model_metric", ["model"], "deferred");
					registerCallerTool(pi, "script_lookup", ["tools"], "deferred");
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "script_lookup" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "model_metric" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results[0]?.details).toEqual(
			codemode ? { loaded: [], inline: ["script_lookup"] } : { loaded: [], unavailable: ["script_lookup"] },
		);
		expect(results[1]?.details).toEqual({ loaded: ["model_metric"] });
		expect(harness.session.getActiveToolNames()).toEqual([...active, "model_metric"]);
		expect(harness.session.getCallableToolNames()).toContain("script_lookup");
		expect(harness.session.getCallableToolNames()).not.toContain("model_metric");
	});

	it("promotes model-callable tools and inlines script-only tools on models with mid-convo tool additions", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "tool_search", "board_status"],
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				searchCatalogExtension,
				// #617: explicit script callers are callable without a deferred exposure.
				(pi) => registerCallerTool(pi, "script_lookup", ["tools"]),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		// Mark the faux session model as supporting mid-convo tool additions (like OpenAI Responses tool search).
		const faux = harness.getModel();
		harness.session.agent.state.model = {
			...faux,
			api: "openai-responses",
			compat: { supportsToolSearch: true },
		} as Model<"openai-responses">;
		harness.session.agent.streamFunction = (model, context, options) =>
			harness.session.modelRuntime.streamSimple(harness.getModel(model.id) ?? faux, context, options);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "metrics_query" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "script_lookup" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results[0]?.details).toEqual({ loaded: ["metrics_query"] });
		expect(results[1]?.details).toEqual({ loaded: [], inline: ["script_lookup"] });
		expect(getMessageText(results[1])).toContain("declare const tools: { script_lookup(");
		expect(harness.session.getActiveToolNames()).toEqual([
			"codemode",
			"tool_search",
			"board_status",
			"metrics_query",
		]);
	});

	it("excludes hidden tool declarations from local getContextUsage() estimates", async () => {
		const hiddenToolDesc = "x".repeat(1200);
		const harness = await createHarness({
			initialActiveToolNames: ["read", "video_metadata_call", "video_read_call", "hide_video"],
			extensionFactories: [
				(pi) => {
					for (const name of ["video_metadata_call", "video_read_call"]) {
						pi.registerTool({
							name,
							label: name,
							description: hiddenToolDesc,
							parameters: Type.Object({ video_id: Type.String() }),
							execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
						});
					}
					pi.registerTool({
						name: "hide_video",
						label: "hide_video",
						description: "Hide native video tools.",
						parameters: Type.Object({}),
						prepareLoadout: () => ({ hiddenDeclarations: ["video_metadata_call", "video_read_call"] }),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("err", { stopReason: "error", errorMessage: "rate limit" })]);
		await harness.session.prompt("hello");

		const tokensWhileHidden = harness.session.getContextUsage()?.tokens ?? 0;
		// Stop hiding the video tools: local estimate should jump by ~600+ tokens (2 * ~1200+ chars / 4).
		harness.session.setActiveToolsByName(["read", "video_metadata_call", "video_read_call"]);
		const tokensWhileVisible = harness.session.getContextUsage()?.tokens ?? 0;
		expect(tokensWhileVisible - tokensWhileHidden).toBeGreaterThan(550);
	});
});
