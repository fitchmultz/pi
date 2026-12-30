import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { compressImageLosslessly, encodeLosslessWebp, transcodeWebpToPng } from "../src/utils/image-lossless.ts";
import { processImage } from "../src/utils/image-process.ts";
import type * as ImageResize from "../src/utils/image-resize.ts";
import { resizeImage } from "../src/utils/image-resize.ts";
import { encodeLosslessWebpInProcess } from "../src/utils/image-resize-core.ts";
import { isLosslessWebpEligiblePng } from "../src/utils/mime.ts";
import { loadSharp } from "../src/utils/sharp.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";

vi.mock("../src/utils/image-resize.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof ImageResize>();
	return {
		...actual,
		resizeImage: vi.fn<typeof ImageResize.resizeImage>(actual.resizeImage),
	};
});

function requireSharp() {
	const sharp = loadSharp();
	if (!sharp) {
		throw new Error("Expected sharp to be available");
	}
	return sharp;
}

function createScreenshotLikeRgba(width: number, height: number): Uint8Array {
	const rgba = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			const panel = (Math.floor(x / 32) + Math.floor(y / 24)) % 4;
			let red = 230;
			if (panel === 0) {
				red = 30;
			} else if (panel === 1) {
				red = 45 + (x % 64);
			}
			rgba[i] = red;
			rgba[i + 1] = panel === 2 ? 120 + (y % 80) : 34;
			rgba[i + 2] = panel === 3 ? 200 : 48 + ((x ^ y) % 32);
			rgba[i + 3] = 255;
		}
	}
	return rgba;
}

function pngChunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, "ascii");
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), body])), 0);
	return Buffer.concat([header, body, checksum]);
}

function create16BitPng(width: number, height: number): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 16; // 16-bit depth
	ihdr[9] = 0; // grayscale
	const raw = Buffer.alloc((width * 2 + 1) * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			raw.writeUInt16BE((x * 257 + y * 131) & 0xffff, y * (width * 2 + 1) + 1 + x * 2);
		}
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function injectApngActl(png: Buffer): Buffer {
	// Insert a minimal acTL chunk right after IHDR (signature 8 + IHDR chunk 25 = offset 33).
	const actlBody = Buffer.alloc(8);
	actlBody.writeUInt32BE(2, 0); // num_frames
	actlBody.writeUInt32BE(0, 4); // num_plays
	return Buffer.concat([png.subarray(0, 33), pngChunk("acTL", actlBody), png.subarray(33)]);
}

