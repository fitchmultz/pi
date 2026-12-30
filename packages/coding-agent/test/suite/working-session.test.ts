import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Text, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { AgentSession, AgentSessionEvent } from "../../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	SessionStartEvent,
	ToolExposure,
} from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader, type ResourceLoader } from "../../src/core/resource-loader.ts";
import { type CreateAgentSessionOptions, createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager, type SettingsStorage } from "../../src/core/settings-manager.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import {
	copyWorkingSession,
	openWorkingSession,
	parseWorkingSession,
	type WorkingSession,
	writeWorkingSession,
} from "../../src/core/working-session.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function nextImmediate(): Promise<void> {
	return new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parseJsonObject(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

function readReflect(target: object, key: PropertyKey, receiver: unknown): unknown {
	const value: unknown = Reflect.get(target, key, receiver);
	return value;
}

function createSessionRuntime(session: AgentSession, cwd: string): AgentSessionRuntime {
	return new AgentSessionRuntime(
		session,
		{
			cwd,
			agentDir: cwd,
			modelRuntime: session.modelRuntime,
			settingsManager: session.settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("runtime replacement is not used in this test");
		},
	);
}

interface InteractiveWorkingSessionView {
	isInitialized: boolean;
	isShuttingDown: boolean;
	defaultEditor: CustomEditor;
	ui: TUI;
	editorContainer: { children: Array<{ handleInput?: (data: string) => void }> };
	showOAuthSelector: (mode: "logout") => Promise<void>;
	setupEditorSubmitHandler: () => void;
	rebindCurrentSession: () => Promise<void>;
}

function assertInteractiveWorkingSessionView(value: unknown): asserts value is InteractiveWorkingSessionView {
	if (
		!isRecord(value) ||
		typeof value.isInitialized !== "boolean" ||
		typeof value.isShuttingDown !== "boolean" ||
		!(value.defaultEditor instanceof CustomEditor) ||
		!isRecord(value.ui) ||
		!isRecord(value.editorContainer) ||
		!Array.isArray(value.editorContainer.children) ||
		typeof value.showOAuthSelector !== "function" ||
		typeof value.setupEditorSubmitHandler !== "function" ||
		typeof value.rebindCurrentSession !== "function"
	) {
		throw new Error("InteractiveMode instance did not expose expected working-session view state");
	}
}

interface RestoredStartupView {
	isInitialized: boolean;
	restoredInputPaused: boolean;
	pendingUserInputs: string[];
	chatContainer: { render: (width: number) => string[] };
	rebindCurrentSession: () => Promise<void>;
	showStatus: (message: string) => void;
}

function assertRestoredStartupView(value: unknown): asserts value is RestoredStartupView {
	if (
		!isRecord(value) ||
		typeof value.isInitialized !== "boolean" ||
		typeof value.restoredInputPaused !== "boolean" ||
		!Array.isArray(value.pendingUserInputs) ||
		!isRecord(value.chatContainer) ||
		typeof value.chatContainer.render !== "function" ||
		typeof value.rebindCurrentSession !== "function" ||
		typeof value.showStatus !== "function"
	) {
		throw new Error("InteractiveMode instance did not expose expected restored startup view state");
	}
}

// These tests own complete SDK state and the awaited native admission/turn boundary.
// The existing boundary suite protects scheduling but cannot protect a held save.
describe("Native working sessions", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("normalizes restored steering and follow-up images in place among audio (PIF-378, PIF-405)", async () => {
		const h = await createHarness({ models: [{ id: "media", input: ["text", "image", "audio"] }] });
		harnesses.push(h);
		await h.session.bindExtensions({});
		const image = {
			type: "image" as const,
			mimeType: "image/bmp",
			data: "Qk1OAAAAAAAAADYAAAAoAAAAAgAAAAMAAAABABgAAAAAABgAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAAAAP8AAP8AAAAA/wAA/wAA",
		};
		const audio = { type: "audio" as const, mimeType: "audio/wav", data: "YXVk" };
		await h.session.steer("steering", [audio, image, audio]);
		await h.session.followUp("follow-up", [audio, image, audio]);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const capture = async (session: Harness["session"]) => {
			const requests: Array<Array<Extract<AgentMessage, { role: "user" }>["content"]>> = [];
			h.setResponses(
				["one", "two", "three"].map((reply) => (context) => {
					requests.push(context.messages.filter((m) => m.role === "user").map((m) => m.content));
					return fauxAssistantMessage(reply);
				}),
			);
			await session.prompt("start");
			return requests;
		};
		const live = await capture(h.session);
		const finalUserContents = live.at(-1) ?? [];
		const isExactAudio = (block: (typeof finalUserContents)[number] extends string | Array<infer B> ? B : never) =>
			block.type === "audio" &&
			block.mimeType === audio.mimeType &&
			block.data === audio.data &&
			Object.keys(block).length === 3;
		const isExactPngImage = (block: (typeof finalUserContents)[number] extends string | Array<infer B> ? B : never) =>
			block.type === "image" &&
			block.mimeType === "image/png" &&
			!block.data.startsWith("Qk") &&
			Object.keys(block).length === 3;
		const isExactCaption = (
			block: (typeof finalUserContents)[number] extends string | Array<infer B> ? B : never,
			label: string,
		) =>
			block.type === "text" && new RegExp(`${label}.*BMP`, "is").test(block.text) && Object.keys(block).length === 2;
		for (const label of ["steering", "follow-up"]) {
			expect(
				finalUserContents.some(
					(content) =>
						Array.isArray(content) &&
						content.length === 4 &&
						isExactCaption(content[0], label) &&
						isExactAudio(content[1]) &&
						isExactPngImage(content[2]) &&
						isExactAudio(content[3]),
				),
			).toBe(true);
		}
		const { session } = await createAgentSession({
			workingSession: parseWorkingSession(JSON.stringify(hold.state)),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			await session.bindExtensions({});
			expect(await capture(session)).toEqual(live);
		} finally {
			await session.dispose();
		}
	});

	it("marks only the first start after restore and preserves the SDK host's event (PIF-362)", async () => {
		const starts: SessionStartEvent[] = [];
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (event) => {
						starts.push(event);
					});
				},
			],
		});
		harnesses.push(h);
		await h.session.bindExtensions({});
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const sessionStartEvent: SessionStartEvent = {
			type: "session_start",
			reason: "resume",
			previousSessionFile: join(h.tempDir, "previous.jsonl"),
		};
		const { session } = await createAgentSession({
			workingSession: hold.state,
			sessionStartEvent,
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			await session.bindExtensions({});
			await session.bindExtensions({});
			await session.reload();
			expect(sessionStartEvent).not.toHaveProperty("restoredFromWorkingSession");
			expect(starts).toStrictEqual([
				{ type: "session_start", reason: "startup" },
				{ ...sessionStartEvent, restoredFromWorkingSession: true },
				sessionStartEvent,
				{ type: "session_start", reason: "reload" },
			]);
		} finally {
			await session.dispose();
		}
	});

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

	it.each([true, false])(
		"captures disabled builtins and restores before factories; saved policy=%s",
		async (disabled) => {
			const h = await createHarness();
			harnesses.push(h);
			let mcpFactories = 0;
			const factories = [
				{
					name: "mcp",
					builtin: true as const,
					hidden: true,
					factory: () => {
						mcpFactories++;
					},
				},
			];
			const settings = SettingsManager.inMemory({ extensions: ["builtin:mcp"] });
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager: settings,
				disabledBuiltinExtensions: ["mcp"],
				extensionFactories: factories,
			});
			await loader.reload();
			const initial = await createAgentSession({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				model: h.getModel(),
				modelRuntime: h.session.modelRuntime,
				settingsManager: settings,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(h.tempDir),
			});
			const hold = await initial.session.acquireWorkingSession();
			await hold.release();
			await initial.session.dispose();
			expect(hold.state.launch?.disabledBuiltinExtensions).toEqual(["mcp"]);
			const saved = parseWorkingSession(JSON.stringify(hold.state));
			// Older v1 artifacts omit this field and must reset the loader's supplied policy.
			if (!disabled && saved.launch) {
				delete saved.launch.disabledBuiltinExtensions;
			}
			const services = await createAgentSessionServices({
				cwd: h.tempDir,
				workingSession: saved,
				modelRuntime: h.session.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: factories,
					disabledBuiltinExtensions: disabled ? [] : ["mcp"],
				},
			});
			expect(mcpFactories).toBe(disabled ? 0 : 1);
			expect(services.resourceLoader.getExtensions().extensions.map(({ path }) => path)).toEqual(
				disabled ? [] : ["builtin:mcp"],
			);
			await services.resourceLoader.reload();
			expect(mcpFactories).toBe(disabled ? 0 : 2);
		},
	);

	it.each([
		{ field: "prompt", value: undefined },
		{ field: "prompt", value: 7 },
		{ field: "prompt", value: ["read", 7] },
		{ field: "runPrompt", value: 7 },
		{ field: "runPrompt", value: ["read", 7] },
		{ field: "disabledBuiltinExtensions", value: 7 },
		{ field: "disabledBuiltinExtensions", value: ["mcp", 7] },
		{ field: "defaultToolModifiers", value: undefined },
		{ field: "defaultToolModifiers", value: 7 },
		{ field: "defaultToolModifiers", value: ["+read", 7] },
		{ field: "defaultToolModifiers", value: ["read"] },
		{ field: "defaultToolModifiers", value: ["-r*"] },
		{ field: "activatedTools", value: undefined },
		{ field: "activatedTools", value: 7 },
		{ field: "activatedTools", value: ["read", 7] },
		{ field: "deactivatedTools", value: undefined },
		{ field: "deactivatedTools", value: 7 },
		{ field: "deactivatedTools", value: ["read", 7] },
	])("rejects malformed saved $field before factories: $value", async ({ field, value }) => {
		const h = await createHarness();
		harnesses.push(h);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		let malformedPatch: Record<string, unknown>;
		if (field === "disabledBuiltinExtensions") {
			malformedPatch = { launch: { ...hold.state.launch, disabledBuiltinExtensions: value } };
		} else if (field === "defaultToolModifiers" || field === "activatedTools" || field === "deactivatedTools") {
			malformedPatch = { [field]: value };
		} else {
			malformedPatch = { [field]: { ...hold.state.prompt, hiddenTools: value } };
		}
		const saved = { ...hold.state, ...malformedPatch };
		let factories = 0;
		const loader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			extensionFactories: [
				() => {
					factories++;
				},
			],
		});
		const path = join(h.tempDir, "invalid-state.json");
		writeFileSync(path, JSON.stringify(saved));
		await expect(
			createAgentSession({
				workingSession: path,
				resourceLoader: loader,
				modelRuntime: h.session.modelRuntime,
			}).then(async ({ session }) => {
				await session.dispose();
				throw new Error("Malformed state admitted");
			}),
		).rejects.toThrow("Invalid native working session");
		await expect(
			createAgentSessionServices({
				cwd: h.tempDir,
				workingSession: path,
				modelRuntime: h.session.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [
						() => {
							factories++;
						},
					],
				},
			}).then(() => {
				throw new Error("Malformed state admitted");
			}),
		).rejects.toThrow("Invalid native working session");
		expect(factories).toBe(0);
	});

	// The rejections above match only the leading text. These pin the field path printed on restart and restore.
	it.each([
		["entries[1].message.content[0].type", "citation"],
		["entries[1].message.content[1].arguments", []],
		["entries[0].message.timestamp", "1"],
		["entries[1].parentId", "missing"],
		["steering[0].role", ""],
		["header.version", 2],
		["boundary", ["settled"]],
		["steeringMode", ["all"]],
		["followUpMode", ["all"]],
		["thinkingLevel", "extreme"],
		["thinkingLevel", ["high"]],
		["launch.themes", [7]],
		["prompt.toolSnippets.read", 7],
	])("names the field that fails validation: %s", async (path, value) => {
		const h = await createHarness();
		harnesses.push(h);
		h.sessionManager.appendMessage({ role: "user", content: "question", timestamp: 1 });
		h.sessionManager.appendMessage(fauxAssistantMessage([fauxText("answer"), fauxToolCall("read", {})]));
		h.session.agent.steer({ role: "user", content: "queued", timestamp: 2 });
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const saved = parseJsonObject(JSON.stringify(hold.state));
		expect(parseWorkingSession(JSON.stringify(saved))).toEqual(saved);
		const keys = path.match(/[^.[\]]+/g) ?? [];
		expect(keys.length).toBeGreaterThan(0);
		let parent: Record<string, unknown> = saved;
		for (const key of keys.slice(0, -1)) {
			const next = parent[key];
			if (!isRecord(next)) {
				throw new Error(`Expected container at ${key}`);
			}
			parent = next;
		}
		const leafKey = keys.at(-1);
		if (leafKey === undefined) {
			throw new Error(`Missing leaf key for ${path}`);
		}
		parent[leafKey] = value;
		expect(() => parseWorkingSession(JSON.stringify(saved))).toThrow(
			new Error(`Invalid native working session at ${path}`),
		);
	});

	it("rejects non-string thinking levels on the model and scoped models", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const saved = parseJsonObject(JSON.stringify(hold.state));
		saved.model = { provider: "test", id: "model", thinkingLevel: ["high"] };
		expect(() => parseWorkingSession(JSON.stringify(saved))).toThrow(
			new Error("Invalid native working session at model.thinkingLevel"),
		);
		saved.model = { provider: "test", id: "model" };
		saved.scopedModels = [{ provider: "test", id: "model", thinkingLevel: ["high"] }];
		expect(() => parseWorkingSession(JSON.stringify(saved))).toThrow(
			new Error("Invalid native working session at scopedModels[0].thinkingLevel"),
		);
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

	it("joins detached nested execution and its sequential queue before granting sleep", async () => {
		const execution = deferred();
		let ctx!: ExtensionToolContext;
		const calls: ReturnType<ExtensionToolContext["executeTool"]>[] = [];
		const executed: string[] = [];
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "nested",
						label: "Nested",
						description: "Detached work",
						exposure: "deferred",
						executionMode: "sequential",
						parameters: Type.Object({ value: Type.String() }),
						execute: async (_id, args) => {
							executed.push(args.value);
							await execution.promise;
							return { content: [{ type: "text", text: args.value }], details: {} };
						},
					});
					pi.registerTool({
						name: "launch",
						label: "Launch",
						description: "Launch detached work",
						parameters: Type.Object({}),
						execute: async (_id, _args, _signal, _update, context) => {
							ctx = context;
							calls.push(ctx.executeTool("nested", { value: "first" }));
							calls.push(ctx.executeTool("nested", { value: "second" }));
							return { content: [], details: {} };
						},
					});
				},
			],
		});
		harnesses.push(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("launch", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("outer complete"),
		]);
		await h.session.prompt("start");
		await vi.waitFor(() => expect(executed).toEqual(["first"]));
		const state = { acquired: false };
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			state.acquired = true;
			return hold;
		});
		await nextImmediate();
		const grantedWhileExecuting = state.acquired;
		execution.resolve();
		// Release a baseline's incorrectly early hold before nested result events run.
		if (grantedWhileExecuting) {
			await (await acquisition).release();
		}
		const results = await Promise.all(calls);
		const hold = await acquisition;
		try {
			expect(grantedWhileExecuting).toBe(false);
			expect(executed).toEqual(["first", "second"]);
			expect(results.map((result) => result.result.content)).toEqual([
				[{ type: "text", text: "first" }],
				[{ type: "text", text: "second" }],
			]);
			expect(hold.sleepReady).toBe(true);
			await expect(ctx.executeTool("nested", { value: "held" })).rejects.toThrow("reserved for saving");
			expect(executed).toEqual(["first", "second"]);
		} finally {
			await hold.release();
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

	it.each(["system.txt", "Literal base instruction"])(
		"preserves normal SDK prompt origins across process cwd changes: %s",
		async (systemPrompt) => {
			const h = await createHarness();
			harnesses.push(h);
			const originalCwd = process.cwd();
			const otherCwd = join(h.tempDir, "other");
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(otherCwd);
			mkdirSync(agentDir);
			for (const dir of [h.tempDir, otherCwd]) {
				for (const file of ["system.txt", "append.txt", "tail.txt"]) {
					writeFileSync(join(dir, file), `${dir === h.tempDir ? "Original" : "Wrong"} ${file}`);
				}
			}
			const extension = join(h.tempDir, "rebuild.ts");
			writeFileSync(
				extension,
				`export default function(pi) {
					pi.registerCommand("rebuild", {handler: async () => pi.registerTool({
						name: "reconnected", label: "Reconnected", description: "Native registration",
						parameters: {type: "object", properties: {}},
						execute: async () => ({content: [], details: {}})
					})});
				}`,
			);
			const appendSystemPrompt = ["Literal before", "append.txt", "Literal middle", "tail.txt", "Literal after"];
			try {
				process.chdir(h.tempDir);
				const loader = new DefaultResourceLoader({
					cwd: h.tempDir,
					agentDir,
					settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
					additionalExtensionPaths: [extension],
					noSkills: true,
					noContextFiles: true,
					systemPrompt,
					appendSystemPrompt,
				});
				await loader.reload();
				const initial = await createAgentSession({
					cwd: h.tempDir,
					agentDir,
					model: h.getModel(),
					modelRuntime: h.session.modelRuntime,
					resourceLoader: loader,
					sessionManager: SessionManager.inMemory(h.tempDir),
				});
				const hold = await initial.session.acquireWorkingSession();
				await hold.release();
				await initial.session.dispose();
				process.chdir(otherCwd);
				const restored = await createAgentSession({
					workingSession: hold.state,
					modelRuntime: h.session.modelRuntime,
				});
				try {
					const expectedBase = systemPrompt === "system.txt" ? "Original system.txt" : systemPrompt;
					expect(restored.session.systemPrompt).toContain(expectedBase);
					await restored.session.prompt("/rebuild");
					expect(restored.session.getAllTools().map(({ name }) => name)).toContain("reconnected");
					expect(restored.session.systemPrompt).toContain(expectedBase);
					expect(restored.session.systemPrompt).toContain(
						"Literal before\n\nOriginal append.txt\n\nLiteral middle\n\nOriginal tail.txt\n\nLiteral after",
					);
					expect(restored.session.systemPrompt).not.toContain("Wrong");
					await restored.session.reload();
					expect(restored.session.systemPrompt).toContain(expectedBase);
					expect(restored.session.systemPrompt).not.toContain("Wrong");
					expect(hold.state.launch?.systemPrompt).toBe(
						systemPrompt === "system.txt" ? join(realpathSync(h.tempDir), systemPrompt) : systemPrompt,
					);
					expect(hold.state.launch?.appendSystemPrompt).toEqual([
						"Literal before",
						join(realpathSync(h.tempDir), "append.txt"),
						"Literal middle",
						join(realpathSync(h.tempDir), "tail.txt"),
						"Literal after",
					]);
				} finally {
					await restored.session.dispose();
				}
			} finally {
				process.chdir(originalCwd);
			}
		},
	);

	it.each([false, true])(
		"restores settings before SDK discovery and factories; supplied loader=%s",
		async (supplied) => {
			const h = await createHarness();
			harnesses.push(h);
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(join(h.tempDir, ".pi"), { recursive: true });
			mkdirSync(agentDir);
			const extension = join(h.tempDir, "saved.ts");
			writeFileSync(
				extension,
				`export default function(pi) { pi.registerCommand("from-saved", {handler: async()=>{}}); }`,
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ shellCommandPrefix: "disk", cacheWarming: "idle" }),
			);
			writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "project" }));
			h.settingsManager.applyOverrides({
				shellCommandPrefix: "captured",
				extensions: [extension],
				cacheWarming: "off",
			});
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const saved = {
				...hold.state,
				launch: {
					agentDir,
					extensions: [],
					skills: [],
					prompts: [],
					themes: [],
					trustProject: false,
					offline: true,
				},
			};
			const settingsManager = SettingsManager.create(h.tempDir, agentDir);
			let factoryPrefix: string | undefined;
			let factoryOffline: string | undefined;
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir,
				settingsManager,
				extensionFactories: [
					() => {
						factoryPrefix = settingsManager.getShellCommandPrefix();
						factoryOffline = process.env.PI_OFFLINE;
					},
				],
			});
			const oldOffline = process.env.PI_OFFLINE;
			try {
				const { session } = await createAgentSession({
					workingSession: saved,
					modelRuntime: h.session.modelRuntime,
					settingsManager,
					resourceLoader: supplied ? loader : undefined,
				});
				try {
					expect(session.settingsManager.getShellCommandPrefix()).toBe("captured");
					expect(session.settingsManager.isProjectTrusted()).toBe(false);
					expect(session.extensionRunner.getRegisteredCommands().map((command) => command.name)).toContain(
						"from-saved",
					);
					expect(supplied ? { factoryPrefix, factoryOffline } : {}).toEqual(
						supplied ? { factoryPrefix: "captured", factoryOffline: "1" } : {},
					);
					session.settingsManager.setTheme("light");
					await session.settingsManager.flush();
					expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toMatchObject({
						shellCommandPrefix: "disk",
						theme: "light",
					});
					await session.reload();
					expect(session.settingsManager.getShellCommandPrefix()).toBe("disk");
				} finally {
					await session.dispose();
				}
			} finally {
				if (oldOffline === undefined) {
					delete process.env.PI_OFFLINE;
				} else {
					process.env.PI_OFFLINE = oldOffline;
				}
			}
		},
	);

	it.each(
		(["matching", "conversation", "settings", "resources"] as const).flatMap((change) =>
			[false, true].map((policyOnly) => ({ change, policyOnly })),
		),
	)(
		"restores scoped settings before factories and reuses only matching preparation: $change, policyOnly=$policyOnly",
		async ({ change, policyOnly }) => {
			const h = await createHarness();
			harnesses.push(h);
			const agentDir = join(h.tempDir, "agent");
			mkdirSync(agentDir);
			mkdirSync(join(h.tempDir, ".pi"));
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off", compactView: "hybrid" }));
			writeFileSync(join(h.tempDir, ".pi", "settings.json"), JSON.stringify({ extensions: ["../relative.ts"] }));
			writeFileSync(
				join(h.tempDir, "relative.ts"),
				`export default function(pi) { pi.registerCommand("relative-owner", {handler: async()=>{}}); }`,
			);
			const initial = await createAgentSession({
				cwd: h.tempDir,
				agentDir,
				model: h.getModel(),
				modelRuntime: h.session.modelRuntime,
			});
			initial.session.settingsManager.applyOverrides({ shellCommandPrefix: "captured factory input" });
			const hold = await initial.session.acquireWorkingSession({ entries: "inline" });
			expect(hold.state.launch?.agentDir).toBe(agentDir);
			await hold.release();
			await initial.session.dispose();
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "idle", compactView: false }));
			writeFileSync(join(h.tempDir, ".pi", "settings.json"), "{}");
			const observed: Array<string | undefined> = [];
			const manager = SettingsManager.create(h.tempDir, agentDir);
			if (policyOnly) {
				if (hold.state.launch) {
					delete hold.state.launch.trustProject;
				}
				manager.restoreWorkingSession(hold.state.settings, hold.state.settingsLayers);
			}
			const services = await createAgentSessionServices({
				cwd: h.tempDir,
				agentDir,
				workingSession: policyOnly ? undefined : hold.state,
				resourceLoaderReloadOptions: policyOnly
					? {
							resolveProjectTrust: async () => {
								throw new Error("Saved policy must not invoke project trust discovery");
							},
							workingSessionPolicy: {
								cwd: hold.state.cwd,
								launch: hold.state.launch,
								settings: hold.state.settings,
								settingsLayers: hold.state.settingsLayers,
								flags: hold.state.flags,
							},
						}
					: undefined,
				settingsManager: manager,
				modelRuntime: h.session.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [
						() => {
							observed.push(manager.getShellCommandPrefix());
						},
					],
				},
			});
			let saved: WorkingSession = hold.state;
			if (change === "conversation") {
				const conversation = openWorkingSession(hold.state);
				conversation.appendCustomEntry("accepted history update", { kept: true });
				saved = {
					...hold.state,
					entries: conversation.getEntries(),
					leafId: conversation.getLeafId(),
					steering: [{ role: "user" as const, content: "new accepted queue", timestamp: 1 }],
					steeringText: ["new accepted queue"],
				};
			} else if (change === "settings") {
				saved = {
					...hold.state,
					settings: { ...hold.state.settings, shellCommandPrefix: "changed factory input" },
				};
			} else if (change === "resources") {
				if (!hold.state.launch) {
					throw new Error("Expected saved launch state");
				}
				saved = {
					...hold.state,
					launch: { ...hold.state.launch, noContextFiles: true },
				};
			}
			const { session } = await createAgentSessionFromServices({
				services,
				sessionManager: openWorkingSession(saved),
				workingSession: saved,
			});
			try {
				const expectedObserved: Record<typeof change, string[]> = {
					matching: ["captured factory input"],
					conversation: ["captured factory input"],
					settings: ["captured factory input", "changed factory input"],
					resources: ["captured factory input", "captured factory input"],
				};
				expect(observed).toEqual(expectedObserved[change]);
				expect(manager.getCacheWarmingMode()).toBe("off");
				expect(manager.getCompactView()).toBe("hybrid");
				expect(session.extensionRunner.getRegisteredCommands().map((command) => command.name)).toContain(
					"relative-owner",
				);
				expect(
					change === "conversation"
						? {
								steering: session.agent.getQueuedMessages().steering,
								entries: session.sessionManager.getEntries(),
							}
						: {},
				).toEqual(change === "conversation" ? { steering: saved.steering, entries: saved.entries } : {});
				expect(
					change === "resources"
						? { noContextFiles: session.resourceLoader.getWorkingSessionResources?.().noContextFiles }
						: {},
				).toEqual(change === "resources" ? { noContextFiles: true } : {});
				expect(h.faux.state.callCount).toBe(0);
			} finally {
				await session.dispose();
			}
		},
	);

	it.each(["sdk", "services"] as const)(
		"captures native %s launch and trust without caller-supplied state",
		async (owner) => {
			vi.stubEnv("PI_OFFLINE", "false");
			const h = await createHarness();
			harnesses.push(h);
			const agentDir = join(h.tempDir, "private-agent");
			mkdirSync(agentDir);
			mkdirSync(join(h.tempDir, ".pi", "extensions"), { recursive: true });
			const marker = join(h.tempDir, "excluded-project-executed");
			writeFileSync(
				join(h.tempDir, ".pi", "extensions", "excluded.ts"),
				`import {writeFileSync} from "node:fs"; export default function() {writeFileSync(${JSON.stringify(marker)}, "unsafe");}`,
			);
			const selected = join(h.tempDir, "selected.ts");
			writeFileSync(
				selected,
				`export default function(pi) {pi.registerCommand("selected-resource", {handler: async()=>{}});}`,
			);
			const settingsManager = SettingsManager.create(h.tempDir, agentDir, { projectTrusted: false });
			const resourceLoader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir,
				settingsManager,
				additionalExtensionPaths: [selected],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await resourceLoader.reload();
			const options = {
				cwd: h.tempDir,
				agentDir,
				settingsManager,
				resourceLoader,
				modelRuntime: h.session.modelRuntime,
			};
			const initial =
				owner === "sdk"
					? await createAgentSession({ ...options, model: h.getModel() })
					: await createAgentSessionFromServices({
							services: await createAgentSessionServices({
								...options,
								resourceLoaderOptions: {
									additionalExtensionPaths: [selected],
									noSkills: true,
									noPromptTemplates: true,
									noThemes: true,
									noContextFiles: true,
								},
							}),
							sessionManager: SessionManager.create(h.tempDir, join(agentDir, "sessions")),
							model: h.getModel(),
						});
			const hold = await initial.session.acquireWorkingSession();
			await hold.release();
			await initial.session.dispose();
			expect(hold.state.launch).toMatchObject({
				agentDir,
				extensions: [selected],
				trustProject: false,
				offline: false,
				noSkills: true,
				noContextFiles: true,
			});
			vi.stubEnv("PI_OFFLINE", "1");
			const restored = await createAgentSession({
				workingSession: hold.state,
				modelRuntime: h.session.modelRuntime,
			});
			try {
				expect(existsSync(marker)).toBe(false);
				expect(restored.session.modelRuntime.offline).toBe(false);
				expect(process.env.PI_OFFLINE).toBeUndefined();
				expect(restored.session.settingsManager.isProjectTrusted()).toBe(false);
				expect(restored.session.extensionRunner.getRegisteredCommands().map(({ name }) => name)).toContain(
					"selected-resource",
				);
				restored.session.settingsManager.setProjectTrusted(true);
				restored.session.modelRuntime.setOffline(true);
				const changed = await restored.session.acquireWorkingSession();
				expect(changed.state.launch).toMatchObject({ agentDir, trustProject: true, offline: true });
				await changed.release();
			} finally {
				await restored.session.dispose();
			}
		},
	);

	it("uses native SDK registration attribution while draining valid providers and virtual models", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const loader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			settingsManager: SettingsManager.inMemory(),
			extensionFactories: [
				{
					name: "broken",
					factory: (pi) =>
						pi.registerProvider("broken", {
							streamSimple: () => {
								throw new Error("must not stream");
							},
						}),
				},
				(pi) => {
					pi.registerProvider(fauxProvider().provider);
					pi.registerVirtualModel({
						provider: "router",
						id: "auto",
						name: "Auto",
						contextWindow: 1000,
						route: () => ({ model: h.getModel(), thinkingLevel: "off" }),
					});
				},
			],
		});
		await loader.reload();
		const { session, extensionsResult } = await createAgentSession({
			cwd: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: loader,
		});
		try {
			expect(extensionsResult.errors).toHaveLength(1);
			expect(extensionsResult.errors[0]?.path).toContain("broken");
			expect(extensionsResult.errors[0]?.error).toBe(
				'Provider broken: "api" is required when registering streamSimple.',
			);
			expect(session.modelRuntime.getModel("router", "auto")).toMatchObject({ provider: "router", id: "auto" });
			expect(extensionsResult.runtime.pendingProviderRegistrations).toEqual([]);
			expect(extensionsResult.runtime.pendingNativeProviderRegistrations).toEqual([]);
			expect(extensionsResult.runtime.pendingVirtualModelRegistrations).toEqual([]);
		} finally {
			await session.dispose();
		}
	});

	it.each([false, true])(
		"does not execute an untrusted project extension on saved SDK startup; supplied loader=%s",
		async (supplied) => {
			const h = await createHarness();
			harnesses.push(h);
			const local = join(h.tempDir, ".pi", "extensions");
			mkdirSync(local, { recursive: true });
			const marker = join(h.tempDir, "should-not-execute");
			writeFileSync(
				join(local, "unsafe.ts"),
				`import {writeFileSync} from "node:fs"; export default function() { writeFileSync(${JSON.stringify(marker)}, "executed"); }`,
			);
			const owner = join(h.tempDir, "explicit-owner.ts");
			writeFileSync(
				owner,
				`export default function(pi) { pi.registerCommand("saved-explicit", {handler: async()=>{}}); }`,
			);
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager: SettingsManager.create(h.tempDir, h.tempDir),
			});
			const { session } = await createAgentSession({
				workingSession: {
					...hold.state,
					launch: {
						agentDir: h.tempDir,
						extensions: [owner],
						skills: [],
						prompts: [],
						themes: [],
						trustProject: false,
					},
				},
				modelRuntime: h.session.modelRuntime,
				resourceLoader: supplied ? loader : undefined,
			});
			try {
				expect(existsSync(marker)).toBe(false);
				expect(session.extensionRunner.getRegisteredCommands().map((command) => command.name)).toContain(
					"saved-explicit",
				);
			} finally {
				await session.dispose();
			}
		},
	);

	it("retains opaque extension-role queues and journal messages without requiring native fields", async () => {
		const h = await createHarness();
		harnesses.push(h);
		// The declaration-merged AgentMessage contract permits an extension's own role/schema.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: Opaque extension-role test passes an undeclared custom message through live steer, followUp, and appendMessage boundaries.
		const opaque = { role: "owner-private", payload: { nested: [null, "opaque"] } } as unknown as Parameters<
			SessionManager["appendMessage"]
		>[0];
		h.session.agent.steer(opaque);
		h.session.agent.followUp(opaque);
		const leaf = h.sessionManager.appendMessage(opaque);
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const state = parseWorkingSession(JSON.stringify(hold.state));
		const { session } = await createAgentSession({
			workingSession: state,
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			expect(session.agent.getQueuedMessages()).toEqual({ steering: [opaque], followUp: [opaque] });
			expect(session.sessionManager.getEntry(leaf)).toMatchObject({ message: opaque });
			expect(session.sessionManager.getLeafId()).toBe(leaf);
			const roundTripped = await session.acquireWorkingSession();
			await roundTripped.release();
			const reparsed = parseWorkingSession(JSON.stringify(roundTripped.state));
			expect(reparsed.steering).toEqual([opaque]);
			expect(reparsed.followUp).toEqual([opaque]);
			expect(reparsed.entries.find((entry) => entry.id === leaf)).toMatchObject({ message: opaque });
			expect(h.faux.state.callCount).toBe(0);
			expect(() =>
				parseWorkingSession(JSON.stringify({ ...state, steering: [{ role: "user", timestamp: 1 }] })),
			).toThrow("Invalid native");
		} finally {
			await session.dispose();
		}
	});

	it("round-trips legacy fork journal entry types through a restart handoff", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-working-legacy-")));
		try {
			const seed = SessionManager.create(dir, dir);
			const first = seed.appendMessage({ role: "user", content: "before", timestamp: 1 });
			// Long-lived journals keep pre-1.0 fork context-window boundaries; capture used to reject them.
			const legacy = {
				type: "context_window",
				id: "legacy01",
				parentId: first,
				timestamp: "2026-09-28T13:46:28.898Z",
				handoff: "Continue",
			};
			const firstEntry = seed.getEntry(first);
			if (!firstEntry) {
				throw new Error("Expected initial message entry");
			}
			const last = { ...firstEntry, id: "after001", parentId: legacy.id };
			const file = join(dir, "legacy.jsonl");
			writeFileSync(
				file,
				`${[seed.getHeader(), firstEntry, legacy, last].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			);
			const h = await createHarness({ sessionManager: SessionManager.open(file, dir) });
			harnesses.push(h);
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const statePath = join(dir, "working-session.json");
			writeWorkingSession(statePath, hold.state);
			const { session } = await createAgentSession({
				workingSession: statePath,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			try {
				expect(session.sessionManager.getEntry(legacy.id)).toEqual(legacy);
				expect(session.sessionManager.getLeafId()).toBe(last.id);
			} finally {
				await session.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	const runUnresolvedSettingsFailureTest = async (kind: "write" | "load" | "write then reload") => {
		const h = await createHarness();
		harnesses.push(h);
		let fail = true;
		let disk = kind === "load" ? "invalid JSON" : "{}";
		const storage: SettingsStorage = {
			withLock(scope, fn, options) {
				if (scope === "project") {
					fn(undefined);
					return;
				}
				if (kind.startsWith("write") && fail && options?.readOnly !== true) {
					throw new Error("disk write failed");
				}
				const next = fn(disk);
				if (next !== undefined) {
					disk = next;
				}
			},
		};
		const settingsManager = SettingsManager.fromStorage(storage);
		settingsManager.drainErrors();
		const { session } = await createAgentSession({
			cwd: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
			settingsManager,
		});
		try {
			settingsManager.setShellCommandPrefix("must persist");
			await settingsManager.flush();
			settingsManager.drainErrors();
			for (let i = 0; i < 2; i++) {
				await expect(session.acquireWorkingSession()).rejects.toThrow("settings");
			}
			fail = false;
			if (kind === "load" || kind === "write then reload") {
				disk = "{}";
				await settingsManager.reload();
			}
			let reloadedPrefix: string | undefined;
			if (kind === "write then reload") {
				const reloaded = await session.acquireWorkingSession();
				reloadedPrefix = reloaded.state.settings.shellCommandPrefix;
				await reloaded.release();
			}
			settingsManager.setShellCommandPrefix("repaired");
			await settingsManager.flush();
			const hold = await session.acquireWorkingSession();
			expect(hold.sleepReady).toBe(true);
			const repairedPrefix = parseJsonObject(disk).shellCommandPrefix;
			await hold.release();
			return { reloadedPrefix, repairedPrefix };
		} finally {
			await session.dispose();
		}
	};

	it.each(["write", "load"] as const)(
		"keeps unresolved settings %s failure after diagnostics are drained",
		async (kind) => {
			const { repairedPrefix } = await runUnresolvedSettingsFailureTest(kind);
			expect(repairedPrefix).toBe("repaired");
		},
	);

	it("keeps unresolved settings write then reload failure after diagnostics are drained", async () => {
		const { reloadedPrefix, repairedPrefix } = await runUnresolvedSettingsFailureTest("write then reload");
		expect(reloadedPrefix).toBeUndefined();
		expect(repairedPrefix).toBe("repaired");
	});

	it("allows display-only extension updates during a hold while refusing editor mutation", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const status = vi.fn<ExtensionUIContext["setStatus"]>();
		const title = vi.fn<ExtensionUIContext["setTitle"]>();
		const widget = vi.fn<(key: string, content: unknown, options?: unknown) => void>();
		await h.session.bindExtensions({
			uiContext: createTestUiContext({ setStatus: status, setTitle: title, setWidget: widget }),
		});
		const hold = await h.session.acquireWorkingSession();
		try {
			const ui = h.session.extensionRunner.getUIContext();
			ui.setStatus("timer", "working");
			ui.setTitle("same session");
			ui.setWidget("progress", ["1/2"]);
			expect(status).toHaveBeenCalledWith("timer", "working");
			expect(title).toHaveBeenCalledWith("same session");
			expect(widget).toHaveBeenCalledWith("progress", ["1/2"]);
			expect(hold.invalidated.aborted).toBe(false);
			expect(() => ui.setEditorText("new draft")).toThrow("reserved");
			expect(hold.invalidated.aborted).toBe(true);
		} finally {
			await hold.release();
		}
	});

	it("supports ordinary custom loaders while refusing unsupported complete persistence", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const captured = await h.session.acquireWorkingSession();
		await captured.release();
		const loader = createTestResourceLoader();
		delete loader.getWorkingSessionResources;
		const reload = vi.spyOn(loader, "reload");
		const options = {
			cwd: h.tempDir,
			model: h.getModel(),
			modelRuntime: h.session.modelRuntime,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(h.tempDir),
		};
		const { session } = await createAgentSession(options);
		try {
			h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			await session.prompt("ordinary input");
			expect(session.getLastAssistantText()).toBe("first");
			await expect(session.acquireWorkingSession()).rejects.toThrow("ResourceLoader persistence support");
			expect(session.workingSessionGate.reserved).toBe(false);
			await session.prompt("still usable");
			expect(session.getLastAssistantText()).toBe("second");
			expect(() => session.restoreWorkingSession(captured.state)).toThrow("persistence-capable ResourceLoader");
			await expect(
				createAgentSession({
					...options,
					workingSession: captured.state,
					workingSessionResourcesPrepared: captured.state,
				}),
			).rejects.toThrow("ResourceLoader persistence support");
			expect(reload).not.toHaveBeenCalled();
		} finally {
			await session.dispose();
		}
	});

	it("requires an explicit host owner for launch-less native state", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const captured = await h.session.acquireWorkingSession();
		await captured.release();
		const saved = { ...captured.state, launch: undefined };
		await expect(createAgentSession({ workingSession: saved })).rejects.toThrow("explicit persistence-capable");
		const { session } = await createAgentSession({
			workingSession: saved,
			agentDir: h.tempDir,
			resourceLoader: h.session.resourceLoader,
			modelRuntime: h.session.modelRuntime,
		});
		try {
			const hold = await session.acquireWorkingSession();
			try {
				expect(hold.state.launch?.agentDir).toBe(h.tempDir);
				expect(hold.state.entries).toEqual(saved.entries);
				expect(h.faux.state.callCount).toBe(0);
			} finally {
				await hold.release();
			}
		} finally {
			await session.dispose();
		}
	});

	it.each([
		{ boundary: "resourceLoader option getter", error: "differs" },
		{ boundary: "agentDir option getter", error: "differs" },
		{ boundary: "capability method getter", error: "differs" },
		{ boundary: "reload method getter", error: "differs" },
		{ boundary: "launch-less capability callback", error: "differs" },
		{ boundary: "unsupported loader", error: "ResourceLoader persistence support" },
		{ boundary: "missing launch owner", error: "explicit persistence-capable" },
		{ boundary: "invalid launch callback", error: "Invalid native working session" },
	])("rejects at the SDK $boundary before factories or journal materialization", async ({ boundary, error }) => {
		const h = await createHarness();
		harnesses.push(h);
		h.sessionManager.appendCustomEntry("retained", { nested: ["history"] });
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const saved = { ...hold.state, sessionFile: join(h.tempDir, "journal.jsonl"), sessionDir: h.tempDir };
		const missing = !error.includes("differs");
		const journal = missing ? undefined : openWorkingSession(saved);
		let expectedJournal = journal ? readFileSync(saved.sessionFile) : undefined;
		const changeJournal = () => {
			if (!journal) {
				throw new Error("Expected journal");
			}
			journal.appendCustomEntry("new owner input", { retained: true });
			expectedJournal = readFileSync(saved.sessionFile);
		};
		let factories = 0;
		const loader: ResourceLoader = new DefaultResourceLoader({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			extensionFactories: [
				() => {
					factories++;
				},
			],
		});
		const options: CreateAgentSessionOptions = {
			workingSession: saved,
			resourceLoader: loader,
			agentDir: h.tempDir,
			modelRuntime: h.session.modelRuntime,
		};
		let callbackMatchedLoader = false;
		const injectBoundaryFault = () => {
			if (boundary === "resourceLoader option getter" || boundary === "agentDir option getter") {
				const prop = boundary.startsWith("resourceLoader") ? "resourceLoader" : "agentDir";
				Object.defineProperty(options, prop, {
					get() {
						changeJournal();
						return prop === "resourceLoader" ? loader : h.tempDir;
					},
				});
				return;
			}
			if (boundary === "capability method getter" || boundary === "reload method getter") {
				const method = boundary.startsWith("capability") ? "getWorkingSessionResources" : "reload";
				const reference = loader[method];
				Object.defineProperty(loader, method, {
					get() {
						changeJournal();
						return reference;
					},
				});
				return;
			}
			if (boundary === "unsupported loader") {
				loader.getWorkingSessionResources = undefined;
				return;
			}
			delete saved.launch;
			if (boundary === "missing launch owner") {
				delete options.agentDir;
				return;
			}
			const baseGetResources = loader.getWorkingSessionResources?.bind(loader);
			if (!baseGetResources) {
				throw new Error("Expected loader.getWorkingSessionResources");
			}
			loader.getWorkingSessionResources = function () {
				callbackMatchedLoader = this === loader;
				if (boundary === "launch-less capability callback") {
					changeJournal();
				}
				const resources = baseGetResources();
				if (boundary === "invalid launch callback") {
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: Negative runtime test returns malformed extensions from getWorkingSessionResources to verify launch-callback validation.
					return { ...resources, extensions: [7] } as unknown as ReturnType<typeof baseGetResources>;
				}
				return resources;
			};
		};
		injectBoundaryFault();
		await expect(
			createAgentSession(options).then(async ({ session }) => {
				await session.dispose();
				throw new Error("Invalid state admitted");
			}),
		).rejects.toThrow(error);
		const expectsCallbackReceiver =
			boundary === "launch-less capability callback" || boundary === "invalid launch callback";
		expect(callbackMatchedLoader).toBe(expectsCallbackReceiver);
		expect(factories).toBe(0);
		const actualJournal = existsSync(saved.sessionFile) ? readFileSync(saved.sessionFile) : undefined;
		expect(actualJournal).toEqual(expectedJournal);
		expect(h.faux.state.callCount).toBe(0);
	});

	it.each(["custom", "launch-less custom", "instance override", "subclass", "prototype override"] as const)(
		"isolates manager history from full reload input for a %s loader",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			const leaf = h.sessionManager.appendCustomEntry("retained", { nested: ["original"] });
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const saved = { ...hold.state, launch: kind === "launch-less custom" ? undefined : hold.state.launch };
			let reloads = 0;
			const reload: ResourceLoader["reload"] = async (options) => {
				reloads++;
				const workingSession = options?.workingSession;
				expect(workingSession?.header).toEqual(hold.state.header);
				expect(workingSession?.entries).toEqual(hold.state.entries);
				const entry = workingSession?.entries[0];
				if (entry?.type !== "custom") {
					throw new Error("Missing complete history");
				}
				if (!isRecord(entry.data) || !Array.isArray(entry.data.nested)) {
					throw new Error("Missing nested custom entry data");
				}
				entry.data.nested[0] = "mutated reload input";
			};
			class HostLoader extends DefaultResourceLoader {}
			const loader =
				kind === "custom" || kind === "launch-less custom"
					? createTestResourceLoader()
					: new (kind === "subclass" ? HostLoader : DefaultResourceLoader)({
							cwd: h.tempDir,
							agentDir: h.tempDir,
						});
			const prototypeReloadSpy =
				kind === "prototype override"
					? vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementation(reload)
					: undefined;
			if (kind !== "prototype override") {
				loader.reload = reload;
			}
			try {
				const { session } = await createAgentSession({
					workingSession: saved,
					agentDir: h.tempDir,
					resourceLoader: loader,
					modelRuntime: h.session.modelRuntime,
				});
				try {
					expect(reloads).toBe(1);
					expect(session.sessionManager.getEntry(leaf)).toMatchObject({ data: { nested: ["original"] } });
					expect(hold.state.entries[0]).toMatchObject({ data: { nested: ["original"] } });
					const recaptured = await session.acquireWorkingSession();
					expect(recaptured.state.entries).toEqual(hold.state.entries);
					await recaptured.release();
					expect(h.faux.state.callCount).toBe(0);
				} finally {
					await session.dispose();
				}
			} finally {
				prototypeReloadSpy?.mockRestore();
			}
		},
	);

	it.each(["plain payloads", "root version Proxy", "flag tuple Proxy", "history parent Proxy"] as const)(
		"validates ignored history and extra payloads before public restore mutates memory: %s",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			h.sessionManager.appendCustomEntry("retained", { valid: true });
			await h.session.steer("existing queue");
			const hold = await h.session.acquireWorkingSession();
			await hold.release();
			const queues = h.session.agent.getQueuedMessages();
			const tools = h.session.getActiveToolNames();
			const flags = new Map(h.session.resourceLoader.getExtensions().runtime.flagValues);
			const getter = vi.fn<() => never>(() => {
				throw new Error("Getter must not execute");
			});
			const incoming: WorkingSession = {
				...hold.state,
				steering: [{ role: "user" as const, content: "replacement", timestamp: 1 }],
				activeTools: [],
				flags: [["replacement", true]],
			};
			const invalidOverrides: Array<Record<string, unknown>> = [
				{ entries: [{ ...hold.state.entries[0], data: { callback: () => undefined } }] },
				{
					entries: [
						{
							...hold.state.entries[0],
							data: Object.defineProperty({}, "value", { enumerable: true, get: getter }),
						},
					],
				},
				{ entries: [{ ...hold.state.entries[0], parentId: "missing" }] },
				{ header: { ...hold.state.header, version: 2 } },
				{ leafId: "missing" },
				{ extra: { nested: [Infinity] } },
				{ mode: { kind: "host", data: undefined } },
				{ steering: [undefined] },
				{ prompt: { ...hold.state.prompt, toolGuidelines: { invalid: [undefined] } } },
				{ prompt: { ...hold.state.prompt, host: { platform: 5 } } },
				{
					prompt: {
						...hold.state.prompt,
						host: { platform: "linux", release: "6", arch: "arm64", nodeVersion: "24", shell: 5 },
					},
				},
				{ prompt: { ...hold.state.prompt, model: "gpt-6.2-sol" } },
				{
					prompt: {
						...hold.state.prompt,
						model: { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: 5 },
					},
				},
				{ steeringMode: undefined },
			];
			let inputs: unknown[];
			switch (kind) {
				case "plain payloads":
					inputs = [];
					for (const invalid of invalidOverrides) {
						inputs.push({ ...incoming, ...invalid });
					}
					break;
				case "root version Proxy":
					inputs = [
						new Proxy(
							{ ...incoming, version: 2 },
							{
								get: (target, key, receiver) => (key === "version" ? 1 : readReflect(target, key, receiver)),
							},
						),
					];
					break;
				case "flag tuple Proxy":
					inputs = [
						{
							...incoming,
							flags: [
								new Proxy(["saved-flag", 42], {
									get: (target, key, receiver) => (key === "1" ? "kept" : readReflect(target, key, receiver)),
								}),
							],
						},
					];
					break;
				case "history parent Proxy":
					inputs = [
						{
							...incoming,
							entries: [
								new Proxy(
									{ ...hold.state.entries[0], parentId: "missing" },
									{
										get: (target, key, receiver) =>
											key === "parentId" ? null : readReflect(target, key, receiver),
									},
								),
							],
						},
					];
					break;
			}
			for (const input of inputs) {
				expect(() => copyWorkingSession(input)).toThrow(Error);
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-001: Negative runtime test passes malformed and proxied payloads to restoreWorkingSession to verify runtime rejection leaves state untouched.
				const malformedState = input as WorkingSession;
				expect(() => h.session.restoreWorkingSession(malformedState)).toThrow(Error);
				expect(h.session.agent.getQueuedMessages()).toEqual(queues);
				expect(h.session.getActiveToolNames()).toEqual(tools);
				expect(h.session.resourceLoader.getExtensions().runtime.flagValues).toEqual(flags);
			}
			expect(getter).not.toHaveBeenCalled();
		},
	);

	it("rejects lossy host data, releases preparation and leaves prior artifacts intact", async () => {
		const h = await createHarness();
		harnesses.push(h);
		let data: unknown = { lost: () => "callback" };
		h.session.bindWorkingSessionHost({
			kind: "host",
			readiness: () => undefined,
			capture: () => data,
			restore: () => undefined,
		});
		await expect(h.session.acquireWorkingSession()).rejects.toThrow("strict JSON");
		expect(h.session.workingSessionGate.reserved).toBe(false);
		data = { kept: [null, 0, false] };
		const hold = await h.session.acquireWorkingSession();
		try {
			const artifact = join(realpathSync(h.tempDir), "state.json");
			writeWorkingSession(artifact, hold.state);
			const before = readFileSync(artifact);
			expect(() =>
				writeWorkingSession(artifact, { ...hold.state, mode: { kind: "host", data: new Date() } }),
			).toThrow("strict JSON");
			expect(readFileSync(artifact)).toEqual(before);
			expect(parseWorkingSession(before.toString()).mode).toEqual({ kind: "host", data });
		} finally {
			await hold.release();
		}
	});

	it("preserves an ordinary caller's custom model", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const custom = { ...h.getModel(), baseUrl: "https://caller.invalid", contextWindow: 12345 };
		const { session } = await createAgentSession({
			model: custom,
			modelRuntime: h.session.modelRuntime,
			resourceLoader: h.session.resourceLoader,
		});
		try {
			expect(session.model).toBe(custom);
		} finally {
			await session.dispose();
		}
	});

	it.each(["missing", "throwing"])("rejects a %s required saved extension", async (kind) => {
		const h = await createHarness();
		harnesses.push(h);
		const extension = join(h.tempDir, `${kind}.ts`);
		if (kind === "throwing") {
			writeFileSync(extension, `export default function() { throw new Error("owner load failed"); }`);
		}
		const hold = await h.session.acquireWorkingSession();
		await hold.release();
		const failure = await createAgentSession({
			workingSession: {
				...hold.state,
				launch: {
					agentDir: h.tempDir,
					extensions: [extension],
					skills: [],
					prompts: [],
					themes: [],
				},
			},
			modelRuntime: h.session.modelRuntime,
		}).then(
			async ({ session }) => {
				await session.dispose();
				return;
			},
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect(failure instanceof Error ? failure.message : "").toContain(`${kind}.ts`);
	});

	it.each([false, true].flatMap((nullLeaf) => [false, true].map((native) => ({ nullLeaf, native }))))(
		"restores all branches, context edits, full queues and loadout without replay; null leaf=$nullLeaf, native=$native",
		async ({ nullLeaf, native }) => {
			const h = await createHarness({
				allowedToolNames: ["read", "bash"],
				excludedToolNames: ["bash"],
				extensionFactories: native ? undefined : [(pi) => pi.registerFlag("saved-flag", { type: "string" })],
			});
			harnesses.push(h);
			const selected = h.sessionManager.appendMessage({ role: "user", content: "selected branch", timestamp: 10 });
			const abandoned = h.sessionManager.appendMessage({ role: "user", content: "abandoned branch", timestamp: 11 });
			h.sessionManager.branch(selected);
			const selectedLeaf = h.sessionManager.appendContextEdit(selected, { content: "edited selected branch" });
			if (nullLeaf) {
				h.sessionManager.resetLeaf();
			}
			h.session.refreshContext();
			h.session.setActiveToolsByName(["read"]);
			h.settingsManager.applyOverrides({ shellCommandPrefix: "native unsent setting" });
			h.session.setScopedModels([{ model: h.getModel(), thinkingLevel: "high" }]);
			const steering: AgentMessage[] = [
				{
					role: "user",
					content: [
						{ type: "text", text: "first" },
						{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
					],
					timestamp: 20,
				},
				{
					role: "custom",
					customType: "steer-tail",
					content: "second",
					display: false,
					details: { opaque: [1, 2] },
					timestamp: 21,
				},
			];
			const followUp: AgentMessage[] = [
				{
					role: "custom",
					customType: "follow-first",
					followUpKey: "keep-through-handoff",
					content: "third",
					display: true,
					details: { owned: "extension" },
					timestamp: 22,
				},
				{ role: "user", content: "fourth", timestamp: 23 },
			];
			for (const message of steering) {
				h.session.agent.steer(message);
			}
			for (const message of followUp) {
				h.session.agent.followUp(message);
			}
			await h.session.sendCustomMessage(
				{ customType: "aside", content: "next prompt only", display: false, details: { nested: true } },
				{ deliverAs: "nextTurn" },
			);
			const hold = await h.session.acquireWorkingSession();
			expect(hold.sleepReady).toBe(true);
			expect(hold.state.steering).toEqual(steering);
			expect(hold.state.followUp).toEqual(followUp);
			const state = parseWorkingSession(JSON.stringify(hold.state));
			await hold.release();
			if (native) {
				if (!state.launch) {
					throw new Error("Expected saved launch");
				}
				const flagExtension = join(h.tempDir, "saved-flag.ts");
				writeFileSync(flagExtension, `export default (pi) => pi.registerFlag("saved-flag", { type: "string" });`);
				state.launch.extensions.push(flagExtension);
			}
			const { session } = await createAgentSession({
				workingSession: state,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: native ? undefined : h.session.resourceLoader,
			});
			try {
				expect(session.sessionId).toBe(h.session.sessionId);
				expect(session.sessionManager.getLeafId()).toBe(nullLeaf ? null : selectedLeaf);
				expect(session.sessionManager.getEntries()).toEqual(state.entries);
				expect(session.messages.length === 0).toBe(nullLeaf);
				expect(
					session.messages.some(
						(message) => message.role === "user" && message.content === "edited selected branch",
					),
				).toBe(!nullLeaf);
				expect(session.sessionManager.getEntry(abandoned)).toMatchObject({
					message: { content: "abandoned branch" },
				});
				expect(
					session.messages.some((message) => "content" in message && message.content === "abandoned branch"),
				).toBe(false);
				expect(session.agent.getQueuedMessages()).toEqual({ steering, followUp });
				expect(session.getActiveToolNames()).toEqual(["read"]);
				expect(session.settingsManager.getShellCommandPrefix()).toBe("native unsent setting");
				expect(session.scopedModels).toMatchObject([{ model: { id: h.getModel().id }, thinkingLevel: "high" }]);
				expect(session.hasPendingNextTurnMessages).toBe(true);
				// Public restore validates the whole input but owns only its retained memory.
				const source = structuredClone(state);
				source.defaultToolModifiers = ["-bash"];
				source.steeringText = ["saved steering text"];
				source.followUpText = ["saved follow-up text"];
				source.pendingTools = ["not-yet-registered"];
				source.pendingCustom = [
					{
						role: "custom",
						customType: "pending",
						content: "saved custom",
						display: false,
						details: { nested: ["kept"] },
						timestamp: 24,
					},
				];
				source.pendingBash = [
					{
						role: "bashExecution",
						command: "saved bash",
						output: "kept",
						exitCode: undefined,
						cancelled: false,
						truncated: false,
						timestamp: 25,
					},
				];
				source.flags = [["saved-flag", "kept"]];
				source.prompt.toolSnippets = { read: "saved snippet" };
				source.prompt.toolGuidelines = { read: ["saved guideline"] };
				source.prompt.contextFiles = [{ path: "owned.md", content: "saved context" }];
				source.runPrompt = { ...structuredClone(source.prompt), sections: { owner: "saved run section" } };
				source.mode = { kind: "host", data: { nested: ["saved mode"] } };
				Object.assign(source.prompt.toolSnippets, { omitted: undefined });
				Object.assign(source.prompt.toolGuidelines, { omitted: undefined });
				Object.assign(source.prompt.sections, { omitted: undefined });
				Object.assign(source, { unused: undefined });
				if (native) {
					source.flags[0] = new Proxy(source.flags[0], {
						get: (target, key, receiver) => (key === "1" ? 42 : readReflect(target, key, receiver)),
					});
				}
				const input =
					native && nullLeaf
						? new Proxy(source, {
								get: (target, key, receiver) => (key === "version" ? 2 : readReflect(target, key, receiver)),
							})
						: source;
				const owned = native ? copyWorkingSession(input) : undefined;
				expect(owned ? { version: owned.version, flags: owned.flags } : {}).toEqual(
					native ? { version: 1, flags: [["saved-flag", "kept"]] } : {},
				);
				session.restoreWorkingSession(input);
				const mutateQueuedMessages = () => {
					const steering0 = source.steering[0];
					if (
						steering0.role !== "user" ||
						!Array.isArray(steering0.content) ||
						steering0.content[0]?.type !== "text"
					) {
						throw new Error("Expected steering text block");
					}
					steering0.content[0].text = "changed";
					const followUp0 = source.followUp[0];
					if (followUp0.role !== "custom" || !isRecord(followUp0.details)) {
						throw new Error("Expected custom follow-up details");
					}
					followUp0.details.owned = "changed";
					const nextTurn0 = source.nextTurn[0];
					if (!isRecord(nextTurn0.details)) {
						throw new Error("Expected nextTurn details");
					}
					nextTurn0.details.nested = false;
					const pendingCustom0 = source.pendingCustom[0];
					if (!isRecord(pendingCustom0.details) || !Array.isArray(pendingCustom0.details.nested)) {
						throw new Error("Expected pendingCustom nested details");
					}
					pendingCustom0.details.nested[0] = "changed";
				};
				const mutateSource = () => {
					mutateQueuedMessages();
					source.pendingBash[0].output = "changed";
					source.steeringText[0] = "changed";
					source.followUpText[0] = "changed";
					if (!source.allowedTools) {
						throw new Error("Expected allowedTools");
					}
					source.allowedTools.push("ls");
					if (!source.excludedTools) {
						throw new Error("Expected excludedTools");
					}
					source.excludedTools.length = 0;
					source.defaultToolModifiers.push("+ls");
					source.activeTools.push("bash");
					source.pendingTools.length = 0;
					source.prompt.toolSnippets.read = "changed";
					source.prompt.toolGuidelines.read[0] = "changed";
					source.prompt.contextFiles[0].content = "changed";
					if (!source.runPrompt) {
						throw new Error("Expected runPrompt");
					}
					source.runPrompt.sections.owner = "changed";
					source.flags[0][1] = "changed";
					if (!source.launch) {
						throw new Error("Expected launch");
					}
					source.launch.extensions.push("changed");
					if (!source.mode || !isRecord(source.mode.data) || !Array.isArray(source.mode.data.nested)) {
						throw new Error("Expected nested mode data");
					}
					source.mode.data.nested[0] = "changed";
				};
				mutateSource();
				if (!state.launch) {
					throw new Error("Expected saved launch");
				}
				expect(session.workingSessionLaunch?.extensions).toEqual(state.launch.extensions);
				expect(session.getActiveToolNames()).toEqual(["read"]);
				expect(session.agent.getQueuedMessages()).toEqual({ steering, followUp });
				const restored = await session.acquireWorkingSession();
				expect(restored.state.header).toEqual(state.header);
				expect(restored.state.entries).toEqual(state.entries);
				expect(restored.state.leafId).toBe(state.leafId);
				expect(restored.state.steeringText).toEqual(["saved steering text"]);
				expect(restored.state.followUpText).toEqual(["saved follow-up text"]);
				expect(restored.state.pendingTools).toEqual(["not-yet-registered"]);
				expect(restored.state.defaultToolModifiers).toEqual(["-bash"]);
				expect(restored.state.pendingCustom).toMatchObject([{ details: { nested: ["kept"] } }]);
				expect(restored.state.pendingBash).toMatchObject([{ command: "saved bash", output: "kept" }]);
				expect(Object.hasOwn(restored.state.pendingBash[0], "exitCode")).toBe(false);
				expect(restored.state.prompt.toolSnippets).toEqual({ read: "saved snippet" });
				expect(restored.state.prompt.toolGuidelines).toEqual({ read: ["saved guideline"] });
				expect(Object.hasOwn(restored.state.prompt.sections, "omitted")).toBe(false);
				expect(restored.state.prompt.contextFiles).toEqual([{ path: "owned.md", content: "saved context" }]);
				expect(restored.state.runPrompt?.sections).toEqual({ owner: "saved run section" });
				expect(restored.state.flags).toEqual([["saved-flag", "kept"]]);
				expect(restored.state.mode).toEqual({ kind: "host", data: { nested: ["saved mode"] } });
				expect(restored.state.nextTurn).toEqual([
					expect.objectContaining({
						role: "custom",
						customType: "aside",
						content: "next prompt only",
						display: false,
						details: { nested: true },
					}),
				]);
				expect(restored.state.allowedTools).toEqual(["read", "bash"]);
				expect(restored.state.excludedTools).toEqual(["bash"]);
				await restored.release();
				expect(h.faux.state.callCount).toBe(0);
			} finally {
				await session.dispose();
			}
		},
	);

	it.each(["retain-none compaction", "root branch summary", "extracted branch summary"])(
		"restores native %s records without replay and still rejects broken journal references",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			const selected = h.sessionManager.appendMessage({ role: "user", content: "retained", timestamp: 1 });
			if (kind === "retain-none compaction") {
				h.sessionManager.appendCompaction("native summary", null, 100);
			} else if (kind === "root branch summary") {
				h.sessionManager.resetLeaf();
				h.sessionManager.branchWithSummary(null, "native summary");
			} else {
				h.sessionManager.appendMessage({ role: "user", content: "abandoned", timestamp: 2 });
				const summary = h.sessionManager.branchWithSummary(selected, "native summary");
				h.sessionManager.createBranchedSession(summary);
			}
			h.session.refreshContext();
			const hold = await h.session.acquireWorkingSession();
			try {
				const invalidEntries = [
					[...hold.state.entries, hold.state.entries[0]],
					hold.state.entries.map((entry, index) => (index === 0 ? { ...entry, parentId: "missing" } : entry)),
				];
				if (kind === "retain-none compaction") {
					invalidEntries.push(
						hold.state.entries.map((entry) =>
							entry.type === "compaction" ? { ...entry, firstKeptEntryId: "missing" } : entry,
						),
					);
				}
				for (const entries of invalidEntries) {
					expect(() => parseWorkingSession(JSON.stringify({ ...hold.state, entries }))).toThrow(
						"Invalid native working session",
					);
				}
				const state = parseWorkingSession(JSON.stringify(hold.state));
				const { session } = await createAgentSession({
					workingSession: state,
					modelRuntime: h.session.modelRuntime,
					resourceLoader: h.session.resourceLoader,
				});
				try {
					expect(session.sessionManager.getEntries()).toEqual(hold.state.entries);
					expect(session.sessionManager.getLeafId()).toBe(hold.state.leafId);
					expect(session.messages).toEqual(
						expect.arrayContaining([expect.objectContaining({ summary: "native summary" })]),
					);
					expect(h.faux.state.callCount).toBe(0);
				} finally {
					await session.dispose();
				}
			} finally {
				await hold.release();
			}
		},
	);

	it("holds a real completed turn before either queue is consumed and resumes on release", async () => {
		const response = deferred();
		const h = await createHarness();
		harnesses.push(h);
		h.setResponses([
			async () => {
				await response.promise;
				return fauxAssistantMessage("first response");
			},
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("followed"),
		]);
		const run = h.session.prompt("start");
		await vi.waitFor(() => expect(h.faux.state.callCount).toBe(1));
		await h.session.steer("accepted steering");
		await h.session.followUp("accepted follow-up");
		const acquisition = h.session.acquireWorkingSession({ boundary: "turn" });
		response.resolve();
		const hold = await acquisition;
		expect(hold.boundary).toBe("turn");
		expect(hold.sleepReady).toBe(false);
		expect(hold.state.steeringText).toEqual(["accepted steering"]);
		expect(hold.state.followUpText).toEqual(["accepted follow-up"]);
		expect(h.faux.state.callCount).toBe(1);
		await hold.release();
		await run;
		expect(h.faux.state.callCount).toBe(3);
	});

	it("counts input preflight from invocation and waits for deferred settled work", async () => {
		const input = deferred();
		let inputStarted = false;
		let continued = false;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async () => {
						inputStarted = true;
						await input.promise;
						return { action: "continue" };
					});
					pi.on("agent_settled", () => {
						if (continued) {
							return;
						}
						continued = true;
						pi.sendUserMessage("deferred work");
					});
				},
			],
		});
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("deferred complete")]);
		const run = h.session.prompt("start");
		await vi.waitFor(() => expect(inputStarted).toBe(true));
		expect(h.session.isIdle).toBe(true);
		let acquired = false;
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			acquired = true;
			return hold;
		});
		await nextImmediate();
		expect(acquired).toBe(false);
		input.resolve();
		await run;
		const hold = await acquisition;
		expect(h.faux.state.callCount).toBe(2);
		expect(
			hold.state.entries.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.length === 1 &&
					entry.message.content[0].type === "text" &&
					entry.message.content[0].text === "deferred complete" &&
					Object.keys(entry.message.content[0]).length === 2,
			),
		).toBe(true);
		await hold.release();
	});

	it("joins asynchronous public settled notifications before granting a cut", async () => {
		const callback = deferred();
		let started = false;
		const h = await createHarness();
		harnesses.push(h);
		const listener = (event: AgentSessionEvent): unknown => {
			if (event.type !== "agent_settled") {
				return;
			}
			started = true;
			return callback.promise.then(() => h.session.sessionManager.appendCustomEntry("host callback complete", true));
		};
		h.session.subscribe(listener);
		h.setResponses([fauxAssistantMessage("question")]);
		await h.session.prompt("start");
		expect(started).toBe(true);
		let acquired = false;
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			acquired = true;
			return hold;
		});
		await nextImmediate();
		expect(acquired).toBe(false);
		callback.resolve();
		const hold = await acquisition;
		expect(hold.state.entries).toEqual(
			expect.arrayContaining([expect.objectContaining({ customType: "host callback complete" })]),
		);
		await hold.release();
	});

	it("counts a real asynchronous TUI factory, buffers held input and captures accepted mode queues", async () => {
		let ctx!: ExtensionContext;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, context) => {
						ctx = context;
					});
				},
			],
		});
		harnesses.push(h);
		initTheme("dark");
		const mode = new InteractiveMode(createSessionRuntime(h.session, h.tempDir), {
			terminal: new VirtualTerminal(80, 40),
			tuiMode: "regular",
		});
		const view: unknown = mode;
		assertInteractiveWorkingSessionView(view);
		view.isInitialized = true;
		// The fixture has no real stdin; keep actual draft/dialog checks active.
		view.isShuttingDown = true;
		view.setupEditorSubmitHandler();
		await view.rebindCurrentSession();
		try {
			const factory = deferred();
			let invoked = false;
			const dialog = ctx.ui.custom<string>(async (_ui, _theme, _keys, done) => {
				invoked = true;
				done("closed before factory settles");
				await factory.promise;
				return new Text("unused component");
			});
			await dialog;
			expect(invoked).toBe(true);
			let acquired = false;
			const acquisition = h.session.acquireWorkingSession().then((hold) => {
				acquired = true;
				return hold;
			});
			await nextImmediate();
			expect(acquired).toBe(false);
			factory.resolve();
			const hold = await acquisition;
			expect(hold.sleepReady).toBe(true);
			view.ui.setFocus(view.defaultEditor);
			view.ui.dispatchInput("preserved keystrokes");
			expect(view.defaultEditor.getText()).toBe("");
			expect(hold.invalidated.aborted).toBe(true);
			await hold.release();
			await vi.waitFor(() => expect(view.defaultEditor.getText()).toBe("preserved keystrokes"));
			const draft = await h.session.acquireWorkingSession();
			expect(draft.sleepReady).toBe(false);
			expect(draft.blockers).toContain("Unsent editor text");
			await draft.release();
			view.defaultEditor.setText("");
			await Promise.resolve(view.defaultEditor.onSubmit?.("raw accepted input"));
			const queued = await h.session.acquireWorkingSession();
			expect(queued.state.mode).toMatchObject({
				kind: "tui",
				data: { pendingUserInputs: ["raw accepted input"], draft: "" },
			});
			let delivered = false;
			const input = mode.getUserInput().then((text) => {
				delivered = true;
				return text;
			});
			await nextImmediate();
			expect(delivered).toBe(false);
			await queued.release();
			expect(await input).toBe("raw accepted input");
			const { session } = await createAgentSession({
				workingSession: queued.state,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			const restoredMode = new InteractiveMode(createSessionRuntime(session, h.tempDir), {
				terminal: new VirtualTerminal(80, 40),
			});
			const restoredView: unknown = restoredMode;
			assertInteractiveWorkingSessionView(restoredView);
			expect(restoredView.ui.mode).toBe("regular");
			restoredView.isInitialized = true;
			restoredView.isShuttingDown = true;
			restoredView.setupEditorSubmitHandler();
			try {
				await restoredView.rebindCurrentSession();
				const restored = await session.acquireWorkingSession();
				expect(restored.state.mode).toMatchObject({
					kind: "tui",
					data: { pendingUserInputs: ["raw accepted input"], draft: "" },
				});
				expect(h.faux.state.callCount).toBe(0);
				await restored.release();
			} finally {
				await restoredMode.stop("resume-hint");
				await session.dispose();
			}
			const logout = deferred();
			let loggingOut = false;
			const logoutSpy = vi.spyOn(h.session.modelRuntime, "logout").mockImplementation(async () => {
				loggingOut = true;
				await logout.promise;
			});
			await view.showOAuthSelector("logout");
			view.editorContainer.children[0].handleInput?.("\r");
			await vi.waitFor(() => expect(loggingOut).toBe(true));
			let loggedOutCut = false;
			const logoutCut = h.session.acquireWorkingSession().then((nextHold) => {
				loggedOutCut = true;
				return nextHold;
			});
			await nextImmediate();
			expect(loggedOutCut).toBe(false);
			logout.resolve();
			const loggedOut = await logoutCut;
			await loggedOut.release();
			logoutSpy.mockRestore();
		} finally {
			await mode.stop("resume-hint");
		}
	});

	it("pauses remaining TUI startup messages under a turn save and restores compact tool expansion", async () => {
		const firstTurn = deferred();
		const h = await createHarness({
			settings: { compactView: true },
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						ctx.ui.setToolsExpanded(true);
					});
				},
			],
		});
		harnesses.push(h);
		h.setResponses([
			async () => {
				await firstTurn.promise;
				return fauxAssistantMessage("first startup turn complete");
			},
			fauxAssistantMessage("second startup turn complete"),
		]);
		initTheme("dark");
		const mode = new InteractiveMode(createSessionRuntime(h.session, h.tempDir), {
			terminal: new VirtualTerminal(80, 40),
			tuiMode: "regular",
			initialMessage: "first startup input",
			initialMessages: ["second startup input"],
		});
		// Virtual terminals don't resume process stdin. Keep both TUIs in their normal startup state.
		const stdin = vi.spyOn(process.stdin, "isPaused").mockReturnValue(false);
		const stopInput = new Error("stop startup input loop");
		let stopRequested = false;
		let releaseInput: (() => void) | undefined;
		vi.spyOn(mode, "getUserInput").mockImplementation(() => {
			if (stopRequested) {
				return Promise.reject(stopInput);
			}
			return new Promise<string>((_resolve, reject) => {
				releaseInput = () => {
					reject(stopInput);
				};
			});
		});
		let hold: Awaited<ReturnType<typeof h.session.acquireWorkingSession>> | undefined;
		let runRejection: { reason: unknown } | undefined;
		let runPromise: Promise<void> | undefined;
		try {
			runPromise = mode.run().catch((reason: unknown) => {
				if (reason !== stopInput) {
					runRejection = { reason };
				}
			});
			await vi.waitFor(() => expect(h.faux.state.callCount).toBe(1));
			const acquisition = h.session.acquireWorkingSession({ boundary: "turn" });
			firstTurn.resolve();
			hold = await acquisition;
			expect(hold.state.mode).toMatchObject({
				kind: "tui",
				data: {
					pendingUserInputs: ["second startup input"],
					compactView: true,
					toolOutputExpanded: true,
				},
			});
			expect(h.faux.state.callCount).toBe(1);

			const { session: restoredSession } = await createAgentSession({
				workingSession: hold.state,
				modelRuntime: h.session.modelRuntime,
				resourceLoader: h.session.resourceLoader,
			});
			const restoredMode = new InteractiveMode(createSessionRuntime(restoredSession, h.tempDir), {
				terminal: new VirtualTerminal(80, 40),
				initialMessage: "third startup input",
				initialImages: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
			});
			const restoredView: unknown = restoredMode;
			assertRestoredStartupView(restoredView);
			restoredView.isInitialized = true;
			const stopRestoredInput = new Error("stop restored input loop");
			let stopRestoredRequested = false;
			let releaseRestoredInput: (() => void) | undefined;
			let restoredRunRejection: { reason: unknown } | undefined;
			let restoredRunPromise: Promise<void> | undefined;
			try {
				await restoredView.rebindCurrentSession();
				expect(restoredView.pendingUserInputs).toEqual(["third startup input", "second startup input"]);
				expect(restoredView.restoredInputPaused).toBe(true);
				restoredView.showStatus("restored activity detail");
				const rendered = restoredView.chatContainer.render(80).join("\n");
				expect(rendered).toContain("▾ Activity");
				expect(rendered).toContain("restored activity detail");
				const promptSpy = vi.spyOn(restoredSession, "prompt").mockResolvedValue(undefined);
				vi.spyOn(restoredMode, "getUserInput").mockImplementation(() => {
					if (stopRestoredRequested) {
						return Promise.reject(stopRestoredInput);
					}
					return new Promise<string>((_resolve, reject) => {
						releaseRestoredInput = () => {
							reject(stopRestoredInput);
						};
					});
				});
				restoredRunPromise = restoredMode.run().catch((reason: unknown) => {
					if (reason !== stopRestoredInput) {
						restoredRunRejection = { reason };
					}
				});
				await vi.waitFor(() =>
					expect(promptSpy).toHaveBeenCalledWith("third startup input", {
						images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
					}),
				);
				expect(promptSpy).toHaveBeenCalledTimes(1);
				expect(restoredView.pendingUserInputs).toEqual(["second startup input"]);
				expect(restoredView.restoredInputPaused).toBe(true);
			} finally {
				stopRestoredRequested = true;
				releaseRestoredInput?.();
				await restoredRunPromise;
				await restoredMode.stop("resume-hint");
				await restoredSession.dispose();
			}
			if (restoredRunRejection !== undefined) {
				throw restoredRunRejection.reason instanceof Error
					? restoredRunRejection.reason
					: new Error(String(restoredRunRejection.reason));
			}

			await hold.release();
			hold = undefined;
			await vi.waitFor(() => expect(h.faux.state.callCount).toBe(2));
		} finally {
			stdin.mockRestore();
			firstTurn.resolve();
			await hold?.release();
			stopRequested = true;
			releaseInput?.();
			await runPromise;
			await mode.stop("resume-hint");
		}
		if (runRejection !== undefined) {
			throw runRejection.reason instanceof Error ? runRejection.reason : new Error(String(runRejection.reason));
		}
	});

	it("replays terminal input once when save preparation fails before host readiness", async () => {
		const preparation = deferred();
		let preparing = false;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("working_session_save", async () => {
						preparing = true;
						await preparation.promise;
						throw new Error("save preparation failed");
					});
				},
			],
		});
		harnesses.push(h);
		initTheme("dark");
		const mode = new InteractiveMode(createSessionRuntime(h.session, h.tempDir), {
			terminal: new VirtualTerminal(80, 40),
			tuiMode: "regular",
		});
		const view: unknown = mode;
		assertInteractiveWorkingSessionView(view);
		view.isInitialized = true;
		view.isShuttingDown = true;
		view.setupEditorSubmitHandler();
		await view.rebindCurrentSession();
		try {
			const failed = h.session.acquireWorkingSession().then(
				() => undefined,
				(error: unknown) => error,
			);
			await vi.waitFor(() => expect(preparing).toBe(true));
			view.ui.setFocus(view.defaultEditor);
			view.ui.dispatchInput("keys during failed preparation");
			expect(view.defaultEditor.getText()).toBe("");
			preparation.resolve();
			const failure = await failed;
			expect(failure).toBeInstanceOf(Error);
			expect(failure instanceof Error ? failure.message : "").toContain("save preparation failed");
			await vi.waitFor(() => expect(view.defaultEditor.getText()).toBe("keys during failed preparation"));
			await nextImmediate();
			expect(view.defaultEditor.getText()).toBe("keys during failed preparation");
		} finally {
			preparation.resolve();
			await mode.stop("resume-hint");
		}
	});

	it.each(["shell command prefix", "share destination"])(
		"invalidates before synchronous mutation of %s and keeps the reservation until explicit release",
		async (setting) => {
			const lifetime: AbortSignal[] = [];
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("working_session_save", (event) => {
							lifetime.push(event.signal);
							event.appendEntry("persisted", { version: 1 });
						});
					},
				],
			});
			harnesses.push(h);
			const read = () =>
				setting === "shell command prefix"
					? h.settingsManager.getShellCommandPrefix()
					: h.settingsManager.getSessionShareDestination();
			const mutate = () =>
				setting === "shell command prefix"
					? h.settingsManager.setShellCommandPrefix("updated")
					: h.settingsManager.setSessionShareDestination("gist");
			const initial = setting === "shell command prefix" ? undefined : "auto";
			const hold = await h.session.acquireWorkingSession();
			try {
				expect(hold.state.entries).toEqual(
					expect.arrayContaining([expect.objectContaining({ customType: "persisted", data: { version: 1 } })]),
				);
				expect(read()).toBe(initial);
				expect(mutate).toThrow("reserved");
				expect(read()).toBe(initial);
				expect(hold.invalidated.aborted).toBe(true);
				expect(lifetime[0].aborted).toBe(false);
				expect(() => h.session.sessionManager.appendCustomEntry("timer", true)).toThrow("reserved");
				expect(() => hold.assertHeld()).toThrow(Error);
			} finally {
				await hold.release();
			}
			expect(lifetime[0].aborted).toBe(true);
			mutate();
			await h.settingsManager.flush();
			expect(read()).toBe(setting === "shell command prefix" ? "updated" : "gist");
			h.session.sessionManager.appendCustomEntry("timer", true);
		},
	);

	it("refuses ordinary extension mutation while an asynchronous save handler yields", async () => {
		const handler = deferred();
		let extension: ExtensionAPI | undefined;
		let yielded = false;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					extension = pi;
					pi.on("working_session_save", async () => {
						yielded = true;
						await handler.promise;
					});
				},
			],
		});
		harnesses.push(h);
		const failed = h.session.acquireWorkingSession().then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			await vi.waitFor(() => expect(yielded).toBe(true));
			if (!extension) {
				throw new Error("Expected extension API");
			}
			const activeExtension = extension;
			expect(() => activeExtension.appendEntry("timer", true)).toThrow("reserved");
		} finally {
			handler.resolve();
		}
		const failure = await failed;
		expect(failure).toBeInstanceOf(Error);
		expect(failure instanceof Error ? failure.message : "").toContain("Native input or mutation during save");
	});

	it("expires a cancelled save's late writer and keeps the next save reserved", async () => {
		const firstHandler = deferred();
		const lateAppends: string[] = [];
		let saves = 0;
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("working_session_save", async (event) => {
						if (++saves > 1) {
							return;
						}
						await firstHandler.promise;
						try {
							event.appendEntry("late", true);
						} catch (error) {
							lateAppends.push(error instanceof Error ? error.message : String(error));
						}
					});
				},
			],
		});
		harnesses.push(h);
		const cancel = new AbortController();
		const cancelled = h.session.acquireWorkingSession({ signal: cancel.signal }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await vi.waitFor(() => expect(saves).toBe(1));
		cancel.abort(new Error("caller left"));
		const cancelFailure = await cancelled;
		expect(cancelFailure).toBeInstanceOf(Error);
		expect(cancelFailure instanceof Error ? cancelFailure.message : "").toContain("caller left");
		const hold = await h.session.acquireWorkingSession();
		try {
			firstHandler.resolve();
			await vi.waitFor(() => expect(lateAppends).toEqual(["Working session save writer expired"]));
			// Let the cancelled save finish its failure path before probing the next reservation.
			await nextImmediate();
			expect(() => h.session.sessionManager.appendCustomEntry("during next save", true)).toThrow("reserved");
			expect(hold.invalidated.aborted).toBe(true);
		} finally {
			await hold.release();
		}
	});

	it.each(["default", "custom"] as const)(
		"preserves %s session storage across working-session restore",
		async (kind) => {
			const h = await createHarness();
			harnesses.push(h);
			const dir = realpathSync(h.tempDir);
			const agentDir = join(dir, "original-agent");
			vi.stubEnv(ENV_AGENT_DIR, agentDir);
			try {
				const customDir = kind === "custom" ? join(dir, "custom-sessions") : undefined;
				// --session can open a journal outside the directory where new sessions belong.
				const journal = join(dir, "external.jsonl");
				const { session } = await createAgentSession({
					agentDir,
					sessionManager: SessionManager.open(journal, customDir, dir),
					settingsManager: SettingsManager.inMemory(),
					resourceLoader: createTestResourceLoader(),
					modelRuntime: h.session.modelRuntime,
					model: h.getModel(),
				});
				try {
					const hold = await session.acquireWorkingSession({ entries: "inline" });
					await hold.release();
					const saved = parseWorkingSession(JSON.stringify(hold.state));

					const legacy = parseWorkingSession(JSON.stringify({ ...saved, usesDefaultSessionDir: undefined }));
					expect(openWorkingSession(legacy).getCustomSessionDir()).toBe(customDir);

					const nextAgentDir = join(dir, "next-agent");
					vi.stubEnv(ENV_AGENT_DIR, nextAgentDir);
					const restored = openWorkingSession(saved);
					expect(restored.getSessionFile()).toBe(journal);
					expect(restored.getCustomSessionDir()).toBe(customDir);
					const expectedDir = customDir ?? join(nextAgentDir, "sessions", basename(saved.sessionDir));
					const nextSessionFile = restored.newSession();
					if (nextSessionFile === undefined) {
						throw new Error("Expected new session file path");
					}
					expect(dirname(nextSessionFile)).toBe(expectedDir);
					expect(existsSync(expectedDir)).toBe(false);
					restored.appendMessage({ role: "user", content: "New conversation", timestamp: 1 });
					const activeSessionFile = restored.getSessionFile();
					if (activeSessionFile === undefined) {
						throw new Error("Expected active session file path");
					}
					expect(existsSync(activeSessionFile)).toBe(true);
				} finally {
					await session.dispose();
				}
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("propagates save-hook failures and refuses a newer journal without writes", async () => {
		const broken = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("working_session_save", () => {
						throw new Error("private state flush failed");
					});
				},
			],
		});
		harnesses.push(broken);
		await expect(broken.session.acquireWorkingSession()).rejects.toThrow("private state flush failed");
		broken.session.sessionManager.appendCustomEntry("still usable", true);
		const dir = mkdtempSync(join(tmpdir(), "pi-working-journal-"));
		try {
			const manager = SessionManager.create(dir, dir);
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			const h = await createHarness({ sessionManager: manager });
			harnesses.push(h);
			const hold = await h.session.acquireWorkingSession({ entries: "inline" });
			const saved = hold.state;
			await hold.release();
			const missing = join(dir, "invalid-must-not-be-created.jsonl");
			const malformed = {
				...saved,
				sessionFile: missing,
				entries: saved.entries.map((entry) =>
					entry.type === "message" ? { ...entry, message: undefined } : entry,
				),
			};
			const malformedPath = join(dir, "malformed.json");
			writeFileSync(malformedPath, JSON.stringify(malformed), { mode: 0o600 });
			let factories = 0;
			const loader = new DefaultResourceLoader({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				settingsManager: h.settingsManager,
				extensionFactories: [
					() => {
						factories++;
					},
				],
			});
			for (const services of [false, true]) {
				const creation = services
					? createAgentSessionServices({
							cwd: h.tempDir,
							workingSession: malformedPath,
							resourceLoaderOptions: {
								extensionFactories: [
									() => {
										factories++;
									},
								],
							},
						})
					: createAgentSession({ workingSession: malformedPath, resourceLoader: loader });
				await expect(creation).rejects.toThrow("Invalid native working session");
				expect(existsSync(missing)).toBe(false);
			}
			expect(factories).toBe(0);
			const materialized = openWorkingSession({ ...saved, sessionFile: missing });
			expect(materialized.getLeafId()).toBe(saved.leafId);
			expect(readFileSync(missing, "utf8")).toBe(
				`${[saved.header, ...saved.entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			);
			manager.appendCustomEntry("newer", { mustRetain: true });
			const managerSessionFile = manager.getSessionFile();
			if (managerSessionFile === undefined) {
				throw new Error("Expected manager session file");
			}
			const before = readFileSync(managerSessionFile);
			expect(() => openWorkingSession(saved)).toThrow("differs");
			for (const services of [false, true]) {
				const creation = services
					? createAgentSessionServices({
							cwd: h.tempDir,
							workingSession: saved,
							modelRuntime: h.session.modelRuntime,
							resourceLoaderOptions: {
								extensionFactories: [
									() => {
										factories++;
									},
								],
							},
						})
					: createAgentSession({
							workingSession: saved,
							resourceLoader: loader,
							workingSessionResourcesPrepared: saved,
							modelRuntime: h.session.modelRuntime,
						});
				await expect(creation).rejects.toThrow("differs");
				expect(readFileSync(managerSessionFile)).toEqual(before);
			}
			expect(factories).toBe(0);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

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
