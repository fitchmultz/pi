import { hash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Component, Terminal, TUI, WheelScrollLines } from "@earendil-works/pi-tui";
import {
	Container,
	Editor,
	getKeybindings,
	isViewportTUI,
	resetCapabilitiesCache,
	ScrollView,
	setAsyncImageTranscoder,
	setCapabilities,
	setKeybindings,
	Text,
	TuiAltScreen,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { SessionShutdownEvent } from "../src/core/extensions/types.ts";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { FullscreenExitOutput, TuiMode } from "../src/core/settings-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { getEditorTheme } from "../src/core/theme/widgets.ts";
import { WorkingSessionGate } from "../src/core/working-session.ts";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	RetryStatusIndicator,
	type StatusIndicator,
	type StatusIndicatorKind,
	WorkingStatusIndicator,
} from "../src/modes/interactive/components/status-indicator.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import * as externalEditor from "../src/modes/interactive/external-editor.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	InteractiveMode,
} from "../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import * as fsWatch from "../src/utils/fs-watch.ts";
import { createHarness } from "./suite/harness.ts";
import { createTestAgentSessionRuntime, getInteractiveModeRenderer } from "./suite/ui-harness.ts";

const clipboardMocks = vi.hoisted(() => ({
	copyToClipboard: vi.fn<(text: string) => Promise<void>>(),
	readClipboardFilePaths: vi.fn<() => Promise<string[] | null>>(),
	readClipboardText: vi.fn<() => Promise<string | null>>(),
}));

vi.mock("../src/utils/clipboard.ts", () => clipboardMocks);

class RecordingTerminal extends VirtualTerminal implements Terminal {
	readonly writes: string[] = [];
	startCount = 0;
	stopCount = 0;

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.startCount += 1;
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	override stop(): void {
		this.stopCount += 1;
		super.stop();
	}
}

