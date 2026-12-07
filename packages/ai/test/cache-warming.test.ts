import { describe, expect, it } from "vitest";
import {
	GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS,
	getEffectiveCacheRetention,
	getPromptCacheTtlMs,
	usesGoogleImplicitCache,
} from "../src/cache-warming.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";

const neon = getBuiltinModel("google", "gemini-4-neon");

describe("Google implicit cache policy", () => {
	it.each(["google-generative-ai", "google-vertex", "google-interactions"] as const)(
		"maps long retention to short and disables cache warming for %s even when promptCache is configured",
		(api) => {
			const model: Model<Api> = { ...neon, api, promptCache: { short: 75, long: 300 } };
			expect(usesGoogleImplicitCache(api)).toBe(true);
			expect(getEffectiveCacheRetention(model, { cacheRetention: "long" })).toBe("short");
			expect(getEffectiveCacheRetention(model, { cacheRetention: "none" })).toBe("none");
			expect(getPromptCacheTtlMs(model, undefined)).toBeUndefined();
			expect(getPromptCacheTtlMs(model, { cacheRetention: "short" })).toBeUndefined();
			expect(getPromptCacheTtlMs(model, { cacheRetention: "long" })).toBeUndefined();
		},
	);

	it("preserves uncached tail accounting constant and non-Google cache-warming eligibility", () => {
		expect(GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS).toBe(2_050);
		for (const model of [getBuiltinModel("anthropic", "claude-opus-4-6"), getBuiltinModel("openai", "gpt-5")]) {
			expect(usesGoogleImplicitCache(model.api)).toBe(false);
		}
	});
});
