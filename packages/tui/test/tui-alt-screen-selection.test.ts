import assert from "node:assert/strict";
import { it } from "node:test";
import { Box } from "../src/components/box.ts";
import { Markdown } from "../src/components/markdown.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { copySelectionSource, renderForSelectionReader } from "../src/selection-source.ts";
import { hyperlink, resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { CURSOR_MARKER, renderFakeCursor, type TuiMouseEvent } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { getOsc8LinkAtColumn, stripTerminalSequences } from "../src/utils.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { numberedLines, RecordingTerminal, startTui } from "./tui-alt-screen-fixtures.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

await it("does not leak cursor markers while selecting after the caret", async (t) => {
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect: false });
	// Regression for #9257 and #9332: selection slicing must not duplicate cursor markers.
	tui.addChild({
		render: () => [`ab${CURSOR_MARKER}cdefghij`],
		invalidate() {},
	});

	startTui(t, tui);
	await terminal.waitForRender(tui);
	const eventCount = terminal.events.length;

	terminal.sendInput("\x1b[<0;5;1M");
	terminal.sendInput("\x1b[<32;7;1M");
	await terminal.waitForRender(tui);

	const output = terminal.writesFrom(eventCount);
	assert.ok(output.includes("\x1b[7m"), "dragged text should be highlighted");
	assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
	terminal.sendInput("\x1b[<0;7;1m");
});

await it("leaves both rows of a visible wrapped URL clickable on the client without opening it on the host", async (t) => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true, inlineUrls: true });
	t.after(resetCapabilitiesCache);
	const terminal = new RecordingTerminal(62, 3);
	const openedUrls: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, { openUrl: (url) => openedUrls.push(url) });
	const url = "https://github.com/fitchmultz/dotfiles/blob/main/docs/terminal-performance.md";
	const markdown = new Markdown(
		`The [performance ledger and benchmarks](${url}) are merged.`,
		2,
		0,
		defaultMarkdownTheme,
	);
	tui.addChild(markdown);
	tui.start();
	t.after(() => tui.stop());
	await terminal.waitForRender(tui);

	assert.deepStrictEqual(
		terminal.getViewport().map((line) => line.trim()),
		[
			"The performance ledger and benchmarks",
			"(https://github.com/fitchmultz/dotfiles/blob/main/docs/ter",
			"minal-performance.md) are merged.",
		],
	);
	const rows = tui.getScreenLines();
	assert.strictEqual(getOsc8LinkAtColumn(rows[0], 7), url);
	assert.strictEqual(getOsc8LinkAtColumn(rows[1], 59), url);
	assert.strictEqual(getOsc8LinkAtColumn(rows[2], 2), url);
	assert.strictEqual(getOsc8LinkAtColumn(rows[2], 22), undefined);
	terminal.sendInput("\x1b[<0;4;3M");
	terminal.sendInput("\x1b[<0;4;3m");
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(openedUrls, []);
});

await it("opens an OSC 8 hyperlink with specific or generic release codes, but not on drag", async (t) => {
	const terminal = new RecordingTerminal(20, 3);
	const openedUrls: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		openUrl: (url) => openedUrls.push(url),
	});
	const url = "https://example.com/path?q=1";
	const belUrl = "https://example.com/bel";
	const emojiUrl = "https://example.com/emoji";
	tui.addChild(
		new Text(`${hyperlink("link", url)}\n\x1b]8;;${belUrl}\x07link\x1b]8;;\x07\n${hyperlink("🙂", emojiUrl)}`, 0, 0),
	);
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<3;2;1m");
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(openedUrls, [url]);

	terminal.sendInput("\x1b[<0;2;2M");
	terminal.sendInput("\x1b[<32;2;2M");
	terminal.sendInput("\x1b[<0;2;2m");
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(openedUrls, [url, belUrl]);

	terminal.sendInput("\x1b[<0;2;3M");
	terminal.sendInput("\x1b[<0;2;3m");
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);

	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<32;4;1M");
	terminal.sendInput("\x1b[<0;4;1m");
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);
});

