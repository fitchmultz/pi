import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { Connection, type Json, type Transport, type TransportEvents } from "../src/connection.ts";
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
import { collector, encodeFrame, FRAME_REQUEST, isJsonObject } from "./kept-jobs-fixture.ts";

const FRAME_RESULT = 2;
const FRAME_ERROR = 3;
const FRAME_EVENT = 4;
const FRAME_CANCEL = 5;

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
	onTestFinished(() => connection.close());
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
		onTestFinished(() => connection.close());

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
			if (op === "jobStart" || op === "jobInfo") {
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
