import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
	type Api,
	type ClassifierContext,
	type ClassifierModel,
	cleanupSessionResources,
	createAssistantMessageEventStream,
	createProvider,
	type DocumentAttachment,
	type FetchFunction,
	type ImageContent,
	type InputContent,
	type JsonObject,
	type Message,
	type Model,
	normalizeContext,
	type Tool,
	type ToolResultMessage,
	type TranscriptContext,
	type UserMessage,
	type VideoContent,
} from "@earendil-works/pi-ai";
import {
	stream as interactionsStream,
	streamSimple as interactionsStreamSimple,
} from "@earendil-works/pi-ai/api/google-interactions";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import {
	createRequestImageFitCache,
	fitClassifierImagesForModel,
	fitContextImagesToRequestLimit,
	measureInlineRequestBytes,
	resolveEffectiveImageRequestLimits,
} from "../src/core/request-image-budget.ts";
import { compressImageLosslessly, encodeLosslessWebp } from "../src/utils/image-lossless.ts";
import { processImage } from "../src/utils/image-process.ts";
import { loadSharp } from "../src/utils/sharp.ts";

/** Build a valid, noisy PNG of width×height with a deterministic seed so Photon decodes and compresses it cleanly. */
function makeNoisyPngBase64(width: number, height: number, seed: number): string {
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		crcTable[n] = c >>> 0;
	}
	const crc32 = (buf: Uint8Array): number => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) {
			c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
		}
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Uint8Array): Buffer => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const typeBytes = Buffer.from(type, "ascii");
		const payload = Buffer.concat([typeBytes, data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(payload), 0);
		return Buffer.concat([len, payload, crc]);
	};

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	// Pseudo-random per-pixel gradient + noise so PNG compresses poorly while JPEG compresses strongly.
	const stride = 1 + width * 3;
	const raw = Buffer.alloc(stride * height);
	let state = (seed * 2654435761) >>> 0;
	for (let y = 0; y < height; y++) {
		const row = y * stride;
		raw[row] = 0;
		for (let x = 0; x < width; x++) {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			const offset = row + 1 + x * 3;
			raw[offset] = ((x * 7 + y * 3 + (state >>> 24)) & 0xff) >>> 0;
			raw[offset + 1] = ((x * 5 + y * 11 + ((state >>> 16) & 0xff)) & 0xff) >>> 0;
			raw[offset + 2] = ((x * 13 + y * 2 + ((state >>> 8) & 0xff)) & 0xff) >>> 0;
		}
	}

	const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	const png = Buffer.concat([
		sig,
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw, { level: 1 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
	return png.toString("base64");
}

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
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

function imagePart(data: string, mimeType = "image/png"): ImageContent {
	return { type: "image", data, mimeType };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

function requireToolResult(message: Message | undefined): ToolResultMessage {
	if (message?.role !== "toolResult") {
		throw new Error("Expected toolResult message");
	}
	return message;
}

function requireUserMessage(message: Message | undefined): UserMessage {
	if (message?.role !== "user") {
		throw new Error("Expected user message");
	}
	return message;
}

function requireImage(part: InputContent | undefined): ImageContent {
	if (part?.type !== "image") {
		throw new Error("Expected image content part");
	}
	return part;
}

function requireSharp() {
	const sharp = loadSharp();
	if (!sharp) {
		throw new Error("Expected sharp to be available");
	}
	return sharp;
}

async function requireLosslessWebp(pngBytes: Buffer): Promise<Uint8Array> {
	const encoded = await encodeLosslessWebp(pngBytes);
	if (!encoded) {
		throw new Error("Expected lossless WebP encoding");
	}
	return encoded;
}

function toolResultWithImage(id: string, data: string, details?: JsonObject): ToolResultMessage {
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

describe("resolveEffectiveImageRequestLimits", () => {
	it("reads configured model inputLimits without hostname special-casing", () => {
		const configured = resolveEffectiveImageRequestLimits(makeModel());
		expect(configured?.maxRequestBytes).toBe(100 * 1024 * 1024);
		expect(configured?.maxImagesPerRequest).toBe(3600);

		const gatewayConfigured = resolveEffectiveImageRequestLimits(
			makeModel({
				baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/workos/google-ai-studio/v1beta",
				inputLimits: { maxRequestBytes: 32 * 1024 * 1024 },
			}),
		);
		expect(gatewayConfigured?.maxRequestBytes).toBe(32 * 1024 * 1024);

		const unlimited = resolveEffectiveImageRequestLimits(makeModel({ inputLimits: undefined }));
		expect(unlimited).toBeUndefined();

		const textOnly = resolveEffectiveImageRequestLimits(makeModel({ input: ["text"] }));
		expect(textOnly).toBeUndefined();
	});

	it("applies provider-level inputLimits from models.json while letting modelOverrides specialize them", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-provider-input-limits-"));
		const modelsPath = join(dir, "models.json");
		try {
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						google: {
							baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/workos/google-ai-studio/v1beta",
							inputLimits: {
								maxRequestBytes: 33554432,
							},
							modelOverrides: {
								"gemini-4-carbon": {
									inputLimits: {
										maxRequestBytes: 16777216,
									},
								},
							},
						},
					},
				}),
			);

			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory({ google: { type: "api_key", key: "test-key" } }),
				modelsPath,
			});

			const neon = runtime.getModel("google", "gemini-4-neon");
			const carbon = runtime.getModel("google", "gemini-4-carbon");
			expect(neon?.inputLimits?.maxRequestBytes).toBe(33554432);
			expect(neon?.inputLimits?.images?.maxPerRequest).toBe(3600);
			expect(carbon?.inputLimits?.maxRequestBytes).toBe(16777216);
			expect(carbon?.inputLimits?.images?.maxPerRequest).toBe(3600);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("fitContextImagesToRequestLimit", () => {
	const img1 = makeNoisyPngBase64(320, 200, 1);
	const img2 = makeNoisyPngBase64(320, 200, 2);
	const img3 = makeNoisyPngBase64(320, 200, 3);

	const pdf = { type: "document", filename: "résumé.pdf", mimeType: "application/pdf" } as const;
	const file = { kind: "file", path: "/private/report.pdf", size: 3001, mtimeMs: 123 } as const;

	it("sizes local documents as inline data, including page options, and URIs as references", async () => {
		const options = { startPage: 2, endPage: 3 };
		const local: DocumentAttachment = { ...pdf, source: file, options };
		const inline: DocumentAttachment = { ...pdf, data: Buffer.alloc(file.size).toString("base64"), options };
		const uri: DocumentAttachment = { ...pdf, source: { kind: "uri", uri: "https://example.com/report.pdf" } };
		const context = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [uri, local] }],
		});
		const maxRequestBytes = Buffer.byteLength(JSON.stringify([{ role: "user", content: [uri, inline] }]));
		expect(measureInlineRequestBytes(context.messages)).toBe(maxRequestBytes);
		const model = makeModel({ input: ["text", "document"], inputLimits: { maxRequestBytes } });
		expect(await fitContextImagesToRequestLimit(model, context)).toBe(context);
		const smaller = { ...model, inputLimits: { maxRequestBytes: 500 } };
		const fitted = await fitContextImagesToRequestLimit(smaller, context);
		expect(fitted.messages[0].content).toEqual([
			uri,
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
		expect(context.messages[0].content).toEqual([uri, local]);
	});

	it("keeps the newest documents and recordings in order across user and tool messages", async () => {
		const data = Buffer.alloc(file.size).toString("base64");
		const audio = { type: "audio", mimeType: "audio/wav", data } as const;
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data };
		const old: DocumentAttachment = { ...pdf, data };
		const latest: DocumentAttachment = { ...pdf, source: file };
		const caption = { type: "text", text: "compare" } as const;
		const context = normalizeContext({
			messages: [
				{ role: "user", timestamp: 1, content: [audio, old] },
				{ ...toolResultWithImage("docs", img1), content: [video, caption, latest] },
			],
		});
		const model = makeModel({
			input: ["text", "audio", "video", "document"],
			inputLimits: { maxRequestBytes: 9000 },
		});
		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
		expect(fitted.messages[1]).toBe(context.messages[1]);
		expect(measureInlineRequestBytes(fitted.messages)).toBeLessThanOrEqual(9000);
	});

	it("keeps a reserved document when a newer image cannot shrink enough", async () => {
		const document: DocumentAttachment = { ...pdf, source: file };
		const context = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [document, imagePart(img1)] }],
		});
		const maxRequestBytes = measureInlineRequestBytes([
			{
				role: "user",
				timestamp: 1,
				content: [document, { type: "text", text: "[Image omitted: exceeds model request size limit.]" }],
			},
		]);
		const model = makeModel({ input: ["text", "image", "document"], inputLimits: { maxRequestBytes } });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted.messages[0].content).toEqual([
			document,
			{ type: "text", text: "[Image omitted: exceeds model request size limit.]" },
		]);
	});

	it("omits an unfit local document before resizing a fitting image", async () => {
		const document: DocumentAttachment = { ...pdf, source: { ...file, size: img1.length } };
		const image = imagePart(img1);
		const context = normalizeContext({ messages: [{ role: "user", timestamp: 1, content: [image, document] }] });
		const model = makeModel({
			input: ["text", "image", "document"],
			inputLimits: { maxRequestBytes: img1.length + 500 },
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			image,
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
		]);
		expect(cache.size).toBe(0);
	});

	it("does not request local document bytes when text alone exceeds the limit", async () => {
		const document: DocumentAttachment = { ...pdf, source: file };
		const text = { type: "text", text: "x".repeat(1000) } as const;
		const image = imagePart(img1);
		const context = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [text, document, image] }],
		});
		const model = makeModel({ input: ["text", "image", "document"], inputLimits: { maxRequestBytes: 500 } });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted.messages[0].content).toEqual([
			text,
			{ type: "text", text: "[Document omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Image omitted: exceeds model request size limit.]" },
		]);
	});

	it("budgets audio bytes oldest first without applying image count or resize limits to audio", async () => {
		const audio = { type: "audio" as const, data: Buffer.alloc(3000).toString("base64"), mimeType: "audio/wav" };
		const model = makeModel({
			input: ["text", "audio"],
			inputLimits: { maxRequestBytes: 5000 },
		});
		const context = normalizeContext({
			messages: [
				{ role: "user", timestamp: 1, content: [audio] },
				{ ...toolResultWithImage("call", img1), content: [audio] },
			],
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
		]);
		expect(fitted.messages[1].content).toEqual([audio]);
		expect(context.messages[0].content).toEqual([audio]);
		const mixed = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [audio, imagePart("YWJj"), audio] }],
		});
		const mixedModel = makeModel({
			input: ["text", "image", "audio"],
			inputLimits: { maxRequestBytes: 9000, images: { maxPerMessage: 1, maxPerRequest: 1, maxBase64Bytes: 4 } },
		});
		expect(await fitContextImagesToRequestLimit(mixedModel, mixed, cache)).toBe(mixed);
		expect(cache.size).toBe(0);
	});

	it.each([
		["openai-responses", "audio/flac"],
		["openai-codex-responses", "audio/flac"],
		["azure-openai-responses", "audio/flac"],
		["openai-completions", "audio/mp4"],
	] as const)("keeps a fitting WAV when a later recording cannot be sent via %s", async (api, mimeType) => {
		const model = makeModel({ api, input: ["text", "audio"], inputLimits: { maxRequestBytes: 1000 } });
		const wav = { type: "audio" as const, mimeType: "audio/wav", data: Buffer.alloc(450).toString("base64") };
		const unsupported = { ...wav, mimeType, data: Buffer.alloc(1500).toString("base64") };
		const context = normalizeContext({ messages: [{ role: "user", timestamp: 1, content: [wav, unsupported] }] });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		const fittedContent = fitted.messages[0].content;
		if (!Array.isArray(fittedContent)) {
			throw new Error("Expected array content");
		}
		expect(fittedContent).toHaveLength(2);
		expect(fittedContent[0]).toEqual(wav);
		expect(Object.keys(fittedContent[1]).toSorted()).toEqual(["text", "type"]);
		expect(fittedContent[1].type).toBe("text");
		if (fittedContent[1].type !== "text") {
			throw new Error("Expected text omission block");
		}
		expect(fittedContent[1].text).toContain("audio omitted");
		expect(context.messages[0].content).toEqual([wav, unsupported]);
	});

	it("does not resize an image to make room for an unsupported tool recording", async () => {
		const model = makeModel({
			api: "openai-responses",
			input: ["text", "image", "audio"],
			inputLimits: { maxRequestBytes: img1.length + 1000 },
		});
		const image = imagePart(img1);
		const flac = { type: "audio" as const, mimeType: "audio/flac", data: Buffer.alloc(3000).toString("base64") };
		const context = normalizeContext({
			messages: [{ ...toolResultWithImage("clip", img1), content: [image, flac] }],
		});
		const fitted = await fitContextImagesToRequestLimit(model, context);
		const fittedContent = fitted.messages[0].content;
		if (!Array.isArray(fittedContent)) {
			throw new Error("Expected array content");
		}
		expect(fittedContent).toHaveLength(2);
		expect(fittedContent[0]).toEqual(image);
		expect(Object.keys(fittedContent[1]).toSorted()).toEqual(["text", "type"]);
		expect(fittedContent[1].type).toBe("text");
		if (fittedContent[1].type !== "text") {
			throw new Error("Expected text omission block");
		}
		expect(fittedContent[1].text).toContain("audio omitted");
		expect(await fitContextImagesToRequestLimit(makeModel({ input: ["text", "image", "audio"] }), context)).toBe(
			context,
		);
	});

	it("counts the full omission text when it is larger than a short unsupported clip", async () => {
		const wav = { type: "audio" as const, mimeType: "audio/wav", data: Buffer.alloc(450).toString("base64") };
		const flac = { type: "audio" as const, mimeType: "audio/flac", data: "YQ==" };
		const message = { role: "user" as const, content: [wav, flac] };
		const maxRequestBytes = Buffer.byteLength(JSON.stringify([message])) + 1;
		const model = makeModel({ api: "openai-responses", input: ["text", "audio"], inputLimits: { maxRequestBytes } });
		const context = normalizeContext({ messages: [{ ...message, timestamp: 1 }] });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		const fittedContent = fitted.messages[0].content;
		if (!Array.isArray(fittedContent)) {
			throw new Error("Expected array content");
		}
		expect(fittedContent).toHaveLength(2);
		expect(fittedContent[0]).toEqual({ type: "text", text: "[Audio omitted: exceeds model request size limit.]" });
		expect(Object.keys(fittedContent[1]).toSorted()).toEqual(["text", "type"]);
		expect(fittedContent[1].type).toBe("text");
		if (fittedContent[1].type !== "text") {
			throw new Error("Expected text omission block");
		}
		expect(fittedContent[1].text).toContain("audio omitted");
	});

	it("projects unsupported audio before sizing images and preserves the original for a model switch", async () => {
		const audio = { type: "audio" as const, data: Buffer.alloc(3000).toString("base64"), mimeType: "audio/wav" };
		const image = imagePart("YWJj");
		const context = normalizeContext({
			messages: [{ role: "user", timestamp: 1, content: [audio, image] }],
		});
		const model = makeModel({ inputLimits: { maxRequestBytes: 500 } });
		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "(audio omitted: model does not support audio)" },
			image,
		]);
		expect(context.messages[0].content).toEqual([audio, image]);
	});

	it("measures video files as inline data and prepared references only at their serialized size", async () => {
		const videoFile = {
			type: "video",
			mimeType: "video/mp4",
			source: { kind: "file", path: "/private/clip.mp4", size: 3001, mtimeMs: 123 },
			options: { fps: 2 },
		} satisfies VideoContent;
		const inline: VideoContent = {
			type: "video",
			mimeType: videoFile.mimeType,
			data: Buffer.alloc(videoFile.source.size).toString("base64"),
			options: videoFile.options,
		};
		const uri: VideoContent = {
			type: "video",
			mimeType: videoFile.mimeType,
			source: { kind: "uri", uri: "gs://b/v" },
		};
		const client: VideoContent = {
			type: "video",
			mimeType: videoFile.mimeType,
			source: { kind: "client", videoId: "id" },
		};
		const context = (video: VideoContent) =>
			normalizeContext({
				messages: [
					{ role: "user", timestamp: 1, content: [uri, video] },
					{ ...toolResultWithImage("call", img1, { local: img1 }), content: [client] },
				],
			});
		const prepared = context(uri);
		const bytes = measureInlineRequestBytes(prepared.messages);
		expect(bytes).toBe(
			Buffer.byteLength(
				JSON.stringify([
					{ role: "user", content: [uri, uri] },
					{ role: "toolResult", toolCallId: "call", toolName: "read", isError: false, content: [client] },
				]),
			),
		);
		expect(measureInlineRequestBytes(context(videoFile).messages)).toBe(
			measureInlineRequestBytes(context(inline).messages),
		);
		expect(measureInlineRequestBytes(context(videoFile).messages)).toBeGreaterThan(4000);
		const model = makeModel({ input: ["text", "video"], inputLimits: { maxRequestBytes: 500 } });
		expect(await fitContextImagesToRequestLimit(model, prepared)).toBe(prepared);
		expect((await fitContextImagesToRequestLimit(model, context(inline))).messages[0].content).toEqual([
			uri,
			{ type: "text", text: "[Video omitted: exceeds model request size limit.]" },
		]);
		const unsupported = await fitContextImagesToRequestLimit(makeModel(), prepared);
		expect(unsupported.messages.map((message) => message.content)).toEqual([
			[{ type: "text", text: "(video omitted: model does not support video)" }],
			[{ type: "text", text: "(tool video omitted: model does not support video)" }],
		]);
		expect(prepared.messages.map((message) => message.content)).toEqual([[uri, uri], [client]]);
	});

	it("omits unfit video before resizing images and keeps the original for a model switch", async () => {
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "YWJj".repeat(img1.length) };
		const image = imagePart(img1);
		const context = normalizeContext({ messages: [{ role: "user", timestamp: 1, content: [image, video] }] });
		const model = makeModel({
			input: ["text", "image", "video"],
			inputLimits: { maxRequestBytes: img1.length + 500 },
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			image,
			{ type: "text", text: "[Video omitted: exceeds model request size limit.]" },
		]);
		expect(cache.size).toBe(0);
		expect(context.messages[0].content).toEqual([image, video]);
		expect(
			await fitContextImagesToRequestLimit({ ...model, inputLimits: { maxRequestBytes: 2_000_000 } }, context),
		).toBe(context);
	});

	it("returns the exact same context untouched when request fits inside maxRequestBytes (even with large local toolResult details)", async () => {
		const model = makeModel({
			inputLimits: { maxRequestBytes: img1.length * 4, images: { maxPerRequest: 10 } },
		});
		const context = normalizeContext({
			messages: [
				toolResultWithImage("call_1", img1, { hugeLocalMetadata: "x".repeat(img1.length * 6) }),
				toolResultWithImage("call_2", img2),
			],
		});

		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted).toBe(context);
	});

	it("shrinks oldest images first when over maxRequestBytes, keeping newest full-size untouched and never mutating saved history", async () => {
		const singleLen = img1.length;
		const model = makeModel({
			inputLimits: {
				maxRequestBytes: Math.floor(singleLen * 2.5),
				images: { maxPerRequest: 10, resize: { maxWidth: 200, maxHeight: 200, jpegQuality: 70 } },
			},
		});

		const originalMessages = [
			toolResultWithImage("call_1", img1),
			toolResultWithImage("call_2", img2),
			toolResultWithImage("call_3", img3),
		];
		const context = normalizeContext({ messages: originalMessages });
		const cache = createRequestImageFitCache();

		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted).not.toBe(context);

		const m0 = requireToolResult(fitted.messages[0]);
		const m1 = requireToolResult(fitted.messages[1]);
		const m2 = requireToolResult(fitted.messages[2]);

		const fittedImg0 = m0.content.find((p): p is ImageContent => p.type === "image");
		const fittedImg1 = m1.content.find((p): p is ImageContent => p.type === "image");
		const fittedImg2 = m2.content.find((p): p is ImageContent => p.type === "image");

		expect(fittedImg0).toBeDefined();
		if (!fittedImg0) {
			throw new Error("Expected fitted image 0");
		}
		expect(fittedImg0.data.length).toBeLessThan(img1.length);
		expect(m0.content.some((p) => p.type === "text" && p.text.includes("original 320x200"))).toBe(true);
		expect(fittedImg1?.data).toBe(img2);
		expect(fittedImg2?.data).toBe(img3);

		// Original saved history objects were never mutated.
		expect(requireImage(originalMessages[0].content[1]).data).toBe(img1);

		// Second call with the same cache produces byte-identical output (prompt-cache prefix stability).
		const fittedAgain = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fittedAgain.messages).toEqual(fitted.messages);
	});

	it("compresses uncompressed PNGs within 2000x2000 without downscaling or emitting a no-op dimension note, keeping prefix byte-identical as later turns append", async () => {
		const img4 = makeNoisyPngBase64(320, 200, 4);
		const model = makeModel({
			inputLimits: {
				maxRequestBytes: Math.floor(img1.length * 2.8),
				images: { maxPerRequest: 10 },
			},
		});
		const cache = createRequestImageFitCache();

		const turn1 = normalizeContext({
			messages: [
				toolResultWithImage("call_1", img1),
				toolResultWithImage("call_2", img2),
				toolResultWithImage("call_3", img3),
			],
		});
		const fitted1 = await fitContextImagesToRequestLimit(model, turn1, cache);
		const m0Turn1 = requireToolResult(fitted1.messages[0]);
		const out0Turn1 = m0Turn1.content.find((p): p is ImageContent => p.type === "image");
		expect(out0Turn1?.mimeType).toBe("image/jpeg");
		if (!out0Turn1) {
			throw new Error("Expected fitted image in turn 1");
		}
		expect(out0Turn1.data.length).toBeLessThan(img1.length);
		expect(m0Turn1.content.some((p) => p.type === "text" && p.text.includes("Multiply x coordinates"))).toBe(false);
		expect(requireToolResult(fitted1.messages[2]).content.find((p) => p.type === "image")).toEqual(imagePart(img3));

		const turn2 = normalizeContext({
			messages: [...turn1.messages, toolResultWithImage("call_4", img4)],
		});
		const fitted2 = await fitContextImagesToRequestLimit(model, turn2, cache);
		expect(fitted2.messages[0]).toEqual(fitted1.messages[0]);
		expect(requireToolResult(fitted2.messages[3]).content.find((p) => p.type === "image")).toEqual(imagePart(img4));
	});

	it("enforces maxPerMessage and maxPerRequest by omitting oldest images while keeping newest", async () => {
		const model = makeModel({
			inputLimits: {
				maxRequestBytes: 100 * 1024 * 1024,
				images: { maxPerMessage: 2, maxPerRequest: 3 },
			},
		});
		const userMsg: UserMessage = {
			role: "user",
			content: [imagePart(img1), imagePart(img2), imagePart(img3)],
			timestamp: Date.now(),
		};
		const context = normalizeContext({
			messages: [toolResultWithImage("call_old", img1), toolResultWithImage("call_mid", img2), userMsg],
		});

		const fitted = await fitContextImagesToRequestLimit(model, context);

		const fittedUser = requireUserMessage(fitted.messages[2]);
		if (typeof fittedUser.content === "string") {
			throw new Error("Expected array user content");
		}
		expect(fittedUser.content[0]).toEqual({
			type: "text",
			text: "[Image omitted: exceeds model per-message image limit.]",
		});
		expect(requireImage(fittedUser.content[1]).data).toBe(img2);
		expect(requireImage(fittedUser.content[2]).data).toBe(img3);

		const fittedOld = requireToolResult(fitted.messages[0]);
		expect(fittedOld.content[1]).toEqual({
			type: "text",
			text: "[Image omitted: exceeds model per-request image limit.]",
		});
		expect(requireToolResult(fitted.messages[1]).content[1]).toEqual(imagePart(img2));
	});

	it.each([1, 2])("preserves a newer image over budget with %i audio attachments", async (count) => {
		const model = makeModel({
			input: ["text", "image", "audio"],
			inputLimits: { maxRequestBytes: img1.length * 2 * count },
		});
		const clips = Array.from({ length: count }, (_, index) => ({
			type: "audio" as const,
			mimeType: "audio/wav",
			data: Buffer.alloc(img1.length * 2, index).toString("base64"),
		}));
		const image = imagePart(img1);
		const context = normalizeContext({
			messages: [
				{ role: "user", timestamp: 1, content: clips },
				{ role: "user", timestamp: 2, content: [image] },
			],
		});
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
			...clips.slice(1),
		]);
		expect(fitted.messages[1].content[0]).toBe(image);
		expect(cache.size).toBe(0);
		expect(context.messages[0].content[0]).toMatchObject({ type: "audio" });
	});

	it("omits media without resizing or changing history when text alone already exceeds maxRequestBytes", async () => {
		const model = makeModel({
			input: ["text", "image", "audio", "video"],
			inputLimits: { maxRequestBytes: 5_000 },
		});
		const text = { type: "text", text: "a".repeat(10_000) } as const;
		const content: InputContent[] = [
			text,
			imagePart(img1),
			{ type: "audio", mimeType: "audio/wav", data: "YQ==" },
			{ type: "video", mimeType: "video/mp4", data: "Yg==" },
		];
		const context = normalizeContext({
			messages: [{ role: "user", content, timestamp: Date.now() }],
		});

		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(model, context, cache);
		expect(fitted.messages[0].content).toEqual([
			text,
			{ type: "text", text: "[Image omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Audio omitted: exceeds model request size limit.]" },
			{ type: "text", text: "[Video omitted: exceeds model request size limit.]" },
		]);
		expect(cache.size).toBe(0);
		expect(context.messages[0].content).toEqual(content);
	});

	it("falls back to omitting oldest images when even resized images cannot fit a tiny byte cap", async () => {
		// Two toolResult envelopes with omitted placeholders are ~390 bytes; a 420-byte cap leaves
		// too little room for even a minimal 1x1 PNG, exercising the Phase 5 omission fallback.
		const model = makeModel({
			inputLimits: { maxRequestBytes: 420 },
		});
		const context = normalizeContext({
			messages: [toolResultWithImage("call_1", img1), toolResultWithImage("call_2", img2)],
		});

		const fitted = await fitContextImagesToRequestLimit(model, context);
		const m0 = requireToolResult(fitted.messages[0]);
		const m1 = requireToolResult(fitted.messages[1]);
		expect(m0.content[1]).toEqual({ type: "text", text: "[Image omitted: exceeds model request size limit.]" });
		expect(m1.content[1]).toEqual({ type: "text", text: "[Image omitted: exceeds model request size limit.]" });
	});

	it("aborts immediately before resizing when AbortSignal is already aborted", async () => {
		const model = makeModel({
			inputLimits: { maxRequestBytes: Math.floor(img1.length * 1.2) },
		});
		const context = normalizeContext({
			messages: [toolResultWithImage("call_1", img1), toolResultWithImage("call_2", img2)],
		});
		const controller = new AbortController();
		controller.abort();

		await expect(fitContextImagesToRequestLimit(model, context, undefined, controller.signal)).rejects.toThrow(
			"Request aborted",
		);
	});

	it("applies deterministic halving tiers when gentle resize alone still exceeds maxRequestBytes and keeps earlier images byte-identical as later turns append", async () => {
		const img4 = makeNoisyPngBase64(320, 200, 4);
		// Two 320x200 noisy PNGs compress to ~115 KiB JPEG each after gentle resize (~230 KiB total).
		// Cap maxRequestBytes at 205 KiB so Phase 3 alone is insufficient and Phase 4 steps message 0
		// down to a deterministic halving tier (~72 KiB). Appending a third image keeps message 0 byte-identical.
		const model = makeModel({
			inputLimits: {
				maxRequestBytes: 205 * 1024,
				images: { maxPerRequest: 10 },
			},
		});
		const cache = createRequestImageFitCache();
		const turn1 = normalizeContext({
			messages: [toolResultWithImage("call_1", img1), toolResultWithImage("call_2", img2)],
		});

		const fitted1 = await fitContextImagesToRequestLimit(model, turn1, cache);
		const parts0 = requireToolResult(fitted1.messages[0]).content;
		const parts1 = requireToolResult(fitted1.messages[1]).content;
		const out0 = parts0.find((p): p is ImageContent => p.type === "image");
		const out1 = parts1.find((p): p is ImageContent => p.type === "image");

		expect(out0).toBeDefined();
		expect(out1).toBeDefined();
		if (!out0) {
			throw new Error("Expected fitted image 0");
		}
		expect(out0.data.length).toBeLessThan(75 * 1024);
		expect(Buffer.byteLength(JSON.stringify(fitted1.messages), "utf8")).toBeLessThanOrEqual(205 * 1024);

		// Appending a 3rd image enters Phase 4 again; message 0 must reuse the exact same halving-tier encoding.
		const turn2 = normalizeContext({
			messages: [...turn1.messages, toolResultWithImage("call_4", img4)],
		});
		const fitted2 = await fitContextImagesToRequestLimit(model, turn2, cache);
		expect(fitted2.messages[0]).toEqual(fitted1.messages[0]);
		expect(Buffer.byteLength(JSON.stringify(fitted2.messages), "utf8")).toBeLessThanOrEqual(205 * 1024);
	});

	it("integrates into ModelRuntime.streamSimple and ModelRuntime.stream so providers receive the fitted context", async () => {
		const receivedContexts: TranscriptContext[] = [];
		const model = makeModel({
			id: "budget-test-model",
			provider: "budget-test",
			inputLimits: {
				maxRequestBytes: Math.floor(img1.length * 2.5),
				images: { maxPerRequest: 10, resize: { maxWidth: 200, maxHeight: 200, jpegQuality: 70 } },
			},
		});

		const emitOk = (streamModel: Model<Api>, context: TranscriptContext) => {
			receivedContexts.push(context);
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						api: streamModel.api,
						provider: streamModel.provider,
						model: streamModel.id,
						usage: {
							input: 10,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 11,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					},
				});
				stream.end();
			});
			return stream;
		};

		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ "budget-test": { type: "api_key", key: "test-key" } }),
			modelsPath: null,
		});
		runtime.registerNativeProvider(
			createProvider({
				id: "budget-test",
				auth: { apiKey: { name: "Budget Test Key", resolve: async () => ({ auth: {} }) } },
				models: [model],
				api: {
					stream: emitOk,
					streamSimple: emitOk,
				},
			}),
		);

		const runtimeModel = runtime.getModel("budget-test", "budget-test-model");
		expect(runtimeModel).toBeDefined();
		if (!runtimeModel) {
			throw new Error("Expected budget-test model");
		}

		const context = {
			messages: [
				toolResultWithImage("call_1", img1),
				toolResultWithImage("call_2", img2),
				toolResultWithImage("call_3", img3),
			],
		};

		const simpleResult = await runtime.completeSimple(runtimeModel, context);
		expect(simpleResult.stopReason).toBe("stop");

		const streamResult = await runtime.complete(runtimeModel, context);
		expect(streamResult.stopReason).toBe("stop");

		expect(receivedContexts).toHaveLength(2);
		expect(receivedContexts[0].messages).toEqual(receivedContexts[1].messages);

		const sent0 = requireToolResult(receivedContexts[0].messages[0]).content.find(
			(p): p is ImageContent => p.type === "image",
		);
		const sent2 = requireToolResult(receivedContexts[0].messages[2]).content.find(
			(p): p is ImageContent => p.type === "image",
		);
		if (!sent0 || !sent2) {
			throw new Error("Expected sent images");
		}
		expect(sent0.data.length).toBeLessThan(img1.length);
		expect(sent2.data).toBe(img3);
	});

	it("projects image/webp losslessly to image/png when supportsWebp is false without mutating history", async () => {
		const sharp = requireSharp();
		const pngBytes = Buffer.from(makeNoisyPngBase64(120, 80, 7), "base64");
		const webpBytes = await requireLosslessWebp(pngBytes);
		const webpBase64 = Buffer.from(webpBytes).toString("base64");

		const llamaModel = makeModel({
			id: "qwen-vl",
			provider: "llama.cpp",
			api: "openai-completions",
			inputLimits: { images: { supportsWebp: false } },
		});
		const originalMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_webp",
			toolName: "read",
			isError: false,
			content: [{ type: "image", data: webpBase64, mimeType: "image/webp" }],
			timestamp: Date.now(),
		};
		const cache = createRequestImageFitCache();
		const fitted = await fitContextImagesToRequestLimit(
			llamaModel,
			normalizeContext({ messages: [originalMsg] }),
			cache,
		);

		const projected = requireToolResult(fitted.messages[0]).content[0];
		expect(projected.type).toBe("image");
		if (projected.type !== "image") {
			return;
		}
		expect(projected.mimeType).toBe("image/png");

		const [origPixels, projPixels] = await Promise.all([
			sharp(webpBytes).ensureAlpha().raw().toBuffer(),
			sharp(Buffer.from(projected.data, "base64")).ensureAlpha().raw().toBuffer(),
		]);
		expect(projPixels.equals(origPixels)).toBe(true);
		// Saved history stays WebP untouched.
		expect(requireImage(originalMsg.content[0]).mimeType).toBe("image/webp");
	});

	it("tries lossless WebP before lossy resize when a legacy PNG exceeds maxBase64Bytes", async () => {
		const sharp = requireSharp();
		// Flat UI-like PNG compresses strongly with lossless WebP.
		const width = 256;
		const height = 256;
		const rgba = new Uint8Array(width * height * 4);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const i = (y * width + x) * 4;
				rgba[i] = ((x >> 4) * 37) & 0xff;
				rgba[i + 1] = ((y >> 4) * 53) & 0xff;
				rgba[i + 2] = 180;
				rgba[i + 3] = 255;
			}
		}
		const pngBytes = await sharp(rgba, { raw: { width, height, channels: 4 } })
			.png({ compressionLevel: 1 })
			.toBuffer();
		const webpBytes = await requireLosslessWebp(pngBytes);
		const pngBase64 = pngBytes.toString("base64");
		const webpBase64 = Buffer.from(webpBytes).toString("base64");
		expect(webpBase64.length).toBeLessThan(pngBase64.length);

		const capBetween = Math.floor((pngBase64.length + webpBase64.length) / 2);
		const model = makeModel({
			inputLimits: { images: { maxBase64Bytes: capBetween } },
		});
		const fitted = await fitContextImagesToRequestLimit(
			model,
			normalizeContext({ messages: [toolResultWithImage("call_legacy", pngBase64)] }),
		);

		const out = requireToolResult(fitted.messages[0]).content.find(
			(part): part is ImageContent => part.type === "image",
		);
		expect(out?.mimeType).toBe("image/webp");
		if (!out) {
			throw new Error("Expected WebP image output");
		}
		expect(out.data.length).toBeLessThanOrEqual(capBetween);
		const outPixels = await sharp(Buffer.from(out.data, "base64")).ensureAlpha().raw().toBuffer();
		const origPixels = await sharp(pngBytes).ensureAlpha().raw().toBuffer();
		expect(outPixels.equals(origPixels)).toBe(true);
	});

	it("keeps high-res images untouched within maxDimension and enforces manyImagesMaxDimension only above the threshold", async () => {
		const widePng = makeNoisyPngBase64(360, 120, 11);
		const smallPng = makeNoisyPngBase64(100, 100, 12);
		const model = makeModel({
			inputLimits: {
				images: {
					maxDimension: 500,
					manyImagesThreshold: 2,
					manyImagesMaxDimension: 200,
				},
			},
		});

		// At or below threshold (2 images): 360px stays 100% untouched.
		const twoImages = normalizeContext({
			messages: [toolResultWithImage("c1", widePng), toolResultWithImage("c2", smallPng)],
		});
		expect(await fitContextImagesToRequestLimit(model, twoImages)).toBe(twoImages);

		// Above threshold (3 images): >200px image is projected to <=200px, while 100x100 images stay untouched.
		const threeImages = normalizeContext({
			messages: [
				toolResultWithImage("c1", widePng),
				toolResultWithImage("c2", smallPng),
				toolResultWithImage("c3", smallPng),
			],
		});
		const fitted = await fitContextImagesToRequestLimit(model, threeImages);
		const img0 = requireToolResult(fitted.messages[0]).content.find(
			(part): part is ImageContent => part.type === "image",
		);
		if (!img0) {
			throw new Error("Expected fitted image 0");
		}
		const dims0 = getImageDimensions(img0.data, img0.mimeType);
		expect(dims0).not.toBeNull();
		if (!dims0) {
			throw new Error("Expected image dimensions");
		}
		expect(dims0.widthPx).toBeLessThanOrEqual(200);
		expect(dims0.heightPx).toBeLessThanOrEqual(200);
		expect(requireToolResult(fitted.messages[1]).content[1]).toEqual(imagePart(smallPng));
		expect(requireToolResult(fitted.messages[2]).content[1]).toEqual(imagePart(smallPng));
	});

	it("sets real provider hard per-image limits in built-in catalogs without imposing 2000px caps on Gemini or OpenAI", () => {
		const claude = getBuiltinModel("anthropic", "claude-sonnet-5-5");
		expect(claude.inputLimits?.images).toMatchObject({
			maxBase64Bytes: 10 * 1024 * 1024,
			maxDimension: 8000,
			manyImagesThreshold: 20,
			manyImagesMaxDimension: 3000,
		});

		const bedrock = getBuiltinModel("amazon-bedrock", "global.anthropic.claude-sonnet-4-5-20250929-v1:0");
		expect(bedrock.inputLimits).toMatchObject({
			maxRequestBytes: 20_000_000,
			images: {
				maxPerMessage: 20,
				maxBase64Bytes: 5 * 1024 * 1024,
				maxDimension: 8000,
				manyImagesThreshold: 20,
				manyImagesMaxDimension: 3000,
			},
		});

		const gemini = getBuiltinModel("google", "gemini-4-neon");
		expect(gemini.inputLimits?.images?.maxDimension).toBeUndefined();
		expect(gemini.inputLimits?.images?.maxBase64Bytes).toBeUndefined();

		const openai = getBuiltinModel("openai", "gpt-6-luna");
		expect(openai.inputLimits?.images?.maxDimension).toBeUndefined();
		expect(openai.inputLimits?.images?.maxBase64Bytes).toBeUndefined();
	});

	it("projects WebP classifier inputs to PNG for TypeSafe System One asset mode and llama.cpp only", async () => {
		const pngBytes = Buffer.from(makeNoisyPngBase64(64, 64, 15), "base64");
		const webpBase64 = Buffer.from(await requireLosslessWebp(pngBytes)).toString("base64");
		const context: ClassifierContext = {
			state: { ok: true },
			images: [{ type: "image", data: webpBase64, mimeType: "image/webp" }],
			questions: { q: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } } },
		};

		const typesafeAssetModel: ClassifierModel<"typesafe-system-one"> = {
			type: "classifier",
			id: "jev",
			name: "Jev",
			api: "typesafe-system-one",
			provider: "typesafe",
			baseUrl: "https://api.typesafe.example",
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32000,
		};
		const projectedTypesafe = await fitClassifierImagesForModel(typesafeAssetModel, context);
		expect(projectedTypesafe.images?.[0]?.mimeType).toBe("image/png");

		const openRouterClassifier: ClassifierModel<"typesafe-system-one"> = {
			...typesafeAssetModel,
			provider: "openrouter",
			compat: { imageInput: "state-image-urls" },
		};
		expect(await fitClassifierImagesForModel(openRouterClassifier, context)).toBe(context);

		const llamaClassifier: ClassifierModel<"typesafe-system-one"> = {
			...typesafeAssetModel,
			provider: "llama.cpp",
			compat: { imageInput: "images" },
			inputLimits: { images: { supportsWebp: false } },
		};
		const projectedLlama = await fitClassifierImagesForModel(llamaClassifier, context);
		expect(projectedLlama.images?.[0]?.mimeType).toBe("image/png");
	});
});

