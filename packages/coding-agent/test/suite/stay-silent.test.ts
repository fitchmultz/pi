import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fauxAssistantMessage, fauxText, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BackgroundWork } from "../../src/core/background-work.ts";
import { exportFromFile } from "../../src/core/export-html/index.ts";
import type { ExtensionMode } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { STAY_SILENT_TOOL_NAME } from "../../src/core/tool-presentation.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { createHarness, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";
import { createTestInteractiveView } from "./ui-harness.ts";

const NAME = STAY_SILENT_TOOL_NAME;
const call = (name: string = NAME, args: ToolCall["arguments"] = {}) => fauxToolCall(name, args);
const round = (...parts: (ReturnType<typeof fauxText> | ToolCall)[]) =>
	fauxAssistantMessage(parts, { stopReason: "toolUse" });
const workItem = (id: string, paused?: true): BackgroundWork => ({
	id,
	description: id,
	...(paused ? { paused, escalationId: `checkpoint-${id}` } : {}),
	cancel: async () => {},
});

async function setup(options: HarnessOptions = {}) {
	const builtin = builtInExtensions.find((extension) => extension.name === "stay-silent");
	if (builtin === undefined) {
		throw new Error("stay-silent is not a built-in");
	}
	const harness = await createHarness({
		...options,
		settings: { compaction: { enabled: false }, ...options.settings },
		extensionFactories: [builtin, ...(options.extensionFactories ?? [])],
	});
	onTestFinished(() => harness.cleanup());
	return harness;
}

async function wake(harness: Harness, customType: string, details?: object) {
	await harness.session.sendCustomMessage(
		{ customType, details, content: customType, display: false },
		{ triggerTurn: true },
	);
}

