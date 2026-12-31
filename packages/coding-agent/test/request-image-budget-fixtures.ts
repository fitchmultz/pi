import { crc32, deflateSync } from "node:zlib";
import type { Api, ImageContent, InputContent, JsonObject, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { encodeLosslessWebp } from "../src/utils/image-lossless.ts";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngChunk(type: string, data: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(data.length);
	header.write(type, 4, "ascii");
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(data, crc32(header.subarray(4))));
	return Buffer.concat([header, data, checksum]);
}

function encodePng(width: number, height: number, colorType: number, data: Buffer): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = colorType;
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(data, { level: 1 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

/** Generate a poorly compressible PNG with repeatable bytes for resize and omission cases. */
export function makeNoisyPngBase64(width: number, height: number, seed: number): string {
	const stride = 1 + width * 3;
	const raw = Buffer.alloc(stride * height);
	let state = Math.imul(seed, 2654435761) >>> 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			const offset = y * stride + 1 + x * 3;
			raw[offset] = (x * 7 + y * 3 + (state >>> 24)) & 0xff;
			raw[offset + 1] = (x * 5 + y * 11 + ((state >>> 16) & 0xff)) & 0xff;
			raw[offset + 2] = (x * 13 + y * 2 + ((state >>> 8) & 0xff)) & 0xff;
		}
	}
	return encodePng(width, height, 2, raw).toString("base64");
}

/** Generate a flat UI-like image that compresses well without changing its pixels. */
export function makeUiPngBuffer(width: number, height: number): Buffer {
	const rows = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) {
		const rowStart = y * (width * 4 + 1);
		rows[rowStart] = 0;
		for (let x = 0; x < width; x++) {
			const idx = rowStart + 1 + x * 4;
			const stripe = Math.floor(x / 16) + Math.floor(y / 16);
			rows[idx] = (stripe * 53) & 0xff;
			rows[idx + 1] = (stripe * 97) & 0xff;
			rows[idx + 2] = (stripe * 193) & 0xff;
			rows[idx + 3] = 255;
		}
	}
	return encodePng(width, height, 6, rows);
}

export function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		inputLimits: {
			maxRequestBytes: 100 * 1024 * 1024,
			images: { maxPerRequest: 3600 },
		},
		...overrides,
	};
}

export function imagePart(data: string, mimeType = "image/png"): ImageContent {
	return { type: "image", data, mimeType };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

export function requireImage(part: InputContent | undefined): ImageContent {
	if (part?.type !== "image") {
		throw new Error("Expected image content part");
	}
	return part;
}

export async function requireLosslessWebp(pngBytes: Buffer): Promise<Uint8Array> {
	const encoded = await encodeLosslessWebp(pngBytes);
	if (!encoded) {
		throw new Error("Expected lossless WebP encoding");
	}
	return encoded;
}

export function toolResultWithImage(id: string, data: string, details?: JsonObject): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: `Read ${id}` }, imagePart(data)],
		...(details ? { details } : {}),
		timestamp: Date.now(),
	};
}
