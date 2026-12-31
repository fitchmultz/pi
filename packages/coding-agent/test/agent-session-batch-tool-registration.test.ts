import { fauxAssistantMessage, getCurrentTools, type Tool, type TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionAPI, ToolLoadout } from "../src/core/extensions/types.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createHarness } from "./suite/harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

describe("AgentSession batch inactive tool registration", () => {
	it("coalesces prepareLoadout when many codemode tools register in one tick while keeping lookups immediate", async () => {
		const prepareLoadout = vi.fn<(loadout: ToolLoadout) => { descriptions: { codemode: string } }>((loadout) => ({
			descriptions: {
				codemode: `Codemode with ${loadout.callable.length} callable tools`,
			},
		}));
		let capturedApi: ExtensionAPI | undefined;

		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				capturedApi = pi;
				pi.registerTool({
					name: "codemode",
					label: "Codemode",
					description: "Codemode",
					parameters: Type.Object({}),
					prepareLoadout,
					async execute() {
						return { content: [{ type: "text", text: "ok" }], details: undefined };
					},
				});
			},
		]);
		const resourceLoader = createTestResourceLoader({ extensionsResult });

		const { session } = await createAgentSession({
			cwd: process.cwd(),
			resourceLoader,
			sessionManager: SessionManager.inMemory(process.cwd()),
			settingsManager: SettingsManager.inMemory(),
		});

		try {
			await session.bindExtensions({});
			prepareLoadout.mockClear();

			if (!capturedApi) {
				throw new Error("Expected extension API");
			}
			const count = 150;
			for (let i = 0; i < count; i++) {
				capturedApi.registerTool({
					name: `mcp__demo__tool_${i}`,
					label: `Tool ${i}`,
					description: `Demo tool ${i}`,
					exposure: "codemode",
					namespace: { name: "mcp_demo" },
					parameters: Type.Object({ query: Type.String() }),
					async execute() {
						return { content: [{ type: "text", text: "ok" }], details: undefined };
					},
				});
			}

			// Tool registry lookups and synchronous session.state.tools reads flush lazily at most once.
			expect(session.getAllTools().filter((tool) => tool.name.startsWith("mcp__demo__"))).toHaveLength(count);
			expect(session.getToolDefinition("mcp__demo__tool_149")?.description).toBe("Demo tool 149");
			const declarations = capturedApi.getModelToolDeclarations?.();
			const codemodeTool = session.state.tools.find((tool) => tool.name === "codemode");
			expect(codemodeTool?.description).toContain(`${count + session.getActiveToolNames().length} callable tools`);
			expect(declarations?.find((tool) => tool.name === "codemode")?.description).toBe(codemodeTool?.description);
			expect(session.systemPrompt).toContain("codemode");
			await Promise.resolve();
			expect(prepareLoadout).toHaveBeenCalledTimes(1);
		} finally {
			await session.dispose();
		}
	});

	it("flushes dirty prepareLoadout descriptions before agent.prepareRequest runs", async () => {
		let capturedApi: ExtensionAPI | undefined;
		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				capturedApi = pi;
				pi.registerTool({
					name: "codemode",
					label: "Codemode",
					description: "Codemode",
					parameters: Type.Object({}),
					prepareLoadout: (loadout: ToolLoadout) => ({
						descriptions: {
							codemode: `Codemode (${loadout.callable.length} callable)`,
						},
					}),
					async execute() {
						return { content: [{ type: "text", text: "ok" }], details: undefined };
					},
				});
			},
		]);
		const resourceLoader = createTestResourceLoader({ extensionsResult });

		const { session } = await createAgentSession({
			cwd: process.cwd(),
			resourceLoader,
			sessionManager: SessionManager.inMemory(process.cwd()),
			settingsManager: SettingsManager.inMemory(),
		});

		try {
			await session.bindExtensions({});
			if (!capturedApi) {
				throw new Error("Expected extension API");
			}
			const beforeCallable = session.getCallableToolNames().length;
			capturedApi.registerTool({
				name: "mcp__demo__late_tool",
				label: "Late Tool",
				description: "Late tool",
				exposure: "codemode",
				namespace: { name: "mcp_demo" },
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: "ok" }], details: undefined };
				},
			});

			// Synchronous getActiveToolNames() and systemPrompt reads immediately after batch registration
			// must auto-flush the dirty tool loadout before the coalesced microtask runs.
			expect(session.getActiveToolNames()).toContain("codemode");
			expect(session.systemPrompt).toContain("codemode");

			// Call prepareRequest immediately before the microtask flush runs.
			const prepared = await session.agent.prepareRequest?.(
				{
					context: { messages: [], tools: [] },
					model: session.agent.state.model,
					thinkingLevel: session.agent.state.thinkingLevel,
				},
				new AbortController().signal,
			);
			const codemodeTool = prepared?.context?.tools?.find((tool) => tool.name === "codemode");
			expect(codemodeTool?.description).toBe(`Codemode (${beforeCallable + 1} callable)`);
		} finally {
			await session.dispose();
		}
	});

	it.each(["on", "only"] as const)("reports the current model declarations in Codemode %s mode", async (mode) => {
		let api: ExtensionAPI | undefined;
		let availableDuringLoad = true;
		const stats = {
			name: "stats",
			label: "Stats",
			description: "Returns structured stats.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: undefined }),
		};
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", stats.name],
			extensionFactories: [
				createCodemodeExtension({ mode }),
				(pi) => {
					api = pi;
					availableDuringLoad = pi.getModelToolDeclarations !== undefined;
					pi.registerTool({ ...stats, outputSchema: Type.Object({ files: Type.Number() }) });
				},
			],
		});
		onTestFinished(() => harness.cleanup());
		if (!api) {
			throw new Error("Expected extension API");
		}
		await harness.session.bindExtensions({});

		const requests: Tool[][] = [];
		const record = (context: TranscriptContext) => {
			requests.push(getCurrentTools(context.messages));
			return fauxAssistantMessage("ok");
		};
		harness.setResponses([record, record]);
		await harness.session.prompt("Before registration");
		const activeNames = api.getActiveTools();
		const before = api.getModelToolDeclarations?.();

		api.registerTool({ ...stats, outputSchema: Type.Object({ folders: Type.Number() }) });
		const after = api.getModelToolDeclarations?.();
		expect(api.getActiveTools()).toEqual(activeNames);
		expect(activeNames).toContain(stats.name);
		expect(api.getAllTools().find((tool) => tool.name === stats.name)?.description).toBe(stats.description);
		await harness.session.prompt("After registration");

		const presented =
			mode === "on"
				? requests.slice(0, 2).map((tools) => tools.find((tool) => tool.name === stats.name)?.description)
				: requests.map((tools) => tools.map((tool) => tool.name));
		const annotated = [
			expect.stringContaining("Codemode returns `{ files }`"),
			expect.stringContaining("Codemode returns `{ folders }`"),
		];
		expect(presented).toEqual(mode === "on" ? annotated : [["codemode"], ["codemode"]]);
		expect(requests[1]?.find((tool) => tool.name === "codemode")?.constrainedSampling).toMatchObject({
			type: "grammar",
		});
		expect(availableDuringLoad).toBe(false);
		expect(before).toEqual(requests[0]);
		expect(after).toEqual(requests[1]);
	});
});
