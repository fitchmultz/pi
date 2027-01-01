import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Container, Text } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../../../src/core/agent-session.ts";
import { initTheme } from "../../../src/core/theme/theme.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createRuntimeForTest } from "../agent-session-runtime.test-support.ts";
import { createHarness, createTestUiContext } from "../harness.ts";

type LoadedResourcesResult<T> = { [K in keyof T]: T[K] } & { diagnostics: [] };

type LoadedResourcesContext = {
	loadedResourcesContainer: Container;
	chatContainer: Container;
	options: { verbose?: boolean };
	settingsManager: { getQuietStartup: () => boolean };
	sessionManager: { getCwd: () => string };
	session: {
		promptTemplates: [];
		resourceLoader: {
			getAgentsFiles: () => LoadedResourcesResult<{ agentsFiles: Array<{ path: string }> }>;
			getSystemPromptSource: () => { path: string } | undefined;
			getAppendSystemPromptSources: () => Array<{ path: string }>;
			getSkills: () => LoadedResourcesResult<{ skills: [] }>;
			getPrompts: () => LoadedResourcesResult<{ prompts: [] }>;
			getThemes: () => LoadedResourcesResult<{ themes: [] }>;
			getExtensions: () => { extensions: []; errors: [] };
		};
		extensionRunner: {
			getCommandDiagnostics: () => [];
			getShortcutDiagnostics: () => [];
			getRegisteredCommands: () => [];
		};
	};
	getStartupExpansionState: () => boolean;
	shouldShowStartupDetails: () => boolean;
	formatDisplayPath: (resourcePath: string) => string;
	formatContextPath: (resourcePath: string) => string;
	getBuiltInCommandConflictDiagnostics: (extensionRunner: LoadedResourcesContext["session"]["extensionRunner"]) => [];
};

type RebindContext = {
	session: AgentSession;
	updatePendingMessagesDisplay: () => void;
	unsubscribe?: () => void;
	applyRuntimeSettings: () => void;
	programStatus: { reset(): void };
	renderCurrentSessionState: () => void;
	bindCurrentSessionExtensions: () => Promise<void>;
	subscribeToAgent: () => void;
	updateAvailableProviderCount: () => Promise<void>;
	updateEditorBorderColor: () => void;
	updateTerminalTitle: () => void;
};

type ReloadCommandContext = {
	hideThinkingBlock: boolean;
	session: {
		isStreaming: boolean;
		isCompacting: boolean;
		reload: AgentSession["reload"];
		resourceLoader: { getThemes: () => { themes: [] } };
		extensionRunner: unknown;
		modelRuntime: { getError: () => string | undefined };
	};
	settingsManager: {
		getHttpIdleTimeoutMs: () => number;
		getHideThinkingBlock: () => boolean;
		getOutputPad: () => 0 | 1;
		getEditorPaddingX: () => number;
		getAutocompleteMaxVisible: () => number;
		getShowHardwareCursor: () => boolean;
		getClearOnShrink: () => boolean;
	};
	keybindings: { reload: () => void; getLoadError: () => string | undefined };
	customHeader?: unknown;
	builtInHeader?: unknown;
	editorContainer: Container;
	ui: {
		setFocus: (component: unknown) => void;
		requestRender: (force?: boolean) => void;
		setShowHardwareCursor: (enabled: boolean) => void;
		setClearOnShrink: (enabled: boolean) => void;
	};
	editor: unknown;
	defaultEditor: { setPaddingX: (padding: number) => void; setAutocompleteMaxVisible: (maxVisible: number) => void };
	themeController: { applyFromSettings: () => Promise<void> };
	resetExtensionUI: () => void;
	applyRuntimeSettings: () => void;
	rebuildChatFromMessages: () => void;
	setupAutocompleteProvider: () => void;
	setupExtensionShortcuts: (runner: unknown) => void;
	showLoadedResources: (options: unknown) => void;
	maybeSaveImplicitProjectTrustAfterReload: () => boolean;
	showStatus: (message: string) => void;
	showWarning: (message: string) => void;
	showError: (message: string) => void;
};

