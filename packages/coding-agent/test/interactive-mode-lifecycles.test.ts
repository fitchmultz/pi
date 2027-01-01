import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AuthPrompt,
	fauxAssistantMessage,
	type ImageContent,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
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
import { createHarness, getMessageText, type HarnessOptions } from "./suite/harness.ts";
import { createTestInteractiveView, getInteractiveModeRenderer } from "./suite/ui-harness.ts";

const DEQUEUE = "\x1b[1;3A";
const FOLLOW_UP = process.platform === "win32" ? "\x11" : "\x1b[13;3u";
const DRAFT_IMAGE: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVQoz2N0L7jAQApgIkn1qIZRDUNKAwDeJQGn1vqIpgAAAABJRU5ErkJggg==",
};

async function startForeground(harness: Awaited<ReturnType<typeof createHarness>>) {
	const started = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	harness.setResponses([
		async () => {
			started.resolve(undefined);
			await release.promise;
			return fauxAssistantMessage("foreground complete");
		},
		fauxAssistantMessage("queued response"),
	]);
	const run = harness.session.prompt("original turn");
	await Promise.race([started.promise, run]);
	expect(harness.session.isStreaming).toBe(true);
	return { run, release };
}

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

	it.each([
		{ name: "Enter", key: "\r", newer: false },
		{ name: "Alt+Enter", key: FOLLOW_UP, newer: false },
		{ name: "Enter", key: "\r", newer: true },
		{ name: "Alt+Enter", key: FOLLOW_UP, newer: true },
	])("recovers a $name rejection with media (newer draft: $newer)", async ({ key, newer }) => {
		const inputStarted = Promise.withResolvers<undefined>();
		const releaseInput = Promise.withResolvers<undefined>();
		const caption = "send this diagram";
		const { harness, view } = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.source === "interactive" && event.text === caption) {
							inputStarted.resolve(undefined);
							await releaseInput.promise;
						}
					});
				},
			],
		});
		const { session } = harness;
		const model = harness.getModel();
		const { provider } = model;
		const start = await startForeground(harness);
		try {
			await session.steer(caption, [DRAFT_IMAGE], { source: "rpc" });
			view.defaultEditor.handleInput(DEQUEUE);
			view.defaultEditor.handleInput(key);
			await Promise.race([inputStarted.promise, start.run]);
			if (newer) {
				view.defaultEditor.setText("newer draft");
			}
			session.modelRuntime.unregisterProvider(provider);
			await session.modelRuntime.logout(provider);
			start.release.resolve(undefined);
			await start.run;
			releaseInput.resolve(undefined);
			const transcript = () => stripAnsi(view.chatContainer.render(120).join("\n"));
			await vi.waitFor(() => expect(transcript()).toContain(`No API key found for ${provider}`));
			expect(view.defaultEditor.getText()).toContain(newer ? "newer draft" : caption);
			expect(view.defaultEditor.getText().includes(caption)).toBe(!newer);
			expect(session.getQueuedUserPrompts()).toEqual({ steering: [], followUp: [] });
			view.defaultEditor.handleInput(DEQUEUE);
			expect(view.defaultEditor.getText()).toContain(caption);
			expect(view.defaultEditor.getText().includes("newer draft")).toBe(newer);

			session.modelRuntime.registerProvider(provider, {
				baseUrl: model.baseUrl,
				api: model.api,
				apiKey: "faux-key",
				models: [model],
			});
			const retry = await startForeground(harness);
			try {
				view.defaultEditor.handleInput(key);
				await vi.waitFor(() => {
					const { steering, followUp } = session.getQueuedUserPrompts();
					expect([...steering, ...followUp]).toEqual([
						{
							text: newer ? `${caption}\n\nnewer draft` : caption,
							images: [DRAFT_IMAGE],
							origin: { kind: "human" },
						},
					]);
				});
			} finally {
				retry.release.resolve(undefined);
				await retry.run;
			}
		} finally {
			start.release.resolve(undefined);
			releaseInput.resolve(undefined);
			await start.run;
		}
	});

	it("Escape restores both pending lanes and media before either input hook completes", async () => {
		const inputs = [
			{ caption: "pending steering", key: "\r", reached: Promise.withResolvers<undefined>() },
			{ caption: "pending follow-up", key: FOLLOW_UP, reached: Promise.withResolvers<undefined>() },
		];
		const release = Promise.withResolvers<undefined>();
		const { harness, view } = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", async ({ source, text }) => {
						const input = inputs.find(({ caption }) => caption === text);
						if (source === "interactive" && input !== undefined) {
							input.reached.resolve(undefined);
							await release.promise;
						}
					});
				},
			],
		});
		const { session } = harness;
		const active = await startForeground(harness);
		try {
			for (const { caption, key, reached } of inputs) {
				await session.steer(caption, [DRAFT_IMAGE], { source: "rpc" });
				view.defaultEditor.handleInput(DEQUEUE);
				view.defaultEditor.handleInput(key);
				await Promise.race([reached.promise, active.run]);
			}
			await session.steer("accepted steering", undefined, { source: "rpc" });
			await session.followUp("accepted follow-up", undefined, { source: "rpc" });
			view.defaultEditor.setText("newer draft");
			view.defaultEditor.handleInput("\x1b");
			const restored = view.defaultEditor.getText();
			const labels = view.defaultEditor.atomicMarkers;
			expect(labels).toHaveLength(2);
			expect(restored.match(/(?:accepted|pending) (?:steering|follow-up)|newer draft/g)).toEqual([
				"accepted steering",
				"pending steering",
				"accepted follow-up",
				"pending follow-up",
				"newer draft",
			]);
			active.release.resolve(undefined);
			await active.run;
			release.resolve(undefined);
			await session.waitForSettled();
			expect(view.defaultEditor.getText()).toBe(restored);
			expect(stripAnsi(view.chatContainer.render(120).join("\n"))).not.toContain(
				"Prompt was cancelled before submission",
			);
			expect(harness.faux.state.callCount).toBe(1);

			const retry = await startForeground(harness);
			try {
				view.defaultEditor.handleInput(FOLLOW_UP);
				await vi.waitFor(() => {
					const followUps = session.getQueuedUserPrompts().followUp;
					expect(followUps).toHaveLength(1);
					expect(followUps[0]?.text).toContain("newer draft");
					expect(followUps[0]?.images).toEqual([DRAFT_IMAGE, DRAFT_IMAGE]);
				});
			} finally {
				retry.release.resolve(undefined);
				await retry.run;
			}
		} finally {
			active.release.resolve(undefined);
			release.resolve(undefined);
			await active.run;
		}
	});

	it.each([
		["Enter", "\r"],
		["Alt+Enter", FOLLOW_UP],
	])("does not recover a %s draft after a queue listener fails after acceptance", async (_name, key) => {
		const { harness, view } = await setup();
		const { session } = harness;
		const active = await startForeground(harness);
		const caption = "already accepted draft";
		await session.steer(caption, [DRAFT_IMAGE], { source: "rpc" });
		view.defaultEditor.handleInput(DEQUEUE);
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "queue_update" && [...event.steering, ...event.followUp].includes(caption)) {
				throw new Error("queue subscriber failed");
			}
		});
		try {
			view.defaultEditor.handleInput(key);
			const transcript = () => stripAnsi(view.chatContainer.render(120).join("\n"));
			await vi.waitFor(() => expect(transcript()).toContain("queue subscriber failed"));
			expect(view.defaultEditor.getText()).toBe("");
			const { steering, followUp } = session.getQueuedUserPrompts();
			expect([...steering, ...followUp]).toEqual([
				{ text: caption, images: [DRAFT_IMAGE], origin: { kind: "human" } },
			]);
		} finally {
			unsubscribe();
			active.release.resolve(undefined);
			await active.run;
		}
		expect(harness.faux.state.callCount).toBe(2);
	});

	it.each([
		["Enter", "\r"],
		["Alt+Enter", FOLLOW_UP],
	])("does not offer to replay an extension command already running after %s", async (_name, key) => {
		const invoked = Promise.withResolvers<undefined>();
		const finish = Promise.withResolvers<undefined>();
		const { harness, view } = await setup({
			extensionFactories: [
				(pi) =>
					pi.registerCommand("started-command", {
						handler: async () => {
							invoked.resolve(undefined);
							await finish.promise;
						},
					}),
			],
		});
		const active = await startForeground(harness);
		try {
			view.defaultEditor.setText("/started-command argument");
			view.defaultEditor.handleInput(key);
			await Promise.race([invoked.promise, active.run]);
			view.defaultEditor.handleInput("\x1b");
			expect(view.defaultEditor.getText()).toBe("");
		} finally {
			finish.resolve(undefined);
			active.release.resolve(undefined);
			await active.run;
			await harness.session.waitForSettled();
		}
	});

	it("queues Alt+Enter on the active run during auto-compaction, after steering and in follow-up order", async () => {
		const compacting = Promise.withResolvers<undefined>();
		const compacted = Promise.withResolvers<undefined>();
		const { harness, view } = await setup({
			tools: [],
			models: [{ id: "faux-1", contextWindow: 3_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 600, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compacting.resolve(undefined);
						await compacted.promise;
						return {
							compaction: {
								summary: "summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		const replies: string[] = [];
		const receive = (context: TranscriptContext) => {
			replies.push(getMessageText(context.messages.findLast((message) => message.role === "user")));
			return fauxAssistantMessage("received");
		};
		harness.setResponses([
			fauxAssistantMessage("earlier response"),
			fauxAssistantMessage("response triggering compaction"),
			receive,
			receive,
			receive,
		]);
		const { session } = harness;
		await session.prompt(`earlier turn ${"x".repeat(4_800)}`);
		const run = session.prompt(`trigger compaction ${"y".repeat(4_400)}`);
		try {
			await Promise.race([compacting.promise, run]);
			expect(session.isStreaming).toBe(true);
			expect(session.isCompacting).toBe(true);
			const followUp = process.platform === "win32" ? "\x11" : "\x1b[13;3u";
			for (const caption of ["first follow-up", "second follow-up"]) {
				view.defaultEditor.setText(caption);
				view.defaultEditor.handleInput(followUp);
				await vi.waitFor(() => expect(session.getFollowUpMessages()).toContain(caption));
			}
			view.defaultEditor.setText("steer first");
			view.defaultEditor.handleInput("\r");
			await vi.waitFor(() => expect(session.getSteeringMessages()).toEqual(["steer first"]));
		} finally {
			compacted.resolve(undefined);
			await run;
		}
		expect(replies).toEqual(["steer first", "first follow-up", "second follow-up"]);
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
