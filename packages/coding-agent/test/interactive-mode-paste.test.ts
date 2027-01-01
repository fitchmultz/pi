import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Editor,
	type EditorComponent,
	getKeybindings,
	setKeybindings,
	type TUI,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { EditorFactory } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme, type Theme } from "../src/core/theme/theme.ts";
import { getEditorTheme } from "../src/core/theme/widgets.ts";
import { WorkingSessionGate } from "../src/core/working-session.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createHarness } from "./suite/harness.ts";

// Pastes over 10 lines collapse into a marker whose content only the receiving editor can expand.
const COLLAPSED_PASTE_LINE_COUNT = 12;

function pastedText(label: string): string {
	return Array.from({ length: COLLAPSED_PASTE_LINE_COUNT }, (_, i) => `${label} ${i + 1}`).join("\n");
}

function paste(editor: EditorComponent, text: string): void {
	editor.handleInput(`\x1b[200~${text}\x1b[201~`);
	// Without a collapsed marker, the transition under test would copy plain text and prove nothing.
	expect(editor.getText()).not.toBe(text);
}

function submit(editor: EditorComponent): string | undefined {
	let submitted: string | undefined;
	editor.onSubmit = (text) => {
		submitted = text;
	};
	editor.handleInput("\r");
	return submitted;
}

type CustomUiFactory = (
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: string) => void,
) => Component | Promise<Component>;

// Regression tests for #9809.
describe("InteractiveMode keeps collapsed paste content when it moves a draft", () => {
	let keybindings: KeybindingsManager;
	let previousKeybindings: ReturnType<typeof getKeybindings>;
	let ui: TUI;

	beforeAll(() => initTheme("dark"));
	beforeEach(() => {
		previousKeybindings = getKeybindings();
		keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		ui = new TuiMainScreen(new VirtualTerminal());
	});
	afterEach(() => setKeybindings(previousKeybindings));

	test("between the default and a replacement editor", () => {
		const defaultEditor = new CustomEditor(ui, getEditorTheme(), keybindings);
		const editor: EditorComponent = defaultEditor;
		const host = {
			ui,
			keybindings,
			defaultEditor,
			editor,
			editorContainer: new Container(),
			extensionDialogs: [],
			disposeActiveSelector() {},
		};
		const setCustomEditorComponent = Reflect.get(InteractiveMode.prototype, "setCustomEditorComponent") as (
			this: typeof host,
			factory: EditorFactory | undefined,
		) => void;

		const intoReplacement = pastedText("into replacement");
		paste(host.editor, intoReplacement);
		setCustomEditorComponent.call(host, (tui, theme) => new Editor(tui, theme));
		expect(submit(host.editor)).toBe(intoReplacement);

		const backToDefault = pastedText("back to default");
		paste(host.editor, backToDefault);
		setCustomEditorComponent.call(host, undefined);
		expect(submit(host.editor)).toBe(backToDefault);
	});

	describe("around non-overlay custom UI", () => {
		function createHost() {
			return {
				ui,
				keybindings,
				session: {
					workingSessionGate: new WorkingSessionGate(),
					extensionRunner: { uiSignal: new AbortController().signal },
				},
				editor: new Editor(ui, getEditorTheme()),
				editorContainer: new Container(),
				extensionDialogs: [],
				programStatus: { setBlocked() {} },
				disposeActiveSelector() {},
				pushExtensionDialog: Reflect.get(InteractiveMode.prototype, "pushExtensionDialog"),
				removeExtensionDialog: Reflect.get(InteractiveMode.prototype, "removeExtensionDialog"),
				showTopExtensionDialog: Reflect.get(InteractiveMode.prototype, "showTopExtensionDialog"),
			};
		}
		const showExtensionCustom = Reflect.get(InteractiveMode.prototype, "showExtensionCustom") as (
			this: ReturnType<typeof createHost>,
			factory: CustomUiFactory,
		) => Promise<string>;

		test("after it closes", async () => {
			const host = createHost();
			const draft = pastedText("draft");
			paste(host.editor, draft);
			const component: Component = { render: () => [], invalidate() {} };
			let close = (_result: string): void => {
				throw new Error("custom UI factory was not called");
			};

			const shown = showExtensionCustom.call(host, (_tui, _theme, _keybindings, done) => {
				close = done;
				return component;
			});
			await vi.waitFor(() => expect(host.editorContainer.children[0]).toBe(component));
			close("closed");
			await shown;

			expect(submit(host.editor)).toBe(draft);
		});

		test("after it fails to open", async () => {
			const host = createHost();
			const draft = pastedText("draft");
			paste(host.editor, draft);

			const shown = showExtensionCustom.call(host, async () => {
				throw new Error("factory failed");
			});
			await expect(shown).rejects.toThrow("factory failed");

			expect(submit(host.editor)).toBe(draft);
		});
	});

	test.each(["edit", "clear"])("queued prompts and background completions during %s", async (action) => {
		const h = await createHarness();
		const { session } = h;
		const streaming = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		h.setResponses([
			async () => {
				streaming.resolve();
				await release.promise;
				return fauxAssistantMessage("waiting");
			},
			fauxAssistantMessage("received completion"),
			fauxAssistantMessage("received follow-up"),
		]);
		const prompt = session.prompt("launch");
		try {
			await streaming.promise;
			await session.sendCustomMessage(
				{ customType: "agent-completion", content: "result", display: true },
				{ deliverAs: "steer", triggerTurn: true },
			);
			await session.steer("queued steer");
			await session.followUp("queued follow-up");
			await session.sendCustomMessage(
				{ customType: "finished", content: "notice", display: true, followUpKey: "job" },
				{ deliverAs: "followUp" },
			);
			if (action === "edit") {
				const editor = new Editor(ui, getEditorTheme());
				const host = Object.assign(Object.create(InteractiveMode.prototype), {
					runtimeHost: { session },
					editor,
					compactionQueuedMessages: [],
					editorSubmissions: new Set(),
					updatePendingMessagesDisplay() {},
					showStatus() {},
				}) as { handleDequeue(): void };
				const draft = pastedText("draft");
				paste(editor, draft);
				host.handleDequeue();
				expect(submit(editor)).toBe(`queued steer\n\nqueued follow-up\n\n${draft}`);
				expect(session.agent.getQueuedMessages().followUp).toMatchObject([{ followUpKey: "job" }]);
			} else {
				expect(session.clearQueue()).toEqual({ steering: ["queued steer"], followUp: ["queued follow-up"] });
			}
			release.resolve();
			await prompt;
			expect(session.messages.flatMap((message) => (message.role === "custom" ? [message.customType] : []))).toEqual(
				action === "edit" ? ["agent-completion", "finished"] : [],
			);
		} finally {
			release.resolve();
			await prompt;
			h.cleanup();
		}
	});
});
