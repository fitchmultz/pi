// The shared reader over real files, with gated I/O for ordering and native watches for alias/permission changes.

import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FileError } from "@earendil-works/pi-durable/env";
import { awaitWithContext, BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/pi-roam/v1";
import {
	Connection,
	type ExecutionEnv,
	NodeExecutionEnv,
	piEnvDaemons,
	RemoteExecutionEnv,
} from "@earendil-works/pi-roam/v1/worker";
import { eventually } from "../../../test/until.ts";
import { InstructionReader } from "../instruction-reader.ts";
import type { InstructionSnapshot } from "../instruction-sources.ts";

type Notify = Parameters<ExecutionEnv["watch"]>[1];
let folder: string;

/** Starts a reader with a single, controlled watcher and counts every file read. */
function fixture(cwd: string, afterRead?: (path: string) => Promise<void>, beforeWatch?: () => void) {
	const env = new NodeExecutionEnv({ cwd });
	const read = env.readTextFile.bind(env);
	const reads: string[] = [];
	const watched: string[] = [];
	const snapshots: InstructionSnapshot[] = [];
	let notify: Notify | undefined;
	let stopped = 0;
	const reader = new InstructionReader(
		Object.assign(env, {
			watch: async (targets: Parameters<ExecutionEnv["watch"]>[0], onChange: Notify) => {
				beforeWatch?.();
				assert.equal(notify, undefined, "only one watch per source");
				watched.push(...targets.map(({ path }) => path));
				notify = onChange;
				return {
					ok: true as const,
					value: {
						mode: "native" as const,
						stop: async () => {
							stopped++;
						},
					},
				};
			},
			readTextFile: async (...args: Parameters<ExecutionEnv["readTextFile"]>) => {
				reads.push(args[0]);
				const result = await read(...args);
				await afterRead?.(args[0]);
				return result;
			},
		}),
		cwd,
		(snapshot) => snapshots.push(snapshot),
		context,
	);
	return {
		env,
		reader,
		reads,
		snapshots,
		watched,
		hint: (...paths: string[]) => {
			assert.ok(notify);
			notify({ kind: "paths", paths });
		},
		fail: () => {
			assert.ok(notify);
			notify({ kind: "failed", error: new FileError("unknown", "watch lost") });
		},
		stops: () => stopped,
	};
}

function text(snapshot: InstructionSnapshot, path: string): string | undefined {
	assert.equal(snapshot.kind, "ready");
	return snapshot.files.find((file) => file.path === path)?.text;
}

await describe("shared instruction reader", async () => {
	beforeEach(async () => {
		folder = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-instruction-reader-")));
	});
	afterEach(async () => rm(folder, { recursive: true, force: true }));

	await it("tries to open a watcher again on the next read after transient setup failure", async () => {
		const agents = join(folder, "AGENTS.md");
		await writeFile(agents, "rules");
		let attempts = 0;
		const f = fixture(folder, undefined, () => {
			attempts++;
			if (attempts === 1) {
				throw new FileError("unknown", "watch setup lost its connection");
			}
		});
		try {
			assert.equal((await f.reader.current()).kind, "unavailable");
			assert.equal(text(await f.reader.current(), agents), "rules");
			assert.equal(attempts, 2);
		} finally {
			await f.reader.close();
		}
	});

	await it("ignores an absent sibling hint, reads a new override, and reads no file on the second request", async () => {
		const agents = join(folder, "AGENTS.md");
		const override = join(folder, "AGENTS.override.md");
		await writeFile(agents, "base");
		const f = fixture(folder);
		try {
			assert.equal(text(await f.reader.current(), agents), "base");
			f.reads.length = 0;
			const published = f.snapshots.length;
			assert.equal(text(await f.reader.current(), agents), "base");
			f.hint(override);
			assert.equal(text(await f.reader.current(), agents), "base");
			assert.deepEqual(f.reads, [], "no file read on the second request or an absent sibling hint");
			assert.equal(f.snapshots.length, published, "no unchanged text broadcast to workers after an absent hint");
			await writeFile(override, "override");
			f.hint(override);
			assert.equal(text(await f.reader.current(), override), "override");
			assert.deepEqual(f.reads, [override]);
		} finally {
			await f.reader.close();
		}
		assert.equal(f.stops(), 1, "the folder's watcher stopped");
	});

	await it("a joined refresh survives cancellation and does not publish an override removed midway", async () => {
		const agents = join(folder, "AGENTS.md");
		const override = join(folder, "AGENTS.override.md");
		const hit = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		let pause = false;
		await writeFile(agents, "base");
		const f = fixture(folder, async (path) => {
			if (pause && path === override) {
				pause = false;
				hit.resolve(undefined);
				await release.promise;
			}
		});
		try {
			await f.reader.current();
			pause = true;
			await writeFile(override, "brief override");
			f.hint(override);
			const leaving = withCancel(context);
			const first = awaitWithContext(f.reader.current(), leaving.context);
			await hit.promise;
			const second = f.reader.current();
			leaving.cancel(new Error("the first request stopped"));
			await assert.rejects(first, /the first request stopped/);
			await rm(override);
			f.hint(override);
			release.resolve(undefined);
			assert.equal(text(await second, agents), "base", "the joined read finished with the restored base");
			assert.ok(!f.snapshots.some((s) => s.kind === "ready" && s.files.some(({ path }) => path === override)));
		} finally {
			release.resolve(undefined);
			await f.reader.close();
		}
	});

	await it("does not probe siblings when the same report already requires reading the selected file", async (t) => {
		const override = join(folder, "AGENTS.override.md");
		const shadow = join(folder, "AGENTS.md");
		await writeFile(override, "rules");
		await writeFile(shadow, "shadowed");
		const f = fixture(folder);
		try {
			await f.reader.current();
			const canonical = t.mock.method(f.env, "canonicalPath");
			f.reads.length = 0;
			await writeFile(override, "new rules");
			f.hint(shadow, override, shadow);
			assert.equal(text(await f.reader.current(), override), "new rules");
			assert.deepEqual(f.reads, [override]);
			assert.deepEqual(
				canonical.mock.calls.map(({ arguments: [path] }) => path),
				[folder],
			);
		} finally {
			await f.reader.close();
		}
	});

	for (const fails of [false, true]) {
		await it(`covers reports received before a read ${fails ? "that must retry" : "of a shadowed alias"}`, async (t) => {
			const override = join(folder, "AGENTS.override.md");
			const shadow = join(folder, "AGENTS.md");
			await writeFile(override, "rules");
			await link(override, shadow);
			let fail = false;
			const f = fixture(folder, async (path) => {
				if (fail && path === override) {
					fail = false;
					throw new FileError("unknown", "read lost");
				}
			});
			const hit = Promise.withResolvers<undefined>();
			const release = Promise.withResolvers<undefined>();
			try {
				await f.reader.current();
				const canonical = f.env.canonicalPath.bind(f.env);
				t.mock.method(f.env, "canonicalPath", async (...args: Parameters<ExecutionEnv["canonicalPath"]>) => {
					if (args[0] === shadow) {
						hit.resolve(undefined);
						await release.promise;
					}
					return canonical(...args);
				});
				f.reads.length = 0;
				f.hint(shadow);
				await hit.promise;
				await writeFile(shadow, "rules through alias");
				f.hint(shadow);
				fail = fails;
				const holders = [f.reader.current(), f.reader.current()];
				release.resolve(undefined);
				for (const snapshot of await Promise.all(holders)) {
					assert.equal(text(snapshot, override), "rules through alias");
				}
				if (fails) {
					assert.equal(f.reads.filter((path) => path === override).length, 2);
				} else {
					assert.deepEqual(f.reads, [override]);
				}
			} finally {
				release.resolve(undefined);
				await f.reader.close();
			}
		});
	}

	for (const backend of ["Node", "pi-env"]) {
		await it(`${backend} watches edits through aliases and changes to the readable winner`, async () => {
			const override = join(folder, "AGENTS.override.md");
			const shadow = join(folder, "AGENTS.md");
			const fallback = join(folder, "CLAUDE.md");
			await writeFile(override, "rules");
			await link(override, shadow);
			await writeFile(fallback, "fallback rules");

			const daemon = backend === "pi-env" ? piEnvDaemons().local : undefined;
			if (backend === "pi-env") {
				assert.ok(daemon !== undefined && daemon !== "", "the Roam test runner places a local pi-env daemon");
			}
			const connection = daemon === undefined ? undefined : new Connection({ command: [daemon] });
			try {
				const env =
					connection === undefined
						? new NodeExecutionEnv({ cwd: folder })
						: new RemoteExecutionEnv({
								connection,
								...RemoteExecutionEnv.target(await connection.info()),
								cwd: folder,
								id: "pi-env:instruction-reader",
							});
				const reader = new InstructionReader(env, folder, () => {}, context);
				async function expectRules(path: string, rules: string): Promise<void> {
					await eventually(
						async () => text(await reader.current(), path),
						(current) => current === rules,
					);
				}
				try {
					assert.equal(text(await reader.current(), override), "rules");
					await writeFile(shadow, "changed through a hard link");
					await expectRules(override, "changed through a hard link");
					if (process.getuid?.() !== 0 && process.platform !== "win32") {
						await chmod(shadow, 0);
						await expectRules(fallback, "fallback rules");
						await chmod(shadow, 0o600);
						await expectRules(override, "changed through a hard link");
					}
					if (process.platform !== "win32") {
						const target = join(folder, "target.txt");
						await writeFile(target, "rules behind a symlink");
						await rm(override);
						await symlink(target, override);
						await expectRules(override, "rules behind a symlink");
						await writeFile(target, "changed behind a symlink");
						await expectRules(override, "changed behind a symlink");
					}
					await rm(override);
					await expectRules(shadow, "changed through a hard link");
				} finally {
					await reader.close();
				}
			} finally {
				await connection?.close();
			}
		});
	}

	await it("refreshes the whole failed pass before publishing when a sibling read and invalidation overlap", async () => {
		const cwd = join(folder, "work");
		const parent = join(folder, "AGENTS.md");
		const child = join(cwd, "AGENTS.md");
		const hit = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		let failure = false;
		let pause = false;
		await mkdir(cwd);
		await writeFile(parent, "old parent");
		await writeFile(child, "old child");
		const f = fixture(cwd, async (path) => {
			if (failure && path === parent) {
				failure = false;
				throw new FileError("unknown", "read lost");
			}
			if (pause && path === child) {
				pause = false;
				hit.resolve(undefined);
				await release.promise;
			}
		});
		try {
			await f.reader.current();
			for (const dir of [folder, cwd]) {
				assert.ok(f.watched.includes(join(dir, "CLAUDE.md")), "watch candidates even when they do not yet exist");
			}
			await writeFile(parent, "new parent");
			await writeFile(child, "new child");
			failure = true;
			pause = true;
			f.hint(parent, child);
			await hit.promise;
			f.hint(child);
			release.resolve(undefined);
			const current = await f.reader.current();
			assert.equal(text(current, parent), "new parent");
			assert.equal(text(current, child), "new child");
			f.fail();
			assert.equal((await f.reader.current()).kind, "unwatched", "never uses kept text after watch loss");
		} finally {
			release.resolve(undefined);
			await f.reader.close();
		}
	});
});
