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
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { inspect } from "node:util";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files/darwin-paths";
import { getBackgroundCommandWorker } from "../../config.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { type BashSpawnContext, createLocalBashOperations, ShellTimeoutError } from "../../core/tools/local-shell.ts";
import { atomicWritePrivateFileSync } from "../../utils/atomic-file.ts";
import { closeWatcher, watchWithErrorHandler } from "../../utils/fs-watch.ts";

const CONTROL_DIRECTORY = "control";
const CANCEL_WAIT_MS = 2_000;
const CANCEL_FALLBACK_MS = 100;
type JobOwner = Pick<ReadonlySessionManager, "getSessionDir" | "getSessionId"> &
	Partial<Pick<ReadonlySessionManager, "getSessionFile">>;
interface EphemeralRoot {
	path: string;
	dev: bigint;
	ino: bigint;
	marker: string;
}
const ephemeralSessionRoots = new Map<string, EphemeralRoot>();
export const NO_BACKGROUND_JOB =
	"No background job with that ID in this session. Run status without an ID to list jobs.";
export const BACKGROUND_COMMAND_STATUSES: ReadonlySet<string> = new Set([
	"starting",
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"timed_out",
	"unknown",
]);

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

export type BackgroundCommandSummary = Omit<BackgroundCommandJob, "command"> & { commandPreview: string };

interface JobRecord {
	job: BackgroundCommandJob;
	command: string;
	shellPath?: string;
	launcherPid: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getErrnoCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return undefined;
}

function toError(error: unknown, fallback = "Unknown error"): Error {
	if (error instanceof Error) {
		return error;
	}
	if (error === undefined) {
		return new Error(fallback);
	}
	return new Error(typeof error === "string" ? error : inspect(error));
}

function invalidJobRecord(): Error {
	return new Error("Invalid background job record");
}

function isJobStatus(value: unknown): value is BackgroundCommandJob["status"] {
	return typeof value === "string" && BACKGROUND_COMMAND_STATUSES.has(value);
}

function parsePid(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
		throw invalidJobRecord();
	}
	return value;
}

function parseTimeout(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw invalidJobRecord();
	}
	return value;
}

function parseExitCode(value: unknown): number | null {
	if (value === null) {
		return null;
	}
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
		throw invalidJobRecord();
	}
	return value;
}

function parseOptionalString(value: unknown): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw invalidJobRecord();
	}
	return value;
}

function parseOptionalJobFields(value: Record<string, unknown>): Partial<BackgroundCommandJob> {
	const optional: Partial<BackgroundCommandJob> = {};
	if (value.timeout !== undefined) {
		optional.timeout = parseTimeout(value.timeout);
	}
	if (value.pid !== undefined) {
		optional.pid = parsePid(value.pid);
	}
	if (value.exitCode !== undefined) {
		optional.exitCode = parseExitCode(value.exitCode);
	}
	const error = parseOptionalString(value.error);
	if (error !== undefined) {
		optional.error = error;
	}
	const finishedAt = parseOptionalString(value.finishedAt);
	if (finishedAt !== undefined) {
		optional.finishedAt = finishedAt;
	}
	return optional;
}

function canonicalizeDirectory(directory: string): string {
	try {
		return realpathSync.native(directory);
	} catch (error) {
		const code = getErrnoCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR") {
			throw error;
		}
		return resolve(directory);
	}
}

function isSameLogFilePath(actual: string, expected: string): boolean {
	if (actual === expected) {
		return true;
	}
	return (
		basename(actual) === basename(expected) &&
		canonicalizeDirectory(dirname(actual)) === canonicalizeDirectory(dirname(expected))
	);
}

