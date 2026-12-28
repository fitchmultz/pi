import { type Connection, type Json, RemoteError } from "./connection.ts";

/** Lifecycle state of a kept detached job. */
export type JobState = "starting" | "running" | "exited" | "timed_out" | "cancelled" | "failed";

/** Descriptor of a kept detached job reported by the daemon. */
export interface KeptJob {
	/** Caller-chosen job id. */
	id: string;
	/** Leader process id; `null` while starting or after a spawn failure. */
	pid: number | null;
	/** Arbitrary JSON value supplied at start, or `null`. */
	tag: unknown;
	state: JobState;
	/** When the job started, in milliseconds since the epoch. */
	startedAt: number;
	/** When the job reached a terminal state, in milliseconds since the epoch; `null` while active. */
	endedAt: number | null;
	/** Number of output bytes flushed to the job log file. */
	end: number;
	/** Absolute path to the raw merged stdout/stderr log file on the target machine. */
	logPath: string;
	/** Process exit code (including `128 + signal` on Unix); `null` while active or on spawn failure. */
	exitCode: number | null;
	/** POSIX signal number that terminated the process; `null` while active, on normal exit, or on Windows. */
	signal: number | null;
	/** Diagnostic error message for `failed` jobs; `null` otherwise. */
	error: string | null;
}

/** Options for starting (or idempotently retrieving) a kept detached job. */
export interface JobOptions {
	/** Scope isolating jobs across callers; only requests naming the same scope see the job. */
	scope: string;
	/** Caller-chosen nonempty job id without NUL characters; unique per scope. */
	id: string;
	/** Absolute working directory for the job; it must exist. */
	cwd: string;
	/** Shell command string or direct program argv array (non-empty). */
	command: string | readonly string[];
	/** Added to the daemon's environment, or the whole environment with `inheritEnv: false`. */
	env?: Record<string, string>;
	inheritEnv?: boolean;
	/** Shell executable path for string commands. */
	shellPath?: string;
	/** Deadline in milliseconds measured from successful spawn; kills the job tree on expiry. */
	timeoutMs?: number;
	/** Absolute path of the log file where raw merged stdout and stderr bytes are written. */
	logPath: string;
	/** Any JSON value reported alongside the job descriptor. */
	tag?: unknown;
}

/** Options for attaching to a kept detached job. */
export interface AttachJobOptions {
	scope: string;
	id: string;
	/** Byte offset to start output replay from (default `0`). Fails with `ERANGE` if beyond current `end`. */
	from?: number;
	/** Raw merged output chunks in order with the byte offset of each chunk's first byte. */
	onData?: (bytes: Uint8Array, offset: number) => void;
}

/** Snapshot delivered when `attachJob` connects to a kept job. */
export interface JobAttached {
	readonly job: KeptJob;
	/** Byte offset of the first byte delivered to this attachment. */
	readonly from: number;
	/** Log end offset at the moment of attachment: bytes before it are replay, bytes from it on are live. */
	readonly end: number;
}

/**
 * An active attachment to a kept detached job. Calling `detach()` or losing the connection ends only this attachment;
 * the job continues running until it exits, times out, or is cancelled with `cancelJob`.
 */
export class RemoteJob {
	readonly id: string;
	readonly attached: JobAttached;
	/**
	 * Resolves with the terminal `KeptJob` once the job finishes and its output has been delivered. Rejects with code
	 * `aborted` after `detach()`, `ECONNRESET` if the holder died unexpectedly, or a connection-lost error.
	 */
	readonly done: Promise<KeptJob>;
	readonly #abort: AbortController;

	constructor(id: string, attached: JobAttached, done: Promise<KeptJob>, abort: AbortController) {
		this.id = id;
		this.attached = attached;
		this.done = done;
		this.#abort = abort;
	}

	/** End this attachment without cancelling or killing the job. */
	detach(): void {
		this.#abort.abort();
	}
}

/** Options for reading a byte range from a kept job's log. */
export interface JobLogOptions {
	/** Byte offset to read from (default `0`). Fails with `ERANGE` if greater than the current `end`. */
	offset?: number;
	/** Maximum bytes to read (default 256 KiB, capped at 1 MiB by the daemon). */
	length?: number;
}

/** One chunk read from a kept job's log via `readJobLog`. */
export interface JobLog {
	offset: number;
	end: number;
	eof: boolean;
	bytes: Uint8Array;
}

