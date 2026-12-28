import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsSelectorComponent } from "../../../src/modes/interactive/components/settings-selector.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";
import { createTestAgentSessionRuntime, createTestInteractiveView, getInteractiveModeRenderer } from "../ui-harness.ts";

async function createView(harness: Harness) {
	const { view, rebind, submit, text } = await createTestInteractiveView(harness, { width: 100 });
	return {
		view,
		rebind,
		submit,
		rows: () => view.chatContainer.children.filter((child) => child instanceof ToolExecutionComponent),
		text,
		/** Trimmed transcript lines. An output line equals the printed text; the command's `$ ...` line only contains it. */
		lines: () =>
			text()
				.split("\n")
				.map((line) => line.trim()),
		/** Toggle cache miss notices in /settings, which rebuilds the transcript from the saved session. */
		toggleCacheMissNotices: async () => {
			await submit("/settings");
			const selector = view.editorContainer.children[0];
			expect(selector).toBeInstanceOf(SettingsSelectorComponent);
			if (!(selector instanceof SettingsSelectorComponent)) {
				throw new Error("expected SettingsSelectorComponent");
			}
			selector.getSettingsList().selectItem("cache-miss-notices");
			selector.getSettingsList().handleInput("\r");
			selector.getSettingsList().handleInput("\x1b");
		},
	};
}

async function harnessWith(options: HarnessOptions): Promise<Harness> {
	const harness = await createHarness({
		...options,
		settings: { compaction: { enabled: false }, retry: { enabled: false }, ...options.settings },
	});
	onTestFinished(() => harness.cleanup());
	return harness;
}

/** A shell command that prints `start`, waits until the returned release file exists, then prints `end`. */
function heldCommand(start: string, end: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-transcript-rows-")));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const release = join(root, "release");
	const quoted = `'${release.split(sep).join("/").replaceAll("'", "'\\''")}'`;
	return {
		command: `printf '${start}\\n'; while [ ! -f ${quoted} ]; do sleep 0.01; done; printf '${end}\\n'`,
		release: () => writeFileSync(release, ""),
	};
}

