import type { Component, Terminal, TuiMainScreenRenderState, WheelScrollLines } from "@earendil-works/pi-tui";
import { ProcessTerminal, type TUI, TuiAltScreen, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../../core/theme/theme.ts";
import { copyToClipboard } from "../../utils/clipboard.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { keyDisplayText } from "./components/keybinding-hints.ts";

// The stable TUI reference spans renderer switches and is shared by the main and extension editors.
const savedMainScreens = new WeakMap<TUI, { kind: "regular" | "editor"; state: TuiMainScreenRenderState }>();

export function saveMainScreen(tui: TUI, renderer: TuiMainScreen): void {
	savedMainScreens.set(tui, { kind: "regular", state: renderer.captureRenderState() });
}

export function saveEditorTranscript(tui: TUI, renderer: TuiMainScreen): void {
	savedMainScreens.set(tui, { kind: "editor", state: renderer.captureRenderState() });
}

/** Only the first renderer returning to the main screen can reuse its previous frame. */
export function restoreMainScreen(tui: TUI, renderer: TuiMainScreen): void {
	const saved = savedMainScreens.get(tui);
	if (!saved) return;
	savedMainScreens.delete(tui);
	if (saved.kind === "editor") renderer.restorePrintedTranscript(saved.state);
	else renderer.restoreRenderState(saved.state);
}

export interface InteractiveTuiOptions {
	readonly tuiMode: "regular" | "fullscreen";
	readonly showHardwareCursor: boolean;
	readonly logDirectory: string;
	readonly terminal?: Terminal;
	readonly onRightClickPaste?: () => void;
	readonly scrollToEndIndicatorChrome?: () => Component;
	readonly fullscreenCopyOnSelect?: boolean;
	readonly fullscreenWheelScrollLines?: WheelScrollLines;
	readonly onHydrateOlderContent?: () => boolean;
	readonly onViewportUnderflow?: (height: number) => boolean;
	readonly onEnsureFullContent?: () => void;
}

/** Composition root shared by coding-agent presentations. */
export function createInteractiveTui(options: InteractiveTuiOptions & { readonly tuiMode: "fullscreen" }): TuiAltScreen;
export function createInteractiveTui(options: InteractiveTuiOptions & { readonly tuiMode: "regular" }): TuiMainScreen;
export function createInteractiveTui(options: InteractiveTuiOptions): TuiMainScreen | TuiAltScreen;
export function createInteractiveTui(options: InteractiveTuiOptions): TuiMainScreen | TuiAltScreen {
	const terminal = options.terminal ?? new ProcessTerminal();
	if (options.tuiMode === "fullscreen") {
		const styleSearchMatch = (text: string) => theme.bg("searchMatchBg", theme.fg("searchMatchText", text));
		const chrome = options.scrollToEndIndicatorChrome;
		return new TuiAltScreen(terminal, options.showHardwareCursor, options.logDirectory, {
			searchMatchStyle: (text) => theme.underline(styleSearchMatch(text)),
			searchCurrentMatchStyle: (text) => theme.bold(theme.inverse(styleSearchMatch(text))),
			searchNavigationButtonStyle: (text, hovered) => (hovered ? theme.underline(text) : text),
			...(chrome && {
				scrollToEndIndicatorChrome: {
					component: chrome,
					render: (width) => {
						const shortcut = keyDisplayText("tui.altScreen.bottom");
						const action = "↓ Latest";
						const hint = shortcut ? `${action} · ${shortcut}` : action;
						const label = visibleWidth(hint) <= width ? hint : visibleWidth(action) <= width ? action : "↓";
						return theme.bg(
							"selectedBg",
							theme.fg("text", visibleWidth(label) + 2 <= width ? ` ${label} ` : label),
						);
					},
				},
			}),
			openUrl: openBrowser,
			onRightClickPaste: options.onRightClickPaste,
			copyOnSelect: options.fullscreenCopyOnSelect,
			wheelScrollLines: options.fullscreenWheelScrollLines ?? "auto",
			onHydrateOlderContent: options.onHydrateOlderContent,
			onViewportUnderflow: options.onViewportUnderflow,
			onEnsureFullContent: options.onEnsureFullContent,
			copySelection: async (text) => {
				try {
					await copyToClipboard(text);
					return true;
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
			},
		});
	}
	return new TuiMainScreen(terminal, options.showHardwareCursor, options.logDirectory);
}

/** Stable reference for components while InteractiveMode replaces the active renderer. */
export function createInteractiveTuiReference(getTui: () => TUI): TUI {
	return new Proxy({} as TUI, {
		get: (_target, property) => {
			const tui = getTui();
			const value = Reflect.get(tui, property, tui);
			if (typeof value !== "function") return value;
			let methodTui = tui;
			let method = value;
			return (...args: unknown[]) => {
				const currentTui = getTui();
				if (currentTui !== methodTui) {
					const currentMethod = Reflect.get(currentTui, property, currentTui);
					if (typeof currentMethod !== "function") {
						throw new TypeError(`TUI property ${String(property)} is not callable`);
					}
					methodTui = currentTui;
					method = currentMethod;
				}
				return Reflect.apply(method, methodTui, args);
			};
		},
		set: (_target, property, value) => {
			const tui = getTui();
			return Reflect.set(tui, property, value, tui);
		},
		has: (_target, property) => Reflect.has(getTui(), property),
		getPrototypeOf: () => Reflect.getPrototypeOf(getTui()),
	});
}
