import assert from "node:assert";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
	AltScreenSearchComponent,
	AltScreenSearchIndex,
	findAltScreenSearchMatches,
} from "../src/alt-screen-search.ts";
import { Box } from "../src/components/box.ts";
import { Editor } from "../src/components/editor.ts";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { Loader } from "../src/components/loader.ts";
import { Markdown } from "../src/components/markdown.ts";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { SelectList } from "../src/components/select-list.ts";
import { Spacer } from "../src/components/spacer.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { onAsyncImageReady, setAsyncImageTranscoder } from "../src/image-encoding.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { persistKittyImageCache } from "../src/kitty-unicode.ts";
import { copySelectionSource, renderForSelectionReader } from "../src/selection-source.ts";
import {
	encodeKitty,
	getCapabilities,
	hyperlink,
	isSixelImageLine,
	parseTmuxProbeOutput,
	registerKittyImageMetadata,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setSixelEncoder,
} from "../src/terminal-image.ts";
import { Container, CURSOR_MARKER, renderFakeCursor, type TuiMouseEvent } from "../src/tui.ts";
import {
	MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES,
	MAX_CACHED_OFFSCREEN_KITTY_IMAGES,
	TuiAltScreen,
} from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { getOsc8LinkAtColumn, stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { defaultEditorTheme, defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";

function directITerm(t: TestContext, version?: string): void {
	const original = process.env;
	process.env = { ...original, TERM_PROGRAM: "iTerm.app", TERM: "xterm-256color" };
	delete process.env.TMUX;
	delete process.env.LC_TERMINAL_VERSION;
	if (version === undefined) delete process.env.TERM_PROGRAM_VERSION;
	else process.env.TERM_PROGRAM_VERSION = version;
	t.after(() => {
		process.env = original;
	});
}

class InputOverlay {
	focused = false;
	inputs: string[] = [];

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	render(): string[] {
		return ["overlay"];
	}

	invalidate(): void {}
}

class RecordingTerminal extends VirtualTerminal {
	readonly supportsInsertDeleteLines = true;
	readonly events: Array<{ type: "write"; data: string } | { type: "start" } | { type: "stop" }> = [];

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.events.push({ type: "start" });
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.events.push({ type: "write", data });
		super.write(data);
	}

	writesFrom(event = 0): string {
		return this.events
			.slice(event)
			.filter((item) => item.type === "write")
			.map((item) => item.data)
			.join("");
	}

	override stop(): void {
		this.events.push({ type: "stop" });
		super.stop();
	}
}

describe("TuiAltScreen", () => {
	it("writes nothing for identical frames and restores the cursor after row updates", (t) => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, false);
		let lines = [`a${CURSOR_MARKER}b`, "second row"];
		tui.addChild({ render: () => lines, invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();

		let from = terminal.events.length;
		tui.renderNow();
		assert.equal(terminal.events.length, from, "an unchanged frame with a hidden cursor must not write");

		tui.setShowHardwareCursor(true);
		tui.renderNow();
		assert.ok(terminal.writesFrom(from).includes("\x1b[1;2H\x1b[?25h"));

		from = terminal.events.length;
		tui.renderNow();
		assert.equal(terminal.events.length, from, "an unchanged frame with a visible cursor must not write");

		lines = [`ab${CURSOR_MARKER}`, "second row"];
		tui.renderNow();
		assert.ok(terminal.writesFrom(from).includes("\x1b[1;3H\x1b[?25h"));
		assert.ok(!terminal.writesFrom(from).includes("\x1b[2K"), "moving only the cursor must not repaint rows");

		from = terminal.events.length;
		lines = [`ab${CURSOR_MARKER}`];
		tui.renderNow();
		assert.ok(terminal.writesFrom(from).includes("\x1b[2;1H\x1b[2K"), "clear the removed row");
		assert.ok(terminal.writesFrom(from).includes("\x1b[1;3H\x1b[?25h"), "restore the cursor after painting");

		from = terminal.events.length;
		lines = ["ab"];
		tui.renderNow();
		assert.ok(terminal.writesFrom(from).includes("\x1b[?25l"), "hide the cursor when its marker disappears");
	});

	it("shows the cursor again after an overlay hides it between frames", (t) => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, true);
		tui.addChild({ render: () => [`a${CURSOR_MARKER}b`], invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();

		// The overlay hides the hardware cursor immediately, but never paints a frame of its own.
		const overlay = tui.showOverlay(new InputOverlay());
		overlay.hide();
		const from = terminal.events.length;
		tui.renderNow();
		const output = terminal.writesFrom(from);
		assert.ok(output.includes("\x1b[1;2H\x1b[?25h"));
		assert.ok(!output.includes("\x1b[2K"));
	});

	it("does not leak cursor markers while selecting after the caret", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect: false });
		// Regression for #9257 and #9332: selection slicing must not duplicate cursor markers.
		tui.addChild({
			render: () => [`ab${CURSOR_MARKER}cdefghij`],
			invalidate() {},
		});

		tui.start();
		await terminal.waitForRender(tui);
		const eventCount = terminal.events.length;

		terminal.sendInput("\x1b[<0;5;1M");
		terminal.sendInput("\x1b[<32;7;1M");
		await terminal.waitForRender(tui);

		const output = terminal.events
			.slice(eventCount)
			.filter((event) => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(output.includes("\x1b[7m"), "dragged text should be highlighted");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		terminal.sendInput("\x1b[<0;7;1m");
		tui.stop();
	});

	it("renders a terminal-height viewport and preserves manual scroll position", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		tui.addChild(text);
		tui.start();
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10"],
		);
		assert.strictEqual(tui.isFollowingOutput, true);

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 6", "line 7", "line 8", "line 9"],
		);
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(tui.isFollowingOutput, false);

		text.setText(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 6", "line 7", "line 8", "line 9"],
		);

		tui.stop();
	});

	it("shows a clickable jump-to-end indicator on the transcript's last row while scrolled up", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => "\x1b[7m ↓ Jump to end \x1b[27m",
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender(tui);
		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.strictEqual(terminal.getViewport()[3], "line 7  ↓ Jump to end         ");
		assert.strictEqual(terminal.getViewport()[4]?.trimEnd(), "editor");

		// Pressing next to the label starts a selection instead of jumping.
		terminal.sendInput("\x1b[<0;2;4M");
		terminal.sendInput("\x1b[<0;2;4m");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.isFollowingEnd, false);

		terminal.sendInput("\x1b[<0;15;4M");
		terminal.sendInput("\x1b[<0;15;4m");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.isFollowingEnd, true);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "editor", "footer"],
		);
		tui.stop();
	});

	it("keeps jump-to-end near dense text, preferring a blank separator but leaving the editor alone", (t) => {
		const terminal = new RecordingTerminal(30, 4);
		const tui = new TuiAltScreen(terminal, true, undefined, { scrollToEndIndicator: () => "Jump" });
		const dense = "the latest visible message";
		const transcript = new ScrollView(new Text(`\n${dense}\n${dense}\n${dense}\ntail`, 0, 0), {
			primary: true,
			follow: "end",
			scrollbar: "auto",
		});
		let separator = "";
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 3 },
				{ component: { render: () => [separator], invalidate() {} }, basis: 1 },
			]),
		);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		tui.scrollToTop();
		tui.renderNow();
		assert.ok(tui.getScreenLines()[2]!.includes(dense));
		assert.ok(tui.getScreenLines()[3]!.includes("Jump"));
		separator = CURSOR_MARKER;
		tui.renderNow();
		assert.ok(tui.getScreenLines()[0]!.includes("Jump"));
		assert.ok(tui.getScreenLines()[2]!.includes(dense));
		tui.scrollBy(1);
		tui.renderNow();
		assert.ok(tui.getScreenLines()[2]!.includes("Jump"));
		assert.ok(!tui.getScreenLines()[3]!.includes("Jump"));

		// Showing a selection action in the separator must not move Jump over the selected text.
		separator = "";
		tui.renderNow();
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<32;24;3M");
		terminal.sendInput("\x1b[<0;24;3m");
		separator = "Reply";
		tui.renderNow();
		const lines = tui.getScreenLines().map(stripTerminalSequences);
		assert.ok(lines[1]!.includes(dense) && lines[2]!.includes(dense));
		assert.ok(lines[3]!.includes("Reply"));
	});

	it("keeps the jump-to-end indicator centered as the auto scrollbar hides and reappears", async () => {
		// Regression test for #9136: auto scrollbar visibility must not move the indicator.
		const terminal = new VirtualTerminal(80, 6);
		const label = " ↓ Jump to latest message · End ";
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => label,
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true, scrollbar: "auto", scrollbarHideDelayMs: 0 },
		);
		tui.setLayoutRoot(transcript);
		tui.start();
		try {
			await terminal.waitForRender(tui);

			// Scrolling over the track keeps the scrollbar visible until the pointer leaves.
			terminal.sendInput("\x1b[<64;80;1M");
			await terminal.waitForRender(tui);
			assert.strictEqual(transcript.isScrollbarVisible, true);
			assert.strictEqual(transcript.isFollowingEnd, false);
			const scrollTop = transcript.scrollTop;
			const visibleColumn = terminal.getViewport()[5].indexOf(label);

			// Leaving the track lets the auto-hide timer expire without changing the content.
			terminal.sendInput("\x1b[<35;79;1M");
			await terminal.waitForRender(tui);
			assert.strictEqual(transcript.isScrollbarVisible, false);
			assert.strictEqual(transcript.scrollTop, scrollTop);
			const hiddenColumn = terminal.getViewport()[5].indexOf(label);

			terminal.sendInput("\x1b[<35;80;1M");
			await terminal.waitForRender(tui);
			assert.strictEqual(transcript.isScrollbarVisible, true);
			assert.strictEqual(transcript.scrollTop, scrollTop);
			const revealedColumn = terminal.getViewport()[5].indexOf(label);

			assert.deepStrictEqual([visibleColumn, hiddenColumn, revealedColumn], [24, 24, 24]);
		} finally {
			tui.stop();
		}
	});

	it("leaves the scrollbar visible and clickable when the jump-to-end indicator spans the transcript", async () => {
		// Regression coverage for #9136: centering must not paint or capture clicks over the scrollbar.
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => "↓".repeat(30),
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.isFollowingEnd, false);

		// The indicator must not intercept a press on the scrollbar's last column.
		assert.strictEqual(terminal.getViewport()[3], `${"↓".repeat(29)}┃`);
		terminal.sendInput("\x1b[<0;30;4M");
		terminal.sendInput("\x1b[<0;30;4m");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.isFollowingEnd, false);
		tui.stop();
	});

	it("never shows the jump-to-end indicator for a primary scroll view without follow-end", async () => {
		const terminal = new VirtualTerminal(30, 3);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
		});
		const transcript = new ScrollView(new Text("one\ntwo\nthree\nfour\nfive", 0, 0), { primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender(tui);

		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));
		tui.stop();
	});

	it("keeps an explicit dock fixed while the transcript scrolls", async () => {
		const terminal = new RecordingTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const dock = new VStack([new Text("editor", 0, 0), new Text("footer", 0, 0)]);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: dock, basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "editor", "footer"],
		);

		// Wheel over the dock falls back to the primary transcript scroll view.
		const beforeWheel = terminal.events.length;
		terminal.sendInput("\x1b[<64;1;6M");
		await terminal.waitForRender(tui);
		const wheel = terminal.writesFrom(beforeWheel);
		assert.deepEqual(wheel.match(/\x1b\[\?2026[hl]/g), ["\x1b[?2026h", "\x1b[?2026l"]);
		assert.match(wheel, /^\x1b\[\?2026h.*\x1b\[1;4r.*\x1b\[1L.*\x1b\[r.*line 4.*\x1b\[\?2026l$/);
		assert.doesNotMatch(wheel, /line [5-7]|editor|footer/);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7", "editor", "footer"],
		);
		assert.strictEqual(transcript.isFollowingEnd, false);

		transcriptText.setText(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7", "editor", "footer"],
		);

		tui.scrollToBottom();
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10", "editor", "footer"],
		);
		tui.stop();
	});

	it("repairs changed rows during a scroll and leaves fixed rows and the editor cursor in place", async (t) => {
		const terminal = new RecordingTerminal(30, 12);
		const tui = new TuiAltScreen(terminal, true);
		t.after(() => tui.stop({ preserveScreen: true }));
		const rows = Array.from({ length: 30 }, (_, i) => `entry ${i}`);
		const view = new ScrollView({ render: () => rows, invalidate() {} }, { primary: true });
		const editor = { render: () => [`> ${CURSOR_MARKER}`], invalidate() {} };
		tui.setLayoutRoot(
			new VStack([new Text("header", 0, 0), { component: view, basis: 0, grow: 1, minSize: 1 }, editor]),
		);
		tui.start();
		tui.renderNow();
		const from = terminal.events.length;
		rows[5] = "updated";
		view.scrollBy(2);
		tui.renderNow();
		const writes = terminal.writesFrom(from);
		assert.match(writes, /\x1b\[2;11r.*\x1b\[2M.*\x1b\[r/);
		assert.doesNotMatch(writes, /entry [2-9]/);
		await terminal.flush();
		assert.deepEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["header", ...rows.slice(2, 12), ">"],
		);
		assert.deepEqual(terminal.getCursorPosition(), { x: 2, y: 11 });
	});

	it("repaints shifted rows when the terminal transport does not pass through line moves", async (t) => {
		const terminal = new VirtualTerminal(30, 12);
		// The p2 launcher passes cursor positioning and scrolling margins, but not IL/DL.
		const write = terminal.write.bind(terminal);
		t.mock.method(terminal, "write", (data: string) => write(data.replace(/\x1b\[\d*[LM]/g, "")));
		const tui = new TuiAltScreen(terminal);
		t.after(() => tui.stop({ preserveScreen: true }));
		const rows = Array.from({ length: 20 }, (_, i) => `entry ${i}`);
		const view = new ScrollView({ render: () => rows, invalidate() {} });
		tui.setLayoutRoot(view);
		tui.start();
		tui.renderNow();
		view.scrollBy(1);
		tui.renderNow();
		assert.deepEqual(await terminal.flushAndGetViewport(), rows.slice(1, 13));
	});

	it("keeps the regular diff for sparse changes and unchanged image placements", (t) => {
		const terminal = new RecordingTerminal(30, 16);
		const tui = new TuiAltScreen(terminal);
		t.after(() => tui.stop({ preserveScreen: true }));
		const rows = Array.from({ length: 30 }, (_, i) => (i === 1 || i === 15 ? `entry ${i}` : "blank"));
		const view = new ScrollView({ render: () => rows, invalidate() {} }, { primary: true });
		tui.setLayoutRoot(view);
		tui.start();
		tui.renderNow();
		let from = terminal.events.length;
		view.scrollBy(1);
		tui.renderNow();
		assert.doesNotMatch(terminal.writesFrom(from), /\x1b\[\d+[LM]/);

		// IL/DL can erase even a stationary placement. Leave it untouched in the middle of a dense scroll.
		const image = "\x1b]1337;File=inline=1:AAAA\x07";
		for (let i = 0; i < rows.length; i++) rows[i] = `entry ${i}`;
		rows[8] = image;
		tui.renderNow();
		from = terminal.events.length;
		rows[8] = "entry 8";
		rows[9] = image;
		view.scrollBy(1);
		tui.renderNow();
		const writes = terminal.writesFrom(from);
		assert.match(writes, /entry 2/);
		assert.doesNotMatch(writes, /\x1b\[\d+[LM]|1337;File/);
	});

	it("invalidates overlays with an explicit layout root", () => {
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

	it("routes wheel input to the scroll view under the pointer", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const left = new ScrollView(new Text("a1\na2\na3\na4\na5\na6\na7", 0, 0), {
			follow: "end",
			primary: true,
		});
		const right = new ScrollView(new Text("b1\nb2\nb3\nb4\nb5\nb6\nb7", 0, 0), { follow: "end" });
		tui.setLayoutRoot(
			new HStack([
				{ component: left, basis: 10, shrink: 0 },
				{ component: right, basis: 10, shrink: 0 },
			]),
		);
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<64;15;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(left.scrollTop, 3);
		assert.strictEqual(right.scrollTop, 2);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["a4        b3", "a5        b4", "a6        b5", "a7        b6"],
		);
		tui.stop();
	});

	// #9549: re-rendering a long transcript on every wheel event saturated a core.
	it("scrolls without re-rendering components until content changes", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		let renders = 0;
		const counted = {
			render: (width: number) => {
				renders += 1;
				return text.render(width);
			},
			invalidate: () => text.invalidate(),
		};
		tui.setLayoutRoot(new ScrollView(counted, { follow: "end", primary: true }));
		tui.start();
		await terminal.waitForRender(tui);
		const initialRenders = renders;

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender(tui);
		tui.scrollBy(-1);
		await terminal.waitForRender(tui);
		assert.strictEqual(renders, initialRenders);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8"],
		);

		text.setText("changed");
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.ok(renders > initialRenders);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "changed");
		tui.stop();
	});

	it("scrolls faster while Alt is held during wheel input", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		tui.addChild(text);
		tui.start();
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 8);

		// Alt modifier sets bit 8 on the wheel button (72 = 64 + 8).
		terminal.sendInput("\x1b[<72;1;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 3);
		tui.stop();
	});

	it("does not vertically redispatch misses through horizontal layout containers", async () => {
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
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;15;1M");
		terminal.sendInput("\x1b[<0;15;1m");
		await terminal.waitForRender(tui);
		assert.strictEqual(selections, 0);
		tui.stop();
	});

	it("uses button-motion tracking inside terminal multiplexers", () => {
		const environmentKeys = ["TMUX", "ZELLIJ", "STY", "TERM"] as const;
		const previousEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
		try {
			for (const key of environmentKeys) delete process.env[key];
			process.env.TERM = "xterm-256color";
			const directTerminal = new RecordingTerminal();
			const directTui = new TuiAltScreen(directTerminal);
			directTui.start();
			const directWrites = directTerminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(directWrites.includes("\x1b[?1003h"));
			directTui.stop();

			const multiplexers = [
				{ name: "tmux environment", environment: { TMUX: "/tmp/tmux/default,1,0" } },
				{ name: "tmux TERM", environment: { TERM: "tmux-256color" } },
				{ name: "Zellij environment", environment: { ZELLIJ: "0" } },
				{ name: "Screen environment", environment: { STY: "123.session" } },
				{ name: "Screen TERM", environment: { TERM: "screen-256color" } },
			];
			for (const { name, environment } of multiplexers) {
				for (const key of environmentKeys) delete process.env[key];
				for (const [key, value] of Object.entries(environment)) process.env[key] = value;
				const terminal = new RecordingTerminal();
				const tui = new TuiAltScreen(terminal);
				tui.start();
				const writes = terminal.events
					.filter((event): event is { type: "write"; data: string } => event.type === "write")
					.map((event) => event.data)
					.join("");
				assert.ok(writes.includes("\x1b[?1002h"), `${name} should enable button-motion tracking`);
				assert.ok(!writes.includes("\x1b[?1003h"), `${name} should not enable all-motion tracking`);
				assert.ok(writes.includes("\x1b[?1006h"), `${name} should enable SGR mouse encoding`);
				tui.stop();
			}
		} finally {
			for (const key of environmentKeys) {
				const value = previousEnvironment.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("invokes the right-click paste handler only on Windows outside terminals that paste on right-click", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const termProgram = process.env.TERM_PROGRAM;
		assert.ok(platformDescriptor);
		const terminal = new VirtualTerminal();
		let pasteCount = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onRightClickPaste: () => {
				pasteCount += 1;
			},
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			delete process.env.TERM_PROGRAM;
			tui.start();
			terminal.sendInput("\x1b[<2;1;1M");
			terminal.sendInput("\x1b[<2;1;1m");
			assert.strictEqual(pasteCount, 1);

			process.env.TERM_PROGRAM = "vscode";
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);

			process.env.TERM_PROGRAM = "Tabby";
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);

			Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
			delete process.env.TERM_PROGRAM;
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);
		} finally {
			tui.stop();
			Object.defineProperty(process, "platform", platformDescriptor);
			if (termProgram === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = termProgram;
		}
	});

	it("reveals an auto scrollbar on hover and clears the hover on pointer exit or focus loss", async () => {
		const terminal = new RecordingTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "auto", scrollbarHideDelayMs: 20 },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(scrollView.isScrollbarVisible, false);

			for (const input of ["\x1b[<35;9;3M", "\x1b[O"]) {
				terminal.sendInput("\x1b[<35;10;3M");
				await terminal.waitForRender(tui);
				assert.strictEqual(scrollView.isScrollbarVisible, true);
				assert.strictEqual(scrollView.isScrollbarActive, true);
				assert.ok(terminal.getViewport().some((line) => /[│█]/.test(line)));

				terminal.sendInput(input);
				assert.strictEqual(scrollView.isScrollbarActive, false);
				await new Promise((resolve) => setTimeout(resolve, 40));
				await terminal.waitForRender(tui);
				assert.strictEqual(scrollView.isScrollbarVisible, false);
			}
		} finally {
			tui.stop();
		}
	});

	it("jumps to a scrollbar track position and continues dragging from there", async () => {
		const terminal = new RecordingTerminal(10, 10);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender(tui);
		assert.strictEqual(scrollView.scrollTop, 0);

		terminal.sendInput("\x1b[<0;10;6M");
		await terminal.waitForRender(tui);
		assert.strictEqual(scrollView.scrollTop, 20);

		terminal.sendInput("\x1b[<32;10;10M");
		await terminal.waitForRender(tui);
		assert.strictEqual(scrollView.scrollTop, 40);

		terminal.sendInput("\x1b[<0;10;10m");
		await terminal.waitForRender(tui);
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	it("ends a scrollbar drag released over an overlay opened during the drag", async () => {
		const terminal = new VirtualTerminal(30, 10);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			terminal.sendInput("\x1b[<0;30;6M");
			await terminal.waitForRender(tui);
			// The search panel opens while the drag is held, and the drag is released over it.
			terminal.sendInput("\x1b[102;6u");
			await terminal.waitForRender(tui);
			assert.ok(terminal.getViewport().some((line) => line.includes("Find in transcript")));
			terminal.sendInput("\x1b[<32;10;2M");
			terminal.sendInput("\x1b[<0;10;2m");
			await terminal.waitForRender(tui);
			const releasedTop = scrollView.scrollTop;

			// Pointer motion without a pressed button must not keep dragging the scrollbar.
			terminal.sendInput("\x1b[<35;5;9M");
			await terminal.waitForRender(tui);
			assert.strictEqual(scrollView.scrollTop, releasedTop);
		} finally {
			tui.stop();
		}
	});

	// #9758: wheel line counts can change at runtime; Alt keeps its multiplier.
	it("applies runtime wheel line count updates", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const deltas: Array<number | undefined> = [];
		tui.addChild(
			new MouseRegion(new Text("wheel target", 0, 0), (event) => {
				if (event.type !== "wheel") return undefined;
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

	for (const overscroll of ["chain", "contain"] as const) {
		it(`routes unused wheel delta with overscroll: ${overscroll}`, async () => {
			const terminal = new VirtualTerminal(20, 4);
			const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
			const inner = new ScrollView(new Text("i1\ni2\ni3\ni4\ni5\ni6", 0, 0), { overscroll });
			const outer = new ScrollView(
				new VStack([{ component: inner, basis: 2 }, new Text("tail1\ntail2\ntail3\ntail4\ntail5", 0, 0)]),
				{ primary: true },
			);
			tui.setLayoutRoot(outer);
			tui.start();
			try {
				await terminal.waitForRender(tui);

				terminal.sendInput("\x1b[<65;1;1M");
				await terminal.waitForRender(tui);
				assert.strictEqual(inner.scrollTop, 3);
				assert.strictEqual(outer.scrollTop, 0);

				terminal.sendInput("\x1b[<65;1;1M");
				await terminal.waitForRender(tui);
				assert.strictEqual(inner.scrollTop, 4);
				assert.strictEqual(outer.scrollTop, overscroll === "chain" ? 2 : 0);
			} finally {
				tui.stop();
			}
		});
	}

	it("supports configurable keyboard viewport navigation with four rows of page overlap", async () => {
		const terminal = new VirtualTerminal(20, 8);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[57421u");
		terminal.sendInput("\x1b[57421;1:3u");
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[57422u");
		terminal.sendInput("\x1b[57422;1:3u");
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		terminal.sendInput("\x1b[7^");
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[8^");
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		tui.stop();
	});

	it("searches normalized rendered transcript text across rows", () => {
		assert.deepStrictEqual(findAltScreenSearchMatches(["alpha QUICK", "brown fox"], "quick brown"), [
			{
				segments: [
					{ row: 0, startCol: 6, endCol: 11 },
					{ row: 1, startCol: 0, endCol: 5 },
				],
			},
		]);
	});

	it("maps normalized ASCII and Unicode search matches back to rendered columns", () => {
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

	it("reuses indexed transcript matches until the query or rendered lines change", () => {
		const index = new AltScreenSearchIndex();
		const initial = index.search(["alpha needle", "omega"], "needle");
		assert.strictEqual(initial.changed, true);
		assert.strictEqual(initial.matches.length, 1);

		const cached = index.search(["alpha needle", "omega"], "needle");
		assert.strictEqual(cached.changed, false);
		assert.strictEqual(cached.matches, initial.matches);

		const changedQuery = index.search(["alpha needle", "omega"], "omega");
		assert.strictEqual(changedQuery.changed, true);
		assert.notStrictEqual(changedQuery.matches, initial.matches);
		assert.deepStrictEqual(changedQuery.matches[0]?.segments, [{ row: 1, startCol: 0, endCol: 5 }]);

		const changedLines = index.search(["alpha needle", "no match"], "omega");
		assert.strictEqual(changedLines.changed, true);
		assert.deepStrictEqual(changedLines.matches, []);
	});

	it("renders transcript search with a muted placeholder and right-aligned controls", () => {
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

	it("navigates transcript search with hoverable arrow buttons and toggles it with its shortcut", async () => {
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

	it("does not treat transcript box drawing as search navigation buttons", async () => {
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
		tui.start();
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
		tui.stop();
	});

	it("uses configured styles for current and non-current search matches", async () => {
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

		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[42mneedle\x1b[49m")),
		);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[41mneedle\x1b[49m")),
		);
		tui.stop();
	});

	// #9549: scroll frames reuse earlier output; search must still see content that changed in between.
	it("keeps search matches current across view-only scroll frames and content changes", async () => {
		const terminal = new RecordingTerminal(60, 8);
		const tui = new TuiAltScreen(terminal);
		const lines = Array.from({ length: 12 }, (_, index) => (index === 4 ? "line 5 needle one" : `line ${index + 1}`));
		const transcriptText = new Text(lines.join("\n"), 0, 0);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender(tui);
		assert.ok(terminal.getViewport().some((line) => line.includes("1/1")));

		for (let index = 0; index < 3; index++) terminal.sendInput("\x1b[<65;1;4M");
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
		tui.stop();
	});

	it("searches the transcript with Ctrl+Shift+F and restores editor focus on close", async () => {
		const terminal = new RecordingTerminal(60, 8);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(
			Array.from({ length: 12 }, (_, index) => {
				if (index === 4) return "line 5 needle one";
				if (index === 9) return "line 10 needle two";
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
		tui.start();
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

		for (let index = 0; index < 6; index++) terminal.sendInput("\x1b[<64;1;4M");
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

		tui.stop();
	});

	it("scrolls the transcript by half a page with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.halfPageUp": "ctrl+u",
				"tui.altScreen.halfPageDown": "ctrl+d",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x15");
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.viewportTop, 15);

			terminal.sendInput("\x04");
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("scrolls the transcript by one line with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.lineUp": "ctrl+y",
				"tui.altScreen.lineDown": "ctrl+e",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x19");
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.viewportTop, 19);

			terminal.sendInput("\x05");
			await terminal.waitForRender(tui);
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("routes Home and End to the focused component and Ctrl+Home/End to the transcript", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(
			new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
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
		tui.start();
		await terminal.waitForRender(tui);

		const bottom = transcript.scrollTop;
		assert.ok(bottom > 0);

		// #10314: unmodified Home/End belong to the editor in every UI mode.
		const editorKeys = ["\x1bOH", "\x1b[F", "\x1b[57423u", "\x1b[5;5~", "\x1b[6;5~"];
		for (const input of editorKeys) terminal.sendInput(input);
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.scrollTop, bottom);
		assert.deepStrictEqual(editorInputs, editorKeys);

		terminal.sendInput("\x1b[1;5H");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.scrollTop, 0);

		terminal.sendInput("\x1b[1;5F");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.scrollTop, bottom);
		assert.strictEqual(transcript.isFollowingEnd, true);

		terminal.sendInput("\x1b[57423;5u");
		terminal.sendInput("\x1b[57423;5:3u");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.scrollTop, 0);

		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender(tui);
		assert.strictEqual(transcript.scrollTop, 1);
		assert.deepStrictEqual(editorInputs, editorKeys);

		tui.stop();
	});

	it("jumps between OSC 133 semantic prompt markers", async () => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(
			new Text(
				[1, 2, 3, 4].flatMap((message) => [`${OSC133_ZONE_START}message ${message}`, "detail"]).join("\n"),
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 5);

		terminal.sendInput("\x1b[57419;6u");
		terminal.sendInput("\x1b[57419;6:3u");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6A");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 2);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 2");

		terminal.sendInput("\x1b[57420;6u");
		terminal.sendInput("\x1b[57420;6:3u");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6B");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(terminal.getViewport()[1]?.trimEnd(), "message 4");
		assert.strictEqual(tui.isFollowingOutput, true);

		tui.stop();
	});

	for (const version of ["3.5.6", undefined]) {
		it(`uses native Kitty in fullscreen iTerm2 (version ${version ?? "unspecified"}) and restores inline images on exit`, async (t) => {
			directITerm(t, version);
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
			try {
				const terminal = new RecordingTerminal(20, 3);
				const tui = new TuiAltScreen(terminal);
				tui.addChild({
					render: () => ["\x1b]133;B\x07\x1b]133;C\x07\x1b]133;A\x07content"],
					invalidate: () => {},
				});
				tui.addChild(
					new Image(
						"AAAA",
						"image/png",
						{ fallbackColor: (value) => value },
						{ filename: "example.png" },
						{ widthPx: 10, heightPx: 10 },
					),
				);
				tui.start();
				await terminal.waitForRender(tui);
				assert.equal(getCapabilities().images, "kitty");
				assert.ok(terminal.writesFrom().includes("\x1b_Ga=T,"));
				assert.ok(!terminal.writesFrom().includes("\x1b]1337;File="));
				tui.stop();
				assert.equal(getCapabilities().images, "iterm2");
				assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]133;")));
				assert.ok(terminal.writesFrom().includes("\x1b]1337;File="));
			} finally {
				resetCapabilitiesCache();
			}
		});
	}

	it("clears stale iTerm2 image placements when they leave the viewport", async (t) => {
		directITerm(t, "3.4.0");
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			const imageLine = "\x1b]1337;File=inline=1;width=2;height=auto:AAAA\x07";
			tui.addChild({
				render: () => [imageLine, "", "", "after", "more", "end"],
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender(tui);
			tui.scrollToTop();
			await terminal.waitForRender(tui);
			const eventCount = terminal.events.length;

			tui.scrollBy(1);
			await terminal.waitForRender(tui);
			assert.ok(
				terminal.events.slice(eventCount).some((event) => event.type === "write" && event.data.includes("\x1b[2J")),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("crops a Kitty image whose first line is above the viewport", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 123;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		tui.addChild({
			render: () => ["before", imageLine, "", "", "after", "end"],
			invalidate: () => {},
		});
		tui.start();
		await terminal.waitForRender(tui);

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=123") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("uses Sixel in fullscreen iTerm2 before 3.5.6 and restores iTerm2 on stop", async (t) => {
		directITerm(t, "3.5.5");
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 18 });
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;100;0#0~~~\x1b\\`);
		try {
			const terminal = new RecordingTerminal(20, 8);
			const tui = new TuiAltScreen(terminal);
			const box = new Box(1, 1, (s) => `\x1b[48;5;236m${s}\x1b[0m`);
			box.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: (value) => value },
					{ maxWidthCells: 4 },
					{ widthPx: 40, heightPx: 36 },
				),
			);
			tui.addChild(box);
			tui.start();
			await terminal.waitForRender(tui);
			assert.strictEqual(getCapabilities().images, "sixel");
			assert.ok(
				terminal.events.some((event) => event.type === "write" && event.data.includes('\x1bP0;1q"1;1;40;36')),
			);
			const stopStart = terminal.events.length;
			tui.stop();
			assert.strictEqual(getCapabilities().images, "iterm2");
			const stopDump = terminal.events
				.slice(stopStart)
				.filter((event) => event.type === "write")
				.map((event) => event.data)
				.join("");
			const sixelIdx = stopDump.indexOf('\x1bP0;1q"1;1;40;36');
			assert.ok(sixelIdx !== -1, "expected multi-row Sixel payload in alt-screen stop dump");
			assert.ok(
				stopDump.slice(0, sixelIdx).includes("\x1b[1A"),
				"stop dump must pre-draw covered padded Box rows before writing Sixel",
			);
			const afterSixel = stopDump.slice(stopDump.indexOf("\x1b\\", sixelIdx) + 2);
			const restoreIdx = afterSixel.indexOf("\x1b8\x1b[1B");
			assert.ok(
				restoreIdx !== -1 && !afterSixel.slice(0, restoreIdx).includes("\r\n"),
				"stop dump must restore cursor and advance past pre-drawn Sixel rows without overwriting them",
			);

			// Also verify tall padded-Box placements exceeding terminal height never emit EL2 clears or spaces over lower Sixel rows.
			const shortTerminal = new RecordingTerminal(20, 3);
			const shortTui = new TuiAltScreen(shortTerminal);
			const shortBox = new Box(1, 1, (s) => `\x1b[48;5;236m${s}\x1b[0m`);
			shortBox.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: (value) => value },
					{ maxWidthCells: 4, maxHeightCells: 6 },
					{ widthPx: 40, heightPx: 90 },
				),
			);
			shortTui.addChild(shortBox);
			shortTui.start();
			await shortTerminal.waitForRender(shortTui);
			const shortStopStart = shortTerminal.events.length;
			shortTui.stop();
			const shortStopDump = shortTerminal.events
				.slice(shortStopStart)
				.filter((event) => event.type === "write")
				.map((event) => event.data)
				.join("");
			const shortSixelEnd = shortStopDump.indexOf("\x1b\\");
			assert.ok(shortSixelEnd !== -1, "expected tall Sixel payload in short-terminal stop dump");
			const shortAfterRestore = shortStopDump.slice(shortStopDump.indexOf("\x1b8\x1b[2B", shortSixelEnd) + 6);
			assert.ok(
				shortAfterRestore.startsWith("\r\n\r\n"),
				"tall padded-Box Sixel placement must advance past leftover covered rows without overwriting spaces or EL2",
			);
		} finally {
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("draws Sixel last over padded Box reservation rows on TuiMainScreen full and differential renders", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;100;0;0#0~~~\x1b\\`);
		try {
			const terminal = new RecordingTerminal(20, 8);
			const tui = new TuiMainScreen(terminal);
			let bg = "\x1b[48;5;236m";
			const box = new Box(1, 1, (s) => `${bg}${s}\x1b[0m`);
			box.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: (v) => v },
					{ maxWidthCells: 2, maxHeightCells: 5 },
					{ widthPx: 20, heightPx: 30 },
				),
			);
			tui.addChild(box);
			tui.start();
			await terminal.waitForRender(tui);

			const firstFrame = terminal.events
				.filter((event) => event.type === "write")
				.map((event) => event.data)
				.join("");
			const firstSixel = firstFrame.indexOf('\x1bP0;1q"1;1;20;30');
			assert.ok(firstSixel !== -1, "expected Sixel in TuiMainScreen full render");
			assert.ok(
				firstFrame.slice(0, firstSixel).includes("\r\x1b[2A"),
				"full render must draw padded rows before Sixel",
			);
			const afterFirstSixel = firstFrame.slice(firstFrame.indexOf("\x1b\\", firstSixel) + 2);
			const firstRestore = afterFirstSixel.indexOf("\x1b8\x1b[2B");
			assert.ok(
				firstRestore !== -1 && !afterFirstSixel.slice(0, firstRestore).includes("\r\n"),
				"full render must jump past padded rows after Sixel",
			);

			// Differential update changing the Box background: must pre-clear and redraw padded rows before Sixel.
			const diffStart = terminal.events.length;
			bg = "\x1b[48;5;238m";
			box.invalidate();
			tui.requestRender();
			await terminal.waitForRender(tui);
			const diffFrame = terminal.events
				.slice(diffStart)
				.filter((event) => event.type === "write")
				.map((event) => event.data)
				.join("");
			const diffSixel = diffFrame.indexOf('\x1bP0;1q"1;1;20;30');
			assert.ok(diffSixel !== -1, "differential update must redraw Sixel when covered Box rows change");
			assert.ok(
				diffFrame.slice(0, diffSixel).includes("\r\x1b[2A"),
				"differential render must draw padded rows before Sixel",
			);
			const afterDiffSixel = diffFrame.slice(diffFrame.indexOf("\x1b\\", diffSixel) + 2);
			const diffRestore = afterDiffSixel.indexOf("\x1b8\x1b[2B");
			assert.ok(
				diffRestore !== -1 && !afterDiffSixel.slice(0, diffRestore).includes("\r\n"),
				"differential render must jump past padded rows after Sixel",
			);
			tui.stop();

			// Also verify tall padded-Box Sixel placements exceeding terminal height on TuiMainScreen full render.
			const shortTerminal = new RecordingTerminal(20, 3);
			const shortTui = new TuiMainScreen(shortTerminal);
			const shortBox = new Box(1, 1, (s) => `\x1b[48;5;236m${s}\x1b[0m`);
			shortBox.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: (v) => v },
					{ maxWidthCells: 2, maxHeightCells: 5 },
					{ widthPx: 20, heightPx: 50 },
				),
			);
			shortTui.addChild(shortBox);
			shortTui.start();
			await shortTerminal.waitForRender(shortTui);
			const shortFrame = shortTerminal.events
				.filter((event) => event.type === "write")
				.map((event) => event.data)
				.join("");
			const shortSixelEnd = shortFrame.indexOf("\x1b\\");
			assert.ok(shortSixelEnd !== -1, "expected tall Sixel payload in short TuiMainScreen render");
			const shortAfterRestore = shortFrame.slice(shortFrame.indexOf("\x1b8\x1b[2B", shortSixelEnd) + 6);
			assert.ok(
				shortAfterRestore.startsWith("\r\n\r\n"),
				"tall padded-Box Sixel placement on TuiMainScreen must not overwrite lower bands with padded spaces",
			);
			shortTui.stop();
		} finally {
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("crops a Sixel image whose first line is above the viewport and draws it after clearing rows", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 18 });
		setSixelEncoder(() => '\x1bP0;1q"1;1;20;54#0;2;0;0;100#0AAA-BBB-CCC-DDD-EEE-FFF-GGG-HHH-III\x1b\\');
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			const rendered = renderImage("AAAA", { widthPx: 20, heightPx: 54 }, { maxWidthCells: 2 });
			assert.ok(rendered, "expected rendered Sixel image");
			tui.addChild({
				render: () => ["before", rendered.sequence, "", "", "after", "end"],
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender(tui);

			assert.strictEqual(tui.viewportTop, 3);
			const writes = terminal.events
				.filter((event) => event.type === "write")
				.map((event) => event.data)
				.join("");
			const expectedCropped = '\x1bP0;1q"1;1;20;18#0;2;0;0;100#0GGG-HHH-III\x1b\\';
			assert.ok(writes.includes(expectedCropped), "expected bottom row of cropped Sixel");
			const clearIndex = writes.lastIndexOf("\x1b[3;1H\x1b[2K");
			const imageIndex = writes.lastIndexOf(expectedCropped);
			assert.ok(imageIndex > clearIndex, "Sixel placement must be drawn after clearing covered rows");

			tui.stop();
		} finally {
			setSixelEncoder(undefined);
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			resetCapabilitiesCache();
		}
	});

	it("crops a Kitty image in a padded, colored box whose first line is above the viewport", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11271;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		const box = new Box(1, 0, (text: string) => `\x1b[44m${text}\x1b[49m`);
		box.addChild({ render: () => [imageLine, "", ""], invalidate: () => {} });
		tui.addChild({ render: () => ["before"], invalidate: () => {} });
		tui.addChild(box);
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender(tui);

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11271") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("crops a Kitty image whose placeholder rows contain text when its first line is above the viewport", async () => {
		// Regression test for #11271: borders or side-by-side text on placeholder rows stopped the search.
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11272;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		tui.addChild({ render: () => ["before", imageLine, "   | side", "   | side"], invalidate: () => {} });
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender(tui);

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11272") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("uploads tmux placeholders from a clipped first frame and scrolls them as ordinary rows", async (t) => {
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(30, 11);
		const tui = new TuiAltScreen(terminal);
		const image = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: String },
			{ imageId: 0x02123456, maxWidthCells: 4, maxHeightCells: 16 },
			{ widthPx: 36, heightPx: 288 },
		);
		tui.addChild(image);
		tui.start();
		await terminal.waitForRender(tui);
		assert.equal(tui.viewportTop, 5);
		const first = terminal.writesFrom();
		const upload = "\x1bPtmux;\x1b\x1b_Ga=T,U=1";
		const cell = "\u{10eeee}";
		assert.equal(first.split(upload).length - 1, 1);
		assert.ok(first.indexOf(upload) < first.indexOf(cell));
		assert.ok(first.includes(`${cell}\u033d\u0305\u030e`), "row 5, col 0, high byte 2");
		assert.ok(!first.includes(`${cell}\u0305\u0305\u030e`));

		let from = terminal.events.length;
		tui.scrollBy(-1);
		await terminal.waitForRender(tui);
		const scroll = terminal.writesFrom(from);
		assert.ok(scroll.includes(`${cell}\u0312\u0305\u030e`));
		assert.ok(!scroll.includes("\x1b_G") && !scroll.includes("\x1b[2J"));

		from = terminal.events.length;
		tui.requestRender(true);
		await terminal.waitForRender(tui);
		const redraw = terminal.writesFrom(from);
		assert.equal(redraw.split(upload).length - 1, 1);
		assert.ok(redraw.indexOf(upload) < redraw.indexOf(cell));

		from = terminal.events.length;
		const overlay = tui.showOverlay(new Text("X", 0, 0), { width: 1, row: 1, col: 1 });
		await terminal.waitForRender(tui);
		const diff = terminal.writesFrom(from);
		assert.ok(diff.includes("X"));
		assert.equal(diff.split("\x1b[2K").length - 1, 1);
		assert.ok(diff.includes(`${cell}\u033d\u0305\u030e`) && diff.includes(`${cell}\u033d\u030e\u030e`));
		assert.ok(!diff.includes("\x1b_G") && !diff.includes("\x1b[2J"));
		overlay.hide();
		from = terminal.events.length;
		tui.stop();
		const exit = terminal.writesFrom(from);
		const deletion = "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=34747478,q=2\x1b\x1b\\\x1b\\";
		assert.ok(exit.includes(deletion));
		assert.ok(exit.indexOf(deletion) < exit.indexOf("\x1b[?1049l"));
		assert.ok(exit.indexOf("\x1b[?1049l") < exit.indexOf(upload));
		assert.ok(exit.indexOf(upload) < exit.indexOf(cell));
	});

	it("retries hidden placeholder uploads on focus with visible-pane passthrough", async (t) => {
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { mouse: false });
		tui.start();
		try {
			await terminal.waitForRender(tui);
			terminal.sendInput("\x1b[O");
			tui.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: String },
					{ imageId: 91, maxWidthCells: 1 },
					{ widthPx: 9, heightPx: 18 },
				),
			);
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.ok(terminal.writesFrom().includes("i=91;AAAA"));
			const from = terminal.events.length;
			terminal.sendInput("\x1b[I");
			await terminal.waitForRender(tui);
			const focused = terminal.writesFrom(from);
			assert.ok(focused.includes("i=91;AAAA"));
			assert.ok(!focused.includes("\x1b[2J"));
			assert.ok(!focused.includes("\x1b[2K"), "the image upload does not need a row repaint");
			assert.ok(focused.includes("\x1b[?25l"), "restore cursor visibility after an image-only update");
			assert.ok(terminal.writesFrom().includes("\x1b[?1004h"));
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("retries placeholder uploads only for newly attached native clients with tmux passthrough all", async (t) => {
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			tmuxPassthroughAll: true,
			trueColor: true,
			hyperlinks: true,
		});
		t.after(resetCapabilitiesCache);
		const makeClientLine = (name: string, created: string, termtype: string, flags = "attached,focused,UTF-8") =>
			`CLIENT\t$1\txterm-256color\t${termtype}\t256,hyperlinks,RGB\t${flags}\t${name}\t${created}`;
		const snapshotOf = (...clientLines: string[]) =>
			parseTmuxProbeOutput(["PANE\t$1\t1\t9x18\tall", ...clientLines].join("\n"));
		const originalClient = makeClientLine("/dev/ttys001", "100", "iTerm2 3.7.9");
		const reattachedClient = makeClientLine("/dev/ttys001", "200", "iTerm2 3.7.9");
		const webClients = [
			makeClientLine("/dev/ttys002", "201", "xterm.js(6.0.0)"),
			makeClientLine("/dev/ttys003", "202", "PocketMux"),
			makeClientLine("/dev/ttys004", "203", "iTerm2 3.7.9", "attached,control-mode,no-output,UTF-8"),
		];
		let activeSnapshot: ReturnType<typeof parseTmuxProbeOutput> | undefined = snapshotOf(...webClients);
		let queries = 0;
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			probeTmuxCapabilities: async () => {
				queries++;
				if (activeSnapshot === undefined) throw new Error("tmux probe timed out");
				return activeSnapshot;
			},
		});
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.equal(queries, 1, "seed known clients on start");
			assert.ok(terminal.writesFrom().includes("\x1b[?1004h"));

			activeSnapshot = snapshotOf(originalClient);
			terminal.sendInput("\x1b[I");
			await terminal.waitForRender(tui);
			assert.equal(queries, 2, "track attaches before displaying the first image");
			tui.addChild(
				new Image("AAAA", "image/png", { fallbackColor: String }, { imageId: 91 }, { widthPx: 9, heightPx: 18 }),
			);
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.ok(terminal.writesFrom().includes("i=91;AAAA"));
			for (const { snapshot, uploads, reason } of [
				{ snapshot: snapshotOf(originalClient), uploads: 0, reason: "Cmd+Tab in the original client" },
				{ snapshot: snapshotOf(reattachedClient), uploads: 1, reason: "same tty, new iTerm2 client" },
				{
					snapshot: snapshotOf(reattachedClient, ...webClients),
					uploads: 0,
					reason: "PocketMux and control-mode clients attach",
				},
				{ snapshot: undefined, uploads: 0, reason: "tmux query fails" },
				{ snapshot: snapshotOf(reattachedClient), uploads: 0, reason: "same native client after the failed query" },
				{ snapshot: snapshotOf(...webClients), uploads: 0, reason: "native client detaches" },
				{
					snapshot: snapshotOf(reattachedClient),
					uploads: 1,
					reason: "native client is new to this session again",
				},
			]) {
				activeSnapshot = snapshot;
				const from = terminal.events.length;
				const previousQueries = queries;
				terminal.sendInput("\x1b[O");
				terminal.sendInput("\x1b[I");
				await terminal.waitForRender(tui);
				assert.equal(queries, previousQueries + 1, reason);
				const focused = terminal.writesFrom(from);
				assert.equal(focused.split("i=91;AAAA").length - 1, uploads, reason);
				assert.ok(!focused.includes("\x1b[2J"), reason);
			}
		} finally {
			tui.stop({ preserveScreen: true });
		}
		assert.ok(terminal.writesFrom().includes("\x1b[?1004l"));
	});

	it("polls for newly attached native clients while pane focus never leaves under allow-passthrough all", async (t) => {
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			tmuxPassthroughAll: true,
			trueColor: true,
			hyperlinks: true,
		});
		t.after(resetCapabilitiesCache);
		t.mock.timers.enable({ apis: ["setInterval"] });
		const setIntervalSpy = t.mock.method(globalThis, "setInterval");
		const clearIntervalSpy = t.mock.method(globalThis, "clearInterval");
		const pocketmuxClient =
			"CLIENT\t$1\txterm-256color\txterm.js(6.0.0)\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t100";
		const nativeClient =
			"CLIENT\t$1\txterm-256color\tiTerm2 3.7.9\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys009\t200";
		let activeSnapshot = parseTmuxProbeOutput(["PANE\t$1\t1\t9x18\tall", pocketmuxClient].join("\n"));
		let queries = 0;
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			probeTmuxCapabilities: async () => {
				queries++;
				return activeSnapshot;
			},
		});
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.equal(queries, 1, "seed known clients on start");
			// No images yet -> timer should not poll.
			t.mock.timers.tick(6000);
			await Promise.resolve();
			assert.equal(queries, 1, "does not poll when no Kitty images are uploaded");
			assert.equal(setIntervalSpy.mock.callCount(), 0, "does not create poll timer without images");

			// Pane becomes focused via PocketMux and renders an image.
			terminal.sendInput("\x1b[I");
			tui.addChild(
				new Image("AAAA", "image/png", { fallbackColor: String }, { imageId: 92 }, { widthPx: 9, heightPx: 18 }),
			);
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.ok(terminal.writesFrom().includes("i=92;AAAA"));
			assert.equal(setIntervalSpy.mock.callCount(), 1, "creates one poll timer once an image is uploaded");
			const pollTimer = setIntervalSpy.mock.calls[0]?.result;
			assert.ok(pollTimer, "captured poll timer handle");

			// A native iTerm2 client attaches while PocketMux still keeps the pane focused (no FOCUS_OUT/FOCUS_IN).
			activeSnapshot = parseTmuxProbeOutput(["PANE\t$1\t1\t9x18\tall", pocketmuxClient, nativeClient].join("\n"));
			const from = terminal.events.length;
			t.mock.timers.tick(2000);
			await terminal.waitForRender(tui);
			assert.equal(terminal.writesFrom(from).split("i=92;AAAA").length - 1, 1);

			// Subsequent ticks with the same clients do not re-upload.
			const stableFrom = terminal.events.length;
			const stableQueries = queries;
			t.mock.timers.tick(2000);
			await Promise.resolve();
			await Promise.resolve();
			assert.equal(queries, stableQueries + 1);
			assert.equal(terminal.writesFrom(stableFrom).includes("i=92;AAAA"), false);
		} finally {
			tui.stop({ preserveScreen: true });
		}
		const pollTimer = setIntervalSpy.mock.calls[0]?.result;
		assert.ok(
			clearIntervalSpy.mock.calls.some((call) => call.arguments[0] === pollTimer),
			"clears the active poll timer on stop()",
		);
		const queriesAfterStop = queries;
		t.mock.timers.tick(6000);
		await Promise.resolve();
		assert.equal(queries, queriesAfterStop, "stops polling after stop()");
	});

	it("evicts offscreen placeholder images through tmux and uploads them again on reentry", async (t) => {
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		// MAX + 2: need MAX + 1 offscreen images to exceed the limit, plus 1 visible.
		const imageCount = MAX_CACHED_OFFSCREEN_KITTY_IMAGES + 2;
		const images = Array.from(
			{ length: imageCount },
			(_, i) =>
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: String },
					{ imageId: 500 + i, maxWidthCells: 1, maxHeightCells: 1 },
					{ widthPx: 9, heightPx: 18 },
				),
		);
		tui.setLayoutRoot(
			new ScrollView(
				{ render: (width) => images.flatMap((im) => im.render(width)), invalidate() {} },
				{ primary: true },
			),
		);
		tui.start();
		await terminal.waitForRender(tui);
		for (let i = 1; i < images.length; i++) {
			tui.scrollBy(1);
			await terminal.waitForRender(tui);
		}
		assert.ok(terminal.writesFrom().includes("\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=500,q=2\x1b\x1b\\\x1b\\"));
		const from = terminal.events.length;
		tui.scrollToTop();
		await terminal.waitForRender(tui);
		assert.ok(terminal.writesFrom(from).includes("U=1,f=100,q=2,c=1,r=1,i=500;"));
		const exitFrom = terminal.events.length;
		tui.stop({ preserveScreen: true });
		const exitWrites = terminal.writesFrom(exitFrom);
		const deleteEnvelopes = exitWrites
			.split("\x1bPtmux;")
			.slice(1)
			.filter((part) => part.includes("a=d,d=I,"));
		assert.equal(deleteEnvelopes.length, 1, "all placeholder deletions on exit share one tmux passthrough envelope");
	});

	it("uploads and replaces main-screen images even when the placeholder cells stay unchanged", async (t) => {
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiMainScreen(terminal);
		const makeImage = (data: string) =>
			new Image(
				data,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 73, maxWidthCells: 1 },
				{ widthPx: 9, heightPx: 18 },
			);
		let image = makeImage("AAAA");
		tui.addChild({ render: (width) => image.render(width), invalidate() {} });
		tui.start();
		await terminal.waitForRender(tui);
		assert.ok(terminal.writesFrom().includes("i=73;AAAA"));
		let from = terminal.events.length;
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.ok(!terminal.writesFrom(from).includes("U=1"));
		image = makeImage("BBBB");
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.ok(terminal.writesFrom(from).includes("i=73;BBBB"));
		from = terminal.events.length;
		tui.stop();
		assert.ok(!terminal.writesFrom(from).includes("a=d"), "scrollback images must survive main-screen exit");
	});

	it("batches removed main-screen placeholder deletions into one tmux passthrough envelope", async (t) => {
		setCapabilities({
			images: "kitty",
			kittyPlaceholders: true,
			tmuxPassthrough: true,
			trueColor: true,
			hyperlinks: true,
		});
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiMainScreen(terminal);
		let images = [74, 75, 76].map(
			(imageId) =>
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: String },
					{ imageId, maxWidthCells: 1 },
					{ widthPx: 9, heightPx: 18 },
				),
		);
		tui.addChild({ render: (width) => images.flatMap((im) => im.render(width)), invalidate() {} });
		tui.start();
		await terminal.waitForRender(tui);
		const from = terminal.events.length;
		images = [];
		tui.requestRender();
		await terminal.waitForRender(tui);
		const writes = terminal.writesFrom(from);
		const deleteEnvelopes = writes
			.split("\x1bPtmux;")
			.slice(1)
			.filter((part) => part.includes("a=d,d=I,"));
		assert.equal(deleteEnvelopes.length, 1);
		assert.ok(deleteEnvelopes[0]!.includes("i=74,q=2"));
		assert.ok(deleteEnvelopes[0]!.includes("i=75,q=2"));
		assert.ok(deleteEnvelopes[0]!.includes("i=76,q=2"));
		tui.stop();
	});

	for (const protocol of ["kitty", "sixel"] as const) {
		it(`preserves ${protocol} pixels when only side text changes and repaints intersecting cells`, (t) => {
			setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
			t.after(resetCapabilitiesCache);
			const terminal = new RecordingTerminal(20, 4);
			const tui = new TuiAltScreen(terminal, false, undefined, { sixelScrollSettleMs: 0 });
			const anchor =
				protocol === "kitty"
					? encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 1244, moveCursor: false })
					: '\x1bP0;1q"1;1;18;36#0~~~\x1b\\';
			let covered = "    │";
			tui.setLayoutRoot({ render: () => [` ${anchor}`, covered, "", ""], invalidate() {} });
			tui.start();
			t.after(() => tui.stop({ preserveScreen: true }));
			tui.renderNow();
			let from = terminal.events.length;
			covered = "    ┃";
			tui.renderNow();
			const side = terminal.writesFrom(from);
			assert.ok(side.includes("┃"));
			assert.ok(!side.includes("\x1b_G") && !side.includes("\x1bP"));
			assert.ok(!side.includes("\x1b[2K"), "whole-line erase would destroy the pixels");
			from = terminal.events.length;
			covered = " x  ┃";
			tui.renderNow();
			const overlap = terminal.writesFrom(from);
			assert.ok(overlap.includes(protocol === "kitty" ? "\x1b_G" : "\x1bP"));
			assert.ok(!overlap.includes("\x1b[2J"));
		});
	}

	it("repaints Sixel when the pixels change at the same anchor and size", (t) => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		let pixels = "AAA";
		tui.setLayoutRoot({ render: () => [`\x1bP0;1q"1;1;18;36#0${pixels}\x1b\\`, "", ""], invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		const from = terminal.events.length;
		pixels = "BBB";
		tui.renderNow();
		const writes = terminal.writesFrom(from);
		assert.ok(writes.includes("#0BBB\x1b\\"));
		assert.ok(!writes.includes("\x1b[2J"));
	});

	it("deletes Kitty placements without ED 2 when an inline iTerm2 row changes on a Kitty screen", (t) => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const kitty = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 1245, moveCursor: false });
		let inlineRow = "\x1b]1337;File=inline=1:AAAA\x07";
		tui.setLayoutRoot({ render: () => [kitty, inlineRow, "", ""], invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		const from = terminal.events.length;
		inlineRow = "cleared";
		tui.renderNow();
		const writes = terminal.writesFrom(from);
		assert.ok(writes.includes("\x1b_Ga=d,d=a,q=2\x1b\\"), "must clear Kitty placements");
		assert.ok(!writes.includes("\x1b[2J"), "ED 2 would free uploaded Kitty image data");
	});

	it("flushes synchronized text before Sixel in tmux on first paint and resize, then restores the cursor", (t) => {
		const previous = process.env;
		process.env = { ...previous, TERM: "tmux-256color" };
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		t.after(() => {
			process.env = previous;
			resetCapabilitiesCache();
		});
		const terminal = new RecordingTerminal(30, 5);
		const tui = new TuiAltScreen(terminal, true);
		const image = '\x1bP0;1q"1;1;18;36#0AA-BB-CC-DD-EE-FF\x1b\\';
		tui.addChild({ render: () => [image, "", `prompt${CURSOR_MARKER}`], invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		for (const width of [30, 40]) {
			const from = terminal.events.length;
			if (width !== terminal.columns) terminal.resize(width, 5);
			tui.renderNow();
			const frame = terminal.writesFrom(from);
			const end = frame.indexOf("\x1b[?2026l");
			assert.ok(frame.indexOf("\x1b[?2026h") >= 0);
			assert.ok(frame.includes("prompt") && frame.indexOf("prompt") < end);
			assert.ok(frame.lastIndexOf("\x1b[2K") < end);
			assert.ok(end < frame.indexOf(image));
			assert.strictEqual(frame.lastIndexOf("\x1b[?2026l"), end);
			assert.ok(frame.endsWith("\x1b[3;7H\x1b[?25h"));
		}
	});

	it("refreshes cached image dimensions on resize and same-grid tmux focus changes", (t) => {
		const previous = process.env;
		process.env = { ...previous, TMUX: "/tmp/tmux/default,1,0" };
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		setCellDimensions({ widthPx: 8, heightPx: 20 });
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0~~~\x1b\\`);
		t.after(() => {
			process.env = previous;
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			setSixelEncoder(undefined);
		});
		const terminal = new RecordingTerminal(40, 10);
		const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
		const image = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (s) => s },
			{ maxWidthCells: 10 },
			{ widthPx: 80, heightPx: 80 },
		);
		tui.setLayoutRoot(new ScrollView(image));
		tui.start();
		t.after(() => {
			tui.stop({ preserveScreen: true });
			assert.ok(terminal.writesFrom().includes("\x1b[?1004l"));
		});
		assert.ok(terminal.writesFrom().includes("\x1b[?1004h"));
		assert.ok(!terminal.writesFrom().includes("\x1b[?1000h"));
		tui.renderNow();
		assert.ok(terminal.writesFrom().includes('"1;1;80;80'));
		const beforeResize = terminal.events.length;
		terminal.resize(42, 10);
		tui.renderNow();
		assert.ok(terminal.writesFrom(beforeResize).includes("\x1b[16t"));
		const invalidate = t.mock.method(image, "invalidate");
		terminal.sendInput("\x1b[6;32;16t");
		tui.renderNow();
		assert.ok(terminal.writesFrom(beforeResize).includes('"1;1;160;160'));
		terminal.sendInput("\x1b[6;32;16t");
		assert.strictEqual(invalidate.mock.callCount(), 1);
		const beforeFocus = terminal.events.length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		assert.ok(terminal.writesFrom(beforeFocus).includes("\x1b[16t"));
		terminal.sendInput("\x1b[6;20;8t");
		tui.renderNow();
		assert.ok(terminal.writesFrom(beforeFocus).includes('"1;1;80;80'));
	});

	it("keeps a left scrollbar off rows covered by a Sixel in the right pane", (t) => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(30, 4);
		const tui = new TuiAltScreen(terminal);
		const left = new ScrollView(new Text("a\nb\nc\nd\ne", 0, 0), { scrollbar: "always" });
		const right = { render: () => ['\x1bP0;1q"1;1;18;36#0AA-BB-CC-DD-EE-FF\x1b\\', ""], invalidate() {} };
		tui.setLayoutRoot(
			new HStack([
				{ component: left, basis: 15 },
				{ component: right, basis: 15 },
			]),
		);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		const lines = tui.getScreenLines();
		assert.ok(lines[0]!.includes("\x1bP"));
		assert.doesNotMatch(lines[1]!, /[│┃]/);
		assert.match(lines[2]!, /[│┃]/);
	});

	it("keeps the auto scrollbar off whole and clipped Sixel rows after scrolling settles", (t) => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		t.after(resetCapabilitiesCache);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const terminal = new RecordingTerminal(30, 5);
		const tui = new TuiAltScreen(terminal, false, undefined, { sixelScrollSettleMs: 0 });
		const image = '\x1bP0;1q"1;1;18;54#0AA-BB-CC-DD-EE-FF-GG-HH-II\x1b\\';
		const transcript = new ScrollView(
			{ render: () => ["one", "two", "three", image, "", "", "four", "five", "six", "seven"], invalidate() {} },
			{ primary: true, scrollbar: "auto" },
		);
		tui.setLayoutRoot(transcript);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		for (const [scrollTop, first, last] of [
			[2, 2, 4],
			[4, 1, 2],
			[0, 4, 5],
		] as const) {
			const beforeScroll = terminal.events.length;
			transcript.scrollTo(scrollTop);
			tui.renderNow();
			assert.ok(terminal.writesFrom(beforeScroll).includes("\x1bP"));
			assert.ok(transcript.isScrollbarVisible);
			const beforeHide = terminal.events.length;
			t.mock.timers.tick(1000);
			tui.renderNow();
			const writes = terminal.writesFrom(beforeHide);
			assert.ok(!transcript.isScrollbarVisible);
			assert.ok(writes.includes("\x1b[2K"), "clear the track on text rows");
			assert.ok(!writes.includes("\x1bP"), "do not resend the image");
			for (let row = first; row <= last; row++) {
				// tmux can turn even a right-margin space into erase-to-end from column 1.
				assert.ok(!writes.includes(`\x1b[${row};`), `wrote to image row ${row} at scrollTop ${scrollTop}`);
			}
		}
	});

	it("uses a nearby blank row for the jump button even when Sixel fills the transcript", (t) => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(30, 5);
		const tui = new TuiAltScreen(terminal, false, undefined, {
			sixelScrollSettleMs: 0,
			scrollToEndIndicator: () => "Jump",
		});
		const image = '\x1bP0;1q"1;1;18;54#0AA-BB-CC-DD-EE-FF-GG-HH-II\x1b\\';
		const transcript = new ScrollView(
			{ render: () => ["", "", "leave this whole line intact", image, "", "", "tail", "end"], invalidate() {} },
			{ primary: true, follow: "end" },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 3 },
				{ component: new Text("\neditor", 0, 0), basis: 2 },
			]),
		);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		tui.scrollToTop();
		tui.renderNow();
		assert.ok(tui.getScreenLines()[1]!.includes("Jump"));
		assert.ok(tui.getScreenLines()[2]!.includes("leave this whole line intact"));
		tui.scrollBy(3);
		tui.renderNow();
		assert.ok(tui.getScreenLines()[3]!.includes("Jump"));
		terminal.sendInput("\x1b[<0;15;4M");
		terminal.sendInput("\x1b[<0;15;4m");
		assert.ok(transcript.isFollowingEnd);
		tui.renderNow();
		const beforeFlash = terminal.events.length;
		tui.flash("Copied");
		tui.renderNow();
		const flash = terminal.writesFrom(beforeFlash);
		assert.ok(flash.includes("Copied"));
		assert.ok(!flash.includes("\x1bP"));
		assert.ok(flash.includes("\x1b[2;1H"));
	});

	it("suppresses Sixel while scrolling, then paints the settled viewport once", async (t) => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal, false, undefined, { sixelScrollSettleMs: 100 });
		const anchor = '\x1bP0;1q"1;1;18;18#0~~~\x1b\\';
		tui.addChild({ render: () => ["before", ` ${anchor} `, "gap", anchor, "tail", "end"], invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		assert.ok(terminal.writesFrom().includes(anchor));
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let from = terminal.events.length;
		tui.scrollToTop();
		tui.renderNow();
		assert.ok(terminal.writesFrom(from).includes("[Image]"));
		t.mock.timers.tick(60);
		tui.scrollBy(1);
		tui.renderNow();
		t.mock.timers.tick(99);
		assert.ok(!terminal.writesFrom(from).includes("\x1bP"));
		from = terminal.events.length;
		t.mock.timers.tick(1);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		t.mock.timers.tick(16);
		assert.equal(terminal.writesFrom(from).split(anchor).length - 1, 2, "one placement per visible image");
		from = terminal.events.length;
		tui.renderNow();
		assert.ok(!terminal.writesFrom(from).includes("\x1bP"));
	});

	it("redraws Kitty images after writes to covered rows", async () => {
		// Regression test for #10319: in WezTerm, a scrollbar update below an unchanged image anchor erased its cells.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 4);
			const imageId = 10319;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			let coveredLine = "";
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({
				render: () => [imageLine, coveredLine, "", "after"],
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender(tui);
			const eventCount = terminal.events.length;

			coveredLine = "changed";
			tui.requestRender();
			await terminal.waitForRender(tui);
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
			assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
			assert.ok(placementIndex > redrawWrites.indexOf("changed"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("keeps uploaded Kitty images across a full redraw", async () => {
		// Regression test for #12010: Kitty frees image data without placements on ED 2, so a full redraw
		// that deleted placements and then cleared the screen left placement-only reuse pointing at nothing.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const imageId = 12010;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			let lines = ["before", imageLine, "", "", "after"];
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({ render: () => lines, invalidate: () => {} });
			tui.start();
			await terminal.waitForRender(tui);
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));
			const eventCount = terminal.events.length;

			terminal.resize(20, 8);
			await terminal.waitForRender(tui);
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(redrawWrites.includes("\x1b_Ga=p,q=2"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
			assert.ok(!redrawWrites.includes("\x1b[2J"));
			assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "after"));

			// Without ED 2, shrinking the viewport and content must still clear stale rows below the new frame.
			const shrinkEventCount = terminal.events.length;
			lines = [imageLine, "", "", "new text"];
			terminal.resize(20, 5);
			await terminal.waitForRender(tui);
			const shrinkWrites = terminal.events
				.slice(shrinkEventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(shrinkWrites.includes(`a=p,q=2,C=1,c=2,r=3,i=${imageId}`));
			assert.ok(!shrinkWrites.includes("\x1b_Ga=T"));
			assert.ok(!shrinkWrites.includes("\x1b[2J"));
			assert.deepStrictEqual(
				terminal.getViewport().map((line) => line.trimEnd()),
				["", "", "", "new text", ""],
			);
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("draws Kitty images after clearing the rows they cover", async () => {
		// Regression test for #11835: Orca's xterm.js image addon stores images in cells, so clearing
		// the covered rows after the placement erased all but the first image row.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 5);
			const imageId = 11835;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({ render: () => ["before", imageLine, "", "", "after"], invalidate: () => {} });
			tui.start();
			await terminal.waitForRender(tui);

			const writes = terminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const transmitIndex = writes.indexOf("\x1b_Ga=T");
			assert.ok(transmitIndex > writes.lastIndexOf("\x1b[4;1H\x1b[2K"));
			assert.ok(transmitIndex > writes.indexOf("after"));
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("reuses moved Kitty images without dropping HStack siblings", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const tui = new TuiAltScreen(terminal);
			const label = new Text("left", 0, 0);
			const image = new Image(
				"A".repeat(8192),
				"image/png",
				{ fallbackColor: (value) => value },
				{},
				{ widthPx: 100, heightPx: 100 },
			);
			const header = new Text("header", 0, 0);
			const row = new HStack([
				{ component: label, basis: 10 },
				{ component: image, basis: 10 },
			]);
			tui.setLayoutRoot(
				new VStack([
					{ component: header, basis: "auto" },
					{ component: row, basis: 4 },
				]),
			);
			tui.start();
			await terminal.waitForRender(tui);
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			label.setText("changed");
			header.setText("header\nsecond");
			tui.requestRender();
			await terminal.waitForRender(tui);
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
			assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
			assert.ok(placementIndex > redrawWrites.indexOf("changed"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
			assert.ok(redrawWrites.length < 2000, `expected placement-only redraw, got ${redrawWrites.length} bytes`);
			assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "changed"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("retains recently offscreen Kitty images for placement-only reuse", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const imageId = 321;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 100, heightPx: 50 });
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => [imageLine, "after"],
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender(tui);
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			tui.scrollBy(1);
			await terminal.waitForRender(tui);
			tui.scrollBy(-1);
			await terminal.waitForRender(tui);
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=p,q=2"));
			assert.ok(!reentryWrites.includes("\x1b_Ga=T"));
			assert.ok(!reentryWrites.includes(`\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts the least recently visible Kitty image when the cache is full", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 500;
			// MAX + 2: need MAX + 1 offscreen to exceed the count limit, plus 1 visible.
			const imageLines = Array.from({ length: MAX_CACHED_OFFSCREEN_KITTY_IMAGES + 2 }, (_, index) => {
				const imageId = firstImageId + index;
				registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 100, heightPx: 50 });
				return encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			});
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => imageLines,
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender(tui);
			for (let index = 1; index < imageLines.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender(tui);
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);

			const eventCount = terminal.events.length;
			tui.scrollToTop();
			await terminal.waitForRender(tui);
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=T"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts offscreen Kitty images when decoded raster memory exceeds the cache quota", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 600;
			// Each image decodes to widthPx * heightPx * 4 bytes of RGBA raster.
			// Need enough offscreen images to exceed MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES.
			const decodedBytesPerImage = 3840 * 2160 * 4;
			const imageCount = Math.floor(MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES / decodedBytesPerImage) + 2;
			const imageLines = Array.from({ length: imageCount }, (_, index) => {
				const imageId = firstImageId + index;
				registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 3840, heightPx: 2160 });
				return encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			});
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => imageLines,
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender(tui);
			for (let index = 1; index < imageLines.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender(tui);
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("leaves both rows of a visible wrapped URL clickable on the client without opening it on the host", async (t) => {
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

	it("opens an OSC 8 hyperlink with specific or generic release codes, but not on drag", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const openedUrls: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			openUrl: (url) => openedUrls.push(url),
		});
		const url = "https://example.com/path?q=1";
		const belUrl = "https://example.com/bel";
		const emojiUrl = "https://example.com/emoji";
		tui.addChild(
			new Text(
				`${hyperlink("link", url)}\n\x1b]8;;${belUrl}\x07link\x1b]8;;\x07\n${hyperlink("🙂", emojiUrl)}`,
				0,
				0,
			),
		);
		tui.start();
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

		tui.stop();
	});

	it("selects visible text with the mouse and copies it with OSC 52 after a generic release", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("\x1b[1mal\x1b[0mpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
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

		tui.stop();
	});

	it("keeps the selection highlight after a fake cursor cell", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(`> ${renderFakeCursor("a")}bcd`, 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;6;1M");
		terminal.sendInput("\x1b[<3;6;1m");
		await terminal.waitForRender(tui);

		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[27m\x1b[7mbcd")),
			"selection inverse must be reapplied after the fake cursor ends",
		);

		tui.stop();
	});

	it("uses an injected copySelection handler instead of OSC 52 and reports success", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("pins a completed selection to the source at release rather than later content at those coordinates", (t) => {
		const terminal = new VirtualTerminal(30, 4);
		const text = new Text("first result", 0, 0);
		const transcript = new ScrollView(text, { primary: true });
		const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
		tui.setLayoutRoot(transcript);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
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

	it("leaves selections visible without copying when copyOnSelect is disabled", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(copied, []);
		assert.strictEqual(tui.hasActiveSelection(), true);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[7m")));
		assert.ok(terminal.getViewport().every((line) => !line.includes("Copied!")));

		tui.stop();
	});

	it("copies only the source letter when a drag includes a generated heading prefix and part of its title", async (t) => {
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

	it("keeps Markdown source across a partial decorated heading, a blank row, and a bold span and pill", () => {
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

	it("copies source text through generated icons and atomic Markdown decorations", async (t) => {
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
						text.startsWith(" [[Completed]]")
							? { replacements: [{ start: 1, end: 14, text: "Done" }] }
							: undefined,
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

	it("copies an active selection programmatically", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		assert.strictEqual(tui.hasActiveSelection(), false);
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.strictEqual(tui.hasActiveSelection(), true);

		copied.length = 0;
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("flashes an error when the injected copySelection handler fails", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async () => false,
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender(tui);

		assert.ok(terminal.getViewport().some((line) => line.includes("Copy failed")));
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);

		tui.stop();
	});

	it("flashes a specific error returned by the injected copySelection handler", async () => {
		// Regression test for #9618.
		const terminal = new RecordingTerminal(80, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async () => "Clipboard unavailable: install wl-clipboard",
		});
		let flashDuration: number | undefined;
		const flash = tui.flash.bind(tui);
		tui.flash = (message, durationMs) => {
			flashDuration = durationMs;
			flash(message, durationMs);
		};
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender(tui);
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);
		await terminal.waitForRender(tui);

		assert.ok(terminal.getViewport().some((line) => line.includes("Clipboard unavailable: install wl-clipboard")));
		assert.ok(terminal.getViewport().every((line) => !line.includes("Copy failed")));
		assert.strictEqual(flashDuration, 5000);
		tui.stop();
	});

	it("does not append whitespace to double-click word highlighting", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;3;1M");
		await terminal.waitForRender(tui);

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo\x1b[27m")));
		tui.stop();
	});

	it("coalesces slash and hyphen separated segments for double-click word selection", async () => {
		for (const { line, needle } of [
			{ line: "extensions/starline/fixed-editor/compositor.ts", needle: "starline" },
			{ line: "earendil-works/pi-tui", needle: "works" },
			{ line: "~/.pi/agent/settings.json", needle: "agent" },
			{ line: "~\\Documents\\pi", needle: "Documents" },
			{ line: "foo+bar", needle: "bar" },
		]) {
			const copied: string[] = [];
			const terminal = new RecordingTerminal(80, 1);
			const tui = new TuiAltScreen(terminal, undefined, undefined, {
				copySelection: async (text) => {
					copied.push(text);
					return true;
				},
			});
			tui.addChild(new Text(line, 0, 0));
			tui.start();
			await terminal.waitForRender(tui);

			const oneBasedClickColumn = line.indexOf(needle) + 1;
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
			await terminal.waitForRender(tui);

			assert.deepStrictEqual(copied, [line]);
			tui.stop();
		}
	});

	it("highlights a complete whitespace segment during a word drag", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		await terminal.waitForRender(tui);

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo  \x1b[27m")));
		tui.stop();
	});

	it("selects whole words on double click, extends word drags, and selects lines on triple click", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("zero alpha beta\ngamma delta", 0, 0));
		tui.start();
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

		tui.stop();
	});

	it("does not repaint idle or zero-width selections on focus loss", async () => {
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

	it("clears an active visible selection on focus loss and ignores orphan events", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		await terminal.waitForRender(tui);
		const focusLossEventCount = terminal.events.length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender(tui);
		const focusLossWrites = terminal.events
			.slice(focusLossEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(focusLossWrites.includes("alpha"));
		assert.ok(focusLossWrites.includes("beta"));
		assert.ok(!focusLossWrites.includes("\x1b[7m"));

		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender(tui);
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	it("retains a completed visible selection across focus changes", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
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
		const redrawWrites = terminal.events
			.slice(redrawEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(redrawWrites.includes("alpha"));
		assert.ok(redrawWrites.includes("beta"));
		assert.ok(redrawWrites.includes("\x1b[7m"));
		tui.stop();
	});

	it("cancels an active gesture and its auto-scroll on focus loss, restart, and a host selection reset", async () => {
		const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n");
		const interruptions: Array<[string, (tui: TuiAltScreen, terminal: VirtualTerminal) => Promise<void> | void]> = [
			["focus loss", (_tui, terminal) => terminal.sendInput("\x1b[O")],
			[
				"stop and start",
				async (tui) => {
					tui.stop();
					// While stopped, a leftover auto-scroll would keep moving the transcript.
					await new Promise((resolve) => setTimeout(resolve, 130));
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
				await new Promise((resolve) => setTimeout(resolve, 130));
				assert.ok(tui.viewportTop < initialTop, name);
				const interruptedTop = tui.viewportTop;
				await interrupt(tui, terminal);
				await new Promise((resolve) => setTimeout(resolve, 130));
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

	it("stacks flash messages and collapses them as they expire", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("one\ntwo\nthree\nfour", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		tui.flash("First", 80);
		tui.flash("Second", 500);
		await terminal.waitForRender(tui);
		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" First "));
		assert.ok(viewport[1]?.endsWith(" Second "));

		await new Promise((resolve) => setTimeout(resolve, 100));
		await terminal.waitForRender(tui);
		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" Second "));
		assert.ok(!viewport.some((line) => line.includes("First")));

		tui.stop();
	});

	it("auto-scrolls and extends a drag selection held at the viewport edge", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 6);

		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		await new Promise((resolve) => setTimeout(resolve, 130));
		await terminal.waitForRender(tui);

		const selectionTop = tui.viewportTop;
		assert.ok(selectionTop < 6, `expected auto-scroll above row 6, got ${selectionTop}`);
		terminal.sendInput("\x1b[<0;1;1m");
		await terminal.waitForRender(tui);
		// The release stops auto-scrolling, so the completed selection stops growing.
		await new Promise((resolve) => setTimeout(resolve, 130));
		assert.strictEqual(tui.viewportTop, selectionTop);

		const selectedLines = Array.from({ length: 8 - selectionTop }, (_, index) => `line ${selectionTop + index + 1}`);
		selectedLines.push("l");
		const expectedClipboardSequence = `\x1b]52;c;${Buffer.from(selectedLines.join("\n")).toString("base64")}\x07`;
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
			JSON.stringify(terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;"))),
		);
		tui.stop();
	});

	it("ends a selection drag released over an overlay that handles the release", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		try {
			await terminal.waitForRender(tui);
			const initialTop = tui.viewportTop;
			terminal.sendInput("\x1b[<0;1;3M");
			terminal.sendInput("\x1b[<32;1;1M");
			await new Promise((resolve) => setTimeout(resolve, 130));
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
			await new Promise((resolve) => setTimeout(resolve, 130));
			assert.strictEqual(tui.viewportTop, releasedTop);
			// The drag is over, so the selection is a completed one, which focus loss keeps.
			terminal.sendInput("\x1b[O");
			assert.strictEqual(tui.hasActiveSelection(), true);
		} finally {
			tui.stop();
		}
	});

	it("keeps a selection drag going when another button is released during it", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		try {
			await terminal.waitForRender(tui);
			terminal.sendInput("\x1b[<0;1;3M");
			terminal.sendInput("\x1b[<32;1;1M");
			await new Promise((resolve) => setTimeout(resolve, 130));

			// The right button's release is not the release of the button that holds the drag.
			terminal.sendInput("\x1b[<2;1;1m");
			const topAfterOtherRelease = tui.viewportTop;
			await new Promise((resolve) => setTimeout(resolve, 130));
			assert.ok(tui.viewportTop < topAfterOtherRelease);

			terminal.sendInput("\x1b[<0;1;1m");
			const releasedTop = tui.viewportTop;
			await new Promise((resolve) => setTimeout(resolve, 130));
			assert.strictEqual(tui.viewportTop, releasedTop);
		} finally {
			tui.stop();
		}
	});

	it("snaps mouse selection to CJK, emoji, and combining grapheme boundaries", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("A界🙂éZ", 0, 0));
		tui.start();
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

		tui.stop();
	});

	it("ignores horizontal trackpad wheel events", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<66;1;1M");
		terminal.sendInput("\x1b[<67;1;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 4);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8"],
		);

		tui.stop();
	});

	it("dispatches repeated clicks to nested mouse regions without copying text or breaking drag selection", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		let clicks = 0;
		tui.addChild(
			new MouseRegion(new Text("clickable\nselectable", 0, 0), (event) => {
				if (event.type !== "click") return undefined;
				clicks += 1;
				return { handled: true };
			}),
		);
		tui.start();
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
		tui.stop();
	});

	// #10769
	it("scrolls the transcript on wheel input a focused overlay does not handle", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		const overlay = new InputOverlay();
		tui.start();
		await terminal.waitForRender(tui);
		const topBefore = tui.viewportTop;
		tui.showOverlay(overlay, { anchor: "top-left", width: 10 });
		await terminal.waitForRender(tui);
		assert.strictEqual(overlay.focused, true);

		terminal.sendInput("\x1b[<64;3;1M");
		await terminal.waitForRender(tui);
		assert.ok(tui.viewportTop < topBefore);
		assert.deepStrictEqual(overlay.inputs, []);
		tui.stop();
	});

	it("focuses and captures drag gestures for mouse-aware components", async () => {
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
		tui.start();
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
		tui.stop();
	});

	it("reports consecutive click counts to component-owned controls", async () => {
		const terminal = new VirtualTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		const clickCounts: number[] = [];
		tui.addChild({
			render: () => ["control"],
			invalidate: () => {},
			handleMouse: (event) => {
				if (event.type === "press") return { handled: true };
				if (event.type === "click") {
					clickCounts.push(event.clickCount ?? 0);
					return { handled: true };
				}
				return undefined;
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

	it("does not rerender for handled no-op pointer motion", async () => {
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

	it("lets mouse-aware components consume wheel events before viewport scrolling", async () => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		let wheelEvents = 0;
		tui.addChild(
			new MouseRegion(
				new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
				(event) => {
					if (event.type !== "wheel") return undefined;
					wheelEvents += 1;
					return { handled: true };
				},
			),
		);
		tui.start();
		await terminal.waitForRender(tui);
		const viewportTop = tui.viewportTop;

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(wheelEvents, 1);
		assert.strictEqual(tui.viewportTop, viewportTop);
		tui.stop();
	});

	it("restores keyboard state before leaving alt mode and prints the full document", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first\nsecond\nthird\nfourth\nfifth\nsixth", 0, 0));
		tui.start();
		await terminal.waitForRender(tui);
		tui.stop();

		const startIndex = terminal.events.findIndex((event) => event.type === "start");
		const altScreenEnterIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049h"),
		);
		const stopIndex = terminal.events.findIndex((event) => event.type === "stop");
		const mouseDisableIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1006l"),
		);
		const mainScreenRestoreIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049l"),
		);
		assert.ok(altScreenEnterIndex >= 0 && altScreenEnterIndex < startIndex);
		assert.ok(mouseDisableIndex >= 0 && mouseDisableIndex < stopIndex);
		assert.ok(mainScreenRestoreIndex > stopIndex);

		const restoreEvent = terminal.events[mainScreenRestoreIndex];
		assert.strictEqual(restoreEvent?.type, "write");
		if (restoreEvent?.type === "write") {
			assert.ok(restoreEvent.data.includes("first"));
			assert.ok(restoreEvent.data.includes("second"));
			assert.ok(restoreEvent.data.includes("third"));
			assert.ok(restoreEvent.data.includes("fourth"));
			assert.ok(restoreEvent.data.includes("fifth"));
			assert.ok(restoreEvent.data.includes("sixth"));
			assert.ok(restoreEvent.data.indexOf("first") < restoreEvent.data.indexOf("sixth"));
		}
	});

	it("gives viewport keys to a focused overlay", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		const overlay = new InputOverlay();
		tui.start();
		await terminal.waitForRender(tui);
		const topBefore = tui.viewportTop;
		const handle = tui.showOverlay(overlay);
		await terminal.waitForRender(tui);
		assert.strictEqual(overlay.focused, true);

		const keys = ["\x1b[5~", "\x1b[6~", "\x1bOH", "\x1bOF"];
		for (const key of keys) terminal.sendInput(key);
		await terminal.waitForRender(tui);

		assert.deepStrictEqual(overlay.inputs, keys);
		assert.strictEqual(tui.viewportTop, topBefore);

		handle.hide();
		await terminal.waitForRender(tui);
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender(tui);
		assert.ok(tui.viewportTop < topBefore);
		tui.stop();
	});

	it("keeps viewport scrolling when an overlay is not focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const editor = new InputOverlay();
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.setFocus(editor);
		tui.start();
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
		tui.stop();
	});

	it("keeps viewport scrolling while transcript search is focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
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
		tui.stop();
	});

	it("defers viewport keys to a focused list instead of scrolling the transcript (#7629)", async () => {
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
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.addChild(list);
		tui.setFocus(list);
		tui.start();
		await terminal.waitForRender(tui);
		const topBefore = tui.viewportTop;

		terminal.sendInput("\x1b[6~"); // PageDown
		terminal.sendInput("\x1b[1;5H"); // Ctrl+Home
		await terminal.waitForRender(tui);
		assert.strictEqual(list.getSelectedItem()?.value, "item-3");
		assert.strictEqual(tui.viewportTop, topBefore);
		tui.stop();
	});

	it("gives viewport keys back to the transcript when editor autocomplete closes (#7629)", async () => {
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
		tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.addChild(editor);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender(tui);

		terminal.sendInput("/");
		await new Promise((resolve) => setImmediate(resolve));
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

	it("renders background updates on the normal schedule after focus loss", async () => {
		const terminal = new VirtualTerminal(40, 6);
		const tui = new TuiAltScreen(terminal);
		const status = new Text("frame-0", 0, 0);
		tui.addChild(status);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			terminal.sendInput("\x1b[O");

			for (const frame of ["frame-1", "frame-2", "frame-3"]) {
				status.setText(frame);
				tui.requestRender();
				await terminal.waitForRender(tui);
				assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), frame);
			}
		} finally {
			tui.stop();
		}
	});

	it("renders Loader animation frames while unfocused and stops when the Loader stops", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const terminal = new VirtualTerminal(40, 6);
		const tui = new TuiAltScreen(terminal);
		const loader = new Loader(
			tui,
			(s) => s,
			(s) => s,
			"Working",
			{
				frames: ["1", "2", "3"],
				intervalMs: 25,
			},
		);
		tui.addChild(loader);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(terminal.getViewport()[1]?.trim(), "1 Working");
			terminal.sendInput("\x1b[O");

			for (const frame of ["2 Working", "3 Working"]) {
				t.mock.timers.tick(25);
				await terminal.waitForRender(tui);
				assert.strictEqual(terminal.getViewport()[1]?.trim(), frame);
			}

			loader.stop();
			terminal.sendInput("\x1b[I");
			t.mock.timers.tick(25);
			await terminal.waitForRender(tui);
			assert.strictEqual(terminal.getViewport()[1]?.trim(), "3 Working");
		} finally {
			loader.stop();
			tui.stop();
		}
	});

	it("keeps active text selection anchored when older scrollback rows are prepended", async () => {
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

			// Select "line-11" on visible row 0 (col 1..8 in 1-based SGR mouse coordinates).
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;8;1M");
			await terminal.waitForRender(tui);

			const added = tui.prependScrollViewContent(scrollView, () => {
				const earlier: Text[] = [];
				for (let i = 0; i < 10; i++) {
					earlier.push(new Text(`line-${String(i).padStart(2, "0")}`, 0, 0));
				}
				container.children.unshift(...earlier);
			});
			assert.strictEqual(added, 10);

			terminal.sendInput("\x1b[<0;8;1m");
			await terminal.waitForRender(tui);
			assert.strictEqual(copied, "line-11");
		} finally {
			tui.stop();
		}
	});

	it("encodes images inside a container that does not expose its rendered layout", async (t) => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const encoded: string[] = [];
		setAsyncImageTranscoder((data) => {
			encoded.push(data);
			return Promise.resolve(null);
		});
		t.after(() => {
			resetCapabilitiesCache();
			setAsyncImageTranscoder(undefined);
		});
		class OpaqueContainer extends Container {
			override render(width: number): readonly string[] {
				return this.children[0]!.render(width);
			}
		}
		const opaque = new OpaqueContainer();
		opaque.addChild(
			new Image("opaque-jpeg", "image/jpeg", { fallbackColor: String }, {}, { widthPx: 1, heightPx: 1 }),
		);
		const transcript = new Container();
		transcript.addChild(opaque);
		const terminal = new VirtualTerminal(30, 5);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(transcript);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.deepStrictEqual(encoded, ["opaque-jpeg"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("defers async image encoding for offscreen images and encodes visible images on demand", async (t) => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		t.after(() => {
			resetCapabilitiesCache();
			setAsyncImageTranscoder(undefined);
		});

		const encodedKeys: string[] = [];

		// Async transcoder that records which images were encoded.
		setAsyncImageTranscoder((base64Data) => {
			encodedKeys.push(base64Data);
			return Promise.resolve(null);
		});

		const terminal = new VirtualTerminal(30, 10);
		const tui = new TuiAltScreen(terminal);
		const container = new Container();

		// 20 images: each is a unique base64 key so they don't share cache entries.
		// Each image is a 1x1 non-PNG (triggers transcoding) placed in a Container
		// inside a follow-end ScrollView. Only the bottom images should be visible.
		const imageCount = 20;
		for (let i = 0; i < imageCount; i++) {
			container.addChild(new Spacer(1));
			container.addChild(
				new Image(
					String(i).padStart(4, "0"),
					"image/jpeg",
					{ fallbackColor: String },
					{ maxWidthCells: 4, maxHeightCells: 1 },
					{ widthPx: 40, heightPx: 18 },
				),
			);
		}

		tui.addChild(container);
		tui.start();
		await terminal.waitForRender(tui);

		// With follow-end and viewport height 10, only the bottom images are visible.
		// Offscreen images above should NOT have triggered async encoding.
		const visibleImageKeys = encodedKeys.slice();
		assert.ok(
			visibleImageKeys.length > 0 && visibleImageKeys.length < imageCount,
			`Expected only visible images to be encoded, got ${visibleImageKeys.length} of ${imageCount}`,
		);

		// All encoded keys should be from the bottom images (highest indices).
		for (const key of visibleImageKeys) {
			const index = Number(key);
			assert.ok(index >= imageCount - 10, `Offscreen image ${index} should not have been encoded`);
		}

		// Scroll up to bring earlier images into view.
		const beforeCount = encodedKeys.length;
		tui.scrollToTop();
		tui.renderNow();
		await terminal.waitForRender(tui);

		// New images at the top should now be encoded.
		assert.ok(
			encodedKeys.length > beforeCount,
			`Scrolling up should have encoded new images (before: ${beforeCount}, after: ${encodedKeys.length})`,
		);

		tui.stop();
	});

	it("renders a deferred duplicate image once scrolled into view after a sibling cached its key", async (t) => {
		const PNG_1X1 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let transcodeCalls = 0;
		setAsyncImageTranscoder(() => {
			transcodeCalls++;
			return Promise.resolve(PNG_1X1);
		});
		t.after(() => {
			resetCapabilitiesCache();
			setAsyncImageTranscoder(undefined);
		});

		const terminal = new RecordingTerminal(30, 5);
		const tui = new TuiAltScreen(terminal);
		const unsubscribe = onAsyncImageReady(() => tui.requestRender());
		t.after(unsubscribe);
		const container = new Container();
		// Top offscreen image shares identical base64 content with the bottom visible image.
		container.addChild(
			new Image(
				"DUPLICATE_JPEG",
				"image/jpeg",
				{ fallbackColor: String },
				{ maxWidthCells: 4, maxHeightCells: 1 },
				{ widthPx: 40, heightPx: 18 },
			),
		);
		container.addChild(new Spacer(20));
		container.addChild(
			new Image(
				"DUPLICATE_JPEG",
				"image/jpeg",
				{ fallbackColor: String },
				{ maxWidthCells: 4, maxHeightCells: 1 },
				{ widthPx: 40, heightPx: 18 },
			),
		);

		tui.addChild(container);
		tui.start();
		await terminal.waitForRender(tui);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.strictEqual(transcodeCalls, 1, "only the visible bottom image should encode");

		// Scrolling to top activates the top duplicate whose key is now already cached in pngEncoding;
		// it must invalidate AND schedule a render so it replaces its placeholder with the Kitty image.
		const eventsBeforeScroll = terminal.events.length;
		tui.scrollToTop();
		tui.renderNow();
		await terminal.waitForRender(tui);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.strictEqual(transcodeCalls, 1, "duplicate image must reuse cached PNG without re-encoding");
		const scrollWrites = terminal.events
			.slice(eventsBeforeScroll)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(
			scrollWrites.includes("\x1b_G"),
			"scrolled-in duplicate image should render its Kitty upload rather than stay a placeholder",
		);

		tui.stop();
	});

	it("defers .kimg disk persistence for offscreen Kitty placeholder images until they become visible", async (t) => {
		const cacheDir = mkdtempSync(join(tmpdir(), "pi-kimg-test-"));
		const originalXdg = process.env.XDG_CACHE_HOME;
		process.env.XDG_CACHE_HOME = cacheDir;

		setCapabilities({ images: "kitty", kittyPlaceholders: true, trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 18 });
		const terminal = new VirtualTerminal(30, 5);
		const tui = new TuiAltScreen(terminal);
		// An empty PNG drains the cache's write queue without adding a file.
		const drain = () => persistKittyImageCache(99999, { base64Png: "", columns: 1, rows: 1 });
		t.after(async () => {
			// Printing the full document on stop would queue writes for the remaining offscreen images.
			tui.stop({ preserveScreen: true });
			await drain();
			if (originalXdg === undefined) delete process.env.XDG_CACHE_HOME;
			else process.env.XDG_CACHE_HOME = originalXdg;
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			rmSync(cacheDir, { recursive: true, force: true });
		});

		const container = new Container();

		// Valid 1x1 PNG so Kitty placeholder path is taken without transcoding.
		const PNG_1X1 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

		const imageCount = 10;
		for (let i = 0; i < imageCount; i++) {
			container.addChild(new Spacer(1));
			container.addChild(
				new Image(
					PNG_1X1,
					"image/png",
					{ fallbackColor: String },
					{ maxWidthCells: 4, maxHeightCells: 1 },
					{ widthPx: 1, heightPx: 1 },
				),
			);
		}

		tui.addChild(container);
		tui.start();
		await terminal.waitForRender(tui);
		await drain();

		const kimgDir = join(cacheDir, "pi", "kitty-images");
		const listKimgFiles = (): string[] => {
			try {
				return readdirSync(kimgDir).filter((f) => f.endsWith(".kimg"));
			} catch {
				return [];
			}
		};

		const initialFiles = listKimgFiles();
		// Viewport height 5 with 10 images (each 1 spacer + 1 image row = 2 rows, total 20):
		// only the bottom ~2-3 images should be visible. Offscreen images should NOT have .kimg files.
		assert.ok(
			initialFiles.length > 0 && initialFiles.length < imageCount,
			`Expected only visible images to persist .kimg files, got ${initialFiles.length} of ${imageCount}`,
		);

		// Scroll to top to bring offscreen images into view.
		tui.scrollToTop();
		tui.renderNow();
		await terminal.waitForRender(tui);
		await drain();

		const afterScrollFiles = listKimgFiles();
		assert.ok(
			afterScrollFiles.length > initialFiles.length,
			`Scrolling to top should persist newly visible .kimg files (before: ${initialFiles.length}, after: ${afterScrollFiles.length})`,
		);
	});

	it("activates visible images inside a nested ScrollView without double-rendering", async () => {
		const terminal = new VirtualTerminal(80, 10);
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true, kittyPlaceholders: true });
		const encoded: string[] = [];
		setAsyncImageTranscoder(async (base64Data) => {
			encoded.push(base64Data);
			return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		});

		const tui = new TuiAltScreen(terminal);
		const inner = new Container();
		inner.addChild(
			new Image(
				"nested-offscreen",
				"image/jpeg",
				{ fallbackColor: String },
				{ maxWidthCells: 4, maxHeightCells: 2 },
				{ widthPx: 40, heightPx: 40 },
			),
		);
		for (let i = 0; i < 30; i++) inner.addChild(new Text(`nested ${i}`, 0, 0));
		inner.addChild(
			new Image(
				"nested-visible",
				"image/jpeg",
				{ fallbackColor: String },
				{ maxWidthCells: 4, maxHeightCells: 2 },
				{ widthPx: 40, heightPx: 40 },
			),
		);
		const nestedScroll = new ScrollView(inner);
		let renderCount = 0;
		const origRender = nestedScroll.render.bind(nestedScroll);
		nestedScroll.render = (width: number) => {
			renderCount++;
			return origRender(width);
		};
		const outer = new Container();
		outer.addChild(nestedScroll);

		tui.addChild(outer);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(renderCount, 1);
			assert.ok(encoded.includes("nested-visible"), `expected visible nested image to encode, got ${encoded}`);
			assert.ok(
				!encoded.includes("nested-offscreen"),
				`expected offscreen nested image to stay deferred, got ${encoded}`,
			);
		} finally {
			tui.stop();
			setAsyncImageTranscoder(undefined);
			resetCapabilitiesCache();
		}
	});

	it("flushDeferredImages encodes offscreen images before stop() prints the final document", async () => {
		const terminal = new VirtualTerminal(80, 10);
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true, kittyPlaceholders: true });
		const PNG_1X1 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		let transcodeCalls = 0;
		setAsyncImageTranscoder(async () => {
			transcodeCalls++;
			await new Promise((resolve) => setTimeout(resolve, 15));
			return PNG_1X1;
		});

		const writes: string[] = [];
		const origWrite = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			origWrite(data);
		};

		const tui = new TuiAltScreen(terminal);
		const doc = new Container();
		doc.addChild(
			new Image(
				"offscreen-jpeg-data",
				"image/jpeg",
				{ fallbackColor: String },
				{ maxWidthCells: 4, maxHeightCells: 2, filename: "offscreen.jpg" },
				{ widthPx: 40, heightPx: 40 },
			),
		);
		for (let i = 0; i < 30; i++) doc.addChild(new Text(`row ${i}`, 0, 0));

		tui.addChild(doc);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(transcodeCalls, 0, "offscreen image should remain deferred while scrolled at bottom");

			writes.length = 0;
			await tui.flushDeferredImages();
			tui.stop();

			assert.strictEqual(transcodeCalls, 1, "flushDeferredImages should encode the offscreen image");
			const printed = writes.join("");
			assert.ok(printed.includes("\x1b_G"), "printed final document should include the Kitty graphics upload");
			assert.ok(!printed.includes("[Image: offscreen.jpg"), "printed final document should not fall back to text");
		} finally {
			setAsyncImageTranscoder(undefined);
			resetCapabilitiesCache();
		}
	});

	it("re-probes tmux client capabilities on FOCUS_IN, switches away from Sixel to Ghostty Kitty placeholders, and invalidates image cache", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,26",
			TMUX_PANE: "%42",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.ITERM_SESSION_ID;
		delete process.env.LC_TERMINAL;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
		resetCapabilitiesCache();
		t.after(() => {
			process.env = originalEnv;
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
		});

		const iTermSixel = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8",
			].join("\n"),
		);
		const ghostty = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
			].join("\n"),
		);
		const plainClient = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-256color\tApple_Terminal\t256,title\tattached,focused,UTF-8",
			].join("\n"),
		);
		let activeTmux = iTermSixel;
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			sixelScrollSettleMs: 0,
			probeTmuxCapabilities: () => activeTmux,
		});
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 101, maxWidthCells: 4, maxHeightCells: 2, filename: "install-plan.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(getCapabilities().images, "sixel");
			assert.ok(isSixelImageLine(terminal.writesFrom()), "initial frame in iTerm2 3.5.5 emits Sixel DCS");

			// Client switches to Ghostty 1.4.0 (no `sixel`, supports Kitty placeholders) and focuses the pane.
			activeTmux = ghostty;
			const beforeGhostty = terminal.events.length;
			terminal.sendInput("\x1b[I");
			await terminal.waitForRender(tui);
			const ghosttyOut = terminal.writesFrom(beforeGhostty);
			assert.strictEqual(getCapabilities().images, "kitty");
			assert.strictEqual(getCapabilities().kittyPlaceholders, true);
			assert.ok(!isSixelImageLine(ghosttyOut), "must never emit Sixel DCS after switching to Ghostty");
			assert.ok(ghosttyOut.includes("\x1bPtmux;\x1b\x1b_Ga=T,U=1,"), "must upload Kitty image via tmux passthrough");
			assert.ok(ghosttyOut.includes("\u{10eeee}"), "must draw Kitty Unicode placeholders");

			// Client switches to plain Terminal.app (no `sixel`, no placeholders) -> clean text fallback.
			activeTmux = plainClient;
			const beforePlain = terminal.events.length;
			terminal.sendInput("\x1b[O");
			terminal.sendInput("\x1b[I");
			await terminal.waitForRender(tui);
			const plainOut = terminal.writesFrom(beforePlain);
			assert.strictEqual(getCapabilities().images, null);
			assert.ok(!isSixelImageLine(plainOut), "must never emit Sixel DCS to plain client");
			assert.ok(!plainOut.includes("\u{10eeee}"), "must not emit Kitty placeholders to plain client");
			assert.ok(plainOut.includes("install-plan.png"), "must render text fallback for plain client");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("re-probes tmux client capabilities on resize and transitions detached panes to Ghostty placeholders", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,2",
			TMUX_PANE: "%2",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
		resetCapabilitiesCache();
		t.after(() => {
			process.env = originalEnv;
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
		});

		const detached = parseTmuxProbeOutput("PANE\t$2\t1\t9x18\tall\n");
		const ghostty = parseTmuxProbeOutput(
			[
				"PANE\t$2\t1\t9x18\tall",
				"CLIENT\t$2\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8",
			].join("\n"),
		);
		let activeTmux = detached;
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			sixelScrollSettleMs: 0,
			probeTmuxCapabilities: () => activeTmux,
		});
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 102, maxWidthCells: 4, maxHeightCells: 2, filename: "reboot.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			const startOut = terminal.writesFrom();
			assert.strictEqual(getCapabilities().images, null, "detached pane starts without Sixel");
			assert.ok(startOut.includes("\x1b[?1004h"), "detached tmux pane still enables focus reporting");
			assert.ok(!isSixelImageLine(startOut), "detached pane must never emit Sixel DCS");

			// Ghostty attaches and resizes the pane (even without FOCUS_IN).
			activeTmux = ghostty;
			const beforeResize = terminal.events.length;
			terminal.resize(50, 8);
			await terminal.waitForRender(tui);
			const resizeOut = terminal.writesFrom(beforeResize);
			assert.strictEqual(getCapabilities().images, "kitty");
			assert.strictEqual(getCapabilities().kittyPlaceholders, true);
			assert.ok(!isSixelImageLine(resizeOut), "resize into Ghostty must never emit Sixel DCS");
			assert.ok(resizeOut.includes("\u{10eeee}"), "resize into Ghostty draws Kitty Unicode placeholders");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("tracks same-size tmux client attach/detach across sixel, null, and kitty without FOCUS_IN or resize", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,26",
			TMUX_PANE: "%42",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.ITERM_SESSION_ID;
		delete process.env.LC_TERMINAL;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
		resetCapabilitiesCache();
		t.mock.timers.enable({ apis: ["setInterval"] });
		const clearIntervalSpy = t.mock.method(globalThis, "clearInterval");
		t.after(() => {
			process.env = originalEnv;
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
		});

		const iTermOnly = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8\t/dev/ttys001\t100",
			].join("\n"),
		);
		const mixedClients = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8\t/dev/ttys001\t100",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);
		const ghosttyOnly = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);
		let activeTmux = iTermOnly;
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			sixelScrollSettleMs: 0,
			probeTmuxCapabilities: () => activeTmux,
		});
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 103, maxWidthCells: 4, maxHeightCells: 2, filename: "same-size.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(getCapabilities().images, "sixel");
			assert.ok(isSixelImageLine(terminal.writesFrom()), "starts on Sixel when only iTerm2 3.5.5 is attached");

			// Ghostty attaches at the exact same grid size while iTerm2 holds pane focus (no FOCUS_IN, no resize).
			activeTmux = mixedClients;
			const beforeMixed = terminal.events.length;
			t.mock.timers.tick(2000);
			await terminal.waitForRender(tui);
			const mixedOut = terminal.writesFrom(beforeMixed);
			assert.strictEqual(getCapabilities().images, null, "mixed client set disables Sixel without focus/resize");
			assert.ok(!isSixelImageLine(mixedOut), "mixed client set must never emit Sixel DCS");
			assert.ok(mixedOut.includes("same-size.png"), "mixed client set falls back to text");

			// iTerm2 detaches while Ghostty stays attached at the same size (watcher must stay alive while images === null).
			activeTmux = ghosttyOnly;
			const beforeGhostty = terminal.events.length;
			t.mock.timers.tick(2000);
			await terminal.waitForRender(tui);
			const ghosttyOut = terminal.writesFrom(beforeGhostty);
			assert.strictEqual(
				getCapabilities().images,
				"kitty",
				"restores Kitty placeholders once incompatible client leaves",
			);
			assert.strictEqual(getCapabilities().kittyPlaceholders, true);
			assert.ok(!isSixelImageLine(ghosttyOut), "must never emit Sixel DCS to Ghostty");
			assert.ok(ghosttyOut.includes("\x1bPtmux;\x1b\x1b_Ga=T,U=1,"), "uploads Kitty image via tmux passthrough");
			assert.ok(ghosttyOut.includes("\u{10eeee}"), "renders Kitty Unicode placeholders");
		} finally {
			tui.stop({ preserveScreen: true });
		}
		assert.ok(clearIntervalSpy.mock.callCount() >= 1, "clears client poll timer on stop()");
	});

	it("serializes in-flight tmux polls with FOCUS_IN and resize so stale snapshots never revert to Sixel", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,26",
			TMUX_PANE: "%42",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.ITERM_SESSION_ID;
		delete process.env.LC_TERMINAL;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
		resetCapabilitiesCache();
		t.mock.timers.enable({ apis: ["setInterval"] });
		t.after(() => {
			process.env = originalEnv;
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
		});

		const iTermSixel = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8\t/dev/ttys001\t100",
			].join("\n"),
		);
		const ghostty = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);

		let probeCalls = 0;
		let resolveDeferredPoll!: (value: ReturnType<typeof parseTmuxProbeOutput>) => void;
		const deferredPoll = new Promise<ReturnType<typeof parseTmuxProbeOutput>>((resolve) => {
			resolveDeferredPoll = resolve;
		});
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			sixelScrollSettleMs: 0,
			probeTmuxCapabilities: () => {
				probeCalls++;
				// Call 1: sync startup seed (iTerm2 Sixel).
				if (probeCalls === 1) return iTermSixel;
				// Call 2: in-flight poll that captured old Sixel state before Ghostty attached.
				if (probeCalls === 2) return deferredPoll;
				// Call 3+: coalesced follow-up refresh observes Ghostty.
				return ghostty;
			},
		});
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 104, maxWidthCells: 4, maxHeightCells: 2, filename: "race.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(getCapabilities().images, "sixel");
			assert.strictEqual(probeCalls, 1);

			// Start an in-flight poll that will return the stale iTerm2 Sixel snapshot.
			t.mock.timers.tick(2000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, 2, "poll started in background");

			// While poll #2 is in flight, Ghostty attaches and fires both FOCUS_IN and resize.
			const beforeResizeFrame = terminal.events.length;
			terminal.sendInput("\x1b[I");
			terminal.resize(48, 8);
			assert.strictEqual(
				probeCalls,
				2,
				"focus and resize coalesce behind the in-flight poll without launching a duplicate",
			);
			// Let the resize frame paint BEFORE resolving either snapshot: SIXEL must be suppressed while probe is pending.
			await terminal.waitForRender(tui);
			const duringPendingOut = terminal.writesFrom(beforeResizeFrame);
			assert.ok(!isSixelImageLine(duringPendingOut), "resize frame must not repaint SIXEL while probe is pending");

			// Now resolve the stale poll with the old iTerm2 Sixel snapshot: it must be dropped and followed by Ghostty.
			const beforeResolve = terminal.events.length;
			resolveDeferredPoll(iTermSixel);
			await terminal.waitForRender(tui);
			const afterOut = terminal.writesFrom(beforeResolve);
			assert.strictEqual(probeCalls, 3, "exactly one coalesced follow-up refresh ran");
			assert.strictEqual(getCapabilities().images, "kitty", "stale Sixel snapshot must not overwrite Ghostty");
			assert.strictEqual(getCapabilities().kittyPlaceholders, true);
			assert.ok(!isSixelImageLine(afterOut), "must never emit Sixel DCS after stale poll resolves");
			assert.ok(afterOut.includes("\u{10eeee}"), "must render Ghostty Kitty Unicode placeholders");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("consumes async startup probeTmuxCapabilities snapshots and handles startup rejections safely", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,26",
			TMUX_PANE: "%42",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.ITERM_SESSION_ID;
		delete process.env.LC_TERMINAL;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		resetCapabilitiesCache();
		t.after(() => {
			process.env = originalEnv;
			resetCapabilitiesCache();
		});

		const ghostty = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);

		let startupCalls = 0;
		let resolveStartup!: (value: ReturnType<typeof parseTmuxProbeOutput>) => void;
		const startupPromise = new Promise<ReturnType<typeof parseTmuxProbeOutput>>((resolve) => {
			resolveStartup = resolve;
		});
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			probeTmuxCapabilities: () => {
				startupCalls++;
				return startupPromise;
			},
		});
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 105, maxWidthCells: 4, maxHeightCells: 2, filename: "async-start.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(startupCalls, 1, "invoked async startup probe once");
			const beforeResolve = terminal.events.length;
			resolveStartup(ghostty);
			await terminal.waitForRender(tui);
			assert.strictEqual(startupCalls, 1, "applied first async startup snapshot without waiting for a second probe");
			assert.strictEqual(getCapabilities().images, "kitty");
			assert.strictEqual(getCapabilities().kittyPlaceholders, true);
			assert.ok(terminal.writesFrom(beforeResolve).includes("\u{10eeee}"), "rendered Ghostty placeholders");
		} finally {
			tui.stop({ preserveScreen: true });
		}

		// A rejected async startup probe must be caught cleanly with zero unhandled rejection.
		resetCapabilitiesCache();
		const terminal2 = new RecordingTerminal(40, 6);
		const tui2 = new TuiAltScreen(terminal2, undefined, undefined, {
			mouse: false,
			probeTmuxCapabilities: () => Promise.reject(new Error("tmux unavailable")),
		});
		tui2.start();
		try {
			await terminal2.waitForRender(tui2);
		} finally {
			tui2.stop({ preserveScreen: true });
		}
	});

	it("keeps SIXEL suppressed across a failed resize probe until a subsequent retry succeeds", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,26",
			TMUX_PANE: "%42",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.ITERM_SESSION_ID;
		delete process.env.LC_TERMINAL;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
		resetCapabilitiesCache();
		t.mock.timers.enable({ apis: ["setInterval"] });
		t.after(() => {
			process.env = originalEnv;
			setSixelEncoder(undefined);
			resetCapabilitiesCache();
		});

		const iTermSixel = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-256color\tiTerm2 3.5.5\t256,hyperlinks,sixel,RGB\tattached,focused,UTF-8\t/dev/ttys001\t100",
			].join("\n"),
		);
		let probeCalls = 0;
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			sixelScrollSettleMs: 0,
			probeTmuxCapabilities: () => {
				probeCalls++;
				if (probeCalls === 1) return iTermSixel;
				if (probeCalls === 2) return Promise.reject(new Error("tmux timed out"));
				return Promise.resolve(iTermSixel);
			},
		});
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 106, maxWidthCells: 4, maxHeightCells: 2, filename: "retry.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.ok(isSixelImageLine(terminal.writesFrom()), "starts on Sixel");

			// Resize triggers a probe that times out: SIXEL must stay suppressed (text fallback only).
			const beforeResize = terminal.events.length;
			terminal.resize(46, 7);
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 2);
			assert.ok(
				!isSixelImageLine(terminal.writesFrom(beforeResize)),
				"failed resize probe must keep SIXEL suppressed",
			);

			// Subsequent poll succeeds confirming client still supports SIXEL -> SIXEL repaints cleanly.
			const beforeRetry = terminal.events.length;
			t.mock.timers.tick(2000);
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 3);
			assert.ok(
				isSixelImageLine(terminal.writesFrom(beforeRetry)),
				"successful retry clears suppression and repaints SIXEL",
			);
		} finally {
			tui.stop({ preserveScreen: true });
		}

		// Leaving fullscreen via stop() (main-screen transcript dump) while a resize probe has failed
		// must also suppress SIXEL and write the text fallback instead.
		resetCapabilitiesCache();
		let stopProbeCalls = 0;
		const stopTerminal = new RecordingTerminal(40, 6);
		const stopTui = new TuiAltScreen(stopTerminal, undefined, undefined, {
			mouse: false,
			sixelScrollSettleMs: 0,
			probeTmuxCapabilities: () => {
				stopProbeCalls++;
				if (stopProbeCalls === 1) return iTermSixel;
				return Promise.reject(new Error("tmux timed out"));
			},
		});
		const stopBox = new Box(1, 1, (s) => `\x1b[48;5;236m${s}\x1b[0m`);
		stopBox.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 107, maxWidthCells: 4, maxHeightCells: 2, filename: "stop-fallback.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		stopTui.addChild(stopBox);
		stopTui.start();
		await stopTerminal.waitForRender(stopTui);
		assert.ok(isSixelImageLine(stopTerminal.writesFrom()), "starts on Sixel before failed resize");
		stopTerminal.resize(46, 7);
		await stopTerminal.waitForRender(stopTui);
		const beforeStop = stopTerminal.events.length;
		stopTui.stop();
		const stopDump = stopTerminal.writesFrom(beforeStop);
		assert.ok(!isSixelImageLine(stopDump), "main-screen stop dump must not emit SIXEL after failed probe");
		assert.ok(stopDump.includes("[Image]"), "main-screen stop dump writes text fallback");

		// An offset overlay containing a SIXEL image over transcript text beside it must keep the
		// deferred `[Image]` marker positioned inside the overlay column while preserving side text.
		resetCapabilitiesCache();
		let overlayProbeCalls = 0;
		const overlayTerminal = new RecordingTerminal(40, 6);
		const overlayTui = new TuiAltScreen(overlayTerminal, undefined, undefined, {
			mouse: false,
			sixelScrollSettleMs: 0,
			probeTmuxCapabilities: () => {
				overlayProbeCalls++;
				if (overlayProbeCalls === 1) return iTermSixel;
				return Promise.reject(new Error("tmux timed out"));
			},
		});
		overlayTui.addChild(new Text("side-text\nside-text\nside-text\nside-text", 0, 0));
		overlayTui.showOverlay(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 108, maxWidthCells: 4, maxHeightCells: 2, filename: "overlay.png" },
				{ widthPx: 9, heightPx: 18 },
			),
			{ row: 1, col: 14, width: 12 },
		);
		overlayTui.start();
		try {
			await overlayTerminal.waitForRender(overlayTui);
			overlayTerminal.resize(42, 6);
			await overlayTerminal.waitForRender(overlayTui);
			const row1 = stripTerminalSequences(overlayTui.getScreenLines()[1] ?? "");
			assert.ok(!isSixelImageLine(overlayTui.getScreenLines()[1] ?? ""), "deferred overlay emits no SIXEL");
			assert.ok(
				row1.startsWith("side-text"),
				`expected transcript text beside overlay, got ${JSON.stringify(row1)}`,
			);
			assert.strictEqual(
				row1.indexOf("[Image]"),
				14,
				`expected [Image] at overlay col 14, got ${JSON.stringify(row1)}`,
			);
		} finally {
			overlayTui.stop({ preserveScreen: true });
		}
	});

	it("does not start a 2s tmux poll timer in idle text-only panes and pauses polling on FOCUS_OUT", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,26",
			TMUX_PANE: "%42",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.ITERM_SESSION_ID;
		delete process.env.LC_TERMINAL;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		resetCapabilitiesCache();
		t.mock.timers.enable({ apis: ["setInterval"] });
		const setIntervalSpy = t.mock.method(globalThis, "setInterval");
		t.after(() => {
			process.env = originalEnv;
			resetCapabilitiesCache();
		});

		let ghostty = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);
		let probeCalls = 0;
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			probeTmuxCapabilities: () => {
				probeCalls++;
				return ghostty;
			},
		});
		tui.addChild(new Text("plain text only", 0, 0));
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 1, "runs one initial startup probe");
			assert.strictEqual(setIntervalSpy.mock.callCount(), 0, "does not create poll timer without images");

			// Idle ticks in a text-only pane must never spawn tmux probes.
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, 1, "does not poll while idle with no images");

			// FOCUS_IN and resize still re-probe immediately on demand.
			terminal.sendInput("\x1b[I");
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 2, "FOCUS_IN still re-probes on demand");
			terminal.resize(44, 6);
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 3, "resize still re-probes on demand");
			assert.strictEqual(setIntervalSpy.mock.callCount(), 0, "still no poll timer without images");

			// Adding an image re-probes JIT and activates polling while focused.
			const image = new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 109, maxWidthCells: 4, maxHeightCells: 2, filename: "late.png" },
				{ widthPx: 9, heightPx: 18 },
			);
			tui.addChild(image);
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 4, "JIT re-probe fires when first image appears");
			assert.strictEqual(setIntervalSpy.mock.callCount(), 1, "poll timer starts once an image is active");

			// PIF-381: retained uploads alone must not keep a text-only pane polling.
			assert.ok(terminal.writesFrom().includes("i=109;"));
			tui.removeChild(image);
			tui.requestRender();
			await terminal.waitForRender(tui);
			const hidden = probeCalls;
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.equal(probeCalls, hidden, "no polls for cached offscreen uploads");
			ghostty = parseTmuxProbeOutput(
				[
					"PANE\t$26\t1\t9x18\tall",
					"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t201",
				].join("\n"),
			);
			const from = terminal.events.length;
			tui.addChild(image);
			tui.requestRender();
			await terminal.waitForRender(tui);
			assert.equal(probeCalls, hidden + 1, "rechecks the client when the image reappears");
			assert.ok(terminal.writesFrom(from).includes("i=109;"), "re-uploads to the replacement client");

			// FOCUS_OUT pauses the poll timer until focus returns.
			terminal.sendInput("\x1b[O");
			const callsAfterBlur = probeCalls;
			t.mock.timers.tick(6_000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, callsAfterBlur, "does not poll while unfocused");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("stops 2s tmux polling in detached, background-window, or unfocused unknown-focus panes and resumes on focus, resize, or input", async (t) => {
		const originalEnv = process.env;
		process.env = {
			...originalEnv,
			TMUX: "/tmp/tmux-501/default,1234,26",
			TMUX_PANE: "%42",
			TERM: "tmux-256color",
		};
		delete process.env.TERM_PROGRAM;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.ITERM_SESSION_ID;
		delete process.env.LC_TERMINAL;
		delete process.env.POCKETMUX;
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		resetCapabilitiesCache();
		t.mock.timers.enable({ apis: ["setInterval"] });
		const setIntervalSpy = t.mock.method(globalThis, "setInterval");
		t.after(() => {
			process.env = originalEnv;
			resetCapabilitiesCache();
		});

		const detached = parseTmuxProbeOutput("PANE\t$26\t1\t9x18\tall\t0\t1\n");
		const controlModeOnly = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall\t1\t1",
				"CLIENT\t$26\t\t\t\tattached,control-mode,ignore-size,no-output,UTF-8\t/dev/ttys003\t150",
			].join("\n"),
		);
		const backgroundWindow = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall\t0\t1",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);
		const inactiveSplitPane = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall\t1\t0",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);
		const unfocusedOuterClient = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall\t1\t1",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);
		const ghosttyActive = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall\t1\t1",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);

		let activeSnapshot = detached;
		let probeCalls = 0;
		const terminal = new RecordingTerminal(40, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			probeTmuxCapabilities: () => {
				probeCalls++;
				return activeSnapshot;
			},
		});
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 110, maxWidthCells: 4, maxHeightCells: 2, filename: "detached.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 1, "runs initial startup probe");
			assert.strictEqual(setIntervalSpy.mock.callCount(), 0, "does not create 2s poll timer when detached");

			// Detached pane with active image and unknown focus must never poll every 2s.
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, 1, "does not poll while detached with unknown focus");

			// A burst of synthetic input while still detached (e.g. tmux send-keys) triggers at most one probe.
			terminal.sendInput("h");
			terminal.sendInput("e");
			terminal.sendInput("l");
			terminal.sendInput("l");
			terminal.sendInput("o");
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual(probeCalls, 2, "rate-limits detached input bursts to a single probe");
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, 2, "stays paused after detached input probe confirms 0 clients");

			// Attaching and focusing via FOCUS_IN resumes immediately and switches to Kitty placeholders.
			activeSnapshot = ghosttyActive;
			const beforeFocus = terminal.events.length;
			terminal.sendInput("\x1b[I");
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, 3, "FOCUS_IN re-probes immediately");
			assert.strictEqual(getCapabilities().images, "kitty");
			assert.ok(terminal.writesFrom(beforeFocus).includes("\u{10eeee}"), "renders Ghostty placeholders on focus");
			assert.strictEqual(setIntervalSpy.mock.callCount(), 1, "starts poll timer once active client attaches");

			// Detaching without FOCUS_OUT (e.g. focus-events off): next poll observes 0 display clients and stops polling.
			activeSnapshot = controlModeOnly;
			t.mock.timers.tick(2_000);
			await terminal.waitForRender(tui);
			const callsAfterDetach = probeCalls;
			assert.strictEqual(getCapabilities().images, null, "drops Kitty capabilities when only control-mode remains");
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, callsAfterDetach, "stops polling after observing no display clients");

			// Reattaching at the same grid size without FOCUS_IN wakes on first user input.
			activeSnapshot = ghosttyActive;
			const beforeInput = terminal.events.length;
			terminal.sendInput("a");
			await terminal.waitForRender(tui);
			assert.strictEqual(probeCalls, callsAfterDetach + 1, "wakes and re-probes on first user input");
			assert.strictEqual(getCapabilities().images, "kitty", "restores Kitty placeholders on input wakeup");
			assert.ok(
				terminal.writesFrom(beforeInput).includes("\u{10eeee}"),
				"renders Kitty placeholders on input wakeup",
			);

			// Background window (window_active_clients === 0) pauses polling even while another window has a focused client.
			activeSnapshot = backgroundWindow;
			const callsBeforeBg = probeCalls;
			t.mock.timers.tick(2_000);
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual(probeCalls, callsBeforeBg + 1, "observes hidden window on poll");
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, callsBeforeBg + 1, "pauses polling while pane window has no active clients");

			// Inactive split pane (pane_active === 0) also pauses polling even while window has an active client.
			activeSnapshot = inactiveSplitPane;
			terminal.sendInput("\x1b[I");
			await Promise.resolve();
			await Promise.resolve();
			const callsAfterInactiveSplit = probeCalls;
			assert.strictEqual(callsAfterInactiveSplit, callsBeforeBg + 2, "FOCUS_IN re-probes after background pause");
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.strictEqual(probeCalls, callsAfterInactiveSplit, "pauses polling while pane is an inactive split");

			// FOCUS_IN after pause still re-probes even though terminalFocusState was previously focused.
			activeSnapshot = unfocusedOuterClient;
			terminal.sendInput("\x1b[I");
			await Promise.resolve();
			await Promise.resolve();
			const callsAfterUnfocusedClient = probeCalls;
			assert.strictEqual(
				callsAfterUnfocusedClient,
				callsAfterInactiveSplit + 1,
				"FOCUS_IN re-probes after split pause",
			);
			t.mock.timers.tick(10_000);
			await Promise.resolve();
			assert.strictEqual(
				probeCalls,
				callsAfterUnfocusedClient,
				"pauses polling when attached display client is unfocused",
			);

			// Resize wakes immediately and resumes polling once active client returns.
			activeSnapshot = ghosttyActive;
			terminal.resize(48, 8);
			await terminal.waitForRender(tui);
			const callsAfterResize = probeCalls;
			assert.strictEqual(callsAfterResize, callsAfterUnfocusedClient + 1, "resize re-probes immediately");
			t.mock.timers.tick(2_000);
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual(probeCalls, callsAfterResize + 1, "polling resumes once active client is present");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("keeps 2s tmux polling enabled if startup seed probe fails before confirming an inactive pane", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const prevTmux = process.env.TMUX;
		const prevTmuxPane = process.env.TMUX_PANE;
		const prevTerm = process.env.TERM;
		process.env.TMUX = "/tmp/tmux-test,1,0";
		process.env.TMUX_PANE = "%99";
		process.env.TERM = "tmux-256color";
		t.after(() => {
			if (prevTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = prevTmux;
			if (prevTmuxPane === undefined) delete process.env.TMUX_PANE;
			else process.env.TMUX_PANE = prevTmuxPane;
			if (prevTerm === undefined) delete process.env.TERM;
			else process.env.TERM = prevTerm;
			resetCapabilitiesCache();
		});
		const ghosttyActive = parseTmuxProbeOutput(
			[
				"PANE\t$26\t1\t9x18\tall\t1\t1",
				"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
			].join("\n"),
		);
		let probeCalls = 0;
		const terminal = new RecordingTerminal(40, 8);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			mouse: false,
			probeTmuxCapabilities: async () => {
				probeCalls += 1;
				if (probeCalls === 1) throw new Error("transient startup probe timeout");
				return ghosttyActive;
			},
		});
		const base64Png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
		tui.addChild(
			new Image(
				base64Png,
				"image/png",
				{ fallbackColor: String },
				{ imageId: 111, maxWidthCells: 4, maxHeightCells: 2, filename: "x.png" },
				{ widthPx: 9, heightPx: 18 },
			),
		);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			await Promise.resolve();
			await Promise.resolve();
			const callsAfterFailedSeed = probeCalls;
			assert.strictEqual(callsAfterFailedSeed, 1);
			// Polling must remain enabled because the failed seed did not prove the pane is inactive.
			t.mock.timers.tick(2_000);
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual(probeCalls, callsAfterFailedSeed + 1, "failed seed must not disable polling");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("skips re-rendering unchanged ScrollView transcript when a sibling Loader ticks", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const terminal = new RecordingTerminal(40, 10);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { mouse: false });

		let transcriptRenders = 0;
		const transcript = new Container();
		const originalRender = transcript.render.bind(transcript);
		transcript.render = (width: number) => {
			transcriptRenders++;
			return originalRender(width);
		};
		for (let i = 0; i < 20; i++) {
			transcript.addChild(new Text(`message line ${i}`, 0, 0));
		}

		const statusContainer = new Container();
		const loader = new Loader(
			tui,
			(s) => s,
			(s) => s,
			"Working...",
			{ intervalMs: 80 },
		);
		statusContainer.addChild(loader);

		const scrollView = new ScrollView(transcript, { follow: "end", primary: true });
		const layout = new VStack([{ component: scrollView, basis: 0, grow: 1 }, { component: statusContainer }]);
		tui.setLayoutRoot(layout);
		tui.start();
		try {
			await terminal.waitForRender(tui);
			const initialRenders = transcriptRenders;
			assert.ok(initialRenders >= 1);
			assert.strictEqual(terminal.getViewport().at(-1)?.trim(), "⠋ Working...");

			for (const frame of ["⠙", "⠹"]) {
				t.mock.timers.tick(80);
				await terminal.waitForRender(tui);
				assert.strictEqual(terminal.getViewport().at(-1)?.trim(), `${frame} Working...`);
			}
			assert.strictEqual(transcriptRenders, initialRenders, "Loader ticks must not re-render unchanged transcript");
		} finally {
			loader.stop();
			tui.stop({ preserveScreen: true });
		}
	});
});