describe("createInteractiveTui", () => {
	it("selects the alternate-screen renderer only when requested", async () => {
		const mainTerminal = new RecordingTerminal();
		const mainTui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: mainTerminal,
		});
		expect(mainTui.mode).toBe("regular");
		expect(isViewportTUI(mainTui)).toBe(false);
		mainTui.start();
		await mainTerminal.waitForRender(mainTui);
		expect(mainTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(false);
		mainTui.stop();

		const altTerminal = new RecordingTerminal();
		const altTui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: altTerminal,
		});
		expect(altTui.mode).toBe("fullscreen");
		expect(isViewportTUI(altTui)).toBe(true);
		altTui.start();
		await altTerminal.waitForRender(altTui);
		expect(altTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(true);
		altTui.stop();
	});

	it("keeps jump to latest in the input dock without covering history or changing its scroll distance", async () => {
		const harness = await createHarness({
			settings: { quietStartup: true, fullscreenScrollbar: "hidden", fullscreenWheelScrollLines: 1 },
		});
		const terminal = new RecordingTerminal(52, 15);
		const mode = new InteractiveMode(createTestAgentSessionRuntime(harness), { terminal, tuiMode: "fullscreen" });
		const previousKeybindings = getKeybindings();
		try {
			await mode.init();
			setKeybindings(new KeybindingsManager({ "tui.altScreen.bottom": "ctrl+j" }));
			const ui = getInteractiveModeRenderer(mode);
			if (!(ui instanceof TuiAltScreen)) throw new Error("Expected fullscreen renderer");
			const view = mode as unknown as { chatContainer: Container; statusContainer: Container };
			const lines = Array.from({ length: 30 }, (_, i) => `row ${i}: ${"0123456789".repeat(4)}`);
			view.chatContainer.addChild(new Text(lines.join("\n"), 0, 0));
			view.statusContainer.addChild(new Text("Working", 0, 0));
			ui.requestRender();
			await terminal.waitForRender(ui);
			const screen = () => terminal.getViewport().map((line) => stripAnsi(line).trimEnd());
			const bottom = screen();
			const bottomTop = ui.viewportTop;
			const statusRow = bottom.indexOf("Working");
			const chromeRow = statusRow + 1;
			expect(statusRow).toBeGreaterThan(0);
			expect(bottom[chromeRow]).toBe("");
			expect(bottom[statusRow - 1]?.trimStart()).toBe(lines.at(-1));

			terminal.sendInput("\x1b[<64;1;1M");
			await terminal.waitForRender(ui);
			const history = screen();
			expect(ui.viewportTop).toBe(bottomTop - 1);
			expect(history[statusRow - 1]?.trimStart()).toBe(lines.at(-2));
			expect(history[statusRow]).toBe("Working");
			const label = "↓ Latest · Ctrl+J";
			const pillWidth = label.length + 2;
			const pillColumn = Math.floor((terminal.columns - pillWidth) / 2);
			expect(history[chromeRow]).toBe(`${" ".repeat(pillColumn + 1)}${label}`);

			const click = (column: number) => {
				terminal.sendInput(`\x1b[<0;${column};${chromeRow + 1}M`);
				terminal.sendInput(`\x1b[<0;${column};${chromeRow + 1}m`);
			};
			for (const miss of [pillColumn, pillColumn + pillWidth + 1, terminal.columns]) {
				click(miss);
				await terminal.waitForRender(ui);
				expect(ui.viewportTop).toBe(bottomTop - 1);
				expect(screen()).toEqual(history);
			}

			terminal.sendInput("\x1b[<65;1;1M");
			await terminal.waitForRender(ui);
			expect(screen()).toEqual(bottom);

			for (const trigger of [
				() => terminal.sendInput("\x1b[106;5u"),
				() => click(pillColumn + 1),
				() => click(pillColumn + pillWidth),
			]) {
				terminal.sendInput("\x1b[<64;1;1M");
				await terminal.waitForRender(ui);
				trigger();
				await terminal.waitForRender(ui);
				expect(screen()).toEqual(bottom);
			}
		} finally {
			setKeybindings(previousKeybindings);
			await mode.stop("resume-hint");
			harness.cleanup();
		}
	});

	it("keeps Reply and Latest independently tappable on the narrow input separator", async () => {
		const harness = await createHarness({ settings: { quietStartup: true, fullscreenCopyOnSelect: false } });
		const terminal = new RecordingTerminal(20, 15);
		const mode = new InteractiveMode(createTestAgentSessionRuntime(harness), { terminal, tuiMode: "fullscreen" });
		try {
			await mode.init();
			const ui = getInteractiveModeRenderer(mode);
			if (!(ui instanceof TuiAltScreen)) throw new Error("Expected fullscreen renderer");
			const view = mode as unknown as { chatContainer: Container; defaultEditor: Editor };
			view.chatContainer.addChild(new Text(Array.from({ length: 30 }, () => "selected words").join("\n"), 0, 0));
			ui.requestRender();
			await terminal.waitForRender(ui);
			ui.scrollBy(-1);
			await terminal.waitForRender(ui);

			const source = terminal.getViewport().findIndex((line) => line.includes("selected words"));
			expect(source).toBeGreaterThanOrEqual(0);
			terminal.sendInput(`\x1b[<0;1;${source + 1}M`);
			terminal.sendInput(`\x1b[<32;9;${source + 1}M`);
			terminal.sendInput(`\x1b[<0;9;${source + 1}m`);
			await terminal.waitForRender(ui);
			const screen = terminal.getViewport().map(stripAnsi);
			const index = screen.findIndex((line) => line.includes("Reply"));
			expect(index).toBeGreaterThanOrEqual(0);
			expect(screen[index]?.trimEnd()).toMatch(/Reply.*↓$/);
			expect(screen[index]).not.toContain("Latest");

			const tap = (text: string) => {
				const target = `${screen[index]!.indexOf(text) + 1};${index + 1}`;
				terminal.sendInput(`\x1b[<0;${target}M`);
				terminal.sendInput(`\x1b[<0;${target}m`);
			};
			tap("↓");
			await terminal.waitForRender(ui);
			expect(ui.isFollowingOutput).toBe(true);
			expect(view.defaultEditor.getText()).toBe("");
			tap("Reply");
			await terminal.waitForRender(ui);
			expect(view.defaultEditor.getText()).toContain("> selected");
		} finally {
			await mode.stop("resume-hint");
			harness.cleanup();
		}
	});

	it("keeps the top message when a resize arrives before the frame for newly mounted history", async () => {
		initTheme("dark");
		const terminal = new RecordingTerminal(40, 10);
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const document = new Container();
		const words = "one two three four five six seven eight nine ten";
		for (let i = 0; i < 20; i++) document.addChild(new Text(`message ${i} ${words}`, 0, 0));
		const transcript = new ScrollView(document, { follow: "end", primary: true });
		renderer.setLayoutRoot(transcript);
		renderer.start();
		try {
			await terminal.waitForRender(renderer);
			transcript.scrollTo(6);
			await terminal.waitForRender(renderer);
			expect(terminal.getViewport()[0]).toContain("message 3");
			renderer.prependScrollViewContent(transcript, () => document.children.unshift(new Text(words, 0, 0)));
			terminal.resize(20, 10);
			await terminal.waitForRender(renderer);
			expect(terminal.getViewport()[0]).toContain("message 3");
		} finally {
			renderer.stop({ preserveScreen: true });
		}
	});

	it("replaces the renderer and restores the previous screen for resume-hint exits", async () => {
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		let stableUi: TUI;
		const invalidatedModes: TuiMode[] = [];
		const component: Component & { focused: boolean } = {
			focused: false,
			render: () => ["content"],
			invalidate: () => invalidatedModes.push(stableUi.mode),
		};
		renderer.addChild(component);
		renderer.setFocus(component);

		type SwitchContext = {
			runtimeHost: {
				session: {
					settingsManager: {
						getFullscreenCopyOnSelect: () => boolean;
						getFullscreenWheelScrollLines: () => WheelScrollLines;
					};
				};
			};
			renderer: ReturnType<typeof createInteractiveTui>;
			ui: TUI;
			fullscreenLayoutRoot: Component;
			options: { tuiMode?: TuiMode };
			themeController: { rebindTui: () => void };
			extensionTerminalInputSubscriptions: Set<never>;
		};
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			runtimeHost: {
				session: {
					settingsManager: { getFullscreenCopyOnSelect: () => true, getFullscreenWheelScrollLines: () => "auto" },
					getSubmittedSteeringPrompts: () => [],
					getQueuedUserPrompts: () => ({ steering: [], followUp: [] }),
				},
			},
			renderer,
			ui: undefined as unknown as TUI,
			fullscreenLayoutRoot: component,
			pendingSummaryContainer: new Container(),
			pendingMessagesContainer: new Container(),
			pendingBashComponents: [],
			compactionQueuedMessages: [],
			editorSubmissions: new Set<never>(),
			options: { tuiMode: "regular" as TuiMode },
			themeController: { rebindTui: () => {} },
			extensionTerminalInputSubscriptions: new Set<never>(),
		}) as SwitchContext;
		stableUi = createInteractiveTuiReference(() => context.renderer);
		context.ui = stableUi;
		const { stopInteractiveTui, switchTuiMode } = InteractiveMode.prototype as unknown as {
			stopInteractiveTui(this: SwitchContext, fullscreenExitOutput: FullscreenExitOutput): Promise<void>;
			switchTuiMode(this: SwitchContext, mode: TuiMode, restoreProgress?: boolean): boolean;
		};

		renderer.start();
		await terminal.waitForRender(context.renderer);
		expect(switchTuiMode.call(context, "fullscreen", false)).toBe(true);
		await terminal.waitForRender(context.renderer);

		expect(stableUi.mode).toBe("fullscreen");
		expect(context.renderer.children).toEqual([component]);
		expect(context.renderer.getFocusedComponent()).toBe(component);
		expect(component.focused).toBe(true);
		expect(invalidatedModes).toEqual(["fullscreen"]);
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);

		await stopInteractiveTui.call(context, "resume-hint");

		expect(stableUi.mode).toBe("fullscreen");
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 2]);
	});

	it("keeps the unfocused spinner live without re-rendering chat after renderer and editor switches", async () => {
		const harness = await createHarness({ settings: { quietStartup: true } });
		const terminal = new RecordingTerminal(60, 15);
		const mode = new InteractiveMode(
			{
				session: harness.session,
				services: { agentDir: harness.tempDir },
				setBeforeSessionInvalidate() {},
				setRebindSession() {},
			} as unknown as AgentSessionRuntime,
			{ terminal, tuiMode: "regular" },
		);
		const view = mode as unknown as {
			renderer: InteractiveMode["renderer"];
			chatContainer: Container;
			createExtensionUIContext: InteractiveMode["createExtensionUIContext"];
			handleEvent: InteractiveMode["handleEvent"];
			switchTuiMode(mode: TuiMode): boolean;
		};
		try {
			await mode.init();
			const ui = view.createExtensionUIContext();
			const renderChat = vi.spyOn(view.chatContainer, "render");
			view.chatContainer.addChild(new Text("Earlier message", 0, 0));
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			ui.setWorkingIndicator({ intervalMs: 25 });
			await view.handleEvent({ type: "turn_start" });
			await terminal.waitForRender(view.renderer);
			expect(view.switchTuiMode("fullscreen")).toBe(true);
			await terminal.waitForRender(view.renderer);
			const screen = () => terminal.getViewport().join("\n");
			expect(screen()).toContain("Earlier message");
			expect(screen()).toContain("── ⠋ Working");
			expect(renderChat).toHaveBeenCalled();

			const tick = async (expected: string) => {
				renderChat.mockClear();
				vi.advanceTimersByTime(25);
				await terminal.waitForRender(view.renderer);
				expect(screen()).toContain(expected);
				expect(screen()).toContain("Earlier message");
				expect(renderChat).not.toHaveBeenCalled();
			};
			terminal.sendInput("\x1b[O");
			await tick("── ⠙ Working");
			await tick("── ⠹ Working");
			terminal.sendInput("\x1b[I");
			terminal.sendInput("\x1b[O");
			await tick("── ⠸ Working");

			ui.setEditorComponent((tui, theme) => new Editor(tui, theme));
			await terminal.waitForRender(view.renderer);
			await tick("\n ⠼ Working");
			ui.setEditorComponent(undefined);
			await terminal.waitForRender(view.renderer);
			await tick("── ⠴ Working");
			await view.handleEvent({ type: "agent_end", messages: [], willRetry: false });
			await terminal.waitForRender(view.renderer);
			expect(screen()).not.toContain("Working");
		} finally {
			await mode.stop("resume-hint");
			vi.useRealTimers();
			harness.cleanup();
		}
	});
});