await it("selects visible text with the mouse and copies it with OSC 52 after a generic release", async (t) => {
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("\x1b[1mal\x1b[0mpha\nbeta\ngamma\ndelta", 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;4;2M");
	terminal.sendInput("\x1b[<3;4;2m");
	await terminal.waitForRender(tui);

	const expectedClipboardSequence = `\x1b]52;c;${Buffer.from("alpha\nbeta").toString("base64")}\x07`;
	const clipboardWrites = terminal.events.filter(
		(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
	);
	assert.ok(
		clipboardWrites.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
		JSON.stringify(clipboardWrites),
	);
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[7m")));
	assert.ok(
		terminal.events.some((event) => event.type === "write" && event.data.includes("al\x1b[0m\x1b[7mpha")),
		"selection inverse must be reapplied after a reset inside the selection",
	);
	assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));
});

await it("keeps the selection highlight after a fake cursor cell", async (t) => {
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text(`> ${renderFakeCursor("a")}bcd`, 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;6;1M");
	terminal.sendInput("\x1b[<3;6;1m");
	await terminal.waitForRender(tui);

	assert.ok(
		terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[27m\x1b[7mbcd")),
		"selection inverse must be reapplied after the fake cursor ends",
	);
});

await it("pins a completed selection to the source at release rather than later content at those coordinates", (t) => {
	const terminal = new VirtualTerminal(30, 4);
	const text = new Text("first result", 0, 0);
	const transcript = new ScrollView(text, { primary: true });
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	tui.setLayoutRoot(transcript);
	startTui(t, tui);
	tui.renderNow();
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;5;1M");
	assert.equal(tui.getCompletedSelectionText(transcript), undefined);
	terminal.sendInput("\x1b[<0;5;1m");
	text.setText("later result");
	tui.renderNow();
	assert.ok(tui.getScreenLines()[0]?.includes("later"));
	assert.equal(tui.getCompletedSelectionText(transcript), "first");
	terminal.sendInput("\x1b[<0;8;1M");
	assert.equal(tui.getCompletedSelectionText(transcript), undefined);
});

await it("copies only the source letter when a drag includes a generated heading prefix and part of its title", async (t) => {
	const terminal = new RecordingTerminal(30, 4);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	tui.addChild(
		new Markdown("### Done heading", 0, 0, defaultMarkdownTheme, undefined, {
			decorators: () => [{ headingPrefix: () => "▶ " }],
		}),
	);
	tui.start();
	t.after(() => tui.stop());
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport()[0].startsWith("### ▶ Done heading"));

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;7;1M");
	terminal.sendInput("\x1b[<0;7;1m");
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(copied, ["D"]);

	terminal.sendInput("\x1b[<0;5;1M");
	terminal.sendInput("\x1b[<32;6;1M");
	terminal.sendInput("\x1b[<0;6;1m");
	await terminal.waitForRender(tui);
	assert.equal(await tui.copyActiveSelectionToClipboard(), false);
	assert.deepStrictEqual(copied, ["D"]);
});

await it("keeps Markdown source across a partial decorated heading, a blank row, and a bold span and pill", () => {
	const markdown = new Markdown(
		"### Cause: [[Completed]] fixed\n\nThen **bold** and [[Done]] pill.",
		0,
		0,
		defaultMarkdownTheme,
		undefined,
		{
			decorators: () => [
				{
					headingPrefix: () => ">> ",
					strongPrefix: () => "** ",
					text: ({ text }) => {
						const match = /\[\[[^\]]+\]\]/.exec(text);
						if (match) {
							return {
								replacements: [{ start: match.index, end: match.index + match[0].length, text: "PILL" }],
							};
						}
					},
				},
			],
		},
	);
	const lines = renderForSelectionReader(() => markdown.render(40));
	assert.deepStrictEqual(
		lines.map((line) => stripTerminalSequences(line).trimEnd()),
		["### >> Cause: PILL fixed", "", "Then ** bold and PILL pill."],
	);
	assert.strictEqual(
		copySelectionSource(lines, [
			{ row: 0, start: 0, end: 12 },
			{ row: 1, start: 0, end: 40 },
			{ row: 2, start: 0, end: 30 },
		]),
		"Cause: [[Completed]] fixed\n\nThen **bold** and [[Done]] pill.",
	);
});

await it("copies source text through generated icons and atomic Markdown decorations", async (t) => {
	const terminal = new RecordingTerminal(30, 4);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	const markdown = new Markdown("**Cause:** [[Completed]] next", 0, 0, defaultMarkdownTheme, undefined, {
		decorators: () => [
			{
				strongPrefix: () => "+ ",
				text: ({ text }) =>
					text.startsWith(" [[Completed]]") ? { replacements: [{ start: 1, end: 14, text: "Done" }] } : undefined,
			},
		],
	});
	tui.addChild(markdown);
	tui.start();
	t.after(() => tui.stop());
	await terminal.waitForRender(tui);
	const viewport = terminal.getViewport();
	const row = viewport.findIndex((line) => line.includes("+ Cause: Done next"));
	assert.ok(row >= 0);
	const pill = viewport[row].indexOf("Done");
	const y = row + 1;
	terminal.sendInput(`\x1b[<0;1;${y}M`);
	terminal.sendInput(`\x1b[<32;4;${y}M`);
	terminal.sendInput(`\x1b[<0;4;${y}m`);
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(copied, ["Ca"]);

	terminal.sendInput(`\x1b[<0;${pill + 2};${y}M`);
	terminal.sendInput(`\x1b[<32;${pill + 3};${y}M`);
	terminal.sendInput(`\x1b[<0;${pill + 3};${y}m`);
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(copied, ["Ca", "[[Completed]]"]);
});

for (const { name, copyOnSelect, result, feedback } of [
	{ name: "copies automatically", copyOnSelect: true, result: true, feedback: "Copied!" },
	{ name: "copies only on request", copyOnSelect: false, result: true, feedback: "Copied!" },
	{ name: "reports a generic failure", copyOnSelect: true, result: false, feedback: "Copy failed" },
	// #9618: the host may explain how to restore clipboard access.
	{
		name: "reports the host's clipboard error",
		copyOnSelect: false,
		result: "Clipboard unavailable: install wl-clipboard",
		feedback: "Clipboard unavailable: install wl-clipboard",
	},
]) {
	await it(`uses the host clipboard and ${name}`, async (t) => {
		const terminal = new RecordingTerminal(80, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect,
			copySelection: async (text) => {
				copied.push(text);
				return result;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		startTui(t, tui);
		await terminal.waitForRender(tui);
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.hasActiveSelection(), true);
		assert.ok(terminal.writesFrom().includes("\x1b[7m"));

		if (!copyOnSelect) {
			assert.deepStrictEqual(copied, []);
			assert.ok(terminal.getViewport().every((line) => !line.includes(feedback)));
			assert.strictEqual(await tui.copyActiveSelectionToClipboard(), result === true);
			await terminal.waitForRender(tui);
		}
		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(terminal.getViewport().some((line) => line.includes(feedback)));
		assert.ok(!terminal.writesFrom().includes("\x1b]52;c;"), "never fall back to OSC 52 with a host clipboard");
	});
}

await it("does not append whitespace to double-click word highlighting", async (t) => {
	const terminal = new RecordingTerminal(20, 1);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("foo  bar", 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<0;1;1m");
	terminal.sendInput("\x1b[<0;3;1M");
	await terminal.waitForRender(tui);

	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo\x1b[27m")));
});

for (const { line, needle } of [
	{ line: "extensions/starline/fixed-editor/compositor.ts", needle: "starline" },
	{ line: "earendil-works/pi-tui", needle: "works" },
	{ line: "~/.pi/agent/settings.json", needle: "agent" },
	{ line: "~\\Documents\\pi", needle: "Documents" },
	{ line: "foo+bar", needle: "bar" },
]) {
	await it(`selects all of ${line} when double-clicking ${needle}`, async (t) => {
		const copied: string[] = [];
		const terminal = new RecordingTerminal(80, 1);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text(line, 0, 0));
		startTui(t, tui);
		await terminal.waitForRender(tui);

		const oneBasedClickColumn = line.indexOf(needle) + 1;
		terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
		terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
		terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
		terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(copied, [line]);
	});
}

await it("highlights a complete whitespace segment during a word drag", async (t) => {
	const terminal = new RecordingTerminal(20, 1);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("foo  bar", 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<0;1;1m");
	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<32;4;1M");
	await terminal.waitForRender(tui);

	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo  \x1b[27m")));
});

await it("selects whole words on double click, extends word drags, and selects lines on triple click", async (t) => {
	const terminal = new RecordingTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("zero alpha beta\ngamma delta", 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	// The second click lands on a different character in alpha.
	terminal.sendInput("\x1b[<0;6;1M");
	terminal.sendInput("\x1b[<32;6;1M");
	terminal.sendInput("\x1b[<0;6;1m");
	terminal.sendInput("\x1b[<0;10;1M");
	terminal.sendInput("\x1b[<0;10;1m");
	await terminal.waitForRender(tui);
	const alpha = `\x1b]52;c;${Buffer.from("alpha").toString("base64")}\x07`;
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(alpha)));

	// A double-click drag includes each word touched, rather than partial words.
	terminal.sendInput("\x1b[<0;12;1M");
	terminal.sendInput("\x1b[<0;12;1m");
	terminal.sendInput("\x1b[<0;14;1M");
	terminal.sendInput("\x1b[<32;3;2M");
	terminal.sendInput("\x1b[<0;3;2m");
	await terminal.waitForRender(tui);
	const words = `\x1b]52;c;${Buffer.from("beta\ngamma").toString("base64")}\x07`;
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(words)));

	terminal.sendInput("\x1b[<0;7;2M");
	terminal.sendInput("\x1b[<0;7;2m");
	terminal.sendInput("\x1b[<0;9;2M");
	terminal.sendInput("\x1b[<0;9;2m");
	terminal.sendInput("\x1b[<0;11;2M");
	terminal.sendInput("\x1b[<0;11;2m");
	await terminal.waitForRender(tui);
	const line = `\x1b]52;c;${Buffer.from("gamma delta").toString("base64")}\x07`;
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(line)));
});

await it("does not repaint idle or zero-width selections on focus loss", async () => {
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
	tui.start();
	await terminal.waitForRender(tui);

	const writeCount = () => terminal.events.filter((event) => event.type === "write").length;
	const clipboardWriteCount = () =>
		terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;")).length;

	const idleWriteCount = writeCount();
	terminal.sendInput("\x1b[O");
	terminal.sendInput("\x1b[I");
	await terminal.waitForRender(tui);
	assert.strictEqual(writeCount(), idleWriteCount);

	// A completed click leaves a zero-width anchor, but later orphaned drag/release events must not extend it.
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<0;1;1m");
	terminal.sendInput("\x1b[<32;4;2M");
	terminal.sendInput("\x1b[<0;4;2m");
	await terminal.waitForRender(tui);
	assert.strictEqual(clipboardWriteCount(), 0);

	// Losing focus after a press without a drag cancels the press without repainting.
	terminal.sendInput("\x1b[<0;1;3M");
	await terminal.waitForRender(tui);
	const pressedWriteCount = writeCount();
	terminal.sendInput("\x1b[O");
	terminal.sendInput("\x1b[I");
	await terminal.waitForRender(tui);
	assert.strictEqual(writeCount(), pressedWriteCount);
	terminal.sendInput("\x1b[<32;4;2M");
	terminal.sendInput("\x1b[<0;4;2m");
	await terminal.waitForRender(tui);
	assert.strictEqual(clipboardWriteCount(), 0);
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004h")));

	tui.stop();
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004l")));
});

await it("clears an active visible selection on focus loss and ignores orphan events", async (t) => {
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;4;2M");
	await terminal.waitForRender(tui);
	const focusLossEventCount = terminal.events.length;
	terminal.sendInput("\x1b[O");
	terminal.sendInput("\x1b[I");
	await terminal.waitForRender(tui);
	const focusLossWrites = terminal.writesFrom(focusLossEventCount);
	assert.ok(focusLossWrites.includes("alpha"));
	assert.ok(focusLossWrites.includes("beta"));
	assert.ok(!focusLossWrites.includes("\x1b[7m"));

	terminal.sendInput("\x1b[<32;4;2M");
	terminal.sendInput("\x1b[<0;4;2m");
	await terminal.waitForRender(tui);
	assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
});

await it("retains a completed visible selection across focus changes", async (t) => {
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;4;2M");
	terminal.sendInput("\x1b[<0;4;2m");
	await terminal.waitForRender(tui);
	const completedWriteCount = terminal.events.filter((event) => event.type === "write").length;
	terminal.sendInput("\x1b[O");
	terminal.sendInput("\x1b[I");
	await terminal.waitForRender(tui);
	assert.strictEqual(terminal.events.filter((event) => event.type === "write").length, completedWriteCount);

	const redrawEventCount = terminal.events.length;
	tui.renderNow(true);
	const redrawWrites = terminal.writesFrom(redrawEventCount);
	assert.ok(redrawWrites.includes("alpha"));
	assert.ok(redrawWrites.includes("beta"));
	assert.ok(redrawWrites.includes("\x1b[7m"));
});

await it("cancels an active gesture and its auto-scroll on focus loss, restart, and a host selection reset", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const lines = numberedLines(40).join("\n");
	const interruptions: Array<[string, (tui: TuiAltScreen, terminal: VirtualTerminal) => Promise<void> | void]> = [
		["focus loss", (_tui, terminal) => terminal.sendInput("\x1b[O")],
		[
			"stop and start",
			(tui) => {
				tui.stop();
				// While stopped, a leftover auto-scroll would keep moving the transcript.
				t.mock.timers.tick(100);
				tui.start();
			},
		],
	];
	const selectionInterruptions: typeof interruptions = [
		...interruptions,
		["host selection reset", (tui) => tui.resetTextSelection()],
	];

	for (const [name, interrupt] of selectionInterruptions) {
		// A drag held at the viewport edge stops auto-scrolling, and its release copies nothing.
		const terminal = new VirtualTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text(lines, 0, 0));
		tui.start();
		try {
			await terminal.waitForRender(tui);
			const initialTop = tui.viewportTop;
			terminal.sendInput("\x1b[<0;1;3M");
			terminal.sendInput("\x1b[<32;1;1M");
			t.mock.timers.tick(100);
			assert.ok(tui.viewportTop < initialTop, name);
			const interruptedTop = tui.viewportTop;
			await interrupt(tui, terminal);
			t.mock.timers.tick(100);
			assert.strictEqual(tui.viewportTop, interruptedTop, name);
			terminal.sendInput("\x1b[<0;1;1m");
			await terminal.waitForRender(tui);
			assert.deepStrictEqual(copied, [], name);
		} finally {
			tui.stop();
		}
	}

	for (const [name, interrupt] of interruptions) {
		// A scrollbar drag no longer follows the pointer.
		const scrollbarTerminal = new VirtualTerminal(10, 10);
		const scrollbarTui = new TuiAltScreen(scrollbarTerminal);
		const scrollView = new ScrollView(new Text(lines, 0, 0), { primary: true, scrollbar: "always" });
		scrollbarTui.setLayoutRoot(scrollView);
		scrollbarTui.start();
		try {
			await scrollbarTerminal.waitForRender(scrollbarTui);
			scrollbarTerminal.sendInput("\x1b[<0;10;6M");
			const pressedTop = scrollView.scrollTop;
			await interrupt(scrollbarTui, scrollbarTerminal);
			// A restart drops the layout; render again so a surviving drag could reach the scrollbar.
			await scrollbarTerminal.waitForRender(scrollbarTui);
			scrollbarTerminal.sendInput("\x1b[<32;10;10M");
			scrollbarTerminal.sendInput("\x1b[<0;10;10m");
			assert.strictEqual(scrollView.scrollTop, pressedTop, name);
		} finally {
			scrollbarTui.stop();
		}

		// A captured component receives no further drag, release, or click.
		const componentTerminal = new VirtualTerminal(20, 4);
		const componentTui = new TuiAltScreen(componentTerminal);
		const events: string[] = [];
		componentTui.addChild({
			render: () => ["control"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				events.push(event.type);
				return event.type === "press" ? { handled: true, capture: true } : { handled: true };
			},
		});
		componentTui.start();
		try {
			await componentTerminal.waitForRender(componentTui);
			componentTerminal.sendInput("\x1b[<0;1;1M");
			await interrupt(componentTui, componentTerminal);
			componentTerminal.sendInput("\x1b[<32;5;3M");
			componentTerminal.sendInput("\x1b[<0;5;3m");
			assert.deepStrictEqual(events, ["press"], name);
		} finally {
			componentTui.stop();
		}
	}
});

