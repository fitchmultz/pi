// The public Google API and the catalog share the same dependency-free model ID checks.
import { getGeminiVersion } from "../utils/gemini.ts";

export { isGemini3OrLaterById, usesThinkingLevelById } from "../utils/gemini.ts";

/** The Gemini wire family, including unnumbered aliases such as Helium. */
export function getGeminiMajorVersion(modelId: string): number | undefined {
	return getGeminiVersion(modelId)?.major;
}
