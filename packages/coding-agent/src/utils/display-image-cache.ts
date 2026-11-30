// Persistent bounded disk cache for resized display PNGs.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const DISPLAY_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const DISPLAY_CACHE_TEMP_MAX_AGE_MS = 5 * 60_000;
export const DISPLAY_CACHE_PRUNE_INTERVAL_MS = 60_000;
export const DISPLAY_CACHE_WRITES_PER_PRUNE = 16;
// Sized for downscaled display PNGs (~213-553 KB at 60-100 cells, measured on a 222-image session):
// 256 files holds a full heavy session (~55-140 MiB raw) across restarts while bounding disk usage at 128 MiB.
export const DISPLAY_CACHE_MAX_FILES = 256;
export const DISPLAY_CACHE_MAX_BYTES = 128 * 1024 * 1024;

const MTIME_TOUCH_THRESHOLD_MS = 60 * 60_000;

let pendingWrites = Promise.resolve();
let writeSequence = 0;
let nextPrune = 0;
let writesSincePrune = 0;

function cacheDirectory(): string {
	return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi", "display-images");
}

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
	const directory = cacheDirectory();
	const path = join(directory, `${key}.png`);
	try {
		const bytes = await readFile(path);
		if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
		// Lazy LRU touch: bump mtime when older than the threshold so frequently viewed
		// sessions stay warm without spamming utimes on every read.
		const st = await stat(path).catch(() => undefined);
		if (st && Date.now() - st.mtimeMs > MTIME_TOUCH_THRESHOLD_MS) {
			const now = new Date();
			void utimes(path, now, now).catch(() => {});
		}
		return bytes.toString("base64");
	} catch {
		return null;
	}
}

/** Write a display PNG to disk with atomic rename, triggering throttled pruning. */
export function writeDisplayPngCache(key: string, base64Png: string): Promise<void> {
	const directory = cacheDirectory();
	// Serialize writes so rapid concurrent calls never race pruning or temp files.
	pendingWrites = pendingWrites
		.then(async () => {
			const png = Buffer.from(base64Png, "base64");
			if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return;
			const temp = join(directory, `${key}.${process.pid}.${++writeSequence}.tmp`);
			try {
				await mkdir(directory, { recursive: true, mode: 0o700 });
				await writeFile(temp, png, { mode: 0o600, flag: "wx" });
				await rename(temp, join(directory, `${key}.png`));
			} catch {
				await unlink(temp).catch(() => {});
				return;
			}
			const now = Date.now();
			if (++writesSincePrune >= DISPLAY_CACHE_WRITES_PER_PRUNE || now >= nextPrune) {
				writesSincePrune = 0;
				nextPrune = now + DISPLAY_CACHE_PRUNE_INTERVAL_MS;
				await pruneDisplayImageCache(directory, now);
			}
		})
		.catch(() => {});
	return pendingWrites;
}

async function pruneDisplayImageCache(directory: string, now: number): Promise<void> {
	const images: { name: string; mtimeMs: number; size: number }[] = [];
	let totalBytes = 0;
	for (const file of await readdir(directory, { withFileTypes: true })) {
		const temporary = file.name.endsWith(".tmp");
		if (!file.isFile() || (!temporary && !file.name.endsWith(".png"))) continue;
		const path = join(directory, file.name);
		const entry = await stat(path).catch(() => undefined);
		if (!entry) continue;
		if (now - entry.mtimeMs > (temporary ? DISPLAY_CACHE_TEMP_MAX_AGE_MS : DISPLAY_CACHE_MAX_AGE_MS)) {
			await unlink(path).catch(() => {});
		} else if (!temporary) {
			images.push({ name: file.name, mtimeMs: entry.mtimeMs, size: entry.size });
			totalBytes += entry.size;
		}
	}
	if (images.length <= DISPLAY_CACHE_MAX_FILES && totalBytes <= DISPLAY_CACHE_MAX_BYTES) return;
	images.sort((a, b) => a.mtimeMs - b.mtimeMs);
	let count = images.length;
	for (const { name, size } of images) {
		if (count <= DISPLAY_CACHE_MAX_FILES && totalBytes <= DISPLAY_CACHE_MAX_BYTES) break;
		try {
			await unlink(join(directory, name));
			count--;
			totalBytes -= size;
		} catch {
			// Best-effort eviction.
		}
	}
}

/** Flush pending writes for clean test synchronization. */
export function flushDisplayImageCacheWrites(): Promise<void> {
	return pendingWrites;
}
