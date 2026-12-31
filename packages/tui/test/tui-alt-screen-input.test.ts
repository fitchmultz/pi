import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
	AltScreenSearchComponent,
	AltScreenSearchIndex,
	findAltScreenSearchMatches,
} from "../src/alt-screen-search.ts";
import { Editor } from "../src/components/editor.ts";
import { HStack } from "../src/components/h-stack.ts";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { SelectList } from "../src/components/select-list.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import type { TuiMouseEvent } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { InputOverlay, numberedLines, RecordingTerminal, setTerminalEnv, startTui } from "./tui-alt-screen-fixtures.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

await it("invalidates overlays with an explicit layout root", () => {
	const tui = new TuiAltScreen(new VirtualTerminal());
	const overlay = new Text("overlay", 0, 0);
	let invalidated = false;
	overlay.invalidate = () => {
		invalidated = true;
	};
	tui.setLayoutRoot(new Text("root", 0, 0));
	tui.showOverlay(overlay);

	tui.invalidate();

	assert.strictEqual(invalidated, true);
	tui.stop();
});

await it("does not vertically redispatch misses through horizontal layout containers", async (t) => {
	const terminal = new VirtualTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	let selections = 0;
	const list = new SelectList(
		[
			{ value: "a", label: "A" },
			{ value: "b", label: "B" },
		],
		2,
		{
			selectedPrefix: (text) => text,
			selectedText: (text) => text,
			description: (text) => text,
			scrollInfo: (text) => text,
			noMatch: (text) => text,
		},
	);
	list.onSelect = () => {
		selections += 1;
	};
	tui.setLayoutRoot(
		new HStack([
			{ component: list, basis: 10 },
			{ component: new Text("plain", 0, 0), basis: 10 },
		]),
	);
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;15;1M");
	terminal.sendInput("\x1b[<0;15;1m");
	await terminal.waitForRender(tui);
	assert.strictEqual(selections, 0);
	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<0;2;1m");
	assert.strictEqual(selections, 1);
});

for (const { name, environment, motion } of [
	{ name: "direct terminal", environment: {}, motion: 1003 },
	{ name: "tmux environment", environment: { TMUX: "/tmp/tmux-test/default,1,0" }, motion: 1002 },
	{ name: "tmux TERM", environment: { TERM: "tmux-256color" }, motion: 1002 },
	{ name: "Zellij environment", environment: { ZELLIJ: "0" }, motion: 1002 },
	{ name: "Screen environment", environment: { STY: "123.session" }, motion: 1002 },
	{ name: "Screen TERM", environment: { TERM: "screen-256color" }, motion: 1002 },
]) {
	await it(`enables the appropriate SGR mouse tracking in ${name}`, (t) => {
		setTerminalEnv(t, {
			TMUX: undefined,
			ZELLIJ: undefined,
			STY: undefined,
			TERM: "xterm-256color",
			...environment,
		});
		const terminal = new RecordingTerminal();
		startTui(t, new TuiAltScreen(terminal));
		const writes = terminal.writesFrom();
		assert.ok(writes.includes(`\x1b[?${motion}h`));
		assert.equal(writes.includes("\x1b[?1003h"), motion === 1003);
		assert.ok(writes.includes("\x1b[?1006h"));
	});
}

for (const { platform, program, pasteCount } of [
	{ platform: "win32", program: undefined, pasteCount: 1 },
	{ platform: "win32", program: "vscode", pasteCount: 0 },
	{ platform: "win32", program: "Tabby", pasteCount: 0 },
	{ platform: "linux", program: undefined, pasteCount: 0 },
] as const) {
	await it(`handles right-click paste on ${platform} in ${program ?? "a native terminal"}`, (t) => {
		t.mock.property(process, "platform", platform);
		setTerminalEnv(t, { TERM_PROGRAM: program });
		const terminal = new VirtualTerminal();
		const onRightClickPaste = t.mock.fn();
		startTui(t, new TuiAltScreen(terminal, undefined, undefined, { onRightClickPaste }));
		terminal.sendInput("\x1b[<2;1;1M");
		assert.strictEqual(onRightClickPaste.mock.callCount(), pasteCount);
		terminal.sendInput("\x1b[<2;1;1m");
		assert.strictEqual(onRightClickPaste.mock.callCount(), pasteCount, "release must not paste");
	});
}

