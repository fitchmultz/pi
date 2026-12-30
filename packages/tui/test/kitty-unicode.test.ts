import assert from "node:assert";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext, test } from "node:test";
import { Image, setImageTranscoder } from "../src/components/image.ts";
import { createImageContentKey } from "../src/image-encoding.ts";
import { withDeferredScrollLayout } from "../src/image-visibility.ts";
import {
	type CachedKittyImage,
	KITTY_PLACEHOLDER_LIMIT,
	persistKittyImageCache,
	prepareKittyUnicodeUploads,
	registerKittyUnicodeImage,
	renderKittyUnicodePlaceholderLines,
} from "../src/kitty-unicode.ts";
import {
	getCellDimensions,
	getKittyImagePlacement,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";

const base64Png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const alternateBase64Png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const twoPixelPng =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

async function cacheHome(t: TestContext): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "pi-kitty-cache-"));
	const previous = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = home;
	t.after(async () => {
		if (previous === undefined) {
			delete process.env.XDG_CACHE_HOME;
		} else {
			process.env.XDG_CACHE_HOME = previous;
		}
		await rm(home, { recursive: true, force: true });
	});
	return home;
}

await it("tracks foreground resets and ignores unknown high-byte marks in Kitty placeholders", () => {
	const cell = "\u{10eeee}\u0305\u0305";
	for (const reset of ["", "0", "1;39", "38;5;21", "31", "97"]) {
		const visible = new Set<number>();
		prepareKittyUnicodeUploads([`\x1b[38;2;0;0;42m\x1b[${reset}m${cell}`], new Map(), visible);
		assert.deepStrictEqual([...visible], [0], `SGR ${reset}`);
	}
	const visible = new Set<number>();
	prepareKittyUnicodeUploads(
		[`\x1b[38;2;0;0;42m\x1b[48;5;0;58;2;0;0;0m${cell}\u0301`, `\x1b[38;2;0;0;43m\x1b[48;5;0m${cell}`],
		new Map(),
		visible,
	);
	assert.deepStrictEqual([...visible], [43]);
});

