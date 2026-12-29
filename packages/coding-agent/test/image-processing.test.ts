/**
 * Tests for image processing utilities using Photon.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import {
	getCellDimensions,
	getSixelImageMetadata,
	Image,
	onAsyncImageReady,
	resetCapabilitiesCache,
	setAsyncImageTranscoder,
	setCapabilities,
	setCellDimensions,
	setSixelEncoder,
} from "@earendil-works/pi-tui";
import { build as esbuild } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import {
	convertImageBytesToPng,
	convertToPng,
	ensureImageEncoders,
	loadPngTranscoder,
	loadSixelEncoder,
} from "../src/utils/image-convert.ts";
import { encodeDisplayImageInWorker, formatDimensionNote, resizeImage } from "../src/utils/image-resize.ts";
import { resizeImageInProcess } from "../src/utils/image-resize-core.ts";
import { loadPhoton } from "../src/utils/photon.ts";

// Small 2x2 red PNG image (base64) - generated with ImageMagick
const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

// Small 2x2 blue JPEG image (base64) - generated with ImageMagick
const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

const TINY_JPEG_2X1 =
	"/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAABAAIDAREAAhEBAxEB/9sAQwADAgIDAgIDAwMDBAMDBAUIBQUEBAUKBwcGCAwKDAwLCgsLDQ4SEA0OEQ4LCxAWEBETFBUVFQwPFxgWFBgSFBUU/9sAQwEDBAQFBAUJBQUJFA0LDRQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4H8Q/8h/Uv+vmX/0M1/o1wJ/ySWU/9g1D/wBNRMOM/wDkp8z/AOv9b/05I//Z";

// 100x100 gray PNG
const MEDIUM_PNG_100x100 =
	"iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAAAAABVicqIAAAAAmJLR0QA/4ePzL8AAAAHdElNRQfqAQ4AMzkN2iH/AAAAP0lEQVRo3u3NQQEAAAQEMASXXYrz2gqst/Lm4ZBIJBKJRCKRSCQSiUQikUgkEolEIpFIJBKJRCKRSCQSiSTsAP1cAUZeKtreAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAw6crMeAAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMJiXdMQAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDDPglUbAAAAAElFTkSuQmCC";

// 200x200 colored PNG
const LARGE_PNG_200x200 =
	"iVBORw0KGgoAAAANSUhEUgAAAMgAAADIEAIAAAByquWKAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRP///////wlY99wAAAAHdElNRQfqAQ4AMzqU03BFAAAEEElEQVR42u3dvWqUURSF4XXMRAyIhSAWQvwnWtjaWusFx9bW1kKD/wELESxEiBjDjJdwysOC57mCXW32+zGcGbtdACpsdi+T8Xz1GABzm91xMl6sHgNgblzcT/Y+rh4DYG6cv0/2H64eA2BOEgI1fHQHaoyzbXIwVo8BMCcJgRqSEKgxft9Lrn5aPQbA3Ph1klw7Wj0GwJwkBGpYWECN8fMiub63egyAORcWUMPCAmqMH3eTG59XjwEwN76/S24+Wj0GwJwkBGpYWECN8e1fcmuzegyAORcWUMPCAmqM09vJ4dfVYwDMjS9vkzuPV48BMCcJgRqeSAZqjA/nyYP91WMAzElCoIYkBGqMk8Pk6HT1GABzm+3L5JIkBApIQqCGj+5AjfHmb/Lk8uoxAOYkIVBDEgI1LCygxmZ7nFyShEABFxZQw8ICaozXf5KnV1aPATDnwgJqWFhADQsLqOFnDUANFxZQw8ICaoxXZ8mzg9VjAMy5sIAaFhZQw3tYQA1/QgHUkIRADUkI1JCEQA1JCNSQhEANFxZQwzcsoIYkBGpIQqCGJARqSEKghiQEalhYQA1/QgHUcGEBNSwsoIYkBGq4sIAaFhZQw8ICaviGBdRwYQE1LCyghiQEariwgBoWFlDDe1hADS+OAjUkIVBDEgI1JCFQQxICNSQhUMOFBdTwDQuoIQmBGpIQqCEJgRqSEKghCYEaFhZQw4ujQA0XFlDDwgJqSEKghgsLqGFhATUsLKCGb1hADRcWUMPCAmpIQqCGCwuoYWEBNbyHBdTw4ihQQxICNSQhUEMSAjUkIVBDEgI1XFhADd+wgBqSEKghCYEakhCoIQmBGpIQqGFhATW8OArUcGEBNSwsoIYkBGq4sIAaFhZQw8ICaviGBdRwYQE1LCyghiQEariwgBoWFlDDe1hADS+OAjUkIVBDEgI1JCFQQxICNSQhUMOFBdTwDQuoIQmBGpIQqCEJgRqSEKghCYEa49lB8ups9RgAc14cBWpIQqCGhQXUkIRADRcWUMPCAmqMp1eS139WjwEw5xsWUEMSAjUsLKCGJARquLCAGhYWUGM8uZy8+bt6DIA5L44CNSQhUMMTyUCNcXSanByuHgNgThICNSQhUGM82E8+nK8eA2DOzxqAGpIQqDHuPE6+vF09BsDcOPyanN5ePQbAnCQEavgdFlBj3Nok3/6tHgNgzoujQA1JCNQYNx8l39+tHgNgbtz4nPy4u3oMgDlJCNSwsIAa4/pe8vNi9RgAc37WANSQhECNce0o+XWyegyAuXH1U/L73uoxAOYkIVDDwgJqjIORnG1XjwEw508ogBqSEKgx9h8m5+9XjwEwN/Y+Jhf3V48BMCcJgRpjPE+2x6vHAJgbSbLbrR4DYO4/GqiSgXN+ksgAAAAldEVYdGRhdGU6Y3JlYXRlADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDDpysx4AAAAJXRFWHRkYXRlOm1vZGlmeQAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwmJd0xAAAACh0RVh0ZGF0ZTp0aW1lc3RhbXAAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMM+CVRsAAAAASUVORK5CYII=";

/** Photo-like JPEG: smooth gradients with light deterministic noise, so PNG compresses it poorly. */
async function photoLikeJpeg(width: number, height: number): Promise<Uint8Array> {
	const photon = await loadPhoton();
	if (!photon) throw new Error("Photon not available");
	const pixels = new Uint8Array(width * height * 4);
	let seed = 1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			const noise = seed % 6;
			const i = (y * width + x) * 4;
			pixels[i] = ((x / width) * 200 + noise) | 0;
			pixels[i + 1] = ((y / height) * 200 + noise) | 0;
			pixels[i + 2] = (128 + Math.sin(x / 30) * 60 + noise) | 0;
			pixels[i + 3] = 255;
		}
	}
	const image = new photon.PhotonImage(pixels, width, height);
	try {
		return image.get_bytes_jpeg(85);
	} finally {
		image.free();
	}
}