function parseJob(value: unknown, id: string, logFile: string): BackgroundCommandJob {
	if (!isRecord(value)) {
		throw invalidJobRecord();
	}
	if (
		typeof value.id !== "string" ||
		value.id !== id ||
		typeof value.command !== "string" ||
		typeof value.cwd !== "string" ||
		typeof value.createdAt !== "string" ||
		typeof value.logFile !== "string" ||
		!isAbsolute(value.logFile) ||
		!isSameLogFilePath(value.logFile, logFile) ||
		!isJobStatus(value.status)
	) {
		throw invalidJobRecord();
	}
	return {
		id: value.id,
		command: value.command,
		cwd: value.cwd,
		createdAt: value.createdAt,
		logFile: value.logFile,
		status: value.status,
		...parseOptionalJobFields(value),
	};
}

function parseJobRecord(value: unknown, id: string, directory: string): JobRecord {
	if (!isRecord(value)) {
		throw invalidJobRecord();
	}
	const job = parseJob(value.job, id, join(directory, "output.log"));
	if (typeof value.command !== "string") {
		throw invalidJobRecord();
	}
	const shellPath = parseOptionalString(value.shellPath);
	return {
		job,
		command: value.command,
		...(shellPath === undefined ? {} : { shellPath }),
		launcherPid: parsePid(value.launcherPid),
	};
}

function parseJobState(value: unknown): Partial<BackgroundCommandJob> {
	if (!isRecord(value)) {
		throw invalidJobRecord();
	}
	const optional = parseOptionalJobFields(value);
	if (value.status === undefined) {
		return optional;
	}
	if (!isJobStatus(value.status)) {
		throw invalidJobRecord();
	}
	return { ...optional, status: value.status };
}

function isValidEphemeralRoot(root: EphemeralRoot): boolean {
	const stat = lstatSync(root.path, { bigint: true, throwIfNoEntry: false });
	return (
		stat?.isDirectory() === true &&
		stat.dev === root.dev &&
		stat.ino === root.ino &&
		lstatSync(root.marker, { throwIfNoEntry: false })?.isFile() === true
	);
}

/** Saved sessions watch for new jobs. An in-memory session can only resume a directory it created. */
export function findBackgroundCommandDirectory(owner: JobOwner): string | undefined {
	const sessionFile = owner.getSessionFile?.();
	const baseDir = sessionFile !== undefined && sessionFile !== "" ? dirname(sessionFile) : owner.getSessionDir();
	const id = owner.getSessionId();
	if (baseDir !== "") {
		return resolve(baseDir, "background-commands", id);
	}
	const root = ephemeralSessionRoots.get(id);
	if (!root) {
		return;
	}
	if (isValidEphemeralRoot(root)) {
		return root.path;
	}
	ephemeralSessionRoots.delete(id);
	return;
}

/** Allocate private temporary storage only when starting an in-memory job. */
export function backgroundCommandDirectory(owner: JobOwner): string {
	const existing = findBackgroundCommandDirectory(owner);
	if (existing !== undefined) {
		return existing;
	}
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

/** Forget a closed in-memory session without disturbing any detached workers still using its files. */
export function releaseEphemeralBackgroundCommandDirectory(owner: JobOwner): void {
	const sessionFile = owner.getSessionFile?.();
	if (owner.getSessionDir() !== "" || (sessionFile !== undefined && sessionFile !== "")) {
		return;
	}
	const id = owner.getSessionId();
	const root = ephemeralSessionRoots.get(id);
	ephemeralSessionRoots.delete(id);
	if (root && isValidEphemeralRoot(root)) {
		const jobs = listBackgroundCommands(root.path);
		if (jobs.every((job) => backgroundCommandFinished(job) && job.status !== "unknown")) {
			rmSync(root.path, { recursive: true, force: true });
		}
	}
}

/** Older jobs keep their control files next to their output log. */
export function backgroundCommandControlDirectory(directory: string): string {
	const control = join(directory, CONTROL_DIRECTORY);
	return existsSync(control) ? control : directory;
}

export function backgroundCommandFinished(job: Pick<BackgroundCommandJob, "status">): boolean {
	return job.status !== "starting" && job.status !== "running";
}

export function summarizeBackgroundCommand({ command, ...job }: BackgroundCommandJob): BackgroundCommandSummary {
	return { ...job, commandPreview: command.slice(0, 160) };
}

function saveJson(path: string, value: unknown): void {
	atomicWritePrivateFileSync(path, JSON.stringify(value));
}

function loadJobRecord(directory: string, id: string): JobRecord {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(directory, "job.json"), "utf8"));
		return parseJobRecord(parsed, id, directory);
	} catch (error) {
		if (getErrnoCode(error) === "ENOENT" && !lstatSync(directory, { throwIfNoEntry: false })) {
			throw new Error(NO_BACKGROUND_JOB, { cause: error });
		}
		throw error;
	}
}

