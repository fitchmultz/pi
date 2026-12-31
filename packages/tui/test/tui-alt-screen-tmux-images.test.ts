import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { Box } from "../src/components/box.ts";
import { Image } from "../src/components/image.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import {
	getCapabilities,
	getCellDimensions,
	isSixelImageLine,
	parseTmuxProbeOutput,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setSixelEncoder,
} from "../src/terminal-image.ts";
import { CURSOR_MARKER } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { PNG_1X1, RecordingTerminal, setTerminalEnv } from "./tui-alt-screen-fixtures.ts";

function useTmuxEnvironment(t: TestContext, pane = "%42"): void {
	setTerminalEnv(t, {
		TMUX: "/tmp/tmux-test/default,1,0",
		TMUX_PANE: pane,
		TERM: "tmux-256color",
		TERM_PROGRAM: undefined,
		GHOSTTY_RESOURCES_DIR: undefined,
		KITTY_WINDOW_ID: undefined,
		ITERM_SESSION_ID: undefined,
		LC_TERMINAL: undefined,
		POCKETMUX: undefined,
	});
	resetCapabilitiesCache();
	t.after(resetCapabilitiesCache);
}

function probeImage(imageId: number, filename: string): Image {
	return new Image(
		PNG_1X1,
		"image/png",
		{ fallbackColor: String },
		{ imageId, maxWidthCells: 4, maxHeightCells: 2, filename },
		{ widthPx: 9, heightPx: 18 },
	);
}

await it("uploads tmux placeholders from a clipped first frame and scrolls them as ordinary rows", async (t) => {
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

await it("retries hidden placeholder uploads on focus with visible-pane passthrough", async (t) => {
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

await it("retries placeholder uploads only for newly attached native clients with tmux passthrough all", async (t) => {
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
	const probe = t.mock.fn(async () => {
		if (activeSnapshot === undefined) {
			throw new Error("tmux probe timed out");
		}
		return activeSnapshot;
	});
	const terminal = new RecordingTerminal(20, 3);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		mouse: false,
		probeTmuxCapabilities: probe,
	});
	tui.start();
	try {
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 1, "seed known clients on start");
		assert.ok(terminal.writesFrom().includes("\x1b[?1004h"));

		activeSnapshot = snapshotOf(originalClient);
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 2, "track attaches before displaying the first image");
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
			const previousQueries = probe.mock.callCount();
			terminal.sendInput("\x1b[O");
			terminal.sendInput("\x1b[I");
			await terminal.waitForRender(tui);
			assert.equal(probe.mock.callCount(), previousQueries + 1, reason);
			const focused = terminal.writesFrom(from);
			assert.equal(focused.split("i=91;AAAA").length - 1, uploads, reason);
			assert.ok(!focused.includes("\x1b[2J"), reason);
		}
	} finally {
		tui.stop({ preserveScreen: true });
	}
	assert.ok(terminal.writesFrom().includes("\x1b[?1004l"));
});

