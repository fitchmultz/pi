import { type ChildProcess, execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute } from "node:path";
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
const EXIT_GROUP_KILL_CEILING_MS = 1000;
const execFileAsync = promisify(execFile);

function getWatchdogLauncher(): OwnedProcessGroupLauncher | undefined {
	if (process.platform === "win32") {
		return undefined;
	}
	if (process.platform === "android") {
		const prefix = process.env.PREFIX;
		// Sanitized environments (for example `env -i PATH=...`) omit PREFIX even when Termux bash is on PATH.
		const shell = prefix !== undefined && isAbsolute(prefix) ? getTermuxBash() : getShellConfig().shell;
		let path = "/system/bin";
		if (isAbsolute(shell)) {
			path = dirname(shell);
		} else if (process.env.PATH !== undefined && process.env.PATH !== "") {
			path = process.env.PATH;
		}
		return {
			shell,
			args: basename(shell) === "bash" ? ["--posix"] : [],
			path,
		};
	}
	return { shell: "/bin/sh", args: [], path: "/bin:/usr/bin" };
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

function launchShell(shellConfig: ShellConfig, command: string, cwd: string, env: NodeJS.ProcessEnv | undefined) {
	const transport = shellConfig.commandTransport ?? "argv";
	const commandFromStdin = transport === "stdin";
	const shellEnv = env ?? getShellEnv();
	const child = spawn(shellConfig.shell, transport === "argv" ? [...shellConfig.args, command] : shellConfig.args, {
		cwd,
		detached: process.platform !== "win32",
		env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
		stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	// The shell runs during stdin setup and PID tracking. Count both toward its runtime and deadline.
	const startedAt = performance.now();
	if (commandFromStdin) {
		child.stdin?.on("error", () => {
			/* A child can exit before reading its command. */
		});
		child.stdin?.end(command);
	}
	if (hasPid(child) && process.platform === "win32") {
		const pid = child.pid;
		trackDetachedChildPid(pid);
		child.once("exit", () => {
			untrackDetachedChildPid(pid);
		});
	}
	return { child, startedAt };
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
	let leaderExited = false;
	let shellExitedAfterMs: number | undefined;
	child.once("exit", () => {
		leaderExited = true;
		shellExitedAfterMs = performance.now() - startedAt;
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

function errorCode(error: unknown): string | undefined {
	if (error instanceof Error && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return undefined;
}

function isProcessGroupGone(error: unknown): boolean {
	// Darwin reports EPERM for a group containing only zombies or foreign-UID members.
	const code = errorCode(error);
	return code === "ESRCH" || code === "EPERM";
}

function isProcessGroupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return !isProcessGroupGone(error);
	}
}

function abortShellProcessGroup(pid: number, leaderExited: boolean, terminateGroup: () => Promise<void>): void {
	if (process.platform === "win32") {
		if (leaderExited) {
			return;
		}
		killProcessTree(pid);
		return;
	}
	terminateGroup().catch(() => undefined);
}

interface ProcessGroupMember {
	pid: number;
	state: string;
}

async function listProcessGroupMembers(pgid: number, timeoutMs: number): Promise<ProcessGroupMember[] | undefined> {
	const darwin = process.platform === "darwin";
	const args = darwin ? ["-g", String(pgid), "-o", "pid=,pgid=,stat="] : ["-eo", "pid,pgid,stat"];
	try {
		const result = await execFileAsync(darwin ? "/bin/ps" : "ps", args, {
			encoding: "utf8",
			timeout: Math.max(1, Math.min(EXIT_GROUP_PS_TIMEOUT_MS, timeoutMs)),
		});
		const members: ProcessGroupMember[] = [];
		for (const line of result.stdout.split("\n")) {
			const [pidText = "", pgidText = "", state = ""] = line.trim().split(/\s+/);
			if (pidText === "" || pgidText === "" || state === "") {
				continue;
			}
			const memberPid = Number.parseInt(pidText, 10);
			const memberPidGroup = Number.parseInt(pgidText, 10);
			if (Number.isInteger(memberPid) && memberPid > 0 && memberPidGroup === pgid) {
				members.push({ pid: memberPid, state });
			}
		}
		return members;
	} catch {
		return undefined;
	}
}

function killProcessGroup(pid: number): void {
	// The shell is spawned detached (setsid), so pgid === pid while alive. Signal only the
	// process group so post-exit cleanup can never hit an unrelated process that reused pid.
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// No member remains.
	}
}

async function stopProcessGroup(pid: number, budgetMs: number): Promise<"stopped" | "empty"> {
	const deadline = Date.now() + Math.min(EXIT_GROUP_STOP_CEILING_MS, budgetMs);
	// The first SIGSTOP runs synchronously before the first await so callers freeze the group immediately.
	try {
		process.kill(-pid, "SIGSTOP");
	} catch (error) {
		return isProcessGroupGone(error) ? "empty" : "stopped";
	}
	for (;;) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return "stopped";
		}
		const members = await listProcessGroupMembers(pid, remaining);
		if (members === undefined || members.length === 0) {
			if (!isProcessGroupAlive(pid)) {
				return "empty";
			}
			// ps is unavailable, failed, or returned no matching rows (for example minimal containers
			// or a PATH shim); pause briefly and deliver one more SIGSTOP so SIGKILL always runs.
			await delay(EXIT_GROUP_STOP_MS);
			try {
				process.kill(-pid, "SIGSTOP");
			} catch (error) {
				if (isProcessGroupGone(error)) {
					return "empty";
				}
			}
			return "stopped";
		}
		if (members.every((member) => member.state.startsWith("T") || member.state.startsWith("Z"))) {
			return "stopped";
		}
		if (Date.now() >= deadline) {
			return "stopped";
		}
		await delay(EXIT_GROUP_STOP_MS);
		try {
			process.kill(-pid, "SIGSTOP");
		} catch (error) {
			if (isProcessGroupGone(error)) {
				return "empty";
			}
		}
	}
}

async function terminateProcessGroup(child: ChildProcess): Promise<void> {
	if (process.platform === "win32" || !hasPid(child)) {
		return;
	}
	const pid = child.pid;
	const deadline = Date.now() + EXIT_GROUP_KILL_CEILING_MS;
	for (;;) {
		if ((await stopProcessGroup(pid, deadline - Date.now())) === "empty") {
			return;
		}
		killProcessGroup(pid);
		if (!isProcessGroupAlive(pid)) {
			return;
		}
		await delay(EXIT_GROUP_STOP_MS);
		if (!isProcessGroupAlive(pid)) {
			return;
		}
		if (Date.now() >= deadline) {
			killProcessGroup(pid);
			return;
		}
		const members = await listProcessGroupMembers(pid, deadline - Date.now());
		if (members !== undefined && members.length > 0 && members.every((member) => member.state.startsWith("Z"))) {
			return;
		}
	}
}

function waitForChildExit(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		const settle = () => {
			child.off("exit", settle);
			resolve();
		};
		child.once("exit", settle);
	});
}

