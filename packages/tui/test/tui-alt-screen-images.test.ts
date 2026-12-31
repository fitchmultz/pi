import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { Box } from "../src/components/box.ts";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Spacer } from "../src/components/spacer.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { onAsyncImageReady, setAsyncImageTranscoder } from "../src/image-encoding.ts";
import { persistKittyImageCache } from "../src/kitty-unicode.ts";
import {
	encodeKitty,
	getCapabilities,
	registerKittyImageMetadata,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setSixelEncoder,
} from "../src/terminal-image.ts";
import { Container } from "../src/tui.ts";
import {
	MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES,
	MAX_CACHED_OFFSCREEN_KITTY_IMAGES,
	TuiAltScreen,
} from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { PNG_1X1, RecordingTerminal, setTerminalEnv, startTui } from "./tui-alt-screen-fixtures.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function directITerm(t: TestContext, version?: string): void {
	setTerminalEnv(t, {
		TERM_PROGRAM: "iTerm.app",
		TERM: "xterm-256color",
		TMUX: undefined,
		LC_TERMINAL_VERSION: undefined,
		TERM_PROGRAM_VERSION: version,
	});
}

for (const version of ["3.5.6", undefined]) {
	await it(`uses native Kitty in fullscreen iTerm2 (version ${version ?? "unspecified"}) and restores inline images on exit`, async (t) => {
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

await it("clears stale iTerm2 image placements when they leave the viewport", async (t) => {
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

await it("crops a Kitty image whose first line is above the viewport", async () => {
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

await it("uses Sixel in fullscreen iTerm2 before 3.5.6 and restores iTerm2 on stop", async (t) => {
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
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes('\x1bP0;1q"1;1;40;36')));
		const stopStart = terminal.events.length;
		tui.stop();
		assert.strictEqual(getCapabilities().images, "iterm2");
		const stopDump = terminal.writesFrom(stopStart);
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
		const shortStopDump = shortTerminal.writesFrom(shortStopStart);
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

await it("draws Sixel last over padded Box reservation rows on TuiMainScreen full and differential renders", async () => {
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

		const firstFrame = terminal.writesFrom();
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
		const diffFrame = terminal.writesFrom(diffStart);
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
		const shortFrame = shortTerminal.writesFrom();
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

await it("crops a Sixel image whose first line is above the viewport and draws it after clearing rows", async () => {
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
		const writes = terminal.writesFrom();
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

await it("crops a Kitty image in a padded, colored box whose first line is above the viewport", async (t) => {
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
	startTui(t, tui);
	await terminal.waitForRender(tui);

	assert.strictEqual(tui.viewportTop, 3);
	assert.ok(
		terminal.events.some(
			(event) => event.type === "write" && event.data.includes("i=11271") && event.data.includes("y=66,h=34,r=1"),
		),
	);
});

await it("crops a Kitty image whose placeholder rows contain text when its first line is above the viewport", async (t) => {
	// Regression test for #11271: borders or side-by-side text on placeholder rows stopped the search.
	const terminal = new RecordingTerminal(20, 3);
	const tui = new TuiAltScreen(terminal);
	const imageId = 11272;
	const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
	registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
	tui.addChild({ render: () => ["before", imageLine, "   | side", "   | side"], invalidate: () => {} });
	tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
	startTui(t, tui);
	await terminal.waitForRender(tui);

	assert.strictEqual(tui.viewportTop, 3);
	assert.ok(
		terminal.events.some(
			(event) => event.type === "write" && event.data.includes("i=11272") && event.data.includes("y=66,h=34,r=1"),
		),
	);
});

await it("evicts offscreen placeholder images through tmux and uploads them again on reentry", (t) => {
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
	startTui(t, tui);
	tui.renderNow();
	for (let i = 1; i < images.length; i++) {
		tui.scrollBy(1);
		tui.renderNow();
	}
	assert.ok(terminal.writesFrom().includes("\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=500,q=2\x1b\x1b\\\x1b\\"));
	const from = terminal.events.length;
	tui.scrollToTop();
	tui.renderNow();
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

await it("uploads and replaces main-screen images even when the placeholder cells stay unchanged", async (t) => {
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

await it("batches removed main-screen placeholder deletions into one tmux passthrough envelope", async (t) => {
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
	assert.ok(deleteEnvelopes[0]?.includes("i=74,q=2"));
	assert.ok(deleteEnvelopes[0]?.includes("i=75,q=2"));
	assert.ok(deleteEnvelopes[0]?.includes("i=76,q=2"));
	tui.stop();
});

for (const protocol of ["kitty", "sixel"] as const) {
	await it(`preserves ${protocol} pixels when only side text changes and repaints intersecting cells`, (t) => {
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
		startTui(t, tui);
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

await it("repaints Sixel when the pixels change at the same anchor and size", (t) => {
	setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
	t.after(resetCapabilitiesCache);
	const terminal = new RecordingTerminal(20, 3);
	const tui = new TuiAltScreen(terminal);
	let pixels = "AAA";
	tui.setLayoutRoot({ render: () => [`\x1bP0;1q"1;1;18;36#0${pixels}\x1b\\`, "", ""], invalidate() {} });
	startTui(t, tui);
	tui.renderNow();
	const from = terminal.events.length;
	pixels = "BBB";
	tui.renderNow();
	const writes = terminal.writesFrom(from);
	assert.ok(writes.includes("#0BBB\x1b\\"));
	assert.ok(!writes.includes("\x1b[2J"));
});

await it("deletes Kitty placements without ED 2 when an inline iTerm2 row changes on a Kitty screen", (t) => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	t.after(resetCapabilitiesCache);
	const terminal = new RecordingTerminal(20, 4);
	const tui = new TuiAltScreen(terminal);
	const kitty = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 1245, moveCursor: false });
	let inlineRow = "\x1b]1337;File=inline=1:AAAA\x07";
	tui.setLayoutRoot({ render: () => [kitty, inlineRow, "", ""], invalidate() {} });
	startTui(t, tui);
	tui.renderNow();
	const from = terminal.events.length;
	inlineRow = "cleared";
	tui.renderNow();
	const writes = terminal.writesFrom(from);
	assert.ok(writes.includes("\x1b_Ga=d,d=a,q=2\x1b\\"), "must clear Kitty placements");
	assert.ok(!writes.includes("\x1b[2J"), "ED 2 would free uploaded Kitty image data");
});

await it("keeps a left scrollbar off rows covered by a Sixel in the right pane", (t) => {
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
	startTui(t, tui);
	tui.renderNow();
	const lines = tui.getScreenLines();
	assert.ok(lines[0]?.includes("\x1bP"));
	assert.doesNotMatch(lines[1] ?? "", /[│┃]/);
	assert.match(lines[2] ?? "", /[│┃]/);
});

await it("keeps the auto scrollbar off whole and clipped Sixel rows after scrolling settles", (t) => {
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
	startTui(t, tui);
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

await it("uses a nearby blank row for the jump button even when Sixel fills the transcript", (t) => {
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
	assert.ok(tui.getScreenLines()[1]?.includes("Jump"));
	assert.ok(tui.getScreenLines()[2]?.includes("leave this whole line intact"));
	tui.scrollBy(3);
	tui.renderNow();
	assert.ok(tui.getScreenLines()[3]?.includes("Jump"));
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

await it("suppresses Sixel while scrolling, then paints the settled viewport once", async (t) => {
	setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
	t.after(resetCapabilitiesCache);
	const terminal = new RecordingTerminal(20, 3);
	const tui = new TuiAltScreen(terminal, false, undefined, { sixelScrollSettleMs: 100 });
	const anchor = '\x1bP0;1q"1;1;18;18#0~~~\x1b\\';
	tui.addChild({ render: () => ["before", ` ${anchor} `, "gap", anchor, "tail", "end"], invalidate() {} });
	startTui(t, tui);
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
	await new Promise<void>((resolve) => {
		process.nextTick(resolve);
	});
	t.mock.timers.tick(16);
	assert.equal(terminal.writesFrom(from).split(anchor).length - 1, 2, "one placement per visible image");
	from = terminal.events.length;
	tui.renderNow();
	assert.ok(!terminal.writesFrom(from).includes("\x1bP"));
});

await it("redraws Kitty images after writes to covered rows", async () => {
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
		const redrawWrites = terminal.writesFrom(eventCount);
		const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
		assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
		assert.ok(placementIndex > redrawWrites.indexOf("changed"));
		assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
	} finally {
		tui?.stop();
		resetCapabilitiesCache();
	}
});

await it("keeps uploaded Kitty images across a full redraw", async () => {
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
		const redrawWrites = terminal.writesFrom(eventCount);
		assert.ok(redrawWrites.includes("\x1b_Ga=p,q=2"));
		assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
		assert.ok(!redrawWrites.includes("\x1b[2J"));
		assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "after"));

		// Without ED 2, shrinking the viewport and content must still clear stale rows below the new frame.
		const shrinkEventCount = terminal.events.length;
		lines = [imageLine, "", "", "new text"];
		terminal.resize(20, 5);
		await terminal.waitForRender(tui);
		const shrinkWrites = terminal.writesFrom(shrinkEventCount);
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

await it("draws Kitty images after clearing the rows they cover", async () => {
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

		const writes = terminal.writesFrom();
		const transmitIndex = writes.indexOf("\x1b_Ga=T");
		assert.ok(transmitIndex > writes.lastIndexOf("\x1b[4;1H\x1b[2K"));
		assert.ok(transmitIndex > writes.indexOf("after"));
	} finally {
		tui?.stop();
		resetCapabilitiesCache();
	}
});

await it("reuses moved Kitty images without dropping HStack siblings", async () => {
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
		const redrawWrites = terminal.writesFrom(eventCount);
		const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
		assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
		assert.ok(placementIndex > redrawWrites.indexOf("changed"));
		assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
		assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "changed"));
		tui.stop();
	} finally {
		resetCapabilitiesCache();
	}
});

await it("retains recently offscreen Kitty images for placement-only reuse", async () => {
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
		const reentryWrites = terminal.writesFrom(eventCount);
		assert.ok(reentryWrites.includes("\x1b_Ga=p,q=2"));
		assert.ok(!reentryWrites.includes("\x1b_Ga=T"));
		assert.ok(!reentryWrites.includes(`\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`));
		tui.stop();
	} finally {
		resetCapabilitiesCache();
	}
});

for (const { quota, widthPx, heightPx, maxImages } of [
	{ quota: "image count", widthPx: 100, heightPx: 50, maxImages: MAX_CACHED_OFFSCREEN_KITTY_IMAGES },
	{
		quota: "decoded raster bytes",
		widthPx: 3840,
		heightPx: 2160,
		maxImages: Math.floor(MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES / (3840 * 2160 * 4)),
	},
]) {
	await it(`evicts offscreen Kitty images when the cache exceeds its ${quota} quota`, (t) => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		t.after(resetCapabilitiesCache);
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		const firstImageId = 500;
		// Exceed the quota by one offscreen image, plus the one visible image.
		const imageLines = Array.from({ length: maxImages + 2 }, (_, index) => {
			const imageId = firstImageId + index;
			registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx, heightPx });
			return encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
		});
		tui.setLayoutRoot(new ScrollView({ render: () => imageLines, invalidate() {} }, { primary: true }));
		startTui(t, tui);
		tui.renderNow();
		for (let index = 1; index < imageLines.length; index++) {
			tui.scrollBy(1);
			tui.renderNow();
		}
		assert.ok(terminal.writesFrom().includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`));

		const from = terminal.events.length;
		tui.scrollToTop();
		tui.renderNow();
		assert.ok(terminal.writesFrom(from).includes("\x1b_Ga=T"));
	});
}

await it("encodes images inside a container that does not expose its rendered layout", async (t) => {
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
			return this.children[0].render(width);
		}
	}
	const opaque = new OpaqueContainer();
	opaque.addChild(new Image("opaque-jpeg", "image/jpeg", { fallbackColor: String }, {}, { widthPx: 1, heightPx: 1 }));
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

await it("defers async image encoding for offscreen images and encodes visible images on demand", async (t) => {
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

await it("renders a deferred duplicate image once scrolled into view after a sibling cached its key", async (t) => {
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
	await new Promise<void>((resolve) => {
		setTimeout(resolve, 30);
	});
	assert.strictEqual(transcodeCalls, 1, "only the visible bottom image should encode");

	// Scrolling to top activates the top duplicate whose key is now already cached in pngEncoding;
	// it must invalidate AND schedule a render so it replaces its placeholder with the Kitty image.
	const eventsBeforeScroll = terminal.events.length;
	tui.scrollToTop();
	tui.renderNow();
	await terminal.waitForRender(tui);
	await new Promise<void>((resolve) => {
		setTimeout(resolve, 30);
	});
	assert.strictEqual(transcodeCalls, 1, "duplicate image must reuse cached PNG without re-encoding");
	const scrollWrites = terminal.writesFrom(eventsBeforeScroll);
	assert.ok(
		scrollWrites.includes("\x1b_G"),
		"scrolled-in duplicate image should render its Kitty upload rather than stay a placeholder",
	);

	tui.stop();
});

await it("defers .kimg disk persistence for offscreen Kitty placeholder images until they become visible", async (t) => {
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
		if (originalXdg === undefined) {
			delete process.env.XDG_CACHE_HOME;
		} else {
			process.env.XDG_CACHE_HOME = originalXdg;
		}
		resetCapabilitiesCache();
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		rmSync(cacheDir, { recursive: true, force: true });
	});

	const container = new Container();

	// Valid 1x1 PNG so Kitty placeholder path is taken without transcoding.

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

await it("activates visible images inside a nested ScrollView without double-rendering", async () => {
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
	for (let i = 0; i < 30; i++) {
		inner.addChild(new Text(`nested ${i}`, 0, 0));
	}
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
		assert.ok(
			encoded.includes("nested-visible"),
			`expected visible nested image to encode, got ${encoded.join(", ")}`,
		);
		assert.ok(
			!encoded.includes("nested-offscreen"),
			`expected offscreen nested image to stay deferred, got ${encoded.join(", ")}`,
		);
	} finally {
		tui.stop();
		setAsyncImageTranscoder(undefined);
		resetCapabilitiesCache();
	}
});

await it("flushDeferredImages encodes offscreen images before stop() prints the final document", async () => {
	const terminal = new VirtualTerminal(80, 10);
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true, kittyPlaceholders: true });
	let transcodeCalls = 0;
	setAsyncImageTranscoder(async () => {
		transcodeCalls++;
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 15);
		});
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
	for (let i = 0; i < 30; i++) {
		doc.addChild(new Text(`row ${i}`, 0, 0));
	}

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