await it("auto-scrolls and extends a drag selection held at the viewport edge", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text(numberedLines(10).join("\n"), 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);
	const initialTop = tui.viewportTop;
	assert.equal(initialTop, 6);

	terminal.sendInput("\x1b[<0;1;3M");
	terminal.sendInput("\x1b[<32;1;1M");
	t.mock.timers.tick(100);
	await terminal.waitForRender(tui);

	const selectionTop = tui.viewportTop;
	assert.ok(selectionTop < initialTop, `expected auto-scroll above row 6, got ${selectionTop}`);
	terminal.sendInput("\x1b[<0;1;1m");
	await terminal.waitForRender(tui);
	// The release stops auto-scrolling, so the completed selection stops growing.
	t.mock.timers.tick(100);
	assert.strictEqual(tui.viewportTop, selectionTop);

	const selectedLines = Array.from({ length: 8 - selectionTop }, (_, index) => `line ${selectionTop + index + 1}`);
	selectedLines.push("l");
	const expectedClipboardSequence = `\x1b]52;c;${Buffer.from(selectedLines.join("\n")).toString("base64")}\x07`;
	assert.ok(
		terminal.events.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
		JSON.stringify(terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;"))),
	);
});

await it("ends a selection drag released over an overlay that handles the release", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const terminal = new VirtualTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text(numberedLines(40).join("\n"), 0, 0));
	tui.start();
	try {
		await terminal.waitForRender(tui);
		const initialTop = tui.viewportTop;
		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		t.mock.timers.tick(100);
		assert.ok(tui.viewportTop < initialTop);

		// An overlay opens while the drag is held at the top edge, and its component handles the release.
		const overlayEvents: string[] = [];
		tui.showOverlay(
			{
				render: () => ["dialog"],
				invalidate: () => {},
				handleMouse: (event: TuiMouseEvent) => {
					overlayEvents.push(event.type);
					return { handled: true };
				},
			},
			{ anchor: "top-left", width: 10 },
		);
		await terminal.waitForRender(tui);
		terminal.sendInput("\x1b[<0;1;1m");
		assert.deepStrictEqual(overlayEvents, ["release"]);
		const releasedTop = tui.viewportTop;

		// With no button held, auto-scroll must not keep moving the transcript.
		t.mock.timers.tick(100);
		assert.strictEqual(tui.viewportTop, releasedTop);
		// The drag is over, so the selection is a completed one, which focus loss keeps.
		terminal.sendInput("\x1b[O");
		assert.strictEqual(tui.hasActiveSelection(), true);
	} finally {
		tui.stop();
	}
});

