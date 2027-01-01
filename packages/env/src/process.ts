import { type Connection, RemoteError } from "./connection.ts";
import { RemoteInput } from "./input.ts";

/** Module-internal input for a transport handing off a frame it owns. */
export const writeProcessFrame = Symbol("writeProcessFrame");

export interface ProcessOptions {
	/** Cancels the start. Once started, the process belongs to the caller until close or exit. */
	signal?: AbortSignal | undefined;
	/** Working directory of the program; it must exist. */
	cwd: string;
	/** Program and arguments, run directly without a shell. */
	argv: readonly string[];
	/** Added to the daemon's environment, or the whole environment with `inheritEnv: false`. */
	env?: Record<string, string>;
	inheritEnv?: boolean;
	/** The program's stdout, raw bytes in order. */
	onStdout: (bytes: Uint8Array) => void;
	/** The program's stderr, raw bytes in order. */
	onStderr?: (bytes: Uint8Array) => void;
}

/**
 * A program running with plain pipes in a pi-env daemon, for programs that speak a protocol on stdin and stdout. It
 * ends when the program exits, `close()` kills it, or the connection is lost (the daemon then kills it). When the
 * program exits, the daemon kills whatever it started in its process group, so a wrapper such as `npx` that exits
 * leaves nothing running.
 */
export class RemoteProcess {
	readonly pid: number;
	/** The exit code; rejects with the daemon's error, with code `aborted` after `close()`. */
	readonly exited: Promise<number>;
	readonly #connection: Connection;
	readonly #id: number;
	readonly #session: number;
	readonly #abort: AbortController;
	readonly #input: RemoteInput;

	constructor(
		connection: Connection,
		id: number,
		session: number,
		pid: number,
		exited: Promise<number>,
		abort: AbortController,
	) {
		this.#connection = connection;
		this.#id = id;
		this.#session = session;
		this.pid = pid;
		this.exited = exited;
		this.#abort = abort;
		this.#input = new RemoteInput((bytes) => this.#request("processWrite", bytes));
	}

	/** Write to stdin in order. Await before producing more input to let a slow program pace the producer. */
	write(data: Uint8Array | string): Promise<void> {
		return this.#input.write(data);
	}

	[writeProcessFrame](frame: Uint8Array): Promise<void> {
		return this.#input.write(frame, "owned");
	}

	/** Close the program's stdin after the input written before it. */
	closeStdin(): Promise<void> {
		return this.#input.close(() => this.#request("processCloseStdin"));
	}

	/** Kill the program and its process group. */
	close(): void {
		this.#abort.abort();
	}

	#request(op: string, payload?: Uint8Array) {
		return this.#connection.request(
			op,
			{ target: this.#id },
			{ session: this.#session, ...(payload ? { payload } : {}) },
		);
	}
}

/**
 * Start a program with plain pipes in the daemon behind `connection`. Fails with `not_supported` when the daemon was
 * released before the `process` operation.
 */
export async function openProcess(connection: Connection, options: ProcessOptions): Promise<RemoteProcess> {
	if (options.signal?.aborted) throw new RemoteError({ code: "aborted", message: "aborted" });
	const { features } = await connection.info(options.signal);
	if (!features?.includes("process")) {
		throw new RemoteError({ code: "not_supported", message: "The pi-env daemon cannot run processes; update it" });
	}
	if (options.signal?.aborted) throw new RemoteError({ code: "aborted", message: "aborted" });
	const abort = new AbortController();
	const started = Promise.withResolvers<RemoteProcess>();
	const cancelStart = () => {
		abort.abort();
		started.reject(new RemoteError({ code: "aborted", message: "aborted" }));
	};
	options.signal?.addEventListener("abort", cancelStart, { once: true });
	let request: { id: number; session: number } | undefined;
	const exited = connection
		.request(
			"process",
			{
				cwd: options.cwd,
				argv: options.argv,
				...(features.includes("inputAck") ? { inputAck: true } : {}),
				...(options.env === undefined ? {} : { env: options.env }),
				...(options.inheritEnv === undefined ? {} : { inheritEnv: options.inheritEnv }),
			},
			{
				signal: abort.signal,
				onStart: (id, session) => {
					request = { id, session };
				},
				onEvent: (json, payload) => {
					if (json.kind === "output") {
						if (json.stream === "stderr") options.onStderr?.(payload);
						else options.onStdout(payload);
					} else if (json.kind === "started" && request) {
						options.signal?.removeEventListener("abort", cancelStart);
						started.resolve(
							new RemoteProcess(connection, request.id, request.session, Number(json.pid), exited, abort),
						);
					}
				},
			},
		)
		.then((reply) => Number(reply.json.exitCode));
	// Failing before it started rejects the open; afterwards, `exited` carries it.
	exited.catch(started.reject);
	try {
		return await started.promise;
	} finally {
		options.signal?.removeEventListener("abort", cancelStart);
	}
}
