import { openAIDecisionsApi } from "../api/openai-decisions.lazy.ts";
import { openAIResponsesApi } from "../api/openai-responses.lazy.ts";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.ts";
import { loadOpenAIChatGPTOAuth } from "../auth/oauth/load.ts";
import type { Credential } from "../auth/types.ts";
import { createProvider, isModelType, type Provider } from "../models.ts";
import type { AnyModel, ClassifierModel } from "../types.ts";
import { OPENAI_CLASSIFIER_MODELS, OPENAI_MODELS } from "./openai.models.ts";

// Sign in with ChatGPT rejects Decisions and Responses video_read. Keep the API-key catalog intact.
// https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
function availableModels<T extends AnyModel>(models: readonly T[], credential: Credential | undefined): readonly T[] {
	if (credential?.type !== "oauth") return models;
	return models
		.filter((model) => !isModelType(model, "classifier"))
		.map((model) =>
			model.input.includes("video") ? { ...model, input: model.input.filter((input) => input !== "video") } : model,
		);
}

export function openaiProvider(): Provider<"openai-responses"> {
	return createProvider<"openai-responses">({
		id: "openai",
		name: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
		auth: {
			apiKey: envApiKeyAuth("OpenAI API key", ["OPENAI_API_KEY"]),
			oauth: lazyOAuth({
				name: "OpenAI (ChatGPT subscription)",
				isSubscription: true,
				loginLabel: "Sign in with ChatGPT",
				load: loadOpenAIChatGPTOAuth,
			}),
		},
		models: () => [
			...Object.values(OPENAI_MODELS),
			...Object.values<ClassifierModel<"openai-decisions">>(OPENAI_CLASSIFIER_MODELS),
		],
		filterModels: availableModels,
		filterAllModels: availableModels,
		api: openAIResponsesApi(),
		classifiers: {
			"openai-decisions": openAIDecisionsApi(),
		},
	});
}
