import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RemoteError } from "../src/connection.ts";
import { attachJob, cancelJob, getJob, listJobs, readJobLog, removeJob, startJob, waitJob } from "../src/jobs.ts";
import { SLEEP_BIN } from "./daemon.ts";
import {
	alive,
	collector,
	connectTo,
	logFile,
	newPlace,
	node,
	trackScope,
	until,
	windows,
} from "./kept-jobs-fixture.ts";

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
		const options = {
			scope,
			id: "race-job",
			cwd: place.tmpdir,
			command: node(raceScript),
			logPath: logFile(place, "race"),
		};
		const [a, b] = await Promise.all([startJob(second, options), startJob(third, options)]);
		expect(a.pid).toBe(b.pid);
		await waitJob(second, scope, "race-job");
		const lines = readFileSync(runsFile, "utf8").trim().split("\n");
		expect(lines).toHaveLength(1);
	}, 20_000);

	it("applies cwd, argv, command, env, inheritEnv, shellPath, merged raw output, and input validation", async () => {
		const place = newPlace();
		const scope = trackScope(place, "exec-opts");
		const connection = connectTo(place);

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
		expect(shellDone, shellDone.error ?? undefined).toMatchObject({ state: "exited", exitCode: 0 });
		const rawShell = readFileSync(shellLog, "utf8");
		expect(rawShell).toContain(windows ? "SHELL-yes" : "SHELL=yes SUM=42\n");

		const opaque = "../task name/机器".repeat(100);
		const options = { scope, cwd: place.tmpdir, command: node(""), logPath: logFile(place, "opaque-id") };
		await startJob(connection, { ...options, id: opaque });
		expect((await waitJob(connection, scope, opaque)).id).toBe(opaque);
		for (const invalid of [
			{ id: "" },
			{ id: "a\0b" },
			{ id: "rel-cwd", cwd: "relative/dir" },
			{ id: "rel-log", logPath: "relative.log" },
		]) {
			await expect(startJob(connection, { ...options, ...invalid }), JSON.stringify(invalid)).rejects.toMatchObject({
				code: "EINVAL",
			});
		}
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

	it("records nonzero process exits", async () => {
		const place = newPlace();
		const scope = trackScope(place, "lifecycle");
		const connection = connectTo(place);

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
	});

	it.each(["timed_out", "cancelled"] as const)(
		"kills descendants and keeps %s after a repeat cancel",
		async (state) => {
			const place = newPlace();
			const scope = trackScope(place, state);
			const connection = connectTo(place);
			const id = "tree";
			const out = collector();
			const spawnChildScript = [
				"const cp = require('node:child_process');",
				"const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 100_000)'], { stdio: 'ignore' });",
				"process.stdout.write('CHILD=' + child.pid + '\\n');",
				"setInterval(() => {}, 100_000);",
			].join(" ");
			const started = await startJob(connection, {
				scope,
				id,
				cwd: place.tmpdir,
				command:
					state === "timed_out" && !windows
						? ["/bin/sh", "-c", `${SLEEP_BIN} 30 & echo CHILD=$!; wait`]
						: node(spawnChildScript),
				...(state === "timed_out" ? { timeoutMs: windows ? 4000 : 2000 } : {}),
				logPath: logFile(place, id),
			});
			const attached = await attachJob(connection, { scope, id, from: 0, onData: out.onData });
			const childPid = await until(
				async () => {
					const match = /CHILD=(\d+)\r?\n/.exec(out.text());
					return match?.[1] === undefined ? undefined : Number(match[1]);
				},
				(pid) => pid !== undefined,
			);
			const leaderPid = started.pid;
			if (childPid === undefined || leaderPid === null) {
				throw new Error("expected child and leader pids");
			}
			if (state === "cancelled" && (!alive(childPid) || !alive(leaderPid))) {
				throw new Error("expected a live process tree before cancellation");
			}
			const terminal =
				state === "cancelled" ? await cancelJob(connection, scope, id) : await waitJob(connection, scope, id);
			expect(terminal.state).toBe(state);
			expect(terminal.endedAt).toBeTypeOf("number");
			expect(await attached.done).toEqual(terminal);
			await expect.poll(() => alive(childPid) || alive(leaderPid), { timeout: 5000 }).toBe(false);
			expect((await cancelJob(connection, scope, id)).state).toBe(state);
		},
		25_000,
	);

	it("keeps a spawn failure observable without rerunning the job", async () => {
		const place = newPlace();
		const scope = trackScope(place, "spawn-fail");
		const connection = connectTo(place);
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
});
