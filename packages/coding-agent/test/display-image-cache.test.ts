import { mkdir, readdir, readFile, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	bucketDisplayDimension,
	computeDisplayCacheKey,
	DISPLAY_CACHE_MAX_AGE_MS,
	DISPLAY_CACHE_MAX_BYTES,
	DISPLAY_CACHE_MAX_FILES,
	DISPLAY_CACHE_TEMP_MAX_AGE_MS,
	flushDisplayImageCacheWrites,
	readDisplayPngCache,
	writeDisplayPngCache,
} from "../src/utils/display-image-cache.ts";
import { loadSharp, type SharpModule } from "../src/utils/sharp.ts";

const sharp = loadSharp();
const sharpIt = it.skipIf(!sharp);

// 1x1 red PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

let testCacheDir: string;

beforeEach(async () => {
	testCacheDir = join(tmpdir(), `pi-display-cache-test-${process.pid}-${Date.now()}`);
	await mkdir(testCacheDir, { recursive: true });
	vi.stubEnv("XDG_CACHE_HOME", testCacheDir);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

function cacheDir(): string {
	return join(testCacheDir, "pi", "display-images");
}

async function createPngBase64(width: number, height: number): Promise<string> {
	const rgba = Buffer.alloc(width * height * 4, 0xff);
	const buf = await (sharp as SharpModule)(rgba, { raw: { width, height, channels: 4 } })
		.png({ compressionLevel: 1 })
		.toBuffer();
	return buf.toString("base64");
}

describe("bucketDisplayDimension", () => {
	it("returns undefined for non-finite and non-positive values", () => {
		expect(bucketDisplayDimension(undefined)).toBeUndefined();
		expect(bucketDisplayDimension(0)).toBeUndefined();
		expect(bucketDisplayDimension(-10)).toBeUndefined();
		expect(bucketDisplayDimension(NaN)).toBeUndefined();
		expect(bucketDisplayDimension(Infinity)).toBeUndefined();
	});

	it("returns exact value below 128", () => {
		expect(bucketDisplayDimension(1)).toBe(1);
		expect(bucketDisplayDimension(32)).toBe(32);
		expect(bucketDisplayDimension(127)).toBe(127);
		expect(bucketDisplayDimension(127.4)).toBe(127);
	});

	it("rounds up to 128 px buckets at and above 128", () => {
		expect(bucketDisplayDimension(128)).toBe(128);
		expect(bucketDisplayDimension(129)).toBe(256);
		expect(bucketDisplayDimension(256)).toBe(256);
		expect(bucketDisplayDimension(567)).toBe(640);
		expect(bucketDisplayDimension(576)).toBe(640);
		expect(bucketDisplayDimension(585)).toBe(640);
		expect(bucketDisplayDimension(600)).toBe(640);
		expect(bucketDisplayDimension(640)).toBe(640);
		expect(bucketDisplayDimension(641)).toBe(768);
	});
});

describe("computeDisplayCacheKey", () => {
	it("produces a stable key with dimensions", () => {
		const key = computeDisplayCacheKey("abc", 640, 480);
		expect(key).toMatch(/^[A-Za-z0-9_-]+-640x480$/);
		// Same inputs produce same key.
		expect(computeDisplayCacheKey("abc", 640, 480)).toBe(key);
	});

	it("uses 0 for undefined dimensions", () => {
		const key = computeDisplayCacheKey("abc", undefined, undefined);
		expect(key).toMatch(/-0x0$/);
	});

	it("different data produces different keys", () => {
		const a = computeDisplayCacheKey("abc", 640, undefined);
		const b = computeDisplayCacheKey("def", 640, undefined);
		expect(a).not.toBe(b);
	});
});

describe("readDisplayPngCache / writeDisplayPngCache", () => {
	it("returns null on cache miss", async () => {
		const result = await readDisplayPngCache("nonexistent-key");
		expect(result).toBeNull();
	});

	it("round-trips a valid PNG", async () => {
		const key = computeDisplayCacheKey(TINY_PNG_BASE64, 1, 1);
		await writeDisplayPngCache(key, TINY_PNG_BASE64);
		await flushDisplayImageCacheWrites();

		const result = await readDisplayPngCache(key);
		expect(result).toBe(TINY_PNG_BASE64);
	});

	it("rejects corrupt data on read", async () => {
		const dir = cacheDir();
		await mkdir(dir, { recursive: true });
		// Write a file that is not a valid PNG.
		await writeFile(join(dir, "bad-key.png"), "not a png");

		const result = await readDisplayPngCache("bad-key");
		expect(result).toBeNull();
	});

	it("ignores invalid PNG data on write", async () => {
		const key = "invalid-write-test";
		// base64 of "hello world" (not a PNG).
		await writeDisplayPngCache(key, Buffer.from("hello world").toString("base64"));
		await flushDisplayImageCacheWrites();

		// File should not have been created.
		const result = await readDisplayPngCache(key);
		expect(result).toBeNull();
	});

	it("creates directory with 0o700 and file with 0o600 on POSIX", async () => {
		if (process.platform === "win32") return;

		const key = computeDisplayCacheKey(TINY_PNG_BASE64, 1, 1);
		await writeDisplayPngCache(key, TINY_PNG_BASE64);
		await flushDisplayImageCacheWrites();

		const dir = cacheDir();
		const dirStat = await stat(dir);
		expect(dirStat.mode & 0o777).toBe(0o700);

		const fileStat = await stat(join(dir, `${key}.png`));
		expect(fileStat.mode & 0o777).toBe(0o600);
	});

	it("recovers from FS errors (parent path is a regular file)", async () => {
		// Use a separate XDG_CACHE_HOME where "pi" is a regular file, not a directory.
		const blockedCacheDir = join(tmpdir(), `pi-display-cache-blocked-${process.pid}-${Date.now()}`);
		await mkdir(blockedCacheDir, { recursive: true });
		await writeFile(join(blockedCacheDir, "pi"), "blocker");
		vi.stubEnv("XDG_CACHE_HOME", blockedCacheDir);

		const key = "fs-error-test";
		// Should not throw.
		await writeDisplayPngCache(key, TINY_PNG_BASE64);
		await flushDisplayImageCacheWrites();

		const result = await readDisplayPngCache(key);
		expect(result).toBeNull();
	});

	it("lazy LRU touch bumps mtime when older than 1 hour", async () => {
		const key = computeDisplayCacheKey(TINY_PNG_BASE64, 1, 1);
		await writeDisplayPngCache(key, TINY_PNG_BASE64);
		await flushDisplayImageCacheWrites();

		const filePath = join(cacheDir(), `${key}.png`);
		// Backdate the file by 2 hours.
		const old = new Date(Date.now() - 2 * 60 * 60_000);
		await utimes(filePath, old, old);

		const result = await readDisplayPngCache(key);
		expect(result).toBe(TINY_PNG_BASE64);

		// Give the fire-and-forget utimes a moment to settle.
		await new Promise((resolve) => setTimeout(resolve, 50));
		const st = await stat(filePath);
		// mtime should now be recent (within the last 10 seconds).
		expect(Date.now() - st.mtimeMs).toBeLessThan(10_000);
	});
});

describe("pruning", () => {
	sharpIt("removes expired .png (>7d) and stale .tmp (>5m), keeps fresh .tmp", async () => {
		const dir = cacheDir();
		await mkdir(dir, { recursive: true, mode: 0o700 });

		// Create an expired PNG (8 days old).
		const expiredPng = join(dir, "expired.png");
		const pngBytes = Buffer.from(TINY_PNG_BASE64, "base64");
		await writeFile(expiredPng, pngBytes);
		const oldDate = new Date(Date.now() - DISPLAY_CACHE_MAX_AGE_MS - 60_000);
		await utimes(expiredPng, oldDate, oldDate);

		// Create a stale tmp (10 minutes old).
		const staleTmp = join(dir, "stale.123.1.tmp");
		await writeFile(staleTmp, "temp");
		const staleTmpDate = new Date(Date.now() - DISPLAY_CACHE_TEMP_MAX_AGE_MS - 60_000);
		await utimes(staleTmp, staleTmpDate, staleTmpDate);

		// Create a fresh tmp (just now).
		const freshTmp = join(dir, "fresh.123.2.tmp");
		await writeFile(freshTmp, "temp");

		// Trigger pruning by writing enough entries.
		for (let i = 0; i < 17; i++) {
			const base64 = await createPngBase64(1 + i, 1);
			const key = computeDisplayCacheKey(base64, 1 + i, 1);
			await writeDisplayPngCache(key, base64);
		}
		await flushDisplayImageCacheWrites();

		const remaining = await readdir(dir);
		// Expired PNG and stale tmp should be gone.
		expect(remaining).not.toContain("expired.png");
		expect(remaining).not.toContain("stale.123.1.tmp");
		// Fresh tmp should remain.
		expect(remaining).toContain("fresh.123.2.tmp");
	});

	sharpIt("evicts oldest .png when exceeding DISPLAY_CACHE_MAX_FILES", async () => {
		// Use a fresh XDG_CACHE_HOME so module-level prune counters from earlier tests
		// do not affect the trigger threshold.
		const freshCacheHome = join(tmpdir(), `pi-display-cache-maxfiles-${process.pid}-${Date.now()}`);
		await mkdir(freshCacheHome, { recursive: true });
		vi.stubEnv("XDG_CACHE_HOME", freshCacheHome);
		const dir = join(freshCacheHome, "pi", "display-images");
		await mkdir(dir, { recursive: true, mode: 0o700 });

		// Pre-populate with MAX_FILES + 20 entries so the total clearly exceeds the limit.
		const pngBytes = Buffer.from(TINY_PNG_BASE64, "base64");
		const overfill = DISPLAY_CACHE_MAX_FILES + 20;
		for (let i = 0; i < overfill; i++) {
			const name = `old-${String(i).padStart(4, "0")}.png`;
			await writeFile(join(dir, name), pngBytes, { mode: 0o600 });
			const date = new Date(Date.now() - (overfill - i) * 1000);
			await utimes(join(dir, name), date, date);
		}

		// Write 17 new entries to trigger pruning (exceeds WRITES_PER_PRUNE).
		for (let i = 0; i < 17; i++) {
			const base64 = await createPngBase64(2 + i, 2);
			const key = computeDisplayCacheKey(base64, 2 + i, 2);
			await writeDisplayPngCache(key, base64);
		}
		await flushDisplayImageCacheWrites();

		const remaining = (await readdir(dir)).filter((f) => f.endsWith(".png"));
		// After pruning, count should be at most MAX_FILES plus the writes that landed
		// after the last prune trigger (at most WRITES_PER_PRUNE - 1).
		expect(remaining.length).toBeLessThan(DISPLAY_CACHE_MAX_FILES + 17);
		// Significantly fewer than what we started with: overfill + 17 new = 293.
		expect(remaining.length).toBeLessThan(overfill + 17);
		// The oldest pre-populated entries should have been evicted.
		expect(remaining).not.toContain("old-0000.png");
	});

	sharpIt("evicts oldest .png when exceeding DISPLAY_CACHE_MAX_BYTES", async () => {
		const freshCacheHome = join(tmpdir(), `pi-display-cache-maxbytes-${process.pid}-${Date.now()}`);
		await mkdir(freshCacheHome, { recursive: true });
		vi.stubEnv("XDG_CACHE_HOME", freshCacheHome);
		const dir = join(freshCacheHome, "pi", "display-images");
		await mkdir(dir, { recursive: true, mode: 0o700 });

		// Pre-populate with 4 sparse ~40 MiB .png files (PNG signature + truncate).
		// Total 160 MiB > DISPLAY_CACHE_MAX_BYTES (128 MiB), only 4 files << MAX_FILES.
		const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const sparseSize = 40 * 1024 * 1024;
		for (let i = 0; i < 4; i++) {
			const name = `big-${i}.png`;
			const path = join(dir, name);
			await writeFile(path, PNG_SIG, { mode: 0o600 });
			await truncate(path, sparseSize);
			// Stagger mtimes so eviction order is deterministic (oldest first).
			const date = new Date(Date.now() - (4 - i) * 1000);
			await utimes(path, date, date);
		}

		// Trigger pruning.
		for (let i = 0; i < 17; i++) {
			const base64 = await createPngBase64(3 + i, 3);
			const key = computeDisplayCacheKey(base64, 3 + i, 3);
			await writeDisplayPngCache(key, base64);
		}
		await flushDisplayImageCacheWrites();

		const remaining = (await readdir(dir)).filter((f) => f.endsWith(".png"));
		let totalBytes = 0;
		for (const name of remaining) {
			const st = await stat(join(dir, name));
			totalBytes += st.size;
		}
		expect(totalBytes).toBeLessThanOrEqual(DISPLAY_CACHE_MAX_BYTES);
		// The oldest sparse files should have been evicted.
		expect(remaining).not.toContain("big-0.png");
	});
});

describe("end-to-end encodeDisplayImageInWorker with disk cache", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	sharpIt("writes cache on miss and serves cached PNG on second call without re-encoding", async () => {
		const codecs = await import("../src/utils/display-image-codecs.ts");
		const sharpSpy = vi.spyOn(codecs, "encodeDisplayPngWithSharp");
		const { encodeDisplayImageInWorker } = await import("../src/utils/image-resize.ts");

		const base64 = await createPngBase64(200, 100);

		// First call: cache miss, encodes fresh.
		const result1 = await encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: base64,
			mimeType: "image/png",
			maxWidthPx: 567,
			maxHeightPx: 300,
		});
		expect(result1).not.toBeNull();
		expect(sharpSpy).toHaveBeenCalledTimes(1);
		await flushDisplayImageCacheWrites();

		// Verify file was written to disk.
		const bucketW = bucketDisplayDimension(567);
		const bucketH = bucketDisplayDimension(300);
		const key = computeDisplayCacheKey(base64, bucketW, bucketH);
		const filePath = join(cacheDir(), `${key}.png`);
		const onDisk = await readFile(filePath);
		expect(onDisk[0]).toBe(0x89);
		expect(onDisk.toString("ascii", 1, 4)).toBe("PNG");

		// Second call with a nearby width (600) that buckets to the same value (640).
		const result2 = await encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: base64,
			mimeType: "image/png",
			maxWidthPx: 600,
			maxHeightPx: 300,
		});
		expect(result2).not.toBeNull();
		// Both 567 and 600 round up to the same 640 bucket.
		expect(bucketDisplayDimension(567)).toBe(bucketDisplayDimension(600));
		// sharp was NOT called a second time — the result came from the disk cache.
		expect(sharpSpy).toHaveBeenCalledTimes(1);
		expect(result2).toBe(result1);
	});
});
