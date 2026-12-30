// Aborts and timeouts against a remote host that does not answer: the call settles on time, whatever the host does.
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { afterAll, describe, expect, it } from "vitest";
import { Connection, RemoteError } from "../src/connection.ts";
import { RemoteExecutionEnv } from "../src/remote-env.ts";

const connections: Connection[] = [];
afterAll(() => {
	for (const connection of connections) connection.close();
});

/** A "daemon" that never gets ready, like `ssh` to a host that is down: no sync line, no exit. */
const NEVER_READY = "setInterval(() => {}, 1000);";

/**
 * A daemon that answers `hello` and then nothing, like one behind a connection that died unnoticed (a rebooting
 * host): it neither answers requests nor exits.
 */
const SILENT_AFTER_HELLO = `
const token = process.argv[process.argv.indexOf("--token") + 1];
process.stdout.write("PI-ENV " + token + "\\n");
let buffered = Buffer.alloc(0);
let answered = false;
process.stdin.on("data", (chunk) => {
	buffered = Buffer.concat([buffered, chunk]);
	while (!answered && buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
		const length = buffered.readUInt32BE(0);
		const type = buffered.readUInt8(4);
		const id = buffered.readUInt32BE(5);
		buffered = buffered.subarray(4 + length);
		if (type !== 1) continue;
		answered = true;
		const body = Buffer.from(JSON.stringify({ protocol: 1, version: "test", os: "linux", arch: "x86_64", home: "/",
			tmpdir: "/tmp", separator: "/", cwd: "/", driveCwds: {}, pid: process.pid }));
		const header = Buffer.alloc(13);
		header.writeUInt32BE(9 + body.length, 0);
		header.writeUInt8(2, 4);
		header.writeUInt32BE(id, 5);
		header.writeUInt32BE(body.length, 9);
		process.stdout.write(Buffer.concat([header, body]));
	}
});
setInterval(() => {}, 1000);
`;

function connect(script: string): Connection {
	const connection = new Connection({ command: [process.execPath, "-e", script] });
	connections.push(connection);
	return connection;
}

function environment(connection: Connection): RemoteExecutionEnv {
	return new RemoteExecutionEnv({ os: "linux", arch: "x64", connection, id: "pi-env:test", cwd: "/" });
}

/** How long `promise` takes to settle, and its rejection, if any. */
async function timed(promise: Promise<unknown>): Promise<{ ms: number; error: unknown }> {
	const started = Date.now();
	const error = await promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	return { ms: Date.now() - started, error };
}

function abortAfter(ms: number): AbortSignal {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), ms);
	return controller.signal;
}

describe("Connection aborts", () => {
	it("stops waiting for a start that does not finish, at once", async () => {
		const connection = connect(NEVER_READY);
		const { ms, error } = await timed(connection.request("lstat", { path: "/" }, { signal: abortAfter(100) }));
		expect(error).toBeInstanceOf(RemoteError);
		expect((error as RemoteError).code).toBe("aborted");
		expect(ms).toBeLessThan(1000);
		const info = await timed(connection.info(abortAfter(100)));
		expect((info.error as RemoteError).code).toBe("aborted");
		expect(info.ms).toBeLessThan(1000);
	});

	it("settles a sent request the daemon does not answer within a second of the abort", async () => {
		const connection = connect(SILENT_AFTER_HELLO);
		await connection.info();
		const { ms, error } = await timed(connection.request("exec", { command: "true" }, { signal: abortAfter(100) }));
		expect((error as RemoteError).code).toBe("aborted");
		expect(ms).toBeGreaterThanOrEqual(1000);
		expect(ms).toBeLessThan(2500);
	});
});