describe("transcript rebuilds keep what the session has not saved yet", () => {
	test("a finished parallel row and a running row keep their output and timer, and a ! command started meanwhile shows once", async () => {
		const harness = await harnessWith({});
		const { lines, rows, submit, text, toggleCacheMissNotices } = await createView(harness);
		const slow = heldCommand("slow-start", "slow-end");
		const user = heldCommand("user-start", "user-end");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "printf 'quick-out\\n'" }, { id: "quick" }),
					fauxToolCall("bash", { command: slow.command }, { id: "slow" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Both done"),
		]);
		const run = harness.session.prompt("go");
		let command: Promise<void> | undefined;
		try {
			await vi.waitFor(() => {
				expect(rows().map((row) => row.getActivityStatus())).toEqual(["complete", "running"]);
				expect(lines()).toContain("slow-start");
			});
			// Parallel results are saved together when the round ends, so neither row is in the saved session.
			expect(harness.session.messages.map((message) => message.role)).not.toContain("toolResult");
			// A command started while the agent works waits in the pending area until the run settles.
			command = submit(`!${user.command}`);
			await vi.waitFor(() => expect(harness.session.isBashRunning).toBe(true));
			const [quick, running] = rows();
			await toggleCacheMissNotices();
			expect(rows()[0]).toBe(quick);
			expect(rows()[1]).toBe(running);
			expect(lines()).toContain("quick-out");
			expect(lines()).toContain("slow-start");
			expect(text()).toContain("Elapsed");
		} finally {
			user.release();
			await command;
			slow.release();
			await run;
		}
		expect(rows().map((row) => row.getActivityStatus())).toEqual(["complete", "complete"]);
		expect(lines()).toContain("slow-end");
		expect(lines().filter((line) => line.startsWith("$ printf 'user-start"))).toHaveLength(1);
	});

	test("the response that is still streaming stays shown with its tool row", async () => {
		const harness = await harnessWith({});
		const { lines, rows, text, toggleCacheMissNotices } = await createView(harness);
		let releaseResponse!: () => void;
		const responseReleased = new Promise<void>((resolve) => {
			releaseResponse = resolve;
		});
		const held = Promise.withResolvers<undefined>();
		// Hold the tool-calling response's final event, so it is still streaming during the rebuild.
		const streamFunction = harness.session.agent.streamFunction;
		const pumps: Promise<void>[] = [];
		const pumpErrors: unknown[] = [];
		harness.session.agent.streamFunction = (model, context, options) => {
			const stream = createAssistantMessageEventStream();
			const pump = (async () => {
				try {
					const source = await streamFunction(model, context, options);
					for await (const event of source) {
						if (event.type === "done" && event.reason === "toolUse") {
							held.resolve(undefined);
							await responseReleased;
						}
						stream.push(event);
					}
				} catch (error: unknown) {
					pumpErrors.push(error);
					held.reject(error);
				} finally {
					stream.end();
				}
			})();
			pumps.push(pump);
			return stream;
		};
		harness.setResponses([
			fauxAssistantMessage(
				[
					{ type: "text", text: "Streaming answer" },
					fauxToolCall("bash", { command: "printf 'tool-out\\n'" }, { id: "after-stream" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Wrapped up"),
		]);
		const run = harness.session.prompt("go");
		try {
			await held.promise;
			await vi.waitFor(() => {
				expect(text()).toContain("Streaming answer");
				expect(rows()).toHaveLength(1);
			});
			await toggleCacheMissNotices();
			expect(text()).toContain("Streaming answer");
			expect(rows()).toHaveLength(1);
		} finally {
			releaseResponse();
			await run;
			await Promise.all(pumps);
		}
		expect(pumpErrors).toEqual([]);
		expect(text().match(/Streaming answer/g)).toHaveLength(1);
		expect(rows()).toHaveLength(1);
		expect(lines()).toContain("tool-out");
		expect(text()).toContain("Wrapped up");
	});

	test("/compact keeps a running ! command", async () => {
		const harness = await harnessWith({ settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
		const { lines, submit, text } = await createView(harness);
		harness.setResponses([
			fauxAssistantMessage("First answer"),
			fauxAssistantMessage("Second answer"),
			fauxAssistantMessage("History summary"),
			fauxAssistantMessage("Turn prefix summary"),
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		const user = heldCommand("user-start", "user-end");
		const command = submit(`!${user.command}`);
		try {
			await vi.waitFor(() => expect(lines()).toContain("user-start"));
			await submit("/compact");
			expect(text()).toContain("[compaction]");
			expect(lines()).toContain("user-start");
		} finally {
			user.release();
			await command;
		}
		expect(lines()).toContain("user-end");
	});
});

describe("tool rows after their result is saved", () => {
	test("a finished row keeps its result when a later response in the run fails", async () => {
		const harness = await harnessWith({});
		const { lines, rows } = await createView(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf 'kept-out\\n'" }, { id: "kept" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider failed" }),
		]);
		await harness.session.prompt("go");
		expect(rows().map((row) => row.getActivityStatus())).toEqual(["complete"]);
		expect(lines()).toContain("kept-out");
	});
});

describe("saved tool calls without a result", () => {
	test("a call left running by an ordinary quit shows the model's error after resume", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-transcript-rows-")));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const sessionManager = SessionManager.create(root, join(root, "sessions"));
		let markStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		let finish!: () => void;
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Finishes when the test releases it, ignoring cancellation",
			parameters: Type.Object({}),
			execute: () =>
				new Promise<AgentToolResult<unknown>>((resolve) => {
					finish = () => resolve({ content: [{ type: "text", text: "late result" }], details: undefined });
					markStarted();
				}),
		};
		const harness = await harnessWith({ tools: [tool], sessionManager });
		const runtime = new AgentSessionRuntime(
			harness.session,
			{
				cwd: harness.tempDir,
				agentDir: harness.tempDir,
				modelRuntime: harness.session.modelRuntime,
				settingsManager: harness.settingsManager,
				resourceLoader: harness.session.resourceLoader,
				diagnostics: [],
			},
			async () => {
				throw new Error("runtime replacement is not used in this test");
			},
		);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "interrupted" }), { stopReason: "toolUse" }),
		]);
		const run = runtime.session.prompt("start");
		await started;
		// Ordinary quit does not wait for running tools, so the saved session keeps the call without its result.
		await runtime.dispose();
		finish();
		await run.catch(() => undefined);

		const sessionFile = sessionManager.getSessionFile();
		expect(sessionFile).toBeDefined();
		if (sessionFile === undefined) {
			throw new Error("expected session file");
		}
		const resumed = await harnessWith({
			tools: [tool],
			sessionManager: SessionManager.open(sessionFile),
		});
		expect(resumed.session.messages.map((message) => message.role)).not.toContain("toolResult");
		const { rebind, rows, text } = await createView(resumed);
		await rebind();
		expect(rows().map((row) => row.getActivityStatus())).toEqual(["error"]);
		expect(text()).toContain("No result provided");
	});
});