function protocolError(message: string): RemoteError {
	return new RemoteError({ code: "EPROTO", message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJobState(value: unknown): value is JobState {
	if (typeof value !== "string") {
		return false;
	}
	switch (value) {
		case "starting":
		case "running":
		case "exited":
		case "timed_out":
		case "cancelled":
		case "failed":
			return true;
		default:
			return false;
	}
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function readString(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value !== "string") {
		throw protocolError(`invalid kept job field: ${key}`);
	}
	return value;
}

function readNumber(record: Record<string, unknown>, key: string): number {
	const value = record[key];
	if (typeof value !== "number") {
		throw protocolError(`invalid kept job field: ${key}`);
	}
	return value;
}

function readNullableNumber(record: Record<string, unknown>, key: string): number | null {
	const value = record[key];
	if (value === null) {
		return null;
	}
	if (typeof value === "number") {
		return value;
	}
	throw protocolError(`invalid kept job field: ${key}`);
}

function readNullableString(record: Record<string, unknown>, key: string): string | null {
	const value = record[key];
	if (value === null) {
		return null;
	}
	if (typeof value === "string") {
		return value;
	}
	throw protocolError(`invalid kept job field: ${key}`);
}

function parseJob(value: unknown): KeptJob {
	if (!isRecord(value)) {
		throw protocolError("invalid kept job payload");
	}
	const state = value.state;
	if (!isJobState(state)) {
		throw protocolError("invalid kept job field: state");
	}
	return {
		id: readString(value, "id"),
		pid: readNullableNumber(value, "pid"),
		tag: value.tag ?? null,
		state,
		startedAt: readNumber(value, "startedAt"),
		endedAt: readNullableNumber(value, "endedAt"),
		end: readNumber(value, "end"),
		logPath: readString(value, "logPath"),
		exitCode: readNullableNumber(value, "exitCode"),
		signal: readNullableNumber(value, "signal"),
		error: readNullableString(value, "error"),
	};
}

function parseJobReply(json: Json): KeptJob {
	return parseJob(json.job);
}

function parseJobListReply(json: Json): KeptJob[] {
	const raw = json.jobs;
	if (!Array.isArray(raw)) {
		throw protocolError("invalid jobList payload");
	}
	return raw.map((entry) => parseJob(entry));
}

function parseAttachedEvent(event: Json): JobAttached {
	return {
		job: parseJob(event.job),
		from: readNumber(event, "from"),
		end: readNumber(event, "end"),
	};
}

function parseJobLogReply(json: Json, bytes: Uint8Array): JobLog {
	const eof = json.eof;
	if (typeof eof !== "boolean") {
		throw protocolError("invalid jobLog field: eof");
	}
	return {
		offset: readNumber(json, "offset"),
		end: readNumber(json, "end"),
		eof,
		bytes,
	};
}

/** Fails with `not_supported` when the daemon does not advertise feature `keptJobs`. */
export async function requireKeptJobs(connection: Connection): Promise<void> {
	const info = await connection.info();
	if (info.features?.includes("keptJobs") !== true) {
		throw new RemoteError({
			code: "not_supported",
			message: "The pi-env daemon cannot keep jobs; update it",
		});
	}
}

/**
 * Start a kept detached job identified by `(scope, id)`, or return the existing job if one is already claimed for that
 * key (including preserved terminal `failed` records). A fresh start rejects with `spawn_error` if spawning fails (the
 * failed record remains observable via `getJob`/`listJobs` and returned by subsequent idempotent `startJob` calls), or
 * `not_supported` when the daemon lacks feature `keptJobs`.
 */
export async function startJob(connection: Connection, options: JobOptions): Promise<KeptJob> {
	await requireKeptJobs(connection);
	const json: Json = {
		scope: options.scope,
		id: options.id,
		cwd: options.cwd,
		...(typeof options.command === "string" ? { command: options.command } : { argv: options.command }),
		...(options.env === undefined ? {} : { env: options.env }),
		...(options.inheritEnv === undefined ? {} : { inheritEnv: options.inheritEnv }),
		...(options.shellPath === undefined ? {} : { shellPath: options.shellPath }),
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		logPath: options.logPath,
		...(options.tag === undefined ? {} : { tag: options.tag }),
	};
	const reply = await connection.request("jobStart", json);
	return parseJobReply(reply.json);
}

/** Fetch the current descriptor for one kept job; fails with `ENOENT` for an unknown id. */
export async function getJob(connection: Connection, scope: string, id: string): Promise<KeptJob> {
	await requireKeptJobs(connection);
	const reply = await connection.request("jobInfo", { scope, id });
	return parseJobReply(reply.json);
}

/**
 * Attach to a kept job, replaying output from `from` (default `0`) and streaming live output until the job reaches a
 * terminal state. Calling `detach()` on the returned `RemoteJob` ends only this attachment. Fails with `ENOENT` for an
 * unknown id, `ERANGE` if `from` exceeds current `end`, or `not_supported` when the daemon lacks `keptJobs`.
 */
export async function attachJob(connection: Connection, options: AttachJobOptions): Promise<RemoteJob> {
	await requireKeptJobs(connection);
	const abort = new AbortController();
	const attached = Promise.withResolvers<RemoteJob>();
	let isAttached = false;
	let outputError: RemoteError | undefined;
	const onData = options.onData;
	const json: Json = {
		scope: options.scope,
		id: options.id,
		from: options.from ?? 0,
		output: onData !== undefined,
	};
	const handleEvent = (event: Json, payload: Uint8Array): void => {
		if (outputError !== undefined) {
			return;
		}
		if (event.kind === "output") {
			if (!isNonNegativeInteger(event.offset)) {
				outputError = protocolError("invalid jobAttach output event: offset");
				abort.abort();
				if (!isAttached) {
					isAttached = true;
					attached.reject(outputError);
				}
				return;
			}
			onData?.(payload, event.offset);
			return;
		}
		if (event.kind !== "attached" || isAttached) {
			return;
		}
		try {
			const info = parseAttachedEvent(event);
			isAttached = true;
			attached.resolve(new RemoteJob(info.job.id, info, done, abort));
		} catch (error) {
			isAttached = true;
			abort.abort();
			attached.reject(error instanceof Error ? error : new RemoteError({ code: "unknown", message: String(error) }));
		}
	};
	const done: Promise<KeptJob> = connection
		.request("jobAttach", json, { signal: abort.signal, onEvent: handleEvent })
		.then(
			(reply) => {
				if (outputError !== undefined) {
					throw outputError;
				}
				return parseJobReply(reply.json);
			},
			(error: unknown) => {
				if (outputError !== undefined) {
					throw outputError;
				}
				throw error;
			},
		);

	const winner = await Promise.race([
		attached.promise.then((remote): { kind: "attached"; remote: RemoteJob } => ({ kind: "attached", remote })),
		done.then((job): { kind: "ended"; job: KeptJob } => ({ kind: "ended", job })),
	]);
	if (winner.kind === "attached") {
		return winner.remote;
	}
	throw protocolError(`jobAttach for ${winner.job.id} finished without an attached event`);
}

/** Wait for a kept job to reach a terminal state without streaming output chunks. */
export async function waitJob(connection: Connection, scope: string, id: string): Promise<KeptJob> {
	await requireKeptJobs(connection);
	const reply = await connection.request("jobAttach", { scope, id, from: 0, output: false });
	return parseJobReply(reply.json);
}

/** List kept jobs in `scope`, oldest first, including terminal jobs until removed or expired. */
export async function listJobs(connection: Connection, scope: string): Promise<KeptJob[]> {
	await requireKeptJobs(connection);
	const reply = await connection.request("jobList", { scope });
	return parseJobListReply(reply.json);
}

/**
 * Read a byte slice from a kept job's log file. Fails with `ENOENT` for an unknown id or `ERANGE` if `offset` exceeds
 * the current `end`.
 */
export async function readJobLog(
	connection: Connection,
	scope: string,
	id: string,
	options?: JobLogOptions,
): Promise<JobLog> {
	await requireKeptJobs(connection);
	const json: Json = {
		scope,
		id,
		...(options?.offset === undefined ? {} : { offset: options.offset }),
		...(options?.length === undefined ? {} : { length: options.length }),
	};
	const reply = await connection.request("jobLog", json);
	return parseJobLogReply(reply.json, reply.payload);
}

/**
 * Cancel a kept job, killing its process group/job tree and returning its terminal descriptor. Idempotent on already
 * terminal jobs (preserves their terminal state). Fails with `ENOENT` for an unknown id.
 */
export async function cancelJob(connection: Connection, scope: string, id: string): Promise<KeptJob> {
	await requireKeptJobs(connection);
	const reply = await connection.request("jobCancel", { scope, id });
	return parseJobReply(reply.json);
}

/**
 * Remove a terminal kept job's holder and runtime metadata without deleting `logPath`. Active jobs must be cancelled
 * first. Fails with `ENOENT` for an unknown id.
 */
export async function removeJob(connection: Connection, scope: string, id: string): Promise<void> {
	await requireKeptJobs(connection);
	await connection.request("jobRemove", { scope, id });
}
