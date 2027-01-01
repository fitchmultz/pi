import { type BigIntStats, existsSync, type FSWatcher, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files";
import { closeWatcher, watchWithErrorHandler } from "../../utils/fs-watch.ts";
import { type BackgroundCommandJob, backgroundCommandControlDirectory } from "./jobs.ts";

// Check for missed events and workers that die without writing state, and retry unavailable watches.
// Match half of the delivery lease's stale period.
const RECOVERY_MS = 5_000;

function directoryIdentity(path: string): BigIntStats | undefined {
	try {
		return statSync(path, { bigint: true, throwIfNoEntry: false });
	} catch {
		// The watch's own error handler handles inaccessible directories.
		return undefined;
	}
}

/** Watch durable job creation and state changes, polling only for recovery. */
export class BackgroundCommandWatch {
	private readonly watchers = new Map<string, FSWatcher>();
	private readonly unavailable = new Set<string>();
	private darwinPaths?: Set<string>;
	private darwinWatcher?: DarwinPathWatcher;
	private recovery?: NodeJS.Timeout;
	private rootScanPending = false;
	private readonly root: string;
	private readonly changed: () => void;

	constructor(root: string, changed: () => void) {
		this.root = root;
		this.changed = changed;
		if (DARWIN_PATH_WATCH_AVAILABLE) {
			this.darwinPaths = new Set();
		}
	}

	watchStorage(): Set<string> {
		if (this.darwinPaths !== undefined) {
			this.syncDarwin(this.darwinPaths);
			return this.darwinPaths;
		}
		const parent = dirname(this.root);
		let directory = parent;
		let child = basename(this.root);
		// Walk to the first existing ancestor, then watch before checking for the next directory.
		// A different process can create both the storage directories and the first job at once.
		const missing = [child];
		while (!existsSync(directory)) {
			child = basename(directory);
			missing.push(child);
			directory = dirname(directory);
		}
		while (missing.length > 0) {
			const segment = missing.pop();
			if (segment === undefined) {
				break;
			}
			const isParent = directory === parent;
			const attached = this.watch(directory, (name) => name === segment || (isParent && name === `${segment}.lock`));
			const next = join(directory, segment);
			if (!existsSync(next)) {
				// Cover creation during attachment once, then rely on the healthy ancestor.
				if (attached) {
					this.rootScanPending = true;
					this.recovery?.refresh();
				}
				return new Set([directory]);
			}
			directory = next;
		}
		// The caller scans immediately, but FSEvents may still be attaching. Give every new
		// root watch a full recovery interval, even if the ancestor tick was about to fire.
		if (this.watch(this.root, (name) => /^[a-f0-9-]{36}$/.test(name))) {
			this.rootScanPending = true;
			this.recovery?.refresh();
		}
		return new Set([parent, this.root]);
	}

	watchJobs(paths: Set<string>, jobs: BackgroundCommandJob[], outstanding: boolean): void {
		if (this.darwinPaths !== undefined) {
			this.watchDarwinJobs(paths, jobs, outstanding);
			this.updateRecovery(outstanding || this.darwinWatcher === undefined);
			return;
		}
		for (const job of jobs) {
			const control = backgroundCommandControlDirectory(join(this.root, job.id));
			paths.add(control);
			// The first watch is installed after the job snapshot, so reread in case it changed between them.
			if (this.watch(control, (name) => name === "state.json" || name === "job.json")) {
				this.changed();
			}
		}
		this.pruneWatchers(paths);
		this.updateRecovery(outstanding);
	}

	close(): void {
		this.darwinWatcher?.close();
		this.darwinWatcher = undefined;
		this.darwinPaths?.clear();
		clearInterval(this.recovery);
		this.recovery = undefined;
		this.rootScanPending = false;
		for (const watcher of this.watchers.values()) {
			closeWatcher(watcher);
		}
		this.watchers.clear();
		this.unavailable.clear();
	}

	private syncDarwin(paths: Set<string>): void {
		const rearming = this.darwinWatcher === undefined && paths.size > 0;
		this.darwinWatcher ??= new DarwinPathWatcher(
			(changed, uncertain) => {
				// Creating a sibling can signal a missing edge. Only lasting changes matter for job delivery.
				if (changed.some((path) => !uncertain.has(path))) {
					this.changed();
				}
			},
			() => {
				this.darwinWatcher = undefined;
				this.changed();
			},
		);
		try {
			// Only this session's job-ID directory needs direct-entry notifications.
			this.darwinWatcher.sync(paths, [this.root]);
		} catch {
			this.darwinWatcher.close();
			this.darwinWatcher = undefined;
			return;
		}
		if (rearming) {
			// The remembered paths did not change, but the files may have while unwatched.
			this.changed();
		}
	}

	private watchDarwinJobs(paths: Set<string>, jobs: BackgroundCommandJob[], outstanding: boolean): void {
		const next = new Set<string>();
		if (outstanding) {
			next.add(`${this.root}.lock`);
		}
		for (const job of jobs) {
			const directory = join(this.root, job.id);
			next.add(join(directory, "job.json"));
			next.add(join(backgroundCommandControlDirectory(directory), "state.json"));
		}
		let added = false;
		for (const path of next) {
			if (!paths.has(path)) {
				added = true;
				break;
			}
		}
		if (added || next.size !== paths.size) {
			this.darwinPaths = next;
			if (this.darwinWatcher !== undefined) {
				this.syncDarwin(next);
				// New file watches were installed after the job snapshot. Cover changes in that gap.
				if (added) {
					this.changed();
				}
			}
		}
	}

	private pruneWatchers(paths: Set<string>): void {
		for (const [path, watcher] of this.watchers) {
			if (paths.has(path)) {
				continue;
			}
			closeWatcher(watcher);
			this.watchers.delete(path);
		}
		for (const path of this.unavailable) {
			if (!paths.has(path)) {
				this.unavailable.delete(path);
			}
		}
	}

	private updateRecovery(outstanding: boolean): void {
		if (outstanding || this.unavailable.size > 0 || this.rootScanPending) {
			this.recovery ??= setInterval(() => {
				if (this.unavailable.size === 0) {
					this.rootScanPending = false;
				}
				this.changed();
			}, RECOVERY_MS).unref();
		} else if (this.recovery) {
			clearInterval(this.recovery);
			this.recovery = undefined;
		}
	}

	private watch(path: string, matches: (name: string) => boolean): boolean {
		if (this.watchers.has(path)) {
			return false;
		}
		const identity = directoryIdentity(path);
		const watcher: FSWatcher | null = watchWithErrorHandler(
			path,
			(event, name) => {
				if (this.watchers.get(path) !== watcher) {
					return;
				}
				// Trust an explicit self-rename even if Linux has already recycled the inode.
				// macOS also reports a change on initial attachment, so verify that case.
				const self = name === basename(path);
				if (name === null || name === "" || self) {
					const current = self && event === "rename" ? undefined : directoryIdentity(path);
					if (!current || current.dev !== identity?.dev || current.ino !== identity.ino) {
						this.watchers.delete(path);
						closeWatcher(watcher);
						this.changed();
						return;
					}
				}
				if (name === null || name === "" || matches(name)) {
					this.changed();
				}
			},
			(error) => {
				const disappeared =
					error instanceof Error && "code" in error && error.code === "ENOENT" && !existsSync(path);
				if (disappeared) {
					this.unavailable.delete(path);
				} else {
					this.unavailable.add(path);
				}
				const failed = this.watchers.get(path);
				// A disappeared directory needs a new ancestor watch.
				if (!failed && !disappeared) {
					return;
				}
				closeWatcher(failed);
				this.watchers.delete(path);
				this.changed();
			},
		);
		if (!watcher) {
			return false;
		}
		watcher.unref();
		this.watchers.set(path, watcher);
		this.unavailable.delete(path);
		return true;
	}
}
