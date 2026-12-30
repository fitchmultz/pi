import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type Component,
	ScrollView,
	SettingsList,
	setKeybindings,
	Text,
	type TUI,
	TuiAltScreen,
	VStack,
} from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionCommandContext, ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { type SessionInfo, SessionManager, type SessionTreeNode } from "../src/core/session-manager.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { getSettingsListTheme } from "../src/core/theme/widgets.ts";
import { showLlamaUi } from "../src/extensions/llama/ui.ts";
import { McpManagerView } from "../src/extensions/mcp/ui.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { OAuthSelectorComponent } from "../src/modes/interactive/components/oauth-selector.ts";
import { createLoginMenuSelector } from "../src/modes/interactive/components/radius-login-selector.ts";
import { ScopedModelsSelectorComponent } from "../src/modes/interactive/components/scoped-models-selector.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import {
	type SettingsCallbacks,
	SettingsSelectorComponent,
} from "../src/modes/interactive/components/settings-selector.ts";
import { SteppedSubmenu } from "../src/modes/interactive/components/settings-submenu.ts";
import { ShowImagesSelectorComponent } from "../src/modes/interactive/components/show-images-selector.ts";
import { ThemeSelectorComponent } from "../src/modes/interactive/components/theme-selector.ts";
import { ThinkingSelectorComponent } from "../src/modes/interactive/components/thinking-selector.ts";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { TrustSelectorComponent } from "../src/modes/interactive/components/trust-selector.ts";
import { UserMessageSelectorComponent } from "../src/modes/interactive/components/user-message-selector.ts";

const keybindings = new KeybindingsManager();
const selectItems = (labels: string[]) => labels.map((label) => ({ value: label, label }));

async function withSelector(
	create: (
		tui: TUI,
	) => { component: Component; focus?: Component } | Promise<{ component: Component; focus?: Component }>,
	run: (terminal: VirtualTerminal, tui: TuiAltScreen) => Promise<void>,
	columns = 50,
): Promise<void> {
	const terminal = new VirtualTerminal(columns, 42);
	const tui = new TuiAltScreen(terminal);
	const { component, focus = component } = await create(tui);
	const transcript = new ScrollView(
		new Text(Array.from({ length: 50 }, (_, i) => `Transcript ${i + 1}`).join("\n"), 0, 0),
		{
			primary: true,
			follow: "end",
		},
	);
	tui.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1, minSize: 1 }, component]));
	tui.setFocus(focus);
	tui.start();
	try {
		await terminal.waitForRender(tui);
		await run(terminal, tui);
	} finally {
		tui.stop();
	}
}

function findRow(terminal: VirtualTerminal, text: string): number {
	const index = terminal.getViewport().findIndex((line) => line.includes(text));
	expect(index, `missing row: ${text}\n${terminal.getViewport().join("\n")}`).toBeGreaterThanOrEqual(0);
	return index + 1;
}

function wheel(terminal: VirtualTerminal, row: number, direction: "up" | "down"): void {
	terminal.sendInput(`\x1b[<${direction === "up" ? 64 : 65};3;${row}M`);
}

function press(terminal: VirtualTerminal, row: number, column = 3): void {
	terminal.sendInput(`\x1b[<0;${column};${row}M`);
}

function release(terminal: VirtualTerminal, row: number, column = 3): void {
	terminal.sendInput(`\x1b[<0;${column};${row}m`);
}

function tap(terminal: VirtualTerminal, row: number, column = 3): void {
	press(terminal, row, column);
	release(terminal, row, column);
}

async function prependInInput(
	terminal: VirtualTerminal,
	tui: TuiAltScreen,
	value: string,
	prefix: string,
): Promise<number> {
	terminal.sendInput(value);
	await terminal.waitForRender(tui);
	tap(terminal, findRow(terminal, `> ${value}`));
	terminal.sendInput(prefix);
	await terminal.waitForRender(tui);
	return findRow(terminal, `> ${prefix}${value}`);
}

