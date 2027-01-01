import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthPrompt, MediaContent } from "@earendil-works/pi-ai";
import { Container, setKeybindings, Text, TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { ArminComponent } from "../src/modes/interactive/components/armin.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { LoginDialogComponent } from "../src/modes/interactive/components/login-dialog.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { holdSettingsLock } from "./settings-lock-support.ts";
import { createHarness, type HarnessOptions } from "./suite/harness.ts";
import { createTestInteractiveView, getInteractiveModeRenderer } from "./suite/ui-harness.ts";

async function setup(options: HarnessOptions = {}) {
	const harness = await createHarness(options);
	onTestFinished(() => harness.cleanup());
	const { view } = await createTestInteractiveView(harness);
	const mode: unknown = view;
	if (!(mode instanceof InteractiveMode)) {
		throw new Error("Expected InteractiveMode instance");
	}
	return { harness, view, mode };
}

describe("interactive lifecycle", () => {
	it("keeps Escape with the latest active operation and clears overrides when rebinding", async () => {
		const { harness, view, mode } = await setup();
		const handleEvent = "handleEvent";
		const renderCurrentSessionState = "renderCurrentSessionState";
		const event = (value: AgentSessionEvent) => mode[handleEvent](value);
		const abortCompaction = vi.spyOn(harness.session, "abortCompaction");
		const abortRetry = vi.spyOn(harness.session, "abortRetry");
		const abortBash = vi.spyOn(harness.session, "abortBash");

		await event({ type: "compaction_start", reason: "threshold" });
		await event({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 10000, errorMessage: "retry" });
		await event({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: true });
		view.defaultEditor.onEscape?.();
		expect(abortRetry).toHaveBeenCalledOnce();
		expect(abortCompaction).not.toHaveBeenCalled();

		await event({ type: "compaction_start", reason: "threshold" });
		await event({ type: "agent_start" });
		view.defaultEditor.onEscape?.();
		expect(abortCompaction).toHaveBeenCalledOnce();
		expect(abortRetry).toHaveBeenCalledOnce();

		mode[renderCurrentSessionState]();
		vi.spyOn(harness.session, "isBashRunning", "get").mockReturnValue(true);
		view.defaultEditor.onEscape?.();
		expect(abortBash).toHaveBeenCalledOnce();
		expect(abortCompaction).toHaveBeenCalledOnce();
	});

	it.each(["follow-up", "compacting command"])("restores rejected %s text and attachment markers", async (kind) => {
		const { harness, view, mode } = await setup({
			extensionFactories: [(pi) => pi.registerCommand("run", { handler: async () => {} })],
		});
		const media: MediaContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const prompt = { text: kind === "follow-up" ? "follow-up draft" : "/run with attachment", images: [media] };
		const prependPromptsToEditor = "prependPromptsToEditor";
		mode[prependPromptsToEditor]([prompt]);
		const text = view.defaultEditor.getText();
		const markers = view.defaultEditor.atomicMarkers;
		const showError = vi.spyOn(mode, "showError");
		const streaming = vi.spyOn(harness.session, "isStreaming", "get").mockReturnValue(kind === "follow-up");
		const compacting = vi
			.spyOn(harness.session, "isCompacting", "get")
			.mockReturnValue(kind === "compacting command");
		const send = vi.spyOn(harness.session, "prompt").mockRejectedValueOnce(new Error("submission rejected"));

		const followUp = process.platform === "win32" ? "\x11" : "\x1b[13;3u";
		const submit = kind === "follow-up" ? followUp : "\r";
		view.defaultEditor.handleInput(submit);
		await vi.waitFor(() => expect(showError).toHaveBeenCalledWith(expect.stringContaining("submission rejected")));
		expect(view.defaultEditor.getText()).toBe(text);
		expect(view.defaultEditor.atomicMarkers).toEqual(markers);

		send.mockResolvedValue(undefined);
		streaming.mockReturnValue(true);
		compacting.mockReturnValue(false);
		view.defaultEditor.handleInput(followUp);
		await vi.waitFor(() =>
			expect(send).toHaveBeenLastCalledWith(prompt.text, { streamingBehavior: "followUp", images: [media] }),
		);
	});

	it("leaves newer editor input alone when a follow-up rejects", async () => {
		const { harness, view, mode } = await setup();
		vi.spyOn(harness.session, "isStreaming", "get").mockReturnValue(true);
		const send = Promise.withResolvers<undefined>();
		vi.spyOn(harness.session, "prompt").mockReturnValueOnce(send.promise);
		view.defaultEditor.setText("old draft");
		const handleFollowUp = "handleFollowUp";
		const submission = mode[handleFollowUp]();
		view.defaultEditor.setText("new draft");
		send.reject(new Error("submission rejected"));
		await submission;
		expect(view.defaultEditor.getText()).toBe("new draft");
	});

	it("unrefs Armin's animation and disposes non-preserved rows once on transcript rebuild", async () => {
		const { mode, view, harness } = await setup();
		const interval = vi.spyOn(globalThis, "setInterval");
		const renderer = getInteractiveModeRenderer(mode);
		const mascot = new ArminComponent(renderer);
		onTestFinished(() => mascot.dispose());
		const result = interval.mock.results.at(-1);
		expect(result?.type === "return" && !result.value.hasRef()).toBe(true);
		const disposeArmin = vi.spyOn(mascot, "dispose");
		const output = Object.assign(new Text("live tool"), { dispose: vi.fn<() => void>() });
		const tool = new ToolExecutionComponent("tool", "id", {}, {}, { renderCall: () => output }, renderer, ".");
		const group = new Container();
		group.addChild(mascot);
		group.addChild(tool);
		view.chatContainer.addChild(group);
		const pendingTools = "pendingTools";
		const rebuildChatFromMessages = "rebuildChatFromMessages";
		const pending = mode[pendingTools];
		pending.set("id", tool);

		mode[rebuildChatFromMessages]();
		expect(disposeArmin).toHaveBeenCalledOnce();
		expect(output.dispose).not.toHaveBeenCalled();

		pending.clear();
		view.chatContainer.addChild(tool);
		harness.sessionManager.appendMessage({ role: "user", content: "rebuild transcript", timestamp: 0 });
		mode[rebuildChatFromMessages]();
		expect(output.dispose).toHaveBeenCalledOnce();
	});

	it("logs failing renderer cleanup and continues rendering and disposing sibling rows", async () => {
		const { mode, view, harness } = await setup();
		vi.stubEnv("PI_CODING_AGENT_DIR", harness.tempDir);
		const throwingRow = (message: string) =>
			Object.assign(new Text("extension output"), {
				dispose() {
					throw new Error(message);
				},
			});
		let row: Text | undefined = throwingRow("replacement cleanup failed");
		const message = new CustomMessageComponent(
			{ role: "custom", customType: "cleanup-test", content: "fallback text", display: true, timestamp: 0 },
			() => row,
		);

		row = undefined;
		message.setExpanded(true);
		expect(stripAnsi(message.render(80).join("\n"))).toContain("fallback text");

		row = throwingRow("transcript cleanup failed");
		message.setExpanded(false);
		const disposeSibling = vi.fn<() => void>();
		view.chatContainer.addChild(message);
		view.chatContainer.addChild(Object.assign(new Text("later row"), { dispose: disposeSibling }));
		harness.sessionManager.appendMessage({ role: "user", content: "refreshed transcript", timestamp: 0 });

		const rebuildChatFromMessages = "rebuildChatFromMessages";
		mode[rebuildChatFromMessages]();

		expect(disposeSibling).toHaveBeenCalledOnce();
		expect(stripAnsi(view.chatContainer.render(80).join("\n"))).toContain("refreshed transcript");
		const log = readFileSync(join(harness.tempDir, "pi-renderer-errors.log"), "utf8");
		expect(log).toContain("replacement cleanup failed");
		expect(log).toContain("transcript cleanup failed");
	});

	it.each(["second", ""])("returns the chosen auth ID %j even when labels are identical", async (id) => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		const tui = new TuiMainScreen(new VirtualTerminal(80, 40));
		const dialog = new LoginDialogComponent(tui, "provider", () => {});
		const editorContainer = new Container();
		const context = { editorContainer, ui: { setFocus: (_component: unknown) => {}, requestRender: () => {} } };
		const showAuthSelect: unknown = Reflect.get(InteractiveMode.prototype, "showAuthSelect");
		if (typeof showAuthSelect !== "function") {
			throw new Error("Expected auth selector handler");
		}
		const prompt: AuthPrompt = {
			type: "select",
			message: "Choose account",
			options: [
				{ label: "Same", id: "first" },
				{ label: "Same", id },
			],
		};
		const result: unknown = Reflect.apply(showAuthSelect, context, [dialog, prompt, "provider"]);
		expect(result).toBeInstanceOf(Promise);
		const selector = editorContainer.children[0];
		if (!(selector instanceof ExtensionSelectorComponent)) {
			throw new Error("Expected auth option selector");
		}
		selector.handleInput("\x1b[B");
		selector.handleInput("\r");
		await expect(result).resolves.toBe(id);
		expect(editorContainer.children[0]).toBe(dialog);
	});

	// PIF-492
	it("returns to the previous selector on Escape while first-use ChatGPT sign-in waits for settings", async () => {
		const { mode, view, harness } = await setup();
		const fileSettings = SettingsManager.create(harness.tempDir, harness.tempDir);
		const getDeviceId = vi
			.spyOn(harness.settingsManager, "getOrCreateDeviceIdAsync")
			.mockImplementation((signal) => fileSettings.getOrCreateDeviceIdAsync(signal));
		const showError = vi.spyOn(mode, "showError");
		const onBack = vi.fn<() => void>();
		const release = holdSettingsLock(join(harness.tempDir, "settings.json"));
		const showLoginDialog = "showLoginDialog";
		const login = mode[showLoginDialog]("openai", "OpenAI", onBack);
		const dialog = view.editorContainer.children[0];
		try {
			expect(dialog).toBeInstanceOf(LoginDialogComponent);
			await vi.waitFor(() => expect(getDeviceId).toHaveBeenCalledOnce());
		} finally {
			if (dialog instanceof LoginDialogComponent) {
				dialog.handleInput("\x1b");
			}
			await login.finally(release);
		}
		expect(onBack).toHaveBeenCalledOnce();
		expect(showError).not.toHaveBeenCalled();
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		expect(await fileSettings.flushWrites()).toEqual([]);
	});
});