function mergeJobState(job: BackgroundCommandJob, statePath: string): BackgroundCommandJob {
	if (!existsSync(statePath)) {
		return job;
	}
	const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
	return { ...job, ...parseJobState(parsed) };
}

function checkWorkerLiveness(job: BackgroundCommandJob, launcherPid: number, statePath: string): BackgroundCommandJob {
	try {
		process.kill(job.pid ?? launcherPid, 0);
		return job;
	} catch (error) {
		const code = getErrnoCode(error);
		if (code !== "ESRCH" && code !== "EPERM") {
			throw error;
		}
		// The worker writes its final state atomically before exiting; re-read once to avoid an ESRCH TOCTOU.
		const updated = mergeJobState(job, statePath);
		if (backgroundCommandFinished(updated)) {
			return updated;
		}
		return {
			...updated,
			status: "unknown",
			error: `Background worker ${code === "EPERM" ? "is inaccessible" : "exited"}; command outcome is unknown. The command was not restarted.`,
		};
	}
}

export function readBackgroundCommand(root: string, id: string): BackgroundCommandJob {
	if (!/^[a-f0-9-]{36}$/.test(id)) {
		throw new Error("Invalid background job ID");
	}
	const directory = resolve(root, id);
	const record = loadJobRecord(directory, id);
	const statePath = join(backgroundCommandControlDirectory(directory), "state.json");
	const job = mergeJobState(record.job, statePath);
	if (backgroundCommandFinished(job)) {
		return job;
	}
	return checkWorkerLiveness(job, record.launcherPid, statePath);
}

export function listBackgroundCommands(root: string, excludeId?: (id: string) => boolean): BackgroundCommandJob[] {
	if (!existsSync(root)) {
		return [];
	}
	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name) && excludeId?.(entry.name) !== true)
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

function validateTimeout(timeout: number | undefined): void {
	if (timeout === undefined) {
		return;
	}
	if (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647) {
		throw new Error("Invalid timeout: must be a finite positive number of seconds, at most 2147483.647");
	}
}

function stageBackgroundJob(root: string, directory: string, record: JobRecord): void {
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
}

function cleanupFailedWorker(child: ReturnType<typeof spawn> | undefined): void {
	if (!child) {
		return;
	}
	try {
		child.kill("SIGTERM");
	} catch {
		// The worker may already have exited or failed to spawn.
	}
	if (child.connected) {
		try {
			child.disconnect();
		} catch {
			// Ignore a channel that closed while killing the worker.
		}
	}
	child.unref();
}

function recordStartupFailure(statePath: string, aborted: boolean, error: unknown): void {
	if (existsSync(statePath)) {
		return;
	}
	try {
		saveJson(statePath, {
			status: aborted ? "cancelled" : "failed",
			error: String(error),
			finishedAt: new Date().toISOString(),
		});
	} catch {
		// Preserve the startup error when the failure state cannot be written.
	}
}

async function awaitWorkerReady(
	spawned: ReturnType<typeof spawn>,
	directory: string,
	record: JobRecord,
	cancel: () => void,
	signal: AbortSignal | undefined,
): Promise<void> {
	const spawnFailure: { occurred: boolean; error: unknown } = { occurred: false, error: undefined };
	let rejectSpawn: ((error: Error) => void) | undefined;
	// Attach immediately so an async spawn error cannot crash Node if saving job.json throws first.
	spawned.once("error", (error) => {
		spawnFailure.error = error;
		spawnFailure.occurred = true;
		rejectSpawn?.(toError(error));
	});
	try {
		saveJson(join(directory, "job.json"), { ...record, job: { ...record.job, pid: spawned.pid } });
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted === true) {
			cancel();
		}
		await new Promise<void>((settle, reject) => {
			if (spawnFailure.occurred) {
				reject(toError(spawnFailure.error));
				return;
			}
			rejectSpawn = reject;
			spawned.once("exit", () => settle());
			spawned.once("message", () => settle());
		});
	} finally {
		signal?.removeEventListener("abort", cancel);
		if (spawned.connected) {
			spawned.disconnect();
		}
		spawned.unref();
	}
}