describe("InteractiveMode fullscreen transcript exit", () => {
	it.each(["text-only", "images-disabled", "compact", "custom-renderer"] as const)(
		"reads only the image header when possible (%s)",
		async (variant) => {
			const fixture = await createHarness();
			const manager = SessionManager.create(fixture.tempDir, fixture.tempDir);
			const png = Buffer.alloc(3 * 1024 * 1024);
			png.writeUInt32BE(0x89504e47, 0);
			png.writeUInt32BE(32, 16);
			png.writeUInt32BE(19, 20);
			const data = png.toString("base64");
			const blobRef = `${hash("sha256", png, "hex")}.png`;
			png[24] = 42;
			const missingRef = `${hash("sha256", png, "hex")}.png`;
			const call = fauxToolCall("saved-image", {});
			const missingCall = fauxToolCall("missing-image", {});
			manager.appendMessage({ role: "user", content: "Show the saved screenshot", timestamp: 1 });
			manager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
			manager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "image", data, mimeType: "image/png" }],
				isError: false,
				timestamp: 2,
			});
			manager.appendMessage(fauxAssistantMessage(missingCall, { stopReason: "toolUse" }));
			manager.appendMessage({
				role: "toolResult",
				toolCallId: missingCall.id,
				toolName: missingCall.name,
				content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
				isError: false,
				timestamp: 3,
			});
			const firstKept = manager.appendMessage({ role: "user", content: "Summarize the prior work", timestamp: 4 });
			manager.appendCompaction("Prior images summarized", firstKept, 1000);
			for (let i = 0; i < 30; i++) {
				manager.appendMessage({ role: "user", content: `Newer prompt ${i}`, timestamp: i + 5 });
			}
			const path = manager.getSessionFile();
			if (!path) throw new Error("Expected a persisted session");
			const blob = join(fixture.tempDir, "blobs", blobRef);
			const ino = fs.statSync(blob).ino;
			fs.unlinkSync(join(fixture.tempDir, "blobs", missingRef));
			let customDataLength: number | undefined;
			const h = await createHarness({
				sessionManager: SessionManager.open(path),
				settings: {
					quietStartup: true,
					compactView: variant === "compact" ? "hybrid" : false,
					terminal: { showImages: variant !== "images-disabled" },
				},
				extensionFactories:
					variant === "custom-renderer"
						? [
								(pi) =>
									pi.registerToolRenderer((name, next) =>
										name === call.name
											? {
													renderResult: (result) => {
														const first = result.content[0];
														customDataLength = first?.type === "image" ? first.data.length : undefined;
														return new Text("custom result");
													},
												}
											: next(),
									),
							]
						: [],
			});
			const terminal = new RecordingTerminal(160, 10);
			const mode = new InteractiveMode(createTestAgentSessionRuntime(h), { terminal, tuiMode: "fullscreen" });
			try {
				await mode.init();
				const alt = getInteractiveModeRenderer(mode);
				await terminal.waitForRender(alt);
				expect(terminal.getViewport().join("\n")).not.toContain("saved screenshot");
				setCapabilities({
					images: variant === "compact" || variant === "images-disabled" ? "kitty" : null,
					trueColor: true,
					hyperlinks: true,
				});
				const read = fs.readSync;
				const readFile = fs.readFileSync;
				let headerBytes = 0;
				let fullReads = 0;
				const isBlobFd = (fd: number) => fs.fstatSync(fd).ino === ino;
				const header = vi.spyOn(fs, "readSync").mockImplementation((...args) => {
					const size = read(...args);
					if (isBlobFd(args[0])) headerBytes += size;
					return size;
				});
				const body = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
					const source = args[0];
					if (source === blob || (typeof source === "number" && isBlobFd(source))) fullReads++;
					return readFile(...args);
				});
				syncBuiltinESMExports();
				terminal.writes.length = 0;
				try {
					await mode.stop();
				} finally {
					body.mockRestore();
					header.mockRestore();
					syncBuiltinESMExports();
				}
				const output = stripAnsi(terminal.writes.join(""));
				if (variant === "custom-renderer") {
					expect(output).toContain("custom result");
					expect(customDataLength).toBe(data.length);
					expect(fullReads).toBe(1);
				} else {
					expect(output).toContain("[Image: [image/png] 32x19]");
					expect(output).toContain(`[Image unavailable: missing blob ${missingRef}]`);
					expect(fullReads).toBe(0);
					expect(headerBytes).toBe(24);
				}
			} finally {
				resetCapabilitiesCache();
				await mode.stop("resume-hint");
				h.cleanup();
				fixture.cleanup();
			}
		},
	);

	it.each([false, true])("prints the same bytes without redundant work (resized: %s)", async (resized) => {
		async function dump(reference: boolean): Promise<string> {
			const h = await createHarness({ settings: { quietStartup: true } });
			const terminal = new RecordingTerminal(60, 12);
			for (let i = 0; i < 35; i++) {
				h.sessionManager.appendMessage({
					role: "user",
					content: `Message ${i}: **formatted** text`,
					timestamp: i + 1,
				});
			}
			const mode = new InteractiveMode(createTestAgentSessionRuntime(h), { terminal, tuiMode: "fullscreen" });
			const view = mode as unknown as {
				chatContainer: Container;
				pendingTools: Map<string, ToolExecutionComponent>;
				stopInteractiveTui(output: FullscreenExitOutput): Promise<void>;
				switchTuiMode(mode: TuiMode, restoreProgress: boolean, startRenderer: boolean): boolean;
			};
			try {
				await mode.init();
				const alt = getInteractiveModeRenderer(mode);
				if (!(alt instanceof TuiAltScreen)) throw new Error("Expected fullscreen renderer");
				await terminal.waitForRender(alt);
				expect(alt.getScreenLines().join("")).not.toContain("Message 0:");
				const pending = new ToolExecutionComponent("example", "pending", {}, {}, undefined, alt, h.tempDir);
				view.chatContainer.addChild(pending);
				view.pendingTools.set("pending", pending);
				const dispose = vi.spyOn(pending, "dispose");
				const flush = vi.spyOn(alt, "flushDeferredImages");
				const prepend = vi.spyOn(alt, "prependScrollViewContent");
				const paint = vi.spyOn(alt, "render");
				const renderChat = vi.spyOn(view.chatContainer, "render");
				const invalidate = vi.spyOn(TuiMainScreen.prototype, "invalidate");
				setAsyncImageTranscoder(async () => null);
				if (resized) terminal.resize(48, 12);
				if (reference) {
					// Recreate the old anchored hydration and forced cache invalidation.
					vi.spyOn(view, "stopInteractiveTui").mockImplementation(async () => {
						await alt.flushDeferredImages(view.chatContainer);
						view.switchTuiMode("regular", false, false);
						const main = getInteractiveModeRenderer(mode);
						main.invalidate();
						main.renderNow();
						main.stop();
					});
				}
				terminal.writes.length = 0;
				try {
					await mode.stop();
					if (!reference) {
						expect(flush).toHaveBeenCalledTimes(1);
						expect(prepend).not.toHaveBeenCalled();
						expect(paint).not.toHaveBeenCalled();
						expect(renderChat).toHaveBeenCalledTimes(1);
						expect(invalidate).toHaveBeenCalledTimes(resized ? 1 : 0);
						expect(dispose).toHaveBeenCalledTimes(1);
					}
					const written = terminal.writes.join("");
					const exit = "\x1b[?1049l";
					expect(written).toContain(exit);
					return written.slice(written.indexOf(exit) + exit.length);
				} finally {
					invalidate.mockRestore();
				}
			} finally {
				await mode.stop("resume-hint");
				setAsyncImageTranscoder(undefined);
				h.cleanup();
			}
		}
		const expected = await dump(true);
		expect(expected).toContain("Message 0:");
		expect(expected).toContain("Message 34:");
		expect(await dump(false)).toBe(expected);
	});
});

