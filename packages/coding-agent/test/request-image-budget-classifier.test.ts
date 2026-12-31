import type { ClassifierContext, ClassifierModel, ImageContent } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createRequestImageFitCache, fitClassifierImagesForModel } from "../src/core/request-image-budget.ts";
import { compressImageLosslessly } from "../src/utils/image-lossless.ts";
import { processImage } from "../src/utils/image-process.ts";
import { isRecord, makeUiPngBuffer, parseJsonObject } from "./request-image-budget-fixtures.ts";

describe("fitClassifierImagesForModel", () => {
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
		const openrouterStateUrls: ClassifierModel<"typesafe-system-one"> = {
			...openrouterSystemOne,
			compat: { imageInput: "state-image-urls" },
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
		expect(await fitClassifierImagesForModel(openrouterStateUrls, ctx, cache)).toBe(ctx);
		expect(await fitClassifierImagesForModel(workersClef, ctx, cache)).toBe(ctx);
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
