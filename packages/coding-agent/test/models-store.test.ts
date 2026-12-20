// vitest: isolated (FileModelsStore shares read state with the first path a process opens, module-level)
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { FileModelsStore } from "../src/core/models-store.ts";
import { atomicWriteFileSync } from "../src/utils/atomic-file.ts";

const sharedTempDir = join(tmpdir(), `pi-models-store-shared-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const sharedModelsPath = join(sharedTempDir, "models-store.json");

beforeAll(() => {
	mkdirSync(sharedTempDir, { recursive: true });
});

afterAll(() => {
	if (existsSync(sharedTempDir)) rmSync(sharedTempDir, { recursive: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

function model(provider: string, id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

describe("FileModelsStore", () => {
	it("persists provider catalogs without replacing unrelated providers", async () => {
		const store = new FileModelsStore(sharedModelsPath);

		await store.write("one", { models: [model("one", "m1")], checkedAt: 100 });
		await store.write("two", { models: [model("two", "m2")], checkedAt: 200 });

		const reloaded = new FileModelsStore(sharedModelsPath);
		expect((await reloaded.read("one"))?.models.map((entry) => entry.id)).toEqual(["m1"]);
		expect((await reloaded.read("one"))?.checkedAt).toBe(100);
		expect((await reloaded.read("two"))?.models.map((entry) => entry.id)).toEqual(["m2"]);

		await reloaded.delete("one");
		expect(await reloaded.read("one")).toBeUndefined();
		expect((await reloaded.read("two"))?.models.map((entry) => entry.id)).toEqual(["m2"]);
	});

	it.skipIf(process.platform === "win32")("preserves the mode of an existing models file", async () => {
		const managedModelsPath = join(sharedTempDir, "managed-mode.json");
		writeFileSync(managedModelsPath, "{}");
		chmodSync(managedModelsPath, 0o660);
		const store = new FileModelsStore(managedModelsPath);

		await store.write("one", { models: [model("one", "m1")], checkedAt: 100 });

		expect(statSync(managedModelsPath).mode & 0o777).toBe(0o660);
	});

	it("coalesces file reloads across concurrent readers and interleaved storage instances", async () => {
		writeFileSync(
			sharedModelsPath,
			JSON.stringify({
				one: { models: [model("one", "old")] },
				two: { models: [model("two", "m2")] },
			}),
		);
		const first = new FileModelsStore(sharedModelsPath);
		const second = new FileModelsStore(sharedModelsPath);
		const opens = vi.spyOn(fs, "openSync");
		syncBuiltinESMExports();
		const snapshotReads = () =>
			opens.mock.calls.filter(([path, flags]) => path === sharedModelsPath && flags === "r").length;

		const [one, two, missing] = await Promise.all([
			first.read("one", { signal: new AbortController().signal }),
			second.read("two", { signal: new AbortController().signal }),
			first.read("missing", { signal: new AbortController().signal }),
		]);
		expect(one?.models.map((entry) => entry.id)).toEqual(["old"]);
		expect(two?.models.map((entry) => entry.id)).toEqual(["m2"]);
		expect(missing).toBeUndefined();
		expect(snapshotReads()).toBe(1);

		await expect(second.read("one")).resolves.toMatchObject({ models: [{ id: "old" }] });
		expect(snapshotReads()).toBe(1);

		const otherPath = join(sharedTempDir, "other-models-store.json");
		writeFileSync(otherPath, "{}");
		const other = new FileModelsStore(otherPath);
		await expect(other.read("one")).resolves.toBeUndefined();
		await expect(other.read("one")).resolves.toBeUndefined();
		const third = new FileModelsStore(sharedModelsPath);
		writeFileSync(sharedModelsPath, JSON.stringify({ one: { models: [model("one", "newest-model")] } }));
		const [firstReload, thirdReload] = await Promise.all([first.read("one"), third.read("one")]);
		expect(firstReload).toMatchObject({ models: [{ id: "newest-model" }] });
		expect(thirdReload).toMatchObject({ models: [{ id: "newest-model" }] });
		expect(snapshotReads()).toBe(2);
	});

	it("reads a cold catalog under the write lock and cancels readers independently", async () => {
		writeFileSync(sharedModelsPath, JSON.stringify({ one: { models: [model("one", "stored")] } }));
		const store = new FileModelsStore(sharedModelsPath);
		const release = lockfile.lockSync(sharedModelsPath);
		try {
			const controller = new AbortController();
			const first = store.read("one", { signal: controller.signal });
			const second = store.read("one", { signal: AbortSignal.timeout(1000) });
			controller.abort();
			await expect(first).rejects.toMatchObject({ name: "AbortError" });
			await expect(second).resolves.toMatchObject({ models: [{ id: "stored" }] });
		} finally {
			release();
		}
	});

	it("cancels a catalog write waiting for a held file lock without writing later", async () => {
		writeFileSync(sharedModelsPath, JSON.stringify({ one: { models: [model("one", "existing")] } }));
		const store = new FileModelsStore(sharedModelsPath);
		const release = await lockfile.lock(sharedModelsPath, { realpath: false });
		const controller = new AbortController();
		const pending = store.write("two", { models: [model("two", "cancelled")] }, { signal: controller.signal });

		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await release();
		await new Promise((resolve) => setTimeout(resolve, 150));

		const stored = JSON.parse(readFileSync(sharedModelsPath, "utf8")) as Record<string, unknown>;
		expect(stored.one).toBeDefined();
		expect(stored.two).toBeUndefined();
	});

	it("preserves read cache revision across write() and delete() and stores minified JSON", async () => {
		const path = join(sharedTempDir, "revision-cache.json");
		const store = new FileModelsStore(path);
		const opens = vi.spyOn(fs, "openSync");
		syncBuiltinESMExports();
		const snapshotReads = () => opens.mock.calls.filter(([p, flags]) => p === path && flags === "r").length;

		await store.write("one", { models: [model("one", "m1")], checkedAt: 100 });
		const raw = readFileSync(path, "utf8");
		expect(raw).not.toContain("\n  ");

		const readsAfterWrite = snapshotReads();
		expect((await store.read("one"))?.models.map((entry) => entry.id)).toEqual(["m1"]);
		expect(snapshotReads()).toBe(readsAfterWrite);

		await store.delete("one");
		const readsAfterDelete = snapshotReads();
		expect(await store.read("one")).toBeUndefined();
		expect(snapshotReads()).toBe(readsAfterDelete);
	});

	it("captures the written file revision under the lock so concurrent post-unlock writers are not masked", async () => {
		const path = join(sharedTempDir, "concurrent-revision-race.json");
		const store = new FileModelsStore(path);
		const origLock = lockfile.lock.bind(lockfile);

		// Simulate another process committing immediately after write() unlocks.
		vi.spyOn(lockfile, "lock").mockImplementationOnce(async (file, options) => {
			const release = await origLock(file, options);
			return async () => {
				await release();
				atomicWriteFileSync(
					path,
					JSON.stringify({ one: { models: [model("one", "newer-writer")], checkedAt: 200 } }),
				);
			};
		});

		await store.write("one", { models: [model("one", "older-writer")], checkedAt: 100 });
		expect((await store.read("one"))?.models.map((entry) => entry.id)).toEqual(["newer-writer"]);

		// Same race for delete(): another writer restores "one" right after delete() unlocks.
		vi.spyOn(lockfile, "lock").mockImplementationOnce(async (file, options) => {
			const release = await origLock(file, options);
			return async () => {
				await release();
				atomicWriteFileSync(
					path,
					JSON.stringify({ one: { models: [model("one", "restored-writer")], checkedAt: 300 } }),
				);
			};
		});

		await store.delete("one");
		expect((await store.read("one"))?.models.map((entry) => entry.id)).toEqual(["restored-writer"]);
	});

	it("restores all startup providers from one isolated revision per refresh", async () => {
		const path = join(sharedTempDir, "startup.json");
		const store = new FileModelsStore(path);
		const catalog = (id: string) =>
			JSON.stringify({
				openai: { models: [model("openai", id)], lastModified: Date.now() + 100_000 },
				anthropic: { models: [model("anthropic", id)], lastModified: Date.now() + 100_000 },
			});
		writeFileSync(path, catalog("old"));
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: store,
			refreshOnCreate: false,
		});
		const stat = vi.spyOn(fs, "statSync");
		const clone = vi.spyOn(globalThis, "structuredClone");
		syncBuiltinESMExports();
		const refresh = async (id: string) => {
			stat.mockClear();
			clone.mockClear();
			const result = await runtime.refresh({ allowNetwork: false });
			expect(result.errors.size).toBe(0);
			expect(stat.mock.calls.filter(([p]) => p === path)).toHaveLength(1);
			expect(
				clone.mock.calls.filter(
					([value]) => (value as { models?: { id: string }[] } | null)?.models?.[0]?.id === id,
				),
			).toHaveLength(0);
			const restored = runtime.getModel("openai", id);
			expect(restored).toBeDefined();
			if (restored) restored.cost.input = 99;
			expect((await store.read("openai"))?.models[0]).toMatchObject({ id, cost: { input: 0 } });
		};
		await refresh("old");
		await refresh("old");
		writeFileSync(path, catalog("newer"));
		await refresh("newer");
	});
});
