import { spawnSync } from "node:child_process";

// Each benchmark and its nested startup CLI own a process group on Unix.
export const detached = process.platform !== "win32";

/** @param {import("node:child_process").ChildProcessByStdio<null | import("node:stream").Writable, import("node:stream").Readable, import("node:stream").Readable>} child @param {NodeJS.Signals} signal */
export function terminate(child, signal) {
	if (child.pid === undefined || child.pid === 0) {
		return;
	}
	try {
		// The launcher may have exited while a descendant still holds its output pipes.
		if (detached) {
			process.kill(-child.pid, signal);
		} else {
			spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
				stdio: "ignore",
				windowsHide: true,
				timeout: 5_000,
			});
			child.kill("SIGKILL");
		}
	} catch (error) {
		if (!(error instanceof Error && "code" in error) || error.code !== "ESRCH") {
			throw error;
		}
	} finally {
		// taskkill cannot discover descendants of a launcher that has already exited.
		if (!detached) {
			child.stdout.destroy();
			child.stderr.destroy();
		}
	}
}
