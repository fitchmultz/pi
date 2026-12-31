import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	createAssistantMessageEventStream,
	createProvider,
	type ImageContent,
	type Message,
	type Model,
	normalizeContext,
	type ToolResultMessage,
	type TranscriptContext,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import {
	createRequestImageFitCache,
	fitContextImagesToRequestLimit,
	resolveEffectiveImageRequestLimits,
} from "../src/core/request-image-budget.ts";
import { loadSharp } from "../src/utils/sharp.ts";
import {
	imagePart,
	makeModel,
	makeNoisyPngBase64,
	requireImage,
	requireLosslessWebp,
	toolResultWithImage,
} from "./request-image-budget-fixtures.ts";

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

function requireSharp() {
	const sharp = loadSharp();
	if (!sharp) {
		throw new Error("Expected sharp to be available");
	}
	return sharp;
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
});