await it("keeps a selection drag going when another button is released during it", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const terminal = new VirtualTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text(numberedLines(40).join("\n"), 0, 0));
	tui.start();
	try {
		await terminal.waitForRender(tui);
		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		t.mock.timers.tick(100);

		// The right button's release is not the release of the button that holds the drag.
		terminal.sendInput("\x1b[<2;1;1m");
		const topAfterOtherRelease = tui.viewportTop;
		t.mock.timers.tick(100);
		assert.ok(tui.viewportTop < topAfterOtherRelease);

		terminal.sendInput("\x1b[<0;1;1m");
		const releasedTop = tui.viewportTop;
		t.mock.timers.tick(100);
		assert.strictEqual(tui.viewportTop, releasedTop);
	} finally {
		tui.stop();
	}
});

await it("snaps mouse selection to CJK, emoji, and combining grapheme boundaries", async (t) => {
	const terminal = new RecordingTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text("A界🙂éZ", 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);

	const wideSelection = `\x1b]52;c;${Buffer.from("界🙂").toString("base64")}\x07`;
	terminal.sendInput("\x1b[<0;3;1M");
	terminal.sendInput("\x1b[<32;4;1M");
	terminal.sendInput("\x1b[<0;4;1m");
	await terminal.waitForRender(tui);
	assert.strictEqual(
		terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
		1,
	);

	terminal.sendInput("\x1b[<0;5;1M");
	terminal.sendInput("\x1b[<32;2;1M");
	terminal.sendInput("\x1b[<0;2;1m");
	await terminal.waitForRender(tui);
	assert.strictEqual(
		terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
		2,
	);

	const combiningSelection = `\x1b]52;c;${Buffer.from("éZ").toString("base64")}\x07`;
	terminal.sendInput("\x1b[<0;6;1M");
	terminal.sendInput("\x1b[<32;7;1M");
	terminal.sendInput("\x1b[<0;7;1m");
	await terminal.waitForRender(tui);
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(combiningSelection)));
});

