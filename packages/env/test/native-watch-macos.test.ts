import { execFileSync } from "node:child_process";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FileChange, getOrThrow } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "vitest";
import { Connection } from "../src/connection.ts";
import { RemoteExecutionEnv } from "../src/remote-env.ts";
import { daemon } from "./daemon.ts";

const context = BACKGROUND_CONTEXT;

async function withDaemon(run: (env: RemoteExecutionEnv) => Promise<void>): Promise<void> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-env-native-watch-"));
	const connection = new Connection({ command: [daemon] });
	try {
		await run(
			new RemoteExecutionEnv({
				os: "darwin",
				arch: process.arch,
				connection,
				cwd,
				id: "pi-env:native-watch",
				// The native watcher must recover without a polling scan.
				watch: { mode: "native", pollIntervalMs: 60_000 },
			}),
		);
	} finally {
		await connection.close();
		rmSync(cwd, { recursive: true, force: true });
	}
}

async function expectPath(changes: FileChange[], path: string): Promise<void> {
	await expect
		.poll(() => changes.flatMap((change) => (change.kind === "paths" ? change.paths : [])), {
			timeout: 2500,
		})
		.toContain(path);
}

// Stop only the fixture daemon so it cannot inspect the file in the gap between create and unlink.
async function whileStopped(env: RemoteExecutionEnv, change: () => void): Promise<void> {
	const { pid } = await env.connection.info();
	process.kill(pid, "SIGSTOP");
	try {
		await expect
			.poll(() => execFileSync("/bin/ps", ["-p", String(pid), "-o", "state="], { encoding: "utf8" }).trim())
			.toMatch(/^T/);
		change();
	} finally {
		process.kill(pid, "SIGCONT");
	}
}

