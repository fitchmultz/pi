import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	Editor,
	getKeybindings,
	ScrollView,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import * as cacheStats from "../../../src/core/cache-stats.ts";
import { type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import type { Settings } from "../../../src/core/settings-manager.ts";
import { ChatContainer } from "../../../src/modes/interactive/components/activity.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { createHarness, type HarnessOptions } from "../harness.ts";
import { createTestAgentSessionRuntime } from "../ui-harness.ts";

interface WindowingInternals {
	chatContainer: ChatContainer;
	renderer: InteractiveMode["renderer"];
	transcriptScrollView: ScrollView;
	transcriptIndex: { unitOffsets: WeakMap<SessionEntry, number>; omitted: ReadonlySet<string> };
	rebuildChatFromMessages: () => void;
	defaultEditor: Editor;
	switchTuiMode: (mode: "regular" | "fullscreen") => boolean;
	showExtensionError: (path: string, error: string, stack?: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function requireDefined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`expected ${label}`);
	}
	return value;
}

function assertWindowingInternals(value: unknown): asserts value is WindowingInternals {
	if (
		!isRecord(value) ||
		!(value.chatContainer instanceof ChatContainer) ||
		!(value.renderer instanceof TuiAltScreen || value.renderer instanceof TuiMainScreen) ||
		!(value.transcriptScrollView instanceof ScrollView) ||
		!isRecord(value.transcriptIndex) ||
		!(value.transcriptIndex.unitOffsets instanceof WeakMap) ||
		!(value.transcriptIndex.omitted instanceof Set) ||
		typeof value.rebuildChatFromMessages !== "function" ||
		!(value.defaultEditor instanceof Editor) ||
		typeof value.switchTuiMode !== "function" ||
		typeof value.showExtensionError !== "function"
	) {
		throw new Error("InteractiveMode instance did not expose expected windowing internals");
	}
}

const PAGE_UP = "\x1b[5~";
const PREVIOUS_PROMPT = "\x1b[1;5A";
const OPEN_SEARCH = "\x1b[70;6u";
const SCROLL_TO_TOP = "\x1b[1;5H";
const SCROLL_TO_BOTTOM = "\x1b[1;5F";

async function harnessWith(options: HarnessOptions = {}) {
	const harness = await createHarness({
		...options,
		settings: {
			compaction: { enabled: false },
			retry: { enabled: false },
			quietStartup: true,
			...options.settings,
		},
	});
	onTestFinished(() => harness.cleanup());
	return harness;
}

function buildLongCompactedSession(cwd: string, totalTurns = 310): string {
	const sm = SessionManager.create(cwd);
	sm.appendCustomMessageEntry("old-image", [{ type: "image", mimeType: "image/jpeg", data: "YWJj" }], true);
	let keptId = "";
	for (let turn = 1; turn <= totalTurns; turn++) {
		const tag = String(turn).padStart(3, "0");
		const userId = sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: `Prompt marker ${tag}` }],
			timestamp: 1_700_000_000_000 + turn * 2,
		});
		if (turn === 140) {
			keptId = userId;
		}
		sm.appendMessage({
			...fauxAssistantMessage(`Reply marker ${tag}`),
			timestamp: 1_700_000_000_000 + turn * 2 + 1,
		});
		if (turn === 150) {
			sm.appendCompaction("Early history compacted summary", keptId, 42_000);
		}
	}
	return requireDefined(sm.getSessionFile(), "compacted session file");
}

async function openInteractiveSession(
	sessionFile: string,
	tuiMode: "fullscreen" | "regular",
	extensionFactories: HarnessOptions["extensionFactories"] = [],
	{ height = 20, ...view }: { height?: number } & Pick<Settings, "compactView" | "hideThinkingBlock" | "notices"> = {},
	beforeInit?: (harness: Awaited<ReturnType<typeof harnessWith>>) => void,
) {
	const dimensions = { width: 90, height };
	const harness = await harnessWith({
		sessionManager: SessionManager.open(sessionFile),
		extensionFactories: [
			...extensionFactories,
			(pi) => {
				pi.registerMessageRenderer("old-image", (message) => {
					const image = Array.isArray(message.content)
						? message.content.find((block) => block.type === "image")
						: undefined;
					return new Text(`Archived image: ${image ? image.data : "missing"}`, 0, 0);
				});
			},
		],
		settings: {
			tuiMode,
			...view,
			fullscreenCopyOnSelect: false,
			compaction: { enabled: false, keepRecentTokens: 1 },
		},
	});
	beforeInit?.(harness);
	const terminal = new VirtualTerminal(dimensions.width, dimensions.height);
	const mode = new InteractiveMode(createTestAgentSessionRuntime(harness), { terminal, tuiMode });
	await mode.init();
	onTestFinished(() => mode.stop("resume-hint"));
	const internals: unknown = mode;
	assertWindowingInternals(internals);
	await terminal.waitForRender(internals.renderer);
	return {
		harness,
		mode,
		terminal,
		internals,
		chatText: () => stripAnsi(internals.chatContainer.render(dimensions.width).join("\n")),
		viewportText: () => stripAnsi(terminal.getViewport().join("\n")),
	};
}

