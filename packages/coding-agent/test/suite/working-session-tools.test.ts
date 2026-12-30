import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext, ToolExposure } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { parseWorkingSession } from "../../src/core/working-session.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { createHarness, createTestUiContext } from "./harness.ts";
import { createHarnessPool } from "./working-session.test-support.ts";

describe("Native working sessions: tools and flags", () => {
	const { harnesses, cleanup } = createHarnessPool();
	afterEach(cleanup);

	const savedTool = (name: string, exposure: ToolExposure, extra?: { defaultActive?: boolean }) => ({
		name,
		label: name,
		description: name,
		exposure,
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: {} }),
		...extra,
	});

	it.each([
		{ allowedTools: undefined, expected: ["read", "bash", "mcp__server__keep"] },
		{ allowedTools: [], expected: [] },
		{ allowedTools: ["r*"], expected: ["read", "mcp__server__keep"] },
		{ allowedTools: ["r*", "mcp__server__*"], expected: ["read", "mcp__server__keep"] },
	])(
		"restores native tool patterns and MCP registration policy: $allowedTools",
		async ({ allowedTools, expected }) => {
			const h = await createHarness({
				allowedToolNames: allowedTools,
				excludedToolNames: ["mcp__*__drop"],
				extensionFactories: [
					(pi) => {
						for (const suffix of ["keep", "drop"]) {
							pi.registerTool({
								name: `mcp__server__${suffix}`,
								label: suffix,
								description: suffix,
								exposure: "deferred",
								parameters: Type.Object({}),
								execute: async () => ({ content: [], details: {} }),
							});
						}
					},
				],
			});
			harnesses.push(h);
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			expect(hold.state.allowedTools).toEqual(allowedTools);
			expect(hold.state.excludedTools).toEqual(["mcp__*__drop"]);
			// Change both matchers before restoring into the existing native session.
			h.session.restoreWorkingSession({
				...hold.state,
				allowedTools: [],
				excludedTools: undefined,
				activeTools: [],
			});
			h.session.restoreWorkingSession(hold.state);
			const names = new Set(h.session.getAllTools().map(({ name }) => name));
			for (const name of ["read", "bash", "mcp__server__keep", "mcp__server__drop"]) {
				expect(names.has(name), name).toBe(expected.includes(name));
			}
			expect(h.session.getActiveToolNames()).toEqual(hold.state.activeTools);
			h.session.setActiveToolsByName(["mcp__server__keep"]);
			expect(h.session.getActiveToolNames()).toEqual(
				allowedTools === undefined || allowedTools.some((pattern) => pattern.startsWith("mcp__"))
					? ["mcp__server__keep"]
					: [],
			);
		},
	);

	it("keeps deselected allowlist matches off on reload while activating new matches (PIF-362)", async () => {
		const h = await createHarness();
		harnesses.push(h);
		let updated = false;
		const createLoader = async () => {
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager: h.settingsManager,
				extensionFactories: [
					(pi) => {
						pi.registerTool(savedTool("probe_old", "direct", { defaultActive: false }));
						pi.registerTool(savedTool("probe_hidden", updated ? "direct" : "hidden"));
						if (updated) {
							pi.registerTool(savedTool("probe_new", "direct", { defaultActive: false }));
						}
						pi.on("session_start", () => pi.registerTool(savedTool("probe_late", "direct")));
					},
				],
			});
			await loader.reload();
			return loader;
		};
		const options = { modelRuntime: h.session.modelRuntime, settingsManager: h.settingsManager };
		const initial = await createAgentSession({
			...options,
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: h.getModel(),
			sessionManager: SessionManager.inMemory(h.tempDir),
			resourceLoader: await createLoader(),
			tools: ["read", "bash", "probe_*"],
		});
		expect(initial.session.getActiveToolNames()).toEqual(["read", "bash", "probe_old"]);
		initial.session.setActiveToolsByName([]);
		const hold = await initial.session.acquireWorkingSession();
		await hold.release();
		await initial.session.dispose();
		const { session } = await createAgentSession({
			...options,
			workingSession: hold.state,
			resourceLoader: await createLoader(),
		});
		try {
			expect(session.getActiveToolNames()).toEqual([]);
			await session.bindExtensions({});
			expect(session.getActiveToolNames()).toEqual(["probe_late"]);
			session.setActiveToolsByName([]);
			updated = true;
			await session.reload();
			expect(session.getActiveToolNames().sort()).toEqual(["probe_hidden", "probe_new"]);
			session.setActiveToolsByName(["read", "probe_late"]);
			await session.reload();
			expect(session.getActiveToolNames()).toEqual(["read", "probe_late"]);
		} finally {
			await session.dispose();
		}
	});

	it.each([
		{ change: "exposure", tools: undefined },
		{ change: "exposure", tools: ["read", "mcp__*"] },
		{ change: "defaultTools", tools: undefined },
	])(
		"activates late registrations newly selected by $change with tools=$tools (PIF-362)",
		async ({ change, tools }) => {
			const h = await createHarness();
			harnesses.push(h);
			const name = "mcp__local__probe";
			const setSelection = (enabled: boolean) => {
				const settings =
					change === "defaultTools"
						? { defaultTools: enabled ? [`+${name}`] : ["read"] }
						: { toolExposure: { [name]: enabled ? "direct" : "hidden" } };
				writeFileSync(join(h.tempDir, "settings.json"), JSON.stringify(settings));
			};
			setSelection(false);
			const settingsManager = SettingsManager.create(h.tempDir, h.tempDir);
			const options = { cwd: h.tempDir, agentDir: h.tempDir, settingsManager };
			const resourceLoader = new DefaultResourceLoader({
				...options,
				extensionFactories: [
					(pi) => {
						pi.on("session_start", () => pi.registerTool(savedTool(name, "direct")));
					},
				],
			});
			await resourceLoader.reload();
			const { session } = await createAgentSession({
				...options,
				resourceLoader,
				model: h.getModel(),
				modelRuntime: h.session.modelRuntime,
				sessionManager: SessionManager.inMemory(h.tempDir),
				tools,
			});
			try {
				await session.bindExtensions({});
				expect(session.getActiveToolNames().includes(name)).toBe(change === "defaultTools");
				if (change === "defaultTools") {
					session.setActiveToolsByName(["read"]);
				}
				expect(session.getActiveToolNames()).not.toContain(name);
				setSelection(true);
				await session.reload();
				expect(session.getActiveToolNames()).toContain(name);
				session.setActiveToolsByName(["read"]);
				await session.reload();
				expect(session.getActiveToolNames()).toEqual(["read"]);
				setSelection(false);
				await session.reload();
				setSelection(true);
				await session.reload();
				expect(session.getActiveToolNames()).toContain(name);
			} finally {
				await session.dispose();
			}
		},
	);

	it("activates saved pending tools already registered at restore without reactivating deselected matches", async () => {
		const h = await createHarness({
			allowedToolNames: ["r*", "b*"],
			extensionFactories: [
				(pi) =>
					pi.registerTool({
						name: "reconnected",
						label: "Reconnected",
						description: "Reconnected",
						defaultActive: false,
						parameters: Type.Object({}),
						execute: async () => ({ content: [], details: {} }),
					}),
			],
		});
		harnesses.push(h);
		h.session.setActiveToolsByName(["read"]);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		h.session.restoreWorkingSession({ ...hold.state, pendingTools: ["reconnected"] });
		expect(h.session.getActiveToolNames()).toEqual(["read", "reconnected"]);
		const restored = await h.session.acquireWorkingSession();
		try {
			expect(restored.state.pendingTools).toEqual([]);
		} finally {
			await restored.release();
		}
	});

	it("restores and reloads the owning flag after an earlier extension registers a conflicting flag", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const options = { cwd: h.tempDir, agentDir: h.tempDir, settingsManager: h.settingsManager };
		let registrationAttempts = 0;
		const resourceLoader = new DefaultResourceLoader({
			...options,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						registrationAttempts++;
						pi.registerFlag("shared", { type: "string", default: "later" });
					});
				},
				(pi) => pi.registerFlag("shared", { type: "boolean", default: false }),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			...options,
			resourceLoader,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			sessionManager: SessionManager.inMemory(h.tempDir),
		});
		try {
			await session.bindExtensions({});
			expect(registrationAttempts).toBe(1);
			expect(session.extensionRunner.getFlagValues().get("shared")).toBe(false);
			session.extensionRunner.setFlagValue("shared", true);
			const saved = await session.acquireWorkingSession();
			await saved.release();
			session.extensionRunner.setFlagValue("shared", false);

			session.restoreWorkingSession(saved.state);

			expect(session.extensionRunner.getFlagValues().get("shared")).toBe(true);
			expect(session.extensionRunner.getFlags().get("shared")).toMatchObject({ type: "boolean", default: false });

			await session.reload();
			expect(registrationAttempts).toBe(2);
			expect(session.extensionRunner.getFlagValues().get("shared")).toBe(true);
			expect(session.extensionRunner.getFlags().get("shared")).toMatchObject({ type: "boolean", default: false });
		} finally {
			await session.dispose();
		}
	});

	it("saves a consumed flag without resetting another extension's launch options (PIF-362)", async () => {
		let owner!: ExtensionAPI;
		let other!: ExtensionAPI;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					owner = pi;
					pi.registerFlag("once", { type: "boolean", default: false });
					pi.registerFlag("mode", { type: "string" });
					pi.on("session_shutdown", (event) => {
						if (event.reason === "reload") {
							pi.resetFlag("once");
						}
					});
				},
				(pi) => {
					other = pi;
					pi.registerFlag("keep", { type: "string" });
				},
			],
		});
		harnesses.push(h);
		const { session } = h;
		session.extensionRunner.setFlagValue("once", true);
		session.extensionRunner.setFlagValue("mode", "invalid");
		session.extensionRunner.setFlagValue("keep", "chosen");
		expect(() => other.resetFlag("once")).toThrow(/not registered/);
		expect(owner.getFlag("once")).toBe(true);
		owner.resetFlag("mode");
		expect(owner.getFlag("mode")).toBeUndefined();
		await session.bindExtensions({});
		await session.reload();
		const saved = await session.acquireWorkingSession();
		await saved.release();
		expect(Object.fromEntries(saved.state.flags)).toEqual({ once: false, keep: "chosen" });
		session.restoreWorkingSession(saved.state);
		expect(session.extensionRunner.getFlagValues().get("once")).toBe(false);
	});

	it.each([{ allowedToolNames: undefined }, { allowedToolNames: ["read", "mcp__server__*"] }])(
		"keeps saved tools pending while registered as hidden and restores only those still selected: $allowedToolNames",
		async ({ allowedToolNames }) => {
			const selected = "mcp__server__selected";
			const omitted = "mcp__server__omitted";
			let api!: ExtensionAPI;
			let context!: ExtensionContext;
			const h = await createHarness({
				allowedToolNames,
				extensionFactories: [
					(pi) => {
						api = pi;
						pi.registerTool(savedTool(selected, "direct"));
						pi.registerTool(savedTool(omitted, "direct"));
						pi.on("session_start", (_event, ctx) => {
							context = ctx;
						});
					},
				],
			});
			harnesses.push(h);
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			expect(hold.state.activeTools).toEqual(expect.arrayContaining([selected, omitted]));

			api.registerTool(savedTool(selected, "hidden"));
			api.registerTool(savedTool(omitted, "hidden"));
			h.session.restoreWorkingSession(hold.state);
			await h.session.bindExtensions({});
			expect(h.session.getActiveToolNames()).not.toContain(selected);
			expect(context.getPendingTools?.()).toEqual([selected, omitted]);
			expect(context.getPendingMcpTools?.()).toEqual([selected, omitted]);
			const withdrawn = await h.session.acquireWorkingSession();
			try {
				expect(withdrawn.state.pendingTools).toEqual([selected, omitted]);
			} finally {
				await withdrawn.release();
			}
			h.session.setActiveToolsByName([...h.session.getActiveToolNames(), selected]);
			expect(context.getPendingTools?.()).toEqual([selected]);
			api.registerTool(savedTool(selected, "deferred"));
			api.registerTool(savedTool(omitted, "deferred"));
			expect(h.session.getActiveToolNames()).toContain(selected);
			expect(h.session.getActiveToolNames()).not.toContain(omitted);
			expect(context.getPendingTools?.()).toEqual([]);
			expect(context.getPendingMcpTools?.()).toEqual([]);
		},
	);

	it("does not treat an MCP tool hidden by settings as pending on allowlist restore, reload, or tree navigation", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const name = "mcp__server__selected";
		const settingsPath = join(h.tempDir, "settings.json");
		const settingsManager = SettingsManager.create(h.tempDir, h.tempDir);
		const observe =
			vi.fn<(pending: readonly string[] | undefined, pendingMcp: readonly string[] | undefined) => void>();
		const notify = vi.fn<(message: string, type?: "info" | "warning" | "error") => void>();
		const loader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					pi.registerTool(savedTool(name, "direct"));
					pi.on("before_agent_start", (_event, ctx) => {
						observe(ctx.getPendingTools?.(), ctx.getPendingMcpTools?.());
					});
				},
			],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			settingsManager,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(h.tempDir),
			tools: ["read", name],
		});
		try {
			await session.bindExtensions({ uiContext: createTestUiContext({ notify }) });
			h.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("done")));
			await session.prompt("Record the tool on this branch");
			const toolLeaf = session.sessionManager.getLeafId();
			if (toolLeaf === null) {
				throw new Error("Missing tool branch leaf");
			}
			const saved = await session.acquireWorkingSession();
			await saved.release();
			expect(saved.state.activeTools).toEqual(["read", name]);
			session.restoreWorkingSession(saved.state);

			const checkHiddenTool = async (step: string) => {
				expect(session.getAllTools()).toContainEqual(expect.objectContaining({ name, exposure: "hidden" }));
				expect(session.getActiveToolNames()).toEqual(["read"]);
				observe.mockClear();
				notify.mockClear();
				await session.prompt(step);
				expect.soft(observe, step).toHaveBeenCalledExactlyOnceWith([], []);
				expect
					.soft(notify, step)
					.not.toHaveBeenCalledWith(expect.stringContaining("Saved MCP tools unavailable"), "warning");
			};
			writeFileSync(settingsPath, JSON.stringify({ toolExposure: { [name]: "hidden" } }));
			await session.reload();
			await checkHiddenTool("after reload");
			await session.navigateTree(toolLeaf);
			await checkHiddenTool("after tree navigation");
			session.restoreWorkingSession(saved.state);
			await checkHiddenTool("after explicit allowlist restore");
		} finally {
			await session.dispose();
		}
	});

	it.each([
		{ name: "mcp__server__selected", defaultTools: ["read", "-mcp__server__selected"] },
		{
			name: "mcp__server__selected",
			defaultTools: ["read"],
			toolExposure: { mcp__server__selected: "deferred" } as const,
		},
		{ name: "former_named_default", defaultActive: false, defaultTools: ["read"] },
	])(
		"drops hidden placeholders superseded by the current default policy: %j",
		async ({ name, defaultActive, ...settings }) => {
			let api!: ExtensionAPI;
			let context!: ExtensionContext;
			const h = await createHarness({
				settings: { defaultTools: ["read", name] },
				extensionFactories: [
					(pi) => {
						api = pi;
						pi.registerTool(savedTool(name, "direct", { defaultActive }));
						pi.on("session_start", (_event, ctx) => {
							context = ctx;
						});
					},
				],
			});
			harnesses.push(h);
			if (defaultActive === false) {
				h.session.setActiveToolsByName(["read", name]);
			}
			const saved = await h.session.acquireWorkingSession();
			await saved.release();
			expect(saved.state.activeTools).toContain(name);

			h.settingsManager.applyOverrides(settings);
			api.registerTool(savedTool(name, "hidden", { defaultActive }));
			h.session.restoreWorkingSession(saved.state);
			await h.session.bindExtensions({});
			expect(context.getPendingTools?.()).toEqual([]);
			api.registerTool(savedTool(name, "deferred"));
			expect(h.session.getActiveToolNames()).not.toContain(name);
		},
	);

	it.each(["deferred", "codemode"] as const)(
		"keeps %s defaults named in defaultTools pending across restore and preserves their deactivation",
		async (exposure) => {
			const name = "mcp__server__named_default";
			const settings = {
				defaultTools: ["read", name],
				toolExposure: { [name]: exposure },
			};
			const h = await createHarness();
			harnesses.push(h);
			const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", ...settings });
			let api!: ExtensionAPI;
			let context!: ExtensionContext;
			const loader = async (registerOnStart: boolean) => {
				const resourceLoader = new DefaultResourceLoader({
					cwd: h.tempDir,
					agentDir: h.tempDir,
					settingsManager,
					extensionFactories: [
						(pi) => {
							api = pi;
							if (registerOnStart) {
								pi.registerTool(savedTool(name, exposure));
							}
							pi.on("session_start", (_event, ctx) => {
								context = ctx;
							});
						},
					],
				});
				await resourceLoader.reload();
				return resourceLoader;
			};
			const initial = await createAgentSession({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				model: h.getModel(),
				modelRuntime: h.session.modelRuntime,
				settingsManager,
				resourceLoader: await loader(true),
				sessionManager: SessionManager.inMemory(h.tempDir),
			});
			try {
				expect(initial.session.getActiveToolNames()).toContain(name);
				const activeSave = await initial.session.acquireWorkingSession();
				await activeSave.release();
				initial.session.setActiveToolsByName(initial.session.getActiveToolNames().filter((tool) => tool !== name));
				const deactivatedSave = await initial.session.acquireWorkingSession();
				await deactivatedSave.release();
				expect(deactivatedSave.state.deactivatedTools).toEqual([name]);

				const restored = await createAgentSession({
					workingSession: activeSave.state,
					modelRuntime: h.session.modelRuntime,
					settingsManager,
					resourceLoader: await loader(false),
				});
				try {
					await restored.session.bindExtensions({});
					expect(context.getPendingTools?.()).toEqual([name]);
					api.registerTool(savedTool(name, exposure));
					expect(restored.session.getActiveToolNames()).toContain(name);

					api.registerTool(savedTool(name, "hidden"));
					restored.session.restoreWorkingSession(deactivatedSave.state);
					const resaved = await restored.session.acquireWorkingSession();
					await resaved.release();
					expect(resaved.state.deactivatedTools).toEqual([name]);
				} finally {
					await restored.session.dispose();
				}
			} finally {
				await initial.session.dispose();
			}
		},
	);

	it("keeps default-on-registration non-MCP tools pending when re-registered hidden on restore", async () => {
		const name = "saved_plain_default";
		const initial = await createHarness({
			extensionFactories: [(pi) => pi.registerTool(savedTool(name, "direct"))],
		});
		harnesses.push(initial);
		expect(initial.session.getActiveToolNames()).toContain(name);
		const saved = await initial.session.acquireWorkingSession();
		await saved.release();

		let context!: ExtensionContext;
		const restored = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool(savedTool(name, "hidden"));
					pi.on("session_start", (_event, ctx) => {
						context = ctx;
					});
				},
			],
		});
		harnesses.push(restored);
		restored.session.restoreWorkingSession(saved.state);
		await restored.session.bindExtensions({});
		expect(context.getPendingTools?.()).toEqual([name]);
		const resaved = await restored.session.acquireWorkingSession();
		await resaved.release();
		expect(resaved.state.pendingTools).toEqual([name]);
	});

	it.each(["hidden", "missing"] as const)(
		"preserves a saved default deactivation across another save while the tool is %s",
		async (availability) => {
			const name = "user_disabled_direct";
			const initial = await createHarness({
				extensionFactories: [(pi) => pi.registerTool(savedTool(name, "direct"))],
			});
			harnesses.push(initial);
			expect(initial.session.getActiveToolNames()).toContain(name);
			initial.session.setActiveToolsByName(initial.session.getActiveToolNames().filter((tool) => tool !== name));
			const saved = await initial.session.acquireWorkingSession();
			await saved.release();
			expect(saved.state.deactivatedTools).toEqual([name]);

			let api!: ExtensionAPI;
			const interim = await createHarness({
				extensionFactories: [
					(pi) => {
						api = pi;
						if (availability === "hidden") {
							pi.registerTool(savedTool(name, "hidden"));
						}
					},
				],
			});
			harnesses.push(interim);
			interim.session.restoreWorkingSession(saved.state);
			const secondSave = await interim.session.acquireWorkingSession();
			await secondSave.release();
			expect(secondSave.state.deactivatedTools).toEqual([name]);
			expect(secondSave.state.pendingTools).toEqual([]);
			api.registerTool(savedTool(name, "direct"));
			expect(interim.session.getActiveToolNames()).not.toContain(name);

			initial.session.restoreWorkingSession(secondSave.state);
			expect(initial.session.getActiveToolNames()).not.toContain(name);
			initial.session.setActiveToolsByName([...initial.session.getActiveToolNames(), name]);
			const thirdSave = await initial.session.acquireWorkingSession();
			await thirdSave.release();
			expect(thirdSave.state.deactivatedTools).toEqual([]);
		},
	);

	it.each([
		{ activeTools: ["read"], selection: ["read", "extra"], kept: ["pending_a", "pending_b"] },
		{ activeTools: [], selection: ["extra"], kept: ["pending_a", "pending_b"] },
		{ activeTools: ["read"], selection: ["read", "pending_b"], kept: ["pending_b"] },
		{ activeTools: ["read"], selection: ["extra"], kept: [] },
		{ activeTools: ["read"], selection: [], kept: [] },
	])(
		"preserves pending tools for incremental extension selections: $activeTools -> $selection",
		async ({ activeTools, selection, kept }) => {
			let api!: ExtensionAPI;
			let context!: ExtensionContext;
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						api = pi;
						pi.registerTool(savedTool("extra", "deferred"));
						pi.on("session_start", (_event, ctx) => {
							context = ctx;
						});
					},
				],
			});
			harnesses.push(h);
			h.session.setActiveToolsByName(activeTools);
			const saved = await h.session.acquireWorkingSession();
			await saved.release();
			h.session.restoreWorkingSession({
				...saved.state,
				usesDefaultTools: false,
				pendingTools: ["pending_a", "pending_b"],
			});
			await h.session.bindExtensions({});
			api.setActiveTools(selection);
			expect(context.getPendingTools?.()).toEqual(kept);
		},
	);

	it("lets before_agent_start register saved tools before admitting the restored run", async () => {
		const mcp = "mcp__server__selected";
		const ordinary = "saved_tools_noop";
		const observeStartup =
			vi.fn<(pending: readonly string[] | undefined, pendingMcp: readonly string[] | undefined) => void>();
		const observeRecovery =
			vi.fn<(pending: readonly string[] | undefined, pendingMcp: readonly string[] | undefined) => void>();
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						observeStartup(ctx.getPendingTools?.(), ctx.getPendingMcpTools?.());
					});
					pi.on("before_agent_start", (_event, ctx) => {
						for (const name of ctx.getPendingTools?.() ?? []) {
							pi.registerTool(savedTool(name, "deferred"));
						}
						observeRecovery(ctx.getPendingTools?.(), ctx.getPendingMcpTools?.());
					});
				},
			],
		});
		harnesses.push(h);
		h.session.setActiveToolsByName(["read"]);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		h.session.restoreWorkingSession({
			...hold.state,
			usesDefaultTools: false,
			pendingTools: [mcp, ordinary],
		});
		await h.session.bindExtensions({});
		expect(observeStartup).toHaveBeenCalledExactlyOnceWith([mcp, ordinary], [mcp]);
		const declared: string[][] = [];
		h.setResponses([
			({ messages }) => {
				declared.push(getCurrentTools(messages).map(({ name }) => name));
				return fauxAssistantMessage("continued");
			},
		]);
		await h.session.prompt("Continue");
		expect(declared).toEqual([["read", mcp, ordinary]]);
		expect(observeRecovery).toHaveBeenCalledExactlyOnceWith([], []);
	});

	it("exposes missing and hidden branch tools during tree navigation and before the next run", async () => {
		const missing = "branch_noop";
		const hidden = "mcp__branch__withdrawn";
		const initial = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool(savedTool(missing, "deferred"));
					pi.registerTool(savedTool(hidden, "deferred"));
				},
			],
		});
		harnesses.push(initial);
		initial.setResponses([
			fauxAssistantMessage("shared"),
			fauxAssistantMessage("with tools"),
			fauxAssistantMessage("without tools"),
		]);
		await initial.session.prompt("Shared history");
		const sharedLeaf = initial.sessionManager.getLeafId();
		if (sharedLeaf === null) {
			throw new Error("Missing shared branch leaf");
		}
		initial.session.setActiveToolsByName([...initial.session.getActiveToolNames(), missing, hidden]);
		await initial.session.prompt("Branch with tools");
		const toolLeaf = initial.sessionManager.getLeafId();
		if (toolLeaf === null) {
			throw new Error("Missing tool branch leaf");
		}
		await initial.session.navigateTree(sharedLeaf);
		await initial.session.prompt("Sibling branch");

		const observeTree =
			vi.fn<
				(
					pending: readonly string[] | undefined,
					pendingMcp: readonly string[] | undefined,
					active: string[],
				) => void
			>();
		const observeStart = vi.fn<(pending: readonly string[] | undefined, active: string[]) => void>();
		const observeRecovery = vi.fn<(pending: readonly string[] | undefined) => void>();
		const h = await createHarness({
			sessionManager: initial.sessionManager,
			settings: { toolExposure: { [hidden]: "deferred" } },
			extensionFactories: [
				(pi) => {
					pi.registerTool(savedTool(hidden, "hidden"));
					pi.on("session_tree", (_event, ctx) => {
						observeTree(ctx.getPendingTools?.(), ctx.getPendingMcpTools?.(), pi.getActiveTools());
					});
					pi.on("before_agent_start", (_event, ctx) => {
						observeStart(ctx.getPendingTools?.(), pi.getActiveTools());
						pi.registerTool(savedTool(missing, "deferred"));
						pi.registerTool(savedTool(hidden, "direct"));
						observeRecovery(ctx.getPendingTools?.());
					});
				},
			],
		});
		harnesses.push(h);
		await h.session.bindExtensions({});
		const baseTools = h.session.getActiveToolNames();
		await h.session.navigateTree(toolLeaf);
		expect(observeTree).toHaveBeenCalledExactlyOnceWith([missing, hidden], [], baseTools);
		const declared = vi.fn<(tools: string[]) => void>();
		h.setResponses([
			({ messages }) => {
				declared(getCurrentTools(messages).map(({ name }) => name));
				return fauxAssistantMessage("continued");
			},
		]);
		await h.session.prompt("Continue with tools");
		expect(observeStart).toHaveBeenCalledExactlyOnceWith([missing, hidden], baseTools);
		expect(observeRecovery).toHaveBeenCalledExactlyOnceWith([]);
		expect(declared).toHaveBeenCalledExactlyOnceWith([...baseTools, missing, hidden]);
	});

	it("continues with available tools and activates saved tools after they register", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const settingsManager = SettingsManager.inMemory({
			cacheWarming: "off",
			defaultTools: ["read", "bash", "edit", "write", "late_default"],
		});
		let restoredApi: ExtensionAPI | undefined;
		const loader = async (restored: boolean) => {
			const resourceLoader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager,
				// After the restart an update has removed `retired`, and an extension registers `late` only
				// after the first request, like an MCP adapter tool whose server connects then.
				extensionFactories: [
					restored
						? (pi) => {
								restoredApi = pi;
							}
						: (pi) => {
								pi.registerTool(savedTool("retired", "direct"));
								pi.registerTool(savedTool("late", "deferred"));
								pi.registerTool(savedTool("late_default", "deferred"));
							},
				],
			});
			await resourceLoader.reload();
			return resourceLoader;
		};
		const initial = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			settingsManager,
			resourceLoader: await loader(false),
			sessionManager: SessionManager.inMemory(h.tempDir),
		});
		initial.session.setActiveToolsByName([...initial.session.getActiveToolNames(), "late"]);
		h.setResponses([fauxAssistantMessage("declared")]);
		await initial.session.prompt("declare the tools");
		const hold = await initial.session.acquireWorkingSession();
		await hold.release();
		await initial.session.dispose();
		expect(hold.state.activeTools).toEqual(expect.arrayContaining(["retired", "late", "late_default"]));
		expect(hold.state.activatedTools).toEqual(["late"]);
		const { session } = await createAgentSession({
			workingSession: hold.state,
			modelRuntime: h.session.modelRuntime,
			settingsManager,
			resourceLoader: await loader(true),
		});
		try {
			const declared: string[][] = [];
			const respond = (context: { messages: AgentMessage[] }) => {
				declared.push(getCurrentTools(context.messages).map(({ name }) => name));
				return fauxAssistantMessage("continued");
			};
			h.setResponses([respond, respond]);
			await session.prompt("continue after restart");
			restoredApi?.registerTool(savedTool("late", "deferred"));
			restoredApi?.registerTool(savedTool("late_default", "deferred"));
			await session.prompt("after the late registration");
			expect(declared[0]).not.toContain("retired");
			expect(declared[0]).not.toContain("late");
			expect(declared[0]).not.toContain("late_default");
			expect(declared[1]).toContain("late");
			expect(declared[1]).toContain("late_default");
			expect(declared[1]).not.toContain("retired");
			const reconnecting = "mcp__server__reconnecting";
			const omitted = "mcp__server__omitted";
			const explicit = await createAgentSession({
				workingSession: {
					...hold.state,
					usesDefaultTools: false,
					activeTools: ["read", "bash"],
					pendingTools: [reconnecting, omitted],
				},
				modelRuntime: h.session.modelRuntime,
				settingsManager,
				resourceLoader: await loader(true),
			});
			try {
				const notify = vi.fn<(message: string, type?: "info" | "warning" | "error") => void>();
				await explicit.session.bindExtensions({ uiContext: createTestUiContext({ notify }) });
				h.setResponses([respond, respond]);
				await explicit.session.prompt("before reconnect");
				expect(declared[2]).toEqual(["read", "bash"]);
				expect(notify).toHaveBeenCalledWith(expect.stringContaining(`${reconnecting}, ${omitted}`), "warning");
				// Keep one pending name without changing the currently registered selection.
				explicit.session.setActiveToolsByName(["read", "bash", reconnecting]);
				restoredApi?.registerTool(savedTool(reconnecting, "deferred"));
				restoredApi?.registerTool(savedTool(omitted, "deferred"));
				await explicit.session.prompt("after reconnect");
				expect(declared[3]).toEqual(["read", "bash", reconnecting]);
			} finally {
				await explicit.session.dispose();
			}
		} finally {
			await session.dispose();
		}
	});

	it("retains saved tool modifier policy across restore and reload", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const settingsPath = join(h.tempDir, "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ defaultTools: ["read"], cacheWarming: "off" }));
		const settingsManager = SettingsManager.create(h.tempDir, h.tempDir);
		const loader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					for (const name of ["inactive_tool", "default_tool"]) {
						pi.registerTool({
							name,
							label: name,
							description: name,
							defaultActive: name === "default_tool",
							parameters: Type.Object({}),
							execute: async () => ({ content: [], details: {} }),
						});
					}
				},
			],
		});
		await loader.reload();
		const initial = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			settingsManager,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(h.tempDir),
			tools: ["-bash", "+grep"],
		});
		initial.session.setActiveToolsByName(["read", "grep"]);
		const hold = await initial.session.acquireWorkingSession();
		await hold.release();
		await initial.session.dispose();
		const saved = parseWorkingSession(JSON.stringify(hold.state));
		writeFileSync(
			settingsPath,
			JSON.stringify({ defaultTools: ["read", "bash", "inactive_tool"], cacheWarming: "off" }),
		);
		const { session } = await createAgentSession({
			workingSession: saved,
			modelRuntime: h.session.modelRuntime,
			settingsManager,
			resourceLoader: loader,
			tools: ["-bash", "+ls"],
			excludeTools: ["grep"],
			noTools: "all",
		});
		try {
			expect(session.getActiveToolNames()).toEqual(["read", "grep"]);
			await session.reload();
			expect(session.getActiveToolNames().sort()).toEqual(["grep", "inactive_tool", "read"]);
			expect(h.faux.state.callCount).toBe(0);
		} finally {
			await session.dispose();
		}
	});

	it.each([{ selection: [] }, { selection: ["read"] }])(
		"honors all-missing restored tool replacement $selection after registration",
		async ({ selection }) => {
			let register!: () => void;
			const h = await createHarness({
				initialActiveToolNames: [],
				extensionFactories: [
					(pi) => {
						register = () =>
							pi.registerTool({
								name: "saved",
								label: "Saved",
								description: "Saved loadout",
								defaultActive: false,
								parameters: Type.Object({}),
								execute: async () => ({ content: [], details: {} }),
							});
					},
				],
			});
			harnesses.push(h);
			const captured = await h.session.acquireWorkingSession();
			await captured.release();
			h.session.restoreWorkingSession({ ...captured.state, activeTools: ["saved"] });
			h.session.setActiveToolsByName(selection);
			register();
			expect(h.session.getActiveToolNames()).toEqual(selection);
			const hold = await h.session.acquireWorkingSession();
			try {
				expect(hold.state.pendingTools).toEqual([]);
			} finally {
				await hold.release();
			}
		},
	);

	it("restores usesDefaultTools from current defaults plus session deltas across restart", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const settingsPath = join(h.tempDir, "settings.json");
		const makeTool = (
			name: string,
			options: { exposure?: "direct" | "deferred"; snippet?: string; guideline?: string } = {},
		) => ({
			name,
			label: name,
			description: `${name} helper tool`,
			...(options.exposure !== undefined ? { exposure: options.exposure } : {}),
			...(options.snippet !== undefined ? { promptSnippet: options.snippet } : {}),
			...(options.guideline !== undefined ? { promptGuidelines: [options.guideline] } : {}),
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: name }], details: {} }),
		});
		const buildLoader = async (settingsManager: SettingsManager, includeNewDirect: boolean) => {
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager,
				extensionFactories: [
					createToolSearchExtension(),
					(pi) => {
						pi.registerTool(makeTool("direct_to_deferred", { snippet: "Going deferred" }));
						pi.registerTool(makeTool("deferred_to_direct", { snippet: "Becoming direct" }));
						pi.registerTool(
							makeTool("search_loaded_deferred", { exposure: "deferred", snippet: "Loaded via search" }),
						);
						pi.registerTool(makeTool("user_disabled_direct", { snippet: "Turned off by user" }));
						if (includeNewDirect) {
							pi.registerTool(
								makeTool("newly_shipped_direct", {
									exposure: "direct",
									snippet: "Brand new direct tool",
									guideline: "Use newly_shipped_direct when needed",
								}),
							);
						}
					},
				],
			});
			await loader.reload();
			return loader;
		};

		writeFileSync(
			settingsPath,
			JSON.stringify({
				cacheWarming: "off",
				defaultTools: ["+tool_search"],
				toolExposure: {
					direct_to_deferred: "direct",
					deferred_to_direct: "deferred",
					search_loaded_deferred: "deferred",
				},
			}),
		);
		const initialSettings = SettingsManager.create(h.tempDir, h.tempDir);
		const initial = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			settingsManager: initialSettings,
			resourceLoader: await buildLoader(initialSettings, false),
			sessionManager: SessionManager.inMemory(h.tempDir),
		});
		let saved: ReturnType<typeof parseWorkingSession>;
		try {
			// Turn 1 declares initial defaults, then turn 2 loads a deferred tool via tool_search
			// and disables a built-in plus a direct extension tool.
			h.setResponses([
				fauxAssistantMessage("turn 1"),
				fauxAssistantMessage(fauxToolCall("tool_search", { query: "search_loaded_deferred" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("loaded search_loaded_deferred"),
			]);
			await initial.session.prompt("turn 1");
			await initial.session.prompt("find search_loaded_deferred");
			initial.session.setActiveToolsByName(
				initial.session.getActiveToolNames().filter((name) => name !== "write" && name !== "user_disabled_direct"),
			);
			const hold = await initial.session.acquireWorkingSession();
			try {
				expect(hold.state.activatedTools).toEqual(["search_loaded_deferred"]);
				expect(hold.state.deactivatedTools).toEqual(["write", "user_disabled_direct"]);
				saved = parseWorkingSession(JSON.stringify(hold.state));
			} finally {
				await hold.release();
			}
		} finally {
			await initial.session.dispose();
		}

		// Simulate disk settings and extension updates before replacement worker startup.
		writeFileSync(
			settingsPath,
			JSON.stringify({
				cacheWarming: "off",
				defaultTools: ["+tool_search"],
				toolExposure: {
					direct_to_deferred: "deferred",
					deferred_to_direct: "direct",
					search_loaded_deferred: "deferred",
				},
			}),
		);
		const restartedSettings = SettingsManager.create(h.tempDir, h.tempDir);
		const refreshed = restartedSettings.refreshWorkingSessionSettings(saved.settingsLayers);
		saved.settings = refreshed.settings;
		saved.settingsLayers = refreshed.settingsLayers;
		restartedSettings.restoreWorkingSession(saved.settings, saved.settingsLayers);

		const restored = await createAgentSession({
			workingSession: saved,
			modelRuntime: h.session.modelRuntime,
			settingsManager: restartedSettings,
			resourceLoader: await buildLoader(restartedSettings, true),
		});
		try {
			expect(restored.session.getActiveToolNames()).toEqual([
				"read",
				"bash",
				"edit",
				"tool_search",
				"search_loaded_deferred",
				"deferred_to_direct",
				"newly_shipped_direct",
			]);
			expect(restored.session.systemPrompt).toContain("- newly_shipped_direct: Brand new direct tool");
			expect(restored.session.systemPrompt).toContain("- Use newly_shipped_direct when needed");
			expect(restored.session.systemPrompt).toContain("- deferred_to_direct: Becoming direct");
			expect(restored.session.systemPrompt).not.toContain("- direct_to_deferred:");
			expect(restored.session.systemPrompt).not.toContain("- user_disabled_direct:");

			// Verify next model request declares the restored tools, newly shipped direct tool is
			// recognized as active by tool_search, and newly deferred tool can be loaded via tool_search.
			const declaredByTurn: string[][] = [];
			h.setResponses([
				(context) => {
					declaredByTurn.push(getCurrentTools(context.messages).map(({ name }) => name));
					return fauxAssistantMessage(
						[
							fauxToolCall("tool_search", { query: "newly_shipped_direct" }),
							fauxToolCall("tool_search", { query: "direct_to_deferred" }),
						],
						{ stopReason: "toolUse" },
					);
				},
				(context) => {
					declaredByTurn.push(getCurrentTools(context.messages).map(({ name }) => name));
					return fauxAssistantMessage("done");
				},
			]);
			await restored.session.prompt("check tools after restart");
			expect(declaredByTurn[0]).toEqual([
				"read",
				"bash",
				"edit",
				"tool_search",
				"search_loaded_deferred",
				"deferred_to_direct",
				"newly_shipped_direct",
			]);
			expect(declaredByTurn[1]).toContain("direct_to_deferred");
			const searchResults = restored.session.messages
				.filter(
					(message): message is Extract<AgentMessage, { role: "toolResult" }> =>
						message.role === "toolResult" && message.toolName === "tool_search",
				)
				.map((message) =>
					message.content
						.filter((part): part is { type: "text"; text: string } => part.type === "text")
						.map((part) => part.text)
						.join("\n"),
				);
			expect(searchResults.at(-2)).toContain("newly_shipped_direct is already declared; call directly.");
			expect(searchResults.at(-1)).toContain("Loaded 1 tool");
			expect(searchResults.at(-1)).toContain("direct_to_deferred");

			// A second restart preserves explicitly disabled tools and newly loaded deferred tool.
			const secondHold = await restored.session.acquireWorkingSession();
			try {
				expect(secondHold.state.deactivatedTools).toEqual(["write", "user_disabled_direct"]);
				expect(secondHold.state.activatedTools).toEqual(["search_loaded_deferred", "direct_to_deferred"]);
			} finally {
				await secondHold.release();
			}
		} finally {
			await restored.session.dispose();
		}
	});

	it("applies default tool deltas accurately before turn 1 and preserves exact order on unchanged restarts", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const settingsPath = join(h.tempDir, "settings.json");
		const makeTool = (name: string, exposure: "direct" | "deferred" = "direct") => ({
			name,
			label: name,
			description: name,
			exposure,
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: {} }),
		});
		const buildLoader = async (settingsManager: SettingsManager, includeExtraDirect: boolean) => {
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager,
				extensionFactories: [
					(pi) => {
						pi.registerTool(makeTool("ext_a", "direct"));
						pi.registerTool(makeTool("ext_b", "direct"));
						pi.registerTool(makeTool("ext_deferred", "deferred"));
						if (includeExtraDirect) {
							pi.registerTool(makeTool("ext_new", "direct"));
						}
					},
				],
			});
			await loader.reload();
			return loader;
		};

		writeFileSync(settingsPath, JSON.stringify({ cacheWarming: "off" }));
		const settings1 = SettingsManager.create(h.tempDir, h.tempDir);
		const initial = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			settingsManager: settings1,
			resourceLoader: await buildLoader(settings1, false),
			sessionManager: SessionManager.inMemory(h.tempDir),
		});
		let saved: ReturnType<typeof parseWorkingSession>;
		let expectedUnchangedOrder: string[];
		let expectedPrompt: string;
		try {
			// Toggle ext_a off, load ext_deferred, then turn ext_a back on so activeTools order
			// differs from default order, and disable edit before turn 1.
			initial.session.setActiveToolsByName(["read", "bash", "write", "ext_b", "ext_deferred"]);
			initial.session.setActiveToolsByName(["read", "bash", "write", "ext_b", "ext_deferred", "ext_a"]);
			expectedUnchangedOrder = initial.session.getActiveToolNames();
			expect(expectedUnchangedOrder).toEqual(["read", "bash", "write", "ext_b", "ext_deferred", "ext_a"]);
			expectedPrompt = initial.session.systemPrompt;
			const hold = await initial.session.acquireWorkingSession();
			try {
				saved = parseWorkingSession(JSON.stringify(hold.state));
			} finally {
				await hold.release();
			}
		} finally {
			await initial.session.dispose();
		}

		// Unchanged restart keeps the exact same active tool order and system prompt (cache parity).
		const unchangedSettings = SettingsManager.create(h.tempDir, h.tempDir);
		const unchanged = await createAgentSession({
			workingSession: saved,
			modelRuntime: h.session.modelRuntime,
			settingsManager: unchangedSettings,
			resourceLoader: await buildLoader(unchangedSettings, false),
		});
		try {
			expect(unchanged.session.getActiveToolNames()).toEqual(expectedUnchangedOrder);
			expect(unchanged.session.systemPrompt).toBe(expectedPrompt);
		} finally {
			await unchanged.session.dispose();
		}

		// Changed restart before turn 1: defer ext_b, keep ext_deferred (explicitly activated),
		// keep edit disabled, and activate newly shipped ext_new while preserving surviving order.
		writeFileSync(settingsPath, JSON.stringify({ cacheWarming: "off", toolExposure: { ext_b: "deferred" } }));
		const changedSettings = SettingsManager.create(h.tempDir, h.tempDir);
		const refreshed = changedSettings.refreshWorkingSessionSettings(saved.settingsLayers);
		const changedSaved = parseWorkingSession(
			JSON.stringify({ ...saved, settings: refreshed.settings, settingsLayers: refreshed.settingsLayers }),
		);
		const changed = await createAgentSession({
			workingSession: changedSaved,
			modelRuntime: h.session.modelRuntime,
			settingsManager: changedSettings,
			resourceLoader: await buildLoader(changedSettings, true),
		});
		try {
			expect(changed.session.getActiveToolNames()).toEqual([
				"read",
				"bash",
				"write",
				"ext_deferred",
				"ext_a",
				"ext_new",
			]);
		} finally {
			await changed.session.dispose();
		}
	});

	it("keeps explicit allowlists unchanged on restore when new direct extension tools ship", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
		const buildLoader = async (includeNew: boolean) => {
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager,
				extensionFactories: includeNew
					? [
							(pi) => {
								pi.registerTool({
									name: "newly_shipped_direct",
									label: "New",
									description: "New direct tool",
									exposure: "direct",
									parameters: Type.Object({}),
									execute: async () => ({ content: [], details: {} }),
								});
							},
						]
					: [],
			});
			await loader.reload();
			return loader;
		};

		for (const options of [{ tools: ["read", "bash"] }, { noTools: "all" as const }]) {
			const initial = await createAgentSession({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				model: h.getModel(),
				modelRuntime: h.session.modelRuntime,
				settingsManager,
				resourceLoader: await buildLoader(false),
				sessionManager: SessionManager.inMemory(h.tempDir),
				...options,
			});
			let saved: ReturnType<typeof parseWorkingSession>;
			try {
				const hold = await initial.session.acquireWorkingSession();
				try {
					expect(hold.state.usesDefaultTools).toBe(false);
					expect(hold.state.activatedTools).toBeUndefined();
					expect(hold.state.deactivatedTools).toBeUndefined();
					saved = parseWorkingSession(JSON.stringify(hold.state));
				} finally {
					await hold.release();
				}
			} finally {
				await initial.session.dispose();
			}

			const restored = await createAgentSession({
				workingSession: saved,
				modelRuntime: h.session.modelRuntime,
				settingsManager,
				resourceLoader: await buildLoader(true),
			});
			try {
				expect(restored.session.getActiveToolNames()).toEqual(options.tools ?? []);
			} finally {
				await restored.session.dispose();
			}
		}
	});
});
