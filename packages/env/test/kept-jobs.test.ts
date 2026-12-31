import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Connection, type Json, RemoteError, type Transport, type TransportEvents } from "../src/connection.ts";
import {
	attachJob,
	cancelJob,
	getJob,
	type KeptJob,
	listJobs,
	readJobLog,
	removeJob,
	requireKeptJobs,
	startJob,
	waitJob,
} from "../src/jobs.ts";
import { daemon, SLEEP_BIN } from "./daemon.ts";

const windows = process.platform === "win32";

/** Frame types matching docs/protocol.md. */
const FRAME_REQUEST = 1;
const FRAME_RESULT = 2;
const FRAME_ERROR = 3;
const FRAME_EVENT = 4;
const FRAME_CANCEL = 5;

interface Place {
	tmpdir: string;
	scopes: Set<string>;
}

const places: Place[] = [];
const connections: Connection[] = [];

afterEach(async () => {
	for (const place of places.splice(0)) {
		const connection = connectTo(place);
		for (const scope of place.scopes) {
			const jobs = await listJobs(connection, scope).catch(() => []);
			for (const job of jobs) {
				if (job.state === "starting" || job.state === "running") {
					await cancelJob(connection, scope, job.id).catch(() => {});
				}
				await removeJob(connection, scope, job.id).catch(() => {});
			}
		}
		await connection.close();
		rmSync(place.tmpdir, { recursive: true, force: true });
	}
	await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

function newPlace(folder = mkdtempSync(windows ? join(tmpdir(), "pi-env-j-") : "/tmp/pi-env-j-")): Place {
	const place = { tmpdir: folder, scopes: new Set<string>() };
	places.push(place);
	return place;
}

function connectTo(place: Place): Connection {
	const command = windows
		? [process.execPath, join(import.meta.dirname, "with-tmpdir.ts"), place.tmpdir, daemon]
		: ["/usr/bin/env", `TMPDIR=${place.tmpdir}`, daemon];
	const connection = new Connection({ command });
	connections.push(connection);
	return connection;
}

function runtimeFolder(place: Place): string {
	const name = readdirSync(place.tmpdir).find((entry) => entry.startsWith("pi-env-"));
	if (name === undefined) {
		throw new Error(`no runtime folder in ${place.tmpdir}`);
	}
	return join(place.tmpdir, name);
}

function node(script: string): string[] {
	return [process.execPath, "-e", script];
}

function logFile(place: Place, name: string): string {
	return join(place.tmpdir, `${name}.log`);
}

function trackScope(place: Place, scope: string): string {
	place.scopes.add(scope);
	return scope;
}

function collector(): {
	onData: (bytes: Uint8Array, offset: number) => void;
	text: () => string;
	bytes: () => Buffer;
	offsets: number[];
	waitFor: (wanted: string) => Promise<void>;
} {
	const chunks: Buffer[] = [];
	const offsets: number[] = [];
	const waiting: { wanted: string; resolve: () => void }[] = [];
	const bytes = () => Buffer.concat(chunks);
	const text = () => bytes().toString("utf8");
	return {
		text,
		bytes,
		offsets,
		onData: (data, offset) => {
			chunks.push(Buffer.from(data));
			offsets.push(offset);
			for (const entry of waiting.splice(0)) {
				if (text().includes(entry.wanted)) {
					entry.resolve();
				} else {
					waiting.push(entry);
				}
			}
		},
		waitFor: (wanted) => {
			if (text().includes(wanted)) {
				return Promise.resolve();
			}
			return new Promise((resolve) => {
				waiting.push({ wanted, resolve });
			});
		},
	};
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
	for (let tries = 0; tries < 250; tries++) {
		const value = await read();
		if (done(value)) {
			return value;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
	}
	throw new Error("timed out waiting for condition");
}

function linuxProcessFields(pid: number): string[] | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat
			.slice(stat.lastIndexOf(")") + 1)
			.trim()
			.split(/\s+/);
	} catch {
		return undefined;
	}
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform === "linux") {
		const fields = linuxProcessFields(pid);
		// The leader can exit while sibling threads still hold the claim and socket.
		if (fields === undefined || ((fields[0] === "Z" || fields[0] === "X") && fields[17] === "1")) {
			return false;
		}
	}
	return true;
}

interface ParsedMetadata {
	holder: number;
	pid: number | null;
	id: string;
	scope: string;
}

function isJsonObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findJobMetadata(place: Place, jobId: string): { path: string; metadata: ParsedMetadata } {
	const root = runtimeFolder(place);
	for (const scopeDir of readdirSync(root)) {
		const scopePath = join(root, scopeDir);
		for (const file of readdirSync(scopePath)) {
			if (!file.startsWith("j-") || !file.endsWith(".json")) {
				continue;
			}
			const full = join(scopePath, file);
			const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
			if (!isJsonObject(parsed)) {
				continue;
			}
			if (parsed.id !== jobId) {
				continue;
			}
			const holder = parsed.holder;
			const pid = parsed.pid;
			const scope = parsed.scope;
			if (typeof holder !== "number" || typeof scope !== "string") {
				throw new Error(`unexpected job metadata at ${full}`);
			}
			if (pid !== null && typeof pid !== "number") {
				throw new Error(`unexpected job pid in metadata at ${full}`);
			}
			return { path: full, metadata: { holder, pid, id: jobId, scope } };
		}
	}
	throw new Error(`metadata not found for job ${jobId}`);
}

function encodeFrame(type: number, id: number, json: Json, payload: Uint8Array = new Uint8Array(0)): Buffer {
	const body = Buffer.from(JSON.stringify(json), "utf8");
	const out = Buffer.alloc(13 + body.length + payload.length);
	out.writeUInt32BE(9 + body.length + payload.length, 0);
	out.writeUInt8(type, 4);
	out.writeUInt32BE(id, 5);
	out.writeUInt32BE(body.length, 9);
	body.copy(out, 13);
	if (payload.length > 0) {
		out.set(payload, 13 + body.length);
	}
	return out;
}

interface ReceivedFrame {
	type: number;
	id: number;
	json: Json;
	payload: Uint8Array;
}

type MockResponder = (
	frame: ReceivedFrame,
	send: (type: number, id: number, json: Json, payload?: Uint8Array) => void,
) => void;

