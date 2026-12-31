import assert from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Image, setImageTranscoder } from "../src/components/image.ts";
import {
	createImageContentKey,
	flushPendingImageEncodings,
	hasPendingImageEncodings,
	MAX_ENCODED_IMAGE_CHARS,
	MAX_ENCODED_IMAGE_ENTRIES,
	onAsyncImageReady,
	pngEncoding,
	setAsyncImageTranscoder,
	setAsyncSixelEncoder,
} from "../src/image-encoding.ts";
import { withDeferredScrollLayout } from "../src/image-visibility.ts";
import {
	type CachedKittyImage,
	deleteKittyUnicodeImage,
	deleteKittyUnicodeImages,
	encodeKittyUnicodeUpload,
	MAX_TMUX_PASSTHROUGH_BYTES,
	prepareKittyUnicodeUploads,
	registerKittyUnicodeImage,
	renderKittyUnicodePlaceholderLines,
} from "../src/kitty-unicode.ts";
import {
	allocateImageId,
	cropKittyImageLine,
	cropSixelImageLine,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	encodeITerm2,
	encodeKitty,
	getImageLineExtent,
	getKittyImageMetadata,
	getKittyImagePlacement,
	getKittyImagePlacementRows,
	getSixelImageMetadata,
	isImageLine,
	registerKittyImageMetadata,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setSixelEncoder,
} from "../src/terminal-image.ts";
import { compositeTuiLine } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const DEFAULT_CELL = { widthPx: 9, heightPx: 18 } as const;

