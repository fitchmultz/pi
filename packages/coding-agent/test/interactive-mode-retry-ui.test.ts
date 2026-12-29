import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsSelectorComponent } from "../src/modes/interactive/components/settings-selector.ts";
import { createHarness } from "./suite/harness.ts";
import { createTestInteractiveView } from "./suite/ui-harness.ts";

function renderInitialMessages(target: object): void {
	const value: unknown = Reflect.get(target, "renderInitialMessages", target);
	if (typeof value !== "function") {
		throw new Error("Expected renderInitialMessages method");
	}
	Reflect.apply(value, target, []);
}

async function rebuildViaNoticesSetting(view: Awaited<ReturnType<typeof createTestInteractiveView>>): Promise<void> {
	const childrenBefore = view.view.chatContainer.children[0];
	await view.submit("/settings");
	const selector = view.view.editorContainer.children[0];
	if (!(selector instanceof SettingsSelectorComponent)) {
		throw new Error("Expected SettingsSelectorComponent");
	}
	selector.getSettingsList().selectItem("notices");
	selector.getSettingsList().handleInput("\r");
	selector.getSettingsList().handleInput("\r");
	selector.getSettingsList().handleInput("\x1b");
	selector.getSettingsList().handleInput("\x1b");
	expect(view.view.chatContainer.children[0]).not.toBe(childrenBefore);
}

