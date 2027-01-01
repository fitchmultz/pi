import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { ClassifierModel, ToolResultMessage, Usage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../src/core/event-bus.ts";
import type { BackgroundToolMessageDetails, ExtensionAPI, ToolDefinition } from "../../src/core/extensions/types.ts";
import type { CustomMessage } from "../../src/core/messages.ts";
import type { ScopedContextTargets } from "../../src/core/resource-loader.ts";
import type { CustomEntry } from "../../src/core/session-manager.ts";
import { createToolDefinitionFromAgentTool } from "../../src/core/tools/tool-definition-wrapper.ts";
import { getUsageCostBreakdown } from "../../src/core/usage-totals.ts";
import { createChangeWorkingDirExtension } from "../../src/extensions/change-working-dir/index.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import {
	CODEMODE_BACKGROUND_COMPLETION_TYPE,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeToolDetails,
} from "../../src/extensions/codemode/tool.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

const BACKGROUND = '// @options: {"background": true}\n';

function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

interface GatedTool {
	tool: AgentTool;
	started: Promise<void>;
	release: () => void;
	starts: () => number;
	aborted: () => boolean;
}

function createGatedTool(name = "gated", toolUsage?: Usage): GatedTool {
	const started = Promise.withResolvers<undefined>();
	const released = Promise.withResolvers<undefined>();
	let starts = 0;
	let aborted = false;
	const tool: AgentTool = {
		name,
		label: name,
		description: `Waits for ${name}`,
		parameters: Type.Object({}),
		execute: async (_id, _params, signal) => {
			starts++;
			started.resolve(undefined);
			if (signal?.aborted === true) {
				aborted = true;
			}
			await Promise.race([
				released.promise,
				new Promise<never>((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(new Error(`${name} aborted`));
						},
						{ once: true },
					);
				}),
			]);
			return {
				content: [{ type: "text", text: `${name} ran` }],
				details: {},
				...(toolUsage ? { usage: toolUsage } : {}),
			};
		},
	};
	return {
		tool,
		started: started.promise,
		release: () => {
			released.resolve(undefined);
		},
		starts: () => starts,
		aborted: () => aborted,
	};
}

/** A tool whose background work waits for the test, so a run settles at a chosen moment. */
function createDeferredRunTool(toolUsage?: Usage) {
	const started = Promise.withResolvers<undefined>();
	const finished = Promise.withResolvers<undefined>();
	let runId: string | undefined;
	let commits = 0;
	const tool: ToolDefinition = {
		name: "deferred_run",
		label: "deferred_run",
		description: "Starts a background run the test finishes",
		parameters: Type.Object({}),
		execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
			runId = ctx.runInBackground("test-background", async () => {
				started.resolve(undefined);
				await finished.promise;
				return {
					content: [{ type: "text", text: "work output" }],
					details: undefined,
					...(toolUsage ? { usage: toolUsage } : {}),
					commit: () => {
						commits++;
					},
				};
			});
			return { content: [{ type: "text", text: "started" }], details: undefined };
		},
	};
	return {
		tool,
		started: started.promise,
		finish: () => {
			finished.resolve(undefined);
		},
		runId: () => runId,
		commits: () => commits,
	};
}

/** A background run that attempts a nested call when the test allows it. */
function createHoldAttemptTool(toolUsage?: Usage) {
	const started = Promise.withResolvers<undefined>();
	const attempt = Promise.withResolvers<undefined>();
	const attempted = Promise.withResolvers<undefined>();
	let runId: string | undefined;
	let commits = 0;
	const tool: ToolDefinition = {
		name: "hold_attempt",
		label: "hold_attempt",
		description: "Attempts a nested call when the test allows it",
		parameters: Type.Object({}),
		execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
			runId = ctx.runInBackground("test-background", async () => {
				started.resolve(undefined);
				await attempt.promise;
				attempted.resolve(undefined);
				const outcome = await ctx.executeTool("second", {});
				return {
					content: outcome.result.content,
					details: undefined,
					...(toolUsage ? { usage: toolUsage } : {}),
					commit: () => {
						commits++;
					},
				};
			});
			return { content: [{ type: "text", text: "started" }], details: undefined };
		},
	};
	return {
		tool,
		started: started.promise,
		attempt: () => {
			attempt.resolve(undefined);
		},
		attempted: attempted.promise,
		commits: () => commits,
		runId: () => runId,
	};
}

/** A 1x1 red 24bpp BMP, which normalization converts to PNG. */
function createTinyBmp(): string {
	const buffer = Buffer.alloc(58);
	buffer.write("BM", 0, "ascii");
	buffer.writeUInt32LE(buffer.length, 2);
	buffer.writeUInt32LE(54, 10);
	buffer.writeUInt32LE(40, 14);
	buffer.writeInt32LE(1, 18);
	buffer.writeInt32LE(1, 22);
	buffer.writeUInt16LE(1, 26);
	buffer.writeUInt16LE(24, 28);
	buffer.writeUInt32LE(0, 30);
	buffer.writeUInt32LE(4, 34);
	buffer[56] = 0xff;
	return buffer.toString("base64");
}

const toolExtension = (tool: ToolDefinition) => (pi: ExtensionAPI) => pi.registerTool(tool);

const completions = (
	harness: Harness,
	customType = CODEMODE_BACKGROUND_COMPLETION_TYPE,
): CustomMessage<BackgroundToolMessageDetails<CodemodeToolDetails>>[] =>
	harness.session.messages.filter(
		(message): message is CustomMessage<BackgroundToolMessageDetails<CodemodeToolDetails>> =>
			message.role === "custom" && message.customType === customType,
	);

const usageEntries = (harness: Harness) =>
	harness.sessionManager.getEntries().filter((entry) => entry.type === "usage");

const storeEntries = (harness: Harness): unknown[] =>
	harness.sessionManager
		.getBranch()
		.filter(
			(entry): entry is CustomEntry => entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY_TYPE,
		)
		.map((entry) => entry.data);

async function waitForCompletion(
	harness: Harness,
	customType = CODEMODE_BACKGROUND_COMPLETION_TYPE,
): Promise<CustomMessage<BackgroundToolMessageDetails<CodemodeToolDetails>>> {
	await vi.waitFor(() => expect(completions(harness, customType)).toHaveLength(1));
	return completions(harness, customType)[0];
}

/** The completion's own blocks, without the `Background run <id> completed.` line the session adds. */
const completionText = (message: CustomMessage): string => {
	const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
	return blocks
		.slice(1)
		.map((block) => (block.type === "text" ? block.text : `<${block.type}>`))
		.join("");
};

/** Let the session run its pending microtasks and the work's promise chain. */
const flush = () =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, 0);
	});

/** The session's background work without the cancel callbacks. */
const listWork = async (harness: Harness) =>
	(await harness.session.getBackgroundWork()).map(({ id, description }) => ({ id, description }));