describe("compaction and boundary rollovers keep scrollback history in the TUI", () => {
	test("/compact keeps earlier turns in place and places a running ! command after the summary", async () => {
		const harness = await harnessWith({ settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
		const { view, lines, submit, text, toggleCacheMissNotices } = await createView(harness);
		harness.setResponses([
			fauxAssistantMessage("First answer"),
			fauxAssistantMessage("Second answer"),
			fauxAssistantMessage("History summary"),
			fauxAssistantMessage("Turn prefix summary"),
		]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		const existingChildren = [...view.chatContainer.children];

		const user = heldCommand("user-start", "user-end");
		const command = submit(`!${user.command}`);
		try {
			await vi.waitFor(() => expect(lines()).toContain("user-start"));
			await submit("/compact");

			// Model context dropped the summarized first turn, while the TUI keeps it in place.
			const contextText = JSON.stringify(harness.session.messages);
			expect(contextText).not.toContain("first question");
			expect(contextText).not.toContain("First answer");
			for (const [index, child] of existingChildren.entries()) {
				expect(view.chatContainer.children[index]).toBe(child);
			}

			const rendered = text();
			expect(rendered.indexOf("first question")).toBeGreaterThanOrEqual(0);
			expect(rendered.indexOf("First answer")).toBeGreaterThan(rendered.indexOf("first question"));
			expect(rendered.indexOf("second question")).toBeGreaterThan(rendered.indexOf("First answer"));
			expect(rendered.indexOf("[compaction]")).toBeGreaterThan(rendered.indexOf("Second answer"));
			expect(rendered.indexOf("user-start")).toBeGreaterThan(rendered.indexOf("[compaction]"));
		} finally {
			user.release();
			await command;
		}

		await toggleCacheMissNotices();
		const rebuilt = text();
		expect(rebuilt.indexOf("first question")).toBeGreaterThanOrEqual(0);
		expect(rebuilt.indexOf("[compaction]")).toBeGreaterThan(rebuilt.indexOf("Second answer"));
		expect(rebuilt.indexOf("user-end")).toBeGreaterThan(rebuilt.indexOf("[compaction]"));
	});

	test("PEA-253 fullscreen can scroll through every rollover across turn_end, /reload and resume", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-rollover-scrollback-")));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const sessionManager = SessionManager.create(root, join(root, "sessions"));
		let turnCount = 0;
		const harness = await harnessWith({
			sessionManager,
			settings: {
				compaction: { enabled: false },
				quietStartup: true,
				tuiMode: "fullscreen",
			},
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (_event, ctx) => {
						turnCount += 1;
						if (turnCount === 2) {
							const secondUser = ctx.sessionManager
								.getBranch()
								.find(
									(entry) =>
										entry.type === "message" &&
										entry.message.role === "user" &&
										JSON.stringify(entry.message.content).includes("second turn"),
								);
							if (!secondUser) {
								throw new Error("expected second user entry");
							}
							return {
								entries: [
									{
										type: "compaction",
										summary: "Retained-tail rollover summary",
										firstKeptEntryId: secondUser.id,
									},
									{
										type: "custom_message",
										customType: "posthorse-note",
										content: "Posthorse note reminder",
										display: true,
									},
								],
							};
						}
						if (turnCount === 3) {
							return {
								entries: [
									{
										type: "compaction",
										summary: "Clean context reset summary",
										firstKeptEntryId: null,
									},
								],
							};
						}
						return;
					});
				},
			],
		});

		const terminal = new VirtualTerminal(80, 32);
		const runtime = createTestAgentSessionRuntime(harness);
		const mode = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
		await mode.init();
		const renderer = getInteractiveModeRenderer(mode);
		onTestFinished(() => mode.stop("resume-hint"));
		await terminal.waitForRender(renderer);

		harness.setResponses([
			fauxAssistantMessage("Alpha earliest reply\n\npad 1\n\npad 2\n\npad 3"),
			fauxAssistantMessage("Beta reply\n\npad 4\n\npad 5\n\npad 6"),
			fauxAssistantMessage("Gamma reply\n\npad 7\n\npad 8\n\npad 9"),
			fauxAssistantMessage("Delta latest reply"),
		]);
		const scrollToTopAndRead = async (target: VirtualTerminal, targetRenderer: InteractiveMode["renderer"]) => {
			for (let i = 0; i < 80; i++) {
				target.sendInput("\x1b[<64;5;2M");
			}
			await target.waitForRender(targetRenderer);
			return target.getViewport().join("\n");
		};
		await harness.session.prompt("first turn");
		await harness.session.prompt("second turn");
		await terminal.waitForRender(renderer);
		expect(await scrollToTopAndRead(terminal, renderer)).toContain("Alpha earliest reply");
		for (let i = 0; i < 80; i++) {
			terminal.sendInput("\x1b[<65;5;2M");
		}
		await terminal.waitForRender(renderer);
		await harness.session.prompt("third turn");
		await harness.session.prompt("fourth turn");
		await terminal.waitForRender(renderer);

		// Model context kept only the turn after the clean reset, not the earlier history.
		const projected = JSON.stringify(harness.session.messages);
		expect(projected).not.toContain("Alpha earliest reply");
		expect(projected).not.toContain("Beta reply");
		expect(projected).not.toContain("Gamma reply");
		expect(projected).toContain("Delta latest reply");

		const expectFirstInterval = async (target: VirtualTerminal, targetRenderer: InteractiveMode["renderer"]) => {
			const top = await scrollToTopAndRead(target, targetRenderer);
			expect(top).toContain("Alpha earliest reply");
			expect(top).toContain("first turn");
			target.sendInput("\x1b[6~");
			await target.waitForRender(targetRenderer);
			const history = top + target.getViewport().join("\n");
			expect(history).toContain("[compaction]");
			expect(history).toContain("Posthorse note reminder");
			expect(history).toContain("Gamma reply");
		};

		expect(terminal.getViewport().join("\n")).toContain("Delta latest reply");
		await expectFirstInterval(terminal, renderer);

		await runtime.triggerRebind();
		await terminal.waitForRender(renderer);
		await expectFirstInterval(terminal, renderer);

		const sessionFile = sessionManager.getSessionFile();
		expect(sessionFile).toBeDefined();
		if (sessionFile === undefined) {
			throw new Error("expected session file");
		}
		const resumedHarness = await harnessWith({
			sessionManager: SessionManager.open(sessionFile),
			settings: { quietStartup: true, tuiMode: "fullscreen" },
		});
		expect(JSON.stringify(resumedHarness.sessionManager.getBranch())).toContain("Alpha earliest reply");
		const resumedTerminal = new VirtualTerminal(80, 32);
		const resumedMode = new InteractiveMode(createTestAgentSessionRuntime(resumedHarness), {
			terminal: resumedTerminal,
			tuiMode: "fullscreen",
		});
		await resumedMode.init();
		const resumedRenderer = getInteractiveModeRenderer(resumedMode);
		onTestFinished(() => resumedMode.stop("resume-hint"));
		await resumedTerminal.waitForRender(resumedRenderer);
		expect(resumedTerminal.getViewport().join("\n")).toContain("Delta latest reply");
		await expectFirstInterval(resumedTerminal, resumedRenderer);
	});
});