await test("Kitty placeholder disk cache", async (suite) => {
	await suite.test("persists each visible upload only once across frames", async (t) => {
		const home = await cacheHome(t);
		const directory = join(home, "pi", "kitty-images");
		const image = { base64Png, columns: 2, rows: 2 };
		const owners = [{}, {}];
		const uploaded = new Map<number, CachedKittyImage>();
		const drain = () => persistKittyImageCache(9999, { ...image, base64Png: "" });
		for (const [index, persistNow] of [false, true].entries()) {
			const id = 9000 + index;
			const path = join(directory, `${id}.kimg`);
			registerKittyUnicodeImage(owners[index], id, () => "upload", 4, false, image, persistNow);
			const lines = renderKittyUnicodePlaceholderLines(id, 2, 2);
			prepareKittyUnicodeUploads(lines, uploaded, new Set());
			await drain();
			assert.ok((await readFile(path)).length > 0);
			await unlink(path);
			// A new cache directory prevents the cache's in-memory deduplication from hiding another attempt.
			process.env.XDG_CACHE_HOME = join(home, `other-${index}`);
			prepareKittyUnicodeUploads(lines, uploaded, new Set());
			await drain();
			await assert.rejects(readFile(join(process.env.XDG_CACHE_HOME, "pi", "kitty-images", `${id}.kimg`)));
			process.env.XDG_CACHE_HOME = home;
		}
	});

	await suite.test(
		"writes private PMKI files, skips unchanged grids, and replaces them in resize order",
		async (t) => {
			const home = await cacheHome(t);
			const directory = join(home, "pi", "kitty-images");
			const path = join(directory, "42.kimg");
			const image = { base64Png, columns: 7, rows: 12 };
			await persistKittyImageCache(42, image);

			const bytes = await readFile(path);
			assert.equal(bytes.toString("ascii", 0, 4), "PMKI");
			assert.equal(bytes.readUInt16BE(4), 7);
			assert.equal(bytes.readUInt16BE(6), 12);
			assert.deepStrictEqual(bytes.subarray(8), Buffer.from(base64Png, "base64"));
			if (process.platform !== "win32") {
				assert.equal((await stat(path)).mode & 0o777, 0o600);
				assert.equal((await stat(directory)).mode & 0o777, 0o700);
			}

			const earlier = new Date(Date.now() - 3600_000);
			await utimes(path, earlier, earlier);
			const mtime = (await stat(path)).mtimeMs;
			await persistKittyImageCache(42, image);
			assert.equal((await stat(path)).mtimeMs, mtime);

			await persistKittyImageCache(42, { ...image, base64Png: alternateBase64Png });
			const replaced = await readFile(path);
			assert.equal(replaced.readUInt16BE(4), 7);
			assert.equal(replaced.readUInt16BE(6), 12);
			assert.deepStrictEqual(replaced.subarray(8), Buffer.from(alternateBase64Png, "base64"));

			await Promise.all([
				persistKittyImageCache(42, { ...image, columns: 4 }),
				persistKittyImageCache(42, { ...image, columns: 0, rows: KITTY_PLACEHOLDER_LIMIT + 10 }),
			]);
			const resized = await readFile(path);
			assert.equal(resized.readUInt16BE(4), 1);
			assert.equal(resized.readUInt16BE(6), KITTY_PLACEHOLDER_LIMIT);
			assert.deepStrictEqual(resized.subarray(8), bytes.subarray(8));
			assert.deepStrictEqual(await readdir(directory), ["42.kimg"]);

			process.env.XDG_CACHE_HOME = join(home, "other");
			await persistKittyImageCache(42, { ...image, columns: 1, rows: KITTY_PLACEHOLDER_LIMIT });
			assert.deepStrictEqual(await readFile(join(home, "other", "pi", "kitty-images", "42.kimg")), resized);
		},
	);

	await suite.test("ignores invalid PNG signatures and IDs and recovers from a cache write failure", async (t) => {
		const home = await cacheHome(t);
		const parent = join(home, "pi");
		const directory = join(parent, "kitty-images");
		const image = { base64Png, columns: 2, rows: 2 };
		await persistKittyImageCache(43, { ...image, base64Png: "AAAA" });
		for (const imageId of [0, -1, 0.5, 0x80000000]) {
			await persistKittyImageCache(imageId, image);
		}
		assert.deepStrictEqual(await readdir(home), []);

		await writeFile(parent, "not a directory");
		await persistKittyImageCache(43, image);
		await unlink(parent);
		await persistKittyImageCache(43, image);
		assert.deepStrictEqual(await readdir(directory), ["43.kimg"]);
	});

	await suite.test("prunes expired files and evicts the oldest images to meet both cache caps", async (t) => {
		const home = await cacheHome(t);
		const directory = join(home, "pi", "kitty-images");
		await mkdir(directory, { recursive: true });
		const now = Date.now() + 60_001; // Make the next write eligible for a time-based prune.
		t.mock.method(Date, "now", () => now);
		const seed = async (name: string, ageMs: number, size = 1) => {
			const path = join(directory, name);
			await writeFile(path, "x");
			if (size !== 1) {
				await truncate(path, size);
			}
			const dated = new Date(now - ageMs);
			await utimes(path, dated, dated);
		};
		await seed("1.kimg", 25 * 3600_000);
		await seed("2.1.1.tmp", 6 * 60_000);
		await seed("3.1.1.tmp", 4 * 60_000);
		for (let id = 100; id < 228; id++) {
			await seed(`${id}.kimg`, 3600_000 - id * 1000);
		}

		const image = { base64Png, columns: 2, rows: 2 };
		await persistKittyImageCache(300, image);
		let files = await readdir(directory);
		assert.ok(!files.includes("1.kimg"));
		assert.ok(!files.includes("2.1.1.tmp"));
		assert.ok(files.includes("3.1.1.tmp"));
		assert.equal(files.filter((name) => name.endsWith(".kimg")).length, 128);
		assert.ok(!files.includes("100.kimg"));
		assert.ok(files.includes("101.kimg"));

		await seed("400.kimg", 30 * 60_000, 65 * 1024 * 1024);
		await seed("401.kimg", 20 * 60_000, 65 * 1024 * 1024);
		for (let id = 301; id < 316; id++) {
			await persistKittyImageCache(id, image);
		}
		assert.ok((await readdir(directory)).includes("400.kimg"), "prune is throttled between writes");
		await persistKittyImageCache(316, image);
		files = await readdir(directory);
		assert.ok(!files.includes("400.kimg"));
		assert.ok(files.includes("401.kimg"));
		assert.equal(files.filter((name) => name.endsWith(".kimg")).length, 18);
	});

	await suite.test("re-persists evicted .kimg files when a cached Image scrolls back into view", async (t) => {
		const home = await cacheHome(t);
		const directory = join(home, "pi", "kitty-images");
		const cellDimensions = getCellDimensions();
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		setCapabilities({ images: "kitty", kittyPlaceholders: true, trueColor: true, hyperlinks: true });
		t.after(() => {
			resetCapabilitiesCache();
			setCellDimensions(cellDimensions);
		});

		const drain = () => persistKittyImageCache(99999, { base64Png: "", columns: 1, rows: 1 });
		const now = Date.now();

		for (const [index, deferred] of [true, false].entries()) {
			const imageId = 9100 + index;
			const imagePath = join(directory, `${imageId}.kimg`);
			const image = new Image(base64Png, "image/png", { fallbackColor: String }, { imageId });
			const uploaded = new Map<number, CachedKittyImage>();

			const lines = deferred ? withDeferredScrollLayout(() => image.render(10)) : image.render(10);
			prepareKittyUnicodeUploads(lines, uploaded, new Set());
			await drain();
			assert.ok((await readFile(imagePath)).length > 0, "initial .kimg persisted");

			// Age this image and seed 128 newer .kimg files, then trigger a write-count prune to evict imageId.
			const oldDate = new Date(now - 3600_000);
			await utimes(imagePath, oldDate, oldDate);
			for (let other = 0; other < 128; other++) {
				const otherPath = join(directory, `${9200 + index * 200 + other}.kimg`);
				await writeFile(otherPath, "x");
				const newerDate = new Date(now - (128 - other) * 1000);
				await utimes(otherPath, newerDate, newerDate);
			}
			for (let writeIdx = 0; writeIdx < 16; writeIdx++) {
				await persistKittyImageCache(9800 + index * 20 + writeIdx, {
					base64Png: alternateBase64Png,
					columns: 1,
					rows: 1,
				});
			}
			await assert.rejects(readFile(imagePath), "image .kimg was evicted by disk cache prune");

			// Simulate scrollback at the same width (hits Image.cachedLines fast path) after offscreen terminal eviction.
			uploaded.delete(imageId);
			const scrollbackLines = image.render(10);
			assert.equal(scrollbackLines, lines, "Image reused cachedLines without re-registering");
			assert.ok(prepareKittyUnicodeUploads(scrollbackLines, uploaded, new Set()).includes(`i=${imageId}`));
			await drain();

			const repersisted = await readFile(imagePath);
			assert.equal(repersisted.toString("ascii", 0, 4), "PMKI");
			assert.deepStrictEqual(repersisted.subarray(8), Buffer.from(base64Png, "base64"));
		}
	});

	await suite.test(
		"persists updated grid dimensions when a deferred upload re-registers the same imageId",
		async (t) => {
			const home = await cacheHome(t);
			const directory = join(home, "pi", "kitty-images");
			const drain = () => persistKittyImageCache(99999, { base64Png: "", columns: 1, rows: 1 });
			const owner = {};
			const uploaded = new Map<number, CachedKittyImage>();
			const imageId = 9150;
			const imagePath = join(directory, `${imageId}.kimg`);

			registerKittyUnicodeImage(owner, imageId, () => "v1", 4, false, { base64Png, columns: 2, rows: 2 }, false);
			prepareKittyUnicodeUploads(renderKittyUnicodePlaceholderLines(imageId, 2, 2), uploaded, new Set());
			await drain();
			assert.equal((await readFile(imagePath)).readUInt16BE(4), 2);

			registerKittyUnicodeImage(owner, imageId, () => "v2", 4, false, { base64Png, columns: 5, rows: 3 }, false);
			prepareKittyUnicodeUploads(renderKittyUnicodePlaceholderLines(imageId, 5, 3), uploaded, new Set());
			await drain();
			assert.equal((await readFile(imagePath)).readUInt16BE(4), 5);
			assert.equal((await readFile(imagePath)).readUInt16BE(6), 3);
		},
	);

	await suite.test("drops cache input after a failed .kimg write instead of retrying every frame", async (t) => {
		const home = await cacheHome(t);
		// Place a regular file at the cache directory path so mkdir/write fails deterministically.
		const piDir = join(home, "pi");
		await writeFile(piDir, "not-a-directory");
		const drain = () => persistKittyImageCache(99998, { base64Png: "", columns: 1, rows: 1 });
		const owner = {};
		const uploaded = new Map<number, CachedKittyImage>();
		const imageId = 9151;
		const lines = renderKittyUnicodePlaceholderLines(imageId, 2, 2);
		const fromSpy = t.mock.method(Buffer, "from");

		registerKittyUnicodeImage(owner, imageId, () => "v1", 4, false, { base64Png, columns: 2, rows: 2 }, false);
		prepareKittyUnicodeUploads(lines, uploaded, new Set());
		await drain();
		const callsAfterFailure = fromSpy.mock.calls.filter((call) => call.arguments[0] === base64Png).length;
		assert.equal(callsAfterFailure, 1);

		// Subsequent visible frames must not re-decode/re-hash/re-write after the failed write.
		prepareKittyUnicodeUploads(lines, uploaded, new Set());
		prepareKittyUnicodeUploads(lines, uploaded, new Set());
		await drain();
		const callsAfterRetries = fromSpy.mock.calls.filter((call) => call.arguments[0] === base64Png).length;
		assert.equal(callsAfterRetries, 1);
	});
});

