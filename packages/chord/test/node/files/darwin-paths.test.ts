// Live Darwin path registrations and their logical invalidations.
import { createHook } from "node:async_hooks";
import { once } from "node:events";
import {
	appendFileSync,
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "../../../src/node/files/index.ts";
import { waitFor } from "../../wait-for.ts";

async function withGuard(
	run: (root: string, guard: DarwinPathWatcher, changed: string[], uncertain: string[]) => Promise<void>,
	mode?: ConstructorParameters<typeof DarwinPathWatcher>[2],
) {
	const root = mkdtempSync(join(tmpdir(), "chord-path-guard-"));
	const changed: string[] = [];
	const uncertain: string[] = [];
	const errors: Error[] = [];
	const guard = new DarwinPathWatcher(
		(paths, maybe) => {
			for (const path of paths) {
				(maybe.has(path) ? uncertain : changed).push(path);
			}
		},
		(error) => errors.push(error),
		mode,
	);
	try {
		await run(root, guard, changed, uncertain);
		expect(errors).toEqual([]);
	} finally {
		guard.close();
		rmSync(root, { force: true, recursive: true });
	}
}

async function changesAtCheckpoint(barrier: string, changed: string[]): Promise<Set<string>> {
	// This file write and the preceding mutations are ready in the same kqueue batch.
	appendFileSync(barrier, "checkpoint");
	await waitFor(() => expect(changed).toContain(barrier));
	const paths = new Set(changed);
	paths.delete(barrier);
	changed.length = 0;
	return paths;
}

describe.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("Darwin path topology", () => {
	it("observes an existing UNIX socket as a direct edge without reporting sibling writes", () =>
		withGuard(async (root, guard, changed, uncertain) => {
			const socket = join(root, "s");
			const barrier = join(root, "b");
			writeFileSync(barrier, "");
			const server = createServer();
			try {
				await once(server.listen(socket), "listening");
				guard.sync([socket, barrier]);
				writeFileSync(join(root, "sibling"), "");
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set());
				expect(uncertain).toEqual([]);

				await once(server.close(), "close");
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([socket]));
				guard.sync([socket, barrier]);
				await once(server.listen(socket), "listening");
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([socket]));
				guard.sync([socket, barrier]);
				writeFileSync(join(root, "another sibling"), "");
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set());
				expect(uncertain).toEqual([]);
			} finally {
				if (server.listening) {
					await once(server.close(), "close");
				}
			}
		}));

	it("does not keep a registration when an init hook closes its opener and arms a peer", () =>
		withGuard(async (root, opener, changed) => {
			const file = join(root, "file");
			writeFileSync(file, "");
			const registered = new Set<number>();
			const seen: string[] = [];
			const peer = new DarwinPathWatcher(
				(paths) => seen.push(...paths),
				(error) => {
					throw error;
				},
			);
			const hook = createHook({
				init(id, type) {
					if (type !== "DarwinPathWatch") {
						return;
					}
					registered.add(id);
					if (registered.size === 1) {
						opener.close();
						peer.sync([file]);
					}
				},
				destroy(id) {
					registered.delete(id);
				},
			}).enable();
			try {
				opener.sync([file]);
				appendFileSync(file, "peer only");
				await waitFor(() => expect(seen).toEqual([file]));
				expect(changed).toEqual([]);
				peer.close();
				await waitFor(() => expect(registered.size).toBe(0));
			} finally {
				hook.disable();
				peer.close();
			}
		}));

	it.skipIf(process.getuid?.() === 0)("revalidates access for a subscriber joining after chmod", () =>
		withGuard(async (root, guard, changed) => {
			const file = join(root, "file");
			writeFileSync(file, "");
			guard.sync([file]);
			const peer = new DarwinPathWatcher(
				() => {},
				(error) => {
					throw error;
				},
			);
			try {
				chmodSync(file, 0);
				expect(() => peer.sync([file])).toThrow(expect.objectContaining({ code: "EACCES" }));
				chmodSync(file, 0o600);
				peer.sync([file]);
				appendFileSync(file, "original coverage survives");
				await waitFor(() => expect(changed).toEqual([file]));
			} finally {
				peer.close();
			}
		}),
	);

	it.skipIf(process.getuid?.() === 0).each(["Microtask", "Timeout"])(
		"keeps the routes installed by a reentrant %s init hook",
		(resource) =>
			withGuard(async (root, checkpoint, changed) => {
				const file = join(root, "file");
				const other = join(root, "other");
				const barrier = join(root, "barrier");
				for (const path of [file, other, barrier]) {
					writeFileSync(path, "");
				}
				checkpoint.sync([barrier]);
				const seen: string[] = [];
				const guard = new DarwinPathWatcher(
					(paths) => seen.push(...paths),
					(error) => {
						throw error;
					},
					"best-effort-files",
				);
				if (resource === "Timeout") {
					chmodSync(file, 0);
				} else {
					guard.sync([file]);
					const replacement = join(root, "replacement");
					writeFileSync(replacement, "replacement");
					renameSync(replacement, file);
				}
				let initialized: number | undefined;
				let destroyed = false;
				const hook = createHook({
					init(id, type) {
						if (type === resource && initialized === undefined) {
							initialized = id;
							guard.sync([other]);
						}
					},
					destroy(id) {
						if (id === initialized) {
							destroyed = true;
						}
					},
				}).enable();
				try {
					guard.sync([file]);
					expect(initialized).toBeDefined();
					appendFileSync(other, "still covered");
					await changesAtCheckpoint(barrier, changed);
					expect(seen).toEqual([other]);
					await waitFor(() => expect(destroyed).toBe(true));
				} finally {
					hook.disable();
					guard.close();
				}
			}),
	);

	it("reports direct entries through an alias without routing changes to other roles on the same vnode", () =>
		withGuard(async (root, guard, changed) => {
			const dir = join(root, "actual");
			const other = join(root, "other");
			const nested = join(dir, "nested");
			const deep = join(nested, "deep");
			const alias = join(root, "alias");
			const entries = `${alias}/.`;
			const identity = join(root, "identity");
			const barrier = join(root, "barrier");
			const existing = join(dir, "existing");
			const created = join(dir, "created");
			mkdirSync(deep, { recursive: true });
			mkdirSync(other);
			symlinkSync("actual", alias);
			symlinkSync("actual", identity);
			writeFileSync(existing, "");
			writeFileSync(barrier, "");
			const paths = [root, dir, nested, identity, barrier];
			const directories = [entries, nested];
			guard.sync(paths, directories);

			appendFileSync(existing, "child bytes");
			writeFileSync(join(deep, "below both watches"), "");
			mkdirSync(join(root, "unrelated"));
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set());

			writeFileSync(created, "");
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([entries]));
			renameSync(created, existing);
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([entries]));
			rmSync(existing);
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([entries]));
			mkdirSync(join(nested, "new direct directory"));
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([nested]));

			symlinkSync("other", join(root, "replacement"));
			renameSync(join(root, "replacement"), alias);
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([entries]));
			guard.sync(paths, directories);
			writeFileSync(join(dir, "old referent"), "");
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set());
			writeFileSync(join(other, "new referent"), "");
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([entries]));
		}));

	it("keeps direct entry signals distinct from uncertain missing hints and watches a new directory after sync", () =>
		withGuard(async (root, guard, changed, uncertain) => {
			const parent = join(root, "parent");
			const target = join(parent, "target");
			const barrier = join(root, "barrier");
			mkdirSync(parent);
			writeFileSync(barrier, "");
			guard.sync([barrier], [parent, target]);

			mkdirSync(join(parent, "sibling"));
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([parent]));
			expect(new Set(uncertain)).toEqual(new Set([target]));
			uncertain.length = 0;

			mkdirSync(target);
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([parent, target]));
			expect(uncertain).toEqual([]);
			guard.sync([barrier], [parent, target]);

			writeFileSync(join(target, "entry"), "");
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([target]));
			expect(uncertain).toEqual([]);
		}));

	it("keeps hard-link writes scoped to explicit file content targets", () =>
		withGuard(async (root, guard, changed) => {
			const file = join(root, "file");
			const alias = join(root, "hard-link");
			const directory = join(root, "file-blocking-directory");
			const barrier = join(root, "barrier");
			writeFileSync(file, "");
			writeFileSync(barrier, "");
			linkSync(file, alias);
			linkSync(file, directory);
			guard.sync([file, alias, join(directory, "blocked"), barrier], [root, directory]);

			appendFileSync(directory, "shared file bytes");
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([file, alias]));
			writeFileSync(join(root, "unrelated entry"), "");
			expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([root]));
		}));

	it("releases the entry watch while keeping path identity and closes all remaining registrations", () =>
		withGuard(async (root, guard, changed) => {
			const dir = join(root, "dir");
			const barrier = join(root, "barrier");
			mkdirSync(dir);
			writeFileSync(barrier, "");
			const registrations = new Set<number>();
			const hook = createHook({
				init(id, type) {
					if (type === "DarwinPathWatch") {
						registrations.add(id);
					}
				},
				destroy(id) {
					registrations.delete(id);
				},
			});
			hook.enable();
			try {
				guard.sync([dir, barrier]);
				const identities = registrations.size;
				guard.sync([dir, barrier], [dir]);
				expect(registrations.size).toBe(identities + 1);
				guard.sync([dir, barrier], [dir]);
				expect(registrations.size).toBe(identities + 1);

				guard.sync([dir, barrier]);
				await waitFor(() => expect(registrations.size).toBe(identities));
				mkdirSync(join(dir, "unwatched"));
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set());
				renameSync(dir, join(root, "moved"));
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([dir]));
				guard.close();
				await waitFor(() => expect(registrations.size).toBe(0));
			} finally {
				hook.disable();
			}
		}));

	it("bounds repeated registration races without losing existing coverage and recovers from one race", () =>
		withGuard(async (root, guard, changed) => {
			const kept = join(root, "kept");
			const staged = join(root, "staged");
			const target = join(root, "target");
			const spare = join(root, "spare");
			const moving = join(root, "moving");
			for (const file of [kept, staged, target, spare]) {
				writeFileSync(file, "original");
			}
			guard.sync([kept]);

			const registrations = new Set<number>();
			let opened = 0;
			let swaps = 12; // Let an unbounded implementation finish so it fails the assertion instead of hanging.
			const hook = createHook({
				init(id, type) {
					if (type !== "DarwinPathWatch") {
						return;
					}
					registrations.add(id);
					// The reused bindings skip init. Each pass opens staged, then opens target before checking its name.
					if (++opened % 2 === 0 && swaps > 0) {
						swaps--;
						renameSync(target, moving);
						renameSync(spare, target);
						renameSync(moving, spare);
					}
				},
				destroy(id) {
					registrations.delete(id);
				},
			});
			hook.enable();
			try {
				expect(() => guard.sync([kept, staged, target])).toThrow(expect.objectContaining({ code: "ESTALE" }));
				expect(opened).toBe(20);
				await waitFor(() => expect(registrations.size).toBe(0));
				appendFileSync(kept, "still watched");
				await waitFor(() => expect(changed).toEqual([kept]));

				opened = 0;
				swaps = 1;
				guard.sync([kept, staged, target]);
				expect(opened).toBe(4);
				appendFileSync(target, "watched after the retry");
				await waitFor(() => expect(changed).toContain(target));
			} finally {
				hook.disable();
			}
		}));

	it("keeps a coalesced ancestor detach/edit/reattach across sync", () =>
		withGuard(async (root, guard, changed) => {
			const ancestor = join(root, "ancestor");
			const moved = join(root, "moved");
			const target = join(ancestor, "sub");
			const sibling = join(root, "sibling");
			mkdirSync(target, { recursive: true });
			writeFileSync(join(target, "file"), "before");
			mkdirSync(sibling);
			guard.sync([target]);

			renameSync(ancestor, moved);
			writeFileSync(join(moved, "sub", "file"), "after");
			renameSync(moved, ancestor);
			mkdirSync(join(root, "other"));
			guard.sync([target, sibling]);

			await waitFor(() => expect(changed).toContain(target));
			expect(new Set(changed)).toEqual(new Set([target]));
			expect(readFileSync(join(target, "file"), "utf8")).toBe("after");
		}));

	it("follows intermediate links and reports only the logical target", () =>
		withGuard(async (root, guard, changed) => {
			const actual = join(root, "actual");
			const other = join(root, "other");
			mkdirSync(join(actual, "step"), { recursive: true });
			mkdirSync(join(actual, "target"));
			mkdirSync(join(other, "target"), { recursive: true });
			symlinkSync("actual/step/..", join(root, "link"));
			const target = join(root, "link", "target");
			guard.sync([target]);

			renameSync(actual, join(root, "moved"));
			renameSync(join(root, "moved"), actual);
			await waitFor(() => expect(changed).toContain(target));
			guard.sync([target]);
			changed.length = 0;

			symlinkSync("other", join(root, "new-link"));
			renameSync(join(root, "new-link"), join(root, "link"));
			await waitFor(() => expect(changed).toContain(target));
			expect(new Set(changed)).toEqual(new Set([target]));
		}));

	it("scopes ambiguous writes to the missing edge and sees a file blocker become a directory", () =>
		withGuard(async (root, guard, changed, uncertain) => {
			const missing = join(root, "missing", "child");
			const blocker = join(root, "blocker");
			const blocked = join(blocker, "child");
			const barrier = join(root, "barrier");
			writeFileSync(blocker, "");
			mkdirSync(barrier);
			guard.sync([missing, blocked, barrier]);

			mkdirSync(join(root, "unrelated"));
			renameSync(barrier, join(root, "moved"));
			renameSync(join(root, "moved"), barrier);
			await waitFor(() => expect(changed).toContain(barrier));
			await waitFor(() => expect(uncertain).toContain(missing));
			expect(new Set(changed)).toEqual(new Set([barrier]));
			expect(new Set(uncertain)).toEqual(new Set([missing]));
			changed.length = 0;
			uncertain.length = 0;

			mkdirSync(missing, { recursive: true });
			rmSync(join(root, "missing"), { recursive: true });
			await waitFor(() => expect(uncertain).toContain(missing));
			expect(changed).toEqual([]);

			mkdirSync(missing, { recursive: true });
			rmSync(blocker);
			mkdirSync(blocked, { recursive: true });
			await waitFor(() => expect(new Set(changed)).toEqual(new Set([missing, blocked])));
		}));

	it("notices writes through a link to an explicit write-only regular file", () =>
		withGuard(async (root, guard, changed) => {
			const referent = join(root, "write-only");
			const target = join(root, "link");
			writeFileSync(referent, "before", { mode: 0o200 });
			symlinkSync("write-only", target);
			guard.sync([target]);

			appendFileSync(referent, "after");

			await waitFor(() => expect(changed).toContain(target));
			expect(new Set(changed)).toEqual(new Set([target]));
		}));

	it.skipIf(process.getuid?.() === 0)("watches readable files while recovering denied files and their aliases", () =>
		withGuard(async (root, guard, changed, uncertain) => {
			const readable = join(root, "startup");
			const denied = join(root, "denied");
			const referent = join(root, "denied-referent");
			const alias = join(root, "alias");
			const replaced = join(root, "replaced");
			const replacement = join(root, "replacement");
			const barrier = join(root, "barrier");
			const paths = [denied, alias, replaced, readable, barrier];
			for (const path of [denied, referent, replaced]) {
				writeFileSync(path, "unreadable", { mode: 0 });
			}
			symlinkSync("denied-referent", alias);
			for (const path of [readable, replacement, barrier]) {
				writeFileSync(path, "readable");
			}
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			try {
				guard.sync(paths);
				expect(vi.getTimerCount()).toBe(1);
				appendFileSync(readable, "watch remains live");
				writeFileSync(join(root, "unrelated"), "");
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([readable]));
				expect(uncertain).toEqual([]);

				renameSync(replacement, replaced);
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([replaced]));
				guard.sync(paths);
				expect(vi.getTimerCount()).toBe(1);

				chmodSync(denied, 0o600);
				chmodSync(referent, 0o600);
				vi.advanceTimersToNextTimer();
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([denied, alias]));
				expect(uncertain).toEqual([]);
				guard.sync(paths);
				expect(vi.getTimerCount()).toBe(0);

				for (const path of [denied, referent, replaced]) {
					appendFileSync(path, "native file coverage restored");
				}
				expect(await changesAtCheckpoint(barrier, changed)).toEqual(new Set([denied, alias, replaced]));
			} finally {
				vi.useRealTimers();
			}
		}, "best-effort-files"),
	);

	it("checks only denied directories, using one timer that stops on unwatch or close", () =>
		withGuard(async (root, guard) => {
			const a = join(root, "denied-a");
			const b = join(root, "denied-b");
			const file = join(root, "denied-file");
			mkdirSync(a, { mode: 0 });
			mkdirSync(b, { mode: 0 });
			writeFileSync(file, "", { mode: 0 });
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			try {
				guard.sync([root, join(root, "missing")]);
				expect(vi.getTimerCount()).toBe(0);
				expect(() => guard.sync([file])).toThrow(expect.objectContaining({ code: "EACCES" }));
				guard.sync([a, join(b, "child"), root]);
				expect(vi.getTimerCount()).toBe(1);
				guard.sync([root]);
				expect(vi.getTimerCount()).toBe(0);
				guard.sync([a]);
				expect(vi.getTimerCount()).toBe(1);
				guard.close();
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
				chmodSync(a, 0o700);
				chmodSync(b, 0o700);
			}
		}));
});