describe("session shutdown process lifetime", () => {
	it.each([false, true])("marks interactive process exit only (interactive: %s)", async (interactive) => {
		const events: SessionShutdownEvent[] = [];
		const h = await createHarness({
			settings: { quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.on("session_shutdown", (event) => {
						events.push(event);
					});
				},
			],
		});
		const runtime = createTestAgentSessionRuntime(h);
		try {
			if (interactive) {
				const mode = new InteractiveMode(runtime, { terminal: new RecordingTerminal(60, 12), tuiMode: "regular" });
				await mode.init();
				const exited = new Error("process exited");
				vi.spyOn(fsWatch, "beginProcessExit").mockImplementation(() => {});
				const exit = vi.spyOn(process, "exit").mockImplementation(() => {
					throw exited;
				});
				try {
					const lifecycle = mode as unknown as { shutdown(): Promise<void> };
					await expect(lifecycle.shutdown()).rejects.toBe(exited);
				} finally {
					exit.mockRestore();
					await mode.stop("resume-hint");
				}
			} else {
				await h.session.bindExtensions({});
				await runtime.dispose();
			}
			expect(events).toStrictEqual([
				{ type: "session_shutdown", reason: "quit", ...(interactive ? { processExiting: true } : {}) },
			]);
		} finally {
			await runtime.dispose();
			h.cleanup();
		}
	});
});