describe("lossless WebP image compression", () => {
	it("compresses UI-like PNGs to strictly smaller bit-exact lossless WebP", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(256, 256);
		const png = await sharp(rgba, { raw: { width: 256, height: 256, channels: 4 } })
			.png({ compressionLevel: 6 })
			.toBuffer();

		const result = await compressImageLosslessly(png, "image/png");

		expect(result.compressed).toBe(true);
		expect(result.mimeType).toBe("image/webp");
		expect(result.bytes.byteLength).toBeLessThan(png.byteLength);

		const [origPixels, webpPixels] = await Promise.all([
			sharp(png).ensureAlpha().raw().toBuffer(),
			sharp(result.bytes).ensureAlpha().raw().toBuffer(),
		]);
		expect(webpPixels.equals(origPixels)).toBe(true);
	});

	it("preserves ICC color profiles when converting PNG to lossless WebP", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(128, 128);
		const pngWithIcc = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.withIccProfile("p3")
			.png({ compressionLevel: 6 })
			.toBuffer();
		const origMeta = await sharp(pngWithIcc).metadata();
		expect(origMeta.icc).toBeDefined();

		const result = await compressImageLosslessly(pngWithIcc, "image/png");
		expect(result.compressed).toBe(true);
		const webpMeta = await sharp(result.bytes).metadata();
		expect(webpMeta.icc).toBeDefined();
	});

	it("skips 16-bit PNGs, APNGs, JPEGs, GIFs, and WebP inputs without modifying bytes", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(128, 128);
		const png = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.png()
			.toBuffer();
		const jpeg = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.jpeg({ quality: 85 })
			.toBuffer();
		const webp = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.webp({ lossless: true })
			.toBuffer();
		const png16 = create16BitPng(64, 64);
		const apng = injectApngActl(png);

		expect(isLosslessWebpEligiblePng(png16)).toBe(false);
		expect(isLosslessWebpEligiblePng(apng)).toBe(false);

		for (const [bytes, mimeType] of [
			[png16, "image/png"],
			[apng, "image/png"],
			[jpeg, "image/jpeg"],
			[webp, "image/webp"],
			[Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(2048)]), "image/gif"],
		] as const) {
			const result = await compressImageLosslessly(bytes, mimeType);
			expect(result.compressed).toBe(false);
			expect(result.mimeType).toBe(mimeType);
			expect(result.bytes).toBe(bytes);
		}
	});

	it("supports Photon fallback lossless WebP encoding and lossless WebP-to-PNG transcoding", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(128, 128);
		const png = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.png()
			.toBuffer();

		const photonWebp = await encodeLosslessWebpInProcess(png);
		if (photonWebp === null) {
			throw new Error("Expected Photon WebP output");
		}
		const [origPixels, photonPixels] = await Promise.all([
			sharp(png).ensureAlpha().raw().toBuffer(),
			sharp(photonWebp).ensureAlpha().raw().toBuffer(),
		]);
		expect(photonPixels.equals(origPixels)).toBe(true);

		const roundTrippedPng = await transcodeWebpToPng(photonWebp);
		if (roundTrippedPng === null) {
			throw new Error("Expected round-tripped PNG output");
		}
		const pngPixels = await sharp(roundTrippedPng).ensureAlpha().raw().toBuffer();
		expect(pngPixels.equals(origPixels)).toBe(true);
	});

	it("runs lossless WebP compression in processImage even when autoResizeImages is false, without noisy hints", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(256, 256);
		const png = await sharp(rgba, { raw: { width: 256, height: 256, channels: 4 } })
			.png()
			.toBuffer();

		const result = await processImage(png, "image/png", { autoResizeImages: false });
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.mimeType).toBe("image/webp");
		expect(result.hints).toEqual([]);
		expect(Buffer.from(result.data, "base64").byteLength).toBeLessThan(png.byteLength);
	});

	it("avoids lossy resize when lossless WebP brings a within-dimension PNG below maxBytes", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(256, 256);
		const png = await sharp(rgba, { raw: { width: 256, height: 256, channels: 4 } })
			.png({ compressionLevel: 1 })
			.toBuffer();
		const lossless = await compressImageLosslessly(png, "image/png");
		expect(lossless.compressed).toBe(true);

		const pngBase64Size = Math.ceil(png.byteLength / 3) * 4;
		const webpBase64Size = Math.ceil(lossless.bytes.byteLength / 3) * 4;
		expect(webpBase64Size).toBeLessThan(pngBase64Size);

		// Cap between the WebP and PNG base64 sizes: lossless WebP fits without lossy resize.
		const capBetween = Math.floor((webpBase64Size + pngBase64Size) / 2);
		vi.mocked(resizeImage).mockClear();
		const result = await processImage(png, "image/png", {
			autoResizeImages: true,
			resizeOptions: { maxWidth: 2000, maxHeight: 2000, maxBytes: capBetween },
		});

		expect(resizeImage).not.toHaveBeenCalled();
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.mimeType).toBe("image/webp");
		expect(result.hints).toEqual([]);
		const outPixels = await sharp(Buffer.from(result.data, "base64")).ensureAlpha().raw().toBuffer();
		const origPixels = await sharp(png).ensureAlpha().raw().toBuffer();
		expect(outPixels.equals(origPixels)).toBe(true);
	});

	it("preserves abort signal checks on the lossless WebP fast path and still resizes direct WebP inputs", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(128, 128);
		const png = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.png()
			.toBuffer();
		const webp = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.webp({ lossless: true })
			.toBuffer();

		const aborted = new AbortController();
		aborted.abort(new Error("user cancelled"));
		vi.mocked(resizeImage).mockClear();
		await expect(processImage(png, "image/png", { autoResizeImages: true, signal: aborted.signal })).rejects.toThrow(
			"user cancelled",
		);
		expect(resizeImage).not.toHaveBeenCalled();

		vi.mocked(resizeImage).mockClear();
		const webpResult = await processImage(webp, "image/webp", { autoResizeImages: true });
		expect(webpResult.ok).toBe(true);
		expect(resizeImage).toHaveBeenCalledTimes(1);
	});

	it("compresses PNG images inside custom extension messages before appending to session history", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(128, 128);
		const png = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.png()
			.toBuffer();

		const sessionManager = SessionManager.inMemory(process.cwd());
		const settingsManager = SettingsManager.inMemory({ images: { autoResize: false } });
		const { session } = await createAgentSession({
			cwd: process.cwd(),
			model: claudeSonnet45,
			settingsManager,
			sessionManager,
		});

		try {
			await session.sendCustomMessage({
				customType: "test-screenshot",
				content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }],
				display: true,
			});

			const entries = sessionManager.getEntries();
			const custom = entries.find((entry) => entry.type === "custom_message");
			expect(custom?.type).toBe("custom_message");
			if (custom?.type !== "custom_message" || !Array.isArray(custom.content)) {
				return;
			}
			const block = custom.content[0];
			expect(block.type).toBe("image");
			if (block.type !== "image") {
				return;
			}
			expect(block.mimeType).toBe("image/webp");
			expect(Buffer.from(block.data, "base64").byteLength).toBeLessThan(png.byteLength);
		} finally {
			await session.dispose();
		}
	});

	it("drains concurrent lossless WebP bursts cleanly across queue handoffs and sharp errors", async () => {
		const sharp = requireSharp();
		const rgba = createScreenshotLikeRgba(128, 128);
		const png = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
			.png()
			.toBuffer();
		const invalidBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);

		const results = await Promise.all([
			encodeLosslessWebp(png),
			encodeLosslessWebp(invalidBytes),
			encodeLosslessWebp(png),
			encodeLosslessWebp(png),
			encodeLosslessWebp(invalidBytes),
			encodeLosslessWebp(png),
		]);

		expect(results[0]).not.toBeNull();
		expect(results[1]).toBeNull();
		expect(results[2]).not.toBeNull();
		expect(results[3]).not.toBeNull();
		expect(results[4]).toBeNull();
		expect(results[5]).not.toBeNull();

		// Follow-up encode verifies no concurrency slot leaked during queued handoffs or errors.
		const followUp = await encodeLosslessWebp(png);
		expect(followUp).not.toBeNull();
	});
});
