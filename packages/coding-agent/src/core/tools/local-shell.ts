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
const EXIT_GROUP_LEADER_GRACE_MS = 200;
const EXIT_GROUP_KILL_CEILING_MS = 500;
const LIFECYCLE_ACK_TIMEOUT_MS = 500;
const execFileAsync = promisify(execFile);

const SHELL_NOT_FOUND_MARKER = "PI_SHELL_ENOENT";
const SHELL_NOT_EXECUTABLE_MARKER = "PI_SHELL_EACCES";

function getPosixWrapperShell(): { shell: string; args: string[]; path: string } {
	if (process.platform === "android") {
		const shell = getTermuxBash();
		return { shell, args: ["--posix"], path: dirname(shell) };
	}
	return { shell: "/bin/sh", args: [], path: "/bin:/usr/bin" };
}

function posixLifecycleWrapper(): string {
	return `case "$0" in
*/*)
	if [ ! -e "$0" ]; then printf '${SHELL_NOT_FOUND_MARKER}\\n' >&3; exit 127; fi
	if [ -d "$0" ] || [ ! -x "$0" ]; then printf '${SHELL_NOT_EXECUTABLE_MARKER}\\n' >&3; exit 126; fi
	;;
*)
	command -v -- "$0" >/dev/null 2>&1 || { printf '${SHELL_NOT_FOUND_MARKER}\\n' >&3; exit 127; }
	;;
esac
lpid=$$
trap ':' TERM
(
	trap '' TERM PIPE
	if IFS= read -r line <&3 && [ "$line" = "q" ]; then
		exit 0
	fi
	sleep 1
	self=\${BASHPID:-$(exec sh -c 'echo $PPID' 2>/dev/null)}
	waves=0
	kills=0
	had_victims=0
	failed=0
	while [ "$waves" -lt 40 ]; do
		victims=
		if listing=$(exec ps -g "$lpid" -o pid=,ppid=,stat= 2>/dev/null); then
			set -- $listing
			while [ "$#" -ge 3 ]; do
				pid=$1
				ppid=$2
				stat=$3
				shift 3
				if [ "$pid" != "$lpid" ] && [ "$pid" != "$self" ] && [ "$ppid" != "$self" ]; then
					case "$stat" in
						Z*) ;;
						*) victims="$victims $pid" ;;
					esac
				fi
			done
		else
			failed=1
			break
		fi
		[ -n "$victims" ] || break
		had_victims=1
		for pid in $victims; do kill -STOP "$pid" 2>/dev/null || :; done
		for pid in $victims; do
			if kill -KILL "$pid" 2>/dev/null; then kills=1; fi
		done
		waves=$((waves + 1))
	done
	if [ "$had_victims" -eq 1 ] && [ "$kills" -eq 0 ]; then
		failed=1
	fi
	if [ "$failed" -eq 1 ]; then
		kill -TERM 0 2>/dev/null || :
		sleep 1
		kill -KILL 0 2>/dev/null || :
	fi
) >/dev/null 2>&1 &
wpid=$!
printf 'w:%s\\n' "$wpid" >&3
printf 'r\\n' >&3
exec 4>&2 5>&1 >/dev/null 2>&1
( exec 1>&5 2>&4 3>&- 4>&- 5>&-; exec "$0" "$@" )
rc=$?
exec 4>&- 5>&-
trap '' INT HUP TERM PIPE
printf 'e:%s\\n' "$rc" >&3
wait "$wpid" 2>/dev/null || :
printf 'w\\n' >&3
if ! IFS= read -r _ <&3; then kill -KILL 0 2>/dev/null || :; fi
exit 0`;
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
		args: [...wrapperShell.args, "-c", posixLifecycleWrapper(), shellConfig.shell, ...targetArgs],
		launcher: wrapperShell,
	};
}

class ShellLifecycle {
	private text = "";
	private started = false;
	private closed = false;
	private readyResolved = false;
	private targetExitResolved = false;
	private workerExitResolved = false;
	workerPid: number | undefined;
	readonly socket: Socket | undefined;
	readonly targetExit: Promise<number>;
	private readonly resolveTargetExit: (code: number) => void;
	private readonly onTargetExit: () => void;
	private readonly ready = Promise.withResolvers<undefined>();
	private readonly workerExit = Promise.withResolvers<undefined>();
	private readonly closedSignal = Promise.withResolvers<undefined>();

