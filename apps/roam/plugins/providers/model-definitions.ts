// pi-ai's model definitions as a model provider kind gives them, a summary (a chat model's, or an image or classifier
// model's) and plain JSON, for any kind using pi-ai's.

import type { Api, JsonValue, Model } from "@earendil-works/pi-roam/v1";
import {
	type AnyModel,
	getSupportedThinkingLevels,
	isGemini4OrLaterModelId,
	type ModelTypeMap,
	supportsPersistentMode,
} from "@earendil-works/pi-roam/v1/server";
import type { GoogleApi, ModelId, ModelInfo, TypedModelInfo } from "./contract.ts";

/** A composed model retains its original Interactions eligibility while using GenerateContent. */
export type RoutedModel = Model<Api> & { readonly googleApi?: GoogleApi };

/** Only Google's own Interactions models and Gemini 4 or later can switch APIs. */
export function googleApiOf(model: RoutedModel): GoogleApi | undefined {
	if (model.provider !== "google") return undefined;
	if (model.api === "google-interactions") return "interactions";
	if (
		model.api === "google-generative-ai" &&
		(model.googleApi === "generate-content" || isGemini4OrLaterModelId(model.id))
	)
		return "generate-content";
	return undefined;
}

/** `model` (pi-ai's definition) as pickers and the Settings part show it. */
export function modelInfo(model: RoutedModel): ModelInfo {
	const { id, api, name, reasoning, contextWindow, cost } = model;
	const provider = model.underlyingProvider ?? model.provider;
	const googleApi = googleApiOf(model);
	return {
		// pi-ai's model id, a model of its provider's: the id is made here.
		model: id as ModelId,
		provider,
		api,
		name,
		reasoning,
		thinkingLevels: getSupportedThinkingLevels(model),
		...(supportsPersistentMode(model)
			? { persistent: { clocks: model.api === "openai-codex-responses" ? ["client"] : ["hosted", "client"] } }
			: {}),
		...(googleApi === undefined ? {} : { googleApi }),
		contextWindow,
		cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite },
	};
}

/** `model`, an image or classifier model, as `TypedModelInfo` says it. */
export function typedModelInfo(model: ModelTypeMap["image" | "classifier"]): TypedModelInfo {
	return {
		type: model.type,
		// pi-ai's model id, a model of its provider's: the id is made here.
		model: model.id as ModelId,
		name: model.name,
		input: [...model.input],
		...(model.type === "image" ? { output: [...model.output] } : {}),
	};
}

/**
 * `model`, pi-ai's definition (of any type), as JSON: an own property that is `undefined` left out, at every depth. A provider may
 * give one (pi-ai's faux provider: `inputLimits: undefined`), and a member's value that is not JSON fails its delivery
 * over a link.
 */
export function modelDefinition(model: AnyModel): JsonValue {
	return plain(model);
}

/** `value`, part of a pi-ai definition, as JSON (see `modelDefinition`). */
function plain(value: unknown): JsonValue {
	if (Array.isArray(value)) return value.map(plain);
	// A definition holds JSON's types and `undefined` only (trust boundary: pi-ai's provider data).
	if (value === null || typeof value !== "object") return value as JsonValue;
	const result: { [key: string]: JsonValue } = {};
	for (const [key, field] of Object.entries(value)) if (field !== undefined) result[key] = plain(field);
	return result;
}
