import assert from "node:assert/strict";
import { it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { VStack } from "../src/components/v-stack.ts";
import { Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

await it("keeps immutable paste strings out of deep clones and restores detached undo state", (t) => {
	const clone = t.mock.method(globalThis, "structuredClone");
	const editor = new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
	const text = "a".repeat(1024 * 1024);
	editor.handleInput(`\x1b[200~${text}\x1b[201~`);
	const marker = editor.getText();
	const markers = ["attachment"];
	editor.atomicMarkers = markers;
	editor.handleInput(" ");
	markers.length = 0;
	editor.setText("");
	editor.handleInput("\x1b[45;5u");
	assert.equal(editor.getExpandedText(), `${text} `);
	editor.handleInput("\x1b[45;5u");
	assert.equal(editor.getText(), marker);
	assert.equal(editor.getExpandedText(), text);
	assert.deepEqual(editor.atomicMarkers, ["attachment"]);
	assert.equal(clone.mock.callCount(), 0);
});

class RecordingTerminal extends VirtualTerminal {
	output = "";
	override write(data: string): void {
		this.output += data;
		super.write(data);
	}
}

for (const Renderer of [TuiMainScreen, TuiAltScreen]) {
	await it(`${Renderer.name} skips only the stable document while typing and emits the same terminal bytes`, async () => {
		async function run(scoped: boolean) {
			const terminal = new RecordingTerminal(28, 10);
			const tui = new Renderer(terminal, true);
			const document = new Container();
			const editor = new Editor(tui, defaultEditorTheme);
			if (scoped) {
				editor.unchangedWhileTyping = document;
			}
			let renders = 0;
			let tail = "last";
			document.addChild({
				render: () => {
					renders++;
					return [...Array<string>(80).fill("styled \x1b[32mline\x1b[39m"), tail];
				},
				invalidate: () => undefined,
			});
			const widget = { render: () => [`length: ${editor.getText().length}`], invalidate: () => undefined };
			if (tui instanceof TuiAltScreen) {
				tui.setLayoutRoot(
					new VStack([
						{ component: new ScrollView(document, { primary: true, follow: "end" }), basis: 0, grow: 1 },
						{ component: editor },
						{ component: widget },
					]),
				);
			} else {
				tui.addChild(document);
				tui.addChild(editor);
				tui.addChild(widget);
			}
			tui.setFocus(editor);
			tui.start();
			try {
				await terminal.waitForRender(tui);
				const initial = renders;
				for (const text of ["x", " a second word", " • a long wrapping line"]) {
					terminal.sendInput(text);
					await terminal.waitForRender(tui);
				}
				assert.equal(renders === initial, scoped);
				assert.ok(terminal.getViewport().some((line) => line.includes(`length: ${editor.getText().length}`)));
				for (const request of ["before", "after", "component"]) {
					const previous = renders;
					tail = request;
					if (request === "before") {
						tui.requestRender();
					}
					terminal.sendInput("!");
					if (request === "after") {
						tui.requestRender();
					}
					if (request === "component") {
						tui.requestComponentRender(document);
					}
					await terminal.waitForRender(tui);
					assert.ok(renders > previous);
					assert.ok(terminal.getViewport().some((line) => line.includes(tail)));
				}
				return { bytes: terminal.output, cursor: terminal.getCursorPosition(), rows: terminal.getViewport() };
			} finally {
				tui.stop();
			}
		}
		assert.deepEqual(await run(true), await run(false));
	});
}
