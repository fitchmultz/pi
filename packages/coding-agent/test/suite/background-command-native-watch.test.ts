import { execFileSync } from "node:child_process";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DARWIN_PATH_WATCH_AVAILABLE, DarwinPathWatcher } from "@earendil-works/chord/files";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	backgroundCommandDirectory,
	backgroundCommandFinished,
	readBackgroundCommand,
} from "../../src/extensions/background-command/jobs.ts";
import { BACKGROUND_COMMAND_RUN_STATE } from "../../src/extensions/background-command/receipts.ts";
import { createBackgroundCommandSuite, notices } from "./background-command-session.test-support.ts";

const launch = fileURLToPath(new URL("../fixtures/background-command-launch.ts", import.meta.url));
const resolver = fileURLToPath(new URL("../../src/experimental/source-resolver.ts", import.meta.url));

function startExternal(root: string, cwd: string): string {
	return execFileSync(process.execPath, ["--import", resolver, launch, root, cwd, "printf external"], {
		encoding: "utf8",
		timeout: 15_000,
	}).trim();
}

describe.skipIf(!DARWIN_PATH_WATCH_AVAILABLE)("PIF-489: native background command monitoring", () => {
	const { roots, harness, seedRunningJob, cleanup } = createBackgroundCommandSuite();
	afterEach(cleanup);

	it.each([1, 8])("ignores sibling journals and output logs with %i unrelated clients", async (count) => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-scope-")));
		roots.push(directory);
		const sessions = join(directory, "sessions");
		const journal = join(sessions, "unrelated.jsonl");
		const log = join(sessions, "background-commands", "unrelated", "job", "output.log");
		mkdirSync(dirname(log), { recursive: true });
		writeFileSync(journal, "");
		writeFileSync(log, "");
		const fsWatch = vi.spyOn(fs, "watch");
		const scans = vi.spyOn(fs, "readdirSync");
		syncBuiltinESMExports();
		try {
			const clients = [];
			for (let i = 0; i <= count; i++) {
				const owner = SessionManager.create(directory, sessions);
				const root = backgroundCommandDirectory(owner);
				mkdirSync(root, { recursive: true });
				clients.push({ root, h: await harness(owner) });
				await expect.poll(() => scans.mock.calls.some(([path]) => path === root)).toBe(true);
			}
			const target = clients.pop();
			if (target === undefined) {
				throw new Error("Expected a target session");
			}
			expect(vi.getTimerCount()).toBe(0);
			scans.mockClear();
			for (let i = 0; i < 888; i++) {
				appendFileSync(journal, '{"type":"message"}\n');
				appendFileSync(log, "output\n");
			}

			// This completion is the positive control: the target must see its own external job
			// with recovery intervals frozen, while its neighbors never have to list jobs again.
			target.h.setResponses([fauxAssistantMessage("External job consumed")]);
			const id = startExternal(target.root, directory);
			await expect.poll(() => notices(target.h), { timeout: 10_000 }).toMatchObject([{ details: { jobIds: [id] } }]);
			await target.h.session.waitForIdle();
			const idleRoots = new Set(clients.map(({ root }) => root));
			expect(scans.mock.calls.filter(([path]) => typeof path === "string" && idleRoots.has(path))).toEqual([]);
			expect(
				fsWatch.mock.calls.filter(([path]) => typeof path === "string" && path.startsWith(`${directory}${sep}`)),
			).toEqual([]);
			await expect.poll(() => vi.getTimerCount()).toBe(0);
		} finally {
			scans.mockRestore();
			fsWatch.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("delivers an external job published with its storage during attachment", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-background-attach-")));
		roots.push(directory);
		const owner = SessionManager.create(directory, join(directory, "sessions"));
		const root = backgroundCommandDirectory(owner);
		let id: string | undefined;
		let storageExisted: boolean | undefined;
		vi.spyOn(DarwinPathWatcher.prototype, "sync").mockImplementationOnce(function (this: DarwinPathWatcher, ...args) {
			this.sync(...args);
			if (new Set(args[1]).has(root)) {
				storageExisted = existsSync(dirname(root));
				id = startExternal(root, directory);
			}
		});
		// Keep delivery in the journal without making a model turn during bind.
		owner.appendCustomEntry(BACKGROUND_COMMAND_RUN_STATE, true);
		const h = await harness(owner);
		await expect.poll(() => id, { timeout: 10_000 }).toBeDefined();
		expect(storageExisted).toBe(false);
		await expect.poll(() => notices(h), { timeout: 10_000 }).toMatchObject([{ details: { jobIds: [id] } }]);
		await expect.poll(() => vi.getTimerCount()).toBe(0);
	});

	it("ignores an active legacy job's output and delivers its atomic state update", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const h = await harness();
		h.setResponses([fauxAssistantMessage("Legacy job consumed")]);
		const job = seedRunningJob(h);
		const jobDirectory = dirname(job.logFile);
		const root = dirname(jobDirectory);
		const state = join(jobDirectory, "state.json");
		const fsWatch = vi.spyOn(fs, "watch");
		const sync = vi.spyOn(DarwinPathWatcher.prototype, "sync");
		syncBuiltinESMExports();
		try {
			await expect.poll(() => sync.mock.calls.some(([paths]) => new Set(paths).has(state))).toBe(true);
			expect(
				sync.mock.calls.some(
					([paths, entryDirectories]) =>
						new Set(paths).has(job.logFile) || new Set(entryDirectories).has(jobDirectory),
				),
			).toBe(false);
			for (let i = 0; i < 888; i++) {
				appendFileSync(job.logFile, "output\n");
			}
			expect(
				fsWatch.mock.calls.filter(([path]) => typeof path === "string" && path.startsWith(`${root}${sep}`)),
			).toEqual([]);
			const tmp = join(jobDirectory, ".state.tmp");
			writeFileSync(tmp, '{"status":"failed","exitCode":7}');
			fs.renameSync(tmp, state);
			await expect
				.poll(() => notices(h), { timeout: 10_000 })
				.toMatchObject([{ details: { jobs: [{ id: job.id, status: "failed" }] } }]);
			await h.session.waitForIdle();
			await expect.poll(() => vi.getTimerCount()).toBe(0);
		} finally {
			fsWatch.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("delivers a waiting completion when its delivery lease is released", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const h = await harness();
		h.setResponses([fauxAssistantMessage("Lease released")]);
		const root = backgroundCommandDirectory(h.sessionManager);
		const job = seedRunningJob(h);
		let release: (() => void) | undefined = lockfile.lockSync(root, { realpath: false });
		const acquire = vi.spyOn(lockfile, "lockSync");
		try {
			job.finish();
			await expect.poll(() => acquire.mock.calls.some(([path]) => path === root)).toBe(true);
			expect(notices(h)).toEqual([]);
			release();
			release = undefined;
			await expect.poll(() => notices(h), { timeout: 10_000 }).toMatchObject([{ details: { jobIds: [job.id] } }]);
			await h.session.waitForIdle();
			await expect.poll(() => vi.getTimerCount()).toBe(0);
		} finally {
			release?.();
		}
	});

	it("recovers and retries after an unavailable native watch", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const sync = vi.spyOn(DarwinPathWatcher.prototype, "sync").mockImplementation(() => {
			throw Object.assign(new Error("watch limit reached"), { code: "EMFILE" });
		});
		const h = await harness();
		h.setResponses([fauxAssistantMessage("Recovered external job")]);
		await expect.poll(() => vi.getTimerCount()).toBe(1);
		const root = backgroundCommandDirectory(h.sessionManager);
		const id = startExternal(root, h.tempDir);
		await expect
			.poll(() => backgroundCommandFinished(readBackgroundCommand(root, id)), { timeout: 10_000 })
			.toBe(true);
		expect(notices(h)).toEqual([]);
		sync.mockRestore();
		await vi.advanceTimersByTimeAsync(5000);
		await expect.poll(() => notices(h), { timeout: 10_000 }).toMatchObject([{ details: { jobIds: [id] } }]);
		await h.session.waitForIdle();
		await expect.poll(() => vi.getTimerCount()).toBe(0);
	});
});
