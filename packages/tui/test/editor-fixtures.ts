import { setImmediate } from "node:timers/promises";
import type { AutocompleteProvider } from "../src/autocomplete.ts";
import { Editor, type EditorOptions, type EditorTheme } from "../src/components/editor.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

export function createEditor(
	columns = 80,
	rows = 24,
	options?: EditorOptions,
	theme: EditorTheme = defaultEditorTheme,
): Editor {
	return new Editor(new TuiMainScreen(new VirtualTerminal(columns, rows)), theme, options);
}

export const applyCompletion: AutocompleteProvider["applyCompletion"] = (
	lines,
	cursorLine,
	cursorCol,
	item,
	prefix,
) => {
	const line = lines[cursorLine] ?? "";
	const newLines = [...lines];
	const start = cursorCol - prefix.length;
	newLines[cursorLine] = line.slice(0, start) + item.value + line.slice(cursorCol);
	return { lines: newLines, cursorLine, cursorCol: start + item.value.length };
};

export async function flushAutocomplete(): Promise<void> {
	await setImmediate();
}

export function sendKeys(editor: Editor, ...keys: string[]): void {
	for (const key of keys) {
		editor.handleInput(key);
	}
}

export function typeText(editor: Editor, text: string): void {
	for (const character of text) {
		editor.handleInput(character);
	}
}

export function pasteText(editor: Editor, text: string): void {
	editor.handleInput(`\x1b[200~${text}\x1b[201~`);
}
