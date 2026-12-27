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
	if (!match) {
		return isGeminiHeliumModelId(modelId) ? { major: 4, minor: 0 } : undefined;
	}
	return {
		major: Number.parseInt(match[1], 10),
		minor: Number.parseInt(match.at(2) ?? "0", 10),
	};
}

/** Gemini 4 chat models share conversation state. https://aistudio.google.com/docs/choosing-a-model */
export function isGemini4TextModelId(modelId: string): boolean {
	const id = modelId.toLowerCase();
	if (id.startsWith("deep-research-") || /(?:^|-)image(?:$|-)/.test(id)) {
		return false;
	}
	return getGeminiVersion(id)?.major === 4;
}

/** Whether the model ID identifies Gemini 4 or later, including prefixed and minor-version IDs. */
export function isGemini4OrLaterModelId(modelId: string): boolean {
	return (getGeminiVersion(modelId)?.major ?? 0) >= 4;
}

/** Whether the model ID names a model that takes `thinkingLevel`: Gemini 3 Pro or Flash, Gemini 4+, Gemma 4. */
export function usesThinkingLevelById(modelId: string): boolean {
	const id = modelId.toLowerCase();
	return (
		// Match Gemini 3 Pro/Flash IDs with or without a minor version, such as
		// gemini-3-flash-preview, gemini-3.1-pro-preview, and gemini-3.8-flash.
		/gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
		// Match Gemini 4 and later, such as gemini-4-argon (#10890).
		isGemini4OrLaterModelId(id) ||
		id === "gemini-flash-latest" ||
		id === "gemini-flash-lite-latest" ||
		// Match both hosted Gemma 4 naming forms: gemma-4-* and gemma4-*.
		/gemma-?4/.test(id)
	);
}

/** Whether the model ID names Gemini 3 or later, including Helium and prefixed IDs. */
export function isGemini3OrLaterById(modelId: string): boolean {
	return (getGeminiVersion(modelId)?.major ?? 0) >= 3;
}
