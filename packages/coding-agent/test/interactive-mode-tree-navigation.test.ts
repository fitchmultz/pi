import { Container } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import type { StatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import type { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

const busyMessage = "Wait for the current compaction or tree navigation to finish before navigating the session tree.";

function createTreeUI() {
	const sessionManager = SessionManager.inMemory();
	const targetId = sessionManager.appendMessage(userMsg("first"));
	sessionManager.appendMessage(assistantMsg("reply"));
	let selector: TreeSelectorComponent | undefined;
	const onEscape = vi.fn();
	const ui = {
		sessionManager,
		settingsManager: SettingsManager.inMemory(),
		session: {
			isStreaming: false,
			isCompacting: false,
			abort: vi.fn(async () => {
				ui.session.isStreaming = false;
			}),
			abortBranchSummary: vi.fn(),
			navigateTree: vi.fn(async (): Promise<{ cancelled: boolean; editorText?: string }> => {
				if (ui.session.isCompacting) throw new Error(busyMessage);
				return { cancelled: false };
			}),
		},
		defaultEditor: { onEscape },
		escapeOverrides: new Map<string, () => void>(),
		setEscapeOverride: Reflect.get(InteractiveMode.prototype, "setEscapeOverride"),
		editor: { getText: () => "", setText: vi.fn() },
		chatContainer: new Container(),
		isInitialized: true,
		footer: { invalidate: vi.fn() },
		ui: { terminal: { rows: 24, setProgress: vi.fn() }, requestRender: vi.fn() },
		showSelector: (
			create: (done: () => void) => { component: TreeSelectorComponent; focus: TreeSelectorComponent },
		) => {
			selector = create(vi.fn()).component;
		},
		showExtensionSelector: vi.fn(async () => "No summary"),
		// Dispose newly created indicators so a failing regression cannot leak spinner timers.
		showStatusIndicator: vi.fn((indicator: StatusIndicator) => indicator.dispose()),
		clearStatusIndicator: vi.fn(),
		restoreQueuedMessagesToEditor: vi.fn(),
		restoreTreeEditorText: Reflect.get(InteractiveMode.prototype, "restoreTreeEditorText"),
		renderInitialMessages: vi.fn(),
		showUnsavedRows: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		flushCompactionQueue: vi.fn(async () => {}),
	};
	const showTreeSelector = Reflect.get(InteractiveMode.prototype, "showTreeSelector") as (this: typeof ui) => void;
	showTreeSelector.call(ui);

	return {
		ui,
		onEscape,
		targetId,
		async select(entryId = targetId) {
			expect(selector).toBeDefined();
			await selector!.getTreeList().onSelect!(entryId);
		},
	};
}

describe("InteractiveMode tree navigation availability", () => {
	beforeEach(() => initTheme("dark"));

	// Regression for #9178 / PR #9179: rejection must not replace the active operation's UI.
	it.each(["Summarize", "No summary"])("preserves operation UI when choosing %s while busy", async (choice) => {
		const { ui, onEscape, select } = createTreeUI();
		const originalLeafId = ui.sessionManager.getLeafId();
		ui.showExtensionSelector.mockImplementation(async () => {
			// Compaction or another navigation can start while the dialog is open.
			ui.session.isCompacting = true;
			return choice;
		});

		await select();

		expect(ui.showError).toHaveBeenCalledWith(busyMessage);
		expect(ui.showStatusIndicator).not.toHaveBeenCalled();
		expect(ui.clearStatusIndicator).not.toHaveBeenCalled();
		expect(ui.defaultEditor.onEscape).toBe(onEscape);
		expect(ui.session.navigateTree).not.toHaveBeenCalled();
		expect(ui.session.abort).not.toHaveBeenCalled();
		expect(ui.sessionManager.getLeafId()).toBe(originalLeafId);
	});

	it("clears only its own Escape override when branch summarization finishes", async () => {
		const { ui, onEscape, select } = createTreeUI();
		ui.showExtensionSelector.mockResolvedValue("Summarize");
		const laterOperation = vi.fn();
		ui.session.navigateTree.mockImplementation(async () => {
			expect(ui.defaultEditor.onEscape).toBe(onEscape);
			ui.escapeOverrides.get("branchSummary")?.();
			expect(ui.session.abortBranchSummary).toHaveBeenCalledOnce();
			ui.escapeOverrides.set("retry", laterOperation);
			return { cancelled: false };
		});

		await select();

		expect(ui.showError).not.toHaveBeenCalled();
		expect(ui.escapeOverrides.has("branchSummary")).toBe(false);
		expect(ui.escapeOverrides.get("retry")).toBe(laterOperation);
		expect(ui.clearStatusIndicator).toHaveBeenCalledExactlyOnceWith("branchSummary");
	});

	it("leaves Escape alone when navigating without a summary", async () => {
		const { ui, select } = createTreeUI();
		const laterOperation = vi.fn();
		ui.session.navigateTree.mockImplementation(async () => {
			ui.defaultEditor.onEscape = laterOperation;
			return { cancelled: false };
		});

		await select();

		expect(ui.defaultEditor.onEscape).toBe(laterOperation);
		expect(ui.escapeOverrides.size).toBe(0);
		expect(ui.clearStatusIndicator).not.toHaveBeenCalled();
	});

	it("allows navigation when compaction finishes while the dialog is open", async () => {
		const { ui, targetId, select } = createTreeUI();
		ui.session.isCompacting = true;
		ui.showExtensionSelector.mockImplementation(async () => {
			ui.session.isCompacting = false;
			return "No summary";
		});

		await select();

		expect(ui.session.navigateTree).toHaveBeenCalledWith(targetId, {
			summarize: false,
			customInstructions: undefined,
		});
		expect(ui.showError).not.toHaveBeenCalled();
	});

	it.each([false, true])("recovers only human input before navigation (cancelled: %s, #1040)", async (cancelled) => {
		const { ui, select } = createTreeUI();
		ui.session.isStreaming = true;
		ui.session.navigateTree.mockImplementation(async () => {
			expect(ui.session.isStreaming).toBe(false);
			expect(ui.restoreQueuedMessagesToEditor).toHaveBeenCalledExactlyOnceWith({ scope: "user" });
			return { cancelled };
		});

		await select();

		expect(ui.session.abort).toHaveBeenCalledOnce();
		expect(ui.session.navigateTree).toHaveBeenCalledOnce();
		expect(ui.showError).not.toHaveBeenCalled();
	});

	it.each(["human", "parent", "custom", "draft"] as const)(
		"only restores human history into an empty editor (case: %s, #1040)",
		async (kind) => {
			const { ui, select } = createTreeUI();
			const text = "Selected history";
			const entryId =
				kind === "custom"
					? ui.sessionManager.appendCustomMessageEntry("report", text, true, undefined, { kind: "agent" })
					: ui.sessionManager.appendMessage({
							...userMsg(text),
							origin: { kind: kind === "parent" ? "parent" : "human" },
						});
			if (kind === "draft") {
				ui.editor.getText = () => "An explicit draft";
			}
			ui.session.navigateTree.mockResolvedValue({ cancelled: false, editorText: text });

			await select(entryId);

			expect(ui.showError).not.toHaveBeenCalled();
			expect(ui.editor.setText.mock.calls).toEqual(kind === "human" ? [[text]] : []);
		},
	);

	it("rechecks availability after the response abort settles", async () => {
		const { ui, onEscape, select } = createTreeUI();
		ui.session.isStreaming = true;
		ui.showExtensionSelector.mockResolvedValue("Summarize");
		ui.session.abort.mockImplementation(async () => {
			ui.session.isStreaming = false;
			ui.session.isCompacting = true;
		});

		await select();

		expect(ui.session.abort).toHaveBeenCalledOnce();
		expect(ui.showError).toHaveBeenCalledWith(busyMessage);
		expect(ui.showStatusIndicator).not.toHaveBeenCalled();
		expect(ui.clearStatusIndicator).not.toHaveBeenCalled();
		expect(ui.defaultEditor.onEscape).toBe(onEscape);
		expect(ui.session.navigateTree).not.toHaveBeenCalled();
	});

	// Related to #12576: a user message at the leaf moves the leaf to its parent.
	it("navigates when the selected leaf is a user message", async () => {
		const { ui, select } = createTreeUI();
		const leafId = ui.sessionManager.appendMessage(userMsg("retry me"));

		await select(leafId);

		expect(ui.showStatus).not.toHaveBeenCalledWith("Already at this point");
		expect(ui.session.navigateTree).toHaveBeenCalledWith(leafId, {
			summarize: false,
			customInstructions: undefined,
		});
	});

	it("keeps selecting an assistant message at the leaf a no-op", async () => {
		const { ui, select } = createTreeUI();

		await select(ui.sessionManager.getLeafId()!);

		expect(ui.showStatus).toHaveBeenCalledWith("Already at this point");
		expect(ui.session.navigateTree).not.toHaveBeenCalled();
	});
});