describe("InteractiveMode external editor", () => {
	it.each([
		["main", "transcript"],
		["main", "resume-hint"],
		["extension", "transcript"],
		["extension", "resume-hint"],
	] as const)("preserves shell scrollback across %s editor launches and %s exit", async (source, output) => {
		const tuiMode = source === "extension" ? "regular" : "fullscreen";
		const harness = await createHarness({
			settings: { tuiMode, quietStartup: true, externalEditor: "pi-missing-editor" },
		});
		const terminal = new RecordingTerminal(60, 15);
		const shellMark = "shell output before starting Pi";
		terminal.write(`${shellMark}\r\n${"previous command\r\n".repeat(terminal.rows)}shell prompt\r\n`);
		const mode = new InteractiveMode(
			{
				session: harness.session,
				services: { agentDir: harness.tempDir },
				setBeforeSessionInvalidate() {},
				setRebindSession() {},
			} as unknown as AgentSessionRuntime,
			{ terminal, tuiMode },
		);
		const view = mode as unknown as {
			renderer: InteractiveMode["renderer"];
			chatContainer: Container;
			defaultEditor: Editor;
			switchTuiMode(mode: TuiMode): boolean;
			showExtensionEditor(title: string, prefill: string): Promise<string | undefined>;
		};
		const rows = () => terminal.getScrollBuffer().filter((line) => line.includes("history row"));
		try {
			await mode.init();
			const lines = Array.from({ length: 30 }, (_, i) => `history row ${i}`);
			lines[1] += " with some words that rewrap after narrowing";
			view.chatContainer.addChild(new Text(lines.join("\n"), 0, 0));
			view.defaultEditor.setText("my draft");
			view.renderer.requestRender();
			await terminal.waitForRender(view.renderer);
			expect(view.switchTuiMode("fullscreen")).toBe(true);
			const dialog = source === "extension" ? view.showExtensionEditor("Question", "my draft") : undefined;
			await terminal.waitForRender(view.renderer);
			terminal.writes.length = 0;
			const duringEdit: number[] = [];
			const edit = externalEditor.editInExternalEditor;
			const launch = vi.spyOn(externalEditor, "editInExternalEditor").mockImplementation(async (options) => {
				await terminal.flush();
				duringEdit.push(rows().length);
				if (duringEdit.length === 1) return edit(options);
				return { status: "complete", content: "edited draft" };
			});
			for (const expected of ["Failed to launch external editor", "edited draft"]) {
				terminal.sendInput("\x07"); // Ctrl+G
				await vi.waitFor(async () => {
					await terminal.flush();
					expect(terminal.getViewport().join("\n")).toContain(expected);
				});
			}
			expect(duringEdit).toEqual([30, 30]);
			expect(launch.mock.calls.map(([options]) => options.content)).toEqual(["my draft", "my draft"]);
			if (dialog) {
				terminal.sendInput("\r");
				expect(await dialog).toBe("edited draft");
			}
			expect(view.defaultEditor.getText()).toBe(dialog ? "my draft" : "edited draft");
			view.chatContainer.addChild(new Text("after editing", 0, 0));
			terminal.resize(dialog ? 59 : 36, 15);
			await terminal.waitForRender(view.renderer);
			const exitStart = terminal.writes.length;
			await mode.stop(output);
			await terminal.flush();
			expect(terminal.getScrollBuffer()).toContain(shellMark);
			expect(rows()).toHaveLength(30);
			expect(terminal.getScrollBuffer().some((line) => line.includes("after editing"))).toBe(
				output === "transcript",
			);
			expect(terminal.writes.join("")).not.toContain("\x1b[3J");
			if (output === "resume-hint") expect(terminal.writes.slice(exitStart).join("")).not.toContain("history row");
		} finally {
			await mode.stop("resume-hint");
			harness.cleanup();
		}
	});

	it("reuses the printed transcript, including deferred turns, and appends rewritten offscreen output", async () => {
		initTheme("dark");
		const terminal = new RecordingTerminal(60, 10);
		const messages = Array.from({ length: 30 }, (_, i) => `message ${i}`);
		const document = new Container();
		document.addChild(new Text(messages.slice(20).join("\n"), 0, 0));
		// Older turns are mounted on demand. Like deferred images, they may still be loading at dump time.
		const history = Object.assign(new Text("", 0, 0), {
			async activateInViewport() {
				await Promise.resolve();
				history.setText(messages.slice(0, 20).join("\n"));
			},
		});
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			onEnsureFullContent: () => {
				if (!document.children.includes(history)) document.children.unshift(history);
			},
		});
		const ui = createInteractiveTuiReference(() => renderer);
		const editor = new Editor(ui, getEditorTheme());
		const parts = {
			document,
			pendingMessages: new Container(),
			status: new Container(),
			editor,
			footer: new Text("footer", 0, 0),
		};
		for (const part of Object.values(parts)) ui.addChild(part);
		renderer.setLayoutRoot(createChatViewport(parts).root);
		ui.setFocus(editor);
		const context = {
			session: { workingSessionGate: new WorkingSessionGate() },
			_handleOpenExternalEditor: Reflect.get(InteractiveMode.prototype, "_handleOpenExternalEditor"),
			ui,
			editor,
			settingsManager: { getExternalEditorCommand: () => "editor" },
		};
		const { handleOpenExternalEditor } = InteractiveMode.prototype as unknown as {
			handleOpenExternalEditor(this: typeof context): Promise<void>;
		};
		const launch = vi.spyOn(externalEditor, "editInExternalEditor");
		ui.start();
		try {
			await terminal.waitForRender(renderer);
			for (const prompt of ["first edit", "second edit"]) {
				launch.mockImplementationOnce(async () => {
					await terminal.flush();
					expect(context.session.workingSessionGate.busy).toBe(true);
					const rows = terminal.getScrollBuffer().filter((line) => line.startsWith("message "));
					expect(rows.map((line) => line.trimEnd())).toEqual(messages);
					return { status: "complete", content: prompt };
				});
				await handleOpenExternalEditor.call(context);
				await terminal.waitForRender(renderer);
				expect(terminal.getViewport().join("\n")).toContain(prompt);
				expect(terminal.getScrollBuffer()).toHaveLength(terminal.rows);
			}
			messages[10] = "corrected offscreen row";
			launch.mockImplementationOnce(async () => {
				await terminal.flush();
				const rows = terminal.getScrollBuffer().map((line) => line.trimEnd());
				expect(rows.filter((line) => line === "message 0")).toHaveLength(1);
				expect(rows).toContain("corrected offscreen row");
				expect(terminal.writes.join("")).not.toContain("\x1b[3J");
				return { status: "complete", content: "third edit" };
			});
			await handleOpenExternalEditor.call(context);
			await terminal.waitForRender(renderer);
			expect(terminal.getViewport().join("\n")).toContain("third edit");
		} finally {
			ui.stop({ preserveScreen: true });
		}
	});
});