// #9758: wheel line counts can change at runtime; Alt keeps its multiplier.
await it("applies runtime wheel line count updates", async () => {
	const terminal = new VirtualTerminal(20, 4);
	const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
	const deltas: Array<number | undefined> = [];
	tui.addChild(
		new MouseRegion(new Text("wheel target", 0, 0), (event) => {
			if (event.type !== "wheel") {
				return;
			}
			deltas.push(event.wheelDelta);
			return { handled: true };
		}),
	);
	tui.start();
	try {
		await terminal.waitForRender(tui);
		terminal.sendInput("\x1b[<64;1;1M");
		tui.setWheelScrollLines(2);
		terminal.sendInput("\x1b[<65;1;1M");
		terminal.sendInput("\x1b[<72;1;1M");
		assert.deepStrictEqual(deltas, [-3, 2, -10]);
	} finally {
		tui.stop();
	}
});

await it("searches normalized rendered transcript text across rows", () => {
	assert.deepStrictEqual(findAltScreenSearchMatches(["alpha QUICK", "brown fox"], "quick brown"), [
		{
			segments: [
				{ row: 0, startCol: 6, endCol: 11 },
				{ row: 1, startCol: 0, endCol: 5 },
			],
		},
	]);
});

await it("maps normalized ASCII and Unicode search matches back to rendered columns", () => {
	assert.deepStrictEqual(findAltScreenSearchMatches(["\x1b[31mfoo  bar\x1b[0m", "A界🙂éZ"], "oo   bar\nA界🙂é"), [
		{
			segments: [
				{ row: 0, startCol: 1, endCol: 3 },
				{ row: 0, startCol: 5, endCol: 8 },
				{ row: 1, startCol: 0, endCol: 6 },
			],
		},
	]);
});

await it("reuses indexed transcript matches until the query or rendered lines change", () => {
	const index = new AltScreenSearchIndex();
	const initial = index.search(["alpha needle", "omega"], "needle");
	assert.strictEqual(initial.changed, true);
	assert.strictEqual(initial.matches.length, 1);

	const cached = index.search(["alpha needle", "omega"], "needle");
	assert.strictEqual(cached.changed, false);

	const changedQuery = index.search(["alpha needle", "omega"], "omega");
	assert.strictEqual(changedQuery.changed, true);
	assert.deepStrictEqual(changedQuery.matches[0]?.segments, [{ row: 1, startCol: 0, endCol: 5 }]);

	const changedLines = index.search(["alpha needle", "no match"], "omega");
	assert.strictEqual(changedLines.changed, true);
	assert.deepStrictEqual(changedLines.matches, []);
});

await it("renders transcript search with a muted placeholder and right-aligned controls", () => {
	const component = new AltScreenSearchComponent(() => {});
	const rendered = component.render(48);
	const lines = rendered.map((line) => stripTerminalSequences(line));

	assert.strictEqual(lines.length, 3);
	assert.ok(lines.every((line) => visibleWidth(line) === 48));
	assert.match(lines[0] ?? "", /^┌─+┐$/);
	assert.match(lines[1] ?? "", /^│ Find in transcript +│$/);
	assert.ok(rendered[1]?.includes("\x1b[2m"));
	assert.match(lines[2] ?? "", /^└─+ ↑ Shift\+Enter · ↓ Enter ─┘$/);
	const controls = lines[2] ?? "";
	assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("↑")), -1);
	assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("Shift+Enter") + 5), -1);
	assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("·")), undefined);
	assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("↓")), 1);
	assert.strictEqual(component.getNavigationDirectionAt(2, controls.lastIndexOf("Enter") + 2), 1);

	component.handleInput("n");
	component.setResult(0, 2);
	const populatedRender = component.render(48);
	const populated = populatedRender.map((line) => stripTerminalSequences(line));
	assert.ok(populated[1]?.includes("n"));
	assert.ok(populated[1]?.includes("1/2"));
	assert.ok(populatedRender[1]?.includes("\x1b[2m 1/2 \x1b[22m"));
	assert.ok(!populated.some((line) => line.includes("Find in transcript")));
});

