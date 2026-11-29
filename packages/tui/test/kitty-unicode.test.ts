import assert from "node:assert";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { KITTY_PLACEHOLDER_LIMIT, persistKittyImageCache } from "../src/kitty-unicode.ts";

const base64Png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const alternateBase64Png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function cacheHome(t: TestContext): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "pi-kitty-cache-"));
	const previous = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = home;
	t.after(async () => {
		if (previous === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = previous;
		await rm(home, { recursive: true, force: true });
	});
	return home;
}

describe("Kitty placeholder disk cache", () => {
	it("writes private PMKI files, skips unchanged grids, and replaces them in resize order", async (t) => {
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
	});

	it("ignores invalid PNG signatures and IDs and recovers from a cache write failure", async (t) => {
		const home = await cacheHome(t);
		const parent = join(home, "pi");
		const directory = join(parent, "kitty-images");
		const image = { base64Png, columns: 2, rows: 2 };
		await persistKittyImageCache(43, { ...image, base64Png: "AAAA" });
		for (const imageId of [0, -1, 0.5, 0x80000000]) await persistKittyImageCache(imageId, image);
		assert.deepStrictEqual(await readdir(home), []);

		await writeFile(parent, "not a directory");
		await persistKittyImageCache(43, image);
		await unlink(parent);
		await persistKittyImageCache(43, image);
		assert.deepStrictEqual(await readdir(directory), ["43.kimg"]);
	});

	it("prunes expired files and evicts the oldest images to meet both cache caps", async (t) => {
		const home = await cacheHome(t);
		const directory = join(home, "pi", "kitty-images");
		await mkdir(directory, { recursive: true });
		const now = Date.now() + 60_001; // Make the next write eligible for a time-based prune.
		t.mock.method(Date, "now", () => now);
		const seed = async (name: string, ageMs: number, size = 1) => {
			const path = join(directory, name);
			await writeFile(path, "x");
			if (size !== 1) await truncate(path, size);
			const dated = new Date(now - ageMs);
			await utimes(path, dated, dated);
		};
		await seed("1.kimg", 25 * 3600_000);
		await seed("2.1.1.tmp", 6 * 60_000);
		await seed("3.1.1.tmp", 4 * 60_000);
		for (let id = 100; id < 228; id++) await seed(`${id}.kimg`, 3600_000 - id * 1000);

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
		for (let id = 301; id < 316; id++) await persistKittyImageCache(id, image);
		assert.ok((await readdir(directory)).includes("400.kimg"), "prune is throttled between writes");
		await persistKittyImageCache(316, image);
		files = await readdir(directory);
		assert.ok(!files.includes("400.kimg"));
		assert.ok(files.includes("401.kimg"));
		assert.equal(files.filter((name) => name.endsWith(".kimg")).length, 18);
	});
});