describe("InteractiveMode right-click paste", () => {
	it("feeds clipboard text to the focused component as a bracketed paste", async () => {
		clipboardMocks.readClipboardText.mockResolvedValue("clipboard text");
		const handleInput = vi.fn<(data: string) => void>();
		const target = { render: () => [], invalidate: () => {}, handleInput } satisfies Component;
		const requestRender = vi.fn();
		const context = {
			session: { workingSessionGate: new WorkingSessionGate() },
			_handleRightClickPaste: Reflect.get(InteractiveMode.prototype, "_handleRightClickPaste"),
			renderer: { getFocusedComponent: () => target },
			ui: { requestRender },
		};
		const prototype = InteractiveMode.prototype as unknown as {
			handleRightClickPaste(this: typeof context): Promise<void>;
		};

		await prototype.handleRightClickPaste.call(context);

		expect(handleInput).toHaveBeenCalledWith("\x1b[200~clipboard text\x1b[201~");
		expect(requestRender).toHaveBeenCalledOnce();
	});
});

describe("InteractiveMode extension statuses", () => {
	it("requests a render only when a footer status changes", () => {
		const footerDataProvider = new FooterDataProvider(process.cwd());
		const requestRender = vi.fn();
		const context = { footerDataProvider, ui: { requestRender } };
		const { setExtensionStatus } = InteractiveMode.prototype as unknown as {
			setExtensionStatus(this: typeof context, key: string, text: string | undefined): void;
		};
		try {
			setExtensionStatus.call(context, "progress", undefined);
			expect(requestRender).not.toHaveBeenCalled();

			setExtensionStatus.call(context, "progress", "Working");
			setExtensionStatus.call(context, "progress", "Working");
			expect(requestRender).toHaveBeenCalledOnce();
			expect(footerDataProvider.getExtensionStatuses().get("progress")).toBe("Working");

			setExtensionStatus.call(context, "progress", "Done");
			expect(requestRender).toHaveBeenCalledTimes(2);
			expect(footerDataProvider.getExtensionStatuses().get("progress")).toBe("Done");

			setExtensionStatus.call(context, "progress", undefined);
			setExtensionStatus.call(context, "progress", undefined);
			expect(requestRender).toHaveBeenCalledTimes(3);
			expect(footerDataProvider.getExtensionStatuses().has("progress")).toBe(false);
		} finally {
			footerDataProvider.dispose();
		}
	});
});