describe("fitClassifierImagesForModel", () => {
	function makeUiPngBuffer(width: number, height: number): Buffer {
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
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(width, 0);
		ihdr.writeUInt32BE(height, 4);
		ihdr[8] = 8;
		ihdr[9] = 6;
		const crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) {
				c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			}
			crcTable[n] = c >>> 0;
		}
		const chunk = (type: string, data: Uint8Array): Buffer => {
			const len = Buffer.alloc(4);
			len.writeUInt32BE(data.length, 0);
			const payload = Buffer.concat([Buffer.from(type, "ascii"), data]);
			let c = 0xffffffff;
			for (let i = 0; i < payload.length; i++) {
				c = crcTable[(c ^ payload[i]) & 0xff] ^ (c >>> 8);
			}
			const crc = Buffer.alloc(4);
			crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
			return Buffer.concat([len, payload, crc]);
		};
		return Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk("IHDR", ihdr),
			chunk("IDAT", deflateSync(rows)),
			chunk("IEND", Buffer.alloc(0)),
		]);
	}

	it("transcodes image/webp to lossless image/png for System One assets-mode classifiers and leaves WebP-capable classifiers untouched", async () => {
		const compressed = await compressImageLosslessly(makeUiPngBuffer(200, 200), "image/png");
		expect(compressed.mimeType).toBe("image/webp");
		const webpImage: ImageContent = {
			type: "image",
			data: Buffer.from(compressed.bytes).toString("base64"),
			mimeType: "image/webp",
		};
		const ctx: ClassifierContext = {
			state: { check: true },
			images: [webpImage],
			questions: { q: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } } },
		};

		const jevExplicit: ClassifierModel<"typesafe-system-one"> = {
			id: "jev-latest",
			name: "Jev",
			type: "classifier",
			api: "typesafe-system-one",
			provider: "typesafe",
			baseUrl: "https://api.typesafe.ai/v1",
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			compat: { imageInput: "assets" },
		};
		const jevDefault: ClassifierModel<"typesafe-system-one"> = {
			...jevExplicit,
			compat: undefined,
		};
		const workersJev: ClassifierModel<"cloudflare-workers-ai-system-one"> = {
			id: "typesafe/jev",
			name: "Workers Jev",
			type: "classifier",
			api: "cloudflare-workers-ai-system-one",
			provider: "cloudflare-workers-ai",
			baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct/ai",
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
		};
		const openrouterSystemOne: ClassifierModel<"typesafe-system-one"> = {
			...jevDefault,
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
		};
		const workersClef: ClassifierModel<"cloudflare-workers-ai-system-one"> = {
			...workersJev,
			id: "@cf/cloudflare/clef-1",
		};
		const llamaClassifier: ClassifierModel<"typesafe-system-one"> = {
			...jevDefault,
			id: "local-decision",
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			compat: { imageInput: "images" },
			inputLimits: { images: { supportsWebp: false } },
		};

		const cache = createRequestImageFitCache();
		for (const pngOnlyModel of [jevExplicit, jevDefault, workersJev, llamaClassifier]) {
			const fitted = await fitClassifierImagesForModel(pngOnlyModel, ctx, cache);
			const fittedImage = fitted.images?.[0];
			expect(fittedImage?.mimeType).toBe("image/png");
			if (!fittedImage) {
				throw new Error("Expected fitted classifier image");
			}
			expect(Buffer.from(fittedImage.data, "base64").subarray(0, 8)).toEqual(
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			);
		}

		expect(await fitClassifierImagesForModel(openrouterSystemOne, ctx, cache)).toBe(ctx);
		expect(await fitClassifierImagesForModel(workersClef, ctx, cache)).toBe(ctx);

		// Also verify llama.cpp chat vision models receive lossless PNG without mutating original context.
		const llamaChatModel: Model<Api> = {
			id: "qwen-vl",
			name: "Qwen VL",
			api: "openai-completions",
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text", "image"],
			inputLimits: { images: { supportsWebp: false } },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 4096,
		};
		const chatCtx = normalizeContext({
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "inspect" }, webpImage],
					timestamp: 1,
				} satisfies UserMessage,
			],
		});
		const fittedChat = await fitContextImagesToRequestLimit(llamaChatModel, chatCtx, cache);
		const fittedUserMsg = requireUserMessage(fittedChat.messages[0]);
		if (typeof fittedUserMsg.content === "string") {
			throw new Error("Expected array content");
		}
		const sentImage = requireImage(fittedUserMsg.content[1]);
		expect(sentImage.mimeType).toBe("image/png");
		expect(Buffer.from(sentImage.data, "base64").subarray(0, 8)).toEqual(
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		);
		// Original context stays untouched as WebP.
		const originalUserMsg = requireUserMessage(chatCtx.messages[0]);
		if (typeof originalUserMsg.content === "string") {
			throw new Error("Expected array content");
		}
		expect(requireImage(originalUserMsg.content[1]).mimeType).toBe("image/webp");
	});

	it("ModelRuntime.classify projects processImage WebP output back to PNG for System One assets-mode models", async () => {
		const processed = await processImage(makeUiPngBuffer(200, 200), "image/png", { autoResizeImages: false });
		expect(processed.ok).toBe(true);
		if (!processed.ok) {
			return;
		}
		expect(processed.mimeType).toBe("image/webp");

		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ typesafe: { type: "api_key", key: "sk-typesafe" } }),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const jev = runtime.getModelOfType("classifier", "typesafe", "jev-latest");
		if (!jev) {
			throw new Error("Expected typesafe jev-latest classifier");
		}
		const requests: Array<Record<string, unknown>> = [];
		const result = await runtime.classify(
			jev,
			{
				state: { ok: true },
				images: [{ type: "image", data: processed.data, mimeType: processed.mimeType }],
				questions: { q: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } } },
			},
			{
				fetch: async (_input, init) => {
					if (typeof init?.body !== "string") {
						throw new Error("Expected string classify request body");
					}
					requests.push(parseJsonObject(init.body));
					return Response.json({ answers: { q: { type: "noul", noul: 0.9 } } });
				},
			},
		);
		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		const assets = requests[0].assets;
		if (!isRecord(assets)) {
			throw new Error("Expected assets object");
		}
		const firstAsset = Object.values(assets)[0];
		if (
			!isRecord(firstAsset) ||
			typeof firstAsset.format !== "string" ||
			typeof firstAsset.data_base64 !== "string"
		) {
			throw new Error("Expected asset record");
		}
		expect(firstAsset.format).toBe("png");
		expect(Buffer.from(firstAsset.data_base64, "base64").subarray(0, 8)).toEqual(
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		);
	});
});