await test("Kitty display PNGs", async (suite) => {
	for (const kittyPlaceholders of [false, true]) {
		await suite.test(
			`fits the display pixels for ${kittyPlaceholders ? "Unicode placeholders" : "direct Kitty"} and retains the source`,
			async (t) => {
				const home = await cacheHome(t);
				const cellDimensions = getCellDimensions();
				setCellDimensions({ widthPx: 1, heightPx: 1 });
				setCapabilities({ images: "kitty", kittyPlaceholders, trueColor: true, hyperlinks: true });
				t.after(() => {
					setImageTranscoder(undefined);
					resetCapabilitiesCache();
					setCellDimensions(cellDimensions);
				});
				const image = new Image(twoPixelPng, "image/png", { fallbackColor: String }, { imageId: 44 });
				const uploaded = new Map<number, CachedKittyImage>();
				const payload = (lines: readonly string[]) =>
					kittyPlaceholders ? prepareKittyUnicodeUploads(lines, uploaded, new Set()) : lines[0];
				assert.ok(payload(image.render(3)).includes(`;${twoPixelPng}\x1b\\`), "PNG displays without a transcoder");

				const calls: (string | number | undefined)[][] = [];
				setImageTranscoder((...args) => {
					calls.push(args);
					return base64Png;
				});
				const lines = image.render(3);
				const sequence = payload(lines);
				assert.equal(lines.length, 1);
				assert.match(sequence, /,c=1,r=1,/);
				assert.ok(sequence.includes(`;${base64Png}\x1b\\`));
				assert.equal(
					kittyPlaceholders
						? uploaded.get(44)?.estimatedDecodedBytes
						: getKittyImagePlacement(sequence)?.estimatedDecodedBytes,
					4,
				);

				if (kittyPlaceholders) {
					// Wait for the pending Image cache write without changing its entry.
					await persistKittyImageCache(45, { base64Png: "", columns: 1, rows: 1 });
					const bytes = await readFile(join(home, "pi", "kitty-images", "44.kimg"));
					assert.equal(bytes.readUInt16BE(4), 1);
					assert.equal(bytes.readUInt16BE(6), 1);
					assert.deepStrictEqual(bytes.subarray(8), Buffer.from(base64Png, "base64"));
				}

				assert.ok(payload(image.render(4)).includes(`;${twoPixelPng}\x1b\\`), "fitting PNG passes through as-is");
				assert.deepStrictEqual(calls, [[twoPixelPng, "image/png", 1, 1, createImageContentKey(twoPixelPng)]]);
				if (kittyPlaceholders) {
					await persistKittyImageCache(45, { base64Png: "", columns: 1, rows: 1 });
				}
			},
		);
	}
});

