import { describe, expect, it } from "vitest";
import { normalizeGoogleModel } from "../src/api/google-catalog.ts";
import {
	requiresToolCallId,
	supportsGoogleStrictToolSampling,
	supportsGoogleTemperature,
	usesGoogleThinkingLevel,
} from "../src/api/google-shared.ts";
import { GOOGLE_MODELS } from "../src/providers/google.models.ts";
import { isGeminiHeliumModelId } from "../src/utils/gemini.ts";
import { getGeminiVersion, supportsGoogleInteractionsMidConvoToolChanges } from "../src/utils/model-operations.ts";

describe("Gemini Helium model identity", () => {
	it.each(["gemini-helium", "gemini-4-helium", "google/gemini-helium", "vendor-GEMINI-HELIUM"])(
		"applies Gemini 4 routing and wire conventions to %s",
		(id) => {
			const model = {
				...GOOGLE_MODELS["gemini-helium"],
				id,
				api: "google-generative-ai" as const,
				compat: undefined,
			};
			expect(isGeminiHeliumModelId(id)).toBe(true);
			expect(getGeminiVersion(id)).toEqual({ major: 4, minor: 0 });
			expect(normalizeGoogleModel(model)).toMatchObject({
				api: "google-interactions",
				compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
			});
			expect(normalizeGoogleModel(model, { preserveApi: true })).toBe(model);
			const gateway = {
				...model,
				baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
			};
			expect(normalizeGoogleModel(gateway)).toBe(gateway);
			expect(supportsGoogleInteractionsMidConvoToolChanges({ ...gateway, api: "google-interactions" })).toBe(true);
			expect(usesGoogleThinkingLevel(gateway)).toBe(true);
			expect(requiresToolCallId(gateway)).toBe(true);
			expect(supportsGoogleStrictToolSampling(gateway)).toBe(true);
			expect(supportsGoogleTemperature(gateway)).toBe(false);
		},
	);

	it.each(["gemini-other", "notgemini-helium", "gemini-helium-preview", "gemini-heliumish"])(
		"does not infer a version from %s",
		(id) => {
			expect(isGeminiHeliumModelId(id)).toBe(false);
			expect(getGeminiVersion(id)).toBeUndefined();
		},
	);
});