await it("navigates transcript search with hoverable arrow buttons and toggles it with its shortcut", async () => {
	const terminal = new RecordingTerminal(120, 6);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		searchNavigationButtonStyle: (text, hovered) => `${hovered ? "\x1b[45m" : "\x1b[44m"}${text}\x1b[49m`,
	});
	tui.addChild(new Text("needle one\nmiddle\nneedle two\nend", 0, 0));
	tui.start();
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput("needle");
	await terminal.waitForRender(tui);
	let viewport = terminal.getViewport();
	assert.ok(viewport.some((line) => line.includes("1/2")));
	assert.ok(viewport.some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

	let arrowRow = viewport.findIndex((line) => line.includes("↑") && line.includes("↓"));
	let arrowColumn = viewport[arrowRow]?.lastIndexOf("Enter") ?? -1;
	assert.ok(arrowRow >= 0 && arrowColumn >= 0);
	const hoverEventCount = terminal.events.length;
	terminal.sendInput(`\x1b[<35;${arrowColumn + 1};${arrowRow + 1}M`);
	await terminal.waitForRender(tui);
	assert.ok(
		terminal.events
			.slice(hoverEventCount)
			.some((event) => event.type === "write" && event.data.includes("\x1b[45m↓ Enter\x1b[49m")),
	);
	terminal.sendInput(`\x1b[<0;${arrowColumn + 1};${arrowRow + 1}M`);
	await terminal.waitForRender(tui);
	viewport = terminal.getViewport();
	assert.ok(viewport.some((line) => line.includes("2/2")));
	assert.ok(viewport.some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

	arrowRow = viewport.findIndex((line) => line.includes("↑") && line.includes("↓"));
	arrowColumn = (viewport[arrowRow]?.indexOf("Shift+Enter") ?? -3) + 3;
	assert.ok(arrowRow >= 0 && arrowColumn >= 0);
	terminal.sendInput(`\x1b[<0;${arrowColumn + 1};${arrowRow + 1}M`);
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));
	assert.ok(terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

	terminal.sendInput("\x1b[102;6u");
	await terminal.waitForRender(tui);
	assert.ok(!terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
	tui.stop();
});

await it("does not treat transcript box drawing as search navigation buttons", async (t) => {
	const terminal = new VirtualTerminal(80, 10);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(
		new Text(
			[
				"needle one",
				"middle",
				"needle two",
				"filler",
				"┌────────────────────────────────────────┐",
				"│ box                                    │",
				"└────────────────────────────────────────┘",
				"end",
			].join("\n"),
			0,
			0,
		),
	);
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput("needle");
	await terminal.waitForRender(tui);
	let viewport = terminal.getViewport();
	assert.ok(viewport.some((line) => line.includes("1/2")));
	assert.ok(!viewport.some((line) => line.includes("2/2")));

	const boxBottomRow = viewport.findIndex((line) => line.startsWith("└"));
	assert.ok(boxBottomRow >= 0);
	terminal.sendInput(`\x1b[<0;24;${boxBottomRow + 1}M`);
	await terminal.waitForRender(tui);

	viewport = terminal.getViewport();
	assert.ok(viewport.some((line) => line.includes("1/2")));
	assert.ok(!viewport.some((line) => line.includes("2/2")));
});