describe("Google Interactions delta image budgeting in ModelRuntime", () => {
	afterEach(() => cleanupSessionResources());

	const imgA = makeNoisyPngBase64(320, 200, 21);
	const imgB = makeNoisyPngBase64(320, 200, 22);
	const imgC = makeNoisyPngBase64(320, 200, 23);

	type InteractionsRequestBody = {
		model: string;
		store?: boolean;
		previous_interaction_id?: string;
		system_instruction?: string;
		tools?: Array<{ name: string }>;
		input?: Array<{
			type: string;
			call_id?: string;
			name?: string;
			content?: Array<{ type: string; data?: string; text?: string }>;
			result?: Array<{ type: string; data?: string; text?: string; mime_type?: string }>;
		}>;
	};

	function sseResponse(events: Array<Record<string, unknown>>): Response {
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}

	function sseToolCall(id: string, callId = "call_1", name = "read", args: Record<string, unknown> = {}): Response {
		return sseResponse([
			{ event_type: "step.start", index: 0, step: { type: "function_call", id: callId, name, arguments: args } },
			{ event_type: "step.stop", index: 0 },
			{ event_type: "interaction.completed", interaction: { id, status: "requires_action" } },
		]);
	}

	function sseText(id: string, text = "ok"): Response {
		return sseResponse([
			{ event_type: "step.start", index: 0, step: { type: "model_output" } },
			{ event_type: "step.delta", index: 0, delta: { type: "text", text } },
			{ event_type: "step.stop", index: 0 },
			{ event_type: "interaction.completed", interaction: { id, status: "completed" } },
		]);
	}

	async function createInteractionsRuntime(maxRequestBytes: number) {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ "google-delta-test": { type: "api_key", key: "test-key" } }),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const model: Model<"google-interactions"> = {
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			api: "google-interactions",
			provider: "google-delta-test",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acc/workos/google-ai-studio/v1beta",
			reasoning: true,
			input: ["text", "image", "video"],
			cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
			inputLimits: {
				maxRequestBytes,
				images: { maxPerRequest: 3600, resize: { maxWidth: 200, maxHeight: 200, jpegQuality: 70 } },
			},
		};
		runtime.registerNativeProvider(
			createProvider({
				id: "google-delta-test",
				auth: { apiKey: { name: "Test Key", resolve: async () => ({ auth: { apiKey: "test-key" } }) } },
				models: [model],
				api: {
					stream: interactionsStream,
					streamSimple: interactionsStreamSimple,
				},
			}),
		);
		const registeredModel = runtime.getModel("google-delta-test", "gemini-4-neon");
		if (!registeredModel) {
			throw new Error("Expected google-delta-test model");
		}
		return { runtime, model: registeredModel };
	}

	function optionalString(record: Record<string, unknown>, key: string): string | undefined {
		if (!(key in record) || record[key] === undefined) {
			return undefined;
		}
		const value = record[key];
		if (typeof value !== "string") {
			throw new Error(`Expected optional string ${key}`);
		}
		return value;
	}

	function parseInteractionPart(item: unknown): { type: string; data?: string; text?: string; mime_type?: string } {
		if (!isRecord(item) || typeof item.type !== "string") {
			throw new Error("Expected interaction part object");
		}
		const part: { type: string; data?: string; text?: string; mime_type?: string } = { type: item.type };
		const data = optionalString(item, "data");
		const text = optionalString(item, "text");
		const mimeType = optionalString(item, "mime_type");
		if (data !== undefined) {
			part.data = data;
		}
		if (text !== undefined) {
			part.text = text;
		}
		if (mimeType !== undefined) {
			part.mime_type = mimeType;
		}
		return part;
	}

	function parseInteractionParts(
		raw: unknown,
	): Array<{ type: string; data?: string; text?: string; mime_type?: string }> | undefined {
		if (raw === undefined) {
			return undefined;
		}
		if (!isUnknownArray(raw)) {
			throw new Error("Expected interaction parts array");
		}
		return raw.map((item) => parseInteractionPart(item));
	}

	function parseInteractionsRequestBody(raw: unknown): InteractionsRequestBody {
		if (!isRecord(raw) || typeof raw.model !== "string") {
			throw new Error("Expected Interactions request body");
		}
		const body: InteractionsRequestBody = { model: raw.model };
		if ("store" in raw && raw.store !== undefined) {
			if (typeof raw.store !== "boolean") {
				throw new Error("Expected boolean store");
			}
			body.store = raw.store;
		}
		const previousId = optionalString(raw, "previous_interaction_id");
		if (previousId !== undefined) {
			body.previous_interaction_id = previousId;
		}
		const sys = optionalString(raw, "system_instruction");
		if (sys !== undefined) {
			body.system_instruction = sys;
		}
		if ("input" in raw && raw.input !== undefined) {
			if (!isUnknownArray(raw.input)) {
				throw new Error("Expected input array");
			}
			body.input = raw.input.map((step) => {
				if (!isRecord(step) || typeof step.type !== "string") {
					throw new Error("Expected input step object");
				}
				const parsed: NonNullable<InteractionsRequestBody["input"]>[number] = { type: step.type };
				const callId = optionalString(step, "call_id");
				const name = optionalString(step, "name");
				const content = parseInteractionParts(step.content);
				const result = parseInteractionParts(step.result);
				if (callId !== undefined) {
					parsed.call_id = callId;
				}
				if (name !== undefined) {
					parsed.name = name;
				}
				if (content !== undefined) {
					parsed.content = content;
				}
				if (result !== undefined) {
					parsed.result = result;
				}
				return parsed;
			});
		}
		return body;
	}

	type CapturedInteractionsRequest = {
		rawText: string;
		raw: Record<string, unknown>;
		parsed: InteractionsRequestBody;
	};

	function findStepPart(
		body: CapturedInteractionsRequest,
		stepIndex: number,
		field: "content" | "result",
		partType: string,
	) {
		const step = body.parsed.input?.[stepIndex];
		const parts = step?.[field];
		return parts?.find((part) => part.type === partType);
	}

	function createStubFetch(...responses: Response[]) {
		const bodies: CapturedInteractionsRequest[] = [];
		const fetch: FetchFunction = async (input, init) => {
			const request = new Request(input, init);
			const rawText = await request.text();
			const raw = parseJsonObject(rawText);
			bodies.push({ rawText, raw, parsed: parseInteractionsRequestBody(raw) });
			const next = responses.shift();
			if (!next) {
				throw new Error("Unexpected fetch call");
			}
			return next;
		};
		return { bodies, fetch };
	}

	const readTool: Tool = {
		name: "read",
		description: "Read file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	};

	it("keeps prefix images byte-identical and preserves previous_interaction_id across turns exceeding maxRequestBytes", async () => {
		// Each noisy 320x200 PNG fits singly under 1.6x its length, while 2+ images exceed maxRequestBytes.
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(
			sseToolCall("turn-1", "call_1", "read"),
			sseToolCall("turn-2", "call_2", "read"),
			sseText("turn-3", "all done"),
		);
		const opts = { fetch, sessionId: "delta-sess-1", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "first screenshot" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);
		expect(turn1.errorMessage).toBeUndefined();
		expect(turn1.stopReason).toBe("toolUse");
		expect(bodies[0].raw.previous_interaction_id).toBeUndefined();
		expect(bodies[0].parsed.input?.[0]?.content?.[1]?.data).toBe(imgA);

		// Turn 2: prefix imgA + delta imgB > maxRequestBytes, but delta imgB alone fits cleanly.
		const tr1 = toolResultWithImage("call_1", imgB);
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].parsed.input).toHaveLength(1);
		expect(bodies[1].parsed.input?.[0]?.result?.[1]?.data).toBe(imgB);

		// Turn 3: prefix (imgA + imgB) far exceeds maxRequestBytes, yet prefix stays untouched and Turn 3 chains off turn-2!
		const tr2 = toolResultWithImage("call_2", imgC);
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, turn2, tr2] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].parsed.input).toHaveLength(1);
		expect(bodies[2].parsed.input?.[0]?.result?.[1]?.data).toBe(imgC);
	});

	it("still budgets delta images to maxRequestBytes while keeping prefix images and prefixHash untouched", async () => {
		// Single delta image fits (1.6x), two images inside the same delta exceed maxRequestBytes.
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(
			sseToolCall("turn-1", "call_1", "read"),
			sseText("turn-2", "budgeted"),
			sseText("turn-3", "continued"),
		);
		const opts = { fetch, sessionId: "delta-sess-2", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "prefix" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);

		// Turn 2 delta adds two images (imgB + imgC > maxRequestBytes). Prefix imgA stays untouched so previous_interaction_id holds,
		// while oldest delta image imgB shrinks and newest delta image imgC stays full size.
		const tr1 = toolResultWithImage("call_1", imgB);
		const u2: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "compare" }, imagePart(imgC)],
			timestamp: 3,
		};
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, u2] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].parsed.input).toHaveLength(2);
		expect(findStepPart(bodies[1], 0, "result", "image")?.data?.length).toBeLessThan(imgB.length);
		expect(findStepPart(bodies[1], 1, "content", "image")?.data).toBe(imgC);
		expect(Buffer.byteLength(bodies[1].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);

		// Turn 3 text follow-up still chains off turn-2 even though Turn 2 resized imgB on the wire,
		// because Turn 2 recorded its prefixHash against the canonical (unfitted) session transcript.
		const u3: UserMessage = { role: "user", content: "follow-up after fitted delta", timestamp: 4 };
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, u2, turn2, u3] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "follow-up after fitted delta" }] },
		]);
	});

	it("preserves previous_interaction_id across Turn 2 and Turn 3 after Turn 1 resizes an oversized image, and invalidates when the prefix image is edited", async () => {
		// Two images in Turn 1 exceed maxRequestBytes, forcing Turn 1 to shrink imgA before sending.
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(
			sseText("turn-1", "saw both"),
			sseText("turn-2", "still chained"),
			sseText("turn-3", "chained again"),
			sseText("turn-4-edited", "replayed"),
		);
		const opts = { fetch, sessionId: "turn1-fitted-chain", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "compare both" }, imagePart(imgA), imagePart(imgB)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);
		expect(turn1.responseId).toBe("turn-1");
		expect(bodies[0].raw.previous_interaction_id).toBeUndefined();
		// Turn 1 shrunk its first image on the wire while keeping saved u1 untouched.
		expect(bodies[0].parsed.input?.[0]?.content?.[1]?.data?.length).toBeLessThan(imgA.length);
		if (typeof u1.content === "string") {
			throw new Error("Expected array content");
		}
		expect(requireImage(u1.content[1]).data).toBe(imgA);

		// Turn 2 (text): chains off turn-1 using the canonical prefixHash instead of falling back to full replay.
		const u2: UserMessage = { role: "user", content: "what was on the left?", timestamp: 2 };
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, u2] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "what was on the left?" }] },
		]);

		// Turn 3 (text): continues chaining off turn-2.
		const u3: UserMessage = { role: "user", content: "and on the right?", timestamp: 3 };
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, u2, turn2, u3] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "and on the right?" }] },
		]);

		// Editing Turn 1's prefix image invalidates the canonical prefixHash and triggers a clean fitted full replay.
		const editedU1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "compare both" }, imagePart(imgC), imagePart(imgB)],
			timestamp: 1,
		};
		const turn4 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [editedU1, turn1, u2] },
			opts,
		);
		expect(turn4.responseId).toBe("turn-4-edited");
		expect(bodies[3].raw.previous_interaction_id).toBeUndefined();
		expect(bodies[3].parsed.input).toHaveLength(3);
		expect(bodies[3].parsed.input?.[0]?.content?.[1]?.data?.length).toBeLessThan(imgC.length);
		expect(Buffer.byteLength(bodies[3].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
	});

	it("refits full history when previous_interaction_id is rejected (404), when tools/system change, or when onPayload forces full replay", async () => {
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "initial" }, imagePart(imgA)],
			timestamp: 1,
		};

		const expectFullReplayFitted = (body: CapturedInteractionsRequest) => {
			expect(body.raw.previous_interaction_id).toBeUndefined();
			expect(body.parsed.input).toHaveLength(3);
			expect(findStepPart(body, 0, "content", "image")?.data?.length).toBeLessThan(imgA.length);
			expect(findStepPart(body, 2, "result", "image")?.data).toBe(imgB);
			expect(Buffer.byteLength(body.rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
		};

		// (1) 404 rejection on previous_interaction_id triggers full-history image refit.
		const run404Scenario = async () => {
			const { bodies, fetch } = createStubFetch(
				sseToolCall("turn-1", "call_1", "read"),
				Response.json({ error: { message: "Not found", code: "not_found" } }, { status: 404 }),
				sseText("turn-2-replayed", "ok"),
				sseText("turn-3-after-replay", "chained"),
			);
			const opts = { fetch, sessionId: "fallback-404", maxRetries: 0 };
			const turn1 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
				opts,
			);
			const tr1 = toolResultWithImage("call_1", imgB);
			const turn2 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1] },
				opts,
			);
			expect(turn2.responseId).toBe("turn-2-replayed");
			expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
			expectFullReplayFitted(bodies[2]);

			// Turn 3 chains off the full-replayed Turn 2 anchor even though Turn 2's full replay refitted imgA.
			const u3: UserMessage = { role: "user", content: "continue after replay", timestamp: 4 };
			const turn3 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, tr1, turn2, u3] },
				opts,
			);
			expect(turn3.responseId).toBe("turn-3-after-replay");
			expect(bodies[3].raw.previous_interaction_id).toBe("turn-2-replayed");
			expect(bodies[3].raw.input).toEqual([
				{ type: "user_input", content: [{ type: "text", text: "continue after replay" }] },
			]);
		};

		// (2) System prompt / tool change invalidates prefixHash (delta === undefined), triggering full-history refit before sending.
		const runSystemChangeScenario = async () => {
			const { bodies, fetch } = createStubFetch(
				sseToolCall("turn-1", "call_1", "read"),
				sseText("turn-2-sys", "ok"),
			);
			const opts = { fetch, sessionId: "fallback-sys", maxRetries: 0 };
			const turn1 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
				opts,
			);
			const turn2 = await runtime.completeSimple(
				model,
				{
					systemPrompt: "different system prompt",
					tools: [readTool],
					messages: [u1, turn1, toolResultWithImage("call_1", imgB)],
				},
				opts,
			);
			expect(turn2.responseId).toBe("turn-2-sys");
			expect(bodies).toHaveLength(2);
			expectFullReplayFitted(bodies[1]);
		};

		// (3) onPayload setting store: false forces unchained full request and refits full history.
		const runStoreFalseScenario = async () => {
			const { bodies, fetch } = createStubFetch(
				sseToolCall("turn-1", "call_1", "read"),
				sseText("turn-2-nostore", "ok"),
			);
			const opts = { fetch, sessionId: "fallback-store-false", maxRetries: 0 };
			const turn1 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
				opts,
			);
			const turn2 = await runtime.completeSimple(
				model,
				{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, toolResultWithImage("call_1", imgB)] },
				{
					...opts,
					onPayload: (payload) => {
						if (!isRecord(payload)) {
							throw new Error("Expected payload object");
						}
						return { ...payload, store: false };
					},
				},
			);
			expect(turn2.responseId).toBe("turn-2-nostore");
			expect(bodies[1].raw.store).toBe(false);
			expectFullReplayFitted(bodies[1]);
		};

		await run404Scenario();
		await runSystemChangeScenario();
		await runStoreFalseScenario();
	});

	it("retains native video alongside fitted images on Interactions delta and 404 full replay", async () => {
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model: registered } = await createInteractionsRuntime(maxRequestBytes);
		// A custom endpoint without the Files API keeps the video inline even during full replay.
		const model = { ...registered, baseUrl: "https://delta.example/v1beta" };
		const { bodies, fetch } = createStubFetch(
			sseToolCall("turn-1", "call_1", "read", { path: "demo.mp4" }),
			sseText("turn-2", "watched"),
			Response.json({ error: { message: "Not found", code: "not_found" } }, { status: 404 }),
			sseText("turn-3-replayed", "replayed"),
		);
		const opts = { fetch, sessionId: "combined-video-delta", maxRetries: 0 };

		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "screenshot then video" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			opts,
		);

		const result = toolResultWithImage("call_1", imgB);
		const video: VideoContent = { type: "video", mimeType: "video/mp4", data: "dmlkZW8=" };
		result.content.push(video);
		const turn2 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, result] },
			opts,
		);
		expect(turn2.responseId).toBe("turn-2");
		// Prefix imgA stayed untouched; delta sent imgB + video + previous_interaction_id.
		expect(bodies[1].raw.previous_interaction_id).toBe("turn-1");
		expect(bodies[1].parsed.input).toHaveLength(1);
		expect(findStepPart(bodies[1], 0, "result", "image")?.data).toBe(imgB);
		expect(findStepPart(bodies[1], 0, "result", "video")?.data).toBe(video.data);

		// Turn 3 gets 404 on turn-2 -> full fallback refits imgA so full request + video fits, and re-attaches video!
		const u3: UserMessage = { role: "user", content: "what did you see?", timestamp: 3 };
		const turn3 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1, turn1, result, turn2, u3] },
			opts,
		);
		expect(turn3.responseId).toBe("turn-3-replayed");
		expect(bodies[2].raw.previous_interaction_id).toBe("turn-2");
		expect(bodies[2].raw.input).toEqual([
			{ type: "user_input", content: [{ type: "text", text: "what did you see?" }] },
		]);
		expect(bodies[3].raw.previous_interaction_id).toBeUndefined();
		expect(bodies[3].parsed.input).toHaveLength(5);
		expect(findStepPart(bodies[3], 0, "content", "image")?.data?.length).toBeLessThan(imgA.length);
		expect(findStepPart(bodies[3], 2, "result", "image")?.data).toBe(imgB);
		expect(findStepPart(bodies[3], 2, "result", "video")?.data).toBe(video.data);
		expect(Buffer.byteLength(bodies[3].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
	});

	it.each([
		{
			label: "disableContinuation: true",
			mode: "simple" as const,
			opts: { disableContinuation: true, sessionId: "s" },
		},
		{ label: "cacheWarm: true", mode: "simple" as const, opts: { cacheWarm: true, sessionId: "s" } },
		{ label: "sessionId omitted", mode: "simple" as const, opts: { sessionId: undefined } },
		{ label: "store: false", mode: "direct" as const, opts: { store: false, sessionId: "s" } },
	])("budgets full transcript up front when continuation is ineligible ($label)", async ({ mode, opts }) => {
		const maxRequestBytes = Math.floor(imgA.length * 1.6);
		const { runtime, model } = await createInteractionsRuntime(maxRequestBytes);
		const { bodies, fetch } = createStubFetch(sseToolCall("turn-1", "call_1", "read"), sseText("turn-2", "full-fit"));
		const u1: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "first" }, imagePart(imgA)],
			timestamp: 1,
		};
		const turn1 = await runtime.completeSimple(
			model,
			{ systemPrompt: "sys", tools: [readTool], messages: [u1] },
			{ fetch, sessionId: "s", maxRetries: 0 },
		);
		const history = {
			systemPrompt: "sys",
			tools: [readTool],
			messages: [u1, turn1, toolResultWithImage("call_1", imgB)],
		};
		const turn2 =
			mode === "simple"
				? await runtime.completeSimple(model, history, { fetch, maxRetries: 0, ...opts })
				: await runtime.complete(model, history, { fetch, maxRetries: 0, ...opts });

		expect(turn2.responseId).toBe("turn-2");
		expect(bodies[1].raw.previous_interaction_id).toBeUndefined();
		expect(bodies[1].parsed.input).toHaveLength(3);
		expect(findStepPart(bodies[1], 0, "content", "image")?.data?.length).toBeLessThan(imgA.length);
		expect(findStepPart(bodies[1], 2, "result", "image")?.data).toBe(imgB);
		expect(Buffer.byteLength(bodies[1].rawText, "utf8")).toBeLessThanOrEqual(maxRequestBytes);
	});
});
