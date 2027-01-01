import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../../src/core/compaction/index.ts";
import type { CompactionEntry } from "../../src/core/session-manager.ts";
import { type AgentStartEvent, createToolSearchExtension, type ExtensionAPI } from "../../src/index.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";
import { createTestInteractiveView } from "./ui-harness.ts";

type SessionWithCompactionInternals = {
	_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<boolean>;
	_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
};

function createUsage(totalTokens: number) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistant(
	harness: Harness,
	options: {
		stopReason?: AssistantMessage["stopReason"];
		errorMessage?: string;
		totalTokens?: number;
		timestamp?: number;
	},
): AssistantMessage {
	const model = harness.getModel();
	return {
		...fauxAssistantMessage("", {
			stopReason: options.stopReason,
			errorMessage: options.errorMessage,
			timestamp: options.timestamp,
		}),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage(options.totalTokens ?? 0),
	};
}

function useSummaryStreamFn(
	harness: Harness,
	summary: string,
	onRequest?: (context: TranscriptContext, options: SimpleStreamOptions | undefined) => void,
): () => number {
	let callCount = 0;
	harness.session.agent.streamFunction = (model, context, options) => {
		callCount++;
		onRequest?.(context, options);
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const message: AssistantMessage = {
				...fauxAssistantMessage(summary),
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: createUsage(10),
			};
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
	return () => callCount;
}

function seedCompactableSession(harness: Harness): void {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const now = Date.now();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to compact" }],
		timestamp: now - 1000,
		origin: { kind: "human" },
	});
	const assistant = createAssistant(harness, {
		stopReason: "stop",
		totalTokens: 100,
		timestamp: now - 500,
	});
	assistant.content = [{ type: "text", text: "assistant response to compact" }];
	harness.sessionManager.appendMessage(assistant);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
}

async function createAbortableCompactionHarness(): Promise<{
	harness: Harness;
	compactionStarted: Promise<void>;
}> {
	let markCompactionStarted = () => {};
	const compactionStarted = new Promise<void>((resolve) => {
		markCompactionStarted = resolve;
	});
	const harness = await createHarness({
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", async (event) => {
					return await new Promise<{ cancel: true }>((resolve) => {
						event.signal.addEventListener("abort", () => resolve({ cancel: true }), { once: true });
						markCompactionStarted();
					});
				});
			},
		],
	});
	seedCompactableSession(harness);
	return { harness, compactionStarted };
}

