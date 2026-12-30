import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection, isConnectionLost, RemoteError, type Transport, type TransportEvents } from "../src/connection.ts";
import { RemoteExecutionEnv } from "../src/remote-env.ts";
import { daemon } from "./daemon.ts";

const connections: Connection[] = [];
afterAll(() => {
	for (const connection of connections) connection.close();
});

/** A connection whose "daemon" is a Node script; the script receives `serve --token <hex>` as its arguments. */
function connect(script: string | (() => string), onLog?: (text: string) => void): Connection {
	const connection = new Connection({
		command: async () => [process.execPath, "-e", typeof script === "string" ? script : script()],
		...(onLog === undefined ? {} : { onLog }),
	});
	connections.push(connection);
	return connection;
}

/** A script that writes `stderr` and exits with `code` once the write is flushed. */
function failing(stderr: string, code = 1): string {
	return `process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(${code}));`;
}

/** Whether a process with this pid exists (signal 0 only checks, on every platform). */
function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function startError(connection: Connection): Promise<Error> {
	try {
		await connection.info();
	} catch (error) {
		if (error instanceof Error) return error;
		throw error;
	}
	throw new Error("The start did not fail");
}

/**
 * Speaks the daemon's sync line and framing. `hello` gets `helloReply` (a result, or an error frame). The next request
 * makes it exit while a process it started keeps stdout and stderr open for a few seconds.
 */
function fakeDaemon(helloReply: "result" | "error"): string {
	return `
const { spawn } = require("node:child_process");
const token = process.argv[process.argv.indexOf("--token") + 1];
process.stdout.write("PI-ENV " + token + "\\n");
function frame(type, id, json) {
	const body = Buffer.from(JSON.stringify(json));
	const header = Buffer.alloc(13);
	header.writeUInt32BE(9 + body.length, 0);
	header.writeUInt8(type, 4);
	header.writeUInt32BE(id, 5);
	header.writeUInt32BE(body.length, 9);
	return Buffer.concat([header, body]);
}
let buffered = Buffer.alloc(0);
let requests = 0;
process.stdin.on("data", (chunk) => {
	buffered = Buffer.concat([buffered, chunk]);
	while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
		const length = buffered.readUInt32BE(0);
		const type = buffered.readUInt8(4);
		const id = buffered.readUInt32BE(5);
		buffered = buffered.subarray(4 + length);
		if (type !== 1) continue;
		if (++requests === 1) {
			const info = { protocol: 1, version: "test", os: "linux", arch: "x86_64", home: "/", tmpdir: "/tmp",
				separator: "/", cwd: "/", driveCwds: {}, pid: process.pid };
			const refusal = { code: "EINVAL", message: "hello refused", path: "/daemon", extra: 1 };
			process.stdout.write(${JSON.stringify(helloReply)} === "result" ? frame(2, id, info) : frame(3, id, refusal));
			continue;
		}
		spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();
		process.exit(0);
	}
});
`;
}

