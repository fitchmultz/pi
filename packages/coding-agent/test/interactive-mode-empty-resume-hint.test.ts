import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { type SessionInfo, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { formatEmptySessionResumeHint, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { claudeSonnet45 } from "./fixtures/models.ts";

const maybeShowEmptySessionResumeHint = Reflect.get(InteractiveMode.prototype, "maybeShowEmptySessionResumeHint") as (
	this: Record<string, unknown>,
) => Promise<void>;
const cancelEmptySessionResumeHint = Reflect.get(InteractiveMode.prototype, "cancelEmptySessionResumeHint") as (
	this: Record<string, unknown>,
) => void;
const handleStartupSubmit = Reflect.get(InteractiveMode.prototype, "handleStartupSubmit") as (
	this: Record<string, unknown>,
	text: string,
) => void;
const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
	this: Record<string, unknown>,
	event: Record<string, unknown>,
) => Promise<void>;
const handleClearCommand = Reflect.get(InteractiveMode.prototype, "handleClearCommand") as (
	this: Record<string, unknown>,
) => Promise<void>;
const handleResumeSession = Reflect.get(InteractiveMode.prototype, "handleResumeSession") as (
	this: Record<string, unknown>,
	sessionPath: string,
) => Promise<{ cancelled: boolean }>;
const showSessionSelector = Reflect.get(InteractiveMode.prototype, "showSessionSelector") as (
	this: Record<string, unknown>,
) => void;
const stopInteractive = Reflect.get(InteractiveMode.prototype, "stop") as (
	this: Record<string, unknown>,
) => Promise<void>;

let tempRoot: string | undefined;

beforeAll(() => {
	initTheme("dark");
});

afterEach(() => {
	if (tempRoot) {
		rmSync(tempRoot, { recursive: true, force: true });
		tempRoot = undefined;
	}
});

function renderContainer(container: Container): string {
	return stripAnsi(container.children.flatMap((child) => child.render(160)).join("\n")).trim();
}

describe("InteractiveMode empty-session /resume hint", () => {
	test("formats singular, plural, and astral-codepoint labels cleanly", () => {
		expect(formatEmptySessionResumeHint([])).toBeUndefined();
		expect(
			formatEmptySessionResumeHint([
				{
					path: "/tmp/a.jsonl",
					id: "a",
					cwd: "/tmp",
					name: "gemini-thinking-trace",
					created: new Date(1),
					modified: new Date(2),
					messageCount: 12,
					firstMessage: "hello",
					allMessagesText: "hello",
				},
			]),
		).toBe('1 saved session in this directory (latest: "gemini-thinking-trace"). Run /resume to continue.');

		const emojiPrompt = `${"🚀".repeat(62)} launch`;
		const formatted = formatEmptySessionResumeHint([
			{
				path: "/tmp/b.jsonl",
				id: "b",
				cwd: "/tmp",
				created: new Date(1),
				modified: new Date(3),
				messageCount: 4,
				firstMessage: emojiPrompt,
				allMessagesText: emojiPrompt,
			},
			{
				path: "/tmp/a.jsonl",
				id: "a",
				cwd: "/tmp",
				created: new Date(1),
				modified: new Date(2),
				messageCount: 2,
				firstMessage: "older",
				allMessagesText: "older",
			},
		]);
		expect(formatted).toContain("2 saved sessions in this directory");
		expect(formatted).not.toContain("\uFFFD");
		expect(formatted).toMatch(/\.\.\."\)\. Run \/resume to continue\.$/);
	});

	test("renders /resume hint on empty persisted startup when directory has prior sessions", async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-resume-hint-"));
		const cwd = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		const agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const prior = SessionManager.create(cwd, sessionDir);
		prior.appendSessionInfo("maya-investigation");
		prior.appendMessage({ role: "user", content: "Check GPU residency", timestamp: 1 });

		const fresh = SessionManager.create(cwd, sessionDir);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			sessionManager: fresh,
			model: claudeSonnet45,
			thinkingLevel: "off",
		});
		// Real createAgentSession appends setup entries (model_change, thinking_level_change) before InteractiveMode.run().
		expect(fresh.getEntries().length).toBeGreaterThan(0);

		const chatContainer = new Container();
		const requestRender = vi.fn();

		try {
			await maybeShowEmptySessionResumeHint.call({
				options: {},
				sessionManager: fresh,
				session,
				isInitialized: true,
				isShuttingDown: false,
				pendingUserInputs: [],
				chatContainer,
				ui: { requestRender },
			});

			expect(requestRender).toHaveBeenCalledOnce();
			expect(renderContainer(chatContainer)).toContain(
				'1 saved session in this directory (latest: "maya-investigation"). Run /resume to continue.',
			);
		} finally {
			session.dispose();
		}
	});

	test("skips hint when startup has initial messages, --no-session, or existing entries", async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-resume-hint-skip-"));
		const cwd = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });

		const prior = SessionManager.create(cwd, sessionDir);
		prior.appendMessage({ role: "user", content: "Earlier turn", timestamp: 1 });

		const fresh = SessionManager.create(cwd, sessionDir);
		const chatContainer = new Container();
		const requestRender = vi.fn();

		// 1. CLI initialMessage provided
		await maybeShowEmptySessionResumeHint.call({
			options: { initialMessage: "Start new task" },
			sessionManager: fresh,
			session: { isStreaming: false },
			isInitialized: true,
			isShuttingDown: false,
			pendingUserInputs: [],
			chatContainer,
			ui: { requestRender },
		});
		expect(chatContainer.children).toHaveLength(0);

		// 2. --no-session (inMemory)
		await maybeShowEmptySessionResumeHint.call({
			options: {},
			sessionManager: SessionManager.inMemory(cwd),
			session: { isStreaming: false },
			isInitialized: true,
			isShuttingDown: false,
			pendingUserInputs: [],
			chatContainer,
			ui: { requestRender },
		});
		expect(chatContainer.children).toHaveLength(0);

		// 3. Resumed session already has entries
		await maybeShowEmptySessionResumeHint.call({
			options: {},
			sessionManager: prior,
			session: { isStreaming: false },
			isInitialized: true,
			isShuttingDown: false,
			pendingUserInputs: [],
			chatContainer,
			ui: { requestRender },
		});
		expect(chatContainer.children).toHaveLength(0);
		expect(requestRender).not.toHaveBeenCalled();
	});

	test("uses SessionManager.listSummaries with an AbortSignal and aborts on user input or session activity", async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-resume-hint-abort-"));
		const cwd = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });

		const fresh = SessionManager.create(cwd, sessionDir);
		const chatContainer = new Container();
		const requestRender = vi.fn();

		let capturedSignal: AbortSignal | undefined;
		let resolveSummaries: ((sessions: SessionInfo[]) => void) | undefined;
		const listSummariesSpy = vi
			.spyOn(SessionManager, "listSummaries")
			.mockImplementation((_cwd, _dir, _prog, sig) => {
				capturedSignal = sig;
				return new Promise<SessionInfo[]>((resolve) => {
					resolveSummaries = resolve;
				});
			});

		try {
			const context: Record<string, unknown> = {
				options: {},
				sessionManager: fresh,
				session: { isStreaming: false },
				isInitialized: true,
				isShuttingDown: false,
				pendingUserInputs: [],
				chatContainer,
				ui: { requestRender },
				editor: { setText: vi.fn(), getText: () => "typed input" },
				showStatus: vi.fn(),
				cancelEmptySessionResumeHint,
			};

			const pendingHint = maybeShowEmptySessionResumeHint.call(context);
			expect(listSummariesSpy).toHaveBeenCalledOnce();
			expect(capturedSignal).toBeDefined();
			expect(capturedSignal?.aborted).toBe(false);
			expect(context.emptySessionResumeHintController).toBeInstanceOf(AbortController);

			// User submits during startup -> aborts immediately.
			handleStartupSubmit.call(context, "hello");
			expect(capturedSignal?.aborted).toBe(true);
			expect(context.emptySessionResumeHintController).toBeUndefined();

			resolveSummaries?.([
				{
					path: join(sessionDir, "prior.jsonl"),
					id: "prior",
					cwd,
					name: "prior-session",
					created: new Date(1),
					modified: new Date(2),
					messageCount: 3,
					firstMessage: "earlier",
					allMessagesText: "earlier",
				},
			]);
			await pendingHint;

			expect(chatContainer.children).toHaveLength(0);
			expect(requestRender).not.toHaveBeenCalled();

			// Verify abort on /resume, /new, session switch, agent_start, message_start, and stop()
			const triggers: Array<{ name: string; run: (ctx: Record<string, unknown>) => unknown }> = [
				{
					name: "/resume",
					run: (ctx) => showSessionSelector.call(ctx),
				},
				{
					name: "/new",
					run: (ctx) => handleClearCommand.call(ctx),
				},
				{
					name: "session switch",
					run: (ctx) => handleResumeSession.call(ctx, join(sessionDir, "other.jsonl")),
				},
				{
					name: "agent_start",
					run: (ctx) => handleEvent.call(ctx, { type: "agent_start" }),
				},
				{
					name: "message_start",
					run: (ctx) =>
						handleEvent.call(ctx, {
							type: "message_start",
							message: { role: "user", content: "hi", timestamp: 1 },
						}),
				},
				{
					name: "stop",
					run: (ctx) => stopInteractive.call(ctx),
				},
			];

			for (const trigger of triggers) {
				const controller = new AbortController();
				const ctx: Record<string, unknown> = {
					emptySessionResumeHintController: controller,
					cancelEmptySessionResumeHint,
					isInitialized: true,
					chatContainer: new Container(),
					pendingTools: new Map(),
					footer: { invalidate: vi.fn(), dispose: vi.fn() },
					footerDataProvider: { dispose: vi.fn() },
					programStatus: { handleEvent: vi.fn() },
					settingsManager: {
						getFullscreenExitOutput: () => "clear",
						getShowTerminalProgress: () => false,
					},
					themeController: { disableAutoSync: vi.fn() },
					clearStatusIndicator: vi.fn(),
					clearExtensionTerminalInputListeners: vi.fn(),
					disposeActiveSelector: vi.fn(),
					stopInteractiveTui: vi.fn(async () => {}),
					unregisterSignalHandlers: vi.fn(),
					showSelector: vi.fn(),
					showStatus: vi.fn(),
					addMessageToChat: vi.fn(),
					updatePendingMessagesDisplay: vi.fn(),
					ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
					runtimeHost: {
						newSession: vi.fn(async () => ({ cancelled: true })),
						switchSession: vi.fn(async () => ({ cancelled: true })),
					},
				};
				await trigger.run(ctx);
				expect(controller.signal.aborted, `expected ${trigger.name} to abort hint controller`).toBe(true);
				expect(ctx.emptySessionResumeHintController).toBeUndefined();
			}
		} finally {
			listSummariesSpy.mockRestore();
		}
	});
});
