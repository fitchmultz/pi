import {
	type AssistantMessage,
	GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS,
	usesGoogleImplicitCache,
} from "@earendil-works/pi-ai";
import { isGemini4OrLaterModelId } from "@earendil-works/pi-ai/api/google-catalog";
import type { SessionEntry } from "./session-manager.ts";

/** Per-turn overlap estimates at or below this are cache breakpoint granularity noise. */
const NOISE_FLOOR_TOKENS = 1024;

type ReadPriceSource = "usage" | "ancestor" | "catalog" | "unknown";

// ponytail: token counts do not establish prefix identity.
/** A token-count overlap estimate, not proof of a changed cache key or avoidable billing. */
export interface CacheMiss {
	/** Estimated overlap minus current cache reads and any expected Gemini 4 tail reprocessing. */
	missedTokens: number;
	/** Estimated cost above a full cache hit; 0 when the read price is unknown. */
	missedCost: number;
	readPriceSource: ReadPriceSource;
	/** Request-start to request-start gap in milliseconds, not observed idle time. */
	idleMs: number;
	/** Expected transition to a different provider/model on the same ancestry. */
	modelChanged: boolean;
	/** Known effort change on the same provider/model. Missing effort metadata stays unknown. */
	thinkingChanged: boolean;
	/** Known cache-owner change within the same provider. */
	credentialChanged: boolean;
}

export interface CacheWasteTotals {
	missedTokens: number;
	/** Sum of priced estimates only; never part of real session usage/cost accounting. */
	missedCost: number;
	missCount: number;
	modelSwitchCount: number;
	thinkingSwitchCount: number;
	credentialSwitchCount: number;
	ancestorPriceCount: number;
	catalogPriceCount: number;
	unpricedMissCount: number;
}

/** Minimal pricing lookup, satisfied by ModelRuntime. Cost is $/million tokens. */
export interface ModelPriceSource {
	getModel(provider: string, modelId: string): { cost: { cacheRead: number } } | undefined;
}

interface PreviousRequest {
	promptTokens: number;
	modelKey: string;
	provider: string;
	thinkingLevel?: AssistantMessage["thinkingLevel"];
	providerThinkingLevel?: string;
	cacheIdentity?: string;
	timestamp: number;
	/** Last observed read rate on this uninterrupted provider/model ancestry. */
	readPerToken?: number;
	/** Some earlier request on this ancestry reported cache activity. */
	reportedCache: boolean;
}

function detectMiss(
	prev: PreviousRequest | undefined,
	message: AssistantMessage,
	models: ModelPriceSource,
): CacheMiss | undefined {
	const usage = message.usage;
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	// Cache-read-only providers do not report writes. A normalized zero alone
	// cannot distinguish a total miss from a provider that never reports caching.
	if (!prev || promptTokens <= 0 || (usage.cacheRead + usage.cacheWrite === 0 && !prev.reportedCache)) {
		return undefined;
	}

	const modelId = message.responseModel ?? message.model;
	const growth = promptTokens - prev.promptTokens;
	let missedTokens = Math.min(prev.promptTokens, promptTokens) - usage.cacheRead;
	if (
		usage.cacheRead > 0 &&
		growth >= 0 &&
		growth < GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS &&
		usesGoogleImplicitCache(message.api) &&
		isGemini4OrLaterModelId(modelId)
	) {
		missedTokens -= GOOGLE_IMPLICIT_CACHE_UNCACHED_TAIL_TOKENS;
	}
	if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined;

	const modelChanged = `${message.provider}/${modelId}` !== prev.modelKey;
	const thinkingChanged =
		!modelChanged &&
		(prev.providerThinkingLevel !== undefined && message.providerThinkingLevel !== undefined
			? prev.providerThinkingLevel !== message.providerThinkingLevel
			: prev.thinkingLevel !== undefined &&
				message.thinkingLevel !== undefined &&
				prev.thinkingLevel !== message.thinkingLevel);
	const credentialChanged =
		prev.provider === message.provider &&
		prev.cacheIdentity !== undefined &&
		message.cacheIdentity !== undefined &&
		prev.cacheIdentity !== message.cacheIdentity;
	const paidTokens = usage.input + usage.cacheWrite;
	const paidPerToken = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
	let readPerToken = usage.cacheRead > 0 ? usage.cost.cacheRead / usage.cacheRead : undefined;
	let readPriceSource: ReadPriceSource = "usage";
	if (
		readPerToken === undefined &&
		!modelChanged &&
		prev.cacheIdentity === message.cacheIdentity &&
		prev.readPerToken !== undefined
	) {
		readPerToken = prev.readPerToken;
		readPriceSource = "ancestor";
	}
	if (readPerToken === undefined) {
		// Today's catalog is not a historical tariff. Keep the fallback explicitly
		// identifiable, and never substitute a zero read price for missing metadata.
		const catalogRate = models.getModel(message.provider, modelId)?.cost.cacheRead;
		if (catalogRate !== undefined && Number.isFinite(catalogRate) && catalogRate >= 0) {
			readPerToken = catalogRate / 1_000_000;
			readPriceSource = "catalog";
		} else {
			readPriceSource = "unknown";
		}
	}

	return {
		missedTokens,
		missedCost: readPerToken === undefined ? 0 : missedTokens * Math.max(0, paidPerToken - readPerToken),
		readPriceSource,
		idleMs: Math.max(0, message.timestamp - prev.timestamp),
		modelChanged,
		thinkingChanged,
		credentialChanged,
	};
}