await it("uses configured styles for current and non-current search matches", async () => {
	const terminal = new RecordingTerminal(60, 4);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		searchMatchStyle: (text) => `\x1b[41m${text}\x1b[49m`,
		searchCurrentMatchStyle: (text) => `\x1b[42m${text}\x1b[49m`,
	});
	tui.addChild(new Text("needle first\nmiddle\nneedle second\nend", 0, 0));
	tui.start();
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput("needle");
	await terminal.waitForRender(tui);

	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[42mneedle\x1b[49m")));
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[41mneedle\x1b[49m")));
	tui.stop();
});

// #9549: scroll frames reuse earlier output; search must still see content that changed in between.
await it("keeps search matches current across view-only scroll frames and content changes", async (t) => {
	const terminal = new RecordingTerminal(60, 8);
	const tui = new TuiAltScreen(terminal);
	const lines = Array.from({ length: 12 }, (_, index) => (index === 4 ? "line 5 needle one" : `line ${index + 1}`));
	const transcriptText = new Text(lines.join("\n"), 0, 0);
	const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
	tui.setLayoutRoot(transcript);
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput("needle");
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport().some((line) => line.includes("1/1")));

	for (let index = 0; index < 3; index++) {
		terminal.sendInput("\x1b[<65;1;4M");
	}
	await terminal.waitForRender(tui);
	const scrolledTop = transcript.scrollTop;
	assert.ok(scrolledTop > 0);

	lines[10] = "line 11 needle two";
	transcriptText.setText(lines.join("\n"));
	tui.requestRender();
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));

	terminal.sendInput("\x1b[103;6u");
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
	assert.ok(terminal.getViewport().some((line) => line.includes("line 11 needle two")));
});

await it("searches the transcript with Ctrl+Shift+F and restores editor focus on close", async (t) => {
	const terminal = new RecordingTerminal(60, 8);
	const tui = new TuiAltScreen(terminal);
	const transcriptText = new Text(
		Array.from({ length: 12 }, (_, index) => {
			if (index === 4) {
				return "line 5 needle one";
			}
			if (index === 9) {
				return "line 10 needle two";
			}
			return `line ${index + 1}`;
		}).join("\n"),
		0,
		0,
	);
	const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
	const editorInputs: string[] = [];
	const editor = {
		focused: false,
		render: () => ["editor"],
		invalidate: () => {},
		handleInput: (data: string) => editorInputs.push(data),
	};
	tui.setLayoutRoot(
		new VStack([
			{ component: transcript, basis: 0, grow: 1, minSize: 1 },
			{ component: editor, basis: 1, shrink: 0 },
		]),
	);
	tui.setFocus(editor);
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput("needle");
	await terminal.waitForRender(tui);
	assert.strictEqual(transcript.isFollowingEnd, false);
	assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
	assert.ok(terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
	assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));
	assert.deepStrictEqual(editorInputs, []);
	assert.ok(
		terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[1;7mneedle\x1b[22;27m")),
	);

	for (let index = 0; index < 6; index++) {
		terminal.sendInput("\x1b[<64;1;4M");
	}
	await terminal.waitForRender(tui);
	assert.strictEqual(transcript.scrollTop, 0);
	assert.ok(terminal.getViewport().some((line) => line.includes("needle") && line.includes("2/2")));

	terminal.sendInput("\x07");
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));
	assert.ok(terminal.getViewport().some((line) => line.includes("line 5 needle one")));

	terminal.sendInput("\x1b[103;6u");
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
	assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));

	terminal.sendInput("\x1b");
	terminal.sendInput("x");
	await terminal.waitForRender(tui);
	assert.ok(!terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
	assert.deepStrictEqual(editorInputs, ["x"]);
});

