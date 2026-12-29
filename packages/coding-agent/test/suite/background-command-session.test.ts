import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../src/core/event-bus.ts";
import { loadExtensionFromFactory, loadExtensions } from "../../src/core/extensions/loader.ts";
import type { ExtensionContext, ExtensionFactory } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader, type ResourceLoader } from "../../src/core/resource-loader.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import backgroundCommand, {
	BACKGROUND_COMMAND_NOTICE,
	createBackgroundCommandExtension,
} from "../../src/extensions/background-command/index.ts";
import {
	BACKGROUND_COMMAND_STATUSES,
	type BackgroundCommandJob,
	backgroundCommandControlDirectory,
	backgroundCommandDirectory,
	backgroundCommandFinished,
	cancelBackgroundCommand,
	findBackgroundCommandDirectory,
	listBackgroundCommands,
	readBackgroundCommand,
	startBackgroundCommand,
} from "../../src/extensions/background-command/jobs.ts";
import {
	BACKGROUND_COMMAND_RUN_STATE,
	BackgroundCommandReceipts,
} from "../../src/extensions/background-command/receipts.ts";
import { isRecord } from "../../src/extensions/change-working-dir/native-paths.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { CHECK_SLEEP_WAKE_EVENT } from "../../src/extensions/persistent/index.ts";
import { getShellEnv } from "../../src/utils/shell.ts";
import { createTestResourceLoader } from "../utilities.ts";
import {
	createHarness,
	createTestUiContext,
	getMessageText,
	getToolResult,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
/** Polls until `condition` holds. Only the test's timeout limits the wait, so a slow machine cannot fail it early. */
async function until(condition: () => boolean) {
	while (!condition()) {
		await delay(25);
	}
}
const notices = (h: Harness) =>
	h.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message" && entry.customType === BACKGROUND_COMMAND_NOTICE);
function requireSessionFile(manager: Pick<SessionManager, "getSessionFile">): string {
	const file = manager.getSessionFile();
	if (file === undefined) {
		throw new Error("Expected session file");
	}
	return file;
}

function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function isJobStatus(value: unknown): value is BackgroundCommandJob["status"] {
	return typeof value === "string" && BACKGROUND_COMMAND_STATUSES.has(value);
}

function parseJobListSnapshot(text: string): {
	jobs: { commandPreview: string }[];
	total: number;
	nextOffset: number | null;
} {
	const parsed = parseJsonObject(text);
	const rawJobs = parsed.jobs;
	if (!Array.isArray(rawJobs) || typeof parsed.total !== "number") {
		throw new Error("Expected job list snapshot");
	}
	const nextOffset =
		parsed.nextOffset === null || typeof parsed.nextOffset === "number" ? parsed.nextOffset : undefined;
	if (nextOffset === undefined) {
		throw new Error("Expected numeric or null nextOffset");
	}
	const jobs = rawJobs.map((item) => {
		const rawItem: unknown = item;
		if (
			typeof rawItem !== "object" ||
			rawItem === null ||
			!("commandPreview" in rawItem) ||
			typeof rawItem.commandPreview !== "string"
		) {
			throw new Error("Expected job summary with commandPreview");
		}
		return { commandPreview: rawItem.commandPreview };
	});
	return { jobs, total: parsed.total, nextOffset };
}

function handleResolveCwdEvent(
	value: unknown,
	manager: ExtensionContext["sessionManager"] | undefined,
	makeResult: () => unknown,
): boolean {
	if (!isRecord(value) || value.sessionManager !== manager) {
		return false;
	}
	value.result = makeResult();
	return true;
}

const jobFrom = (h: Harness): BackgroundCommandJob => {
	const parsed = parseJsonObject(getMessageText(getToolResult(h, "background_command")));
	if (
		typeof parsed.id !== "string" ||
		typeof parsed.cwd !== "string" ||
		typeof parsed.createdAt !== "string" ||
		typeof parsed.logFile !== "string" ||
		!isJobStatus(parsed.status)
	) {
		throw new Error("Invalid background command job payload");
	}
	const command = typeof parsed.command === "string" ? parsed.command : "";
	const pid = typeof parsed.pid === "number" ? parsed.pid : undefined;
	return {
		id: parsed.id,
		command,
		cwd: parsed.cwd,
		createdAt: parsed.createdAt,
		logFile: parsed.logFile,
		status: parsed.status,
		...(pid === undefined ? {} : { pid }),
	};
};
/** The session's background work without the cancel callbacks. */
const listWork = async (h: Harness) =>
	(await h.session.getBackgroundWork()).map(({ id, description }) => ({ id, description }));

// Most tests here start one or two detached worker processes from TypeScript source. A start takes
// 0.2 s on an idle machine and about 9 s on one starved enough to reproduce the CI timeouts, where the
// slowest test took 60 s. The limit is three times that, rounded up to a minute.
describe("background command extension delivery", { timeout: 180_000 }, () => {
	const harnesses: Harness[] = [];
	const allowAssistantErrors = new Set<Harness>();
	const roots: string[] = [];
	async function harness(
		owner?: SessionManager,
		extensions: NonNullable<HarnessOptions["extensionFactories"]> = [],
		options?: {
			settings?: HarnessOptions["settings"];
			allowAssistantErrors?: boolean;
			resourceLoader?: HarnessOptions["resourceLoader"];
		},
	) {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-session-")));
		roots.push(root);
		const h = await createHarness({
			extensionFactories: options?.resourceLoader ? undefined : [backgroundCommand, ...extensions],
			resourceLoader: options?.resourceLoader,
			sessionManager: owner ?? SessionManager.create(root, join(root, "sessions")),
			settings: options?.settings ?? { compaction: { enabled: false }, retry: { enabled: false } },
		});
		harnesses.push(h);
		if (options?.allowAssistantErrors === true) {
			allowAssistantErrors.add(h);
		}
		await h.session.bindExtensions({ mode: "rpc" });
		return h;
	}
	async function finish(h: Harness, release: string) {
		writeFileSync(release, "go");
		await until(() =>
			backgroundCommandFinished(readBackgroundCommand(backgroundCommandDirectory(h.sessionManager), jobFrom(h).id)),
		);
	}
	const held = (h: Harness, suffix = "") => {
		const release = join(h.tempDir, `release${suffix}`);
		return {
			release,
			command: `while [ ! -f ${quote(release)} ]; do sleep 0.02; done; printf 'background result\\n'; exit 7`,
		};
	};
	/**
	 * Writes the record of a running job as the detached worker leaves it on disk; `finish` writes
	 * the worker's final state. For tests about the session's side of delivery, which do not need a
	 * worker process to start.
	 */
	function seedRunningJob(h: Harness) {
		const id = randomUUID();
		const directory = join(backgroundCommandDirectory(h.sessionManager), id);
		const logFile = join(directory, "output.log");
		const job: BackgroundCommandJob = {
			id,
			command: "seeded job",
			cwd: h.tempDir,
			createdAt: new Date().toISOString(),
			logFile,
			status: "running",
			pid: process.pid,
		};
		mkdirSync(directory, { recursive: true });
		writeFileSync(logFile, "background result\n");
		writeFileSync(
			join(directory, "job.json"),
			JSON.stringify({ job, command: job.command, launcherPid: process.pid }),
		);
		return {
			id,
			logFile,
			finish: (finishedAt?: string) =>
				writeFileSync(join(directory, "state.json"), JSON.stringify({ status: "failed", exitCode: 7, finishedAt })),
		};
	}
	afterEach(async () => {
		vi.useRealTimers();
		const failures = harnesses
			.filter((h) => !allowAssistantErrors.has(h))
			.flatMap((h) =>
				h.session.messages.filter((message) => message.role === "assistant" && message.stopReason === "error"),
			);
		allowAssistantErrors.clear();
		for (const h of harnesses.splice(0)) {
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			const root = findBackgroundCommandDirectory(h.sessionManager);
			if (root !== undefined && root !== "") {
				for (const job of listBackgroundCommands(root)) {
					if (!backgroundCommandFinished(job)) {
						await cancelBackgroundCommand(root, job.id);
					}
				}
			}
			h.cleanup();
		}
		for (const root of roots.splice(0)) {
			rmSync(root, { recursive: true, force: true });
		}
		assert.deepStrictEqual(failures, []);
	});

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

	async function waitForWatchStartup() {
		await expect.poll(() => vi.getTimerCount()).toBe(1);
		// FSEvents attaches asynchronously. Don't fake away the very interval that covers that race
		// before requiring the next job to arrive through the filesystem alone.
		vi.setTimerTickMode("interval");
		await until(() => vi.getTimerCount() === 0);
		vi.setTimerTickMode("manual");
	}

	it("stops recovery with no jobs directory and delivers a later job through the ancestor watch", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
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

	it.each(["rename", "delete"])("rediscovers a missing job root after ancestor %s", async (action) => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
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
		// Reattachment gets just one guard. The new job must then arrive with intervals frozen.
		await waitForWatchStartup();
		h.setResponses([fauxAssistantMessage("Replacement job consumed")]);
		const job = seedRunningJob(h);
		job.finish();
		await expect.poll(() => notices(h)).toMatchObject([{ details: { jobIds: [job.id] } }]);
		await h.session.waitForIdle();
	});

	it("stops polling after watch startup and only changes the footer when the running count changes", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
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
	it.skipIf(process.platform === "win32")(
		"uses effective shell settings, relative cwd, and session metadata",
		async () => {
			const h = await harness();
			// #259: keep the job running through the start boundary so explicit status acknowledges completion first.
			const release = join(h.tempDir, "release");
			const shell = join(h.tempDir, "shell");
			writeFileSync(shell, '#!/bin/sh\nexport BACKGROUND_SHELL=effective\nexec /bin/bash "$@"\n', { mode: 0o755 });
			mkdirSync(join(h.tempDir, "child"));
			h.settingsManager.setShellPath(shell);
			h.settingsManager.setShellCommandPrefix("export BACKGROUND_PREFIX=effective");
			h.setResponses([
				fauxAssistantMessage(
					fauxToolCall("background_command", {
						action: "start",
						cwd: "child",
						command:
							'pwd; printf "%s %s %s %s" "$BACKGROUND_SHELL" "$BACKGROUND_PREFIX" "$PI_SESSION_ID" "$PI_MODEL"; ' +
							`while [ ! -f ${quote(release)} ]; do sleep 0.02; done`,
					}),
					{ stopReason: "toolUse" },
				),
				async () => {
					const job = jobFrom(h);
					await finish(h, release);
					expect(readFileSync(job.logFile, "utf8")).toBe(
						`${realpathSync(join(h.tempDir, "child"))}\neffective effective ${h.sessionManager.getSessionId()} ${h.getModel().id}`,
					);
					return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id: job.id }), {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("Inspected"),
			]);
			await h.session.prompt("Start");
			expect(notices(h)).toHaveLength(0);
		},
	);
	it("captures the directory owner's reply before awaiting worker admission", async () => {
		let manager: ExtensionContext["sessionManager"] | undefined;
		let current = "";
		let directoryA = "";
		let directoryB = "";
		let switched = false;
		const owner: ExtensionFactory = (pi) => {
			pi.on("session_start", (_event, ctx) => {
				manager = ctx.sessionManager;
				directoryA = join(ctx.cwd, "A");
				directoryB = join(ctx.cwd, "B");
				mkdirSync(join(directoryA, "child"), { recursive: true });
				mkdirSync(directoryB);
				current = directoryA;
			});
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
				if (!handleResolveCwdEvent(value, manager, () => ({ cwd: current }))) {
					return;
				}
				if (!switched) {
					switched = true;
					queueMicrotask(() => {
						current = directoryB;
					});
				}
			});
		};
		const h = await harness(undefined, [owner]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "pwd", cwd: "child" }), {
				stopReason: "toolUse",
			}),
			async () => {
				const job = jobFrom(h);
				expect(current).toBe(directoryB);
				expect(job.cwd).toBe(join(directoryA, "child"));
				await until(() =>
					backgroundCommandFinished(readBackgroundCommand(backgroundCommandDirectory(h.sessionManager), job.id)),
				);
				expect(readFileSync(job.logFile, "utf8")).toBe(`${realpathSync(join(directoryA, "child"))}\n`);
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "pwd" }), {
					stopReason: "toolUse",
				});
			},
			async () => {
				const job = jobFrom(h);
				expect(job.cwd).toBe(directoryB);
				await until(() =>
					backgroundCommandFinished(readBackgroundCommand(backgroundCommandDirectory(h.sessionManager), job.id)),
				);
				expect(readFileSync(job.logFile, "utf8")).toBe(`${realpathSync(directoryB)}\n`);
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id: job.id }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Start in the owner's directory");
	});
	it.each([
		{ result: { error: "Selected directory is unavailable" }, message: "Selected directory is unavailable" },
		{ result: { cwd: "/unused", error: 42 }, message: "invalid execution directory" },
		{ result: { cwd: "relative" }, message: "invalid execution directory" },
		{ result: { cwd: "/nul\0" }, message: "invalid execution directory" },
		{ result: null, message: "invalid execution directory" },
		{ result: [], message: "invalid execution directory" },
	])("fails closed on an invalid/error directory-owner reply: $result", async ({ result, message }) => {
		let manager: ExtensionContext["sessionManager"] | undefined;
		const owner: ExtensionFactory = (pi) => {
			pi.on("session_start", (_event, ctx) => {
				manager = ctx.sessionManager;
			});
			pi.events.on("pi-change-working-dir:resolve-execution-cwd", (value) => {
				handleResolveCwdEvent(value, manager, () => result);
			});
		};
		const h = await harness(undefined, [owner]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: "pwd" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Rejected"),
		]);
		await h.session.prompt("Start");
		expect(getToolResult(h, "background_command").isError).toBe(true);
		expect(getMessageText(getToolResult(h, "background_command"))).toContain(message);
		expect(listBackgroundCommands(backgroundCommandDirectory(h.sessionManager))).toEqual([]);
	});
	// fitchmultz/pi#675: file-only loads must retain the same provenance as package-directory loads.
	async function runProvenanceCase(
		route: "tool" | "command",
		packageName: string,
		source: "directory" | "CLI file" | "direct load",
		identifiable: boolean,
	) {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-cwd-owner-")));
		roots.push(root);
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: packageName, pi: { extensions: ["./index.mjs"] } }),
		);
		const registration =
			route === "tool"
				? `pi.registerTool({
					name: "change_dir",
					label: "Change directory",
					description: "Legacy directory owner",
					parameters: { type: "object" },
					defaultActive: false,
					execute: async () => ({ content: [], details: undefined }),
				});`
				: `pi.registerCommand("cwd", { description: "Legacy directory owner", handler: async () => {} });`;
		const entry = join(root, "index.mjs");
		writeFileSync(entry, `export default (pi) => { ${registration} };`);
		let resourceLoader: ResourceLoader;
		if (source === "direct load") {
			const eventBus = createEventBus();
			const extensionsResult = await loadExtensions(["./index.mjs"], root, eventBus);
			extensionsResult.extensions.push(
				await loadExtensionFromFactory(backgroundCommand, root, eventBus, extensionsResult.runtime),
			);
			resourceLoader = createTestResourceLoader({ extensionsResult, eventBus });
		} else {
			const loader = new DefaultResourceLoader({
				cwd: root,
				agentDir: root,
				settingsManager: SettingsManager.inMemory(source === "directory" ? { packages: [root] } : {}),
				additionalExtensionPaths: source === "CLI file" ? [entry] : [],
				extensionFactories: [backgroundCommand],
			});
			await loader.reload();
			resourceLoader = loader;
		}
		expect(resourceLoader.getExtensions().errors).toEqual([]);
		const h = await harness(undefined, [], { resourceLoader });
		const { command } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Start");
		const result = getToolResult(h, "background_command");
		expect(result.isError).toBe(identifiable);
		return { h, result };
	}

	it.each([
		{ route: "tool", packageName: "pi-change-working-dir", source: "directory" },
		{ route: "command", packageName: "pi-change-working-dir", source: "directory" },
		{ route: "tool", packageName: "@fitchmultz/pi-change-working-dir", source: "directory" },
		{ route: "command", packageName: "@fitchmultz/pi-change-working-dir", source: "directory" },
		{ route: "tool", packageName: "pi-change-working-dir", source: "CLI file" },
		{ route: "command", packageName: "pi-change-working-dir", source: "CLI file" },
		{ route: "tool", packageName: "pi-change-working-dir", source: "direct load" },
	] as const)(
		"rejects silent directory-owner provenance via $route ($packageName, $source)",
		async ({ route, packageName, source }) => {
			const { h, result } = await runProvenanceCase(route, packageName, source, true);
			expect(getMessageText(result)).toContain("Update pi-change-working-dir and restart Pi");
			expect(listBackgroundCommands(backgroundCommandDirectory(h.sessionManager))).toEqual([]);
		},
	);

	it.each([
		{ route: "tool", packageName: "unrelated-extension", source: "directory" },
		{ route: "command", packageName: "unrelated-extension", source: "directory" },
	] as const)(
		"allows unrelated extension provenance via $route ($packageName, $source)",
		async ({ route, packageName, source }) => {
			const { h } = await runProvenanceCase(route, packageName, source, false);
			expect(jobFrom(h).cwd).toBe(h.tempDir);
		},
	);
	it.each([
		{ action: "status", hasJobDirectory: false },
		{ action: "cancel", hasJobDirectory: false },
		{ action: "status", hasJobDirectory: true },
	] as const)(
		"$action diagnoses a missing job record (job directory exists: $hasJobDirectory)",
		async ({ action, hasJobDirectory }) => {
			const h = await harness();
			const id = randomUUID();
			if (hasJobDirectory) {
				mkdirSync(join(backgroundCommandDirectory(h.sessionManager), id), { recursive: true });
			}
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action, id }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Noted"),
			]);
			await h.session.prompt("Look up the job");
			const result = getToolResult(h, "background_command");
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toMatch(
				hasJobDirectory
					? /ENOENT: .*job\.json/
					: /^No background job with that ID in this session\. Run status without an ID to list jobs\.$/,
			);
		},
	);
	it("lists newest first with capped pagination and activeOnly filtering", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const snapshots: { jobs: { commandPreview: string }[]; total: number; nextOffset: number | null }[] = [];
		h.setResponses([
			async () => {
				// Seed completed jobs during the run, not while idle delivery can wake the session.
				for (let i = 0; i < 23; i++) {
					const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
					const directory = join(root, id);
					mkdirSync(directory, { recursive: true });
					writeFileSync(
						join(directory, "job.json"),
						JSON.stringify({
							job: {
								id,
								command: `job ${i}`,
								cwd: h.tempDir,
								createdAt: new Date(i * 1000).toISOString(),
								logFile: join(directory, "output.log"),
								status: "succeeded",
								exitCode: 0,
							},
							command: `job ${i}`,
							launcherPid: process.pid,
						}),
					);
				}
				await startBackgroundCommand(root, "sleep 600", {
					command: "sleep 600",
					cwd: h.tempDir,
					env: getShellEnv(),
				});
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status" }), {
					stopReason: "toolUse",
				});
			},
			() => {
				snapshots.push(parseJobListSnapshot(getMessageText(getToolResult(h, "background_command"))));
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", offset: 20 }), {
					stopReason: "toolUse",
				});
			},
			() => {
				snapshots.push(parseJobListSnapshot(getMessageText(getToolResult(h, "background_command"))));
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", activeOnly: true }), {
					stopReason: "toolUse",
				});
			},
			() => {
				snapshots.push(parseJobListSnapshot(getMessageText(getToolResult(h, "background_command"))));
				return fauxAssistantMessage("Listed");
			},
		]);
		await h.session.prompt("List");
		expect(snapshots[0]).toMatchObject({ total: 24, nextOffset: 20 });
		expect(snapshots[0].jobs.map((job) => job.commandPreview)).toEqual([
			"sleep 600",
			...Array.from({ length: 19 }, (_, i) => `job ${22 - i}`),
		]);
		expect(snapshots[1]).toMatchObject({ total: 24, nextOffset: null });
		expect(snapshots[1].jobs.map((job) => job.commandPreview)).toEqual(["job 3", "job 2", "job 1", "job 0"]);
		expect(snapshots[2]).toMatchObject({ total: 1, nextOffset: null });
		expect(snapshots[2].jobs.map((job) => job.commandPreview)).toEqual(["sleep 600"]);
	});
	async function runAcknowledgedMonitorCase(status: "succeeded" | "unknown") {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const id = "00000000-0000-4000-8000-000000000001";
		const directory = join(root, id);
		mkdirSync(directory, { recursive: true });
		const record = join(directory, "job.json");
		const state = join(directory, "state.json");
		writeFileSync(
			record,
			JSON.stringify({
				job: {
					id,
					command: "observed job",
					cwd: h.tempDir,
					createdAt: new Date(0).toISOString(),
					logFile: join(directory, "output.log"),
					status: "running",
					pid: process.pid,
				},
				command: "observed job",
				launcherPid: process.pid,
			}),
		);
		writeFileSync(state, JSON.stringify({ status }));
		writeFileSync(join(directory, "output.log"), "");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Acknowledged"),
		]);
		await h.session.prompt("Inspect the job");
		expect(jobFrom(h).status).toBe(status);
		expect(notices(h)).toHaveLength(0);

		let runningStatus: string | undefined;
		h.session.extensionRunner.setUIContext(
			createTestUiContext({
				setStatus(key, value) {
					if (key === "background-command") {
						runningStatus = value;
					}
				},
			}),
			"rpc",
		);
		// Unknown is provisional, including after acknowledgement; a later live worker must be rediscovered.
		writeFileSync(state, JSON.stringify({ status: status === "unknown" ? "running" : "failed" }));
		const reads = vi.spyOn(fs, "readFileSync");
		syncBuiltinESMExports();
		try {
			h.setResponses([fauxAssistantMessage("Foreground finished")]);
			await h.session.prompt("Finish foreground work");
			const jobReads = reads.mock.calls.filter(([path]) => path === record || path === state);
			const observedRunningStatus = runningStatus;

			writeFileSync(state, JSON.stringify({ status: "failed", exitCode: 7 }));
			const snapshots: unknown[] = [];
			const capture = () => {
				const result = getToolResult(h, "background_command");
				expect(getMessageText(result)).toBe(JSON.stringify(result.details));
				snapshots.push(result.details);
			};
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id }), {
					stopReason: "toolUse",
				}),
				() => {
					capture();
					return fauxAssistantMessage(fauxToolCall("background_command", { action: "status" }), {
						stopReason: "toolUse",
					});
				},
				() => {
					capture();
					return fauxAssistantMessage(fauxToolCall("background_command", { action: "cancel", id }), {
						stopReason: "toolUse",
					});
				},
				() => {
					capture();
					return fauxAssistantMessage("Inspected freshly");
				},
			]);
			await h.session.prompt("Inspect and cancel the acknowledged job");
			expect(snapshots).toMatchObject([
				{ id, status: "failed", exitCode: 7 },
				{ total: 1, jobs: [{ id, status: "failed", exitCode: 7 }] },
				{ id, status: "failed", exitCode: 7 },
			]);
			expect(notices(h)).toHaveLength(0);
			return { jobReads, runningStatus: observedRunningStatus };
		} finally {
			reads.mockRestore();
			syncBuiltinESMExports();
		}
	}

	it("skips acknowledged succeeded monitor records", async () => {
		const { jobReads, runningStatus } = await runAcknowledgedMonitorCase("succeeded");
		expect(jobReads).toEqual([]);
		expect(runningStatus).toBeUndefined();
	});

	it("rediscovers acknowledged unknown monitor records", async () => {
		const { jobReads, runningStatus } = await runAcknowledgedMonitorCase("unknown");
		expect(jobReads.length).toBeGreaterThan(0);
		expect(runningStatus).toBe("BG: 1");
	});
	it("reports a job from its start until its notice is in the session", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		const release = join(h.tempDir, "release");
		const waitForRelease = `while [ ! -f ${quote(release)} ]; do sleep 0.02; done`;
		const command = `${waitForRelease}\nprintf 'background result\\n'`;
		// Sampled when the tool call ends: the job exists, and no boundary has taken the delivery lease yet.
		let atStart: { work: ReturnType<typeof listWork>; leaseHeld: boolean } | undefined;
		h.session.subscribe((event) => {
			if (event.type !== "tool_execution_end" || event.toolName !== "background_command") {
				return;
			}
			atStart = { work: listWork(h), leaseHeld: lockfile.checkSync(root, { realpath: false }) };
		});
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
		]);
		await h.session.prompt("Start");
		const item = {
			id: jobFrom(h).id,
			description: `${waitForRelease} printf 'background result\\n'`.slice(0, 160),
		};
		expect(atStart?.leaseHeld).toBe(false);
		expect(await atStart?.work).toEqual([item]);

		// Idle with the job running. Asking writes nothing.
		const journal = requireSessionFile(h.sessionManager);
		const saved = readFileSync(journal, "utf8");
		expect(h.session.isIdle).toBe(true);
		expect(await listWork(h)).toEqual([item]);
		expect(readFileSync(journal, "utf8")).toBe(saved);

		const samples: Record<string, unknown> = {};
		h.setResponses([
			async () => {
				await finish(h, release);
				// The job has finished. Its notice enters at the end of this turn.
				samples.finished = { work: await listWork(h), notices: notices(h).length };
				return fauxAssistantMessage("Foreground finished");
			},
			async () => {
				samples.delivered = { work: await listWork(h), notices: notices(h).length, idle: h.session.isIdle };
				return fauxAssistantMessage("Completion consumed");
			},
		]);
		await h.session.prompt("Continue");
		expect(samples).toEqual({
			finished: { work: [item], notices: 0 },
			delivered: { work: [], notices: 1, idle: false },
		});
		expect(await listWork(h)).toEqual([]);
	});
	it("keeps a host that follows the idle rule waiting until the run a job's notice started has ended", async () => {
		const h = await harness();
		const { command, release } = held(h);
		let woken: unknown;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
			async () => {
				woken = { work: await listWork(h), notices: notices(h).length, idle: h.session.isIdle };
				return fauxAssistantMessage("Idle completion consumed");
			},
		]);
		await h.session.prompt("Start");
		expect(h.session.getLastAssistantText()).toBe("Launched");
		writeFileSync(release, "go");
		let waits = 0;
		for (;;) {
			await h.session.waitForIdle();
			const work = await h.session.getBackgroundWork();
			if (h.session.isIdle && !h.session.isSettling && work.length === 0) {
				break;
			}
			waits++;
			await delay(25);
		}
		expect(waits).toBeGreaterThan(0);
		expect(h.session.getLastAssistantText()).toBe("Idle completion consumed");
		expect(woken).toEqual({ work: [], notices: 1, idle: false });
		expect(notices(h)).toHaveLength(1);
		expect(h.faux.state.callCount).toBe(3);
	});
	it("stops reporting a job once the model has read its final status", async () => {
		const h = await harness();
		const heldJob = held(h);
		const command = `# ${"long script ".repeat(1000)}\n${heldJob.command}`;
		let receipt: Record<string, unknown> | undefined;
		let started: unknown;
		let afterStatus: unknown;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			async (context) => {
				// PIF-360: the start call already includes the script. Keep the rest of the job intact.
				started = getToolResult(h, "background_command").details;
				const text = getMessageText(context.messages.at(-1));
				receipt = parseJsonObject(text);
				expect(text).toBe(JSON.stringify(receipt));
				await finish(h, heldJob.release);
				return fauxAssistantMessage(fauxToolCall("background_command", { action: "status", id: jobFrom(h).id }), {
					stopReason: "toolUse",
				});
			},
			async () => {
				afterStatus = await listWork(h);
				return fauxAssistantMessage("Inspected");
			},
		]);
		await h.session.prompt("Start");
		expect(receipt).toMatchObject({ status: "running" });
		expect(typeof receipt?.id).toBe("string");
		expect(typeof receipt?.logFile).toBe("string");
		expect(receipt).not.toHaveProperty("command");
		expect(started).toEqual({ ...receipt, command });
		expect(jobFrom(h)).toMatchObject({ status: "failed", command });
		expect(afterStatus).toEqual([]);
		expect(notices(h)).toHaveLength(0);
	});
	// PIF-358: only a complete, visible terminal status replaces the automatic notice.
	async function codemodeHarness(extensions: ExtensionFactory[] = []) {
		const h = await harness(undefined, [createCodemodeExtension(), ...extensions]);
		h.session.setActiveToolsByName(["background_command", "codemode"]);
		return h;
	}
	it("preserves the complete start record for scripts (PIF-360)", async () => {
		const h = await codemodeHarness();
		const { command } = held(h);
		let declaredDescription: string | undefined;
		const code = `const job = JSON.parse(await tools.background_command(${JSON.stringify({ action: "start", command })})); return job.command;`;
		h.setResponses([
			(context: TranscriptContext) => {
				declaredDescription = getCurrentTools(context.messages).find(
					(tool) => tool.name === "background_command",
				)?.description;
				return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Launched"),
		]);
		await h.session.prompt("Start");
		// PIF-400: native tool declaration tells scripts to parse the JSON text result.
		expect(declaredDescription).toContain("JSON.parse(await tools.background_command(args))");
		expect(getMessageText(getToolResult(h, "codemode"))).toContain(command);
	});
	it("acknowledges just the job shown by codemode, including on resume", async () => {
		const h = await codemodeHarness();
		const { command, release } = held(h);
		const hidden = seedRunningJob(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			async () => {
				await finish(h, release);
				hidden.finish();
				const code = `await tools.background_command({action:"status", id:"${hidden.id}"});
					await show(tools.background_command({action:"status", id:"${jobFrom(h).id}"}));`;
				return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Inspect both jobs");
		const shown = jobFrom(h).id;
		const output = getMessageText(getToolResult(h, "codemode"));
		expect(output).toContain(shown);
		expect(output).toContain("background result");
		expect(output).not.toContain(hidden.id);
		expect(notices(h)).toMatchObject([{ details: { jobIds: [hidden.id] } }]);
		const restored = new BackgroundCommandReceipts(SessionManager.open(requireSessionFile(h.sessionManager)));
		expect(restored.seen.has(shown)).toBe(true);
	});
	it.each([
		["verbatim", "return result", false],
		["reformatted", "return JSON.stringify(JSON.parse(result), null, 2)", true],
		["partial", "return result.slice(0, -1)", true],
		["transformed", "return result.replace('failed', 'succeeded')", true],
		["throwing", "text(result); throw new Error('failed script')", true],
		["truncated", "return result", true],
		["redacted", "return result", true],
		["nested replacement", "return result", true],
	] as const)("handles %s codemode output after a terminal cancel", async (mode, script, notify) => {
		const h = await codemodeHarness([
			(pi) => {
				pi.on("tool_result", (event) => {
					if (mode === "redacted" && event.toolName === "codemode") {
						return { content: [{ type: "text", text: "redacted" }] };
					}
					if (mode === "nested replacement" && event.toolName === "background_command") {
						return { content: [{ type: "text", text: "replaced" }] };
					}
				});
			},
		]);
		const job = seedRunningJob(h);
		const options = mode === "truncated" ? '// @options: {"max_output_tokens": 30}\n' : "";
		const code = `${options}const result = await tools.background_command({action:"cancel", id:"${job.id}"}); ${script}`;
		h.setResponses([
			() => {
				job.finish();
				return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Cancel");
		const result = getToolResult(h, "codemode");
		expect(result.isError).toBe(mode === "throwing");
		expect(result.nestedCalls?.calls[0]?.status).toBe("ok");
		expect(notices(h)).toHaveLength(notify ? 1 : 0);
	});
	it("keeps the notice when codemode fabricates a terminal status from a running job", async () => {
		const h = await codemodeHarness();
		const job = seedRunningJob(h);
		h.session.subscribe((event) => {
			if (event.type === "tool_execution_end" && event.toolName === "background_command") {
				job.finish();
			}
		});
		const code = `const reply = await tools.background_command({action:"status", id:"${job.id}"});
			return reply.replace('"running"', '"succeeded"');`;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Inspected"),
		]);
		await h.session.prompt("Inspect");
		expect(getMessageText(getToolResult(h, "codemode"))).toContain('"succeeded"');
		expect(notices(h)).toMatchObject([{ details: { jobs: [{ id: job.id, status: "failed" }] } }]);
	});
	it.each(["tool_execution_end", "message_end"] as const)(
		"keeps the notice if a later %s handler aborts before codemode delivery",
		async (phase) => {
			let aborted = false;
			const h = await codemodeHarness([
				(pi) => {
					pi.on("tool_execution_end", (event, ctx) => {
						if (phase === "tool_execution_end" && event.toolName === "codemode") {
							aborted = true;
							ctx.abort();
						}
					});
					pi.on("message_end", ({ message }, ctx) => {
						if (phase === "message_end" && message.role === "toolResult" && message.toolName === "codemode") {
							aborted = true;
							ctx.abort();
						}
					});
				},
			]);
			const { command, release } = held(h);
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
					stopReason: "toolUse",
				}),
				async () => {
					await finish(h, release);
					const code = `return await tools.background_command({action:"status", id:"${jobFrom(h).id}"})`;
					return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
				},
				fauxAssistantMessage("Inspected"),
			]);
			await h.session.prompt("Inspect");
			expect(aborted).toBe(true);
			expect(getMessageText(getToolResult(h, "codemode"))).toContain('"exitCode":7');
			await vi.waitFor(() => expect(notices(h)).toHaveLength(1));
			const restored = SessionManager.open(requireSessionFile(h.sessionManager));
			expect(
				restored
					.getEntries()
					.some(
						(entry) =>
							entry.type === "custom_message" &&
							entry.customType === BACKGROUND_COMMAND_NOTICE &&
							typeof entry.details === "object" &&
							entry.details !== null &&
							"jobIds" in entry.details &&
							Array.isArray(entry.details.jobIds) &&
							entry.details.jobIds.length === 1 &&
							entry.details.jobIds[0] === jobFrom(h).id,
					),
			).toBe(true);
		},
	);
	it("cancels a job through its reported item, and the notice then records the outcome", async () => {
		const h = await harness();
		const { command } = held(h);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Launched"),
			fauxAssistantMessage("Cancellation consumed"),
		]);
		await h.session.prompt("Start");
		const job = jobFrom(h);
		const work = await h.session.getBackgroundWork();
		expect(work.map(({ id }) => id)).toEqual([job.id]);
		expect(work[0]?.survivesRestart).toBe(true);
		await work[0].cancel();
		const root = backgroundCommandDirectory(h.sessionManager);
		await until(() => backgroundCommandFinished(readBackgroundCommand(root, job.id)));
		expect(readBackgroundCommand(root, job.id).status).toBe("cancelled");
		await until(() => notices(h).length === 1 && h.session.isIdle);
		const notice = getMessageText(h.session.messages.findLast((message) => message.role === "custom"));
		expect(notice).toContain(`"id":"${job.id}","status":"cancelled"`);
		expect(notice).toContain('"error":"aborted"');
		expect(notice).not.toContain("Output tail:");
		expect(readFileSync(job.logFile, "utf8")).toBe("");
		expect(await listWork(h)).toEqual([]);
	});
	it("reports nothing while another process owns delivery, or after monitoring has stopped", async () => {
		const h = await harness();
		const root = backgroundCommandDirectory(h.sessionManager);
		// Another process sharing the session holds the lease before this one has a job to deliver.
		mkdirSync(dirname(root), { recursive: true });
		const releaseLease = lockfile.lockSync(root, { realpath: false });
		const job = seedRunningJob(h);
		const item = { id: listBackgroundCommands(root)[0].id, description: "seeded job" };
		try {
			expect(await listWork(h)).toEqual([]);
		} finally {
			releaseLease();
		}
		// The lease is free again: this session's monitor takes it on its next pass and sends the notice.
		expect(await listWork(h)).toEqual([item]);
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(await listWork(h)).toEqual([]);
		job.finish();
	});
	it("omits the one-shot print guidance when the host waits, and keeps it otherwise", async () => {
		const printHarness = async (hostWaits: boolean) => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-session-")));
			roots.push(root);
			const h = await createHarness({
				extensionFactories: [createBackgroundCommandExtension({ hostWaits })],
				sessionManager: SessionManager.create(root, join(root, "sessions")),
				settings: { compaction: { enabled: false }, retry: { enabled: false } },
			});
			harnesses.push(h);
			await h.session.bindExtensions({ mode: "print" });
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("background_command", { action: "start", command: held(h).command }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Launched"),
			]);
			await h.session.prompt("Start");
			const definition = h.session.getToolDefinition("background_command");
			if (!definition) {
				throw new Error("Expected background_command tool definition");
			}
			return {
				description: definition.description,
				guidelines: definition.promptGuidelines ?? [],
				result: parseJsonObject(getMessageText(getToolResult(h, "background_command"))),
			};
		};
		const plain = await printHarness(false);
		const waiting = await printHarness(true);

		expect(plain.result.guidance).toEqual(expect.stringContaining("one-shot print/JSON invocation"));
		expect(waiting.result).not.toHaveProperty("guidance");
		expect(Object.keys(waiting.result)).toEqual(Object.keys(plain.result).filter((key) => key !== "guidance"));
		expect(waiting.guidelines).toHaveLength(plain.guidelines.length - 1);
		expect(plain.guidelines).toEqual(expect.arrayContaining(waiting.guidelines));
		expect(waiting.description).toBe(plain.description);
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