describe("fullscreen progressive transcript hydration", () => {
	test.each([2, 20, 73])("starts with one terminal page of entries at height %i", async (height) => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage(fauxAssistantMessage("start"));
		for (let i = 1; i <= 120; i++) {
			sm.appendCustomMessageEntry("card", `card ${i}`, true);
		}
		let cards = 0;
		const { harness, internals, terminal, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					pi.registerMessageRenderer("card", (message) => {
						cards++;
						return new Text(
							typeof message.content === "string" ? message.content : JSON.stringify(message.content),
							0,
							0,
						);
					});
				},
			],
			{ height },
		);
		// The harness can append a settings entry after the last card on resume.
		const page = harness.session.sessionManager.getBranch().slice(-height);
		expect(cards).toBe(page.filter((entry) => entry.type === "custom_message").length);
		expect(chatText()).toContain("card 120");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(cards).toBe(120);
		expect(chatText()).toMatch(/\bcard 1\b/);
	});

	test.each([false, true, "hybrid"] as const)("pages cards between matching cache warms (%s)", async (compactView) => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const reply = fauxAssistantMessage("earlier reply");
		sm.appendMessage(reply);
		const warm = () => sm.appendUsage("cache_warm", reply.provider, reply.model, reply.usage, "same");
		warm();
		for (let i = 1; i <= 120; i++) {
			sm.appendCustomEntry("progress", i);
			sm.appendCustomMessageEntry("context-only", "hidden", false);
		}
		warm();
		const rendered: string[] = [];
		const { terminal, viewportText, chatText, internals } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					pi.registerEntryRenderer<number>("progress", ({ id, data }) => {
						rendered.push(id);
						return new Text(`progress ${data ?? ""}`, 0, 0);
					});
				},
			],
			{ compactView, notices: { cacheWarming: true } },
		);
		expect(viewportText()).toContain(compactView === true ? "Activity" : "progress 120");
		expect(rendered.length).toBeLessThanOrEqual(20);
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		if (compactView === true) {
			internals.chatContainer.setExpanded(true);
		}
		expect(chatText()).toContain("earlier reply");
		expect(chatText().match(/Cache warmed \(same\)/g)).toHaveLength(2);
		expect(rendered).toHaveLength(120);
		expect(new Set(rendered).size).toBe(120);
	});

	test.each(["resume", "backfill"])("keeps one warm total across unrendered extension state on %s", async (phase) => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const reply = fauxAssistantMessage("earlier reply");
		sm.appendMessage(reply);
		const usage = { ...reply.usage, cost: { ...reply.usage.cost, total: 0.01 } };
		const state = () => {
			for (let i = 0; i < 80; i++) {
				sm.appendCustomEntry("unregistered", i);
			}
		};
		sm.appendUsage("cache_warm", reply.provider, reply.model, usage, "same");
		state();
		sm.appendUsage("cache_warm", reply.provider, reply.model, usage, "same");
		state();
		if (phase === "backfill") {
			sm.appendMessage(fauxAssistantMessage("short reply"));
			state();
		} else {
			sm.appendMessage(fauxAssistantMessage("tall reply\n\n".repeat(30)));
		}
		const { chatText, internals, terminal } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[],
			{
				notices: { cacheWarming: true },
			},
		);
		expect(chatText()).not.toContain("earlier reply");
		expect(chatText()).toContain("Cache warmed (same): $0.020");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).toContain("earlier reply");
		expect(chatText().match(/Cache warmed/g)).toHaveLength(1);
		expect(chatText()).toContain("Cache warmed (same): $0.020");
	});

	async function setupEmptyCardsCacheWarms(phase: "backfill" | "scroll") {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const reply = fauxAssistantMessage("earlier reply");
		sm.appendMessage(reply);
		const usage = { ...reply.usage, cost: { ...reply.usage.cost, total: 0.01 } };
		for (let i = 0; i < 3; i++) {
			sm.appendUsage("cache_warm", reply.provider, reply.model, usage, "same");
			if (i < 2) {
				for (let j = 0; j < 60; j++) {
					sm.appendCustomEntry("conditional", j);
				}
			}
		}
		if (phase === "scroll") {
			sm.appendMessage(fauxAssistantMessage("later reply\n\n".repeat(30)));
		}
		const rendered: string[] = [];
		const opened = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					pi.registerEntryRenderer("conditional", ({ id }) => {
						rendered.push(id);
						return;
					});
				},
			],
			{ notices: { cacheWarming: true } },
		);
		return { ...opened, rendered };
	}

	test("joins matching cache warms across empty cards on backfill", async () => {
		const { chatText, rendered } = await setupEmptyCardsCacheWarms("backfill");
		expect(chatText()).toContain("Cache warmed (same): $0.030");
		expect(chatText().match(/Cache warmed/g)).toHaveLength(1);
		expect(rendered).toHaveLength(120);
		expect(new Set(rendered).size).toBe(120);
	});

	test("joins matching cache warms across empty cards on scroll", async () => {
		const { internals, terminal, chatText, rendered } = await setupEmptyCardsCacheWarms("scroll");
		expect(chatText()).toContain("Cache warmed (same): $0.010");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).toContain("Cache warmed (same): $0.030");
		expect(chatText().match(/Cache warmed/g)).toHaveLength(1);
		expect(rendered).toHaveLength(120);
		expect(new Set(rendered).size).toBe(120);
	});

	test("fills a sparse page without replaying its existing cards", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "older visible prompt", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("older reply"));
		sm.appendCustomMessageEntry("card", "last visible card", true);
		sm.appendMessage(fauxAssistantMessage("latest visible reply"));
		for (let i = 0; i < 19; i++) {
			sm.appendCustomEntry("invisible", { i });
		}
		for (let i = 0; i < 60; i++) {
			sm.appendCustomMessageEntry("context-only", `hidden ${i}`, false);
		}
		for (let i = 0; i < 60; i++) {
			sm.appendCustomEntry("conditional", i);
		}
		let cards = 0;
		let scansBeforeCard = 0;
		const misses = vi.spyOn(cacheStats, "collectCacheMisses");
		onTestFinished(() => misses.mockRestore());
		const { viewportText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					pi.registerEntryRenderer("conditional", () => undefined);
					pi.registerMessageRenderer("card", () => {
						scansBeforeCard = misses.mock.calls.length;
						cards++;
						return new Text("last visible card", 0, 0);
					});
				},
			],
			{ notices: { cacheMisses: true } },
		);
		expect(viewportText()).toContain("older visible prompt");
		expect(viewportText()).toContain("older reply");
		expect(viewportText()).toContain("last visible card");
		expect(viewportText()).toContain("latest visible reply");
		expect(viewportText()).not.toContain("hidden");
		expect(cards).toBe(1);
		expect(scansBeforeCard).toBe(0);
		expect(misses).toHaveBeenCalledTimes(1);
	});

	test("indexes deferred parallel calls and discarded retries without reading historical payloads", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const text = "archived reply ".repeat(400);
		sm.appendMessage(fauxAssistantMessage(text));
		const calls = ["first", "last", "failed"].map((id) => fauxToolCall("bash", { command: `echo ${id}` }, { id }));
		const result = (id: string) =>
			sm.appendMessage({
				role: "toolResult",
				toolName: "bash",
				toolCallId: id,
				content: [{ type: "text", text: `${id} output` }],
				isError: false,
				timestamp: 1,
			});
		sm.appendMessage(fauxAssistantMessage([{ type: "text", text }, ...calls.slice(0, 2)], { stopReason: "toolUse" }));
		const first = result("first");
		sm.appendCustomEntry("progress", "between results");
		const last = result("last");
		const failed = sm.appendMessage(
			fauxAssistantMessage([{ type: "text", text }, calls[2]], { stopReason: "error" }),
		);
		const discarded = result("failed");
		sm.appendContextEdit(failed, null);
		sm.appendContextEdit(discarded, null);
		sm.appendCompaction("summary", null, 100);
		for (let i = 0; i < 50; i++) {
			sm.appendMessage(fauxAssistantMessage(`recent ${i}`));
		}
		const file = requireDefined(sm.getSessionFile(), "session file");
		// Every deferred content read opens its journal line and replaces the getter with a data property.
		const deferred = (entries: SessionEntry[]) =>
			entries.filter((e) => {
				if (e.type !== "message" || e.message.role !== "assistant") {
					return false;
				}
				const descriptor = Object.getOwnPropertyDescriptor(e.message, "content");
				return (
					descriptor !== undefined &&
					Object.entries(descriptor).some(([key, value]) => key === "get" && typeof value === "function")
				);
			});
		const { harness, internals, terminal, chatText } = await openInteractiveSession(file, "fullscreen");
		const entries = harness.session.sessionManager.getBranch({ images: "defer" });
		const { unitOffsets, omitted } = internals.transcriptIndex;
		expect(
			unitOffsets.get(
				requireDefined(
					entries.find((e) => e.id === first),
					"first entry",
				),
			),
		).toBe(1);
		expect(
			unitOffsets.get(
				requireDefined(
					entries.find((e) => e.id === last),
					"last entry",
				),
			),
		).toBe(3);
		expect(omitted.has(failed)).toBe(true);
		expect(omitted.has(discarded)).toBe(true);
		expect(deferred(entries)).toHaveLength(3);
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(deferred(entries).map((entry) => entry.id)).toEqual([failed]);
		expect(chatText()).toContain("last output");
		expect(chatText()).not.toContain("failed output");
	});

	test("keeps a registered card at the page cut with the call and its saved result", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage(fauxAssistantMessage("earlier reply"));
		const calls = ["first", "last"].map((id) => fauxToolCall("bash", { command: `echo ${id}` }, { id }));
		sm.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "first",
			toolName: "bash",
			content: [{ type: "text", text: "first output" }],
			isError: false,
			timestamp: 1,
		});
		// tool_execution_end can journal a registered card before the last result is persisted.
		sm.appendCustomEntry("progress", "hook card");
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "last",
			toolName: "bash",
			content: [{ type: "text", text: "saved output" }],
			isError: false,
			timestamp: 1,
		});
		for (let i = 0; i < 18; i++) {
			sm.appendCustomEntry("audit", i);
		}
		const { internals, terminal, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					pi.registerEntryRenderer("progress", () => new Text("hook card\n".repeat(24), 0, 0));
				},
			],
		);
		expect(chatText()).toContain("hook card");
		expect(chatText()).toContain("first output");
		expect(chatText()).toContain("saved output");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).not.toContain("No result provided");
		expect(chatText()).toContain("saved output");
	});

	test("keeps one cache-warming total across the page cut and full hydration", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const reply = fauxAssistantMessage("earlier reply");
		sm.appendMessage(reply);
		const usage = { ...reply.usage, cost: { ...reply.usage.cost, total: 0.01 } };
		for (let i = 0; i < 50; i++) {
			sm.appendUsage("cache_warm", reply.provider, reply.model, usage, "same");
		}
		const { internals, terminal, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[],
			{
				notices: { cacheWarming: true },
			},
		);
		expect(chatText()).toContain("Cache warmed (same): $0.500");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(chatText().match(/Cache warmed/g)).toHaveLength(1);
		expect(chatText()).toContain("Cache warmed (same): $0.500");
	});

	test("empty messages and hidden thinking do not displace the last reply on resume", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage(fauxAssistantMessage("last visible reply"));
		for (let i = 0; i < 30; i++) {
			sm.appendMessage({ role: "user", content: [], timestamp: i });
			sm.appendMessage(fauxAssistantMessage([{ type: "thinking", thinking: "hidden" }]));
		}
		const { viewportText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[],
			{
				compactView: true,
				hideThinkingBlock: true,
			},
		);
		expect(viewportText()).toContain("last visible reply");
	});

	test("PEA-253 regular mode restores the whole active branch, keeping editor history and totals", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const old = sm.appendMessage({ role: "user", content: "archived prompt", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("archived reply"));
		sm.appendCompaction("first boundary", old, 100);
		sm.appendMessage({ role: "user", content: "previous prompt", timestamp: 2 });
		const fork = sm.appendMessage(fauxAssistantMessage("previous reply"));
		sm.appendCompaction("other branch", null, 200);
		sm.branch(fork);
		sm.appendCompaction("current boundary", null, 300);
		sm.appendMessage({ role: "user", content: "current prompt", timestamp: 3 });
		sm.appendMessage(fauxAssistantMessage("current reply"));

		const { internals, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"regular",
		);
		expect(chatText()).toContain("archived reply");
		expect(chatText()).toContain("previous reply");
		expect(chatText()).toContain("current reply");
		expect(chatText().match(/\[compaction\]/g)).toHaveLength(2);
		expect(chatText()).toContain("Session compacted 3 times");
		internals.rebuildChatFromMessages();
		expect(chatText()).toContain("archived prompt");
		expect(chatText().match(/\[compaction\]/g)).toHaveLength(2);
		expect(chatText()).toContain("previous prompt");
		for (const prompt of ["current prompt", "previous prompt", "archived prompt"]) {
			internals.defaultEditor.handleInput("\x1b[A");
			expect(internals.defaultEditor.getText()).toBe(prompt);
		}
	});

	test("PEA-253 switching a full regular transcript to fullscreen releases and reloads the archive", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "archived prompt", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("archived reply"));
		sm.appendCompaction("first summary", null, 100);
		sm.appendMessage(fauxAssistantMessage("middle reply"));
		sm.appendCompaction("second summary", null, 200);
		sm.appendMessage(fauxAssistantMessage("recent row\n\n".repeat(30)));
		const { internals, terminal, chatText, viewportText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"regular",
		);
		const recent = internals.chatContainer.children.at(-1);
		expect(chatText()).toContain("archived prompt");
		expect(internals.switchTuiMode("fullscreen")).toBe(true);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("recent row");
		expect(chatText()).not.toContain("archived prompt");
		expect(internals.chatContainer.children.at(-1)).toBe(recent);
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("archived prompt");
		expect(chatText().match(/archived reply/g)).toHaveLength(1);
	});

	test("PEA-253 mode switches and repeated paging preserve live diagnostics in order", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "before diagnostic", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("first reply"));
		const { harness, internals, terminal, chatText, mode } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"regular",
			[
				(pi) => {
					pi.on("turn_end", () => ({
						entries: [{ type: "compaction", summary: "rollover", firstKeptEntryId: null }],
					}));
				},
			],
		);
		internals.showExtensionError("local", "render failed", "Error: render failed\n    at example.ts:12");
		mode.showWarning("check output");
		harness.setResponses([fauxAssistantMessage("next reply"), fauxAssistantMessage("recent row\n\n".repeat(30))]);
		await harness.session.prompt("after diagnostic");
		await harness.session.prompt("last prompt");
		expect(internals.switchTuiMode("fullscreen")).toBe(true);
		await terminal.waitForRender(internals.renderer);
		for (let i = 0; i < 2; i++) {
			expect(chatText()).not.toContain("before diagnostic");
			terminal.sendInput(SCROLL_TO_TOP);
			await terminal.waitForRender(internals.renderer);
			const text = chatText();
			expect(text).toMatch(/first reply.*render failed.*at example.ts:12.*check output.*after diagnostic/s);
			expect(text.match(/render failed/g)).toHaveLength(1);
			terminal.sendInput(SCROLL_TO_BOTTOM);
			await terminal.waitForRender(internals.renderer);
		}
	});

	test("PEA-253 a failed message hook stays after the rendered message when the archive reopens", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "earlier turn", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("before hooks"));
		const { harness, internals, terminal, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					const seen = new Set<string>();
					pi.on("message_end", ({ message }) => {
						if (seen.has(message.role)) {
							return;
						}
						seen.add(message.role);
						throw new Error(`broken ${message.role} hook`);
					});
					pi.on("turn_end", () => ({
						entries: [{ type: "compaction", summary: "checkpoint", firstKeptEntryId: null }],
					}));
				},
			],
			{},
			({ session, sessionManager }) => {
				// An earlier SDK listener can move the branch tip before the UI's post-save work.
				session.subscribe((event) => {
					if (event.type !== "message_end") {
						return;
					}
					queueMicrotask(() => {
						const id = sessionManager.getLeafId();
						if (id !== null) {
							sessionManager.appendLabelChange(id, "bookmark");
						}
					});
				});
			},
		);
		harness.setResponses([
			fauxAssistantMessage("triggering reply"),
			fauxAssistantMessage("live output\n\n".repeat(30)),
		]);
		await harness.session.prompt("triggering prompt");
		await terminal.waitForRender(internals.renderer);
		const order = /triggering prompt.*broken user hook.*triggering reply.*broken assistant hook.*\[compaction\]/s;
		expect(chatText()).toMatch(order);
		await harness.session.prompt("next prompt");
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).not.toContain("triggering reply");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).toMatch(order);
	});

	test("PEA-253 a failed compaction hook stays with its saved summary through subsequent trims", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "before hook", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("original reply"));
		const { harness, internals, terminal, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					let compactions = 0;
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "checkpoint",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
					pi.on("session_compact", () => {
						if (++compactions === 1) {
							throw new Error("first hook failed");
						}
					});
				},
			],
		);
		harness.setResponses([
			fauxAssistantMessage("live row\n\n".repeat(30)),
			fauxAssistantMessage("more output\n\n".repeat(30)),
		]);
		await harness.session.compact();
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).toMatch(/original reply.*\[compaction\].*first hook failed/s);
		for (const prompt of ["second turn", "third turn"]) {
			await harness.session.prompt(prompt);
			await harness.session.compact();
			await terminal.waitForRender(internals.renderer);
			expect(chatText()).not.toContain("before hook");
			terminal.sendInput(SCROLL_TO_TOP);
			await terminal.waitForRender(internals.renderer);
			const text = chatText();
			expect(text).toMatch(/original reply.*\[compaction\].*first hook failed.*second turn/s);
			expect(text.match(/first hook failed/g)).toHaveLength(1);
			terminal.sendInput(SCROLL_TO_BOTTOM);
			await terminal.waitForRender(internals.renderer);
		}
	});

	test("PEA-253 cards appended by compaction hooks stay on the journal side of each summary", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "original question", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("original reply"));
		const { harness, internals, terminal, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					let checkpoint = 0;
					pi.registerEntryRenderer("hook", ({ data }) => new Text(String(data), 0, 0));
					pi.on("session_before_compact", ({ preparation }) => {
						pi.appendEntry("hook", `before checkpoint ${++checkpoint}`);
						return {
							compaction: {
								summary: "checkpoint",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
					pi.on("session_compact", () => {
						pi.appendEntry("hook", `after checkpoint ${checkpoint}`);
						pi.appendEntry("hook", `second card ${checkpoint}`);
					});
				},
			],
		);
		harness.setResponses([
			fauxAssistantMessage("recent row\n\n".repeat(30)),
			fauxAssistantMessage("more output\n\n".repeat(30)),
		]);
		await harness.session.compact();
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).toMatch(/before checkpoint 1.*\[compaction\].*after checkpoint 1.*second card 1/s);
		for (const prompt of ["two", "three"]) {
			await harness.session.prompt(prompt);
			await harness.session.compact();
			await terminal.waitForRender(internals.renderer);
			expect(chatText()).not.toContain("original question");
			terminal.sendInput(SCROLL_TO_TOP);
			await terminal.waitForRender(internals.renderer);
			expect(chatText().match(/after checkpoint 1/g)).toHaveLength(1);
			expect(chatText().match(/\[compaction\]/g)).toHaveLength(prompt === "two" ? 2 : 3);
			expect(chatText()).toMatch(
				/before checkpoint 1.*\[compaction\].*after checkpoint 1.*second card 1.*before checkpoint 2/s,
			);
			terminal.sendInput(SCROLL_TO_BOTTOM);
			await terminal.waitForRender(internals.renderer);
		}
	});

	test("live compaction leaves already printed regular-mode scrollback in the terminal", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "printed before compaction", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("early reply"));
		sm.appendCompaction("first summary", null, 100);
		sm.appendMessage(fauxAssistantMessage("later reply\n\n".repeat(30)));
		const { harness, internals, terminal } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"regular",
			[
				(pi) => {
					pi.on("turn_end", () => ({
						entries: [{ type: "compaction", summary: "rollover", firstKeptEntryId: null }],
					}));
				},
			],
		);
		const scrollback = () => terminal.getScrollBuffer().join("\n");
		expect(scrollback()).toContain("printed before compaction");
		expect(terminal.getViewport().join("\n")).not.toContain("printed before compaction");
		harness.setResponses([fauxAssistantMessage("next reply")]);
		await harness.session.prompt("next prompt");
		await terminal.waitForRender(internals.renderer);
		expect(scrollback().match(/\[compaction\]/g)).toHaveLength(2);
		expect(scrollback()).toContain("printed before compaction");
	});

	test("PEA-253 live rollovers keep the reader anchored and let trimmed rows mount again", async () => {
		const seed = await harnessWith();
		const sessionFile = buildLongCompactedSession(seed.tempDir);
		const { harness, internals, terminal, chatText, viewportText } = await openInteractiveSession(
			sessionFile,
			"fullscreen",
			[
				(pi) => {
					let rolledOver = false;
					pi.on("turn_end", () => {
						if (rolledOver) {
							return;
						}
						rolledOver = true;
						return { entries: [{ type: "compaction", summary: "rollover", firstKeptEntryId: null }] };
					});
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "native",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			],
		);
		harness.setResponses([
			fauxAssistantMessage("last reply"),
			fauxAssistantMessage(Array.from({ length: 40 }, (_, i) => `anchor row ${i}`).join("\n\n")),
		]);
		const { renderer } = internals;
		if (!(renderer instanceof TuiAltScreen)) {
			throw new Error("Expected fullscreen");
		}
		const selectRows = async () => {
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender(internals.renderer);
			expect(renderer.hasActiveSelection()).toBe(true);
		};
		await selectRows();
		await harness.session.prompt("last prompt");
		expect(renderer.hasActiveSelection()).toBe(true);
		expect(chatText()).not.toContain("Prompt marker 151");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).toContain("Prompt marker 001");
		expect(chatText()).toContain("Prompt marker 150");
		expect(chatText()).toContain("Prompt marker 151");
		expect(chatText().match(/\[compaction\]/g)).toHaveLength(2);

		await harness.session.prompt("next prompt");
		await terminal.waitForRender(internals.renderer);
		const retained = internals.chatContainer.children.at(-1);
		internals.transcriptScrollView.scrollToEnd();
		internals.transcriptScrollView.scrollBy(-10);
		await terminal.waitForRender(internals.renderer);
		const top = internals.transcriptScrollView.scrollTop;
		const anchor = viewportText().match(/anchor row \d+/)?.[0];
		expect(anchor).toBeDefined();
		await selectRows();
		await harness.session.compact();
		await terminal.waitForRender(internals.renderer);
		expect(renderer.hasActiveSelection()).toBe(true);
		expect(internals.transcriptScrollView.scrollTop).toBe(top);
		expect(internals.transcriptScrollView.isFollowingEnd).toBe(false);
		expect(viewportText().match(/anchor row \d+/)?.[0]).toBe(anchor);
		renderer.resetTextSelection();
		terminal.sendInput(SCROLL_TO_BOTTOM);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).not.toContain("Prompt marker");
		expect(chatText()).not.toContain("last reply");
		expect(chatText().match(/\[compaction\]/g)).toHaveLength(2);
		expect(internals.chatContainer.children.includes(requireDefined(retained, "retained child"))).toBe(true);
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("Prompt marker 001");
		expect(chatText().match(/last reply/g)).toHaveLength(1);
		expect(chatText().match(/\[compaction\]/g)).toHaveLength(3);
	});

	test("PEA-253 a short tail keeps visible turns until new output fills the viewport", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage({ role: "user", content: "still in view", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("earlier reply"));
		sm.appendCompaction("first summary", null, 100);
		const { harness, internals, terminal, viewportText, chatText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) => {
					let rolledOver = false;
					pi.on("turn_end", () => {
						if (rolledOver) {
							return;
						}
						rolledOver = true;
						return { entries: [{ type: "compaction", summary: "rollover", firstKeptEntryId: null }] };
					});
				},
			],
			{ height: 60 },
		);
		harness.setResponses([fauxAssistantMessage("current reply"), fauxAssistantMessage("more output\n\n".repeat(60))]);
		await harness.session.prompt("next");
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("still in view");
		expect(viewportText().match(/\[compaction\]/g)).toHaveLength(2);
		await harness.session.prompt("continue");
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).not.toContain("still in view");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("still in view");
	});

	async function setupViewportExpandSession() {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		for (let i = 0; i < 90; i++) {
			sm.appendMessage(fauxAssistantMessage(`older reply ${i}`));
		}
		sm.appendMessage({ role: "user", content: "visible when wide", timestamp: 1 });
		for (let i = 0; i < 220; i++) {
			sm.appendCustomEntry("conditional", i);
		}
		sm.appendCompaction("first summary", null, 100);
		sm.appendMessage(fauxAssistantMessage("wrapped reply ".repeat(380)));
		sm.appendCompaction("second summary", null, 200);
		const opened = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[
				(pi) =>
					pi.registerEntryRenderer("conditional", ({ data }) =>
						data === 201 || data === 88 ? new Text(`sparse card ${data}`, 0, 0) : undefined,
					),
			],
			{ height: 54 },
		);
		expect(opened.viewportText()).not.toContain("visible when wide");
		opened.terminal.sendInput(SCROLL_TO_TOP);
		await opened.terminal.waitForRender(opened.internals.renderer);
		expect(opened.viewportText()).toContain("older reply 0");
		return opened;
	}

	test("PEA-253 expanding the viewport during a return to live output fills older rows", async () => {
		const { terminal, viewportText, chatText, internals } = await setupViewportExpandSession();
		terminal.resize(240, 54);
		terminal.sendInput(SCROLL_TO_BOTTOM);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("visible when wide");
		expect(viewportText()).toMatch(/visible when wide.*sparse card 88.*sparse card 201/s);
		expect(chatText().match(/visible when wide/g)).toHaveLength(1);
	});

	test("PEA-253 expanding the viewport after a return to live output fills older rows", async () => {
		const { terminal, viewportText, chatText, internals } = await setupViewportExpandSession();
		terminal.sendInput(SCROLL_TO_BOTTOM);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).not.toContain("visible when wide");
		const { renderer } = internals;
		if (!(renderer instanceof TuiAltScreen)) {
			throw new Error("Expected fullscreen");
		}
		const measure = vi.spyOn(renderer, "prependScrollViewContent");
		const document = vi.spyOn(internals.transcriptScrollView, "renderDocumentLines");
		terminal.resize(240, 54);
		await terminal.waitForRender(internals.renderer);
		expect(measure).not.toHaveBeenCalled();
		// Two pages with one visible card each, then the older prompt. No scans for empty pages.
		expect(document.mock.calls.length).toBeLessThanOrEqual(3);
		expect(viewportText()).toContain("visible when wide");
		expect(viewportText()).toMatch(/visible when wide.*sparse card 88.*sparse card 201/s);
		expect(chatText().match(/visible when wide/g)).toHaveLength(1);
	});

	test.each(["resize", "invalidate"])(
		"defers mounted history on tail %s and restores it for paging and search",
		async (reason) => {
			const seed = await harnessWith();
			const sm = SessionManager.create(seed.tempDir);
			for (let i = 0; i < 100; i++) {
				sm.appendMessage({ role: "user", content: `question-${i}-marker`, timestamp: i + 1 });
				sm.appendMessage(fauxAssistantMessage(`answer-${i}-marker\n\n${"wrapped text ".repeat(10)}`));
			}
			const { terminal, internals, viewportText } = await openInteractiveSession(
				requireDefined(sm.getSessionFile(), "session file"),
				"fullscreen",
				[],
				{
					compactView: true,
				},
			);
			const { renderer, chatContainer } = internals;
			const input = async (key: string) => {
				terminal.sendInput(key);
				await terminal.waitForRender(renderer);
			};
			await input(SCROLL_TO_TOP);
			expect(viewportText()).toContain("question-0-marker");
			renderer.invalidate();
			renderer.requestRender(true);
			await terminal.waitForRender(renderer);
			expect(viewportText()).toContain("question-0-marker");
			expect(chatContainer.hasDeferredRows).toBe(false);
			await input(SCROLL_TO_BOTTOM);
			const first = chatContainer.children[0];
			const render = vi.spyOn(first, "render");
			if (reason === "resize") {
				terminal.resize(65, 20);
			} else {
				renderer.invalidate();
				renderer.requestRender();
			}
			await terminal.waitForRender(renderer);
			expect(viewportText()).toContain("answer-99-marker");
			expect(render).not.toHaveBeenCalled();
			expect(chatContainer.hasDeferredRows).toBe(true);
			await input(PAGE_UP);
			expect(viewportText()).not.toContain("answer-99-marker");
			expect(viewportText()).toMatch(/answer-9\d-marker/);
			await input(OPEN_SEARCH);
			await input("question-0-marker");
			expect(viewportText()).toContain("question-0-marker");
			expect(chatContainer.children[0]).toBe(first);
			expect(render).toHaveBeenCalled();
			expect(chatContainer.hasDeferredRows).toBe(false);
			terminal.resize(80, 20);
			await terminal.waitForRender(renderer);
			expect(viewportText()).toContain("question-0-marker");
		},
	);

	test("PEA-253 overnight history is paged, searchable and recoverable after returning to the bottom", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		for (let turn = 1; turn <= 600; turn++) {
			sm.appendMessage({ role: "user", content: `overnight-${turn}-prompt`, timestamp: turn });
			sm.appendMessage(fauxAssistantMessage(`overnight-${turn}-reply`));
			if (turn % 100 === 0) {
				sm.appendCompaction(`rollover ${turn}`, null, turn);
			}
		}
		const { terminal, internals, chatText, viewportText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
		);
		expect(chatText()).not.toContain("overnight-500-prompt");
		terminal.sendInput(PAGE_UP);
		await terminal.waitForRender(internals.renderer);
		expect(chatText()).toContain("overnight-500-prompt");
		expect(chatText()).not.toContain("overnight-1-prompt");
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("overnight-1-prompt");
		expect(chatText().match(/\[compaction\]/g)).toHaveLength(6);
		terminal.sendInput(SCROLL_TO_BOTTOM);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("overnight-600-reply");
		expect(chatText()).not.toContain("overnight-1-prompt");
		internals.rebuildChatFromMessages();
		terminal.sendInput(OPEN_SEARCH);
		await terminal.waitForRender(internals.renderer);
		terminal.sendInput("overnight-1-prompt");
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("overnight-1-prompt");
		expect(chatText().match(/overnight-\d+-prompt/g)).toHaveLength(600);
	});

	test("mounts only the recent window initially, keeps full editor history, and hydrates identically to full render", async () => {
		const seed = await harnessWith();
		const sessionFile = buildLongCompactedSession(seed.tempDir, 310);

		const regular = await openInteractiveSession(sessionFile, "regular");
		const fullRegularText = regular.chatText();
		expect(fullRegularText).toContain("Prompt marker 001");
		expect(fullRegularText).toContain("[compaction]");
		expect(fullRegularText).toContain("Prompt marker 150");
		expect(fullRegularText).toContain("Prompt marker 310");

		const fullscreen = await openInteractiveSession(sessionFile, "fullscreen");
		expect(fullscreen.internals.chatContainer.children.length).toBeLessThan(
			regular.internals.chatContainer.children.length / 2,
		);
		const initialMountedText = fullscreen.chatText();
		expect(initialMountedText).not.toContain("Archived image:");
		expect(initialMountedText).not.toContain("Prompt marker 001");
		expect(initialMountedText).not.toContain("[compaction]");
		expect(initialMountedText).not.toContain("Prompt marker 150");
		expect(initialMountedText).toContain("Prompt marker 310");
		expect(fullscreen.viewportText()).toContain("Reply marker 310");

		// Editor Up-arrow history still includes prompts from the entire branch, oldest to newest.
		fullscreen.internals.defaultEditor.handleInput("\x1b[A");
		expect(fullscreen.internals.defaultEditor.getText()).toBe("Prompt marker 310");

		// Progressive PageUp scrolling hydrates the middle chunk before the earliest chunk.
		for (let i = 0; i < 85; i++) {
			fullscreen.terminal.sendInput(PAGE_UP);
		}
		await fullscreen.terminal.waitForRender(fullscreen.internals.renderer);
		const midHydratedText = fullscreen.chatText();
		expect(midHydratedText).toContain("[compaction]");
		expect(midHydratedText).toContain("Prompt marker 150");
		expect(midHydratedText).not.toContain("Prompt marker 001");

		// Jump-to-top hydrates the remainder and matches the non-windowed transcript byte-for-byte.
		fullscreen.terminal.sendInput(SCROLL_TO_TOP);
		await fullscreen.terminal.waitForRender(fullscreen.internals.renderer);
		expect(fullscreen.viewportText()).toContain("Prompt marker 001");
		expect(fullscreen.chatText()).toContain("Archived image: YWJj");
		expect(fullscreen.chatText()).toBe(fullRegularText);
	});

	test("loads earlier prompts on backward jumps and full history on search or regular mode switch", async () => {
		const seed = await harnessWith();
		const sessionFile = buildLongCompactedSession(seed.tempDir, 310);

		const promptNav = await openInteractiveSession(sessionFile, "fullscreen");
		// Walk backward through user and assistant zones beyond the initial window.
		for (let i = 0; i < 260; i++) {
			promptNav.terminal.sendInput(PREVIOUS_PROMPT);
		}
		await promptNav.terminal.waitForRender(promptNav.internals.renderer);
		expect(promptNav.chatText()).toContain("Prompt marker 180");
		expect(promptNav.chatText()).not.toContain("Prompt marker 001");

		// Opening fullscreen transcript search materializes the full branch so earliest turns are searchable.
		const searchable = await openInteractiveSession(sessionFile, "fullscreen");
		expect(searchable.chatText()).not.toContain("Prompt marker 001");
		searchable.terminal.sendInput(OPEN_SEARCH);
		await searchable.terminal.waitForRender(searchable.internals.renderer);
		searchable.terminal.sendInput("Prompt marker 001");
		await searchable.terminal.waitForRender(searchable.internals.renderer);
		expect(searchable.viewportText()).toContain("Prompt marker 001");

		// Switching from fullscreen to regular mode also materializes the full branch.
		const switched = await openInteractiveSession(sessionFile, "fullscreen");
		expect(switched.chatText()).not.toContain("Prompt marker 001");
		expect(switched.internals.switchTuiMode("regular")).toBe(true);
		expect(switched.chatText()).toContain("Prompt marker 001");
	});

	function buildToolLoop(cwd: string, rounds = 120): string {
		const sm = SessionManager.create(cwd);
		sm.appendMessage({ role: "user", content: "Earlier prompt", timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage("Earlier reply"));
		sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Long single-turn tool loop" }],
			timestamp: 1_700_000_000_000,
		});
		// A skill invocation without a user message has no prompt marker.
		sm.appendMessage({ role: "user", content: '<skill name="test" location="test">\nbody\n</skill>', timestamp: 2 });
		// By default, create 120 tool rounds in a single user turn (> 250 entries, > 64-entry lookback),
		// with a custom entry recorded between each assistant toolCall and its toolResult.
		for (let round = 1; round <= rounds; round++) {
			const callId = `call_${round}`;
			sm.appendMessage({
				...fauxAssistantMessage([fauxToolCall("bash", { command: `echo round-${round}` }, { id: callId })], {
					stopReason: "toolUse",
				}),
				timestamp: 1_700_000_000_000 + round * 3,
			});
			sm.appendCustomEntry("mid-tool-audit", { round });
			sm.appendMessage({
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [{ type: "text", text: `output-${round}` }],
				isError: false,
				timestamp: 1_700_000_000_000 + round * 3 + 1,
			});
		}

		return requireDefined(sm.getSessionFile(), "session file");
	}

	function locate(terminal: VirtualTerminal, text: string, edge: "start" | "end" = "start"): string {
		const lines = terminal.getViewport();
		const row = lines.findIndex((line) => line.includes(text));
		if (row < 0) {
			throw new Error(`Missing ${text} in:\n${lines.join("\n")}`);
		}
		const line = lines[row];
		const col = visibleWidth(line.slice(0, line.indexOf(text))) + (edge === "start" ? 1 : visibleWidth(text));
		return `${col};${row + 1}`;
	}

	function selectText(terminal: VirtualTerminal, text: string): void {
		const start = locate(terminal, text);
		const end = locate(terminal, text, "end");
		terminal.sendInput(`\x1b[<0;${start}M`);
		terminal.sendInput(`\x1b[<32;${end}M`);
		terminal.sendInput(`\x1b[<0;${end}m`);
	}

	test("extensions can read a partial assistant selection without changing the draft or highlighting it (PMX-310)", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const excerpt = `**Begin** ${"wrapped ".repeat(12)}source.\n\n\`\`\`ts\n  const value = 42;\n\`\`\`\n\nEnd`;
		sm.appendMessage(fauxAssistantMessage(`Before. ${excerpt} after.`));
		const { harness, terminal, internals } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
		);
		const ui = harness.session.extensionRunner.getUIContext();
		const { renderer, transcriptScrollView } = internals;
		if (!(renderer instanceof TuiAltScreen)) {
			throw new Error("Expected fullscreen");
		}
		ui.setEditorText("existing draft");
		await terminal.waitForRender(renderer);
		const lines = terminal.getViewport();
		const startRow = lines.findIndex((line) => line.includes("Begin"));
		const endRow = lines.findIndex((line) => line.includes("End after."));
		expect(startRow).toBeGreaterThanOrEqual(0);
		expect(endRow).toBeGreaterThan(startRow + 1);
		const startCol = lines[startRow].indexOf("Begin");
		const endCol = lines[endRow].indexOf("End") + 3;
		const displayed = lines.slice(startRow, endRow + 1);
		displayed[0] = displayed[0].slice(startCol);
		displayed[displayed.length - 1] = requireDefined(displayed.at(-1), "last displayed line").slice(0, endCol);
		const range = { startRow, startCol, endRow, endCol };
		const expected = { displayed: displayed.map((line) => line.trimEnd()).join("\n"), source: excerpt };
		expect(ui.getTranscriptSelection?.(range)).toEqual(expected);

		// Follow the same terminal selection as the start scrolls out of view.
		const top = transcriptScrollView.scrollTop;
		terminal.resize(terminal.columns, 9);
		await terminal.waitForRender(renderer);
		const shift = transcriptScrollView.scrollTop - top;
		expect(startRow - shift).toBeLessThan(0);
		const render = vi.spyOn(internals.chatContainer, "render");
		expect(ui.getTranscriptSelection?.({ ...range, startRow: startRow - shift, endRow: endRow - shift })).toEqual(
			expected,
		);
		expect(render).not.toHaveBeenCalled();
		expect(ui.getEditorText()).toBe("existing draft");
		expect(renderer.hasActiveSelection()).toBe(false);
		expect(internals.switchTuiMode("regular")).toBe(true);
		expect(ui.getTranscriptSelection?.(range)).toBeUndefined();
	});

	test("Reply defers to overlays and leaves a remapped key alone outside transcript selections", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage(fauxAssistantMessage("Selected words"));
		const { terminal, internals, viewportText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
		);
		const { renderer, defaultEditor: editor } = internals;
		const keys = getKeybindings();
		const original = keys.getUserBindings();
		onTestFinished(() => keys.setUserBindings(original));
		keys.setUserBindings({ "app.message.reply": "r" });
		terminal.sendInput("r");
		terminal.sendInput("s");
		await terminal.waitForRender(renderer);
		selectText(terminal, "rs");
		terminal.sendInput("r");
		expect(editor.getText()).toBe("rsr");
		selectText(terminal, "Selected");
		const overlay = renderer.showOverlay(new Text("Custom dialog", 0, 0));
		await terminal.waitForRender(renderer);
		expect(viewportText()).not.toContain("Reply");
		terminal.sendInput("r");
		expect(editor.getText()).toBe("rsr");
		overlay.hide();
		await terminal.waitForRender(renderer);
		expect(viewportText()).toContain("Reply · R");
		terminal.sendInput("r");
		expect(editor.getText()).toBe("Replying to:\n> Selected\n\nrsr");
	});

	test("Reply quotes only the released source, preserving the draft and undoing in one step", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		const first = `測試 ${"wrapped ".repeat(12)}source`;
		sm.appendMessage(fauxAssistantMessage(`Before. ${first}\n\nLast sentence. After.`));
		const { terminal, internals, viewportText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
		);
		const { renderer, defaultEditor: editor } = internals;
		const draft = "existing text\n".repeat(12);
		terminal.sendInput(`\x1b[200~${draft}\x1b[201~`);
		await terminal.waitForRender(renderer);
		const marker = editor.getText();
		expect(marker).toContain("[paste #");
		const start = locate(terminal, "測試");
		const end = locate(terminal, "Last sentence.", "end");
		terminal.sendInput(`\x1b[<0;${start}M`);
		terminal.sendInput(`\x1b[<32;${end}M`);
		terminal.sendInput("\x1br");
		await terminal.waitForRender(renderer);
		expect(viewportText()).not.toContain("Reply");
		expect(editor.getText()).toBe(marker);
		terminal.sendInput(`\x1b[<0;${end}m`);
		await terminal.waitForRender(renderer);
		const reply = locate(terminal, "Reply");
		expect(locate(terminal, "測試")).toBe(start);
		expect(locate(terminal, "Last sentence.", "end")).toBe(end);
		terminal.sendInput(`\x1b[<0;${reply}M`);
		terminal.sendInput(`\x1b[<0;${reply}m`);
		const quote = `Replying to:\n> ${first}\n>\n> Last sentence.\n\n`;
		expect(editor.getText()).toBe(quote + marker);
		expect(editor.getExpandedText()).toBe(quote + draft);
		terminal.sendInput("\x1br");
		expect(editor.getText()).toBe(quote + marker);
		await terminal.waitForRender(renderer);
		selectText(terminal, "After.");
		terminal.sendInput("\x1br");
		expect(editor.getText()).toBe(`Replying to:\n> ${first}\n>\n> Last sentence.\n>\n> After.\n\n${marker}`);
		terminal.sendInput("\x1b[45;5u");
		expect(editor.getText()).toBe(quote + marker);
		terminal.sendInput("\x1b[45;5u");
		expect(editor.getText()).toBe(marker);
		expect(editor.getExpandedText()).toBe(draft);
	});

	test.each(["Intro\n", "Intro\n\n", "Replying to:\n> Alpha\n\nA\n"])(
		"Reply opens an independent block after %j and groups another selection there",
		async (draft) => {
			const seed = await harnessWith();
			const sm = SessionManager.create(seed.tempDir);
			sm.appendMessage(fauxAssistantMessage("Beta and Gamma"));
			const { terminal, internals, mode } = await openInteractiveSession(
				requireDefined(sm.getSessionFile(), "session file"),
				"fullscreen",
			);
			const { renderer, defaultEditor: editor } = internals;
			terminal.sendInput(`\x1b[200~${draft}\x1b[201~`);
			await terminal.waitForRender(renderer);
			selectText(terminal, "Beta");
			await terminal.waitForRender(renderer);
			const reply = locate(terminal, "Reply ·");
			terminal.sendInput(`\x1b[<0;${reply}M`);
			terminal.sendInput(`\x1b[<0;${reply}m`);
			const prefix = `${draft.trimEnd()}\n\nReplying to:\n> Beta`;
			expect(editor.getText()).toBe(`${prefix}\n\n`);
			await terminal.waitForRender(renderer);
			selectText(terminal, "Gamma");
			terminal.sendInput("\x1br");
			terminal.sendInput("B");
			const expected = `${prefix}\n>\n> Gamma\n\nB`;
			expect(editor.getText()).toBe(expected);
			terminal.sendInput("\r");
			expect(await mode.getUserInput()).toBe(expected);
		},
	);

	test.each(["Later", "Replying to:\n> Later\n\nC"])(
		"Reply preserves a suffix of %j and undoes to the open paragraph",
		async (suffix) => {
			const seed = await harnessWith();
			const sm = SessionManager.create(seed.tempDir);
			sm.appendMessage(fauxAssistantMessage("Beta and Gamma"));
			const { terminal, internals } = await openInteractiveSession(
				requireDefined(sm.getSessionFile(), "session file"),
				"fullscreen",
			);
			const { renderer, defaultEditor: editor } = internals;
			const paste = "draft".repeat(220);
			terminal.sendInput(`\x1b[200~${paste}\x1b[201~`);
			terminal.sendInput(`\x1b[200~\n\n${suffix}\x1b[201~`);
			for (const _ of suffix.split("\n")) {
				terminal.sendInput("\x1b[A");
			}
			await terminal.waitForRender(renderer);
			const before = editor.getText();
			selectText(terminal, "Beta");
			terminal.sendInput("\x1br");
			expect(editor.getCursor()).toEqual({ line: 5, col: 0 });
			terminal.sendInput("\x1b[45;5u");
			expect(editor.getCursor()).toEqual({ line: 1, col: 0 });
			expect(editor.getText()).toBe(before);
			selectText(terminal, "Beta");
			terminal.sendInput("\x1br");
			terminal.sendInput("B");
			const after = suffix === "Later" ? "\nLater" : `\n\n${suffix}`;
			expect(editor.getExpandedText()).toBe(`${paste}\n\nReplying to:\n> Beta\n\nB${after}`);
		},
	);

	test.each(["A", "A\nmore", ""])(
		"Reply moves a separator caret to the end of %j before later replies",
		async (answer) => {
			const seed = await harnessWith();
			const sm = SessionManager.create(seed.tempDir);
			sm.appendMessage(fauxAssistantMessage("Beta"));
			const { terminal, internals } = await openInteractiveSession(
				requireDefined(sm.getSessionFile(), "session file"),
				"fullscreen",
			);
			const later = "Replying to:\n> Later\n\nC";
			const body = `${answer}${answer !== "" ? "\n\n" : "\n"}${later}`;
			terminal.sendInput(`\x1b[200~Replying to:\n> Alpha\n\n${body}\x1b[201~`);
			for (const _ of body.split("\n")) {
				terminal.sendInput("\x1b[A");
			}
			await terminal.waitForRender(internals.renderer);
			expect(internals.defaultEditor.getCursor()).toEqual({ line: 2, col: 0 });
			selectText(terminal, "Beta");
			terminal.sendInput("\x1br");
			terminal.sendInput("B");
			expect(internals.defaultEditor.getText()).toBe(`Replying to:\n> Alpha\n>\n> Beta\n\n${answer}B\n\n${later}`);
		},
	);

	test("Reply appends a passage without dropping a paste edited into the previous quote", async () => {
		const seed = await harnessWith();
		const sm = SessionManager.create(seed.tempDir);
		sm.appendMessage(fauxAssistantMessage("First passage. Second passage."));
		const { terminal, internals } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
		);
		selectText(terminal, "First passage.");
		terminal.sendInput("\x1br");
		terminal.sendInput("\x1b[A");
		terminal.sendInput("\x1b[A");
		terminal.sendInput("\x05");
		const paste = "X".repeat(1001);
		terminal.sendInput(`\x1b[200~${paste}\x1b[201~`);
		await terminal.waitForRender(internals.renderer);
		const editor = internals.defaultEditor;
		expect(editor.getExpandedText()).toBe(`Replying to:\n> First passage.${paste}\n\n`);
		selectText(terminal, "Second passage.");
		terminal.sendInput("\x1br");
		expect(editor.getExpandedText()).toBe(`Replying to:\n> First passage.${paste}\n>\n> Second passage.\n\n`);
	});

	test("Reply targets old tool output while busy and leaves delivery to the editor", async () => {
		const seed = await harnessWith();
		const { harness, terminal, internals } = await openInteractiveSession(
			buildToolLoop(seed.tempDir),
			"fullscreen",
			[],
			{
				compactView: false,
				height: 32,
			},
		);
		const started = Promise.withResolvers<undefined>();
		const finish = Promise.withResolvers<undefined>();
		harness.setResponses([
			async () => {
				started.resolve(undefined);
				await finish.promise;
				return fauxAssistantMessage("finished");
			},
			fauxAssistantMessage("steered"),
		]);
		const run = harness.session.prompt("continue");
		try {
			await started.promise;
			terminal.sendInput(SCROLL_TO_TOP);
			await terminal.waitForRender(internals.renderer);
			selectText(terminal, "output-1");
			terminal.sendInput(SCROLL_TO_BOTTOM);
			await terminal.waitForRender(internals.renderer);
			terminal.sendInput("®");
			expect(internals.defaultEditor.getText()).toBe("®");
			terminal.sendInput("\x1br");
			terminal.sendInput("nice");
			const expected = "Replying to:\n> output-1\n\n®nice";
			expect(internals.defaultEditor.getText()).toBe(expected);
			expect(harness.session.getSteeringMessages()).toEqual([]);
			terminal.sendInput("\r");
			await vi.waitFor(() => expect(harness.session.getSteeringMessages()).toEqual([expected]));
			const followUp = "Replying to:\n> A much longer sentence from the report\n\ncheck again";
			terminal.sendInput(`\x1b[200~${followUp}\x1b[201~`);
			terminal.sendInput("\x1b\r");
			await vi.waitFor(() => expect(harness.session.getFollowUpMessages()).toEqual([followUp]));
			const multiple = "Replying to:\n> Alpha\n\none\n\nReplying to:\n> second excerpt\n\ntwo";
			terminal.sendInput(`\x1b[200~${multiple}\x1b[201~`);
			terminal.sendInput("\x1b\r");
			await vi.waitFor(() => expect(harness.session.getFollowUpMessages()).toEqual([followUp, multiple]));
			terminal.resize(34, 32);
			await terminal.waitForRender(internals.renderer);
			const rows = terminal.getViewport();
			expect(rows).toContainEqual(expect.stringContaining("Steering: ®nice · “output-1”"));
			expect(rows).toContainEqual(expect.stringContaining("Follow-up: check again · “A"));
			expect(rows).toContainEqual(expect.stringContaining("Follow-up: one two · “Alpha"));
			terminal.sendInput("\x1b[1;3A");
			expect(internals.defaultEditor.getText()).toBe(`${expected}\n\n${followUp}\n\n${multiple}`);
		} finally {
			finish.resolve(undefined);
			await run;
		}
	});

	async function setupClickedActivityHeading(state: "following" | "last row" | "scrolled" | "fits") {
		const seed = await harnessWith();
		const file = buildToolLoop(seed.tempDir, state === "fits" ? 1 : 120);
		if (state !== "last row") {
			SessionManager.open(file).appendMessage(fauxAssistantMessage("Final reply\nMore detail\nConclusion"));
		}
		const { terminal, internals, viewportText } = await openInteractiveSession(file, "fullscreen", [], {
			compactView: true,
			height: state === "fits" ? 40 : 20,
		});
		const { renderer, transcriptScrollView, chatContainer } = internals;
		// Mount the whole turn before returning to live output.
		terminal.sendInput(SCROLL_TO_TOP);
		await terminal.waitForRender(renderer);
		terminal.sendInput(SCROLL_TO_BOTTOM);
		await terminal.waitForRender(renderer);
		if (state === "scrolled") {
			terminal.sendInput("\x1b[<64;4;5M");
			await terminal.waitForRender(renderer);
		}
		const top = transcriptScrollView.scrollTop;
		expect(transcriptScrollView.isFollowingEnd).toBe(state !== "scrolled");
		const heading = locate(terminal, "▸ Activity");
		// Click inside the word: the one-cell arrow cannot expose accidental double-click selection.
		const target = locate(terminal, "ctivity");
		const click = async () => {
			terminal.sendInput(`\x1b[<0;${target}M`);
			terminal.sendInput(`\x1b[<0;${target}m`);
			await terminal.waitForRender(renderer);
		};
		const render = vi.spyOn(chatContainer, "render");
		const layout = vi.spyOn(transcriptScrollView, "updateLayout");
		return { terminal, transcriptScrollView, viewportText, top, heading, click, render, layout };
	}

	test.each(["following", "scrolled", "fits"] as const)(
		"PIF-423 keeps a clicked Activity heading in place (%s)",
		async (state) => {
			const { terminal, transcriptScrollView, viewportText, top, heading, click, render, layout } =
				await setupClickedActivityHeading(state);
			await click();
			expect(transcriptScrollView.scrollTop).toBe(top);
			expect(locate(terminal, "▾ Activity")).toBe(heading);
			expect(viewportText()).toContain("round-1");
			expect(transcriptScrollView.isFollowingEnd).toBe(state === "fits");
			expect(render).toHaveBeenCalledTimes(1);
			expect(layout).toHaveBeenCalledTimes(1);
			await click();
			expect(locate(terminal, "▸ Activity")).toBe(heading);
			expect(viewportText()).toContain("Final reply");
			expect(transcriptScrollView.isFollowingEnd).toBe(state !== "scrolled");
		},
	);

	test("PIF-423 keeps a clicked Activity heading in place (last row)", async () => {
		const { terminal, transcriptScrollView, top, heading, click, render, layout } =
			await setupClickedActivityHeading("last row");
		await click();
		expect(transcriptScrollView.scrollTop).toBe(top);
		expect(locate(terminal, "▾ Activity")).toBe(heading);
		expect(transcriptScrollView.isFollowingEnd).toBe(false);
		expect(render).toHaveBeenCalledTimes(1);
		expect(layout).toHaveBeenCalledTimes(1);
		await click();
		expect(locate(terminal, "▸ Activity")).toBe(heading);
		expect(transcriptScrollView.isFollowingEnd).toBe(true);
	});

	test("limits collapsed Activity backfill to a page and loads the turn in one prompt jump", async () => {
		const seed = await harnessWith();
		const height = 20;
		const sessionFile = buildToolLoop(seed.tempDir);
		const { terminal, chatText, internals } = await openInteractiveSession(sessionFile, "fullscreen", [], {
			compactView: true,
			height,
		});
		const calls = Number(chatText().match(/Activity · (\d+) calls/)?.[1]);
		// Three entries per round, rounded up at each page boundary to keep calls with their results.
		expect(calls).toBeGreaterThan(0);
		expect(calls).toBeLessThanOrEqual(2 * Math.ceil(height / 3));
		const measure = vi.spyOn(internals.transcriptScrollView, "renderDocumentLines");
		terminal.sendInput(PREVIOUS_PROMPT);
		await terminal.waitForRender(internals.renderer);
		// Measure before and after one prepend, regardless of how many pages the turn spans.
		expect(measure).toHaveBeenCalledTimes(2);
		expect(chatText()).toContain("Long single-turn tool loop");
		expect(chatText()).not.toContain("Earlier prompt");
		expect(chatText()).toContain("Activity · 120 calls");
	});

	test.each([false, true, "hybrid"] as const)("jumps to a reply without its tool loop (%s)", async (compactView) => {
		const seed = await harnessWith();
		const sm = SessionManager.open(buildToolLoop(seed.tempDir));
		sm.appendMessage(fauxAssistantMessage("Final reply"));
		if (compactView !== false) {
			sm.appendCompaction("Summary without a prompt", null, 100);
			sm.appendMessage(fauxAssistantMessage([{ type: "thinking", thinking: "hidden" }]));
			sm.appendMessage(fauxAssistantMessage([]));
			sm.appendMessage(fauxAssistantMessage("   "));
			sm.appendMessage({ role: "user", content: [], timestamp: 3 });
		}
		sm.appendMessage({ role: "user", content: "Latest prompt\n\n".repeat(30), timestamp: 4 });
		for (let i = 0; i < 19; i++) {
			sm.appendCustomEntry("audit", { i });
		}
		const view = { compactView, hideThinkingBlock: true };
		const { terminal, chatText, internals, viewportText } = await openInteractiveSession(
			requireDefined(sm.getSessionFile(), "session file"),
			"fullscreen",
			[],
			view,
		);
		expect(chatText()).not.toContain("Final reply");
		internals.transcriptScrollView.scrollTo(0);
		await terminal.waitForRender(internals.renderer);
		const measure = vi.spyOn(internals.transcriptScrollView, "renderDocumentLines");
		terminal.sendInput(PREVIOUS_PROMPT);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("Final reply");
		expect(measure).toHaveBeenCalledTimes(2);
		expect(chatText()).not.toContain("Long single-turn tool loop");
		expect(chatText()).not.toContain("round-120");
		expect(chatText()).not.toContain("Activity · 120 calls");
		terminal.sendInput(PREVIOUS_PROMPT);
		await terminal.waitForRender(internals.renderer);
		expect(viewportText()).toContain("Long single-turn tool loop");
		expect(measure).toHaveBeenCalledTimes(4);
	});

	test("never splits an assistant tool call from its toolResult when custom entries sit between them", async () => {
		const seed = await harnessWith();
		const fullscreen = await openInteractiveSession(buildToolLoop(seed.tempDir), "fullscreen");
		expect(fullscreen.chatText()).not.toContain("No result provided");
		fullscreen.terminal.sendInput(SCROLL_TO_TOP);
		await fullscreen.terminal.waitForRender(fullscreen.internals.renderer);
		expect(fullscreen.chatText()).not.toContain("No result provided");
		expect(fullscreen.chatText()).toContain("Long single-turn tool loop");
	});
});