	constructor(socket: Socket | undefined, onTargetExit: () => void) {
		this.socket = socket;
		this.onTargetExit = onTargetExit;
		const targetExit = Promise.withResolvers<number>();
		this.targetExit = targetExit.promise;
		this.resolveTargetExit = (code) => {
			if (this.targetExitResolved) {
				return;
			}
			this.targetExitResolved = true;
			targetExit.resolve(code);
		};
		if (!socket) {
			this.resolveReady();
			return;
		}
		socket.on("data", (chunk: Buffer) => {
			this.text += chunk.toString("utf8");
			if (this.workerPid === undefined) {
				const match = /(?:^|\n)w:(\d+)\n/.exec(this.text);
				if (match !== null) {
					const pid = Number(match[1]);
					if (Number.isInteger(pid) && pid > 0) {
						this.workerPid = pid;
					}
				}
			}
			if (!this.started && this.text.includes("r\n")) {
				this.started = true;
				this.resolveReady();
			}
			if (!this.targetExitResolved) {
				const match = /(?:^|\n)e:(\d+)\n/.exec(this.text);
				if (match !== null) {
					const code = Number(match[1]);
					if (Number.isInteger(code) && code >= 0 && code <= 255) {
						this.onTargetExit();
						this.resolveTargetExit(code);
						this.resolveReady();
					}
				}
			}
			if (!this.workerExitResolved && /(?:^|\n)w\n/.test(this.text)) {
				this.workerExitResolved = true;
				this.workerExit.resolve(undefined);
			}
			if (this.shellError !== undefined) {
				this.resolveReady();
			}
		});
		const markClosed = () => {
			this.closed = true;
			this.resolveReady();
			this.closedSignal.resolve(undefined);
		};
		socket.once("end", markClosed);
		socket.once("close", markClosed);
		socket.once("error", markClosed);
	}

	async drainWorker(child: ChildProcess): Promise<void> {
		if (!this.targetExitResolved || this.closed || this.workerExitResolved) {
			return;
		}
		if (child.exitCode !== null || child.signalCode !== null) {
			return;
		}
		if (this.socket?.writable === true) {
			this.socket.write("q\n");
		}
		await new Promise<void>((resolve) => {
			let settled = false;
			const settle = () => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				child.off("exit", settle);
				resolve();
			};
			const timer = setTimeout(settle, LIFECYCLE_ACK_TIMEOUT_MS);
			child.once("exit", settle);
			void this.workerExit.promise.then(settle, settle);
			void this.closedSignal.promise.then(settle, settle);
		});
	}

	finishLeader(): void {
		const socket = this.socket;
		if (!socket || socket.destroyed) {
			return;
		}
		try {
			socket.end("q\n");
		} catch {
			// The peer may already have closed the channel.
		}
	}

	get targetExited(): boolean {
		return this.targetExitResolved;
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
	shellExit: { afterMs: number | undefined },
	onInterrupt: () => void,
	onAbortProcess: (pid: number, leaderExited: boolean) => void,
) {
	let leaderExited = false;
	child.once("exit", () => {
		leaderExited = true;
		if (shellExit.afterMs === undefined) {
			shellExit.afterMs = performance.now() - startedAt;
		}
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
				exitedBeforeDeadlineAfterMs = shellExit.afterMs;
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

function abortShellProcessGroup(
	child: ChildProcess,
	pid: number,
	leaderExited: boolean,
	terminateGroup: () => Promise<void>,
): void {
	if (process.platform === "win32") {
		if (leaderExited) {
			return;
		}
		killProcessTree(pid);
		return;
	}
	terminateGroup().catch(() => undefined);
	child.stdout?.destroy();
	child.stderr?.destroy();
}

interface ProcessGroupMember {
	pid: number;
	state: string;
}

async function listProcessGroupMembers(pgid: number, timeoutMs: number): Promise<ProcessGroupMember[] | undefined> {
	try {
		const result = await execFileAsync(
			process.platform === "darwin" ? "/bin/ps" : "ps",
			["-g", String(pgid), "-o", "pid=,pgid=,stat="],
			{ encoding: "utf8", timeout: Math.max(1, Math.min(EXIT_GROUP_PS_TIMEOUT_MS, timeoutMs)) },
		);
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
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// No member remains.
		}
	}
}

async function stopProcessGroup(pid: number): Promise<boolean> {
	const deadline = Date.now() + EXIT_GROUP_STOP_CEILING_MS;
	// The first SIGSTOP runs synchronously before the first await so callers freeze the group immediately.
	try {
		process.kill(-pid, "SIGSTOP");
	} catch {
		return false;
	}
	for (;;) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return true;
		}
		const members = await listProcessGroupMembers(pid, remaining);
		if (members?.every((member) => member.state.startsWith("T") || member.state.startsWith("Z")) === true) {
			return true;
		}
		if (Date.now() >= deadline) {
			return true;
		}
		await delay(EXIT_GROUP_STOP_MS);
		try {
			process.kill(-pid, "SIGSTOP");
		} catch {
			return false;
		}
	}
}

