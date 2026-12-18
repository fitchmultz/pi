import type { generateImages as generateImagesGoogleFunction } from "../../api/google-images.ts";
import type { generateImages as generateChatImagesOpenRouterFunction } from "../../api/openrouter-chat-images.ts";
import type { generateImages as generateImagesOpenRouterFunction } from "../../api/openrouter-images.ts";
import { piImageApi } from "../../api/pi-image.lazy.ts";
import { registerImagesApiProvider } from "../../images-api-registry.ts";
import type {
	AssistantImages,
	ImageApi,
	ImageModel,
	ImagesContext,
	ImagesFunction,
	ImagesOptions,
} from "../../types.ts";

interface OpenRouterChatImagesProviderModule {
	generateImages: typeof generateChatImagesOpenRouterFunction;
}

interface OpenRouterImagesProviderModule {
	generateImages: typeof generateImagesOpenRouterFunction;
}

interface GoogleImagesProviderModule {
	generateImages: typeof generateImagesGoogleFunction;
}

let openRouterChatImagesProviderModulePromise: Promise<OpenRouterChatImagesProviderModule> | undefined;
let openRouterImagesProviderModulePromise: Promise<OpenRouterImagesProviderModule> | undefined;
let googleImagesProviderModulePromise: Promise<GoogleImagesProviderModule> | undefined;

function createLazyLoadErrorImages(model: ImageModel<ImageApi>, error: unknown): AssistantImages {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

function loadOpenRouterChatImagesProviderModule(): Promise<OpenRouterChatImagesProviderModule> {
	openRouterChatImagesProviderModulePromise ||= import("../../api/openrouter-chat-images.ts").then(
		(module) => module as OpenRouterChatImagesProviderModule,
	);
	return openRouterChatImagesProviderModulePromise;
}

function loadOpenRouterImagesProviderModule(): Promise<OpenRouterImagesProviderModule> {
	openRouterImagesProviderModulePromise ||= import("../../api/openrouter-images.ts").then(
		(module) => module as OpenRouterImagesProviderModule,
	);
	return openRouterImagesProviderModulePromise;
}

function loadGoogleImagesProviderModule(): Promise<GoogleImagesProviderModule> {
	googleImagesProviderModulePromise ||= import("../../api/google-images.ts").then(
		(module) => module as GoogleImagesProviderModule,
	);
	return googleImagesProviderModulePromise;
}

export const generateChatImagesOpenRouter: ImagesFunction<ImagesOptions> = async (
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: ImagesOptions,
) => {
	try {
		const module = await loadOpenRouterChatImagesProviderModule();
		return await module.generateImages(model, context, options);
	} catch (error) {
		return createLazyLoadErrorImages(model, error);
	}
};

export const generateImagesOpenRouter: ImagesFunction<ImagesOptions> = async (
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: ImagesOptions,
) => {
	try {
		const module = await loadOpenRouterImagesProviderModule();
		return await module.generateImages(model, context, options);
	} catch (error) {
		return createLazyLoadErrorImages(model, error);
	}
};

export const generateImagesGoogle: ImagesFunction<ImagesOptions> = async (
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: ImagesOptions,
) => {
	try {
		const module = await loadGoogleImagesProviderModule();
		return await module.generateImages(model, context, options);
	} catch (error) {
		return createLazyLoadErrorImages(model, error);
	}
};

export function registerBuiltInImagesApiProviders(): void {
	registerImagesApiProvider({
		api: "openrouter-chat-images",
		generateImages: generateChatImagesOpenRouter,
	});
	registerImagesApiProvider({
		api: "openrouter-images",
		generateImages: generateImagesOpenRouter,
	});
	registerImagesApiProvider({ api: "pi-image", generateImages: piImageApi().generateImages });
	registerImagesApiProvider({
		api: "google-images",
		generateImages: generateImagesGoogle,
	});
}

registerBuiltInImagesApiProviders();