await it("dispatches repeated clicks to nested mouse regions without copying text or breaking drag selection", async (t) => {
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	let clicks = 0;
	tui.addChild(
		new MouseRegion(new Text("clickable\nselectable", 0, 0), (event) => {
			if (event.type !== "click") {
				return;
			}
			clicks += 1;
			return { handled: true };
		}),
	);
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<0;2;1m");
	// A terminal can report button motion without the pointer leaving its cell.
	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<32;2;1M");
	terminal.sendInput("\x1b[<0;2;1m");
	await terminal.waitForRender(tui);
	assert.strictEqual(clicks, 2);

	// Returning to the press cell after a drag is not a click.
	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<32;3;1M");
	terminal.sendInput("\x1b[<32;2;1M");
	terminal.sendInput("\x1b[<0;2;1m");
	await terminal.waitForRender(tui);
	assert.strictEqual(clicks, 2);

	// A press below the text clamps to its last row, but a release on that row is in a different cell.
	terminal.sendInput("\x1b[<0;2;4M");
	terminal.sendInput("\x1b[<32;2;4M");
	terminal.sendInput("\x1b[<0;2;2m");
	assert.strictEqual(clicks, 2);
	// The next click on that word is a single click, not a double-click selection.
	terminal.sendInput("\x1b[<0;2;2M");
	terminal.sendInput("\x1b[<0;2;2m");
	await terminal.waitForRender(tui);
	assert.strictEqual(clicks, 3);
	assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;4;2M");
	terminal.sendInput("\x1b[<0;4;2m");
	await terminal.waitForRender(tui);
	assert.strictEqual(clicks, 3);
	assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b]52;c;")));
});

// #10769
await it("scrolls the transcript on wheel input a focused overlay does not handle", async (t) => {
	const terminal = new VirtualTerminal(20, 6);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text(numberedLines(12).join("\n"), 0, 0));
	const overlay = new InputOverlay();
	startTui(t, tui);
	await terminal.waitForRender(tui);
	const topBefore = tui.viewportTop;
	tui.showOverlay(overlay, { anchor: "top-left", width: 10 });
	await terminal.waitForRender(tui);
	assert.strictEqual(overlay.focused, true);

	terminal.sendInput("\x1b[<64;3;1M");
	await terminal.waitForRender(tui);
	assert.ok(tui.viewportTop < topBefore);
	assert.deepStrictEqual(overlay.inputs, []);
});

await it("focuses and captures drag gestures for mouse-aware components", async (t) => {
	const terminal = new VirtualTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	const events: string[] = [];
	const component = {
		render: () => ["control"],
		invalidate: () => {},
		handleMouse: (event: TuiMouseEvent) => {
			events.push(event.type);
			return event.type === "press" ? { handled: true, capture: true, focus: true } : { handled: true };
		},
	};
	tui.addChild(component);
	startTui(t, tui);
	await terminal.waitForRender(tui);

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;5;2M");
	terminal.sendInput("\x1b[<0;5;2m");
	await terminal.waitForRender(tui);

	assert.deepStrictEqual(events, ["press", "drag", "release"]);
	assert.strictEqual(tui.getFocusedComponent(), component);

	// The release ended the capture, so a later press below the component no longer reaches it.
	terminal.sendInput("\x1b[<0;5;2M");
	terminal.sendInput("\x1b[<0;5;2m");
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(events, ["press", "drag", "release"]);
});

await it("reports consecutive click counts to component-owned controls", async () => {
	const terminal = new VirtualTerminal(20, 1);
	const tui = new TuiAltScreen(terminal);
	const clickCounts: number[] = [];
	tui.addChild({
		render: () => ["control"],
		invalidate: () => {},
		handleMouse: (event) => {
			if (event.type === "press") {
				return { handled: true };
			}
			if (event.type === "click") {
				clickCounts.push(event.clickCount ?? 0);
				return { handled: true };
			}
			return;
		},
	});
	tui.start();
	await terminal.waitForRender(tui);

	for (let count = 0; count < 3; count++) {
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
	}
	await terminal.waitForRender(tui);
	assert.deepStrictEqual(clickCounts, [1, 2, 3]);
	tui.stop();
});