describe("stay_silent", () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		{ mode: "tui", visible: true },
		{ mode: "rpc", visible: false },
		{ mode: "json", visible: false },
		{ mode: "print", visible: false },
	] satisfies { mode: ExtensionMode; visible: boolean }[])(
		"is model-only in $mode when eligible",
		async ({ mode, visible }) => {
			const harness = await setup();
			await harness.session.bindExtensions({ mode });
			expect(harness.session.getActiveToolNames().includes(NAME)).toBe(visible);
			expect(
				harness.session.extensionRunner.createToolContext("test", undefined).tools.map((tool) => tool.name),
			).not.toContain(NAME);
		},
	);

	it.each(["PI_INTERCOM_ROOT_SESSION_ID", "PI_INTERCOM_PARENT_SESSION_ID"])(
		"is not offered in a child with %s",
		async (key) => {
			vi.stubEnv(key, "parent");
			const harness = await setup();
			await harness.session.bindExtensions({ mode: "tui" });
			expect(harness.session.getActiveToolNames()).not.toContain(NAME);
		},
	);

	it("reconciles exposure when the selected model changes to Cursor and back", async () => {
		const harness = await setup();
		await harness.session.bindExtensions({ mode: "tui" });
		const model = harness.getModel();
		for (const provider of ["cursor", model.provider]) {
			const next = { ...model, provider };
			const previousModel = harness.session.model;
			harness.session.agent.state.model = next;
			await harness.session.extensionRunner.emit({
				type: "model_select",
				model: next,
				previousModel,
				source: "set",
			});
			expect(harness.session.getActiveToolNames().includes(NAME)).toBe(provider !== "cursor");
		}
	});

	it.each([true, false])(
		"requires visible text for a direct prompt even when a sibling starts work (text: %s)",
		async (visible) => {
			const work: BackgroundWork[] = [];
			const harness = await setup({
				extensionFactories: [
					(pi) => {
						pi.on("background_work", () => ({ work }));
						pi.registerTool({
							name: "start_work",
							label: "Start work",
							description: "Start work",
							parameters: Type.Object({}),
							async execute() {
								work.push(workItem("new-run"));
								return { content: [{ type: "text", text: "ok" }], details: undefined };
							},
						});
					},
				],
			});
			await harness.session.bindExtensions({ mode: "tui" });
			const text = visible ? [fauxText("I have started the investigation.")] : [];
			harness.setResponses([
				round(...text, call(), call("start_work")),
				fauxAssistantMessage("I will report back."),
			]);
			await harness.session.prompt("Investigate this");
			expect(work).toHaveLength(1);
			expect(getToolResult(harness, NAME).isError).toBe(!visible);
			expect(harness.faux.state.callCount).toBe(visible ? 1 : 2);
		},
	);

	it("requires a new visible reply after a direct steer during a tool round", async () => {
		const entered = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "check_status",
						label: "Check status",
						description: "Check work in progress",
						parameters: Type.Object({}),
						async execute() {
							entered.resolve(undefined);
							await release.promise;
							return { content: [{ type: "text", text: "The build is green." }], details: undefined };
						},
					});
				},
			],
		});
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			round(fauxText("I'm checking the build."), call("check_status")),
			round(call()),
			fauxAssistantMessage("Yes, the build passed."),
		]);
		const turn = harness.session.prompt("Check the build.");
		try {
			await entered.promise;
			await harness.session.prompt("Did it pass?", { streamingBehavior: "steer" });
		} finally {
			release.resolve(undefined);
			await turn;
		}
		expect(getToolResult(harness, NAME).isError).toBe(true);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it.each(["error", "continue", "settled"] as const)(
		"only treats an actually settled historical batch as a boundary (%s)",
		async (outcome) => {
			const manager = SessionManager.inMemory();
			manager.appendMessage({ role: "user", content: "Please investigate", timestamp: 1 });
			const silent = call();
			const sibling = call("start_work");
			manager.appendMessage(round(silent, sibling));
			for (const part of [silent, sibling]) {
				manager.appendMessage({
					role: "toolResult",
					toolName: part.name,
					toolCallId: part.id,
					content: [{ type: "text", text: "Saved result" }],
					isError: part === sibling && outcome === "error",
					timestamp: Date.now(),
				});
				if (part === silent) {
					manager.appendCustomMessageEntry("intercom-siblings", "Passive metadata", false);
				}
			}
			if (outcome === "continue") {
				manager.appendMessage(round());
			}
			const harness = await setup({ sessionManager: manager });
			await harness.session.bindExtensions({ mode: "tui" });
			harness.setResponses([round(call()), fauxAssistantMessage("Here is the status.")]);
			await wake(harness, "intercom_message");
			const result = getToolResult(harness, NAME);
			expect(result.isError).toBe(outcome !== "settled");
			expect(result.content).toEqual([
				{
					type: "text",
					text:
						outcome === "settled"
							? "Silent turn accepted."
							: "Cannot stay silent: this turn includes a direct user message that requires a visible reply.",
				},
			]);
			expect(harness.faux.state.callCount).toBe(outcome === "settled" ? 1 : 2);
		},
	);

	it.each([
		["stop", "run-b", true, false],
		["continue", "run-b", true, false],
		["stop", "run-a", true, true],
		["stop", "RUN-A-1", true, true],
		["stop", "run-", true, false],
		["continue", "run-a-1", true, false],
		["continue", "run-a-1", false, true],
	] as const)(
		"checks the actual paused run when %s targets %s (still paused: %s)",
		async (action, id, paused, allowed) => {
			const work = [workItem("run-a-1", true), workItem("run-b", true)];
			const harness = await setup({
				extensionFactories: [
					(pi) => {
						pi.on("background_work", () => ({ work }));
						pi.registerTool({
							name: "agent_runs",
							label: "Agent runs",
							description: "Manage agent runs",
							parameters: Type.Object({ action: Type.String(), id: Type.String() }),
							async execute() {
								if (!paused) {
									work[0] = workItem("run-a-1");
								}
								return { content: [{ type: "text", text: "ok" }], details: undefined };
							},
						});
					},
				],
			});
			await harness.session.bindExtensions({ mode: "tui" });
			harness.setResponses([
				round(call(), call("agent_runs", { action, id })),
				fauxAssistantMessage("Escalation needs attention."),
			]);
			await wake(harness, "agent-escalation", { id: "run-a", escalationId: "checkpoint-run-a-1" });
			expect(getToolResult(harness, NAME).isError).toBe(!allowed);
			expect(harness.faux.state.callCount).toBe(allowed ? 1 : 2);
		},
	);

	it.each([true, false])("credits an earlier stop only if it succeeded (%s)", async (stopped) => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("background_work", () => ({ work: [workItem("run-a", true), workItem("run-b", true)] }));
					pi.registerTool({
						name: "agent_runs",
						label: "Agent runs",
						description: "Manage agent runs",
						parameters: Type.Object({ action: Type.String(), id: Type.String() }),
						async execute() {
							return {
								content: [{ type: "text", text: "Stop requested." }],
								details: undefined,
								isError: !stopped,
							};
						},
					});
				},
			],
		});
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			round(call("agent_runs", { action: "stop", id: "run-a" })),
			round(call()),
			fauxAssistantMessage("Escalation needs attention."),
		]);
		await wake(harness, "agent-escalation", { id: "run-a" });
		expect(getToolResult(harness, NAME).isError).toBe(!stopped);
		expect(harness.faux.state.callCount).toBe(stopped ? 2 : 3);
	});

	it("continues if a tool-result hook vetoes the built-in silence call", async () => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", (event) => (event.toolName === NAME ? { isError: true } : undefined));
				},
			],
		});
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([round(call()), fauxAssistantMessage("The check is complete.")]);
		await wake(harness, "agent-watchdog");
		expect(getToolResult(harness, NAME).isError).toBe(true);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it.each([
		["agent-completion", [], false],
		["background-command-complete", [workItem("paused", true)], false],
		["codemode-background", [workItem("running")], true],
		["intercom_message", [], true],
		["fitch-kit-question-reply", [workItem("running")], false],
	] as const)("classifies %s against wakeable work", async (type, work, allowed) => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("background_work", () => ({ work: [...work] }));
				},
			],
		});
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([round(call()), fauxAssistantMessage("An update.")]);
		await wake(harness, type);
		expect(getToolResult(harness, NAME).isError).toBe(!allowed);
		expect(harness.faux.state.callCount).toBe(allowed ? 1 : 2);
	});

	it("queries background work from extensions without reentering their handlers", async () => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("background_work", async (_event, ctx) => {
						expect(await ctx.getBackgroundWork?.()).toEqual([]);
						return { work: [workItem("reported")] };
					});
				},
			],
		});
		await harness.session.bindExtensions({ mode: "tui" });
		const snapshots = await Promise.all([harness.session.getBackgroundWork(), harness.session.getBackgroundWork()]);
		expect(snapshots.map((work) => work.map((item) => item.id))).toEqual([["reported"], ["reported"]]);
	});

	it("delivers a steer admitted as the before-settle boundary returns", async () => {
		let armed = false;
		let checked = false;
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						if (!checked) {
							armed = true;
						}
					});
				},
			],
		});
		await harness.session.bindExtensions({ mode: "tui" });
		const agent = harness.session.agent;
		const inspect = agent.hasQueuedMessages.bind(agent);
		const spy = vi.spyOn(agent, "hasQueuedMessages").mockImplementation(() => {
			const queued = inspect();
			if (armed) {
				armed = false;
				checked = true;
				queueMicrotask(() => agent.steer({ role: "user", content: "Late steer", timestamp: Date.now() }));
			}
			return queued;
		});
		try {
			harness.setResponses([round(fauxText("First reply"), call()), fauxAssistantMessage("Steer received.")]);
			await harness.session.prompt("Start");
			expect(harness.faux.state.callCount).toBe(2);
			expect(agent.hasQueuedMessages()).toBe(false);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps the receipt in JSONL while hiding it live, after rebind, and in both HTML export paths", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-stay-silent-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const sessionManager = SessionManager.create(dir, join(dir, "sessions"));
		const harness = await setup({ sessionManager });
		const tui = await createTestInteractiveView(harness);
		const rowCounts: number[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "message_update" || event.type === "tool_execution_start") {
				rowCounts.push(
					tui.view.chatContainer.children.filter((child) => child instanceof ToolExecutionComponent).length,
				);
			}
		});
		harness.setResponses([round(fauxText("Already reported."), call())]);
		await harness.session.prompt("Go");
		expect(harness.faux.state.callCount).toBe(1);
		expect(getToolResult(harness, NAME).isError).toBe(false);
		expect(rowCounts.length).toBeGreaterThan(0);
		expect(rowCounts.every((count) => count === 0)).toBe(true);
		await tui.rebind();
		expect(tui.text()).toContain("Already reported.");
		expect(tui.view.chatContainer.children.some((child) => child instanceof ToolExecutionComponent)).toBe(false);

		const file = sessionManager.getSessionFile();
		if (file === undefined) {
			throw new Error("The session was not saved");
		}
		const journal = readFileSync(file, "utf8");
		expect(journal).toContain("Silent turn accepted.");
		for (const path of [
			await harness.session.exportToHtml(join(dir, "live.html")),
			await exportFromFile(file, join(dir, "standalone.html")),
		]) {
			const html = readFileSync(path, "utf8");
			const encoded =
				/<script id="session-data" type="application\/json"( data-encoding="gzip")?>([^<]+)<\/script>/.exec(html);
			if (encoded === null) {
				throw new Error("Missing HTML transcript payload");
			}
			const bytes = Buffer.from(encoded[2], "base64");
			const payload = (encoded[1] === ' data-encoding="gzip"' ? gunzipSync(bytes) : bytes).toString("utf8");
			expect(payload).toContain("Already reported.");
			expect(payload).not.toContain(NAME);
			expect(payload).not.toContain("Silent turn accepted.");
		}
		expect(readFileSync(file, "utf8")).toBe(journal);
	});
});
