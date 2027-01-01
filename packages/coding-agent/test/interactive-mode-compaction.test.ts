import type { Usage } from "@earendil-works/pi-ai";
import type { Container } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { PromptOptions } from "../src/core/agent-session.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { WorkingSessionGate } from "../src/core/working-session.ts";
import { ChatContainer } from "../src/modes/interactive/components/activity.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("InteractiveMode compaction events", () => {
	test("uses the compaction cost notice setting for compaction and branch summary costs", () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const addCompactionCostNotice = Reflect.get(InteractiveMode.prototype, "addCompactionCostNotice") as (
			this: { chatContainer: Container; settingsManager: { getNotices(): { compactionCosts: boolean } } },
			notice: {
				type: "compaction_cost";
				kind: "compaction" | "branch_summary";
				usage: Usage;
			},
		) => void;

		initTheme("dark");
		const enabled = {
			chatContainer: new ChatContainer(),
			settingsManager: { getNotices: () => ({ compactionCosts: true }) },
		};
		addCompactionCostNotice.call(enabled, { type: "compaction_cost", kind: "compaction", usage });
		addCompactionCostNotice.call(enabled, {
			type: "compaction_cost",
			kind: "branch_summary",
			usage,
		});
		const output = stripAnsi(enabled.chatContainer.render(120).join("\n"));
		expect(output).toContain("Compaction: 100 tokens billed (~$0.13)");
		expect(output).toContain("Branch summary: 100 tokens billed (~$0.13)");

		const disabled = {
			chatContainer: new ChatContainer(),
			settingsManager: { getNotices: () => ({ compactionCosts: false }) },
		};
		addCompactionCostNotice.call(disabled, { type: "compaction_cost", kind: "compaction", usage });
		expect(disabled.chatContainer.children).toHaveLength(0);
	});

	test("renders each compaction cost after its summary", () => {
		const currentUsage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.04, total: 0.1 },
		};
		const previousUsage: Usage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
		};
		const entries: SessionEntry[] = [
			{
				type: "compaction",
				id: "current",
				parentId: "previous",
				timestamp: "2025-01-02T00:00:00Z",
				summary: "current summary",
				firstKeptEntryId: "kept",
				tokensBefore: 200,
				usage: currentUsage,
			},
			{
				type: "compaction",
				id: "previous",
				parentId: null,
				timestamp: "2025-01-01T00:00:00Z",
				summary: "previous summary",
				firstKeptEntryId: "kept",
				tokensBefore: 100,
				usage: previousUsage,
			},
		];
		const fakeThis = { renderSessionItems: vi.fn() };
		const renderSessionEntries = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
			this: typeof fakeThis,
			entries: SessionEntry[],
		) => void;

		renderSessionEntries.call(fakeThis, entries);

		expect(fakeThis.renderSessionItems).toHaveBeenCalledWith(
			[
				expect.objectContaining({ role: "compactionSummary", summary: "current summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: currentUsage },
				expect.objectContaining({ role: "compactionSummary", summary: "previous summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: previousUsage },
			],
			expect.any(Map),
			{},
		);
		const [items, sourceEntries] = fakeThis.renderSessionItems.mock.calls[0] as [
			unknown[],
			Map<unknown, SessionEntry>,
		];
		expect(sourceEntries.get(items[0])).toBe(entries[0]);
		expect(sourceEntries.get(items[2])).toBe(entries[1]);
	});

	test("appends the latest compaction summary and cost without clearing earlier entries", async () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const latestCompaction: SessionEntry = {
			type: "compaction",
			id: "latest",
			parentId: "previous",
			timestamp: "2025-01-02T00:00:00Z",
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 123,
			usage,
		};
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			escapeOverrides: new Map(),
			statusContainer: { clear: vi.fn() },
			chatContainer: { children: [], clear: vi.fn(), removeChild: vi.fn(), addChild: vi.fn() },
			bashComponent: undefined,
			pendingBashComponents: [],
			renderSessionEntries: vi.fn(),
			addMessageToChat: vi.fn(),
			addCompactionCostNotice: vi.fn(),
			appendCompactionToChat: Reflect.get(InteractiveMode.prototype, "appendCompactionToChat"),
			showError: vi.fn(),
			showStatus: vi.fn(),
			clearStatusIndicator: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			settingsManager: { getShowTerminalProgress: () => false },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};

		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event:
				| { type: "entry_appended"; entry: SessionEntry }
				| {
						type: "compaction_end";
						reason: "manual" | "threshold" | "overflow";
						result: { tokensBefore: number; summary: string; usage?: Usage } | undefined;
						aborted: boolean;
						willRetry: boolean;
						errorMessage?: string;
				  },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "entry_appended", entry: latestCompaction });
		expect(fakeThis.addMessageToChat).toHaveBeenCalledTimes(1);
		expect(fakeThis.flushCompactionQueue).not.toHaveBeenCalled();
		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: {
				tokensBefore: 123,
				summary: "summary",
				usage,
			},
			aborted: false,
			willRetry: false,
		});

		expect(fakeThis.chatContainer.clear).not.toHaveBeenCalled();
		expect(fakeThis.renderSessionEntries).not.toHaveBeenCalled();
		expect(fakeThis.addMessageToChat).toHaveBeenCalledTimes(1);
		expect(fakeThis.addMessageToChat).toHaveBeenCalledWith(
			expect.objectContaining({
				role: "compactionSummary",
				tokensBefore: 123,
				summary: "summary",
			}),
			{ messageId: "latest", timestamp: "2025-01-02T00:00:00Z" },
		);
		expect(fakeThis.addCompactionCostNotice).toHaveBeenCalledWith({
			type: "compaction_cost",
			kind: "compaction",
			usage,
		});
		expect(fakeThis.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
	});

	test("appends boundary compactions and subsequent custom messages without clearing earlier entries", async () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
		};
		const compactionEntry: SessionEntry = {
			type: "compaction",
			id: "rollover",
			parentId: "turn-1",
			timestamp: "2025-01-02T00:00:00Z",
			summary: "rollover summary",
			firstKeptEntryId: "rollover",
			tokensBefore: 456,
			usage,
		};
		const customEntry: SessionEntry = {
			type: "custom_message",
			id: "note-reminder",
			parentId: "rollover",
			timestamp: "2025-01-02T00:00:01Z",
			customType: "posthorse-note",
			content: "Update task note",
			display: true,
		};
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			chatContainer: { children: [], clear: vi.fn(), removeChild: vi.fn(), addChild: vi.fn() },
			bashComponent: undefined,
			pendingBashComponents: [],
			addMessageToChat: vi.fn(),
			addCompactionCostNotice: vi.fn(),
			appendCompactionToChat: Reflect.get(InteractiveMode.prototype, "appendCompactionToChat"),
			ui: { requestRender: vi.fn() },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "entry_appended"; entry: SessionEntry },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "entry_appended", entry: compactionEntry });
		await handleEvent.call(fakeThis, { type: "entry_appended", entry: customEntry });

		expect(fakeThis.chatContainer.clear).not.toHaveBeenCalled();
		expect(fakeThis.addMessageToChat).toHaveBeenCalledTimes(2);
		expect(fakeThis.addMessageToChat).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				role: "compactionSummary",
				tokensBefore: 456,
				summary: "rollover summary",
			}),
			{ messageId: "rollover", timestamp: "2025-01-02T00:00:00Z" },
		);
		expect(fakeThis.addMessageToChat).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				role: "custom",
				customType: "posthorse-note",
				content: "Update task note",
			}),
		);
		expect(fakeThis.addCompactionCostNotice).toHaveBeenCalledWith({
			type: "compaction_cost",
			kind: "compaction",
			usage,
		});
	});

	test("updates the working state when the same agent run resumes after compaction", async () => {
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			activeStatusIndicator: undefined,
			workingVisible: true,
			showWorkingStatusIndicator: vi.fn(),
			clearStatusIndicator: vi.fn(),
			settingsManager: { getShowTerminalProgress: () => true },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "turn_start" },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.ui.terminal.setProgress).toHaveBeenCalledWith(true);
		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).not.toHaveBeenCalled();
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(1);

		fakeThis.workingVisible = false;
		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(2);
	});

	// Regression test for #9340.
	test("routes interactive response aborts through AgentSession", () => {
		const abort = vi.fn(async () => {});
		const ui = {
			clearAllQueues: () => ({ steering: [], followUp: [] }),
			editorSubmissions: new Set(),
			updatePendingMessagesDisplay: vi.fn(),
			session: { abort },
		};
		const restoreQueuedMessagesToEditor = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
			this: typeof ui,
			options?: { abort?: boolean },
		) => number;

		restoreQueuedMessagesToEditor.call(ui, { abort: true });

		expect(abort).toHaveBeenCalledOnce();
	});

	test("user-scoped queue clear and abort reclaim only human drafts while retaining nonhuman entries (PIF-494)", () => {
		const humanSteer = { text: "human steer", mode: "steer" as const, origin: { kind: "human" as const } };
		const agentSteer = {
			text: "agent report",
			mode: "steer" as const,
			origin: { kind: "agent" as const, name: "reviewer" },
		};
		const legacyFollowUp = {
			text: "legacy follow-up",
			mode: "followUp" as const,
			origin: { kind: "unknown" as const },
		};
		const returnedHuman = { text: "in-flight human", origin: { kind: "human" as const } };
		const returnedExt = { text: "in-flight ext", origin: { kind: "extension" as const } };

		const clearQueue = vi.fn();
		const prependPromptsToEditor = vi.fn();
		const abort = vi.fn(async (reclaim?: (returned: Array<{ text: string; origin?: { kind: string } }>) => void) => {
			reclaim?.([returnedHuman, returnedExt]);
		});

		const ui = {
			compactionQueuedMessages: [humanSteer, agentSteer, legacyFollowUp],
			editorSubmissions: new Set(),
			getAllQueuedMessages: Reflect.get(InteractiveMode.prototype, "getAllQueuedMessages"),
			clearAllQueues: Reflect.get(InteractiveMode.prototype, "clearAllQueues"),
			prependPromptsToEditor,
			updatePendingMessagesDisplay: vi.fn(),
			session: {
				getQueuedUserPrompts: () => ({
					steering: [
						{ text: "queued human", origin: { kind: "human" as const } },
						{ text: "queued agent", origin: { kind: "agent" as const, name: "worker" } },
					],
					followUp: [{ text: "queued client", origin: { kind: "client" as const } }],
				}),
				clearQueue,
				abort,
			},
		};
		const restoreQueuedMessagesToEditor = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
			this: typeof ui,
			options?: { abort?: boolean; scope?: "all" | "user" },
		) => number;

		const restored = restoreQueuedMessagesToEditor.call(ui, { abort: true, scope: "user" });

		expect(restored).toBe(2);
		expect(clearQueue).toHaveBeenCalledWith("user");
		expect(ui.compactionQueuedMessages).toEqual([agentSteer, legacyFollowUp]);
		expect(prependPromptsToEditor).toHaveBeenNthCalledWith(1, [
			{ text: "queued human", origin: { kind: "human" } },
			humanSteer,
		]);
		expect(prependPromptsToEditor).toHaveBeenNthCalledWith(2, [returnedHuman]);
	});

	test("preserves steering behavior when flushing into an active agent run", async () => {
		const fakeThis = {
			compactionQueuedMessages: [{ text: "change direction", mode: "steer" as const }],
			session: {
				workingSessionGate: new WorkingSessionGate(),
				clearQueue: vi.fn(),
				prompt: vi.fn().mockResolvedValue(undefined),
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
			_flushCompactionQueue: Reflect.get(InteractiveMode.prototype, "_flushCompactionQueue"),
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: false });

		expect(fakeThis.session.prompt).toHaveBeenCalledWith(
			"change direction",
			expect.objectContaining({ streamingBehavior: "steer", origin: { kind: "human" } }),
		);
		expect(fakeThis.compactionQueuedMessages).toEqual([]);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("restores only unaccepted compaction prompts ahead of newer input, once, without clearing agent queues", async () => {
		const run = Promise.withResolvers<void>();
		const reachedSteer = Promise.withResolvers<void>();
		const steer = Promise.withResolvers<void>();
		const command = { text: "/record", mode: "steer" as const };
		const first = { text: "start a run", mode: "steer" as const };
		const accepted = { text: "accepted follow-up", mode: "followUp" as const };
		const rejected = { text: "rejected steer", mode: "steer" as const };
		const last = { text: "not attempted", mode: "followUp" as const };
		const incoming = { text: "arrived while flushing", mode: "followUp" as const };
		const existing = ["unrelated agent message"];
		const queued = [command, first, accepted, rejected, last];
		const slice = vi.spyOn(queued, "slice");
		const context = {
			compactionQueuedMessages: queued,
			session: {
				prompt: vi.fn((text: string, options?: PromptOptions) => {
					if (text === command.text) return Promise.resolve();
					options?.preflightResult?.("started");
					return run.promise;
				}),
				steer: vi.fn(() => {
					reachedSteer.resolve();
					return steer.promise;
				}),
				followUp: vi.fn(async (text: string) => {
					existing.push(text);
				}),
				clearQueue: vi.fn(() => existing.splice(0)),
			},
			isExtensionCommand: (text: string) => text === command.text,
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		};
		const flush = Reflect.get(InteractiveMode.prototype, "_flushCompactionQueue") as (
			this: typeof context,
		) => Promise<void>;
		const flushing = flush.call(context);
		await reachedSteer.promise;
		const copiesBeforeFailure = slice.mock.calls.length;
		context.compactionQueuedMessages.push(incoming);
		run.reject(new Error("run failed after handoff"));
		steer.reject(new Error("steer failed"));
		await flushing;

		expect(copiesBeforeFailure).toBe(0);
		expect(slice).toHaveBeenCalledExactlyOnceWith(3);
		expect(context.session.prompt.mock.calls.map(([text]) => text)).toEqual([command.text, first.text]);
		expect(context.compactionQueuedMessages).toEqual([rejected, last, incoming]);
		expect(existing).toEqual(["unrelated agent message", accepted.text]);
		expect(context.showError).toHaveBeenCalledOnce();
	});
});