function model(id: string, name = id): Model<"openai-completions"> {
	return {
		id,
		name,
		api: "openai-completions",
		provider: "example",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	};
}

function session(id: string, name: string, order: number): SessionInfo {
	return {
		id,
		name,
		path: `/tmp/${id}.jsonl`,
		cwd: "",
		created: new Date(order),
		modified: new Date(order),
		messageCount: 1,
		firstMessage: name,
		allMessagesText: name,
	};
}

function treeNode(id: string, text: string, parentId: string | null = null): SessionTreeNode {
	return {
		entry: {
			type: "message",
			id,
			parentId,
			timestamp: new Date(0).toISOString(),
			message: { role: "user", content: text, timestamp: 0 },
		},
		children: [],
	};
}

function createSettingsCallbacks(overrides: Partial<SettingsCallbacks>): SettingsCallbacks {
	const noop = () => undefined;
	return {
		onAutoCompactChange: noop,
		onShowImagesChange: noop,
		onImageWidthCellsChange: noop,
		onAutoResizeImagesChange: noop,
		onBlockImagesChange: noop,
		onEnableSkillCommandsChange: noop,
		onSteeringModeChange: noop,
		onFollowUpModeChange: noop,
		onTransportChange: noop,
		onSessionShareDestinationChange: noop,
		onHttpIdleTimeoutMsChange: noop,
		onCacheWarmingModeChange: noop,
		onModelThinkingLevelChange: noop,
		onModelThinkingLevelRemove: noop,
		onThemeChange: noop,
		onHideThinkingBlockChange: noop,
		onCompactViewChange: noop,
		onMermaidRenderingModeChange: noop,
		onShowLinkUrlsChange: noop,
		onCollapseChangelogChange: noop,
		onDoubleEscapeActionChange: noop,
		onTreeFilterModeChange: noop,
		onShowHardwareCursorChange: noop,
		onEditorPaddingXChange: noop,
		onOutputPadChange: noop,
		onAutocompleteMaxVisibleChange: noop,
		onQuietStartupChange: noop,
		onDefaultProjectTrustChange: noop,
		onClearOnShrinkChange: noop,
		onShowTerminalProgressChange: noop,
		onTuiModeChange: noop,
		onFullscreenExitOutputChange: noop,
		onFullscreenScrollbarChange: noop,
		onFullscreenCopyOnSelectChange: noop,
		onFullscreenWheelScrollLinesChange: noop,
		onWarningsChange: noop,
		onNoticeChange: noop,
		onCancel: noop,
		...overrides,
	};
}

async function createCommandContext(custom: ExtensionUIContext["custom"]): Promise<ExtensionCommandContext> {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const runner = new ExtensionRunner(
		[],
		createExtensionRuntime(),
		process.cwd(),
		SessionManager.inMemory(process.cwd()),
		new ModelRegistry(runtime),
	);
	const context = runner.createCommandContext();
	const ui: ExtensionUIContext = {
		...runner.getUIContext(),
		custom,
		notify: vi.fn<ExtensionUIContext["notify"]>(),
	};
	Object.defineProperty(context, "ui", { value: ui, enumerable: true, configurable: true });
	return context;
}

