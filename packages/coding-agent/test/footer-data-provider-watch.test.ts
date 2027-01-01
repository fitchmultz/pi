import { createHook } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files";
import { describe, expect, it, vi } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function createFilesRepoWithWorktree(root: string): {
	repo: string;
	worktree: string;
	worktreeGitDir: string;
} {
	const repo = join(root, "repo");
	const worktree = join(root, "worktree");
	git(root, "init", "-b", "main", repo);
	git(repo, "-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", "commit", "--allow-empty", "-m", "Init");
	git(repo, "branch", "feature");
	git(repo, "branch", "other");
	git(repo, "worktree", "add", "-b", "wt-a", worktree);
	git(worktree, "branch", "wt-b");
	const worktreeGitDir = git(worktree, "rev-parse", "--git-dir");
	return { repo, worktree, worktreeGitDir };
}

describe("FooterDataProvider live Git watch scope", () => {
	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)(
		"uses exact Darwin path watches without FSEvents or unrelated .git wakeups across main repo and linked worktree",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "footer-watch-darwin-"));
			const fsEventIds = new Set<number>();
			const darwinWatchIds = new Set<number>();
			let fsEventCreated = 0;
			let darwinCallbacks = 0;

			const hook = createHook({
				init(id, type) {
					if (type === "FSEVENTWRAP") {
						fsEventIds.add(id);
						fsEventCreated++;
					} else if (type === "DarwinPathWatch") {
						darwinWatchIds.add(id);
					}
				},
				before(id) {
					if (darwinWatchIds.has(id)) {
						darwinCallbacks++;
					}
				},
				destroy(id) {
					fsEventIds.delete(id);
					darwinWatchIds.delete(id);
				},
			});

			let mainProvider: FooterDataProvider | undefined;
			let worktreeProvider: FooterDataProvider | undefined;
			const syncSpy = vi.spyOn(DarwinPathWatcher.prototype, "sync");
			const syncCallsFor = (prefix: string): number =>
				syncSpy.mock.calls.filter(([paths]) => [...paths].some((path) => path.startsWith(prefix))).length;
			try {
				const { repo, worktree, worktreeGitDir } = createFilesRepoWithWorktree(root);
				const mainHead = join(repo, ".git", "HEAD");
				const worktreeHead = join(worktreeGitDir, "HEAD");
				hook.enable();

				mainProvider = new FooterDataProvider(repo);
				worktreeProvider = new FooterDataProvider(worktree);

				expect(mainProvider.getGitBranch()).toBe("main");
				expect(worktreeProvider.getGitBranch()).toBe("wt-a");
				expect(fsEventCreated).toBe(0);
				expect(darwinWatchIds.size).toBeGreaterThan(0);
				expect(syncCallsFor(mainHead)).toBe(1);
				expect(syncCallsFor(worktreeHead)).toBe(1);

				const mainChanges: Array<string | null> = [];
				const worktreeChanges: Array<string | null> = [];
				mainProvider.onBranchChange(() => mainChanges.push(mainProvider?.getGitBranch() ?? null));
				worktreeProvider.onBranchChange(() => worktreeChanges.push(worktreeProvider?.getGitBranch() ?? null));

				// Drain startup refreshes so subsequent checks measure only live watch activity.
				// Startup async refresh must not trigger a duplicate DarwinPathWatcher.sync().
				await delay(650);
				expect(syncCallsFor(mainHead)).toBe(1);
				expect(syncCallsFor(worktreeHead)).toBe(1);
				darwinCallbacks = 0;

				// Negative control: unrelated Git writes in both .git directories and subtrees must not wake watchers.
				writeFileSync(join(repo, "staged.txt"), "main payload\n");
				git(repo, "add", "staged.txt");
				git(repo, "hash-object", "-w", "staged.txt");
				git(repo, "update-ref", "refs/heads/unrelated", "HEAD");
				writeFileSync(
					join(repo, ".git", "FETCH_HEAD"),
					"0000000000000000000000000000000000000000\tnot-for-merge\n",
				);
				mkdirSync(join(repo, ".git", "objects", "info", "deep"), { recursive: true });
				for (let index = 0; index < 20; index++) {
					writeFileSync(join(repo, ".git", "objects", "info", "deep", `obj-${index}`), `data-${index}`);
				}

				writeFileSync(join(worktree, "wt-staged.txt"), "worktree payload\n");
				git(worktree, "add", "wt-staged.txt");
				writeFileSync(
					join(worktreeGitDir, "FETCH_HEAD"),
					"0000000000000000000000000000000000000000\tnot-for-merge\n",
				);

				await delay(250);
				expect(fsEventCreated).toBe(0);
				expect(darwinCallbacks).toBe(0);
				expect(mainChanges).toEqual([]);
				expect(worktreeChanges).toEqual([]);

				// Positive control: repeated atomic HEAD replacements in main checkout.
				// Each switch re-syncs once on invalidation without duplicating sync during the debounced scan.
				git(repo, "switch", "feature");
				await vi.waitFor(() => expect(mainChanges).toEqual(["feature"]), { timeout: 4000 });
				expect(syncCallsFor(mainHead)).toBe(2);
				git(repo, "switch", "other");
				await vi.waitFor(() => expect(mainChanges).toEqual(["feature", "other"]), { timeout: 4000 });
				expect(syncCallsFor(mainHead)).toBe(3);
				git(repo, "switch", "main");
				await vi.waitFor(() => expect(mainChanges).toEqual(["feature", "other", "main"]), { timeout: 4000 });
				expect(syncCallsFor(mainHead)).toBe(4);
				// Rapid back-to-back switches inside one debounce window still keep the final inode armed.
				git(repo, "switch", "feature");
				git(repo, "switch", "other");
				await vi.waitFor(() => expect(mainChanges.at(-1)).toBe("other"), { timeout: 4000 });
				git(repo, "switch", "main");
				await vi.waitFor(() => expect(mainChanges.at(-1)).toBe("main"), { timeout: 4000 });
				expect(worktreeChanges).toEqual([]);

				// Positive control: repeated atomic HEAD replacements in linked worktree.
				const worktreeSyncsBefore = syncCallsFor(worktreeHead);
				git(worktree, "switch", "wt-b");
				await vi.waitFor(() => expect(worktreeChanges).toEqual(["wt-b"]), { timeout: 4000 });
				expect(syncCallsFor(worktreeHead)).toBe(worktreeSyncsBefore + 1);
				git(worktree, "switch", "wt-a");
				await vi.waitFor(() => expect(worktreeChanges).toEqual(["wt-b", "wt-a"]), { timeout: 4000 });
				expect(syncCallsFor(worktreeHead)).toBe(worktreeSyncsBefore + 2);
				expect(fsEventCreated).toBe(0);

				mainProvider.dispose();
				mainProvider = undefined;
				worktreeProvider.dispose();
				worktreeProvider = undefined;

				await vi.waitFor(() => expect(darwinWatchIds.size).toBe(0), { timeout: 4000 });
			} finally {
				syncSpy.mockRestore();
				mainProvider?.dispose();
				worktreeProvider?.dispose();
				hook.disable();
				rmSync(root, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it("tracks repeated branch swaps and detached HEAD across main checkout, linked worktree, and setCwd", async () => {
		const root = mkdtempSync(join(tmpdir(), "footer-watch-live-"));
		let provider: FooterDataProvider | undefined;
		try {
			const { repo, worktree } = createFilesRepoWithWorktree(root);
			provider = new FooterDataProvider(repo);
			expect(provider.getGitBranch()).toBe("main");

			const changes: Array<string | null> = [];
			provider.onBranchChange(() => changes.push(provider?.getGitBranch() ?? null));

			git(repo, "switch", "feature");
			await vi.waitFor(() => expect(changes).toEqual(["feature"]), { timeout: 4000 });
			git(repo, "checkout", "--detach");
			await vi.waitFor(() => expect(changes).toEqual(["feature", "detached"]), { timeout: 4000 });
			git(repo, "switch", "main");
			await vi.waitFor(() => expect(changes).toEqual(["feature", "detached", "main"]), { timeout: 4000 });

			changes.length = 0;
			provider.setCwd(worktree);
			expect(provider.getGitBranch()).toBe("wt-a");
			expect(changes).toEqual(["wt-a"]);

			git(worktree, "switch", "wt-b");
			await vi.waitFor(() => expect(changes).toEqual(["wt-a", "wt-b"]), { timeout: 4000 });
			git(worktree, "switch", "wt-a");
			await vi.waitFor(() => expect(changes).toEqual(["wt-a", "wt-b", "wt-a"]), { timeout: 4000 });
		} finally {
			provider?.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);
});