async function killNonLeaderGroupMembers(
	pid: number,
	workerPid: number | undefined,
): Promise<{ ok: boolean; observedTarget: boolean }> {
	const deadline = Date.now() + EXIT_GROUP_KILL_CEILING_MS;
	let observedTarget = false;
	for (;;) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return { ok: false, observedTarget };
		}
		const members = await listProcessGroupMembers(pid, remaining);
		if (members === undefined) {
			return { ok: false, observedTarget };
		}
		if (workerPid !== undefined && members.some((member) => member.pid !== pid && member.pid !== workerPid)) {
			observedTarget = true;
		}
		const live = members.filter((member) => member.pid !== pid && !member.state.startsWith("Z"));
		if (live.length === 0) {
			return { ok: true, observedTarget };
		}
		for (const member of live) {
			try {
				process.kill(member.pid, "SIGKILL");
			} catch {
				// The member exited between listing and signalling.
			}
		}
		if (Date.now() >= deadline) {
			return { ok: false, observedTarget };
		}
		await delay(EXIT_GROUP_STOP_MS);
	}
}

function waitForChildExitWithin(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		let settled = false;
		const finish = (exited: boolean) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			child.off("exit", onExit);
			resolve(exited);
		};
		const onExit = () => finish(true);
		const timer = setTimeout(() => finish(false), timeoutMs);
		child.once("exit", onExit);
	});
}

export interface ProcessGroupTerminationLifecycle {
	readonly workerPid: number | undefined;
	readonly targetExited: boolean;
	finishLeader: () => void;
}

export async function terminateProcessGroup(
	child: ChildProcess,
	lifecycle: ProcessGroupTerminationLifecycle,
): Promise<void> {
	if (process.platform === "win32" || !hasPid(child)) {
		return;
	}
	const pid = child.pid;
	if (child.exitCode !== null || child.signalCode !== null) {
		killProcessGroup(pid);
		return;
	}
	if (!(await stopProcessGroup(pid))) {
		killProcessGroup(pid);
		return;
	}
	const killResult = await killNonLeaderGroupMembers(pid, lifecycle.workerPid);
	if (!killResult.ok) {
		killProcessGroup(pid);
		return;
	}
	if (!lifecycle.targetExited && !killResult.observedTarget) {
		killProcessGroup(pid);
		return;
	}
	try {
		process.kill(pid, "SIGCONT");
	} catch {
		// The leader may already have exited.
	}
	lifecycle.finishLeader();
	if (await waitForChildExitWithin(child, EXIT_GROUP_LEADER_GRACE_MS)) {
		return;
	}
	killProcessGroup(pid);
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
	lifecycle: ShellLifecycle,
	terminateGroup: () => Promise<void>,
): Promise<void> {
	if (!hasPid(child)) {
		return;
	}
	if (!ownedGroupLauncher) {
		releaseOwnedProcessGroup(child.pid);
		untrackDetachedChildPid(child.pid);
		return;
	}
	await lifecycle.drainWorker(child);
	await terminateGroup();
	await waitForChildExit(child);
	releaseOwnedProcessGroup(child.pid);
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
			const shellExit: { afterMs: number | undefined } = { afterMs: undefined };
			const noteShellExit = () => {
				if (shellExit.afterMs === undefined) {
					shellExit.afterMs = performance.now() - startedAt;
				}
			};
			const lifecycle = new ShellLifecycle(lifecycleSocket, noteShellExit);
			if (ownedGroupLauncher && hasPid(child)) {
				watchOwnedProcessGroup(child.pid, ownedGroupLauncher);
			}
			let groupTermination: Promise<void> | undefined;
			const terminateGroup = (): Promise<void> => {
				if (!hasPid(child)) {
					return Promise.resolve();
				}
				if (groupTermination === undefined) {
					groupTermination = terminateProcessGroup(child, lifecycle);
				}
				return groupTermination;
			};
			const interrupt = new AbortController();
			const { onAbort, timeoutHandle, checkTimeout } = watchShell(
				child,
				startedAt,
				timeoutMs,
				shellExit,
				() => interrupt.abort(),
				(pid, leaderExited) => abortShellProcessGroup(child, pid, leaderExited, terminateGroup),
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
				const exitCode = await waitForChildProcess(child, outputIsBackedUp, interrupt.signal, lifecycle.targetExit);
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
				await finishShellProcessGroup(child, ownedGroupLauncher, lifecycle, terminateGroup);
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
