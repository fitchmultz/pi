import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BoundedDiskCache } from "../src/bounded-disk-cache.ts";

await it("rejects unsafe cache keys before constructing cache paths", async () => {
	const home = await mkdtemp(join(tmpdir(), "bounded-cache-"));
	const previous = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = home;
	try {
		const cache = new BoundedDiskCache({ subdir: "images", extension: ".bin" });
		const bytes = new Uint8Array([1, 2, 3]);
		for (const key of ["", ".", "..", "../escape", "a/b", "a\\b", "a..b", "nul\0key"]) {
			assert.equal(await cache.read(key), null, `read ${JSON.stringify(key)}`);
			assert.equal(await cache.write(key, bytes), false, `write ${JSON.stringify(key)}`);
		}
		await cache.flush();
		await assert.rejects(access(join(home, "pi", "escape.bin")));

		assert.equal(await cache.write("safe-key", bytes), true);
		await cache.flush();
		assert.deepEqual(await cache.read("safe-key"), Buffer.from(bytes));
	} finally {
		if (previous === undefined) {
			delete process.env.XDG_CACHE_HOME;
		} else {
			process.env.XDG_CACHE_HOME = previous;
		}
		await rm(home, { recursive: true, force: true });
	}
});
