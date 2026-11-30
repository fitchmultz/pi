import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
	type Api,
	type ClassifierContext,
	type ClassifierModel,
	createAssistantMessageEventStream,
	createProvider,
	type ImageContent,
	type JsonObject,
	type Model,
	normalizeContext,
	type ToolResultMessage,
	type TranscriptContext,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import {
	createRequestImageFitCache,
	fitClassifierImagesForModel,
	fitContextImagesToRequestLimit,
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
		for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const crc32 = (buf: Uint8Array): number => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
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

		const m0 = fitted.messages[0] as ToolResultMessage;
		const m1 = fitted.messages[1] as ToolResultMessage;
		const m2 = fitted.messages[2] as ToolResultMessage;

		const fittedImg0 = m0.content.find((p): p is ImageContent => p.type === "image");
		const fittedImg1 = m1.content.find((p): p is ImageContent => p.type === "image");
		const fittedImg2 = m2.content.find((p): p is ImageContent => p.type === "image");

		expect(fittedImg0).toBeDefined();
		expect(fittedImg0!.data.length).toBeLessThan(img1.length);
		expect(m0.content.some((p) => p.type === "text" && p.text.includes("original 320x200"))).toBe(true);
		expect(fittedImg1?.data).toBe(img2);
		expect(fittedImg2?.data).toBe(img3);

		// Original saved history objects were never mutated.
		expect((originalMessages[0]!.content[1] as ImageContent).data).toBe(img1);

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
		const m0Turn1 = fitted1.messages[0] as ToolResultMessage;
		const out0Turn1 = m0Turn1.content.find((p): p is ImageContent => p.type === "image");
		expect(out0Turn1?.mimeType).toBe("image/jpeg");
		expect(out0Turn1!.data.length).toBeLessThan(img1.length);
		expect(m0Turn1.content.some((p) => p.type === "text" && p.text.includes("Multiply x coordinates"))).toBe(false);
		expect((fitted1.messages[2] as ToolResultMessage).content.find((p) => p.type === "image")).toEqual(
			imagePart(img3),
		);

		const turn2 = normalizeContext({
			messages: [...turn1.messages, toolResultWithImage("call_4", img4)],
		});
		const fitted2 = await fitContextImagesToRequestLimit(model, turn2, cache);
		expect(fitted2.messages[0]).toEqual(fitted1.messages[0]);
		expect((fitted2.messages[3] as ToolResultMessage).content.find((p) => p.type === "image")).toEqual(
			imagePart(img4),
		);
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

		const fittedUser = fitted.messages[2] as UserMessage;
		const userParts = fittedUser.content as Array<{ type: string; data?: string; text?: string }>;
		expect(userParts[0]).toEqual({ type: "text", text: "[Image omitted: exceeds model per-message image limit.]" });
		expect(userParts[1]?.data).toBe(img2);
		expect(userParts[2]?.data).toBe(img3);

		const fittedOld = fitted.messages[0] as ToolResultMessage;
		expect(fittedOld.content[1]).toEqual({
			type: "text",
			text: "[Image omitted: exceeds model per-request image limit.]",
		});
		expect((fitted.messages[1] as ToolResultMessage).content[1]).toEqual(imagePart(img2));
	});

	it("does not resize or destroy images when text/tool history alone already exceeds maxRequestBytes", async () => {
		const model = makeModel({
			inputLimits: { maxRequestBytes: 5_000 },
		});
		const context = normalizeContext({
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "a".repeat(10_000) }, imagePart(img1)],
					timestamp: Date.now(),
				},
			],
		});

		const fitted = await fitContextImagesToRequestLimit(model, context);
		expect(fitted).toBe(context);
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
		const m0 = fitted.messages[0] as ToolResultMessage;
		const m1 = fitted.messages[1] as ToolResultMessage;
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
		const parts0 = (fitted1.messages[0] as ToolResultMessage).content;
		const parts1 = (fitted1.messages[1] as ToolResultMessage).content;
		const out0 = parts0.find((p): p is ImageContent => p.type === "image");
		const out1 = parts1.find((p): p is ImageContent => p.type === "image");

		expect(out0).toBeDefined();
		expect(out1).toBeDefined();
		expect(out0!.data.length).toBeLessThan(75 * 1024);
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

		const context = {
			messages: [
				toolResultWithImage("call_1", img1),
				toolResultWithImage("call_2", img2),
				toolResultWithImage("call_3", img3),
			],
		};

		const simpleResult = await runtime.completeSimple(runtimeModel!, context);
		expect(simpleResult.stopReason).toBe("stop");

		const streamResult = await runtime.complete(runtimeModel!, context);
		expect(streamResult.stopReason).toBe("stop");

		expect(receivedContexts).toHaveLength(2);
		expect(receivedContexts[0]!.messages).toEqual(receivedContexts[1]!.messages);

		const sent0 = (receivedContexts[0]!.messages[0] as ToolResultMessage).content.find(
			(p): p is ImageContent => p.type === "image",
		);
		const sent2 = (receivedContexts[0]!.messages[2] as ToolResultMessage).content.find(
			(p): p is ImageContent => p.type === "image",
		);
		expect(sent0!.data.length).toBeLessThan(img1.length);
		expect(sent2!.data).toBe(img3);
	});

	it("projects image/webp losslessly to image/png when supportsWebp is false without mutating history", async () => {
		const sharp = loadSharp()!;
		const pngBytes = Buffer.from(makeNoisyPngBase64(120, 80, 7), "base64");
		const webpBytes = (await encodeLosslessWebp(pngBytes))!;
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

		const projected = (fitted.messages[0] as ToolResultMessage).content[0];
		expect(projected?.type).toBe("image");
		if (projected?.type !== "image") return;
		expect(projected.mimeType).toBe("image/png");

		const [origPixels, projPixels] = await Promise.all([
			sharp(webpBytes).ensureAlpha().raw().toBuffer(),
			sharp(Buffer.from(projected.data, "base64")).ensureAlpha().raw().toBuffer(),
		]);
		expect(projPixels.equals(origPixels)).toBe(true);
		// Saved history stays WebP untouched.
		expect((originalMsg.content[0] as ImageContent).mimeType).toBe("image/webp");
	});

	it("tries lossless WebP before lossy resize when a legacy PNG exceeds maxBase64Bytes", async () => {
		const sharp = loadSharp()!;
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
		const webpBytes = (await encodeLosslessWebp(pngBytes))!;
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

		const out = (fitted.messages[0] as ToolResultMessage).content.find(
			(part): part is ImageContent => part.type === "image",
		);
		expect(out?.mimeType).toBe("image/webp");
		expect(out!.data.length).toBeLessThanOrEqual(capBetween);
		const outPixels = await sharp(Buffer.from(out!.data, "base64")).ensureAlpha().raw().toBuffer();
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
		const img0 = (fitted.messages[0] as ToolResultMessage).content.find(
			(part): part is ImageContent => part.type === "image",
		)!;
		const dims0 = getImageDimensions(img0.data, img0.mimeType);
		expect(dims0).not.toBeNull();
		expect(dims0!.widthPx).toBeLessThanOrEqual(200);
		expect(dims0!.heightPx).toBeLessThanOrEqual(200);
		expect((fitted.messages[1] as ToolResultMessage).content[1]).toEqual(imagePart(smallPng));
		expect((fitted.messages[2] as ToolResultMessage).content[1]).toEqual(imagePart(smallPng));
	});

	it("sets real provider hard per-image limits in built-in catalogs without imposing 2000px caps on Gemini or OpenAI", () => {
		const claude = getModel("anthropic", "claude-sonnet-4-5");
		expect(claude?.inputLimits?.images).toMatchObject({
			maxBase64Bytes: 10 * 1024 * 1024,
			maxDimension: 8000,
			manyImagesThreshold: 20,
			manyImagesMaxDimension: 3000,
		});

		const bedrock = getModel("amazon-bedrock", "global.anthropic.claude-sonnet-4-5-20250929-v1:0");
		expect(bedrock?.inputLimits).toMatchObject({
			maxRequestBytes: 20_000_000,
			images: {
				maxPerMessage: 20,
				maxBase64Bytes: 5 * 1024 * 1024,
				maxDimension: 8000,
				manyImagesThreshold: 20,
				manyImagesMaxDimension: 3000,
			},
		});

		const gemini = getModel("google", "gemini-4-neon");
		expect(gemini?.inputLimits?.images?.maxDimension).toBeUndefined();
		expect(gemini?.inputLimits?.images?.maxBase64Bytes).toBeUndefined();

		const openai = getModel("openai", "gpt-6-luna");
		expect(openai?.inputLimits?.images?.maxDimension).toBeUndefined();
		expect(openai?.inputLimits?.images?.maxBase64Bytes).toBeUndefined();
	});

	it("projects WebP classifier inputs to PNG for TypeSafe System One asset mode and llama.cpp only", async () => {
		const pngBytes = Buffer.from(makeNoisyPngBase64(64, 64, 15), "base64");
		const webpBase64 = Buffer.from((await encodeLosslessWebp(pngBytes))!).toString("base64");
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
			for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c >>> 0;
		}
		const chunk = (type: string, data: Uint8Array): Buffer => {
			const len = Buffer.alloc(4);
			len.writeUInt32BE(data.length, 0);
			const payload = Buffer.concat([Buffer.from(type, "ascii"), data]);
			let c = 0xffffffff;
			for (let i = 0; i < payload.length; i++) c = crcTable[(c ^ payload[i]!) & 0xff]! ^ (c >>> 8);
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
			expect(fitted.images?.[0]?.mimeType).toBe("image/png");
			expect(Buffer.from(fitted.images![0]!.data, "base64").subarray(0, 8)).toEqual(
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
		const sentImage = (fittedChat.messages[0] as UserMessage).content[1] as ImageContent;
		expect(sentImage.mimeType).toBe("image/png");
		expect(Buffer.from(sentImage.data, "base64").subarray(0, 8)).toEqual(
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		);
		// Original context stays untouched as WebP.
		expect(((chatCtx.messages[0] as UserMessage).content[1] as ImageContent).mimeType).toBe("image/webp");
	});

	it("ModelRuntime.classify projects processImage WebP output back to PNG for System One assets-mode models", async () => {
		const processed = await processImage(makeUiPngBuffer(200, 200), "image/png", { autoResizeImages: false });
		expect(processed.ok).toBe(true);
		if (!processed.ok) return;
		expect(processed.mimeType).toBe("image/webp");

		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ typesafe: { type: "api_key", key: "sk-typesafe" } }),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const jev = runtime.getModelOfType("classifier", "typesafe", "jev-latest")!;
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
					requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
					return Response.json({ answers: { q: { type: "noul", noul: 0.9 } } });
				},
			},
		);
		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		const assets = requests[0]!.assets as Record<string, { type: string; format: string; data_base64: string }>;
		const firstAsset = Object.values(assets)[0]!;
		expect(firstAsset.format).toBe("png");
		expect(Buffer.from(firstAsset.data_base64, "base64").subarray(0, 8)).toEqual(
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		);
	});
});
