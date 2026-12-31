import { createHook } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import type * as Fs from "node:fs";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DARWIN_PATH_WATCH_AVAILABLE } from "@earendil-works/chord/files";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FileChange, getOrThrow } from "../src/env/index.ts";
import { NodeExecutionEnv } from "../src/env/node.ts";

const context = BACKGROUND_CONTEXT;
const native = vi.hoisted<{ remaining: number; paths: Fs.PathLike[] }>(() => ({
	remaining: Number.POSITIVE_INFINITY,
	paths: [],
}));

function reports(changes: readonly FileChange[], path: string): boolean {
	return changes.some((change) => change.kind === "paths" && change.paths.includes(path));
}

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	return { ...actual, readdir: vi.fn<typeof actual.readdir>(actual.readdir) };
});

// With no watches remaining, `fs.watch` fails as Linux does when inotify runs out of watches.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof Fs>();
	function watch(
		filename: Fs.PathLike,
		options?: Fs.WatchOptionsWithStringEncoding | BufferEncoding | null,
		listener?: Fs.WatchListener<string>,
	): Fs.FSWatcher;
	function watch(
		filename: Fs.PathLike,
		options: Fs.WatchOptionsWithBufferEncoding | "buffer",
		listener: Fs.WatchListener<Buffer<ArrayBuffer>>,
	): Fs.FSWatcher;
	function watch(
		filename: Fs.PathLike,
		options: Fs.WatchOptions | BufferEncoding | "buffer" | null,
		listener: Fs.WatchListener<string | Buffer<ArrayBuffer>>,
	): Fs.FSWatcher;
	function watch(filename: Fs.PathLike, listener: Fs.WatchListener<string>): Fs.FSWatcher;
	function watch(
		filename: Fs.PathLike,
		options?: Fs.WatchOptions | BufferEncoding | "buffer" | null | Fs.WatchListener<string>,
		listener?:
			| Fs.WatchListener<string>
			| Fs.WatchListener<Buffer<ArrayBuffer>>
			| Fs.WatchListener<string | Buffer<ArrayBuffer>>,
	): Fs.FSWatcher {
		if (native.remaining <= 0) {
			throw Object.assign(new Error("ENOSPC: System limit for number of file watchers reached, watch"), {
				code: "ENOSPC",
			});
		}
		native.remaining--;
		native.paths.push(filename);
		if (typeof options === "function") {
			return actual.watch(filename, options);
		}
		if (options === undefined) {
			return actual.watch(filename);
		}
		return actual.watch(filename, options, (event, changed) => {
			if (listener !== undefined) {
				Reflect.apply(listener, undefined, [event, changed]);
			}
		});
	}
	return { ...actual, watch };
});

