/**
 * Tests for terminal image line detection, fallback formatting, hyperlinks, and image header dimension parsing
 */

import assert from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	getGifDimensions,
	getJpegDimensions,
	getPngDimensions,
	getWebpDimensions,
	hyperlink,
	imageFallback,
	isImageLine,
	isSixelImageLine,
	readImageDimensions,
	resetCapabilitiesCache,
	setCapabilities,
	stripImageSequences,
} from "../src/terminal-image.ts";

describe("isImageLine", () => {
	it("detects iTerm2, Kitty, and Sixel sequences anywhere in a line, including 300KB+ payloads", () => {
		const sixel = '\x1bP0;1q"1;1;12;12#0;2;100;0;0#0~~~-~~~\x1b\\';
		const positiveCases = [
			"\x1b]1337;File=size=100,100;inline=1:base64encodeddata==\x07",
			"Some text \x1b]1337;File=size=100,100;inline=1:base64data==\x07 more text",
			"Text before image...\x1b]1337;File=inline=1:verylongbase64data==...text after",
			"Regular text ending with \x1b]1337;File=inline=1:base64data==\x07",
			"\x1b]1337;File=:\x07",
			"\x1b_Ga=T,f=100,t=f,d=base64data...\x1b\\\x1b_Gm=i=1;\x1b\\",
			"Output: \x1b_Ga=T,f=100;data...\x1b\\\x1b_Gm=i=1;\x1b\\",
			"  \x1b_Ga=T,f=100...\x1b\\\x1b_Gm=i=1;\x1b\\  ",
			`Text prefix \x1b]1337;File=size=800,600;inline=1:${"A".repeat(300_000)} suffix`,
			`Text\x1b_Ga=T,f=100${"A".repeat(58_630)}End`,
			"Read image file [image/jpeg]\x1b]1337;File=inline=1:base64data==\x07",
			"\x1b[31mError output \x1b]1337;File=inline=1:image==\x07",
			"\x1b_Ga=T,f=100:data...\x1b\\\x1b_Gm=i=1;\x1b\\\x1b[0m reset",
			"Kitty: \x1b_Ga=T...\x1b\\\x1b_Gm=i=1;\x1b\\ iTerm2: \x1b]1337;File=inline=1:data==\x07",
			"Start \x1b]1337;File=img1==\x07 middle \x1b]1337;File=img2==\x07 end",
			sixel,
			`prefix ${sixel} suffix`,
		];
		for (const line of positiveCases) {
			assert.strictEqual(isImageLine(line), true, `Expected image line: ${line.slice(0, 60)}`);
		}
		assert.strictEqual(isSixelImageLine(sixel), true);
		assert.strictEqual(stripImageSequences(`prefix ${sixel} suffix`), "prefix  suffix");
	});

	it("returns false for plain text, ANSI codes, partial prefixes, non-Sixel DCS replies, and file paths", () => {
		const negativeCases = [
			"",
			"\n",
			"\n\n",
			"This is just a regular text line without any escape sequences",
			"A".repeat(100_000),
			"\x1b[31mRed text\x1b[0m and \x1b[32mgreen text\x1b[0m",
			"\x1b[1A\x1b[2KLine cleared and moved up",
			"Some text with ]1337;File but missing ESC at start",
			"Some text with _G but missing ESC at start",
			"/path/to/File_1337_backup/image.jpg",
			"/path/to/1337/image.jpg",
			"/usr/local/bin/File_converter",
			"~/Documents/1337File_backup.png",
			"./_G_test_file.txt",
			"\x1bP>|iTerm2 3.7.9\x1b\\",
			"\x1bP+q544e\x1b\\",
			"\x1bPtmux;\x1b\x1b]0;title\x07\x1b\\",
		];
		for (const line of negativeCases) {
			assert.strictEqual(isImageLine(line), false, `Expected non-image line: ${line.slice(0, 60)}`);
		}
	});
});

