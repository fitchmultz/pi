import { type ChildProcess, execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	cacheShellConfig,
	ensureOwnedProcessGroupWatchdog,
	getShellConfig,
	getShellEnv,
	killProcessTree,
	type OwnedProcessGroupLauncher,
	releaseOwnedProcessGroup,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
	trackDetachedChildPid,
	untrackDetachedChildPid,
	watchOwnedProcessGroup,
} from "../../utils/shell.ts";
import { getTermuxBash } from "../../utils/termux.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
/**
 * How far the local shell reads ahead of a consumer that writes output to a file: while the promises
 * `onData` returned for this many bytes are pending, the shell does not read from the command.
 * Durable's shell spill buffers the same amount (`SPILL_HIGH_WATER_MARK`); docs/performance.md records
 * the measurement.
 */
const MAX_PENDING_OUTPUT_BYTES = 1024 * 1024;
const EXIT_GROUP_STOP_MS = 5;
const EXIT_GROUP_STOP_CEILING_MS = 500;
const EXIT_GROUP_PS_TIMEOUT_MS = 200;
const execFileAsync = promisify(execFile);

const POSIX_SENTINEL_SCRIPT = `trap "" INT HUP TERM PIPE; printf 'r\\n' >&3; IFS= read -r line <&3 || sleep 2; kill -KILL 0`;
const SHELL_NOT_FOUND_MARKER = "PI_SHELL_ENOENT";
const SHELL_NOT_EXECUTABLE_MARKER = "PI_SHELL_EACCES";

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function getPosixWrapperShell(): { shell: string; args: string[]; path: string } {
	if (process.platform === "android") {
		const shell = getTermuxBash();
		return { shell, args: ["--posix"], path: dirname(shell) };
	}
	return { shell: "/bin/sh", args: [], path: "/bin:/usr/bin" };
}

function posixLifecycleWrapper(wrapperShell: { shell: string; args: string[]; path: string }): string {
	const sentinelShell = [wrapperShell.shell, ...wrapperShell.args].map(shellQuote).join(" ");
	return `case "$0" in
*/*)
	if [ ! -e "$0" ]; then printf '${SHELL_NOT_FOUND_MARKER}\\n' >&3; exit 127; fi
	if [ -d "$0" ] || [ ! -x "$0" ]; then printf '${SHELL_NOT_EXECUTABLE_MARKER}\\n' >&3; exit 126; fi
	;;
*)
	command -v -- "$0" >/dev/null 2>&1 || { printf '${SHELL_NOT_FOUND_MARKER}\\n' >&3; exit 127; }
	;;
esac
( PATH=${shellQuote(wrapperShell.path)} ${sentinelShell} -c ${shellQuote(POSIX_SENTINEL_SCRIPT)} pi-sentinel </dev/null >/dev/null 2>&1 3<&3 & ) &
wait $! || :
exec 3<&-
exec "$0" "$@"`;
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) {
		return undefined;
	}
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code. Report signal terminations as 128 + signal number;
	 * a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			/**
			 * Receives each output chunk in order. A consumer that stores a chunk asynchronously returns
			 * a promise that settles once the chunk is stored and rejects if storing fails; pi returns one
			 * for each chunk it writes to a full-output file. An implementation may ignore it; one that
			 * can pause its source can use it to limit the output waiting to be stored.
			 */
			onData: (data: Buffer) => void | Promise<void>;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null }>;
}

/**
 * Timeout of the local shell backend. Its message keeps the `timeout:<seconds>` form custom operations throw.
 * `shellExit` is set when the shell itself exited before the deadline, so the tool was only still waiting
 * because background processes kept writing to the inherited stdout/stderr pipes (#11613).
 */
export class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
		super(`timeout:${String(timeout)}`);
		this.shellExit = shellExit;
	}
}

type ShellOptions = Parameters<BashOperations["exec"]>[2];

function assertRunning(signal: AbortSignal | undefined): void {
	if (signal?.aborted === true) {
		throw new Error("aborted");
	}
}

function hasPid(child: ChildProcess): child is ChildProcess & { pid: number } {
	return child.pid !== undefined && child.pid > 0;
}

function buildShellSpawn(shellConfig: ShellConfig, command: string, launcher?: OwnedProcessGroupLauncher) {
	const targetArgs =
		(shellConfig.commandTransport ?? "argv") === "argv" ? [...shellConfig.args, command] : shellConfig.args;
	if (process.platform === "win32") {
		return { program: shellConfig.shell, args: targetArgs, launcher: undefined };
	}
	const wrapperShell = launcher ?? getPosixWrapperShell();
	return {
		program: wrapperShell.shell,
		args: [...wrapperShell.args, "-c", posixLifecycleWrapper(wrapperShell), shellConfig.shell, ...targetArgs],
		launcher: wrapperShell,
	};
}

