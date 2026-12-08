import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	CompactBoundary,
	CompactBoundaryOptions,
	CompactionResult,
	CompactOptions,
	ExtensionContext,
	SessionCompactEvent,
} from "../../src/index.ts";
import { createToolSearchExtension } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const boundary: CompactBoundary = { summary: "New context", firstKeptEntryId: null, details: { source: "extension" } };

function compactFromExtension(ctx: ExtensionContext, boundary: CompactBoundary): Promise<CompactionResult> {
	return new Promise((onComplete, onError) => ctx.compact({ boundary, onComplete, onError }));
}

describe("direct compaction boundaries", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function setup(options?: HarnessOptions) {
		const context = Promise.withResolvers<ExtensionContext>();
		const beforeCompact = vi.fn();
		const compactEvents: SessionCompactEvent[] = [];
		const harness = await createHarness({
			...options,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => context.resolve(ctx));
					pi.on("session_before_compact", beforeCompact);
					pi.on("session_compact", (event) => {
						compactEvents.push(event);
					});
				},
				...(options?.extensionFactories ?? []),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return { ...harness, ctx: await context.promise, beforeCompact, compactEvents };
	}

	it("saves a self-retaining boundary on a tiny window without a model", async () => {
		const h = await setup();
		vi.spyOn(h.session, "model", "get").mockReturnValue(undefined);
		h.sessionManager.appendMessage({ role: "system", content: "System instruction", timestamp: 1 });
		h.sessionManager.appendMessage({ role: "user", content: "Tiny", timestamp: 2 });
		expect(h.session.model).toBeUndefined();
		expect(Reflect.get(codingAgent, "supportsCompactBoundary")).toBe(true);

		const result = await compactFromExtension(h.ctx, boundary);
		const entry = h.sessionManager.getBranch().at(-1);
		expect(entry).toMatchObject({
			type: "compaction",
			summary: boundary.summary,
			firstKeptEntryId: entry?.id,
			details: boundary.details,
		});
		expect(result).toMatchObject({ ...boundary, firstKeptEntryId: entry?.id });
		expect(result.tokensBefore).toBeGreaterThan(0);
		expect(result.estimatedTokensAfter).toBeGreaterThan(0);
		expect(h.session.messages.map((message) => message.role)).toEqual(["system", "compactionSummary"]);
		expect(h.faux.state.callCount).toBe(0);
		expect(h.beforeCompact).not.toHaveBeenCalled();
		expect(h.eventsOfType("compaction_start")).toEqual([{ type: "compaction_start", reason: "manual" }]);
		expect(h.compactEvents).toEqual([
			{ type: "session_compact", reason: "manual", compactionEntry: entry, fromExtension: true, willRetry: false },
		]);
		expect(h.eventsOfType("compaction_end")).toEqual([
			{ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false },
		]);
	});

	it("retains a valid tail, then resets from a compaction leaf and prunes tools loaded by tool_search", async () => {
		const h = await setup({
			initialActiveToolNames: ["tool_search"],
			extensionFactories: [
				createToolSearchExtension(),
				(pi) => {
					pi.registerTool({
						name: "metrics_query",
						label: "metrics_query",
						description: "Query metrics",
						parameters: Type.Object({}),
						exposure: "deferred",
						execute: async () => ({ content: [], details: undefined }),
					});
				},
			],
		});
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "metrics_query" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Find metrics");
		const kept = h.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		if (!kept) throw new Error("Missing user entry");
		expect(h.session.getActiveToolNames()).toEqual(["tool_search", "metrics_query"]);

		const calls = h.faux.state.callCount;
		const first = await h.session.compactBoundary({ summary: "Keep the tail", firstKeptEntryId: kept.id });
		const prior = h.sessionManager.getBranch().at(-1);
		expect(prior?.type).toBe("compaction");
		expect(first.firstKeptEntryId).toBe(kept.id);
		expect(h.session.messages.filter((message) => message.role === "user").map(getMessageText)).toEqual([
			"Find metrics",
		]);
		expect(h.session.getActiveToolNames()).toEqual(["tool_search", "metrics_query"]);

		const second = await h.session.compactBoundary(boundary);
		const latest = h.sessionManager.getBranch().at(-1);
		expect(latest).toMatchObject({ type: "compaction", parentId: prior?.id, firstKeptEntryId: latest?.id });
		expect(second.firstKeptEntryId).toBe(latest?.id);
		expect(h.session.messages.map((message) => message.role)).toEqual(["system", "compactionSummary"]);
		expect(h.session.getActiveToolNames()).toEqual(["tool_search"]);
		expect(h.faux.state.callCount).toBe(calls);
		expect(h.beforeCompact).not.toHaveBeenCalled();
	});

	it("rejects a missing or off-branch ID and conflicting JS options without changing the journal", async () => {
		const h = await setup();
		const root = h.sessionManager.appendMessage({ role: "user", content: "Root", timestamp: 1 });
		const other = h.sessionManager.appendMessage({ role: "user", content: "Other branch", timestamp: 2 });
		h.sessionManager.branch(root);
		h.sessionManager.appendMessage({ role: "user", content: "Active branch", timestamp: 3 });
		const before = h.sessionManager.getEntries();
		const currentLeaf = h.sessionManager.getBranch().at(-1)?.id;
		for (const id of ["missing", other]) {
			await expect(compactFromExtension(h.ctx, { ...boundary, firstKeptEntryId: id })).rejects.toThrow(
				`Entry ${id} is not on the current branch`,
			);
		}
		await expect(
			new Promise<CompactionResult>((onComplete, onError) => {
				const untypedOptions = { boundary, customInstructions: "Incompatible", onComplete, onError };
				Reflect.apply(h.ctx.compact, h.ctx, [untypedOptions]);
			}),
		).rejects.toThrow("cannot include both boundary and customInstructions");
		expect(h.sessionManager.getEntries()).toEqual(before);
		expect(h.sessionManager.getBranch().at(-1)?.id).toBe(currentLeaf);
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		expect(h.eventsOfType("compaction_end")).toEqual([]);
		expect(h.compactEvents).toEqual([]);
	});

	it("still forwards custom instructions through ordinary compaction", async () => {
		const h = await setup({
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: `Instructions: ${event.customInstructions}`,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		h.setResponses([fauxAssistantMessage("Earlier answer"), fauxAssistantMessage("Recent answer")]);
		await h.session.prompt("Earlier question");
		await h.session.prompt("Recent question");

		const result = await new Promise<CompactionResult>((onComplete, onError) => {
			h.ctx.compact({ customInstructions: "Focus on the recent question", onComplete, onError });
		});
		expect(result.summary).toBe("Instructions: Focus on the recent question");
		expect(h.beforeCompact).toHaveBeenCalledOnce();
		expect(h.faux.state.callCount).toBe(2);
	});

	it("rejects while streaming, settling or compacting without aborting work, then delivers background output after reset", async () => {
		const releaseRun = Promise.withResolvers<void>();
		const streaming = Promise.withResolvers<void>();
		const releaseTurn = Promise.withResolvers<void>();
		const settledAttempt = Promise.withResolvers<unknown>();
		const compactingAttempt = Promise.withResolvers<unknown>();
		let backgroundSignal: AbortSignal | undefined;
		let tryWhileSettling = false;
		const h = await setup({
			initialActiveToolNames: ["start_background"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "start_background",
						label: "start_background",
						description: "Start background work",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx) => {
							ctx.runInBackground("boundary-background", async (signal) => {
								backgroundSignal = signal;
								await releaseRun.promise;
								return { content: [{ type: "text", text: "Background output" }], details: undefined };
							});
							return { content: [{ type: "text", text: "Started" }], details: undefined };
						},
					});
					pi.on("agent_settled", (_event, ctx) => {
						if (tryWhileSettling) {
							tryWhileSettling = false;
							settledAttempt.resolve(compactFromExtension(ctx, boundary).catch((error: unknown) => error));
						}
					});
					pi.on("session_compact", async (_event, ctx) => {
						compactingAttempt.resolve(await compactFromExtension(ctx, boundary).catch((error: unknown) => error));
					});
				},
			],
		});
		const abort = vi.spyOn(h.session, "abort");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("start_background", {}), { stopReason: "toolUse" }),
			async () => {
				streaming.resolve();
				await releaseTurn.promise;
				return fauxAssistantMessage("Foreground completed");
			},
			fauxAssistantMessage("Received background output"),
		]);
		tryWhileSettling = true;
		const turn = h.session.prompt("Start work");
		try {
			await streaming.promise;
			await expect(compactFromExtension(h.ctx, boundary)).rejects.toThrow("Wait for the current turn to finish");
		} finally {
			releaseTurn.resolve();
		}
		await turn;
		expect(await settledAttempt.promise).toMatchObject({ message: expect.stringContaining("current turn") });
		expect(h.eventsOfType("compaction_start")).toEqual([]);
		expect(h.eventsOfType("compaction_end")).toEqual([]);
		expect(await h.session.getBackgroundWork()).toHaveLength(1);

		await compactFromExtension(h.ctx, boundary);
		expect(await compactingAttempt.promise).toMatchObject({
			message: expect.stringContaining("current compaction or tree navigation"),
		});
		expect(h.eventsOfType("compaction_start")).toHaveLength(1);
		expect(h.eventsOfType("compaction_end")).toHaveLength(1);
		expect(h.compactEvents).toHaveLength(1);
		expect(abort).not.toHaveBeenCalled();
		expect(backgroundSignal?.aborted).toBe(false);
		expect(await h.session.getBackgroundWork()).toHaveLength(1);
		releaseRun.resolve();
		await vi.waitFor(() => {
			expect(h.session.messages.map((message) => message.role)).toEqual([
				"system",
				"compactionSummary",
				"custom",
				"assistant",
			]);
			expect(h.session.messages.map(getMessageText)).toContain("Received background output");
		});
		expect(h.session.messages.filter((message) => message.role === "custom").map(getMessageText)).toEqual([
			expect.stringContaining("Background output"),
		]);
	});

	it("rejects orphaned toolResult cuts, malformed JS boundaries, compaction_start aborts, and reentrant compaction_end calls", async () => {
		const h = await setup({
			initialActiveToolNames: ["noop_tool"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "noop_tool",
						label: "noop_tool",
						description: "No-op tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
					});
				},
			],
		});
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("noop_tool", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);
		await h.session.prompt("Run tool");
		const branch = h.sessionManager.getBranch();
		const toolResultEntry = branch.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		if (!toolResultEntry) throw new Error("Missing toolResult entry");
		const beforeEntries = h.sessionManager.getEntries();

		// Reject direct cut at a toolResult
		await expect(compactFromExtension(h.ctx, { ...boundary, firstKeptEntryId: toolResultEntry.id })).rejects.toThrow(
			"cannot start a retained tail with a toolResult message",
		);

		// Reject malformed JS boundary without mutating session or breaking later resets
		await expect(
			new Promise<CompactionResult>((onComplete, onError) => {
				const malformed = { boundary: { firstKeptEntryId: null }, onComplete, onError };
				Reflect.apply(h.ctx.compact, h.ctx, [malformed]);
			}),
		).rejects.toThrow("Compaction boundary summary must be a string");
		expect(h.sessionManager.getEntries()).toEqual(beforeEntries);

		// Honor synchronous abortCompaction() from a compaction_start listener
		let abortOnce = true;
		const unsubAbort = h.session.subscribe((event) => {
			if (event.type === "compaction_start" && abortOnce) {
				abortOnce = false;
				h.session.abortCompaction();
			}
		});
		await expect(compactFromExtension(h.ctx, boundary)).rejects.toThrow("Compaction cancelled");
		unsubAbort();
		expect(h.sessionManager.getEntries()).toEqual(beforeEntries);
		expect(h.eventsOfType("compaction_end").at(-1)).toMatchObject({ aborted: true, result: undefined });

		// Reject reentrant compactBoundary() called inside compaction_end before other listeners finish
		const reentrant = Promise.withResolvers<unknown>();
		const unsubReentrant = h.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.result) {
				reentrant.resolve(h.session.compactBoundary(boundary).catch((error: unknown) => error));
			}
		});
		const committed = await compactFromExtension(h.ctx, boundary);
		unsubReentrant();
		expect(committed.summary).toBe(boundary.summary);
		expect(await reentrant.promise).toMatchObject({
			message: expect.stringContaining("current compaction or tree navigation"),
		});
	});

	it("preserves CompactOptions as an extendable interface alongside CompactBoundaryOptions", () => {
		interface LoggedCompactOptions extends CompactOptions {
			requestId: string;
		}
		const standard: LoggedCompactOptions = {
			customInstructions: "focus on open work",
			requestId: "req-1",
		};
		const direct: CompactBoundaryOptions = {
			boundary: { summary: "Direct checkpoint.", firstKeptEntryId: null },
		};
		const accept = (_options?: CompactOptions | CompactBoundaryOptions) => {};
		accept(standard);
		accept(direct);
		// @ts-expect-error customInstructions and boundary are mutually exclusive
		const _both: CompactOptions | CompactBoundaryOptions = {
			customInstructions: "focus",
			boundary: { summary: "Direct checkpoint.", firstKeptEntryId: null },
		};
		expect(codingAgent.supportsCompactBoundary).toBe(true);
		expect(standard.requestId).toBe("req-1");
		expect(direct.boundary.firstKeptEntryId).toBeNull();
	});
});
