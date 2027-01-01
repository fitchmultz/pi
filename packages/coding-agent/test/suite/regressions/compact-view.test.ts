import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { type CustomMessage, convertToLlm } from "../../../src/core/messages.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { theme } from "../../../src/core/theme/theme.ts";
import backgroundCommand, { BACKGROUND_COMMAND_NOTICE } from "../../../src/extensions/background-command/index.ts";
import {
	backgroundCommandDirectory,
	backgroundCommandFinished,
	cancelBackgroundCommand,
	listBackgroundCommands,
} from "../../../src/extensions/background-command/jobs.ts";
import { keyHint, keyText } from "../../../src/modes/interactive/components/keybinding-hints.ts";
import { SettingsSelectorComponent } from "../../../src/modes/interactive/components/settings-selector.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { createHarness } from "../harness.ts";
import { createTestInteractiveView as createView } from "../ui-harness.ts";

describe("compact view settings and native event lifecycle", () => {
	test("defaults off, ignores project overrides and preserves concurrent unrelated writes", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-compact-settings-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		const project = join(root, "project");
		mkdirSync(agentDir);
		mkdirSync(join(project, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ untouched: "keep" }));
		const projectJson = JSON.stringify({ compactView: true });
		writeFileSync(join(project, ".pi/settings.json"), projectJson);
		const first = SettingsManager.create(project, agentDir);
		const second = SettingsManager.create(project, agentDir);
		expect(first.getCompactView()).toBe(false);
		second.setOutputPad(0);
		await second.flush();
		first.setCompactView(true);
		await first.flush();
		expect(second.getCompactView()).toBe(false);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toMatchObject({
			compactView: true,
			outputPad: 0,
			untouched: "keep",
		});
		expect(readFileSync(join(project, ".pi/settings.json"), "utf8")).toBe(projectJson);
		writeFileSync(join(project, ".pi/settings.json"), JSON.stringify({ compactView: false }));
		expect(SettingsManager.create(project, agentDir).getCompactView()).toBe(true);
		expect(first.drainErrors()).toEqual([]);
	});

	async function setupCompactViewFixture() {
		const harness = await createHarness({
			tools: [],
			settings: { hideThinkingBlock: true },
			extensionFactories: [
				(pi) => {
					pi.registerMessageRenderer(
						"status",
						(_message, options) =>
							new Text(
								Boolean(options.compactView) && !options.expanded ? "status" : "status\nfull detail",
								0,
								0,
							),
					);
					// Written without compact view in mind, like most extension renderers.
					pi.registerEntryRenderer("progress", () => new Text("entry row 1\nentry row 2\nentry row 3", 0, 0));
				},
			],
		});
		onTestFinished(() => harness.cleanup());
		const message = { role: "custom" as const, customType: "status", content: "saved", display: true, timestamp: 1 };
		const plain = { ...message, customType: "plain", content: "plain row 1\n\nplain row 2\n\nplain row 3" };
		const ids = [message, plain].map((custom) => {
			harness.session.agent.state.messages.push(custom);
			return harness.sessionManager.appendMessage(custom);
		});
		harness.sessionManager.appendCompaction("summary row 1\n\nsummary row 2", ids[0], 5000);
		harness.sessionManager.appendCustomEntry("progress", {});
		const { view, submit, text, rebind } = await createView(harness);
		await rebind();
		const rows = () =>
			text()
				.split("\n")
				.map((row) => row.trim());
		const compactionSlice = (before: number, count: number) => {
			const all = rows();
			const index = all.indexOf("[compaction]");
			return index < 0 ? [] : all.slice(index - before, index - before + count);
		};
		return { harness, view, submit, text, rebind, rows, compactionSlice };
	}

	test("compact view on hides cards and compaction summary in place", async () => {
		const { harness, view, submit, text, compactionSlice } = await setupCompactViewFixture();
		const children = [...view.chatContainer.children];
		for (const command of [
			"/compact-view",
			"/cv",
			"/compact-view on",
			"/compact-view toggle",
			"/cv on",
			"/cv toggle",
		] as const) {
			await submit("/compact-view off");
			view.defaultEditor.setText(command);
			await submit(command);
			expect(harness.settingsManager.getCompactView()).toBe(true);
			expect(text()).toContain("Activity");
			for (const [index, child] of children.entries()) {
				expect(view.chatContainer.children[index]).toBe(child);
			}
			for (const card of ["plain", "entry"]) {
				expect(text()).not.toContain(`${card} row 1`);
				expect(text()).not.toContain(`${card} row 3`);
			}
			expect(text()).not.toContain("[compaction]");
			expect(compactionSlice(0, 2)).toEqual([]);
			expect(view.defaultEditor.getText()).toBe("");
		}
	});

	test("commands and selector change the current view in place; rebind keeps the session snapshot", async () => {
		const { harness, view, submit, text, rebind, rows, compactionSlice } = await setupCompactViewFixture();
		expect(text()).toContain("full detail");
		// The transcript stays in chronological order: status, plain, compaction, then progress.
		const summaryRow = `Compacted from 5,000 tokens (${keyText("app.tools.expand")} to expand)`;
		const expandedCard = [
			"",
			"",
			"[compaction]",
			"",
			"Compacted from 5,000 tokens",
			"",
			"summary row 1",
			"",
			"summary row 2",
			"",
		];
		expect(rows().indexOf("[plain]")).toBeLessThan(rows().indexOf("[compaction]"));
		expect(compactionSlice(2, 6)).toEqual(["", "", "[compaction]", "", summaryRow, ""]);
		view.setToolsExpanded(true);
		expect(compactionSlice(2, 10)).toEqual(expandedCard);
		view.setToolsExpanded(false);
		const children = [...view.chatContainer.children];
		const saved = structuredClone(harness.session.messages);
		for (const [setup, command, enabled] of [
			["/compact-view", "/compact-view", "hybrid"],
			[undefined, "/compact-view", false],
			["/cv", "/cv", "hybrid"],
			[undefined, "/cv", false],
			["/compact-view on", "/compact-view off", false],
			["/compact-view on", "/compact-view toggle", false],
			[undefined, "/compact-view hybrid", "hybrid"],
			[undefined, "/compact-view invalid", "hybrid"],
			[undefined, "/compact-view toggle", false],
			["/cv on", "/cv off", false],
			["/cv on", "/cv toggle", false],
			[undefined, "/cv hybrid", "hybrid"],
			[undefined, "/cv invalid", "hybrid"],
			[undefined, "/cv toggle", false],
		] as const) {
			if (setup !== undefined) {
				await submit(setup);
			}
			view.defaultEditor.setText(command);
			await submit(command);
			expect(harness.settingsManager.getCompactView()).toBe(enabled);
			expect(text().includes("Activity")).toBe(enabled === "hybrid");
			for (const [index, child] of children.entries()) {
				expect(view.chatContainer.children[index]).toBe(child);
			}
			// Existing cards switch form in place: two rows each when hybrid, complete when off.
			for (const card of ["plain", "entry"]) {
				expect(text()).toContain(`${card} row 1`);
				expect(text().includes(`${card} row 3`)).toBe(enabled === false);
			}
			// The compaction summary too: two rows under the heading when hybrid, and when off
			// its blank row and its card.
			const expectedCompaction =
				enabled === "hybrid" ? ["[compaction]", summaryRow] : ["", "", "[compaction]", "", summaryRow, ""];
			expect(enabled === "hybrid" ? rows()[0]?.includes("▾ Activity") : true).toBe(true);
			expect(compactionSlice(enabled === false ? 2 : 0, enabled === false ? 6 : 2)).toEqual(expectedCompaction);
			expect(view.defaultEditor.getText()).toBe("");
		}
		await submit("/cv on");
		expect(text().match(/Usage: \/compact-view \[on\|off\|hybrid\|toggle\]/g)).toHaveLength(2);
		const suggestions = await view.autocompleteProvider?.getSuggestions(["/cv"], 0, 3, {
			signal: new AbortController().signal,
		});
		expect(suggestions?.items).toContainEqual(expect.objectContaining({ value: "cv" }));
		harness.settingsManager.setCompactView(false);
		await rebind();
		expect(text()).toContain("Activity");
		await submit("/cv");
		expect(harness.settingsManager.getCompactView()).toBe("hybrid");
		expect(text()).toContain("▾ Activity");
		// A rebuilt transcript, as after a compaction, makes new cards; they start in the two-row form.
		await rebind();
		expect(rows()[0]).toContain("▾ Activity");
		expect(compactionSlice(0, 2)).toEqual(["[compaction]", summaryRow]);
		// Ctrl+O shows the whole card, with its blank row above it.
		view.setToolsExpanded(true);
		expect(rows()[0]).toContain("▾ Activity");
		expect(compactionSlice(2, 10)).toEqual(expandedCard);
		view.setToolsExpanded(false);
		await submit("/compact-view");
		expect(harness.settingsManager.getCompactView()).toBe(false);
		expect(text()).not.toContain("Activity");
		await submit("/cv");
		expect(harness.settingsManager.getCompactView()).toBe(true);
		view.showSettingsSelector();
		const selector = view.editorContainer.children[0];
		expect(selector).toBeInstanceOf(SettingsSelectorComponent);
		if (!(selector instanceof SettingsSelectorComponent)) {
			throw new Error("expected SettingsSelectorComponent");
		}
		selector.getSettingsList().selectItem("compact-view");
		selector.getSettingsList().handleInput("\r");
		expect(harness.settingsManager.getCompactView()).toBe("hybrid");
		expect(text()).toContain("▾ Activity");
		expect(text()).not.toContain("full detail");
		selector.getSettingsList().handleInput("\r");
		expect(harness.settingsManager.getCompactView()).toBe(false);
		expect(text()).not.toContain("Activity");
		expect(text()).toContain("full detail");
		expect(harness.session.messages).toEqual(saved);
		expect(harness.faux.state.callCount).toBe(0);
	});

	test("live tools, custom entries, hidden thinking and pending shells keep content and expansion", async () => {
		let finish!: () => void;
		const gate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		let update: ((text: string) => void) | undefined;
		const harness = await createHarness({
			tools: [],
			settings: { compactView: true, hideThinkingBlock: true, compaction: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.registerMessageRenderer(
						"notice",
						(_message, options) =>
							new Text(options.expanded ? "Agent update\nagent detail" : "Agent update", 0, 0),
					);
					pi.registerEntryRenderer(
						"progress",
						(_entry, options) => new Text(options.expanded ? "Entry update\nentry detail" : "Entry update", 0, 0),
					);
					pi.on("user_bash", () => ({
						result: { output: "shell first\nshell last", exitCode: 2, cancelled: false, truncated: false },
					}));
					pi.registerTool({
						name: "step",
						label: "Step",
						description: "Offline fixture",
						parameters: Type.Object({ n: Type.Number() }),
						async execute(_id, { n }, _signal, onUpdate, ctx) {
							if (n === 1) {
								ctx.ui.notify("routine notice", "info");
								pi.appendEntry("progress", {});
								pi.sendMessage({ customType: "notice", content: "notice content", display: true });
							} else {
								await ctx.ui.input("Your choice");
								update = (text) => onUpdate?.({ content: [{ type: "text", text }], details: undefined });
								update("partial output\nhidden detail");
								await gate;
							}
							return { content: [{ type: "text", text: "final output\nfull tool detail" }], details: undefined };
						},
						renderCall: ({ n }) => new Text(`step ${n}`, 0, 0),
						renderResult: (result) =>
							new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 0, 0),
					});
				},
			],
		});
		onTestFinished(() => harness.cleanup());
		const { view, text, submit, rebind } = await createView(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[{ type: "text", text: "First assistant" }, fauxToolCall("step", { n: 1 }, { id: "first" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[{ type: "thinking", thinking: "hidden reasoning" }, fauxToolCall("step", { n: 2 }, { id: "second" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Final assistant"),
		]);
		const run = harness.session.prompt("Visible user input");
		try {
			await vi.waitFor(() => expect(stripAnsi(view.editorContainer.render(80).join("\n"))).toContain("Your choice"));
			expect(text()).toContain("Visible user input");
			expect(text()).toContain("First assistant");
			expect(text().match(/Activity/g)).toHaveLength(1);
			expect(text()).not.toMatch(/Agent update|Entry update|routine notice|hidden reasoning/);
			view.editorContainer.children[0].handleInput?.("answer");
			view.editorContainer.children[0].handleInput?.("\r");
			await vi.waitFor(() => expect(update).toBeTypeOf("function"));
			await submit("!!intercepted");
			expect(stripAnsi(view.pendingMessagesContainer.render(80).join("\n"))).toContain("(exit 2)");
			await submit("queued input");
			expect(stripAnsi(view.pendingMessagesContainer.render(80).join("\n"))).toContain("shell last");
			harness.session.clearQueue();
			const saved = structuredClone(harness.session.messages);
			const llm = convertToLlm(harness.session.messages);
			view.setToolsExpanded(true);
			expect(text()).toContain("agent detail");
			expect(text()).toContain("entry detail");
			if (!update) {
				throw new Error("expected update callback");
			}
			update("live output\nlive full detail");
			await vi.waitFor(() => expect(text()).toContain("live full detail"));
			await submit("/compact-view off");
			expect(text()).not.toContain("Activity");
			await submit("/compact-view on");
			expect(text()).not.toContain("live output");
			expect(harness.session.messages).toEqual(saved);
			expect(convertToLlm(harness.session.messages)).toEqual(llm);
		} finally {
			finish();
			if (stripAnsi(view.editorContainer.render(80).join("\n")).includes("Your choice")) {
				view.editorContainer.children[0].handleInput?.("\x1b");
			}
			await run;
		}
		expect(text()).toContain("Final assistant");
		expect(text()).not.toContain("running");
		view.setToolsExpanded(true);
		view.chatContainer.invalidate();
		expect(text()).toContain("routine notice");
		await rebind();
		view.setToolsExpanded(true);
		expect(text()).toContain("full tool detail");
		expect(text()).toContain("agent detail");
		expect(text()).toContain("entry detail");
		expect(harness.faux.state.callCount).toBe(3);
	});

	test("background completion notices use one compact row and keep the full notice on expansion", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-compact-background-")));
		const release = join(root, "release");
		const quotedRelease = `'${release.split(sep).join("/").replaceAll("'", "'\\''")}'`;
		const harness = await createHarness({
			sessionManager: SessionManager.create(root, join(root, "sessions")),
			settings: { compactView: "hybrid", compaction: { enabled: false }, retry: { enabled: false } },
			extensionFactories: [backgroundCommand],
		});
		const jobs = backgroundCommandDirectory(harness.sessionManager);
		onTestFinished(async () => {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			for (const job of listBackgroundCommands(jobs)) {
				if (!backgroundCommandFinished(job)) {
					await cancelBackgroundCommand(jobs, job.id);
				}
			}
			harness.cleanup();
			rmSync(root, { recursive: true, force: true });
		});
		const { view, text, submit, rebind } = await createView(harness);
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("background_command", {
					action: "start",
					command: `while [ ! -f ${quotedRelease} ]; do sleep 0.01; done; printf 'compact-view-boundary-sentinel\\n'`,
				}),
				{ stopReason: "toolUse" },
			),
			async () => {
				// Finish after the first tool boundary: an inline completion legitimately takes only two turns.
				writeFileSync(release, "");
				const statuses = () => listBackgroundCommands(jobs).map((job) => job.status);
				await vi.waitFor(() => expect(statuses()).toEqual(["succeeded"]), { timeout: 6000, interval: 25 });
				return fauxAssistantMessage("Launched");
			},
			fauxAssistantMessage("Completion received"),
		]);
		await harness.session.prompt("Run background reproduction");
		expect(harness.session.messages.find((message) => message.role === "toolResult")).toMatchObject({
			details: { status: "running" },
		});
		expect(harness.faux.state.callCount).toBe(3);
		expect(text()).toContain("▾ Activity");
		expect(text()).not.toContain('"commandPreview"');
		const [job] = listBackgroundCommands(jobs);
		const notice = harness.session.messages.find(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === BACKGROUND_COMMAND_NOTICE,
		);
		expect(notice?.details).toEqual({
			jobIds: [job.id],
			jobs: [
				{
					id: job.id,
					status: "succeeded",
					...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
				},
			],
		});
		expect(notice?.content).toMatch(/^Background commands finished:\n/);
		expect(notice?.content).toContain(job.logFile);
		const saved = structuredClone(harness.session.messages);
		const llm = convertToLlm(harness.session.messages);

		const renderer = harness.session.extensionRunner.getMessageRenderer(BACKGROUND_COMMAND_NOTICE);
		expect(renderer, "background notices have a compact renderer").toBeTypeOf("function");
		expect(notice).toBeDefined();
		if (!renderer || !notice) {
			throw new Error("expected background notice and renderer");
		}
		const compactRow = (message: CustomMessage, width: number) => {
			const rendered = renderer(
				message,
				{ compactView: true, expanded: false, outputPad: 1, keyText, keyHint },
				theme,
			);
			expect(rendered).toBeDefined();
			if (!rendered) {
				throw new Error("expected rendered background notice");
			}
			const lines = rendered.render(width);
			expect(lines).toHaveLength(1);
			expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
			return stripAnsi(lines[0]).trim();
		};
		const row = compactRow(notice, 80);
		expect(row).toContain("1");
		await rebind();
		expect(text()).toContain("▾ Activity");
		expect(text()).toContain(row);
		expect(text()).not.toContain('"commandPreview"');
		view.setToolsExpanded(true);
		expect(text()).toContain("Background commands finished:");
		expect(text()).toContain('"commandPreview"');
		view.setToolsExpanded(false);
		expect(text()).not.toContain('"commandPreview"');
		await submit("/cv off");
		expect(text()).not.toContain("Activity");
		// Normal view: the summary row with a preview until expanded, then Pi's card with the whole notice.
		expect(text()).toContain(row);
		expect(text()).not.toContain(`[${BACKGROUND_COMMAND_NOTICE}]`);
		view.setToolsExpanded(true);
		expect(text()).toContain(`[${BACKGROUND_COMMAND_NOTICE}]`);
		expect(text()).toContain('"commandPreview"');
		view.setToolsExpanded(false);
		await submit("/cv hybrid");
		expect(text()).toContain(row);
		expect(text()).not.toContain('"commandPreview"');
		expect(harness.session.messages).toEqual(saved);
		expect(convertToLlm(harness.session.messages)).toEqual(llm);

		const recorded = (details: unknown): CustomMessage => ({
			role: "custom",
			customType: BACKGROUND_COMMAND_NOTICE,
			content: 'Background commands finished:\n{"id":"a","status":"succeeded"}\n\n{"id":"b","status":"failed"}',
			display: true,
			details,
			timestamp: 1,
		});
		const legacy = compactRow(recorded({ jobIds: ["a", "b"] }), 24);
		expect(legacy).toContain("2");
		expect(legacy).not.toMatch(/succeeded|failed/);
		const mixed = compactRow(
			recorded({
				jobIds: ["a", "b"],
				jobs: [
					{ id: "a", status: "succeeded" },
					{ id: "b", status: "failed" },
				],
			}),
			80,
		);
		expect(mixed).toContain("2");
		expect(mixed).toContain("failed");
	});
});
