import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AgentSessionRuntime,
	createAgentSessionRuntime,
	SessionImportFileNotFoundError,
} from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import type { EventBus } from "../src/core/event-bus.ts";
import { type MissingSessionCwdChoice, MissingSessionCwdError } from "../src/core/session-cwd.ts";
import { exportSessionToDataFile } from "../src/core/session-export.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";

type PathCommand = "/export" | "/import";

type InteractiveModePrototype = {
	getPathCommandArgument(this: unknown, text: string, command: PathCommand): string | undefined;
	handleImportCommand(this: ImportCommandContext, text: string): Promise<void>;
	handleRuntimeReplacementError: ImportCommandContext["handleRuntimeReplacementError"];
	switchToForkedSession: unknown;
};

type ImportCommandContext = {
	clearStatusIndicator: () => void;
	runtimeHost: {
		cwd?: string;
		services?: { resourceLoader: { getEventBus?: () => EventBus | undefined } };
		importFromJsonl: (inputPath: string, cwdOverride?: string) => Promise<{ cancelled: boolean }>;
		switchSession?: AgentSessionRuntime["switchSession"];
		session?: { settingsManager: SettingsManager };
	};
	sessionManager?: SessionManager;
	createProjectTrustContext?: (cwd: string) => unknown;
	showError: (message: string) => void;
	showStatus: (message: string) => void;
	showExtensionConfirm: (title: string, message: string) => Promise<boolean>;
	handleRuntimeSessionChange: () => Promise<void>;
	renderCurrentSessionState: () => void;
	handleRuntimeReplacementError: (prefix: string, error: unknown) => Promise<{ cancelled: true }>;
	getCrashExtensionHint: () => undefined;
	recordCrash: () => false;
	stop: (output: "transcript") => Promise<never>;
	promptForMissingSessionCwd: (error: unknown) => Promise<MissingSessionCwdChoice | undefined>;
	switchToForkedSession?: unknown;
	getPathCommandArgument: (text: string, command: PathCommand) => string | undefined;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

function replacementErrorFixture() {
	return {
		handleRuntimeReplacementError: vi.fn(interactiveModePrototype.handleRuntimeReplacementError),
		getCrashExtensionHint: () => undefined,
		recordCrash: (): false => false,
		stop: async () => {
			throw new Error("unexpected fatal error");
		},
	};
}

describe("InteractiveMode /import parsing", () => {
	it("strips quotes from /import path arguments", () => {
		expect(interactiveModePrototype.getPathCommandArgument('/import "path/to/session.jsonl"', "/import")).toBe(
			"path/to/session.jsonl",
		);
		expect(
			interactiveModePrototype.getPathCommandArgument('/import "path with spaces/session.jsonl"', "/import"),
		).toBe("path with spaces/session.jsonl");
	});

	it("preserves apostrophes in unquoted /import path arguments", () => {
		expect(interactiveModePrototype.getPathCommandArgument("/import john's/session.jsonl", "/import")).toBe(
			"john's/session.jsonl",
		);
	});

	it("enforces command token boundaries", () => {
		expect(interactiveModePrototype.getPathCommandArgument("/important /tmp/session.jsonl", "/import")).toBe(
			undefined,
		);
		expect(interactiveModePrototype.getPathCommandArgument("/exporter out.html", "/export")).toBe(undefined);
		expect(interactiveModePrototype.getPathCommandArgument("/import /tmp/session.jsonl", "/import")).toBe(
			"/tmp/session.jsonl",
		);
	});

	it("passes unquoted path to runtimeHost.importFromJsonl", async () => {
		const importFromJsonl = vi.fn(async () => ({ cancelled: false }));
		const showExtensionConfirm = vi.fn(async () => true);
		const showStatus = vi.fn();
		const showError = vi.fn();

		const context: ImportCommandContext = {
			clearStatusIndicator: vi.fn(),
			runtimeHost: { importFromJsonl },
			showError,
			showStatus,
			showExtensionConfirm,
			handleRuntimeSessionChange: vi.fn(async () => {}),
			renderCurrentSessionState: vi.fn(),
			...replacementErrorFixture(),
			promptForMissingSessionCwd: vi.fn(async () => undefined),
			getPathCommandArgument: interactiveModePrototype.getPathCommandArgument,
		};

		await interactiveModePrototype.handleImportCommand.call(context, '/import "path/to/session.jsonl"');

		expect(showExtensionConfirm).toHaveBeenCalledWith(
			"Import session",
			"Replace current session with path/to/session.jsonl?",
		);
		expect(importFromJsonl).toHaveBeenCalledWith("path/to/session.jsonl");
		expect(showError).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith("Session imported from: path/to/session.jsonl");
	});

	it("passes unquoted apostrophe path to runtimeHost.importFromJsonl unchanged", async () => {
		const importFromJsonl = vi.fn(async () => ({ cancelled: false }));
		const showExtensionConfirm = vi.fn(async () => true);
		const showStatus = vi.fn();
		const showError = vi.fn();

		const context: ImportCommandContext = {
			clearStatusIndicator: vi.fn(),
			runtimeHost: { importFromJsonl },
			showError,
			showStatus,
			showExtensionConfirm,
			handleRuntimeSessionChange: vi.fn(async () => {}),
			renderCurrentSessionState: vi.fn(),
			...replacementErrorFixture(),
			promptForMissingSessionCwd: vi.fn(async () => undefined),
			getPathCommandArgument: interactiveModePrototype.getPathCommandArgument,
		};

		await interactiveModePrototype.handleImportCommand.call(context, "/import john's/session.jsonl");

		expect(importFromJsonl).toHaveBeenCalledWith("john's/session.jsonl");
		expect(showError).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith("Session imported from: john's/session.jsonl");
	});

	it("shows a non-fatal error when /import path does not exist", async () => {
		const importFromJsonl = vi.fn(async () => {
			throw new SessionImportFileNotFoundError("/tmp/missing-session.jsonl");
		});
		const showExtensionConfirm = vi.fn(async () => true);
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: ImportCommandContext = {
			clearStatusIndicator: vi.fn(),
			runtimeHost: { importFromJsonl },
			showError,
			showStatus,
			showExtensionConfirm,
			handleRuntimeSessionChange: vi.fn(async () => {}),
			renderCurrentSessionState: vi.fn(),
			...replacementErrorFixture(),
			promptForMissingSessionCwd: vi.fn(async () => undefined),
			getPathCommandArgument: interactiveModePrototype.getPathCommandArgument,
		};

		await interactiveModePrototype.handleImportCommand.call(context, "/import /tmp/missing-session.jsonl");

		expect(showError).toHaveBeenCalledWith("Failed to import session: File not found: /tmp/missing-session.jsonl");
		expect(showStatus).not.toHaveBeenCalled();
		expect(context.handleRuntimeReplacementError).not.toHaveBeenCalled();
	});

	describe("forking imported archives with a missing cwd", () => {
		const cleanupDirs: string[] = [];

		afterEach(() => {
			for (const dir of cleanupDirs.splice(0)) {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		for (const ext of [".json", ".json.gz", ".json.zst", ".jsonl.gz", ".jsonl.zst"] as const) {
			it(`forks a ${ext} archive into the current directory without leaving temp files`, async () => {
				const root = join(tmpdir(), `pi-import-fork-${Date.now()}-${Math.random().toString(36).slice(2)}`);
				const currentCwd = join(root, "current");
				const missingCwd = join(root, "deleted-project");
				const sourceSessionDir = join(root, "source-sessions");
				const targetSessionDir = join(root, "target-sessions");
				mkdirSync(currentCwd, { recursive: true });
				mkdirSync(targetSessionDir, { recursive: true });
				cleanupDirs.push(root);

				const source = SessionManager.create(missingCwd, sourceSessionDir);
				source.appendMessage({ role: "user", content: `hello from ${ext}`, timestamp: 1 });
				const archivePath = await exportSessionToDataFile(source, join(root, `archive${ext}`));

				const switchSession = vi.fn<AgentSessionRuntime["switchSession"]>(async () => ({ cancelled: false }));
				const showStatus = vi.fn();
				const context: ImportCommandContext = {
					clearStatusIndicator: vi.fn(),
					runtimeHost: {
						cwd: currentCwd,
						services: { resourceLoader: { getEventBus: () => undefined } },
						importFromJsonl: vi.fn(async () => {
							throw new MissingSessionCwdError({
								sessionFile: archivePath,
								sessionCwd: missingCwd,
								fallbackCwd: currentCwd,
							});
						}),
						switchSession,
						session: { settingsManager: SettingsManager.inMemory() },
					},
					sessionManager: SessionManager.create(currentCwd, targetSessionDir),
					createProjectTrustContext: vi.fn(),
					showError: vi.fn(),
					showStatus,
					showExtensionConfirm: vi.fn(async () => true),
					handleRuntimeSessionChange: vi.fn(async () => {}),
					renderCurrentSessionState: vi.fn(),
					...replacementErrorFixture(),
					promptForMissingSessionCwd: vi.fn(async () => "fork" as const),
					switchToForkedSession: interactiveModePrototype.switchToForkedSession,
					getPathCommandArgument: interactiveModePrototype.getPathCommandArgument,
				};

				await interactiveModePrototype.handleImportCommand.call(context, `/import ${archivePath}`);

				expect(switchSession).toHaveBeenCalledTimes(1);
				const forkPath = switchSession.mock.calls[0]![0];
				expect(existsSync(forkPath)).toBe(true);
				expect(readdirSync(targetSessionDir)).toHaveLength(1);
				const lines = readFileSync(forkPath, "utf8").trim().split("\n");
				const header = JSON.parse(lines[0]!) as { type: string; id: string; cwd: string; parentSession: string };
				expect(header).toMatchObject({ type: "session", cwd: currentCwd, parentSession: archivePath });
				expect(JSON.parse(lines[1]!)).toMatchObject({ message: { content: `hello from ${ext}` } });
				expect(showStatus).toHaveBeenCalledWith(`Forked into new session ${header.id} in ${currentCwd}`);
			});
		}

		it("completes end-to-end /import fork against a real AgentSessionRuntime with no leaked files", async () => {
			const root = join(tmpdir(), `pi-import-fork-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`);
			const currentCwd = join(root, "current");
			const missingCwd = join(root, "deleted-project");
			const sourceSessionDir = join(root, "source-sessions");
			const targetSessionDir = join(root, "target-sessions");
			mkdirSync(currentCwd, { recursive: true });
			mkdirSync(targetSessionDir, { recursive: true });
			cleanupDirs.push(root);

			const source = SessionManager.create(missingCwd, sourceSessionDir);
			source.appendMessage({ role: "user", content: "hello from zstd archive", timestamp: 1 });
			const archivePath = await exportSessionToDataFile(source, join(root, "archive.json.zst"));

			const runtime = await createAgentSessionRuntime(
				async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
					const services = await createAgentSessionServices({
						cwd,
						agentDir,
						resourceLoaderOptions: {
							noExtensions: true,
							noSkills: true,
							noPromptTemplates: true,
							noThemes: true,
						},
					});
					const created = await createAgentSessionFromServices({
						services,
						sessionManager,
						sessionStartEvent,
						model: claudeSonnet45,
					});
					return { ...created, services, diagnostics: services.diagnostics };
				},
				{
					cwd: currentCwd,
					agentDir: join(root, "agent"),
					sessionManager: SessionManager.create(currentCwd, targetSessionDir),
				},
			);
			try {
				const context: ImportCommandContext = {
					clearStatusIndicator: vi.fn(),
					runtimeHost: runtime,
					sessionManager: runtime.session.sessionManager,
					createProjectTrustContext: vi.fn(),
					showError: vi.fn(),
					showStatus: vi.fn(),
					showExtensionConfirm: vi.fn(async () => true),
					handleRuntimeSessionChange: vi.fn(async () => {}),
					renderCurrentSessionState: vi.fn(),
					...replacementErrorFixture(),
					promptForMissingSessionCwd: vi.fn(async () => "fork" as const),
					switchToForkedSession: interactiveModePrototype.switchToForkedSession,
					getPathCommandArgument: interactiveModePrototype.getPathCommandArgument,
				};

				await interactiveModePrototype.handleImportCommand.call(context, `/import ${archivePath}`);

				expect(readdirSync(targetSessionDir)).toHaveLength(1);
				expect(runtime.session.sessionManager.getCwd()).toBe(currentCwd);
				const messages = runtime.session.sessionManager.getEntries().filter((entry) => entry.type === "message");
				expect(messages).toMatchObject([{ message: { role: "user", content: "hello from zstd archive" } }]);
			} finally {
				await runtime.dispose();
			}
		});
	});
});
