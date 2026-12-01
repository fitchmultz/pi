import { existsSync, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { closeWatcher, watchWithErrorHandler } from "../../utils/fs-watch.ts";
import { type BackgroundCommandJob, backgroundCommandControlDirectory } from "./jobs.ts";

// File events are the normal path. While work is outstanding, check also for workers that die
// without writing state and for missed events. Match half of the delivery lease's stale period.
const RECOVERY_MS = 5_000;

/** Watch durable job creation and state changes without polling an idle session. */
export class BackgroundCommandWatch {
	private readonly watchers = new Map<string, FSWatcher>();
	private recovery?: NodeJS.Timeout;
	private root: string;
	private changed: () => void;

	constructor(root: string, changed: () => void) {
		this.root = root;
		this.changed = changed;
	}

	watchStorage(): Set<string> {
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
		while (missing.length) {
			const child = missing.pop()!;
			const isParent = directory === parent;
			this.watch(directory, (name) => name === child || (isParent && name === `${child}.lock`));
			const next = join(directory, child);
			if (!existsSync(next)) return new Set([directory]);
			directory = next;
		}
		this.watch(this.root, (name) => /^[a-f0-9-]{36}$/.test(name));
		return new Set([parent, this.root]);
	}

	watchJobs(paths: Set<string>, jobs: BackgroundCommandJob[], outstanding: boolean): void {
		for (const job of jobs) {
			const control = backgroundCommandControlDirectory(join(this.root, job.id));
			paths.add(control);
			// The first watch is installed after the job snapshot, so reread in case it changed between them.
			if (this.watch(control, (name) => name === "state.json" || name === "job.json")) this.changed();
		}
		for (const [path, watcher] of this.watchers) {
			if (paths.has(path)) continue;
			closeWatcher(watcher);
			this.watchers.delete(path);
		}
		if (outstanding) this.recovery ??= setInterval(this.changed, RECOVERY_MS).unref();
		else if (this.recovery) {
			clearInterval(this.recovery);
			this.recovery = undefined;
		}
	}

	close(): void {
		clearInterval(this.recovery);
		for (const watcher of this.watchers.values()) closeWatcher(watcher);
		this.watchers.clear();
	}

	private watch(path: string, matches: (name: string) => boolean): boolean {
		if (this.watchers.has(path)) return false;
		const watcher = watchWithErrorHandler(
			path,
			(_event, name) => {
				if (!name || matches(name)) this.changed();
			},
			() => {
				const failed = this.watchers.get(path);
				if (!failed) return; // A synchronous open failure needs no cleanup.
				closeWatcher(failed);
				this.watchers.delete(path);
				this.changed();
			},
		);
		if (!watcher) return false;
		watcher.unref();
		this.watchers.set(path, watcher);
		return true;
	}
}
