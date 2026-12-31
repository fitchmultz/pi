import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HStack } from "../src/components/h-stack.ts";
import { Loader } from "../src/components/loader.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { Container, CURSOR_MARKER } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { InputOverlay, numberedLines, RecordingTerminal, startTui } from "./tui-alt-screen-fixtures.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";

describe("TuiAltScreen viewport", () => {
	it("writes nothing for identical frames and restores the cursor after row updates", (t) => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, false);
		let lines = [`a${CURSOR_MARKER}b`, "second row"];
		tui.addChild({ render: () => lines, invalidate() {} });
		startTui(t, tui);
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
		startTui(t, tui);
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

	it("renders a terminal-height viewport and preserves manual scroll position", async (t) => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(numberedLines(10).join("\n"), 0, 0);
		tui.addChild(text);
		startTui(t, tui);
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

		text.setText(numberedLines(12).join("\n"));
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 6", "line 7", "line 8", "line 9"],
		);
	});

	it("shows a clickable jump-to-end indicator on the transcript's last row while scrolled up", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => "\x1b[7m ↓ Jump to end \x1b[27m",
		});
		const transcript = new ScrollView(new Text(numberedLines(8).join("\n"), 0, 0), { follow: "end", primary: true });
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
		const transcript = new ScrollView(new Text(numberedLines(20).join("\n"), 0, 0), {
			follow: "end",
			primary: true,
			scrollbar: "auto",
			scrollbarHideDelayMs: 0,
		});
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
		const transcript = new ScrollView(new Text(numberedLines(12).join("\n"), 0, 0), {
			follow: "end",
			primary: true,
			scrollbar: "always",
		});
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

	it("keeps an explicit dock fixed while the transcript scrolls", async (t) => {
		const terminal = new RecordingTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(numberedLines(8).join("\n"), 0, 0);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const dock = new VStack([new Text("editor", 0, 0), new Text("footer", 0, 0)]);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: dock, basis: "auto", minSize: 1 },
			]),
		);
		startTui(t, tui);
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

		transcriptText.setText(numberedLines(10).join("\n"));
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
	it("scrolls without re-rendering components until content changes", async (t) => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(numberedLines(10).join("\n"), 0, 0);
		let renders = 0;
		const counted = {
			render: (width: number) => {
				renders += 1;
				return text.render(width);
			},
			invalidate: () => text.invalidate(),
		};
		tui.setLayoutRoot(new ScrollView(counted, { follow: "end", primary: true }));
		startTui(t, tui);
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
	});

	it("scrolls faster while Alt is held during wheel input", async (t) => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(numberedLines(12).join("\n"), 0, 0);
		tui.addChild(text);
		startTui(t, tui);
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 8);

		// Alt modifier sets bit 8 on the wheel button (72 = 64 + 8).
		terminal.sendInput("\x1b[<72;1;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 3);
	});

	it("reveals an auto scrollbar on hover and clears the hover on pointer exit or focus loss", async () => {
		const terminal = new RecordingTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(new Text(numberedLines(20).join("\n"), 0, 0), {
			primary: true,
			scrollbar: "auto",
			scrollbarHideDelayMs: 20,
		});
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

	it("jumps to a scrollbar track position and continues dragging from there", async (t) => {
		const terminal = new RecordingTerminal(10, 10);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(new Text(numberedLines(50).join("\n"), 0, 0), {
			primary: true,
			scrollbar: "always",
		});
		tui.setLayoutRoot(scrollView);
		startTui(t, tui);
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
	});

	it("ends a scrollbar drag released over an overlay opened during the drag", async () => {
		const terminal = new VirtualTerminal(30, 10);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(new Text(numberedLines(50).join("\n"), 0, 0), {
			primary: true,
			scrollbar: "always",
		});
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

	it("supports keyboard viewport navigation with four rows of page overlap", async (t) => {
		const terminal = new VirtualTerminal(20, 8);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(numberedLines(12).join("\n"), 0, 0));
		startTui(t, tui);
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
	});

	for (const { mode, bindings, up, down, expectedTop } of [
		{
			mode: "half page",
			bindings: { "tui.altScreen.halfPageUp": "ctrl+u", "tui.altScreen.halfPageDown": "ctrl+d" },
			up: "\x15",
			down: "\x04",
			expectedTop: 15,
		},
		{
			mode: "line",
			bindings: { "tui.altScreen.lineUp": "ctrl+y", "tui.altScreen.lineDown": "ctrl+e" },
			up: "\x19",
			down: "\x05",
			expectedTop: 19,
		},
	] as const) {
		it(`scrolls by ${mode} with custom bindings`, async (t) => {
			const originalKeybindings = getKeybindings();
			setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, bindings));
			t.after(() => setKeybindings(originalKeybindings));

			const terminal = new VirtualTerminal(20, 10);
			const tui = new TuiAltScreen(terminal);
			tui.addChild(new Text(numberedLines(30).join("\n"), 0, 0));
			startTui(t, tui);
			await terminal.waitForRender(tui);
			assert.equal(tui.viewportTop, 20);

			terminal.sendInput(up);
			await terminal.waitForRender(tui);
			assert.equal(tui.viewportTop, expectedTop);

			terminal.sendInput(down);
			await terminal.waitForRender(tui);
			assert.equal(tui.viewportTop, 20);
		});
	}

	it("routes Home and End to the focused component and Ctrl+Home/End to the transcript", async (t) => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(new Text(numberedLines(12).join("\n"), 0, 0), { follow: "end", primary: true });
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
	});

	it("jumps between OSC 133 semantic prompt markers", async (t) => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(
			new Text(
				[1, 2, 3, 4].flatMap((message) => [`${OSC133_ZONE_START}message ${message}`, "detail"]).join("\n"),
				0,
				0,
			),
		);
		startTui(t, tui);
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
	});

	it("stacks flash messages and collapses them as they expire", async (t) => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("one\ntwo\nthree\nfour", 0, 0));
		startTui(t, tui);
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
	});

	it("ignores horizontal trackpad wheel events", async (t) => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(numberedLines(8).join("\n"), 0, 0));
		startTui(t, tui);
		await terminal.waitForRender(tui);

		terminal.sendInput("\x1b[<66;1;1M");
		terminal.sendInput("\x1b[<67;1;1M");
		await terminal.waitForRender(tui);
		assert.strictEqual(tui.viewportTop, 4);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8"],
		);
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
