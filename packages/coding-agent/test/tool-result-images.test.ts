import { crc32, deflateSync } from "node:zlib";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createReadTool } from "../src/core/tools/read.ts";
import * as imageProcess from "../src/utils/image-process.ts";
import type { ToolResultContent } from "../src/utils/tool-result-images.ts";
import { normalizeToolResultImages } from "../src/utils/tool-result-images.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function pngChunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, "ascii");
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), body])), 0);
	return Buffer.concat([header, body, checksum]);
}

/** Build an 8-bit grayscale PNG of arbitrary dimensions without pulling in an encoder. */
function createPng(width: number, height: number): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 0; // color type: grayscale
	const raw = Buffer.alloc((width + 1) * height);
	for (let row = 0; row < height; row++) {
		raw.fill(row % 256, row * (width + 1) + 1, (row + 1) * (width + 1));
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function createTinyBmp1x1Red24bpp(): Buffer {
	const buffer = Buffer.alloc(58);
	buffer.write("BM", 0, "ascii");
	buffer.writeUInt32LE(buffer.length, 2);
	buffer.writeUInt32LE(54, 10);
	buffer.writeUInt32LE(40, 14);
	buffer.writeInt32LE(1, 18);
	buffer.writeInt32LE(1, 22);
	buffer.writeUInt16LE(1, 26);
	buffer.writeUInt16LE(24, 28);
	buffer.writeUInt32LE(0, 30);
	buffer.writeUInt32LE(4, 34);
	buffer[56] = 0xff;
	return buffer;
}

function imageBlock(bytes: Buffer, mimeType: string): ToolResultContent {
	return { type: "image", data: bytes.toString("base64"), mimeType };
}

describe("normalizeToolResultImages", () => {
	it("skips an unchanged read image only under the same policy and processes hook edits and new blocks", async () => {
		const process = vi.spyOn(imageProcess, "processImage");
		try {
			const tool = createReadTool(".", {
				resizeOptions: { maxHeight: 100, maxWidth: 90 },
				operations: {
					access: async () => {},
					detectImageMimeType: async () => "image/png",
					readFile: async () => Buffer.from(TINY_PNG_BASE64, "base64"),
				},
			});
			const { content } = await tool.execute("image", { path: "tiny.png" });
			const block = content.find((entry) => entry.type === "image")!;
			const policy = { autoResizeImages: true, resizeOptions: { maxWidth: 90, maxHeight: 100 } };
			expect(await normalizeToolResultImages(content, policy)).toBe(content);
			expect(process).toHaveBeenCalledTimes(1);
			await normalizeToolResultImages([block, { ...block }], policy);
			expect(process).toHaveBeenCalledTimes(2);
			await normalizeToolResultImages(content, { ...policy, autoResizeImages: false });
			await normalizeToolResultImages(content, {
				...policy,
				resizeOptions: { ...policy.resizeOptions, maxBytes: 1024 },
			});
			expect(process).toHaveBeenCalledTimes(4);
			block.mimeType = "image/jpeg";
			await normalizeToolResultImages(content, policy);
			block.mimeType = "image/png";
			block.data = createPng(2, 1).toString("base64");
			await normalizeToolResultImages(content, policy);
			expect(process).toHaveBeenCalledTimes(6);
		} finally {
			process.mockRestore();
		}
	});

	it("returns the original array when there are no image blocks", async () => {
		const content: ToolResultContent[] = [{ type: "text", text: "no images here" }];

		expect(await normalizeToolResultImages(content)).toBe(content);
	});

	it("returns the original array when images are already within limits", async () => {
		const content: ToolResultContent[] = [
			{ type: "text", text: "screenshot" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		];

		expect(await normalizeToolResultImages(content)).toBe(content);
	});

	it("resizes oversized images and reports the original dimensions", async () => {
		const content: ToolResultContent[] = [imageBlock(createPng(2400, 4800), "image/png")];

		const normalized = await normalizeToolResultImages(content);

		expect(normalized).not.toBe(content);
		expect(normalized).toHaveLength(2);
		const image = normalized[0];
		expect(image.type).toBe("image");
		if (image.type !== "image") return;
		const dims = getImageDimensions(image.data, image.mimeType);
		expect(dims).not.toBeNull();
		expect(dims!.widthPx).toBeLessThanOrEqual(2000);
		expect(dims!.heightPx).toBeLessThanOrEqual(2000);
		const note = normalized[1];
		expect(note.type).toBe("text");
		if (note.type !== "text") return;
		expect(note.text).toContain("original 2400x4800");
	});

	it("preserves full dimensions while compressing PNGs losslessly when auto-resize is disabled", async () => {
		const content: ToolResultContent[] = [imageBlock(createPng(2400, 4800), "image/png")];

		const normalized = await normalizeToolResultImages(content, { autoResizeImages: false });

		expect(normalized).toHaveLength(1);
		const image = normalized[0];
		expect(image?.type).toBe("image");
		if (image?.type !== "image") return;
		expect(image.mimeType).toBe("image/webp");
		expect(image.data.length).toBeLessThan((content[0] as { data: string }).data.length);
		expect(getImageDimensions(image.data, image.mimeType)).toEqual({ widthPx: 2400, heightPx: 4800 });
	});

	it("converts unsupported image formats even when auto-resize is disabled", async () => {
		const content: ToolResultContent[] = [imageBlock(createTinyBmp1x1Red24bpp(), "image/bmp")];

		const normalized = await normalizeToolResultImages(content, { autoResizeImages: false });

		expect(normalized).not.toBe(content);
		expect(normalized[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(normalized[1]).toMatchObject({
			type: "text",
			text: "[Image converted from image/bmp to image/png.]",
		});
	});

	it("keeps undecodable images instead of dropping tool output", async () => {
		const content: ToolResultContent[] = [{ type: "image", data: "bm90LWFuLWltYWdl", mimeType: "image/png" }];

		expect(await normalizeToolResultImages(content)).toBe(content);
	});

	it("preserves surrounding text blocks and their order", async () => {
		const content: ToolResultContent[] = [
			{ type: "text", text: "before" },
			imageBlock(createPng(2400, 100), "image/png"),
			{ type: "text", text: "after" },
		];

		const normalized = await normalizeToolResultImages(content);

		expect(normalized.map((block) => block.type)).toEqual(["text", "image", "text", "text"]);
		expect(normalized[0]).toEqual({ type: "text", text: "before" });
		expect(normalized[3]).toEqual({ type: "text", text: "after" });
	});
});
