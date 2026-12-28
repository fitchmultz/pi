import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeDisplayImage, encodeDisplayPngWithSharp } from "../src/utils/display-image-codecs.ts";
import { encodeDisplayImageInWorker } from "../src/utils/image-resize.ts";
import { loadSharp } from "../src/utils/sharp.ts";

// 1x1 red PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function requireSharp() {
	const sharp = loadSharp();
	if (!sharp) {
		throw new Error("Expected sharp to be available");
	}
	return sharp;
}

async function createPngBase64(width: number, height: number): Promise<string> {
	const sharp = requireSharp();
	const rgba = Buffer.alloc(width * height * 4, 0xff);
	const buf = await sharp(rgba, { raw: { width, height, channels: 4 } })
		.png({ compressionLevel: 1 })
		.toBuffer();
	return buf.toString("base64");
}

async function createJpegBase64(width: number, height: number): Promise<string> {
	const sharp = requireSharp();
	const rgba = Buffer.alloc(width * height * 4, 0xff);
	const buf = await sharp(rgba, { raw: { width, height, channels: 4 } })
		.jpeg({ quality: 80 })
		.toBuffer();
	return buf.toString("base64");
}

async function createWebpBase64(width: number, height: number): Promise<string> {
	const sharp = requireSharp();
	const rgba = Buffer.alloc(width * height * 4, 0xff);
	const buf = await sharp(rgba, { raw: { width, height, channels: 4 } })
		.webp({ lossless: true })
		.toBuffer();
	return buf.toString("base64");
}

async function createExifRotatedJpeg(): Promise<string> {
	const sharp = requireSharp();
	// 4x2 image with Orientation=6 (90 CW): oriented dimensions should be 2x4.
	const rgba = Buffer.alloc(4 * 2 * 4);
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 255;
		rgba[i + 3] = 255;
	}
	const buf = await sharp(rgba, { raw: { width: 4, height: 2, channels: 4 } })
		.withMetadata({ orientation: 6 })
		.jpeg({ quality: 90 })
		.toBuffer();
	return buf.toString("base64");
}

describe("encodeDisplayPngWithSharp", () => {
	it("returns null when sharp is unavailable", async () => {
		// This test just confirms the function signature works with valid input;
		// if sharp IS available, we still get a valid result.
		const result = await encodeDisplayPngWithSharp(TINY_PNG_BASE64);
		const sharp = loadSharp();
		const buf = result !== null ? Buffer.from(result, "base64") : null;
		expect(sharp !== null ? buf !== null : result === null).toBe(true);
		expect(buf ? [buf[0], buf.toString("ascii", 1, 4)] : null).toEqual(sharp ? [0x89, "PNG"] : null);
	});

	it("downscales an oversized PNG preserving aspect ratio", async () => {
		const sharp = loadSharp();
		if (!sharp) {
			return;
		}
		const base64 = await createPngBase64(200, 100);
		const result = await encodeDisplayPngWithSharp(base64, 50, 50);
		if (result === null) {
			throw new Error("Expected encoded PNG result");
		}
		const meta = await sharp(Buffer.from(result, "base64")).metadata();
		// 200x100 fitted inside 50x50 => 50x25 (aspect preserved, no upscale).
		expect(meta.width).toBe(50);
		expect(meta.height).toBe(25);
	});

	it("does not upscale a smaller PNG", async () => {
		const sharp = loadSharp();
		if (!sharp) {
			return;
		}
		const base64 = await createPngBase64(10, 10);
		const result = await encodeDisplayPngWithSharp(base64, 100, 100);
		if (result === null) {
			throw new Error("Expected encoded PNG result");
		}
		const meta = await sharp(Buffer.from(result, "base64")).metadata();
		expect(meta.width).toBe(10);
		expect(meta.height).toBe(10);
	});

	it("converts WebP to valid PNG", async () => {
		const sharp = loadSharp();
		if (!sharp) {
			return;
		}
		const webp = await createWebpBase64(32, 32);
		const result = await encodeDisplayPngWithSharp(webp, 32, 32);
		if (result === null) {
			throw new Error("Expected encoded PNG result");
		}
		const meta = await sharp(Buffer.from(result, "base64")).metadata();
		expect(meta.format).toBe("png");
	});

	it("converts JPEG to valid PNG", async () => {
		const sharp = loadSharp();
		if (!sharp) {
			return;
		}
		const jpeg = await createJpegBase64(32, 32);
		const result = await encodeDisplayPngWithSharp(jpeg, 64, 64);
		if (result === null) {
			throw new Error("Expected encoded PNG result");
		}
		const meta = await sharp(Buffer.from(result, "base64")).metadata();
		expect(meta.format).toBe("png");
	});

	it("respects EXIF orientation", async () => {
		const sharp = loadSharp();
		if (!sharp) {
			return;
		}
		const rotated = await createExifRotatedJpeg();
		// The 4x2 JPEG with Orientation=6 should produce 2x4 oriented output.
		const result = await encodeDisplayPngWithSharp(rotated, 100, 100);
		if (result === null) {
			throw new Error("Expected encoded PNG result");
		}
		const meta = await sharp(Buffer.from(result, "base64")).metadata();
		expect(meta.width).toBe(2);
		expect(meta.height).toBe(4);
	});

	it.skipIf(loadSharp() === null)("returns null on invalid input", async () => {
		const result = await encodeDisplayPngWithSharp("not-valid-image-data");
		expect(result).toBeNull();
	});
});

describe("encodeDisplayImageInWorker with sharp fast-path", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("uses sharp for convert-png without spawning a Worker thread", async () => {
		const sharp = loadSharp();
		if (!sharp) {
			return;
		}
		const postMessageSpy = vi.spyOn(Worker.prototype, "postMessage");
		const base64 = await createPngBase64(64, 64);
		const result = await encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: base64,
			mimeType: "image/png",
			maxWidthPx: 32,
			maxHeightPx: 32,
		});
		if (result === null) {
			throw new Error("Expected encoded PNG result");
		}
		const meta = await sharp(Buffer.from(result, "base64")).metadata();
		expect(meta.format).toBe("png");
		expect(meta.width).toBe(32);
		expect(meta.height).toBe(32);
		// sharp runs on libvips's native threadpool; no JS Worker was involved.
		expect(postMessageSpy).not.toHaveBeenCalled();
	});

	it("falls back cleanly when sharp fails on invalid input", async () => {
		// Invalid base64 should not throw; it falls back to Photon.
		const result = await encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: "not-valid",
			mimeType: "image/jpeg",
			maxWidthPx: 32,
			maxHeightPx: 32,
		});
		// Falls back to Photon which also fails on invalid input.
		expect(result).toBeNull();
	});
});

describe("encodeDisplayImage encode-sixel with sharp", () => {
	it("produces valid Sixel output via sharp decode/resize path", async () => {
		const sharp = loadSharp();
		if (!sharp) {
			return;
		}
		const base64 = await createPngBase64(64, 64);
		const result = await encodeDisplayImage({
			op: "encode-sixel",
			base64Data: base64,
			mimeType: "image/png",
			widthPx: 32,
			heightPx: 32,
		});
		if (result === null) {
			throw new Error("Expected Sixel result");
		}
		// Sixel output starts with DCS (ESC P) or the Sixel introducer.
		expect(result.startsWith("\x1bP") || result.startsWith("\x90")).toBe(true);
		// Sixel output ends with the ST finalizer.
		expect(result.endsWith("\x1b\\")).toBe(true);
	});
});