describe("codemode background runs", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function setup(
		tools: AgentTool[] = [],
		extensionFactories: NonNullable<HarnessOptions["extensionFactories"]> = [],
		provider?: string,
	) {
		const registerTools = (pi: ExtensionAPI) => {
			for (const tool of tools) {
				pi.registerTool(createToolDefinitionFromAgentTool(tool));
			}
		};
		const harness = await createHarness({
			provider,
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension({ hostWaits: true }), registerTools, ...extensionFactories],
		});
		harnesses.push(harness);
		return harness;
	}

	async function launch(
		harness: Harness,
		code: string,
		responses: string[] = ["foreground done", "after completion"],
	) {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			...responses.map((text) => fauxAssistantMessage(text)),
		]);
		await harness.session.prompt("go");
	}

	async function promptTool(harness: Harness, name: string, responses: string[] = ["foreground done"]) {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall(name, {})], { stopReason: "toolUse" }),
			...responses.map((text) => fauxAssistantMessage(text)),
		]);
		await harness.session.prompt("go");
	}

	it("allows a detached script to read while a failed change_dir blocks its top-level sibling", async () => {
		const gate = createGatedTool();
		const nestedRead = Promise.withResolvers<undefined>();
		const h = await setup(
			[gate.tool],
			[
				createChangeWorkingDirExtension(),
				(pi) => {
					pi.on("tool_execution_end", async (event) => {
						if (event.toolName !== "read") {
							return;
						}
						if (event.parentToolCallId !== undefined) {
							nestedRead.resolve(undefined);
						} else {
							gate.release();
							await nestedRead.promise;
						}
					});
				},
			],
		);
		writeFileSync(join(h.tempDir, "test.txt"), "background data");
		h.session.setActiveToolsByName(["codemode", "change_dir", "read", "gated"]);
		await launch(h, `${BACKGROUND}await tools.gated({}); return await tools.read({path: "test.txt"});`);
		await gate.started;
		h.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("change_dir", { path: "missing" }), fauxToolCall("read", { path: "test.txt" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("after completion"),
		]);
		await h.session.prompt("Switch and read");
		expect(getMessageText(getToolResult(h, "read"))).toContain("Skipped because change_dir failed");
		expect(completionText(await waitForCompletion(h))).toContain("background data");
	});

	// #11184: the process-wide native admission queue also owns detached scripts. These tests use
	// real sandbox workers and real session tool calls; only the nested tools wait for test input.
	it("queues background and foreground scripts across sessions in one FIFO, retaining receipts and save blockers", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const first = createGatedTool("first");
		const second = createGatedTool("second", usage(23, 0.23));
		const third = createGatedTool("third");
		const resident = await setup([first.tool], [], "codemode-resident");
		const background = await setup([second.tool], [], "codemode-background");
		const foreground = await setup([third.tool], [], "codemode-foreground");
		let foregroundRun: Promise<void> | undefined;
		try {
			await launch(resident, `${BACKGROUND}await tools.first({}); return "first";`);
			await first.started;
			await launch(
				background,
				`${BACKGROUND}await tools.second({}); store("step", load("queued")); return load("queued");`,
			);
			const receipt = getToolResult(background, "codemode");
			expect(receipt.details).toEqual({ calls: [], background: { runId: receipt.toolCallId } });
			expect(background.session.getLastAssistantText()).toBe("foreground done");
			expect(second.starts()).toBe(0);
			expect(completions(background)).toHaveLength(0);
			// The store belongs to the script's actual execution, not its earlier queue admission.
			background.sessionManager.appendCustomEntry(CODEMODE_STORE_ENTRY_TYPE, { set: { queued: 99 }, delete: [] });

			const queuedForeground = Promise.withResolvers<undefined>();
			const unsubscribe = foreground.session.subscribe((event) => {
				if (event.type === "tool_execution_update" && event.toolName === "codemode") {
					queuedForeground.resolve(undefined);
				}
			});
			foregroundRun = launch(foreground, 'await tools.third({}); return "third";', ["foreground finished"]);
			await queuedForeground.promise;
			unsubscribe();
			await flush();
			expect(third.starts()).toBe(0);

			const hold = await background.session.acquireWorkingSession();
			// Observe the native hold barrier without replacing its implementation or worker scheduling.
			const waitingForRelease = vi.spyOn(background.session.workingSessionGate, "waitForRelease");
			try {
				expect(hold.sleepReady).toBe(false);
				expect(hold.blockers).toContain(`Background run ${receipt.toolCallId} is active`);
				first.release();
				await waitForCompletion(resident);
				// Completion can precede actual worker exit. Wait until the next real worker has started
				// its nested call and reached this session's hold barrier before checking parked state.
				await vi.waitFor(() => expect(waitingForRelease).toHaveBeenCalledTimes(1));
				expect(hold.invalidated.aborted).toBe(false);
				expect(second.starts()).toBe(0);
				expect(third.starts()).toBe(0);
				expect(storeEntries(background)).toEqual([{ set: { queued: 99 }, delete: [] }]);
				expect(usageEntries(background)).toHaveLength(0);
				expect(completions(background)).toHaveLength(0);
			} finally {
				waitingForRelease.mockRestore();
				await hold.release();
			}
			await second.started;
			expect(third.starts()).toBe(0);
			second.release();
			const completion = await waitForCompletion(background);
			expect(completionText(completion)).toMatch(/Output:\n99$/);
			expect(completion.details?.nestedCalls?.calls.map((call) => [call.name, call.status])).toEqual([
				["second", "ok"],
			]);
			expect(usageEntries(background)).toHaveLength(1);
			expect(storeEntries(background)).toEqual([
				{ set: { queued: 99 }, delete: [] },
				{ set: { step: 99 }, delete: [] },
			]);
			await third.started;
			third.release();
			await foregroundRun;
			expect(getMessageText(getToolResult(foreground, "codemode"))).toMatch(/Output:\n\nthird$/);
			await background.session.waitForIdle();
			expect(completions(background)).toHaveLength(1);
			const entries = background.sessionManager.getEntries();
			expect(
				entries.findIndex(
					(entry) => entry.type === "custom_message" && entry.customType === CODEMODE_BACKGROUND_COMPLETION_TYPE,
				),
			).toBeGreaterThan(
				entries.findIndex(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === receipt.toolCallId,
				),
			);
		} finally {
			first.release();
			second.release();
			third.release();
			await Promise.all([resident.session.abort(), background.session.abort(), foreground.session.abort()]);
			await foregroundRun;
			vi.unstubAllEnvs();
		}
	});

	it("aborts a queued background script without starting tools or committing, and admits later work", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const first = createGatedTool("first");
		const queued = createGatedTool("queued");
		const resident = await setup([first.tool], [], "codemode-abort-resident");
		const background = await setup([queued.tool], [], "codemode-abort-waiter");
		try {
			await launch(resident, `${BACKGROUND}await tools.first({});`);
			await first.started;
			await launch(background, `${BACKGROUND}await tools.queued({}); store("step", 1);`);
			const receiptDetails: unknown = getToolResult(background, "codemode").details;
			const runId =
				typeof receiptDetails === "object" &&
				receiptDetails !== null &&
				"background" in receiptDetails &&
				typeof receiptDetails.background === "object" &&
				receiptDetails.background !== null &&
				"runId" in receiptDetails.background
					? receiptDetails.background.runId
					: undefined;
			expect(typeof runId).toBe("string");
			await background.session.abort();
			expect(queued.starts()).toBe(0);
			expect(completions(background)).toHaveLength(0);
			expect(storeEntries(background)).toHaveLength(0);
			expect(usageEntries(background)).toHaveLength(0);
			const hold = await background.session.acquireWorkingSession();
			try {
				expect(hold.sleepReady).toBe(true);
			} finally {
				await hold.release();
			}
			first.release();
			await waitForCompletion(resident);
			expect(queued.starts()).toBe(0);
			queued.release();
			await launch(background, `${BACKGROUND}await tools.queued({}); store("step", 2);`);
			await waitForCompletion(background);
			expect(queued.starts()).toBe(1);
			expect(storeEntries(background)).toEqual([{ set: { step: 2 }, delete: [] }]);
		} finally {
			first.release();
			queued.release();
			await Promise.all([resident.session.abort(), background.session.abort()]);
			vi.unstubAllEnvs();
		}
	});

	it("delivers one queued background timeout after its receipt without store writes or nested calls", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const first = createGatedTool("first");
		const queued = createGatedTool("queued");
		const resident = await setup([first.tool], [], "codemode-timeout-resident");
		const background = await setup([queued.tool], [], "codemode-timeout-waiter");
		try {
			await launch(resident, `${BACKGROUND}await tools.first({});`);
			await first.started;
			await launch(
				background,
				'// @options: {"background": true, "timeout_ms": 50}\nawait tools.queued({}); store("step", 1);',
			);
			const receipt = getToolResult(background, "codemode");
			expect(receipt.isError).toBe(false);
			const completion = await waitForCompletion(background);
			expect(completion.details?.runId).toBe(receipt.toolCallId);
			expect(completion.details?.isError).toBe(true);
			expect(completionText(completion)).toContain(
				"Execution timed out after 50 ms while waiting for a free codemode worker",
			);
			expect(completionText(completion)).toContain("The script did not start.");
			expect(queued.starts()).toBe(0);
			expect(storeEntries(background)).toHaveLength(0);
			expect(usageEntries(background)).toHaveLength(0);
			expect(completion.details?.resultDetails?.calls).toEqual([]);
			first.release();
			await waitForCompletion(resident);
			await background.session.waitForIdle();
			expect(queued.starts()).toBe(0);
			expect(completions(background)).toHaveLength(1);
			const entries = background.sessionManager.getEntries();
			expect(
				entries.findIndex(
					(entry) => entry.type === "custom_message" && entry.customType === CODEMODE_BACKGROUND_COMPLETION_TYPE,
				),
			).toBeGreaterThan(
				entries.findIndex(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === receipt.toolCallId,
				),
			);
		} finally {
			first.release();
			queued.release();
			await Promise.all([resident.session.abort(), background.session.abort()]);
			vi.unstubAllEnvs();
		}
	});

	it("returns a receipt, keeps the foreground turn going, and delivers the result once with its usage", async () => {
		const gate = createGatedTool("gated", usage(100, 0.25));
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nstore("step", 1);\nreturn "script output";`);

		const receipt = getToolResult(harness, "codemode");
		await gate.started;
		expect(gate.starts()).toBe(1);
		const prompt = getCurrentSystemPrompt(harness.session.messages);
		expect(prompt).toContain("codemode");
		expect(prompt).not.toContain("one-shot invocation cancels");
		expect(receipt.content).toEqual([
			{
				type: "text",
				text: `Script running in background.\nRun ${receipt.toolCallId}. Its result arrives as a message when the script finishes.`,
			},
		]);
		expect(receipt.isError).toBe(false);
		expect(receipt.usage).toBeUndefined();
		expect(receipt.nestedCalls).toBeUndefined();
		expect(receipt.details).toEqual({ calls: [], background: { runId: receipt.toolCallId } });
		expect(harness.session.getLastAssistantText()).toBe("foreground done");
		expect(completions(harness)).toHaveLength(0);
		expect(usageEntries(harness)).toHaveLength(0);
		expect(storeEntries(harness)).toHaveLength(0);

		harness.setResponses([
			(context) => {
				const text = getMessageText(context.messages.at(-1));
				expect(text).toMatch(/^\[job\]\nBackground run /);
				expect(text).toMatch(/script output\n\[\/job\]$/);
				return fauxAssistantMessage("after completion");
			},
		]);
		gate.release();
		const completion = await waitForCompletion(harness);
		expect(completion.origin).toEqual({ kind: "job" });
		expect(completion.details?.runId).toBe(receipt.toolCallId);
		expect(completion.details?.isError).toBe(false);
		expect(completion.content[0]).toEqual({
			type: "text",
			text: `Background run ${receipt.toolCallId} completed.\n`,
		});
		expect(completionText(completion)).toMatch(
			/^Script completed\nWall time [\d.]+ seconds\nOutput:\nscript output$/,
		);
		expect(completion.details?.nestedCalls?.calls.map((call) => [call.name, call.status])).toEqual([["gated", "ok"]]);
		expect(completion.details?.resultDetails?.calls.map((call) => call.name)).toEqual(["gated"]);
		await vi.waitFor(() => expect(harness.session.getLastAssistantText()).toBe("after completion"));
		expect(harness.session.extensionRunner.getMessageRenderer(CODEMODE_BACKGROUND_COMPLETION_TYPE)).toBeDefined();

		const entries = usageEntries(harness);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			type: "usage",
			kind: CODEMODE_BACKGROUND_COMPLETION_TYPE,
			provider: "",
			model: "",
		});
		expect(getUsageCostBreakdown(harness.sessionManager.getBranch())).toContainEqual({
			key: "Tools/summaries",
			cost: 0.25,
			tokens: 100,
		});
		expect(harness.session.getSessionStats().cost).toBe(0.25);
		expect(storeEntries(harness)).toEqual([{ set: { step: 1 }, delete: [] }]);
	});

	it("delivers a script that finishes immediately after its receipt", async () => {
		const harness = await setup();
		await launch(harness, `${BACKGROUND}return "instant";`);

		const completion = await waitForCompletion(harness);
		expect(completionText(completion)).toMatch(/Output:\ninstant$/);
		const entries = harness.sessionManager.getEntries();
		const receiptIndex = entries.findIndex(
			(entry) => entry.type === "message" && entry.message.role === "toolResult",
		);
		const completionIndex = entries.findIndex(
			(entry) => entry.type === "custom_message" && entry.customType === CODEMODE_BACKGROUND_COMPLETION_TYPE,
		);
		expect(receiptIndex).toBeGreaterThanOrEqual(0);
		expect(completionIndex).toBeGreaterThan(receiptIndex);
	});

	it("keeps the run through a second prompt and delivers it afterwards", async () => {
		const gate = createGatedTool();
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nstore("step", 1);\nreturn "finished";`, [
			"foreground done",
		]);
		await gate.started;

		harness.setResponses([fauxAssistantMessage("second answer"), fauxAssistantMessage("after completion")]);
		await harness.session.prompt("something else");

		expect(harness.session.getLastAssistantText()).toBe("second answer");
		expect(gate.aborted()).toBe(false);
		gate.release();
		const completion = await waitForCompletion(harness);
		expect(completionText(completion)).toMatch(/Output:\nfinished$/);
		expect(storeEntries(harness)).toEqual([{ set: { step: 1 }, delete: [] }]);
	});

	async function startManualCompactionGate(
		extensionFactories: NonNullable<HarnessOptions["extensionFactories"]> = [],
	) {
		const gate = createGatedTool();
		const harness = await setup([gate.tool], extensionFactories);
		await launch(harness, `${BACKGROUND}await tools.gated({}); return "finished";`, ["foreground done"]);
		await gate.started;
		return { gate, harness };
	}

	async function finishManualCompactionGate(gate: GatedTool, harness: Harness) {
		expect(gate.aborted()).toBe(false);
		harness.setResponses([fauxAssistantMessage("after completion")]);
		gate.release();
		expect(completionText(await waitForCompletion(harness))).toMatch(/Output:\nfinished$/);
		await harness.session.waitForIdle();
		expect(harness.session.getLastAssistantText()).toBe("after completion");
	}

	it.each(["default", "extension"])("keeps a running tool through manual compaction: %s", async (path) => {
		const extension = (pi: ExtensionAPI) => {
			pi.on("session_before_compact", ({ preparation }) => ({
				compaction: {
					summary: "extension summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
				},
			}));
		};
		const { gate, harness } = await startManualCompactionGate(path === "extension" ? [extension] : []);

		harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		harness.setResponses([fauxAssistantMessage("default summary")]);
		expect((await harness.session.compact()).summary).toContain(`${path} summary`);
		await expect(harness.session.compact()).rejects.toThrow("Already compacted");
		await finishManualCompactionGate(gate, harness);
	});

	it("keeps a running tool through manual compaction: Nothing to compact", async () => {
		const { gate, harness } = await startManualCompactionGate();
		await expect(harness.session.compact()).rejects.toThrow("Nothing to compact");
		await finishManualCompactionGate(gate, harness);
	});

	it("holds a background completion while manual compaction waits for foreground abort cleanup", async () => {
		const run = createDeferredRunTool();
		const foreground = createGatedTool("foreground");
		const cleanup = Promise.withResolvers<undefined>();
		const tool: AgentTool = {
			...foreground.tool,
			execute: async (...args) => {
				try {
					return await foreground.tool.execute(...args);
				} finally {
					await cleanup.promise;
				}
			},
		};
		const harness = await setup([tool], [toolExtension(run.tool)]);
		await promptTool(harness, "deferred_run");
		const requestCount = harness.faux.state.callCount;
		const prompt = promptTool(harness, "foreground", ["history", "turn", "after completion"]);
		await foreground.started;
		harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });

		const compacting = harness.session.compact();
		try {
			expect(foreground.aborted()).toBe(true);
			run.finish();
			await flush();
			expect(harness.session.isStreaming).toBe(true);
			expect(harness.session.isCompacting).toBe(false);
			expect(harness.session.agent.getQueuedMessages().steering).toEqual([]);
			expect(await listWork(harness)).toEqual([
				{ id: run.runId(), description: "test-background run is awaiting delivery" },
			]);
		} finally {
			cleanup.resolve(undefined);
			await Promise.all([prompt, compacting]);
		}

		expect(completionText(await waitForCompletion(harness, "test-background"))).toBe("work output");
		await harness.session.waitForIdle();
		expect(harness.session.getLastAssistantText()).toBe("after completion");
		expect(harness.faux.state.callCount - requestCount).toBe(4);
		expect(
			harness.events.filter((e) => e.type === "agent_start" || e.type === "compaction_end").map((e) => e.type),
		).toEqual(["agent_start", "agent_start", "compaction_end", "agent_start"]);
	});

	async function startCompactionSettlement(outcome: "success" | "failure" | "cancellation") {
		const gate = createGatedTool();
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({}); store("step", 1); return "finished";`);
		await gate.started;
		harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });

		const summarizing = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		harness.setResponses([
			async () => {
				summarizing.resolve(undefined);
				await resume.promise;
				return outcome === "failure"
					? fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary failed" })
					: fauxAssistantMessage("summary");
			},
			fauxAssistantMessage("after completion"),
		]);

		const compacting = harness.session.compact();
		await summarizing.promise;
		gate.release();
		try {
			await vi.waitFor(async () => expect((await listWork(harness))[0]?.description).toContain("awaiting delivery"));
			expect(harness.session.isCompacting).toBe(true);
			expect(storeEntries(harness)).toHaveLength(0);
			expect(completions(harness)).toHaveLength(0);
			if (outcome === "cancellation") {
				harness.session.abortCompaction();
			}
		} finally {
			resume.resolve(undefined);
		}
		return { harness, compacting };
	}

	async function assertCompactionSettlementFinished(harness: Harness) {
		expect(completionText(await waitForCompletion(harness))).toMatch(/Output:\nfinished$/);
		expect(storeEntries(harness)).toEqual([{ set: { step: 1 }, delete: [] }]);
		await harness.session.waitForIdle();
		expect(harness.session.getLastAssistantText()).toBe("after completion");
	}

	it("delivers a tool that settles during manual compaction after success", async () => {
		const { harness, compacting } = await startCompactionSettlement("success");
		await expect(compacting).resolves.toBeDefined();
		await assertCompactionSettlementFinished(harness);
	});

	it.each(["failure", "cancellation"] as const)(
		"delivers a tool that settles during manual compaction after %s",
		async (outcome) => {
			const { harness, compacting } = await startCompactionSettlement(outcome);
			await expect(compacting).rejects.toThrow(outcome === "failure" ? "summary failed" : /abort|cancel/i);
			await assertCompactionSettlementFinished(harness);
		},
	);

	it("delivers a failure with its partial output", async () => {
		const harness = await setup();
		await launch(harness, `${BACKGROUND}text("partial");\nthrow new Error("boom");`, ["foreground done"]);

		const completion = await waitForCompletion(harness);
		expect(completion.details?.isError).toBe(true);
		const failedRunId = completion.details?.runId;
		if (failedRunId === undefined) {
			throw new Error("Expected failed runId");
		}
		expect(completion.content[0]).toEqual({
			type: "text",
			text: `Background run ${failedRunId} failed.\n`,
		});
		const text = completionText(completion);
		expect(text).toMatch(/^Script failed\n/);
		expect(text).toContain("partial");
		expect(text).toContain("Script error:\nError: boom");
		expect(usageEntries(harness)).toHaveLength(0);
	});

	it("parks a background run's nested call, completion, usage, and commit through a save hold", async () => {
		const run = createHoldAttemptTool(usage(30, 0.3));
		const second = createGatedTool("second");
		const harness = await setup([second.tool], [toolExtension(run.tool)]);
		await promptTool(harness, "hold_attempt", ["foreground done", "after completion"]);
		await run.started;

		const hold = await harness.session.acquireWorkingSession();
		try {
			expect(hold.sleepReady).toBe(false);
			const activeRunId = run.runId();
			if (activeRunId === undefined) {
				throw new Error("Expected active runId");
			}
			expect(hold.blockers).toContain(`Background run ${activeRunId} is active`);
			run.attempt();
			await run.attempted;
			// The attempted call waits for release before it reaches the nested pipeline.
			expect(second.starts()).toBe(0);
			expect(completions(harness, "test-background")).toHaveLength(0);
			expect(usageEntries(harness)).toHaveLength(0);
			expect(run.commits()).toBe(0);
		} finally {
			await hold.release();
		}

		await second.started;
		expect(second.starts()).toBe(1);
		second.release();
		const completion = await waitForCompletion(harness, "test-background");
		expect(completionText(completion)).toBe("second ran");
		expect(run.commits()).toBe(1);
		expect(usageEntries(harness)).toHaveLength(1);
	});

	it("reports a settled run that is waiting for delivery as a save blocker", async () => {
		const run = createDeferredRunTool(usage(40, 0.4));
		const saving = Promise.withResolvers<undefined>();
		const resumeSave = Promise.withResolvers<undefined>();
		const harness = await setup(
			[],
			[
				toolExtension(run.tool),
				(pi) => {
					pi.on("working_session_save", async () => {
						saving.resolve(undefined);
						await resumeSave.promise;
					});
				},
			],
		);
		await promptTool(harness, "deferred_run", ["foreground done", "after completion"]);
		await run.started;

		const pending = harness.session.acquireWorkingSession();
		await saving.promise;
		// The run settles while the save handler still holds collection, so its parked result, not
		// live compute, is the only record the snapshot would lose.
		run.finish();
		await flush();
		resumeSave.resolve(undefined);
		const hold = await pending;
		try {
			expect(hold.sleepReady).toBe(false);
			const awaitingRunId = run.runId();
			if (awaitingRunId === undefined) {
				throw new Error("Expected awaiting runId");
			}
			expect(hold.blockers).toContain(`Background run ${awaitingRunId} is awaiting delivery`);
			expect(usageEntries(harness)).toHaveLength(0);
			expect(completions(harness, "test-background")).toHaveLength(0);
		} finally {
			await hold.release();
		}

		const completion = await waitForCompletion(harness, "test-background");
		expect(completionText(completion)).toBe("work output");
		expect(usageEntries(harness)).toHaveLength(1);
		await flush();
		expect(completions(harness, "test-background")).toHaveLength(1);
		expect(usageEntries(harness)).toHaveLength(1);
	});

	type ReleaseOutcome = { kind: "fulfilled" } | { kind: "rejected"; reason: unknown };

	async function runDisposalUsageCase(releaseOnInvalidation: boolean) {
		const run = createDeferredRunTool(usage(40, 0.4));
		const harness = await setup([], [toolExtension(run.tool)]);
		await promptTool(harness, "deferred_run", ["foreground done"]);
		await run.started;

		const hold = await harness.session.acquireWorkingSession();
		let releaseOutcome: Promise<ReleaseOutcome> | undefined;
		if (releaseOnInvalidation) {
			hold.invalidated.addEventListener(
				"abort",
				() => {
					releaseOutcome = hold.release().then(
						(): ReleaseOutcome => ({ kind: "fulfilled" }),
						(reason: unknown): ReleaseOutcome => ({ kind: "rejected", reason }),
					);
				},
				{ once: true },
			);
		}
		run.finish();
		await flush();
		expect(usageEntries(harness)).toHaveLength(0);

		await harness.session.dispose();

		await vi.waitFor(() => expect(usageEntries(harness)).toHaveLength(1));
		expect(getUsageCostBreakdown(harness.sessionManager.getBranch())).toContainEqual({
			key: "Tools/summaries",
			cost: 0.4,
			tokens: 40,
		});
		expect(run.commits()).toBe(0);
		expect(completions(harness, "test-background")).toHaveLength(0);
		await hold.release();
		return { releaseOutcome, finalCompletions: completions(harness, "test-background") };
	}

	it("keeps settled usage on disposal, releasing from invalidation: false", async () => {
		const { finalCompletions } = await runDisposalUsageCase(false);
		expect(finalCompletions).toHaveLength(0);
	});

	it("keeps settled usage on disposal, releasing from invalidation: true", async () => {
		const { releaseOutcome, finalCompletions } = await runDisposalUsageCase(true);
		expect(await releaseOutcome).toEqual({ kind: "fulfilled" });
		expect(finalCompletions).toHaveLength(0);
	});

	it("reports a failed wake without re-parking an admitted completion or duplicating usage (PIF-377)", async () => {
		const run = createDeferredRunTool(usage(40, 0.4));
		const harness = await setup([], [toolExtension(run.tool)]);
		await promptTool(harness, "deferred_run", ["foreground done"]);
		await run.started;
		const errors: string[] = [];
		await harness.session.bindExtensions({
			onError: ({ event, error }) => {
				if (event === "background_run") {
					errors.push(error);
				}
			},
		});
		// A listener fails the foreground turn while a save waits for it to end.
		const turnStarted = Promise.withResolvers<undefined>();
		const answer = Promise.withResolvers<undefined>();
		harness.setResponses([
			async () => {
				turnStarted.resolve(undefined);
				await answer.promise;
				return fauxAssistantMessage("after completion");
			},
		]);
		let failed = false;
		harness.session.subscribe((event) => {
			if (event.type !== "agent_settled" || failed) {
				return;
			}
			failed = true;
			throw new Error("listener failed");
		});
		run.finish();
		await turnStarted.promise;
		const pending = harness.session.acquireWorkingSession();
		answer.resolve(undefined);
		const hold = await pending;
		expect(hold.blockers).toEqual([]);
		expect(hold.sleepReady).toBe(true);
		const wakeRunId = run.runId();
		if (wakeRunId === undefined) {
			throw new Error("Expected wake runId");
		}
		await vi.waitFor(() => expect(errors).toEqual([`Background run ${wakeRunId} failed: listener failed`]));
		expect(run.commits()).toBe(1);
		expect(usageEntries(harness)).toHaveLength(1);

		await harness.session.dispose();
		await flush();

		expect(usageEntries(harness)).toHaveLength(1);
		expect(completions(harness, "test-background")).toHaveLength(1);
	});

	it("records the usage of a run whose session is disposed before its receipt", async () => {
		const launched = Promise.withResolvers<undefined>();
		const receipt = Promise.withResolvers<undefined>();
		const harness = await setup(
			[],
			[
				toolExtension({
					name: "slow_receipt",
					label: "slow_receipt",
					description: "Starts a background run, then returns when the test allows it",
					parameters: Type.Object({}),
					execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
						ctx.runInBackground("test-background", async (signal) => {
							await new Promise<void>((resolve) => {
								signal.addEventListener(
									"abort",
									() => {
										resolve();
									},
									{ once: true },
								);
							});
							return { content: [{ type: "text", text: "stopped" }], details: undefined, usage: usage(40, 0.4) };
						});
						launched.resolve(undefined);
						await receipt.promise;
						return { content: [{ type: "text", text: "started" }], details: undefined };
					},
				}),
			],
		);
		harness.setResponses([fauxAssistantMessage([fauxToolCall("slow_receipt", {})], { stopReason: "toolUse" })]);
		const prompt = harness.session.prompt("go");
		await launched.promise;

		await harness.session.dispose();

		// The disposed session never persists the receipt; a cancelled run sends nothing, so it does not wait.
		await vi.waitFor(() => expect(usageEntries(harness)).toHaveLength(1));
		receipt.resolve(undefined);
		await prompt;
		expect(completions(harness, "test-background")).toHaveLength(0);
	});

	it("aborts the work of a run when the session aborts", async () => {
		const gate = createGatedTool();
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nstore("step", 1);\nreturn "never";`);
		await gate.started;
		expect(gate.starts()).toBe(1);

		await harness.session.abort();

		expect(gate.aborted()).toBe(true);
		expect(completions(harness)).toHaveLength(0);
		expect(storeEntries(harness)).toHaveLength(0);
		expect(usageEntries(harness)).toHaveLength(0);
	});

	it("accepts another completion while the first wake-up is still streaming (PIF-377)", async () => {
		const first = createGatedTool("first");
		const second = createGatedTool("second");
		const harness = await setup([first.tool, second.tool]);
		const woken = Promise.withResolvers<undefined>();
		const answer = Promise.withResolvers<undefined>();
		harness.setResponses([
			fauxAssistantMessage(
				["first", "second"].map((name) =>
					fauxToolCall(
						"codemode",
						{ code: `${BACKGROUND}await tools.${name}({}); store("${name}", 1)` },
						{ id: name },
					),
				),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("foreground done"),
			async () => {
				woken.resolve(undefined);
				await answer.promise;
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: 'text([load("first"), load("second")]); store("second", 2)',
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("both received"),
		]);
		await harness.session.prompt("launch both");
		await Promise.all([first.started, second.started]);
		first.release();
		await woken.promise;
		try {
			second.release();
			await vi.waitFor(() => expect(storeEntries(harness)).toHaveLength(2));
			expect(await listWork(harness)).toEqual([]);
			await harness.session.steer("draft");
			expect(harness.session.clearQueue("user")).toEqual({ steering: ["draft"], followUp: [] });
			expect(harness.session.agent.getQueuedMessages().steering).toMatchObject([
				{ role: "custom", details: { runId: "second" } },
			]);
		} finally {
			answer.resolve(undefined);
			await harness.session.waitForIdle();
		}
		expect(completions(harness)).toHaveLength(2);
		expect(storeEntries(harness).at(-1)).toMatchObject({ set: { second: 2 } });
		expect(getMessageText(getToolResult(harness, "codemode"))).toMatch(/\[\s*1,\s*1\s*\]/);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
	});

	it("hands off a completion to the foreground before a turn-boundary save (PIF-377)", async () => {
		const run = createDeferredRunTool();
		const harness = await setup([], [toolExtension(run.tool)]);
		await promptTool(harness, "deferred_run");
		await run.started;

		expect(harness.session.isIdle).toBe(true);
		expect(await listWork(harness)).toEqual([{ id: run.runId(), description: "test-background run is active" }]);

		const woken = Promise.withResolvers<undefined>();
		const answer = Promise.withResolvers<undefined>();
		harness.setResponses([
			async () => {
				woken.resolve(undefined);
				await answer.promise;
				return fauxAssistantMessage("after completion");
			},
		]);
		run.finish();
		await woken.promise;
		let idle = false;
		const wait = harness.session.waitForIdle().then(() => {
			idle = true;
			return true;
		});
		const active = await listWork(harness);
		const saving = harness.session.acquireWorkingSession({ boundary: "turn" });
		answer.resolve(undefined);
		const hold = await saving;
		try {
			expect(hold.boundary).toBe("turn");
			expect(hold.blockers).toEqual(["Agent continuation remains active"]);
			expect(active).toEqual([]);
			expect(idle).toBe(false);
			expect(completions(harness, "test-background")).toHaveLength(1);
			expect(harness.session.isIdle).toBe(false);
		} finally {
			await hold.release();
		}
		await wait;
		expect(harness.session.isIdle).toBe(true);
		expect(harness.session.isSettling).toBe(false);
		expect(await listWork(harness)).toEqual([]);
		expect(harness.session.getLastAssistantText()).toBe("after completion");
	});

	it("keeps a completion admitted during settlement visible to the host idle rule (PIF-377)", async () => {
		const run = createDeferredRunTool();
		const settling = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		const harness = await setup(
			[],
			[
				toolExtension(run.tool),
				(pi) => {
					pi.on("agent_settled", async () => {
						settling.resolve(undefined);
						await resume.promise;
					});
				},
			],
		);
		const prompt = promptTool(harness, "deferred_run", ["foreground done", "after completion"]);
		await settling.promise;
		try {
			run.finish();
			await vi.waitFor(async () => expect(await listWork(harness)).toEqual([]));
			await harness.session.waitForIdle();
			expect(await listWork(harness)).toEqual([]);
			expect(harness.session.isIdle).toBe(true);
			expect(harness.session.isSettling).toBe(true);
			expect(completions(harness, "test-background")).toHaveLength(0);
		} finally {
			resume.resolve(undefined);
			await prompt;
		}
		expect(harness.session.isSettling).toBe(false);
		expect(completions(harness, "test-background")).toHaveLength(1);
		expect(harness.session.getLastAssistantText()).toBe("after completion");
	});

	it.each(["abort", "reload", "navigateTree"] as const)(
		"lets a background-woken agent_settled handler %s without joining its own run (PIF-377)",
		async (action) => {
			const gate = createGatedTool();
			let settledWork: Awaited<ReturnType<typeof listWork>> | undefined;
			let returned = false;
			const harness = await setup(
				[gate.tool],
				[
					(pi) => {
						pi.on("agent_settled", async () => {
							if (completions(harness).length === 0) {
								return;
							}
							settledWork = await listWork(harness);
							if (action === "navigateTree") {
								const prompt = harness.sessionManager.getBranch().find((entry) => entry.type === "message");
								if (!prompt) {
									throw new Error("Expected prompt entry");
								}
								await harness.session.navigateTree(prompt.id);
							} else {
								await harness.session[action]();
							}
							returned = true;
						});
					},
				],
			);
			await launch(harness, `${BACKGROUND}await tools.gated({});`);
			await gate.started;
			gate.release();
			await vi.waitFor(() => expect(returned).toBe(true));
			expect(settledWork).toEqual([]);
			expect(harness.session.isSettling).toBe(false);
			expect(harness.session.getLastAssistantText()).toBe(
				action === "navigateTree" ? undefined : "after completion",
			);
		},
	);

	it("cancels one listed run without a completion and leaves the other running", async () => {
		const gate = createGatedTool();
		const run = createDeferredRunTool();
		const harness = await setup([gate.tool], [toolExtension(run.tool)]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nstore("step", 1);\nreturn "never";`, [
			"foreground done",
		]);
		await gate.started;
		const script = getToolResult(harness, "codemode").toolCallId;
		await promptTool(harness, "deferred_run", ["second foreground done", "after completion"]);
		await run.started;

		const work = await harness.session.getBackgroundWork();
		expect(work.map(({ id, description }) => ({ id, description }))).toEqual([
			{ id: script, description: `${CODEMODE_BACKGROUND_COMPLETION_TYPE} run is active` },
			{ id: run.runId(), description: "test-background run is active" },
		]);
		await work[0].cancel();

		expect(gate.aborted()).toBe(true);
		expect(await listWork(harness)).toEqual([{ id: run.runId(), description: "test-background run is active" }]);
		run.finish();
		const completion = await waitForCompletion(harness, "test-background");
		expect(completionText(completion)).toBe("work output");
		await vi.waitFor(() => expect(harness.session.getLastAssistantText()).toBe("after completion"));
		await harness.session.waitForIdle();
		await flush();
		expect(await listWork(harness)).toEqual([]);
		expect(completions(harness)).toHaveLength(0);
		expect(storeEntries(harness)).toHaveLength(0);
	});

	it("lists background work during a save hold without invalidating the save or writing", async () => {
		const run = createDeferredRunTool();
		const harness = await setup(
			[],
			[
				toolExtension(run.tool),
				(pi) => {
					pi.on("background_work", () => ({
						work: [{ id: "reported", description: "extension work", cancel: async () => undefined }],
					}));
				},
			],
		);
		await promptTool(harness, "deferred_run", ["foreground done", "after completion"]);
		await run.started;

		const hold = await harness.session.acquireWorkingSession();
		try {
			const entries = harness.sessionManager.getEntries().length;
			expect(await listWork(harness)).toEqual([
				{ id: run.runId(), description: "test-background run is active" },
				{ id: "reported", description: "extension work" },
			]);
			expect(hold.invalidated.aborted).toBe(false);
			expect(harness.sessionManager.getEntries()).toHaveLength(entries);
		} finally {
			await hold.release();
		}
		run.finish();
		await waitForCompletion(harness, "test-background");
	});

	it.each(["cancel", "dispose"] as const)(
		"does not deliver a completion or trigger a turn when %s runs during pending-instruction delivery",
		async (action) => {
			let subDirs: Array<{ dir: string; content: string }> = [];
			const eventBus = createEventBus();
			const runStarted = Promise.withResolvers<undefined>();
			const finishRun = Promise.withResolvers<undefined>();
			const queuedStarted = Promise.withResolvers<undefined>();
			const finishQueued = Promise.withResolvers<undefined>();
			const firstTool: ToolDefinition = {
				name: "scoped_run",
				label: "scoped_run",
				description: "Reads two scoped directories in a background run",
				parameters: Type.Object({}),
				execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
					ctx.runInBackground("first-bg", async () => {
						await ctx.executeTool("read", { path: join(subDirs[0].dir, "note.txt") });
						await ctx.executeTool("read", { path: join(subDirs[1].dir, "note.txt") });
						runStarted.resolve(undefined);
						await finishRun.promise;
						return { content: [{ type: "text", text: "first output" }], details: undefined };
					});
					return { content: [{ type: "text", text: "started first" }], details: undefined };
				},
			};
			const queuedTool: ToolDefinition = {
				name: "queued_run",
				label: "queued_run",
				description: "Second background run queued behind the first",
				parameters: Type.Object({}),
				execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
					ctx.runInBackground("second-bg", async () => {
						queuedStarted.resolve(undefined);
						await finishQueued.promise;
						return { content: [{ type: "text", text: "second output" }], details: undefined };
					});
					return { content: [{ type: "text", text: "started second" }], details: undefined };
				},
			};
			const extensionsResult = await createTestExtensionsResult(
				[toolExtension(firstTool), toolExtension(queuedTool)],
				process.cwd(),
				eventBus,
			);
			const baseLoader = createTestResourceLoader({ extensionsResult, eventBus });
			const resourceLoader = {
				...baseLoader,
				loadScopedContextFiles: (targets: ScopedContextTargets) => ({
					files: subDirs
						.filter(({ dir }) => targets.has(dir))
						.map(({ dir, content }) => ({ path: join(dir, "AGENTS.md"), content })),
					missing: new Set<string>(),
				}),
			};
			const harness = await createHarness({
				initialActiveToolNames: ["read", "scoped_run", "queued_run"],
				resourceLoader,
			});
			harnesses.push(harness);

			const root = realpathSync(harness.tempDir);
			subDirs = ["a", "b"].map((name) => {
				const dir = join(root, name);
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "note.txt"), `note ${name}`);
				return { dir, content: `rule ${name}` };
			});

			await promptTool(harness, "scoped_run", ["first foreground done"]);
			await runStarted.promise;
			await promptTool(harness, "queued_run", ["second foreground done"]);
			await queuedStarted.promise;

			const instructionSending = Promise.withResolvers<undefined>();
			const releaseInstruction = Promise.withResolvers<undefined>();
			let instructionCalls = 0;
			const originalSendCustomMessage = harness.session.sendCustomMessage.bind(harness.session);
			const sendSpy = vi.spyOn(harness.session, "sendCustomMessage").mockImplementation(async (message, options) => {
				instructionCalls++;
				if (instructionCalls === 1) {
					instructionSending.resolve(undefined);
					await releaseInstruction.promise;
				}
				return originalSendCustomMessage(message, options);
			});
			const assertCancelled = async (agentStartsBefore: number) => {
				const secondCompletion = await waitForCompletion(harness, "second-bg");
				expect(completionText(secondCompletion)).toBe("second output");
				await vi.waitFor(() => expect(harness.session.getLastAssistantText()).toBe("after second"));
				await harness.session.waitForIdle();
				expect(await listWork(harness)).toEqual([]);
				expect(completions(harness, "first-bg")).toHaveLength(0);
				expect(instructionCalls).toBe(1);
				expect(harness.eventsOfType("agent_start")).toHaveLength(agentStartsBefore + 1);
			};
			const assertDisposed = async (agentStartsBefore: number) => {
				await vi.waitFor(async () => expect(await listWork(harness)).toEqual([]));
				await flush();
				expect(completions(harness, "first-bg")).toHaveLength(0);
				expect(completions(harness, "second-bg")).toHaveLength(0);
				expect(instructionCalls).toBe(1);
				expect(harness.eventsOfType("agent_start")).toHaveLength(agentStartsBefore);
				expect(harness.getPendingResponseCount()).toBe(1);
			};
			const runCancel = async () => {
				const work = await harness.session.getBackgroundWork();
				const firstWork = work.find((item) => item.description.startsWith("first-bg "));
				if (!firstWork) {
					throw new Error("Expected first-bg work item");
				}
				await firstWork.cancel();
			};
			try {
				finishRun.resolve(undefined);
				await instructionSending.promise;
				finishQueued.resolve(undefined);
				await vi.waitFor(async () =>
					expect((await listWork(harness)).map((item) => item.description)).toContain(
						"second-bg run is awaiting delivery",
					),
				);
				const agentStartsBefore = harness.eventsOfType("agent_start").length;
				harness.setResponses([fauxAssistantMessage("after second")]);

				if (action === "cancel") {
					await runCancel();
				} else {
					await harness.session.dispose();
				}

				releaseInstruction.resolve(undefined);

				if (action === "cancel") {
					await assertCancelled(agentStartsBefore);
				} else {
					await assertDisposed(agentStartsBefore);
				}
			} finally {
				releaseInstruction.resolve(undefined);
				sendSpy.mockRestore();
			}
		},
	);

	it("aborts the work of a run when the session is disposed", async () => {
		const gate = createGatedTool();
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nstore("step", 1);\nreturn "never";`);
		await gate.started;
		expect(gate.starts()).toBe(1);

		await harness.session.dispose();

		await vi.waitFor(() => expect(gate.aborted()).toBe(true));
		expect(storeEntries(harness)).toHaveLength(0);
	});

	it("stops a run when the session tree navigates away from its branch", async () => {
		const gate = createGatedTool();
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nstore("step", 1);\nreturn "never";`, [
			"foreground done",
		]);
		await gate.started;

		const firstPrompt = harness.sessionManager.getBranch().find((entry) => entry.type === "message");
		if (!firstPrompt) {
			throw new Error("No first prompt entry");
		}
		await harness.session.navigateTree(firstPrompt.id);

		expect(gate.aborted()).toBe(true);
		expect(completions(harness)).toHaveLength(0);
		expect(storeEntries(harness)).toHaveLength(0);
		expect(usageEntries(harness)).toHaveLength(0);
	});

	it("keeps a run alive when tree navigation is rejected", async () => {
		const gate = createGatedTool();
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nreturn "kept";`, ["foreground done"]);

		await gate.started;
		await expect(harness.session.navigateTree("entry-that-does-not-exist")).rejects.toThrow(/not found/);
		expect(gate.aborted()).toBe(false);
		expect(completions(harness)).toHaveLength(0);

		gate.release();
		const completion = await waitForCompletion(harness);
		expect(completionText(completion)).toMatch(/Output:\nkept$/);
	});

	it("stops a run and records nothing it did not finish when extensions reload", async () => {
		const gate = createGatedTool();
		const harness = await setup([gate.tool]);
		await launch(harness, `${BACKGROUND}await tools.gated({});\nstore("step", 1);\nreturn "never";`, [
			"foreground done",
		]);
		await gate.started;

		await harness.session.reload();

		expect(gate.aborted()).toBe(true);
		expect(completions(harness)).toHaveLength(0);
		expect(storeEntries(harness)).toHaveLength(0);
		expect(usageEntries(harness)).toHaveLength(0);
	});

	it("rejects a run from a tool call that already returned, and later runs still deliver", async () => {
		const gate = createGatedTool("gated");
		let retained: { runInBackground: (type: string, work: () => Promise<never>) => string } | undefined;
		const harness = await setup(
			[gate.tool],
			[
				(pi) =>
					pi.registerTool({
						name: "retain",
						label: "retain",
						description: "Keeps its context after the call returns",
						parameters: Type.Object({}),
						execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
							retained = ctx;
							return { content: [{ type: "text", text: "kept" }], details: undefined };
						},
					}),
			],
		);
		await promptTool(harness, "retain");

		const retainedContext = retained;
		if (!retainedContext) {
			throw new Error("Expected retained context");
		}
		expect(() =>
			retainedContext.runInBackground("test-background", async () => {
				throw new Error("never runs");
			}),
		).toThrow("runInBackground() is only available to the model-issued tool call that is running");

		await launch(harness, `${BACKGROUND}await tools.gated({});\nreturn "later";`);
		await gate.started;
		gate.release();
		const completion = await waitForCompletion(harness);
		expect(completionText(completion)).toMatch(/Output:\nlater$/);
	});

	it("gives a late background call the run's signal, so cancelling the run releases its hook", async () => {
		const waiting = createGatedTool("waiting");
		const guarded = createGatedTool("guarded");
		let hookSignal: AbortSignal | undefined;
		let hookAborted = false;
		const harness = await setup(
			[waiting.tool, guarded.tool],
			[
				(pi) => {
					pi.on("tool_call", async (event, ctx) => {
						if (event.toolName !== "guarded") {
							return;
						}
						hookSignal = ctx.signal;
						await new Promise<void>((resolve) => {
							if (ctx.signal?.aborted === true) {
								hookAborted = true;
								resolve();
								return;
							}
							ctx.signal?.addEventListener(
								"abort",
								() => {
									hookAborted = true;
									resolve();
								},
								{ once: true },
							);
						});
					});
				},
			],
		);
		await launch(harness, `${BACKGROUND}await tools.waiting({});\nawait tools.guarded({});\nreturn "never";`, [
			"foreground done",
		]);
		await waiting.started;
		expect(harness.session.getLastAssistantText()).toBe("foreground done");

		waiting.release();
		await vi.waitFor(() => expect(hookSignal).toBeDefined());
		expect(guarded.starts()).toBe(0);

		// Navigation cancels only this run; the session's own signal stays live, so the hook can only
		// be released by the signal of the run that made the call.
		const firstPrompt = harness.sessionManager.getBranch().find((entry) => entry.type === "message");
		if (!firstPrompt) {
			throw new Error("No first prompt entry");
		}
		await harness.session.navigateTree(firstPrompt.id);

		expect(hookAborted).toBe(true);
		expect(hookSignal?.aborted).toBe(true);
		expect(guarded.starts()).toBe(0);
		const hold = await harness.session.acquireWorkingSession();
		await hold.release();
	});

	it("rejects a second run for the same tool call", async () => {
		const harness = await setup(
			[],
			[
				(pi) =>
					pi.registerTool({
						name: "double",
						label: "double",
						description: "Starts two background runs",
						parameters: Type.Object({}),
						execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
							const work = async () => ({
								content: [{ type: "text" as const, text: "ran" }],
								details: undefined,
							});
							ctx.runInBackground("test-background", work);
							let duplicate = "";
							try {
								ctx.runInBackground("test-background", work);
							} catch (error) {
								duplicate = error instanceof Error ? error.message : String(error);
							}
							return { content: [{ type: "text", text: duplicate }], details: undefined };
						},
					}),
			],
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("double", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = harness.session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "double",
		);
		const firstContent = result?.content[0];
		expect(firstContent?.type === "text" ? firstContent.text : undefined).toMatch(
			/^Background run .+ is already active$/,
		);
		await vi.waitFor(() =>
			expect(
				harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === "test-background",
				),
			).toHaveLength(1),
		);
	});

	it("rejects a run started by a nested call", async () => {
		const harness = await setup(
			[],
			[
				(pi) =>
					pi.registerTool({
						name: "nested_launch",
						label: "nested_launch",
						description: "Tries to start a background run from a nested call",
						parameters: Type.Object({}),
						execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
							try {
								ctx.runInBackground("test-background", async () => ({
									content: [{ type: "text" as const, text: "ran" }],
									details: undefined,
								}));
							} catch (error) {
								return {
									content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
									details: undefined,
								};
							}
							return { content: [{ type: "text", text: "started" }], details: undefined };
						},
					}),
			],
		);
		await launch(harness, `return await tools.nested_launch({});`, ["foreground done"]);

		expect(getMessageText(getToolResult(harness, "codemode"))).toContain(
			"runInBackground() is only available to the model-issued tool call that is running",
		);
	});

	it("records model and descendant nested usage of a background script once", async () => {
		const judge: ClassifierModel<"test-classifier"> = {
			type: "classifier",
			id: "judge",
			name: "Judge",
			api: "test-classifier",
			provider: "scorer",
			baseUrl: "https://classifier.test/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
		};
		const inner: AgentTool = {
			name: "inner",
			label: "inner",
			description: "Reports usage",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "inner ran" }], details: {}, usage: usage(20, 0.2) }),
		};
		const outer: ToolDefinition = {
			name: "outer",
			label: "outer",
			description: "Calls another tool",
			parameters: Type.Object({}),
			execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
				const outcome = await ctx.executeTool("inner", {});
				return { content: [{ type: "text", text: getMessageText(outcome.result) }], details: undefined };
			},
		};
		const harness = await setup([inner], [toolExtension(outer)]);
		harness.session.modelRuntime.registerProvider("scorer", {
			apiKey: "secret-key",
			models: [judge],
			classifiers: {
				"test-classifier": {
					classify: async (model) => ({
						api: model.api,
						provider: model.provider,
						model: model.id,
						answers: { approved: { type: "bool", probability: 1 } },
						usage: usage(7, 0.07),
						stopReason: "stop",
						timestamp: 0,
					}),
				},
			},
		});

		await launch(
			harness,
			`${BACKGROUND}const answer = await models.classify({ provider: "scorer", id: "judge" }, { state: { text: "x" }, questions: { approved: { type: "bool", instructions: "Approve?", criteria: { true: "yes", false: "no" } } } });\nawait tools.outer({});\nreturn answer.answers.approved.probability;`,
		);

		const completion = await waitForCompletion(harness);
		expect(completionText(completion)).toMatch(/Output:\n1$/);
		expect(completion.details?.nestedCalls?.calls.map((call) => call.name)).toEqual(["outer", "inner"]);
		expect(completion.details?.resultDetails?.calls.map((call) => call.name)).toEqual(["models.classify", "outer"]);
		const entries = usageEntries(harness);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ usage: { totalTokens: 27 } });
		expect(getUsageCostBreakdown(harness.sessionManager.getBranch())).toContainEqual({
			key: "Tools/summaries",
			cost: 0.27,
			tokens: 27,
		});
	});

	it("normalizes the completion's images like a tool result", async () => {
		const imageRun: ToolDefinition = {
			name: "image_run",
			label: "image_run",
			description: "Delivers an image",
			parameters: Type.Object({}),
			execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
				ctx.runInBackground("test-background", async () => ({
					content: [{ type: "image" as const, data: createTinyBmp(), mimeType: "image/bmp" }],
					details: undefined,
				}));
				return { content: [{ type: "text", text: "started" }], details: undefined };
			},
		};
		const harness = await setup([], [toolExtension(imageRun)]);
		await promptTool(harness, "image_run", ["foreground done", "after completion"]);

		await vi.waitFor(() => expect(completions(harness, "test-background")).toHaveLength(1));
		const completion = completions(harness, "test-background")[0];
		if (typeof completion.content === "string") {
			throw new Error("No image completion");
		}
		const image = completion.content.find((block) => block.type === "image");
		expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(completion.content.map((block) => block.type)).toEqual(["text", "image", "text"]);
		expect(getMessageText(completion)).toContain("[Image converted from image/bmp to image/png.]");
	});

	it("runs sequential nested calls of a background script one at a time", async () => {
		let running = 0;
		let maxRunning = 0;
		const slowSchema = Type.Object({ note: Type.String() });
		const slow: AgentTool<typeof slowSchema> = {
			name: "slow",
			label: "slow",
			description: "Runs one at a time",
			executionMode: "sequential",
			parameters: slowSchema,
			execute: async (_id, params) => {
				running++;
				maxRunning = Math.max(maxRunning, running);
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 20);
				});
				running--;
				return { content: [{ type: "text", text: params.note }], details: {} };
			},
		};
		const harness = await setup([slow]);
		await launch(
			harness,
			`${BACKGROUND}const notes = await Promise.all([tools.slow({ note: "a" }), tools.slow({ note: "b" })]);\nreturn notes.join(",");`,
		);

		const completion = await waitForCompletion(harness);
		expect(maxRunning).toBe(1);
		expect(completionText(completion)).toMatch(/Output:\na,b$/);
	});

	it("commits overlapping background store writes and charges each nested tool once (PIF-493)", async () => {
		const firstUsage = usage(10, 0.1);
		const secondUsage = usage(20, 0.2);
		const first = createGatedTool("first", firstUsage);
		const second = createGatedTool("second", secondUsage);
		const harness = await setup([first.tool, second.tool]);
		const makeScript = (toolName: string, prefix: string) =>
			`${BACKGROUND}await tools.${toolName}({});\nfor (let i = 0; i < 3; i++) store("${prefix}_" + i, "x".repeat(200_000));\nreturn "${prefix}";`;
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", { code: makeScript("first", "bg_a") }, { id: "bg-a" }),
					fauxToolCall("codemode", { code: makeScript("second", "bg_b") }, { id: "bg-b" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("foreground done"),
			fauxAssistantMessage("after first"),
			fauxAssistantMessage("after second"),
		]);
		await harness.session.prompt("launch two background store scripts");
		await first.started;
		await second.started;
		expect(storeEntries(harness)).toHaveLength(0);

		first.release();
		await vi.waitFor(() => expect(completions(harness)).toHaveLength(1));
		expect(completions(harness)[0].details?.isError).toBe(false);
		expect(storeEntries(harness)).toHaveLength(1);

		second.release();
		await vi.waitFor(() => expect(completions(harness)).toHaveLength(2));
		await harness.session.waitForIdle();

		const results = completions(harness);
		expect(results.map((completion) => completion.details)).toMatchObject([
			{ runId: "bg-a", isError: false, nestedCalls: { calls: [{ name: "first", status: "ok" }] } },
			{ runId: "bg-b", isError: false, nestedCalls: { calls: [{ name: "second", status: "ok" }] } },
		]);
		expect(results.map(completionText)).toEqual([
			expect.stringMatching(/^Script completed\n.*\nOutput:\nbg_a$/),
			expect.stringMatching(/^Script completed\n.*\nOutput:\nbg_b$/),
		]);
		expect(storeEntries(harness)).toEqual(
			["bg_a", "bg_b"].map((prefix) => ({
				set: Object.fromEntries([0, 1, 2].map((i) => [`${prefix}_${i}`, "x".repeat(200_000)])),
				delete: [],
			})),
		);
		expect([first.starts(), second.starts()]).toEqual([1, 1]);
		expect(usageEntries(harness).map(({ note, usage: reported }) => ({ note, usage: reported }))).toEqual([
			{ note: "background bg-a", usage: firstUsage },
			{ note: "background bg-b", usage: secondUsage },
		]);
		expect(harness.session.getSessionStats().cost).toBeCloseTo(0.3, 6);
	});
});
