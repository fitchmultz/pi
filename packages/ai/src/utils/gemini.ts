export const GEMINI_HELIUM_ID = "gemini-helium";
export const GEMINI_4_HELIUM_ID = "gemini-4-helium";

const HELIUM_ID = new RegExp(`(?:^|[-/])(?:${GEMINI_HELIUM_ID}|${GEMINI_4_HELIUM_ID})$`, "i");

/** Match Google's canonical Helium ID or its numbered alias, including host and vendor prefixes. */
export function isGeminiHeliumModelId(modelId: string): boolean {
	return HELIUM_ID.test(modelId);
}

/** Read the Gemini wire family from a model ID, including prefixed IDs (#12321). */
export function getGeminiVersion(modelId: string): { major: number; minor: number } | undefined {
	const match = modelId.match(/gemini(?:-live)?-(\d+)(?:\.(\d+))?/i);
	// Google normalizes the Gemini 4 Helium alias to an unnumbered ID on both chat APIs.
	if (!match) return isGeminiHeliumModelId(modelId) ? { major: 4, minor: 0 } : undefined;
	return {
		major: Number.parseInt(match[1], 10),
		minor: match[2] ? Number.parseInt(match[2], 10) : 0,
	};
}

/** Whether the model ID identifies Gemini 4 or later, including prefixed and minor-version IDs. */
export function isGemini4OrLaterModelId(modelId: string): boolean {
	return (getGeminiVersion(modelId)?.major ?? 0) >= 4;
}
