// Persistent bounded disk cache for resized display PNGs.
import { createHash } from "node:crypto";
import { BoundedDiskCache } from "@earendil-works/pi-tui";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const DISPLAY_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const DISPLAY_CACHE_TEMP_MAX_AGE_MS = 5 * 60_000;
export const DISPLAY_CACHE_PRUNE_INTERVAL_MS = 60_000;
export const DISPLAY_CACHE_WRITES_PER_PRUNE = 16;
// Sized for downscaled display PNGs (~213-553 KB at 60-100 cells, measured on a 222-image session):
// 256 files holds a full heavy session (~55-140 MiB raw) across restarts while bounding disk usage at 128 MiB.
export const DISPLAY_CACHE_MAX_FILES = 256;
export const DISPLAY_CACHE_MAX_BYTES = 128 * 1024 * 1024;

const displayDiskCache = new BoundedDiskCache({
	subdir: "display-images",
	extension: ".png",
	maxAgeMs: DISPLAY_CACHE_MAX_AGE_MS,
	tempMaxAgeMs: DISPLAY_CACHE_TEMP_MAX_AGE_MS,
	pruneIntervalMs: DISPLAY_CACHE_PRUNE_INTERVAL_MS,
	writesPerPrune: DISPLAY_CACHE_WRITES_PER_PRUNE,
	maxFiles: DISPLAY_CACHE_MAX_FILES,
	maxBytes: DISPLAY_CACHE_MAX_BYTES,
	mtimeTouchThresholdMs: 60 * 60_000,
});

/**
 * Round a display dimension to a 128 px bucket so minor pane width changes share the same
 * cached PNG. Values below 128 stay exact so tiny test fixtures keep their pixel dimensions.
 */
export function bucketDisplayDimension(px: number | undefined): number | undefined {
	if (px === undefined || !Number.isFinite(px) || px <= 0) return undefined;
	const rounded = Math.max(1, Math.round(px));
	if (rounded < 128) return rounded;
	return Math.ceil(rounded / 128) * 128;
}

/** SHA-256 base64url digest of the base64 data string plus bucketed dimensions. */
export function computeDisplayCacheKey(
	base64Data: string,
	bucketW: number | undefined,
	bucketH: number | undefined,
): string {
	const digest = createHash("sha256").update(base64Data).digest("base64url");
	return `${digest}-${bucketW ?? 0}x${bucketH ?? 0}`;
}

/** Read a cached display PNG, returning base64 on hit or null on miss/invalid/error. */
export async function readDisplayPngCache(key: string): Promise<string | null> {
	const bytes = await displayDiskCache.read(key);
	if (!bytes || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
	return bytes.toString("base64");
}

/** Write a display PNG to disk with atomic rename, triggering throttled pruning. */
export function writeDisplayPngCache(key: string, base64Png: string): Promise<void> {
	const png = Buffer.from(base64Png, "base64");
	if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return Promise.resolve();
	void displayDiskCache.write(key, png);
	return displayDiskCache.flush();
}

/** Flush pending writes for clean test synchronization. */
export function flushDisplayImageCacheWrites(): Promise<void> {
	return displayDiskCache.flush();
}
