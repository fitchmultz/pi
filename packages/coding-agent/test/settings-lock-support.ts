import { resolveSettingsDestination, tryAcquireSettingsLock } from "../src/core/settings-file-lock.ts";

export function holdSettingsLock(path: string): () => void {
	const lock = tryAcquireSettingsLock(resolveSettingsDestination(path));
	if (lock.kind === "locked") {
		throw lock.error;
	}
	return lock.release;
}
