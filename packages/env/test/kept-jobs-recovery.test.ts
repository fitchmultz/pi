import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { attachJob, getJob, listJobs, readJobLog, removeJob, startJob, waitJob } from "../src/jobs.ts";
import { SLEEP_BIN } from "./daemon.ts";
import {
	alive,
	collector,
	connectTo,
	encodeFrame,
	FRAME_REQUEST,
	findJobMetadata,
	isJsonObject,
	linuxProcessFields,
	logFile,
	newPlace,
	node,
	trackScope,
	until,
	windows,
} from "./kept-jobs-fixture.ts";

describe("kept job holder recovery", () => {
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
					const taskDir = `/proc/${reaper}/task`;
					await until(
						async () => {
							const tids = readdirSync(taskDir);
							// The leader can stop before the thread waiting to reap this holder.
							return tids.length > 0 && tids.every((tid) => linuxProcessFields(Number(tid))?.[0] === "T");
						},
						(stopped) => stopped,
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