describe("imageFallback", () => {
	afterEach(() => resetCapabilitiesCache());

	it("formats paths, basenames, and omitted filenames based on hyperlink support", () => {
		const abs = join(homedir(), ".pi", "agent", "shot.png");

		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		assert.strictEqual(
			imageFallback("image/png", { widthPx: 1280, heightPx: 720 }, abs),
			"[Image: ~/.pi/agent/shot.png [image/png] 1280x720]",
		);
		assert.strictEqual(imageFallback("image/png", { widthPx: 8, heightPx: 6 }), "[Image: [image/png] 8x6]");

		setCapabilities({ images: null, trueColor: false, hyperlinks: true });
		const linked = imageFallback("image/png", { widthPx: 10, heightPx: 10 }, abs);
		assert.ok(linked.includes("\x1b]8;;file://"), "expected OSC 8 file link");
		assert.ok(
			linked.includes(abs.replaceAll("\\", "/")) || linked.includes(abs),
			"file URL should target absolute path",
		);
		assert.strictEqual(linked.replace(/\x1b\]8;;.*?\x1b\\/g, ""), "[Image: ~/.pi/agent/shot.png [image/png] 10x10]");

		const basename = imageFallback("image/png", { widthPx: 1, heightPx: 1 }, "clankolas.png");
		assert.strictEqual(basename, "[Image: clankolas.png [image/png] 1x1]");
		assert.ok(!basename.includes("\x1b]8;"), "basename must not be hyperlinked");
	});
});

describe("hyperlink", () => {
	it("wraps plain, styled, empty, and file URI text in OSC 8 sequences", () => {
		const cases: Array<[string, string, string]> = [
			["click me", "https://example.com", "\x1b]8;;https://example.com\x1b\\click me\x1b]8;;\x1b\\"],
			[
				"\x1b[4m\x1b[34mclick me\x1b[0m",
				"https://example.com",
				"\x1b]8;;https://example.com\x1b\\\x1b[4m\x1b[34mclick me\x1b[0m\x1b]8;;\x1b\\",
			],
			["", "https://example.com", "\x1b]8;;https://example.com\x1b\\\x1b]8;;\x1b\\"],
			[
				"README.md",
				"file:///home/user/README.md",
				"\x1b]8;;file:///home/user/README.md\x1b\\README.md\x1b]8;;\x1b\\",
			],
		];
		for (const [text, url, expected] of cases) {
			assert.strictEqual(hyperlink(text, url), expected);
		}
	});
});

