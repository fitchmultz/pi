// Run isolated test commands with bounded cleanup. In non-TTY sessions this
// process is test.sh's PID and owns an inherited IPC channel to a detached
// guardian; the guardian owns the command process group so it survives the
// owner's process-group death and cleans up when the IPC channel closes.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const signalNumbers = osConstants.signals;

/**
 * @typedef {{
 *   testRoot: string;
 *   tempParent: string;
 *   tmuxTmpdir: string;
 *   tmuxParent: string;
 *   runMode: "focused" | "full";
 *   commandArgs: string[];
 * }} RunnerConfig
 * @typedef {{
 *   child: import("node:child_process").ChildProcess;
 *   pid: number | undefined;
 *   exited: boolean;
 *   exitStatus: number | null;
 *   exitPromise: Promise<number>;
 *   resolveExit: (status: number) => void;
 *   hardKillPromise: Promise<void> | null;
 * }} ActiveCommand
 * @typedef {{ pid: number; identity: string | null }} TrackedProcess
 * @typedef {({ type: "ready" } | { type: "pgid"; pgid: number } | { type: "done" })} GuardianMessage
 * @typedef {({ type: "start" } | { type: "signal"; status: number })} OwnerMessage
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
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
 * @param {string[]} args
 * @returns {RunnerConfig}
 */
function parseConfig(args) {
	const [testRoot, tempParent, tmuxTmpdir, tmuxParent, runMode, ...commandArgs] = args;
	if (
		testRoot === undefined ||
		tempParent === undefined ||
		tmuxTmpdir === undefined ||
		tmuxParent === undefined ||
		(runMode !== "focused" && runMode !== "full")
	) {
		throw new Error("Invalid test runner arguments.");
	}
	return { testRoot, tempParent, tmuxTmpdir, tmuxParent, runMode, commandArgs };
}

/**
 * @param {string} npm
 * @returns {string[]}
 */
function npmInvocation(npm) {
	if (process.platform !== "win32") {
		return [npm];
	}
	const npmExecPath = process.env.npm_execpath;
	/** @type {(string | undefined)[]} */
	const candidates = [
		npm.toLowerCase().endsWith(".js") ? npm : undefined,
		join(dirname(npm), "node_modules", "npm", "bin", "npm-cli.js"),
		join(dirname(npm), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
		npmExecPath !== undefined && basename(npmExecPath).toLowerCase() === "npm-cli.js"
			? npmExecPath
			: undefined,
	];
	for (const candidate of candidates) {
		if (candidate !== undefined && existsSync(candidate)) {
			return [process.execPath, candidate];
		}
	}
	throw new Error(`Cannot locate the npm CLI: ${npm}`);
}

/**
 * @param {RunnerConfig} config
 * @returns {string[][]}
 */
function commandsFor(config) {
	if (config.runMode === "focused") {
		return [config.commandArgs];
	}
	const npm = config.commandArgs[0];
	if (npm === undefined) {
		throw new Error("Missing npm path for the full test suite.");
	}
	const npmCommand = npmInvocation(npm);
	return [
		[...npmCommand, "run", "test:scripts"],
		[...npmCommand, "run", "test", "--workspace", "packages", "--if-present"],
	];
}

/**
 * The runner itself runs with Node's compile cache disabled so it never
 * recreates files under testRoot after cleanup; the command gets the cache
 * configuration test.sh selected.
 * @returns {Record<string, string | undefined>}
 */
function commandEnvironment() {
	const env = { ...process.env };
	if (env.NODE_COMPILE_CACHE !== undefined) {
		delete env.NODE_DISABLE_COMPILE_CACHE;
	}
	return env;
}

/**
 * @param {string} dir
 * @returns {boolean}
 */
function removeTree(dir) {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		return true;
	} catch {
		process.stderr.write(`Failed to remove ${dir}\n`);
		return false;
	}
}

/**
 * Remove only directories verified as this run's temporary roots.
 * @param {RunnerConfig} config
 * @param {number} status
 * @returns {number}
 */
