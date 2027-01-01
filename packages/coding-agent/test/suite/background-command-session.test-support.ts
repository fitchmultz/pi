import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as chordFiles from "@earendil-works/chord/files";
import { onTestFinished, vi } from "vitest";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";
import backgroundCommand, { BACKGROUND_COMMAND_NOTICE } from "../../src/extensions/background-command/index.ts";
import {
	BACKGROUND_COMMAND_STATUSES,
	type BackgroundCommandJob,
	backgroundCommandDirectory,
	backgroundCommandFinished,
	cancelBackgroundCommand,
	findBackgroundCommandDirectory,
	listBackgroundCommands,
	readBackgroundCommand,
} from "../../src/extensions/background-command/jobs.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Exercise the fs.watch monitor even on an Apple Silicon Node host. */
export function usePortableBackgroundCommandWatch(): void {
	const availability = vi.spyOn(chordFiles, "DARWIN_PATH_WATCH_AVAILABLE", "get").mockReturnValue(false);
	onTestFinished(() => {
		availability.mockRestore();
	});
}

/** Polls until `condition` holds. Only the test's timeout limits the wait, so a slow machine cannot fail it early. */
export async function until(condition: () => boolean): Promise<void> {
	while (!condition()) {
		await delay(25);
	}
}

export const notices = (h: Harness): SessionEntry[] =>
	h.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message" && entry.customType === BACKGROUND_COMMAND_NOTICE);

export function requireSessionFile(manager: Pick<SessionManager, "getSessionFile">): string {
	const file = manager.getSessionFile();
	if (file === undefined) {
		throw new Error("Expected session file");
	}
	return file;
}

export function parseJsonObject(text: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function isJobStatus(value: unknown): value is BackgroundCommandJob["status"] {
	return typeof value === "string" && BACKGROUND_COMMAND_STATUSES.has(value);
}

export const jobFrom = (h: Harness): BackgroundCommandJob => {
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
export const listWork = async (h: Harness): Promise<Array<{ id: string; description: string }>> =>
	(await h.session.getBackgroundWork()).map(({ id, description }) => ({ id, description }));

export interface SeededRunningJob {
	id: string;
	logFile: string;
	finish: (finishedAt?: string) => void;
}

export interface BackgroundCommandHarnessOptions {
	settings?: HarnessOptions["settings"];
	allowAssistantErrors?: boolean;
	resourceLoader?: HarnessOptions["resourceLoader"];
}

export interface BackgroundCommandSuite {
	harnesses: Harness[];
	roots: string[];
	harness: (
		owner?: SessionManager,
		extensions?: NonNullable<HarnessOptions["extensionFactories"]>,
		options?: BackgroundCommandHarnessOptions,
	) => Promise<Harness>;
	finish: (h: Harness, release: string) => Promise<void>;
	held: (h: Harness, suffix?: string) => { release: string; command: string };
	seedRunningJob: (h: Harness) => SeededRunningJob;
	cleanup: () => Promise<void>;
}

export function createBackgroundCommandSuite(): BackgroundCommandSuite {
	const harnesses: Harness[] = [];
	const allowAssistantErrors = new Set<Harness>();
	const roots: string[] = [];

	async function harness(
		owner?: SessionManager,
		extensions: NonNullable<HarnessOptions["extensionFactories"]> = [],
		options?: BackgroundCommandHarnessOptions,
	): Promise<Harness> {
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

	async function finish(h: Harness, release: string): Promise<void> {
		writeFileSync(release, "go");
		await until(() =>
			backgroundCommandFinished(readBackgroundCommand(backgroundCommandDirectory(h.sessionManager), jobFrom(h).id)),
		);
	}

	const held = (h: Harness, suffix = ""): { release: string; command: string } => {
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
	function seedRunningJob(h: Harness): SeededRunningJob {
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

	async function cleanup(): Promise<void> {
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
	}

	return { harnesses, roots, harness, finish, held, seedRunningJob, cleanup };
}