function toPreviousRequest(
	req: {
		usage: AssistantMessage["usage"];
		provider: string;
		model: string;
		thinkingLevel?: AssistantMessage["thinkingLevel"];
		providerThinkingLevel?: string;
		cacheIdentity?: string;
		timestamp: number;
		reportedCache: boolean;
	},
	prev: PreviousRequest | undefined,
): PreviousRequest | undefined {
	const usage = req.usage;
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	if (promptTokens <= 0) return undefined;
	const modelKey = `${req.provider}/${req.model}`;
	return {
		promptTokens,
		modelKey,
		provider: req.provider,
		thinkingLevel: req.thinkingLevel,
		providerThinkingLevel: req.providerThinkingLevel,
		cacheIdentity: req.cacheIdentity,
		timestamp: req.timestamp,
		readPerToken:
			usage.cacheRead > 0
				? usage.cost.cacheRead / usage.cacheRead
				: modelKey === prev?.modelKey && req.cacheIdentity === prev.cacheIdentity
					? prev.readPerToken
					: undefined,
		reportedCache: req.reportedCache,
	};
}

function resetsOverlap(entry: SessionEntry): boolean {
	return entry.type === "compaction" || entry.type === "branch_summary";
}

function scan(
	entries: SessionEntry[],
	models: ModelPriceSource,
): { prev: PreviousRequest | undefined; totals: CacheWasteTotals; misses: Map<AssistantMessage, CacheMiss> } {
	let prev: PreviousRequest | undefined;
	const requestsByEntry = new Map<string, PreviousRequest | undefined>();
	const totals: CacheWasteTotals = {
		missedTokens: 0,
		missedCost: 0,
		missCount: 0,
		modelSwitchCount: 0,
		thinkingSwitchCount: 0,
		credentialSwitchCount: 0,
		ancestorPriceCount: 0,
		catalogPriceCount: 0,
		unpricedMissCount: 0,
	};
	const misses = new Map<AssistantMessage, CacheMiss>();

	// Native entries are append-only (parents precede children). Inherit the
	// request from each entry's own parent, never from an abandoned sibling.
	for (const entry of entries) {
		prev = entry.parentId === null ? undefined : requestsByEntry.get(entry.parentId);
		if (resetsOverlap(entry)) {
			prev = undefined;
		} else if (entry.type === "usage" && entry.kind === "cache_warm") {
			prev =
				toPreviousRequest(
					{
						...entry,
						timestamp: Date.parse(entry.timestamp),
						reportedCache: true,
					},
					prev,
				) ?? prev;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const message = entry.message;
			const miss = detectMiss(prev, message, models);
			if (miss) {
				totals.missedTokens += miss.missedTokens;
				totals.missedCost += miss.missedCost;
				totals.missCount += 1;
				if (miss.modelChanged) totals.modelSwitchCount += 1;
				if (miss.thinkingChanged) totals.thinkingSwitchCount += 1;
				if (miss.credentialChanged) totals.credentialSwitchCount += 1;
				if (miss.readPriceSource === "ancestor") totals.ancestorPriceCount += 1;
				if (miss.readPriceSource === "catalog") totals.catalogPriceCount += 1;
				if (miss.readPriceSource === "unknown") totals.unpricedMissCount += 1;
				misses.set(message, miss);
			}
			prev =
				toPreviousRequest(
					{
						...message,
						model: message.responseModel ?? message.model,
						reportedCache:
							(prev?.reportedCache ?? false) || message.usage.cacheRead + message.usage.cacheWrite > 0,
					},
					prev,
				) ?? prev;
		}
		requestsByEntry.set(entry.id, prev);
	}
	return { prev, totals, misses };
}

/**
 * Sum overlap/cost estimates across the supplied native entries, comparing each
 * request only with its own ancestry. All branches may be supplied for session
 * history; this never changes persisted usage or the real session cost total.
 */
export function computeCacheWaste(entries: SessionEntry[], models: ModelPriceSource): CacheWasteTotals {
	return scan(entries, models).totals;
}

/** Re-derive historical notices by assistant reference using native parent ancestry. */
export function collectCacheMisses(
	entries: SessionEntry[],
	models: ModelPriceSource,
): Map<AssistantMessage, CacheMiss> {
	return scan(entries, models).misses;
}

/**
 * Estimate overlap for a just-completed assistant message. Supply getBranch(),
 * not global chronology: message_end fires before the message is persisted, and
 * only the session's current leaf identifies its ancestry.
 */
export function detectCacheMiss(
	entries: SessionEntry[],
	message: AssistantMessage,
	models: ModelPriceSource,
): CacheMiss | undefined {
	// On a single branch, no earlier request or observed read price survives the last reset.
	const reset = entries.findLastIndex(resetsOverlap);
	const active = reset < 0 ? entries : entries.slice(reset + 1);
	return detectMiss(scan(active, models).prev, message, models);
}