function imageBytes(base64Data: string): Uint8Array {
	return Buffer.from(base64Data, "base64");
}

function app1Segment(payload: Uint8Array): Buffer {
	const segment = Buffer.alloc(payload.length + 4);
	segment[0] = 0xff;
	segment[1] = 0xe1;
	segment.writeUInt16BE(payload.length + 2, 2);
	segment.set(payload, 4);
	return segment;
}

function jpegWithXmpBeforeOrientation(): string {
	const jpeg = Buffer.from(TINY_JPEG_2X1, "base64");
	const xmp = app1Segment(Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"/>'));
	const orientation6 = app1Segment(
		Buffer.concat([
			Buffer.from("Exif\0\0"),
			Buffer.from("49492a0008000000010012010300010000000600000000000000", "hex"),
		]),
	);
	return Buffer.concat([jpeg.subarray(0, 2), xmp, orientation6, jpeg.subarray(2)]).toString("base64");
}

describe("convertToPng", () => {
	it("should return original data for PNG input", async () => {
		const result = await convertToPng(TINY_PNG, "image/png");
		expect(result).not.toBeNull();
		expect(result!.data).toBe(TINY_PNG);
		expect(result!.mimeType).toBe("image/png");
	});

	it("should convert JPEG to PNG", async () => {
		const result = await convertToPng(TINY_JPEG, "image/jpeg");
		expect(result).not.toBeNull();
		expect(result!.mimeType).toBe("image/png");
		// Result should be valid base64
		expect(() => Buffer.from(result!.data, "base64")).not.toThrow();
		// PNG magic bytes
		const buffer = Buffer.from(result!.data, "base64");
		expect(buffer[0]).toBe(0x89);
		expect(buffer[1]).toBe(0x50); // 'P'
		expect(buffer[2]).toBe(0x4e); // 'N'
		expect(buffer[3]).toBe(0x47); // 'G'
	});

	it("should apply EXIF orientation after an XMP APP1 segment", async () => {
		const result = await convertToPng(jpegWithXmpBeforeOrientation(), "image/jpeg");

		expect(result).not.toBeNull();
		const png = Buffer.from(result!.data, "base64");
		expect(png.readUInt32BE(16)).toBe(1);
		expect(png.readUInt32BE(20)).toBe(2);
	});

	it("runs byte conversion without detaching caller input and returns null on invalid bytes", async () => {
		const input = new Uint8Array(imageBytes(TINY_JPEG));
		const expectedLength = input.byteLength;
		const pngBytes = await convertImageBytesToPng(input);
		expect(pngBytes).not.toBeNull();
		expect(input.byteLength).toBe(expectedLength);
		expect(Array.from(pngBytes!.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

		const invalid = new Uint8Array([1, 2, 3, 4, 5]);
		expect(await convertImageBytesToPng(invalid)).toBeNull();
		expect(invalid.byteLength).toBe(5);
	});
});

it("multiplexes concurrent display encodes on one worker, handles corrupt input, and retires once drained", async () => {
	const source = { base64Data: jpegWithXmpBeforeOrientation(), mimeType: "image/jpeg" };
	const [png, invalidPng, downscaled] = await Promise.all([
		encodeDisplayImageInWorker({ op: "convert-png", ...source }),
		encodeDisplayImageInWorker({ op: "convert-png", ...source, base64Data: "bad" }),
		encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: LARGE_PNG_200x200,
			mimeType: "image/png",
			maxWidthPx: 40,
			maxHeightPx: 60,
		}),
	]);
	const bytes = Buffer.from(png!, "base64");
	expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1, 2]);
	const reduced = Buffer.from(downscaled!, "base64");
	expect([reduced.readUInt32BE(16), reduced.readUInt32BE(20)]).toEqual([40, 40]);
	expect(invalidPng).toBeNull();

	const posts = vi.spyOn(Worker.prototype, "postMessage");
	const terminate = vi.spyOn(Worker.prototype, "terminate");
	try {
		const [sixel, sixelDownscaled, invalidSixel] = await Promise.all([
			encodeDisplayImageInWorker({ op: "encode-sixel", ...source, widthPx: 12, heightPx: 24 }),
			encodeDisplayImageInWorker({
				op: "encode-sixel",
				base64Data: LARGE_PNG_200x200,
				mimeType: "image/png",
				widthPx: 24,
				heightPx: 24,
			}),
			encodeDisplayImageInWorker({ op: "encode-sixel", ...source, base64Data: "bad", widthPx: 12, heightPx: 24 }),
		]);
		expect(sixel).toMatch(/^\x1bP[0-9;]*q"1;1;12;24/);
		expect(sixelDownscaled).toMatch(/^\x1bP[0-9;]*q"1;1;24;24/);
		expect(invalidSixel).toBeNull();
		expect(posts.mock.calls).toHaveLength(3);
		expect(new Set(posts.mock.contexts).size).toBe(1);
		// Filter to this test's display workers: a shared Vitest worker may retire an earlier resize test's idleDecoder.
		const firstWorker = posts.mock.contexts[0];
		expect(terminate.mock.contexts.filter((worker) => worker === firstWorker)).toEqual([firstWorker]);
		expect(await encodeDisplayImageInWorker({ op: "encode-sixel", ...source, widthPx: 12, heightPx: 24 })).toBe(
			sixel,
		);
		const secondWorker = posts.mock.contexts.at(-1);
		expect(secondWorker).not.toBe(firstWorker);
		const secondTerminateIndex = terminate.mock.contexts.lastIndexOf(secondWorker);
		expect(secondTerminateIndex).toBeGreaterThanOrEqual(0);
		await terminate.mock.results[secondTerminateIndex]!.value;
	} finally {
		vi.restoreAllMocks();
	}
});

// Issue #10292: pi-tui uses this transcoder to show non-PNG images on Kitty-protocol terminals.
it("loadPngTranscoder converts synchronously to oriented PNG data", async () => {
	const transcoder = (await loadPngTranscoder())!;
	const jpeg = jpegWithXmpBeforeOrientation();
	const png = Buffer.from(transcoder(jpeg, "image/jpeg")!, "base64");
	expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1, 2]);
	const downscaled = Buffer.from(transcoder(jpeg, "image/jpeg", 2, 1)!, "base64");
	expect([downscaled.readUInt32BE(16), downscaled.readUInt32BE(20)]).toEqual([1, 1]);
	expect(transcoder(jpeg, "image/jpeg", 100, 100)).toBe(png.toString("base64"));
	expect(transcoder(Buffer.from("not an image").toString("base64"), "image/jpeg")).toBeNull();
});