describe("AgentSession compaction characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("manually compacts using an extension-provided summary", async () => {
		const summaryUsage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "summary from extension",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							usage: summaryUsage,
							details: { source: "extension" },
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage({ type: "text", text: "second", textSignature: "signed-response" }),
		]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const statsBefore = harness.session.getSessionStats();

		const result = await harness.session.compact();
		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		const estimatedTokensAfter = harness.session.messages.reduce((sum, message) => sum + estimateTokens(message), 0);

		expect(result.summary).toBe("summary from extension");
		expect(result.usage).toEqual(summaryUsage);
		expect(result.estimatedTokensAfter).toBe(estimatedTokensAfter);
		expect(compactionEntries).toHaveLength(1);
		const compactionEntry = compactionEntries[0];
		if (compactionEntry?.type === "compaction") {
			expect(compactionEntry.usage).toEqual(summaryUsage);
		}
		const statsAfter = harness.session.getSessionStats();
		expect(statsAfter.tokens.input).toBe(statsBefore.tokens.input + summaryUsage.input);
		expect(statsAfter.tokens.output).toBe(statsBefore.tokens.output + summaryUsage.output);
		expect(statsAfter.tokens.cacheRead).toBe(statsBefore.tokens.cacheRead + summaryUsage.cacheRead);
		expect(statsAfter.tokens.cacheWrite).toBe(statsBefore.tokens.cacheWrite + summaryUsage.cacheWrite);
		expect(statsAfter.cost).toBe(statsBefore.cost + summaryUsage.cost.total);
		expect(harness.session.messages[0]?.role).toBe("system");
		expect(harness.session.messages[1]?.role).toBe("compactionSummary");
	});

	// Regression for #883: an oversized final signature must not prevent compacting the prefix.
	it.each([
		{ keepRecentTokens: 0, signatureChars: 8 },
		{ keepRecentTokens: 20_000, signatureChars: 400_000 },
	])(
		"compacts up to a signed final reply with keepRecentTokens=$keepRecentTokens",
		async ({ keepRecentTokens, signatureChars }) => {
			const harness = await createHarness({ settings: { compaction: { enabled: false, keepRecentTokens } } });
			harnesses.push(harness);
			const reply = fauxAssistantMessage([
				{ type: "thinking", thinking: "plan", thinkingSignature: "s".repeat(signatureChars) },
				{ type: "text", text: "done" },
			]);
			harness.setResponses([reply, fauxAssistantMessage("request summary")]);
			await harness.session.prompt("make a plan");
			const replyId = harness.sessionManager.getLeafId();

			const result = await harness.session.compact();

			expect(result.firstKeptEntryId).toBe(replyId);
			expect(harness.sessionManager.getBranch().at(-1)).toMatchObject({
				type: "compaction",
				firstKeptEntryId: replyId,
			});
			expect(harness.sessionManager.buildSessionContext().messages.slice(-2)).toMatchObject([
				{ role: "compactionSummary", summary: expect.stringContaining("request summary") },
				{ role: "assistant", content: reply.content },
			]);
		},
	);

	it("keeps the leading tool list across compactions and restates the changed tools in one update", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("declared")]);
		await harness.session.prompt("declare the prompt");
		const declared = harness.session.messages[0];
		if (declared?.role !== "system") throw new Error("expected declared system message");
		const loaded = (name: string, description = `${name} tool`) => ({
			name,
			description,
			parameters: Type.Object({}),
		});

		harness.sessionManager.appendMessage({
			role: "system",
			content: "summarized instruction",
			sections: { early: "<early>1</early>" },
			toolsRemoved: [{ name: "bash" }],
			toolsAdded: [loaded("browse")],
			timestamp: Date.now(),
		});
		const firstKeptEntryId = harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept before patch" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "system",
			content: "retained instruction",
			sections: { extra: "<extra>late</extra>" },
			toolsRemoved: [{ name: "read" }],
			toolsAdded: [loaded("read", "read again"), loaded("search")],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept after patch" }],
			timestamp: Date.now(),
		});
		const before = harness.sessionManager.buildSessionContext().messages;
		harness.sessionManager.appendCompaction("compacted", firstKeptEntryId, 100);

		const messages = harness.sessionManager.buildSessionContext().messages;
		expect(messages.map((message) => message.role)).toEqual([
			"system",
			"system",
			"compactionSummary",
			"user",
			"user",
		]);
		const [leading, update] = messages;
		if (leading?.role !== "system" || update?.role !== "system") throw new Error("expected two system messages");
		// Providers send the leading tool list at the start of every request and cache from there.
		expect(leading.toolsAdded).toEqual(declared.toolsAdded);
		// The prompt is the current one: later text and sections are folded into the leading message.
		expect(leading.content).toBe("summarized instruction\n\nretained instruction");
		expect(leading.sections).toEqual({
			...declared.sections,
			early: "<early>1</early>",
			extra: "<extra>late</extra>",
		});
		// The update carries tool changes only, in the order the tools were added.
		expect(Object.keys(update).sort()).toEqual(["content", "role", "timestamp", "toolsAdded", "toolsRemoved"]);
		expect(update.content).toBe("");
		expect(update.toolsRemoved?.map((tool) => tool.name).sort()).toEqual(["bash", "read"]);
		expect(update.toolsAdded?.map((tool) => tool.name)).toEqual(["browse", "read", "search"]);
		// Nothing changes for the model: the same prompt and the same tools in the same order.
		expect(getCurrentSystemPrompt(messages)).toBe(getCurrentSystemPrompt(before));
		expect(getCurrentTools(messages)).toEqual(getCurrentTools(before));

		// A second compaction keeps the same leading list. Definitions the update already had keep
		// their order, a new one follows, and a redefined one moves to the end.
		harness.sessionManager.appendMessage({
			role: "system",
			content: "",
			toolsRemoved: [{ name: "browse" }],
			toolsAdded: [loaded("fetch"), loaded("browse", "browse again")],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({ role: "user", content: "after first compaction", timestamp: Date.now() });
		const beforeSecond = harness.sessionManager.buildSessionContext().messages;
		harness.sessionManager.appendCompaction("compacted again", null, 100);

		const second = harness.sessionManager.buildSessionContext().messages;
		expect(second.map((message) => message.role)).toEqual(["system", "system", "compactionSummary"]);
		const [secondLeading, secondUpdate] = second;
		if (secondLeading?.role !== "system" || secondUpdate?.role !== "system") {
			throw new Error("expected two system messages");
		}
		expect(secondLeading.toolsAdded).toEqual(declared.toolsAdded);
		expect(secondUpdate.toolsAdded?.map((tool) => tool.name)).toEqual(["read", "search", "fetch", "browse"]);
		expect(secondUpdate.toolsAdded?.slice(0, 2)).toEqual(update.toolsAdded?.slice(1));
		expect(getCurrentSystemPrompt(second)).toBe(getCurrentSystemPrompt(beforeSecond));
		expect(getCurrentTools(second)).toEqual(getCurrentTools(beforeSecond));
	});

	it("stores no tool update when the tools did not change", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("declared")]);
		await harness.session.prompt("declare the prompt");
		const declared = harness.session.messages[0];
		if (declared?.role !== "system") throw new Error("expected declared system message");
		harness.sessionManager.appendMessage({
			role: "system",
			content: "",
			sections: { extra: "<extra>late</extra>" },
			timestamp: Date.now(),
		});

		const id = harness.sessionManager.appendCompaction("compacted", null, 100);

		const entry = harness.sessionManager.getEntry(id);
		if (entry?.type !== "compaction") throw new Error("expected compaction entry");
		expect(entry).not.toHaveProperty("toolUpdate");
		expect(entry.systemMessage?.toolsAdded).toEqual(declared.toolsAdded);
		expect(entry.systemMessage?.sections).toEqual({ ...declared.sections, extra: "<extra>late</extra>" });
		expect(harness.sessionManager.buildSessionContext().messages.map((message) => message.role)).toEqual([
			"system",
			"compactionSummary",
		]);
	});

	it("keeps the tool list of the first system message when another message is stored before it", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		// A message that an extension sends before the first prompt is stored ahead of the system
		// message that the first prompt declares.
		harness.sessionManager.appendCustomMessageEntry("startup-note", "sent before the first prompt", false);
		harness.setResponses([fauxAssistantMessage("declared")]);
		await harness.session.prompt("declare the prompt");
		const declared = harness.sessionManager.buildSessionContext().messages[1];
		if (declared?.role !== "system") throw new Error("expected the declared system message after the note");
		const browse = { name: "browse", description: "browse tool", parameters: Type.Object({}) };
		harness.sessionManager.appendMessage({
			role: "system",
			content: "",
			toolsAdded: [browse],
			timestamp: Date.now(),
		});

		const id = harness.sessionManager.appendCompaction("compacted", null, 100);

		const entry = harness.sessionManager.getEntry(id);
		if (entry?.type !== "compaction") throw new Error("expected compaction entry");
		expect(entry.systemMessage?.toolsAdded).toEqual(declared.toolsAdded);
		expect(entry.toolUpdate?.toolsAdded).toEqual([browse]);
	});

	it("keeps the tool list of an entry written before tool updates existed", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("declared")]);
		await harness.session.prompt("declare the prompt");
		const browse = { name: "browse", description: "browse tool", parameters: Type.Object({}) };
		harness.sessionManager.appendMessage({
			role: "system",
			content: "",
			toolsAdded: [browse],
			timestamp: Date.now(),
		});
		const id = harness.sessionManager.appendCompaction("compacted", null, 100);
		// Such an entry holds the complete tool state in `systemMessage` and has no `toolUpdate`.
		const entry = harness.sessionManager.getEntry(id);
		if (entry?.type !== "compaction" || !entry.systemMessage) throw new Error("expected compaction entry");
		const complete = getCurrentTools(harness.sessionManager.buildSessionContext().messages);
		entry.systemMessage = { ...entry.systemMessage, toolsAdded: complete };
		delete entry.toolUpdate;

		const old = harness.sessionManager.buildSessionContext().messages;
		expect(old.map((message) => message.role)).toEqual(["system", "compactionSummary"]);
		expect(getCurrentTools(old)).toEqual(complete);

		// The next compaction keeps that list as the leading one and restates only what changed since.
		const search = { name: "search", description: "search tool", parameters: Type.Object({}) };
		harness.sessionManager.appendMessage({
			role: "system",
			content: "",
			toolsAdded: [search],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({ role: "user", content: "after old compaction", timestamp: Date.now() });
		harness.sessionManager.appendCompaction("compacted again", null, 100);

		const [leading, update] = harness.sessionManager.buildSessionContext().messages;
		if (leading?.role !== "system" || update?.role !== "system") throw new Error("expected two system messages");
		expect(leading.toolsAdded).toEqual(complete);
		expect(update.toolsAdded).toEqual([search]);
		expect(update.toolsRemoved).toBeUndefined();
	});

	it("allows a queued prompt to start when manual compaction ends", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "manual compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.setResponses([fauxAssistantMessage("queued response")]);

		let queuedPrompt: Promise<void> | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.reason === "manual" && event.result) {
				expect(harness.session.isCompacting).toBe(false);
				queuedPrompt = harness.session.prompt("queued after compaction");
			}
		});

		await harness.session.compact();
		if (!queuedPrompt) throw new Error("compaction_end did not start the queued prompt");
		await queuedPrompt;

		expect(getUserTexts(harness)).toContain("queued after compaction");
		expect(harness.session.getLastAssistantText()).toBe("queued response");
	});

	it("throws when compacting without a model", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.agent.state.model = undefined as unknown as Model<any>;

		await expect(harness.session.compact()).rejects.toThrow("No model selected");
	});

	it("throws when compacting without configured auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		// Auth is resolved only when Pi summarizes itself, after checking there is something to compact.
		seedCompactableSession(harness);

		await expect(harness.session.compact()).rejects.toThrow(`No API key found for ${harness.getModel().provider}.`);
	});

	it("manually compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary from custom stream");
		expect(getStreamCallCount()).toBe(1);
	});

	it("manually compacts with provider-resolved bearer auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const model = harness.getModel();
		harness.session.modelRuntime.registerNativeProvider({
			id: model.provider,
			name: "Faux bearer provider",
			auth: {
				apiKey: {
					name: "Faux bearer token",
					resolve: async () => ({
						auth: { headers: { Authorization: "Bearer ambient-token" } },
						source: "ambient bearer token",
					}),
				},
			},
			getModels: () => harness.models,
			stream: () => createAssistantMessageEventStream(),
			streamSimple: () => createAssistantMessageEventStream(),
		});
		seedCompactableSession(harness);
		const summaryResponse = (_context: TranscriptContext, options: SimpleStreamOptions | undefined) => {
			expect(options?.apiKey).toBeUndefined();
			expect(options?.headers).toEqual({ Authorization: "Bearer ambient-token" });
			return fauxAssistantMessage("summary with bearer auth");
		};
		harness.setResponses([summaryResponse]);

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary with bearer auth");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("uses the standalone compaction request context", async () => {
		const harness = await createHarness({ settings: { compaction: { keepRecentTokens: 1 } } });
		harnesses.push(harness);
		seedCompactableSession(harness);

		const transformContext = vi.fn(async (messages: AgentMessage[]) => messages);
		harness.session.agent.transformContext = transformContext;
		harness.session.agent.sessionId = "active-routing-session";
		harness.session.agent.transport = "websocket";

		let requestContext: TranscriptContext | undefined;
		let requestOptions: SimpleStreamOptions | undefined;
		useSummaryStreamFn(harness, "standalone summary", (context, options) => {
			requestContext = context;
			requestOptions = options;
		});

		await harness.session.compact();

		expect(transformContext).not.toHaveBeenCalled();
		expect(getCurrentSystemPrompt(requestContext?.messages ?? [])).not.toBe(harness.session.agent.state.systemPrompt);
		expect(getCurrentTools(requestContext?.messages ?? [])).toEqual([]);
		// Regression test for #9652: split-turn summaries use a clear Markdown conversation boundary.
		expect(JSON.stringify(requestContext?.messages)).toContain("# Conversation\\n[User]: message to compact");
		expect(requestOptions).toMatchObject({ cacheRetention: "none" });
		expect(requestOptions?.sessionId).not.toBe("active-routing-session");
		expect(requestOptions?.transport).toBeUndefined();
	});

	it("persists usage from pi-generated manual compaction", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		expect(result.usage).toEqual(createUsage(10));
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEntries[0]?.type === "compaction" ? compactionEntries[0].usage : undefined).toEqual(
			createUsage(10),
		);
	});

	it("auto-compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "auto summary from custom stream");
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await sessionInternals._runAutoCompaction("threshold", false);

		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEnd?.result?.estimatedTokensAfter).toBeGreaterThan(0);
		expect(getStreamCallCount()).toBe(1);
	});

	it("notifies extensions when auto-compaction fails", async () => {
		const failedEvents: Array<{
			reason: "manual" | "threshold" | "overflow";
			errorMessage?: string;
			aborted: boolean;
			willRetry: boolean;
			fromExtension: boolean;
		}> = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_compact_failed", async (event) => {
						failedEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.session.agent.streamFunction = () => {
			throw new Error("summary generator blew up");
		};
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._runAutoCompaction("threshold", false)).resolves.toBe(false);

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "threshold",
			aborted: false,
			willRetry: false,
			errorMessage: "Auto-compaction failed: summary generator blew up",
		});
		expect(failedEvents).toEqual([
			expect.objectContaining({
				type: "session_compact_failed",
				reason: "threshold",
				aborted: false,
				willRetry: false,
				fromExtension: false,
				errorMessage: "Auto-compaction failed: summary generator blew up",
			}),
		]);
	});

	it("compacts and resumes after a length stop below the desired output limit", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("completed response"),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: true,
		});
		expect(harness.session.getLastAssistantText()).toBe("completed response");
	});

	// Regression coverage for #8133: model overrides must also apply between assistant turns.
	// Regression coverage for #9740: an oversized trailing tool result must still produce a cut point.
	it.each([false, true])(
		"compacts after an oversized tool result in the same run (model override: %s)",
		async (modelOverride) => {
			const toolResult = `large-tool-result:${"x".repeat(8000)}`;
			const largeTool: AgentTool = {
				name: "large_result",
				label: "Large result",
				description: "Returns enough content to cross the compaction threshold",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: toolResult }], details: {} }),
			};
			const order: string[] = [];
			const observedSettings: unknown[] = [];
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 3000, maxTokens: 100 }],
				settings: {
					compaction: modelOverride
						? {
								enabled: true,
								reserveTokens: 0,
								keepRecentTokens: 20000,
								modelOverrides: { "faux/faux-1": { reserveTokens: 400, keepRecentTokens: 1750 } },
							}
						: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 },
				},
				tools: [largeTool],
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							order.push("compaction");
							observedSettings.push(event.preparation.settings);
							return {
								compaction: {
									summary: "compacted history",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									details: {},
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			let resumedRequest = "";
			harness.setResponses([
				fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
				fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
				fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
				(context) => {
					order.push("provider");
					resumedRequest = JSON.stringify(context.messages);
					return fauxAssistantMessage("finished after compaction");
				},
			]);

			await harness.session.prompt("seed old history");
			await harness.session.prompt("seed recent history");
			const agentStartsBefore = harness.eventsOfType("agent_start").length;
			await harness.session.prompt("run the large tool");

			expect(order.slice(0, 2)).toEqual(["compaction", "provider"]);
			expect(observedSettings[0]).toEqual({ enabled: true, reserveTokens: 400, keepRecentTokens: 1750 });
			expect(harness.eventsOfType("agent_start")).toHaveLength(agentStartsBefore + 1);
			expect(harness.eventsOfType("compaction_start").at(-1)).toEqual({
				type: "compaction_start",
				reason: "threshold",
			});
			expect(resumedRequest).toContain("compacted history");
			expect(resumedRequest).toContain("large-tool-result");
			expect(harness.session.getLastAssistantText()).toBe("finished after compaction");
		},
	);

	it.each(["session", "editor"])("includes %s steering during compaction in the resumed request", async (source) => {
		const largeTool: AgentTool = {
			name: "large_result",
			label: "Large result",
			description: "Returns enough content to cross the compaction threshold",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
				details: {},
			}),
		};
		let markCompactionStarted = () => {};
		const compactionStarted = new Promise<void>((resolve) => {
			markCompactionStarted = resolve;
		});
		let releaseCompaction = () => {};
		const compactionReleased = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 } },
			tools: [largeTool],
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						if (event.streamingBehavior === "steer") return { action: "transform", text: `steer: ${event.text}` };
					});
					pi.on("input", (event) => {
						if (event.text === "steer: turn") return { action: "transform", text: "change direction" };
					});
					pi.on("session_before_compact", async (event) => {
						markCompactionStarted();
						await compactionReleased;
						return {
							compaction: {
								summary: "compacted history",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const editor = source === "editor" ? await createTestInteractiveView(harness) : undefined;
		let resumedUsers: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			(context) => {
				resumedUsers = context.messages.filter((message) => message.role === "user").map(getMessageText);
				return fauxAssistantMessage("finished after compaction");
			},
			fauxAssistantMessage("finished after delayed steering"),
		]);

		await harness.session.prompt("seed old history");
		await harness.session.prompt("seed recent history");
		const promptPromise = harness.session.prompt("run the large tool");
		await compactionStarted;
		if (editor) await editor.submit("turn");
		else await harness.session.steer("turn");
		releaseCompaction();
		await promptPromise;

		expect(resumedUsers).toContain("change direction");
		expect(harness.faux.state.callCount).toBe(4);
	});

	it.each([
		{ steeringMode: "all", earlierDelivery: "steer" },
		{ steeringMode: "one-at-a-time", earlierDelivery: "steer" },
		{ steeringMode: "all", earlierDelivery: "followUp" },
	] as const)(
		"previews and admits $steeringMode steering across compaction after a selected $earlierDelivery (PSA-330)",
		async ({ steeringMode, earlierDelivery }) => {
			const earlier = "steering before compaction";
			const during = "correction during summary";
			const afterCommit = "steering after compaction commit";
			const atTurnStart = "steering during turn_start";
			const ownerReport = "owner report";
			const followUp = "finish after steering";
			const markers = [earlier, during, afterCommit, atTurnStart, ownerReport, followUp];
			const wireMarkers = [
				earlier,
				during,
				afterCommit,
				atTurnStart,
				`[agent:reviewer] ${ownerReport} [/agent]`,
				followUp,
			];
			const previews: Array<string[] | undefined> = [];
			const admitted: string[][] = [];
			let nextTurnAfterCut = false;
			const largeTool: AgentTool = {
				name: "large_result",
				label: "Large result",
				description: "Crosses the compaction threshold",
				parameters: Type.Object({}),
				execute: async () => {
					await harness.session.prompt(earlier, { streamingBehavior: earlierDelivery });
					return {
						content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
						details: {},
						terminate: earlierDelivery === "followUp",
					};
				},
			};
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 3900, maxTokens: 100 }],
				settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 2150 } },
				tools: [largeTool],
				extensionFactories: [
					(pi) => {
						pi.on("session_compact", (event) => {
							event.beforeRequest?.(({ pendingMessages }) => {
								admitted.push(pendingMessages.map(getMessageText));
								if (steeringMode === "all") {
									pi.sendMessage(
										{
											customType: "owner",
											content: ownerReport,
											display: false,
											origin: { kind: "agent", name: "reviewer" },
										},
										{ deliverAs: "steer" },
									);
								}
							});
						});
						pi.on("session_compact", async (event) => {
							previews.push(event.pendingMessages?.map(getMessageText));
							await harness.session.prompt(afterCommit, { streamingBehavior: "steer" });
							previews.push(event.pendingMessages?.map(getMessageText));
							nextTurnAfterCut = true;
						});
						pi.on("turn_start", async () => {
							if (!nextTurnAfterCut) return;
							nextTurnAfterCut = false;
							await harness.session.prompt(atTurnStart, { streamingBehavior: "steer" });
						});
					},
				],
			});
			harnesses.push(harness);
			harness.session.setSteeringMode(steeringMode);
			const requests: string[][] = [];
			const capture = (context: TranscriptContext) => {
				requests.push(context.messages.filter((message) => message.role === "user").map(getMessageText));
				return fauxAssistantMessage("continued");
			};
			harness.setResponses([
				fauxAssistantMessage(`old-history:${"a".repeat(2300)}`),
				fauxAssistantMessage(`recent-history:${"b".repeat(2300)}`),
				fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
				async () => {
					expect(harness.session.isCompacting).toBe(true);
					await harness.session.prompt(during, { streamingBehavior: "steer" });
					await harness.session.prompt(followUp, { streamingBehavior: "followUp" });
					return fauxAssistantMessage("compacted history");
				},
				fauxAssistantMessage("compacted turn prefix"),
				capture,
				capture,
				capture,
				capture,
				capture,
			]);

			await harness.session.prompt("seed old history");
			await harness.session.prompt("seed recent history");
			await harness.session.prompt("run the large tool");

			expect(harness.eventsOfType("compaction_end")).toEqual([
				expect.objectContaining({
					reason: "threshold",
					result: expect.objectContaining({ summary: expect.stringContaining("compacted history") }),
				}),
			]);
			expect(requests.map((texts) => texts.filter((text) => wireMarkers.includes(text)))).toEqual(
				steeringMode === "all"
					? [wireMarkers.slice(0, -1), wireMarkers]
					: [
							[earlier],
							[earlier, during],
							[earlier, during, afterCommit],
							[earlier, during, afterCommit, atTurnStart],
							[earlier, during, afterCommit, atTurnStart, followUp],
						],
			);
			expect(admitted).toEqual([[]]);
			expect(previews).toEqual(
				steeringMode === "all"
					? [
							[earlier, during],
							[earlier, during, afterCommit],
						]
					: [[earlier], [earlier]],
			);
			expect(harness.session.messages.map(getMessageText).filter((text) => markers.includes(text))).toEqual(
				steeringMode === "all" ? markers : markers.filter((text) => text !== ownerReport),
			);
		},
	);

	it.each(["pre-prompt", "post-run", "settled", "stopped"] as const)(
		"keeps a %s threshold admission within its foreground run (PSA-330)",
		async (phase) => {
			const admissions: Array<{ pending: string[]; live: boolean }> = [];
			let registered = 0;
			let expired = 0;
			let stop: Promise<void> | undefined;
			const report = "[agent:reviewer] ready report [/agent]";
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 6000, maxTokens: 100 }],
				settings: { compaction: { enabled: false, reserveTokens: 1500, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_compact", async (event, ctx) => {
							if (event.beforeRequest) registered++;
							event.beforeRequest?.(({ pendingMessages }) => {
								admissions.push({
									pending: pendingMessages.map(getMessageText),
									live: !ctx.isIdle() && ctx.signal?.aborted === false,
								});
								pi.sendMessage(
									{
										customType: "report",
										content: "ready report",
										display: false,
										origin: { kind: "agent", name: "reviewer" },
									},
									{ deliverAs: "steer" },
								);
							});
							await Promise.resolve();
							event.beforeRequest?.(() => expired++);
							if (phase !== "settled") await harness.session.steer("late correction");
							if (phase === "stopped") stop = harness.session.abort();
						});
					},
				],
			});
			harnesses.push(harness);
			harness.session.setSteeringMode("all");
			let nextRequest: string[] = [];
			harness.setResponses([
				fauxAssistantMessage("prior answer"),
				fauxAssistantMessage(`large response ${"x".repeat(16_000)}`),
				fauxAssistantMessage("compacted history"),
				fauxAssistantMessage("compacted turn prefix"),
				(context) => {
					nextRequest = context.messages.map(getMessageText);
					return fauxAssistantMessage("done");
				},
			]);
			await harness.session.prompt("seed");
			if (phase !== "pre-prompt") harness.session.setAutoCompactionEnabled(true);
			await harness.session.prompt("cross the threshold");
			if (phase === "pre-prompt") {
				harness.session.setAutoCompactionEnabled(true);
				await harness.session.prompt("continue after cut");
			} else if (phase === "settled" || phase === "stopped") {
				await stop;
				expect(harness.faux.state.callCount).toBe(4);
				expect(harness.session.getQueuedUserPrompts().steering.map(({ text }) => text)).toEqual(
					phase === "stopped" ? ["late correction"] : [],
				);
				await harness.session.prompt("unrelated next run");
			}
			expect(registered).toBe(1);
			expect(expired).toBe(0);
			expect(admissions).toEqual(
				phase === "pre-prompt" || phase === "post-run" ? [{ pending: [], live: true }] : [],
			);
			const expected = {
				"pre-prompt": ["continue after cut", "late correction", report],
				"post-run": ["late correction", report],
				settled: ["unrelated next run"],
				stopped: ["unrelated next run", "late correction"],
			};
			expect(
				nextRequest.filter((text) =>
					["continue after cut", "unrelated next run", "late correction", report].includes(text),
				),
			).toEqual(expected[phase]);
		},
	);

	it("previews actual startup input without adding it to public events (PSA-329)", async () => {
		const startEvents: AgentStartEvent[] = [];
		const previews: Array<string[] | undefined> = [];
		const rawFields: boolean[] = [];
		const requests: string[][] = [];
		const origin = { kind: "extension", name: "startup" } as const;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => ({
						message: { customType: "starter", content: "Custom starter", display: false, origin },
					}));
					pi.on("agent_start", async () => {
						await pi.sendMessage(
							{ customType: "steer", content: "Startup steer", display: false, origin },
							{ deliverAs: "steer" },
						);
					});
					pi.on("agent_start", (event) => {
						startEvents.push(event);
						previews.push(
							event.pendingMessages?.filter((message) => message.role !== "system").map(getMessageText),
						);
					});
					pi.on("agent_end", async () => {
						if (startEvents.length === 1) await harness.session.steer("Owner continuation");
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.setSteeringMode("all");
		harness.session.subscribe((event) => {
			if (event.type === "agent_start") rawFields.push("pendingMessages" in event);
		});
		const record = (context: TranscriptContext) => {
			requests.push(context.messages.filter((message) => message.role === "user").map(getMessageText));
			return fauxAssistantMessage("done");
		};
		harness.setResponses([record, record]);

		await harness.session.prompt("Owner prompt");

		expect(previews).toEqual([
			["Owner prompt", "Custom starter", "Startup steer"],
			["Owner continuation", "Startup steer"],
		]);
		const startupSteer = "[extension:startup] Startup steer [/extension]";
		const initialInput = ["Owner prompt", "[extension:startup] Custom starter [/extension]", startupSteer];
		expect(requests).toEqual([initialInput, [...initialInput, "Owner continuation", startupSteer]]);
		expect(startEvents.map((event) => event.pendingMessages)).toEqual([undefined, undefined]);
		expect(rawFields).toEqual([false, false]);
	});

	it("does not compact after a terminating tool result", async () => {
		const terminatingTool: AgentTool = {
			name: "terminate_with_large_result",
			label: "Terminate with large result",
			description: "Returns enough content to cross the compaction threshold, then terminates",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
				details: {},
				terminate: true,
			}),
		};
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 } },
			tools: [terminatingTool],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "unexpected compaction",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("terminate_with_large_result", {}), { stopReason: "toolUse" }),
		]);

		await harness.session.prompt("seed old history");
		await harness.session.prompt("seed recent history");
		await harness.session.prompt("run the terminating tool");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("does not compact when a length stop reaches the desired output limit", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(400), { stopReason: "length" })]);

		await harness.session.prompt("hello");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("stops after one compact-and-retry when a second response is also truncated", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			() => fauxAssistantMessage("x".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
			() => fauxAssistantMessage("y".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_start").filter((event) => event.reason === "overflow")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toBe(
			"Truncated response recovery failed after one compact-and-retry attempt.",
		);
	});

	it("keeps overflow wording when a repeated length stop fills the context window", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 100, maxTokens: 100 }],
		});
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const lengthOverflowMessage = createAssistant(harness, {
			stopReason: "length",
			totalTokens: 100,
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await sessionInternals._checkCompaction(lengthOverflowMessage);
		await sessionInternals._checkCompaction({ ...lengthOverflowMessage, timestamp: Date.now() + 1 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		);
	});

	it("cancels in-progress manual compaction when abortCompaction is called", async () => {
		const { harness, compactionStarted } = await createAbortableCompactionHarness();
		harnesses.push(harness);

		const compactPromise = harness.session.compact();
		const compactExpectation = expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await compactionStarted;
		harness.session.abortCompaction();

		await compactExpectation;
	});

	// Regression test for #8920.
	it("aborts an in-progress manual compaction and waits until the session is idle", async () => {
		const { harness, compactionStarted } = await createAbortableCompactionHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("continued")]);

		const compactPromise = harness.session.compact();
		const compactExpectation = expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await compactionStarted;
		await harness.session.abort();
		await compactExpectation;

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "manual",
			aborted: true,
		});
		expect(harness.session.isCompacting).toBe(false);
		expect(harness.session.isIdle).toBe(true);

		await expect(harness.session.prompt("next prompt")).resolves.toBeUndefined();
		expect(harness.session.getLastAssistantText()).toBe("continued");
	});

	it("resumes after threshold compaction when only agent-level queued messages exist", async () => {
		vi.useFakeTimers();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "auto compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		harness.session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "queued custom" }],
			display: false,
			timestamp: Date.now(),
		});

		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._runAutoCompaction("threshold", false)).resolves.toBe(true);
	});

	it("does not retry overflow recovery more than once", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const overflowMessage = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await sessionInternals._checkCompaction(overflowMessage);
		await sessionInternals._checkCompaction({ ...overflowMessage, timestamp: Date.now() + 1 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		);
	});

	it("compacts successful overflow responses without retrying", async () => {
		const harness = await createHarness({
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			models: [{ id: "faux-1", contextWindow: 1, maxTokens: 100 }],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "successful overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("completed answer")]);

		await expect(harness.session.prompt("hello")).resolves.toBeUndefined();

		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEnd).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: false,
		});
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("ignores stale pre-compaction assistant usage on pre-prompt checks", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const staleTimestamp = Date.now() - 10_000;
		const staleAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 610_000,
			timestamp: staleTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: staleTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(staleAssistant);
		const firstKeptEntryId = harness.sessionManager.getEntries()[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			staleAssistant.usage.totalTokens,
			undefined,
			false,
		);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "after compaction" }],
			timestamp: Date.now(),
		});

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(staleAssistant, false);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("triggers threshold compaction for error messages using the last successful usage", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const successfulAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: Date.now(),
		});
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now() + 1000,
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			successfulAssistant,
			{ role: "user", content: [{ type: "text", text: "retry" }], timestamp: Date.now() + 500 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("threshold", false, undefined);
	});

	it("does not trigger threshold compaction for error messages when no prior usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("does not trigger threshold compaction when only kept pre-compaction usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const preCompactionTimestamp = Date.now() - 10_000;
		const keptAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: preCompactionTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: preCompactionTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(keptAssistant);
		const firstKeptEntryId = harness.sessionManager.getEntries()[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			keptAssistant.usage.totalTokens,
			undefined,
			false,
		);

		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "kept user" }], timestamp: preCompactionTimestamp - 1000 },
			keptAssistant,
			{ role: "user", content: [{ type: "text", text: "new prompt" }], timestamp: Date.now() - 500 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("does not trigger threshold compaction below the threshold or when disabled", async () => {
		const belowThresholdHarness = await createHarness({
			settings: { compaction: { enabled: true, reserveTokens: 1000 } },
			models: [{ id: "faux-1", contextWindow: 200_000 }],
		});
		harnesses.push(belowThresholdHarness);
		const disabledHarness = await createHarness({ settings: { compaction: { enabled: false } } });
		harnesses.push(disabledHarness);

		const belowThresholdInternals = belowThresholdHarness.session as unknown as SessionWithCompactionInternals;
		const disabledInternals = disabledHarness.session as unknown as SessionWithCompactionInternals;
		const belowThresholdSpy = vi.spyOn(belowThresholdInternals, "_runAutoCompaction").mockResolvedValue(false);
		const disabledSpy = vi.spyOn(disabledInternals, "_runAutoCompaction").mockResolvedValue(false);

		await belowThresholdInternals._checkCompaction(
			createAssistant(belowThresholdHarness, { stopReason: "stop", totalTokens: 1_000, timestamp: Date.now() }),
		);
		await disabledInternals._checkCompaction(
			createAssistant(disabledHarness, { stopReason: "stop", totalTokens: 1_000_000, timestamp: Date.now() }),
		);

		expect(belowThresholdSpy).not.toHaveBeenCalled();
		expect(disabledSpy).not.toHaveBeenCalled();
	});

	describe("pruning idle tool_search-loaded declarations", () => {
		const makeTool = (name: string, description: string, exposure: "deferred" | "codemode" = "deferred") => ({
			name,
			label: name,
			description,
			exposure,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: `${name} ok` }], details: undefined }),
		});

		const registerDeferredTools = (pi: ExtensionAPI) => {
			pi.registerTool(makeTool("linear_get_issue", "Read a Linear issue"));
			pi.registerTool(makeTool("linear_delete_issue", "Delete a Linear issue"));
			pi.registerTool(makeTool("datadog_query_logs", "Query Datadog logs", "codemode"));
			pi.on("session_before_compact", async (event) => ({
				compaction: {
					summary: "Window summary.",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
		};

		it("drops idle search-loaded tools across windows, keeps used tools, preserves leading prefix, and allows reloading", async () => {
			const harness = await createHarness({
				initialActiveToolNames: ["read", "tool_search"],
				settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
				extensionFactories: [createToolSearchExtension(), registerDeferredTools],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({});

			const requestTools: string[][] = [];
			const capture = (message: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
				requestTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return message;
			};

			harness.setResponses([
				// Window 1: load both Linear tools and the codemode Datadog tool; call only linear_get_issue.
				capture(
					fauxAssistantMessage(fauxToolCall("tool_search", { query: "linear issue" }), { stopReason: "toolUse" }),
				),
				capture(
					fauxAssistantMessage(fauxToolCall("tool_search", { query: "datadog logs" }), { stopReason: "toolUse" }),
				),
				capture(fauxAssistantMessage(fauxToolCall("linear_get_issue", {}), { stopReason: "toolUse" })),
				capture(fauxAssistantMessage("window 1 done")),
				// Window 2: do not call linear_get_issue.
				capture(fauxAssistantMessage("window 2 done")),
				// Window 3: reload linear_delete_issue via tool_search and verify it becomes active again.
				capture(
					fauxAssistantMessage(fauxToolCall("tool_search", { query: "datadog logs" }), { stopReason: "toolUse" }),
				),
				capture(fauxAssistantMessage(fauxToolCall("datadog_query_logs", {}), { stopReason: "toolUse" })),
				capture(fauxAssistantMessage("window 3 done")),
			]);

			await harness.session.prompt("Inspect Linear issues");
			expect(harness.session.getActiveToolNames()).toEqual(
				expect.arrayContaining([
					"read",
					"tool_search",
					"linear_get_issue",
					"linear_delete_issue",
					"datadog_query_logs",
				]),
			);

			// Compaction 1: never-called deferred & codemode tools are pruned; called tool and initial tools survive.
			await harness.session.compact();
			expect(harness.session.getActiveToolNames()).toEqual(
				expect.arrayContaining(["read", "tool_search", "linear_get_issue"]),
			);
			expect(harness.session.getActiveToolNames()).not.toContain("linear_delete_issue");
			expect(harness.session.getActiveToolNames()).not.toContain("datadog_query_logs");

			const compactions1 = harness.sessionManager
				.getEntries()
				.filter((entry): entry is CompactionEntry => entry.type === "compaction");
			expect(compactions1).toHaveLength(1);
			// Leading systemMessage keeps the initial tool list unchanged for prompt caching.
			expect(compactions1[0].systemMessage?.toolsAdded?.map((t) => t.name)).toEqual(["read", "tool_search"]);
			expect(compactions1[0].toolUpdate?.toolsAdded?.map((t) => t.name)).toEqual(["linear_get_issue"]);

			await harness.session.prompt("Continue without calling Linear");
			expect(requestTools[4]).toEqual(["read", "tool_search", "linear_get_issue"]);

			// Compaction 2: linear_get_issue was not called in Window 2, so it is now pruned too.
			await harness.session.compact();
			expect(harness.session.getActiveToolNames()).toEqual(["read", "tool_search"]);
			const compactions2 = harness.sessionManager
				.getEntries()
				.filter((entry): entry is CompactionEntry => entry.type === "compaction");
			expect(compactions2[1].systemMessage?.toolsAdded?.map((t) => t.name)).toEqual(["read", "tool_search"]);
			expect(compactions2[1].toolUpdate).toBeUndefined();

			// Window 3: pruned tool can be reloaded cleanly via tool_search and called.
			await harness.session.prompt("Now query Datadog logs");
			expect(requestTools[5]).toEqual(["read", "tool_search"]);
			expect(requestTools[6]).toEqual(["read", "tool_search", "datadog_query_logs"]);
			expect(harness.session.getActiveToolNames()).toContain("datadog_query_logs");
		});

		it("keeps tools freshly loaded by tool_search inside the retained tail", async () => {
			let keptEntryId: string | undefined;
			let rolloverOnSearchTurn = true;
			let activationSystemsBeforeRollover = -1;
			const harness = await createHarness({
				initialActiveToolNames: ["read", "tool_search"],
				settings: { compaction: { enabled: false } },
				extensionFactories: [
					createToolSearchExtension(),
					(pi) => {
						pi.registerTool(makeTool("linear_get_issue", "Read a Linear issue"));
						pi.on("turn_end", (event) => {
							if (!rolloverOnSearchTurn) return;
							const hasSearchResult = event.context.contextEntries.some(
								(entry) =>
									entry.sourceEntry.type === "message" &&
									entry.sourceEntry.message.role === "toolResult" &&
									entry.sourceEntry.message.toolName === "tool_search",
							);
							if (!hasSearchResult) return;
							rolloverOnSearchTurn = false;
							// At turn_end right after tool_search, declareToolChanges has not yet recorded
							// a toolsAdded system message for linear_get_issue, so only details.loaded keeps it.
							activationSystemsBeforeRollover = harness.sessionManager
								.getBranch()
								.filter(
									(entry) =>
										entry.type === "message" &&
										entry.message.role === "system" &&
										entry.message.toolsAdded?.some((tool) => tool.name === "linear_get_issue"),
								).length;
							const kept = harness.sessionManager
								.getBranch()
								.find(
									(entry) =>
										entry.type === "message" &&
										entry.message.role === "user" &&
										getMessageText(entry.message) === "load linear tools",
								);
							keptEntryId = kept?.id;
							return {
								entries: [
									{
										type: "compaction",
										summary: "Kept tail includes tool_search before activation system message.",
										firstKeptEntryId: kept?.id ?? null,
									},
								],
								continue: true,
							};
						});
					},
				],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({});
			const postRolloverTools: string[][] = [];
			harness.setResponses([
				fauxAssistantMessage("seed earlier turn"),
				fauxAssistantMessage(fauxToolCall("tool_search", { query: "linear issue" }), { stopReason: "toolUse" }),
				(context) => {
					postRolloverTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
					return fauxAssistantMessage(fauxToolCall("linear_get_issue", {}), { stopReason: "toolUse" });
				},
				fauxAssistantMessage("called linear_get_issue right after rollover"),
			]);

			await harness.session.prompt("first turn");
			await harness.session.prompt("load linear tools");

			expect(keptEntryId).toBeDefined();
			expect(activationSystemsBeforeRollover).toBe(0);
			expect(postRolloverTools).toEqual([["read", "tool_search", "linear_get_issue"]]);
			expect(harness.session.getActiveToolNames()).toContain("linear_get_issue");
		});

		it("drops all search-loaded tools on a retain-none turn_end boundary rollover and preserves pruned loadout on resume and tree navigation", async () => {
			let rolloverOnNextTurn = false;
			const harness = await createHarness({
				initialActiveToolNames: ["read", "tool_search"],
				settings: { compaction: { enabled: false } },
				extensionFactories: [
					createToolSearchExtension(),
					(pi) => {
						pi.registerTool(makeTool("linear_get_issue", "Read a Linear issue"));
						pi.on("turn_end", async () => {
							if (!rolloverOnNextTurn) return;
							rolloverOnNextTurn = false;
							return {
								entries: [
									{
										type: "compaction",
										summary: "Clean context reset handoff.",
										firstKeptEntryId: null,
									},
								],
							};
						});
					},
				],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({});

			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("tool_search", { query: "linear issue" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("linear_get_issue", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done with linear"),
			]);

			await harness.session.prompt("load and use linear");
			expect(harness.session.getActiveToolNames()).toContain("linear_get_issue");
			const preRolloverLeafId = harness.sessionManager.getLeafId();
			expect(preRolloverLeafId).toBeTruthy();

			// Trigger a retain-none turn_end rollover (same shape as Posthorse new_context).
			rolloverOnNextTurn = true;
			harness.setResponses([fauxAssistantMessage("resetting context")]);
			await harness.session.prompt("reset context");

			expect(harness.session.getActiveToolNames()).toEqual(["read", "tool_search"]);
			const [compaction] = harness.sessionManager
				.getEntries()
				.filter((entry): entry is CompactionEntry => entry.type === "compaction");
			expect(compaction.toolUpdate).toBeUndefined();

			// Resume with default tool restoration (`usesDefaultTools: true`, omitting `initialActiveToolNames`)
			// so `_restoreToolsFromTranscript` actually runs from the compaction snapshot and must NOT resurrect the pruned tool.
			const resumed = await createHarness({
				sessionManager: harness.sessionManager,
				settings: { compaction: { enabled: false } },
				extensionFactories: [
					createToolSearchExtension(),
					(pi) => {
						pi.registerTool(makeTool("linear_get_issue", "Read a Linear issue"));
					},
				],
			});
			harnesses.push(resumed);
			await resumed.session.bindExtensions({});
			expect(resumed.session.getActiveToolNames()).toEqual(["read", "tool_search"]);

			// Navigating the tree back before the compaction restores the pre-compaction loadout.
			await resumed.session.navigateTree(preRolloverLeafId!);
			expect(resumed.session.getActiveToolNames()).toContain("linear_get_issue");
		});

		it("does not prune deferred tools when tool_search is inactive", async () => {
			const harness = await createHarness({
				initialActiveToolNames: ["read"],
				settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
				extensionFactories: [registerDeferredTools],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({});

			harness.setResponses([fauxAssistantMessage("turn 1"), fauxAssistantMessage("turn 2")]);
			await harness.session.prompt("start");
			harness.session.setActiveToolsByName(["read", "linear_get_issue"]);
			await harness.session.prompt("continue without calling linear");
			await harness.session.compact();

			expect(harness.session.getActiveToolNames()).toEqual(["read", "linear_get_issue"]);
		});
	});

	it("emits the newly appended CompactionEntry ID in session_compact for manual and auto compaction when summary repeats", async () => {
		const emittedIds: Array<{ id: string; reason: string }> = [];
		const order: string[] = [];
		const harness = await createHarness({
			tools: [],
			models: [{ id: "faux-1", contextWindow: 3000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 600, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
					pi.on("session_compact", async (event) => {
						order.push("hook");
						emittedIds.push({ id: event.compactionEntry.id, reason: event.reason });
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.session.subscribe((event) => {
			if (event.type === "entry_appended" && event.entry.type === "compaction") order.push(event.entry.id);
			if (event.type === "compaction_end") order.push("end");
		});

		harness.setResponses([
			() => fauxAssistantMessage("turn 1a"),
			() => fauxAssistantMessage("turn 1b"),
			() => fauxAssistantMessage("turn 2a"),
			() => fauxAssistantMessage("turn 2b"),
			() => fauxAssistantMessage("x".repeat(4800)),
			() => fauxAssistantMessage("x".repeat(4400)),
			() => fauxAssistantMessage("turn 4a"),
			() => fauxAssistantMessage("z".repeat(7200)),
		]);

		await harness.session.prompt("message 1a");
		await harness.session.prompt("message 1b");
		await harness.session.compact();

		await harness.session.prompt("message 2a");
		await harness.session.prompt("message 2b");
		await harness.session.compact();

		await harness.session.prompt("message 3a");
		await harness.session.prompt("message 3b");
		expect(harness.eventsOfType("compaction_end")).toHaveLength(3);

		// PEA-248: the next responses can share the compaction's millisecond.
		vi.setSystemTime(new Date(harness.sessionManager.getLeafEntry()!.timestamp));
		await harness.session.prompt("message 4a");
		await harness.session.prompt("message 4b");
		expect(harness.eventsOfType("compaction_end")).toHaveLength(4);

		const compactionEntries = harness.sessionManager
			.getEntries()
			.filter((entry): entry is CompactionEntry => entry.type === "compaction");
		expect(compactionEntries).toHaveLength(4);
		expect(new Set(compactionEntries.map((entry) => entry.id)).size).toBe(4);
		expect(order).toEqual(compactionEntries.flatMap((entry) => [entry.id, "hook", "end"]));
		expect(emittedIds).toEqual([
			{ id: compactionEntries[0]!.id, reason: "manual" },
			{ id: compactionEntries[1]!.id, reason: "manual" },
			{ id: compactionEntries[2]!.id, reason: "threshold" },
			{ id: compactionEntries[3]!.id, reason: "threshold" },
		]);
	});
});
