import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import type { AgentSession } from "../core/agent-session.ts";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { type WorkingSessionHold, writeOwnedWorkingSession } from "../core/working-session.ts";
import { assertPrivateFilePath, atomicWriteFileSync } from "../utils/atomic-file.ts";
import { hashFileSync } from "../utils/streaming-file.ts";
import {
	type CompletedWorkingSession,
	WORKING_SESSION_LAUNCH_ENV,
	WORKING_SESSION_WORKER_ENV,
} from "./restart-protocol.ts";

export interface WorkingSessionTransport {
	path: string | undefined;
	exitPath: string | undefined;
	launch: string | undefined;
	worker: string | undefined;
}

/** Capture worker-owned transport before extension factories or tools can spawn children. */
export function consumeWorkingSessionEnvironment(): WorkingSessionTransport {
	const transport = {
		path: process.env.PI_WORKING_SESSION_SOCKET,
		exitPath: process.env.PI_WORKING_SESSION_EXIT_PATH,
		launch: process.env[WORKING_SESSION_LAUNCH_ENV],
		worker: process.env[WORKING_SESSION_WORKER_ENV],
	};
	delete process.env.PI_WORKING_SESSION_SOCKET;
	delete process.env.PI_WORKING_SESSION_EXIT_PATH;
	delete process.env[WORKING_SESSION_LAUNCH_ENV];
	delete process.env[WORKING_SESSION_WORKER_ENV];
	return transport;
}

function hasPath(value: string | undefined): value is string {
	return value !== undefined && value !== "";
}

function save(file: string, hold: WorkingSessionHold): void {
	hold.assertHeld();
	writeOwnedWorkingSession(file, hold.state);
	hold.assertHeld();
}

async function sendCompletion(
	statePath: string,
	sessionId: string,
	worker: string,
	launch: string | undefined,
): Promise<void> {
	if (launch === undefined || launch === "" || !process.send || !process.connected) {
		throw new Error("Native finalization requires the current CLI launcher");
	}
	const completed: CompletedWorkingSession = {
		path: statePath,
		digest: hashFileSync(statePath),
		sessionId,
		pid: process.pid,
		worker,
		launch,
	};
	const send = process.send.bind(process);
	await new Promise<void>((done, reject) => {
		send({ type: "pi:completed", completed }, (error) => (error ? reject(error) : done()));
	});
}

function acquireRequest(value: object) {
	if (
		!("path" in value) ||
		typeof value.path !== "string" ||
		!("boundary" in value) ||
		(value.boundary !== "turn" && value.boundary !== "settled")
	) {
		throw new Error("Invalid native working-session path or boundary");
	}
	assertPrivateFilePath(value.path);
	return { path: value.path, boundary: value.boundary } as const;
}

