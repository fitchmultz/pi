import fs, {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { BACKGROUND_COMMAND_NOTICE } from "../../src/extensions/background-command/index.ts";
import {
	backgroundCommandControlDirectory,
	backgroundCommandDirectory,
	backgroundCommandFinished,
	findBackgroundCommandDirectory,
	listBackgroundCommands,
	readBackgroundCommand,
	startBackgroundCommand,
} from "../../src/extensions/background-command/jobs.ts";
import {
	BACKGROUND_COMMAND_RUN_STATE,
	BackgroundCommandReceipts,
} from "../../src/extensions/background-command/receipts.ts";
import { CHECK_SLEEP_WAKE_EVENT } from "../../src/extensions/persistent/index.ts";
import { getShellEnv } from "../../src/utils/shell.ts";
import {
	createBackgroundCommandSuite,
	jobFrom,
	listWork,
	notices,
	quote,
	requireSessionFile,
	until,
	usePortableBackgroundCommandWatch,
} from "./background-command-session.test-support.ts";
import { createTestUiContext, getMessageText, type Harness } from "./harness.ts";

const watchBackends: ("native" | "portable")[] = DARWIN_PATH_WATCH_AVAILABLE ? ["native", "portable"] : ["portable"];

// Most tests here start one or two detached worker processes from TypeScript source. A start takes
// 0.2 s on an idle machine and about 9 s on one starved enough to reproduce the CI timeouts, where the
// slowest test took 60 s. The limit is three times that, rounded up to a minute.
describe("background command extension delivery", { timeout: 180_000 }, () => {
	const { roots, harness, finish, held, seedRunningJob, cleanup } = createBackgroundCommandSuite();
	afterEach(cleanup);

	it("clears the running footer when an in-memory job directory disappears", async () => {
		const owner = SessionManager.inMemory();
		const root = backgroundCommandDirectory(owner);
		roots.push(root);
		const h = await harness(owner);
		const statuses: (string | undefined)[] = [];
		h.session.extensionRunner.setUIContext(
			createTestUiContext({
				setStatus: (key, value) => {
					if (key === "background-command") {
						statuses.push(value);
					}
				},
			}),
			"rpc",
		);
		seedRunningJob(h);
		await vi.waitFor(() => expect(statuses).toEqual(["BG: 1"]));
		rmSync(root, { recursive: true });
		await h.session.extensionRunner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
		await vi.waitFor(() => expect(statuses).toEqual(["BG: 1", undefined]));
		expect(await listWork(h)).toEqual([]);
		expect(findBackgroundCommandDirectory(owner)).toBeUndefined();
	});

	it("releases a running job's lease after SDK disposal invalidates the footer", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const job = seedRunningJob(h);
		await vi.waitFor(() => expect(lockfile.checkSync(root, { realpath: false })).toBe(true));
		await h.session.dispose();
		job.finish();
		await vi.waitFor(() => expect(lockfile.checkSync(root, { realpath: false })).toBe(false));
	});

	async function waitForPortableWatchStartup() {
		await expect.poll(() => vi.getTimerCount()).toBe(1);
		// FSEvents attaches asynchronously. Don't fake away the very interval that covers that race
		// before requiring the next job to arrive through the filesystem alone.
		vi.setTimerTickMode("interval");
		await until(() => vi.getTimerCount() === 0);
		vi.setTimerTickMode("manual");
	}

	function watchStartup(backend: "native" | "portable") {
		if (backend === "portable") {
			usePortableBackgroundCommandWatch();
			return waitForPortableWatchStartup;
		}
		const sync = vi.spyOn(DarwinPathWatcher.prototype, "sync");
		onTestFinished(() => {
			sync.mockRestore();
		});
		return async () => {
			await expect.poll(() => sync.mock.calls.length).toBeGreaterThan(0);
			sync.mockClear();
			expect(vi.getTimerCount()).toBe(0);
		};
	}

	it.each(watchBackends)("delivers a later job with no startup recovery timer left (%s)", async (backend) => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const waitForWatchStartup = watchStartup(backend);
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		await waitForWatchStartup();
		expect(existsSync(dirname(root))).toBe(false);

		// Leave intervals frozen. Only the real filesystem event can discover the new directory.
		h.setResponses([fauxAssistantMessage("External job consumed")]);
		const job = seedRunningJob(h);
		job.finish();
		await expect.poll(() => notices(h)).toMatchObject([{ details: { jobIds: [job.id] } }]);
		await h.session.waitForIdle();
	});

	it.each(watchBackends.flatMap((backend) => ["rename", "delete"].map((action) => ({ backend, action }))))(
		"rediscovers a missing job root after ancestor $action ($backend)",
		async ({ backend, action }) => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			const waitForWatchStartup = watchStartup(backend);
			const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-moved-")));
			roots.push(directory);
			const owner = SessionManager.create(directory, join(directory, "sessions"));
			const parent = dirname(backgroundCommandDirectory(owner));
			mkdirSync(parent, { recursive: true });
			const h = await harness(owner);
			await waitForWatchStartup();
			if (action === "rename") {
				renameSync(parent, join(directory, "previous"));
			} else {
				rmdirSync(parent);
			}
			mkdirSync(parent);
			// The new job must arrive with intervals frozen after reattachment.
			await waitForWatchStartup();
			h.setResponses([fauxAssistantMessage("Replacement job consumed")]);
			const job = seedRunningJob(h);
			job.finish();
			await expect.poll(() => notices(h)).toMatchObject([{ details: { jobIds: [job.id] } }]);
			await h.session.waitForIdle();
		},
	);

	it.each(watchBackends)("keeps the idle timer off and only reports footer changes (%s)", async (backend) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const waitForWatchStartup = watchStartup(backend);
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		mkdirSync(root, { recursive: true });
		const statuses: (string | undefined)[] = [];
		h.session.extensionRunner.setUIContext(
			createTestUiContext({
				setStatus: (key, value) => {
					if (key === "background-command") {
						statuses.push(value);
					}
				},
			}),
			"rpc",
		);
		await waitForWatchStartup();
		expect(vi.getTimerCount()).toBe(0);
		expect(lockfile.checkSync(root, { realpath: false })).toBe(false);
		expect(statuses).toEqual([]);

		const job = seedRunningJob(h);
		await until(() => lockfile.checkSync(root, { realpath: false }));
		const getEntries = vi.spyOn(h.sessionManager, "getEntries");
		try {
			await vi.advanceTimersByTimeAsync(15_000);
			expect(getEntries).not.toHaveBeenCalled();
			expect(statuses).toEqual(["BG: 1"]);
		} finally {
			getEntries.mockRestore();
		}
		h.setResponses([
			async () => {
				await delay(25); // The notice is accepted in memory but the journal is still deferred.
				expect(notices(h)).toHaveLength(1);
				expect(existsSync(requireSessionFile(h.sessionManager))).toBe(false);
				expect(lockfile.checkSync(root, { realpath: false })).toBe(true);
				return fauxAssistantMessage("Completion consumed");
			},
		]);
		job.finish();
		await until(() => notices(h).length === 1 && !lockfile.checkSync(root, { realpath: false }));
		await h.session.waitForIdle();
		expect(vi.getTimerCount()).toBe(0);
		expect(statuses).toEqual(["BG: 1", undefined]);
	});

	// #631: suppressed delivery appends the notice without a model turn to materialize the journal.
	it("releases the delivery lock and recovery timer after an idle notice in a deferred journal", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const directory = mkdtempSync(join(tmpdir(), "pi-background-deferred-"));
		roots.push(directory);
		const owner = SessionManager.create(directory, join(directory, "sessions"));
		owner.appendCustomEntry(BACKGROUND_COMMAND_RUN_STATE, true);
		const h = await harness(owner);
		const root = backgroundCommandDirectory(owner);
		const command = "printf done";
		const job = await startBackgroundCommand(root, command, { command, cwd: directory, env: getShellEnv() });
		await until(() => notices(h).length === 1);
		expect(notices(h)).toMatchObject([{ details: { jobIds: [job.id] } }]);
		expect(existsSync(requireSessionFile(owner))).toBe(false);
		expect(h.faux.state.callCount).toBe(0);
		await expect.poll(() => lockfile.checkSync(root, { realpath: false })).toBe(false);
		await vi.advanceTimersByTimeAsync(5000);
		await expect.poll(() => vi.getTimerCount()).toBe(0);
	});

	// PIF-447: on macOS, fs.watch can succeed before FSEvents starts reporting changes.
	async function runMissedExternalJobCase(missed: "ancestor" | "handoff" | "ENOSPC" | "existing root") {
		usePortableBackgroundCommandWatch();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-ancestor-")));
		roots.push(directory);
		const sessions = join(directory, "sessions");
		const owner = SessionManager.create(directory, sessions);
		owner.appendMessage({ role: "user", content: "Saved session", timestamp: Date.now() });
		const root = backgroundCommandDirectory(owner);
		if (missed === "existing root") {
			mkdirSync(root, { recursive: true });
		}
		const nativeWatch = fs.watch;
		const watch = vi.spyOn(fs, "watch").mockImplementation((path, listener) => {
			if (missed === "ENOSPC" && path === sessions) {
				throw Object.assign(new Error("watch limit reached"), { code: "ENOSPC" });
			}
			if (missed !== "ancestor" && (path === root || path === dirname(root))) {
				return nativeWatch(path, () => undefined);
			}
			if (missed !== "ancestor" || path !== sessions) {
				return nativeWatch(path, listener);
			}
			return nativeWatch(path, (event, name) => {
				if (name !== "background-commands") {
					listener(event, name);
				}
			});
		});
		syncBuiltinESMExports();
		try {
			const h = await harness(owner);
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			const sessionsWatchedBeforeJob = watch.mock.calls.some(
				([path, listener]) => path === sessions && typeof listener === "function",
			);
			const parentExistsBeforeJob = existsSync(dirname(root));
			if (missed === "handoff" || missed === "ENOSPC") {
				// Two sleep probes switch to the root and scan it again just before the ancestor timer is due.
				await vi.advanceTimersByTimeAsync(4999);
				mkdirSync(root, { recursive: true });
				const bus = h.session.resourceLoader.getEventBus?.();
				if (!bus) {
					throw new Error("Expected resourceLoader event bus");
				}
				bus.emit(CHECK_SLEEP_WAKE_EVENT, { sessionId: owner.getSessionId() });
				bus.emit(CHECK_SLEEP_WAKE_EVENT, { sessionId: owner.getSessionId() });
				// The old deadline must not consume the recovery check while FSEvents is still attaching.
				await vi.advanceTimersByTimeAsync(1);
				await new Promise<void>((resolve) => {
					setImmediate(resolve);
				});
			}
			const rootWatchedBeforeJob = watch.mock.calls.some(
				([path, listener]) => path === root && typeof listener === "function",
			);
			h.setResponses([fauxAssistantMessage("External job consumed")]);
			const command = "printf external";
			const job = await startBackgroundCommand(root, command, { command, cwd: directory, env: getShellEnv() });
			await until(() => backgroundCommandFinished(readBackgroundCommand(root, job.id)));
			expect(notices(h)).toHaveLength(0);

			await vi.advanceTimersByTimeAsync(5000);
			await expect.poll(() => notices(h)).toMatchObject([{ details: { jobIds: [job.id] } }]);
			await h.session.waitForIdle();
			expect(watch).toHaveBeenCalledWith(root, expect.any(Function));
			await vi.advanceTimersByTimeAsync(5000);
			await expect.poll(() => vi.getTimerCount()).toBe(0);
			return { sessionsWatchedBeforeJob, parentExistsBeforeJob, rootWatchedBeforeJob };
		} finally {
			watch.mockRestore();
			syncBuiltinESMExports();
		}
	}

	it("recovers a missed external job: ancestor", async () => {
		const { sessionsWatchedBeforeJob, parentExistsBeforeJob } = await runMissedExternalJobCase("ancestor");
		expect(sessionsWatchedBeforeJob).toBe(true);
		expect(parentExistsBeforeJob).toBe(false);
	});

	it.each(["handoff", "ENOSPC"] as const)("recovers a missed external job: %s", async (missed) => {
		const { sessionsWatchedBeforeJob, parentExistsBeforeJob, rootWatchedBeforeJob } =
			await runMissedExternalJobCase(missed);
		expect(sessionsWatchedBeforeJob).toBe(true);
		expect(parentExistsBeforeJob).toBe(false);
		expect(rootWatchedBeforeJob).toBe(true);
	});

	it("recovers a missed external job: existing root", async () => {
		const { rootWatchedBeforeJob } = await runMissedExternalJobCase("existing root");
		expect(rootWatchedBeforeJob).toBe(true);
	});

	async function runUnwatchedExternalJobCase(trigger: "recovery timer" | "SDK poll") {
		usePortableBackgroundCommandWatch();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-unwatched-")));
		roots.push(directory);
		const owner = SessionManager.create(directory, join(directory, "sessions"));
		const root = backgroundCommandDirectory(owner);
		const nativeWatch = fs.watch;
		const rejectedWatch = vi.fn<(path: string) => void>();
		let watchesUnavailable = true;
		const watch = vi.spyOn(fs, "watch").mockImplementation((path, listener) => {
			if (
				watchesUnavailable &&
				typeof path === "string" &&
				(path === directory || path.startsWith(`${directory}${sep}`))
			) {
				rejectedWatch(path);
				throw Object.assign(new Error("watch limit reached"), { code: "ENOSPC" });
			}
			return nativeWatch(path, listener);
		});
		syncBuiltinESMExports();
		try {
			const h = await harness(owner);
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			expect(rejectedWatch).toHaveBeenCalled();
			expect(existsSync(root)).toBe(false);

			const command = "printf external";
			const job = await startBackgroundCommand(root, command, { command, cwd: directory, env: getShellEnv() });
			await until(() => backgroundCommandFinished(readBackgroundCommand(root, job.id)));
			h.setResponses([fauxAssistantMessage("External job consumed")]);
			rejectedWatch.mockClear();
			let polledWork: Awaited<ReturnType<typeof listWork>> | undefined;
			if (trigger === "recovery timer") {
				await vi.advanceTimersByTimeAsync(5000);
			} else {
				polledWork = await listWork(h);
			}
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			expect(rejectedWatch).toHaveBeenCalledWith(root);
			await until(() => notices(h).length === 1 && !lockfile.checkSync(root, { realpath: false }));
			await h.session.waitForIdle();
			expect(notices(h)).toMatchObject([{ details: { jobIds: [job.id] } }]);
			expect(await listWork(h)).toEqual([]);

			watchesUnavailable = false;
			await vi.advanceTimersByTimeAsync(5000);
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			// Even after a failed ancestor watch, allow one recovery check after the root watch starts.
			expect(vi.getTimerCount()).toBe(1);
			await vi.advanceTimersByTimeAsync(5000);
			await new Promise<void>((resolve) => {
				setImmediate(resolve);
			});
			return { jobId: job.id, command, polledWork, timerCount: vi.getTimerCount() };
		} finally {
			watch.mockRestore();
			syncBuiltinESMExports();
		}
	}

	it("delivers an external job via recovery timer when fs.watch fails", async () => {
		const { timerCount } = await runUnwatchedExternalJobCase("recovery timer");
		expect(timerCount).toBe(0);
	});

	it("delivers an external job via SDK poll when fs.watch fails", async () => {
		const { jobId, command, polledWork, timerCount } = await runUnwatchedExternalJobCase("SDK poll");
		expect(polledWork).toEqual([{ id: jobId, description: command }]);
		expect(timerCount).toBe(0);
	});

	it.skipIf(process.platform === "win32")("recovers a killed worker that never wrote final state", async () => {
		usePortableBackgroundCommandWatch();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-worker-loss-")));
		// No journal recovery should still be in flight when the worker is killed.
		const owner = SessionManager.inMemory(directory);
		const root = backgroundCommandDirectory(owner);
		roots.push(directory, root);
		const pidFile = join(directory, "shell-pid");
		const command = `printf '%s' "$$" > ${quote(pidFile)}; exec sleep 600`;
		const job = await startBackgroundCommand(root, command, { command, cwd: directory, env: getShellEnv() });
		await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0);
		const shellPid = Number(readFileSync(pidFile, "utf8"));
		let shellStopped = false;
		// Delayed startup events on macOS can wake the monitor after SIGKILL, before the timer fires.
		const parent = dirname(root);
		const nativeWatch = fs.watch;
		const watch = vi.spyOn(fs, "watch").mockImplementation((path, listener) => {
			if (typeof path === "string" && (path === parent || path === root || path.startsWith(`${root}${sep}`))) {
				throw Object.assign(new Error("watch limit reached"), { code: "ENOSPC" });
			}
			return nativeWatch(path, listener);
		});
		syncBuiltinESMExports();
		try {
			// Initial inspection sees the running job without needing a watcher event.
			const h = await harness(owner);
			await until(() => lockfile.checkSync(root, { realpath: false }));
			const state = join(backgroundCommandControlDirectory(join(root, job.id)), "state.json");
			const before = readFileSync(state, "utf8");
			h.setResponses([fauxAssistantMessage("Worker loss consumed")]);
			if (job.pid === undefined) {
				throw new Error("Expected worker pid");
			}
			process.kill(job.pid, "SIGKILL");
			await until(() => {
				try {
					process.kill(shellPid, 0);
					return false;
				} catch {
					return true;
				}
			});
			shellStopped = true;
			await until(() => readBackgroundCommand(root, job.id).status === "unknown");
			expect(notices(h)).toHaveLength(0);
			expect(readFileSync(state, "utf8")).toBe(before);
			await vi.advanceTimersByTimeAsync(5000);
			await until(() => notices(h).length === 1 && h.session.isIdle);
			expect(notices(h)).toMatchObject([{ details: { jobs: [{ id: job.id, status: "unknown" }] } }]);
			expect(readFileSync(state, "utf8")).toBe(before);
		} finally {
			watch.mockRestore();
			syncBuiltinESMExports();
			if (!shellStopped) {
				try {
					process.kill(-shellPid, "SIGKILL");
				} catch {
					// Cleanup already happened through the worker's process group.
				}
			}
		}
	});

	it("prunes only old, completed, acknowledged logs and preserves the journal and metadata", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
		const acknowledged = seedRunningJob(h);
		const unacknowledged = seedRunningJob(h);
		const recent = seedRunningJob(h);
		const active = seedRunningJob(h);
		for (const job of [acknowledged, unacknowledged, recent, active]) {
			utimesSync(job.logFile, old, old);
		}
		acknowledged.finish(old.toISOString());
		unacknowledged.finish(old.toISOString());
		recent.finish(new Date().toISOString());
		h.sessionManager.appendMessage({ role: "user", content: "Saved session", timestamp: Date.now() });
		h.sessionManager.appendCustomMessageEntry(BACKGROUND_COMMAND_NOTICE, "Previously acknowledged", true, {
			jobIds: [acknowledged.id, recent.id],
		});
		const journal = requireSessionFile(h.sessionManager);
		const saved = readFileSync(journal, "utf8");
		// Holding the lease elsewhere leaves the unacknowledged job unacknowledged through pruning.
		const release = lockfile.lockSync(root, { realpath: false });
		try {
			await until(() => !existsSync(acknowledged.logFile));
			expect(readFileSync(journal, "utf8")).toBe(saved);
			expect(readBackgroundCommand(root, acknowledged.id)).toMatchObject({
				status: "failed",
				finishedAt: old.toISOString(),
			});
			for (const job of [unacknowledged, recent, active]) {
				expect(readFileSync(job.logFile, "utf8")).toBe("background result\n");
			}
		} finally {
			active.finish();
			release();
		}
	});

	it("delivers without errors or duplicates when the journal exceeds Node's string limit", async () => {
		const h = await harness();
		h.setResponses([fauxAssistantMessage("Ready")]);
		await h.session.prompt("Initialize the saved journal");
		const journal = requireSessionFile(h.sessionManager);
		// Blank physical lines are valid padding and do not inflate the in-memory session.
		const padding = Buffer.alloc(1024 * 1024, " ");
		padding[padding.length - 1] = 10;
		for (let i = 0; i < 513; i++) {
			appendFileSync(journal, padding);
		}
		expect(statSync(journal).size).toBeGreaterThan(536_870_888);
		const errors: string[] = [];
		h.session.extensionRunner.onError((error) => errors.push(error.error));
		const { command, release } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
			fauxAssistantMessage("Completion consumed"),
		]);
		await h.session.prompt("Start");
		expect(errors).toEqual([]);
		await finish(h, release);
		await until(() => notices(h).length === 1 && h.session.isIdle);
		await h.session.reload();
		await delay(1100);
		expect(notices(h)).toHaveLength(1);
		expect(h.faux.state.callCount).toBe(4);
		expect(errors).toEqual([]);
	});
	it("delivers after the whole foreground batch, once across reload", async () => {
		const h = await harness();
		const { command, release } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			async () => {
				expect(jobFrom(h).cwd).toBe(h.tempDir);
				await finish(h, release);
				return fauxAssistantMessage(
					[fauxToolCall("bash", { command: "printf first" }), fauxToolCall("bash", { command: "printf second" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				const index = context.messages.findIndex((message) =>
					getMessageText(message).startsWith("Background commands finished:"),
				);
				expect(context.messages.slice(index - 2, index).map((message) => message.role)).toEqual([
					"toolResult",
					"toolResult",
				]);
				expect(getMessageText(context.messages[index])).toContain('"exitCode":7');
				return fauxAssistantMessage("Consumed");
			},
		]);
		await h.session.prompt("Start");
		expect(h.faux.state.callCount).toBe(3);
		expect(notices(h)).toHaveLength(1);
		await h.session.reload();
		await delay(1100);
		expect(notices(h)).toHaveLength(1);
		expect(h.faux.state.callCount).toBe(3);
	});
	async function runCompactOutputCase(exitCode: number, output: string) {
		const h = await harness();
		const release = join(h.tempDir, "release");
		const source = join(h.tempDir, "output");
		writeFileSync(source, output);
		const command = `while [ ! -f ${quote(release)} ]; do sleep 0.02; done; cat ${quote(source)}; exit ${exitCode}`;
		let excerpt: string | undefined;
		let logContent = "";
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			async () => {
				await finish(h, release);
				return fauxAssistantMessage(fauxToolCall("bash", { command: "printf foreground" }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				const text = getMessageText(context.messages.at(-1));
				expect(text).toMatch(/^Background commands finished:\n/);
				const [summary, outputTail] = text
					.slice("Background commands finished:\n".length)
					.split("\nOutput tail:\n");
				excerpt = outputTail;
				const job = jobFrom(h);
				expect(JSON.parse(summary)).toEqual({
					id: job.id,
					status: exitCode === 0 ? "succeeded" : "failed",
					exitCode,
					commandPreview: command.slice(0, 160),
					logFile: job.logFile,
				});
				logContent = readFileSync(job.logFile, "utf8");
				return fauxAssistantMessage("Consumed");
			},
		]);
		await h.session.prompt("Start");
		expect(notices(h)).toHaveLength(1);
		expect(logContent).toBe(output);
		return excerpt;
	}

	it("keeps automatic success compact and raw logs intact", async () => {
		const excerpt = await runCompactOutputCase(0, "successful output\n".repeat(200));
		expect(excerpt).toBeUndefined();
	});

	it.each([
		{ name: "failure lines", output: "diagnostic line\n".repeat(200) },
		{ name: "failure bytes", output: `${"😀".repeat(5000)}\n` },
	])("keeps automatic $name compact and raw logs intact", async ({ output }) => {
		const excerpt = await runCompactOutputCase(7, output);
		if (excerpt === undefined) {
			throw new Error("Expected failure output tail");
		}
		expect(excerpt.length).toBeGreaterThan(0);
		expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(2048);
		expect(excerpt.trimEnd().split("\n").length).toBeLessThanOrEqual(20);
		expect(excerpt).not.toContain("\uFFFD");
		expect(output.trimEnd().endsWith(excerpt.trimEnd())).toBe(true);
	});
	it("wakes an idle session and resumes finished work without replay or duplicate delivery", async () => {
		const h = await harness();
		const { command, release } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
			fauxAssistantMessage("Idle completion consumed"),
		]);
		await h.session.prompt("Start");
		await finish(h, release);
		await until(() => notices(h).length === 1 && h.session.isIdle);
		expect(h.faux.state.callCount).toBe(3);
		const second = held(h, "second");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: second.command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched second"),
		]);
		await h.session.prompt("Another");
		const job = jobFrom(h);
		await h.session.dispose();
		writeFileSync(second.release, "go");
		const root = backgroundCommandDirectory(h.sessionManager);
		await until(() => backgroundCommandFinished(readBackgroundCommand(root, job.id)));
		const resumed = await harness(SessionManager.open(requireSessionFile(h.sessionManager)));
		resumed.setResponses([fauxAssistantMessage("Recovered completion")]);
		await until(() => notices(resumed).length === 2 && resumed.session.isIdle);
		expect(resumed.faux.state.callCount).toBe(1);
		expect(readBackgroundCommand(root, job.id).pid).toBe(job.pid);
		expect(listBackgroundCommands(root)).toHaveLength(2);
		const other = await harness(SessionManager.open(requireSessionFile(h.sessionManager)));
		await delay(1100);
		expect(other.faux.state.callCount).toBe(0);
		expect(notices(other)).toHaveLength(2);
	});
	it("stops delivery but still blocks sleep after lease takeover, then resumes", async () => {
		// The lease owner looks at its lock only when it refreshes it: every 5 seconds, half of
		// proper-lockfile's default 10-second stale threshold.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const job = seedRunningJob(h);
		await until(() => lockfile.checkSync(root, { realpath: false }));
		// Another process sharing the session replaces the lease, as when this owner stalls past the
		// stale threshold: the lock then carries a modification time this owner did not write.
		const lock = `${root}.lock`;
		const replaced = new Date(statSync(lock).mtime.getTime() + 1);
		utimesSync(lock, replaced, replaced);
		await vi.advanceTimersByTimeAsync(5000);
		await until(() => vi.getTimerCount() === 0);
		vi.useRealTimers();
		const hold = await h.session.acquireWorkingSession();
		try {
			expect(hold.blockers).toContain(`Background command ${job.id} is running`);
			expect(hold.sleepReady).toBe(false);
		} finally {
			job.finish();
			await hold.release();
		}
		h.setResponses([fauxAssistantMessage("Continued")]);
		await h.session.prompt("Continue while the other process owns delivery");
		expect(notices(h)).toHaveLength(0);
		h.setResponses([fauxAssistantMessage("Completion consumed")]);
		rmdirSync(lock);
		await until(() => notices(h).length === 1 && h.session.isIdle);
		expect(h.faux.state.callCount).toBe(2);
	});
	it("retains compute for an idle detached job and pauses completion delivery until save release", async () => {
		const h = await harness();
		const { command, release } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
			fauxAssistantMessage("Completion consumed after release"),
		]);
		await h.session.prompt("Start");
		const hold = await h.session.acquireWorkingSession();
		expect(hold.sleepReady).toBe(false);
		expect(hold.blockers).toEqual(
			expect.arrayContaining([expect.stringMatching(/Background command .* is (starting|running)/)]),
		);
		await finish(h, release);
		await delay(1100);
		expect(notices(h)).toHaveLength(0);
		expect(h.faux.state.callCount).toBe(2);
		expect(hold.invalidated.aborted).toBe(false);
		await hold.release();
		await until(() => notices(h).length === 1 && h.session.isIdle);
		expect(h.faux.state.callCount).toBe(3);
	});
	it("retains completions after agent cancellation without waking while idle until a new run", async () => {
		const h = await harness();
		const { command, release } = held(h);
		let abortPromise: Promise<void> | undefined;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			async () => {
				abortPromise = h.session.abort();
				return fauxAssistantMessage("Cancelled");
			},
		]);
		await h.session.prompt("Start");
		await abortPromise;
		// A context-only custom message does not start a new run and must not clear abort suppression.
		await h.session.sendCustomMessage(
			{ customType: "other-extension", content: "Passive annotation", display: false },
			{ triggerTurn: false },
		);
		expect(h.faux.state.callCount).toBe(2);
		await finish(h, release);
		await until(() => notices(h).length === 1);
		expect(h.faux.state.callCount).toBe(2);
		h.setResponses([fauxAssistantMessage("Continued")]);
		await h.session.prompt("Continue");
		expect(notices(h)).toHaveLength(1);
	});
	it.each(["agent_end", "auto_retry_start"] as const)(
		"records completions without waking after an abort at %s, including on resume",
		async (boundary) => {
			const h = await harness(undefined, [], {
				allowAssistantErrors: boundary === "auto_retry_start",
				settings: { compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1 } },
			});
			const first = seedRunningJob(h);
			const second = seedRunningJob(h);
			const third = seedRunningJob(h);
			h.setResponses([
				boundary === "agent_end"
					? fauxAssistantMessage("Finished foreground turn")
					: fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503 service unavailable" }),
				fauxAssistantMessage("Unexpected wake"),
			]);
			let abortPromise: Promise<void> | undefined;
			const unsubscribe = h.session.subscribe((event) => {
				if (event.type === boundary) {
					abortPromise = h.session.abort();
				}
			});
			await h.session.prompt("Start");
			await abortPromise;
			unsubscribe();
			expect(h.eventsOfType("agent_settled")).toMatchObject([{ aborted: true }]);
			first.finish();
			await until(() => notices(h).length === 1 && h.session.isIdle);
			expect(h.faux.state.callCount).toBe(1);

			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			const resumed = await harness(SessionManager.open(requireSessionFile(h.sessionManager)));
			resumed.setResponses([fauxAssistantMessage("Continued"), fauxAssistantMessage("Woke after new prompt")]);
			second.finish();
			await until(() => notices(resumed).length === 2 && resumed.session.isIdle);
			expect(resumed.faux.state.callCount).toBe(0);

			await resumed.session.prompt("Continue");
			third.finish();
			await until(() => notices(resumed).length === 3 && resumed.session.isIdle);
			expect(resumed.session.getLastAssistantText()).toBe("Woke after new prompt");
		},
	);
	it.each(["in place", "after reload"])(
		"clears abort wake suppression when an extension custom-message run resumes (%s)",
		async (delivery) => {
			const h = await harness();
			const first = held(h, "-first");
			let abortPromise: Promise<void> | undefined;
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: first.command }), {
					stopReason: "toolUse",
				}),
				async () => {
					abortPromise = h.session.abort();
					return fauxAssistantMessage("Cancelled");
				},
			]);
			await h.session.prompt("Start job A");
			await abortPromise;
			const jobA = jobFrom(h);

			h.setResponses([fauxAssistantMessage("Resumed after subagent completion")]);
			await h.session.sendCustomMessage(
				{ customType: "agent-completion", content: "Subagent finished", display: false },
				{ triggerTurn: true },
			);
			let active = h;
			if (delivery === "after reload") {
				await h.session.dispose();
				active = await harness(SessionManager.open(requireSessionFile(h.sessionManager)));
			}
			const callsBeforeCompletion = active.faux.state.callCount;
			active.setResponses([fauxAssistantMessage("Job A completion consumed")]);

			writeFileSync(first.release, "go");
			await until(() => notices(active).length === 1 && active.session.isIdle);
			expect(notices(active)[0]).toMatchObject({ details: { jobIds: [jobA.id] } });
			expect(active.faux.state.callCount).toBe(callsBeforeCompletion + 1);
			expect(active.session.getLastAssistantText()).toBe("Job A completion consumed");
		},
	);
	async function runRecoveryCancelCase(boundary: "turn_end" | "agent_before_settle") {
		const h = await harness();
		const ctx = h.session.extensionRunner.createContext();
		expect(ctx.signal).toBeUndefined();
		h.setResponses([fauxAssistantMessage("Ready")]);
		await h.session.prompt("Initialize the saved journal");
		const root = backgroundCommandDirectory(h.sessionManager);
		const job = seedRunningJob(h);
		const leaseState: { release?: () => void } = { release: lockfile.lockSync(root, { realpath: false }) };
		// The first running job updates the footer once.
		let passes = 0;
		h.session.extensionRunner.setUIContext(
			createTestUiContext({
				setStatus(key) {
					if (key === "background-command") {
						passes++;
					}
				},
			}),
			"rpc",
		);
		let aborted: Promise<void> | undefined;
		let signalAtAbort: AbortSignal | undefined;
		let lowLevelSignalAtAbort: AbortSignal | undefined;
		let boundaryAtAbort: unknown;
		const cancelDuringRecovery = () => {
			setImmediate(() => {
				// The boundary holds the lease and has not finished its pass: it is reading the journal. That
				// read needs file I/O, which cannot complete before this callback at any journal size.
				boundaryAtAbort = {
					leaseHeld: lockfile.checkSync(root, { realpath: false }),
					active: h.session.isStreaming,
					lowLevelActive: h.session.agent.signal !== undefined,
					agentEnds: h.eventsOfType("agent_end").length,
					turnEnds: h.eventsOfType("turn_end").length,
					settled: h.eventsOfType("agent_settled").length,
				};
				signalAtAbort = ctx.signal;
				lowLevelSignalAtAbort = h.session.agent.signal;
				aborted = h.session.abort();
			});
		};
		const initialAgentEnds = h.eventsOfType("agent_end").length;
		const initialTurnEnds = h.eventsOfType("turn_end").length;
		const initialSettled = h.eventsOfType("agent_settled").length;
		const unsubscribe = h.session.subscribe((event) => {
			if (boundary !== "agent_before_settle" || event.type !== "agent_end" || leaseState.release === undefined) {
				return;
			}
			// A prior delivery owner exits only after turn_end; this session takes over before settlement.
			leaseState.release();
			leaseState.release = undefined;
			cancelDuringRecovery();
		});
		h.setResponses([
			() => {
				if (boundary === "turn_end") {
					if (leaseState.release !== undefined) {
						leaseState.release();
						leaseState.release = undefined;
					}
					cancelDuringRecovery();
				}
				return fauxAssistantMessage("Final response");
			},
			fauxAssistantMessage("Unexpected wake"),
		]);
		try {
			await h.session.prompt("Finish foreground work");
		} finally {
			leaseState.release?.();
			unsubscribe();
		}
		expect(aborted).toBeDefined();
		await aborted;
		expect(boundaryAtAbort).toEqual({
			leaseHeld: true,
			active: true,
			lowLevelActive: boundary === "turn_end",
			agentEnds: initialAgentEnds + (boundary === "agent_before_settle" ? 1 : 0),
			turnEnds: initialTurnEnds + (boundary === "agent_before_settle" ? 1 : 0),
			settled: initialSettled,
		});
		const finalAssistant = h.sessionManager
			.getEntries()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.stopReason === "stop" &&
					entry.message.content.some((part) => part.type === "text" && part.text === "Final response"),
			);
		expect(finalAssistant).toBeDefined();
		expect(
			h.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "custom" && entry.customType === "background-command-run-state" && entry.data === true,
				),
		).toBe(true);
		expect(signalAtAbort?.aborted).toBe(true);
		expect(passes).toBe(1);
		expect(ctx.signal).toBeUndefined();
		expect(
			SessionManager.open(requireSessionFile(h.sessionManager))
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "background-command-run-state"),
		).toMatchObject([{ data: true }]);
		job.finish();
		await until(() => notices(h).length === 1 && h.session.isIdle);
		expect(h.faux.state.callCount).toBe(2);
		h.setResponses([fauxAssistantMessage("Continued")]);
		await h.session.prompt("Continue");
		expect(
			h.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === "background-command-run-state" &&
						entry.data === false,
				),
		).toBe(true);
		h.setResponses([fauxAssistantMessage("Normal completion wake")]);
		seedRunningJob(h).finish();
		await until(() => notices(h).length === 2 && h.session.isIdle);
		expect(h.faux.state.callCount).toBe(4);
		expect(ctx.signal).toBeUndefined();
		return { signalAtAbort, lowLevelSignalAtAbort };
	}

	it("retains completions without waking when cancellation arrives during turn_end journal recovery", async () => {
		const { signalAtAbort, lowLevelSignalAtAbort } = await runRecoveryCancelCase("turn_end");
		expect(signalAtAbort).toBe(lowLevelSignalAtAbort);
	});

	it("retains completions without waking when cancellation arrives during agent_before_settle journal recovery", async () => {
		const { signalAtAbort } = await runRecoveryCancelCase("agent_before_settle");
		expect(signalAtAbort?.aborted).toBe(true);
	});
	it("delivers finished background jobs at agent_before_settle when a turn ends in a non-retryable error", async () => {
		const h = await harness(undefined, [], { allowAssistantErrors: true });
		const job = seedRunningJob(h);
		const seenPrompts: string[] = [];
		h.setResponses([
			() => {
				job.finish();
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" });
			},
			(context) => {
				seenPrompts.push(getMessageText(context.messages.at(-1)));
				return fauxAssistantMessage("Handled completion after error");
			},
		]);

		await h.session.prompt("Start");

		expect(notices(h)).toHaveLength(1);
		expect(h.faux.state.callCount).toBe(2);
		expect(seenPrompts[0]).toContain("Background commands finished:");
		expect(h.session.getLastAssistantText()).toBe("Handled completion after error");
	});
	it("defers background job delivery past a retryable error turn until the retried turn completes", async () => {
		const h = await harness(undefined, [], {
			allowAssistantErrors: true,
			settings: { compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } },
		});
		const job = seedRunningJob(h);
		const seenContexts: string[] = [];
		h.setResponses([
			() => {
				job.finish();
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503 service unavailable" });
			},
			() => fauxAssistantMessage("Retried foreground turn"),
			(context) => {
				seenContexts.push(getMessageText(context.messages.at(-1)));
				return fauxAssistantMessage("Consumed completion after retry");
			},
		]);

		await h.session.prompt("Start");

		expect(notices(h)).toHaveLength(1);
		expect(h.faux.state.callCount).toBe(3);
		expect(seenContexts[0]).toContain("Background commands finished:");
		expect(h.session.getLastAssistantText()).toBe("Consumed completion after retry");
	});
	it("stores in-memory (--no-session) background command jobs under os.tmpdir() instead of process.cwd()", async () => {
		const originalCwd = process.cwd();
		const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-bg-nosession-repo-")));
		roots.push(repoDir);
		const inMemoryOwner = SessionManager.inMemory(repoDir);
		expect(inMemoryOwner.getSessionDir()).toBe("");
		expect(inMemoryOwner.getSessionFile()).toBeUndefined();

		process.chdir(repoDir);
		try {
			const h = await harness(inMemoryOwner);
			const root = backgroundCommandDirectory(h.sessionManager);
			roots.push(root);

			expect(root.startsWith(`${repoDir}${sep}`)).toBe(false);
			const expectedTmpPrefix = `${realpathSync(tmpdir())}${sep}`;
			const rawTmpPrefix = `${tmpdir()}${sep}`;
			expect(root.startsWith(expectedTmpPrefix) || root.startsWith(rawTmpPrefix)).toBe(true);

			h.setResponses([
				fauxAssistantMessage(
					fauxToolCall("background_command", { action: "start", command: "printf 'ephemeral ok\\n'" }),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Launched"),
				fauxAssistantMessage("Notified"),
			]);
			await h.session.prompt("Run background job without session persistence");
			const job = jobFrom(h);
			await until(() => backgroundCommandFinished(readBackgroundCommand(root, job.id)) && notices(h).length === 1);
			await h.session.waitForIdle();

			expect(existsSync(join(repoDir, "background-commands"))).toBe(false);
			expect(statSync(root).mode & 0o777).toBe(0o700);
			expect(readFileSync(job.logFile, "utf8")).toBe("ephemeral ok\n");
		} finally {
			process.chdir(originalCwd);
		}
	});
	it("clears wake suppression when user input follows up into an active custom-message run", async () => {
		const h = await harness();
		const job = seedRunningJob(h);
		let abortPromise: Promise<void> | undefined;
		h.setResponses([
			async () => {
				abortPromise = h.session.abort();
				return fauxAssistantMessage("Cancelled");
			},
		]);
		await h.session.prompt("Abort first");
		await abortPromise;

		h.setResponses([
			async () => {
				await h.session.followUp("Keep going");
				return fauxAssistantMessage("Custom turn");
			},
			fauxAssistantMessage("Handled user follow-up"),
			fauxAssistantMessage("Woke after user follow-up"),
		]);
		await h.session.sendCustomMessage(
			{ customType: "other-extension", content: "Active custom run", display: false },
			{ triggerTurn: true },
		);
		expect(h.faux.state.callCount).toBe(3);

		job.finish();
		await until(() => notices(h).length === 1 && h.session.isIdle);
		expect(h.faux.state.callCount).toBe(4);
		expect(h.session.getLastAssistantText()).toBe("Woke after user follow-up");
	});
	it("isolates throwing deferred agent_settled actions so subsequent deferred wakes still run", async () => {
		let fired = false;
		const firstExtension: ExtensionFactory = (pi) => {
			pi.on("agent_settled", () => {
				if (fired) {
					return;
				}
				pi.sendMessage({ customType: "first-deferred", content: "fail", display: false }, { triggerTurn: true });
			});
		};
		const secondExtension: ExtensionFactory = (pi) => {
			pi.on("agent_settled", () => {
				if (fired) {
					return;
				}
				fired = true;
				pi.sendMessage(
					{ customType: "second-deferred", content: "succeed", display: false },
					{ triggerTurn: true },
				);
			});
		};
		const h = await harness(undefined, [firstExtension, secondExtension]);
		const errors: Array<{ event: string; error: string }> = [];
		h.session.extensionRunner.onError((err) => errors.push({ event: err.event, error: err.error }));

		const originalSend = h.session.sendCustomMessage.bind(h.session);
		let firstCalls = 0;
		const sendSpy = vi.spyOn(h.session, "sendCustomMessage").mockImplementation(async (message, options) => {
			if (message.customType === "first-deferred") {
				firstCalls++;
				// First call queues into _deferredSettledActions; second call is the deferred replay inside _emitAgentSettled.
				if (firstCalls === 2) {
					throw new Error("first deferred failed");
				}
			}
			return originalSend(message, options);
		});
		try {
			h.setResponses([fauxAssistantMessage("Initial"), fauxAssistantMessage("Second deferred woke")]);
			await h.session.prompt("Start");
			await h.session.waitForIdle();

			expect(errors).toContainEqual({ event: "agent_settled", error: "first deferred failed" });
			expect(h.faux.state.callCount).toBe(2);
			expect(h.session.getLastAssistantText()).toBe("Second deferred woke");
		} finally {
			sendSpy.mockRestore();
		}
	});
	it("un-wedges receipts.pending and retries delivery after a failed idle sendMessage", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const job = seedRunningJob(h);
		await until(() => lockfile.checkSync(root, { realpath: false }));
		h.setResponses([fauxAssistantMessage("Delivered on retry")]);

		const originalSend = h.session.sendCustomMessage.bind(h.session);
		let attempts = 0;
		const sendSpy = vi.spyOn(h.session, "sendCustomMessage").mockImplementation(async (message, options) => {
			if (message.customType === BACKGROUND_COMMAND_NOTICE) {
				attempts++;
				if (attempts === 1) {
					throw new Error("transient send failure");
				}
			}
			return originalSend(message, options);
		});
		try {
			job.finish();
			await until(() => attempts >= 1);
			if (notices(h).length === 0) {
				await vi.advanceTimersByTimeAsync(5000);
			}
			await until(() => notices(h).length === 1 && h.session.isIdle);
			expect(attempts).toBe(2);
			expect(h.faux.state.callCount).toBe(1);
			expect(h.session.getLastAssistantText()).toBe("Delivered on retry");
		} finally {
			sendSpy.mockRestore();
		}
	});
	it("re-checks idle state after async journal recovery and serializes overlapping inspect passes", async () => {
		const h = await harness();
		h.setResponses([fauxAssistantMessage("Initialized journal")]);
		await h.session.prompt("Init");

		const originalRecover: unknown = Reflect.get(BackgroundCommandReceipts.prototype, "recover");
		if (typeof originalRecover !== "function") {
			throw new Error("Expected BackgroundCommandReceipts.prototype.recover");
		}
		let recoverCalls = 0;
		let releaseRecover!: () => void;
		let resolveStarted!: () => void;
		const recoverStarted = new Promise<void>((resolve) => {
			resolveStarted = resolve;
		});
		const recoverGate = new Promise<void>((resolve) => {
			releaseRecover = resolve;
		});
		const recoverSpy = vi.spyOn(BackgroundCommandReceipts.prototype, "recover").mockImplementation(async function (
			this: BackgroundCommandReceipts,
			path: string,
			signal: AbortSignal,
		) {
			recoverCalls++;
			if (recoverCalls === 1) {
				resolveStarted();
				await recoverGate;
			}
			const result: unknown = Reflect.apply(originalRecover, this, [path, signal]);
			await result;
		});
		const sendSpy = vi.spyOn(h.session, "sendCustomMessage");
		try {
			const job = seedRunningJob(h);
			job.finish();
			await recoverStarted;

			// Trigger a second watcher event while inspect() is mid-recovery, then start a foreground run.
			job.finish();
			h.setResponses([fauxAssistantMessage("Foreground turn"), fauxAssistantMessage("Boundary consumed")]);
			const foreground = h.session.prompt("Foreground");
			releaseRecover();
			await foreground;

			expect(sendSpy).not.toHaveBeenCalled();
			expect(notices(h)).toHaveLength(1);
			expect(h.faux.state.callCount).toBe(3);
			expect(h.session.getLastAssistantText()).toBe("Boundary consumed");
		} finally {
			recoverSpy.mockRestore();
			sendSpy.mockRestore();
		}
	});
	it("retries instead of stopping the monitor when acquireLease hits transient ENOENT contention", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const h = await harness();
		const notifications: string[] = [];
		h.session.extensionRunner.setUIContext(
			createTestUiContext({ notify: (message) => notifications.push(message) }),
			"rpc",
		);
		const root = backgroundCommandDirectory(h.sessionManager);
		const job = seedRunningJob(h);
		h.setResponses([fauxAssistantMessage("Delivered after ENOENT retry")]);

		const lockTarget: typeof lockfile = lockfile;
		const originalLockSync: unknown = Reflect.get(lockTarget, "lockSync");
		if (typeof originalLockSync !== "function") {
			throw new Error("Expected lockfile.lockSync");
		}
		let lockAttempts = 0;
		const lockSpy = vi.spyOn(lockTarget, "lockSync").mockImplementation((file, options) => {
			if (file === root) {
				lockAttempts++;
				if (lockAttempts === 1) {
					const err: NodeJS.ErrnoException = new Error("ENOENT: stale lock disappeared");
					err.code = "ENOENT";
					throw err;
				}
			}
			const release: unknown = Reflect.apply(originalLockSync, lockTarget, [file, options]);
			if (typeof release !== "function") {
				throw new Error("Expected lock release function");
			}
			return () => {
				Reflect.apply(release, undefined, []);
			};
		});
		try {
			job.finish();
			await until(() => lockAttempts >= 1);
			await delay(25);
			expect(notifications.some((message) => message.includes("monitoring stopped"))).toBe(false);

			await vi.advanceTimersByTimeAsync(5000);
			await until(() => notices(h).length === 1 && h.session.isIdle);
			expect(notifications.some((message) => message.includes("monitoring stopped"))).toBe(false);
			expect(h.faux.state.callCount).toBe(1);
			expect(h.session.getLastAssistantText()).toBe("Delivered after ENOENT retry");
		} finally {
			lockSpy.mockRestore();
		}
	});
	it("does not duplicate completion wakes when re-inspected while a deferred settled wake is queued", async () => {
		let releaseSettled!: () => void;
		let resolveSettledEntered!: () => void;
		const settledEntered = new Promise<void>((resolve) => {
			resolveSettledEntered = resolve;
		});
		const settledGate = new Promise<void>((resolve) => {
			releaseSettled = resolve;
		});
		let blockFirstSettled = true;
		const slowSettledExtension: ExtensionFactory = (pi) => {
			pi.on("agent_settled", async () => {
				if (!blockFirstSettled) {
					return;
				}
				blockFirstSettled = false;
				resolveSettledEntered();
				await settledGate;
			});
		};
		const h = await harness(undefined, [slowSettledExtension]);
		const job = seedRunningJob(h);
		const sendSpy = vi.spyOn(h.session, "sendCustomMessage");
		try {
			h.setResponses([fauxAssistantMessage("Initial turn"), fauxAssistantMessage("Single wake")]);
			const firstRun = h.session.prompt("Run first turn");
			await settledEntered;

			// Finish the job while agent_settled is still in progress so the first inspect()
			// queues a deferred settled wake while isIdle is true.
			job.finish();
			await until(() => sendSpy.mock.calls.length === 1);

			// Re-trigger inspect() while the deferred wake is still queued and unexecuted.
			await listWork(h);
			job.finish();
			await delay(25);
			expect(sendSpy).toHaveBeenCalledTimes(1);

			releaseSettled();
			await firstRun;
			await until(() => notices(h).length === 1 && h.session.isIdle);
			// Call 1 queued the deferred settled action; call 2 was that single deferred action running.
			expect(sendSpy).toHaveBeenCalledTimes(2);
			expect(notices(h)).toHaveLength(1);
			expect(h.faux.state.callCount).toBe(2);
			expect(h.session.getLastAssistantText()).toBe("Single wake");
		} finally {
			releaseSettled();
			sendSpy.mockRestore();
		}
	});
	function expectClockWakeEarlyResult(h: Harness) {
		const clockEnd = h.eventsOfType("tool_execution_end").find((event) => event.toolName === "clock");
		expect(clockEnd?.isError).toBe(false);
		const clockResult: unknown = clockEnd?.result;
		const clockContent: unknown =
			typeof clockResult === "object" && clockResult !== null && "content" in clockResult
				? clockResult.content
				: undefined;
		expect(Array.isArray(clockContent)).toBe(true);
		expect(clockContent).toHaveLength(1);
		const clockBlock: unknown = Array.isArray(clockContent) ? clockContent[0] : undefined;
		expect(
			typeof clockBlock === "object" && clockBlock !== null ? Object.keys(clockBlock).sort() : undefined,
		).toEqual(["text", "type"]);
		expect(
			typeof clockBlock === "object" && clockBlock !== null && "type" in clockBlock ? clockBlock.type : undefined,
		).toBe("text");
		expect(
			typeof clockBlock === "object" && clockBlock !== null && "text" in clockBlock ? clockBlock.text : undefined,
		).toMatch(/Z \(woke early: background command finished\)$/);
	}
	it("wakes clock.sleep() early when a background command finishes and delivers the notice once", async () => {
		const h = await harness();
		const codex = getBuiltinModel("openai-codex", "gpt-6.3-astra");
		await h.session.setModel({ ...codex, provider: h.getModel().provider });
		h.session.setPersistent(true);
		h.session.agent.streamFunction = (requestModel, context, options) => {
			options?.preparePersistent?.(h.session.modelRuntime.usesChatGPTSignIn(requestModel), context);
			return h.session.modelRuntime.streamSimple(h.getModel(), context, options);
		};
		const job = seedRunningJob(h);
		let sawNoticeInTurn = false;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("clock", { action: "sleep", seconds: 60 }), { stopReason: "toolUse" }),
			(context) => {
				sawNoticeInTurn = context.messages.some((message) =>
					getMessageText(message).startsWith("Background commands finished:"),
				);
				return fauxAssistantMessage("Handled completion");
			},
		]);
		const startedAt = Date.now();
		const run = h.session.prompt("Sleep while waiting");
		try {
			await vi.waitFor(() =>
				expect(h.eventsOfType("tool_execution_start").some((event) => event.toolName === "clock")).toBe(true),
			);
			job.finish();
			await run;
			expect(Date.now() - startedAt).toBeLessThan(10_000);
			expectClockWakeEarlyResult(h);
			expect(sawNoticeInTurn).toBe(true);
			expect(notices(h)).toHaveLength(1);
			expect(h.faux.state.callCount).toBe(2);
			expect(h.session.getLastAssistantText()).toBe("Handled completion");
		} finally {
			if (h.session.isStreaming) {
				await h.session.abort();
			}
		}
	});
	it("wakes clock.sleep() early even when a follow-up is queued during sleep", async () => {
		const h = await harness();
		const codex = getBuiltinModel("openai-codex", "gpt-6.3-astra");
		await h.session.setModel({ ...codex, provider: h.getModel().provider });
		h.session.setPersistent(true);
		h.session.agent.streamFunction = (requestModel, context, options) => {
			options?.preparePersistent?.(h.session.modelRuntime.usesChatGPTSignIn(requestModel), context);
			return h.session.modelRuntime.streamSimple(h.getModel(), context, options);
		};
		const job = seedRunningJob(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("clock", { action: "sleep", seconds: 60 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Woke from sleep"),
			fauxAssistantMessage("Handled follow-up"),
			fauxAssistantMessage("Handled completion"),
		]);
		const startedAt = Date.now();
		const run = h.session.prompt("Sleep while waiting");
		try {
			await vi.waitFor(() =>
				expect(h.eventsOfType("tool_execution_start").some((event) => event.toolName === "clock")).toBe(true),
			);
			await h.session.followUp("Queued follow-up");
			job.finish();
			await run;
			expect(Date.now() - startedAt).toBeLessThan(10_000);
			expectClockWakeEarlyResult(h);
			await until(() => notices(h).length === 1 && h.session.isIdle);
			expect(notices(h)).toHaveLength(1);
		} finally {
			if (h.session.isStreaming) {
				await h.session.abort();
			}
		}
	});
});