await describe("iTerm2 and Kitty image encoding", async () => {
	afterEach(() => {
		resetCapabilitiesCache();
		setCellDimensions(DEFAULT_CELL);
	});

	await it("includes decoded payload size in OSC 1337 iTerm2 metadata", () => {
		const sequence = encodeITerm2("AAAA", { width: 2, height: "auto" });
		assert.strictEqual(sequence, "\x1b]1337;File=inline=1;size=3;width=2;height=auto:AAAA\x07");
	});

	// #12548: Konsole parses keys as signed 32-bit integers and reads larger IDs as 0.
	await it("allocates Kitty image IDs that fit a signed 32-bit integer", (t) => {
		t.mock.method(Math, "random", () => 0.999999999999);
		assert.strictEqual(allocateImageId(), 0x7fffffff);
		t.mock.method(Math, "random", () => 0);
		assert.strictEqual(allocateImageId(), 1);
	});

	await it("encodes Kitty cursor movement, explicit placement rows, and reply-suppressed delete commands", () => {
		const seq = encodeKitty("AAAA", { columns: 2, rows: 3, moveCursor: false });
		assert.ok(seq.startsWith("\x1b_Ga=T,f=100,q=2,C=1,c=2,r=3;"));
		assert.strictEqual(getKittyImagePlacementRows(seq), 3);

		assert.strictEqual(deleteKittyImage(42), "\x1b_Ga=d,d=I,i=42,q=2\x1b\\");
		assert.strictEqual(deleteAllKittyImages(), "\x1b_Ga=d,d=A,q=2\x1b\\");
		assert.strictEqual(deleteAllKittyPlacements(), "\x1b_Ga=d,d=a,q=2\x1b\\");
	});

	await it("batches Kitty Unicode upload chunks and deletions into bounded tmux passthrough envelopes", () => {
		const first = "A".repeat(4096);
		const second = "B".repeat(4096);
		assert.equal(
			encodeKittyUnicodeUpload(`${first}${second}CCCC`, 42, 7, 2, true),
			`\x1bPtmux;\x1b\x1b_Ga=T,U=1,f=100,q=2,c=7,r=2,i=42,m=1;${first}\x1b\x1b\\\x1b\x1b_Gq=2,m=1;${second}\x1b\x1b\\\x1b\x1b_Gq=2,m=0;CCCC\x1b\x1b\\\x1b\\`,
		);

		const largeBase64 = "A".repeat(MAX_TMUX_PASSTHROUGH_BYTES + 16_384);
		const envelopes = encodeKittyUnicodeUpload(largeBase64, 42, 7, 2, true).split("\x1bPtmux;").slice(1);
		assert.equal(envelopes.length, 2);
		for (const envelope of envelopes) {
			assert.ok(envelope.endsWith("\x1b\\"), "every envelope ends with DCS ST");
			const body = envelope.slice(0, -2);
			assert.ok("tmux;".length + body.length <= MAX_TMUX_PASSTHROUGH_BYTES, "envelope stays within tmux DCS cap");
			assert.ok(body.startsWith("\x1b\x1b_G") && body.endsWith("\x1b\x1b\\"), "split falls on complete APC chunk");
		}

		assert.equal(
			encodeKitty(`${first}CCCC`, { columns: 2, rows: 2, imageId: 7, moveCursor: false }),
			`\x1b_Ga=T,f=100,q=2,C=1,c=2,r=2,i=7,m=1;${first}\x1b\\\x1b_Gq=2,m=0;CCCC\x1b\\`,
		);
		assert.equal(
			encodeKittyUnicodeUpload("AAAA", 42, 3, 2, false),
			"\x1b_Ga=T,U=1,f=100,q=2,c=3,r=2,i=42;AAAA\x1b\\",
		);
		assert.equal(deleteKittyUnicodeImage(42, true), "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=42,q=2\x1b\x1b\\\x1b\\");
		assert.equal(
			deleteKittyUnicodeImages([42, 43], true),
			"\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=42,q=2\x1b\x1b\\\x1b\x1b_Ga=d,d=I,i=43,q=2\x1b\x1b\\\x1b\\",
		);
		assert.equal(
			deleteKittyUnicodeImages([42, 43], false),
			"\x1b_Ga=d,d=I,i=42,q=2\x1b\\\x1b_Ga=d,d=I,i=43,q=2\x1b\\",
		);
	});

	await it("keeps image coordinates in each sliced cell, including the high byte of a 32-bit ID", () => {
		const cell = "\u{10eeee}";
		for (const [id, high] of [
			[0x123456, "\u0305"],
			[0x02123456, "\u030e"],
		] as const) {
			const rows = renderKittyUnicodePlaceholderLines(id, 3, 2);
			assert.equal(rows.length, 2);
			const row1 = rows[1];
			assert.equal(
				row1,
				`\x1b[38;2;18;52;86m${cell}\u030d\u0305${high}${cell}\u030d\u030d${high}${cell}\u030d\u030e${high}\x1b[39m`,
			);
			assert.equal(visibleWidth(row1), 3);
			assert.ok(!isImageLine(row1));
			const overlay = compositeTuiLine(row1, "X", 1, 1, 3);
			assert.equal(stripTerminalSequences(overlay), `${cell}\u030d\u0305${high}X${cell}\u030d\u030e${high}`);
		}
		const clipped = renderKittyUnicodePlaceholderLines(42, 300, 300);
		assert.equal(clipped.length, 297);
		const lastClipped = clipped[296];
		assert.equal(visibleWidth(lastClipped), 297);
		assert.ok(lastClipped.endsWith(`${cell}\u{1d244}\u{1d244}\u0305\x1b[39m`));
	});

	await it("can upload an older, still-mounted Image after rendering 257 images", () => {
		setCapabilities({ images: "kitty", kittyPlaceholders: true, trueColor: true, hyperlinks: true });
		const images = Array.from(
			{ length: 257 },
			(_, index) =>
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: (value) => value },
					{ imageId: index + 1, maxWidthCells: 1 },
					{ widthPx: 9, heightPx: 18 },
				),
		);
		for (const image of images) {
			image.render(20);
		}
		const firstImage = images[0];
		assert.ok(prepareKittyUnicodeUploads(firstImage.render(20), new Map(), new Set()).includes("i=1;AAAA"));
	});

	await it("builds uploads only on demand and allows dropped owners to be collected, including reused IDs", async () => {
		const lines = renderKittyUnicodePlaceholderLines(42, 1, 1);
		const uploaded = new Map<number, CachedKittyImage>();
		const draw = () => prepareKittyUnicodeUploads(lines, uploaded, new Set());
		const owners: object[] = [{}, {}];
		let builds = 0;
		const build = () => String(++builds);
		registerKittyUnicodeImage(owners[0], 42, build, 4, false);
		assert.equal(builds, 0);
		assert.equal(draw(), "1");
		assert.equal(draw(), "");
		assert.equal(builds, 1);
		registerKittyUnicodeImage(owners[1], 42, build, 4, false);
		owners.shift();
		setFlagsFromString("--expose-gc");
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		runInNewContext("gc()");
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		assert.equal(draw(), "2", "collecting the old owner must not unregister its replacement");
		owners.pop();
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		runInNewContext("gc()");
		uploaded.clear();
		assert.equal(draw(), "", "a screen cannot resurrect a discarded owner's image payload");
	});

	await it("respects renderImage cursor movement, metadata, cropping, placement-only commands, and maxHeightCells", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });

		const defaultCursor = renderImage("AAAA", { widthPx: 20, heightPx: 20 }, { maxWidthCells: 2 });
		assert.ok(defaultCursor);
		assert.ok(!defaultCursor.sequence.includes(",C=1,"));
		assert.strictEqual(defaultCursor.rows, 2);

		const noCursor = renderImage("AAAA", { widthPx: 20, heightPx: 20 }, { maxWidthCells: 2, moveCursor: false });
		assert.ok(noCursor);
		assert.ok(noCursor.sequence.includes(",C=1,"));
		assert.strictEqual(noCursor.rows, 2);

		const rendered = renderImage(
			"AAAA",
			{ widthPx: 100, heightPx: 100 },
			{ maxWidthCells: 3, imageId: 42, moveCursor: false },
		);
		assert.ok(rendered);
		assert.deepStrictEqual(getKittyImageMetadata(rendered.sequence), {
			imageId: 42,
			columns: 3,
			rows: 3,
			widthPx: 100,
			heightPx: 100,
		});
		assert.ok(cropKittyImageLine(rendered.sequence, 2, 1).includes("y=66,h=34,r=1"));

		registerKittyImageMetadata({ imageId: 42, columns: 3, rows: 3, widthPx: 100, heightPx: 100 });
		const transmission = encodeKitty("A".repeat(8192), { columns: 3, rows: 3, imageId: 42, moveCursor: false });
		const line = `left ${cropKittyImageLine(transmission, 2, 1)} right`;
		const placement = getKittyImagePlacement(line);
		assert.ok(placement);
		assert.strictEqual(getKittyImagePlacementRows(line), 1);
		assert.strictEqual(placement.transmissionBytes, line.length - "left ".length - " right".length);
		assert.strictEqual(placement.estimatedDecodedBytes, 100 * 100 * 4);
		assert.strictEqual(placement.rows, 1);
		assert.strictEqual(placement.sequence, "\x1b_Ga=p,q=2,C=1,c=3,i=42,y=66,h=34,r=1\x1b\\");
		assert.strictEqual(placement.replacementLine, `left ${placement.sequence} right`);
		assert.ok(!placement.replacementLine.includes("AAAA"));

		const limited = renderImage("AAAA", { widthPx: 10, heightPx: 100 }, { maxWidthCells: 10, maxHeightCells: 5 });
		assert.ok(limited);
		assert.strictEqual(limited.rows, 5);
		assert.ok(limited.sequence.includes(",c=1,r=5"));
	});

	await it("caps Image height to a square pixel box, pads Kitty rows, and truncates long fallback lines", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 20 });
		const tall = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 10 },
			{ widthPx: 10, heightPx: 100 },
		);
		const tallLines = tall.render(12);
		assert.strictEqual(tallLines.length, 5);
		assert.ok((tallLines[0] ?? "").includes(",c=1,r=5"));

		setCellDimensions({ widthPx: 10, heightPx: 10 });
		const square = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 2 },
			{ widthPx: 20, heightPx: 20 },
		);
		const squareLines = square.render(4);
		const imageId = square.getImageId();
		assert.ok(imageId !== undefined);
		const firstSquare = squareLines[0] ?? "";
		assert.ok(
			firstSquare.startsWith("\x1b_G") && firstSquare.includes(",C=1,") && firstSquare.includes(`,i=${imageId}`),
		);
		assert.ok(firstSquare.endsWith("\x1b\\"));
		assert.deepStrictEqual(squareLines.slice(1), [""]);

		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		const longPath = join(homedir(), "images", `${"generated-image-with-a-very-long-absolute-path".repeat(4)}.png`);
		const fallback = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => `\x1b[33m${value}\x1b[0m` },
			{ filename: longPath },
			{ widthPx: 1280, heightPx: 720 },
		).render(40);
		assert.strictEqual(fallback.length, 1);
		const fallbackLine = fallback[0] ?? "";
		assert.ok(visibleWidth(fallbackLine) <= 40);
		assert.ok(fallbackLine.includes("...") && fallbackLine.includes("~"));
	});
});

