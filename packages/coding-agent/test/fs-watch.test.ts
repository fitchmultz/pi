// vitest: isolated (marks the process as exiting for the lifetime of the module)
import { watch } from "node:fs";
import { expect, it, vi } from "vitest";
import { beginProcessExit, closeWatcher, isProcessExiting } from "../src/utils/fs-watch.ts";

it("abandons only Darwin watchers during process exit, ignoring late errors", () => {
	const originalPlatform = process.platform;
	const verify = (platform: NodeJS.Platform, abandon: boolean) => {
		const watcher = watch(import.meta.filename);
		const close = vi.spyOn(watcher, "close");
		const unref = vi.spyOn(watcher, "unref");
		const onChange = vi.fn<() => void>();
		const onError = vi.fn<() => void>();
		watcher.on("change", onChange);
		watcher.on("error", onError);
		Object.defineProperty(process, "platform", { value: platform });

		try {
			closeWatcher(watcher);
			expect(close).toHaveBeenCalledTimes(abandon ? 0 : 1);
			expect(unref).toHaveBeenCalledTimes(abandon ? 1 : 0);
			watcher.emit("change");
			watcher.emit("error", new Error("late FSEvents error"));
			expect(onChange).toHaveBeenCalledTimes(abandon ? 0 : 1);
			expect(onError).toHaveBeenCalledTimes(abandon ? 0 : 1);
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform });
			close.mockRestore();
			unref.mockRestore();
			watcher.close();
		}
	};
	expect(isProcessExiting()).toBe(false);
	verify("darwin", false);
	beginProcessExit();
	expect(isProcessExiting()).toBe(true);
	verify("linux", false);
	verify("darwin", true);
});