describe("Connection start failures", () => {
	it("includes the end of stderr when the daemon exits before it is ready", async () => {
		const error = await startError(connect(failing("ssh: Permission denied (publickey).\n", 255)));
		expect(isConnectionLost(error)).toBe(true);
		expect(error.message).toBe(
			"pi-env exited with code 255 before it was ready\nremote stderr:\nssh: Permission denied (publickey).",
		);
	});

	it("keeps the message unchanged when the daemon wrote nothing printable to stderr", async () => {
		expect((await startError(connect("process.exit(3);"))).message).toBe(
			"pi-env exited with code 3 before it was ready",
		);
		expect((await startError(connect(failing(" \n\u0007\u001b[0m\n", 3)))).message).toBe(
			"pi-env exited with code 3 before it was ready",
		);
	});

	it("drops terminal escapes and C0 and C1 control characters, keeping other text", async () => {
		const stderr =
			"\u001b[31mred\u001b[0m\r\nbell\u0007 del\u007f\tc1:\u0085\u009d end\nÜberprüfung fehlgeschlagen ✗\n\n";
		const error = await startError(connect(failing(stderr)));
		expect(error.message).toBe(
			"pi-env exited with code 1 before it was ready\nremote stderr:\nred\nbell del\tc1: end\nÜberprüfung fehlgeschlagen ✗",
		);
	});

	it("keeps only the last 20 lines of stderr", async () => {
		const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);
		const error = await startError(connect(failing(`${lines.join("\n")}\n`)));
		expect(error.message).toBe(
			`pi-env exited with code 1 before it was ready\nremote stderr:\n${lines.slice(10).join("\n")}`,
		);
	});

	it("keeps only the last 2000 characters of stderr", async () => {
		const error = await startError(connect(failing(`first\n${"x".repeat(5000)}\n`)));
		const tail = error.message.split("\nremote stderr:\n")[1] ?? "";
		expect(tail).toBe("x".repeat(1999));
	});

	it("passes stderr to onLog unchanged", async () => {
		const logged: string[] = [];
		await startError(connect(failing("\u001b[31mred\u001b[0m\n"), (text) => logged.push(text)));
		expect(logged.join("")).toBe("\u001b[31mred\u001b[0m\n");
	});

	// #10716: acknowledge the first stderr read before writing the remaining UTF-8 bytes.
	it.each(["\u00e9", "\u9519", "\u{1f600}"])("decodes %s split across stderr chunks", async (character) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-env-stderr-"));
		const acknowledged = join(directory, "logged");
		const stderr = `prefix ${character} suffix\n`;
		const bytes = Buffer.from(stderr);
		const split = Buffer.byteLength("prefix ") + 1;
		const logged: string[] = [];
		const connection = connect(
			`
const { existsSync } = require("node:fs");
const bytes = Buffer.from(${JSON.stringify([...bytes])});
const timeout = setTimeout(() => process.exit(99), 3000);
process.stderr.write(bytes.subarray(0, ${split}));
const poll = setInterval(() => {
	if (!existsSync(${JSON.stringify(acknowledged)})) return;
	clearInterval(poll);
	clearTimeout(timeout);
	process.stderr.write(bytes.subarray(${split}), () => process.exit(7));
}, 5);
`,
			(text) => {
				logged.push(text);
				if (!existsSync(acknowledged)) writeFileSync(acknowledged, "");
			},
		);
		try {
			const error = await startError(connection);
			expect(logged.length).toBeGreaterThanOrEqual(2);
			expect(logged.join("")).toBe(stderr);
			expect(error.message).toBe(
				`pi-env exited with code 7 before it was ready\nremote stderr:\n${stderr.trimEnd()}`,
			);
		} finally {
			connection.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("flushes an incomplete UTF-8 character when stderr ends", async () => {
		const logged: string[] = [];
		const error = await startError(
			connect("process.stderr.write(Buffer.from([0x78, 0xf0, 0x9f]), () => process.exit(7));", (text) =>
				logged.push(text),
			),
		);
		expect(logged.join("")).toBe("x\uFFFD");
		expect(error.message).toBe("pi-env exited with code 7 before it was ready\nremote stderr:\nx\uFFFD");
	});

	it("reports only the stderr of the attempt that failed", async () => {
		let attempt = 0;
		const connection = connect(() => failing(`failure ${++attempt}\n`));
		expect((await startError(connection)).message).toContain("failure 1");
		const second = await startError(connection);
		expect(second.message).toContain("failure 2");
		expect(second.message).not.toContain("failure 1");
	});

	it("keeps the fields of a hello the daemon refused", async () => {
		const connection = connect(fakeDaemon("error"));
		for (let attempt = 0; attempt < 2; attempt++) {
			const error = await startError(connection);
			if (!(error instanceof RemoteError)) throw error;
			expect(error.code).toBe("EINVAL");
			expect(error.path).toBe("/daemon");
			expect(error.fields.extra).toBe(1);
			expect(error.message.startsWith("hello refused")).toBe(true);
			expect(isConnectionLost(error)).toBe(false);
		}
	});

	it("reports a daemon that cannot be started as a spawn error", async () => {
		const connection = new Connection({ command: ["/nonexistent/pi-env"] });
		connections.push(connection);
		const error = await startError(connection);
		if (!(error instanceof RemoteError)) throw error;
		expect(error.code).toBe("spawn_error");
		expect(isConnectionLost(error)).toBe(true);
	});
});

describe("Connection of a ready daemon", () => {
	it("takes the execution target from the connected daemon's hello", async () => {
		const connection = connect(fakeDaemon("result"));
		const info = await connection.info();
		const env = new RemoteExecutionEnv({
			connection,
			id: "test",
			cwd: info.home,
			...RemoteExecutionEnv.target(info),
		});
		expect([env.os, env.arch]).toEqual(["linux", "x64"]);
	});

	it("fails pending requests as soon as the daemon exits, even while its pipes stay open", async () => {
		let starts = 0;
		const connection = connect(() => {
			starts++;
			return fakeDaemon("result");
		});
		await connection.info();
		const started = Date.now();
		const outcome = await connection.request("lstat", { path: "/" }).then(
			() => undefined,
			(error: unknown) => error,
		);
		if (!(outcome instanceof Error)) throw new Error("The request did not fail");
		expect(isConnectionLost(outcome)).toBe(true);
		expect(outcome.message).toBe("pi-env connection lost");
		// The process the daemon started holds its pipes for 3 s; the request must not wait for them.
		expect(Date.now() - started).toBeLessThan(2000);
		// The daemon may have acted on the request, so its outcome stays unknown: it is not sent again to a new daemon.
		expect(starts).toBe(1);
	});
});

describe("Connection timeouts", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function replyFrame(type: number, id: number, json: Record<string, unknown>): Buffer {
		const body = Buffer.from(JSON.stringify(json));
		const header = Buffer.alloc(13);
		header.writeUInt32BE(9 + body.length, 0);
		header.writeUInt8(type, 4);
		header.writeUInt32BE(id, 5);
		header.writeUInt32BE(body.length, 9);
		return Buffer.concat([header, body]);
	}

	it("keeps dispatching buffered replies when an event consumer throws", async () => {
		let batch = () => {};
		const connection = new Connection({
			transport: async (token, events) => {
				events.data(Buffer.from(`PI-ENV ${token}\n`));
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						if (id === 1) events.data(replyFrame(2, id, { protocol: 1 }));
						if (id === 3) {
							batch = () => events.data(Buffer.concat([replyFrame(4, 2, {}), replyFrame(2, 3, { ok: true })]));
						}
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		const event = connection.request(
			"exec",
			{},
			{
				onEvent: () => {
					throw new Error("consumer failed");
				},
			},
		);
		const other = connection.request("info", {});
		await vi.advanceTimersByTimeAsync(0);
		batch();
		await expect(event).rejects.toThrow("consumer failed");
		await expect(other).resolves.toMatchObject({ json: { ok: true } });
	});

	/** Delay the first reply after hello. Record follow-up requests even after the caller has settled. */
	function delayedReply() {
		const sent = Promise.withResolvers<(json: Record<string, unknown>) => void>();
		const followups: unknown[] = [];
		const connection = new Connection({
			transport: async (token, events) => {
				events.data(Buffer.from(`PI-ENV ${token}\n`));
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						if (id === 1) events.data(replyFrame(2, id, { protocol: 1, os: "linux" }));
						else if (id === 2) sent.resolve((json) => events.data(replyFrame(2, id, json)));
						else followups.push(JSON.parse(bytes.toString("utf8", 13, 13 + bytes.readUInt32BE(9))));
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		return { connection, sent: sent.promise, followups };
	}

	it.each([
		["open", { mode: "read" }],
		["opendir", {}],
		["write", { stage: true }],
		["write", { keep: true }],
		["searchOpen", {}],
	] as const)("closes a late %s handle after its caller has settled", async (op, options) => {
		const { connection, sent, followups } = delayedReply();
		const controller = new AbortController();
		const result = connection.request(op, { path: "/file", ...options }, { signal: controller.signal });
		const reply = await sent;
		const aborted = expect(result).rejects.toMatchObject({ code: "aborted" });
		controller.abort();
		await vi.advanceTimersByTimeAsync(1100);
		await aborted;
		expect(followups).toEqual([]);
		reply({ handle: 47 });
		expect(followups).toEqual([{ op: "close", handle: 47 }]);
	});

	it.each(["writeFile", "appendFile"] as const)("waits for an already sent single-chunk %s", async (method) => {
		const controller = new AbortController();
		const { connection, sent } = delayedReply();
		const env = new RemoteExecutionEnv({ os: "linux", arch: "x64", connection, id: "test", cwd: "/" });
		const write = env[method]("/log", "record\n", withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
		const acknowledge = await sent;
		controller.abort();
		await vi.advanceTimersByTimeAsync(2500);
		expect(await Promise.race([write, Promise.resolve("pending")])).toBe("pending");
		acknowledge({});
		await expect(write).resolves.toMatchObject(
			method === "appendFile" ? { ok: false, error: { code: "aborted" } } : { ok: true },
		);
	});

	it.each(["open", "pread", "opendir", "readdir", "write", "stageChunk", "close"])(
		"bounds cancellation when the daemon stops answering at %s",
		async (stall) => {
			const controller = new AbortController();
			const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
			const sent: string[] = [];
			const connection = new Connection({
				transport: async (token, events) => {
					events.data(Buffer.from(`PI-ENV ${token}\n`));
					return {
						write(data) {
							const bytes = Buffer.from(data);
							if (bytes[4] !== 1) return;
							const id = bytes.readUInt32BE(5);
							const { op } = JSON.parse(bytes.toString("utf8", 13, 13 + bytes.readUInt32BE(9))) as {
								op: string;
							};
							sent.push(op);
							if (op === stall) controller.abort();
							if (controller.signal.aborted) return;
							events.data(
								replyFrame(
									2,
									id,
									op === "hello"
										? { protocol: 1, os: "linux", features: ["stagedWrite"] }
										: { handle: 1, stat: { kind: "file", size: 1 } },
								),
							);
						},
						close() {},
					};
				},
			});
			connections.push(connection);
			const env = new RemoteExecutionEnv({ os: "linux", arch: "x64", connection, id: "test", cwd: "/" });
			const result = ["write", "stageChunk", "commit"].includes(stall)
				? env.writeFile("/file", new Uint8Array(600_000), context)
				: stall === "opendir" || stall === "readdir"
					? env.listDir("/", context)
					: env.readTextFile("/file", context);
			await vi.advanceTimersByTimeAsync(2500);
			expect(sent).toContain(stall);
			expect(await Promise.race([result, Promise.resolve("stalled")])).toMatchObject({
				ok: false,
				error: { code: "aborted" },
			});
		},
	);

	it("waits for a dispatched staged commit instead of reporting cancellation while the daemon is silent", async () => {
		const controller = new AbortController();
		const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		const connection = new Connection({
			transport: async (token, events) => {
				events.data(Buffer.from(`PI-ENV ${token}\n`));
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						const { op } = JSON.parse(bytes.toString("utf8", 13, 13 + bytes.readUInt32BE(9))) as {
							op: string;
						};
						if (op === "commit") {
							controller.abort();
							return;
						}
						if (controller.signal.aborted) return;
						events.data(
							replyFrame(
								2,
								id,
								op === "hello"
									? { protocol: 1, os: "linux", features: ["stagedWrite"] }
									: { handle: 1, stat: { kind: "file", size: 1 } },
							),
						);
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		const env = new RemoteExecutionEnv({ os: "linux", arch: "x64", connection, id: "test", cwd: "/" });
		const result = env.writeFile("/file", new Uint8Array(600_000), context);
		await vi.advanceTimersByTimeAsync(2500);
		expect(await Promise.race([result, Promise.resolve("stalled")])).toBe("stalled");
		await connection.close();
		await expect(result).resolves.toMatchObject({ ok: false, error: { code: "unknown" } });
	});

	/** A transport whose daemon answers `hello` only when `answer` is called. */
	function slowDaemon(): { connection: Connection; answer: () => void } {
		let answer = () => {};
		const connection = new Connection({
			transport: async (token, events) => {
				let hello: number | undefined;
				answer = () => {
					events.data(Buffer.from(`PI-ENV ${token}\n`));
					const info = { protocol: 1, version: "test", os: "linux", arch: "x86_64", home: "/", tmpdir: "/tmp" };
					events.data(replyFrame(2, hello!, info));
				};
				return {
					write: (data) => {
						const bytes = Buffer.from(data);
						if (bytes.readUInt8(4) === 1) hello ??= bytes.readUInt32BE(5);
					},
					close: () => {},
				};
			},
		});
		connections.push(connection);
		return { connection, answer: () => answer() };
	}

	// #12648: the silence limit (30 s) applied before hello and cut the 60 s start short.
	it("lets the daemon take longer than the silence limit to answer hello", async () => {
		const { connection, answer } = slowDaemon();
		const info = connection.info();
		await vi.advanceTimersByTimeAsync(40_000);
		answer();
		expect((await info).protocol).toBe(1);
	});

	it("fails the start after 60 s without hello", async () => {
		const { connection } = slowDaemon();
		const info = connection.info().catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(60_000);
		const error = await info;
		expect(isConnectionLost(error)).toBe(true);
		expect((error as Error).message).toBe("pi-env did not answer within 60 s");
	});

	it("counts a ready daemon silent for over 30 s as lost", async () => {
		const { connection, answer } = slowDaemon();
		const info = connection.info();
		await vi.advanceTimersByTimeAsync(40_000);
		answer();
		await info;
		const pending = connection.request("lstat", { path: "/" }).catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(35_000);
		const error = await pending;
		expect(isConnectionLost(error)).toBe(true);
		expect((error as Error).message).toBe("pi-env connection timed out");
	});
});

describe("Connection close", () => {
	it("resolves once the daemon's process exited", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-env-close-"));
		const started = join(directory, "started");
		try {
			// A daemon that never says hello and takes a moment to exit when stopped. Windows has no SIGTERM handlers
			// (`kill` terminates at once), so there the delay is not exercised, but the process must still be gone.
			const connection = connect(`
const { renameSync, writeFileSync } = require("node:fs");
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
writeFileSync(${JSON.stringify(`${started}.tmp`)}, String(process.pid));
renameSync(${JSON.stringify(`${started}.tmp`)}, ${JSON.stringify(started)});
setInterval(() => {}, 1000);
`);
			const starting = connection.info().catch((error: unknown) => error);
			while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 10));
			const pid = Number(readFileSync(started, "utf8"));
			await connection.close();
			expect(isRunning(pid)).toBe(false);
			expect((await starting) instanceof RemoteError).toBe(true);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("lets the daemon clean up before it exits", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-env-close-"));
		const cleaned = join(directory, "cleaned");
		try {
			// A daemon that cleans up when its input ends or `SIGTERM` arrives, as pi-env's ends what its commands started.
			// On Windows `kill` terminates at once, so the daemon must get to its input's end first.
			const connection = connect(`
const { writeFileSync } = require("node:fs");
const cleanUp = () => setTimeout(() => {
	writeFileSync(${JSON.stringify(cleaned)}, "");
	process.exit(0);
}, 100);
process.stdin.on("end", cleanUp).resume();
process.on("SIGTERM", cleanUp);
setInterval(() => {}, 1000);
`);
			const starting = connection.info().catch((error: unknown) => error);
			await new Promise((resolve) => setTimeout(resolve, 500));
			await connection.close();
			expect(existsSync(cleaned)).toBe(true);
			await starting;
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("stops a start in flight through its signal and waits for it", async () => {
		let stopped = false;
		const connection = new Connection({
			command: (signal) =>
				new Promise((_resolve, reject) =>
					signal.addEventListener("abort", () =>
						setTimeout(() => {
							stopped = true;
							reject(new Error("stopped"));
						}, 50),
					),
				),
		});
		connections.push(connection);
		const starting = connection.info().catch((error: unknown) => error);
		await connection.close();
		expect(stopped).toBe(true);
		expect((await starting) as Error).toMatchObject({ message: "Connection closed" });
	});

	it.skipIf(process.platform === "win32")(
		"escalates SIGTERM to SIGKILL when a daemon ignores SIGTERM on close",
		async () => {
			const directory = mkdtempSync(join(tmpdir(), "pi-env-close-sigkill-"));
			const started = join(directory, "started");
			try {
				const connection = connect(`
const { renameSync, writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {});
process.stdin.resume();
writeFileSync(${JSON.stringify(`${started}.tmp`)}, String(process.pid));
renameSync(${JSON.stringify(`${started}.tmp`)}, ${JSON.stringify(started)});
setInterval(() => {}, 1000);
`);
				const starting = connection.info().catch((error: unknown) => error);
				while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 10));
				const pid = Number(readFileSync(started, "utf8"));
				const closedAt = Date.now();
				await connection.close();
				expect(Date.now() - closedAt).toBeLessThan(8000);
				expect(isRunning(pid)).toBe(false);
				expect((await starting) instanceof RemoteError).toBe(true);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
		15_000,
	);

	it("never starts a daemon whose command resolves after close, and stays closed", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-env-close-"));
		const started = join(directory, "started");
		const command = Promise.withResolvers<readonly string[]>();
		let computed = 0;
		const connection = new Connection({
			command: () => {
				computed++;
				return command.promise;
			},
		});
		connections.push(connection);
		try {
			// Closed while the command is computed, as `sshConnection` detects and deploys before each start.
			const waiting = startError(connection);
			connection.close();
			command.resolve([process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(started)}, "")`]);
			const error = await waiting;
			expect(error.message).toBe("Connection closed");
			// Not a lost connection, which a watcher would open again.
			expect(isConnectionLost(error)).toBe(false);
			expect(existsSync(started)).toBe(false);
			await expect(connection.request("lstat", { path: "/" })).rejects.toThrow("Connection closed");
			expect(computed).toBe(1);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

const probe = fileURLToPath(new URL("./fixtures/connection-probe.mjs", import.meta.url));

describe.each(["hello", "request"])("Connection %s frame decoding", (phase) => {
	it("accepts a valid frame and preserves binary payload bytes", () => {
		const result = spawnSync(process.execPath, [probe, "valid", phase], { encoding: "utf8", timeout: 5000 });
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout)).toEqual(
			phase === "hello"
				? { status: "accepted", protocol: 1 }
				: { status: "accepted", json: { value: 42 }, payload: [0, 255, 123] },
		);
	});

	it.each(["invalid-json", "length-overrun", "null-json", "array-json"])(
		"rejects %s without crashing the client process",
		(scenario) => {
			const result = spawnSync(process.execPath, [probe, scenario, phase], { encoding: "utf8", timeout: 5000 });
			expect(result.error).toBeUndefined();
			expect(result.status).toBe(0);
			expect(result.stderr).toBe("");
			expect(JSON.parse(result.stdout)).toEqual({ status: "rejected", name: "RemoteError", code: "unknown" });
		},
	);
});

describe("Connection over a transport", () => {
	/**
	 * A transport to the real daemon over its pipes, as a relay would carry them: noise before the sync line, every
	 * chunk split into single bytes, so chunk boundaries carry no meaning.
	 */
	function pipeTransport(opened: Array<{ closed: boolean; end: (reason: string) => void }>) {
		return async (token: string, events: TransportEvents): Promise<Transport> => {
			const child = spawn(daemon, ["serve", "--token", token], { stdio: ["pipe", "pipe", "pipe"] });
			const state = { closed: false, end: (reason: string) => events.end(reason) };
			opened.push(state);
			events.data(Buffer.from("relay banner\n"));
			child.stdout.on("data", (chunk: Buffer) => {
				for (const byte of chunk) events.data(Uint8Array.of(byte));
			});
			child.stderr.setEncoding("utf8").on("data", (text: string) => events.log(text));
			child.on("close", () => events.end("pipe closed"));
			return {
				write: (data) => child.stdin.write(data),
				close: () => {
					state.closed = true;
					child.kill();
				},
			};
		};
	}

	it("speaks the daemon's protocol over the transport's byte stream", async () => {
		const opened: Array<{ closed: boolean; end: (reason: string) => void }> = [];
		const logged: string[] = [];
		const connection = new Connection({ transport: pipeTransport(opened), onLog: (text) => logged.push(text) });
		connections.push(connection);
		const info = await connection.info();
		expect(info.protocol).toBe(1);
		const { json } = await connection.request("lstat", { path: info.home });
		expect(json.kind).toBe("directory");
		expect(logged).toContain("relay banner");
		connection.close();
		expect(opened.map((state) => state.closed)).toEqual([true]);
	});

	it("fails requests as lost with the transport's reason when it ends, and opens a new one at the next", async () => {
		const opened: Array<{ closed: boolean; end: (reason: string) => void }> = [];
		const connection = new Connection({ transport: pipeTransport(opened) });
		connections.push(connection);
		const first = await connection.session();
		const pending = connection.request("exec", { command: "sleep 5", cwd: "/" }).catch((error: unknown) => error);
		await new Promise((resolve) => setTimeout(resolve, 100));
		opened[0]?.end("the relay went away");
		const error = await pending;
		expect(isConnectionLost(error)).toBe(true);
		expect((error as Error).message).toBe("the relay went away");
		expect(await connection.session()).not.toBe(first);
		expect(opened.length).toBe(2);
	});

	it("reports a failing transport as a lost spawn error and tries again; its own errors stand", async () => {
		let attempts = 0;
		const connection = new Connection({
			transport: async () => {
				attempts++;
				throw new Error("Radius refused the channel (503)");
			},
		});
		connections.push(connection);
		const error = await startError(connection);
		if (!(error instanceof RemoteError)) throw error;
		expect(error.code).toBe("spawn_error");
		expect(isConnectionLost(error)).toBe(true);
		expect(error.message).toBe("Radius refused the channel (503)");
		await startError(connection);
		expect(attempts).toBe(2);
		const refusing = new Connection({
			transport: async () => {
				throw new RemoteError({ code: "EACCES", message: "not yours" });
			},
		});
		connections.push(refusing);
		const refusal = await startError(refusing);
		expect(refusal instanceof RemoteError && refusal.code).toBe("EACCES");
		expect(isConnectionLost(refusal)).toBe(false);
	});

	it("fails the start with the end's reason and the logged text when the stream ends before hello", async () => {
		const connection = new Connection({
			transport: async (_token, events) => {
				setTimeout(() => {
					events.log("machine is offline\n");
					events.end("channel closed (1011)");
				}, 10);
				return { write: () => {}, close: () => {} };
			},
		});
		connections.push(connection);
		const error = await startError(connection);
		expect(isConnectionLost(error)).toBe(true);
		expect(error.message).toBe("channel closed (1011)\nremote stderr:\nmachine is offline");
	});

	it("scans >1 MiB unsynced banner incrementally and parses split markers and many-chunk frames", async () => {
		const frame = (type: number, id: number, json: Record<string, unknown>, payload?: Uint8Array): Buffer => {
			const body = Buffer.from(JSON.stringify(json));
			const extra = payload ?? new Uint8Array(0);
			const header = Buffer.alloc(13);
			header.writeUInt32BE(9 + body.length + extra.length, 0);
			header.writeUInt8(type, 4);
			header.writeUInt32BE(id, 5);
			header.writeUInt32BE(body.length, 9);
			return Buffer.concat([header, body, extra]);
		};
		const expectedPayload = new Uint8Array(16_384);
		for (let i = 0; i < expectedPayload.length; i++) expectedPayload[i] = (i * 31) & 0xff;
		const logged: string[] = [];
		const connection = new Connection({
			onLog: (text) => logged.push(text),
			transport: async (token, events) => {
				let helloId = 0;
				const marker = Buffer.from(`PI-ENV ${token}\n`, "utf8");
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						if (helloId === 0) {
							helloId = id;
							// Deliver >1 MiB of banner noise in 4 KiB chunks, with an empty chunk and a marker split
							// across the boundary, immediately followed by the hello frame in the final chunk.
							const noiseChunk = Buffer.alloc(4096, 0x61);
							for (let i = 0; i < 300; i++) events.data(noiseChunk);
							events.data(new Uint8Array(0));
							const hello = frame(2, id, { protocol: 1, os: "linux", arch: "x86_64" });
							events.data(Buffer.concat([Buffer.from("tail-noise\n"), marker.subarray(0, 11)]));
							events.data(Buffer.concat([marker.subarray(11), hello]));
							return;
						}
						// Deliver two frames split across thousands of tiny 1-byte/4-byte chunks to exercise consume().
						const first = frame(2, id, { seq: 1 }, expectedPayload);
						for (let offset = 0; offset < first.length; offset += 2) {
							events.data(first.subarray(offset, Math.min(offset + 2, first.length)));
						}
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		const started = Date.now();
		const info = await connection.info();
		expect(info.protocol).toBe(1);
		expect(logged.join("")).toContain("tail-noise");
		const reply = await connection.request("read", {});
		expect(reply.json).toEqual({ seq: 1 });
		expect(Buffer.compare(Buffer.from(reply.payload), Buffer.from(expectedPayload))).toBe(0);
		expect(Date.now() - started).toBeLessThan(5000);
	});
});