function cleanupDirs(config, status) {
	let result = status;
	const tmuxPrefix = `${config.tmuxParent}/pi-tmux.`;
	if (config.tmuxTmpdir.startsWith(tmuxPrefix)) {
		const suffix = config.tmuxTmpdir.slice(tmuxPrefix.length);
		if (suffix.length === 6 && !suffix.includes("/") && !removeTree(config.tmuxTmpdir)) {
			result = failureStatus(result);
		}
	}
	const testPrefix = `${config.tempParent}/pi-test.`;
	const safePath =
		config.testRoot.startsWith(testPrefix) && !config.testRoot.slice(testPrefix.length).includes("/");
	if (!safePath) {
		process.stderr.write(`Refusing to remove unexpected test directory: ${config.testRoot}\n`);
		result = failureStatus(result);
	} else if (!isVerifiedTestRoot(config.testRoot)) {
		process.stderr.write(`Refusing to remove unverified test directory: ${config.testRoot}\n`);
		result = failureStatus(result);
	} else if (!removeTree(config.testRoot)) {
		result = failureStatus(result);
	}
	return result;
}

/**
 * @param {number} status
 * @returns {number}
 */
function failureStatus(status) {
	return status === 0 ? 1 : status;
}

/**
 * @param {string} testRoot
 * @returns {boolean}
 */
function isVerifiedTestRoot(testRoot) {
	let rootStat = null;
	try {
		rootStat = lstatSync(testRoot);
	} catch {
		// A missing or unreadable test root needs no removal.
	}
	if (rootStat === null) {
		return true;
	}
	let markerStat = null;
	try {
		markerStat = statSync(join(testRoot, ".pi-test-owned"));
	} catch {
		// A missing marker cannot verify the test root.
	}
	return rootStat.isDirectory() && !rootStat.isSymbolicLink() && markerStat !== null && markerStat.isFile();
}

/**
 * @param {number | undefined} pid
 * @returns {boolean}
 */