function mockConnection(features: string[] | undefined, onFrame: MockResponder): Connection {
	const connection = new Connection({
		transport: async (token: string, events: TransportEvents): Promise<Transport> => {
			let buffered = Buffer.alloc(0);
			const send = (type: number, id: number, json: Json, payload?: Uint8Array): void => {
				events.data(encodeFrame(type, id, json, payload));
			};
			events.data(Buffer.from(`PI-ENV ${token}\n`, "utf8"));
			return {
				write: (chunk: Uint8Array): void => {
					buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
					while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
						const length = buffered.readUInt32BE(0);
						const type = buffered.readUInt8(4);
						const id = buffered.readUInt32BE(5);
						const jsonLength = buffered.readUInt32BE(9);
						const parsed: unknown = JSON.parse(buffered.subarray(13, 13 + jsonLength).toString("utf8"));
						const payload = new Uint8Array(buffered.subarray(13 + jsonLength, 4 + length));
						buffered = buffered.subarray(4 + length);
						if (!isJsonObject(parsed)) {
							continue;
						}
						const json = parsed;
						if (type === FRAME_REQUEST && json.op === "hello") {
							send(FRAME_RESULT, id, {
								protocol: 1,
								version: "1.12.0",
								os: "linux",
								arch: "x86_64",
								home: "/",
								separator: "/",
								tmpdir: "/tmp",
								cwd: "/",
								driveCwds: {},
								pid: process.pid,
								...(features === undefined ? {} : { features }),
							});
							continue;
						}
						onFrame({ type, id, json, payload }, send);
					}
				},
				close: (): void => {},
			};
		},
	});
	connections.push(connection);
	return connection;
}

function sampleJob(overrides: Partial<KeptJob> = {}): KeptJob {
	return {
		id: "job-1",
		pid: 4242,
		tag: { kind: "build" },
		state: "running",
		startedAt: 1_700_000_000_000,
		endedAt: null,
		end: 12,
		logPath: "/tmp/job-1.log",
		exitCode: null,
		signal: null,
		error: null,
		...overrides,
	};
}

describe("kept jobs client protocol", () => {
	it("rejects all operations with not_supported against a daemon without features", async () => {
		const connection = new Connection({ command: [process.execPath, join(import.meta.dirname, "old-daemon.ts")] });
		connections.push(connection);

		await expect(requireKeptJobs(connection)).rejects.toMatchObject({ code: "not_supported" });
		await expect(
			startJob(connection, {
				scope: "s",
				id: "job-1",
				cwd: "/tmp",
				command: ["true"],
				logPath: "/tmp/job-1.log",
			}),
		).rejects.toMatchObject({ code: "not_supported" });
		await expect(getJob(connection, "s", "job-1")).rejects.toMatchObject({ code: "not_supported" });
		await expect(attachJob(connection, { scope: "s", id: "job-1", onData: () => {} })).rejects.toMatchObject({
			code: "not_supported",
		});
		await expect(waitJob(connection, "s", "job-1")).rejects.toMatchObject({ code: "not_supported" });
		await expect(listJobs(connection, "s")).rejects.toMatchObject({ code: "not_supported" });
		await expect(readJobLog(connection, "s", "job-1")).rejects.toMatchObject({ code: "not_supported" });
		await expect(cancelJob(connection, "s", "job-1")).rejects.toMatchObject({ code: "not_supported" });
		await expect(removeJob(connection, "s", "job-1")).rejects.toMatchObject({ code: "not_supported" });
	});

	it("rejects with not_supported when features omits keptJobs", async () => {
		const connection = mockConnection(["keptPty", "process"], (frame, send) => {
			send(FRAME_ERROR, frame.id, { code: "EINVAL", message: "unexpected request" });
		});

		await expect(requireKeptJobs(connection)).rejects.toMatchObject({ code: "not_supported" });
		await expect(listJobs(connection, "s")).rejects.toMatchObject({ code: "not_supported" });
	});

	it("serializes wire requests and handles attach, detach, wait, log, and lifecycle replies", async () => {
		const seen: ReceivedFrame[] = [];
		const running = sampleJob();
		const exited = sampleJob({
			state: "exited",
			endedAt: 1_700_000_001_000,
			end: 17,
			exitCode: 0,
		});
		const cancelled = sampleJob({
			state: "cancelled",
			endedAt: 1_700_000_002_000,
			exitCode: 137,
			signal: 9,
		});

		const connection = mockConnection(["keptJobs"], (frame, send) => {
			seen.push(frame);
			if (frame.type === FRAME_CANCEL) {
				send(FRAME_ERROR, frame.id, { code: "aborted", message: "aborted" });
				return;
			}
			const op = frame.json.op;
			if (op === "jobStart") {
				send(FRAME_RESULT, frame.id, { job: running });
			} else if (op === "jobInfo") {
				send(FRAME_RESULT, frame.id, { job: running });
			} else if (op === "jobList") {
				send(FRAME_RESULT, frame.id, { jobs: [running, exited] });
			} else if (op === "jobLog") {
				send(FRAME_RESULT, frame.id, { offset: 4, end: 12, eof: false }, Buffer.from("hello"));
			} else if (op === "jobCancel") {
				send(FRAME_RESULT, frame.id, { job: cancelled });
			} else if (op === "jobRemove") {
				send(FRAME_RESULT, frame.id, {});
			} else if (op === "jobAttach") {
				send(FRAME_EVENT, frame.id, {
					kind: "attached",
					job: running,
					from: frame.json.from,
					end: running.end,
				});
				if (frame.json.id === "detach-me") {
					return;
				}
				if (frame.json.output === true) {
					send(FRAME_EVENT, frame.id, { kind: "output", offset: 4 }, Buffer.from("live!"));
				}
				send(FRAME_RESULT, frame.id, { job: exited });
			}
		});

		await expect(requireKeptJobs(connection)).resolves.toBeUndefined();

		const startedShell = await startJob(connection, {
			scope: "s",
			id: "job-1",
			cwd: "/work",
			command: "echo hi",
			env: { A: "1" },
			inheritEnv: false,
			shellPath: "/bin/sh",
			timeoutMs: 5000,
			logPath: "/tmp/job-1.log",
			tag: { kind: "build" },
		});
		expect(startedShell).toEqual(running);
		expect(seen.at(-1)?.json).toEqual({
			op: "jobStart",
			scope: "s",
			id: "job-1",
			cwd: "/work",
			command: "echo hi",
			env: { A: "1" },
			inheritEnv: false,
			shellPath: "/bin/sh",
			timeoutMs: 5000,
			logPath: "/tmp/job-1.log",
			tag: { kind: "build" },
		});

		await startJob(connection, {
			scope: "s",
			id: "job-argv",
			cwd: "/work",
			command: ["node", "-v"],
			logPath: "/tmp/job-argv.log",
		});
		expect(seen.at(-1)?.json).toEqual({
			op: "jobStart",
			scope: "s",
			id: "job-argv",
			cwd: "/work",
			argv: ["node", "-v"],
			logPath: "/tmp/job-argv.log",
		});

		expect(await getJob(connection, "s", "job-1")).toEqual(running);
		expect(await listJobs(connection, "s")).toEqual([running, exited]);

		const chunk = await readJobLog(connection, "s", "job-1", { offset: 4, length: 5 });
		expect(seen.at(-1)?.json).toEqual({ op: "jobLog", scope: "s", id: "job-1", offset: 4, length: 5 });
		expect(chunk.offset).toBe(4);
		expect(chunk.end).toBe(12);
		expect(chunk.eof).toBe(false);
		expect(Buffer.from(chunk.bytes).toString("utf8")).toBe("hello");

		const out = collector();
		const attached = await attachJob(connection, {
			scope: "s",
			id: "job-1",
			from: 4,
			onData: out.onData,
		});
		expect(seen.at(-1)?.json).toEqual({ op: "jobAttach", scope: "s", id: "job-1", from: 4, output: true });
		expect(attached.id).toBe("job-1");
		expect(attached.attached).toEqual({ job: running, from: 4, end: 12 });
		expect(await attached.done).toEqual(exited);
		expect(out.text()).toBe("live!");
		expect(out.offsets).toEqual([4]);

		const waited = await waitJob(connection, "s", "job-1");
		expect(seen.at(-1)?.json).toEqual({ op: "jobAttach", scope: "s", id: "job-1", from: 0, output: false });
		expect(waited).toEqual(exited);

		const detachable = await attachJob(connection, { scope: "s", id: "detach-me" });
		detachable.detach();
		await expect(detachable.done).rejects.toMatchObject({ code: "aborted" });
		expect(seen.some((frame) => frame.type === FRAME_CANCEL)).toBe(true);

		expect(await cancelJob(connection, "s", "job-1")).toEqual(cancelled);
		await expect(removeJob(connection, "s", "job-1")).resolves.toBeUndefined();
	});

	it("rejects malformed wire replies with EPROTO", async () => {
		const running = sampleJob();
		const connection = mockConnection(["keptJobs"], (frame, send) => {
			if (frame.type === FRAME_CANCEL) {
				send(FRAME_ERROR, frame.id, { code: "aborted", message: "aborted" });
				return;
			}
			if (frame.json.op === "jobInfo") {
				send(FRAME_RESULT, frame.id, { job: { ...running, state: "bogus" } });
			} else if (frame.json.op === "jobLog") {
				send(FRAME_RESULT, frame.id, { offset: 0, end: 0, eof: "no" });
			} else if (frame.json.op === "jobAttach" && frame.json.id === "bad-output-offset") {
				send(FRAME_EVENT, frame.id, { kind: "attached", job: running, from: 0, end: 0 });
				send(FRAME_EVENT, frame.id, { kind: "output", offset: -1 }, Buffer.from("bad"));
				send(FRAME_RESULT, frame.id, { job: sampleJob({ state: "exited", endedAt: 1, exitCode: 0 }) });
			} else if (frame.json.op === "jobAttach") {
				send(FRAME_RESULT, frame.id, { job: sampleJob({ state: "exited", endedAt: 1, exitCode: 0 }) });
			}
		});

		await expect(getJob(connection, "s", "job-1")).rejects.toMatchObject({ code: "EPROTO" });
		await expect(readJobLog(connection, "s", "job-1")).rejects.toMatchObject({ code: "EPROTO" });
		await expect(attachJob(connection, { scope: "s", id: "job-1" })).rejects.toMatchObject({ code: "EPROTO" });

		const received: Uint8Array[] = [];
		const badOutput = await attachJob(connection, {
			scope: "s",
			id: "bad-output-offset",
			onData: (bytes) => {
				received.push(bytes);
			},
		});
		await expect(badOutput.done).rejects.toMatchObject({ code: "EPROTO" });
		expect(received).toHaveLength(0);
	});
});