type CopyCommandContext = {
	session: { getLastAssistantText: () => string | undefined };
	ui: ReturnType<typeof createInteractiveTui>;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
};

type CopyCommandOptions = { flashConfirmation?: boolean; preferSelection?: boolean };

type CopyCommandPrototype = {
	handleCopyCommand(this: CopyCommandContext, options?: CopyCommandOptions): Promise<void>;
};

const copyCommandPrototype = InteractiveMode.prototype as unknown as CopyCommandPrototype;

describe("InteractiveMode copy confirmation", () => {
	beforeEach(() => {
		clipboardMocks.copyToClipboard.mockReset();
		clipboardMocks.copyToClipboard.mockResolvedValue(undefined);
	});

	it("copies an active fullscreen selection when copy-on-select is disabled", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			fullscreenCopyOnSelect: false,
		});
		const getLastAssistantText = vi.fn(() => "assistant response");
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText },
			ui,
			showStatus,
			showError,
		};
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));

		ui.start();
		try {
			await terminal.waitForRender(ui);
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender(ui);
			clipboardMocks.copyToClipboard.mockClear();

			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender(ui);

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledOnce();
			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("alpha\nbeta");
			expect(getLastAssistantText).not.toHaveBeenCalled();
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("copies the last assistant message with an active fullscreen selection when copy-on-select is enabled", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const getLastAssistantText = vi.fn(() => "assistant response");
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText },
			ui,
			showStatus,
			showError,
		};
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));

		ui.start();
		try {
			await terminal.waitForRender(ui);
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender(ui);
			clipboardMocks.copyToClipboard.mockClear();

			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender(ui);

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledOnce();
			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("assistant response");
			expect(getLastAssistantText).toHaveBeenCalledOnce();
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("flashes Copied! for the copy shortcut in fullscreen mode", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText: () => "assistant response" },
			ui,
			showStatus,
			showError,
		};

		ui.start();
		try {
			await terminal.waitForRender(ui);
			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender(ui);

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("assistant response");
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("keeps the status-line confirmation for the copy shortcut in regular mode", async () => {
		const ui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: new RecordingTerminal(),
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText: () => "assistant response" },
			ui,
			showStatus,
			showError,
		};

		await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });

		expect(showStatus).toHaveBeenCalledWith("Copied last agent message to clipboard");
		expect(showError).not.toHaveBeenCalled();
	});
});

type RenderSessionEntriesContext = {
	renderer: ReturnType<typeof createInteractiveTui>;
	renderSessionItems: (items: unknown[]) => void;
};

