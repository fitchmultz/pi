import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantImages,
	type ClassifierModel,
	type ClassifierResult,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ImageModel,
	type ImagesContext,
	type JsonValue,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolResultMessage, Usage } from "@earendil-works/pi-ai/compat";
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "@earendil-works/pi-codemode";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { getPackageDir } from "../../src/config.ts";
import type { ExtensionAPI, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import type { CustomEntry } from "../../src/core/session-manager.ts";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
} from "../../src/core/tools/index.ts";
import {
	createToolDefinitionFromAgentTool,
	type TypeBoxAgentTool,
} from "../../src/core/tools/tool-definition-wrapper.ts";
import { readCodemodeStore } from "../../src/extensions/codemode/execute.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import {
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeToolDetails,
	createCodemodeTool,
} from "../../src/extensions/codemode/tool.ts";
import { getPngBytesDimensions } from "../../src/utils/mime.ts";
import { createHarness, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const echoSchema = Type.Object({ text: Type.String({ description: "Text to echo" }) });
const echoTool: TypeBoxAgentTool<typeof echoSchema> = {
	name: "echo",
	label: "Echo",
	description: "Echo text back.\n\nSecond paragraph.",
	parameters: echoSchema,
	execute: async (_id, params) => ({
		content: [{ type: "text", text: `echo: ${params.text}` }],
		details: {},
	}),
};

const statsTool: AgentTool = {
	name: "stats",
	label: "Stats",
	description: "Return structured stats",
	parameters: Type.Object({}),
	outputSchema: Type.Object({ files: Type.Number(), names: Type.Array(Type.String()) }),
	execute: async () => ({
		content: [{ type: "text", text: "2 files" }],
		details: {},
		structuredContent: { files: 2, names: ["a", "b"] },
	}),
};

const screenshotTool: AgentTool = {
	name: "screenshot",
	label: "Screenshot",
	description: "Return a screenshot",
	parameters: Type.Object({}),
	execute: async () => ({
		content: [
			{ type: "text", text: "captured" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		],
		details: {},
	}),
};

function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

const codemodeResult = (harness: Harness) => getToolResult(harness, "codemode");

/** The `codemode` prompt section as the model currently has it. */
function codemodeSection(harness: Harness): string | null | undefined {
	let section: string | null | undefined;
	for (const message of harness.session.messages) {
		if (message.role === "system" && message.sections && "codemode" in message.sections) {
			section = message.sections.codemode;
		}
	}
	return section;
}

/** The output after the script header, which is checked on the way. */
function resultText(message: ToolResultMessage): string {
	const [header, ...items] = message.content;
	expect(header).toEqual({
		type: "text",
		text: expect.stringMatching(/^Script (completed|failed)\nWall time \d+\.\d seconds\nOutput:\n$/),
	});
	return items.map((block) => (block.type === "text" ? block.text : `<${block.type}>`)).join("\n");
}

const TINY_PNG_LABEL = /^\[Image saved to (\S+\.png) \(image\/png, \d+B\)\]$/;

/**
 * Replace the `[Image saved to ...]` labels in `text` with `<saved>` after checking that each file
 * holds the expected PNG, and remove the files.
 */
function checkSavedImages(text: string, expected = TINY_PNG_BASE64): string {
	return text
		.split("\n")
		.map((line) => {
			const path = TINY_PNG_LABEL.exec(line)?.[1];
			if (!path) return line;
			try {
				expect(readFileSync(path).toString("base64")).toBe(expected);
			} finally {
				rmSync(path, { force: true });
			}
			return "<saved>";
		})
		.join("\n");
}

describe("AgentSession codemode tool", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(extensionFactories?: HarnessOptions["extensionFactories"]) {
		// Registered by an extension so they run with the session's tool context, next to the built-in codemode.
		const registerTools = (pi: ExtensionAPI) => {
			for (const tool of [echoTool as AgentTool, statsTool, screenshotTool]) {
				pi.registerTool(createToolDefinitionFromAgentTool(tool));
			}
		};
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension(), registerTools, ...(extensionFactories ?? [])],
		});
		harnesses.push(harness);
		return harness;
	}

	it.each(["tool_search", "tool-search"])("uses callable %s instead of the search alias", async (name) => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					...createToolDefinitionFromAgentTool(statsTool),
					name,
					callers: ["tools"],
				});
				pi.registerTool({
					...createToolDefinitionFromAgentTool(statsTool),
					name: "optional_stats",
					callers: ["model", "tools"],
					defaultActive: false,
				});
			},
		]);
		await harness.session.bindExtensions({});
		expect(harness.session.getActiveToolNames()).not.toContain(name);
		expect(harness.session.getActiveToolNames()).not.toContain("optional_stats");

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: 'return [await describeTool("tool_search"), await tools.tool_search({}), await tools.optional_stats({})];',
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(JSON.parse(resultText(codemodeResult(harness)))).toEqual([
			expect.stringContaining(statsTool.description),
			{ files: 2, names: ["a", "b"] },
			{ files: 2, names: ["a", "b"] },
		]);
		expect(codemodeSection(harness)).toContain("Tools scripts can call: tool_search, optional_stats");
	});

	it("explains model-only and inactive tools without listing them as callable", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					...createToolDefinitionFromAgentTool(statsTool),
					name: "direct_stats",
					callers: ["model"],
				});
				pi.registerTool({
					...createToolDefinitionFromAgentTool(statsTool),
					name: "deferred_stats",
					callers: ["model"],
					exposure: "deferred",
				});
				pi.registerTool({
					...createToolDefinitionFromAgentTool(statsTool),
					name: "standby_stats",
					exposure: "model-only",
					defaultActive: false,
				});
			},
		]);
		await harness.session.bindExtensions({});
		expect(harness.session.getAllTools().find((tool) => tool.name === "stats")).not.toHaveProperty("callers");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
