import {
	type ChildProcess,
	type ChildProcessByStdio,
	spawn as nodeSpawn,
	spawnSync as nodeSpawnSync,
	type SpawnOptions,
	type SpawnOptionsWithStdioTuple,
	type SpawnSyncOptionsWithStringEncoding,
	type SpawnSyncReturns,
	type StdioNull,
	type StdioPipe,
} from "node:child_process";
import type { Readable } from "node:stream";
import crossSpawn from "cross-spawn";

const EXIT_STDIO_GRACE_MS = 100;

export function spawnProcess(
	command: string,
	args: string[],
	options: SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>,
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess;
export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess {
	return process.platform === "win32" ? crossSpawn(command, args, options) : nodeSpawn(command, args, options);
}

export function spawnProcessSync(
	command: string,
	args: string[],
	options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
	return process.platform === "win32"
		? crossSpawn.sync(command, args, options)
		: nodeSpawnSync(command, args, options);
}

/**
 * Wait for a child process to terminate without hanging on inherited stdio handles.
 *
 * A short-lived child can `exit` while a detached descendant keeps its stdout/stderr
 * pipe open. We must not resolve and destroy the streams on a fixed deadline measured
 * from `exit`, or output still being written past that deadline is silently lost
 * (earendil-works/pi#5303). Instead, after `exit` we wait for the pipes to fall idle:
 * the grace timer is re-armed on every chunk, so an actively writing descendant keeps
 * us reading, while a quiet inherited handle (e.g. a Windows daemonized descendant
 * that never lets `close` fire) still releases us after the grace elapses.
 *
 * A caller that pauses the pipes until its own consumer catches up passes `outputIsBackedUp`.
 * While it returns true the pipes are quiet without being idle, so the grace timer is re-armed.
 *
 * `commandExit` resolves with the command's exit code when a wrapper reports that the command
 * exited while the spawned child stays alive to reap it and wait for shutdown.
 */
export function waitForChildProcess(
	child: ChildProcess,
	outputIsBackedUp?: () => boolean,
	interrupted?: AbortSignal,
	commandExit?: Promise<number>,
): Promise<number | null> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let exited = false;
		let exitCode: number | null = null;
		let postExitTimer: NodeJS.Timeout | undefined;
		let postExitCheck: NodeJS.Immediate | undefined;
		let interruptTimer: NodeJS.Timeout | undefined;
		let wasInterrupted = interrupted?.aborted === true;
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;

		const cleanup = () => {
			if (postExitTimer) {
				clearTimeout(postExitTimer);
				postExitTimer = undefined;
			}
			if (postExitCheck) {
				clearImmediate(postExitCheck);
				postExitCheck = undefined;
			}
			if (interruptTimer) {
				clearTimeout(interruptTimer);
				interruptTimer = undefined;
			}
			interrupted?.removeEventListener("abort", onInterrupt);
			child.removeListener("error", onError);
			child.removeListener("exit", onExit);
			child.removeListener("close", onClose);
			child.stdout?.removeListener("end", onStdoutEnd);
			child.stderr?.removeListener("end", onStderrEnd);
			child.stdout?.removeListener("data", onData);
			child.stderr?.removeListener("data", onData);
		};

		const finalize = (code: number | null) => {
			if (settled) return;
			settled = true;
			cleanup();
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolve(code);
		};

		const maybeFinalizeAfterExit = () => {
			if (!exited || settled) return;
			if (stdoutEnded && stderrEnded) {
				finalize(exitCode);
			}
		};

		const armIdleTimer = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			if (postExitCheck) {
				clearImmediate(postExitCheck);
				postExitCheck = undefined;
			}
			postExitTimer = setTimeout(() => {
				postExitTimer = undefined;
				// `setTimeout` runs in libuv's timers phase before I/O polling. Defer to `check` so
				// bytes queued in the OS pipe during an event-loop stall fire `data` and re-arm first.
				postExitCheck = setImmediate(() => {
					postExitCheck = undefined;
					if (outputIsBackedUp?.()) armIdleTimer();
					else finalize(exitCode);
				});
			}, EXIT_STDIO_GRACE_MS);
		};

		// Escaped descendants outside the command's process group can keep writing after a timeout or
		// abort. Once the shell exits, bound the remaining drain by wall clock instead of letting
		// output reset the idle grace forever.
		const armInterruptTimer = () => {
			if (!exited || settled || !wasInterrupted || interruptTimer) return;
			interruptTimer = setTimeout(() => {
				interruptTimer = undefined;
				finalize(exitCode);
			}, EXIT_STDIO_GRACE_MS);
		};

		const onInterrupt = () => {
			wasInterrupted = true;
			armInterruptTimer();
		};

		const onData = () => {
			// Output is still arriving after exit; defer finalizing so we don't
			// destroy the stream mid-write and truncate the tail.
			if (exited && !settled) armIdleTimer();
		};

		const onStdoutEnd = () => {
			stdoutEnded = true;
			maybeFinalizeAfterExit();
		};

		const onStderrEnd = () => {
			stderrEnded = true;
			maybeFinalizeAfterExit();
		};

		const onError = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		const onExit = (code: number | null) => {
			if (settled || exited) return;
			exited = true;
			exitCode = code;
			maybeFinalizeAfterExit();
			if (!settled) {
				armIdleTimer();
				armInterruptTimer();
			}
		};

		const onClose = (code: number | null) => {
			finalize(exited ? exitCode : code);
		};

		child.stdout?.once("end", onStdoutEnd);
		child.stderr?.once("end", onStderrEnd);
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.once("error", onError);
		child.once("exit", onExit);
		child.once("close", onClose);
		if (commandExit !== undefined) {
			void commandExit.then(onExit, () => undefined);
		}
		if (wasInterrupted) {
			armInterruptTimer();
		} else {
			interrupted?.addEventListener("abort", onInterrupt, { once: true });
		}
	});
}