// #8938: reduce Kitty placement distortion without shrinking iTerm2 reservations.
await describe("image cell sizing", async () => {
	afterEach(() => {
		resetCapabilitiesCache();
		setCellDimensions(DEFAULT_CELL);
	});

	await describe("Kitty", async () => {
		beforeEach(() => {
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		});

		await it("reserves at least one row for thin images and keeps ceiling when rounding down distorts", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const thin = renderImage("AAAA", { widthPx: 1200, heightPx: 12 }, { maxWidthCells: 60 });
			assert.ok(thin);
			assert.strictEqual(thin.rows, 1);
			assert.ok(thin.sequence.includes(",c=60,r=1;"));

			setCellDimensions({ widthPx: 15, heightPx: 28 });
			const ceil = renderImage("AAAA", { widthPx: 615, heightPx: 86 }, { maxWidthCells: 60 });
			assert.ok(ceil);
			assert.strictEqual(ceil.rows, 5);
			assert.ok(ceil.sequence.includes(",c=60,r=5;"));

			setCellDimensions({ widthPx: 1, heightPx: 1 });
			for (const [widthPx, columns] of [
				[1, 1],
				[140, 1],
				[149, 2],
			] as const) {
				const result = renderImage("AAAA", { widthPx, heightPx: 1000 }, { maxWidthCells: 30, maxHeightCells: 10 });
				assert.ok(result);
				assert.strictEqual(result.columns, columns);
				assert.strictEqual(result.rows, 10);
				assert.ok(result.sequence.includes(`,c=${columns},r=10;`));
			}
		});

		await it("keeps Kitty placement, reserved lines, and cropping metadata consistent across width changes", () => {
			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 60, imageId: 8938 },
				{ widthPx: 615, heightPx: 86 },
			);
			const lines = image.render(62);
			assert.strictEqual(lines.length, 4);
			assert.deepStrictEqual(lines.slice(1), ["", "", ""]);
			const line0 = lines[0] ?? "";
			assert.ok(line0.includes(",c=60,r=4,i=8938;"));
			assert.deepStrictEqual(getKittyImageMetadata(line0), {
				imageId: 8938,
				columns: 60,
				rows: 4,
				widthPx: 615,
				heightPx: 86,
			});
			assert.strictEqual(
				getKittyImagePlacement(cropKittyImageLine(line0, 1, 2))?.sequence,
				"\x1b_Ga=p,q=2,C=1,c=60,i=8938,y=21,h=44,r=2\x1b\\",
			);

			const narrowerLines = image.render(32);
			const narrow0 = narrowerLines[0] ?? "";
			assert.strictEqual(narrowerLines.length, 2);
			assert.ok(narrow0.includes(",c=30,r=2,i=8938;"));
			assert.strictEqual(getKittyImageMetadata(narrow0)?.rows, 2);
		});

		await it("keeps height-limited Kitty columns, reservations, and crop metadata consistent", () => {
			setCellDimensions({ widthPx: 14, heightPx: 28 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 30, imageId: 8938 },
				{ widthPx: 400, heightPx: 900 },
			);
			const lines = image.render(32);
			const line0 = lines[0] ?? "";
			assert.strictEqual(lines.length, 15);
			assert.ok(line0.includes(",c=13,r=15,i=8938;"));
			assert.deepStrictEqual(getKittyImageMetadata(line0), {
				imageId: 8938,
				columns: 13,
				rows: 15,
				widthPx: 400,
				heightPx: 900,
			});
			assert.strictEqual(
				getKittyImagePlacement(cropKittyImageLine(line0, 1, 2))?.sequence,
				"\x1b_Ga=p,q=2,C=1,c=13,i=8938,y=60,h=120,r=2\x1b\\",
			);
			const narrowerLines = image.render(22);
			assert.strictEqual(narrowerLines.length, 10);
			assert.ok((narrowerLines[0] ?? "").includes(",c=9,r=10,i=8938;"));
		});
	});

	await describe("iTerm2", async () => {
		beforeEach(() => {
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		});

		await it("keeps iTerm2 ceiling width when height-limited and ceiling-based reserved lines", () => {
			setCellDimensions({ widthPx: 14, heightPx: 28 });
			const result = renderImage("AAAA", { widthPx: 400, heightPx: 900 }, { maxWidthCells: 30, maxHeightCells: 15 });
			assert.ok(result);
			assert.strictEqual(result.columns, 14);
			assert.strictEqual(result.rows, 15);
			assert.strictEqual(result.sequence, "\x1b]1337;File=inline=1;size=3;width=14;height=auto:AAAA\x07");

			setCellDimensions({ widthPx: 9, heightPx: 18 });
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 60 },
				{ widthPx: 615, heightPx: 86 },
			);
			assert.deepStrictEqual(image.render(62), [
				"",
				"",
				"",
				"",
				"\x1b[4A\x1b]1337;File=inline=1;size=3;width=60;height=auto:AAAA\x07",
			]);
		});
	});
});

