import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	closeSync,
	createWriteStream,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { getBackgroundCommandWorker } from "../../config.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { type BashSpawnContext, createLocalBashOperations, ShellTimeoutError } from "../../core/tools/local-shell.ts";
import { closeWatcher, watchWithErrorHandler } from "../../utils/fs-watch.ts";

const CONTROL_DIRECTORY = "control";
const CANCEL_WAIT_MS = 2_000;
const CANCEL_FALLBACK_MS = 100;
type JobOwner = Pick<ReadonlySessionManager, "getSessionDir" | "getSessionId"> &
	Partial<Pick<ReadonlySessionManager, "getSessionFile">>;
const ephemeralSessionRoots = new Map<string, { path: string; dev: bigint; ino: bigint; marker: string }>();
export const NO_BACKGROUND_JOB =
	"No background job with that ID in this session. Run status without an ID to list jobs.";

export interface BackgroundCommandJob {
	id: string;
	command: string;
	cwd: string;
	createdAt: string;
	logFile: string;
	timeout?: number;
	pid?: number;
	status: "starting" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "unknown";
	exitCode?: number | null;
	error?: string;
	finishedAt?: string;
}
interface JobRecord {
	job: BackgroundCommandJob;
	command: string;
	shellPath?: string;
	launcherPid: number;
}

/** Saved sessions watch for new jobs. An in-memory session can only resume a directory it created. */
export function findBackgroundCommandDirectory(owner: JobOwner): string | undefined {
	const sessionFile = owner.getSessionFile?.();
	const baseDir = sessionFile ? dirname(sessionFile) : owner.getSessionDir();
	const id = owner.getSessionId();
	if (baseDir) return resolve(baseDir, "background-commands", id);
	const root = ephemeralSessionRoots.get(id);
	if (!root) return;
	const stat = lstatSync(root.path, { bigint: true, throwIfNoEntry: false });
	if (
		stat?.isDirectory() &&
		stat.dev === root.dev &&
		stat.ino === root.ino &&
		lstatSync(root.marker, { throwIfNoEntry: false })?.isFile()
	) {
		return root.path;
	}
	ephemeralSessionRoots.delete(id);
	return;
}
/** Allocate private temporary storage only when starting an in-memory job. */
export function backgroundCommandDirectory(owner: JobOwner): string {
	const existing = findBackgroundCommandDirectory(owner);
	if (existing) return existing;
	const path = mkdtempSync(join(tmpdir(), "pi-background-commands-"));
	// On Termux birth time can be ctime: publishing a job changes it. A private
	// marker distinguishes a replacement even if the filesystem reuses the inode.
	const { dev, ino } = lstatSync(path, { bigint: true });
	const marker = join(path, `.owner-${randomUUID()}`);
	try {
		writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
	} catch (error) {
		// The root has not been published. Remove it only if it's still empty.
		rmdirSync(path);
		throw error;
	}
	ephemeralSessionRoots.set(owner.getSessionId(), { path, dev, ino, marker });
	return path;
}
/** Older jobs keep their control files next to their output log. */
export function backgroundCommandControlDirectory(directory: string): string {
	const control = join(directory, CONTROL_DIRECTORY);
	return existsSync(control) ? control : directory;
}
export function backgroundCommandFinished(job: Pick<BackgroundCommandJob, "status">): boolean {
	return job.status !== "starting" && job.status !== "running";
}
export function summarizeBackgroundCommand({ command, ...job }: BackgroundCommandJob) {
	return { ...job, commandPreview: command.slice(0, 160) };
}
function saveJson(path: string, value: unknown): void {
	writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}