class ShellLifecycle {
	private text = "";
	private pinned = false;
	private closed = false;
	private readyResolved = false;
	readonly socket: Socket | undefined;
	private readonly onPinned: () => void;
	private readonly ready = Promise.withResolvers<undefined>();

	constructor(socket: Socket | undefined, onPinned: () => void) {
		this.socket = socket;
		this.onPinned = onPinned;
		if (!socket) {
			this.resolveReady();
			return;
		}
		socket.on("data", (chunk: Buffer) => {
			this.text += chunk.toString("utf8");
			if (!this.pinned && this.text.includes("r\n")) {
				this.pinned = true;
				this.onPinned();
				this.resolveReady();
			}
			if (this.shellError !== undefined) {
				this.resolveReady();
			}
		});
		socket.once("end", () => {
			this.closed = true;
			this.resolveReady();
		});
		socket.once("close", () => {
			this.closed = true;
			this.resolveReady();
		});
		socket.once("error", () => {
			this.closed = true;
			this.resolveReady();
		});
	}

	get ended(): boolean {
		return this.closed;
	}

	requestKill(): void {
		if (this.socket?.writable === true) {
			this.socket.write("k\n");
		}
	}

	async rejectMissingShell(shellPath: string): Promise<void> {
		await this.ready.promise;
		const error = this.shellError;
		if (error === "EACCES") {
			throw Object.assign(new Error(`EACCES: shell is not executable: ${shellPath}`), { code: "EACCES" });
		}
		if (error === "ENOENT") {
			throw Object.assign(new Error(`ENOENT: shell not found: ${shellPath}`), { code: "ENOENT" });
		}
	}

	private get shellError(): "ENOENT" | "EACCES" | undefined {
		if (this.text.includes(SHELL_NOT_EXECUTABLE_MARKER)) {
			return "EACCES";
		}
		if (this.text.includes(SHELL_NOT_FOUND_MARKER)) {
			return "ENOENT";
		}
		return undefined;
	}

	private resolveReady(): void {
		if (this.readyResolved) {
			return;
		}
		this.readyResolved = true;
		this.ready.resolve(undefined);
	}
}