type InteractiveModePrototype = {
	showLoadedResources(
		this: LoadedResourcesContext,
		options?: { extensions?: Array<{ path: string }>; force?: boolean; showDiagnosticsWhenQuiet?: boolean },
	): void;
	rebindCurrentSession(this: RebindContext, options?: { renderBeforeBind?: boolean }): Promise<void>;
	reloadResources(this: ReloadCommandContext): Promise<void>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

type ReloadCommandContextOverrides = Omit<
	Partial<ReloadCommandContext>,
	"session" | "settingsManager" | "keybindings" | "editorContainer" | "ui" | "defaultEditor" | "themeController"
> & {
	session?: Partial<ReloadCommandContext["session"]>;
	settingsManager?: Partial<ReloadCommandContext["settingsManager"]>;
	keybindings?: Partial<ReloadCommandContext["keybindings"]>;
	editorContainer?: Partial<ReloadCommandContext["editorContainer"]>;
	ui?: Partial<ReloadCommandContext["ui"]>;
	defaultEditor?: Partial<ReloadCommandContext["defaultEditor"]>;
	themeController?: Partial<ReloadCommandContext["themeController"]>;
};

function createReloadCommandContext(overrides: ReloadCommandContextOverrides = {}): ReloadCommandContext {
	const editor = overrides.editor ?? {};
	return {
		hideThinkingBlock: overrides.hideThinkingBlock ?? false,
		session: {
			isStreaming: false,
			isCompacting: false,
			reload: async (options) => {
				await options?.beforeSessionStart?.();
			},
			resourceLoader: { getThemes: () => ({ themes: [] }) },
			extensionRunner: {
				beginUIReload: (start: () => Promise<void>) => start(),
			},
			modelRuntime: { getError: () => undefined },
			...overrides.session,
		},
		settingsManager: {
			getHttpIdleTimeoutMs: () => 0,
			getHideThinkingBlock: () => false,
			getOutputPad: () => 1,
			getEditorPaddingX: () => 1,
			getAutocompleteMaxVisible: () => 10,
			getShowHardwareCursor: () => false,
			getClearOnShrink: () => false,
			...overrides.settingsManager,
		},
		keybindings: { reload: () => {}, getLoadError: () => undefined, ...overrides.keybindings },
		editorContainer: Object.assign(new Container(), overrides.editorContainer),
		ui: {
			setFocus: () => {},
			requestRender: () => {},
			setShowHardwareCursor: () => {},
			setClearOnShrink: () => {},
			...overrides.ui,
		},
		editor,
		defaultEditor: { setPaddingX: () => {}, setAutocompleteMaxVisible: () => {}, ...overrides.defaultEditor },
		themeController: { applyFromSettings: async () => {}, ...overrides.themeController },
		customHeader: overrides.customHeader,
		builtInHeader: overrides.builtInHeader,
		resetExtensionUI: overrides.resetExtensionUI ?? (() => {}),
		applyRuntimeSettings: overrides.applyRuntimeSettings ?? (() => {}),
		rebuildChatFromMessages: overrides.rebuildChatFromMessages ?? (() => {}),
		setupAutocompleteProvider: overrides.setupAutocompleteProvider ?? (() => {}),
		setupExtensionShortcuts: overrides.setupExtensionShortcuts ?? (() => {}),
		showLoadedResources: overrides.showLoadedResources ?? (() => {}),
		maybeSaveImplicitProjectTrustAfterReload: overrides.maybeSaveImplicitProjectTrustAfterReload ?? (() => false),
		showStatus: overrides.showStatus ?? (() => {}),
		showWarning: overrides.showWarning ?? (() => {}),
		showError: overrides.showError ?? (() => {}),
	};
}

type MessageEvent = Extract<AgentSessionEvent, { type: "message_start" | "message_end" }>;

function getMessageText(event: MessageEvent): string {
	const message = event.message;
	if (!("content" in message)) {
		return "";
	}
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("");
}

function createLoadedResourcesContext(): LoadedResourcesContext {
	return {
		loadedResourcesContainer: new Container(),
		chatContainer: new Container(),
		options: { verbose: true },
		settingsManager: { getQuietStartup: () => false },
		sessionManager: { getCwd: () => "/repo" },
		session: {
			promptTemplates: [],
			resourceLoader: {
				getAgentsFiles: () => ({ agentsFiles: [{ path: "/repo/AGENTS.md" }], diagnostics: [] }),
				getSystemPromptSource: () => undefined,
				getAppendSystemPromptSources: () => [],
				getSkills: () => ({ skills: [], diagnostics: [] }),
				getPrompts: () => ({ prompts: [], diagnostics: [] }),
				getThemes: () => ({ themes: [], diagnostics: [] }),
				getExtensions: () => ({ extensions: [], errors: [] }),
			},
			extensionRunner: {
				getCommandDiagnostics: () => [],
				getShortcutDiagnostics: () => [],
				getRegisteredCommands: () => [],
			},
		},
		getStartupExpansionState: () => false,
		shouldShowStartupDetails: () => true,
		formatDisplayPath: (resourcePath) => resourcePath,
		formatContextPath: (resourcePath) => resourcePath.replace("/repo/", ""),
		getBuiltInCommandConflictDiagnostics: () => [],
	};
}

describe("regression #5943: session_start transient UI", () => {
	it("renders loaded resources before restored messages without stale entries", () => {
		initTheme("dark", false);
		const context = createLoadedResourcesContext();
		const root = new Container();
		root.addChild(context.loadedResourcesContainer);
		root.addChild(context.chatContainer);
		context.loadedResourcesContainer.addChild(new Text("stale resources", 0, 0));
		context.chatContainer.addChild(new Text("restored message", 0, 0));

		interactiveModePrototype.showLoadedResources.call(context);

		const chatRendered = context.chatContainer.render(80).join("\n");
		expect(chatRendered).toContain("restored message");
		expect(chatRendered).not.toContain("[Context]");

		const rendered = root.render(80).join("\n");
		expect(rendered).not.toContain("stale resources");
		expect(rendered.indexOf("[Context]")).toBeLessThan(rendered.indexOf("restored message"));
	});

	it("renders replacement session state before session_start handlers can notify", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						ctx.ui.notify("Hello Error", "error");
					});
				},
			],
		});

		try {
			const context: RebindContext = {
				session: harness.session,
				updatePendingMessagesDisplay: () => {},
				applyRuntimeSettings: () => events.push("apply"),
				programStatus: { reset: () => {} },
				renderCurrentSessionState: () => events.push("render"),
				bindCurrentSessionExtensions: async () => {
					events.push("bind");
					await harness.session.bindExtensions({
						uiContext: createTestUiContext({ notify: (message) => events.push(`notify:${message}`) }),
						mode: "tui",
					});
				},
				subscribeToAgent: () => events.push("subscribe"),
				updateAvailableProviderCount: async () => {},
				updateEditorBorderColor: () => {},
				updateTerminalTitle: () => {},
			};

			await interactiveModePrototype.rebindCurrentSession.call(context, { renderBeforeBind: true });

			expect(events).toEqual(["apply", "render", "subscribe", "bind", "notify:Hello Error"]);
		} finally {
			harness.cleanup();
		}
	});

	it("subscribes before replacement session_start handlers send messages", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						pi.sendMessage({
							customType: "session-start",
							content: "custom from start",
							display: true,
						});
					});
				},
			],
		});

		try {
			const context: RebindContext = {
				session: harness.session,
				updatePendingMessagesDisplay: () => {},
				applyRuntimeSettings: () => {},
				programStatus: { reset: () => {} },
				renderCurrentSessionState: () => events.push("render"),
				bindCurrentSessionExtensions: async () => {
					events.push("bind");
					await harness.session.bindExtensions({
						uiContext: createTestUiContext(),
						mode: "tui",
					});
				},
				subscribeToAgent: () => {
					events.push("subscribe");
					harness.session.subscribe((event) => {
						if (event.type !== "message_start" && event.type !== "message_end") {
							return;
						}
						events.push(`${event.type}:${event.message.role}:${getMessageText(event)}`);
					});
				},
				updateAvailableProviderCount: async () => {},
				updateEditorBorderColor: () => {},
				updateTerminalTitle: () => {},
			};

			await interactiveModePrototype.rebindCurrentSession.call(context, { renderBeforeBind: true });

			expect(events).toEqual([
				"render",
				"subscribe",
				"bind",
				"message_start:custom:custom from start",
				"message_end:custom:custom from start",
			]);
		} finally {
			harness.cleanup();
		}
	});

	it("subscribes before replacement session_start handlers send user messages", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						pi.sendUserMessage("user from start");
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("assistant from start")]);

		try {
			const context: RebindContext = {
				session: harness.session,
				updatePendingMessagesDisplay: () => {},
				applyRuntimeSettings: () => {},
				programStatus: { reset: () => {} },
				renderCurrentSessionState: () => events.push("render"),
				bindCurrentSessionExtensions: async () => {
					events.push("bind");
					await harness.session.bindExtensions({
						uiContext: createTestUiContext(),
						mode: "tui",
					});
				},
				subscribeToAgent: () => {
					events.push("subscribe");
					harness.session.subscribe((event) => {
						if (event.type !== "message_start" && event.type !== "message_end") {
							return;
						}
						events.push(`${event.type}:${event.message.role}:${getMessageText(event)}`);
					});
				},
				updateAvailableProviderCount: async () => {},
				updateEditorBorderColor: () => {},
				updateTerminalTitle: () => {},
			};

			await interactiveModePrototype.rebindCurrentSession.call(context, { renderBeforeBind: true });
			await harness.session.agent.waitForIdle();

			expect(events.slice(0, 3)).toEqual(["render", "subscribe", "bind"]);
			expect(events).toContain("message_start:user:user from start");
			expect(events).toContain("message_end:user:user from start");
			expect(events).toContain("message_end:assistant:assistant from start");
		} finally {
			harness.cleanup();
		}
	});

	it("runs the reload render hook before reload session_start handlers can notify", async () => {
		const events: string[] = [];
		const beforeSessionStart = vi.fn(() => {
			events.push("render");
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (event, ctx) => {
						events.push(`start:${event.reason}`);
						ctx.ui.notify(`notify:${event.reason}`, "error");
					});
				},
			],
		});

		try {
			await harness.session.bindExtensions({
				uiContext: createTestUiContext({ notify: (message) => events.push(message) }),
				mode: "tui",
			});
			expect(events).toEqual(["start:startup", "notify:startup"]);

			events.length = 0;
			await harness.session.reload({ beforeSessionStart });

			expect(beforeSessionStart).toHaveBeenCalledTimes(1);
			expect(events).toEqual(["render", "start:reload", "notify:reload"]);
		} finally {
			harness.cleanup();
		}
	});

	it("refreshes hideThinkingBlock before rebuilding chat during reload", async () => {
		initTheme("dark", false);
		const events: string[] = [];
		let context: ReloadCommandContext;
		context = createReloadCommandContext({
			settingsManager: { getHideThinkingBlock: () => true },
			session: {
				reload: async (options) => {
					events.push("reload");
					await options?.beforeSessionStart?.();
					events.push(`start:${context.hideThinkingBlock}`);
				},
			},
			rebuildChatFromMessages: () => {
				events.push(`rebuild:${context.hideThinkingBlock}`);
			},
		});

		await interactiveModePrototype.reloadResources.call(context);

		expect(context.hideThinkingBlock).toBe(true);
		expect(events).toEqual(["reload", "rebuild:true", "start:true"]);
	});

	it("keeps the reload blocker focused until async reload completes", async () => {
		initTheme("dark", false);
		const editor = {};
		let focused: unknown;
		let chatRestored = false;
		let markReloadWaiting!: () => void;
		let finishReload!: () => void;
		const reloadWaiting = new Promise<void>((resolve) => {
			markReloadWaiting = resolve;
		});
		const reloadFinished = new Promise<void>((resolve) => {
			finishReload = resolve;
		});

		const context = createReloadCommandContext({
			editor,
			session: {
				reload: async (options) => {
					await options?.beforeSessionStart?.();
					markReloadWaiting();
					await reloadFinished;
				},
			},
			ui: {
				setFocus: (component) => {
					focused = component;
				},
			},
			rebuildChatFromMessages: () => {
				chatRestored = true;
			},
		});

		const reloadPromise = interactiveModePrototype.reloadResources.call(context);
		await reloadWaiting;

		expect(chatRestored).toBe(true);
		expect(focused).not.toBe(editor);

		finishReload();
		await reloadPromise;

		expect(focused).toBe(editor);
	});

	// PIF-492
	it.each([false, true])("reports a failed settings write even if reload retirement is vetoed: %s", async (veto) => {
		initTheme("dark", false);
		const { runtime, tempDir } = await createRuntimeForTest(() => {}, { inMemory: true });
		const { session } = runtime;
		const settingsPath = join(tempDir, "settings.json");
		mkdirSync(settingsPath);
		session.settingsManager.setTheme("light");
		await session.settingsManager.flush();
		expect(session.settingsManager.drainErrors()).toMatchObject([{ path: settingsPath }]);
		rmdirSync(settingsPath);
		writeFileSync(settingsPath, '{"theme":"dark"}');

		const showError = vi.fn();
		const showWarning = vi.fn();
		const showStatus = vi.fn();
		const context = createReloadCommandContext({
			session: {
				reload: (options) =>
					session.reload({
						...options,
						beforeRetire: () => {
							if (veto) throw new Error("reload vetoed");
							options?.beforeRetire?.();
						},
					}),
			},
			showError,
			showWarning,
			showStatus,
		});
		await interactiveModePrototype.reloadResources.call(context);
		try {
			expect(showWarning).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining(`Could not save settings file ${settingsPath}`),
			);
			expect(session.settingsManager.getTheme()).toBe(veto ? "light" : "dark");
			if (veto) expect(showError).toHaveBeenCalledWith("Reload failed: reload vetoed");
			else expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("Reloaded keybindings"));
		} finally {
			// Repair the fixture after a veto, so quitting it does not report the same unsaved edit.
			await session.settingsManager.reload();
		}
	});

	it("reports a failed settings edit made during reload shutdown and retains the edit", async () => {
		initTheme("dark", false);
		const { runtime, tempDir } = await createRuntimeForTest(
			(pi) => {
				pi.on("session_shutdown", ({ reason }) => {
					if (reason === "reload") {
						mkdirSync(join(tempDir, "settings.json"));
						runtime.session.settingsManager.setTheme("light");
					}
				});
			},
			{ inMemory: true },
		);
		const { session } = runtime;
		const settingsPath = join(tempDir, "settings.json");
		const showWarning = vi.fn();
		const showStatus = vi.fn();
		const context = createReloadCommandContext({
			session: { reload: (options) => session.reload(options) },
			showWarning,
			showStatus,
		});

		await interactiveModePrototype.reloadResources.call(context);
		try {
			expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("Reloaded keybindings"));
			expect(showWarning).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining(`Could not save settings file ${settingsPath}`),
			);
			expect(session.settingsManager.getTheme()).toBe("light");
		} finally {
			rmdirSync(settingsPath);
			session.settingsManager.setShowImages(false);
			await session.settingsManager.flush();
		}
		expect(session.settingsManager.getTheme()).toBe("light");
		expect(readFileSync(settingsPath, "utf8")).toContain('"theme": "light"');
	});
});