await it("polls for newly attached native clients while pane focus never leaves under allow-passthrough all", async (t) => {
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

await it("flushes synchronized text before Sixel in tmux on first paint and resize, then restores the cursor", (t) => {
	setTerminalEnv(t, { TERM: "tmux-256color" });
	setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
	t.after(resetCapabilitiesCache);
	const terminal = new RecordingTerminal(30, 5);
	const tui = new TuiAltScreen(terminal, true);
	const image = '\x1bP0;1q"1;1;18;36#0AA-BB-CC-DD-EE-FF\x1b\\';
	tui.addChild({ render: () => [image, "", `prompt${CURSOR_MARKER}`], invalidate() {} });
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	for (const width of [30, 40]) {
		const from = terminal.events.length;
		if (width !== terminal.columns) {
			terminal.resize(width, 5);
		}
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

await it("refreshes cached image dimensions on resize and same-grid tmux focus changes", (t) => {
	setTerminalEnv(t, { TMUX: "/tmp/tmux-test/default,1,0" });
	const originalCellDimensions = getCellDimensions();
	setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
	setCellDimensions({ widthPx: 8, heightPx: 20 });
	setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0~~~\x1b\\`);
	t.after(() => {
		resetCapabilitiesCache();
		setCellDimensions(originalCellDimensions);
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

await it("re-probes tmux client capabilities on FOCUS_IN, switches away from Sixel to Ghostty Kitty placeholders, and invalidates image cache", async (t) => {
	useTmuxEnvironment(t);
	setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
	t.after(() => setSixelEncoder(undefined));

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
	tui.addChild(probeImage(101, "install-plan.png"));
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

await it("re-probes tmux client capabilities on resize and transitions detached panes to Ghostty placeholders", async (t) => {
	useTmuxEnvironment(t, "%2");
	setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
	t.after(() => setSixelEncoder(undefined));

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
	tui.addChild(probeImage(102, "reboot.png"));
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

await it("tracks same-size tmux client attach/detach across sixel, null, and kitty without FOCUS_IN or resize", async (t) => {
	useTmuxEnvironment(t);
	setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => setSixelEncoder(undefined));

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
	tui.addChild(probeImage(103, "same-size.png"));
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
});

await it("serializes in-flight tmux polls with FOCUS_IN and resize so stale snapshots never revert to Sixel", async (t) => {
	useTmuxEnvironment(t);
	setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => setSixelEncoder(undefined));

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
	const { promise: deferredPoll, resolve: resolveDeferredPoll } =
		Promise.withResolvers<ReturnType<typeof parseTmuxProbeOutput>>();
	const terminal = new RecordingTerminal(40, 6);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		mouse: false,
		sixelScrollSettleMs: 0,
		probeTmuxCapabilities: () => {
			probeCalls++;
			// Call 1: sync startup seed (iTerm2 Sixel).
			if (probeCalls === 1) {
				return iTermSixel;
			}
			// Call 2: in-flight poll that captured old Sixel state before Ghostty attached.
			if (probeCalls === 2) {
				return deferredPoll;
			}
			// Call 3+: coalesced follow-up refresh observes Ghostty.
			return ghostty;
		},
	});
	tui.addChild(probeImage(104, "race.png"));
	tui.start();
	try {
		await terminal.waitForRender(tui);
		assert.strictEqual(getCapabilities().images, "sixel");
		assert.equal(probeCalls, 1);

		// Start an in-flight poll that will return the stale iTerm2 Sixel snapshot.
		t.mock.timers.tick(2000);
		await Promise.resolve();
		assert.equal(probeCalls, 2, "poll started in background");

		// While poll #2 is in flight, Ghostty attaches and fires both FOCUS_IN and resize.
		const beforeResizeFrame = terminal.events.length;
		terminal.sendInput("\x1b[I");
		terminal.resize(48, 8);
		assert.equal(probeCalls, 2, "focus and resize coalesce behind the in-flight poll without launching a duplicate");
		// Let the resize frame paint BEFORE resolving either snapshot: SIXEL must be suppressed while probe is pending.
		await terminal.waitForRender(tui);
		const duringPendingOut = terminal.writesFrom(beforeResizeFrame);
		assert.ok(!isSixelImageLine(duringPendingOut), "resize frame must not repaint SIXEL while probe is pending");

		// Now resolve the stale poll with the old iTerm2 Sixel snapshot: it must be dropped and followed by Ghostty.
		const beforeResolve = terminal.events.length;
		resolveDeferredPoll(iTermSixel);
		await terminal.waitForRender(tui);
		const afterOut = terminal.writesFrom(beforeResolve);
		assert.equal(probeCalls, 3, "exactly one coalesced follow-up refresh ran");
		assert.strictEqual(getCapabilities().images, "kitty", "stale Sixel snapshot must not overwrite Ghostty");
		assert.strictEqual(getCapabilities().kittyPlaceholders, true);
		assert.ok(!isSixelImageLine(afterOut), "must never emit Sixel DCS after stale poll resolves");
		assert.ok(afterOut.includes("\u{10eeee}"), "must render Ghostty Kitty Unicode placeholders");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

await it("consumes async startup probeTmuxCapabilities snapshots and handles startup rejections safely", async (t) => {
	useTmuxEnvironment(t);

	const ghostty = parseTmuxProbeOutput(
		[
			"PANE\t$26\t1\t9x18\tall",
			"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
		].join("\n"),
	);

	let startupCalls = 0;
	const { promise: startupPromise, resolve: resolveStartup } =
		Promise.withResolvers<ReturnType<typeof parseTmuxProbeOutput>>();
	const terminal = new RecordingTerminal(40, 6);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		mouse: false,
		probeTmuxCapabilities: () => {
			startupCalls++;
			return startupPromise;
		},
	});
	tui.addChild(probeImage(105, "async-start.png"));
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

await it("keeps SIXEL suppressed across a failed resize probe until a subsequent retry succeeds", async (t) => {
	useTmuxEnvironment(t);
	setSixelEncoder(({ widthPx, heightPx }) => `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#0~~~\x1b\\`);
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => setSixelEncoder(undefined));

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
			if (probeCalls === 1) {
				return iTermSixel;
			}
			if (probeCalls === 2) {
				return Promise.reject(new Error("tmux timed out"));
			}
			return Promise.resolve(iTermSixel);
		},
	});
	tui.addChild(probeImage(106, "retry.png"));
	tui.start();
	try {
		await terminal.waitForRender(tui);
		assert.ok(isSixelImageLine(terminal.writesFrom()), "starts on Sixel");

		// Resize triggers a probe that times out: SIXEL must stay suppressed (text fallback only).
		const beforeResize = terminal.events.length;
		terminal.resize(46, 7);
		await terminal.waitForRender(tui);
		assert.equal(probeCalls, 2);
		assert.ok(!isSixelImageLine(terminal.writesFrom(beforeResize)), "failed resize probe must keep SIXEL suppressed");

		// Subsequent poll succeeds confirming client still supports SIXEL -> SIXEL repaints cleanly.
		const beforeRetry = terminal.events.length;
		t.mock.timers.tick(2000);
		await terminal.waitForRender(tui);
		assert.equal(probeCalls, 3);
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
			if (stopProbeCalls === 1) {
				return iTermSixel;
			}
			return Promise.reject(new Error("tmux timed out"));
		},
	});
	const stopBox = new Box(1, 1, (s) => `\x1b[48;5;236m${s}\x1b[0m`);
	stopBox.addChild(probeImage(107, "stop-fallback.png"));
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
			if (overlayProbeCalls === 1) {
				return iTermSixel;
			}
			return Promise.reject(new Error("tmux timed out"));
		},
	});
	overlayTui.addChild(new Text("side-text\nside-text\nside-text\nside-text", 0, 0));
	overlayTui.showOverlay(probeImage(108, "overlay.png"), { row: 1, col: 14, width: 12 });
	overlayTui.start();
	try {
		await overlayTerminal.waitForRender(overlayTui);
		overlayTerminal.resize(42, 6);
		await overlayTerminal.waitForRender(overlayTui);
		const row1 = stripTerminalSequences(overlayTui.getScreenLines()[1] ?? "");
		assert.ok(!isSixelImageLine(overlayTui.getScreenLines()[1] ?? ""), "deferred overlay emits no SIXEL");
		assert.ok(row1.startsWith("side-text"), `expected transcript text beside overlay, got ${JSON.stringify(row1)}`);
		assert.strictEqual(
			row1.indexOf("[Image]"),
			14,
			`expected [Image] at overlay col 14, got ${JSON.stringify(row1)}`,
		);
	} finally {
		overlayTui.stop({ preserveScreen: true });
	}
});