await it("does not rerender for handled no-op pointer motion", async () => {
	const terminal = new RecordingTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	let renderCount = 0;
	tui.addChild({
		render: () => {
			renderCount += 1;
			return ["hover target"];
		},
		invalidate: () => {},
		handleMouse: (event) => (event.type === "move" ? { handled: true } : undefined),
	});
	tui.start();
	await terminal.waitForRender(tui);
	const renderedBeforeMotion = renderCount;
	const writesBeforeMotion = terminal.events.filter((event) => event.type === "write").length;

	terminal.sendInput("\x1b[<35;1;1M");
	await terminal.waitForRender(tui);
	assert.strictEqual(renderCount, renderedBeforeMotion);
	assert.strictEqual(terminal.events.filter((event) => event.type === "write").length, writesBeforeMotion);
	tui.stop();
});

await it("lets mouse-aware components consume wheel events before viewport scrolling", async (t) => {
	const terminal = new VirtualTerminal(20, 3);
	const tui = new TuiAltScreen(terminal);
	let wheelEvents = 0;
	tui.addChild(
		new MouseRegion(new Text(numberedLines(8).join("\n"), 0, 0), (event) => {
			if (event.type !== "wheel") {
				return;
			}
			wheelEvents += 1;
			return { handled: true };
		}),
	);
	startTui(t, tui);
	await terminal.waitForRender(tui);
	const viewportTop = tui.viewportTop;

	terminal.sendInput("\x1b[<64;1;1M");
	await terminal.waitForRender(tui);
	assert.strictEqual(wheelEvents, 1);
	assert.strictEqual(tui.viewportTop, viewportTop);
});

await it("gives viewport keys to a focused overlay", async (t) => {
	const terminal = new VirtualTerminal(20, 6);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text(numberedLines(12).join("\n"), 0, 0));
	const overlay = new InputOverlay();
	startTui(t, tui);
	await terminal.waitForRender(tui);
	const topBefore = tui.viewportTop;
	const handle = tui.showOverlay(overlay);
	await terminal.waitForRender(tui);
	assert.strictEqual(overlay.focused, true);

	const keys = ["\x1b[5~", "\x1b[6~", "\x1bOH", "\x1bOF"];
	for (const key of keys) {
		terminal.sendInput(key);
	}
	await terminal.waitForRender(tui);

	assert.deepStrictEqual(overlay.inputs, keys);
	assert.strictEqual(tui.viewportTop, topBefore);

	handle.hide();
	await terminal.waitForRender(tui);
	terminal.sendInput("\x1b[5~");
	await terminal.waitForRender(tui);
	assert.ok(tui.viewportTop < topBefore);
});

await it("keeps viewport scrolling when an overlay is not focused", async (t) => {
	const terminal = new VirtualTerminal(20, 6);
	const tui = new TuiAltScreen(terminal);
	const editor = new InputOverlay();
	tui.addChild(new Text(numberedLines(12).join("\n"), 0, 0));
	tui.setFocus(editor);
	startTui(t, tui);
	await terminal.waitForRender(tui);
	const topBefore = tui.viewportTop;

	const hidden = tui.showOverlay(new InputOverlay());
	hidden.setHidden(true);
	const nonCapturing = new InputOverlay();
	tui.showOverlay(nonCapturing, { nonCapturing: true });
	const unfocused = new InputOverlay();
	const unfocusedHandle = tui.showOverlay(unfocused);
	unfocusedHandle.unfocus();
	await terminal.waitForRender(tui);
	assert.strictEqual(nonCapturing.focused, false);
	assert.strictEqual(unfocused.focused, false);

	terminal.sendInput("\x1b[5~");
	terminal.sendInput("\x1b[<64;10;3M");
	await terminal.waitForRender(tui);
	assert.ok(tui.viewportTop < topBefore);
	assert.deepStrictEqual(nonCapturing.inputs, []);
	assert.deepStrictEqual(unfocused.inputs, []);
});