/** Local same-user capability transport. The workspace receives inline history and owns archives and sleep policy. */
export async function startWorkingSessionControl(
	runtime: AgentSessionRuntime,
	onFinalization?: (session: AgentSession) => Promise<boolean>,
	transport = consumeWorkingSessionEnvironment(),
): Promise<(() => Promise<void>) | undefined> {
	const { path, exitPath, launch } = transport;
	if (!hasPath(path) && !hasPath(exitPath)) {
		if (onFinalization) {
			runtime.setFinalization(async (session) => {
				await onFinalization(session);
			});
		}
		return;
	}
	if (process.platform === "win32") {
		throw new Error("Native working-session control requires Unix sockets");
	}
	const worker = transport.worker ?? randomUUID();
	const sockets = new Map<Socket, () => Promise<void>>();
	let cleanup = () => Promise.resolve();
	let finalized = false;
	if (hasPath(exitPath)) {
		assertPrivateFilePath(exitPath);
	}
	runtime.setFinalization(
		async (session: AgentSession) => {
			if (finalized) {
				return;
			}
			finalized = true;
			try {
				const restarting = await onFinalization?.(session);
				if (!hasPath(exitPath) || restarting === true) {
					return;
				}
				await saveOnQuit(session, exitPath);
			} finally {
				await cleanup();
			}
		},
		{ strictShutdown: hasPath(exitPath) },
	);
	async function saveOnQuit(session: AgentSession, file: string) {
		// Quit callers are already joined by the runtime; independent activity cannot be certified.
		if (!session.workingSessionReady || !session.isIdle || session.isSettling || session.workingSessionGate.busy) {
			return;
		}
		const hold = await session.acquireWorkingSession({ entries: "inline" });
		try {
			if (!hold.sleepReady) {
				return;
			}
			const statePath = `${file}.state`;
			save(statePath, hold);
			await cleanup();
			await sendCompletion(statePath, session.sessionId, worker, launch);
		} finally {
			await hold.release();
		}
	}
	if (!hasPath(path)) {
		return cleanup;
	}
	const guardPath = `${path}.guard`;
	assertPrivateFilePath(guardPath);
	// Never remove an existing socket belonging to another live launch.
	if (lstatSync(path, { throwIfNoEntry: false })) {
		throw new Error("Native working-session socket already exists");
	}
	assertPrivateFilePath(path);
	const server = createServer((socket) => {
		socket.setEncoding("utf8");
		let text = "";
		let acquiring = false;
		let hold: WorkingSessionHold | undefined;
		let token: string | undefined;
		let guardPublished = false;
		let released = false;
		const controller = new AbortController();
		const reply = (value: object) => socket.write(`${JSON.stringify(value)}\n`);
		const mark = (valid: boolean, reason?: string) => {
			atomicWriteFileSync(
				guardPath,
				`${JSON.stringify({ version: 1, token, pid: process.pid, worker, launch, valid, reason })}\n`,
			);
			guardPublished = true;
		};
		const release = async () => {
			if (released) {
				return;
			}
			released = true;
			try {
				if (guardPublished) {
					mark(false, "released");
				}
			} finally {
				await hold?.release();
				hold = undefined;
				controller.abort();
			}
		};
		sockets.set(socket, release);
		socket.on("error", () => {
			/* The close handler releases the hold. */
		});
		socket.on("close", () => {
			sockets.delete(socket);
			void release().catch((error: unknown) =>
				console.error(`Native working-session release failed: ${String(error)}`),
			);
		});
		const handleRequest = (line: string) => {
			const value: unknown = JSON.parse(line);
			if (value === null || typeof value !== "object" || !("action" in value)) {
				throw new Error("Invalid native working-session request");
			}
			if (value.action === "release") {
				if (!hold || !("token" in value) || value.token !== token) {
					throw new Error("Working-session token mismatch");
				}
				void release()
					.then(() => socket.end(`${JSON.stringify({ ok: true })}\n`))
					.catch((error: unknown) => socket.destroy(new Error(String(error))));
			} else if (value.action === "acquire") {
				if (acquiring) {
					throw new Error("Only one acquisition is allowed per connection");
				}
				const { path: statePath, boundary } = acquireRequest(value);
				acquiring = true;
				token = randomUUID();
				void runtime.session
					.acquireWorkingSession({
						boundary,
						entries: "inline",
						signal: controller.signal,
						onInvalidate: (reason) => mark(false, reason),
					})
					.then(async (acquired) => {
						hold = acquired;
						try {
							save(statePath, acquired);
							mark(true);
							acquired.invalidated.addEventListener(
								"abort",
								() => reply({ invalidated: true, token, reason: String(acquired.invalidated.reason) }),
								{ once: true },
							);
							reply({
								ok: true,
								path: statePath,
								boundary: acquired.boundary,
								token,
								pid: process.pid,
								worker,
								launch,
								guardPath,
								sleepReady: acquired.sleepReady,
								blockers: acquired.blockers,
							});
						} catch (error) {
							await release();
							throw error;
						}
					})
					.catch((error: unknown) => {
						if (!socket.destroyed) {
							socket.end(`${JSON.stringify({ ok: false, error: String(error) })}\n`);
						}
					});
			} else {
				throw new Error("Unknown native working-session action");
			}
		};
		socket.on("data", (chunk: string) => {
			text += chunk;
			if (Buffer.byteLength(text) > 64 * 1024) {
				socket.destroy();
				return;
			}
			while (true) {
				const end = text.indexOf("\n");
				if (end === -1) {
					break;
				}
				const line = text.slice(0, end);
				text = text.slice(end + 1);
				try {
					handleRequest(line);
				} catch (error) {
					reply({ ok: false, error: String(error) });
				}
			}
		});
	});
	await new Promise<void>((done, reject) => {
		server.once("error", reject);
		server.listen(path, done);
	});
	chmodSync(path, 0o600);
	server.unref();
	let closed = false;
	cleanup = async () => {
		if (closed) {
			return;
		}
		closed = true;
		for (const [socket, release] of sockets) {
			await release();
			socket.destroy();
		}
		await new Promise<void>((done) => {
			server.close(() => done());
		});
		rmSync(path, { force: true });
		rmSync(guardPath, { force: true });
	};
	return cleanup;
}