await it("keeps active text selection anchored when older scrollback rows are prepended", async () => {
	const terminal = new VirtualTerminal(40, 6);
	const container = new Box(0, 0);
	for (let i = 10; i < 20; i++) {
		container.addChild(new Text(`line-${String(i).padStart(2, "0")}`, 0, 0));
	}
	const scrollView = new ScrollView(container, { follow: "end", primary: true });
	let copied = "";
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copySelection: async (text) => {
			copied = text;
			return true;
		},
	});
	tui.setLayoutRoot(new VStack([{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 }]));
	tui.addChild(container);
	tui.start();
	try {
		await terminal.waitForRender(tui);
		scrollView.scrollBy(-3);
		await terminal.waitForRender(tui);

		// Select away from the viewport edge so this gesture never starts auto-scrolling.
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<32;8;2M");
		await terminal.waitForRender(tui);

		const added = tui.prependScrollViewContent(scrollView, () => {
			const earlier: Text[] = [];
			for (let i = 0; i < 10; i++) {
				earlier.push(new Text(`line-${String(i).padStart(2, "0")}`, 0, 0));
			}
			container.children.unshift(...earlier);
		});
		assert.strictEqual(added, 10);

		terminal.sendInput("\x1b[<0;8;2m");
		await terminal.waitForRender(tui);
		assert.strictEqual(copied, "line-12");
	} finally {
		tui.stop();
	}
});
