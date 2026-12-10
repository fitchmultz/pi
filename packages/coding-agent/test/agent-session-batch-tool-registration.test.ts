import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ToolLoadout } from "../src/core/extensions/types.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

describe("AgentSession batch inactive tool registration", () => {
	it("coalesces prepareLoadout when many codemode tools register in one tick while keeping lookups immediate", async () => {
		const prepareLoadout = vi.fn((loadout: ToolLoadout) => ({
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

			const count = 150;
			for (let i = 0; i < count; i++) {
				capturedApi!.registerTool({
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
			const codemodeTool = session.state.tools.find((tool) => tool.name === "codemode");
			expect(codemodeTool?.description).toContain(`${count + session.getActiveToolNames().length} callable tools`);
			expect(session.systemPrompt).toContain("codemode");
			await Promise.resolve();
			expect(prepareLoadout).toHaveBeenCalledTimes(1);
		} finally {
			session.dispose();
		}
	});
});
