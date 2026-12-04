import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createBashTool } from "../src/core/tools/bash.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";

describe("AgentSession dynamic tool registration", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-dynamic-tool-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("exposes session state before custom bash spawn hooks and supports opting out", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.create(tempDir, join(agentDir, "sessions"), { id: "bash-env-test" });
		let sessionEnv: NodeJS.ProcessEnv | undefined;
		let optedOutEnv: NodeJS.ProcessEnv | undefined;
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					pi.registerTool(
						createBashTool(tempDir, {
							spawnHook: (ctx) => {
								sessionEnv = ctx.env;
								return ctx;
							},
						}),
					);
					pi.registerTool({
						...createBashTool(tempDir, {
							exposeSessionEnvironment: false,
							spawnHook: (ctx) => {
								optedOutEnv = ctx.env;
								return ctx;
							},
						}),
						name: "bash_without_session_env",
						label: "bash without session env",
					});
				},
			],
		});
		await resourceLoader.reload();

		const model = claudeSonnet45;
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model,
			thinkingLevel: "high",
			settingsManager,
			sessionManager,
			resourceLoader,
		});

		const bashTool = session.agent.state.tools.find((tool) => tool.name === "bash")!;
		expect(session.systemPrompt).toContain(
			"You can inspect PI_* environment variables for current model and session details.",
		);
		await bashTool.execute("bash-env", { command: "printf ok" });
		expect(sessionEnv).toMatchObject({
			PI_SESSION_ID: session.sessionId,
			PI_SESSION_FILE: session.sessionFile,
			PI_PROVIDER: model.provider,
			PI_MODEL: model.id,
			PI_REASONING_LEVEL: session.thinkingLevel,
		});

		const optedOutBashTool = session.agent.state.tools.find((tool) => tool.name === "bash_without_session_env")!;
		await optedOutBashTool.execute("bash-no-env", { command: "printf ok" });
		expect(optedOutEnv).not.toHaveProperty("PI_SESSION_ID");
		expect(optedOutEnv).not.toHaveProperty("PI_SESSION_FILE");
		expect(optedOutEnv).not.toHaveProperty("PI_PROVIDER");
		expect(optedOutEnv).not.toHaveProperty("PI_MODEL");
		expect(optedOutEnv).not.toHaveProperty("PI_REASONING_LEVEL");

		session.dispose();
	});

	it("refreshes tool registry when tools are registered after initialization", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory();

		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						pi.registerTool({
							name: "dynamic_tool",
							label: "Dynamic Tool",
							description: "Tool registered from session_start",
							promptSnippet: "Run dynamic test behavior",
							promptGuidelines: ["Use dynamic_tool when the user asks for dynamic behavior tests."],
							parameters: Type.Object({}),
							execute: async () => ({
								content: [{ type: "text", text: "ok" }],
								details: {},
							}),
						});
					});
				},
			],
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: claudeSonnet45,
			settingsManager,
			sessionManager,
			resourceLoader,
		});

		expect(session.getAllTools().map((tool) => tool.name)).not.toContain("dynamic_tool");

		await session.bindExtensions({});

		const allTools = session.getAllTools();
		const dynamicTool = allTools.find((tool) => tool.name === "dynamic_tool");
		const readTool = allTools.find((tool) => tool.name === "read");

		expect(allTools.map((tool) => tool.name)).toContain("dynamic_tool");
		expect(dynamicTool?.promptGuidelines).toEqual([
			"Use dynamic_tool when the user asks for dynamic behavior tests.",
		]);
		expect(dynamicTool?.sourceInfo).toMatchObject({
			path: "<inline:1>",
			source: "inline",
			scope: "temporary",
			origin: "top-level",
		});
		expect(readTool?.sourceInfo).toMatchObject({
			path: "builtin:read",
			source: "builtin",
			scope: "temporary",
			origin: "top-level",
		});
		expect(session.getActiveToolNames()).toContain("dynamic_tool");
		expect(session.systemPrompt).toContain("- dynamic_tool: Run dynamic test behavior");
		expect(session.systemPrompt).toContain("- Use dynamic_tool when the user asks for dynamic behavior tests.");

		session.dispose();
	});

	it("returns source metadata for SDK custom tools", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: claudeSonnet45,
			settingsManager,
			sessionManager,
			resourceLoader,
			customTools: [
				{
					name: "sdk_tool",
					label: "SDK Tool",
					description: "Tool registered through createAgentSession",
					parameters: Type.Object({}),
					execute: async () => ({
						content: [{ type: "text", text: "ok" }],
						details: {},
					}),
				},
			],
		});

		const sdkTool = session.getAllTools().find((tool) => tool.name === "sdk_tool");
		expect(sdkTool?.sourceInfo).toMatchObject({
			path: "<sdk:sdk_tool>",
			source: "sdk",
			scope: "temporary",
			origin: "top-level",
		});
		expect(session.getActiveToolNames()).toContain("sdk_tool");

		session.dispose();
	});

	it("keeps custom tools active but omits them from available tools when promptSnippet is not provided", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory();

		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						pi.registerTool({
							name: "hidden_tool",
							label: "Hidden Tool",
							description: "Description should not appear in available tools",
							parameters: Type.Object({}),
							execute: async () => ({
								content: [{ type: "text", text: "ok" }],
								details: {},
							}),
						});
					});
				},
			],
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: claudeSonnet45,
			settingsManager,
			sessionManager,
			resourceLoader,
		});

		await session.bindExtensions({});

		expect(session.getAllTools().map((tool) => tool.name)).toContain("hidden_tool");
		expect(session.getActiveToolNames()).toContain("hidden_tool");
		expect(session.systemPrompt).not.toContain("hidden_tool");
		expect(session.systemPrompt).not.toContain("Description should not appear in available tools");

		session.dispose();
	});

	it("keeps SDK tools allowlists permissive and warns when unloaded CLI built-in extension tools are requested", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const settingsManager = SettingsManager.inMemory();
			const model = claudeSonnet45;

			const unloadedLoader = new DefaultResourceLoader({
				cwd: tempDir,
				agentDir,
				settingsManager,
				noExtensions: true,
			});
			await unloadedLoader.reload();

			const created = await createAgentSession({
				cwd: tempDir,
				agentDir,
				model,
				settingsManager,
				sessionManager: SessionManager.inMemory(),
				resourceLoader: unloadedLoader,
				tools: [
					"bash",
					"codemode",
					"background_command",
					"change_dir",
					"mcp",
					"mcp__docs__search",
					"nonexistent_tool",
					"constructor",
					"__proto__",
				],
			});
			const expectedMessages = [
				'Tool "codemode" was requested in tools, but its built-in extension is not loaded (SDK hosts add createCodemodeExtension() to DefaultResourceLoader extensionFactories).',
				'Tool "background_command" was requested in tools, but its built-in extension is not loaded (SDK hosts add createBackgroundCommandExtension() to DefaultResourceLoader extensionFactories).',
				'Tool "change_dir" was requested in tools, but its built-in extension is not loaded (SDK hosts add createChangeWorkingDirExtension() to DefaultResourceLoader extensionFactories).',
				'Tool "mcp__docs__search" was requested in tools, but its built-in extension is not loaded (SDK hosts add createMcpExtension() to DefaultResourceLoader extensionFactories).',
			];
			expect(created.session.getActiveToolNames()).toEqual(["bash"]);
			expect(created.diagnostics).toEqual(expectedMessages.map((message) => ({ type: "warning", message })));
			expect(warnSpy.mock.calls.map(([msg]) => String(msg))).toEqual(expectedMessages);
			created.session.dispose();

			warnSpy.mockClear();
			const modifierSession = await createAgentSession({
				cwd: tempDir,
				agentDir,
				model,
				settingsManager,
				sessionManager: SessionManager.inMemory(),
				resourceLoader: unloadedLoader,
				tools: ["+tool_search", "+list_mcp_resources", "+mcp", "-codemode"],
			});
			const expectedModifierMessages = [
				'Tool "tool_search" was requested in tools, but its built-in extension is not loaded (SDK hosts add createToolSearchExtension() to DefaultResourceLoader extensionFactories).',
				'Tool "list_mcp_resources" was requested in tools, but its built-in extension is not loaded (SDK hosts add createMcpExtension() to DefaultResourceLoader extensionFactories).',
			];
			expect(modifierSession.diagnostics).toEqual(
				expectedModifierMessages.map((message) => ({ type: "warning", message })),
			);
			expect(warnSpy.mock.calls.map(([msg]) => String(msg))).toEqual(expectedModifierMessages);
			modifierSession.session.dispose();

			warnSpy.mockClear();
			const services = await createAgentSessionServices({
				cwd: tempDir,
				agentDir,
				settingsManager,
				resourceLoaderOptions: { noExtensions: true },
			});
			const fromServices = await createAgentSessionFromServices({
				services,
				sessionManager: SessionManager.inMemory(),
				model,
				tools: ["bash", "codemode"],
			});
			const secondFromServices = await createAgentSessionFromServices({
				services,
				sessionManager: SessionManager.inMemory(),
				model,
				tools: ["bash", "codemode"],
			});
			const expectedServiceDiagnostic = [
				{
					type: "warning" as const,
					message:
						'Tool "codemode" was requested in tools, but its built-in extension is not loaded (SDK hosts add createCodemodeExtension() to DefaultResourceLoader extensionFactories).',
				},
			];
			expect(warnSpy).not.toHaveBeenCalled();
			expect(fromServices.diagnostics).toEqual(expectedServiceDiagnostic);
			expect(secondFromServices.diagnostics).toEqual(expectedServiceDiagnostic);
			expect(services.diagnostics).toEqual(expectedServiceDiagnostic);
			fromServices.session.dispose();
			secondFromServices.session.dispose();

			warnSpy.mockClear();
			const excludedSession = await createAgentSession({
				cwd: tempDir,
				agentDir,
				model,
				settingsManager,
				sessionManager: SessionManager.inMemory(),
				resourceLoader: unloadedLoader,
				tools: ["bash", "codemode"],
				excludeTools: ["codemode"],
			});
			expect(excludedSession.diagnostics).toEqual([]);
			expect(warnSpy).not.toHaveBeenCalled();
			excludedSession.session.dispose();

			warnSpy.mockClear();
			const loadedLoader = new DefaultResourceLoader({
				cwd: tempDir,
				agentDir,
				settingsManager,
				noExtensions: true,
				extensionFactories: [createCodemodeExtension(), createMcpExtension()],
			});
			await loadedLoader.reload();
			const loadedSession = await createAgentSession({
				cwd: tempDir,
				agentDir,
				model,
				settingsManager,
				sessionManager: SessionManager.inMemory(),
				resourceLoader: loadedLoader,
				tools: ["bash", "codemode", "mcp__docs__search", "list_mcp_resources"],
			});
			expect(loadedSession.session.getActiveToolNames()).toEqual(["bash", "codemode"]);
			expect(loadedSession.diagnostics).toEqual([]);
			expect(warnSpy).not.toHaveBeenCalled();
			loadedSession.session.dispose();
		} finally {
			warnSpy.mockRestore();
		}
	});
});
