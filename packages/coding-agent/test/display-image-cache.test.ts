import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	computeDisplayCacheKey,
	DISPLAY_CACHE_MAX_AGE_MS,
	DISPLAY_CACHE_MAX_BYTES,
	DISPLAY_CACHE_MAX_FILES,
	DISPLAY_CACHE_TEMP_MAX_AGE_MS,
	flushDisplayImageCacheWrites,
	readDisplayPngCache,
	writeDisplayPngCache,
} from "../src/utils/display-image-cache.ts";
import * as codecs from "../src/utils/display-image-codecs.ts";
import { encodeDisplayImageInWorker } from "../src/utils/image-resize.ts";
import { loadSharp } from "../src/utils/sharp.ts";

const sharp = loadSharp();

// 1x1 red PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

/** Build a minimal valid RGBA PNG of the given dimensions without any image dependencies. */
function buildPng(width: number, height: number, r = 0xff, g = 0x00, b = 0x00, a = 0xff): Buffer {
	// IHDR: 13 bytes.
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // color type: RGBA
	// compression, filter, interlace left as 0

	// IDAT: each row is filter-byte (0) + width * 4 RGBA bytes.
	const rowLen = 1 + width * 4;
	const raw = Buffer.alloc(rowLen * height);
	for (let y = 0; y < height; y++) {
		const offset = y * rowLen;
		raw[offset] = 0; // no filter
		for (let x = 0; x < width; x++) {
			const px = offset + 1 + x * 4;
			raw[px] = r;
			raw[px + 1] = g;
			raw[px + 2] = b;
			raw[px + 3] = a;
		}
	}
	const compressed = deflateSync(raw);

	function crc32(buf: Buffer): number {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) {
			c = (c >>> 8) ^ crcTable[(c ^ buf[i]) & 0xff];
		}
		return (c ^ 0xffffffff) >>> 0;
	}

	function chunk(type: string, data: Buffer): Buffer {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const typeData = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(typeData), 0);
		return Buffer.concat([len, typeData, crc]);
	}

	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", compressed), chunk("IEND", Buffer.alloc(0))]);
}

// CRC-32 lookup table (used by buildPng).
const crcTable: number[] = [];
for (let n = 0; n < 256; n++) {
	let c = n;
	for (let k = 0; k < 8; k++) {
		c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	}
	crcTable[n] = c >>> 0;
}

let testCacheDir: string;
const createdTempDirs: string[] = [];

async function makeTempCacheHome(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	createdTempDirs.push(dir);
	return dir;
}

beforeEach(async () => {
	testCacheDir = await makeTempCacheHome("pi-display-cache-test-");
	vi.stubEnv("XDG_CACHE_HOME", testCacheDir);
});