export function readBackgroundCommand(root: string, id: string): BackgroundCommandJob {
	if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid background job ID");
	const directory = join(root, id);
	let record: JobRecord;
	try {
		record = JSON.parse(readFileSync(join(directory, "job.json"), "utf8"));
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			error.code === "ENOENT" &&
			!lstatSync(directory, { throwIfNoEntry: false })
		) {
			throw new Error(NO_BACKGROUND_JOB);
		}
		throw error;
	}
	const job = record.job;
	const state = join(backgroundCommandControlDirectory(directory), "state.json");
	const readState = () => {
		if (job && existsSync(state)) Object.assign(job, JSON.parse(readFileSync(state, "utf8")));
		if (
			!job ||
			job.id !== id ||
			typeof job.command !== "string" ||
			typeof job.createdAt !== "string" ||
			typeof job.logFile !== "string" ||
			!["starting", "running", "succeeded", "failed", "cancelled", "timed_out", "unknown"].includes(job.status)
		) {
			throw new Error("Invalid background job record");
		}
	};
	readState();
	if (!backgroundCommandFinished(job)) {
		try {
			process.kill(job.pid ?? record.launcherPid, 0);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ESRCH" && code !== "EPERM") throw error;
			// The worker writes its final state atomically before exiting; re-read once to avoid an ESRCH TOCTOU.
			readState();
			if (!backgroundCommandFinished(job)) {
				job.status = "unknown";
				job.error = `Background worker ${code === "EPERM" ? "is inaccessible" : "exited"}; command outcome is unknown. The command was not restarted.`;
			}
		}
	}
	return job;
}
export function listBackgroundCommands(root: string, excludeIds?: ReadonlySet<string>): BackgroundCommandJob[] {
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name) && !excludeIds?.has(entry.name))
		.map((entry): BackgroundCommandJob => {
			try {
				return readBackgroundCommand(root, entry.name);
			} catch (error) {
				return {
					id: entry.name,
					command: "",
					cwd: "",
					createdAt: "",
					logFile: join(root, entry.name, "output.log"),
					status: "unknown",
					error: `Cannot read background job record: ${String(error).slice(0, 512)}. Inspect ${join(root, entry.name)}. The command was not restarted.`,
				};
			}
		})
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export async function startBackgroundCommand(
	storage: string | (() => string),
	command: string,
	context: BashSpawnContext,
	options: { shellPath?: string; timeout?: number; signal?: AbortSignal } = {},
): Promise<BackgroundCommandJob> {
	options.signal?.throwIfAborted();
	if (
		options.timeout !== undefined &&
		(!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout * 1000 > 2_147_483_647)
	) {
		throw new Error("Invalid timeout: must be a finite positive number of seconds, at most 2147483.647");
	}
	const root = typeof storage === "string" ? storage : storage();
	const id = randomUUID();
	const directory = resolve(root, id);
	const job: BackgroundCommandJob = {
		id,
		command,
		cwd: context.cwd,
		createdAt: new Date().toISOString(),
		logFile: join(directory, "output.log"),
		timeout: options.timeout,
		status: "starting",
	};
	const record: JobRecord = { job, command: context.command, shellPath: options.shellPath, launcherPid: process.pid };
	mkdirSync(root, { recursive: true, mode: 0o700 });
	// Publish the job only once its record and log exist, including for other session processes.
	const staging = mkdtempSync(join(root, ".starting-"));
	try {
		mkdirSync(join(staging, CONTROL_DIRECTORY), { mode: 0o700 });
		saveJson(join(staging, "job.json"), record);
		closeSync(openSync(join(staging, "output.log"), "a", 0o600));
		renameSync(staging, directory);
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		throw error;
	}
	const control = join(directory, CONTROL_DIRECTORY);
	const statePath = join(control, "state.json");
	const cancel = () => writeFileSync(join(control, "cancel"), "");
	let log: number | undefined;
	try {
		// Let the caller abort in the same turn before a detached worker can run the command.
		await Promise.resolve();
		if (options.signal?.aborted) {
			saveJson(statePath, { status: "cancelled", error: "aborted", finishedAt: new Date().toISOString() });
			return readBackgroundCommand(root, id);
		}
		log = openSync(job.logFile, "a");
		const worker = getBackgroundCommandWorker();
		const child = spawn(worker.command, [...worker.args, directory], {
			cwd: worker.cwd,
			detached: true,
			stdio: ["ignore", log, log, "ipc"],
			env: context.env,
		});
		job.pid = child.pid;
		saveJson(join(directory, "job.json"), record);
		options.signal?.addEventListener("abort", cancel, { once: true });
		if (options.signal?.aborted) cancel();
		try {
			await new Promise<void>((ready, reject) => {
				child.once("error", reject);
				child.once("exit", () => ready());
				child.once("message", () => ready());
			});
		} finally {
			options.signal?.removeEventListener("abort", cancel);
			if (child.connected) child.disconnect();
			child.unref();
		}
	} catch (error) {
		if (!existsSync(statePath))
			saveJson(statePath, {
				status: options.signal?.aborted ? "cancelled" : "failed",
				error: String(error),
				finishedAt: new Date().toISOString(),
			});
		throw error;
	} finally {
		if (log !== undefined) closeSync(log);
	}
	return readBackgroundCommand(root, id);
}
export async function cancelBackgroundCommand(
	root: string,
	id: string,
	signal?: AbortSignal,
): Promise<BackgroundCommandJob> {
	const job = readBackgroundCommand(root, id);
	if (backgroundCommandFinished(job)) return job;
	const control = backgroundCommandControlDirectory(join(root, id));
	// File requests cannot accidentally signal a reused PID.
	return new Promise((resolve, reject) => {
		const abort = () => {
			cleanup();
			reject(signal?.reason);
		};
		const check = (deadline = false) => {
			try {
				const current = readBackgroundCommand(root, id);
				if (!deadline && !backgroundCommandFinished(current)) return;
				cleanup();
				resolve(current);
			} catch (error) {
				cleanup();
				reject(error);
			}
		};
		const cleanup = () => {
			clearTimeout(timer);
			closeWatcher(watcher);
			signal?.removeEventListener("abort", abort);
		};
		// Watch the directory, not the inode replaced by each atomic state write.
		const watcher = watchWithErrorHandler(
			control,
			(_event, name) => {
				if (!name || name === "state.json") check();
			},
			() => {}, // The deadline still reads the final snapshot if watching is unavailable.
		);
		const timer = setTimeout(() => check(true), CANCEL_WAIT_MS);
		try {
			writeFileSync(join(control, "cancel"), "");
			if (signal?.aborted) abort();
			else {
				signal?.addEventListener("abort", abort, { once: true });
				check();
			}
		} catch (error) {
			cleanup();
			reject(error);
		}
	});
}