// Kitty only accepts PNG (f=100); non-PNG images must be transcoded (#10292)
await describe("Image transcoding", async () => {
	const jpeg = Buffer.from("jpeg").toString("base64");
	const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000280000000a", "hex").toString("base64");
	let calls: string[] = [];
	const render = (data: string, mimeType: string) =>
		new Image(data, mimeType, { fallbackColor: (value) => value }, {}, { widthPx: 20, heightPx: 20 }).render(20);
	const transcode = (data: string) => {
		calls.push(data);
		return data === jpeg ? png : null;
	};

	beforeEach(() => {
		calls = [];
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
	});

	afterEach(() => {
		setImageTranscoder(undefined);
		resetCapabilitiesCache();
		setCellDimensions(DEFAULT_CELL);
	});

	await it("sends converted PNG data sized from the PNG and falls back until a working transcoder is registered", () => {
		const image = new Image(jpeg, "image/jpeg", { fallbackColor: (value) => value });
		assert.match(image.render(80)[0] ?? "", /^\[Image: \[image\/jpeg\]/);
		setImageTranscoder(() => null);
		image.invalidate();
		assert.match(image.render(80)[0] ?? "", /^\[Image: \[image\/jpeg\]/);

		setImageTranscoder(transcode);
		image.invalidate();
		assert.ok((image.render(80)[0] ?? "").includes("\x1b_G"));

		const lines = render(jpeg, "image/jpeg");
		const first = lines[0] ?? "";
		assert.ok(first.includes("f=100") && first.includes(`;${png}\x1b\\`));
		assert.strictEqual(lines.length, 5);
	});

	await it("reuses conversion across components at the same pixel box and re-encodes at another size", () => {
		setImageTranscoder(transcode);
		const image = new Image(
			jpeg,
			"image/jpeg",
			{ fallbackColor: (value) => value },
			{},
			{ widthPx: 20, heightPx: 20 },
		);
		image.render(20);
		render(jpeg, "image/jpeg");
		for (let i = 0; i < MAX_ENCODED_IMAGE_ENTRIES + 1; i++) {
			render(`other-${i}`, "image/jpeg");
		}
		image.invalidate();
		image.render(20);
		assert.strictEqual(calls.filter((data) => data === jpeg).length, 1);
		image.render(40);
		assert.strictEqual(calls.filter((data) => data === jpeg).length, 2);
	});

	await it("does not convert PNG data or iTerm2 output", () => {
		setImageTranscoder(transcode);
		assert.ok((render(png, "image/png")[0] ?? "").includes(`;${png}\x1b\\`));
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		assert.ok((render(jpeg, "image/jpeg").at(-1) ?? "").endsWith(`:${jpeg}\x07`));
		assert.deepStrictEqual(calls, []);
	});

	await it("evicts shared PNG cache entries when cumulative result size exceeds MAX_ENCODED_IMAGE_CHARS", () => {
		const resultCharsPerEntry = Math.ceil(MAX_ENCODED_IMAGE_CHARS / 3);
		const largeResult = "B".repeat(resultCharsPerEntry);
		let transcodeCount = 0;
		setImageTranscoder((data) => {
			transcodeCount++;
			return data.startsWith("large-") ? largeResult : null;
		});

		render("large-0", "image/jpeg");
		render("large-0", "image/jpeg");
		assert.strictEqual(transcodeCount, 1);

		render("large-1", "image/jpeg");
		render("large-2", "image/jpeg");
		render("large-3", "image/jpeg");
		assert.strictEqual(transcodeCount, 4);

		render("large-0", "image/jpeg");
		assert.strictEqual(transcodeCount, 5);
	});
});

await describe("asynchronous Image rendering", async () => {
	afterEach(() => {
		setAsyncImageTranscoder(undefined);
		setAsyncSixelEncoder(undefined);
		setImageTranscoder(undefined);
		setSixelEncoder(undefined);
		resetCapabilitiesCache();
		setCellDimensions(DEFAULT_CELL);
	});

	await it("prints the encoded final transcript when the terminal resizes during the first encode", async () => {
		class RecordingTerminal extends VirtualTerminal {
			readonly writes: string[] = [];
			override write(data: string): void {
				this.writes.push(data);
				super.write(data);
			}
		}
		const terminal = new RecordingTerminal(80, 12);
		const { writes } = terminal;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		const requestedWidths: number[] = [];
		setAsyncImageTranscoder(async (_data, _mimeType, maxWidth) => {
			requestedWidths.push(maxWidth ?? 0);
			if (requestedWidths.length === 1) {
				terminal.resize(20, 12);
			}
			return png;
		});
		const tui = new TuiMainScreen(terminal);
		tui.addChild(
			new Image(
				"exit-resize-jpeg",
				"image/jpeg",
				{ fallbackColor: (value) => value },
				{},
				{ widthPx: 1200, heightPx: 600 },
			),
		);

		await tui.renderFinalTranscript();

		assert.equal(requestedWidths.length, 2);
		assert.ok((requestedWidths[1] ?? Infinity) < (requestedWidths[0] ?? 0));
		assert.ok(writes.join("").includes("\x1b_G"));
		assert.ok(!writes.join("").includes("[Image:"));
	});

	await it("PIF-455: reset drains the old encoder without delivering stale results", async () => {
		const work = Promise.withResolvers<string>();
		setAsyncImageTranscoder(() => work.promise);
		pngEncoding.encode(
			"old",
			() => {
				assert.fail("stale callback");
			},
			"png",
			"image/png",
		);
		setAsyncImageTranscoder(undefined);
		let drained = false;
		const flush = (async () => {
			await flushPendingImageEncodings();
			drained = true;
		})();
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		try {
			assert.equal(hasPendingImageEncodings(), true);
			assert.equal(drained, false);
		} finally {
			work.resolve("old");
			await flush;
		}
		assert.equal(pngEncoding.peek("old"), undefined);
		assert.equal(hasPendingImageEncodings(), false);
	});

	await it("clears deferred pendingEncode when a PNG re-renders wider and fits natively", async () => {
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setCapabilities({ images: "kitty", kittyPlaceholders: false, trueColor: true, hyperlinks: false });

		const png300x100 = Buffer.from("89504e470d0a1a0a0000000d494844520000012c00000064", "hex").toString("base64");
		let transcodeCalls = 0;
		setAsyncImageTranscoder(async () => {
			transcodeCalls++;
			return png300x100;
		});

		const image = new Image(png300x100, "image/png", { fallbackColor: (value) => value }, { imageId: 46 });

		const narrowLines = withDeferredScrollLayout(() => image.render(22));
		assert.match(narrowLines[0] ?? "", /^\[Image:/);
		assert.equal(transcodeCalls, 0);

		const wideLines = withDeferredScrollLayout(() => image.render(40));
		assert.ok((wideLines[0] ?? "").includes(`;${png300x100}\x1b\\`), "native PNG renders synchronously");
		assert.equal(transcodeCalls, 0);

		image.activateInViewport({ visible: true });
		await flushPendingImageEncodings();
		assert.equal(transcodeCalls, 0, "stale narrow pendingEncode must not run after synchronous native render");
	});

	for (const protocol of ["kitty", "sixel"] as const) {
		await it(`reserves rows, shares pending ${protocol} jobs, and reuses results after invalidation`, async (t) => {
			setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
			const job = Promise.withResolvers<string | null>();
			let calls = 0;
			const encode = () => {
				calls++;
				return job.promise;
			};
			const unexpected = () => {
				assert.fail("async encoder takes precedence");
			};
			setImageTranscoder(unexpected);
			setSixelEncoder(unexpected);
			setAsyncImageTranscoder(encode);
			setAsyncSixelEncoder(encode);
			const ready = Promise.withResolvers<undefined>();
			t.after(
				onAsyncImageReady(() => {
					ready.resolve(undefined);
				}),
			);
			const make = () =>
				new Image(
					"AAAA",
					"image/jpeg",
					{ fallbackColor: (value) => value },
					{ maxWidthCells: 4 },
					{ widthPx: 36, heightPx: 54 },
				);
			const first = make();
			const second = make();
			const placeholder = first.render(30);
			assert.ok(placeholder.length > 1);
			assert.match(placeholder[0] ?? "", /^\[Image:/);
			assert.ok(placeholder.slice(1).every((line) => line === ""));
			assert.deepStrictEqual(second.render(30), placeholder);
			await Promise.resolve();
			assert.equal(calls, 1);
			job.resolve(protocol === "kitty" ? "UE5H" : "\x1bP0;1q#0~~~\x1b\\");
			await ready.promise;
			for (const image of [first, second, make()]) {
				const rendered = image.render(30);
				assert.equal(rendered.length, placeholder.length);
				assert.ok(isImageLine(rendered[0] ?? ""));
				image.invalidate();
				assert.ok(isImageLine(image.render(30)[0] ?? ""));
			}
			assert.equal(calls, 1);
		});
	}

	await it("collapses a failed Sixel reservation to a single fallback line", async (t) => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: false });
		const completed = Promise.withResolvers<undefined>();
		t.after(
			onAsyncImageReady(() => {
				completed.resolve(undefined);
			}),
		);
		let calls = 0;
		setAsyncSixelEncoder(async () => {
			calls++;
			return null;
		});
		const image = new Image(
			"bad",
			"image/png",
			{ fallbackColor: (value) => value },
			{},
			{ widthPx: 40, heightPx: 54 },
		);
		assert.ok(image.render(30).length > 1);
		await completed.promise;
		image.invalidate();
		const lines = image.render(30);
		assert.equal(lines.length, 1);
		assert.match(lines[0] ?? "", /^\[Image:/);
		assert.equal(calls, 1);
	});

	await it("ignores replaced jobs and remembers a failed conversion after shared LRU eviction", async (t) => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const oldJob = Promise.withResolvers<string | null>();
		setAsyncImageTranscoder(() => oldJob.promise);
		const image = new Image(
			"AAAA",
			"image/jpeg",
			{ fallbackColor: (value) => value },
			{},
			{ widthPx: 10, heightPx: 10 },
		);
		image.render(30);
		await Promise.resolve();
		let calls = 0;
		const completed = Promise.withResolvers<undefined>();
		let notifications = 0;
		t.after(
			onAsyncImageReady(() => {
				notifications++;
				completed.resolve(undefined);
			}),
		);
		setAsyncImageTranscoder(async () => {
			calls++;
			return null;
		});
		image.render(30);
		await completed.promise;
		oldJob.resolve("stale");
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		image.invalidate();
		assert.match(image.render(30)[0] ?? "", /^\[Image:/);
		await Promise.resolve();
		assert.equal(calls, 1);
		assert.equal(notifications, 1);

		const evictionCount = MAX_ENCODED_IMAGE_ENTRIES + 1;
		for (let i = 0; i < evictionCount; i++) {
			new Image(
				`evict${i}`,
				"image/jpeg",
				{ fallbackColor: (value) => value },
				{},
				{ widthPx: 10, heightPx: 10 },
			).render(30);
		}
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		assert.equal(calls, 1 + evictionCount, "all eviction encodes completed");
		const callsAfterEviction = calls;
		const originalKey = `${createImageContentKey("AAAA")}\x00252x252`;
		assert.equal(pngEncoding.peek(originalKey), undefined, "shared LRU evicted the original key");
		image.invalidate();
		assert.match(image.render(30)[0] ?? "", /^\[Image:/);
		await Promise.resolve();
		assert.equal(calls, callsAfterEviction, "component did not re-invoke encoder after shared LRU eviction");
	});

	await it("uses compact content-hash keys so identical images coalesce and peek() returns cached results", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const transcoderCalls: string[] = [];
		setImageTranscoder((base64Data) => {
			transcoderCalls.push(base64Data);
			return "encoded";
		});
		const imageA = new Image(
			"AAAA",
			"image/jpeg",
			{ fallbackColor: (value) => value },
			{},
			{ widthPx: 100, heightPx: 100 },
		);
		const imageB = new Image(
			"AAAA",
			"image/jpeg",
			{ fallbackColor: (value) => value },
			{},
			{ widthPx: 100, heightPx: 100 },
		);
		imageA.render(30);
		imageB.render(30);
		assert.equal(transcoderCalls.length, 1);
		const key = `${createImageContentKey("AAAA")}\x00252x252`;
		assert.equal(pngEncoding.peek(key), "encoded");
		assert.equal(pngEncoding.peek("nonexistent"), undefined);
		for (let i = 0; i < MAX_ENCODED_IMAGE_ENTRIES - 1; i++) {
			new Image(
				`fill${i}`,
				"image/jpeg",
				{ fallbackColor: (value) => value },
				{},
				{ widthPx: 100, heightPx: 100 },
			).render(30);
		}
		assert.equal(pngEncoding.peek(key), "encoded");
		new Image(
			"overflow",
			"image/jpeg",
			{ fallbackColor: (value) => value },
			{},
			{ widthPx: 100, heightPx: 100 },
		).render(30);
		assert.equal(pngEncoding.peek(key), undefined, "peek() must not bump LRU recency");
	});
});

await describe("Sixel image protocol", async () => {
	afterEach(() => {
		setSixelEncoder(undefined);
		resetCapabilitiesCache();
		setCellDimensions(DEFAULT_CELL);
	});

	await it("falls back to text until a Sixel encoder is registered, caches results, and crops 6px bands cleanly", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 18 });

		const image = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 4, filename: "shot.png" },
			{ widthPx: 40, heightPx: 54 },
		);
		assert.match(image.render(40)[0] ?? "", /^\[Image: shot\.png \[image\/png\] 40x54\]$/);

		let encodeCalls = 0;
		setSixelEncoder(({ widthPx, heightPx }) => {
			encodeCalls++;
			return `\x1bP0;1q"1;1;${widthPx};${heightPx}#0;2;0;0;0#1;2;100;0;0#0AAA-BBB-#1CCC-DDD-EEE-FFF-#0GGG-HHH-III\x1b\\`;
		});
		image.invalidate();
		const lines = image.render(40);
		const line0 = lines[0] ?? "";
		assert.strictEqual(encodeCalls, 1);
		assert.strictEqual(lines.length, 3);
		assert.deepStrictEqual(lines.slice(1), ["", ""]);
		assert.deepStrictEqual(getSixelImageMetadata(line0), { columns: 4, rows: 3, widthPx: 40, heightPx: 54 });
		assert.deepStrictEqual(getImageLineExtent(line0), { firstRow: 0, lastRow: 2, startCol: 0, endCol: 4 });

		assert.deepStrictEqual(image.render(40), lines);
		assert.strictEqual(encodeCalls, 1);

		const cropped = cropSixelImageLine(line0, 1, 1);
		assert.strictEqual(cropped, '\x1bP0;1q"1;1;40;18#0;2;0;0;0#1;2;100;0;0#1DDD-EEE-FFF\x1b\\');
		assert.strictEqual(getSixelImageMetadata(cropped)?.rows, 1);

		const raw = '\x1bP0;1q"1;1;30;36#0~~~\x1b\\';
		assert.deepStrictEqual(getSixelImageMetadata(raw), { columns: 3, rows: 2, widthPx: 30, heightPx: 36 });
		assert.deepStrictEqual(getImageLineExtent(`  ${raw}`), { firstRow: 0, lastRow: 1, startCol: 2, endCol: 5 });
	});

	await it("fits cropped Sixel bands inside cells whose height is not a multiple of six", () => {
		setCellDimensions({ widthPx: 9, heightPx: 23 });
		const line = '\x1bP0;1q"1;1;9;69#0AAA-BBB-CCC-DDD-EEE-FFF-GGG-HHH-III-JJJ-KKK-LLL\x1b\\';
		const cropped = cropSixelImageLine(line, 1, 2);
		assert.strictEqual(cropped, '\x1bP0;1q"1;1;9;42#0DDD-EEE-FFF-GGG-HHH-III-JJJ\x1b\\');
		assert.strictEqual(getSixelImageMetadata(cropped)?.rows, 2);
	});

	await it("treats Sixel DCS sequences as zero-width escape codes in width, slicing, stripping, and compositing", () => {
		const sixel = '\x1bP0;1q"1;1;40;54#0;2;100;0;0#0~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\x1b\\';
		assert.strictEqual(visibleWidth(sixel), 0);
		assert.strictEqual(stripTerminalSequences(sixel), "");
		assert.strictEqual(sliceByColumn(sixel, 0, 20, true), sixel);
		assert.strictEqual(sliceByColumn(`abc${sixel}def`, 3, 3, true), `${sixel}def`);
		assert.strictEqual(sliceByColumn(`${sixel}abcdef`, 2, 3, true), "cde");
		const composited = compositeTuiLine(" ".repeat(40), sixel, 2, 20, 40);
		assert.ok(composited.includes(sixel), "compositeTuiLine must preserve the complete Sixel DCS sequence with ST");
	});

	await it("preserves placement metadata when a Sixel encoder or raw Sixel line omits raster attributes", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setSixelEncoder(() => "\x1bP0;1q#0;2;100;0;0#0!20~-!20~-!20~\x1b\\");
		const img = new Image(
			"AAAA",
			"image/png",
			{ fallbackColor: (v) => v },
			{ maxWidthCells: 2, maxHeightCells: 5 },
			{ widthPx: 20, heightPx: 30 },
		);
		const lines = img.render(20);
		assert.strictEqual(lines.length, 3);
		assert.deepStrictEqual(getSixelImageMetadata(lines[0] ?? ""), { columns: 2, rows: 3, widthPx: 20, heightPx: 30 });
		assert.deepStrictEqual(getSixelImageMetadata("\x1bP0;1q#0;2;100;0;0#0!20~-!20~-!20~\x1b\\"), {
			columns: 2,
			rows: 2,
			widthPx: 20,
			heightPx: 18,
		});
	});
});