async function finishShellProcessGroup(
	child: ChildProcess,
	ownedGroupLauncher: OwnedProcessGroupLauncher | undefined,
	terminateGroup: () => Promise<void>,
	groupClearedAtExit: boolean,
): Promise<void> {
	if (!hasPid(child) || groupClearedAtExit) {
		return;
	}
	if (ownedGroupLauncher !== undefined) {
		await terminateGroup();
		await waitForChildExit(child);
	}
	releaseOwnedProcessGroup(child.pid);
	untrackDetachedChildPid(child.pid);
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
			const launcher = getWatchdogLauncher();
			if (launcher !== undefined) {
				// Best-effort owner-SIGKILL defense-in-depth: never fail-closed command execution if the
				// auxiliary watchdog cannot spawn; exit, abort, timeout, and graceful shutdown still kill groups.
				ensureOwnedProcessGroupWatchdog(launcher);
			}
			const { child, startedAt } = launchShell(shellConfig, command, cwd, env);
			let groupTermination: Promise<void> | undefined;
			let groupClearedAtExit = false;
			const terminateGroup = (): Promise<void> => {
				if (!hasPid(child) || groupClearedAtExit) {
					return Promise.resolve();
				}
				if (groupTermination === undefined) {
					groupTermination = terminateProcessGroup(child);
				}
				return groupTermination;
			};
			if (launcher !== undefined && hasPid(child)) {
				const pid = child.pid;
				watchOwnedProcessGroup(pid, launcher);
				child.once("exit", () => {
					if (groupTermination === undefined && !isProcessGroupAlive(pid)) {
						groupClearedAtExit = true;
						releaseOwnedProcessGroup(pid);
					}
				});
			}
			const interrupt = new AbortController();
			const { onAbort, timeoutHandle, checkTimeout } = watchShell(
				child,
				startedAt,
				timeoutMs,
				() => interrupt.abort(),
				(pid, leaderExited) => abortShellProcessGroup(pid, leaderExited, terminateGroup),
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
				return { exitCode: resolvedExitCode };
			} finally {
				child.stdout?.off("data", handleData);
				child.stderr?.off("data", handleData);
				await finishShellProcessGroup(child, launcher, terminateGroup, groupClearedAtExit);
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