/** Only the detached worker executes the shell; it never writes the session journal. */
export async function runBackgroundCommandWorker(directory: string): Promise<void> {
	const record: JobRecord = JSON.parse(readFileSync(join(directory, "job.json"), "utf8"));
	const control = backgroundCommandControlDirectory(directory);
	const cancel = join(control, "cancel");
	const controller = new AbortController();
	const abort = () => controller.abort();
	process.on("SIGTERM", abort);
	process.on("SIGINT", abort);
	const checkCancel = () => {
		if (existsSync(cancel)) abort();
	};
	let fallback: NodeJS.Timeout | undefined;
	const watcher = watchWithErrorHandler(
		control,
		(_event, name) => {
			if (!name || name === "cancel") checkCancel();
		},
		() => {
			fallback ??= setInterval(checkCancel, CANCEL_FALLBACK_MS).unref();
		},
	);
	watcher?.unref();
	const save = (state: Partial<BackgroundCommandJob>) =>
		saveJson(join(control, "state.json"), { pid: process.pid, ...state });
	// Keep the shell's pipe drain and write-error handling; Node batches queued chunks with writev.
	const log = createWriteStream(record.job.logFile, { flags: "a" });
	let logError: unknown;
	const closed = finished(log).catch((error: unknown) => {
		logError = error;
	});
	try {
		checkCancel();
		await once(log, "open");
		save({ status: "running" });
		process.send?.("ready", () => {
			if (process.connected) process.disconnect();
		});
		const { exitCode } = await createLocalBashOperations({ shellPath: record.shellPath }).exec(
			record.command,
			record.job.cwd,
			{
				onData: (data) =>
					new Promise<void>((resolve, reject) => {
						log.write(data, (error) => (error ? reject(error) : resolve()));
					}),
				signal: controller.signal,
				timeout: record.job.timeout,
				env: process.env,
			},
		);
		log.end();
		await closed;
		if (logError) throw logError;
		save({ status: exitCode === 0 ? "succeeded" : "failed", exitCode, finishedAt: new Date().toISOString() });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const timedOut = error instanceof ShellTimeoutError;
		const reason = timedOut ? `Command timed out after ${record.job.timeout} seconds` : message;
		// The reason belongs in job state, never in the command's raw stdout/stderr.
		if (log.writable) log.end();
		// Report the final state even if the underlying log write is what failed.
		await closed;
		save({
			status: controller.signal.aborted ? "cancelled" : timedOut ? "timed_out" : "failed",
			error: !timedOut && !controller.signal.aborted && logError instanceof Error ? logError.message : reason,
			finishedAt: new Date().toISOString(),
		});
	} finally {
		closeWatcher(watcher);
		clearInterval(fallback);
		process.off("SIGTERM", abort);
		process.off("SIGINT", abort);
	}
}
