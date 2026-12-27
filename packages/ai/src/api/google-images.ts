import {
	BlockedReason,
	FinishReason,
	type GenerateContentParameters,
	type GenerateContentResponse,
	type ImageConfig,
	type Part,
} from "@google/genai";
import { calculateCost } from "../models.ts";
import type {
	AssistantImages,
	ImageApi,
	ImageContent,
	ImageModel,
	ImagesContext,
	ImagesFunction,
	ImagesOptions,
	TextContent,
	Usage,
} from "../types.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import {
	createGoogleClient,
	createGoogleFetch,
	formatGoogleStopError,
	resolveGoogleApiKey,
	retryGoogleRequest,
	sendsToGeminiApi,
} from "./google-client.ts";

/**
 * Native Google Gemini image generation over `POST /v1beta/models/{model}:generateContent`
 * (Nano Banana 2.1 / Nano Banana 2 Lite / Nano Banana Pro).
 */
export const generateImages: ImagesFunction = async (
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: ImagesOptions,
) => {
	const output: AssistantImages = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: "stop",
		timestamp: Date.now(),
	};

	try {
		const apiKey = resolveGoogleApiKey(model, options?.apiKey, options?.headers);
		if (apiKey === undefined || apiKey === "") {
			throw new Error(`No API key for provider: ${model.provider}`);
		}
		const response = await requestImages(model, context, apiKey, options);

		output.responseId = response.responseId;
		if (response.usageMetadata) {
			output.usage = parseUsage(response.usageMetadata, model);
		}

		appendImageParts(output.output, response);

		return output;
	} catch (error) {
		output.stopReason = options?.signal?.aborted === true ? "aborted" : "error";
		output.errorMessage = formatProviderError(normalizeProviderError(error));
		return output;
	}
};

function assertImageParams(params: unknown): asserts params is GenerateContentParameters {
	if (
		typeof params !== "object" ||
		params === null ||
		!("model" in params) ||
		typeof params.model !== "string" ||
		!("contents" in params)
	) {
		throw new Error("Invalid Google image request payload");
	}
}

async function requestImages(
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	apiKey: string,
	options?: ImagesOptions,
): Promise<GenerateContentResponse> {
	let lastFailedHeaders: Headers | undefined;
	const googleFetch = createGoogleFetch("Google", model, options, (headers) => {
		lastFailedHeaders = headers;
	});
	const client = createGoogleClient(model, apiKey, options?.headers, options?.identity, googleFetch);

	let params = buildParams(model, context, options);
	const nextParams = await options?.onPayload?.(params, model);
	if (nextParams !== undefined) {
		assertImageParams(nextParams);
		params = nextParams;
	}

	return retryGoogleRequest(
		() => {
			lastFailedHeaders = undefined;
			return client.models.generateContent(params);
		},
		model,
		// createGoogleFetch already reports every HTTP response with its real headers to options.onResponse.
		{
			maxRetries: options?.maxRetries,
			maxRetryDelayMs: options?.maxRetryDelayMs,
			signal: options?.signal,
		},
		() => lastFailedHeaders,
	);
}

function checkPrompt(response: GenerateContentResponse): void {
	const blockReason = response.promptFeedback?.blockReason;
	if (
		typeof blockReason === "string" &&
		blockReason.length > 0 &&
		blockReason !== BlockedReason.BLOCKED_REASON_UNSPECIFIED
	) {
		const blockReasonMessage = response.promptFeedback?.blockReasonMessage;
		throw new Error(
			typeof blockReasonMessage === "string" && blockReasonMessage !== ""
				? `Prompt blocked (${blockReason}): ${blockReasonMessage}`
				: `Prompt blocked: ${blockReason}`,
		);
	}
}

function imageCandidate(
	response: GenerateContentResponse,
): NonNullable<GenerateContentResponse["candidates"]>[number] | undefined {
	const candidate = response.candidates?.[0];
	const finishReason = candidate?.finishReason;
	if (
		typeof finishReason === "string" &&
		finishReason.length > 0 &&
		finishReason !== FinishReason.STOP &&
		finishReason !== FinishReason.MAX_TOKENS
	) {
		throw new Error(formatGoogleStopError(finishReason, candidate?.finishMessage));
	}
	return candidate;
}

function appendImageParts(output: AssistantImages["output"], response: GenerateContentResponse): void {
	checkPrompt(response);

	const candidate = imageCandidate(response);

	for (const part of candidate?.content?.parts ?? []) {
		appendImagePart(output, part);
	}
}

function appendImagePart(output: Array<TextContent | ImageContent>, part: Part): void {
	// Skip internal thinking text and intermediate thought images emitted by Nano Banana 2/2.1/Pro.
	if (part.thought === true) {
		return;
	}
	if (typeof part.text === "string" && part.text.length > 0) {
		output.push({ type: "text", text: part.text } satisfies TextContent);
	}
	if (
		typeof part.inlineData?.data === "string" &&
		part.inlineData.data.length > 0 &&
		typeof part.inlineData.mimeType === "string" &&
		part.inlineData.mimeType.length > 0
	) {
		output.push({
			type: "image",
			mimeType: part.inlineData.mimeType,
			data: part.inlineData.data,
		} satisfies ImageContent);
	}
}

function buildParams(
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: ImagesOptions,
): GenerateContentParameters {
	const parts: Part[] = context.input.map((item): Part => {
		if (item.type === "text") {
			return { text: sanitizeSurrogates(item.text) };
		}
		return {
			inlineData: {
				mimeType: item.mimeType,
				data: item.data,
			},
		};
	});

	const imageConfig: ImageConfig = {};
	if (options?.aspectRatio !== undefined) {
		imageConfig.aspectRatio = options.aspectRatio;
	}
	if (options?.size !== undefined) {
		imageConfig.imageSize = options.size;
	}

	return {
		model: model.id,
		contents: [{ role: "user", parts }],
		config: {
			// Opt out of Gemini Developer API request logging (matches google-generative-ai chat).
			...(sendsToGeminiApi(model) && { store: false }),
			responseModalities: model.output.includes("text") ? ["TEXT", "IMAGE"] : ["IMAGE"],
			...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
			...(options?.signal ? { abortSignal: options.signal } : {}),
		},
	};
}

function parseUsage(
	usageMetadata: NonNullable<GenerateContentResponse["usageMetadata"]>,
	model: ImageModel<ImageApi>,
): Usage {
	const promptTokens = usageMetadata.promptTokenCount ?? 0;
	const cacheRead = usageMetadata.cachedContentTokenCount ?? 0;
	const thoughts = usageMetadata.thoughtsTokenCount ?? 0;
	const outputTokens = (usageMetadata.candidatesTokenCount ?? 0) + thoughts;
	const usage: Usage = {
		input: Math.max(0, promptTokens - cacheRead),
		output: outputTokens,
		cacheRead,
		cacheWrite: 0,
		...(thoughts > 0 ? { reasoning: thoughts } : {}),
		totalTokens:
			typeof usageMetadata.totalTokenCount === "number" && usageMetadata.totalTokenCount > 0
				? usageMetadata.totalTokenCount
				: promptTokens + outputTokens,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
	calculateCost(model, usage);
	return usage;
}