await it("keeps viewport scrolling while transcript search is focused", async (t) => {
	const terminal = new VirtualTerminal(20, 6);
	const tui = new TuiAltScreen(terminal);
	tui.addChild(new Text(numberedLines(12).join("\n"), 0, 0));
	startTui(t, tui);
	await terminal.waitForRender(tui);
	const topBefore = tui.viewportTop;

	terminal.sendInput("\x1b[102;6u");
	await terminal.waitForRender(tui);
	assert.ok(terminal.getViewport().some((line) => line.includes("↑ ↓")));

	terminal.sendInput("\x1b[5~");
	terminal.sendInput("\x1b[<64;1;4M");
	await terminal.waitForRender(tui);
	assert.ok(tui.viewportTop < topBefore);
	assert.ok(terminal.getViewport().some((line) => line.includes("↑ ↓")));
});

await it("defers viewport keys to a focused list instead of scrolling the transcript (#7629)", async (t) => {
	const terminal = new VirtualTerminal(20, 6);
	const tui = new TuiAltScreen(terminal);
	const list = new SelectList(
		Array.from({ length: 12 }, (_, index) => ({ value: `item-${index}`, label: `item-${index}` })),
		3,
		{
			selectedPrefix: (text) => text,
			selectedText: (text) => text,
			description: (text) => text,
			scrollInfo: (text) => text,
			noMatch: (text) => text,
		},
	);
	tui.addChild(new Text(numberedLines(12).join("\n"), 0, 0));
	tui.addChild(list);
	tui.setFocus(list);
	startTui(t, tui);
	await terminal.waitForRender(tui);
	const topBefore = tui.viewportTop;

	terminal.sendInput("\x1b[6~"); // PageDown
	terminal.sendInput("\x1b[1;5H"); // Ctrl+Home
	await terminal.waitForRender(tui);
	assert.strictEqual(list.getSelectedItem()?.value, "item-3");
	assert.strictEqual(tui.viewportTop, topBefore);
});

await it("gives viewport keys back to the transcript when editor autocomplete closes (#7629)", async () => {
	const terminal = new VirtualTerminal(40, 8);
	const tui = new TuiAltScreen(terminal);
	const editor = new Editor(tui, defaultEditorTheme);
	let submitted = "";
	editor.onSubmit = (text) => {
		submitted = text;
	};
	editor.setAutocompleteProvider({
		getSuggestions: async () => ({
			items: Array.from({ length: 12 }, (_, index) => ({
				value: `/command-${index}`,
				label: `command-${index}`,
			})),
			prefix: "/",
		}),
		applyCompletion: (lines, cursorLine, _cursorCol, item) => ({
			lines: lines.map((line, index) => (index === cursorLine ? item.value : line)),
			cursorLine,
			cursorCol: item.value.length,
		}),
	});
	tui.addChild(new Text(numberedLines(30).join("\n"), 0, 0));
	tui.addChild(editor);
	tui.setFocus(editor);
	tui.start();
	await terminal.waitForRender(tui);

	terminal.sendInput("/");
	await setImmediate();
	await terminal.waitForRender(tui);
	assert.strictEqual(editor.isShowingAutocomplete(), true);
	const topWithMenu = tui.viewportTop;
	terminal.sendInput("\x1b[6~"); // PageDown pages the menu
	await terminal.waitForRender(tui);
	assert.strictEqual(tui.viewportTop, topWithMenu);

	terminal.sendInput("\r");
	await terminal.waitForRender(tui);
	assert.strictEqual(submitted, "/command-5");
	assert.strictEqual(editor.isShowingAutocomplete(), false);
	const topWithoutMenu = tui.viewportTop;
	terminal.sendInput("\x1b[5~"); // PageUp scrolls the transcript again
	await terminal.waitForRender(tui);
	assert.ok(tui.viewportTop < topWithoutMenu);
	tui.stop();
});
