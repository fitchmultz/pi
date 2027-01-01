import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files";
import { type ExecFileException, execFile, spawnSync } from "child_process";
import { existsSync, type FSWatcher, readFileSync, type Stats, unwatchFile, watchFile } from "fs";
import { dirname, join, resolve } from "path";
import { closeWatcher, FS_WATCH_RETRY_DELAY_MS, watchWithErrorHandler } from "../utils/fs-watch.ts";
import { isWSL } from "../utils/wsl.ts";
import { type GitPaths, readGitPaths } from "./git-head.ts";

export type { GitPaths } from "./git-head.ts";

/**
 * Find git metadata paths by walking up from cwd.
 * Handles both regular git repos (.git is a directory) and worktrees (.git is a file).
 */
export function findGitPaths(cwd: string): GitPaths | null {
	let dir = cwd;
	while (true) {
		const gitPath = join(dir, ".git");
		if (existsSync(gitPath)) {
			try {
				const paths = readGitPaths(dir);
				if (paths) return existsSync(paths.headPath) ? paths : null;
			} catch {
				return null;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** Ask git for the current branch. Returns null on detached HEAD or if git is unavailable. */
function resolveBranchWithGitSync(repoDir: string): string | null {
	const result = spawnSync("git", ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"], {
		cwd: repoDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	const branch = result.status === 0 ? result.stdout.trim() : "";
	return branch || null;
}

/** Ask git for the current branch asynchronously. Returns null on detached HEAD or if git is unavailable. */
function resolveBranchWithGitAsync(repoDir: string): Promise<string | null> {
	return new Promise((resolvePromise) => {
		execFile(
			"git",
			["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
			{
				cwd: repoDir,
				encoding: "utf8",
			},
			(error: ExecFileException | null, stdout: string) => {
				if (error) {
					resolvePromise(null);
					return;
				}
				const branch = stdout.trim();
				resolvePromise(branch || null);
			},
		);
	});
}

function isWindowsMountedRepoPath(repoDir: string): boolean {
	return /^\/mnt\/[a-z](?:\/|$)/i.test(repoDir);
}

function shouldPollGitHead(repoDir: string): boolean {
	return isWSL() && isWindowsMountedRepoPath(repoDir);
}

/**
 * Provides git branch and extension statuses - data not otherwise accessible to extensions.
 * Use ctx.getContextUsage() and ctx.model. For token stats, scan ctx.sessionManager.getEntries({ images: "defer" })
 * outside render(). Eager getEntries() and getBranch() can read media from disk on every redraw.
 */
export class FooterDataProvider {
	private cwd: string;
	private static readonly WATCH_DEBOUNCE_MS = 500;

	private extensionStatuses = new Map<string, string>();
	private cachedBranch: string | null | undefined = undefined;
	private gitPaths: GitPaths | null | undefined = undefined;
	private darwinWatcher: DarwinPathWatcher | null = null;
	private discoveredReftableTables = new Set<string>();
	private headWatcher: FSWatcher | null = null;
	private watchedFiles: Array<{ path: string; listener: (current: Stats, previous: Stats) => void }> = [];
	private reftableWatchers: FSWatcher[] = [];
	private branchChangeCallbacks = new Set<() => void>();
	private availableProviderCount = 0;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private gitWatcherRetryTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshInFlight = false;
	private refreshPending = false;
	private disposed = false;

	constructor(cwd: string) {
		this.cwd = cwd;
		this.gitPaths = findGitPaths(resolve(cwd));
		this.setupGitWatcher();
	}

	/** Current git branch, null if not in repo, "detached" if detached HEAD */
	getGitBranch(): string | null {
		if (this.cachedBranch === undefined) {
			this.cachedBranch = this.resolveGitBranchSync();
		}
		return this.cachedBranch;
	}

	/** Extension status texts set via ctx.ui.setStatus() */
	getExtensionStatuses(): ReadonlyMap<string, string> {
		return this.extensionStatuses;
	}

	/** Subscribe to git branch changes. Returns unsubscribe function. */
	onBranchChange(callback: () => void): () => void {
		this.branchChangeCallbacks.add(callback);
		return () => this.branchChangeCallbacks.delete(callback);
	}

	/** Internal: set extension status and return whether it changed */
	setExtensionStatus(key: string, text: string | undefined): boolean {
		if (this.extensionStatuses.get(key) === text) return false;
		if (text === undefined) {
			this.extensionStatuses.delete(key);
		} else {
			this.extensionStatuses.set(key, text);
		}
		return true;
	}

	/** Internal: clear extension statuses */
	clearExtensionStatuses(): void {
		this.extensionStatuses.clear();
	}

	/** Number of unique providers with available models (for footer display) */
	getAvailableProviderCount(): number {
		return this.availableProviderCount;
	}

	/** Internal: update available provider count */
	setAvailableProviderCount(count: number): void {
		this.availableProviderCount = count;
	}

	setCwd(cwd: string): void {
		if (this.cwd === cwd) {
			return;
		}

		this.cwd = cwd;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.clearGitWatchers();
		this.discoveredReftableTables.clear();
		this.cachedBranch = undefined;
		this.gitPaths = findGitPaths(resolve(cwd));
		this.setupGitWatcher();
		this.notifyBranchChange();
	}

	/** Internal: cleanup */
	dispose(): void {
		this.disposed = true;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.clearGitWatchers();
		this.discoveredReftableTables.clear();
		this.branchChangeCallbacks.clear();
	}

	private notifyBranchChange(): void {
		for (const cb of this.branchChangeCallbacks) cb();
	}

	private scheduleRefresh(): void {
		if (this.disposed || this.refreshTimer) return;
		if (this.refreshInFlight) {
			this.refreshPending = true;
			return;
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			void this.refreshGitBranchAsync();
		}, FooterDataProvider.WATCH_DEBOUNCE_MS);
	}

	private async refreshGitBranchAsync(): Promise<void> {
		if (this.disposed) return;
		if (this.refreshInFlight) {
			this.refreshPending = true;
			return;
		}

		this.refreshInFlight = true;
		const gitPaths = this.gitPaths;
		try {
			const nextBranch = await this.resolveGitBranchAsync();
			// setCwd() during the query: the answer is for the previous directory.
			if (this.disposed || this.gitPaths !== gitPaths) return;
			if (this.cachedBranch !== undefined && this.cachedBranch !== nextBranch) {
				this.cachedBranch = nextBranch;
				this.notifyBranchChange();
				return;
			}
			this.cachedBranch = nextBranch;
		} finally {
			this.refreshInFlight = false;
			if (this.refreshPending && !this.disposed) {
				this.refreshPending = false;
				this.scheduleRefresh();
			}
		}
	}

	private resolveGitBranchSync(): string | null {
		try {
			if (!this.gitPaths) return null;
			const content = readFileSync(this.gitPaths.headPath, "utf8").trim();
			if (content.startsWith("ref: refs/heads/")) {
				const branch = content.slice(16);
				return branch === ".invalid" ? (resolveBranchWithGitSync(this.gitPaths.repoDir) ?? "detached") : branch;
			}
			return "detached";
		} catch {
			return null;
		}
	}

	private async resolveGitBranchAsync(): Promise<string | null> {
		try {
			if (!this.gitPaths) return null;
			const content = readFileSync(this.gitPaths.headPath, "utf8").trim();
			if (content.startsWith("ref: refs/heads/")) {
				const branch = content.slice(16);
				return branch === ".invalid"
					? ((await resolveBranchWithGitAsync(this.gitPaths.repoDir)) ?? "detached")
					: branch;
			}
			return "detached";
		} catch {
			return null;
		}
	}

	private clearGitWatchers(): void {
		this.darwinWatcher?.close();
		this.darwinWatcher = null;
		closeWatcher(this.headWatcher);
		this.headWatcher = null;
		for (const { path, listener } of this.watchedFiles) {
			unwatchFile(path, listener);
		}
		this.watchedFiles.length = 0;
		for (const watcher of this.reftableWatchers) closeWatcher(watcher);
		this.reftableWatchers.length = 0;
		if (this.gitWatcherRetryTimer) {
			clearTimeout(this.gitWatcherRetryTimer);
			this.gitWatcherRetryTimer = null;
		}
	}

	private pollFile(filePath: string): void {
		const listener = (current: Stats, previous: Stats) => {
			if (
				current.mtimeMs !== previous.mtimeMs ||
				current.ctimeMs !== previous.ctimeMs ||
				current.size !== previous.size
			) {
				this.scheduleRefresh();
			}
		};
		watchFile(filePath, { interval: 1000, persistent: false }, listener);
		this.watchedFiles.push({ path: filePath, listener });
	}

	private scheduleGitWatcherRetry(): void {
		if (this.disposed || this.gitWatcherRetryTimer) {
			return;
		}

		this.gitWatcherRetryTimer = setTimeout(() => {
			this.gitWatcherRetryTimer = null;
			this.setupGitWatcher();
		}, FS_WATCH_RETRY_DELAY_MS).unref();
	}

	private handleGitWatcherError(): void {
		this.clearGitWatchers();
		this.scheduleGitWatcherRetry();
	}

	private getDarwinWatchPaths(): string[] {
		if (!this.gitPaths) return [];
		const headPath = this.gitPaths.headPath;
		const gitDir = dirname(headPath);
		const commonGitDir = this.gitPaths.commonGitDir;
		for (const dir of gitDir === commonGitDir ? [gitDir] : [commonGitDir, gitDir]) {
			const reftableDir = join(dir, "reftable");
			if (existsSync(reftableDir)) {
				this.discoveredReftableTables.add(join(reftableDir, "tables.list"));
			}
		}
		return [headPath, ...this.discoveredReftableTables];
	}

	private handleDarwinWatchChange(paths: readonly string[], uncertain: ReadonlySet<string>): void {
		if (this.disposed || !this.darwinWatcher) return;
		if (!paths.some((path) => !uncertain.has(path))) return;
		try {
			this.darwinWatcher.sync(this.getDarwinWatchPaths());
		} catch {
			this.handleGitWatcherError();
		}
		this.scheduleRefresh();
	}

	private setupDarwinGitWatcher(): boolean {
		const watcher = new DarwinPathWatcher(
			(paths, uncertain) => this.handleDarwinWatchChange(paths, uncertain),
			() => this.handleGitWatcherError(),
		);
		try {
			watcher.sync(this.getDarwinWatchPaths());
		} catch {
			watcher.close();
			return false;
		}
		this.darwinWatcher = watcher;
		return true;
	}

	private setupFsWatchers(pollGitHead: boolean): void {
		if (!this.gitPaths) return;

		const gitDir = dirname(this.gitPaths.headPath);
		const commonGitDir = this.gitPaths.commonGitDir;

		// Watch the directory containing HEAD, not HEAD itself.
		// Git uses atomic writes (write temp, rename over HEAD), which changes the inode.
		// fs.watch on a file stops working after the inode changes.
		this.headWatcher = watchWithErrorHandler(
			gitDir,
			(_eventType, filename) => {
				if (!filename || filename === "HEAD") {
					this.scheduleRefresh();
				}
			},
			() => this.handleGitWatcherError(),
		);
		this.headWatcher?.unref();
		if (pollGitHead) {
			this.pollFile(this.gitPaths.headPath);
		}
		if (!this.headWatcher && !pollGitHead) {
			return;
		}

		// Git replaces tables.list atomically. Watch its directory, including the separate
		// reftable stack that stores HEAD for a linked worktree. On WSL /mnt mounts where
		// inotify events are not delivered, retain stat polling on tables.list.
		for (const dir of gitDir === commonGitDir ? [gitDir] : [commonGitDir, gitDir]) {
			const reftableDir = join(dir, "reftable");
			if (!existsSync(reftableDir)) continue;
			const watcher = watchWithErrorHandler(
				reftableDir,
				() => this.scheduleRefresh(),
				() => this.handleGitWatcherError(),
			);
			if (watcher) {
				watcher.unref();
				this.reftableWatchers.push(watcher);
			} else if (!pollGitHead) {
				return;
			}
			if (pollGitHead) {
				this.pollFile(join(reftableDir, "tables.list"));
			}
		}

		// Catch changes missed while native watchers and polling baselines are starting.
		this.scheduleRefresh();
	}

	private setupGitWatcher(): void {
		this.clearGitWatchers();
		if (!this.gitPaths) return;

		const pollGitHead = shouldPollGitHead(this.gitPaths.repoDir);
		if (!pollGitHead && DARWIN_PATH_WATCH_AVAILABLE && this.setupDarwinGitWatcher()) {
			// Catch changes missed while native watchers are starting.
			this.scheduleRefresh();
			return;
		}

		this.setupFsWatchers(pollGitHead);
	}
}

/** Read-only view for extensions - excludes setExtensionStatus, setAvailableProviderCount and dispose */
export type ReadonlyFooterDataProvider = Pick<
	FooterDataProvider,
	"getGitBranch" | "getExtensionStatuses" | "getAvailableProviderCount" | "onBranchChange"
>;