it("shows a worker-downscaled PNG after reserving its Kitty display rows", async () => {
	const cellDimensions = getCellDimensions();
	setCellDimensions({ widthPx: 9, heightPx: 18 });
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	const ready = Promise.withResolvers<void>();
	const unsubscribe = onAsyncImageReady(ready.resolve);
	try {
		ensureImageEncoders(() => {});
		const image = new Image(LARGE_PNG_200x200, "image/png", { fallbackColor: String }, { maxWidthCells: 8 });
		const pending = image.render(10);
		expect(pending[0]).toMatch(/^\[Image:/);
		await ready.promise;
		const lines = image.render(10);
		const chunks = Array.from(lines[0]!.matchAll(/\x1b_G[^;]*;([^\x1b]*)\x1b\\/g), (match) => match[1]);
		const png = Buffer.from(chunks.join(""), "base64");
		expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([72, 72]);
		expect(lines).toHaveLength(pending.length);
	} finally {
		unsubscribe();
		setAsyncImageTranscoder(undefined);
		resetCapabilitiesCache();
		setCellDimensions(cellDimensions);
	}
});

it("loadSixelEncoder converts synchronously to an oriented Sixel DCS sequence", async () => {
	const encoder = (await loadSixelEncoder())!;
	const sixel = encoder({
		base64Data: jpegWithXmpBeforeOrientation(),
		mimeType: "image/jpeg",
		widthPx: 12,
		heightPx: 24,
	});
	expect(sixel).not.toBeNull();
	expect(sixel!).toMatch(/^\x1bP[0-9;]*q"1;1;12;24/);
	expect(sixel!.endsWith("\x1b\\")).toBe(true);
	expect(
		encoder({
			base64Data: Buffer.from("not an image").toString("base64"),
			mimeType: "image/jpeg",
			widthPx: 12,
			heightPx: 24,
		}),
	).toBeNull();

	// End-to-end Image layout for an EXIF orientation-6 (2x1 raw -> 1x2 oriented) JPEG must stay portrait.
	setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
	setSixelEncoder(encoder);
	try {
		const image = new Image(
			jpegWithXmpBeforeOrientation(),
			"image/jpeg",
			{ fallbackColor: (v) => v },
			{ maxWidthCells: 20 },
		);
		const lines = image.render(40);
		const metadata = getSixelImageMetadata(lines[0]!);
		expect(metadata).toBeDefined();
		expect(metadata!.heightPx).toBeGreaterThan(metadata!.widthPx);
		expect(lines.length).toBe(metadata!.rows);
	} finally {
		setSixelEncoder(undefined);
		resetCapabilitiesCache();
	}

	// Transparent PNG pixels must remain unpainted (not inverted with opaque regions by sixel@0.16.0's image2sixel).
	const photon = await loadPhoton();
	expect(photon).toBeDefined();
	const rgba = new Uint8Array(8 * 4 * 4);
	for (let y = 0; y < 4; y++) {
		for (let x = 0; x < 4; x++) {
			const idx = (y * 8 + x) * 4;
			rgba[idx] = 255;
			rgba[idx + 1] = 0;
			rgba[idx + 2] = 0;
			rgba[idx + 3] = 255;
		}
	}
	const transparentImg = new photon!.PhotonImage(rgba, 8, 4);
	let transparentPngBase64: string;
	try {
		transparentPngBase64 = Buffer.from(transparentImg.get_bytes()).toString("base64");
	} finally {
		transparentImg.free();
	}
	const transparentSixel = encoder({
		base64Data: transparentPngBase64,
		mimeType: "image/png",
		widthPx: 8,
		heightPx: 4,
	});
	expect(transparentSixel).not.toBeNull();
	// Only columns 0-3 (opaque red) should emit painted sixel bits ('!4N'); columns 4-7 stay unpainted.
	expect(transparentSixel).toContain("#0;2;100;0;0#0!4N$");
	expect(transparentSixel).not.toContain("!4?!4N");
});

it("encodes Sixel in-process when a split strict ESM bundle has no worker entry point", async () => {
	const repoRoot = join(import.meta.dirname, "../../..");
	const cacheRoot = join(repoRoot, "node_modules/.cache");
	mkdirSync(cacheRoot, { recursive: true });
	const outDir = mkdtempSync(join(cacheRoot, "pi-sixel-bundle-"));
	const entryOutfile = join(outDir, "image-resize.mjs");
	try {
		await esbuild({
			absWorkingDir: repoRoot,
			banner: {
				js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
			},
			bundle: true,
			chunkNames: "chunks/[name]-[hash]",
			entryPoints: [join(import.meta.dirname, "../src/utils/image-resize.ts")],
			external: ["@silvia-odwyer/photon-node"],
			format: "esm",
			minifySyntax: true,
			minifyWhitespace: true,
			outdir: outDir,
			outExtension: { ".js": ".mjs" },
			platform: "node",
			splitting: true,
			target: "node22.19",
		});
		const script = [
			`const mod = await import(${JSON.stringify(pathToFileURL(entryOutfile).href)});`,
			`const sixel = await mod.encodeDisplayImageInWorker({ op: "encode-sixel", base64Data: ${JSON.stringify(TINY_PNG)}, mimeType: "image/png", widthPx: 8, heightPx: 8 });`,
			'if (!sixel) throw new Error("encoder returned null");',
			"process.stdout.write(sixel);",
		].join("\n");
		const sixel = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			encoding: "utf8",
		});
		expect(sixel).toMatch(/^\x1bP[0-9;]*q"1;1;8;8/);
		expect(sixel.endsWith("\x1b\\")).toBe(true);
	} finally {
		rmSync(outDir, { force: true, recursive: true });
	}
});

describe("resizeImage", () => {
	it("prefers the smaller format and rejects an exact encoded byte limit", async () => {
		const photon = (await loadPhoton())!;
		const pixels = new Uint8Array(64 * 64 * 4);
		let seed = 1;
		for (let i = 0; i < pixels.length; i += 4) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			pixels[i] = seed & 255;
			pixels[i + 1] = (seed >>> 8) & 255;
			pixels[i + 2] = (seed >>> 16) & 255;
			pixels[i + 3] = 255;
		}
		const original = new photon.PhotonImage(pixels, 64, 64);
		const resized = photon.resize(original, 32, 32, photon.SamplingFilter.Lanczos3);
		try {
			const input = original.get_bytes();
			// Prefer the configured quality even when a lower-quality encoding is smaller.
			const png = Buffer.from(resized.get_bytes()).toString("base64");
			const jpeg80 = Buffer.from(resized.get_bytes_jpeg(80)).toString("base64");
			const jpeg85 = Buffer.from(resized.get_bytes_jpeg(85)).toString("base64");
			const jpeg70 = Buffer.from(resized.get_bytes_jpeg(70)).toString("base64");
			const jpeg40 = Buffer.from(resized.get_bytes_jpeg(40)).toString("base64");
			expect(png.length).toBeGreaterThan(jpeg80.length);
			expect(jpeg85.length).toBeGreaterThanOrEqual(jpeg80.length);
			expect(jpeg80.length).toBeGreaterThan(jpeg70.length);
			expect(jpeg70.length).toBeGreaterThan(jpeg40.length);

			for (const [maxBytes, jpegQuality, data, mimeType] of [
				[png.length + 1, 80, jpeg80, "image/jpeg"],
				[jpeg80.length, 80, jpeg70, "image/jpeg"],
				[jpeg80.length, 40, jpeg40, "image/jpeg"],
			] as const) {
				const result = await resizeImageInProcess(input, "image/png", {
					maxWidth: 32,
					maxHeight: 32,
					maxBytes,
					jpegQuality,
				});
				expect(result).toEqual({
					data,
					mimeType,
					originalWidth: 64,
					originalHeight: 64,
					width: 32,
					height: 32,
					wasResized: true,
				});
			}
		} finally {
			resized.free();
			original.free();
		}
	});

	it("should keep caller input bytes intact", async () => {
		const input = new Uint8Array(imageBytes(TINY_PNG));
		const originalByteLength = input.byteLength;
		const originalFirstByte = input[0];

		const result = await resizeImage(input, "image/png", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(input.byteLength).toBe(originalByteLength);
		expect(input[0]).toBe(originalFirstByte);
	});

	it("should return original image if within limits", async () => {
		const result = await resizeImage(imageBytes(TINY_PNG), "image/png", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(false);
		expect(result!.data).toBe(TINY_PNG);
		expect(result!.originalWidth).toBe(2);
		expect(result!.originalHeight).toBe(2);
		expect(result!.width).toBe(2);
		expect(result!.height).toBe(2);
	});

	it("should resize image exceeding dimension limits", async () => {
		const result = await resizeImage(imageBytes(MEDIUM_PNG_100x100), "image/png", {
			maxWidth: 50,
			maxHeight: 50,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(true);
		expect(result!.originalWidth).toBe(100);
		expect(result!.originalHeight).toBe(100);
		expect(result!.width).toBeLessThanOrEqual(50);
		expect(result!.height).toBeLessThanOrEqual(50);
		expect(result!.mimeType).toBe("image/png");
	});

	it("should resize image exceeding byte limit", async () => {
		const originalBuffer = Buffer.from(LARGE_PNG_200x200, "base64");
		const originalSize = originalBuffer.length;

		// Set maxBytes to less than the original encoded image size
		const result = await resizeImage(imageBytes(LARGE_PNG_200x200), "image/png", {
			maxWidth: 2000,
			maxHeight: 2000,
			maxBytes: Math.floor(LARGE_PNG_200x200.length * 0.9),
		});

		// Should have tried to reduce size
		expect(result).not.toBeNull();
		const resultBuffer = Buffer.from(result!.data, "base64");
		expect(resultBuffer.length).toBeLessThan(originalSize);
		expect(result!.data.length).toBeLessThan(LARGE_PNG_200x200.length);
	});

	it("should return null when image cannot be resized below maxBytes", async () => {
		const result = await resizeImage(imageBytes(LARGE_PNG_200x200), "image/png", {
			maxWidth: 2000,
			maxHeight: 2000,
			maxBytes: 1,
		});

		expect(result).toBeNull();
	});

	// Regression test for #11551: PNG was returned whenever it fit, even when JPEG was much smaller.
	it("should pick JPEG over a larger PNG when resizing a photo", async () => {
		const input = await photoLikeJpeg(1200, 800);
		const result = await resizeImageInProcess(input, "image/jpeg", { maxWidth: 1000, maxHeight: 1000 });

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(true);
		expect(result!.mimeType).toBe("image/jpeg");
		expect(result!.width).toBe(1000);
		expect(result!.data.length).toBeLessThan(Math.ceil(input.byteLength / 3) * 4 * 2);
	});

	it("should handle JPEG input", async () => {
		const result = await resizeImage(imageBytes(TINY_JPEG), "image/jpeg", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(false);
		expect(result!.originalWidth).toBe(2);
		expect(result!.originalHeight).toBe(2);
	});
});

describe("formatDimensionNote", () => {
	it("should return undefined for non-resized images", () => {
		const note = formatDimensionNote({
			data: "",
			mimeType: "image/png",
			originalWidth: 100,
			originalHeight: 100,
			width: 100,
			height: 100,
			wasResized: false,
		});
		expect(note).toBeUndefined();
	});

	it("should return formatted note for resized images", () => {
		const note = formatDimensionNote({
			data: "",
			mimeType: "image/png",
			originalWidth: 2000,
			originalHeight: 1000,
			width: 1000,
			height: 500,
			wasResized: true,
		});
		expect(note).toContain("original 2000x1000");
		expect(note).toContain("displayed at 1000x500");
		expect(note).toContain("Multiply x coordinates by 2000/1000 and y coordinates by 1000/500");
	});
});
