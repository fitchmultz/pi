// Persistent bounded disk cache for resized display PNGs.
import {
	BoundedDiskCache,
	createImageContentKey,
	DEFAULT_DISK_CACHE_MAX_AGE_MS,
	DEFAULT_DISK_CACHE_MAX_BYTES,
	DEFAULT_DISK_CACHE_TEMP_MAX_AGE_MS,
} from "@earendil-works/pi-tui/primitives";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const DISPLAY_CACHE_MAX_AGE_MS = DEFAULT_DISK_CACHE_MAX_AGE_MS;
export const DISPLAY_CACHE_TEMP_MAX_AGE_MS = DEFAULT_DISK_CACHE_TEMP_MAX_AGE_MS;
// Sized for downscaled display PNGs (~213-553 KB at 60-100 cells, measured on a 222-image session):
// 256 files holds a full heavy session (~55-140 MiB raw) across restarts while bounding disk usage at 128 MiB.
export const DISPLAY_CACHE_MAX_FILES = 256;
export const DISPLAY_CACHE_MAX_BYTES = DEFAULT_DISK_CACHE_MAX_BYTES;

const displayDiskCache = new BoundedDiskCache({
	subdir: "display-images",
	extension: ".png",
	maxFiles: DISPLAY_CACHE_MAX_FILES,
});

/** SHA-256 base64url digest of the base64 data string plus exact target dimensions. */
export function computeDisplayCacheKey(
	base64Data: string,
	maxWidthPx: number | undefined,
	maxHeightPx: number | undefined,
	contentKey?: string,
): string {
	const digest = contentKey === undefined || contentKey === "" ? createImageContentKey(base64Data) : contentKey;
	const w =
		maxWidthPx !== undefined && Number.isFinite(maxWidthPx) && maxWidthPx > 0
			? Math.max(1, Math.round(maxWidthPx))
			: 0;
	const h =
		maxHeightPx !== undefined && Number.isFinite(maxHeightPx) && maxHeightPx > 0
			? Math.max(1, Math.round(maxHeightPx))
			: 0;
	return `${digest}-${w}x${h}`;
}

/** Read a cached display PNG, returning base64 on hit or null on miss/invalid/error. */
export async function readDisplayPngCache(key: string): Promise<string | null> {
	const bytes = await displayDiskCache.read(key);
	if (!bytes || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		return null;
	}
	return bytes.toString("base64");
}

/** Write a display PNG to disk with atomic rename, triggering throttled pruning. */
export async function writeDisplayPngCache(key: string, base64Png: string): Promise<void> {
	const png = Buffer.from(base64Png, "base64");
	if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		return;
	}
	await Promise.all([displayDiskCache.write(key, png), displayDiskCache.flush()]);
}

/** Flush pending writes for clean test synchronization. */
export function flushDisplayImageCacheWrites(): Promise<void> {
	return displayDiskCache.flush();
}
