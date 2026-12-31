import type { StreamOptions, ThinkingLevel } from "./types.ts";

/**
 * Thinking level for Gemini models that use `thinkingLevel` instead of `thinkingBudget`.
 * Mirrors Google's ThinkingLevel enum values.
 */
export type GoogleApiThinkingLevel = "THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
export type ResolvedGoogleThinkingLevel = Exclude<ThinkingLevel, "max">;

/** Request options both Google adapters accept. */
export interface GoogleOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any";
	/** Gemini Developer API only. */
	serviceTier?: "flex" | "priority";
	thinking?: {
		enabled: boolean;
		budgetTokens?: number; // -1 for dynamic, 0 to disable
		level?: GoogleApiThinkingLevel;
		includeThoughts?: boolean;
	};
}

export interface GoogleVertexOptions extends GoogleOptions {
	project?: string;
	location?: string;
}

/** Google Interactions options. Use `store: false` to opt out of Google-side history. */
export interface GoogleInteractionsOptions extends StreamOptions {
	store?: boolean;
	background?: boolean;
	/** With background: true, stream the stored job here instead of returning a deferred handle. */
	stream?: boolean;
	toolChoice?: "auto" | "none" | "any";
	thinkingLevel?: "minimal" | "low" | "medium" | "high" | "xhigh";
	thinkingSummaries?: "auto" | "none";
	serviceTier?: "standard" | "flex" | "priority";
}
