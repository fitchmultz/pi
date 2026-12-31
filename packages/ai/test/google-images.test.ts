import { describe, expect, it } from "vitest";
import { generateImages } from "../src/api/google-images.ts";
import { builtinModels } from "../src/providers/all.ts";
import type { ImageModel, ImagesContext } from "../src/types.ts";
import { getOptionalRecord, parseJsonObject } from "./json-body-helpers.ts";

function requireGoogleImageModel(id: string): ImageModel<"google-images"> {
	const model = builtinModels().getModelOfType("image", "google", id);
	if (!model || model.api !== "google-images") {
		throw new Error(`Expected google-images model ${id}`);
	}
	return { ...model, api: "google-images" };
}

function requestUrl(input: string | URL | Request): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.toString();
	}
	return input.url;
}

async function requestBodyText(input: string | URL | Request, init?: RequestInit, fallback = ""): Promise<string> {
	if (typeof init?.body === "string") {
		return init.body;
	}
	if (input instanceof Request) {
		return await input.clone().text();
	}
	return fallback;
}

const NANO_BANANA_2_1 = requireGoogleImageModel("gemini-nano-banana-2.1");

function jsonResponse(body: unknown, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json", ...headers },
	});
}

const OK_IMAGE_RESPONSE_BODY = {
	candidates: [
		{
			finishReason: "STOP",
			content: {
				role: "model",
				parts: [{ inlineData: { mimeType: "image/png", data: "aW1hZ2U=" } }],
			},
		},
	],
};