function launchShell(
	shellConfig: ShellConfig,
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv | undefined,
	launcher?: OwnedProcessGroupLauncher,
) {
	const { program, args, launcher: ownedGroupLauncher } = buildShellSpawn(shellConfig, command, launcher);
	const commandFromStdin = shellConfig.commandTransport === "stdin";
	const shellEnv = env ?? getShellEnv();
	const stdio: ("ignore" | "pipe")[] = [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"];
	if (ownedGroupLauncher) {
		stdio.push("pipe");
	}
	const child = spawn(program, args, {
		cwd,
		detached: process.platform !== "win32",
		env: shellConfig.commandTransport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
		stdio,
		windowsHide: true,
	});
	// The shell runs during stdin setup and PID tracking. Count both toward its runtime and deadline.
	const startedAt = performance.now();
	const lifecycle = child.stdio[3] instanceof Socket ? child.stdio[3] : undefined;
	lifecycle?.on("error", () => {
		/* The peer closing the lifecycle socket is expected when the group is terminated. */
	});
	if (commandFromStdin) {
		child.stdin?.on("error", () => {
			/* A child can exit before reading its command. */
		});
		child.stdin?.end(command);
	}
	if (hasPid(child) && !ownedGroupLauncher) {
		const pid = child.pid;
		trackDetachedChildPid(pid);
		child.once("exit", () => {
			untrackDetachedChildPid(pid);
		});
	}
	return { child, startedAt, lifecycleSocket: lifecycle, ownedGroupLauncher };
}

function trackShellOutput(child: ChildProcess, onData: ShellOptions["onData"], onAbort: () => void) {
	let outputError: Error | undefined;
	// Bytes handed to onData whose returned promise has not settled.
	let pendingOutputBytes = 0;
	// Settles once every promise onData returned has settled.
	let outputSettled = Promise.resolve();
	const failOutput = (error: unknown) => {
		outputError = error instanceof Error ? error : new Error(String(error));
		onAbort();
	};
	// Not after a failure: the pipes must flow for the killed command's exit to be seen.
	const outputIsBackedUp = () => !outputError && pendingOutputBytes >= MAX_PENDING_OUTPUT_BYTES;
	const handleData = (data: Buffer) => {
		if (outputError) {
			return;
		}
		try {
			const written = onData(data);
			// Extensions are loaded without type checking, so their callback may return any value.
			if (!(written instanceof Promise)) {
				return;
			}
			// Captured so that the callback below does not keep `data` alive until the write completes.
			const bytes = data.length;
			pendingOutputBytes += bytes;
			// Checked on every chunk: Node resumes both pipes itself when the shell exits.
			if (outputIsBackedUp()) {
				child.stdout?.pause();
				child.stderr?.pause();
			}
			const earlier = outputSettled;
			outputSettled = written.catch(failOutput).then(() => {
				pendingOutputBytes -= bytes;
				if (!outputIsBackedUp()) {
					child.stdout?.resume();
					child.stderr?.resume();
				}
				return earlier;
			});
		} catch (error) {
			failOutput(error);
		}
	};
	return { handleData, outputIsBackedUp, settled: () => outputSettled, error: () => outputError };
}

function bindAbort(signal: AbortSignal | undefined, onAbort: () => void): void {
	if (signal?.aborted === true) {
		onAbort();
	} else {
		signal?.addEventListener("abort", onAbort, { once: true });
	}
}

function watchShell(
	child: ChildProcess,
	startedAt: number,
	timeoutMs: number | undefined,
	onInterrupt: () => void,
	onAbortProcess: (pid: number, leaderExited: boolean) => void,
) {
	let shellExitedAfterMs: number | undefined;
	let leaderExited = false;
	child.once("exit", () => {
		shellExitedAfterMs = performance.now() - startedAt;
		leaderExited = true;
	});
	let timedOut = false;
	let exitedBeforeDeadlineAfterMs: number | undefined;
	let timeoutHandle: NodeJS.Timeout | undefined;
	const onAbort = () => {
		onInterrupt();
		if (!hasPid(child)) {
			return;
		}
		onAbortProcess(child.pid, leaderExited);
	};
	// Set timeout if provided.
	if (timeoutMs !== undefined) {
		timeoutHandle = setTimeout(
			() => {
				timedOut = true;
				exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
				// Also when the shell already exited: on Unix the group kill still reaches background
				// processes holding the pipes. Windows cannot find them once the shell pid is gone.
				onAbort();
			},
			timeoutMs - (performance.now() - startedAt),
		);
	}
	return {
		onAbort,
		timeoutHandle,
		hasLeaderExited: () => leaderExited,
		checkTimeout: (timeout: number | undefined, resolvedExitCode: number) => {
			if (timedOut) {
				throw new ShellTimeoutError(
					timeout,
					exitedBeforeDeadlineAfterMs !== undefined
						? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
						: undefined,
				);
			}
		},
	};
}

function shellExitCode(child: ChildProcess, exitCode: number | null): number {
	// A signal-killed shell has no exit code. Use the standard shell convention so
	// callers do not mistake the termination for a successful command.
	const signalCode = child.signalCode;
	if (exitCode !== null) {
		return exitCode;
	}
	if (signalCode === null) {
		return 1;
	}
	const signals: Partial<Record<NodeJS.Signals, number>> = osConstants.signals;
	return 128 + (signals[signalCode] ?? 0);
}

function abortShellProcessGroup(
	child: ChildProcess,
	pid: number,
	leaderExited: boolean,
	groupState: { pinned: boolean },
	lifecycle: ShellLifecycle,
	terminateGroup: () => Promise<void>,
): void {
	if (process.platform === "win32") {
		if (leaderExited) {
			return;
		}
		killProcessTree(pid);
		return;
	}
	if (!leaderExited || (groupState.pinned && !lifecycle.ended)) {
		terminateGroup().catch(() => undefined);
	} else if (!lifecycle.ended) {
		lifecycle.requestKill();
	}
	child.stdout?.destroy();
	child.stderr?.destroy();
}

function watchShellProcessGroup(
	child: ChildProcess,
	ownedGroupLauncher: OwnedProcessGroupLauncher | undefined,
	groupState: { pinned: boolean; terminating: boolean },
	lifecycle: ShellLifecycle,
): void {
	if (!ownedGroupLauncher || !hasPid(child)) {
		return;
	}
	const pid = child.pid;
	watchOwnedProcessGroup(pid, ownedGroupLauncher);
	child.once("exit", () => {
		if (lifecycle.ended && !groupState.pinned && !groupState.terminating) {
			releaseOwnedProcessGroup(pid);
		}
	});
}

async function waitForProcessGroupStop(pid: number): Promise<void> {
	const deadline = Date.now() + EXIT_GROUP_STOP_CEILING_MS;
	// The first SIGSTOP runs synchronously before the first await so callers freeze the group immediately.
	try {
		process.kill(-pid, "SIGSTOP");
	} catch {
		return;
	}
	for (;;) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			break;
		}
		let states: string | undefined;
		try {
			const result = await execFileAsync("/bin/ps", ["-g", String(pid), "-o", "state="], {
				encoding: "utf8",
				timeout: Math.min(EXIT_GROUP_PS_TIMEOUT_MS, remaining),
			});
			states = result.stdout;
		} catch {
			// A slow or failed probe must not abort convergence while time remains.
		}
		if (states !== undefined) {
			const allStopped = states.split("\n").every((line) => {
				const state = line.trim();
				return state === "" || state.startsWith("T") || state.startsWith("Z");
			});
			if (allStopped) {
				return;
			}
		}
		if (Date.now() >= deadline) {
			break;
		}
		await delay(EXIT_GROUP_STOP_MS);
		try {
			process.kill(-pid, "SIGSTOP");
		} catch {
			return;
		}
	}
}