describe("kept jobs", () => {
	it.skipIf(windows).each(["timed_out", "cancelled"])(
		"still becomes %s when a detached writer outlives its leader",
		async (state) => {
			const place = newPlace();
			const scope = trackScope(place, "drain");
			const connection = connectTo(place);
			// Keep the leader alive through Node startup: the test needs a busy pipe, not an idle inherited one.
			const writer = `process.stdout.on("error", () => process.exit());
				setInterval(() => process.stdout.write(process.ppid + "\\n"), 5);
				process.stdout.write(process.ppid + "\\n", () => process.send("ready"));
				setTimeout(() => process.exit(), 4000);`;
			const job = await startJob(connection, {
				scope,
				id: "writing",
				cwd: place.tmpdir,
				command: node(`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}],
					{ detached: true, stdio: ["ignore", "inherit", "inherit", "ipc"] }).once("message", () => process.exit(0))`),
				logPath: logFile(place, "writing"),
				...(state === "timed_out" ? { timeoutMs: 1500 } : {}),
			});
			// Once reparented, the writer is outside the leader's session and still feeding the pipe.
			await until(
				async () => readFileSync(job.logPath, "utf8").trim().split("\n").at(-1),
				(parent) => parent !== undefined && parent !== "" && Number(parent) !== job.pid,
			);
			const finished =
				state === "cancelled"
					? await cancelJob(connection, scope, job.id)
					: await waitJob(connection, scope, job.id);
			expect(finished).toMatchObject({ state, exitCode: 0 });
		},
		10_000,
	);

	it.skipIf(windows)(
		"repairs a lost socket and metadata without replacing the live job",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "repair");
			const connection = connectTo(place);
			const job = await startJob(connection, {
				scope,
				id: "repair",
				cwd: place.tmpdir,
				command: [SLEEP_BIN, "30"],
				logPath: logFile(place, "repair"),
			});
			const { path, metadata } = findJobMetadata(place, job.id);
			rmSync(path.replace(/\.json$/, ".sock"));
			expect(await getJob(connection, scope, job.id)).toMatchObject({ state: "running", pid: job.pid });
			expect(findJobMetadata(place, job.id).metadata).toEqual(metadata);
			rmSync(path);
			await expect.poll(() => existsSync(path), { timeout: 10_000 }).toBe(true);
			expect(findJobMetadata(place, job.id).metadata).toEqual(metadata);
		},
		25_000,
	);

	it.skipIf(windows)(
		"leaves a job to the holder that reclaimed its removed scope folder",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "reclaimed");
			const connection = connectTo(place);
			const stopFile = join(place.tmpdir, "stop");
			const script = `const fs = require('node:fs');
				process.stdout.write('started\\n');
				const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) { clearInterval(t); process.exit(0); } }, 20);`;
			const first = await startJob(connection, {
				scope,
				id: "reclaimed",
				cwd: place.tmpdir,
				command: node(script),
				logPath: logFile(place, "reclaimed-first"),
			});
			const firstMeta = findJobMetadata(place, first.id);
			// Let the old holder's five-second repair check fall well before the new holder's.
			await new Promise((done) => {
				setTimeout(done, 1200);
			});
			rmSync(dirname(firstMeta.path), { recursive: true, force: true });
			const second = await startJob(connection, {
				scope,
				id: "reclaimed",
				cwd: place.tmpdir,
				command: node(script),
				logPath: logFile(place, "reclaimed-second"),
			});
			const secondMeta = findJobMetadata(place, second.id);
			if (first.pid === null || second.pid === null) {
				throw new Error("kept job has no pid");
			}
			const firstPid = first.pid;
			const secondPid = second.pid;
			const owned = new Set([firstPid, secondPid, firstMeta.metadata.holder, secondMeta.metadata.holder]);
			expect(secondMeta.metadata.holder).not.toBe(firstMeta.metadata.holder);
			const socket = secondMeta.path.replace(/\.json$/, ".sock");
			const inode = statSync(socket).ino;
			try {
				const deadline = Date.now() + 5500;
				while (Date.now() < deadline) {
					const current = findJobMetadata(place, first.id);
					expect(current.metadata.holder).toBe(secondMeta.metadata.holder);
					expect(statSync(socket).ino).toBe(inode);
					await new Promise((done) => {
						setTimeout(done, 20);
					});
				}
				expect(await getJob(connection, scope, first.id)).toMatchObject({ state: "running", pid: second.pid });
				writeFileSync(stopFile, "go");
				await expect.poll(() => alive(firstPid), { timeout: 5000 }).toBe(false);
				owned.delete(firstPid);
				await expect.poll(() => alive(secondPid), { timeout: 5000 }).toBe(false);
				owned.delete(secondPid);
				await expect.poll(() => alive(firstMeta.metadata.holder), { timeout: 5000 }).toBe(false);
				owned.delete(firstMeta.metadata.holder);
				expect(findJobMetadata(place, first.id).metadata.holder).toBe(secondMeta.metadata.holder);
			} finally {
				writeFileSync(stopFile, "go");
				for (const pid of owned) {
					if (alive(pid)) {
						try {
							process.kill(pid, "SIGKILL");
						} catch {
							// Already gone.
						}
					}
				}
			}
		},
		25_000,
	);

	it.skipIf(windows)(
		"reclaims a deleted claim file when a job exits cleanly",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "claim-only");
			const connection = connectTo(place);
			const stopFile = join(place.tmpdir, "stop");
			const script = `const fs = require('node:fs');
				const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) { clearInterval(t); process.exit(0); } }, 20);`;
			const job = await startJob(connection, {
				scope,
				id: "claim-only",
				cwd: place.tmpdir,
				command: node(script),
				logPath: logFile(place, "claim-only"),
			});
			const { path, metadata } = findJobMetadata(place, job.id);
			const claim = path.replace(/\.json$/, ".claim");
			if (job.pid === null) {
				throw new Error("kept job has no pid");
			}
			const jobPid = job.pid;
			const owned = new Set([jobPid, metadata.holder]);
			rmSync(claim);
			try {
				writeFileSync(stopFile, "go");
				const finished = await waitJob(connection, scope, job.id);
				expect(finished).toMatchObject({ state: "exited", exitCode: 0, error: null });
				await expect.poll(() => alive(jobPid), { timeout: 5000 }).toBe(false);
				owned.delete(jobPid);
				const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (!isJsonObject(saved)) {
					throw new Error("missing job metadata");
				}
				expect(saved.state).toBe("exited");
				expect(saved.exitCode).toBe(0);
				expect(saved.error).toBeNull();
				expect(existsSync(claim)).toBe(true);
			} finally {
				writeFileSync(stopFile, "go");
				for (const pid of owned) {
					if (alive(pid)) {
						try {
							process.kill(pid, "SIGKILL");
						} catch {
							// Already gone.
						}
					}
				}
			}
		},
		15_000,
	);

	it.skipIf(windows)(
		"expires even when an attached client stops reading",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "expiry");
			const connection = connectTo(place);
			const id = "lingering";
			await startJob(connection, {
				scope,
				id,
				cwd: place.tmpdir,
				command: node("process.stdout.write(Buffer.alloc(4 * 1024 * 1024))"),
				logPath: logFile(place, id),
			});
			await waitJob(connection, scope, id);
			const { path, metadata } = findJobMetadata(place, id);
			process.kill(metadata.holder, "SIGKILL");
			await until(
				async () => alive(metadata.holder),
				(running) => !running,
			);
			// Recover a real terminal job near the end of its original 24-hour retention period.
			const record: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!isJsonObject(record)) {
				throw new Error("missing job metadata");
			}
			writeFileSync(path, JSON.stringify({ ...record, endedAt: Date.now() - 86_400_000 + 2500 }));
			expect((await getJob(connection, scope, id)).state).toBe("exited");
			const client = createConnection(path.replace(/\.json$/, ".sock"));
			try {
				client.write(encodeFrame(FRAME_REQUEST, 1, { protocol: 1, scope, id, op: "attach" }));
				await once(client, "readable");
				expect(existsSync(path)).toBe(true);
				await expect.poll(() => existsSync(path), { timeout: 12_000 }).toBe(false);
			} finally {
				client.destroy();
			}
		},
		20_000,
	);

	it("starts idempotently by (scope, id) across connections and concurrent calls without spawning twice", async () => {
		const place = newPlace();
		const scope = trackScope(place, "idempotent");
		const first = connectTo(place);
		const second = connectTo(place);

		const sentinel = join(place.tmpdir, "second-ran");
		const stopFile = join(place.tmpdir, "stop");
		const script = [
			"const fs = require('node:fs');",
			"process.stdout.write('started\\n');",
			`const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) { clearInterval(t); process.exit(0); } }, 20);`,
		].join(" ");

		const started = await startJob(first, {
			scope,
			id: "job.id-1:alpha_0",
			cwd: place.tmpdir,
			command: node(script),
			logPath: logFile(place, "idem"),
			tag: { task: "primary" },
		});
		expect(started.id).toBe("job.id-1:alpha_0");
		expect(started.state).toBe("running");
		expect(typeof started.pid).toBe("number");
		expect(started.tag).toEqual({ task: "primary" });
		expect(started.endedAt).toBeNull();
		expect(started.error).toBeNull();

		const duplicate = await startJob(second, {
			scope,
			id: "job.id-1:alpha_0",
			cwd: place.tmpdir,
			command: node(`require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')`),
			logPath: logFile(place, "idem-other"),
			tag: { task: "duplicate" },
		});
		expect(duplicate.pid).toBe(started.pid);
		expect(duplicate.startedAt).toBe(started.startedAt);
		expect(duplicate.tag).toEqual({ task: "primary" });
		expect(existsSync(sentinel)).toBe(false);

		// Closing the connection that started the job leaves it running.
		await first.close();
		const observed = await getJob(second, scope, "job.id-1:alpha_0");
		expect(observed.pid).toBe(started.pid);
		expect(observed.state).toBe("running");

		writeFileSync(stopFile, "go");
		const finished = await waitJob(second, scope, "job.id-1:alpha_0");
		expect(finished.state).toBe("exited");
		expect(finished.exitCode).toBe(0);

		// Calling startJob again on an exited job returns its terminal descriptor without rerunning.
		const afterExit = await startJob(second, {
			scope,
			id: "job.id-1:alpha_0",
			cwd: place.tmpdir,
			command: node(`require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')`),
			logPath: logFile(place, "idem-after"),
		});
		expect(afterExit.pid).toBe(started.pid);
		expect(afterExit.state).toBe("exited");
		expect(existsSync(sentinel)).toBe(false);

		// Concurrent starts for a new id across two connections spawn exactly one process.
		const third = connectTo(place);
		const runsFile = join(place.tmpdir, "concurrent-runs");
		const raceScript = `require('node:fs').appendFileSync(${JSON.stringify(runsFile)}, process.pid + '\\n'); setTimeout(() => process.exit(0), 250);`;
		const [a, b] = await Promise.all([
			startJob(second, {
				scope,
				id: "race-job",
				cwd: place.tmpdir,
				command: node(raceScript),
				logPath: logFile(place, "race"),
			}),
			startJob(third, {
				scope,
				id: "race-job",
				cwd: place.tmpdir,
				command: node(raceScript),
				logPath: logFile(place, "race"),
			}),
		]);
		expect(a.pid).toBe(b.pid);
		await waitJob(second, scope, "race-job");
		const lines = readFileSync(runsFile, "utf8").trim().split("\n");
		expect(lines).toHaveLength(1);
	}, 20_000);

	it("applies cwd, argv, command, env, inheritEnv, shellPath, merged raw output, and input validation", async () => {
		const place = newPlace();
		const scope = trackScope(place, "exec-opts");
		const connection = connectTo(place);

		const workdir = join(place.tmpdir, "sub");
		const workdirPlace = mkdtempSync(join(place.tmpdir, "cwd-"));
		const argvLog = logFile(place, "argv");
		const argvJob = await startJob(connection, {
			scope,
			id: "argv-job",
			cwd: workdirPlace,
			command: node(
				"process.stdout.write('CWD=' + process.cwd() + '\\n');" +
					"process.stderr.write('ERR=ok\\n');" +
					"process.stdout.write('CUSTOM=' + (process.env.CUSTOM_JOB_VAR ?? 'missing') + '\\n');" +
					"process.stdout.write('PATH_SET=' + String(process.env.PATH !== undefined) + '\\n');",
			),
			env: { CUSTOM_JOB_VAR: "present" },
			inheritEnv: false,
			logPath: argvLog,
		});
		const argvDone = await waitJob(connection, scope, argvJob.id);
		expect(argvDone.state).toBe("exited");
		expect(argvDone.exitCode).toBe(0);
		const rawArgv = readFileSync(argvLog, "utf8");
		expect(argvDone.end).toBe(Buffer.byteLength(rawArgv, "utf8"));
		expect(rawArgv).toContain(`CWD=${realpathSync(workdirPlace)}\n`);
		expect(rawArgv).toContain("ERR=ok\n");
		expect(rawArgv).toContain("CUSTOM=present\n");
		expect(rawArgv).toContain("PATH_SET=false\n");

		const shellLog = logFile(place, "shell");
		const shellCommand = windows ? "echo SHELL-%SHELL_VAL%" : "printf 'SHELL=%s SUM=%d\\n' \"$SHELL_VAL\" $((6 * 7))";
		const shellJob = await startJob(connection, {
			scope,
			id: "shell-job",
			cwd: place.tmpdir,
			command: shellCommand,
			env: { SHELL_VAL: "yes" },
			inheritEnv: true,
			...(windows ? {} : { shellPath: "/bin/sh" }),
			logPath: shellLog,
		});
		const shellDone = await waitJob(connection, scope, shellJob.id);
		expect(shellDone.state).toBe("exited");
		expect(shellDone.exitCode).toBe(0);
		const rawShell = readFileSync(shellLog, "utf8");
		expect(rawShell).toContain(windows ? "SHELL-yes" : "SHELL=yes SUM=42\n");

		const opaque = "../task name/机器".repeat(100);
		const options = { scope, cwd: place.tmpdir, command: node(""), logPath: logFile(place, "opaque-id") };
		await startJob(connection, { ...options, id: opaque });
		expect((await waitJob(connection, scope, opaque)).id).toBe(opaque);
		for (const id of ["", "a\0b"]) {
			await expect(startJob(connection, { ...options, id })).rejects.toMatchObject({ code: "EINVAL" });
		}
		await expect(
			startJob(connection, {
				scope,
				id: "rel-cwd",
				cwd: "relative/dir",
				command: node(""),
				logPath: logFile(place, "rel-cwd"),
			}),
		).rejects.toMatchObject({ code: "EINVAL" });
		await expect(
			startJob(connection, {
				scope,
				id: "rel-log",
				cwd: place.tmpdir,
				command: node(""),
				logPath: "relative.log",
			}),
		).rejects.toMatchObject({ code: "EINVAL" });
		expect(existsSync(workdir)).toBe(false);
	}, 20_000);

	it.skipIf(windows)(
		"creates 0600 logs, tightens existing log mode to 0600, and refuses symlink logPath (O_NOFOLLOW)",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "log-perms");
			const connection = connectTo(place);

			const freshLog = logFile(place, "fresh");
			await startJob(connection, {
				scope,
				id: "fresh-log",
				cwd: place.tmpdir,
				command: node("process.stdout.write('ok')"),
				logPath: freshLog,
			});
			await waitJob(connection, scope, "fresh-log");
			expect(statSync(freshLog).mode & 0o777).toBe(0o600);

			const existingLog = logFile(place, "existing");
			writeFileSync(existingLog, "stale-old-content");
			chmodSync(existingLog, 0o644);
			expect(statSync(existingLog).mode & 0o777).toBe(0o644);
			await startJob(connection, {
				scope,
				id: "tighten-log",
				cwd: place.tmpdir,
				command: node("process.stdout.write('new')"),
				logPath: existingLog,
			});
			await waitJob(connection, scope, "tighten-log");
			expect(statSync(existingLog).mode & 0o777).toBe(0o600);
			expect(readFileSync(existingLog, "utf8")).toBe("new");

			const target = join(place.tmpdir, "real-target.txt");
			const link = join(place.tmpdir, "symlink.log");
			writeFileSync(target, "untouched");
			symlinkSync(target, link);
			await expect(
				startJob(connection, {
					scope,
					id: "symlink-log",
					cwd: place.tmpdir,
					command: node("process.stdout.write('nope')"),
					logPath: link,
				}),
			).rejects.toBeInstanceOf(RemoteError);
			expect(readFileSync(target, "utf8")).toBe("untouched");
		},
		20_000,
	);

	it("supports readJobLog range reads before and after exit, 256 KiB default, 1 MiB cap, eof, and ERANGE", async () => {
		const place = newPlace();
		const scope = trackScope(place, "log-ranges");
		const connection = connectTo(place);

		const trigger = join(place.tmpdir, "finish-log");
		const bulkSize = 1_300_000;
		const logPath = logFile(place, "big");
		const script = [
			"const fs = require('node:fs');",
			`process.stdout.write('A'.repeat(${bulkSize - 4}) + 'MARK');`,
			`const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(trigger)})) { clearInterval(t); process.stdout.write('TAIL\\n'); process.exit(0); } }, 20);`,
		].join(" ");

		await startJob(connection, {
			scope,
			id: "big-log",
			cwd: place.tmpdir,
			command: node(script),
			logPath,
		});

		const running = await until(
			() => getJob(connection, scope, "big-log"),
			(job) => job.end >= bulkSize,
		);
		expect(running.state).toBe("running");

		const defaultChunk = await readJobLog(connection, scope, "big-log");
		expect(defaultChunk.offset).toBe(0);
		expect(defaultChunk.bytes.length).toBe(256 * 1024);
		expect(defaultChunk.end).toBeGreaterThanOrEqual(bulkSize);
		expect(defaultChunk.eof).toBe(false);

		const capped = await readJobLog(connection, scope, "big-log", { offset: 0, length: 2 * 1024 * 1024 });
		expect(capped.offset).toBe(0);
		expect(capped.bytes.length).toBe(1024 * 1024);
		expect(capped.eof).toBe(false);

		const tailRunning = await readJobLog(connection, scope, "big-log", { offset: bulkSize - 4, length: 64 });
		expect(tailRunning.offset).toBe(bulkSize - 4);
		expect(Buffer.from(tailRunning.bytes).toString("utf8")).toBe("MARK");
		expect(tailRunning.eof).toBe(true);

		const atEnd = await readJobLog(connection, scope, "big-log", { offset: running.end, length: 64 });
		expect(atEnd.bytes.length).toBe(0);
		expect(atEnd.eof).toBe(true);

		await expect(readJobLog(connection, scope, "big-log", { offset: running.end + 1 })).rejects.toMatchObject({
			code: "ERANGE",
		});

		writeFileSync(trigger, "go");
		const finished = await waitJob(connection, scope, "big-log");
		expect(finished.state).toBe("exited");
		expect(finished.end).toBe(bulkSize + 5);

		const afterExit = await readJobLog(connection, scope, "big-log", { offset: bulkSize - 4, length: 64 });
		expect(Buffer.from(afterExit.bytes).toString("utf8")).toBe("MARKTAIL\n");
		expect(afterExit.end).toBe(finished.end);
		expect(afterExit.eof).toBe(true);
		expect(readFileSync(logPath).length).toBe(finished.end);

		await expect(readJobLog(connection, scope, "big-log", { offset: finished.end + 1 })).rejects.toMatchObject({
			code: "ERANGE",
		});
	}, 30_000);

	it("attaches with replay and live output, survives detach and disconnect, reattaches from offset, and enforces ERANGE", async () => {
		const place = newPlace();
		const scope = trackScope(place, "attach");
		const first = connectTo(place);

		const step1 = join(place.tmpdir, "step1");
		const step2 = join(place.tmpdir, "step2");
		const script = [
			"const fs = require('node:fs');",
			"process.stdout.write('first\\n');",
			"let stage = 0;",
			"const t = setInterval(() => {",
			`  if (stage === 0 && fs.existsSync(${JSON.stringify(step1)})) { stage = 1; process.stdout.write('second\\n'); }`,
			`  if (stage === 1 && fs.existsSync(${JSON.stringify(step2)})) { clearInterval(t); process.stdout.write('third\\n'); process.exit(5); }`,
			"}, 20);",
		].join(" ");

		await startJob(first, {
			scope,
			id: "stream-job",
			cwd: place.tmpdir,
			command: node(script),
			logPath: logFile(place, "stream"),
		});

		const initial = collector();
		const firstAttach = await attachJob(first, { scope, id: "stream-job", from: 0, onData: initial.onData });
		expect(firstAttach.id).toBe("stream-job");
		expect(firstAttach.attached.from).toBe(0);
		await initial.waitFor("first\n");
		expect(initial.offsets[0]).toBe(0);
		const firstLen = Buffer.byteLength("first\n", "utf8");

		// Detaching aborts only the attachment; job keeps running.
		firstAttach.detach();
		await expect(firstAttach.done).rejects.toMatchObject({ code: "aborted" });
		expect((await getJob(first, scope, "stream-job")).state).toBe("running");

		// Dropping the connection also leaves the job running.
		await first.close();
		writeFileSync(step1, "go");

		const second = connectTo(place);
		const afterStep1 = await until(
			() => getJob(second, scope, "stream-job"),
			(job) => job.end >= firstLen + Buffer.byteLength("second\n", "utf8"),
		);

		await expect(
			attachJob(second, { scope, id: "stream-job", from: afterStep1.end + 100, onData: () => {} }),
		).rejects.toMatchObject({ code: "ERANGE" });

		const resumed = collector();
		const secondAttach = await attachJob(second, {
			scope,
			id: "stream-job",
			from: firstLen,
			onData: resumed.onData,
		});
		expect(secondAttach.attached.from).toBe(firstLen);
		expect(secondAttach.attached.end).toBeGreaterThanOrEqual(afterStep1.end);
		await resumed.waitFor("second\n");
		expect(resumed.offsets[0]).toBe(firstLen);
		expect(resumed.text()).not.toContain("first");

		const waiting = waitJob(second, scope, "stream-job");
		writeFileSync(step2, "go");

		const [attachedFinal, waitedFinal] = await Promise.all([secondAttach.done, waiting]);
		expect(attachedFinal).toMatchObject({
			id: "stream-job",
			state: "exited",
			exitCode: 5,
			signal: null,
			error: null,
		});
		expect(waitedFinal).toEqual(attachedFinal);
		expect(attachedFinal.endedAt).not.toBeNull();
		expect(resumed.text()).toBe("second\nthird\n");

		// Reattaching to an already terminal job replays from 0 and resolves done immediately.
		const fullReplay = collector();
		const replayAttach = await attachJob(second, { scope, id: "stream-job", from: 0, onData: fullReplay.onData });
		const replayDone = await replayAttach.done;
		expect(replayDone).toEqual(attachedFinal);
		expect(fullReplay.text()).toBe("first\nsecond\nthird\n");
	}, 20_000);

	it("handles exited nonzero, timed_out, cancelled (killing descendants), and spawn failure lifecycle states", async () => {
		const place = newPlace();
		const scope = trackScope(place, "lifecycle");
		const connection = connectTo(place);

		// Nonzero exit -> exited with exitCode.
		await startJob(connection, {
			scope,
			id: "nonzero",
			cwd: place.tmpdir,
			command: node("process.exitCode = 7"),
			logPath: logFile(place, "nonzero"),
		});
		const nonzero = await waitJob(connection, scope, "nonzero");
		expect(nonzero).toMatchObject({ state: "exited", exitCode: 7, signal: null, error: null });
		expect(nonzero.endedAt).not.toBeNull();

		// Timeout kills leader + descendant and records timed_out; cancel afterwards is idempotent.
		const spawnChildScript = [
			"const cp = require('node:child_process');",
			"const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 100_000)'], { stdio: 'ignore' });",
			"process.stdout.write('CHILD=' + child.pid + '\\n');",
			"setInterval(() => {}, 100_000);",
		].join(" ");
		const timeoutLog = logFile(place, "timeout");
		const timeoutOut = collector();
		const timeoutCommand = windows
			? node(spawnChildScript)
			: ["/bin/sh", "-c", `${SLEEP_BIN} 30 & echo CHILD=$!; wait`];
		await startJob(connection, {
			scope,
			id: "timeout-job",
			cwd: place.tmpdir,
			command: timeoutCommand,
			timeoutMs: windows ? 4000 : 2000,
			logPath: timeoutLog,
		});
		const timeoutAttached = await attachJob(connection, {
			scope,
			id: "timeout-job",
			from: 0,
			onData: timeoutOut.onData,
		});
		const timeoutChildPid = await until(
			async () => {
				const match = /CHILD=(\d+)\r?\n/.exec(timeoutOut.text());
				return match?.[1] === undefined ? undefined : Number(match[1]);
			},
			(pid) => pid !== undefined,
		);
		if (timeoutChildPid === undefined) {
			throw new Error("expected timeout descendant pid");
		}
		const timedOut = await timeoutAttached.done;
		expect(timedOut.state).toBe("timed_out");
		expect(timedOut.endedAt).not.toBeNull();
		await until(
			async () => alive(timeoutChildPid),
			(isAlive) => !isAlive,
		);
		expect(alive(timeoutChildPid)).toBe(false);
		const cancelTimedOut = await cancelJob(connection, scope, "timeout-job");
		expect(cancelTimedOut.state).toBe("timed_out");

		// Cancel kills leader + descendant, settles active attachment, and is idempotent.
		const cancelOut = collector();
		const cancelStarted = await startJob(connection, {
			scope,
			id: "cancel-job",
			cwd: place.tmpdir,
			command: node(spawnChildScript),
			logPath: logFile(place, "cancel"),
		});
		const cancelAttached = await attachJob(connection, {
			scope,
			id: "cancel-job",
			from: 0,
			onData: cancelOut.onData,
		});
		const childPid = await until(
			async () => {
				const match = /CHILD=(\d+)\r?\n/.exec(cancelOut.text());
				return match?.[1] === undefined ? undefined : Number(match[1]);
			},
			(pid) => pid !== undefined,
		);
		const leaderPid = cancelStarted.pid;
		if (childPid === undefined || leaderPid === null) {
			throw new Error("expected running child and leader pids");
		}
		expect(alive(childPid)).toBe(true);
		expect(alive(leaderPid)).toBe(true);

		const cancelled = await cancelJob(connection, scope, "cancel-job");
		expect(cancelled.state).toBe("cancelled");
		expect(cancelled.endedAt).not.toBeNull();
		const attachedCancelled = await cancelAttached.done;
		expect(attachedCancelled.state).toBe("cancelled");
		await until(
			async () => alive(childPid) || alive(leaderPid),
			(anyAlive) => !anyAlive,
		);
		expect(alive(childPid)).toBe(false);
		expect(alive(leaderPid)).toBe(false);
		const cancelledAgain = await cancelJob(connection, scope, "cancel-job");
		expect(cancelledAgain.state).toBe("cancelled");

		// Spawn failure rejects jobStart with spawn_error while keeping the failed record observable.
		const missingBin = join(place.tmpdir, "definitely-missing-executable");
		await expect(
			startJob(connection, {
				scope,
				id: "spawn-fail",
				cwd: place.tmpdir,
				command: [missingBin],
				logPath: logFile(place, "spawn-fail"),
			}),
		).rejects.toMatchObject({ code: "spawn_error" });

		const failedInfo = await getJob(connection, scope, "spawn-fail");
		expect(failedInfo.state).toBe("failed");
		expect(failedInfo.pid).toBeNull();
		expect(failedInfo.endedAt).not.toBeNull();
		expect(failedInfo.error).not.toBeNull();
		expect((await listJobs(connection, scope)).map((job) => job.id)).toContain("spawn-fail");

		// Repeating startJob for an already-recorded failed job returns its preserved descriptor without rerunning.
		const retryFailed = await startJob(connection, {
			scope,
			id: "spawn-fail",
			cwd: place.tmpdir,
			command: [missingBin],
			logPath: logFile(place, "spawn-fail"),
		});
		expect(retryFailed).toEqual(failedInfo);

		await removeJob(connection, scope, "spawn-fail");
		await expect(getJob(connection, scope, "spawn-fail")).rejects.toMatchObject({ code: "ENOENT" });
	}, 25_000);

	it.skipIf(windows)(
		"records POSIX signal and 128 + signal exitCode on signal termination",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "signal");
			const connection = connectTo(place);

			await startJob(connection, {
				scope,
				id: "sigterm-job",
				cwd: place.tmpdir,
				command: node("process.kill(process.pid, 'SIGTERM')"),
				logPath: logFile(place, "sigterm"),
			});
			const done = await waitJob(connection, scope, "sigterm-job");
			expect(done.state).toBe("exited");
			expect(done.signal).toBe(15);
			expect(done.exitCode).toBe(143);
		},
		20_000,
	);

	it("creates missing log directories and does not keep a holder when a fresh job cannot prepare its log", async () => {
		const place = newPlace();
		const scope = trackScope(place, "bad-log");
		const connection = connectTo(place);
		const id = "retry-log";
		const blockingFile = join(place.tmpdir, "work");
		const logPath = join(blockingFile, "logs", "job.log");
		const options = { scope, id, cwd: place.tmpdir, command: node("process.stdout.write('ran once')"), logPath };
		writeFileSync(blockingFile, "not a directory");
		await expect(startJob(connection, options)).rejects.toMatchObject({ code: "spawn_error" });
		await expect(getJob(connection, scope, id)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await listJobs(connection, scope)).toEqual([]);

		rmSync(blockingFile);
		await startJob(connection, options);
		expect((await waitJob(connection, scope, id)).state).toBe("exited");
		expect(readFileSync(logPath, "utf8")).toBe("ran once");
	});

	it("isolates scopes, refuses removeJob on active jobs, reports ENOENT for unknown ids, and preserves logPath", async () => {
		const place = newPlace();
		const scopeA = trackScope(place, "scope-a");
		const scopeB = trackScope(place, "scope-b");
		const connection = connectTo(place);

		const logPath = logFile(place, "retained");
		const started = await startJob(connection, {
			scope: scopeA,
			id: "keep-log",
			cwd: place.tmpdir,
			command: node("process.stdout.write('preserve-me\\n'); setInterval(() => {}, 100_000)"),
			logPath,
		});
		await until(
			() => getJob(connection, scopeA, "keep-log"),
			(job) => job.end >= Buffer.byteLength("preserve-me\n", "utf8"),
		);

		// Scope B cannot see Scope A's job.
		expect(await listJobs(connection, scopeB)).toEqual([]);
		await expect(getJob(connection, scopeB, started.id)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(attachJob(connection, { scope: scopeB, id: started.id })).rejects.toMatchObject({ code: "ENOENT" });
		await expect(waitJob(connection, scopeB, started.id)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(readJobLog(connection, scopeB, started.id)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(cancelJob(connection, scopeB, started.id)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(removeJob(connection, scopeB, started.id)).rejects.toMatchObject({ code: "ENOENT" });

		// Active jobs cannot be removed before cancel.
		await expect(removeJob(connection, scopeA, started.id)).rejects.toBeInstanceOf(RemoteError);
		expect((await getJob(connection, scopeA, started.id)).state).toBe("running");

		await cancelJob(connection, scopeA, started.id);
		expect(existsSync(logPath)).toBe(true);

		await removeJob(connection, scopeA, started.id);
		expect(await listJobs(connection, scopeA)).toEqual([]);
		await expect(getJob(connection, scopeA, started.id)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(removeJob(connection, scopeA, started.id)).rejects.toMatchObject({ code: "ENOENT" });

		// Log file stays intact after cancel and remove.
		expect(readFileSync(logPath, "utf8")).toBe("preserve-me\n");
	}, 20_000);

	it.skipIf(windows)(
		"recovers killed holder: kills orphan, persists interrupted failed state without rerunning, and preserves stale terminal state",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "stale-holder");
			const connection = connectTo(place);

			// 1. Active job whose holder receives SIGKILL.
			const runCountFile = join(place.tmpdir, "active-runs");
			const activeLog = logFile(place, "stale-active");
			const activeScript = [
				`require('node:fs').appendFileSync(${JSON.stringify(runCountFile)}, process.pid + '\\n');`,
				"process.stdout.write('ALIVE\\n');",
				"setInterval(() => {}, 100_000);",
			].join(" ");
			await startJob(connection, {
				scope,
				id: "killed-active",
				cwd: place.tmpdir,
				command: node(activeScript),
				logPath: activeLog,
			});
			const activeOut = collector();
			const attached = await attachJob(connection, {
				scope,
				id: "killed-active",
				from: 0,
				onData: activeOut.onData,
			});
			await activeOut.waitFor("ALIVE\n");

			const activeMeta = findJobMetadata(place, "killed-active");
			const orphanPid = activeMeta.metadata.pid;
			if (orphanPid === null) {
				throw new Error("expected running job pid in metadata");
			}
			expect(alive(orphanPid)).toBe(true);

			process.kill(activeMeta.metadata.holder, "SIGKILL");
			await expect(attached.done).rejects.toMatchObject({ code: "ECONNRESET" });
			await until(
				async () => alive(activeMeta.metadata.holder),
				(isAlive) => !isAlive,
			);

			// Recovery kills the orphaned job process and persists the interrupted record as failed.
			const recovered = await getJob(connection, scope, "killed-active");
			expect(recovered.state).toBe("failed");
			expect(recovered.endedAt).not.toBeNull();
			expect(recovered.error).not.toBeNull();
			await until(
				async () => alive(orphanPid),
				(isAlive) => !isAlive,
			);
			expect((await listJobs(connection, scope)).map((job) => job.id)).toContain("killed-active");

			// startJob with the same (scope, id) returns the interrupted descriptor and never reruns the command.
			const retry = await startJob(connection, {
				scope,
				id: "killed-active",
				cwd: place.tmpdir,
				command: node(activeScript),
				logPath: activeLog,
			});
			expect(retry.state).toBe("failed");
			expect(retry.error).toBe(recovered.error);
			expect(readFileSync(runCountFile, "utf8").trim().split("\n")).toHaveLength(1);

			// Preserved log remains readable before and after removeJob.
			const logChunk = await readJobLog(connection, scope, "killed-active");
			expect(Buffer.from(logChunk.bytes).toString("utf8")).toBe("ALIVE\n");
			await removeJob(connection, scope, "killed-active");
			expect(readFileSync(activeLog, "utf8")).toBe("ALIVE\n");

			// 2. Terminal job whose holder receives SIGKILL retains its original terminal state.
			const termLog = logFile(place, "stale-terminal");
			await startJob(connection, {
				scope,
				id: "killed-terminal",
				cwd: place.tmpdir,
				command: node("process.stdout.write('DONE\\n'); process.exitCode = 4;"),
				logPath: termLog,
			});
			const exited = await waitJob(connection, scope, "killed-terminal");
			expect(exited).toMatchObject({ state: "exited", exitCode: 4 });

			const termMeta = findJobMetadata(place, "killed-terminal");
			const reaper = process.platform === "linux" ? (await connection.info()).pid : undefined;
			// On Linux, stop the daemon that reaps the holder so recovery must handle the unreaped process.
			const recovery = reaper === undefined ? connection : connectTo(place);
			const draft = termMeta.path.replace(/\.json$/, ".temp");
			if (reaper !== undefined) {
				process.kill(reaper, "SIGSTOP");
			}
			try {
				if (reaper !== undefined) {
					await until(
						async () => linuxProcessFields(reaper)?.[0],
						(state) => state === "T",
					);
				}
				process.kill(termMeta.metadata.holder, "SIGKILL");
				await until(
					async () => alive(termMeta.metadata.holder),
					(isAlive) => !isAlive,
				);
				if (reaper !== undefined && linuxProcessFields(termMeta.metadata.holder)?.[0] !== "Z") {
					throw new Error("The holder must still be unreaped when recovery starts");
				}

				// A failed recovery is not an empty listing. Block the replacement's atomic metadata write.
				mkdirSync(draft);
				await expect(listJobs(recovery, scope)).rejects.toMatchObject({ code: "spawn_error" });
			} finally {
				if (reaper !== undefined) {
					process.kill(reaper, "SIGCONT");
				}
				rmSync(draft, { recursive: true, force: true });
			}

			// The holder accepts the connection, then dies with the request unread (ECONNRESET on Linux).
			const socket = termMeta.path.replace(/\.json$/, ".sock");
			rmSync(socket, { force: true });
			const dying = createServer({ pauseOnConnect: true }, (stream) => {
				dying.close();
				stream.destroy();
			});
			await new Promise<void>((resolve, reject) => {
				dying.once("error", reject);
				dying.listen(socket, resolve);
			});
			const recoveredTerminal = await getJob(connection, scope, "killed-terminal");
			expect(recoveredTerminal).toMatchObject({
				id: "killed-terminal",
				state: "exited",
				exitCode: 4,
				end: exited.end,
			});
			expect(Buffer.from((await readJobLog(connection, scope, "killed-terminal")).bytes).toString("utf8")).toBe(
				"DONE\n",
			);
			await removeJob(connection, scope, "killed-terminal");
			expect(readFileSync(termLog, "utf8")).toBe("DONE\n");
		},
		25_000,
	);
});