export async function startBackgroundCommand(
	storage: string | (() => string),
	command: string,
	context: BashSpawnContext,
	options: { shellPath?: string; timeout?: number; signal?: AbortSignal } = {},
): Promise<BackgroundCommandJob> {
	options.signal?.throwIfAborted();
	validateTimeout(options.timeout);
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
	stageBackgroundJob(root, directory, record);
	const control = join(directory, CONTROL_DIRECTORY);
	const statePath = join(control, "state.json");
	const cancel = () => writeFileSync(join(control, "cancel"), "");
	let log: number | undefined;
	let child: ReturnType<typeof spawn> | undefined;
	try {
		// Let the caller abort in the same turn before a detached worker can run the command.
		await Promise.resolve();
		if (options.signal?.aborted === true) {
			saveJson(statePath, { status: "cancelled", error: "aborted", finishedAt: new Date().toISOString() });
			return readBackgroundCommand(root, id);
		}
		log = openSync(job.logFile, "a");
		const worker = getBackgroundCommandWorker();
		child = spawn(worker.command, [...worker.args, directory], {
			cwd: worker.cwd,
			detached: true,
			stdio: ["ignore", log, log, "ipc"],
			env: context.env,
		});
		await awaitWorkerReady(child, directory, record, cancel, options.signal);
	} catch (error) {
		cleanupFailedWorker(child);
		recordStartupFailure(statePath, options.signal?.aborted === true, error);
		throw error;
	} finally {
		if (log !== undefined) {
			closeSync(log);
		}
	}
	return readBackgroundCommand(root, id);
}

function watchControlFile(
	control: string,
	name: "cancel" | "state.json",
	changed: () => void,
	onError: () => void,
): () => void {
	if (DARWIN_PATH_WATCH_AVAILABLE) {
		const path = resolve(control, name);
		const watcher = new DarwinPathWatcher((_changed, uncertain) => {
			if (uncertain.has(path)) {
				return;
			}
			// Rearm before reading: state.json is atomically replaced, and cancel may not exist yet.
			arm();
			changed();
		}, onError);
		const arm = () => {
			try {
				watcher.sync([path]);
			} catch {
				watcher.close();
				onError();
			}
		};
		arm();
		return () => watcher.close();
	}
	// Watch the directory, not the inode replaced by each atomic write.
	const watcher = watchWithErrorHandler(
		control,
		(_event, filename) => {
			if (filename === null || filename === "" || filename === name) {
				changed();
			}
		},
		onError,
		{ persistent: false },
	);
	return () => closeWatcher(watcher);
}

export async function cancelBackgroundCommand(
	root: string,
	id: string,
	signal?: AbortSignal,
): Promise<BackgroundCommandJob> {
	const job = readBackgroundCommand(root, id);
	if (backgroundCommandFinished(job)) {
		return job;
	}
	const control = backgroundCommandControlDirectory(join(root, id));
	// File requests cannot accidentally signal a reused PID.
	return new Promise((settle, reject) => {
		const abort = () => {
			cleanup();
			reject(toError(signal?.reason, "aborted"));
		};
		const check = (deadline = false) => {
			try {
				const current = readBackgroundCommand(root, id);
				if (!deadline && !backgroundCommandFinished(current)) {
					return;
				}
				cleanup();
				settle(current);
			} catch (error) {
				cleanup();
				reject(toError(error));
			}
		};
		const cleanup = () => {
			clearTimeout(timer);
			stopWatching();
			signal?.removeEventListener("abort", abort);
		};
		const stopWatching = watchControlFile(
			control,
			"state.json",
			check,
			// The deadline still reads the final snapshot if watching fails or misses a notification.
			() => undefined,
		);
		const timer = setTimeout(() => check(true), CANCEL_WAIT_MS);
		try {
			writeFileSync(join(control, "cancel"), "");
			if (signal?.aborted === true) {
				abort();
			} else {
				signal?.addEventListener("abort", abort, { once: true });
				check();
			}
		} catch (error) {
			cleanup();
			reject(toError(error));
		}
	});
}