await it("does not start a 2s tmux poll timer in idle text-only panes and pauses polling on FOCUS_OUT", async (t) => {
	useTmuxEnvironment(t);
	t.mock.timers.enable({ apis: ["setInterval"] });
	const setIntervalSpy = t.mock.method(globalThis, "setInterval");

	let ghostty = parseTmuxProbeOutput(
		[
			"PANE\t$26\t1\t9x18\tall",
			"CLIENT\t$26\txterm-ghostty\tghostty 1.4.0\t256,hyperlinks,RGB\tattached,focused,UTF-8\t/dev/ttys002\t200",
		].join("\n"),
	);
	const probe = t.mock.fn(() => ghostty);
	const terminal = new RecordingTerminal(40, 6);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		mouse: false,
		probeTmuxCapabilities: probe,
	});
	tui.addChild(new Text("plain text only", 0, 0));
	tui.start();
	try {
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 1, "runs one initial startup probe");
		assert.strictEqual(setIntervalSpy.mock.callCount(), 0, "does not create poll timer without images");

		// Idle ticks in a text-only pane must never spawn tmux probes.
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), 1, "does not poll while idle with no images");

		// FOCUS_IN and resize still re-probe immediately on demand.
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 2, "FOCUS_IN still re-probes on demand");
		terminal.resize(44, 6);
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 3, "resize still re-probes on demand");
		assert.strictEqual(setIntervalSpy.mock.callCount(), 0, "still no poll timer without images");

		// Adding an image re-probes JIT and activates polling while focused.
		const image = probeImage(109, "late.png");
		tui.addChild(image);
		tui.requestRender();
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 4, "JIT re-probe fires when first image appears");
		assert.strictEqual(setIntervalSpy.mock.callCount(), 1, "poll timer starts once an image is active");

		// PIF-381: retained uploads alone must not keep a text-only pane polling.
		assert.ok(terminal.writesFrom().includes("i=109;"));
		tui.removeChild(image);
		tui.requestRender();
		await terminal.waitForRender(tui);
		const hidden = probe.mock.callCount();
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), hidden, "no polls for cached offscreen uploads");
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
		assert.equal(probe.mock.callCount(), hidden + 1, "rechecks the client when the image reappears");
		assert.ok(terminal.writesFrom(from).includes("i=109;"), "re-uploads to the replacement client");

		// FOCUS_OUT pauses the poll timer until focus returns.
		terminal.sendInput("\x1b[O");
		const callsAfterBlur = probe.mock.callCount();
		t.mock.timers.tick(6_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), callsAfterBlur, "does not poll while unfocused");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

