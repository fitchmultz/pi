// A command run with a hard time limit, as apps/roam-mac/scripts/bounded does for the Mac app's scripts: in a process
// group of its own, killed with every process it started that stayed in the group when the time is up, so a step that
// hangs fails instead of holding the build (a daemon that leaves the group, as Pi Roam's supervisor does, is its own
// command's to stop).

import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const runFile = promisify(execFile);

/** Where and how long a command runs: its folder, its environment (default: this process's) and its limit. */
export type Bounds = { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly seconds: number };

/** Runs `command` with `args`, its output this process's; throws when it fails or outlives `bounds.seconds`. */
export async function bounded(command: string, args: readonly string[], bounds: Bounds): Promise<void> {
	await run(command, args, bounds, "inherit");
}

/** Runs `command` with `args` and answers what it printed on standard output; throws as `bounded` does. */
export async function boundedOutput(command: string, args: readonly string[], bounds: Bounds): Promise<string> {
	return run(command, args, bounds, "pipe");
}

/** How long a killed group gets after SIGTERM before SIGKILL. */
const GRACE_MS = 10_000;

function groupExists(pgid: number): boolean {
	try {
		return process.kill(-pgid, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		throw error;
	}
}

/** Waits for SIGKILL to take effect. A zombie can still make the signal-0 probe succeed. */
async function waitForGroupExit(pgid: number): Promise<void> {
	const deadline = performance.now() + GRACE_MS;
	while (groupExists(pgid)) {
		const { stdout } = await runFile("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8", timeout: GRACE_MS });
		const live = stdout.split("\n").some((line) => {
			const [group, state] = line.trim().split(/\s+/);
			return Number(group) === pgid && state !== undefined && !/^[XZ]/.test(state);
		});
		if (!live) return;
		if (performance.now() >= deadline) throw new Error(`Process group ${pgid} did not stop after SIGKILL`);
		await sleep(25);
	}
}

/** Runs the command in its own process group; standard output is collected when `stdout` is "pipe". */
function run(command: string, args: readonly string[], bounds: Bounds, stdout: "inherit" | "pipe"): Promise<string> {
	return new Promise((resolve, reject) => {
		const posix = process.platform !== "win32";
		const child = spawn(command, args, {
			cwd: bounds.cwd,
			env: bounds.env,
			detached: posix,
			stdio: ["ignore", stdout, "inherit"],
		});
		const pgid = posix && child.pid !== undefined && child.pid > 1 ? child.pid : undefined;
		const chunks: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		let timedOut = false;
		let killTimer: NodeJS.Timeout | undefined;
		const kill = (signal: NodeJS.Signals): void => {
			try {
				if (pgid === undefined) child.kill(signal);
				else process.kill(-pgid, signal);
			} catch {
				// The process can disappear before it is signalled.
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill("SIGTERM");
			killTimer = setTimeout(() => {
				killTimer = undefined;
				kill("SIGKILL");
			}, GRACE_MS).unref();
		}, bounds.seconds * 1000);
		child.on("error", (error) => {
			clearTimeout(timer);
			clearTimeout(killTimer);
			reject(error);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			clearTimeout(killTimer);
			const shown = `${command} ${args.join(" ")}`;
			if (timedOut) {
				const stopped = async (): Promise<void> => {
					if (pgid === undefined || !groupExists(pgid)) return;
					// The leader's close does not cover descendants with inherited stdio.
					if (killTimer !== undefined) kill("SIGKILL");
					await waitForGroupExit(pgid);
				};
				void stopped().then(() => reject(new Error(`${shown}: killed after ${bounds.seconds} s`)), reject);
			} else if (code !== 0) reject(new Error(`${shown}: failed (${signal ?? `exit ${code}`})`));
			else resolve(Buffer.concat(chunks).toString("utf8"));
		});
	});
}
