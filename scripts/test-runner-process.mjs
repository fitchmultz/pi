import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";

/** @import { ChildProcess } from "node:child_process" */

/**
 * @typedef {{
 *   child: ChildProcess;
 *   pid: number | undefined;
 *   exited: boolean;
 *   exitStatus: number | null;
 *   exitPromise: Promise<number>;
 *   resolveExit: (status: number) => void;
 *   hardKillPromise: Promise<void> | null;
 * }} ActiveCommand
 * @typedef {{ pid: number; identity: string | null }} TrackedProcess
 */

/** @param {NodeJS.Signals} signal */
export function signalExitStatus(signal) {
	return 128 + osConstants.signals[signal];
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * @param {unknown} error
 * @returns {string | null}
 */
function errorCode(error) {
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return null;
}

/**
 * @param {number | undefined} pid
 * @returns {boolean}
 */
export function groupAlive(pid) {
	if (pid === undefined || pid <= 0) {
		return false;
	}
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) !== "ESRCH";
	}
}

/**
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function delay(timeoutMs) {
	return new Promise((resolve) => {
		setTimeout(resolve, timeoutMs);
	});
}

/**
 * @param {number} pid
 * @returns {string | null}
 */
function processIdentity(pid) {
	if (process.platform === "win32") {
		return null;
	}
	if (process.platform === "darwin") {
		try {
			const output = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			return output === "" ? null : `darwin:${output}`;
		} catch {
			return null;
		}
	}
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const end = stat.lastIndexOf(")");
		if (end < 0) {
			return null;
		}
		const startTime = stat
			.slice(end + 2)
			.trim()
			.split(/\s+/)[19];
		return startTime === undefined ? null : `proc:${startTime}`;
	} catch {
		return null;
	}
}

/**
 * @param {TrackedProcess} tracked
 * @returns {boolean}
 */
function trackedAlive(tracked) {
	if (tracked.identity === null) {
		return false;
	}
	return processIdentity(tracked.pid) === tracked.identity;
}

/**
 * @param {number} pid
 * @param {TrackedProcess[]} out
 */
function collectTreeProcesses(pid, out) {
	if (process.platform === "win32") {
		return;
	}
	let output;
	try {
		output = execFileSync("pgrep", ["-P", String(pid)], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return;
	}
	for (const field of output.split(/\s+/)) {
		const child = Number(field);
		if (Number.isInteger(child) && child > 0) {
			const identity = processIdentity(child);
			collectTreeProcesses(child, out);
			out.push({ pid: child, identity });
		}
	}
}

/**
 * @param {ActiveCommand} active
 */
export function signalActiveTerm(active) {
	const pid = active.pid;
	if (pid === undefined || pid <= 0) {
		return;
	}
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		if (!active.exited) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				// The command already exited.
			}
		}
	}
}

/**
 * @param {ActiveCommand} active
 * @param {number} pid
 */
function killActiveFallback(active, pid) {
	if (active.exited) {
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// The command already exited.
	}
}

/**
 * @param {ActiveCommand} active
 * @returns {Promise<void>}
 */
export function hardKillActive(active) {
	if (active.hardKillPromise !== null) {
		return active.hardKillPromise;
	}
	active.hardKillPromise = (async () => {
		const pid = active.pid;
		if (pid === undefined || pid <= 0 || (active.exited && !groupAlive(pid))) {
			return;
		}
		if (process.platform === "darwin") {
			const deadline = Date.now() + 500;
			while (Date.now() < deadline && groupAlive(pid)) {
				try {
					process.kill(-pid, "SIGSTOP");
				} catch {
					// A failed stop must not prevent the kill.
				}
				await delay(10);
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					killActiveFallback(active, pid);
				}
			}
			killActiveFallback(active, pid);
			return;
		}
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			killActiveFallback(active, pid);
		}
	})();
	return active.hardKillPromise;
}

/**
 * @param {number} pgid
 * @returns {Promise<void>}
 */
export async function hardKillGroup(pgid) {
	if (pgid <= 0 || !groupAlive(pgid)) {
		return;
	}
	if (process.platform === "darwin") {
		try {
			process.kill(-pgid, "SIGSTOP");
		} catch {
			// A failed stop must not prevent the kill.
		}
		await delay(10);
	}
	try {
		process.kill(-pgid, "SIGKILL");
	} catch {
		// The process group already exited.
	}
}