describe("InteractiveMode transcript rebuild", () => {
	it("drops the fullscreen selection when session entries are re-rendered", async () => {
		// Regression test for #9311: selection coordinates survived session switches.
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			fullscreenCopyOnSelect: false,
		});
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		const context: RenderSessionEntriesContext = { renderer: ui, renderSessionItems: vi.fn() };
		const { renderSessionEntries } = InteractiveMode.prototype as unknown as {
			renderSessionEntries(this: RenderSessionEntriesContext, entries: unknown[]): void;
		};

		ui.start();
		try {
			await terminal.waitForRender(ui);
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender(ui);
			expect(ui.hasActiveSelection()).toBe(true);

			renderSessionEntries.call(context, []);

			expect(ui.hasActiveSelection()).toBe(false);
		} finally {
			ui.stop();
		}
	});
});

type StatusEditor = {
	embedWorkingStatus: boolean;
	setWorkingStatusIndicator: (indicator: StatusIndicator | undefined) => void;
};

type ClearStatusContext = {
	activeStatusIndicator: { kind: StatusIndicatorKind; dispose: () => void; renderTarget?: StatusEditor } | undefined;
	statusContainer: Container;
	defaultEditor: StatusEditor;
	editor: Partial<StatusEditor>;
	options: { tuiMode?: TuiMode };
	ui: { getClearOnShrink: () => boolean };
	idleStatus: Component;
	setEditorWorkingStatusIndicator(indicator: StatusIndicator | undefined): boolean;
};

type InteractiveModePrototype = {
	showStatusIndicator(this: ClearStatusContext, indicator: StatusIndicator): void;
	clearStatusIndicator(this: ClearStatusContext, kind?: StatusIndicatorKind): void;
	setEditorWorkingStatusIndicator(this: ClearStatusContext, indicator: StatusIndicator | undefined): boolean;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

describe("clear-on-shrink status spacing", () => {
	it.each([true, false])("routes every status through the editor opt-in (%s)", (embedWorkingStatus) => {
		initTheme("dark");
		const tui = { requestRender: vi.fn() } as unknown as TUI;
		const editor: StatusEditor = { embedWorkingStatus, setWorkingStatusIndicator: vi.fn() };
		const context: ClearStatusContext = {
			activeStatusIndicator: undefined,
			statusContainer: new Container(),
			defaultEditor: { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() },
			editor,
			options: { tuiMode: "regular" },
			ui: { getClearOnShrink: () => true },
			idleStatus: new Text("", 0, 0),
			setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
		};
		const indicators = [
			new WorkingStatusIndicator(tui, "Working"),
			new CompactionStatusIndicator(tui, "manual"),
			new CompactionStatusIndicator(tui, "threshold"),
			new CompactionStatusIndicator(tui, "overflow"),
			new BranchSummaryStatusIndicator(tui),
			new RetryStatusIndicator(tui, 1, 3, 1000),
		];
		try {
			for (const indicator of indicators) {
				interactiveModePrototype.showStatusIndicator.call(context, indicator);
				expect(context.activeStatusIndicator).toBe(indicator);
				expect(indicator.renderTarget).toBe(embedWorkingStatus ? editor : undefined);
				if (embedWorkingStatus) {
					expect(editor.setWorkingStatusIndicator).toHaveBeenLastCalledWith(indicator);
					expect(context.statusContainer.children).toHaveLength(0);
				} else {
					expect(context.statusContainer.children).toEqual([indicator]);
				}
			}
		} finally {
			for (const indicator of indicators) indicator.dispose();
		}
	});

	it.each<StatusIndicatorKind>(["working", "compaction", "branchSummary", "retry"])(
		"does not reserve separate status height for an embedded %s indicator",
		(kind) => {
			const dispose = vi.fn();
			const editor: StatusEditor = { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() };
			const context: ClearStatusContext = {
				activeStatusIndicator: { kind, dispose, renderTarget: editor },
				statusContainer: new Container(),
				defaultEditor: editor,
				editor,
				options: { tuiMode: "regular" },
				ui: { getClearOnShrink: () => true },
				idleStatus: new Text("", 0, 0),
				setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
			};

			interactiveModePrototype.clearStatusIndicator.call(context);

			expect(dispose).toHaveBeenCalledOnce();
			expect(editor.setWorkingStatusIndicator).toHaveBeenCalledWith(undefined);
			expect(context.statusContainer.children).toHaveLength(0);
		},
	);

	it("uses the standalone row for a custom editor that has not opted in", () => {
		for (const [tuiMode, expectedChildren] of [
			["regular", 1],
			["fullscreen", 0],
		] as const) {
			const defaultEditor: StatusEditor = { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() };
			const customEditor = { embedWorkingStatus: false, setWorkingStatusIndicator: vi.fn() };
			const context: ClearStatusContext = {
				activeStatusIndicator: { kind: "working", dispose: vi.fn() },
				statusContainer: new Container(),
				defaultEditor,
				editor: customEditor,
				options: { tuiMode },
				ui: { getClearOnShrink: () => true },
				idleStatus: new Text("", 0, 0),
				setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
			};

			interactiveModePrototype.clearStatusIndicator.call(context);

			expect(defaultEditor.setWorkingStatusIndicator).toHaveBeenCalledWith(undefined);
			expect(customEditor.setWorkingStatusIndicator).not.toHaveBeenCalled();
			expect(context.statusContainer.children).toHaveLength(expectedChildren);
		}
	});
});