describe.skipIf(process.platform !== "darwin")("macOS daemon native watches", () => {
	it.each([0o700, 0o311])("reports a transient target under a parent with mode %i", async (mode) => {
		await withDaemon(async (env) => {
			const parent = join(env.cwd, "parent");
			mkdirSync(parent, { mode });
			const path = join(parent, "transient");
			const changes: FileChange[] = [];
			try {
				const watcher = getOrThrow(await env.watch([{ path }], (change) => changes.push(change), context));
				try {
					expect(watcher.mode).toBe("native");
					await whileStopped(env, () => {
						writeFileSync(path, "brief");
						unlinkSync(path);
					});
					await expectPath(changes, path);
				} finally {
					await watcher.stop(context);
				}
			} finally {
				chmodSync(parent, 0o700);
			}
		});
	});

	it("reports transient files behind a chain of dangling symlinks and follows an intermediate retarget", async () => {
		await withDaemon(async (env) => {
			const links = join(env.cwd, "links");
			const alias = join(links, "alias");
			const intermediate = join(env.cwd, "intermediate");
			const moved = join(env.cwd, "moved");
			const first = join(env.cwd, "first");
			const second = join(env.cwd, "second");
			mkdirSync(links);
			mkdirSync(first);
			mkdirSync(second);
			symlinkSync("../intermediate", alias);
			symlinkSync("first/transient", intermediate);

			const changes: FileChange[] = [];
			const watcher = getOrThrow(await env.watch([{ path: alias }], (change) => changes.push(change), context));
			try {
				expect(watcher.mode).toBe("native");
				const ephemeral = async (path: string) => {
					await whileStopped(env, () => {
						writeFileSync(path, "brief");
						unlinkSync(path);
					});
					await expectPath(changes, alias);
					changes.length = 0;
				};
				await ephemeral(join(first, "transient"));
				symlinkSync("second/transient", moved);
				renameSync(moved, intermediate);
				await expectPath(changes, alias);
				changes.length = 0;
				await ephemeral(join(second, "transient"));
			} finally {
				await watcher.stop(context);
			}
		});
	});

	it("recovers a dangling symlink to a directory and watches later writes", async () => {
		await withDaemon(async (env) => {
			const alias = join(env.cwd, "alias");
			const destination = join(env.cwd, "outside", "tree");
			symlinkSync(destination, alias);
			const changes: FileChange[] = [];
			const watcher = getOrThrow(
				await env.watch([{ path: alias, recursive: true }], (change) => changes.push(change), context),
			);
			try {
				expect(watcher.mode).toBe("native");
				mkdirSync(destination, { recursive: true });
				await expectPath(changes, alias);
				writeFileSync(join(destination, "new.txt"), "now watched");
				await expectPath(changes, join(alias, "new.txt"));
			} finally {
				await watcher.stop(context);
			}
		});
	});

	it("finds edits made while an ancestor across a directory symlink was briefly renamed", async () => {
		await withDaemon(async (env) => {
			const outside = join(env.cwd, "outside");
			const parked = join(env.cwd, "parked");
			const target = join(outside, "tree");
			const alias = join(env.cwd, "alias");
			mkdirSync(target, { recursive: true });
			symlinkSync(target, alias);

			const changes: FileChange[] = [];
			const watcher = getOrThrow(
				await env.watch([{ path: alias, recursive: true }], (change) => changes.push(change), context),
			);
			try {
				expect(watcher.mode).toBe("native");
				// Let the initial FSEvents settle pass; it must not find the edit on the watcher’s behalf.
				await setTimeout(650);
				renameSync(outside, parked);
				writeFileSync(join(parked, "tree", "during-move.txt"), "under the temporary path");
				renameSync(parked, outside);
				await expectPath(changes, join(alias, "during-move.txt"));

				// Move the actual directory and point the alias at the same inode at its new pathname.
				changes.length = 0;
				const replacement = join(env.cwd, "alias-new");
				renameSync(outside, parked);
				symlinkSync(join(parked, "tree"), replacement);
				renameSync(replacement, alias);
				await expectPath(changes, alias);
				changes.length = 0;
				writeFileSync(join(parked, "tree", "after-move.txt"), "still watched");
				await expectPath(changes, join(alias, "after-move.txt"));
			} finally {
				await watcher.stop(context);
			}
		});
	});

	it("watches a late file by name across in-place writes and atomic replacement of a hard-linked inode", async () => {
		await withDaemon(async (env) => {
			const directory = join(env.cwd, "later");
			const path = join(directory, "watched.txt");
			const changes: FileChange[] = [];
			const watcher = getOrThrow(await env.watch([{ path }], (change) => changes.push(change), context));
			try {
				expect(watcher.mode).toBe("native");
				mkdirSync(directory);
				writeFileSync(path, "one");
				linkSync(path, join(directory, "original-inode"));
				const unrelated = join(directory, "unrelated-hard-link");
				linkSync(path, unrelated);
				const originalTime = new Date("2000-01-01T00:00:00Z");
				utimesSync(path, originalTime, originalTime);
				await expectPath(changes, path);

				changes.length = 0;
				writeFileSync(path, "two");
				utimesSync(path, originalTime, originalTime);
				await expectPath(changes, path);

				changes.length = 0;
				unlinkSync(unrelated);
				await setTimeout(150);
				expect(changes).toEqual([]);

				const replacement = join(directory, "replacement");
				writeFileSync(replacement, "three");
				changes.length = 0;
				renameSync(replacement, path);
				await expectPath(changes, path);

				changes.length = 0;
				writeFileSync(path, "four");
				await expectPath(changes, path);
				expect(
					changes.every((change) => change.kind === "paths" && change.paths.every((name) => name === path)),
				).toBe(true);
			} finally {
				await watcher.stop(context);
			}
		});
	});

	it("reports each alias for a file edit that leaves the directory snapshots unchanged", async () => {
		await withDaemon(async (env) => {
			const target = join(env.cwd, "target");
			const first = join(env.cwd, "first-alias");
			const second = join(env.cwd, "second-alias");
			const path = join(target, "same-mtime.txt");
			const time = new Date("2000-01-01T00:00:00Z");
			mkdirSync(target);
			symlinkSync(target, first);
			symlinkSync(target, second);
			writeFileSync(path, "one");
			utimesSync(path, time, time);
			const changes: FileChange[] = [];
			const watcher = getOrThrow(
				await env.watch([{ path: first }, { path: second }], (change) => changes.push(change), context),
			);
			try {
				expect(watcher.mode).toBe("native");
				writeFileSync(path, "two");
				utimesSync(path, time, time);
				await expectPath(changes, join(first, "same-mtime.txt"));
				await expectPath(changes, join(second, "same-mtime.txt"));
			} finally {
				await watcher.stop(context);
			}
		});
	});

	it("uses a native watch for a writable file without read permission", async () => {
		await withDaemon(async (env) => {
			const path = join(env.cwd, "write-only.txt");
			writeFileSync(path, "one");
			chmodSync(path, 0o200);
			const changes: FileChange[] = [];
			const watcher = getOrThrow(await env.watch([{ path }], (change) => changes.push(change), context));
			try {
				expect(watcher.mode).toBe("native");
				writeFileSync(path, "two even without read permission");
				await expectPath(changes, path);

				changes.length = 0;
				const replacement = join(env.cwd, "replacement");
				writeFileSync(replacement, "three");
				renameSync(replacement, path);
				await expectPath(changes, path);
			} finally {
				await watcher.stop(context);
			}
		});
	});
});
