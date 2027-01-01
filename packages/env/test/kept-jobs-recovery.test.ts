import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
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
	runtimeFolder,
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
				await expect.poll(() => alive(secondMeta.metadata.holder), { timeout: 5000 }).toBe(false);
				owned.delete(secondMeta.metadata.holder);
				expect(findJobMetadata(place, first.id).metadata.holder).toBe(secondMeta.metadata.holder);
				expect(await getJob(connection, scope, first.id)).toMatchObject({ state: "exited", pid: second.pid });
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
				await expect.poll(() => alive(metadata.holder), { timeout: 5000 }).toBe(false);
				owned.delete(metadata.holder);
				const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (!isJsonObject(saved)) {
					throw new Error("missing job metadata");
				}
				expect(saved.state).toBe("exited");
				expect(saved.exitCode).toBe(0);
				expect(saved.error).toBeNull();
				expect(existsSync(claim)).toBe(true);
				expect(existsSync(path.replace(/\.json$/, ".sock"))).toBe(false);
				const second = connectTo(place);
				expect(await getJob(second, scope, job.id)).toMatchObject({ state: "exited", exitCode: 0, error: null });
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

	it("expires retired terminal jobs via public daemon operations and deletes their runtime files without touching logPath", async () => {
		const place = newPlace();
		const scope = trackScope(place, "expiry");
		const connection = connectTo(place);

		const ids = ["exp-get", "exp-start", "exp-list"] as const;
		const logs = new Map<string, string>();
		const metas = new Map<string, ReturnType<typeof findJobMetadata>>();
		for (const id of ids) {
			const logPath = logFile(place, id);
			logs.set(id, logPath);
			await startJob(connection, {
				scope,
				id,
				cwd: place.tmpdir,
				command: node(`process.stdout.write(${JSON.stringify(`${id}\n`)})`),
				logPath,
			});
			await waitJob(connection, scope, id);
			const meta = findJobMetadata(place, id);
			metas.set(id, meta);
			await expect.poll(() => alive(meta.metadata.holder), { timeout: 5000 }).toBe(false);
			expect(windows || !existsSync(meta.path.replace(/\.json$/, ".sock"))).toBe(true);
		}

		// Backdate every retired record past the 24-hour retention limit.
		const expiredAt = Date.now() - 86_400_000 - 1000;
		for (const meta of metas.values()) {
			const record: unknown = JSON.parse(readFileSync(meta.path, "utf8"));
			if (!isJsonObject(record)) {
				throw new Error("missing job metadata");
			}
			writeFileSync(meta.path, JSON.stringify({ ...record, endedAt: expiredAt }));
		}

		// 1. Lookup (`getJob`) hides and deletes the expired record while preserving its log.
		const getMeta = metas.get("exp-get");
		const getLog = logs.get("exp-get");
		if (getMeta === undefined || getLog === undefined) {
			throw new Error("missing exp-get fixture");
		}
		await expect(getJob(connection, scope, "exp-get")).rejects.toMatchObject({ code: "ENOENT" });
		expect(existsSync(getMeta.path)).toBe(false);
		expect(existsSync(getMeta.path.replace(/\.json$/, ".claim"))).toBe(false);
		expect(readFileSync(getLog, "utf8")).toBe("exp-get\n");

		// 2. Starting the same (scope, id) after expiry replaces the expired record with a fresh run.
		const rerunLog = logFile(place, "exp-start-fresh");
		await startJob(connection, {
			scope,
			id: "exp-start",
			cwd: place.tmpdir,
			command: node("process.stdout.write('FRESH\\n')"),
			logPath: rerunLog,
		});
		const rerunDone = await waitJob(connection, scope, "exp-start");
		expect(rerunDone).toMatchObject({ state: "exited", exitCode: 0 });
		expect(readFileSync(rerunLog, "utf8")).toBe("FRESH\n");
		const startLog = logs.get("exp-start");
		if (startLog === undefined) {
			throw new Error("missing exp-start log");
		}
		expect(readFileSync(startLog, "utf8")).toBe("exp-start\n");
		await removeJob(connection, scope, "exp-start");

		// 3. Listing (`listJobs`) hides and deletes the remaining expired record and cleans the empty scope folder.
		const listMeta = metas.get("exp-list");
		const listLog = logs.get("exp-list");
		if (listMeta === undefined || listLog === undefined) {
			throw new Error("missing exp-list fixture");
		}
		expect(await listJobs(connection, scope)).toEqual([]);
		expect(existsSync(listMeta.path)).toBe(false);
		expect(existsSync(listMeta.path.replace(/\.json$/, ".claim"))).toBe(false);
		expect(existsSync(dirname(listMeta.path))).toBe(false);
		expect(readFileSync(listLog, "utf8")).toBe("exp-list\n");
	}, 20_000);

	it("opportunistically sweeps expired records across other scopes on job creation once per sweep interval", async () => {
		const place = newPlace();
		const scopeA = trackScope(place, "sweep-stale-a");
		const scopeB = trackScope(place, "sweep-stale-b");
		const scopeFresh = trackScope(place, "sweep-fresh");
		const connection = connectTo(place);

		const logA = logFile(place, "sweep-a");
		await startJob(connection, {
			scope: scopeA,
			id: "stale-a",
			cwd: place.tmpdir,
			command: node("process.stdout.write('STALE-A\\n')"),
			logPath: logA,
		});
		await waitJob(connection, scopeA, "stale-a");
		const metaA = findJobMetadata(place, "stale-a");
		await expect.poll(() => alive(metaA.metadata.holder), { timeout: 5000 }).toBe(false);

		const expiredAt = Date.now() - 86_400_000 - 1000;
		const recordA: unknown = JSON.parse(readFileSync(metaA.path, "utf8"));
		if (!isJsonObject(recordA)) {
			throw new Error("missing stale-a metadata");
		}
		writeFileSync(metaA.path, JSON.stringify({ ...recordA, endedAt: expiredAt }));

		// First job creation in this runtime root had no root folder yet; starting in another scope runs the first sweep.
		const sweepMarker = join(runtimeFolder(place), ".job-sweep");
		expect(existsSync(sweepMarker)).toBe(false);

		await startJob(connection, {
			scope: scopeFresh,
			id: "fresh-1",
			cwd: place.tmpdir,
			command: node("process.stdout.write('FRESH-1\\n')"),
			logPath: logFile(place, "fresh-1"),
		});
		await waitJob(connection, scopeFresh, "fresh-1");
		expect(existsSync(sweepMarker)).toBe(true);
		expect(existsSync(metaA.path)).toBe(false);
		expect(existsSync(metaA.path.replace(/\.json$/, ".claim"))).toBe(false);
		expect(existsSync(dirname(metaA.path))).toBe(false);
		expect(readFileSync(logA, "utf8")).toBe("STALE-A\n");

		// Within the sweep interval, starting another job does not re-scan other scopes.
		const logB = logFile(place, "sweep-b");
		await startJob(connection, {
			scope: scopeB,
			id: "stale-b",
			cwd: place.tmpdir,
			command: node("process.stdout.write('STALE-B\\n')"),
			logPath: logB,
		});
		await waitJob(connection, scopeB, "stale-b");
		const metaB = findJobMetadata(place, "stale-b");
		await expect.poll(() => alive(metaB.metadata.holder), { timeout: 5000 }).toBe(false);
		const recordB: unknown = JSON.parse(readFileSync(metaB.path, "utf8"));
		if (!isJsonObject(recordB)) {
			throw new Error("missing stale-b metadata");
		}
		writeFileSync(metaB.path, JSON.stringify({ ...recordB, endedAt: expiredAt }));

		await startJob(connection, {
			scope: scopeFresh,
			id: "fresh-2",
			cwd: place.tmpdir,
			command: node("process.stdout.write('FRESH-2\\n')"),
			logPath: logFile(place, "fresh-2"),
		});
		await waitJob(connection, scopeFresh, "fresh-2");
		expect(existsSync(metaB.path)).toBe(true);

		// Once the sweep interval elapses again, the next job creation sweeps scope B too.
		const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(sweepMarker, twoHoursAgo, twoHoursAgo);
		await startJob(connection, {
			scope: scopeFresh,
			id: "fresh-3",
			cwd: place.tmpdir,
			command: node("process.stdout.write('FRESH-3\\n')"),
			logPath: logFile(place, "fresh-3"),
		});
		await waitJob(connection, scopeFresh, "fresh-3");
		expect(existsSync(metaB.path)).toBe(false);
		expect(existsSync(metaB.path.replace(/\.json$/, ".claim"))).toBe(false);
		expect(existsSync(dirname(metaB.path))).toBe(false);
		expect(readFileSync(logB, "utf8")).toBe("STALE-B\n");
	}, 25_000);

	it.skipIf(windows)(
		"recovers killed active holder without leaving a replacement process, handles unreaped and stuck-draft errors, and falls back past a dying terminal socket",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "stale-holder");
			const connection = connectTo(place);

			// 1. Active job whose holder receives SIGKILL (including unreaped Linux zombie and stuck draft write).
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
			// Attach through a separate daemon so stopping `connection` on Linux cannot stall attachment ECONNRESET.
			const recovery = connectTo(place);
			const activeOut = collector();
			const attached = await attachJob(recovery, {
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

			const reaper = process.platform === "linux" ? (await connection.info()).pid : undefined;
			const draft = activeMeta.path.replace(/\.json$/, ".temp");
			if (reaper !== undefined) {
				process.kill(reaper, "SIGSTOP");
			}
			let recovered: Awaited<ReturnType<typeof getJob>>;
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
				process.kill(activeMeta.metadata.holder, "SIGKILL");
				await expect(attached.done).rejects.toMatchObject({ code: "ECONNRESET" });
				await until(
					async () => alive(activeMeta.metadata.holder),
					(isAlive) => !isAlive,
				);
				if (reaper !== undefined && linuxProcessFields(activeMeta.metadata.holder)?.[0] !== "Z") {
					throw new Error("The holder must still be unreaped when recovery starts");
				}

				// A failed active recovery is not an empty listing. Block the atomic metadata write.
				mkdirSync(draft);
				await expect(listJobs(recovery, scope)).rejects.toMatchObject({ code: "spawn_error" });
				rmSync(draft, { recursive: true, force: true });

				// Direct daemon recovery kills the orphaned process and persists the interrupted record as failed.
				recovered = await getJob(recovery, scope, "killed-active");
			} finally {
				if (reaper !== undefined) {
					process.kill(reaper, "SIGCONT");
				}
				rmSync(draft, { recursive: true, force: true });
			}

			expect(recovered.state).toBe("failed");
			expect(recovered.endedAt).not.toBeNull();
			expect(recovered.error).not.toBeNull();
			await until(
				async () => alive(orphanPid),
				(isAlive) => !isAlive,
			);
			const recoveredMeta = findJobMetadata(place, "killed-active");
			expect(recoveredMeta.metadata.holder).toBe(activeMeta.metadata.holder);
			expect(alive(recoveredMeta.metadata.holder)).toBe(false);
			expect(existsSync(recoveredMeta.path.replace(/\.json$/, ".sock"))).toBe(false);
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

			// Preserved log remains readable before and after removeJob, and rotating it after recovery fails with EIO.
			const logChunk = await readJobLog(connection, scope, "killed-active");
			expect(Buffer.from(logChunk.bytes).toString("utf8")).toBe("ALIVE\n");
			const archivedActiveLog = join(place.tmpdir, "archived-active.log");
			renameSync(activeLog, archivedActiveLog);
			writeFileSync(activeLog, "OTHER\n");
			await expect(readJobLog(connection, scope, "killed-active", { offset: 0, length: 64 })).rejects.toMatchObject({
				code: "EIO",
			});
			await removeJob(connection, scope, "killed-active");
			expect(readFileSync(activeLog, "utf8")).toBe("OTHER\n");
			expect(readFileSync(archivedActiveLog, "utf8")).toBe("ALIVE\n");

			// 2. Retired terminal job falls back cleanly when a dying legacy socket accepts and resets unread.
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
			await expect.poll(() => alive(termMeta.metadata.holder), { timeout: 5000 }).toBe(false);
			const socket = termMeta.path.replace(/\.json$/, ".sock");
			expect(existsSync(socket)).toBe(false);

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
			expect(alive(termMeta.metadata.holder)).toBe(false);
			expect(Buffer.from((await readJobLog(connection, scope, "killed-terminal")).bytes).toString("utf8")).toBe(
				"DONE\n",
			);
			await removeJob(connection, scope, "killed-terminal");
			expect(readFileSync(termLog, "utf8")).toBe("DONE\n");
		},
		25_000,
	);

	it.skipIf(windows)(
		"refuses replaced or missing logs at interrupted active recovery without serving unrelated bytes",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "interrupted-log-check");
			const connection = connectTo(place);

			// 1. Log rotated to a same-size unrelated file before interrupted recovery runs.
			const replacedLog = logFile(place, "interrupted-replaced");
			await startJob(connection, {
				scope,
				id: "interrupted-replaced",
				cwd: place.tmpdir,
				command: node("process.stdout.write('ALIVE!\\n'); setInterval(() => {}, 100_000)"),
				logPath: replacedLog,
			});
			await until(
				() => getJob(connection, scope, "interrupted-replaced"),
				(job) => job.end >= Buffer.byteLength("ALIVE!\n", "utf8"),
			);
			const replacedMeta = findJobMetadata(place, "interrupted-replaced");
			const replacedOrphan = replacedMeta.metadata.pid;
			if (replacedOrphan === null) {
				throw new Error("expected running pid for interrupted-replaced");
			}
			process.kill(replacedMeta.metadata.holder, "SIGKILL");
			await until(
				async () => alive(replacedMeta.metadata.holder),
				(isAlive) => !isAlive,
			);
			const archivedReplaced = join(place.tmpdir, "archived-replaced.log");
			renameSync(replacedLog, archivedReplaced);
			writeFileSync(replacedLog, "OTHER!\n");

			const recoveredReplaced = await getJob(connection, scope, "interrupted-replaced");
			expect(recoveredReplaced.state).toBe("failed");
			expect(recoveredReplaced.end).toBe(0);
			expect(recoveredReplaced.endedAt).not.toBeNull();
			expect(recoveredReplaced.error).not.toBeNull();
			await until(
				async () => alive(replacedOrphan),
				(isAlive) => !isAlive,
			);
			expect(alive(replacedMeta.metadata.holder)).toBe(false);
			expect(existsSync(replacedMeta.path.replace(/\.json$/, ".sock"))).toBe(false);
			const emptyReplaced = await readJobLog(connection, scope, "interrupted-replaced", { offset: 0, length: 64 });
			expect(emptyReplaced.bytes.length).toBe(0);
			expect(emptyReplaced.end).toBe(0);
			expect(emptyReplaced.eof).toBe(true);
			await expect(readJobLog(connection, scope, "interrupted-replaced", { offset: 1 })).rejects.toMatchObject({
				code: "ERANGE",
			});
			await removeJob(connection, scope, "interrupted-replaced");
			expect(readFileSync(replacedLog, "utf8")).toBe("OTHER!\n");
			expect(readFileSync(archivedReplaced, "utf8")).toBe("ALIVE!\n");

			// 2. Log unlinked before interrupted recovery runs.
			const missingLog = logFile(place, "interrupted-missing");
			await startJob(connection, {
				scope,
				id: "interrupted-missing",
				cwd: place.tmpdir,
				command: node("process.stdout.write('ALIVE!\\n'); setInterval(() => {}, 100_000)"),
				logPath: missingLog,
			});
			await until(
				() => getJob(connection, scope, "interrupted-missing"),
				(job) => job.end >= Buffer.byteLength("ALIVE!\n", "utf8"),
			);
			const missingMeta = findJobMetadata(place, "interrupted-missing");
			const missingOrphan = missingMeta.metadata.pid;
			if (missingOrphan === null) {
				throw new Error("expected running pid for interrupted-missing");
			}
			process.kill(missingMeta.metadata.holder, "SIGKILL");
			await until(
				async () => alive(missingMeta.metadata.holder),
				(isAlive) => !isAlive,
			);
			rmSync(missingLog);

			const recoveredMissing = await getJob(connection, scope, "interrupted-missing");
			expect(recoveredMissing.state).toBe("failed");
			expect(recoveredMissing.end).toBe(0);
			expect(recoveredMissing.endedAt).not.toBeNull();
			expect(recoveredMissing.error).not.toBeNull();
			await until(
				async () => alive(missingOrphan),
				(isAlive) => !isAlive,
			);
			expect(alive(missingMeta.metadata.holder)).toBe(false);
			expect(existsSync(missingMeta.path.replace(/\.json$/, ".sock"))).toBe(false);
			const emptyMissing = await readJobLog(connection, scope, "interrupted-missing", { offset: 0, length: 64 });
			expect(emptyMissing.bytes.length).toBe(0);
			expect(emptyMissing.end).toBe(0);
			expect(emptyMissing.eof).toBe(true);
			await removeJob(connection, scope, "interrupted-missing");
			await expect(getJob(connection, scope, "interrupted-missing")).rejects.toMatchObject({ code: "ENOENT" });
		},
		25_000,
	);

	it.skipIf(windows)(
		"removes a finished job while a paused attachment stalls drain, and delivers full output when a slow attachment resumes",
		async () => {
			const place = newPlace();
			const scope = trackScope(place, "remove-during-drain");
			const connection = connectTo(place);

			// 1. Paused raw attachment admitted before exit stalls terminal drain; explicit remove succeeds and retires holder.
			const triggerStalled = join(place.tmpdir, "go-stalled");
			const stalledLog = logFile(place, "stalled-drain");
			const stalledBytes = 4 * 1024 * 1024;
			const stalledScript = [
				"const fs = require('node:fs');",
				"process.stdout.write('READY\\n');",
				"const t = setInterval(() => {",
				`  if (fs.existsSync(${JSON.stringify(triggerStalled)})) {`,
				"    clearInterval(t);",
				`    process.stdout.write(Buffer.alloc(${stalledBytes}, 65), () => process.exit(0));`,
				"  }",
				"}, 20);",
			].join(" ");
			await startJob(connection, {
				scope,
				id: "stalled-job",
				cwd: place.tmpdir,
				command: node(stalledScript),
				logPath: stalledLog,
			});
			await until(
				() => getJob(connection, scope, "stalled-job"),
				(job) => job.end >= Buffer.byteLength("READY\n", "utf8"),
			);
			const stalledMeta = findJobMetadata(place, "stalled-job");
			const stalledClient = createConnection(stalledMeta.path.replace(/\.json$/, ".sock"));
			try {
				stalledClient.write(
					encodeFrame(FRAME_REQUEST, 1, {
						protocol: 1,
						scope,
						id: "stalled-job",
						op: "attach",
						from: 0,
						output: true,
					}),
				);
				// Pause after the holder admits the attachment so the 4 MiB terminal replay stalls in the socket buffer.
				await once(stalledClient, "readable");
				writeFileSync(triggerStalled, "go");
				const finished = await waitJob(connection, scope, "stalled-job");
				expect(finished).toMatchObject({ state: "exited", exitCode: 0, end: 6 + stalledBytes });

				await removeJob(connection, scope, "stalled-job");
				expect(existsSync(stalledMeta.path)).toBe(false);
				expect(existsSync(stalledMeta.path.replace(/\.json$/, ".claim"))).toBe(false);
				expect(existsSync(stalledMeta.path.replace(/\.json$/, ".sock"))).toBe(false);
				await expect(getJob(connection, scope, "stalled-job")).rejects.toMatchObject({ code: "ENOENT" });
				await expect.poll(() => alive(stalledMeta.metadata.holder), { timeout: 5000 }).toBe(false);
				expect(statSync(stalledLog).size).toBe(6 + stalledBytes);
			} finally {
				stalledClient.destroy();
			}

			// 2. Positive control: a slow raw attachment that resumes within budget receives full output and clean removal.
			const triggerResumed = join(place.tmpdir, "go-resumed");
			const resumedLog = logFile(place, "resumed-drain");
			const resumedBody = "Z".repeat(512 * 1024);
			const resumedScript = [
				"const fs = require('node:fs');",
				"process.stdout.write('READY\\n');",
				"const t = setInterval(() => {",
				`  if (fs.existsSync(${JSON.stringify(triggerResumed)})) {`,
				"    clearInterval(t);",
				`    process.stdout.write(${JSON.stringify(`${resumedBody}END\n`)}, () => process.exit(0));`,
				"  }",
				"}, 20);",
			].join(" ");
			await startJob(connection, {
				scope,
				id: "resumed-job",
				cwd: place.tmpdir,
				command: node(resumedScript),
				logPath: resumedLog,
			});
			await until(
				() => getJob(connection, scope, "resumed-job"),
				(job) => job.end >= Buffer.byteLength("READY\n", "utf8"),
			);
			const resumedMeta = findJobMetadata(place, "resumed-job");
			const resumedClient = createConnection(resumedMeta.path.replace(/\.json$/, ".sock"));
			try {
				resumedClient.write(
					encodeFrame(FRAME_REQUEST, 1, {
						protocol: 1,
						scope,
						id: "resumed-job",
						op: "attach",
						from: 0,
						output: true,
					}),
				);
				await once(resumedClient, "readable");
				writeFileSync(triggerResumed, "go");
				const finished = await waitJob(connection, scope, "resumed-job");
				expect(finished).toMatchObject({ state: "exited", exitCode: 0 });

				const chunks: Buffer[] = [];
				const drained = new Promise<void>((resolve, reject) => {
					resumedClient.on("data", (chunk: Buffer) => {
						chunks.push(chunk);
					});
					resumedClient.once("error", reject);
					resumedClient.once("end", resolve);
				});
				const removing = removeJob(connection, scope, "resumed-job");
				await Promise.all([removing, drained]);

				const raw = Buffer.concat(chunks).toString("utf8");
				expect(raw).toContain("END\n");
				expect(raw).toContain('"state":"exited"');
				expect(existsSync(resumedMeta.path)).toBe(false);
				expect(existsSync(resumedMeta.path.replace(/\.json$/, ".claim"))).toBe(false);
				await expect.poll(() => alive(resumedMeta.metadata.holder), { timeout: 5000 }).toBe(false);
				expect(readFileSync(resumedLog, "utf8")).toBe(`READY\n${resumedBody}END\n`);
			} finally {
				resumedClient.destroy();
			}
		},
		25_000,
	);
});
