import { createHook } from "node:async_hooks";
import { execFileSync, spawnSync } from "node:child_process";
import type * as fs from "node:fs";
import { mkdirSync, mkdtempSync, renameSync, rmSync, watchFile, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as chordFiles from "@earendil-works/chord/files";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files";
import { expect, it, vi } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";

vi.mock("fs", async (importOriginal) => {
	const original = await importOriginal<typeof fs>();
	return { ...original, watchFile: vi.fn<typeof fs.watchFile>(original.watchFile) };
});

type ReftableCheckout = {
	readonly cwd: string;
	readonly gitDir: string;
	readonly branch: string;
	readonly otherBranch: string;
};

type ReftableFixture = {
	readonly repo: string;
	readonly checkouts: readonly ReftableCheckout[];
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function supportsReftable(): boolean {
	const help = spawnSync("git", ["init", "-h"], { encoding: "utf8" });
	const helpText = `${help.stdout}${help.stderr}`;
	return helpText.includes("--ref-format") || helpText.includes("--ref-storage-format");
}

function createReftableFixture(root: string): ReftableFixture {
	const repo = join(root, "repo");
	const worktree = join(root, "worktree");
	git(root, "init", "--ref-format=reftable", "-b", "main", repo);
	git(repo, "-c", "user.name=Pi Test", "-c", "user.email=pi@example.test", "commit", "--allow-empty", "-m", "Init");
	git(repo, "branch", "main-other");
	git(repo, "branch", "linked-other");
	git(repo, "worktree", "add", "-b", "linked", worktree);
	const worktreeGitDir = git(worktree, "rev-parse", "--git-dir");
	return {
		repo,
		checkouts: [
			{ cwd: repo, gitDir: join(repo, ".git"), branch: "main", otherBranch: "main-other" },
			{ cwd: worktree, gitDir: worktreeGitDir, branch: "linked", otherBranch: "linked-other" },
		],
	};
}

const REFTABLE_SUPPORTED = supportsReftable();

it.skipIf(!REFTABLE_SUPPORTED)(
	"detects reftable branch switches in the main checkout and linked worktree with portable fs.watch without polling",
	async () => {
		expect(vi.isMockFunction(watchFile)).toBe(true);
		vi.mocked(watchFile).mockClear();

		const root = mkdtempSync(join(tmpdir(), "footer-reftable-portable-"));
		const providers: FooterDataProvider[] = [];
		const availability = vi.spyOn(chordFiles, "DARWIN_PATH_WATCH_AVAILABLE", "get").mockReturnValue(false);
		try {
			const { checkouts } = createReftableFixture(root);
			for (const { cwd, branch, otherBranch } of checkouts) {
				const provider = new FooterDataProvider(cwd);
				providers.push(provider);
				expect(provider.getGitBranch()).toBe(branch);
				const changes: Array<string | null> = [];
				provider.onBranchChange(() => changes.push(provider.getGitBranch()));

				// The startup reconciliation may catch the first switch. The second must be noticed
				// by a watcher, even after Git has already atomically replaced tables.list once.
				git(cwd, "switch", otherBranch);
				await vi.waitFor(() => expect(changes).toEqual([otherBranch]), { timeout: 4000 });
				git(cwd, "switch", branch);
				await vi.waitFor(() => expect(changes).toEqual([otherBranch, branch]), { timeout: 4000 });
			}
			expect(watchFile).not.toHaveBeenCalled();
		} finally {
			availability.mockRestore();
			for (const provider of providers) {
				provider.dispose();
			}
			rmSync(root, { recursive: true, force: true });
		}
	},
	20_000,
);

it.skipIf(!REFTABLE_SUPPORTED || !DARWIN_PATH_WATCH_AVAILABLE)(
	"uses exact Darwin path watches for reftable checkouts without FSEvents, duplicate syncs, or unrelated .git wakeups",
	async () => {
		expect(vi.isMockFunction(watchFile)).toBe(true);
		vi.mocked(watchFile).mockClear();

		const root = mkdtempSync(join(tmpdir(), "footer-reftable-darwin-"));
		const providers: FooterDataProvider[] = [];
		const darwinWatchIds = new Set<number>();
		let fsEventCreated = 0;
		let darwinCallbacks = 0;
		const hook = createHook({
			init(id, type) {
				if (type === "FSEVENTWRAP") {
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
				darwinWatchIds.delete(id);
			},
		});
		const syncSpy = vi.spyOn(DarwinPathWatcher.prototype, "sync");
		const syncCallsFor = (headPath: string): number =>
			syncSpy.mock.calls.filter(([paths]) => [...paths].includes(headPath)).length;
		const lastSyncPaths = (): string[] => {
			const call = syncSpy.mock.calls.at(-1);
			return call ? [...call[0]] : [];
		};

		try {
			const { repo, checkouts } = createReftableFixture(root);
			hook.enable();
			for (const { cwd, gitDir, branch, otherBranch } of checkouts) {
				const headPath = join(gitDir, "HEAD");
				const provider = new FooterDataProvider(cwd);
				providers.push(provider);
				expect(provider.getGitBranch()).toBe(branch);
				expect(fsEventCreated).toBe(0);
				expect(darwinWatchIds.size).toBeGreaterThan(0);
				expect(syncCallsFor(headPath)).toBe(1);

				const changes: Array<string | null> = [];
				provider.onBranchChange(() => changes.push(provider.getGitBranch()));

				// Drain startup refresh, then verify no duplicate startup sync and no unrelated .git wakeups.
				await delay(650);
				expect(syncCallsFor(headPath)).toBe(1);
				darwinCallbacks = 0;
				writeFileSync(join(cwd, "unrelated.txt"), `payload-${branch}\n`);
				git(cwd, "add", "unrelated.txt");
				writeFileSync(join(gitDir, "FETCH_HEAD"), "0000000000000000000000000000000000000000\tnot-for-merge\n");
				mkdirSync(join(repo, ".git", "objects", "info", "deep"), { recursive: true });
				writeFileSync(join(repo, ".git", "objects", "info", "deep", `obj-${branch}`), "data");
				await delay(200);
				expect(darwinCallbacks).toBe(0);
				expect(changes).toEqual([]);

				// Each atomic tables.list replacement re-syncs once on invalidation without duplicating scan-time sync.
				const syncsBeforeSwitch = syncCallsFor(headPath);
				git(cwd, "switch", otherBranch);
				await vi.waitFor(() => expect(changes).toEqual([otherBranch]), { timeout: 4000 });
				expect(syncCallsFor(headPath)).toBe(syncsBeforeSwitch + 1);
				git(cwd, "switch", branch);
				await vi.waitFor(() => expect(changes).toEqual([otherBranch, branch]), { timeout: 4000 });
				expect(syncCallsFor(headPath)).toBe(syncsBeforeSwitch + 2);
			}

			// Retain discovered tables.list across temporary reftable absence, recover without obsolete .git watches,
			// and reset discovered reftable paths when switching cwd to an ordinary files-backend repo.
			const [mainProvider, worktreeProvider] = providers;
			worktreeProvider.dispose();
			const mainChanges: Array<string | null> = [];
			mainProvider.onBranchChange(() => mainChanges.push(mainProvider.getGitBranch()));
			const mainHead = join(repo, ".git", "HEAD");
			const reftableDir = join(repo, ".git", "reftable");
			const movedReftableDir = join(root, "reftable-away");
			const tablesListPath = join(reftableDir, "tables.list");

			renameSync(reftableDir, movedReftableDir);
			await vi.waitFor(() => expect(mainChanges).toEqual(["detached"]), { timeout: 4000 });
			expect(lastSyncPaths()).toEqual([mainHead, tablesListPath]);

			renameSync(movedReftableDir, reftableDir);
			await vi.waitFor(() => expect(mainChanges).toEqual(["detached", "main"]), { timeout: 4000 });
			expect(lastSyncPaths()).toEqual([mainHead, tablesListPath]);

			darwinCallbacks = 0;
			writeFileSync(join(repo, ".git", "FETCH_HEAD"), "1111111111111111111111111111111111111111\tnot-for-merge\n");
			await delay(200);
			expect(darwinCallbacks).toBe(0);

			git(repo, "switch", "main-other");
			await vi.waitFor(() => expect(mainChanges).toEqual(["detached", "main", "main-other"]), { timeout: 4000 });

			const plainRepo = join(root, "plain-repo");
			git(root, "init", "-b", "plain-main", plainRepo);
			git(
				plainRepo,
				"-c",
				"user.name=Pi Test",
				"-c",
				"user.email=pi@example.test",
				"commit",
				"--allow-empty",
				"-m",
				"Plain init",
			);
			mainProvider.setCwd(plainRepo);
			expect(mainProvider.getGitBranch()).toBe("plain-main");
			expect(lastSyncPaths()).toEqual([join(plainRepo, ".git", "HEAD")]);

			expect(watchFile).not.toHaveBeenCalled();
			expect(fsEventCreated).toBe(0);

			for (const provider of providers) {
				provider.dispose();
			}
			providers.length = 0;
			await vi.waitFor(() => expect(darwinWatchIds.size).toBe(0), { timeout: 4000 });
		} finally {
			syncSpy.mockRestore();
			for (const provider of providers) {
				provider.dispose();
			}
			hook.disable();
			rmSync(root, { recursive: true, force: true });
		}
	},
	20_000,
);
