import { createHook } from "node:async_hooks";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "../../../src/node/files/index.ts";
import { waitFor } from "../../wait-for.ts";

async function withGuard(
	run: (root: string, guard: DarwinPathWatcher, changed: string[], uncertain: string[]) => Promise<void>,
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
	);
	try {
		await run(root, guard, changed, uncertain);
		expect(errors).toEqual([]);
	} finally {
		guard.close();
		rmSync(root, { force: true, recursive: true });
	}
}

describe.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("Darwin path topology", () => {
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
