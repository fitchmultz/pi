export interface PromptProgress {
	total: number;
	cache: number;
	processed: number;
	timeMs: number;
}

function isProgressCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isProgress(raw: object): raw is { total: number; cache: number; processed: number; time_ms: number } {
	return (
		"total" in raw &&
		isProgressCount(raw.total) &&
		"cache" in raw &&
		isProgressCount(raw.cache) &&
		"processed" in raw &&
		isProgressCount(raw.processed) &&
		"time_ms" in raw &&
		isProgressCount(raw.time_ms)
	);
}

/**
 * Extract llama.cpp / ds4-server `prompt_progress` metadata from a raw streaming
 * provider chunk (`{ prompt_progress: { total, cache, processed, time_ms } }`).
 */
export function extractPromptProgress(data: unknown): PromptProgress | undefined {
	if (typeof data !== "object" || data === null || !("prompt_progress" in data)) {
		return undefined;
	}
	const progress = data.prompt_progress;
	if (typeof progress !== "object" || progress === null || !isProgress(progress)) {
		return undefined;
	}
	const { total, cache, processed, time_ms: timeMs } = progress;
	const normalizedTotal = Math.floor(total);
	if (normalizedTotal <= 0) {
		return undefined;
	}
	const normalizedCache = Math.min(Math.floor(cache), normalizedTotal);
	const normalizedProcessed = Math.min(Math.max(Math.floor(processed), normalizedCache), normalizedTotal);
	return {
		total: normalizedTotal,
		cache: normalizedCache,
		processed: normalizedProcessed,
		timeMs,
	};
}
