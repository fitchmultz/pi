import { connect } from "node:net";
import { isAbsolute, resolve } from "node:path";

export const RESTART_SOCKET_ENV = "PI_RESTART_SOCKET";
export const RESTART_HANDOFF_ENV = "PI_RESTART_HANDOFF";
export const MANAGED_CLI_ENV = "PI_MANAGED_CLI";
export const MAX_RESTART_BYTES = 64 * 1024;
export const WORKING_SESSION_LAUNCH_ENV = "PI_WORKING_SESSION_LAUNCH";
export const WORKING_SESSION_WORKER_ENV = "PI_WORKING_SESSION_WORKER";
/** Launcher-written, bootstrap-consumed: this launcher acknowledges readiness and honors exit intent. */
export const MANAGED_PROTOCOL_ENV = "PI_MANAGED_PROTOCOL";
export const MANAGED_PROTOCOL_VERSION = "1";
export const MANAGED_INVOCATION_ENV = "PI_MANAGED_INVOCATION";
export const MANAGED_WORKER_ENV = "PI_MANAGED_WORKER";

export const RESTART_STARTUP_STAGES = [
	"reading the saved session",
	"loading settings and extensions",
	"starting the terminal",
	"checking for fd and rg",
	"starting extensions and discovering resources",
	"rendering the transcript",
] as const;

export type RestartStartupStage = (typeof RESTART_STARTUP_STAGES)[number];

/** Ordered milestones refresh the launcher's stall timer but never signal readiness. */
export function reportRestartStartup(stage: RestartStartupStage): void {
	if (!process.send || !process.connected) {
		return;
	}
	const message: RestartWorkerMessage = { type: "pi:startup", stage };
	process.send(message, () => {
		/* Best effort. Startup milestones do not require acknowledgement. */
	});
}

/** Monotonic intra-stage progress refreshes the launcher's stall timer without signaling readiness. */
export function reportRestartStartupProgress(stage: RestartStartupStage, completed: number): void {
	if (!process.send || !process.connected || !Number.isSafeInteger(completed) || completed <= 0) {
		return;
	}
	const message: RestartWorkerMessage = { type: "pi:startup-progress", stage, completed };
	process.send(message, () => {
		/* Best effort. Startup progress does not require acknowledgement. */
	});
}

/** Headless modes become ready only after their native owner and extensions bind. */
export async function notifyCliReady(): Promise<void> {
	if (process.env[MANAGED_CLI_ENV] !== "1" || !process.send || !process.connected) {
		return;
	}
	const send = process.send.bind(process);
	await new Promise<void>((done, reject) => {
		send({ type: "pi:ready" }, (error) => (error ? reject(error) : done()));
	});
}

export interface CompletedWorkingSession {
	path: string;
	digest: string;
	sessionId: string;
	pid: number;
	worker: string;
	launch: string;
}

export interface RestartRequest {
	message?: string;
	runtime?: string;
	extensions?: string[];
	sessionId?: string;
}

export interface RestartSession {
	sessionFile: string;
	sessionId: string;
	workingSession: string;
}

export interface RestartHandoff extends RestartSession {
	message?: string;
	failure?: string;
	extensions?: string[];
}

export type RestartWorkerMessage =
	| { type: "pi:ready" }
	| { type: "pi:startup"; stage: RestartStartupStage }
	| { type: "pi:startup-progress"; stage: RestartStartupStage; completed: number }
	// The user chose to exit: an unready replacement's exit is final, not a failed start, even past its deadline.
	| { type: "pi:exit" }
	| { type: "pi:completed"; completed: CompletedWorkingSession }
	| { type: "pi:restart"; request: RestartRequest; session: RestartSession };

/** Sent only by a launcher that advertised {@link MANAGED_PROTOCOL_ENV}: readiness was accepted and rollback retired. */
export type RestartLauncherMessage = { type: "pi:accepted" };

/** Wire check shared by the worker's restart message and the launcher's handoff: both must name complete native state. */
export function isRestartSession(value: unknown): value is RestartSession {
	return (
		value !== null &&
		typeof value === "object" &&
		"sessionFile" in value &&
		typeof value.sessionFile === "string" &&
		"sessionId" in value &&
		typeof value.sessionId === "string" &&
		value.sessionId !== "" &&
		"workingSession" in value &&
		typeof value.workingSession === "string" &&
		isAbsolute(value.workingSession)
	);
}