async function terminateProcessGroup(pid: number): Promise<void> {
	if (process.platform === "win32") {
		return;
	}
	if (process.platform === "darwin") {
		await waitForProcessGroupStop(pid);
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// No member remains.
	}
}

async function finishShellProcessGroup(
	child: ChildProcess,
	ownedGroupLauncher: OwnedProcessGroupLauncher | undefined,
	groupState: { pinned: boolean; terminating: boolean },
	lifecycle: ShellLifecycle,
	groupTermination: Promise<void> | undefined,
	hasLeaderExited: () => boolean,
	terminateGroup: () => Promise<void>,
): Promise<void> {
	if (!hasPid(child)) {
		return;
	}
	if (groupTermination) {
		await groupTermination;
	} else if ((groupState.pinned && !lifecycle.ended) || !hasLeaderExited()) {
		await terminateGroup();
	} else if (!lifecycle.ended) {
		lifecycle.requestKill();
	}
	releaseOwnedProcessGroup(child.pid);
	if (!ownedGroupLauncher) {
		untrackDetachedChildPid(child.pid);
	}
}

/** Shared process execution used by the built-in shell tools. */
export function createLocalShellOperations(shellName: string, resolveShellConfig: () => ShellConfig): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			assertRunning(signal);
			const shellConfig = resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}

			assertRunning(signal);
			const launcher = process.platform === "win32" ? undefined : getPosixWrapperShell();
			if (launcher) {
				ensureOwnedProcessGroupWatchdog(launcher);
			}
			const { child, startedAt, lifecycleSocket, ownedGroupLauncher } = launchShell(
				shellConfig,
				command,
				cwd,
				env,
				launcher,
			);
			const groupState = { pinned: false, terminating: false };
			const lifecycle = new ShellLifecycle(lifecycleSocket, () => {
				groupState.pinned = true;
			});
			watchShellProcessGroup(child, ownedGroupLauncher, groupState, lifecycle);
			let groupTermination: Promise<void> | undefined;
			const terminateGroup = (): Promise<void> => {
				if (!hasPid(child)) {
					return Promise.resolve();
				}
				groupState.terminating = true;
				groupTermination ??= terminateProcessGroup(child.pid);
				return groupTermination;
			};
			const interrupt = new AbortController();
			const { onAbort, timeoutHandle, hasLeaderExited, checkTimeout } = watchShell(
				child,
				startedAt,
				timeoutMs,
				() => interrupt.abort(),
				(pid, leaderExited) =>
					abortShellProcessGroup(child, pid, leaderExited, groupState, lifecycle, terminateGroup),
			);
			const output = trackShellOutput(child, onData, onAbort);
			const { handleData, outputIsBackedUp } = output;
			try {
				// Stream stdout and stderr.
				child.stdout?.on("data", handleData);
				child.stderr?.on("data", handleData);
				// Handle abort signal by killing the entire process tree.
				bindAbort(signal, onAbort);
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by detached descendants.
				const exitCode = await waitForChildProcess(child, outputIsBackedUp, interrupt.signal);
				await output.settled();
				const error = output.error();
				if (error) {
					throw error;
				}
				assertRunning(signal);
				const resolvedExitCode = shellExitCode(child, exitCode);
				checkTimeout(timeout, resolvedExitCode);
				await lifecycle.rejectMissingShell(shellConfig.shell);
				return { exitCode: resolvedExitCode };
			} finally {
				child.stdout?.off("data", handleData);
				child.stderr?.off("data", handleData);
				await finishShellProcessGroup(
					child,
					ownedGroupLauncher,
					groupState,
					lifecycle,
					groupTermination,
					hasLeaderExited,
					terminateGroup,
				);
				lifecycleSocket?.destroy();
				clearTimeout(timeoutHandle);
				if (signal) {
					signal.removeEventListener("abort", onAbort);
				}
			}
		},
	};
}

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: { shellPath?: string }): BashOperations {
	return createLocalShellOperations(
		"bash",
		cacheShellConfig(() => getShellConfig(options?.shellPath)),
	);
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;
