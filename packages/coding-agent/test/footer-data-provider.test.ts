import { execFile, spawnSync } from "child_process";
import type * as fs from "fs";
import { existsSync, type FSWatcher, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let virtualMount: { virtualRoot: string; realRoot: string } | null = null;
const activeWatchFiles = new Map<string, fs.StatsListener>();

function mapVirtualPath(input: fs.PathLike): fs.PathLike {
	if (virtualMount && typeof input === "string" && input.startsWith(virtualMount.virtualRoot)) {
		return `${virtualMount.realRoot}${input.slice(virtualMount.virtualRoot.length)}`;
	}
	return input;
}

// Fake timers do not control native watcher delivery. Keep emit-capable watchers,
// but detach their native event sources for synthetic-event and missed-startup tests.
vi.mock("fs", async (importOriginal) => {
	const original = await importOriginal<typeof fs>();
	return {
		...original,
		existsSync: (path: fs.PathLike) => original.existsSync(mapVirtualPath(path)),
		statSync: ((path: fs.PathLike, options?: fs.StatSyncOptions) =>
			original.statSync(mapVirtualPath(path), options)) as typeof fs.statSync,
		readFileSync: ((path: fs.PathOrFileDescriptor, options?: unknown) =>
			original.readFileSync(
				typeof path === "string" ? mapVirtualPath(path) : path,
				options as Parameters<typeof fs.readFileSync>[1],
			)) as typeof fs.readFileSync,
		watch: (path: fs.PathLike, listener: fs.WatchListener<string>) => {
			const watcher = original.watch(mapVirtualPath(path), listener);
			if (vi.isFakeTimers()) watcher.close();
			return watcher;
		},
		watchFile: (path: fs.PathLike, options: fs.WatchFileOptions & { bigint?: false }, listener: fs.StatsListener) => {
			expect(options.persistent).toBe(false);
			activeWatchFiles.set(String(path), listener);
			const watcher = original.watchFile(mapVirtualPath(path), options, listener);
			if (vi.isFakeTimers()) original.unwatchFile(mapVirtualPath(path), listener);
			return watcher;
		},
		unwatchFile: (path: fs.PathLike, listener?: fs.StatsListener) => {
			if (!listener || activeWatchFiles.get(String(path)) === listener) {
				activeWatchFiles.delete(String(path));
			}
			return original.unwatchFile(mapVirtualPath(path), listener);
		},
	};
});

let resolvedBranch = "main";

vi.mock("child_process", () => ({
	execFile: vi.fn(
		(
			_command: string,
			args: readonly string[],
			_options: unknown,
			callback: (error: Error | null, stdout: string, stderr: string) => void,
		) => {
			if (args[1] === "symbolic-ref") {
				setTimeout(
					() =>
						callback(
							resolvedBranch ? null : new Error("detached"),
							resolvedBranch ? `${resolvedBranch}\n` : "",
							"",
						),
					0,
				);
				return;
			}
			setTimeout(() => callback(new Error("unsupported"), "", ""), 0);
		},
	),
	spawnSync: vi.fn((_command: string, args: readonly string[]) => {
		if (args[1] === "symbolic-ref") {
			return { status: resolvedBranch ? 0 : 1, stdout: resolvedBranch ? `${resolvedBranch}\n` : "", stderr: "" };
		}
		return { status: 1, stdout: "", stderr: "" };
	}),
}));

import { FooterDataProvider } from "../src/core/footer-data-provider.ts";

type WorktreeFixture = {
	worktreeDir: string;
	reftableDir: string;
};

function createPlainReftableRepo(tempDir: string): string {
	const repoDir = join(tempDir, "repo");
	mkdirSync(join(repoDir, ".git", "reftable"), { recursive: true });
	writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
	return repoDir;
}

function createPlainRepo(tempDir: string): string {
	const repoDir = join(tempDir, "repo");
	mkdirSync(join(repoDir, ".git"), { recursive: true });
	writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
	return repoDir;
}

function createReftableWorktree(tempDir: string): WorktreeFixture {
	const repoDir = join(tempDir, "repo");
	const commonGitDir = join(repoDir, ".git");
	const gitDir = join(commonGitDir, "worktrees", "src");
	const worktreeDir = join(tempDir, "worktree");
	const reftableDir = join(commonGitDir, "reftable");

	mkdirSync(gitDir, { recursive: true });
	mkdirSync(reftableDir, { recursive: true });
	mkdirSync(worktreeDir, { recursive: true });

	writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`);
	writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/.invalid\n");
	writeFileSync(join(gitDir, "commondir"), "../..\n");
	writeFileSync(join(reftableDir, "tables.list"), "0\n");

	return { worktreeDir, reftableDir };
}

function emitReftableChange(provider: FooterDataProvider): void {
	const { reftableWatchers } = provider as unknown as { reftableWatchers: FSWatcher[] };
	expect(reftableWatchers).toHaveLength(1);
	reftableWatchers[0].emit("change", "change", "tables.list");
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
	const startedAt = Date.now();
	while (!condition()) {
		if (Date.now() - startedAt > timeoutMs) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("FooterDataProvider reftable branch detection", () => {
	let originalCwd: string;
	let tempDir: string;

	beforeEach(() => {
		originalCwd = process.cwd();
		tempDir = mkdtempSync(join(tmpdir(), "footer-data-provider-"));
		resolvedBranch = "main";
		vi.mocked(spawnSync).mockClear();
		vi.mocked(execFile).mockClear();
	});

	afterEach(() => {
		process.chdir(originalCwd);
		virtualMount = null;
		activeWatchFiles.clear();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("uses HEAD directly in a regular repo from a nested directory", () => {
		const repoDir = createPlainRepo(tempDir);
		const nestedDir = join(repoDir, "src", "nested");
		mkdirSync(nestedDir, { recursive: true });
		process.chdir(nestedDir);

		const provider = new FooterDataProvider(nestedDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
		}
	});

	it("resolves the branch via git when HEAD is .invalid in a reftable repo", () => {
		const repoDir = createPlainReftableRepo(tempDir);
		process.chdir(repoDir);

		const provider = new FooterDataProvider(repoDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
				"git",
				["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
				expect.objectContaining({
					cwd: expect.stringMatching(/repo$/),
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}),
			);
		} finally {
			provider.dispose();
		}
	});

	it("resolves the branch via git in a reftable-backed worktree", () => {
		const { worktreeDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
		} finally {
			provider.dispose();
		}
	});

	it("treats an unresolved .invalid reftable HEAD as detached", () => {
		const repoDir = createPlainReftableRepo(tempDir);
		process.chdir(repoDir);
		resolvedBranch = "";

		const provider = new FooterDataProvider(repoDir);
		try {
			expect(provider.getGitBranch()).toBe("detached");
		} finally {
			provider.dispose();
		}
	});

	// Drive debounce behavior explicitly; native fs.watch delivery can race watcher startup.
	it("does not notify listeners when reftable updates keep the same branch", async () => {
		vi.useFakeTimers();
		const { worktreeDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			await vi.advanceTimersByTimeAsync(501);
			vi.mocked(execFile).mockClear();
			vi.mocked(spawnSync).mockClear();
			const onBranchChange = vi.fn();
			provider.onBranchChange(onBranchChange);

			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(501);

			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
			expect(provider.getGitBranch()).toBe("main");
			expect(onBranchChange).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("debounces rapid reftable updates into a single async refresh", async () => {
		vi.useFakeTimers();
		const { worktreeDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			await vi.advanceTimersByTimeAsync(501);
			vi.mocked(execFile).mockClear();

			emitReftableChange(provider);
			emitReftableChange(provider);
			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(499);
			expect(vi.mocked(execFile)).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(650);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("updates the cached branch when the reftable directory changes", async () => {
		const { worktreeDir, reftableDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			resolvedBranch = "foo";
			const onBranchChange = vi.fn();
			provider.onBranchChange(onBranchChange);

			// Real fs watcher events can arrive late under full-suite load, and macOS FSEvents drops a change made
			// before its stream runs (it starts asynchronously after fs.watch returns): change the file again until a
			// refresh starts.
			for (let change = 1; vi.mocked(execFile).mock.calls.length === 0; change++) {
				expect(change, "no refresh after 10 changes of tables.list").toBeLessThanOrEqual(10);
				writeFileSync(join(reftableDir, "tables.list"), `${change}\n`);
				await waitFor(() => vi.mocked(execFile).mock.calls.length > 0, 2_000).catch(() => {});
			}
			await waitFor(() => provider.getGitBranch() === "foo", 10_000);

			expect(provider.getGitBranch()).toBe("foo");
			expect(onBranchChange).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
		}
	});

	it("catches up a branch change lost during watcher startup", async () => {
		vi.useFakeTimers();
		const { worktreeDir, reftableDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			const onBranchChange = vi.fn();
			provider.onBranchChange(onBranchChange);

			resolvedBranch = "foo";
			writeFileSync(join(reftableDir, "tables.list"), "1\n");
			// Native sources are detached: neither fs.watch nor watchFile delivers an event.
			await vi.advanceTimersByTimeAsync(501);

			expect(provider.getGitBranch()).toBe("foo");
			expect(onBranchChange).toHaveBeenCalledTimes(1);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("ignores a branch query that finishes after the cwd changed", async () => {
		vi.useFakeTimers();
		const repoDir = createPlainReftableRepo(tempDir);
		const outsideDir = join(tempDir, "outside");
		mkdirSync(outsideDir);

		const provider = new FooterDataProvider(repoDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			// The startup refresh asks git; its answer waits for the next timer.
			vi.advanceTimersToNextTimer();
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			provider.setCwd(outsideDir);
			expect(provider.getGitBranch()).toBeNull();
			const onBranchChange = vi.fn();
			provider.onBranchChange(onBranchChange);

			await vi.runAllTimersAsync();

			expect(provider.getGitBranch()).toBeNull();
			expect(onBranchChange).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("retries git watchers 5 seconds after an async fs.watch error", async () => {
		vi.useFakeTimers();
		const repoDir = createPlainRepo(tempDir);
		process.chdir(repoDir);

		const provider = new FooterDataProvider(repoDir);
		try {
			const providerWithInternals = provider as unknown as {
				headWatcher: FSWatcher | null;
			};
			const scheduled = vi.spyOn(globalThis, "setTimeout");
			const originalWatcher = providerWithInternals.headWatcher;
			expect(originalWatcher).not.toBeNull();
			expect(originalWatcher?.listenerCount("error")).toBeGreaterThan(0);

			originalWatcher?.emit("error", new Error("simulated EMFILE"));
			expect(scheduled.mock.results.at(-1)?.value.hasRef()).toBe(false);
			scheduled.mockRestore();
			expect(providerWithInternals.headWatcher).toBeNull();

			await vi.advanceTimersByTimeAsync(4999);
			expect(providerWithInternals.headWatcher).toBeNull();

			await vi.advanceTimersByTimeAsync(1);
			expect(providerWithInternals.headWatcher).not.toBeNull();
			expect(providerWithInternals.headWatcher).not.toBe(originalWatcher);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("retains tables.list stat polling on WSL /mnt reftable repos when native watch events do not fire", async () => {
		vi.useFakeTimers();
		const realRepoDir = createPlainReftableRepo(tempDir);
		const virtualRepoDir = "/mnt/c/wsl-reftable-repo";
		virtualMount = { virtualRoot: virtualRepoDir, realRoot: realRepoDir };
		const originalPlatform = process.platform;
		const originalDistro = process.env.WSL_DISTRO_NAME;
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		process.env.WSL_DISTRO_NAME = "Ubuntu";

		const provider = new FooterDataProvider(virtualRepoDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			// Drain the startup refresh before triggering a simulated stat poll event.
			await vi.advanceTimersByTimeAsync(501);
			expect(provider.getGitBranch()).toBe("main");

			const tablesListPath = join(virtualRepoDir, ".git", "reftable", "tables.list");
			const headPath = join(virtualRepoDir, ".git", "HEAD");
			expect(activeWatchFiles.has(headPath)).toBe(true);
			expect(activeWatchFiles.has(tablesListPath)).toBe(true);

			const onBranchChange = vi.fn();
			provider.onBranchChange(onBranchChange);
			resolvedBranch = "wsl-feature";

			// Native fs.watch is detached under fake timers; only tables.list stat polling fires.
			const listener = activeWatchFiles.get(tablesListPath)!;
			listener(
				{ mtimeMs: 200, ctimeMs: 200, size: 20 } as fs.Stats,
				{ mtimeMs: 100, ctimeMs: 100, size: 10 } as fs.Stats,
			);
			await vi.advanceTimersByTimeAsync(501);

			expect(provider.getGitBranch()).toBe("wsl-feature");
			expect(onBranchChange).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			expect(activeWatchFiles.size).toBe(0);
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
			if (originalDistro === undefined) {
				delete process.env.WSL_DISTRO_NAME;
			} else {
				process.env.WSL_DISTRO_NAME = originalDistro;
			}
			vi.useRealTimers();
		}
	});
});