await it("reuses IDs from a multi-image row without caching upload or late-attach retry state", (t) => {
	const owners = [{}, {}];
	const [first, second, offscreen] = [0x01123456, 0x02123456, 0x03123456];
	registerKittyUnicodeImage(owners[0], first, () => "first", 8, false);
	registerKittyUnicodeImage(owners[1], second, () => "second", 8, false);
	const line = `${renderKittyUnicodePlaceholderLines(first, 2, 1)[0]} ${renderKittyUnicodePlaceholderLines(second, 2, 1)[0]}`;
	const matchAll = t.mock.method(String.prototype, "matchAll");
	const uploaded = new Map<number, CachedKittyImage>();
	const retryIds = new Set([offscreen]);
	const draw = (expected: string) => {
		const visible = new Set<number>();
		assert.equal(prepareKittyUnicodeUploads([line, line], uploaded, visible, retryIds), expected);
		assert.deepStrictEqual([...visible], [first, second]);
		assert.deepStrictEqual([...uploaded.keys()], [first, second]);
	};
	draw("firstsecond");
	draw("");
	retryIds.add(second);
	draw("second");
	assert.deepStrictEqual([...retryIds], [offscreen]);
	uploaded.delete(first);
	draw("first");
	assert.equal(matchAll.mock.calls.length, 1, "the unchanged row is scanned only on its first use");
});
