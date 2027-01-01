import { describe, expect, it, vi } from "vitest";
import { WorkingSessionGate } from "../src/core/working-session.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import * as versionCheck from "../src/utils/version-check.ts";

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => void };
	editor: {
		addToHistory?: (text: string) => void;
		setText: (text: string) => void;
	};
	session: {
		workingSessionGate: WorkingSessionGate;
		isCompacting: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		prompt: (text: string, options?: unknown) => Promise<void>;
	};
	flushPendingBashComponents: () => void;
	takeDraft: InteractiveMode["takeDraft"];
	onInputCallback?: (text: unknown) => void;
	pendingUserInputs: unknown[];
	asWorkingSessionActivity: unknown;
};

type InputContext = {
	session: { workingSessionGate: WorkingSessionGate };
	onInputCallback?: (text: unknown) => void;
	pendingUserInputs: unknown[];
};

type StartupSubmitContext = {
	editor: { setText: (text: string) => void };
	showStatus: (message: string) => void;
};

type InteractiveModePrivate = {
	handleStartupSubmit(this: StartupSubmitContext, text: string): void;
	setupEditorSubmitHandler(this: SubmitContext): void;
	getUserInput(this: InputContext): Promise<string>;
	takeDraft: InteractiveMode["takeDraft"];
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrivate;

function createSubmitContext(): SubmitContext {
	return {
		defaultEditor: {},
		editor: {
			addToHistory: vi.fn(),
			setText: vi.fn(),
		},
		session: {
			workingSessionGate: new WorkingSessionGate(),
			isCompacting: false,
			isStreaming: false,
			isBashRunning: false,
			prompt: vi.fn(async () => {}),
		},
		flushPendingBashComponents: vi.fn(),
		takeDraft: interactiveModePrototype.takeDraft,
		pendingUserInputs: [],
		asWorkingSessionActivity: Reflect.get(InteractiveMode.prototype, "asWorkingSessionActivity"),
	};
}

describe("InteractiveMode startup input", () => {
	it.each(["live", "stopped", "shutting down"])("gates background startup notices when %s", async (state) => {
		vi.stubEnv("PI_OFFLINE", "1");
		const release = Promise.withResolvers<versionCheck.LatestPiRelease>();
		const tmux = Promise.withResolvers<string>();
		const input = Promise.withResolvers<never>();
		const polling = Promise.withResolvers<void>();
		vi.spyOn(versionCheck, "checkForNewPiVersion").mockReturnValue(release.promise);
		const context = {
			version: "1.0.0",
			isInitialized: true,
			isShuttingDown: false,
			options: {},
			init: vi.fn(async () => {}),
			showRuntimeDiagnostics: vi.fn(),
			keybindings: { getLoadError: () => undefined },
			maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
			maybeShowEmptySessionResumeHint: vi.fn(),
			checkForPackageUpdates: vi.fn(async () => []),
			checkTmuxKeyboardSetup: () => tmux.promise,
			showNewVersionNotification: vi.fn(),
			showWarning: vi.fn(),
			getUserInput: () => {
				polling.resolve();
				return input.promise;
			},
		};
		const run = InteractiveMode.prototype.run.call(context as unknown as InteractiveMode);
		const ended = expect(run).rejects.toThrow("end test run");
		try {
			await polling.promise;
			context.isInitialized = state !== "stopped";
			context.isShuttingDown = state === "shutting down";
			release.resolve({ version: "2.0.0" });
			tmux.resolve("tmux startup warning");
			await Promise.all([release.promise, tmux.promise]);

			if (state === "live") {
				expect(context.showNewVersionNotification).toHaveBeenCalledWith({ version: "2.0.0" });
				expect(context.showWarning).toHaveBeenCalledWith("tmux startup warning");
			} else {
				expect(context.showNewVersionNotification).not.toHaveBeenCalled();
				expect(context.showWarning).not.toHaveBeenCalledWith("tmux startup warning");
			}
		} finally {
			input.reject(new Error("end test run"));
			await ended;
			vi.unstubAllEnvs();
		}
	});

	it("restores a prompt submitted while managed-tool setup is running", () => {
		const context: StartupSubmitContext = {
			editor: { setText: vi.fn() },
			showStatus: vi.fn(),
		};

		interactiveModePrototype.handleStartupSubmit.call(context, "early prompt");

		expect(context.editor.setText).toHaveBeenCalledWith("early prompt");
		expect(context.showStatus).toHaveBeenCalledWith("Startup is still in progress");
	});

	it("queues a normal prompt submitted before the input callback is installed", async () => {
		const context = createSubmitContext();
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.(" early prompt ");

		expect(context.pendingUserInputs).toEqual([{ text: "early prompt", origin: { kind: "human" } }]);
		expect(context.flushPendingBashComponents).toHaveBeenCalledTimes(1);
		expect(context.editor.addToHistory).toHaveBeenCalledWith("early prompt");
	});

	it("keeps legacy unattributed pendingUserInputs unknown instead of promoting them to human (PIF-494)", async () => {
		const context = createSubmitContext();
		const submitUserInput = Reflect.get(InteractiveMode.prototype, "submitUserInput") as (
			this: SubmitContext,
			input: unknown,
		) => Promise<void>;

		await submitUserInput.call(context, "legacy restored input");
		await submitUserInput.call(context, { text: "restored startup", origin: { kind: "unknown" } });
		await submitUserInput.call(context, { text: "restored editor", origin: { kind: "human" } });

		expect(context.session.prompt).toHaveBeenNthCalledWith(1, "legacy restored input", {
			origin: { kind: "unknown" },
		});
		expect(context.session.prompt).toHaveBeenNthCalledWith(2, "restored startup", {
			origin: { kind: "unknown" },
		});
		expect(context.session.prompt).toHaveBeenNthCalledWith(3, "restored editor", {
			origin: { kind: "human" },
		});
	});

	it("returns queued startup input before installing a new input callback", async () => {
		const context: InputContext = {
			session: { workingSessionGate: new WorkingSessionGate() },
			pendingUserInputs: ["queued prompt"],
		};

		await expect(interactiveModePrototype.getUserInput.call(context)).resolves.toBe("queued prompt");
		expect(context.onInputCallback).toBeUndefined();
		expect(context.pendingUserInputs).toEqual([]);
	});
});