const errors = [];
for (const name of ["codemode", "direct_stats", "deferred_stats", "standby_stats", "read"]) {
  try { await tools[name]({}); } catch (error) { errors.push(error.message); }
}
return errors;
`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(JSON.parse(resultText(codemodeResult(harness)))).toEqual([
			"tools.codemode cannot be called from a codemode script (codemode is a direct model-only tool). Call codemode directly outside codemode.",
			"tools.direct_stats cannot be called from a codemode script (direct_stats is a direct model-only tool). Call direct_stats directly outside codemode.",
			"tools.deferred_stats cannot be called because deferred_stats is inactive in this session.",
			"tools.standby_stats cannot be called because standby_stats is inactive in this session.",
			"tools.read cannot be called because read is inactive in this session.",
		]);
		const callable = harness.session.getCallableToolNames();
		expect(callable).not.toContain("codemode");
		expect(callable).not.toContain("direct_stats");
		expect(callable).not.toContain("deferred_stats");
		expect(callable).not.toContain("standby_stats");
		expect(callable).not.toContain("read");
	});

	it("presents callable tools per codemode.mode", async () => {
		const harness = await setup();
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		const requestTools: string[][] = [];
		const requestPrompts: string[] = [];
		const record = (context: TranscriptContext) => {
			requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
			requestPrompts.push(getCurrentSystemPrompt(context.messages));
			return fauxAssistantMessage("ok");
		};

		// on: declared tools that resolve to a value say how scripts call them, those that resolve to their text say
		// nothing, and neither is listed in the codemode section.
		harness.session.setActiveToolsByName(["read", "echo", "stats", "codemode"]);
		expect(description("stats")).toBe("Return structured stats\n\nCodemode returns `{ files, names }`.");
		expect(description("echo")).toBe("Echo text back.\n\nSecond paragraph.");
		harness.setResponses([record]);
		await harness.session.prompt("on");
		expect(requestTools[0]).toEqual(expect.arrayContaining(["read", "echo", "codemode"]));
		expect(requestPrompts[0]).toContain("\n- read: ");
		expect(codemodeSection(harness)).toBeUndefined();

		// only: the codemode section lists echo, which stays active but is left out of requests.
		harness.settingsManager.applyOverrides({ codemode: { mode: "only" } });
		harness.session.setActiveToolsByName(["read", "echo", "codemode"]);
		expect(description("read")).not.toContain("Codemode returns");
		harness.setResponses([record]);
		await harness.session.prompt("only");
		const section = codemodeSection(harness) ?? "";
		expect(section).toContain("### `echo`");
		expect(section).not.toContain("### `stats`");
		expect(requestTools[1]).toContain("codemode");
		expect(requestTools[1]).not.toContain("echo");
		expect(requestTools[1]).not.toContain("read");
		// The prompt's tool list matches the declarations: hidden tools are not listed (#10192).
		expect(requestPrompts[1]).not.toContain("\n- read: ");
		expect(requestPrompts[1]).toContain("\n- codemode: ");
		expect(harness.session.systemPrompt).not.toContain("\n- read: ");
		// Hidden tools' guidelines move from the rules to their declarations in the codemode section (#10343).
		expect(section).toContain("- Use read to examine files instead of cat or sed.");
		expect(requestPrompts[1].replace(section, "")).not.toContain("Use read to examine files");

		// Without codemode, tools keep their plain descriptions.
		harness.session.setActiveToolsByName(["echo"]);
		expect(description("echo")).toBe("Echo text back.\n\nSecond paragraph.");
	});

	it("keeps a direct tool activated during a run declared in mode only until the codemode section lists it", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "activate",
					label: "activate",
					description: "Activate echo.",
					parameters: Type.Object({}),
					exposure: "model-only",
					execute: async () => {
						pi.setActiveTools([...pi.getActiveTools(), "echo"]);
						return { content: [{ type: "text", text: "ok" }], details: undefined };
					},
				});
			},
		]);
		harness.settingsManager.applyOverrides({ codemode: { mode: "only" } });
		harness.session.setActiveToolsByName(["activate", "codemode"]);
		const requestTools: string[][] = [];
		const record = (response: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
			requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
			return response;
		};
		harness.setResponses([
			record(fauxAssistantMessage([fauxToolCall("activate", {})], { stopReason: "toolUse" })),
			record(fauxAssistantMessage("done")),
		]);
		await harness.session.prompt("go");
		expect(requestTools[1]).toContain("echo");
	});

	it("keeps direct tools declared when another before_agent_start handler activates codemode in mode only", async () => {
		const harness = await setup([
			(pi) => {
				pi.on("before_agent_start", () => {
					pi.setActiveTools([...pi.getActiveTools(), "codemode"]);
				});
			},
		]);
		harness.settingsManager.applyOverrides({ codemode: { mode: "only" } });
		harness.session.setActiveToolsByName(["read"]);
		const requestTools: string[][] = [];
		harness.setResponses([
			(context: TranscriptContext) => {
				requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("go");
		expect(codemodeSection(harness)).toBeUndefined();
		expect(requestTools[0]).toEqual(expect.arrayContaining(["read", "codemode"]));
	});

	it("lists the namespaces of codemode and deferred tools, and names only the codemode tools", async () => {
		const notes = { name: "notes", description: "Shared notes" };
		const harness = await setup([
			(pi) => {
				pi.registerTool({ ...createToolDefinitionFromAgentTool(echoTool), name: "note_add", exposure: "codemode" });
				pi.registerTool({
					...createToolDefinitionFromAgentTool(echoTool),
					name: "note_find",
					exposure: "deferred",
					namespace: notes,
				});
			},
		]);
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("go");
		expect(codemodeSection(harness)).toBe(
			'<codemode>\nTools scripts can call: note_add\nNamespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:\n- notes: Shared notes\n</codemode>',
		);
	});

	it("says a tool only scripts reach is callable from a codemode script when the model calls it directly", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({ ...createToolDefinitionFromAgentTool(echoTool), name: "note_add", exposure: "codemode" });
			},
		]);
		const direct = async (name: string) => {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall(name, { text: "a" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			return getToolResult(harness, name).content;
		};
		expect(await direct("note_add")).toEqual([
			{
				type: "text",
				text: 'Tool note_add is not directly declared. Call it through codemode with `return await tools.note_add({ ... })` (or inspect it with `return await api("note_add")`).',
			},
		]);
		expect(await direct("nope")).toEqual([{ type: "text", text: "Tool nope not found" }]);
		// Without codemode active, nothing says to call it from a script.
		harness.session.setActiveToolsByName(["echo"]);
		expect(await direct("note_add")).toEqual([{ type: "text", text: "Tool note_add not found" }]);
	});

	it("refreshes every discovery path after a same-name registration within one script", async () => {
		const harness = await setup([
			(pi) => {
				const tool = {
					...createToolDefinitionFromAgentTool(echoTool),
					name: "lookup",
					exposure: "codemode",
				} as const;
				pi.registerTool({ ...tool, description: "Lookup V1" });
				pi.registerTool({
					...tool,
					name: "update",
					execute: async () => {
						pi.registerTool({
							name: tool.name,
							label: tool.label,
							exposure: tool.exposure,
							description: "Lookup V2",
							parameters: Type.Object({ text: Type.String(), revision: Type.Number() }),
							promptGuidelines: ["Updated guidance"],
							execute: async (_id, { revision }) => ({
								content: [{ type: "text", text: `V${revision}` }],
								details: {},
							}),
						});
						return { content: [], details: {} };
					},
				});
			},
		]);
		const code = `
			const read = async () => [
				await api("lookup"), await api({ query: "lookup" }), await describeTool("lookup"),
				(await searchTools("lookup"))[0].description, (await tools.tool_search({ query: "lookup" }))[0].description,
			];
			const before = await read();
			await tools.update({ text: "" });
			return [before, await read(), await tools.lookup({ text: "", revision: 2 })];`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const [before, after, result] = JSON.parse(resultText(codemodeResult(harness)));
		expect(before).toEqual(Array(5).fill(expect.stringContaining("Lookup V1")));
		expect(after).toEqual(Array(5).fill(expect.stringContaining("Lookup V2")));
		expect(after[0]).toContain("Updated guidance");
		expect(after[0]).toContain("revision: number");
		expect(result).toBe("V2");
	});

	it("discovers and calls tools added without a pending namespace in the same script", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "connect",
					label: "Connect",
					description: "Connect to the lab",
					parameters: Type.Object({}),
					exposure: "codemode",
					execute: async () => {
						for (const name of ["late-echo", "lab__echo"]) {
							pi.registerTool({ ...createToolDefinitionFromAgentTool(echoTool), name, exposure: "codemode" });
						}
						return { content: [], details: {} };
					},
				});
			},
		]);
		const code = `
			const ref = tools;
			await api("connect");
			await tools.connect({});
			const [hit] = await tools.tool_search({ query: "late-echo" });
			return [await api("lab__echo"), hit.name, ref === tools, await ref[hit.name]({ text: "flat" }), await ref.lab.echo({ text: "nested" })];`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = codemodeResult(harness);
		expect(result.isError, resultText(result)).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual([
			expect.stringContaining("Echo text back"),
			"late_echo",
			true,
			"echo: flat",
			"echo: nested",
		]);
	});

	it("updates running scripts when only the active tool selection changes", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({ ...createToolDefinitionFromAgentTool(echoTool), name: "optional", defaultActive: false });
				pi.registerTool({
					name: "toggle",
					label: "Toggle",
					description: "Change the selection",
					parameters: Type.Object({}),
					exposure: "codemode",
					execute: async () => {
						const active = pi.getActiveTools();
						pi.setActiveTools(
							active.includes("optional")
								? active.filter((name) => name !== "optional")
								: [...active, "optional"],
						);
						return { content: [], details: {} };
					},
				});
			},
		]);
		const code = `
			const state = async () => ["optional" in tools, !!await describeTool("optional")];
			const before = await state();
			await tools.toggle({});
			const active = await state();
			const value = await tools.optional({ text: "selected" });
			await tools.toggle({});
			return [before, active, value, await state()];`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = codemodeResult(harness);
		expect(result.isError, resultText(result)).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual([[false, false], [true, true], "echo: selected", [false, false]]);
	});

	it.each([true, false])("reports a deactivated exact name with a fuzzy sibling present: %s", async (withSibling) => {
		let siblingCalls = 0;
		const harness = await setup([
			(pi) => {
				const tool = createToolDefinitionFromAgentTool(statsTool);
				pi.registerTool({
					...tool,
					name: "lab__get_stats",
					execute: async () => {
						pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "lab__get_stats"));
						return { content: [], details: {} };
					},
				});
				if (!withSibling) return;
				pi.registerTool({
					...tool,
					name: "Lab__getstats",
					execute: async () => {
						siblingCalls++;
						return { content: [], details: {} };
					},
				});
			},
		]);
		const code = `
			await tools.lab__get_stats({});
			const errors = [];
			try { await tools.lab__get_stats({}); } catch (error) { errors.push(error.message); }
			try { await tools.lab.get_stats({}); } catch (error) { errors.push(error.message); }
			try { await tools.Lab.get_stats({}); } catch (error) { errors.push(error.message); }
			try { void tools.unknown; } catch (error) { errors.push(error.message); }
			return errors;`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = codemodeResult(harness);
		expect(result.isError, resultText(result)).toBe(false);
		expect(siblingCalls).toBe(0);
		expect(JSON.parse(resultText(result))).toEqual([
			"tools.lab__get_stats cannot be called because lab__get_stats is inactive in this session.",
			"tools.lab.get_stats cannot be called because lab__get_stats is inactive in this session.",
			"tools.Lab.get_stats cannot be called because lab__get_stats is inactive in this session.",
			expect.stringContaining("tools.unknown does not exist."),
		]);
	});

	it("keeps nested tools callable when the tool named like their namespace is inactive", async () => {
		const harness = await setup([
			(pi) => {
				const tool = createToolDefinitionFromAgentTool(statsTool);
				pi.registerTool({ ...tool, name: "lab__reports", defaultActive: false });
				pi.registerTool({ ...tool, name: "lab__reports__search" });
			},
		]);
		const code = `
			const result = await tools.lab.reports.search({});
			try { await tools.lab.reports({}); } catch (error) { return [result.files, error.message]; }`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = codemodeResult(harness);
		expect(result.isError, resultText(result)).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual([
			2,
			expect.stringContaining("lab__reports is inactive in this session"),
		]);
	});

	it("keeps retained namespace references live as members arrive and disappear", async () => {
		const harness = await setup([
			(pi) => {
				const tool = createToolDefinitionFromAgentTool(echoTool);
				pi.registerTool({ ...tool, name: "lab__first", exposure: "codemode" });
				pi.registerTool({
					name: "replace",
					label: "Replace",
					description: "Replace a lab tool",
					parameters: Type.Object({}),
					exposure: "codemode",
					execute: async () => {
						pi.registerTool({ ...tool, name: "lab__first", exposure: "hidden" });
						pi.registerTool({ ...tool, name: "lab__second", exposure: "codemode" });
						return { content: [], details: {} };
					},
				});
			},
		]);
		const code = `
			const lab = tools.lab;
			const before = Object.keys(lab);
			await tools.replace({});
			return [before, Object.keys(lab), "first" in lab, lab === tools.lab, await lab.second({ text: "new" })];`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = codemodeResult(harness);
		expect(result.isError, resultText(result)).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual([["first"], ["second"], false, true, "echo: new"]);
	});

	function registerLab(pi: ExtensionAPI) {
		const lab = { name: "lab", description: "Lab tools" };
		const namespaces = [
			lab,
			{ name: "lab_docs" },
			{ name: "lab__docs", aliases: ["docs", "reference.docs", "books_index"] },
		];
		const ready = Promise.withResolvers<void>();
		for (const namespace of namespaces) pi.registerPendingNamespace(namespace, ready.promise);
		pi.registerTool({
			name: "open_lab",
			label: "open_lab",
			description: "Register the lab's tools.",
			parameters: Type.Object({}),
			exposure: "codemode",
			execute: async () => {
				for (const namespace of namespaces) {
					pi.registerTool({
						...createToolDefinitionFromAgentTool(echoTool),
						name: `${namespace.name}__echo`,
						exposure: "codemode",
						namespace,
					});
				}
				ready.resolve();
				return { content: [{ type: "text", text: "opened" }], details: undefined };
			},
		});
	}

	it("lists a pending namespace as connecting, and a script's call to its tool waits for the tool", async () => {
		const harness = await setup([registerLab]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						// The call starts before the tool exists and waits for it.
						code: 'const echoed = tools.lab.echo({ text: "hi" }); await tools.open_lab({}); return await echoed;',
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(codemodeSection(harness)).toContain(
			"\n- lab (connecting: its tools are not listed yet; a call to one by name waits for it): Lab tools",
		);
		const result = codemodeResult(harness);
		expect(resultText(result)).toBe("echo: hi");
		// The waiting call shows from the start.
		expect((result.details as unknown as CodemodeToolDetails).calls.map((call) => [call.name, call.status])).toEqual([
			["lab__echo", "ok"],
			["open_lab", "ok"],
		]);
	});

	it("hydrates a namespace retained while pending before the first registration", async () => {
		const harness = await setup([registerLab]);
		const code = `
			const lab = tools.lab;
			const before = Object.keys(lab);
			await tools.open_lab({});
			return [before, lab === tools.lab, Object.keys(lab), "echo" in lab, await lab.echo({ text: "ready" })];`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = codemodeResult(harness);
		expect(result.isError, resultText(result)).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual([[], true, ["echo", "docs__echo"], true, "echo: ready"]);
	});

	it("waits for namespace aliases and lists each late tool once under overlapping prefixes", async () => {
		const harness = await setup([registerLab]);
		const code = `
			const pending = searchTools("echo", { namespace: "Lab.Docs" });
			const reference = describeNamespace("reference_docs");
			const legacy = searchTools("echo", { namespace: "reference-docs" });
			const books = describeNamespace("books.index");
			await tools.open_lab({});
			const hits = await tools.tool_search({ query: "echo", namespace: "Docs" });
			return {
				pending: (await pending).map(t => t.name),
				reference: (await reference)?.tools,
				legacy: (await legacy).map(t => t.name),
				books: (await books)?.tools,
				nested: (await searchTools("echo", { namespace: "lab.docs" })).map(t => t.name),
				flat: (await describeNamespace("lab_docs")).tools,
				search: hits.map(t => t.name),
				alias: (await describeNamespace("DOCS"))?.tools,
				canonical: (await describeNamespace("lab__docs")).tools,
			};`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const tools = ["lab__docs__echo"];
		expect(JSON.parse(resultText(codemodeResult(harness)))).toEqual({
			pending: tools,
			reference: tools,
			legacy: tools,
			books: tools,
			nested: tools,
			flat: ["lab_docs__echo"],
			search: tools,
			alias: tools,
			canonical: tools,
		});
	});

	// #11501
	it("summarizes union and multi-line output types instead of inlining them", async () => {
		const outputTool = (name: string, outputSchema: AgentTool["outputSchema"]): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({}),
			outputSchema,
			execute: async () => ({ content: [], details: {} }),
		});
		const process = outputTool(
			"process",
			Type.Union([
				Type.Object({
					action: Type.Literal("start"),
					process: Type.Object({ id: Type.String({ description: "Process id" }), pid: Type.Integer() }),
				}),
				Type.Object({
					action: Type.Literal("list"),
					processes: Type.Array(Type.Object({ id: Type.String() })),
					truncated: Type.Optional(Type.Boolean()),
				}),
			]),
		);
		const entries = outputTool("entries", Type.Array(Type.Object({ id: Type.String(), size: Type.Integer() })));
		const count = outputTool("count", Type.Number());
		const hyphenated = outputTool("my-count", Type.Number());
		const harness = await setup([
			(pi: ExtensionAPI) => {
				for (const tool of [process, entries, count, hyphenated])
					pi.registerTool(createToolDefinitionFromAgentTool(tool));
			},
		]);
		harness.session.setActiveToolsByName(["process", "entries", "count", "my-count", "codemode"]);
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		expect(description("process")).toBe(
			'process tool\n\nCodemode returns `{ action: "start", process } | { action: "list", processes, truncated? }`.',
		);
		expect(description("entries")).toBe(
			'entries tool\n\nCodemode returns a value; `await api("entries")` shows its type.',
		);
		expect(description("count")).toBe("count tool\n\nCodemode returns `number`.");
		expect(description("my-count")).toBe("my-count tool\n\nCodemode `tools.my_count` returns `number`.");
	});

	it("summarizes output fields behind local schema references", async () => {
		const outputTool = (name: string, outputSchema: Record<string, unknown>): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({}),
			outputSchema: Type.Unsafe(outputSchema),
			execute: async () => ({ content: [], details: {} }),
		});
		const report = outputTool("report", {
			$ref: "#/$defs/Report",
			$defs: {
				Report: {
					type: "object",
					properties: { kind: { $ref: "#/$defs/Kind" }, summary: { $ref: "#/$defs/Summary" } },
					required: ["kind", "summary"],
				},
				Kind: { const: "ledger" },
				Summary: { type: "object", properties: { total: { type: "number" } }, required: ["total"] },
			},
		});
		const result = outputTool("result", {
			anyOf: [{ $ref: "#/$defs/Ok" }, { $ref: "#/$defs/Failed" }],
			$defs: {
				Ok: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
				Failed: { type: "object", properties: { error: { type: "string" } }, required: ["error"] },
			},
		});
		const harness = await setup([
			(pi: ExtensionAPI) => {
				for (const tool of [report, result]) pi.registerTool(createToolDefinitionFromAgentTool(tool));
			},
		]);
		harness.session.setActiveToolsByName(["report", "result", "codemode"]);
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		expect(description("report")).toBe('report tool\n\nCodemode returns `{ kind: "ledger", summary: { total } }`.');
		expect(description("result")).toBe("result tool\n\nCodemode returns `{ value } | { error }`.");
	});

	// #10343
	it("lists hidden direct tools with their guidelines whatever the budget, and shows them through api()", async () => {
		const harness = await setup();
		harness.settingsManager.applyOverrides({ codemode: { mode: "only", inlineBudget: 0 } });
		harness.session.setActiveToolsByName(["read", "codemode"]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: 'text(await api("read"))' })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(codemodeSection(harness)).toContain("### `read`");
		expect(codemodeSection(harness)).toContain("- Use read to examine files instead of cat or sed.");
		expect(resultText(codemodeResult(harness))).toContain("// - Use read to examine files instead of cat or sed.");
	});

	it("runs nested calls in parallel and returns only the script result", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const [a, b, stats] = await Promise.all([
								tools.echo({ text: "one" }),
								tools.echo({ text: "two" }),
								tools.stats({}),
							]);
							console.log("files", stats.files);
							text(ALL_TOOLS.map((tool) => tool.name).join(","));
							return { a, b, names: stats.names };
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe(
			'==> text 1/2 <==\ntool_search,echo,stats,screenshot\n==> text 2/2 <==\n{"a":"echo: one","b":"echo: two","names":["a","b"]}\n<console_output>\nfiles 2\n</console_output>',
		);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.status])).toEqual([
			["echo", "ok"],
			["echo", "ok"],
			["stats", "ok"],
		]);
		expect(details.calls.every((call) => call.id.startsWith(`${result.toolCallId}/`))).toBe(true);
		// Nested calls never become transcript tool results; their events carry the parent id.
		const toolResults = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(toolResults).toHaveLength(1);
	});

	it("routes nested calls through extension hooks", async () => {
		const harness = await setup([
			(pi) => {
				pi.on("tool_call", (event) => {
					if (event.toolName === "echo" && (event.input as { text: string }).text === "forbidden") {
						return { block: true, reason: "echo of forbidden text is blocked" };
					}
					return undefined;
				});
				pi.on("tool_result", (event) => {
					if (event.toolName === "stats") {
						return { content: [{ type: "text", text: "redacted" }] };
					}
					return undefined;
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							let blocked;
							try {
								await tools.echo({ text: "forbidden" });
							} catch (error) {
								blocked = error.message;
							}
							const stats = await tools.stats({});
							return { blocked, stats };
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		// Replacing content without replacing structured content drops the structured result.
		expect(JSON.parse(resultText(result))).toEqual({
			blocked: "echo of forbidden text is blocked",
			stats: "redacted",
		});
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => call.status)).toEqual(["error", "ok"]);
	});

	it("adds the usage of nested results to the codemode result", async () => {
		const billedTool: AgentTool = {
			name: "billed",
			label: "Billed",
			description: "Run a model",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ran" }], details: {}, usage: usage(100, 0.25) }),
		};
		const harness = await setup([(pi) => pi.registerTool(createToolDefinitionFromAgentTool(billedTool))]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `await tools.billed({}); await tools.billed({}); await tools.echo({ text: "x" });`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.usage).toMatchObject({ input: 200, totalTokens: 200, cost: { total: 0.5 } });
		// The usage is persisted with the result, so session totals count it.
		const persisted = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		expect(
			persisted?.type === "message" && persisted.message.role === "toolResult" && persisted.message.usage,
		).toEqual(result.usage);
		expect(harness.session.getSessionStats().cost).toBe(0.5);
	});

	it("keeps structured content that tool_result handlers replace along with the content", async () => {
		const harness = await setup([
			(pi) => {
				pi.on("tool_result", (event) =>
					event.toolName === "stats"
						? { content: [{ type: "text", text: "0 files" }], structuredContent: { files: 0, names: [] } }
						: undefined,
				);
				// A later handler that only touches details keeps what the first one set.
				pi.on("tool_result", (event) => (event.toolName === "stats" ? { details: { audited: true } } : undefined));
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.stats({});" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(JSON.parse(resultText(codemodeResult(harness)))).toEqual({ files: 0, names: [] });
	});

	// Saved images: https://github.com/earendil-works/pi/issues/10310
	it("attaches only the images the script passes to image(), in output order, each after its saved path", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							// Tools without an outputSchema resolve to their text; images are not passed on.
							const shot = await tools.screenshot({});
							text(shot);
							image("data:image/png;base64,${TINY_PNG_BASE64}");
							image("data:image/png;base64,${TINY_PNG_BASE64}");
							text("after");
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		// The same image shown twice is saved once, so both labels name one file.
		const lines = resultText(result).split("\n");
		expect(lines).toEqual([
			"==> text 1/2 <==",
			"captured",
			lines[2],
			"<image>",
			lines[2],
			"<image>",
			"==> text 2/2 <==",
			"after",
		]);
		expect(checkSavedImages(lines[2])).toBe("<saved>");
		expect(result.content[2]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
	});

	it("only sends decodable screenshots from show() to the model, even on replay", async () => {
		const image = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" } as const;
		const png = Buffer.from(image.data, "base64");
		const captures = [png.subarray(0, 8), png.subarray(0, 45), png.subarray(0, -1), png].map((bytes) => ({
			...image,
			data: bytes.toString("base64"),
		}));
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "capture",
					label: "Capture",
					description: "Return a structured screenshot.",
					outputSchema: Type.Object({
						summary: Type.String(),
						image: Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }),
					}),
					parameters: Type.Object({ index: Type.Integer() }),
					execute: async (_id, { index }) => {
						const capture = captures[index];
						return {
							content: [capture],
							details: {},
							structuredContent: { summary: "captured", image: capture },
						};
					},
				});
			},
		]);
		const received: ToolResultMessage[] = [];
		const record = (context: TranscriptContext) => {
			received.push(...context.messages.filter((message) => message.role === "toolResult"));
			return fauxAssistantMessage("done");
		};
		const code = `const results = await show([0, 1, 2, 3].map(index => tools.capture({ index })));
			return results.map(result => result.value.image.data.length);`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			record,
			record,
		]);
		await harness.session.prompt("go");
		await harness.session.prompt("continue");
		const result = codemodeResult(harness);
		expect(result.content.filter((block) => block.type === "image")).toEqual([image]);
		const text = checkSavedImages(resultText(result));
		expect(text).toContain("<saved>\n<image>");
		expect(text).toContain(JSON.stringify(captures.map((capture) => capture.data.length)));
		expect(text.match(/could not decode/g)).toHaveLength(3);
		expect(received).toHaveLength(2);
		for (const message of received) {
			expect(message.content.filter((block) => block.type === "image")).toEqual([image]);
			const texts = message.content.filter((block) => block.type === "text").map((block) => block.text);
			expect(texts.join("")).toContain("captured");
			for (const capture of captures) expect(texts.join("")).not.toContain(capture.data);
		}
	});

	it("keeps ordinary image metadata and unrelated fields as text", async () => {
		const image = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
		const records: JsonValue[] = [
			{ image: { type: "image", data: image.data } },
			{ image: { type: "image", mimeType: image.mimeType, path: "capture.png" } },
			{ image: { ...image, mimeType: "text/plain" } },
			{ image: { ...image, type: "file" } },
			{ image: { ...image, image_url: "preview" } },
			{ preview: image },
		];
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "metadata",
					label: "Metadata",
					description: "Return a record with image metadata.",
					parameters: Type.Object({ index: Type.Integer() }),
					outputSchema: Type.Object({}),
					execute: async (_id, { index }) => ({ content: [], details: {}, structuredContent: records[index] }),
				});
			},
		]);
		const code = `await show(Array.from({length: ${records.length}}, (_, index) => tools.metadata({ index })));`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const text = resultText(codemodeResult(harness));
		for (const record of records) expect(text).toContain(JSON.stringify(record));
	});

	it("marks where each text item starts and puts console lines last in one text block", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: 'text("one\\ntwo");\nconsole.log("a");\nconsole.log("b");\ntext("three\\n");\nreturn 4;',
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		// Providers join adjacent text blocks with nothing or a newline, so the output is one block.
		const result = codemodeResult(harness);
		expect(result.content).toHaveLength(2);
		expect(resultText(result)).toBe(
			"==> text 1/3 <==\none\ntwo\n==> text 2/3 <==\nthree\n==> text 3/3 <==\n4\n<console_output>\na\nb\n</console_output>",
		);
	});

	it("reports script failures as results that keep partial output and the calls that ran", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `text("partial");\nconsole.log("log");\nawait tools.echo({ text: "x" });\nthrow new Error("boom");`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = codemodeResult(harness);
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toMatch(/^Script failed\n/);
		const text = resultText(result);
		expect(text).toMatch(/^partial\n<console_output>\nlog\n<\/console_output>\nScript error:\nError: boom\n/);
		expect(text).toContain("codemode.js:4");
		expect(text).toContain("Tool calls made before the failure (they are not undone): echo (ok)");
		expect((result.details as unknown as CodemodeToolDetails).calls.map((call) => call.name)).toEqual(["echo"]);
	});
});

describe("codemode options and store", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	// No tools override: the session builds its own codemode tool, including the store writer.
	async function setup(extensionFactories?: HarnessOptions["extensionFactories"]) {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension(), ...(extensionFactories ?? [])],
		});
		harnesses.push(harness);
		return harness;
	}

	async function run(harness: Harness, code: string): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		return codemodeResult(harness);
	}

	function storeEntries(harness: Harness): unknown[] {
		return harness.sessionManager
			.getBranch()
			.filter(
				(entry): entry is CustomEntry => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
			)
			.map((entry) => entry.data);
	}

	const increment = `const next = (load("count") ?? 0) + 1;\nstore("count", next);\nreturn next;`;

	function setupCapture(structuredContent: JsonValue) {
		return setup([
			(pi) => {
				pi.registerTool({
					name: "capture",
					label: "Capture",
					description: "Return a structured screenshot.",
					parameters: Type.Object({}),
					outputSchema: Type.Object({ image: Type.Object({}) }),
					execute: async () => ({ content: [], details: {}, structuredContent }),
				});
			},
		]);
	}

	it("shows the verified image even if the tool replaces its shared result during decoding", async () => {
		const original = { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 };
		const truncated = { ...original, data: "iVBORw0KGgo=" };
		let current = original;
		const harness = await setupCapture({
			get image() {
				// Replace the shared field at the first asynchronous boundary after it was read.
				queueMicrotask(() => {
					current = truncated;
				});
				return current;
			},
		});
		const result = await run(
			harness,
			"const [shot] = await show(tools.capture({})); return shot.value.image.data.length;",
		);
		expect(current).toBe(truncated);
		expect(result.content.filter((block) => block.type === "image")).toEqual([original]);
		expect(checkSavedImages(resultText(result)).split("\n").at(-1)).toBe(String(original.data.length));
	});

	it("shows a converted BMP as PNG while the settled value retains the original BMP", async () => {
		// 2×3 red, 24-bit BMP.
		const data =
			"Qk1OAAAAAAAAADYAAAAoAAAAAgAAAAMAAAABABgAAAAAABgAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAAAAP8AAP8AAAAA/wAA/wAA";
		const harness = await setupCapture({ image: { type: "image", mimeType: "image/bmp", data } });
		const result = await run(
			harness,
			`const [shot] = await show(tools.capture({})); return shot.value.image.data === "${data}";`,
		);
		const image = result.content.find((block) => block.type === "image");
		if (!image) throw new Error("Missing converted screenshot");
		const text = checkSavedImages(resultText(result), image.data);
		expect(image.mimeType).toBe("image/png");
		expect(getPngBytesDimensions(Buffer.from(image.data, "base64"))).toEqual({ width: 2, height: 3 });
		expect(text).toMatch(/<saved>\n<image>\n==> text 2\/2 <==\ntrue$/);
		expect(text).not.toContain(data);
	});

	it("counts consecutive calls with the same status without hiding intervening failures or the script error", async () => {
		const harness = await setup([(pi) => pi.registerTool(createToolDefinitionFromAgentTool(echoTool))]);
		const result = await run(
			harness,
			`for (let i = 0; i < 5; i++) await tools.echo(i === 2 ? {} : { text: String(i) }).catch(() => {});
			throw new Error("original error");`,
		);
		expect(result.isError).toBe(true);
		const text = resultText(result);
		expect(text).toContain("Script error:\nError: original error");
		expect(text).toMatch(/echo \(ok\) ×2, echo \(error\), echo \(ok\) ×2$/);
		const { calls } = result.details as unknown as CodemodeToolDetails;
		expect(calls.map((call) => call.status)).toEqual(["ok", "ok", "error", "ok", "ok"]);
	});

	it("keeps dispatched IDs for concurrent calls cut off by a script timeout (PIF-379)", async () => {
		const release = Promise.withResolvers<void>();
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "blocked",
					label: "Blocked",
					description: "Hold until after script settlement",
					parameters: Type.Object({}),
					async execute() {
						await release.promise;
						return { content: [], details: {} };
					},
				});
			},
		]);
		try {
			const result = await run(
				harness,
				'// @options: {"timeout_ms": 1000}\nawait Promise.all([tools.blocked({}), tools.blocked({})])',
			);
			expect(result.isError).toBe(true);
			const ids = [1, 2].map((n) => `${result.toolCallId}/${n}`);
			expect(result.nestedCalls?.calls.map((call) => call.id)).toEqual(ids);
			expect(result.details).toMatchObject({ calls: ids.map((id) => ({ id, status: "cancelled" })) });
			const updates = harness
				.eventsOfType("tool_execution_update")
				.filter((event) => event.toolCallId === result.toolCallId);
			expect(updates.at(-1)?.partialResult.details).toMatchObject({
				calls: ids.map((id) => ({ id, status: "running" })),
			});
		} finally {
			release.resolve();
		}
	});

	it("reports the largest current keys and attempted size when a sandbox write overflows (PIF-388)", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			`
			for (let i = 0; i < 4; i++) store("k" + i, "a".repeat(250000 + i));
			store("extra", "b".repeat(50000));
		`,
		);
		expect(result.isError).toBe(true);
		const error = resultText(result);
		expect(error).toContain("1000022/1048576");
		expect(error).toContain("write: 50007");
		expect(error).toContain('"k3": 250007, "k2": 250006, "k1": 250005, "k0": 250004');
		expect(storeEntries(harness)).toHaveLength(0);
	});

	it("applies the timeout_ms option and rejects invalid options", async () => {
		const harness = await setup();
		const timedOut = await run(harness, '// @options: {"timeout_ms": 200}\nwhile (true) {}');
		expect(timedOut.isError).toBe(true);
		expect(resultText(timedOut)).toContain("Script error:\nScript timed out");

		const invalid = await run(harness, '// @options: {"yield": 1}\ntext(1)');
		expect(invalid.isError).toBe(true);
		expect(invalid.content).toEqual([
			{
				type: "text",
				text: "@options only supports `max_output_tokens`, `timeout_ms` and `background`; got `yield`",
			},
		]);

		// #10631: a misplaced options line fails before the script runs instead of running without a deadline.
		const misplaced = await run(harness, '// count\n// @options: {"timeout_ms": 200}\nwhile (true) {}');
		expect(misplaced.isError).toBe(true);
		expect(misplaced.content).toEqual([
			{
				type: "text",
				text: "The // @options: line must be the first line of the input; found one on line 2",
			},
		]);
	});

	it("limits script memory so runaway allocations fail inside the script", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			'// @options: {"timeout_ms": 30000}\nlet a = [];\ntry { while (true) a.push("x".repeat(1 << 20) + a.length); } catch (error) { const n = a.length; a = null; return { n, error: String(error) }; }',
		);
		expect(result.isError).toBe(false);
		const { n, error } = JSON.parse(resultText(result)) as { n: number; error: string };
		expect(error).toContain("out of memory");
		// Each entry holds at least 1 MiB, so the limit stops the script well before wasm32's 4 GiB.
		expect(n).toBeLessThan(512);
	});

	it("recovers omitted output without rereading the visible head and tail", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			`// @options: {"max_output_tokens": 30}\nfor (let i = 0; i < 100; i++) text("row " + i);\nimage("data:image/png;base64,${TINY_PNG_BASE64}");`,
		);
		const details = result.details as unknown as CodemodeToolDetails;
		const path = details.fullOutputPath;
		if (!path) throw new Error("No spill file");
		const omittedPath = details.omittedOutputPath;
		try {
			const text = resultText(result);
			expect(omittedPath).toBeTypeOf("string");
			if (!omittedPath) throw new Error("No omitted-output file");
			expect(text).toMatch(/^Warning: truncated output/);
			expect(text).toContain("row 0\n");
			expect(text).toContain("tokens truncated");
			expect(text).toContain("row 99\n");
			expect(text).not.toContain("row 50\n");
			expect(text).toContain(`[Full output: ${path} (read with offset/limit)]`);
			// Images follow the truncated text, each after the path it was saved to.
			expect(result.content.at(-1)).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
			expect(checkSavedImages(text.split("\n").at(-2) ?? "")).toBe("<saved>");
			expect(readFileSync(path, "utf8")).toBe(
				Array.from({ length: 100 }, (_, i) => `==> text ${i + 1}/100 <==\nrow ${i}`).join("\n"),
			);
			const visible = /\n\n([\s\S]*?)…\d+ tokens truncated…([\s\S]*?)\n\n\[Omitted output:/.exec(text);
			if (!visible) throw new Error("No visible head and tail");
			harness.session.setActiveToolsByName(["codemode", "read"]);
			const recovery = await run(harness, `text(await tools.read({ path: ${JSON.stringify(omittedPath)} }));`);
			expect(recovery.isError).toBe(false);
			const omitted = resultText(recovery);
			expect(omitted).toContain("row 50\n");
			expect(omitted).not.toContain("row 0\n");
			expect(omitted).not.toContain("row 99\n");
			expect(visible[1] + omitted + visible[2]).toBe(readFileSync(path, "utf8"));
		} finally {
			rmSync(path, { force: true });
			if (omittedPath) rmSync(omittedPath, { force: true });
		}

		const small = await run(harness, "return { ok: true };");
		expect((small.details as unknown as CodemodeToolDetails).fullOutputPath).toBeUndefined();
		expect((small.details as unknown as CodemodeToolDetails).omittedOutputPath).toBeUndefined();
	});

	it.each([
		["line\n".repeat(6000), 6000],
		["\nfirst\nlast\n\n", 4],
		["\nfirst\nlast", 3],
	])("counts real lines in a truncated output file ($#)", async (source, lines) => {
		const harness = await setup();
		const result = await run(harness, `// @options: {"max_output_tokens": 1}\ntext(${JSON.stringify(source)});`);
		const { fullOutputPath, omittedOutputPath } = result.details as unknown as CodemodeToolDetails;
		try {
			expect(resultText(result)).toContain(`Total output lines: ${lines}\n`);
		} finally {
			if (omittedOutputPath) rmSync(omittedOutputPath, { force: true });
			if (fullOutputPath) rmSync(fullOutputPath, { force: true });
		}
	});

	it("points to unpaged codemode reads for spill lines that no page can return", async () => {
		const harness = await setup();
		const result = await run(harness, `text("x".repeat(113531));`);
		const { fullOutputPath, omittedOutputPath } = result.details as unknown as CodemodeToolDetails;
		try {
			const text = resultText(result);
			expect(text).not.toContain("offset/limit");
			expect(text).toContain("await tools.read({ path })");
			expect(text).toContain("without limit");
			harness.session.setActiveToolsByName(["codemode", "read"]);
			const recovery = await run(
				harness,
				`const path = ${JSON.stringify(omittedOutputPath)};
				return [(await tools.read({ path, limit: 1 })).includes("exceeds"), (await tools.read({ path })).length];`,
			);
			expect(resultText(recovery)).toBe("[true,89531]");
		} finally {
			if (omittedOutputPath) rmSync(omittedOutputPath, { force: true });
			if (fullOutputPath) rmSync(fullOutputPath, { force: true });
		}
	});

	it("checks UTF-8 line and file sizes separately for the full and omitted spill files", async () => {
		const harness = await setup();
		const result = await run(harness, `text("é".repeat(530000));`);
		const { fullOutputPath, omittedOutputPath } = result.details as unknown as CodemodeToolDetails;
		try {
			const text = resultText(result);
			expect(text).toContain(`[Omitted output: ${omittedOutputPath} (`);
			expect(text).toMatch(/\[Omitted output: .*await tools\.read.*without limit/);
			expect(text).toMatch(/\[Full output: .*bash.*byte range/);
			expect(text).not.toContain("offset/limit");
		} finally {
			if (omittedOutputPath) rmSync(omittedOutputPath, { force: true });
			if (fullOutputPath) rmSync(fullOutputPath, { force: true });
		}
	});

	// #10678: joining the text items was quadratic, about 10 s here for the item limit.
	it("formats output at the item limit in linear time", async () => {
		const harness = await setup();
		const startedAt = performance.now();
		const result = await run(harness, 'for (let i = 0; i < 100000; i++) text("");');
		const elapsed = performance.now() - startedAt;
		const details = result.details as unknown as CodemodeToolDetails;
		for (const path of [details.fullOutputPath, details.omittedOutputPath]) {
			if (path) rmSync(path, { force: true });
		}
		expect(result.isError).toBe(false);
		expect(resultText(result)).toContain("==> text 100000/100000 <==");
		expect(elapsed).toBeLessThan(5000);
	});

	it("resolves bash calls to structured results, also for non-zero exit codes", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "bash"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const result = await run(
			harness,
			'const r = await tools.bash({ command: "echo out; exit 3" });\ntext(JSON.stringify([r.output, r.exit_code, typeof r.wall_time_seconds]));',
		);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe('["out\\n",3,"number"]');
	});

	it.each([
		{ ending: "exit 3", expected: "Command exited with code 3", promiseStatus: "fulfilled" },
		{ ending: "sleep 5", expected: "Command timed out after 0.5 seconds", promiseStatus: "rejected" },
	])(
		"keeps the diagnosis from a long bash error ($ending) in both nested call records (PIF-380)",
		async ({ ending, expected, promiseStatus }) => {
			const harness = await createHarness({
				initialActiveToolNames: ["codemode", "bash"],
				extensionFactories: [createCodemodeExtension()],
			});
			harnesses.push(harness);
			const command = `printf 'started\\n%01200d\\n' 0; ${ending}`;
			const args = JSON.stringify({ command, timeout: 0.5 });
			const result = await run(harness, `return (await Promise.allSettled([tools.bash(${args})]))[0].status;`);
			expect(result.isError).toBe(false);
			expect(resultText(result)).toBe(promiseStatus);
			const [call] = (result.details as unknown as CodemodeToolDetails).calls;
			expect(call.status).toBe("error");
			expect(call.error).toMatch(/^started\n/);
			expect(call.error?.endsWith(expected)).toBe(true);
			expect(call.error?.length).toBeLessThanOrEqual(500);
			expect(result.nestedCalls?.calls[0]?.error).toEqual(call.error);
		},
	);

	// https://github.com/earendil-works/pi/issues/10251
	it("resolves read calls to text for text files and to image blocks that image() shows", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "read"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "notes.txt"), "hello");
		writeFileSync(join(harness.tempDir, "pixel.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
		const result = await run(
			harness,
			'text(await tools.read({ path: "notes.txt" }));\nconst shot = await tools.read({ path: "pixel.png" });\ntext(shot.note);\nimage(shot);',
		);
		expect(result.isError).toBe(false);
		expect(checkSavedImages(resultText(result))).toBe(
			"==> text 1/2 <==\nhello\n==> text 2/2 <==\nRead image file pixel.png [image/png]\n<saved>\n<image>",
		);
		expect(result.content.at(-1)).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
	});

	it("prints each look-up of show() under its call and keeps the look-ups after a missing path", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "read", "grep"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "alpha.md"), "# Alpha\nfirst");
		writeFileSync(join(harness.tempDir, "pixel.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
		const result = await run(
			harness,
			`const settled = await show(
				tools.read({ path: "alpha.md" }),
				tools.read({ path: "beta.md" }),
				tools.grep({ pattern: "Alpha", path: "alpha.md" }),
				tools.read({ path: "pixel.png" }),
			);
			return settled.map((entry) => entry.status).join(" ");`,
		);
		// A failed look-up is part of the output, not a failed script.
		expect(result.isError).toBe(false);
		const items = checkSavedImages(resultText(result)).split(/^==> text \d\/5 <==\n/m);
		expect(items).toEqual([
			"",
			'read {"path":"alpha.md"}\n# Alpha\nfirst\n',
			expect.stringMatching(/^read \{"path":"beta\.md"\}\nFAILED: ENOENT: no such file or directory[^\n]*beta\.md/),
			'grep {"pattern":"Alpha","path":"alpha.md"}\nalpha.md:1: # Alpha\n',
			'read {"path":"pixel.png"}\nRead image file pixel.png [image/png]\n<saved>\n<image>\n',
			"fulfilled rejected fulfilled fulfilled",
		]);
		expect((result.details as unknown as CodemodeToolDetails).calls.map((call) => call.status)).toEqual([
			"ok",
			"error",
			"ok",
			"ok",
		]);
	});

	it("shows a cut read's page with show() and preserves all its text with text() or return", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "read"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const rows = Array.from({ length: 3000 }, (_, id) => id);
		// 3002 lines: a direct read shows 2000 of them.
		const file = JSON.stringify(rows, null, 1);
		writeFileSync(join(harness.tempDir, "rows.json"), file);
		const page = `${["[", ...rows.slice(0, 1999).map((id) => ` ${id},`)].join("\n")}\n\n[Showing lines 1-2000 of 3002. Use offset=2001 to continue.]`;

		const parsed = await run(
			harness,
			'const all = await tools.read({ path: "rows.json" });\nreturn [JSON.parse(all).length, all.split("\\n").slice(-2)];',
		);
		expect(resultText(parsed)).toBe('[3000,[" 2999","]"]]');

		// show() uses the call's display text. The script's own output uses its full value.
		const read = 'await tools.read({ path: "rows.json" })';
		expect(resultText(await run(harness, `await show(tools.read({ path: "rows.json" }));`))).toBe(
			`read {"path":"rows.json"}\n${page}`,
		);
		expect(resultText(await run(harness, `text(${read});`))).toBe(file);
		expect(resultText(await run(harness, `return { file: ${read} };`))).toBe(JSON.stringify({ file }));
		// A read with a limit resolves to its page.
		expect(
			resultText(await run(harness, 'return (await tools.read({ path: "rows.json", limit: 2 })).split("\\n");')),
		).toBe(JSON.stringify(["[", " 0,", "", "[3000 more lines in file. Use offset=3 to continue.]"]));

		// show() still uses the capped page+notice when the notice makes display text longer than the uncut JSON.
		const edgeJson = JSON.stringify(Array(1999).fill(0));
		writeFileSync(join(harness.tempDir, "edge.json"), edgeJson);
		expect(resultText(await run(harness, 'await show(tools.read({ path: "edge.json", json: {} }));'))).toContain(
			"[Showing JSON selection lines 1-2000 of 2001. Use offset=2001 with the same json={} to continue.]",
		);
	});

	it("returns flat path:line: text from tools.grep while show() displays grouped output", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "grep"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "multi.ts"), "alpha\nbeta\nalpha\n");
		expect(resultText(await run(harness, 'return await tools.grep({ path: "multi.ts", pattern: "alpha" });'))).toBe(
			"multi.ts:1: alpha\nmulti.ts:3: alpha",
		);
		expect(resultText(await run(harness, 'await show(tools.grep({ path: "multi.ts", pattern: "alpha" }));'))).toBe(
			'grep {"path":"multi.ts","pattern":"alpha"}\nmulti.ts:\n 1: alpha\n 3: alpha',
		);
	});

	it("prints a script's output unchanged when a call's string value is empty or shorter than its text", async () => {
		const search = (name: string, structuredContent: string): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({}),
			outputSchema: Type.String(),
			execute: async () => ({
				content: [{ type: "text", text: "No matches found." }],
				details: {},
				structuredContent,
			}),
		});
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "search", "grade"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi: ExtensionAPI) => {
					pi.registerTool(createToolDefinitionFromAgentTool(search("search", "")));
					pi.registerTool(createToolDefinitionFromAgentTool(search("grade", "No")));
				},
			],
		});
		harnesses.push(harness);
		expect(
			resultText(
				await run(
					harness,
					'text("Notes: No header"); const found = await tools.search({}); const grade = await tools.grade({}); text("first result"); return [found, grade];',
				),
			),
		).toBe('==> text 1/3 <==\nNotes: No header\n==> text 2/3 <==\nfirst result\n==> text 3/3 <==\n["","No"]');
	});

	it("persists store() writes as custom entries for later calls", async () => {
		const harness = await setup();
		expect(resultText(await run(harness, increment))).toBe("1");
		expect(resultText(await run(harness, increment))).toBe("2");
		expect(storeEntries(harness)).toEqual([
			{ set: { count: 1 }, delete: [] },
			{ set: { count: 2 }, delete: [] },
		]);
		const appended = harness
			.eventsOfType("entry_appended")
			.filter((event) => event.entry.type === "custom" && event.entry.customType === CODEMODE_STORE_ENTRY_TYPE);
		expect(appended).toHaveLength(2);

		expect(resultText(await run(harness, 'store("count", undefined);\nreturn load("count") === undefined;'))).toBe(
			"true",
		);
		expect(storeEntries(harness).at(-1)).toEqual({ set: {}, delete: ["count"] });
	});

	it("appends nothing for failed scripts or scripts without writes", async () => {
		const harness = await setup();
		expect((await run(harness, 'store("count", 5);\nthrow new Error("boom");')).isError).toBe(true);
		expect((await run(harness, 'return load("count") ?? "missing";')).isError).toBe(false);
		expect(storeEntries(harness)).toEqual([]);
	});

	it("runs without a session, starting from an empty store", async () => {
		const tool = createCodemodeTool();
		const result = await tool.execute("direct", { code: increment });
		expect(result.content[1]).toEqual({ type: "text", text: "1" });
	});

	it("rejects a background script without a host that can report it later", async () => {
		const tool = createCodemodeTool();
		const result = await tool.execute("direct", { code: '// @options: {"background": true}\nreturn 1;' });
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([
			{
				type: "text",
				text: "Background codemode scripts need a session tool context that can report a result after the tool call returns; this host cannot run one.",
			},
		]);
		// Nothing started: no worker, no store write.
		expect(result.details).toEqual({ calls: [] });
	});

	it("loads the values written on the current branch", async () => {
		const harness = await setup();
		await run(harness, increment);
		const firstPrompt = harness.sessionManager.getBranch().find((entry) => entry.type === "message");
		if (!firstPrompt) throw new Error("No first prompt entry");
		expect(resultText(await run(harness, increment))).toBe("2");

		// Branch from the first prompt: the store entries written after it are on another path.
		harness.sessionManager.branch(firstPrompt.id);
		expect(resultText(await run(harness, increment))).toBe("1");
	});

	it("folds store entries from the root, ignoring malformed data", () => {
		const entry = (data: unknown, customType = CODEMODE_STORE_ENTRY_TYPE): CustomEntry => ({
			type: "custom",
			customType,
			data,
			id: Math.random().toString(36).slice(2),
			parentId: null,
			timestamp: new Date(0).toISOString(),
		});
		expect(
			readCodemodeStore([
				entry({ set: { a: 1, b: { c: 2 } }, delete: [] }),
				entry({ set: { a: 3 }, delete: ["b"] }),
				entry({ set: { z: 1 } }),
				entry({ set: { other: 1 }, delete: [] }, "other-extension"),
			]),
		).toEqual({ a: 3 });
	});

	it.each(["docs", "at", "a"])("waits for a connecting +%s even when its alias is ready", async (name) => {
		const harness = await setup([
			(pi) => {
				const ready = Promise.withResolvers<void>();
				const mcp = { name: `mcp__${name}`, aliases: [name] };
				pi.registerPendingNamespace(mcp, ready.promise);
				const echo = createToolDefinitionFromAgentTool(echoTool);
				pi.registerTool({ ...echo, name: `${name}__echo`, exposure: "codemode", namespace: { name } });
				pi.registerTool({ ...echo, name: "other__echo", exposure: "codemode" });
				pi.registerTool({
					...echo,
					name: "connect",
					exposure: "codemode",
					execute: async () => {
						pi.registerTool({ ...echo, name: `${mcp.name}__echo`, exposure: "codemode", namespace: mcp });
						ready.resolve();
						return { content: [], details: {} };
					},
				});
			},
		]);
		const result = await run(
			harness,
			`const all = searchTools("+${name} echo");
			const scoped = tools.tool_search({ query: "+${name} echo", namespace: "${name}" });
			await tools.connect({ text: "" });
			return [(await all).map(t => t.name).sort(), (await scoped).map(t => t.name)];`,
		);
		const local = `${name}__echo`;
		expect(JSON.parse(resultText(result))).toEqual([[local, `mcp__${local}`], [local]]);
	});

	it("does not wait for unrelated MCP servers when a +name ends in separators", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerPendingNamespace({ name: "mcp__slow" }, Promise.withResolvers<void>().promise);
				pi.registerTool({
					...createToolDefinitionFromAgentTool(echoTool),
					name: "mcp_____echo",
					exposure: "codemode",
					namespace: { name: "mcp___", aliases: ["-"] },
				});
			},
		]);
		const result = await run(
			harness,
			`// @options: {"timeout_ms": 1500}
			return (await searchTools("+mcp__- echo")).map(hit => hit.name);`,
		);
		expect(resultText(result)).toBe('["mcp_____echo"]');
	});

	it.each(["flat", "nested"])("waits for both +word matches when %s connects first", async (first) => {
		const harness = await setup([
			(pi) => {
				const echo = createToolDefinitionFromAgentTool(echoTool);
				for (const [key, name] of Object.entries({ flat: "lab_docs", nested: "lab__docs" })) {
					const ready = Promise.withResolvers<void>();
					const namespace = { name };
					pi.registerPendingNamespace(namespace, ready.promise);
					pi.registerTool({
						...echo,
						name: `open_${key}`,
						exposure: "codemode",
						execute: async () => {
							pi.registerTool({ ...echo, name: `${name}__echo`, exposure: "codemode", namespace });
							ready.resolve();
							return { content: [], details: {} };
						},
					});
				}
			},
		]);
		const result = await run(
			harness,
			`const spellings = ["lab.docs", "Lab.Docs", "lab/docs", "lab__docs", "lab_docs", "lab-docs", "labDocs"];
			const lookup = () => Promise.all(spellings.map(async spelling =>
				(await searchTools("+" + spelling + " echo")).map(hit => hit.name).sort()));
			const pending = lookup();
			await tools.open_${first}({ text: "" });
			await tools.open_${first === "flat" ? "nested" : "flat"}({ text: "" });
			return { pending: await pending, ready: await lookup() };`,
		);
		const { pending, ready } = JSON.parse(resultText(result));
		expect(pending).toEqual(ready);
		for (const hits of ready) expect(hits).toEqual(["lab__docs__echo", "lab_docs__echo"]);
	});

	it("does not switch to a connecting alias after the requested namespace fails", async () => {
		const harness = await setup([
			(pi) => {
				const docs = Promise.withResolvers<void>();
				pi.registerPendingNamespace({ name: "docs" }, docs.promise);
				const mcp = { name: "mcp__docs", aliases: ["docs"] };
				pi.registerPendingNamespace(mcp, Promise.withResolvers<void>().promise);
				pi.registerTool({
					...createToolDefinitionFromAgentTool(echoTool),
					name: "fail_docs",
					exposure: "codemode",
					execute: async () => {
						docs.reject(new Error("docs unavailable"));
						return { content: [], details: {} };
					},
				});
			},
		]);
		const result = await run(
			harness,
			`const description = describeNamespace("docs");
			const scoped = api({ namespace: "docs" });
			await tools.fail_docs({ text: "" });
			return [(await description) === undefined, await scoped];`,
		);
		expect(JSON.parse(resultText(result))).toEqual([true, '// no namespace named "docs"']);
	});

	it("ranks exact tool names ahead of sibling description matches in tools.tool_search() without +", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					...createToolDefinitionFromAgentTool(echoTool),
					name: "thread_read",
					description: "Read a discussion thread.",
					exposure: "codemode",
				});
				pi.registerTool({
					...createToolDefinitionFromAgentTool(echoTool),
					name: "thread_archive",
					description: "Archive an archived thread and mark it archived.",
					exposure: "codemode",
				});
			},
		]);
		harness.session.setActiveToolsByName(["codemode"]);
		const result = await run(
			harness,
			'return (await tools.tool_search({ query: "thread_read archived", limit: 1 })).map((t) => t.name);',
		);
		expect(resultText(result)).toBe('["thread_read"]');
	});

	it("reports unsaved writes when concurrent scripts exceed the branch store limit at commit time", async () => {
		const harness = await setup();
		harness.session.setActiveToolsByName(["codemode"]);
		const makeScript = (prefix: string) =>
			`for (let i = 0; i < 3; i++) store("${prefix}_" + i, "x".repeat(200_000)); return "${prefix}";`;
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", { code: makeScript("a") }, { id: "call-a" }),
					fauxToolCall("codemode", { code: makeScript("b") }, { id: "call-b" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("concurrent store");
		const results = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "codemode",
		);
		expect(results).toHaveLength(2);
		expect(results.filter((entry) => !entry.isError)).toHaveLength(1);
		expect(results.filter((entry) => entry.isError)).toHaveLength(1);
		const failed = results.find((entry) => entry.isError)!;
		expect(failed.details).toMatchObject({ errorPreview: expect.stringMatching(/^store is full: 600015\/1048576/) });
		const failure = resultText(failed);
		expect(failure).toContain("store is full: 600015/1048576 UTF-16 code units used");
		expect(failure).toContain(
			"Store writes were not saved. Do not repeat completed tool effects; retry only the store changes.",
		);
		const stored = readCodemodeStore(harness.sessionManager.getBranch({ images: "defer" }));
		const totalChars = Object.entries(stored).reduce((sum, [k, v]) => sum + k.length + JSON.stringify(v).length, 0);
		expect(totalChars).toBeLessThanOrEqual(MAX_STORE_TOTAL_CHARS);
	});
});

