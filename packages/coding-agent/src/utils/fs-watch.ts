import { type FSWatcher, type WatchListener, type WatchOptionsWithStringEncoding, watch } from "node:fs";

export const FS_WATCH_RETRY_DELAY_MS = 5000;

export function closeWatcher(watcher: FSWatcher | null | undefined): void {
	if (!watcher) {
		return;
	}

	try {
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