describe("google-images", () => {
	it("registers active non-deprecated Nano Banana models with image output pricing on the built-in google provider", () => {
		const models = builtinModels();
		const googleImages = models.getModelsOfType("image", "google");
		const ids = googleImages.map((model) => model.id);
		expect(ids).toContain("gemini-nano-banana-2.1");
		expect(ids).toContain("gemini-3.1-flash-lite-image");
		expect(ids).toContain("gemini-3-pro-image");
		expect(ids).not.toContain("gemini-3.1-flash-image");
		expect(ids).not.toContain("gemini-2.5-flash-image");
		expect(NANO_BANANA_2_1.api).toBe("google-images");
		expect(NANO_BANANA_2_1.cost.output).toBe(30);
		expect(models.getModelOfType("image", "google", "gemini-3.1-flash-lite-image")?.cost.output).toBe(30);
		expect(models.getModelOfType("image", "google", "gemini-3-pro-image")?.cost.output).toBe(120);
	});

	it("sends generateContent with text/image parts, responseModalities, imageConfig, and filters thought parts", async () => {
		const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			const url = requestUrl(input);
			const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			const bodyText = await requestBodyText(input, init);
			requests.push({ url, headers, body: parseJsonObject(bodyText) });
			return new Response(
				JSON.stringify({
					responseId: "resp-img-1",
					candidates: [
						{
							finishReason: "STOP",
							content: {
								role: "model",
								parts: [
									{ thought: true, text: "Internal composition plan..." },
									{
										thought: true,
										inlineData: { mimeType: "image/png", data: "dGhvdWdodC1kcmFmdA==" },
									},
									{ text: "Here is your fox." },
									{ inlineData: { mimeType: "image/png", data: "ZmluYWwtcG5nLWJ5dGVz" } },
								],
							},
						},
					],
					usageMetadata: {
						promptTokenCount: 100,
						cachedContentTokenCount: 20,
						candidatesTokenCount: 1200,
						thoughtsTokenCount: 300,
						totalTokenCount: 1600,
					},
				}),
				{ status: 200, headers: { "content-type": "application/json", "x-test-header": "ok" } },
			);
		};

		let observedResponseStatus: number | undefined;
		const result = await generateImages(
			NANO_BANANA_2_1,
			{
				input: [
					{ type: "text", text: "A red fox in the snow" },
					{ type: "image", mimeType: "image/jpeg", data: "cmVmLWltYWdl" },
				],
			},
			{
				apiKey: "test-gemini-key",
				aspectRatio: "16:9",
				size: "2K",
				fetch: fakeFetch,
				onResponse: (response) => {
					observedResponseStatus = response.status;
				},
			},
		);

		expect(result.stopReason).toBe("stop");
		expect(result.responseId).toBe("resp-img-1");
		expect(observedResponseStatus).toBe(200);
		expect(result.output).toEqual([
			{ type: "text", text: "Here is your fox." },
			{ type: "image", mimeType: "image/png", data: "ZmluYWwtcG5nLWJ5dGVz" },
		]);
		expect(result.usage).toMatchObject({
			input: 80,
			cacheRead: 20,
			output: 1500,
			reasoning: 300,
			totalTokens: 1600,
		});
		// Image output rate ($30/M) is used rather than text output rate ($7.50/M).
		expect(result.usage?.cost.output).toBeCloseTo((30 / 1_000_000) * 1500, 10);

		expect(requests).toHaveLength(1);
		expect(requests[0].url).toContain("/models/gemini-nano-banana-2.1:generateContent");
		expect(requests[0].headers.get("x-goog-api-key")).toBe("test-gemini-key");
		expect(requests[0].body).toMatchObject({
			store: false,
			contents: [
				{
					role: "user",
					parts: [
						{ text: "A red fox in the snow" },
						{ inlineData: { mimeType: "image/jpeg", data: "cmVmLWltYWdl" } },
					],
				},
			],
			generationConfig: {
				responseModalities: ["TEXT", "IMAGE"],
				imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
			},
		});
	});

	it.each([
		{
			label: "google provider on Cloudflare AI Gateway via builtinModels().generateImages",
			useRegistry: true,
			model: {
				...NANO_BANANA_2_1,
				baseUrl: "https://gateway.ai.cloudflare.com/v1/acct-1/gw-1/google-ai-studio/v1beta",
				headers: { "cf-aig-authorization": "Bearer cf-aig-token-123" },
			},
			apiKey: "explicit-google-key",
			aspectRatio: "3:2",
			size: "2K",
			expectedCfAuth: "Bearer cf-aig-token-123",
			expectedApiKey: "explicit-google-key",
			expectedStore: false,
			expectedImageConfig: { aspectRatio: "3:2", imageSize: "2K" },
		},
		{
			label: "custom provider on Cloudflare AI Gateway /google-ai-studio",
			useRegistry: false,
			model: {
				...NANO_BANANA_2_1,
				provider: "cf-google",
				baseUrl: "https://gateway.ai.cloudflare.com/v1/acct-1/gw-1/google-ai-studio/v1beta",
				headers: { "cf-aig-authorization": "Bearer cf-aig-token-123" },
			},
			apiKey: undefined,
			aspectRatio: undefined,
			size: undefined,
			expectedCfAuth: "Bearer cf-aig-token-123",
			expectedApiKey: "cf-aig-token-123",
			expectedStore: false,
			expectedImageConfig: undefined,
		},
		{
			label: "non-Gemini custom proxy endpoint",
			useRegistry: false,
			model: {
				...NANO_BANANA_2_1,
				provider: "custom-proxy",
				baseUrl: "https://proxy.example.test/v1beta",
			},
			apiKey: "proxy-key",
			aspectRatio: undefined,
			size: undefined,
			expectedCfAuth: null,
			expectedApiKey: "proxy-key",
			expectedStore: undefined,
			expectedImageConfig: undefined,
		},
	])(
		"resolves auth headers and store opt-out for $label",
		async ({
			useRegistry,
			model,
			apiKey,
			aspectRatio,
			size,
			expectedCfAuth,
			expectedApiKey,
			expectedStore,
			expectedImageConfig,
		}) => {
			const seenHeaders: Headers[] = [];
			const seenBodies: Record<string, unknown>[] = [];
			const input: ImagesContext = { input: [{ type: "text", text: "A geometric shape" }] };
			const options = {
				apiKey,
				aspectRatio,
				size,
				fetch: async (requestInput: string | URL | Request, init?: RequestInit) => {
					seenHeaders.push(
						new Headers(init?.headers ?? (requestInput instanceof Request ? requestInput.headers : undefined)),
					);
					seenBodies.push(parseJsonObject(await requestBodyText(requestInput, init, "{}")));
					return jsonResponse(OK_IMAGE_RESPONSE_BODY);
				},
			};
			const result = await (useRegistry
				? builtinModels().generateImages(model, input, options)
				: generateImages(model, input, options));

			expect(result.stopReason).toBe("stop");
			expect(result.output).toEqual([{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }]);
			expect(seenHeaders).toHaveLength(1);
			expect(seenHeaders[0].get("cf-aig-authorization")).toBe(expectedCfAuth);
			expect(seenHeaders[0].get("x-goog-api-key")).toBe(expectedApiKey);
			expect(seenBodies[0].store).toBe(expectedStore);
			const imageConfig = getOptionalRecord(seenBodies[0], "generationConfig")?.imageConfig;
			expect(imageConfig).toEqual(expectedImageConfig);
		},
	);

	it.each([
		{
			label: "promptFeedback blockReason",
			body: {
				promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "Blocked by safety filter" },
			},
			expectedError: "Prompt blocked (SAFETY): Blocked by safety filter",
		},
		{
			label: "IMAGE_SAFETY finishReason",
			body: {
				candidates: [{ finishReason: "IMAGE_SAFETY", content: { role: "model", parts: [] } }],
			},
			expectedError: "Provider stopped with: IMAGE_SAFETY",
		},
		{
			label: "non-STOP finishReason with trimmed finishMessage",
			body: {
				candidates: [
					{
						finishReason: "OTHER",
						finishMessage: "  Request blocked upstream  ",
						content: { role: "model", parts: [] },
					},
				],
			},
			expectedError: "Provider stopped with: OTHER (Request blocked upstream)",
		},
	])("returns stopReason error on $label", async ({ body, expectedError }) => {
		const result = await generateImages(
			NANO_BANANA_2_1,
			{ input: [{ type: "text", text: "test prompt" }] },
			{ apiKey: "test-key", fetch: async () => jsonResponse(body) },
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(expectedError);
	});

	it("returns stopReason error when no API key or gateway token is available", async () => {
		const result = await generateImages(NANO_BANANA_2_1, { input: [{ type: "text", text: "test" }] });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("No API key for provider: google");
	});
});