afterEach(async () => {
	await flushDisplayImageCacheWrites();
	vi.unstubAllEnvs();
	while (createdTempDirs.length > 0) {
		const dir = createdTempDirs.pop();
		if (dir !== undefined) {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

function cacheDir(): string {
	return join(testCacheDir, "pi", "display-images");
}

async function createPngBase64(width: number, height: number): Promise<string> {
	if (!sharp) {
		throw new Error("Expected sharp to be available");
	}
	const rgba = Buffer.alloc(width * height * 4, 0xff);
	const buf = await sharp(rgba, { raw: { width, height, channels: 4 } })
		.png({ compressionLevel: 1 })
		.toBuffer();
	return buf.toString("base64");
}

describe("computeDisplayCacheKey", () => {
	it("produces a stable key with dimensions", () => {
		const key = computeDisplayCacheKey("abc", 640, 480);
		expect(key).toMatch(/^[A-Za-z0-9_-]+-640x480$/);
		// Same inputs produce same key.
		expect(computeDisplayCacheKey("abc", 640, 480)).toBe(key);
	});

	it("uses 0 for undefined, non-finite, or non-positive dimensions", () => {
		const key = computeDisplayCacheKey("abc", undefined, undefined);
		expect(key).toMatch(/-0x0$/);
		expect(computeDisplayCacheKey("abc", 0, -10)).toBe(key);
		expect(computeDisplayCacheKey("abc", Number.NaN, Number.POSITIVE_INFINITY)).toBe(key);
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
		if (process.platform === "win32") {
			return;
		}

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
		const blockedCacheDir = await makeTempCacheHome("pi-display-cache-blocked-");
		await writeFile(join(blockedCacheDir, "pi"), "blocker");
		vi.stubEnv("XDG_CACHE_HOME", blockedCacheDir);

		const key = "fs-error-test";
		// Should not throw.
		await writeDisplayPngCache(key, TINY_PNG_BASE64);
		await flushDisplayImageCacheWrites();

		const result = await readDisplayPngCache(key);
		expect(result).toBeNull();
	});
});

describe("pruning", () => {
	it("removes expired .png and stale .tmp, keeps fresh .tmp", async () => {
		const dir = cacheDir();
		await mkdir(dir, { recursive: true, mode: 0o700 });

		// Create an expired PNG.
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

		// Trigger pruning by writing 17 entries with distinct keys (no sharp dependency).
		for (let i = 0; i < 17; i++) {
			const png = buildPng(1 + i, 1);
			const key = computeDisplayCacheKey(png.toString("base64"), 1 + i, 1);
			await writeDisplayPngCache(key, png.toString("base64"));
		}
		await flushDisplayImageCacheWrites();

		const remaining = await readdir(dir);
		// Expired PNG and stale tmp should be gone.
		expect(remaining).not.toContain("expired.png");
		expect(remaining).not.toContain("stale.123.1.tmp");
		// Fresh tmp should remain.
		expect(remaining).toContain("fresh.123.2.tmp");
	});

	it("evicts oldest .png when exceeding DISPLAY_CACHE_MAX_FILES", async () => {
		// Use a fresh XDG_CACHE_HOME so module-level prune counters from earlier tests
		// do not affect the trigger threshold.
		const freshCacheHome = await makeTempCacheHome("pi-display-cache-maxfiles-");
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

		// Write 17 new entries to trigger pruning (no sharp dependency).
		for (let i = 0; i < 17; i++) {
			const png = buildPng(2 + i, 2);
			const key = computeDisplayCacheKey(png.toString("base64"), 2 + i, 2);
			await writeDisplayPngCache(key, png.toString("base64"));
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

	it("evicts oldest .png when exceeding DISPLAY_CACHE_MAX_BYTES", async () => {
		const freshCacheHome = await makeTempCacheHome("pi-display-cache-maxbytes-");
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

		// Trigger pruning (no sharp dependency).
		for (let i = 0; i < 17; i++) {
			const png = buildPng(3 + i, 3);
			const key = computeDisplayCacheKey(png.toString("base64"), 3 + i, 3);
			await writeDisplayPngCache(key, png.toString("base64"));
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

	it.skipIf(!sharp)("uses exact dimensions with sharp without writing a disk cache", async () => {
		const sharpSpy = vi.spyOn(codecs, "encodeDisplayPngWithSharp");
		const base64 = await createPngBase64(1000, 500);
		const result = await encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: base64,
			mimeType: "image/png",
			maxWidthPx: 567,
			maxHeightPx: 567,
		});
		if (result === null) {
			throw new Error("Expected encoded PNG result");
		}
		expect(sharpSpy).toHaveBeenCalledWith(base64, 567, 567);
		const png = Buffer.from(result, "base64");
		expect(png.readUInt32BE(16)).toBe(567);
		expect(png.readUInt32BE(20)).toBe(284);
		await flushDisplayImageCacheWrites();
		expect(await readdir(testCacheDir)).toEqual([]);
	});

	it("sharp-less Photon worker fallback encodes at exact dimensions, caches, and serves repeat requests from disk", async () => {
		// Force sharp to return null so the Photon worker path runs.
		vi.spyOn(codecs, "encodeDisplayPngWithSharp").mockResolvedValue(null);
		// 300x150 PNG built without sharp.
		const inputPng = buildPng(300, 150);
		const base64 = inputPng.toString("base64");
		const contentKey = "provided-content-key";

		// Request 1: exact maxWidthPx:140, maxHeightPx:140.
		// Photon fits 300x150 inside 140x140 -> 140 wide, 70 tall.
		const result1 = await encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: base64,
			mimeType: "image/png",
			maxWidthPx: 140,
			maxHeightPx: 140,
			contentKey,
		});
		expect(result1).not.toBeNull();
		await flushDisplayImageCacheWrites();

		const key = computeDisplayCacheKey(base64, 140, 140, contentKey);
		expect(await readdir(cacheDir())).toContain(`${contentKey}-140x140.png`);
		const onDisk = await readFile(join(cacheDir(), `${key}.png`));
		const ihdrWidth = onDisk.readUInt32BE(16);
		const ihdrHeight = onDisk.readUInt32BE(20);
		expect(ihdrWidth).toBe(140);
		expect(ihdrHeight).toBe(70);

		// Count Worker.postMessage calls to verify the second request is served from cache.
		const postMessageSpy = vi.spyOn(Worker.prototype, "postMessage");

		// Request 2: same exact dimensions should serve from disk cache without invoking the worker.
		const result2 = await encodeDisplayImageInWorker({
			op: "convert-png",
			base64Data: base64,
			mimeType: "image/png",
			maxWidthPx: 140,
			maxHeightPx: 140,
			contentKey,
		});
		if (result2 === null) {
			throw new Error("Expected cached PNG result");
		}

		// Worker was NOT called for the cache hit.
		expect(postMessageSpy).not.toHaveBeenCalled();

		// Both return the same 140x70 PNG.
		expect(result2).toBe(result1);

		// Verify the returned base64 also has 140x70 IHDR.
		const resultBuf = Buffer.from(result2, "base64");
		expect(resultBuf.readUInt32BE(16)).toBe(140);
		expect(resultBuf.readUInt32BE(20)).toBe(70);
	});
});
