import type { Model } from "@earendil-works/pi-ai";

// Offline tests use the former Sonnet 4.5 metadata to keep their behavior independent of the live catalog.
export const claudeSonnet45: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5 (latest)",
	type: "chat",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200_000,
	maxTokens: 64_000,
	compat: { supportsStrictTools: true },
	promptCache: { short: 300, long: 3600 },
	inputLimits: {
		maxRequestBytes: 32 * 1024 * 1024,
		images: {
			maxBase64Bytes: 10 * 1024 * 1024,
			maxDimension: 8000,
			manyImagesThreshold: 20,
			manyImagesMaxDimension: 3000,
			maxPerRequest: 100,
			resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
		},
	},
};
