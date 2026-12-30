import { type FSWatcher, type WatchListener, type WatchOptionsWithStringEncoding, watch } from "node:fs";

export const FS_WATCH_RETRY_DELAY_MS = 5000;

let processExiting = false;

/** Only call on a path that will terminate the process, never for runtime or session disposal alone. */
export function beginProcessExit(): void {
	processExiting = true;
}

export function isProcessExiting(): boolean {
	return processExiting;
}

function ignoreWatcherError(): void {}

export function closeWatcher(watcher: FSWatcher | null | undefined): void {
	if (!watcher) {
		return;
	}

	try {
		if (process.platform === "darwin" && isProcessExiting()) {
			// Closing synchronously rebuilds the shared FSEventStream. Let process exit reclaim it instead.
			watcher.removeAllListeners();
			watcher.on("error", ignoreWatcherError);
			watcher.unref();
			return;
		}
		watcher.close();
	} catch {
		// Ignore watcher close errors
	}
}

export function watchWithErrorHandler(
	path: string,
	listener: WatchListener<string>,
	onError: (error: unknown) => void,
	options?: WatchOptionsWithStringEncoding,
): FSWatcher | null {
	try {
		const watcher = options ? watch(path, options, listener) : watch(path, listener);
		watcher.on("error", onError);
		return watcher;
	} catch (error) {
		onError(error);
		return null;
	}
}
