import { CancellableLoader, type Component, Container, Text, type TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import type { ExtensionContext } from "../../src/core/extensions/types.ts";
import { initTheme } from "../../src/core/theme/theme.ts";
import { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness } from "./harness.ts";
import { createTestAgentSessionRuntime } from "./ui-harness.ts";

interface DialogViewState {
	isInitialized: boolean;
	isShuttingDown: boolean;
	defaultEditor: CustomEditor;
	ui: TUI;
	editorContainer: { children: Component[] };
	rebindCurrentSession: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function assertDialogViewState(value: unknown): asserts value is DialogViewState {
	if (
		!isRecord(value) ||
		typeof value.isInitialized !== "boolean" ||
		typeof value.isShuttingDown !== "boolean" ||
		!(value.defaultEditor instanceof CustomEditor) ||
		!isRecord(value.ui) ||
		typeof value.ui.setFocus !== "function" ||
		typeof value.ui.dispatchInput !== "function" ||
		!(value.editorContainer instanceof Container) ||
		typeof value.rebindCurrentSession !== "function"
	) {
		throw new Error("InteractiveMode instance did not expose expected dialog view state");
	}
}

function nextImmediate(): Promise<void> {
	return new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

describe("Working-session admission with stacked extension dialogs", () => {
	const harnesses: Harness[] = [];
	const modes: InteractiveMode[] = [];
	afterEach(async () => {
		while (modes.length > 0) {
			await modes.pop()?.stop("resume-hint");
		}
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function setup() {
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
		const terminal = new VirtualTerminal(80, 40);
		const status = vi.spyOn(terminal, "setProgramStatus");
		const mode = new InteractiveMode(createTestAgentSessionRuntime(h), { terminal, tuiMode: "regular" });
		modes.push(mode);
		const view: unknown = mode;
		assertDialogViewState(view);
		view.isInitialized = true;
		// No process stdin in this fixture; native dialog/draft readiness remains active.
		view.isShuttingDown = true;
		await view.rebindCurrentSession();
		return { h, ctx, view, status };
	}

	it.each(["synchronous", "cache-promise"])("disposes early-completed %s components", async (completion) => {
		const { ctx, view } = await setup();
		const dispose = vi.fn<() => void>();
		let loader: CancellableLoader | undefined;
		try {
			await expect(
				ctx.ui.custom<string>((tui, _theme, _keys, done) => {
					loader = new CancellableLoader(
						tui,
						(text) => text,
						(text) => text,
						"Unneeded loader",
					);
					const original = loader.dispose.bind(loader);
					loader.dispose = () => {
						dispose();
						original();
					};
					if (completion === "synchronous") {
						done("cached");
					} else {
						queueMicrotask(() => {
							done("cached");
						});
					}
					return loader;
				}),
			).resolves.toBe("cached");
			await nextImmediate();
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		} finally {
			loader?.dispose();
		}
	});

	async function setupAsyncFactoryDraft() {
		const { ctx, view } = await setup();
		const factory = Promise.withResolvers<undefined>();
		let close!: (value: string) => void;
		view.defaultEditor.setText("original ");
		const opening = ctx.ui.custom<string>(async (_ui, _theme, _keys, done) => {
			close = done;
			await factory.promise;
			return new Text("ASYNC PREVIEW");
		});
		const settled = opening.catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
		view.ui.setFocus(view.defaultEditor);
		view.ui.dispatchInput("new typed draft");
		expect(view.defaultEditor.getText()).toBe("original new typed draft");
		return { view, factory, settled, close: (value: string) => close(value) };
	}

	it("retains the editor while an asynchronous factory awaits success", async () => {
		const { view, factory, settled, close } = await setupAsyncFactoryDraft();
		factory.resolve(undefined);
		await vi.waitFor(() => expect(view.editorContainer.children[0]).not.toBe(view.defaultEditor));
		close("closed");
		expect(await settled).toBe("closed");
		expect(view.defaultEditor.getText()).toBe("original new typed draft");
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
	});

	it("retains the editor while an asynchronous factory awaits rejection", async () => {
		const { view, factory, settled } = await setupAsyncFactoryDraft();
		factory.reject(new Error("unavailable"));
		expect(await settled).toBe("unavailable");
		expect(view.defaultEditor.getText()).toBe("original new typed draft");
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
	});

	it("restores the original draft after public editor updates while inline custom UI is open", async () => {
		const { ctx, view } = await setup();
		ctx.ui.setEditorText("original draft");
		let close!: (value: string) => void;
		const component = new Text("custom preview");
		const custom = ctx.ui.custom<string>((_ui, _theme, _keys, done) => {
			close = done;
			return component;
		});
		await vi.waitFor(() => expect(view.editorContainer.children[0]).toBe(component));
		ctx.ui.setEditorText("preview");
		expect(ctx.ui.getEditorText()).toBe("preview");
		close("closed");
		await expect(custom).resolves.toBe("closed");
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		expect(ctx.ui.getEditorText()).toBe("original draft");
	});

	it("counts an early-closed asynchronous factory until its component is disposed", async () => {
		const { h, ctx } = await setup();
		const factory = Promise.withResolvers<undefined>();
		const dispose = vi.fn<() => void>();
		await ctx.ui.custom<string>(async (_ui, _theme, _keys, done) => {
			done("early");
			await factory.promise;
			return Object.assign(new Text("unused"), { dispose });
		});
		let acquired = false;
		const acquiring = h.session.acquireWorkingSession().then((hold) => {
			acquired = true;
			return hold;
		});
		await nextImmediate();
		expect(acquired).toBe(false);
		factory.resolve(undefined);
		const hold = await acquiring;
		try {
			await nextImmediate();
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(hold.sleepReady).toBe(true);
		} finally {
			await hold.release();
		}
	});

	it("keeps an inline custom component behind a confirm and returns to the same editor draft", async () => {
		const { ctx, view } = await setup();
		view.defaultEditor.setText("retained draft");
		let close!: (value: string) => void;
		const component = new Text("custom form");
		const custom = ctx.ui.custom<string>((_ui, _theme, _keys, done) => {
			close = done;
			return component;
		});
		await vi.waitFor(() => expect(view.editorContainer.children[0]).toBe(component));
		const confirm = ctx.ui.confirm("Discard?", "discard changes");
		view.ui.dispatchInput("\x1b");
		await expect(confirm).resolves.toBe(false);
		expect(view.editorContainer.children[0]).toBe(component);
		close("kept");
		await custom;
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		expect(view.defaultEditor.getText()).toBe("retained draft");
	});

	// #11166: use the public extension UI wrapper, real TUI focus dispatch, and native save admission together.
	it("keeps acquisition pending after a hidden abort until every remaining dialog is answered", async () => {
		const { h, ctx, view, status } = await setup();
		const abort = new AbortController();
		const first = ctx.ui.confirm("First", "Hidden permission", { signal: abort.signal });
		const second = ctx.ui.input("Second");
		const third = ctx.ui.editor("Third", "editor answer");
		const fourth = ctx.ui.select("Fourth", ["selected answer"]);
		expect(h.session.extensionRunner.hasPendingUI).toBe(true);
		let acquired = false;
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			acquired = true;
			return hold;
		});
		await nextImmediate();
		expect(acquired).toBe(false);

		abort.abort();
		await expect(first).resolves.toBe(false);
		expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "blocked", message: "Fourth" }));
		expect(acquired).toBe(false);
		view.ui.dispatchInput("\r");
		await expect(fourth).resolves.toBe("selected answer");
		expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "blocked", message: "Third" }));
		view.ui.dispatchInput("\r");
		await expect(third).resolves.toBe("editor answer");
		expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "blocked", message: "Second" }));
		await nextImmediate();
		expect(acquired).toBe(false);
		expect(h.session.extensionRunner.hasPendingUI).toBe(true);
		view.ui.dispatchInput("input answer");
		view.ui.dispatchInput("\r");
		await expect(second).resolves.toBe("input answer");
		const hold = await acquisition;
		try {
			expect(hold.sleepReady).toBe(true);
			expect(h.session.extensionRunner.hasPendingUI).toBe(false);
			expect(view.editorContainer.children).toEqual([view.defaultEditor]);
		} finally {
			await hold.release();
		}
	});

	// #9909: closing a hidden inline component must not dismiss a confirm above it.
	it("removes a hidden custom component without granting a save or replacing the top dialog", async () => {
		const { h, ctx, view, status } = await setup();
		const dispose = vi.fn<() => void>();
		let done!: (result: string) => void;
		const component = Object.assign(new Text("Custom form"), { dispose });
		const custom = ctx.ui.custom<string>((_ui, _theme, _keys, finish) => {
			done = finish;
			return component;
		});
		await vi.waitFor(() => expect(view.editorContainer.children).toEqual([component]));
		const confirm = ctx.ui.confirm("Keep waiting?", "A visible prompt");
		const top = view.editorContainer.children[0];
		let acquired = false;
		const acquisition = h.session.acquireWorkingSession().then((hold) => {
			acquired = true;
			return hold;
		});
		done("closed behind confirm");
		await expect(custom).resolves.toBe("closed behind confirm");
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(view.editorContainer.children).toEqual([top]);
		expect(status).toHaveBeenLastCalledWith(
			expect.objectContaining({ state: "blocked", kind: "permission", message: "Keep waiting?" }),
		);
		await nextImmediate();
		expect(acquired).toBe(false);
		view.ui.dispatchInput("\x1b");
		await expect(confirm).resolves.toBe(false);
		const hold = await acquisition;
		try {
			expect(hold.sleepReady).toBe(true);
			expect(view.editorContainer.children).toEqual([view.defaultEditor]);
		} finally {
			await hold.release();
		}
	});
});