describe("RemoteExecutionEnv.exec on a host that does not answer", () => {
	for (const [name, script] of [
		["connection that does not start", NEVER_READY],
		["daemon that stopped answering", SILENT_AFTER_HELLO],
	] as const) {
		it(`ends at the timeout: ${name}`, async () => {
			const connection = connect(script);
			if (script === SILENT_AFTER_HELLO) await connection.info();
			const started = Date.now();
			const result = await environment(connection).exec("uptime", { timeout: 1 }, BACKGROUND_CONTEXT);
			expect(result.ok ? undefined : result.error.code).toBe("timeout");
			expect(Date.now() - started).toBeLessThan(3000);
		});

		it(`ends when aborted: ${name}`, async () => {
			const connection = connect(script);
			if (script === SILENT_AFTER_HELLO) await connection.info();
			const started = Date.now();
			const context = withAbortSignal(abortAfter(100), BACKGROUND_CONTEXT);
			const result = await environment(connection).exec("uptime", { timeout: 30 }, context);
			expect(result.ok ? undefined : result.error.code).toBe("aborted");
			expect(Date.now() - started).toBeLessThan(2500);
		});
	}

	it("ends file operations waiting for the connection when aborted", async () => {
		const connection = connect(NEVER_READY);
		const started = Date.now();
		const context = withAbortSignal(abortAfter(100), BACKGROUND_CONTEXT);
		const result = await environment(connection).readTextFile("/etc/hostname", context);
		expect(result.ok ? undefined : result.error.code).toBe("aborted");
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("aborts joinPath waiting for the connection", async () => {
		const connection = connect(NEVER_READY);
		const started = Date.now();
		const context = withAbortSignal(abortAfter(100), BACKGROUND_CONTEXT);
		const result = await environment(connection).joinPath(["/a", "b"], context);
		expect(result.ok ? undefined : result.error.code).toBe("aborted");
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it.each(["fileInfo", "canonicalPath"] as const)(
		"aborts %s when the daemon stops answering after hello",
		async (method) => {
			const connection = connect(SILENT_AFTER_HELLO);
			await connection.info();
			const started = Date.now();
			const context = withAbortSignal(abortAfter(100), BACKGROUND_CONTEXT);
			const result = await environment(connection)[method]("/etc/hostname", context);
			expect(result.ok ? undefined : result.error.code).toBe("aborted");
			expect(Date.now() - started).toBeLessThan(2500);
		},
	);

	it("forwards context.abortSignal to remotePath in fileInfo, createTempDir, and createTempFile", async () => {
		const signals: Array<AbortSignal | undefined> = [];
		const replyFrame = (id: number, json: Record<string, unknown>): Buffer => {
			const body = Buffer.from(JSON.stringify(json));
			const header = Buffer.alloc(13);
			header.writeUInt32BE(9 + body.length, 0);
			header.writeUInt8(2, 4);
			header.writeUInt32BE(id, 5);
			header.writeUInt32BE(body.length, 9);
			return Buffer.concat([header, body]);
		};
		const connection = new Connection({
			transport: async (token, events) => {
				events.data(Buffer.from(`PI-ENV ${token}\n`));
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						const { op } = JSON.parse(bytes.toString("utf8", 13, 13 + bytes.readUInt32BE(9))) as { op: string };
						if (op === "hello") {
							events.data(
								replyFrame(id, {
									protocol: 1,
									os: "linux",
									arch: "x86_64",
									home: "/",
									tmpdir: "/tmp",
									separator: "/",
									cwd: "/",
									driveCwds: {},
									pid: 1,
								}),
							);
						} else if (op === "lstat") {
							events.data(replyFrame(id, { name: "x", kind: "file", size: 1, mtimeSec: 0, mtimeNsec: 0 }));
						} else if (op === "mkdtemp") {
							events.data(replyFrame(id, { path: "/tmp/tmp-1" }));
						} else if (op === "write") {
							events.data(replyFrame(id, {}));
						}
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		const origInfo = connection.info.bind(connection);
		connection.info = (signal?: AbortSignal) => {
			signals.push(signal);
			return origInfo(signal);
		};
		const controller = new AbortController();
		const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		const env = environment(connection);
		expect((await env.fileInfo("/x", context)).ok).toBe(true);
		expect((await env.createTempDir("p-", context)).ok).toBe(true);
		expect((await env.createTempFile({ prefix: "f-", suffix: ".txt" }, context)).ok).toBe(true);
		expect(signals.length).toBeGreaterThanOrEqual(4);
		expect(signals.every((signal) => signal === controller.signal)).toBe(true);
	});

	it("completes createTempFile instead of abandoning the temp directory when aborted while mkdtemp is in flight", async () => {
		const controller = new AbortController();
		const writtenPaths: string[] = [];
		const replyFrame = (id: number, json: Record<string, unknown>): Buffer => {
			const body = Buffer.from(JSON.stringify(json));
			const header = Buffer.alloc(13);
			header.writeUInt32BE(9 + body.length, 0);
			header.writeUInt8(2, 4);
			header.writeUInt32BE(id, 5);
			header.writeUInt32BE(body.length, 9);
			return Buffer.concat([header, body]);
		};
		const connection = new Connection({
			transport: async (token, events) => {
				events.data(Buffer.from(`PI-ENV ${token}\n`));
				return {
					write(data) {
						const bytes = Buffer.from(data);
						if (bytes[4] !== 1) return;
						const id = bytes.readUInt32BE(5);
						const json = JSON.parse(bytes.toString("utf8", 13, 13 + bytes.readUInt32BE(9))) as {
							op: string;
							path?: string;
						};
						if (json.op === "hello") {
							events.data(
								replyFrame(id, {
									protocol: 1,
									os: "linux",
									arch: "x86_64",
									home: "/",
									tmpdir: "/tmp",
									separator: "/",
									cwd: "/",
									driveCwds: {},
									pid: 1,
								}),
							);
						} else if (json.op === "mkdtemp") {
							controller.abort();
							events.data(replyFrame(id, { path: "/tmp/tmp-created" }));
						} else if (json.op === "write") {
							if (typeof json.path === "string") writtenPaths.push(json.path);
							events.data(replyFrame(id, {}));
						}
					},
					close() {},
				};
			},
		});
		connections.push(connection);
		const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		const result = await environment(connection).createTempFile({ prefix: "f-", suffix: ".txt" }, context);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value).toMatch(/^\/tmp\/tmp-created\/f-.+\.txt$/);
			expect(writtenPaths).toEqual([result.value]);
		}
	});
});
