import { ChildProcess, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files/darwin-paths";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getBackgroundCommandWorker } from "../src/config.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import backgroundCommand from "../src/extensions/background-command/index.ts";
import {
	backgroundCommandControlDirectory,
	backgroundCommandDirectory,
	backgroundCommandFinished,
	cancelBackgroundCommand,
	findBackgroundCommandDirectory,
	listBackgroundCommands,
	readBackgroundCommand,
	startBackgroundCommand,
} from "../src/extensions/background-command/jobs.ts";
import { backgroundCommandOutputTail } from "../src/extensions/background-command/output-tail.ts";
import { BackgroundCommandWatch } from "../src/extensions/background-command/watch.ts";
import * as fsWatch from "../src/utils/fs-watch.ts";
import { getShellEnv } from "../src/utils/shell.ts";
import { usePortableBackgroundCommandWatch } from "./suite/background-command-session.test-support.ts";
import { createHarness } from "./suite/harness.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
/** Polls until `condition` holds. Only the test's timeout limits the wait, so a slow machine cannot fail it early. */
async function until(condition: () => boolean) {
	while (!condition()) {
		await delay(25);
	}
}

function observePortableWatch(control: string): () => boolean {
	const watch = vi.spyOn(fsWatch, "watchWithErrorHandler");
	onTestFinished(() => watch.mockRestore());
	return () => watch.mock.calls.some(([path]) => path === control);
}

// Every test here starts a detached worker process from TypeScript source, one of them through a
// launcher process. The slowest takes 0.4 s on an idle machine and 23 s on one starved enough to
// reproduce the CI timeouts. The limit is three times that, rounded up to a minute.
describe("detached background commands", { timeout: 120_000 }, () => {
	let root: string;
	let jobs: string;
	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-")));
		jobs = join(root, "jobs");
	});
	afterEach(async () => {
		for (const job of listBackgroundCommands(jobs)) {
			if (!backgroundCommandFinished(job)) {
				await cancelBackgroundCommand(jobs, job.id);
			}
		}
		rmSync(root, { recursive: true, force: true });
	});
	it("PIF-455: re-arms recovery after closing a missing-root watch", () => {
		usePortableBackgroundCommandWatch();
		vi.useFakeTimers();
		const changed = vi.fn<() => void>();
		const watch = new BackgroundCommandWatch(jobs, changed);
		try {
			watch.watchJobs(watch.watchStorage(), [], false);
			watch.close();
			watch.watchJobs(new Set(), [], false);
			expect(vi.getTimerCount()).toBe(0);
			watch.watchJobs(watch.watchStorage(), [], false);
			vi.advanceTimersByTime(5000);
			expect(changed).toHaveBeenCalledOnce();
			watch.watchJobs(watch.watchStorage(), [], false);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			watch.close();
			vi.useRealTimers();
		}
	});

	it("rebinds on a self-rename even when the directory inode number is unchanged", () => {
		usePortableBackgroundCommandWatch();
		const attached = vi.spyOn(fsWatch, "watchWithErrorHandler");
		const changed = vi.fn<() => void>();
		const watch = new BackgroundCommandWatch(jobs, changed);
		try {
			watch.watchJobs(watch.watchStorage(), [], false);
			const result = attached.mock.results[attached.mock.calls.findIndex(([path]) => path === root)];
			if (result.type !== "return" || !result.value) {
				throw new Error("Missing ancestor watch");
			}
			// Darwin reports the initial attachment as change. Linux can recycle the inode
			// by the time the self-rename notification reaches the listener.
			result.value.emit("change", "change", basename(root));
			expect(changed).not.toHaveBeenCalled();
			result.value.emit("change", "rename", basename(root));
			expect(changed).toHaveBeenCalledOnce();
			watch.watchJobs(watch.watchStorage(), [], false);
			expect(attached.mock.calls.filter(([path]) => path === root)).toHaveLength(2);
		} finally {
			watch.close();
			attached.mockRestore();
		}
	});

	const start = (command: string, options?: { timeout?: number; signal?: AbortSignal }) =>
		startBackgroundCommand(jobs, command, { command, cwd: root, env: getShellEnv() }, options);
	const writeStartingJob = (command: string) => {
		const id = randomUUID();
		const directory = join(jobs, id);
		const logFile = join(directory, "output.log");
		mkdirSync(directory, { recursive: true });
		writeFileSync(logFile, "");
		writeFileSync(
			join(directory, "job.json"),
			JSON.stringify({
				job: { id, command, cwd: root, createdAt: new Date().toISOString(), logFile, status: "starting" },
				command,
				launcherPid: process.pid,
			}),
		);
		return { id, directory };
	};
	const runWorker = (directory: string, nodeArgs: string[] = []) => {
		const worker = getBackgroundCommandWorker();
		return promisify(execFile)(
			worker.command,
			[...worker.args.slice(0, -1), ...nodeArgs, ...worker.args.slice(-1), directory],
			{ cwd: worker.cwd, env: getShellEnv() },
		);
	};

	it.each(["running", "finished"])(
		"retains background roots on reload and evicts them on quit (%s job)",
		async (state) => {
			vi.stubEnv("TMPDIR", root);
			const owner = SessionManager.inMemory(root);
			const harness = await createHarness({ sessionManager: owner, extensionFactories: [backgroundCommand] });
			try {
				jobs = backgroundCommandDirectory(owner);
				const release = join(root, "finish");
				const job = await start(`while [ ! -f ${quote(release)} ]; do sleep 0.02; done; printf finished`);
				const finish = async () => {
					writeFileSync(release, "");
					await until(() => backgroundCommandFinished(readBackgroundCommand(jobs, job.id)));
				};
				if (state === "finished") {
					await finish();
				}
				const completedOutput = state === "finished" ? readFileSync(job.logFile, "utf8") : undefined;
				await harness.session.bindExtensions({ mode: "rpc" });
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
				expect(findBackgroundCommandDirectory(owner)).toBe(jobs);
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				expect(findBackgroundCommandDirectory(owner)).toBeUndefined();
				expect(existsSync(jobs)).toBe(state === "running");
				if (state === "running") {
					await finish();
				}
				expect(completedOutput ?? readFileSync(job.logFile, "utf8")).toBe("finished");
			} finally {
				harness.cleanup();
				vi.unstubAllEnvs();
			}
		},
	);

	it.each([0, 7, 124])("keeps both pipes and exit %s", async (exitCode) => {
		const release = join(root, "release");
		const job = await start(
			`while [ ! -f ${quote(release)} ]; do sleep 0.02; done; printf 'stdout\\n'; printf 'stderr\\n' >&2; exit ${exitCode}`,
		);
		expect(job.status).toBe("running");
		writeFileSync(release, "go");
		await until(() => backgroundCommandFinished(readBackgroundCommand(jobs, job.id)));
		const done = readBackgroundCommand(jobs, job.id);
		expect(done).toMatchObject({ status: exitCode === 0 ? "succeeded" : "failed", exitCode, pid: job.pid });
		expect(readFileSync(done.logFile, "utf8")).toContain("stdout\n");
		expect(backgroundCommandOutputTail(done)).toContain("stderr\n");
	});
	it.each(["cancel", "timeout"])("%s stops descendants and preserves partial output", async (kind) => {
		const childPids = join(root, "children.pid");
		const ready = join(root, "ready");
		const continued = join(root, "continued");
		// Wait on the newest descendant to expose child-first process-group signal delivery.
		const children = 64;
		const nested = [
			`printf '%s\\n' "$$" >> ${quote(childPids)}`,
			`i=0; while [ "$i" -lt ${children} ]; do sleep 600 & pid=$!; printf '%s\\n' "$pid" >> ${quote(childPids)}; i=$((i + 1)); done`,
			`printf 'ready' > ${quote(ready)}`,
			`wait "$pid"`,
			`printf 'should not run\\n'; printf 'nested\\n' >> ${quote(continued)}`,
		].join("; ");
		const job = await start(
			`printf 'before stop\\n'; printf '%s\\n' "$$" > ${quote(childPids)}; "$BASH" -c ${quote(nested)}; printf 'should not run\\n'; printf 'outer\\n' >> ${quote(continued)}`,
			kind === "timeout" ? { timeout: 2 } : {},
		);
		// Starting the children takes 0.07 s on an idle machine and up to 7 s on a starved one, where the
		// job's timeout can end it first. The children it did start must still be gone.
		await until(() => existsSync(ready) || backgroundCommandFinished(readBackgroundCommand(jobs, job.id)));
		let cancelStatus: string | undefined;
		const portableWatch =
			kind === "cancel" && DARWIN_PATH_WATCH_AVAILABLE
				? observePortableWatch(backgroundCommandControlDirectory(join(jobs, job.id)))
				: undefined;
		if (kind === "cancel") {
			// A real state-file event resolves the request even when its deadline timer cannot run.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				cancelStatus = (await cancelBackgroundCommand(jobs, job.id)).status;
			} finally {
				vi.useRealTimers();
			}
		}
		expect(cancelStatus).toBe(kind === "cancel" ? "cancelled" : undefined);
		expect(portableWatch?.()).not.toBe(true);
		await until(() => backgroundCommandFinished(readBackgroundCommand(jobs, job.id)));
		const done = readBackgroundCommand(jobs, job.id);
		expect(done.status).toBe(kind === "cancel" ? "cancelled" : "timed_out");
		expect(backgroundCommandOutputTail(done)).toContain("before stop");
		const pids = readFileSync(childPids, "utf8").trim().split("\n").map(Number);
		const readyExists = existsSync(ready);
		expect(pids.length).toBeGreaterThanOrEqual(readyExists ? children + 2 : 1);
		expect(pids.length).toBeLessThanOrEqual(children + 2);
		if (job.pid === undefined) {
			throw new Error("Expected worker pid");
		}
		pids.push(job.pid);
		await until(() =>
			pids.every((pid) => {
				try {
					process.kill(pid, 0);
					return false;
				} catch (error) {
					if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") {
						throw error;
					}
					return true;
				}
			}),
		);
		expect(existsSync(continued)).toBe(false);
		expect(backgroundCommandOutputTail(done)).not.toContain("should not run");
	});
	it("rejects invalid timeouts without launching", async () => {
		for (const timeout of [0, -1, Number.POSITIVE_INFINITY, 2_147_484]) {
			await expect(start("sleep 600", { timeout })).rejects.toThrow("Invalid timeout");
		}
		expect(listBackgroundCommands(jobs)).toEqual([]);
	});
	it("accepts timeouts above the foreground shell maximum", async () => {
		const job = await start("true", { timeout: 600 });
		expect(job.timeout).toBe(600);
		await until(() => backgroundCommandFinished(readBackgroundCommand(jobs, job.id)));
		expect(readBackgroundCommand(jobs, job.id)).toMatchObject({ status: "succeeded", timeout: 600 });
	});
	// PIF-360: a real diagnostic may even be identical to the worker's reason.
	it.each(["cancel", "timeout"])("keeps the %s reason out of unterminated output", async (kind) => {
		const error = kind === "cancel" ? "aborted" : "Command timed out after 2 seconds";
		const job = await start(`printf %s ${quote(error)}; exec sleep 600`, kind === "timeout" ? { timeout: 2 } : {});
		if (kind === "cancel") {
			await until(() => readFileSync(job.logFile, "utf8").length > 0);
			await cancelBackgroundCommand(jobs, job.id);
		}
		await until(() => backgroundCommandFinished(readBackgroundCommand(jobs, job.id)));
		const done = readBackgroundCommand(jobs, job.id);
		expect(done).toMatchObject({ status: kind === "cancel" ? "cancelled" : "timed_out", error });
		expect(readFileSync(done.logFile, "utf8")).toBe(error);
		expect(backgroundCommandOutputTail(done)).toBe(error);
	});
	it("records an immediate startup abort without launching a worker", async () => {
		const controller = new AbortController();
		const marker = join(root, "shell-launched");
		const launching = start(`printf unexpected > ${quote(marker)}`, { signal: controller.signal });
		controller.abort();
		const job = await launching;
		expect(job.pid).toBeUndefined();
		expect(job.status).toBe("cancelled");
		expect(readBackgroundCommand(jobs, job.id)).toEqual(job);
		expect(existsSync(marker)).toBe(false);
	});
	it("W2-S17-04: tears down the shell when the worker handshake fails after it started", async () => {
		const shellPidFile = join(root, "shell.pid");
		const release = join(root, "release");
		const ready = Promise.withResolvers<ChildProcess>();
		const holdReady = vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (
			this: ChildProcess,
			event: string | symbol,
			...args: unknown[]
		) {
			if (event === "message" && args[0] === "ready") {
				ready.resolve(this);
				return false;
			}
			return EventEmitter.prototype.emit.call(this, event, ...args);
		});
		const launching = start(
			`echo "$$" > ${quote(shellPidFile)}; while [ -d ${quote(root)} ] && [ ! -f ${quote(release)} ]; do sleep 0.02; done`,
			{ timeout: 60 },
		);
		try {
			const child = await ready.promise;
			await until(() => existsSync(shellPidFile) && readFileSync(shellPidFile, "utf8").trim() !== "");
			const shellPid = Number(readFileSync(shellPidFile, "utf8"));
			const exited = new Promise((resolve) => {
				child.once("exit", (code, signal) => resolve([code, signal]));
			});
			const error = new Error("Worker handshake failed");
			child.emit("error", error);
			await expect(launching).rejects.toBe(error);
			child.ref();

			expect(await exited).toEqual([0, null]);
			expect(listBackgroundCommands(jobs)).toMatchObject([{ status: "cancelled" }]);
			expect(() => process.kill(shellPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
		} finally {
			holdReady.mockRestore();
			writeFileSync(release, "");
		}
	});
	it("does not launch the shell if cancellation is already on disk when the worker boots", async () => {
		const marker = join(root, "shell-launched");
		const { id, directory } = writeStartingJob(`printf unexpected > ${quote(marker)}`);
		const control = join(directory, "control");
		mkdirSync(control);
		writeFileSync(join(control, "cancel"), "");
		await runWorker(directory);
		expect(readBackgroundCommand(jobs, id).status).toBe("cancelled");
		expect(existsSync(marker)).toBe(false);
	});
	it.each([
		{ mode: "legacy control files when watching fails", unavailable: true },
		...(DARWIN_PATH_WATCH_AVAILABLE ? [{ mode: "native control watches without polling", unavailable: false }] : []),
	])("cancels and exits the worker through $mode", async ({ unavailable }) => {
		const { id, directory } = writeStartingJob("sleep 600");
		const control = unavailable ? directory : join(directory, "control");
		mkdirSync(control, { recursive: true });
		const nativeFailure = unavailable && DARWIN_PATH_WATCH_AVAILABLE;
		const preload = join(root, "observe-watch.mjs");
		const failNative = nativeFailure
			? `import { DarwinPathWatcher } from "@earendil-works/chord/files/darwin-paths";
DarwinPathWatcher.prototype.sync = () => {
	process.stderr.write("control-watch: EMFILE\\n");
	throw Object.assign(new Error("watch limit reached"), { code: "EMFILE" });
};`
			: "";
		writeFileSync(
			preload,
			`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
${failNative}
const watch = fs.watch;
fs.watch = (...args) => {
	process.stderr.write("control-watch: fs.watch\\n");
	${unavailable ? `throw Object.assign(new Error("watch not supported"), { code: "ENOSYS" });` : `return watch(...args);`}
};
syncBuiltinESMExports();
const interval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
	process.stderr.write("control-watch: polling\\n");
	return interval(...args);
};`,
		);
		const exited = runWorker(directory, ["--import", preload]);
		await until(() => existsSync(join(control, "state.json")));
		expect(readBackgroundCommand(jobs, id).status).toBe("running");
		const portableWatch = nativeFailure ? observePortableWatch(control) : undefined;
		if (nativeFailure) {
			const sync = vi.spyOn(DarwinPathWatcher.prototype, "sync").mockImplementationOnce(() => {
				throw Object.assign(new Error("watch limit reached"), { code: "EMFILE" });
			});
			onTestFinished(() => sync.mockRestore());
		}
		const acknowledged = await cancelBackgroundCommand(jobs, id);
		const { stderr } = await exited;
		expect(acknowledged.status).toBe("cancelled");
		expect(readBackgroundCommand(jobs, id).status).toBe("cancelled");
		expect(existsSync(join(control, "cancel"))).toBe(true);
		expect(portableWatch?.()).not.toBe(true);
		expect(stderr.includes("control-watch: fs.watch")).toBe(unavailable && !nativeFailure);
		expect(stderr.includes("control-watch: EMFILE")).toBe(nativeFailure);
		expect(stderr.includes("control-watch: polling")).toBe(unavailable);
	});
	it("W2-S17-05: starts at the OSC introducer when the byte window splits a UTF-8 character", () => {
		const logFile = join(root, "output.log");
		const suffix = "tail\n";
		writeFileSync(logFile, `prior text\u001b]0;🙂\u0007${suffix}`);
		expect(
			backgroundCommandOutputTail(
				{ id: "test", command: "test", cwd: root, createdAt: "", logFile, status: "succeeded" },
				{ maxBytes: Buffer.byteLength(suffix) + 4 },
			),
		).toBe(suffix);
	});
	it("W2-S17-05: does not reach back into an incomplete C1 escape", () => {
		const logFile = join(root, "output.log");
		const suffix = "!\u001b[0mtail\n";
		writeFileSync(logFile, `prior text\u009b${suffix}`);
		expect(
			backgroundCommandOutputTail(
				{ id: "test", command: "test", cwd: root, createdAt: "", logFile, status: "succeeded" },
				{ maxBytes: Buffer.byteLength(suffix) },
			),
		).toBe("!tail\n");
	});
	it.each([
		{ kind: "ESC CSI", sequence: "\u001b[31m", maxBytes: 4 },
		{ kind: "C1 CSI", sequence: "\u009b31m", maxBytes: 4 },
		{ kind: "OSC with an embedded ESC and split emoji", sequence: "\u001b]0;title\u001btext🙂\u0007", maxBytes: 7 },
	])("W2-S17-05: finds the $kind introducer after a malformed UTF-8 prefix", ({ sequence, maxBytes }) => {
		const logFile = join(root, "output.log");
		writeFileSync(logFile, Buffer.concat([Buffer.from([0x41, 0xff]), Buffer.from(`${sequence}red`)]));
		expect(
			backgroundCommandOutputTail(
				{ id: "test", command: "test", cwd: root, createdAt: "", logFile, status: "succeeded" },
				{ maxBytes },
			),
		).toBe("red");
	});
	it("caps readable UTF-8 status tails without modifying raw logs", async () => {
		const output = `\u001b[32m${"😀".repeat(5000)}\u001b[0m\n`;
		const job = await start(
			`${quote(process.execPath)} -e ${quote(`process.stdout.write(${JSON.stringify(output)})`)}`,
		);
		await until(() => backgroundCommandFinished(readBackgroundCommand(jobs, job.id)));
		const done = readBackgroundCommand(jobs, job.id);
		expect(readFileSync(done.logFile)).toEqual(Buffer.from(output));
		const tail = backgroundCommandOutputTail(done);
		expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(16_384);
		expect(tail).not.toContain("\uFFFD");
		expect(tail).not.toContain("\u001b");
		writeFileSync(done.logFile, "\u001b[38;5;196mERR\u001b[0m: build step failed\n".repeat(200));
		const ansiTail = backgroundCommandOutputTail(done, { maxLines: 100, maxBytes: 2048 });
		expect(ansiTail).not.toContain("196m");
		expect(ansiTail.startsWith("ERR: build step failed\n")).toBe(true);
		writeFileSync(done.logFile, `${"q".repeat(127)}\n`.repeat(60));
		const alignedTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(alignedTail.split("\n").filter(Boolean)).toHaveLength(16);
		expect(Buffer.byteLength(alignedTail)).toBe(2048);
		writeFileSync(done.logFile, `${"z".repeat(3000)}\nerror: build failed\n`);
		const longLineTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(Buffer.byteLength(longLineTail)).toBe(2048);
		expect(longLineTail.endsWith("\nerror: build failed\n")).toBe(true);
		writeFileSync(done.logFile, `${"\u001b[38;5;196mstep done\u001b[0m\r".repeat(400)}!`);
		const crTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(crTail).not.toContain("196m");
		expect(crTail.startsWith("step done\r")).toBe(true);
		expect(crTail.endsWith("step done\r!")).toBe(true);
		writeFileSync(done.logFile, "\u001b[38;5;196mERR\u001b[0m: build step failed ".repeat(300));
		const singleLineAnsiTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(singleLineAnsiTail).not.toContain("196m");
		writeFileSync(done.logFile, "\u001b[<35;59;1Mstep one done\n".repeat(300));
		const privateCsiTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(privateCsiTail.startsWith("step one done\n")).toBe(true);
		expect(privateCsiTail).not.toContain("35;59;1M");
		writeFileSync(
			done.logFile,
			`${"P".repeat(100)}\n\u001bUNIQUE_HEAD_LINE\nline2\nline3\nline4\n${"z".repeat(2013)}`,
		);
		const declinedEscCompleteTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(declinedEscCompleteTail.startsWith("UNIQUE_HEAD_LINE\n")).toBe(true);
		expect(Buffer.byteLength(declinedEscCompleteTail)).toBe(2048);
		writeFileSync(done.logFile, `prefix\n\u001b${"X".repeat(2000)}\nTAIL\n${"z".repeat(42)}`);
		const declinedEscCapacityTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(Buffer.byteLength(declinedEscCapacityTail)).toBe(2048);
		expect(declinedEscCapacityTail.endsWith(`\nTAIL\n${"z".repeat(42)}`)).toBe(true);
		writeFileSync(
			done.logFile,
			`${"P".repeat(500)}\n\u001b[31m${"x".repeat(1000)}\u001b[0m\n${"a".repeat(1000)}\n${"b".repeat(41)}\n`,
		);
		const completeAnsiPrefixTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(completeAnsiPrefixTail.startsWith("xxxx")).toBe(true);
		expect(Buffer.byteLength(completeAnsiPrefixTail)).toBe(2044);
		writeFileSync(
			done.logFile,
			`${"P".repeat(500)}\n\r${"x".repeat(1000)}\n${"a".repeat(1000)}\n${"b".repeat(45)}\n`,
		);
		const crAlignedTail = backgroundCommandOutputTail(done, { maxLines: 20, maxBytes: 2048 });
		expect(crAlignedTail.startsWith("xxxx")).toBe(true);
		expect(Buffer.byteLength(crAlignedTail)).toBe(2048);
		writeFileSync(done.logFile, "line\n".repeat(200));
		expect(backgroundCommandOutputTail(done).split("\n").length).toBeLessThanOrEqual(100);
		const unavailable = backgroundCommandOutputTail(
			{ ...done, status: "failed", logFile: join(root, "\n".repeat(150)) },
			{ maxLines: 20, maxBytes: 2048 },
		);
		expect(unavailable.split("\n").length).toBeLessThanOrEqual(20);
		expect(Buffer.byteLength(unavailable)).toBeLessThanOrEqual(2048);
	});
	it("survives launcher exit, ignores asset overrides, and never replays", async () => {
		const command = `printf 'once\\n' >> ${quote(join(root, "count"))}; while [ ! -f ${quote(join(root, "release"))} ]; do sleep 0.02; done; printf 'survived\\n'`;
		const fixture = fileURLToPath(new URL("./fixtures/background-command-launch.ts", import.meta.url));
		const resolver = fileURLToPath(new URL("../src/experimental/source-resolver.ts", import.meta.url));
		const launcher = await promisify(execFile)(
			process.execPath,
			["--import", resolver, fixture, jobs, root, command],
			{ env: { ...process.env, PI_PACKAGE_DIR: root } },
		);
		const id = launcher.stdout.trim();
		const job = readBackgroundCommand(jobs, id);
		expect(job.status).toBe("running");
		writeFileSync(join(root, "release"), "go");
		await until(() => backgroundCommandFinished(readBackgroundCommand(jobs, id)));
		expect(readBackgroundCommand(jobs, id)).toMatchObject({ status: "succeeded", pid: job.pid });
		expect(listBackgroundCommands(jobs)).toHaveLength(1);
		expect(readFileSync(join(root, "count"), "utf8")).toBe("once\n");
		expect(backgroundCommandOutputTail(readBackgroundCommand(jobs, id))).toBe("survived\n");
		if (job.pid === undefined) {
			throw new Error("Expected worker pid");
		}
		const workerPid = job.pid;
		await until(() => {
			try {
				process.kill(workerPid, 0);
				return false;
			} catch {
				return true;
			}
		});
		rmSync(join(backgroundCommandControlDirectory(join(jobs, id)), "state.json"));
		const afterMissingState = readBackgroundCommand(jobs, id);
		expect(afterMissingState.status).toBe("unknown");
		expect(afterMissingState.error).toContain("not restarted");
		expect(readFileSync(join(root, "count"), "utf8")).toBe("once\n");
	});

	it("re-reads state.json on ESRCH instead of falsely marking a cleanly exited job unknown", () => {
		const id = randomUUID();
		const dir = join(root, id);
		const control = join(dir, "control");
		mkdirSync(control, { recursive: true });
		const logFile = join(dir, "output.log");
		writeFileSync(logFile, "");
		const workerPid = 999_999;
		writeFileSync(
			join(dir, "job.json"),
			JSON.stringify({
				job: {
					id,
					command: "echo ok",
					cwd: root,
					createdAt: new Date().toISOString(),
					logFile,
					pid: workerPid,
					status: "starting",
				},
				command: "echo ok",
				launcherPid: process.pid,
			}),
		);
		const statePath = join(control, "state.json");
		writeFileSync(statePath, JSON.stringify({ pid: workerPid, status: "running" }));

		const killSpy = vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
			if (pid === workerPid && signal === 0) {
				// Simulate the worker writing final state and exiting between initial read and liveness probe.
				writeFileSync(
					statePath,
					JSON.stringify({
						pid: workerPid,
						status: "succeeded",
						exitCode: 0,
						finishedAt: new Date().toISOString(),
					}),
				);
				const err = new Error("No such process") as NodeJS.ErrnoException;
				err.code = "ESRCH";
				throw err;
			}
			return true;
		});
		try {
			expect(readBackgroundCommand(root, id)).toMatchObject({
				id,
				status: "succeeded",
				exitCode: 0,
			});
		} finally {
			killSpy.mockRestore();
		}

		// A worker that truly died without writing a terminal state still resolves to "unknown".
		writeFileSync(statePath, JSON.stringify({ pid: workerPid, status: "running" }));
		const deadKillSpy = vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
			if (pid === workerPid && signal === 0) {
				const err = new Error("No such process") as NodeJS.ErrnoException;
				err.code = "ESRCH";
				throw err;
			}
			return true;
		});
		try {
			const afterDeadWorker = readBackgroundCommand(root, id);
			expect(afterDeadWorker.id).toBe(id);
			expect(afterDeadWorker.status).toBe("unknown");
			expect(afterDeadWorker.error).toContain("exited");
		} finally {
			deadKillSpy.mockRestore();
		}
	});
});
