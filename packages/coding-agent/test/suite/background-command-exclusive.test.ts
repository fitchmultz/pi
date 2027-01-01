import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	BACKGROUND_COMMAND_NOTICE,
	createBackgroundCommandExtension,
} from "../../src/extensions/background-command/index.ts";
import {
	backgroundCommandDirectory,
	backgroundCommandFinished,
	readBackgroundCommand,
} from "../../src/extensions/background-command/jobs.ts";
import { BackgroundCommandWatch } from "../../src/extensions/background-command/watch.ts";
import {
	createBackgroundCommandSuite,
	notices,
	parseJsonObject,
	requireSessionFile,
	until,
	usePortableBackgroundCommandWatch,
} from "./background-command-session.test-support.ts";
import { createHarness, createTestUiContext, getMessageText } from "./harness.ts";

const backends = DARWIN_PATH_WATCH_AVAILABLE ? ["native", "portable"] : ["portable"];

describe("exclusive background command delivery", { timeout: 60_000 }, () => {
	const { roots, harnesses, held, seedRunningJob, cleanup } = createBackgroundCommandSuite();
	afterEach(cleanup);

	function savedOwner() {
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-exclusive-")));
		roots.push(directory);
		const owner = SessionManager.create(directory, join(directory, "sessions"));
		owner.appendMessage({ role: "user", content: "Save the session", timestamp: Date.now() });
		owner.appendMessage(fauxAssistantMessage("Saved"));
		return owner;
	}

	async function exclusiveHarness(sessionManager: SessionManager) {
		const h = await createHarness({
			sessionManager,
			extensionFactories: [createBackgroundCommandExtension({ hostWaits: true, sessionOwnership: "exclusive" })],
			settings: { compaction: { enabled: false }, retry: { enabled: false } },
		});
		harnesses.push(h);
		return h;
	}

	it.each(backends)("arms only for work and recovers a live job after rebind (%s)", async (backend) => {
		if (backend === "portable") {
			usePortableBackgroundCommandWatch();
		}
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const watch = vi.spyOn(BackgroundCommandWatch.prototype, "watchStorage");
		const close = vi.spyOn(BackgroundCommandWatch.prototype, "close");
		onTestFinished(() => {
			watch.mockRestore();
			close.mockRestore();
		});
		const owner = savedOwner();
		const root = backgroundCommandDirectory(owner);
		// An existing empty directory must be as cheap as a missing one.
		mkdirSync(root, { recursive: true });

		async function bind(manager: SessionManager) {
			const h = await exclusiveHarness(manager);
			const status = vi.fn<(value: string | undefined) => void>();
			await h.session.bindExtensions({
				mode: "rpc",
				uiContext: createTestUiContext({
					setStatus(key, value) {
						if (key === "background-command") {
							status(value);
						}
					},
				}),
			});
			return { h, status };
		}

		const { h, status } = await bind(owner);
		await setImmediate(); // The monitor's session_start inspection has run.
		expect(watch).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);

		const tool = h.session.agent.state.tools.find(({ name }) => name === "background_command");
		if (!tool) {
			throw new Error("Expected background_command");
		}
		const { release, command } = held(h);
		// Call the actual bound tool without a turn, tool-result event, or any SDK poll.
		const started = await tool.execute("exclusive-start", { action: "start", command });
		const { id } = parseJsonObject(getMessageText(started));
		if (typeof id !== "string") {
			throw new Error("Expected background job ID");
		}
		await until(() => status.mock.calls.some(([value]) => value === "BG: 1"));
		expect(watch).toHaveBeenCalled();
		expect(readBackgroundCommand(root, id).status).toBe("running");

		close.mockClear();
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		expect(close).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
		expect(readBackgroundCommand(root, id).status).toBe("running");
		watch.mockClear();

		const resumed = await bind(SessionManager.open(requireSessionFile(owner)));
		resumed.h.setResponses([fauxAssistantMessage("Recovered job consumed")]);
		await until(() => resumed.status.mock.calls.some(([value]) => value === "BG: 1"));
		expect(watch).toHaveBeenCalled();
		close.mockClear();
		writeFileSync(release, "go");
		await until(() => backgroundCommandFinished(readBackgroundCommand(root, id)));
		// Use the existing active-job fallback if a filesystem event was coalesced or missed.
		await vi.advanceTimersByTimeAsync(5000);
		await until(() => notices(resumed.h).length === 1 && !lockfile.checkSync(root, { realpath: false }));
		await resumed.h.session.waitForIdle();
		expect(notices(resumed.h)).toMatchObject([{ details: { jobs: [{ id, status: "failed" }] } }]);
		expect(close).toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		expect(existsSync(root)).toBe(true);
	});

	it.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("PIF-491: rechecks an acknowledged job after native re-arm", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const owner = savedOwner();
		const h = await exclusiveHarness(owner);
		const root = backgroundCommandDirectory(owner);
		const job = seedRunningJob(h);
		writeFileSync(join(root, job.id, "state.json"), JSON.stringify({ status: "unknown" }));
		owner.appendCustomMessageEntry(BACKGROUND_COMMAND_NOTICE, "Outcome unknown", true, {
			jobIds: [job.id],
			jobs: [{ id: job.id, status: "unknown" }],
		});

		const close = vi.spyOn(DarwinPathWatcher.prototype, "close");
		const sync = vi.spyOn(DarwinPathWatcher.prototype, "sync");
		onTestFinished(() => {
			sync.mockRestore();
			close.mockRestore();
		});
		sync
			.mockImplementationOnce(() => {
				throw Object.assign(new Error("Transient file descriptor exhaustion"), { code: "EMFILE" });
			})
			.mockImplementationOnce(function (this: DarwinPathWatcher, paths, entryDirectories) {
				// The state changes after the monitor's snapshot, before new vnode watches are armed.
				job.finish();
				sync.mockRestore();
				this.sync(paths, entryDirectories);
			});

		await h.session.bindExtensions({ mode: "rpc" });
		await setImmediate();
		expect(sync).toHaveBeenCalledOnce();
		expect(close).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(5000);
		expect(readBackgroundCommand(root, job.id).status).toBe("failed");
		await expect.poll(() => close.mock.calls.length).toBe(2);
		expect(vi.getTimerCount()).toBe(0);
		expect(notices(h)).toHaveLength(1);
	});
});
