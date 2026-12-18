import { describe, expect, it } from "vitest";
import {
	GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS,
	getEffectiveCacheRetention,
	getPromptCacheTtlMs,
	isCacheWarmingReplayable,
	usesGoogleImplicitCache,
} from "../src/cache-warming.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";

const neon = getBuiltinModel("google", "gemini-4-neon");

describe("Google implicit cache policy", () => {
	it.each(["google-generative-ai", "google-vertex", "google-interactions"] as const)(
		"maps long retention to short, preserves configured lifetimes, and disables replay warming for %s",
		(api) => {
			const builtin: Model<Api> = { ...neon, api };
			const configured: Model<Api> = { ...neon, api, promptCache: { short: 75 } };
			expect(usesGoogleImplicitCache(api)).toBe(true);
			expect(getEffectiveCacheRetention(configured, { cacheRetention: "long" })).toBe("short");
			expect(getEffectiveCacheRetention(configured, { cacheRetention: "none" })).toBe("none");
			expect(getPromptCacheTtlMs(builtin, undefined)).toBeUndefined();
			expect(getPromptCacheTtlMs(configured, { cacheRetention: "long" })).toBe(75_000);
			expect(isCacheWarmingReplayable(builtin, undefined)).toBe(false);
			expect(isCacheWarmingReplayable(configured, { cacheRetention: "short" })).toBe(false);
		},
	);

	it("preserves uncached tail accounting constant and non-Google cache-warming eligibility", () => {
		expect(GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS).toBe(2_050);
		for (const model of [getBuiltinModel("anthropic", "claude-opus-4-6"), getBuiltinModel("openai", "gpt-6-luna")]) {
			expect(usesGoogleImplicitCache(model.api)).toBe(false);
		}
	});
});