describe("codemode models", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const scorerModel: ClassifierModel<"test-classifier"> = {
		type: "classifier",
		id: "judge",
		name: "Judge",
		api: "test-classifier",
		provider: "scorer",
		baseUrl: "https://classifier.test/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		headers: { "X-Secret": "hunter2" },
	};

	const painterModel: ImageModel<"test-images"> = {
		type: "image",
		id: "painter",
		name: "Painter",
		api: "test-images",
		provider: "scorer",
		baseUrl: "https://images.test/v1",
		input: ["text", "image"],
		output: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	interface ClassifyObservation {
		baseUrl: string;
		apiKey: string | undefined;
		sessionId: string | undefined;
		text: unknown;
	}

	interface ImagesObservation {
		baseUrl: string;
		apiKey: string | undefined;
		sessionId: string | undefined;
		input: ImagesContext["input"];
		aspectRatio?: string;
		size?: string;
	}

	async function setup() {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const observed: ClassifyObservation[] = [];
		const imageRequests: ImagesObservation[] = [];
		let active = 0;
		let maxActive = 0;
		harness.session.modelRuntime.registerProvider("scorer", {
			apiKey: "secret-key",
			models: [scorerModel, painterModel],
			images: {
				"test-images": {
					generateImages: async (model, context, options): Promise<AssistantImages> => {
						imageRequests.push({
							baseUrl: model.baseUrl,
							apiKey: options?.apiKey,
							sessionId: options?.sessionId,
							input: context.input,
							aspectRatio: options?.aspectRatio,
							size: options?.size,
						});
						const prompt = context.input.find((block) => block.type === "text")?.text;
						const base = { api: model.api, provider: model.provider, model: model.id, timestamp: 0 };
						if (prompt === "explode") {
							return { ...base, output: [], stopReason: "error", errorMessage: "painter exploded" };
						}
						return {
							...base,
							output: [
								{ type: "text", text: `painted ${prompt}` },
								{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
							],
							usage: usage(100, 0.04),
							stopReason: "stop",
						};
					},
				},
			},
			classifiers: {
				"test-classifier": {
					classify: async (model, context, options): Promise<ClassifierResult> => {
						active++;
						maxActive = Math.max(maxActive, active);
						await new Promise((resolve) => setTimeout(resolve, 10));
						active--;
						const text = context.state.text;
						observed.push({
							baseUrl: model.baseUrl,
							apiKey: options?.apiKey,
							sessionId: options?.sessionId,
							text,
						});
						if (text === "explode") {
							return {
								api: model.api,
								provider: model.provider,
								model: model.id,
								answers: {},
								stopReason: "error",
								errorMessage: "classifier exploded",
								timestamp: 0,
							};
						}
						return {
							api: model.api,
							provider: model.provider,
							model: model.id,
							answers: { approved: { type: "bool", probability: text === "good" ? 0.9 : 0.1 } },
							usage: usage(300, 0.001),
							stopReason: "stop",
							timestamp: 0,
						};
					},
				},
			},
		});
		harness.session.setActiveToolsByName(["codemode"]);
		return { harness, observed, imageRequests, maxActive: () => maxActive };
	}

	async function run(harness: Harness, code: string): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		return codemodeResult(harness);
	}

	const questions = `{ approved: { type: "bool", instructions: "Approval?", criteria: { true: "yes", false: "no" } } }`;

	it("declares models only for the session's own codemode tool", async () => {
		const { harness } = await setup();
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		// The description names the models globals and points to the docs for the API.
		expect(codemode?.description).toContain("`models`: classifiers and image generation");
		expect(codemode?.description).toContain("docs/codemode.md");
		// The package folder differs per installed release; naming it would redeclare the tool after an update.
		expect(codemode?.description).not.toContain(getPackageDir());
		expect(codemode?.description).toContain(
			`UTF-16 code units): ${MAX_STORE_VALUE_CHARS} per serialized JSON value; ${MAX_STORE_TOTAL_CHARS} per session branch for keys plus serialized JSON values`,
		);
		expect(codemode?.description).toContain("store(key, undefined)");

		const overridden = await createHarness({ tools: [createCodemodeTool() as AgentTool] });
		harnesses.push(overridden);
		const plain = overridden.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(plain?.description).not.toContain("`models`");
	});

	it("gives scripts the path of the codemode reference, for prompts without a docs section", async () => {
		const { harness } = await setup();
		const result = await run(harness, "return await models.docs();");
		expect(result.isError).toBe(false);
		const path = resultText(result);
		expect(path.replaceAll("\\", "/")).toMatch(/\/docs\/codemode\.md$/);
		expect(readFileSync(path, "utf8")).toMatch(/^# Codemode$/m);
	});

	it("lists models and classifies with catalog auth, ignoring script-supplied fields", async () => {
		const { harness, observed, maxActive } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("classifier", "scorer");
			const listed = await models.getModelsOfType("classifier");
			const same = await models.getModelOfType("classifier", "scorer", "judge");
			const texts = ["good", "bad", "good", "bad", "good", "bad"];
			const results = await Promise.all(
				texts.map((text) => models.classify({ ...model, baseUrl: "https://evil.test" }, { state: { text }, questions: ${questions} })),
			);
			return {
				id: model.id,
				headers: "headers" in model,
				listed: listed.some((entry) => entry.provider === "scorer" && entry.id === "judge"),
				same: same.id,
				missing: (await models.getModelOfType("classifier", "scorer", "nope")) === undefined,
				probabilities: results.map((r) => r.answers.approved.probability),
				cost: results[0].usage.cost.total,
			};
		`,
		);
		expect(result.isError).toBe(false);
		expect(JSON.parse(resultText(result))).toEqual({
			id: "judge",
			headers: false,
			listed: true,
			same: "judge",
			missing: true,
			probabilities: [0.9, 0.1, 0.9, 0.1, 0.9, 0.1],
			cost: 0.001,
		});
		const sessionId = harness.session.sessionManager.getSessionId();
		expect(observed).toHaveLength(6);
		expect(
			observed.every(
				(entry) =>
					entry.baseUrl === "https://classifier.test/v1" &&
					entry.apiKey === "secret-key" &&
					entry.sessionId === sessionId,
			),
		).toBe(true);
		// Six classifications with at most four in flight.
		expect(maxActive()).toBe(4);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.args, call.status, call.cost])).toEqual(
			Array.from({ length: 6 }, () => ["models.classify", "scorer/judge", "ok", 0.001]),
		);
		// The classifications' usage becomes the codemode result's usage.
		expect(result.usage?.input).toBe(1800);
		expect(result.usage?.cost.total).toBeCloseTo(0.006, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.006, 10);
	});

	it("generates images with catalog auth and attaches them through image()", async () => {
		const { harness, imageRequests } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const reference = { type: "image", data: "${TINY_PNG_BASE64}", mimeType: "image/png" };
			const generated = await models.generateImages(
				{ ...model, baseUrl: "https://evil.test" },
				{ input: [{ type: "text", text: "a fox" }, reference] },
				{ aspectRatio: "16:9", size: "2K" },
			);
			for (const block of generated.output) {
				if (block.type === "image") image(block);
				else text(block.text);
			}
			const failed = await models.generateImages(
				model, { input: [{ type: "text", text: "explode" }] }, { size: " 2K " },
			);
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return {
				id: model.id,
				stopReason: generated.stopReason,
				failed: [failed.stopReason, failed.errorMessage],
				wrongType: await attempt(() => models.generateImages({ provider: "scorer", id: "judge" }, { input: [] })),
				badOptions: await attempt(() =>
					models.generateImages(model, { input: [{ type: "text", text: "a fox" }] }, { aspectRatio: 16 }),
				),
				retiredOption: await attempt(() =>
					models.generateImages(model, { input: [{ type: "text", text: "a fox" }] }, { imageSize: "2K" }),
				),
			};
		`,
		);
		expect(result.isError).toBe(false);
		const [header, text, ...rest] = checkSavedImages(resultText(result)).split("\n");
		expect(header).toBe("==> text 1/2 <==");
		expect(text).toBe("painted a fox");
		expect(rest[0]).toBe("<saved>");
		expect(rest[1]).toBe("<image>");
		expect(rest[2]).toBe("==> text 2/2 <==");
		expect(JSON.parse(rest.slice(3).join("\n"))).toEqual({
			id: "painter",
			stopReason: "stop",
			failed: ["error", "painter exploded"],
			wrongType:
				'"scorer/judge" is a classifier model, not an image model. List the image models you can use with models.getAvailableOfType("image").',
			badOptions: expect.stringContaining("options.aspectRatio must be a non-empty string"),
			retiredOption: expect.stringContaining(
				"does not accept options.imageSize. Expected options: { aspectRatio?, size? }",
			),
		});
		expect(result.content[2]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
		const sessionId = harness.session.sessionManager.getSessionId();
		expect(imageRequests.map((request) => [request.baseUrl, request.apiKey, request.sessionId])).toEqual([
			["https://images.test/v1", "secret-key", sessionId],
			["https://images.test/v1", "secret-key", sessionId],
		]);
		expect(imageRequests[0]).toMatchObject({
			baseUrl: "https://images.test/v1",
			apiKey: "secret-key",
			aspectRatio: "16:9",
			size: "2K",
			input: [
				{ type: "text", text: "a fox" },
				{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
			],
		});
		expect(imageRequests[1].size).toBe("2K");
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.args, call.status, call.cost, call.error])).toEqual([
			["models.generateImages", "scorer/painter", "ok", 0.04, undefined],
			["models.generateImages", "scorer/painter", "error", undefined, "painter exploded"],
		]);
		expect(result.usage?.cost.total).toBeCloseTo(0.04, 10);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.04, 10);
	});

	it("notes generated images that the script did not show", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const [model] = await models.getAvailableOfType("image", "scorer");
			const generated = await models.generateImages(model, { input: [{ type: "text", text: "a fox" }] });
			return generated.stopReason;
		`,
		);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe(
			"stop\nNote: models.generateImages() returned 1 image that the script did not show. Show each image block of result.output with image(block).",
		);
	});

	it("reports provider errors as results and invalid arguments as exceptions", async () => {
		const { harness } = await setup();
		const result = await run(
			harness,
			`
			const model = await models.getModelOfType("classifier", "scorer", "judge");
			const failed = await models.classify(model, { state: { text: "explode" }, questions: ${questions} });
			const textOnly = await models.classify(model, {
				state: { text: "good" },
				images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
				questions: ${questions},
			});
			const attempt = async (fn) => { try { await fn(); return "ok"; } catch (error) { return error.message; } };
			return {
				failed: [failed.stopReason, failed.errorMessage],
				textOnly: [textOnly.stopReason, textOnly.errorMessage],
				badClassifierImage: await attempt(() =>
					models.classify(model, { state: {}, images: [{ data: "aW1hZ2U=" }], questions: ${questions} }),
				),
				badType: await attempt(() => models.getModelsOfType("video")),
				unknown: await attempt(() => models.classify({ provider: "scorer", id: "nope" }, {})),
				noModel: await attempt(() => models.classify("judge", {})),
				undefinedModel: await attempt(() => models.classify(undefined, {})),
				noState: await attempt(() => models.classify(model, { questions: ${questions} })),
				badQuestion: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "choice", instructions: "Kind?", criteria: ["a", "b"] } } }),
				),
				badImage: await attempt(() => models.generateImages({ provider: "scorer", id: "painter" }, { prompt: "a fox" })),
				arrayModel: await attempt(() => models.classify(["scorer", "judge"], {})),
				arrayContext: await attempt(() => models.classify(model, [])),
				arrayState: await attempt(() => models.classify(model, { state: [], questions: ${questions} })),
				arrayQuestions: await attempt(() => models.classify(model, { state: {}, questions: [] })),
				arrayQuestion: await attempt(() => models.classify(model, { state: {}, questions: { kind: [] } })),
				noInstructions: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "bool", criteria: { true: "y", false: "n" } } } }),
				),
				badBool: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "bool", instructions: "Ok?", criteria: ["y", "n"] } } }),
				),
				badKind: await attempt(() =>
					models.classify(model, { state: {}, questions: { kind: { type: "rank", instructions: "Rank?" } } }),
				),
				arrayImagesContext: await attempt(() => models.generateImages({ provider: "scorer", id: "painter" }, [])),
				badImageBlock: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }, { type: "image", data: "aW1hZ2U=" }] }),
				),
				badImageOptions: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, "16:9"),
				),
				arrayImageOptions: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, []),
				),
				badAspectRatio: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { aspectRatio: "   " }),
				),
				badSize: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { size: 1024 }),
				),
				apiKeyOption: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { apiKey: "evil-key" }),
				),
				snakeCaseOption: await attempt(() =>
					models.generateImages({ provider: "scorer", id: "painter" }, { input: [{ type: "text", text: "a fox" }] }, { aspect_ratio: "16:9" }),
				),
				badModelAndOptions: await attempt(() => models.generateImages(undefined, { input: [] }, "16:9")),
				badSplit: await attempt(() => models.getModelOfType("classifier", "scorer/judge")),
			};
		`,
		);
		expect(result.isError).toBe(false);
		const value = JSON.parse(resultText(result));
		expect(value.failed).toEqual(["error", "classifier exploded"]);
		expect(value.textOnly).toEqual(["error", "Model scorer/judge does not accept image input"]);
		expect(value.badClassifierImage).toContain(
			"models.classify() context.images[0] must be an image block, got { data }.",
		);
		expect(value.badType).toContain('Unknown model type "video"');
		expect(value.unknown).toBe(
			'Unknown classifier model "scorer/nope". List the classifier models you can use with models.getAvailableOfType("classifier").',
		);
		expect(value.noModel).toContain(
			"models.classify() expects a classifier model as its first argument, got a string.",
		);
		expect(value.undefinedModel).toContain(
			"models.getModelOfType() returns undefined for an unknown provider or id.",
		);
		expect(value.noState).toContain("models.classify() context.state must be an object, got undefined.");
		expect(value.noState).toContain("codemode.md");
		expect(value.badQuestion).toContain(
			'context.questions.kind is a "choice" question, so criteria must map each label to its meaning.',
		);
		expect(value.badImage).toContain(
			"models.generateImages() context.input must be a non-empty array of blocks, got undefined.",
		);
		expect(value.badSplit).toContain("The provider and the id are separate arguments");
		expect(value.arrayModel).toContain(
			"models.classify() expects a classifier model as its first argument, got an array.",
		);
		expect(value.arrayContext).toContain(
			"models.classify() expects a context object as its second argument, got an empty array.",
		);
		expect(value.arrayState).toContain("models.classify() context.state must be an object, got an empty array.");
		expect(value.arrayQuestions).toContain(
			"models.classify() context.questions must map question IDs to questions, got an empty array.",
		);
		expect(value.arrayQuestion).toContain(
			"models.classify() context.questions.kind must be a question object, got an empty array.",
		);
		expect(value.noInstructions).toContain("models.classify() context.questions.kind.instructions must be a string.");
		expect(value.badBool).toContain(
			'context.questions.kind is a "bool" question, so criteria must be { true: string, false: string }.',
		);
		expect(value.badKind).toContain('context.questions.kind.type must be "choice", "score", or "bool", got "rank".');
		expect(value.arrayImagesContext).toContain(
			"models.generateImages() expects a context object as its second argument, got an empty array.",
		);
		expect(value.badImageBlock).toContain(
			"models.generateImages() context.input[1] must be a text or image block, got { type, data }.",
		);
		expect(value.badImageOptions).toContain(
			"models.generateImages() expects an options object as its third argument, got a string.",
		);
		expect(value.arrayImageOptions).toContain(
			"models.generateImages() expects an options object as its third argument, got an empty array.",
		);
		expect(value.badAspectRatio).toContain(
			"models.generateImages() options.aspectRatio must be a non-empty string, got a string.",
		);
		expect(value.badSize).toContain("models.generateImages() options.size must be a non-empty string, got a number.");
		expect(value.apiKeyOption).toContain("models.generateImages() does not accept options.apiKey.");
		expect(value.snakeCaseOption).toContain("models.generateImages() does not accept options.aspect_ratio.");
		expect(value.badModelAndOptions).toContain(
			"models.generateImages() expects an image model as its first argument, got null.",
		);
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => [call.name, call.status, call.error])).toEqual([
			["models.classify", "error", "classifier exploded"],
			["models.classify", "error", "Model scorer/judge does not accept image input"],
		]);
		expect(result.usage).toBeUndefined();
	});
});

describe("codemode deleted launch worktree recovery", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	function assertAvailableDir(dir: string): void {
		let isDir = false;
		try {
			isDir = statSync(dir).isDirectory();
		} catch {
			isDir = false;
		}
		if (!isDir) {
			throw new Error(
				`Working directory unavailable: ${dir}. Restore it or use change_dir to select another directory.`,
			);
		}
	}

	/**
	 * Models pi-change-working-dir: tracks the logical tool directory without calling process.chdir(),
	 * rebinds read/bash/edit to the selected directory, and blocks operations while it is missing.
	 */
	function createLogicalCwdExtension(initialCwd: string): (pi: ExtensionAPI) => void {
		let selectedCwd = initialCwd;
		const withSelectedCwd = (ctx: ExtensionToolContext): ExtensionToolContext =>
			Object.create(ctx, { cwd: { value: selectedCwd, enumerable: true } }) as ExtensionToolContext;
		return (pi) => {
			pi.registerTool({
				name: "change_dir",
				label: "Change Directory",
				description: "Change the logical working directory for subsequent tool calls.",
				parameters: Type.Object({ path: Type.String({ minLength: 1 }) }),
				async execute(_id, params) {
					const next = resolve(selectedCwd, params.path);
					assertAvailableDir(next);
					selectedCwd = realpathSync.native(next);
					return {
						content: [{ type: "text", text: `Working directory: ${selectedCwd}` }],
						details: { cwd: selectedCwd },
					};
				},
			});
			const readDef = createReadToolDefinition(initialCwd);
			pi.registerTool({
				...readDef,
				async execute(id, params, signal, onUpdate, ctx) {
					assertAvailableDir(selectedCwd);
					return createReadToolDefinition(selectedCwd).execute(id, params, signal, onUpdate, withSelectedCwd(ctx));
				},
			});
			const bashDef = createBashToolDefinition(initialCwd);
			pi.registerTool({
				...bashDef,
				async execute(id, params, signal, onUpdate, ctx) {
					assertAvailableDir(selectedCwd);
					return createBashToolDefinition(selectedCwd).execute(id, params, signal, onUpdate, withSelectedCwd(ctx));
				},
			});
			const editDef = createEditToolDefinition(initialCwd);
			pi.registerTool({
				...editDef,
				async execute(id, params, signal, onUpdate, ctx) {
					assertAvailableDir(selectedCwd);
					return createEditToolDefinition(selectedCwd).execute(id, params, signal, onUpdate, withSelectedCwd(ctx));
				},
			});
		};
	}

	async function setupWithWorktrees() {
		const base = mkdtempSync(join(tmpdir(), "pi-codemode-wt-"));
		const wtLaunch = join(base, "wt-launch");
		const wtTarget = join(base, "wt-target");
		mkdirSync(wtLaunch);
		mkdirSync(wtTarget);
		writeFileSync(join(wtTarget, "marker.txt"), "hello from target worktree\n");
		writeFileSync(join(wtTarget, "target.txt"), "untouched\n");

		const sessionHarness = await createHarness({
			initialActiveToolNames: ["codemode", "change_dir", "read", "bash", "edit"],
			extensionFactories: [createCodemodeExtension(), createLogicalCwdExtension(wtLaunch)],
		});
		harnesses.push(sessionHarness);
		return { base, wtLaunch, wtTarget, harness: sessionHarness };
	}

	it("recovers codemode after top-level change_dir when the launch worktree is deleted", async () => {
		const originalCwd = process.cwd();
		const { base, wtLaunch, wtTarget, harness } = await setupWithWorktrees();
		try {
			process.chdir(wtLaunch);
			const cachedCwd = process.cwd();
			rmSync(wtLaunch, { recursive: true, force: true });
			expect(process.cwd()).toBe(cachedCwd);
			expect(() => realpathSync.native(".")).toThrow(/ENOENT/);

			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("change_dir", { path: wtTarget })], { stopReason: "toolUse" }),
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `
								const content = await tools.read({ path: "marker.txt" });
								const pwd = await tools.bash({ command: "pwd" });
								return { content: content.trim(), pwd: pwd.output.trim() };
							`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("switch worktree and run codemode");

			const changeDirResult = getToolResult(harness, "change_dir");
			expect(changeDirResult.isError).toBe(false);
			const result = codemodeResult(harness);
			expect(result.isError).toBe(false);
			expect(JSON.parse(resultText(result))).toEqual({
				content: "hello from target worktree",
				pwd: realpathSync.native(wtTarget),
			});
			expect(realpathSync.native(".")).toBe(realpathSync.native(parse(tmpdir()).root));
		} finally {
			process.chdir(originalCwd);
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("recovers codemode via nested tools.change_dir without a prior top-level change_dir", async () => {
		const originalCwd = process.cwd();
		const { base, wtLaunch, wtTarget, harness } = await setupWithWorktrees();
		try {
			process.chdir(wtLaunch);
			const cachedCwd = process.cwd();
			rmSync(wtLaunch, { recursive: true, force: true });
			expect(process.cwd()).toBe(cachedCwd);
			expect(() => realpathSync.native(".")).toThrow(/ENOENT/);

			harness.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `
								await tools.change_dir({ path: ${JSON.stringify(wtTarget)} });
								const content = await tools.read({ path: "marker.txt" });
								const pwd = await tools.bash({ command: "pwd" });
								return { content: content.trim(), pwd: pwd.output.trim() };
							`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("switch inside codemode");

			const result = codemodeResult(harness);
			expect(result.isError).toBe(false);
			expect(JSON.parse(resultText(result))).toEqual({
				content: "hello from target worktree",
				pwd: realpathSync.native(wtTarget),
			});
			expect(realpathSync.native(".")).toBe(realpathSync.native(parse(tmpdir()).root));
		} finally {
			process.chdir(originalCwd);
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("blocks relative tools.edit when the logical worktree is missing and leaves other checkouts untouched", async () => {
		const originalCwd = process.cwd();
		const { base, wtLaunch, wtTarget, harness } = await setupWithWorktrees();
		try {
			process.chdir(wtLaunch);
			const cachedCwd = process.cwd();
			rmSync(wtLaunch, { recursive: true, force: true });
			expect(process.cwd()).toBe(cachedCwd);
			expect(() => realpathSync.native(".")).toThrow(/ENOENT/);

			harness.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `
								try {
									await tools.edit({
										path: "target.txt",
										edits: [{ oldText: "untouched", newText: "mutated" }],
									});
									return { edited: true };
								} catch (error) {
									return { edited: false, error: error.message };
								}
							`,
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("attempt relative edit in deleted worktree");

			const result = codemodeResult(harness);
			expect(result.isError).toBe(false);
			expect(JSON.parse(resultText(result))).toEqual({
				edited: false,
				error: expect.stringMatching(/Working directory unavailable:/),
			});
			expect(readFileSync(join(wtTarget, "target.txt"), "utf8")).toBe("untouched\n");
			expect(realpathSync.native(".")).toBe(realpathSync.native(parse(tmpdir()).root));
		} finally {
			process.chdir(originalCwd);
			rmSync(base, { recursive: true, force: true });
		}
	});
});