export function parseRestartHandoff(encoded: string): RestartHandoff {
	const value: unknown = JSON.parse(encoded);
	if (!isRestartSession(value)) {
		throw new Error("Invalid restart handoff: complete native working-session state is required");
	}
	// The optional fields are still unchecked wire input.
	const fields: Partial<Record<keyof RestartHandoff, unknown>> = value;
	for (const key of ["message", "failure"] as const) {
		if (fields[key] !== undefined && typeof fields[key] !== "string") {
			throw new Error(`Invalid restart handoff ${key}`);
		}
	}
	if (
		fields.extensions !== undefined &&
		(!Array.isArray(fields.extensions) || !fields.extensions.every((path) => typeof path === "string"))
	) {
		throw new Error("Invalid restart handoff extensions");
	}
	return value;
}

function isRequestObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateRestartFields(
	request: Record<string, unknown>,
): asserts request is Record<string, unknown> & Pick<RestartRequest, "runtime" | "message" | "sessionId"> {
	for (const key of Object.keys(request)) {
		if (!["message", "runtime", "extensions", "sessionId"].includes(key)) {
			throw new Error(`Unknown restart option: ${key}`);
		}
	}
	for (const key of ["message", "runtime", "sessionId"] as const) {
		if (request[key] !== undefined && (typeof request[key] !== "string" || request[key].length > 8192)) {
			throw new Error(`Restart ${key} must be a string of at most 8192 characters`);
		}
	}
}

export function parseRestartRequest(request: unknown): RestartRequest {
	if (!isRequestObject(request)) {
		throw new Error("Restart request must be an object");
	}
	validateRestartFields(request);

	if (request.runtime !== undefined && !isAbsolute(request.runtime)) {
		throw new Error("Restart runtime must be an absolute package directory");
	}
	if (
		request.extensions !== undefined &&
		(!Array.isArray(request.extensions) ||
			request.extensions.length > 128 ||
			request.extensions.some(
				(path: unknown) => typeof path !== "string" || (!isAbsolute(path) && !path.startsWith("builtin:")),
			))
	) {
		throw new Error("Restart extensions must be absolute local paths or builtin:<name>");
	}
	if (Buffer.byteLength(JSON.stringify(request)) > MAX_RESTART_BYTES) {
		throw new Error("Restart request is too large");
	}
	return request;
}

export function parseRestartCommand(args: string[], cwd: string): RestartRequest {
	const request: RestartRequest = {};
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		const value = args.at(++i);
		if (value === undefined) {
			throw new Error(`Missing value for ${flag}`);
		}
		if (flag === "--message") {
			request.message = value;
		} else if (flag === "--runtime") {
			request.runtime = resolve(cwd, value);
		} else if (flag === "--extension" || flag === "-e") {
			request.extensions ??= [];
			request.extensions.push(value.startsWith("builtin:") ? value : resolve(cwd, value));
		} else {
			throw new Error(`Unknown restart option: ${flag}`);
		}
	}
	return parseRestartRequest(request);
}

/** The reply acknowledges queueing, not successful activation. */
export async function requestRestart(socketPath: string, request: RestartRequest): Promise<string> {
	parseRestartRequest(request);
	return new Promise((resolvePromise, reject) => {
		const socket = connect(socketPath);
		let response = "";
		socket.setEncoding("utf8");
		socket.setTimeout(5000, () => socket.destroy(new Error("Timed out requesting Pi restart")));
		socket.on("error", reject);
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk: string) => {
			response += chunk;
			if (Buffer.byteLength(response) > MAX_RESTART_BYTES) {
				socket.destroy(new Error("Restart response is too large"));
			}
		});
		socket.on("end", () => {
			try {
				const result: unknown = JSON.parse(response);
				if (
					result === null ||
					typeof result !== "object" ||
					!("message" in result) ||
					typeof result.message !== "string"
				) {
					throw new Error("Invalid restart response");
				}
				if (!("ok" in result) || result.ok !== true) {
					throw new Error(result.message);
				}
				resolvePromise(result.message);
			} catch (error) {
				reject(error);
			}
			socket.destroy();
		});
	});
}