describe("fullscreen selector mouse input", () => {
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(keybindings);
	});

	it("scrolls extension choices over the header, clamps at both ends, and only selects on release", async () => {
		const select = vi.fn<(option: string, index: number) => void>();
		const component = new ExtensionSelectorComponent(
			"Pick a fruit",
			["Apple", "Banana"],
			select,
			vi.fn<() => void>(),
		);
		await withSelector(
			() => ({ component }),
			async (terminal, tui) => {
				const header = findRow(terminal, "Pick a fruit");
				wheel(terminal, header, "up");
				await terminal.waitForRender(tui);
				findRow(terminal, "Transcript 50");
				findRow(terminal, "→ Apple");
				wheel(terminal, header, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ Banana");
				// A leaked down-wheel would be invisible with the transcript already at the newest line.
				wheel(terminal, findRow(terminal, "Transcript 50"), "up");
				await terminal.waitForRender(tui);
				const olderLine = terminal.getViewport()[0];
				wheel(terminal, header, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ Banana");
				expect(terminal.getViewport()[0]).toBe(olderLine);
				const apple = findRow(terminal, "Apple");
				press(terminal, apple);
				await terminal.waitForRender(tui);
				findRow(terminal, "→ Apple");
				expect(select).not.toHaveBeenCalled();
				release(terminal, apple);
				expect(select).toHaveBeenCalledExactlyOnceWith("Apple", 0);
			},
		);
	});

	it("keeps the animated Radius sign-in option clickable", async () => {
		const select = vi.fn<(option: string) => void>();
		const radius = "Sign in with Radius";
		await withSelector(
			(tui) => ({
				component: createLoginMenuSelector(
					tui,
					"Sign in",
					["Other", radius],
					{ label: radius, text: radius },
					select,
					vi.fn<() => void>(),
				),
			}),
			async (terminal, tui) => {
				wheel(terminal, findRow(terminal, "Sign in"), "down");
				await terminal.waitForRender(tui);
				const row = findRow(terminal, `→ ${radius}`);
				tap(terminal, row);
				expect(select).toHaveBeenCalledExactlyOnceWith(radius);
			},
		);
	});

	it("scrolls over model search and selects a model from a wrapped continuation row", async () => {
		const models = [
			model("model-a"),
			model("model-b", "A deliberately long model name that wraps through BrightContinuation"),
		];
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValue(models);
		vi.spyOn(runtime, "refresh").mockResolvedValue({ aborted: false, errors: new Map() });
		vi.spyOn(runtime, "getError").mockReturnValue(undefined);
		const select = vi.fn<(selected: Model<Api>) => void>();
		await withSelector(
			(tui) => ({
				component: new ModelSelectorComponent(tui, undefined, runtime, [], select, vi.fn<() => void>()),
			}),
			async (terminal, tui) => {
				const search = await prependInInput(terminal, tui, "od", "m");
				wheel(terminal, search, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→   model-b");
				wheel(terminal, search, "up");
				await terminal.waitForRender(tui);
				findRow(terminal, "→   model-a");
				const continuation = findRow(terminal, "BrightContinuation");
				expect(continuation).toBeGreaterThan(findRow(terminal, "model-b (A"));
				press(terminal, continuation);
				await terminal.waitForRender(tui);
				findRow(terminal, "→   model-b");
				expect(select).not.toHaveBeenCalled();
				release(terminal, continuation);
				expect(select).toHaveBeenCalledExactlyOnceWith(models[1]);
			},
			38,
		);
	});

	it("toggles a scoped model as Enter does without saving or closing the selector", async () => {
		const onChange = vi.fn<(enabledModelIds: string[] | null) => void>();
		const onPersist = vi.fn<(enabledModelIds: string[] | null) => void>();
		const onCancel = vi.fn<() => void>();
		const component = new ScopedModelsSelectorComponent(
			{ allModels: [model("model-a"), model("model-b")], enabledModelIds: null },
			{ onChange, onPersist, onCancel },
		);
		await withSelector(
			() => ({ component }),
			async (terminal, tui) => {
				await prependInInput(terminal, tui, "od", "m");
				wheel(terminal, findRow(terminal, "Model Configuration"), "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ ✓ model-b");
				const row = findRow(terminal, "model-a");
				press(terminal, row);
				await terminal.waitForRender(tui);
				findRow(terminal, "→ ✓ model-a");
				expect(onChange).not.toHaveBeenCalled();
				release(terminal, row);
				expect(onChange).toHaveBeenCalledExactlyOnceWith(["example/model-b"]);
				expect(onPersist).not.toHaveBeenCalled();
				expect(onCancel).not.toHaveBeenCalled();
			},
		);
	});

	it("scrolls resume over its search input, guards delete mode, and keeps rename input editable by touch", async () => {
		const sessions = [session("a", "Weave Alpha", 2), session("b", "Weave Beta", 1)];
		const select = vi.fn<(sessionPath: string) => void>();
		const renameSession = vi.fn<(sessionPath: string, currentName: string | undefined) => Promise<void>>(
			async () => undefined,
		);
		await withSelector(
			(tui) => ({
				component: new SessionSelectorComponent(
					async () => sessions,
					async () => [],
					select,
					vi.fn<() => void>(),
					vi.fn<() => void>(),
					() => tui.requestRender(),
					{ renameSession, keybindings },
				),
			}),
			async (terminal, tui) => {
				const search = await prependInInput(terminal, tui, "eave", "w");
				wheel(terminal, search, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "› Weave Beta");
				terminal.sendInput("\x1b[100;5u"); // Ctrl+D
				await terminal.waitForRender(tui);
				wheel(terminal, findRow(terminal, "> weave"), "up");
				tap(terminal, findRow(terminal, "Weave Alpha"));
				expect(select).not.toHaveBeenCalled();
				terminal.sendInput("\x1b");
				terminal.sendInput("\x1b[114;5u"); // Ctrl+R
				await terminal.waitForRender(tui);
				const renameRow = findRow(terminal, "Rename Session");
				const beforeRenameWheel = terminal.getViewport()[0];
				wheel(terminal, renameRow, "up");
				await terminal.waitForRender(tui);
				expect(terminal.getViewport()[0]).not.toBe(beforeRenameWheel);
				tap(terminal, findRow(terminal, "> Weave Beta"));
				terminal.sendInput("New ");
				terminal.sendInput("\r");
				await terminal.waitForRender(tui);
				expect(renameSession).toHaveBeenCalledExactlyOnceWith("/tmp/b.jsonl", "New Weave Beta");
				const row = findRow(terminal, "Weave Alpha");
				press(terminal, row);
				await terminal.waitForRender(tui);
				findRow(terminal, "› Weave Alpha");
				expect(select).not.toHaveBeenCalled();
				release(terminal, row);
				expect(select).toHaveBeenCalledExactlyOnceWith("/tmp/a.jsonl");
			},
		);
	});

	it("scrolls tree entries over search and places the caret in the indented label input", async () => {
		const root = treeNode("a", "First message");
		root.children.push({ ...treeNode("b", "Second message", "a"), label: "Name" });
		const select = vi.fn<(entryId: string) => void>();
		const label = vi.fn<(entryId: string, label: string | undefined) => void>();
		const component = new TreeSelectorComponent([root], "b", 30, select, vi.fn<() => void>(), label, "a");
		await withSelector(
			() => ({ component }),
			async (terminal, tui) => {
				wheel(terminal, findRow(terminal, "Type to search:"), "down");
				await terminal.waitForRender(tui);
				const selected = findRow(terminal, "Second message");
				expect(terminal.getViewport()[selected - 1]).toMatch(/^› /);
				terminal.sendInput("L");
				await terminal.waitForRender(tui);
				const labelRow = findRow(terminal, "> Name");
				const beforeLabelWheel = terminal.getViewport()[0];
				wheel(terminal, labelRow, "up");
				await terminal.waitForRender(tui);
				expect(terminal.getViewport()[0]).not.toBe(beforeLabelWheel);
				tap(terminal, labelRow, 6);
				terminal.sendInput("X");
				terminal.sendInput("\r");
				await terminal.waitForRender(tui);
				expect(label).toHaveBeenCalledExactlyOnceWith("b", "NXame");
				const row = findRow(terminal, "First message");
				press(terminal, row);
				await terminal.waitForRender(tui);
				expect(terminal.getViewport()[row - 1]).toMatch(/^› /);
				expect(select).not.toHaveBeenCalled();
				release(terminal, row);
				expect(select).toHaveBeenCalledExactlyOnceWith("a");
			},
		);
	});

	it("forks from the metadata line of the pressed message even when the list recenters", async () => {
		const select = vi.fn<(entryId: string) => void>();
		const messages = Array.from({ length: 13 }, (_, index) => ({
			id: `message-${index + 1}`,
			text: `A message ${index + 1}`,
		}));
		const component = new UserMessageSelectorComponent(messages, select, vi.fn<() => void>(), "message-1");
		await withSelector(
			() => ({ component, focus: component.getMessageList() }),
			async (terminal, tui) => {
				wheel(terminal, findRow(terminal, "Fork from Message"), "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "› A message 2");
				const row = findRow(terminal, "Message 9 of 13");
				press(terminal, row);
				await terminal.waitForRender(tui);
				findRow(terminal, "› A message 9");
				expect(findRow(terminal, "Message 9 of 13")).not.toBe(row);
				expect(select).not.toHaveBeenCalled();
				release(terminal, row);
				expect(select).toHaveBeenCalledExactlyOnceWith("message-9");
			},
		);
	});

	it("swallows wheel over an empty provider filter and selects the tapped auth method", async () => {
		const select = vi.fn<(providerId: string, authType: "oauth" | "api_key") => void>();
		const component = new OAuthSelectorComponent(
			"login",
			[
				{ id: "alpha", name: "Acme Alpha", authType: "api_key" },
				{ id: "beta", name: "Acme Beta", authType: "oauth" },
			],
			select,
			vi.fn<() => void>(),
		);
		await withSelector(
			() => ({ component }),
			async (terminal, tui) => {
				const search = await prependInInput(terminal, tui, "cme", "a");
				wheel(terminal, search, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ Acme Beta");
				terminal.sendInput("zzz");
				await terminal.waitForRender(tui);
				findRow(terminal, "No matching providers");
				wheel(terminal, search, "up");
				await terminal.waitForRender(tui);
				findRow(terminal, "Transcript 50");
				for (let i = 0; i < 3; i++) {
					terminal.sendInput("\x7f");
				}
				await terminal.waitForRender(tui);
				tap(terminal, findRow(terminal, "Acme Beta"));
				expect(select).toHaveBeenCalledExactlyOnceWith("beta", "oauth");
			},
		);
	});

	it("scrolls over project trust details and activates the tapped trust decision", async () => {
		const onSelect = vi.fn<(choice: unknown) => void>();
		const component = new TrustSelectorComponent({
			cwd: "/tmp/project",
			savedDecision: null,
			projectTrusted: true,
			onSelect,
			onCancel: vi.fn<() => void>(),
		});
		await withSelector(
			() => ({ component }),
			async (terminal, tui) => {
				wheel(terminal, findRow(terminal, "Saved decision:"), "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→   Trust parent folder");
				tap(terminal, findRow(terminal, "Do not trust"));
				expect(onSelect).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ trusted: false, updates: [expect.objectContaining({ decision: false })] }),
				);
			},
		);
	});

	it("scrolls thinking levels from the search line and still forwards input and row clicks", async () => {
		const select = vi.fn<(level: string) => void>();
		const component = new ThinkingSelectorComponent("off", ["off", "low", "high"], select, vi.fn<() => void>());
		await withSelector(
			() => ({ component }),
			async (terminal, tui) => {
				const search = await prependInInput(terminal, tui, "ea", "r");
				wheel(terminal, search, "down");
				wheel(terminal, search, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→   high");
				tap(terminal, findRow(terminal, "Light reasoning"));
				expect(select).toHaveBeenCalledExactlyOnceWith("low");
			},
		);
	});

	it("handles wheel over the settings search box and outside the settings list", async () => {
		const onAutoCompactChange = vi.fn<(enabled: boolean) => void>();
		const onThemeChange = vi.fn<(themeName: string) => void>();
		const onThemePreview = vi.fn<(themeName: string) => void>();
		const callbacks = createSettingsCallbacks({
			onAutoCompactChange,
			onThemeChange,
			onThemePreview,
		});
		const component = new SettingsSelectorComponent(
			{
				...SETTINGS_DEFAULTS,
				autoCompact: true,
				defaultModel: "not set",
				availableDefaultModels: [],
				showImages: true,
				imageWidthCells: 60,
				autoResizeImages: true,
				blockImages: false,
				httpIdleTimeoutMs: 0,
				cacheWarmingMode: "idle",
				thinkingLevel: "off",
				availableThinkingLevels: [],
				modelThinkingLevels: {},
				currentTheme: "dark",
				terminalTheme: "dark",
				availableThemes: ["dark", "light"],
				mermaidRenderingMode: "streaming",
				showLinkUrls: SETTINGS_DEFAULTS.markdown.showLinkUrls,
				showHardwareCursor: false,
				clearOnShrink: false,
				showTerminalProgress: false,
			},
			callbacks,
		);
		await withSelector(
			() => ({ component, focus: component.getSettingsList() }),
			async (terminal, tui) => {
				const search = findRow(terminal, ">");
				wheel(terminal, search - 1, "up");
				wheel(terminal, search, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "Transcript 50");
				findRow(terminal, "  Auto-compact");
				tap(terminal, findRow(terminal, "Auto-compact"));
				expect(onAutoCompactChange).toHaveBeenCalledExactlyOnceWith(false);
				// Open Theme submenu, scroll over the frame, and verify keyboard focus remains on SettingsList.
				terminal.sendInput("Theme");
				await terminal.waitForRender(tui);
				terminal.sendInput("\r");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ ✓ dark");
				wheel(terminal, findRow(terminal, "Select a theme"), "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→   light");
				terminal.sendInput("\x1b[A");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ ✓ dark");
				terminal.sendInput("\r");
				await terminal.waitForRender(tui);
				expect(onThemeChange).toHaveBeenCalledExactlyOnceWith("dark");
			},
		);
	});

	it("routes mouse to each settings step and retains keyboard focus when it closes", async () => {
		const selected = vi.fn<(values: Record<string, string>) => void>();
		const changed = vi.fn<(id: string, value: string) => void>();
		const select = new SettingsList(
			[
				{
					id: "steps",
					label: "Open steps",
					currentValue: "",
					submenu: (_value, done) =>
						new SteppedSubmenu(
							[
								{
									key: "first",
									title: "First step",
									description: "The description can wrap before the input",
									options: () => selectItems(["On Alpha", "On Beta"]),
									searchable: true,
								},
								{
									key: "second",
									title: "Second step",
									description: "Next",
									options: () => selectItems(["One", "Two"]),
								},
							],
							selected,
							done,
						),
				},
				{ id: "after", label: "After steps", currentValue: "off", values: ["off", "on"] },
			],
			5,
			getSettingsListTheme(),
			changed,
			vi.fn<() => void>(),
		);
		await withSelector(
			() => ({ component: select }),
			async (terminal, tui) => {
				terminal.sendInput("\r");
				await terminal.waitForRender(tui);
				await prependInInput(terminal, tui, "n", "o");
				wheel(terminal, findRow(terminal, "First step"), "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ On Beta");
				tap(terminal, findRow(terminal, "On Beta"));
				await terminal.waitForRender(tui);
				findRow(terminal, "Second step");
				expect(selected).not.toHaveBeenCalled();
				tap(terminal, findRow(terminal, "Two"));
				expect(selected).toHaveBeenCalledExactlyOnceWith({ first: "On Beta", second: "Two" });
				terminal.sendInput("\x1b[B");
				terminal.sendInput("\r");
				expect(changed).toHaveBeenCalledExactlyOnceWith("after", "on");
			},
		);
	});

	it("scrolls and clicks an MCP menu through its frame, then clicks into the redirect URL input", async () => {
		let menu: Promise<string | undefined>;
		let view: McpManagerView;
		await withSelector(
			(tui) => {
				view = new McpManagerView(tui, theme, keybindings);
				menu = view.menu(() => ({
					title: "MCP servers",
					details: "Connection details that may wrap in the terminal",
					items: selectItems(["First server", "Second server"]),
					confirmLabel: "open",
					cancelLabel: "close",
				}));
				return { component: view };
			},
			async (terminal, tui) => {
				wheel(terminal, findRow(terminal, "MCP servers"), "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ Second server");
				tap(terminal, findRow(terminal, "First server"));
				await expect(menu).resolves.toBe("First server");
				const redirect = view.redirectUrl(
					"MCP sign-in",
					"https://example.invalid/login",
					new AbortController().signal,
				);
				await terminal.waitForRender(tui);
				await prependInInput(terminal, tui, "example.invalid/redirect", "https://");
				terminal.sendInput("\r");
				await expect(redirect).resolves.toBe("https://example.invalid/redirect");
			},
		);
	});

	it("routes llama.cpp menu and Hugging Face result clicks and keeps the search caret editable", async () => {
		let menu: Promise<string | undefined>;
		let search: Promise<string | undefined>;
		let llamaUiRun: Promise<void> | undefined;
		await withSelector(
			async (tui) => {
				const mounted = Promise.withResolvers<Component>();
				const custom: ExtensionUIContext["custom"] = async (factory) =>
					new Promise((resolve, reject) => {
						Promise.resolve(factory(tui, theme, keybindings, resolve))
							.then(mounted.resolve)
							.catch(reject);
					});
				const context = await createCommandContext(custom);
				llamaUiRun = showLlamaUi(context, async (ui) => {
					menu = ui.select("llama.cpp menu", ["First option", "Second option"]);
					await menu;
					search = ui.searchModels(async () => [
						{ id: "org/first-gguf", downloads: 10 },
						{ id: "org/second-gguf", downloads: 20 },
					]);
					await search;
				});
				return { component: await mounted.promise };
			},
			async (terminal, tui) => {
				wheel(terminal, findRow(terminal, "llama.cpp menu"), "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ Second option");
				tap(terminal, findRow(terminal, "First option"));
				await expect(menu).resolves.toBe("First option");
				await terminal.waitForRender(tui);
				const input = await prependInInput(terminal, tui, "rg", "o");
				await vi.waitFor(() => findRow(terminal, "→ org/first-gguf"));
				wheel(terminal, input, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ org/second-gguf");
				tap(terminal, findRow(terminal, "org/first-gguf"));
				await expect(search).resolves.toBe("org/first-gguf");
				await llamaUiRun;
			},
		);
	});

	it("scrolls over the image and theme selector borders", async () => {
		const image = vi.fn<(showImages: boolean) => void>();
		const images = new ShowImagesSelectorComponent(true, image, vi.fn<() => void>());
		await withSelector(
			() => ({ component: images, focus: images.getSelectList() }),
			async (terminal, tui) => {
				wheel(terminal, findRow(terminal, "Yes") - 1, "down");
				await terminal.waitForRender(tui);
				findRow(terminal, "→ No");
				tap(terminal, findRow(terminal, "Yes"));
				expect(image).toHaveBeenCalledExactlyOnceWith(true);
			},
		);
		const select = vi.fn<(themeName: string) => void>();
		const themes = new ThemeSelectorComponent(
			"dark",
			select,
			vi.fn<() => void>(),
			vi.fn<(themeName: string) => void>(),
		);
		await withSelector(
			() => ({ component: themes, focus: themes.getSelectList() }),
			async (terminal, tui) => {
				const before = themes.getSelectList().getSelectedItem()?.value;
				wheel(terminal, findRow(terminal, "──────────"), "down");
				await terminal.waitForRender(tui);
				expect(themes.getSelectList().getSelectedItem()?.value).not.toBe(before);
				tap(terminal, findRow(terminal, "(current)"));
				expect(select).toHaveBeenCalledExactlyOnceWith("dark");
			},
		);
	});
});
