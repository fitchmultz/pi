import { addAbortListener } from "node:events";
import { DEFAULT_SEARCH_TIMEOUT_SECONDS } from "@earendil-works/pi-durable/tools/search-bounds";
import {
	killProcessGroupAfterExit,
	killProcessTree,
	releaseOwnedProcessGroup,
	trackDetachedChildPid,
	untrackDetachedChildPid,
	watchOwnedProcessGroup,
} from "../../utils/shell.ts";
import { spawnSearchTool } from "../../utils/tools-manager.ts";

const MAX_STDERR_BYTES = 64 * 1024;
const INTERRUPT_SETTLE_MS = 250;
const MAX_TIMER_MS = 2_147_483_647;

export class SearchTimeoutError extends Error {}

export function resolveSearchToolTimeout(seconds = DEFAULT_SEARCH_TIMEOUT_SECONDS): number {
	const ms = seconds * 1000;
	if (!Number.isFinite(ms) || ms <= 0) {
		throw new Error("Invalid timeout: must be a finite positive number of seconds");
	}
	if (ms > MAX_TIMER_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMER_MS / 1000} seconds`);
	}
	return seconds;
}

/** One timer for the whole search, including successive listing and matching passes. */
export function startSearchExecution(timeoutSeconds: number, callerSignal: AbortSignal | undefined): SearchExecution {
	const deadline = performance.now() + timeoutSeconds * 1000;
	const timeout = new AbortController();
	const signal = callerSignal === undefined ? timeout.signal : AbortSignal.any([callerSignal, timeout.signal]);
	let timer: NodeJS.Timeout | undefined;
	let stoppedEarly = false;
	const schedule = () => {
		const remaining = deadline - performance.now();
		if (remaining <= 0) {
			timeout.abort();
		} else {
			timer = setTimeout(schedule, Math.min(MAX_TIMER_MS, Math.ceil(remaining)));
		}
	};
	schedule();
	const check = () => {
		if (callerSignal?.aborted === true) {
			throw new Error("Operation aborted");
		}
		if (stoppedEarly) {
			return;
		}
		if (performance.now() >= deadline) {
			timeout.abort();
		}
		if (timeout.signal.aborted) {
			throw new SearchTimeoutError();
		}
	};
	const close = () => clearTimeout(timer);
	return {
		signal,
		check,
		close,
		stopEarly: () => {
			stoppedEarly = true;
			close();
		},
	};
}

export interface SearchExecution {
	signal: AbortSignal;
	check: () => void;
	close: () => void;
	stopEarly: () => void;
}
type SearchChild = NonNullable<Awaited<ReturnType<typeof spawnSearchTool>>>;
type SearchExit = { code: number | null; stderr: string; error: Error | undefined };
interface SearchProcess {
	stdout: SearchChild["stdout"];
	settled: Promise<SearchExit>;
	terminate: () => void;
}

function watchSearchProcess(child: SearchChild, signal: AbortSignal) {
	const pid = child.pid;
	if (pid !== undefined) {
		if (process.platform === "win32") {
			trackDetachedChildPid(pid);
		} else {
			watchOwnedProcessGroup(pid);
		}
	}
	let released = false;
	const release = () => {
		if (pid === undefined || released) {
			return;
		}
		released = true;
		if (process.platform === "win32") {
			untrackDetachedChildPid(pid);
		} else {
			releaseOwnedProcessGroup(pid);
		}
	};
	let leaderExited = false;
	let terminated = false;
	let finished = false;
	let fallback: NodeJS.Timeout | undefined;
	let stderr = "";
	let stderrRemaining = MAX_STDERR_BYTES;
	let error: Error | undefined;
	const { promise: settled, resolve } = Promise.withResolvers<SearchExit>();
	const finish = (code: number | null) => {
		if (finished) {
			return;
		}
		finished = true;
		clearTimeout(fallback);
		signal.removeEventListener("abort", terminate);
		if (process.platform !== "win32") {
			release();
		}
		resolve({ code, stderr, error });
	};
	const terminate = () => {
		if (terminated || finished) {
			return;
		}
		terminated = true;
		if (pid !== undefined && !leaderExited && child.exitCode === null && child.signalCode === null) {
			killProcessTree(pid);
		}
		child.stdout.destroy();
		child.stderr.destroy();
		fallback = setTimeout(() => {
			// The OS may not reap a child blocked in I/O immediately after SIGKILL.
			child.unref();
			finish(null);
		}, INTERRUPT_SETTLE_MS);
	};
	child.once("exit", () => {
		leaderExited = true;
		if (pid !== undefined) {
			killProcessGroupAfterExit(pid);
		}
		release();
	});
	child.on("error", (failure) => {
		error = failure;
		terminate();
	});
	child.once("close", (code) => {
		release();
		finish(code);
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		if (stderrRemaining === 0) {
			return;
		}
		const bytes = Buffer.byteLength(chunk);
		if (bytes <= stderrRemaining) {
			stderr += chunk;
			stderrRemaining -= bytes;
		} else {
			// Streaming TextDecoder omits an incomplete final code point instead of replacing it with U+FFFD.
			stderr += new TextDecoder().decode(Buffer.from(chunk).subarray(0, stderrRemaining), { stream: true });
			stderrRemaining = 0;
		}
	});
	if (signal.aborted) {
		terminate();
	} else {
		signal.addEventListener("abort", terminate, { once: true });
	}
	return { stdout: child.stdout, settled, terminate };
}

export async function launchSearchProcess(
	tool: "rg" | "fd",
	args: string[],
	cwd: string | undefined,
	execution: SearchExecution,
): Promise<SearchProcess | undefined> {
	execution.check();
	const { signal } = execution;
	const stopped = Promise.withResolvers<never>();
	using _listener = addAbortListener(signal, () => {
		try {
			execution.check();
		} catch (error) {
			stopped.reject(error);
		}
	});
	const launched = spawnSearchTool(tool, args, signal, cwd).then((child) => {
		return child === undefined ? undefined : watchSearchProcess(child, signal);
	});
	// Tool discovery/download is asynchronous; if it runs past the deadline it must not start a search.
	return await Promise.race([launched, stopped.promise]);
}
