import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { type CreateAgentSessionOptions, createAgentSession, type InlineExtension } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";
import { createHarness } from "./suite/harness.ts";

type ToolOptions = Pick<CreateAgentSessionOptions, "tools" | "excludeTools" | "noTools" | "customTools">;

/** A tool that registers active, as tools do unless they set `defaultActive: false`. */
const activeTool = (name: string): ToolDefinition => ({
	name,
	label: name,
	description: `Tool ${name} registered active`,
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
});

describe("defaultTools setting", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-default-tools-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	async function createSession(
		defaultTools: string[],
		options: ToolOptions = {},
		extensionFactories: InlineExtension[] = [],
	) {
		const settingsManager = SettingsManager.inMemory({ defaultTools });
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories,
		});
		await resourceLoader.reload();

		return (
			await createAgentSession({
				cwd: tempDir,
				agentDir,
				model: claudeSonnet45,
				settingsManager,
				sessionManager: SessionManager.inMemory(tempDir),
				resourceLoader,
				...options,
			})
		).session;
	}

	it("uses the configured list as the initial built-in selection", async () => {
		const session = await createSession(["grep", "find"]);

		expect(
			session
				.getAllTools()
				.map((tool) => tool.name)
				.sort(),
		).toEqual(["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"]);
		expect(session.getActiveToolNames()).toEqual(["grep", "find"]);
		expect(session.systemPrompt).toContain("- grep:");
		expect(session.systemPrompt).not.toContain("- read:");
		session.dispose();
	});

	it("can select powershell instead of bash", async () => {
		const session = await createSession(["read", "powershell", "edit", "write"]);

		expect(session.getActiveToolNames()).toEqual(["read", "powershell", "edit", "write"]);
		expect(session.systemPrompt).toContain("- powershell: Execute PowerShell commands");
		expect(session.systemPrompt).not.toContain("- bash:");
		session.dispose();
	});

	it("activates an inactive extension tool with +name", async () => {
		const session = await createSession(["+inactive_tool", "-write"], {}, [
			(pi) => {
				pi.registerTool({
					name: "inactive_tool",
					label: "Inactive Tool",
					description: "Extension tool registered inactive",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					defaultActive: false,
				});
			},
		]);

		expect(session.getActiveToolNames().sort()).toEqual(["bash", "edit", "inactive_tool", "read"]);
		session.dispose();
	});

	it("keeps extension and SDK custom tools enabled", async () => {
		const session = await createSession(
			["grep"],
			{
				customTools: [
					{
						name: "sdk_tool",
						label: "SDK Tool",
						description: "SDK custom tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					},
				],
			},
			[
				(pi) => {
					pi.registerTool({
						name: "static_tool",
						label: "Static Tool",
						description: "Statically registered extension tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
					pi.on("session_start", () => {
						pi.registerTool({
							name: "dynamic_tool",
							label: "Dynamic Tool",
							description: "Dynamically registered extension tool",
							parameters: Type.Object({}),
							execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
						});
					});
				},
			],
		);
		await session.bindExtensions({});

		expect(session.getActiveToolNames().sort()).toEqual(["dynamic_tool", "grep", "sdk_tool", "static_tool"]);
		expect(session.getAllTools().map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["read", "dynamic_tool", "sdk_tool", "static_tool"]),
		);
		session.dispose();
	});

	it("removes tools that extensions and the SDK register active with -name", async () => {
		const session = await createSession(
			["-static_tool", "-dynamic_tool", "-sdk_tool", "-bash"],
			{ customTools: [activeTool("sdk_tool")] },
			[
				(pi) => {
					pi.registerTool(activeTool("static_tool"));
					pi.registerTool(activeTool("kept_tool"));
					// An extension's replacement of a built-in tool.
					pi.registerTool(activeTool("bash"));
					// Registered after the session started, as MCP tools are.
					pi.on("session_start", () => pi.registerTool(activeTool("dynamic_tool")));
				},
			],
		);
		await session.bindExtensions({});

		expect(session.getActiveToolNames()).toEqual(["read", "edit", "write", "kept_tool"]);
		// The tools stay registered, so a later selection can activate them.
		session.setActiveToolsByName([...session.getActiveToolNames(), "dynamic_tool"]);
		expect(session.getActiveToolNames()).toEqual(["read", "edit", "write", "kept_tool", "dynamic_tool"]);
		session.dispose();

		// Plain names replace the built-in selection only; the -name entry still applies.
		const extension: InlineExtension = (pi) => {
			pi.registerTool(activeTool("static_tool"));
			pi.registerTool(activeTool("kept_tool"));
		};
		const plain = await createSession(["read", "-static_tool"], {}, [extension]);
		expect(plain.getActiveToolNames()).toEqual(["read", "kept_tool"]);
		plain.dispose();

		// Entries apply in order, so a later +name adds the tool again.
		const readded = await createSession(["read", "-static_tool", "+static_tool"], {}, [extension]);
		expect(readded.getActiveToolNames()).toEqual(["read", "static_tool", "kept_tool"]);
		readded.dispose();
	});

	it("preserves explicit tool option precedence", async () => {
		const allowlistedSession = await createSession(["grep"], { tools: ["read"] });
		expect(allowlistedSession.getActiveToolNames()).toEqual(["read"]);
		allowlistedSession.dispose();

		const excludedSession = await createSession(["read", "grep"], { excludeTools: ["read"] });
		expect(excludedSession.getActiveToolNames()).toEqual(["grep"]);
		excludedSession.dispose();

		const toolLessSession = await createSession(["read"], { noTools: "all" });
		expect(toolLessSession.getAllTools()).toEqual([]);
		expect(toolLessSession.getActiveToolNames()).toEqual([]);
		toolLessSession.dispose();
	});

	it("applies +name and -name tool options to the default selection", async () => {
		const inactiveTool: InlineExtension = (pi) => {
			pi.registerTool({
				name: "inactive_tool",
				label: "Inactive Tool",
				description: "Extension tool registered inactive",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				defaultActive: false,
			});
			pi.registerTool({
				name: "active_tool",
				label: "Active Tool",
				description: "Extension tool registered active",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			});
		};

		const session = await createSession(["+grep"], { tools: ["+inactive_tool", "-write"] }, [inactiveTool]);
		expect(session.getActiveToolNames().sort()).toEqual([
			"active_tool",
			"bash",
			"edit",
			"grep",
			"inactive_tool",
			"read",
		]);
		session.dispose();

		const toolLess = await createSession(["read"], { noTools: "all", tools: ["+inactive_tool"] }, [inactiveTool]);
		expect(toolLess.getActiveToolNames()).toEqual(["inactive_tool"]);
		toolLess.dispose();
	});

	it("applies -name tool options to tools registered active", async () => {
		const extension: InlineExtension = (pi) => pi.registerTool(activeTool("active_tool"));

		const removed = await createSession(["+grep"], { tools: ["-active_tool"] }, [extension]);
		expect(removed.getActiveToolNames()).toEqual(["read", "bash", "edit", "write", "grep"]);
		removed.dispose();

		// Tool options apply after the setting, so +name re-adds a tool the setting removes.
		const readded = await createSession(["-active_tool"], { tools: ["+active_tool"] }, [extension]);
		expect(readded.getActiveToolNames()).toEqual(["read", "bash", "edit", "write", "active_tool"]);
		readded.dispose();

		// noTools "builtin" overrides the setting, -name entries included, but not the tools option.
		const overridden = await createSession(["-active_tool"], { noTools: "builtin" }, [extension]);
		expect(overridden.getActiveToolNames()).toEqual(["active_tool"]);
		overridden.dispose();
		const builtinless = await createSession([], { noTools: "builtin", tools: ["-active_tool"] }, [extension]);
		expect(builtinless.getActiveToolNames()).toEqual([]);
		builtinless.dispose();
	});

	it("rejects invalid tool modifier options", async () => {
		await expect(createSession([], { tools: ["read", "+grep"] })).rejects.toThrow(
			"Invalid tools option: tool names cannot be mixed with +name or -name entries",
		);
		await expect(createSession([], { tools: ["-gr*"] })).rejects.toThrow(
			"Invalid tools option: +name and -name entries take exact tool names, not patterns: -gr*",
		);
	});

	describe("reload", () => {
		const inactiveTool: InlineExtension = (pi) => {
			pi.registerTool({
				name: "inactive_tool",
				label: "Inactive Tool",
				description: "Extension tool registered inactive",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				defaultActive: false,
			});
		};

		const writeSettings = (settings: object) =>
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
		const writeProjectSettings = (settings: object) => {
			mkdirSync(join(tempDir, ".pi"), { recursive: true });
			writeFileSync(join(tempDir, ".pi", "settings.json"), JSON.stringify(settings));
		};

		async function createFileSession(
			options: ToolOptions = {},
			extensionFactories: InlineExtension[] = [inactiveTool],
		) {
			const settingsManager = SettingsManager.create(tempDir, agentDir);
			const resourceLoader = new DefaultResourceLoader({
				cwd: tempDir,
				agentDir,
				settingsManager,
				extensionFactories,
			});
			await resourceLoader.reload();
			return (
				await createAgentSession({
					cwd: tempDir,
					agentDir,
					model: claudeSonnet45,
					settingsManager,
					sessionManager: SessionManager.inMemory(tempDir),
					resourceLoader,
					...options,
				})
			).session;
		}

		// #10245
		it("activates only tools newly added to defaultTools", async () => {
			const session = await createFileSession();
			expect(session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write"]);
			session.setActiveToolsByName(["read", "edit", "write"]);

			writeSettings({ defaultTools: ["+inactive_tool", "+grep"] });
			await session.reload();
			// bash was disabled during the session and is not newly added, so it stays off.
			expect(session.getActiveToolNames().sort()).toEqual(["edit", "grep", "inactive_tool", "read", "write"]);

			// Removing tools from the setting does not disable them.
			writeSettings({ defaultTools: ["-read"] });
			await session.reload();
			expect(session.getActiveToolNames().sort()).toEqual(["edit", "grep", "inactive_tool", "read", "write"]);
			session.dispose();
		});

		it.each([{ defaultTools: ["read"] }, { defaultTools: ["read", "default_tool"] }])(
			"keeps deselected extension defaults off while activating new defaults: $defaultTools",
			async ({ defaultTools }) => {
				writeSettings({ defaultTools });
				let reloaded = false;
				const session = await createFileSession({}, [
					(pi) => {
						for (const name of reloaded
							? ["default_tool", "new_default", "surfaced_tool"]
							: ["default_tool", "surfaced_tool"]) {
							pi.registerTool({
								name,
								label: name,
								description: "Reload selection control",
								parameters: Type.Object({}),
								exposure: name === "surfaced_tool" && !reloaded ? "hidden" : "direct",
								execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
							});
						}
					},
				]);
				expect(session.getActiveToolNames().sort()).toEqual(["default_tool", "read"]);
				session.setActiveToolsByName(["read"]);
				reloaded = true;
				await session.reload();
				expect(session.getActiveToolNames().sort()).toEqual(["new_default", "read", "surfaced_tool"]);

				session.setActiveToolsByName(["read"]);
				await session.reload();
				expect(session.getActiveToolNames()).toEqual(["read"]);

				writeSettings({ defaultTools: ["read", "default_tool"] });
				await session.reload();
				expect(session.getActiveToolNames().sort()).toEqual(
					defaultTools.includes("default_tool") ? ["read"] : ["default_tool", "read"],
				);
				session.dispose();
			},
		);

		it.each([
			{ source: "user settings", user: { defaultTools: ["-default_tool", "-new_default"] }, project: {} },
			{ source: "project settings", user: {}, project: { defaultTools: ["-default_tool", "-new_default"] } },
			{ source: "tool options", user: {}, project: {}, tools: ["-default_tool", "-new_default"] },
		])("keeps tools registered active off that $source remove with -name", async ({ user, project, tools }) => {
			writeSettings(user);
			writeProjectSettings(project);
			let reloaded = false;
			const session = await createFileSession({ tools }, [
				(pi) => {
					pi.registerTool(activeTool("default_tool"));
					// Registered by the reloaded extension only.
					if (reloaded) pi.registerTool(activeTool("new_default"));
				},
			]);
			expect(session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write"]);

			reloaded = true;
			await session.reload();
			expect(session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write"]);
			session.dispose();
		});

		it("enables a tool registered active once no -name entry removes it", async () => {
			writeSettings({ defaultTools: ["-default_tool", "-other_default"] });
			const session = await createFileSession({}, [
				(pi) => {
					pi.registerTool(activeTool("default_tool"));
					pi.registerTool(activeTool("other_default"));
				},
			]);
			expect(session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write"]);

			// A project +name entry changes the user's selection.
			writeProjectSettings({ defaultTools: ["+default_tool"] });
			await session.reload();
			expect(session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write", "default_tool"]);

			writeSettings({ defaultTools: ["-default_tool"] });
			await session.reload();
			expect(session.getActiveToolNames()).toEqual([
				"read",
				"bash",
				"edit",
				"write",
				"default_tool",
				"other_default",
			]);

			// Like other tools removed from the setting, a tool that is on stays on when its entry returns.
			writeSettings({ defaultTools: ["-default_tool", "-other_default"] });
			writeProjectSettings({});
			await session.reload();
			expect(session.getActiveToolNames()).toEqual([
				"read",
				"bash",
				"edit",
				"write",
				"default_tool",
				"other_default",
			]);
			session.dispose();
		});

		it("keeps tools removed by -name tool options removed on reload", async () => {
			writeSettings({ defaultTools: ["read"] });
			const session = await createFileSession({ tools: ["-bash", "+grep"] });
			expect(session.getActiveToolNames()).toEqual(["read", "grep"]);

			writeSettings({ defaultTools: ["read", "bash", "inactive_tool"] });
			await session.reload();
			expect(session.getActiveToolNames().sort()).toEqual(["grep", "inactive_tool", "read"]);
			session.dispose();
		});

		it("keeps explicit tool options on reload", async () => {
			const allowlisted = await createFileSession({ tools: ["read"] });
			writeSettings({ defaultTools: ["+grep"] });
			await allowlisted.reload();
			expect(allowlisted.getActiveToolNames()).toEqual(["read"]);
			allowlisted.dispose();

			writeSettings({});
			const builtinless = await createFileSession({ noTools: "builtin" });
			writeSettings({ defaultTools: ["+grep"] });
			await builtinless.reload();
			expect(builtinless.getActiveToolNames()).toEqual([]);
			builtinless.dispose();

			writeSettings({});
			const excluded = await createFileSession({ excludeTools: ["grep"] });
			writeSettings({ defaultTools: ["+grep", "+inactive_tool"] });
			await excluded.reload();
			expect(excluded.getActiveToolNames().sort()).toEqual(["bash", "edit", "inactive_tool", "read", "write"]);
			excluded.dispose();
		});
	});

	// #10785
	describe("resume", () => {
		const extensionTools: InlineExtension = (pi) => {
			pi.registerTool({
				name: "inactive_tool",
				label: "Inactive Tool",
				description: "Extension tool registered inactive",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				defaultActive: false,
			});
			pi.registerTool({
				name: "active_tool",
				label: "Active Tool",
				description: "Extension tool registered active",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			});
		};

		const toolReferences = (names: string[]) =>
			names.map((name) => ({ name, description: name, parameters: Type.Object({}) }));

		/** Append a system message that adds and removes tools, as a run records loadout changes. */
		function recordLoadoutChange(sessionManager: SessionManager, added: string[], removed: string[] = []): string {
			return sessionManager.appendMessage({
				role: "system",
				content: "",
				...(added.length > 0 ? { toolsAdded: toolReferences(added) } : {}),
				...(removed.length > 0 ? { toolsRemoved: toolReferences(removed) } : {}),
				timestamp: Date.now(),
			});
		}

		/** A session whose transcript records the loadout `toolNames`, as a run records it. */
		function createRecordedSession(toolNames: string[]): SessionManager {
			const sessionManager = SessionManager.inMemory(tempDir);
			recordLoadoutChange(sessionManager, toolNames);
			return sessionManager;
		}

		/** A session that recorded `read`, `grep`, and `inactive_tool`, and deactivated `active_tool`. */
		function createChangedSession(): SessionManager {
			const sessionManager = createRecordedSession(["read", "grep", "active_tool"]);
			recordLoadoutChange(sessionManager, ["inactive_tool"], ["active_tool"]);
			return sessionManager;
		}

		async function resume(sessionManager: SessionManager, options: ToolOptions = {}, defaultTools?: string[]) {
			const settingsManager = SettingsManager.inMemory(defaultTools ? { defaultTools } : {});
			const resourceLoader = new DefaultResourceLoader({
				cwd: tempDir,
				agentDir,
				settingsManager,
				extensionFactories: [extensionTools],
			});
			await resourceLoader.reload();
			return (
				await createAgentSession({
					cwd: tempDir,
					agentDir,
					model: claudeSonnet45,
					settingsManager,
					sessionManager,
					resourceLoader,
					...options,
				})
			).session;
		}

		it("restores the loadout the transcript records", async () => {
			const session = await resume(createChangedSession());
			expect(session.getActiveToolNames().sort()).toEqual(["grep", "inactive_tool", "read"]);
			session.dispose();
		});

		// #11062
		it("activates extension tools the transcript never added or removed", async () => {
			// Built-in tools and tools registered inactive stay inactive.
			const session = await resume(createRecordedSession(["read", "grep"]));
			expect(session.getActiveToolNames().sort()).toEqual(["active_tool", "grep", "read"]);
			session.dispose();
		});

		/** A session whose branch to `target` records `read` and `grep`, and whose leaf removed `grep`. */
		function createNavigableSession(): { sessionManager: SessionManager; target: string } {
			const sessionManager = createRecordedSession(["read", "grep"]);
			const target = sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			recordLoadoutChange(sessionManager, [], ["grep"]);
			return { sessionManager, target };
		}

		it("keeps a never-mentioned extension tool off that the setting removes with -name", async () => {
			const { sessionManager, target } = createNavigableSession();
			const session = await resume(sessionManager, {}, ["-active_tool"]);
			expect(session.getActiveToolNames()).toEqual(["read"]);

			// The target branch never mentions active_tool either.
			await session.navigateTree(target, { summarize: false });
			expect(session.getActiveToolNames()).toEqual(["read", "grep"]);
			session.dispose();

			// The setting forms the selection of a new session; a recorded tool stays in a resumed one.
			const recorded = await resume(createRecordedSession(["read", "active_tool"]), {}, ["-active_tool"]);
			expect(recorded.getActiveToolNames()).toEqual(["read", "active_tool"]);
			recorded.dispose();
		});

		it("keeps a never-mentioned extension tool off on tree navigation that -name tool options remove", async () => {
			const { sessionManager, target } = createNavigableSession();
			const session = await resume(sessionManager, { tools: ["-active_tool"] });
			expect(session.getActiveToolNames()).toEqual(["read"]);

			await session.navigateTree(target, { summarize: false });
			expect(session.getActiveToolNames()).toEqual(["read", "grep"]);
			session.dispose();
		});

		it("keeps tools removed before a compaction inactive", async () => {
			const sessionManager = createChangedSession();
			const kept = sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			sessionManager.appendCompaction("summary", kept, 1000);
			const session = await resume(sessionManager);
			expect(session.getActiveToolNames().sort()).toEqual(["grep", "inactive_tool", "read"]);
			session.dispose();
		});

		// #11075
		it("restores the target branch's loadout on tree navigation", async () => {
			// The target branch never mentions active_tool, so it is active there. It removed grep.
			const sessionManager = createRecordedSession(["read", "grep"]);
			recordLoadoutChange(sessionManager, [], ["grep"]);
			const target = sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			recordLoadoutChange(sessionManager, ["grep"], ["active_tool"]);
			const session = await resume(sessionManager);
			expect(session.getActiveToolNames().sort()).toEqual(["grep", "read"]);

			await session.navigateTree(target, { summarize: false });
			expect(session.getActiveToolNames().sort()).toEqual(["active_tool", "read"]);
			session.dispose();
		});

		it("keeps registered tools outside the tools allowlist inactive on tree navigation", async () => {
			// An allowlist without mcp__ entries keeps MCP tools registered but inactive.
			const sessionManager = createRecordedSession(["read"]);
			const target = sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			const session = await resume(sessionManager, {
				tools: ["read"],
				customTools: [
					{
						name: "mcp__server__lookup",
						label: "Lookup",
						description: "MCP tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					},
				],
			});
			expect(session.getActiveToolNames()).toEqual(["read"]);

			await session.navigateTree(target, { summarize: false });
			expect(session.getActiveToolNames()).toEqual(["read"]);
			session.dispose();
		});

		it("does not restore excluded tools", async () => {
			const session = await resume(createChangedSession(), {
				excludeTools: ["inactive_tool"],
			});
			expect(session.getActiveToolNames().sort()).toEqual(["grep", "read"]);
			session.dispose();
		});

		// fitchmultz/pi#677, fitchmultz/pi-mcp-adapter#327
		it("lets a plain resume prompt without declaring a mismatched MCP tool, and verifies on tree return", async () => {
			const name = "lookup";
			const sessionManager = createRecordedSession(["read", name]);
			sessionManager.appendCustomEntry("lookup-owner", "original-catalog");
			const target = sessionManager.appendMessage({ role: "user", content: "recorded catalog", timestamp: 1 });
			const harness = await createHarness();
			const settingsManager = SettingsManager.inMemory();
			const observed: Array<{ active: string[]; callable: boolean; pending: readonly string[] | undefined }> = [];
			const recoverySignals: Array<readonly string[] | undefined> = [];
			const declarations: string[][] = [];
			let catalog = "different-catalog";
			const resourceLoader = new DefaultResourceLoader({
				cwd: tempDir,
				agentDir,
				settingsManager,
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", (_event, ctx) => {
							recoverySignals.push(ctx.getPendingMcpTools?.());
						});
						pi.on("session_tree", (_event, ctx) => {
							observed.push({
								active: pi.getActiveTools(),
								callable: session.getCallableToolNames().includes(name),
								pending: ctx.getPendingMcpTools?.(),
							});
						});
					},
					(pi) => {
						const register = () =>
							pi.registerTool({
								name,
								label: name,
								description: catalog,
								exposure: "deferred",
								parameters: Type.Object({}),
								execute: async () => ({ content: [], details: {} }),
							});
						pi.registerMcpToolRestoreVerifier?.((manager, selected) => {
							const saved = manager
								.getBranch()
								.findLast((entry) => entry.type === "custom" && entry.customType === "lookup-owner");
							const owner = saved?.type === "custom" ? saved.data : undefined;
							return {
								names: owner === undefined ? [] : selected.filter((tool) => tool === name),
								matchesRegistration: () => owner === catalog,
							};
						});
						register();
						// Refresh the wrong catalog between admission and each actual request.
						pi.on("before_agent_start", register);
						pi.on("session_tree", () => {
							catalog = "original-catalog";
							register();
						});
					},
				],
			});
			await resourceLoader.reload();
			const { session } = await createAgentSession({
				cwd: tempDir,
				agentDir,
				model: harness.getModel(),
				modelRuntime: harness.session.modelRuntime,
				settingsManager,
				sessionManager,
				resourceLoader,
			});
			try {
				await session.bindExtensions({});
				expect(session.getActiveToolNames()).toEqual(["read"]);
				const respond = ({ messages }: { messages: AgentMessage[] }) => {
					declarations.push(getCurrentTools(messages).map(({ name }) => name));
					return fauxAssistantMessage("continued without lookup");
				};
				harness.setResponses([respond, respond]);
				for (const prompt of ["First continued turn", "Second continued turn"]) {
					await session.prompt(prompt);
					expect(session.getActiveToolNames()).toEqual(["read"]);
					expect(session.getCallableToolNames()).not.toContain(name);
				}
				expect(declarations).toEqual([["read"], ["read"]]);
				expect(recoverySignals).toEqual([[name], [name]]);

				await session.navigateTree(target, { summarize: false });
				expect(observed).toEqual([{ active: ["read"], callable: false, pending: [name] }]);
				expect(session.getActiveToolNames()).toEqual(["read", name]);
				expect(session.getToolDefinition(name)?.description).toBe("original-catalog");
			} finally {
				session.dispose();
				harness.cleanup();
			}
		});

		it("uses explicit tool options instead of the recorded loadout", async () => {
			const allowlisted = await resume(createChangedSession(), { tools: ["read", "write"] });
			expect(allowlisted.getActiveToolNames()).toEqual(["read", "write"]);
			allowlisted.dispose();

			const builtinless = await resume(createChangedSession(), { noTools: "builtin" });
			expect(builtinless.getActiveToolNames()).toEqual(["active_tool"]);
			builtinless.dispose();
		});

		it("applies +name and -name tool options to the recorded loadout", async () => {
			const session = await resume(createChangedSession(), {
				tools: ["-grep", "+write"],
			});
			expect(session.getActiveToolNames().sort()).toEqual(["inactive_tool", "read", "write"]);
			session.dispose();
		});

		it("uses the default tools when the transcript records no loadout", async () => {
			const sessionManager = SessionManager.inMemory(tempDir);
			sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			const session = await resume(sessionManager);
			expect(session.getActiveToolNames().sort()).toEqual(["active_tool", "bash", "edit", "read", "write"]);
			session.dispose();
		});
	});

	it("applies through service-based session creation", async () => {
		const settingsManager = SettingsManager.inMemory({ defaultTools: ["ls"] });
		const services = await createAgentSessionServices({ cwd: tempDir, agentDir, settingsManager });
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.inMemory(tempDir),
			model: claudeSonnet45,
		});

		expect(
			session
				.getAllTools()
				.map((tool) => tool.name)
				.sort(),
		).toEqual(["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"]);
		expect(session.getActiveToolNames()).toEqual(["ls"]);
		session.dispose();
	});
});