describe("InteractiveMode auto-retry error cleanup", () => {
	test("removes superseded retried error rows when a retry recovers, including across transcript rebuild and session resume", async () => {
		const sessionDir = mkdtempSync(join(tmpdir(), "pi-retry-ui-"));
		const sessionManager = SessionManager.create(sessionDir, sessionDir);
		const harness = await createHarness({
			sessionManager,
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
		});
		try {
			const view = await createTestInteractiveView(harness);
			harness.setResponses([
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
				fauxAssistantMessage("Recovered response"),
			]);

			await harness.session.prompt("hello");
			await harness.session.waitForIdle();

			expect(view.text()).not.toContain("MALFORMED_FUNCTION_CALL");
			expect(view.text()).toContain("Recovered response");

			// Rebuilding the transcript in-session (/settings -> notices -> cacheMisses -> rebuildChatFromMessages) keeps superseded error rows hidden.
			await rebuildViaNoticesSetting(view);
			expect(view.text()).not.toContain("MALFORMED_FUNCTION_CALL");
			expect(view.text()).toContain("Recovered response");

			// Resuming the saved session also hides the omitted error attempts while rendering the recovered reply.
			const sessionFile = sessionManager.getSessionFile();
			if (sessionFile === undefined || sessionFile === "") {
				throw new Error("Expected session file");
			}
			const resumedHarness = await createHarness({
				sessionManager: SessionManager.open(sessionFile, sessionDir),
			});
			try {
				const resumedView = await createTestInteractiveView(resumedHarness);
				renderInitialMessages(resumedView.view);
				expect(resumedView.text()).not.toContain("MALFORMED_FUNCTION_CALL");
				expect(resumedView.text()).toContain("Recovered response");
			} finally {
				resumedHarness.cleanup();
			}
		} finally {
			harness.cleanup();
			rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	test("keeps a single final error row plus the retry-failed summary when retries exhaust, and one error row after rebuild", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
		});
		try {
			const view = await createTestInteractiveView(harness);
			harness.setResponses(
				Array.from({ length: 4 }, () =>
					fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
					}),
				),
			);

			await harness.session.prompt("hello");
			await harness.session.waitForIdle();

			const rendered = view.text();
			const normalized = rendered.replace(/\s+/g, " ");
			expect(rendered.match(/Error: Provider stopped with:/g) ?? []).toHaveLength(1);
			expect(normalized).toContain("Error: Provider stopped with: MALFORMED_FUNCTION_CALL");
			expect(normalized).toContain(
				"Error: Retry failed after 3 attempts: Provider stopped with: MALFORMED_FUNCTION_CALL",
			);

			// Rebuilding the transcript keeps only the final non-omitted error attempt (not superseded attempts 1..3).
			await rebuildViaNoticesSetting(view);
			expect(view.text().match(/Error: Provider stopped with:/g) ?? []).toHaveLength(1);
			expect(view.text()).toContain("MALFORMED_FUNCTION_CALL");
		} finally {
			harness.cleanup();
		}
	});

	test("keeps the error row above the cancellation notice when retry backoff is aborted via Escape, including on rebuild and resume", async () => {
		const sessionDir = mkdtempSync(join(tmpdir(), "pi-retry-cancel-"));
		const sessionManager = SessionManager.create(sessionDir, sessionDir);
		const harness = await createHarness({
			sessionManager,
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 5000, maxAgentDelayMs: 5000 } },
		});
		try {
			const view = await createTestInteractiveView(harness);
			harness.setResponses([
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
			]);
			harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start" && event.attempt === 1) {
					queueMicrotask(() => view.view.defaultEditor.onEscape?.());
				}
			});

			await harness.session.prompt("hello");
			await harness.session.waitForIdle();

			const rendered = view.text();
			expect(rendered.match(/MALFORMED_FUNCTION_CALL/g) ?? []).toHaveLength(1);
			expect(rendered).toContain("Retry failed after 1 attempts: Retry cancelled");

			// Rebuilding or resuming a cancelled leaf preserves the last error row since no later assistant superseded it.
			await rebuildViaNoticesSetting(view);
			expect(view.text().match(/Error: Provider stopped with:/g) ?? []).toHaveLength(1);
			expect(view.text()).toContain("MALFORMED_FUNCTION_CALL");

			const sessionFile = sessionManager.getSessionFile();
			if (sessionFile === undefined || sessionFile === "") {
				throw new Error("Expected session file");
			}
			const resumedHarness = await createHarness({
				sessionManager: SessionManager.open(sessionFile, sessionDir),
			});
			try {
				const resumedView = await createTestInteractiveView(resumedHarness);
				renderInitialMessages(resumedView.view);
				expect(resumedView.text().match(/Error: Provider stopped with:/g) ?? []).toHaveLength(1);
				expect(resumedView.text()).toContain("MALFORMED_FUNCTION_CALL");
			} finally {
				resumedHarness.cleanup();
			}
		} finally {
			harness.cleanup();
			rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	test("removes superseded retried error rows in compact view", async () => {
		const harness = await createHarness({
			settings: {
				compactView: true,
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 },
			},
		});
		try {
			const view = await createTestInteractiveView(harness);
			harness.setResponses([
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
				fauxAssistantMessage("Recovered compact response"),
			]);

			await harness.session.prompt("hello");
			await harness.session.waitForIdle();

			const rendered = view.text();
			expect(rendered).not.toContain("MALFORMED_FUNCTION_CALL");
			expect(rendered).toContain("Recovered compact response");
		} finally {
			harness.cleanup();
		}
	});

	test("hides same-turn compacted length attempts while preserving earlier-turn length attempts across later user or custom turns", async () => {
		const sessionDir = mkdtempSync(join(tmpdir(), "pi-length-omit-ui-"));
		const sessionManager = SessionManager.create(sessionDir, sessionDir);
		const harness = await createHarness({ sessionManager });
		try {
			const view = await createTestInteractiveView(harness);

			// Turn 1: same-turn recovery with a non-triggering custom_message before context_edit(null) + compaction + replacement assistant.
			const firstUserId = sessionManager.appendMessage({
				role: "user",
				content: "first prompt",
				timestamp: 1,
			});
			const omittedId = sessionManager.appendMessage({
				...fauxAssistantMessage("superseded partial output", { stopReason: "length" }),
				rawStopReason: "MAX_TOKENS",
			});
			sessionManager.appendCustomMessageEntry("notice", "turn-end telemetry", true);
			sessionManager.appendContextEdit(omittedId, null);
			sessionManager.appendCompaction("compacted summary", firstUserId, 100);
			sessionManager.appendMessage(fauxAssistantMessage("Recovered after compaction"));

			// Turn 2: unrecovered omitted length attempt (no compaction) followed by a triggerTurn custom_message + assistant reply.
			sessionManager.appendMessage({
				role: "user",
				content: "second prompt",
				timestamp: 2,
			});
			const noCompactionLengthId = sessionManager.appendMessage({
				...fauxAssistantMessage("uncompacted custom-turn length output", { stopReason: "length" }),
				rawStopReason: "MAX_TOKENS",
			});
			sessionManager.appendContextEdit(noCompactionLengthId, null);
			sessionManager.appendCustomMessageEntry("trigger", "extension triggered new turn", true);
			sessionManager.appendMessage(fauxAssistantMessage("Custom turn reply one"));

			// Turn 3: omitted length attempt + compaction followed by a triggerTurn custom_message before the new assistant reply.
			const thirdUserId = sessionManager.appendMessage({
				role: "user",
				content: "third prompt",
				timestamp: 3,
			});
			const postCompactionCustomLengthId = sessionManager.appendMessage({
				...fauxAssistantMessage("post-compaction custom-turn length output", { stopReason: "length" }),
				rawStopReason: "MAX_TOKENS",
			});
			sessionManager.appendContextEdit(postCompactionCustomLengthId, null);
			sessionManager.appendCompaction("another summary", thirdUserId, 100);
			sessionManager.appendCustomMessageEntry("trigger", "extension triggered after compaction", true);
			sessionManager.appendMessage(fauxAssistantMessage("Custom turn reply two"));

			// Turn 4: omitted length attempt followed by a new user prompt + its assistant reply.
			sessionManager.appendMessage({
				role: "user",
				content: "fourth prompt",
				timestamp: 4,
			});
			const crossTurnLengthId = sessionManager.appendMessage({
				...fauxAssistantMessage("earlier turn truncated output", { stopReason: "length" }),
				rawStopReason: "MAX_TOKENS",
			});
			sessionManager.appendContextEdit(crossTurnLengthId, null);

			sessionManager.appendMessage({
				role: "user",
				content: "fifth prompt",
				timestamp: 5,
			});
			sessionManager.appendMessage(fauxAssistantMessage("Fifth turn final answer"));

			renderInitialMessages(view.view);
			expect(view.text()).not.toContain("superseded partial output");
			expect(view.text()).toContain("Recovered after compaction");
			expect(view.text()).toContain("uncompacted custom-turn length output");
			expect(view.text()).toContain("post-compaction custom-turn length output");
			expect(view.text()).toContain("earlier turn truncated output");
			expect(view.text()).toContain("Response reached the output token limit");
			expect(view.text()).toContain("Fifth turn final answer");

			await rebuildViaNoticesSetting(view);
			expect(view.text()).not.toContain("superseded partial output");
			expect(view.text()).toContain("Recovered after compaction");
			expect(view.text()).toContain("uncompacted custom-turn length output");
			expect(view.text()).toContain("post-compaction custom-turn length output");
			expect(view.text()).toContain("earlier turn truncated output");
			expect(view.text()).toContain("Fifth turn final answer");

			// Turn 6: unsuperseded leaf length attempt also remains visible on resume.
			sessionManager.appendMessage({
				role: "user",
				content: "sixth prompt",
				timestamp: 6,
			});
			const leafLengthId = sessionManager.appendMessage({
				...fauxAssistantMessage("leaf truncated output", { stopReason: "length" }),
				rawStopReason: "MAX_TOKENS",
			});
			sessionManager.appendContextEdit(leafLengthId, null);

			const sessionFile = sessionManager.getSessionFile();
			if (sessionFile === undefined || sessionFile === "") {
				throw new Error("Expected session file");
			}
			const resumedHarness = await createHarness({
				sessionManager: SessionManager.open(sessionFile, sessionDir),
			});
			try {
				const resumedView = await createTestInteractiveView(resumedHarness);
				renderInitialMessages(resumedView.view);
				expect(resumedView.text()).not.toContain("superseded partial output");
				expect(resumedView.text()).toContain("Recovered after compaction");
				expect(resumedView.text()).toContain("uncompacted custom-turn length output");
				expect(resumedView.text()).toContain("post-compaction custom-turn length output");
				expect(resumedView.text()).toContain("earlier turn truncated output");
				expect(resumedView.text()).toContain("Fifth turn final answer");
				expect(resumedView.text()).toContain("leaf truncated output");
			} finally {
				resumedHarness.cleanup();
			}
		} finally {
			harness.cleanup();
			rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	test("removes superseded attempt-1 error and attempt-2 partial length rows when compaction recovers cleanly", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 1_000 }],
			settings: {
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 },
				compaction: { enabled: true, keepRecentTokens: 1 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "recovery summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		try {
			const view = await createTestInteractiveView(harness);
			harness.setResponses([fauxAssistantMessage("earlier reply ".repeat(40))]);
			await harness.session.prompt("earlier prompt ".repeat(40));
			await harness.session.waitForIdle();

			harness.setResponses([
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
				{
					...fauxAssistantMessage("superseded partial retry output", { stopReason: "length" }),
					rawStopReason: "MAX_TOKENS",
				},
				fauxAssistantMessage("Recovered cleanly after compaction"),
			]);

			await harness.session.prompt("hello");
			await harness.session.waitForIdle();

			const rendered = view.text();
			expect(rendered).not.toContain("MALFORMED_FUNCTION_CALL");
			expect(rendered).not.toContain("superseded partial retry output");
			expect(rendered).not.toContain("Retry failed");
			expect(rendered).toContain("Recovered cleanly after compaction");

			await rebuildViaNoticesSetting(view);
			const rebuilt = view.text();
			expect(rebuilt).not.toContain("MALFORMED_FUNCTION_CALL");
			expect(rebuilt).not.toContain("superseded partial retry output");
			expect(rebuilt).toContain("Recovered cleanly after compaction");
		} finally {
			harness.cleanup();
		}
	});

	test("removes superseded attempt-1 error row when a retry finishes with stopReason length", async () => {
		const harness = await createHarness({
			settings: {
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 },
				compaction: { enabled: false },
			},
		});
		try {
			const view = await createTestInteractiveView(harness);
			harness.setResponses([
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL",
				}),
				{
					...fauxAssistantMessage("truncated retry response", { stopReason: "length" }),
					rawStopReason: "MAX_TOKENS",
				},
			]);

			await harness.session.prompt("hello");
			await harness.session.waitForIdle();

			const rendered = view.text();
			expect(rendered).not.toContain("MALFORMED_FUNCTION_CALL");
			expect(rendered).toContain("truncated retry response");
			expect(rendered).toContain("Response reached the output token limit");
		} finally {
			harness.cleanup();
		}
	});
});