/**
 * @param {ActiveCommand} active
 * @param {number} timeoutMs
 * @returns {Promise<number | null>}
 */
export async function waitForExit(active, timeoutMs) {
	if (active.exited) {
		return active.exitStatus;
	}
	/** @type {NodeJS.Timeout | undefined} */
	let timer;
	/** @type {Promise<number | null>} */
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(null), timeoutMs);
	});
	try {
		return await Promise.race([active.exitPromise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * @param {string} program
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {boolean} detached
 * @returns {ActiveCommand}
 */
export function startCommand(program, args, env, detached) {
	const child = spawn(program, args, { detached, stdio: "inherit", env });
	/** @type {(status: number) => void} */
	let resolveExit = () => {
		throw new Error("Exit resolution was not initialized");
	};
	/** @type {Promise<number>} */
	const exitPromise = new Promise((resolve) => {
		resolveExit = resolve;
	});
	/** @type {ActiveCommand} */
	const active = {
		child,
		pid: child.pid,
		exited: false,
		exitStatus: null,
		exitPromise,
		resolveExit,
		hardKillPromise: null,
	};
	/** @param {number | null} code @param {NodeJS.Signals | null} signal */
	const finishExit = (code, signal) => {
		if (active.exited) {
			return;
		}
		active.exited = true;
		const status = signal !== null ? signalExitStatus(signal) : (code ?? 1);
		active.exitStatus = status;
		active.resolveExit(status);
	};
	child.once("exit", finishExit);
	child.once("error", (error) => {
		process.stderr.write(`${errorMessage(error)}\n`);
		const code = errorCode(error);
		let status = 1;
		if (code === "ENOENT") {
			status = 127;
		} else if (code === "EACCES" || code === "EISDIR") {
			status = 126;
		}
		finishExit(status, null);
	});
	return active;
}

/**
 * @param {ActiveCommand} active
 * @returns {TrackedProcess[]}
 */
function activeTreeProcesses(active) {
	/** @type {TrackedProcess[]} */
	const processes = [];
	if (!active.exited && active.pid !== undefined) {
		collectTreeProcesses(active.pid, processes);
		processes.push({ pid: active.pid, identity: processIdentity(active.pid) });
	}
	return processes;
}

/**
 * @param {ActiveCommand} active
 * @returns {TrackedProcess[]}
 */
function activeProcessFallback(active) {
	if (active.exited || active.pid === undefined) {
		return [];
	}
	return [{ pid: active.pid, identity: processIdentity(active.pid) }];
}

/**
 * @param {ActiveCommand} active
 * @param {TrackedProcess[]} shutdownProcesses
 */
export async function stopDirectCommand(active, shutdownProcesses) {
	if (process.platform === "win32") {
		if (active.child.exitCode === null && active.child.signalCode === null) {
			try {
				active.child.kill("SIGKILL");
			} catch {
				// The command already exited.
			}
		}
		if (!active.exited) {
			await waitForExit(active, 1_000);
		}
		return;
	}
	const processes = shutdownProcesses.length > 0 ? shutdownProcesses : activeProcessFallback(active);
	await Promise.race([active.exitPromise, delay(1_000)]);
	for (const tracked of processes) {
		if (tracked.identity !== null && trackedAlive(tracked)) {
			try {
				process.kill(tracked.pid, "SIGKILL");
			} catch {
				// The process already exited.
			}
		}
	}
	if (!active.exited) {
		await waitForExit(active, 1_000);
	}
}

/**
 * @param {ActiveCommand} active
 */
export async function killDirectCommand(active) {
	if (active.child.exitCode === null && active.child.signalCode === null) {
		try {
			active.child.kill("SIGKILL");
		} catch {
			// The command already exited.
		}
	}
	await waitForExit(active, 1_000);
}

/**
 * @param {ActiveCommand} active
 * @returns {TrackedProcess[]}
 */
export function signalDirectTerm(active) {
	if (process.platform === "win32") {
		return [];
	}
	const processes = activeTreeProcesses(active);
	for (const tracked of processes) {
		if (!trackedAlive(tracked)) {
			continue;
		}
		try {
			process.kill(tracked.pid, "SIGTERM");
		} catch {
			// The process already exited.
		}
	}
	return processes;
}