describe("header-only image dimension parsing", () => {
	it("reads JPEG dimensions through fill bytes and standalone markers, but not past EOI", () => {
		const sof = [0xff, 0xff, 0xc0, 0, 8, 8, 0, 42, 0, 80, 1];
		for (const [markers, expected] of [
			[[0xff, 0xff, 0x01, 0xff, 0x00, 0xff, 0xd0, 0xff, 0xd7, 0xff, 0xd8], { widthPx: 80, heightPx: 42 }],
			[[0xff, 0xd9, 0, 2], null],
		] as const) {
			const jpeg = Buffer.from([0xff, 0xd8, ...markers, ...sof]);
			assert.deepStrictEqual(getJpegDimensions(jpeg.toString("base64")), expected);
			assert.deepStrictEqual(
				readImageDimensions("image/jpeg", jpeg.length, (offset, size) => jpeg.subarray(offset, offset + size)),
				expected,
			);
		}
	});

	it("parses PNG, GIF, WebP, and JPEG headers including MIME whitespace and >48 KiB JPEG APP1 segments", () => {
		const pngBytes = Buffer.concat([
			Buffer.from("89504e470d0a1a0a0000000d4948445200000140000000f0", "hex"),
			Buffer.alloc(4096),
		]);
		const wrappedPng = pngBytes.toString("base64").replace(/(.{76})/g, "$1\r\n");
		assert.deepStrictEqual(getPngDimensions(wrappedPng), { widthPx: 320, heightPx: 240 });

		const gifHeader = Buffer.alloc(128);
		gifHeader.write("GIF89a", 0, "ascii");
		gifHeader.writeUInt16LE(640, 6);
		gifHeader.writeUInt16LE(480, 8);
		assert.deepStrictEqual(getGifDimensions(gifHeader.toString("base64")), { widthPx: 640, heightPx: 480 });

		const webpVp8x = Buffer.alloc(128);
		webpVp8x.write("RIFF", 0, "ascii");
		webpVp8x.write("WEBP", 8, "ascii");
		webpVp8x.write("VP8X", 12, "ascii");
		const wMinus1 = 1024 - 1;
		const hMinus1 = 768 - 1;
		webpVp8x[24] = wMinus1 & 0xff;
		webpVp8x[25] = (wMinus1 >> 8) & 0xff;
		webpVp8x[26] = (wMinus1 >> 16) & 0xff;
		webpVp8x[27] = hMinus1 & 0xff;
		webpVp8x[28] = (hMinus1 >> 8) & 0xff;
		webpVp8x[29] = (hMinus1 >> 16) & 0xff;
		assert.deepStrictEqual(getWebpDimensions(webpVp8x.toString("base64")), { widthPx: 1024, heightPx: 768 });

		// Build a JPEG with a 56 KiB APP1 segment ahead of SOF0 so the >48 KiB fallback is exercised.
		const app1PayloadLen = 56 * 1024;
		const app1 = Buffer.alloc(4 + app1PayloadLen);
		app1[0] = 0xff;
		app1[1] = 0xe1;
		app1.writeUInt16BE(app1PayloadLen + 2, 2);
		const sof0 = Buffer.from([
			0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11,
			0x01,
		]);
		const eoi = Buffer.from([0xff, 0xd9]);
		const largeHeaderJpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof0, eoi]).toString("base64");
		assert.deepStrictEqual(getJpegDimensions(largeHeaderJpeg), { widthPx: 640, heightPx: 480 });
	});

	it("swaps width and height in getJpegDimensions for EXIF orientations 5-8", () => {
		const exifPayload = Buffer.from([
			0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12, 0x01,
			0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
		]);
		const app1Len = Buffer.alloc(2);
		app1Len.writeUInt16BE(exifPayload.length + 2, 0);
		const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x01, 0x01, 0x11, 0x00]);
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
			app1Len,
			exifPayload,
			sof0,
			Buffer.from([0xff, 0xd9]),
		]);
		assert.deepStrictEqual(getJpegDimensions(jpeg.toString("base64")), { widthPx: 100, heightPx: 200 });
		assert.deepStrictEqual(
			readImageDimensions("image/jpeg", jpeg.length, (offset, length) => jpeg.subarray(offset, offset + length)),
			{ widthPx: 100, heightPx: 200 },
		);
	});

	it("applies EXIF orientation 5-8 to WebP VP8X dimensions", () => {
		const vp8xPayload = Buffer.alloc(10);
		vp8xPayload[0] = 0x08; // EXIF flag
		vp8xPayload[4] = 199; // width - 1 = 199 (200px)
		vp8xPayload[7] = 99; // height - 1 = 99 (100px)
		const tiff = Buffer.from([
			0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00,
			0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
		]);
		const vp8xChunk = Buffer.concat([Buffer.from("VP8X"), Buffer.from([10, 0, 0, 0]), vp8xPayload]);
		const exifHeader = Buffer.alloc(8);
		exifHeader.write("EXIF", 0, "ascii");
		exifHeader.writeUInt32LE(tiff.length, 4);
		const body = Buffer.concat([Buffer.from("WEBP"), vp8xChunk, exifHeader, tiff]);
		const riffHeader = Buffer.alloc(8);
		riffHeader.write("RIFF", 0, "ascii");
		riffHeader.writeUInt32LE(body.length, 4);
		const webp = Buffer.concat([riffHeader, body]);
		assert.deepStrictEqual(getWebpDimensions(webp.toString("base64")), { widthPx: 100, heightPx: 200 });

		const skippedPixels = Buffer.alloc(256 * 1024);
		skippedPixels.write("VP8 ", 0, "ascii");
		skippedPixels.writeUInt32LE(skippedPixels.length - 8, 4);
		const withPixels = Buffer.concat([webp.subarray(0, 30), skippedPixels, webp.subarray(30)]);
		withPixels.writeUInt32LE(withPixels.length - 8, 4);
		let bytesRead = 0;
		assert.deepStrictEqual(
			readImageDimensions("image/webp", withPixels.length, (offset, length) => {
				bytesRead += length;
				return withPixels.subarray(offset, offset + length);
			}),
			getWebpDimensions(withPixels.toString("base64")),
		);
		assert.ok(bytesRead < 100, `expected only RIFF and EXIF headers, read ${bytesRead} bytes`);

		const noExifVp8x = Buffer.from(webp);
		noExifVp8x[20] = 0x00;
		assert.deepStrictEqual(getWebpDimensions(noExifVp8x.toString("base64")), { widthPx: 200, heightPx: 100 });
	});
});