await it("stops 2s tmux polling in detached, background-window, or unfocused unknown-focus panes and resumes on focus, resize, or input", async (t) => {
	useTmuxEnvironment(t);
	t.mock.timers.enable({ apis: ["setInterval"] });
	const setIntervalSpy = t.mock.method(globalThis, "setInterval");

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
	const probe = t.mock.fn(() => activeSnapshot);
	const terminal = new RecordingTerminal(40, 6);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		mouse: false,
		probeTmuxCapabilities: probe,
	});
	tui.addChild(probeImage(110, "detached.png"));
	tui.start();
	try {
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 1, "runs initial startup probe");
		assert.strictEqual(setIntervalSpy.mock.callCount(), 0, "does not create 2s poll timer when detached");

		// Detached pane with active image and unknown focus must never poll every 2s.
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), 1, "does not poll while detached with unknown focus");

		// A burst of synthetic input while still detached (e.g. tmux send-keys) triggers at most one probe.
		terminal.sendInput("h");
		terminal.sendInput("e");
		terminal.sendInput("l");
		terminal.sendInput("l");
		terminal.sendInput("o");
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), 2, "rate-limits detached input bursts to a single probe");
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), 2, "stays paused after detached input probe confirms 0 clients");

		// Attaching and focusing via FOCUS_IN resumes immediately and switches to Kitty placeholders.
		activeSnapshot = ghosttyActive;
		const beforeFocus = terminal.events.length;
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), 3, "FOCUS_IN re-probes immediately");
		assert.strictEqual(getCapabilities().images, "kitty");
		assert.ok(terminal.writesFrom(beforeFocus).includes("\u{10eeee}"), "renders Ghostty placeholders on focus");
		assert.strictEqual(setIntervalSpy.mock.callCount(), 1, "starts poll timer once active client attaches");

		// Detaching without FOCUS_OUT (e.g. focus-events off): next poll observes 0 display clients and stops polling.
		activeSnapshot = controlModeOnly;
		t.mock.timers.tick(2_000);
		await terminal.waitForRender(tui);
		const callsAfterDetach = probe.mock.callCount();
		assert.strictEqual(getCapabilities().images, null, "drops Kitty capabilities when only control-mode remains");
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), callsAfterDetach, "stops polling after observing no display clients");

		// Reattaching at the same grid size without FOCUS_IN wakes on first user input.
		activeSnapshot = ghosttyActive;
		const beforeInput = terminal.events.length;
		terminal.sendInput("a");
		await terminal.waitForRender(tui);
		assert.equal(probe.mock.callCount(), callsAfterDetach + 1, "wakes and re-probes on first user input");
		assert.strictEqual(getCapabilities().images, "kitty", "restores Kitty placeholders on input wakeup");
		assert.ok(terminal.writesFrom(beforeInput).includes("\u{10eeee}"), "renders Kitty placeholders on input wakeup");

		// Background window (window_active_clients === 0) pauses polling even while another window has a focused client.
		activeSnapshot = backgroundWindow;
		const callsBeforeBg = probe.mock.callCount();
		t.mock.timers.tick(2_000);
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), callsBeforeBg + 1, "observes hidden window on poll");
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), callsBeforeBg + 1, "pauses polling while pane window has no active clients");

		// Inactive split pane (pane_active === 0) also pauses polling even while window has an active client.
		activeSnapshot = inactiveSplitPane;
		terminal.sendInput("\x1b[I");
		await Promise.resolve();
		await Promise.resolve();
		const callsAfterInactiveSplit = probe.mock.callCount();
		assert.strictEqual(callsAfterInactiveSplit, callsBeforeBg + 2, "FOCUS_IN re-probes after background pause");
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), callsAfterInactiveSplit, "pauses polling while pane is an inactive split");

		// FOCUS_IN after pause still re-probes even though terminalFocusState was previously focused.
		activeSnapshot = unfocusedOuterClient;
		terminal.sendInput("\x1b[I");
		await Promise.resolve();
		await Promise.resolve();
		const callsAfterUnfocusedClient = probe.mock.callCount();
		assert.strictEqual(
			callsAfterUnfocusedClient,
			callsAfterInactiveSplit + 1,
			"FOCUS_IN re-probes after split pause",
		);
		t.mock.timers.tick(10_000);
		await Promise.resolve();
		assert.equal(
			probe.mock.callCount(),
			callsAfterUnfocusedClient,
			"pauses polling when attached display client is unfocused",
		);

		// Resize wakes immediately and resumes polling once active client returns.
		activeSnapshot = ghosttyActive;
		terminal.resize(48, 8);
		await terminal.waitForRender(tui);
		const callsAfterResize = probe.mock.callCount();
		assert.strictEqual(callsAfterResize, callsAfterUnfocusedClient + 1, "resize re-probes immediately");
		t.mock.timers.tick(2_000);
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(probe.mock.callCount(), callsAfterResize + 1, "polling resumes once active client is present");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

await it("keeps 2s tmux polling enabled if startup seed probe fails before confirming an inactive pane", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	useTmuxEnvironment(t, "%99");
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
			if (probeCalls === 1) {
				throw new Error("transient startup probe timeout");
			}
			return ghosttyActive;
		},
	});
	tui.addChild(probeImage(111, "x.png"));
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
		assert.equal(probeCalls, callsAfterFailedSeed + 1, "failed seed must not disable polling");
	} finally {
		tui.stop({ preserveScreen: true });
	}
});