function resolveFailureState(
	error: unknown,
	timeout: number | undefined,
	aborted: boolean,
	logError: unknown,
): Partial<BackgroundCommandJob> {
	const message = error instanceof Error ? error.message : String(error);
	const timedOut = error instanceof ShellTimeoutError;
	const reason = timedOut ? `Command timed out after ${timeout ?? "unknown"} seconds` : message;
	let status: BackgroundCommandJob["status"] = "failed";
	if (aborted) {
		status = "cancelled";
	} else if (timedOut) {
		status = "timed_out";
	}
	return {
		status,
		error: !timedOut && !aborted && logError instanceof Error ? logError.message : reason,
		finishedAt: new Date().toISOString(),
	};
}

/** Only the detached worker executes the shell; it never writes the session journal. */
export async function runBackgroundCommandWorker(directory: string): Promise<void> {
	const resolvedDirectory = resolve(directory);
	const parsed: unknown = JSON.parse(readFileSync(join(resolvedDirectory, "job.json"), "utf8"));
	const record = parseJobRecord(parsed, basename(resolvedDirectory), resolvedDirectory);
	const control = backgroundCommandControlDirectory(resolvedDirectory);
	const cancel = join(control, "cancel");
	const controller = new AbortController();
	const abort = () => controller.abort();
	process.on("SIGTERM", abort);
	process.on("SIGINT", abort);
	const checkCancel = () => {
		if (existsSync(cancel)) {
			abort();
		}
	};
	let fallback: NodeJS.Timeout | undefined;
	const stopWatching = watchControlFile(control, "cancel", checkCancel, () => {
		fallback ??= setInterval(checkCancel, CANCEL_FALLBACK_MS).unref();
	});
	const save = (state: Partial<BackgroundCommandJob>) =>
		saveJson(join(control, "state.json"), { pid: process.pid, ...state });
	// Keep the shell's pipe drain and write-error handling; Node batches queued chunks with writev.
	let logError: unknown;
	let log: ReturnType<typeof createWriteStream> | undefined;
	let closed: Promise<void> = Promise.resolve();
	try {
		checkCancel();
		const output = createWriteStream(record.job.logFile, { flags: "a" });
		log = output;
		closed = finished(output).catch((error: unknown) => {
			logError = error;
		});
		await once(output, "open");
		save({ status: "running" });
		process.send?.("ready", () => {
			if (process.connected) {
				process.disconnect();
			}
		});
		const { exitCode } = await createLocalBashOperations({ shellPath: record.shellPath }).exec(
			record.command,
			record.job.cwd,
			{
				onData: (data) =>
					new Promise<void>((settle, reject) => {
						output.write(data, (error) => (error ? reject(error) : settle()));
					}),
				signal: controller.signal,
				timeout: record.job.timeout,
				env: process.env,
			},
		);
		output.end();
		await closed;
		if (logError !== undefined) {
			throw toError(logError);
		}
		save({ status: exitCode === 0 ? "succeeded" : "failed", exitCode, finishedAt: new Date().toISOString() });
	} catch (error) {
		// The reason belongs in job state, never in the command's raw stdout/stderr.
		if (log?.writable === true) {
			log.end();
		}
		// Report the final state even if the underlying log write is what failed.
		await closed;
		save(resolveFailureState(error, record.job.timeout, controller.signal.aborted, logError));
	} finally {
		stopWatching();
		clearInterval(fallback);
		process.off("SIGTERM", abort);
		process.off("SIGINT", abort);
	}
}