function groupAlive(pid) {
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
		const startTime = stat.slice(end + 2).trim().split(/\s+/)[19];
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
function signalActiveTerm(active) {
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
function hardKillActive(active) {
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
async function hardKillGroup(pgid) {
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
async function waitForExit(active, timeoutMs) {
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
function startCommand(program, args, env, detached) {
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
		const status = signal !== null ? 128 + signalNumbers[signal] : (code ?? 1);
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
 * @param {unknown} value
 * @returns {OwnerMessage | null}
 */
function parseOwnerMessage(value) {
	if (!isRecord(value) || typeof value.type !== "string") {
		return null;
	}
	if (value.type === "start") {
		return { type: "start" };
	}
	if (
		value.type === "signal" &&
		typeof value.status === "number" &&
		Number.isInteger(value.status) &&
		value.status >= 0 &&
		value.status <= 255
	) {
		return { type: "signal", status: value.status };
	}
	return null;
}

/**
 * @param {unknown} value
 * @returns {GuardianMessage | null}
 */
function parseGuardianMessage(value) {
	if (!isRecord(value) || typeof value.type !== "string") {
		return null;
	}
	if (value.type === "ready") {
		return { type: "ready" };
	}
	if (value.type === "done") {
		return { type: "done" };
	}
	if (
		value.type === "pgid" &&
		typeof value.pgid === "number" &&
		Number.isInteger(value.pgid) &&
		value.pgid > 0
	) {
		return { type: "pgid", pgid: value.pgid };
	}
	return null;
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {OwnerMessage} message
 */
function sendGuardian(child, message) {
	if (!child.connected) {
		return;
	}
	try {
		child.send(message, (error) => {
			if (error) {
				// The guardian exit event completes the run if the channel closed while sending.
			}
		});
	} catch {
		// The channel closed between checking and sending; the exit event completes the run.
	}
}

/**
 * @param {RunnerConfig} config
 * @param {number} status
 */
function exitGuardian(config, status) {
	process.exit(cleanupDirs(config, status));
}

/**
 * @param {RunnerConfig} config
 */
async function runGuardian(config) {
	const commands = commandsFor(config);
	const env = commandEnvironment();
	let request = /** @type {{ status: number } | null} */ (null);
	/** @returns {{ status: number } | null} */
	const readRequest = () => request;
	let ownerLost = /** @type {boolean} */ (false);
	let finishing = /** @type {boolean} */ (false);
	let active = /** @type {ActiveCommand | null} */ (null);
	/** @type {(() => void) | null} */
	let resolveStart = null;
	/** @type {Promise<void>} */
	const startPromise = new Promise((resolve) => {
		resolveStart = () => {
			resolveStart = null;
			resolve();
		};
	});
	/** @type {(() => void) | null} */
	let resolveOwnerLost = null;
	/** @type {Promise<void>} */
	const ownerLostPromise = new Promise((resolve) => {
		resolveOwnerLost = () => {
			resolveOwnerLost = null;
			resolve();
		};
	});
	/** @type {(() => void) | null} */
	let resolveRequest = null;
	/** @type {Promise<void>} */
	const requestPromise = new Promise((resolve) => {
		resolveRequest = () => {
			resolveRequest = null;
			resolve();
		};
	});
	/** @param {number} status */
	const setRequest = (status) => {
		if (request !== null) {
			return;
		}
		request = { status };
		resolveRequest?.();
	};
	const markOwnerLost = () => {
		if (ownerLost || finishing) {
			return;
		}
		ownerLost = true;
		resolveOwnerLost?.();
		if (active !== null) {
			hardKillActive(active).catch((/** @type {unknown} */ error) => {
				process.stderr.write(`${errorMessage(error)}\n`);
			});
		}
	};
	/** @param {GuardianMessage} message */
	const sendOwner = (message) => {
		if (ownerLost || !process.send || !process.connected) {
			return;
		}
		const send = process.send.bind(process);
		try {
			send(message, (error) => {
				if (error) {
					markOwnerLost();
				}
			});
		} catch {
			markOwnerLost();
		}
	};
	process.on("message", (/** @type {unknown} */ value) => {
		const message = parseOwnerMessage(value);
		if (message === null) {
			return;
		}
		if (message.type === "start") {
			resolveStart?.();
			return;
		}
		setRequest(message.status);
	});
	process.on("disconnect", markOwnerLost);
	if (!process.connected || !process.send) {
		markOwnerLost();
	}
	sendOwner({ type: "ready" });

	/**
	 * @param {string[]} args
	 * @returns {Promise<{ status: number; stopped: boolean }>}
	 */
	const runCommand = async (args) => {
		if (ownerLost) {
			return { status: 1, stopped: true };
		}
		if (request !== null) {
			return { status: request.status, stopped: true };
		}
		const program = args[0];
		if (program === undefined) {
			return { status: 1, stopped: true };
		}
		const command = startCommand(program, args.slice(1), env, true);
		active = command;
		if (command.pid !== undefined) {
			sendOwner({ type: "pgid", pgid: command.pid });
		}
		try {
			const first = await Promise.race([
				command.exitPromise.then((status) => ({ kind: "exit", status })),
				requestPromise.then(() => ({ kind: "signal", status: request?.status ?? 1 })),
				ownerLostPromise.then(() => ({ kind: "lost", status: 1 })),
			]);
			if (first.kind === "exit") {
				if (groupAlive(command.pid)) {
					await hardKillActive(command);
				}
				return { status: first.status, stopped: false };
			}
			if (first.kind === "lost") {
				await hardKillActive(command);
				await waitForExit(command, 1_000);
				return { status: command.exitStatus ?? 1, stopped: true };
			}
			signalActiveTerm(command);
			let graceTimer = /** @type {NodeJS.Timeout | null} */ (null);
			const gracePromise = new Promise((resolve) => {
				graceTimer = setTimeout(resolve, 1_000);
			});
			const outcome = await Promise.race([
				command.exitPromise.then(() => "exit"),
				ownerLostPromise.then(() => "eof"),
				gracePromise.then(() => "timeout"),
			]);
			if (graceTimer !== null) {
				clearTimeout(graceTimer);
			}
			if (outcome === "eof" || groupAlive(command.pid)) {
				await hardKillActive(command);
				await waitForExit(command, 1_000);
			}
			if (outcome === "eof") {
				return { status: command.exitStatus ?? first.status, stopped: true };
			}
			return { status: first.status, stopped: false };
		} finally {
			active = null;
			sendOwner({ type: "done" });
		}
	};

	try {
		const start = await Promise.race([
			startPromise.then(() => ({ kind: "start", status: 0 })),
			requestPromise.then(() => ({ kind: "signal", status: request?.status ?? 1 })),
			ownerLostPromise.then(() => ({ kind: "lost", status: 1 })),
		]);
		if (start.kind === "lost") {
			finishing = true;
			exitGuardian(config, 1);
			return;
		}
		if (start.kind === "signal") {
			finishing = true;
			exitGuardian(config, start.status);
			return;
		}
		let status = 0;
		for (const args of commands) {
			if (ownerLost || request !== null) {
				break;
			}
			const result = await runCommand(args);
			status = result.status;
			if (result.stopped || status !== 0) {
				break;
			}
		}
		if (ownerLost) {
			status = 1;
		} else {
			const pending = readRequest();
			if (pending !== null) {
				status = pending.status;
			}
		}
		finishing = true;
		exitGuardian(config, status);
	} catch (error) {
		process.stderr.write(`${errorMessage(error)}\n`);
		if (active !== null) {
			await hardKillActive(active);
			await waitForExit(active, 1_000);
		}
		finishing = true;
		exitGuardian(config, 1);
	}
}

/**
 * @param {RunnerConfig} config
 */
async function runLifelineOwner(config) {
	let requestedStatus = /** @type {number | null} */ (null);
	/** @returns {number | null} */
	const readRequestedStatus = () => requestedStatus;
	let activeCommandPgid = /** @type {number | null} */ (null);
	/** @type {import("node:child_process").ChildProcess | null} */
	let guardian = null;
	/** @param {number} status */
	const noteSignal = (status) => {
		if (requestedStatus !== null) {
			return;
		}
		requestedStatus = status;
		if (guardian !== null) {
			sendGuardian(guardian, { type: "signal", status });
		}
	};
	process.on("SIGINT", () => noteSignal(130));
	process.on("SIGTERM", () => noteSignal(143));
	if (requestedStatus !== null) {
		process.exit(cleanupDirs(config, requestedStatus));
	}
	const child = spawn(
		process.execPath,
		[
			scriptPath,
			"guardian",
			config.testRoot,
			config.tempParent,
			config.tmuxTmpdir,
			config.tmuxParent,
			config.runMode,
			...config.commandArgs,
		],
		{
			detached: true,
			stdio: ["inherit", "inherit", "inherit", "ipc"],
			env: process.env,
		},
	);
	guardian = child;
	/** @type {(() => void) | null} */
	let resolveReady = null;
	/** @type {Promise<void>} */
	const readyPromise = new Promise((resolve) => {
		resolveReady = () => {
			resolveReady = null;
			resolve();
		};
	});
	let exited = false;
	/** @type {{ code: number | null; signal: NodeJS.Signals | null }} */
	let exitResult = { code: null, signal: null };
	/** @type {(() => void) | null} */
	let resolveExit = null;
	/** @type {Promise<void>} */
	const exitPromise = new Promise((resolve) => {
		resolveExit = () => {
			resolveExit = null;
			resolve();
		};
	});
	/** @param {number | null} code @param {NodeJS.Signals | null} signal */
	const finishExit = (code, signal) => {
		if (exited) {
			return;
		}
		exited = true;
		exitResult = { code, signal };
		resolveExit?.();
	};
	child.once("exit", finishExit);
	child.once("error", (error) => {
		process.stderr.write(`${errorMessage(error)}\n`);
		finishExit(null, null);
	});
	child.on("message", (/** @type {unknown} */ value) => {
		const message = parseGuardianMessage(value);
		if (message === null) {
			return;
		}
		if (message.type === "ready") {
			const requested = readRequestedStatus();
			sendGuardian(child, requested !== null ? { type: "signal", status: requested } : { type: "start" });
			resolveReady?.();
			return;
		}
		if (message.type === "pgid") {
			activeCommandPgid = message.pgid;
			return;
		}
		activeCommandPgid = null;
	});
	const didBecomeReady = await Promise.race([
		readyPromise.then(() => true),
		exitPromise.then(() => false),
	]);
	if (!didBecomeReady) {
		if (activeCommandPgid !== null) {
			await hardKillGroup(activeCommandPgid);
		}
		process.exit(cleanupDirs(config, readRequestedStatus() ?? 1));
	}
	await exitPromise;
	if (activeCommandPgid !== null) {
		await hardKillGroup(activeCommandPgid);
	}
	let status = 1;
	if (exitResult.code !== null) {
		status = exitResult.code;
	} else if (exitResult.signal !== null) {
		status = 128 + signalNumbers[exitResult.signal];
	}
	const requested = readRequestedStatus();
	if (requested !== null) {
		status = requested;
	}
	process.exit(cleanupDirs(config, status));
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
async function stopDirectCommand(active, shutdownProcesses) {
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
async function killDirectCommand(active) {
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
 * TTY and Windows keep the command in the caller's foreground process group:
 * no detached guardian or IPC channel, so terminal Ctrl-C and job control behave
 * exactly as a direct command.
 * @param {RunnerConfig} config
 */
async function runDirect(config) {
	const env = commandEnvironment();
	let requestedStatus = /** @type {number | null} */ (null);
	/** @returns {number | null} */
	const readRequestedStatus = () => requestedStatus;
	let active = /** @type {ActiveCommand | null} */ (null);
	/** @type {TrackedProcess[]} */
	let shutdownProcesses = [];
	let resolveSignal = /** @type {(() => void) | null} */ (null);
	/** @type {Promise<void>} */
	const signalPromise = new Promise((resolve) => {
		resolveSignal = () => {
			resolveSignal = null;
			resolve();
		};
	});
	/** @param {number} status */
	const requestShutdown = (status) => {
		if (readRequestedStatus() !== null) {
			return;
		}
		requestedStatus = status;
		resolveSignal?.();
		if (active === null) {
			return;
		}
		if (process.platform === "win32") {
			shutdownProcesses = [];
			return;
		}
		shutdownProcesses = activeTreeProcesses(active);
		for (const tracked of shutdownProcesses) {
			if (!trackedAlive(tracked)) {
				continue;
			}
			try {
				process.kill(tracked.pid, "SIGTERM");
			} catch {
				// The process already exited.
			}
		}
	};
	process.on("SIGINT", () => requestShutdown(130));
	process.on("SIGTERM", () => requestShutdown(143));
	let status = 0;
	try {
		const commands = commandsFor(config);
		for (const args of commands) {
			if (readRequestedStatus() !== null) {
				break;
			}
			const program = args[0];
			if (program === undefined) {
				status = 1;
				break;
			}
			const command = startCommand(program, args.slice(1), env, false);
			active = command;
			const first = await Promise.race([
				command.exitPromise.then((exitStatus) => ({ kind: "exit", status: exitStatus })),
				signalPromise.then(() => ({ kind: "signal", status: readRequestedStatus() ?? 1 })),
			]);
			if (first.kind === "signal" || readRequestedStatus() !== null) {
				await stopDirectCommand(command, shutdownProcesses);
				active = null;
				break;
			}
			active = null;
			status = first.status;
			if (status !== 0) {
				break;
			}
		}
		const requested = readRequestedStatus();
		if (requested !== null) {
			status = requested;
		}
	} catch (error) {
		process.stderr.write(`${errorMessage(error)}\n`);
		if (active !== null) {
			await killDirectCommand(active);
		}
		status = 1;
	}
	process.exit(cleanupDirs(config, status));
}

async function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === "guardian") {
		const config = parseConfig(argv.slice(1));
		await runGuardian(config);
		return;
	}
	const streamMode = argv[0];
	const config = parseConfig(argv.slice(1));
	if (
		streamMode === "tty" ||
		process.stdin.isTTY ||
		process.stdout.isTTY ||
		process.stderr.isTTY ||
		process.platform === "win32"
	) {
		await runDirect(config);
		return;
	}
	await runLifelineOwner(config);
}

main().catch((/** @type {unknown} */ error) => {
	process.stderr.write(`${errorMessage(error)}\n`);
	process.exit(1);
});