describe("NodeExecutionEnv native watches", () => {
	afterEach(() => {
		native.remaining = Number.POSITIVE_INFINITY;
		native.paths.length = 0;
		vi.mocked(readdir).mockClear();
		vi.useRealTimers();
	});

	it("polls on one timer after the system refuses a watch while opening, and stop releases it", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-fallback-"));
		try {
			mkdirSync(join(cwd, "tree", "a"), { recursive: true });
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			// The first watch succeeds; the next one finds the limit reached.
			native.remaining = 1;
			const changes: FileChange[] = [];
			const env = new NodeExecutionEnv({ cwd, watch: { mode: "native", pollIntervalMs: 100 } });
			const watcher = getOrThrow(
				await env.watch(
					[{ path: "tree", recursive: true }, { path: "tree/a" }],
					(change) => changes.push(change),
					context,
				),
			);
			expect(watcher.mode).toBe("polling");
			expect(changes).toEqual([{ kind: "overflow" }]);
			expect(vi.getTimerCount()).toBe(1);

			await watcher.stop(context);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("falls back once when the macOS path guard runs out of descriptors", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-cap-"));
		try {
			const child = spawnSync(
				"/bin/bash",
				[
					"-c",
					'ulimit -Sn 75 && ulimit -Hn 75 && exec "$@"',
					"watch-cap",
					process.execPath,
					"--conditions=source",
					"--input-type=module",
					"--eval",
					`
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

const { NodeFileWatcher } = await import(process.argv[1]);
const until = async (predicate, message) => {
	const deadline = Date.now() + 3000;
	while (!predicate() && Date.now() < deadline) await delay(20);
	assert.ok(predicate(), message);
};

for (const opening of [true, false]) {
	const phase = opening ? "opening" : "runtime";
	const root = join(process.argv[2], phase);
	mkdirSync(root);
	const targets = Array.from({ length: 88 }, (_, index) => ({ path: join(root, String(index)) }));
	const last = targets.at(-1).path;
	const create = () => { for (const { path } of targets) writeFileSync(path, "before"); };
	if (opening) create();
	const changes = [];
	const timers = () => process.getActiveResourcesInfo().filter((type) => type === "Timeout").length;
	const initialTimers = timers();
	const watcher = await NodeFileWatcher.open(targets, (path) => path, (change) => changes.push(change), {
		pollIntervalMs: 100,
	});
	try {
		const reported = (change) => change.kind === "paths" && change.paths.includes(last);
		if (!opening) {
			assert.equal(watcher.mode, "native");
			create();
			await until(() => changes.some(reported), "runtime: no change after creating targets");
		}
		assert.equal(watcher.mode, "polling", phase);
		if (opening) assert.equal(timers(), initialTimers + 1, "one opening poll timer");
		const from = changes.length;
		writeFileSync(last, "after fallback");
		await until(() => changes.slice(from).some(reported), phase + ": polling missed the edit");
		assert.equal(changes.filter((change) => change.kind === "overflow").length, 1, phase);
		assert.ok(!changes.some((change) => change.kind === "failed"), phase);
	} finally {
		await watcher.stop(BACKGROUND_CONTEXT);
	}
}
`,
					new URL("../src/env/node-watch.ts", import.meta.url).href,
					cwd,
				],
				{ encoding: "utf8", timeout: 9000 },
			);
			expect(child.error).toBeUndefined();
			expect(child.status, child.stderr).toBe(0);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)(
		"retries a scan once after releasing exhausted macOS path guards",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-scan-cap-"));
			try {
				mkdirSync(join(cwd, "tree"));
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				const exhausted = Object.assign(new Error("too many open files, scandir"), { code: "EMFILE" });
				vi.mocked(readdir).mockRejectedValueOnce(exhausted);
				const changes: FileChange[] = [];
				const env = new NodeExecutionEnv({ cwd });
				const watcher = getOrThrow(
					await env.watch([{ path: "tree", recursive: true }], (c) => changes.push(c), context),
				);
				try {
					expect(watcher.mode).toBe("polling");
					expect(changes).toEqual([{ kind: "overflow" }]);
					expect(readdir).toHaveBeenCalledTimes(2);
					expect(vi.getTimerCount()).toBe(1);
				} finally {
					await watcher.stop(context);
				}
				expect(vi.getTimerCount()).toBe(0);

				vi.mocked(readdir).mockClear();
				vi.mocked(readdir).mockRejectedValueOnce(exhausted).mockRejectedValueOnce(exhausted);
				expect(await env.watch([{ path: "tree" }], () => {}, context)).toMatchObject({
					ok: false,
					error: { message: exhausted.message },
				});
				expect(readdir).toHaveBeenCalledTimes(2);
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.mocked(readdir).mockReset();
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("polls when macOS paths race native registration", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-stale-"));
		const target = join(cwd, "target");
		const spare = join(cwd, "spare");
		const moving = join(cwd, "moving");
		let swaps = 300; // Finite even without a production retry limit.
		const hook = createHook({
			init(_id, type) {
				if (type === "DarwinPathWatch" && swaps > 0) {
					swaps--;
					renameSync(target, moving);
					renameSync(spare, target);
					renameSync(moving, spare);
				}
			},
		});
		try {
			writeFileSync(target, "before");
			writeFileSync(spare, "before");
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const changes: FileChange[] = [];
			const edited = Promise.withResolvers<undefined>();
			const env = new NodeExecutionEnv({ cwd, watch: { mode: "native", pollIntervalMs: 100 } });
			hook.enable();
			const result = await env.watch(
				[{ path: target }],
				(change) => {
					changes.push(change);
					if (change.kind === "paths" && change.paths.includes(target)) {
						edited.resolve(undefined);
					}
				},
				context,
			);
			hook.disable();
			const watcher = getOrThrow(result);
			try {
				expect(watcher.mode).toBe("polling");
				expect(changes).toEqual([{ kind: "overflow" }]);
				expect(vi.getTimerCount()).toBe(1);
				writeFileSync(target, "after fallback");
				await vi.advanceTimersByTimeAsync(100);
				await edited.promise;
			} finally {
				await watcher.stop(context);
			}
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			hook.disable();
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("uses native content watches only on explicit macOS targets", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-scope-"));
		try {
			mkdirSync(join(cwd, "tree", "nested"), { recursive: true });
			writeFileSync(join(cwd, "file.txt"), "x");
			const env = new NodeExecutionEnv({ cwd });
			const watcher = getOrThrow(
				await env.watch(
					[{ path: "tree", recursive: true }, { path: "file.txt" }, { path: "absent/nested/file.txt" }],
					() => {},
					context,
				),
			);
			try {
				expect(watcher.mode).toBe("native");
				expect(native.paths).toEqual([realpathSync(join(cwd, "tree"))]);
				// Let the initial FSEvents settle scan finish. Ancestor churn must not enumerate the watched tree.
				await delay(750);
				const scans = vi.mocked(readdir).mock.calls.length;
				// Direct child mutations also change the ancestor's ctime, but are not ancestor renames.
				for (let index = 0; index < 8; index++) {
					const sibling = join(cwd, "unrelated-job");
					mkdirSync(sibling);
					writeFileSync(join(sibling, "output"), "unrelated");
					rmSync(sibling, { recursive: true });
					await delay(150);
				}
				expect(readdir).toHaveBeenCalledTimes(scans);
			} finally {
				await watcher.stop(context);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("keeps missing hints on a fixed deadline during churn", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-hint-burst-"));
		try {
			const missing = join(cwd, "AGENTS.md");
			const sibling = join(cwd, "unrelated");
			const hints: number[] = [];
			const watcher = getOrThrow(
				await new NodeExecutionEnv({ cwd }).watch(
					[{ path: missing }],
					(change) => {
						if (change.kind === "paths" && change.paths.includes(missing)) {
							hints.push(performance.now());
						}
					},
					context,
				),
			);
			try {
				const start = performance.now();
				do {
					writeFileSync(sibling, "x");
					rmSync(sibling);
					await delay(45);
				} while (performance.now() - start < 1450);
				expect(hints).toHaveLength(1);
				expect(hints[0]).toBeGreaterThanOrEqual(start + 900);
				expect(readdir).not.toHaveBeenCalled();
			} finally {
				await watcher.stop(context);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE).each(["path creation", "directory content"] as const)(
		"pulls pending missing hints forward for confirmed %s",
		async (kind) => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-hint-confirmed-"));
			try {
				const missing = join(cwd, "AGENTS.md");
				const watched = join(cwd, kind === "path creation" ? "created.md" : "tree");
				const target = kind === "path creation" ? watched : join(watched, "data.md");
				if (kind === "directory content") {
					mkdirSync(watched);
				}
				const changes: FileChange[] = [];
				const watcher = getOrThrow(
					await new NodeExecutionEnv({ cwd }).watch(
						[{ path: missing }, { path: watched }],
						(change) => changes.push(change),
						context,
					),
				);
				try {
					if (kind === "directory content") {
						await delay(750);
					}
					changes.length = 0;
					writeFileSync(join(cwd, "unrelated"), "x");
					await delay(150);
					expect(reports(changes, missing)).toBe(false);

					writeFileSync(target, "persistent");
					const together = () =>
						changes.some(
							(change) =>
								change.kind === "paths" && change.paths.includes(target) && change.paths.includes(missing),
						);
					await vi.waitFor(() => expect(together()).toBe(true), { timeout: 500 });
				} finally {
					await watcher.stop(context);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)(
		"reports an absent target created and removed before macOS can deliver native events",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-brief-"));
			try {
				mkdirSync(join(cwd, "physical"));
				symlinkSync("physical", join(cwd, "alias"));
				const fragment = join(cwd, "physical", "absent");
				const path = join(cwd, "alias", "absent", "nested", "file.txt");
				const changes: FileChange[] = [];
				const env = new NodeExecutionEnv({ cwd });
				const watcher = getOrThrow(await env.watch([{ path }], (change) => changes.push(change), context));
				try {
					mkdirSync(join(fragment, "nested"), { recursive: true });
					writeFileSync(path, "x");
					rmSync(fragment, { recursive: true });
					await vi.waitFor(() => expect(changes).toContainEqual({ kind: "paths", paths: [path] }), {
						timeout: 2000,
					});
					expect(watcher.mode).toBe("native");
					expect(readdir).not.toHaveBeenCalled();
				} finally {
					await watcher.stop(context);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)(
		"reattaches a macOS directory symlink after its referent moves",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-link-"));
			try {
				const alias = join(cwd, "alias");
				const physical = realpathSync(cwd);
				const old = join(physical, "old");
				const moved = join(physical, "moved");
				mkdirSync(join(old, "deep"), { recursive: true });
				writeFileSync(join(old, "deep", "file.txt"), "before");
				symlinkSync("old", alias);
				const changes: FileChange[] = [];
				const watcher = getOrThrow(
					await new NodeExecutionEnv({ cwd }).watch(
						[{ path: alias, recursive: true }],
						(change) => changes.push(change),
						context,
					),
				);
				try {
					renameSync(old, moved);
					symlinkSync("moved", join(cwd, "new-link"));
					renameSync(join(cwd, "new-link"), alias);
					await vi.waitFor(() => expect(native.paths).toContain(moved), { timeout: 2000 });
					await vi.waitFor(() => expect(reports(changes, alias)).toBe(true), { timeout: 2000 });
					changes.length = 0;
					writeFileSync(join(moved, "deep", "file.txt"), "after");
					await vi.waitFor(() => expect(reports(changes, join(alias, "deep", "file.txt"))).toBe(true), {
						timeout: 2000,
					});
					expect(native.paths).toEqual([old, moved]);
				} finally {
					await watcher.stop(context);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)(
		"notices edits while an ancestor moves away and back amid sibling churn",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-move-"));
			try {
				const ancestor = join(cwd, "ancestor");
				const target = join(ancestor, "tree");
				const moved = join(cwd, "moved");
				mkdirSync(target, { recursive: true });
				const changes: FileChange[] = [];
				const watcher = getOrThrow(
					await new NodeExecutionEnv({ cwd }).watch(
						[{ path: target, recursive: true }],
						(change) => changes.push(change),
						context,
					),
				);
				try {
					await delay(750);
					changes.length = 0;
					const before = statSync(ancestor, { bigint: true });
					renameSync(ancestor, moved);
					writeFileSync(join(moved, "tree", "file.txt"), "new");
					renameSync(moved, ancestor);
					// Child mutations overwrite the rename's timestamp evidence before a periodic stat could see it.
					const sibling = join(ancestor, "unrelated");
					mkdirSync(sibling);
					rmSync(sibling, { recursive: true });
					const after = statSync(ancestor, { bigint: true });
					expect(after.ino).toBe(before.ino);
					expect(after.ctimeNs).toBe(after.mtimeNs);
					await vi.waitFor(() => expect(reports(changes, target)).toBe(true), { timeout: 2000 });
					changes.length = 0;
					const edited = join(target, "file.txt");
					writeFileSync(edited, "changed after returning");
					await vi.waitFor(() => expect(reports(changes, edited)).toBe(true), { timeout: 2000 });
					expect(new Set(native.paths)).toEqual(new Set([realpathSync(target)]));
					expect(native.paths.length).toBeGreaterThan(1);
				} finally {
					await watcher.stop(context);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE || process.getuid?.() === 0)(
		"watches a write-only file through a search-only ancestor and reports lost permissions",
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-durable-env-watch-permissions-"));
			const ancestor = join(cwd, "ancestor");
			const file = join(ancestor, "file.txt");
			try {
				mkdirSync(ancestor);
				writeFileSync(file, "before");
				chmodSync(file, 0o200);
				chmodSync(ancestor, 0o111);
				const env = new NodeExecutionEnv({ cwd });
				const changes: FileChange[] = [];
				const watcher = getOrThrow(await env.watch([{ path: file }], (change) => changes.push(change), context));
				try {
					writeFileSync(file, "after");
					await vi.waitFor(() => expect(reports(changes, file)).toBe(true), { timeout: 2000 });
					expect(native.paths).toEqual([]);
					chmodSync(ancestor, 0);
					await vi.waitFor(
						() => expect(changes.at(-1)).toMatchObject({ kind: "failed", error: { code: "permission_denied" } }),
						{ timeout: 2000 },
					);
				} finally {
					await watcher.stop(context);
					chmodSync(ancestor, 0o111);
				}
				chmodSync(file, 0);
				for (const path of [ancestor, file]) {
					expect(await env.watch([{ path }], () => {}, context)).toMatchObject({
						ok: false,
						error: { code: "permission_denied" },
					});
				}
			} finally {
				chmodSync(ancestor, 0o700);
				rmSync(cwd, { recursive: true, force: true });
			}
		},
	);
});
