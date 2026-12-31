import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	createModels,
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
	type Model,
	type Models,
	type ModelsSimpleStreamOptions,
	OPENAI_PERSISTENT_BUDGET_MS,
	PI_ATTRIBUTION,
	type SimpleStreamOptions,
	type SystemMessage,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import {
	AgentDoc,
	AssistantEntry,
	type Conversation,
	createRegistry,
	defineDoc,
	defineExtension,
	defineTool,
	type Extension,
	GenerationTask,
	Harness,
	type HarnessSettings,
	hook,
	LiveDoc,
	type LiveState,
	MemoryStorage,
	ProviderDoc,
	type RegistrySnapshot,
	type TaskId,
	UserEntry,
	wrapSection,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { configure, resolveSettings } from "../src/harness/agent.ts";
import type { SessionImpl } from "../src/session/session.ts";
import { allEntries, type ChatSetup, chatSetup, openChat, textOf, unanswered, waitFor } from "./chat-support.ts";
import { addHooks, addSection, addTool } from "./harness-support.ts";
import { ControlledStorage, context, followCommits } from "./session-support.ts";

const ERROR_503 = fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" });

async function live(harness: Harness, conversation: Conversation): Promise<Readonly<LiveState> | undefined> {
	return harness.snapshot(LiveDoc, conversation.id, context);
}

async function runTask(harness: Harness, conversation: Conversation): Promise<TaskId> {
	let taskId: TaskId | undefined;
	await waitFor(async () => {
		taskId = (await live(harness, conversation))?.run?.taskId;
		return taskId !== undefined;
	});
	return taskId!;
}

/** `models` with `streamSimple` replaced. */
function withStream(models: Models, streamSimple: Models["streamSimple"]): Models {
	return new Proxy(models, {
		get(target, property) {
			if (property === "streamSimple") return streamSimple;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/**
 * A stream that commits one partial and then ends with a final message that is not strict JSON, so the classification
 * commit throws and the scheduler faults the task.
 */
function invalidFinalStream(): ReturnType<Models["streamSimple"]> {
	const events = async function* () {
		yield { type: "start", partial: fauxAssistantMessage("partial", { stopReason: "pending" }) };
		await new Promise((resolve) => setTimeout(resolve, 300));
	};
	const final = { ...fauxAssistantMessage("final"), invalid: () => {} };
	return { [Symbol.asyncIterator]: events, result: async () => final } as unknown as ReturnType<
		Models["streamSimple"]
	>;
}

function livePublications(harness: Harness): LiveState[] {
	const values: LiveState[] = [];
	followCommits(harness, (publication) => {
		for (const change of publication.changes) {
			if (change.type === "document" && change.record.kind === "pi.live" && change.kind === "change") {
				values.push(change.value as LiveState);
			}
		}
	});
	return values;
}

describe("generation policy", () => {
	function astra() {
		const setup = chatSetup({
			api: "openai-responses",
			models: [{ id: "faux-1", reasoning: true }, { id: "faux-2" }],
		});
		Object.assign(setup.models.getModel("faux", "faux-1")!, { compat: { supportsPersistentMode: true } });
		setup.settings.compaction = { enabled: false, keepRecentTokens: 1 };
		return setup;
	}

	it("keeps cache affinity independent of the socket across a fork", async () => {
		const setup = chatSetup();
		const seen: SimpleStreamOptions[] = [];
		setup.faux.setResponses(
			Array.from({ length: 3 }, () => (_transcript, options) => {
				seen.push(options!);
				return fauxAssistantMessage("ok");
			}),
		);
		setup.settings.stream = { thinkingDisplay: "omitted", serviceTier: "priority", disableContinuation: true };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await (await root.submit({ type: "input", content: "root" }, context)).wait(context);
		const tail = (await allEntries(root)).at(-1)!.id;
		for (const providerIdentity of [{ inheritCacheSessionId: true }, { inheritConnectionKey: true }]) {
			const fork = await root.fork(tail, { ownership: { kind: "ownerless" }, providerIdentity }, context);
			await (await fork.submit({ type: "input", content: "fork" }, context)).wait(context);
		}
		expect(seen[0]).toMatchObject(setup.settings.stream);
		expect(seen[1]?.sessionId).toBe(seen[0]?.sessionId);
		expect(seen[1]?.connectionKey).not.toBe(seen[0]?.connectionKey);
		expect(seen[2]?.sessionId).not.toBe(seen[0]?.sessionId);
		expect(seen[2]?.connectionKey).toBe(seen[0]?.connectionKey);
		await harness.close(context);
	});

	it("refuses an opt-out when the selected provider aliases the hosted model", async () => {
		const setup = astra();
		Object.assign(setup.models.getModel("faux", "faux-1")!, { underlyingProvider: "openai" });
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.configure(
			{ hostedPersistentModels: [{ provider: "openai", model: "faux-1", api: "openai-responses" }] },
			context,
		);
		expect((await root.agent(context)).persistence).toBe("persistent");
		await expect(root.configure({ persistence: "standard" }, context)).rejects.toThrow("requires persistent mode");
		await root.reset(undefined, context);
		await root.configure({ persistence: "standard" }, context);
		await harness.close(context);
	});

	it("continues hosted history without a marker unless standard mode is explicit", async () => {
		const setup = astra();
		setup.faux.setResponses([
			{ ...fauxAssistantMessage("hosted"), providerThinkingLevel: "persistent" },
			fauxAssistantMessage("continued"),
			fauxAssistantMessage("not reached"),
		]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.configure({ persistence: "persistent" }, context);
		expect((await (await root.submit({ type: "input", content: "start" }, context)).wait(context)).status).toBe(
			"done",
		);
		expect((await harness.snapshot(AgentDoc, root.id, context))?.hostedPersistentModels).toEqual([
			{ provider: "faux", model: "faux-1", api: "openai-responses" },
		]);
		// A transcript with hosted history but no marker and no explicit mode continues in hosted mode.
		await root.configure({ persistence: null, hostedPersistentModels: [] }, context);
		expect(await (await root.submit({ type: "input", content: "continue" }, context)).wait(context)).toMatchObject({
			status: "done",
		});
		// Explicit standard mode remains incompatible with that hosted history.
		await root.configure({ persistence: "standard" }, context);
		expect(await (await root.submit({ type: "input", content: "refuse" }, context)).wait(context)).toMatchObject({
			status: "unanswered",
			reason: "model_error",
			detail:
				"OpenAI requires persistent mode in this hosted context. Reset the context before switching to standard mode.",
		});
		expect(setup.faux.getPendingResponseCount()).toBe(1);
		await harness.close(context);
	});

	it("reconciles the client clock after authorization and executes its tool", async () => {
		const setup = astra();
		const declarations: Message[][] = [];
		setup.faux.setResponses([
			(transcript, options) => {
				options!.preparePersistent!(true, transcript);
				declarations.push(transcript.messages);
				return fauxAssistantMessage([fauxToolCall("clock", { action: "curr_time" })], { stopReason: "toolUse" });
			},
			(transcript, options) => {
				options!.preparePersistent!(true, transcript);
				declarations.push(transcript.messages);
				return fauxAssistantMessage("ok");
			},
		]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.configure({ persistence: "persistent" }, context);
		expect((await (await root.submit({ type: "input", content: "time" }, context)).wait(context)).status).toBe(
			"done",
		);
		expect(declarations[0]?.[0]).toMatchObject({
			role: "system",
			sections: { persistent_budget: expect.stringContaining("deadline") },
			toolsAdded: [expect.objectContaining({ name: "clock" })],
		});
		expect(declarations[1]?.find((message) => message.role === "toolResult")).toMatchObject({
			isError: false,
			content: [{ type: "text", text: expect.stringContaining("seconds remaining") }],
		});
		expect((await root.agent(context)).persistentReasoning?.clock).toBe("client");
		await harness.close(context);
	});

	for (const renew of [true, false]) {
		it(`checks the client clock before another request after tools (renew = ${renew})`, async () => {
			const setup = astra();
			let now = 1000;
			setup.now = () => now;
			const requests: number[] = [];
			setup.faux.setResponses([
				(transcript, options) => {
					options!.preparePersistent!(true, transcript);
					requests.push(now);
					now += OPENAI_PERSISTENT_BUDGET_MS;
					return fauxAssistantMessage([fauxToolCall("clock", { action: "curr_time" })], { stopReason: "toolUse" });
				},
				(transcript, options) => {
					options!.preparePersistent!(true, transcript);
					requests.push(now);
					return fauxAssistantMessage("done");
				},
			]);
			const { harness, root } = await openChat(new MemoryStorage(), setup);
			await root.configure({ persistence: "persistent", renewPersistentDeadline: renew }, context);
			const submission = await root.submit({ type: "input", content: "time" }, context);
			const result = await submission.wait(context);
			expect(requests).toEqual(renew ? [1000, now] : [1000]);
			expect(result).toMatchObject(
				renew ? { status: "done" } : { status: "unanswered", reason: "persistent_deadline" },
			);
			const pin = (await root.agent(context)).persistentReasoning;
			expect(pin?.deadlineAt).toBe(renew ? now + OPENAI_PERSISTENT_BUDGET_MS : now);
			expect(pin?.renewal).toBeUndefined();
			if (!renew) {
				const retry = await root.submit({ type: "continue" }, context);
				expect(await retry.wait(context)).toMatchObject({ status: "unanswered", reason: "persistent_deadline" });
				expect(requests).toEqual([1000]);
				const fresh = await root.submit({ type: "input", content: "new question" }, context);
				expect((await fresh.wait(context)).status).toBe("done");
				expect(requests).toEqual([1000, now]);
				expect((await root.agent(context)).persistentReasoning).toMatchObject({
					startedAt: now,
					deadlineAt: now + OPENAI_PERSISTENT_BUDGET_MS,
				});
			}
			await harness.close(context);
		});

		it(`handles a hosted deadline separately from output length (renew = ${renew})`, async () => {
			const setup = astra();
			const renewals: boolean[] = [];
			const expired = {
				...fauxAssistantMessage("partial", { stopReason: "length" }),
				rawStopReason: "incomplete.reasoning_deadline_exceeded",
				providerThinkingLevel: "persistent",
			};
			setup.faux.setResponses([
				(transcript, options) => {
					renewals.push(options!.preparePersistent!(false, transcript));
					return expired;
				},
				(transcript, options) => {
					renewals.push(options!.preparePersistent!(false, transcript));
					return { ...fauxAssistantMessage("final"), providerThinkingLevel: "persistent", responseId: "fresh" };
				},
				fauxAssistantMessage("summary"),
			]);
			const { harness, root } = await openChat(new MemoryStorage(), setup);
			await root.configure({ persistence: "persistent", renewPersistentDeadline: renew }, context);
			const submission = await root.submit({ type: "input", content: "continue" }, context);
			const result = await submission.wait(context);
			expect(renewals).toEqual(renew ? [false, true] : [false]);
			if (renew) {
				expect(result.status).toBe("done");
				const before = await harness.snapshot(AgentDoc, root.id, context);
				expect(before?.persistentReasoning).toMatchObject({ clock: "hosted", responseId: "fresh" });
				expect(before?.persistentReasoning?.renewal).toBeUndefined();
				expect(before?.hostedPersistentModels).toEqual([
					{ model: "faux-1", provider: "faux", api: "openai-responses" },
				]);
				await harness.waitForTask(await root.compact(undefined, context), context);
				expect((await root.context(context)).head?.kind).toBe("pi.compaction");
				await expect(root.configure({ persistence: "standard" }, context)).rejects.toThrow(
					"requires persistent mode",
				);
				expect(await harness.snapshot(AgentDoc, root.id, context)).toEqual(before);
				const other = { provider: "faux", modelId: "faux-2" };
				await root.configure({ model: other, persistence: "standard" }, context);
				const hosted = { provider: "faux", modelId: "faux-1" };
				await expect(root.configure({ model: hosted }, context)).rejects.toThrow("requires persistent mode");
				expect(await root.agent(context)).toMatchObject({ model: other, persistence: "standard" });
				await root.configure({ model: hosted, persistence: null }, context);
				expect((await root.agent(context)).persistence).toBe("persistent");
				await root.reset(undefined, context);
				expect((await root.agent(context)).persistentReasoning).toBeUndefined();
				expect((await root.agent(context)).hostedPersistentModels).toEqual([]);
			} else {
				expect(result).toMatchObject({ status: "unanswered", reason: "persistent_deadline" });
				const failure = (await live(harness, root))!.runFailure!;
				const task = await harness.waitForTask(failure.taskId, context);
				expect(task.state.outcome).toMatchObject({
					status: "failed",
					reason: "persistent_deadline",
					error: { detail: { reason: "persistent_deadline" } },
				});
			}
			await harness.close(context);
		});
	}

	it("records persistentReasoning.renewal.requestedAt from the harness clock via configure()", async () => {
		const setup = astra();
		let clockNow = 1_700_000_123_456;
		setup.now = () => clockNow;
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.configure(
			{
				setPersistentReasoning: {
					provider: "faux",
					model: "faux-1",
					thinkingLevel: "high",
					clock: "client",
					startedAt: 1_700_000_000_000,
					deadlineAt: 1_700_000_600_000,
				},
			},
			context,
		);
		await root.configure({ requestPersistentRenewal: true }, context);
		expect((await root.agent(context)).persistentReasoning?.renewal).toEqual({
			requestedAt: 1_700_000_123_456,
			reason: "deadline",
			attempt: 1,
		});
		clockNow += 5_000;
		await root.commit(
			(tx) => configure(tx, root.id, { requestPersistentRenewal: true }, undefined, () => clockNow),
			context,
		);
		expect((await root.agent(context)).persistentReasoning?.renewal).toEqual({
			requestedAt: 1_700_000_128_456,
			reason: "deadline",
			attempt: 2,
		});
		await harness.close(context);
	});
});

describe("generation", () => {
	it("answers an input and settles its submission", async () => {
		const setup = chatSetup();
		addSection(setup.registry, "preamble", () => "You are helpful.", { tag: false });
		setup.faux.setResponses([fauxAssistantMessage("Hello there")]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		const settled = await submission.wait(context);
		if (settled.status !== "done" || settled.type !== "input") throw new Error(`Unexpected ${settled.status}`);

		const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		expect(textOf(answer?.model?.[0])).toBe("Hello there");
		const entries = await allEntries(root);
		expect(entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.system", "pi.assistant"]);
		expect(entries[0]!.id).toBe(settled.entry);
		expect(entries[1]!.model).toEqual([
			{ role: "system", content: "", sections: { preamble: "You are helpful." }, timestamp: expect.any(Number) },
		]);
		expect(await live(harness, root)).toEqual({});
		const task = (await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 10), context)).items[0];
		expect(task?.kind).toBe("pi.generation");
		// Entries written by the generation are attributed to it; the admitted user entry is not task work.
		expect(entries.map((entry) => entry.byTaskId)).toEqual([undefined, task!.id, task!.id]);
		expect(task?.state).toEqual({
			status: "terminal",
			outcome: { status: "completed", result: { entryId: settled.answer } },
		});
		await harness.close(context);
	});

	it("stores partials as deltas and a complete base once nothing is in flight", async () => {
		const setup = chatSetup({ tokensPerSecond: 200, tokenSize: { min: 1, max: 1 } });
		setup.faux.setResponses([fauxAssistantMessage("w".repeat(200))]);
		// Store deferred partials well within the stream, so some reach Storage before the answer.
		setup.settings.progress = { persistWithinMs: 100 };
		const storage = new ControlledStorage();
		const { harness, root } = await openChat(storage, setup);
		const record = await storage.findDocument(
			{ kind: "pi.live", scope: { kind: "conversation", conversationId: root.id } },
			"current",
			context,
		);
		harness.resume();
		await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
		const contents = storage.commits.flatMap((writes) =>
			writes.flatMap((write) =>
				write.type === "document.change" && write.id === record!.id ? [write.content.kind] : [],
			),
		);
		// Streaming writes deltas; the commit that settles the answer clears generation and writes a base.
		expect(contents).toContain("delta");
		expect(contents.at(-1)).toBe("base");
		await harness.close(context);
	});

	it("still ends a run whose input something else already settled", async () => {
		const setup = chatSetup();
		const busy = unanswered();
		setup.faux.setResponses([busy.step]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		await busy.reached;
		await root.commit(
			(tx) => tx.settleSubmission(submission.id, { status: "unanswered", reason: "withdrawn" }),
			context,
		);
		const taskId = await runTask(harness, root);
		await harness.abortTask(taskId, context);
		expect((await harness.waitForTask(taskId, context)).state.outcome).toEqual({ status: "aborted" });
		// The earlier settlement stays; the run's own settlement leaves it unchanged.
		expect(await submission.status(context)).toMatchObject({ status: "unanswered", reason: "withdrawn" });
		// A run ends without an answer even when its inputs were settled already.
		expect(await live(harness, root)).toEqual({
			runFailure: { taskId, inputs: [submission.id], reason: "aborted", first: expect.any(Number) },
		});
		await harness.close(context);
	});

	it("fails with no_model when no model is configured or the model is unknown", async () => {
		const setup = chatSetup();
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const plain = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		harness.resume();
		const unset = await (await plain.submit({ type: "input", content: "hi" }, context)).wait(context);
		expect(unset).toMatchObject({ status: "unanswered", reason: "no_model" });

		await root.configure({ model: { provider: "faux", modelId: "missing" } }, context);
		const unknown = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
		expect(unknown).toMatchObject({ status: "unanswered", reason: "no_model", entry: expect.any(Number) });
		expect((await allEntries(root)).map((entry) => entry.kind)).toEqual(["pi.user"]);
		const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 10), context);
		expect(tasks.items[0]!.state).toEqual({
			status: "terminal",
			outcome: {
				status: "failed",
				error: { message: "Model faux/missing is not available", detail: { reason: "no_model" } },
			},
		});
		expect(await live(harness, root)).toEqual({
			runFailure: {
				taskId: tasks.items[0]!.id,
				inputs: [expect.any(Number)],
				reason: "no_model",
				detail: "Model faux/missing is not available",
				first: expect.any(Number),
			},
		});
		expect((await live(harness, plain))?.runFailure).toMatchObject({
			reason: "no_model",
			detail: "No model is configured",
		});
		await harness.close(context);
	});

	it("retries a retryable error after a durable backoff and then answers", async () => {
		const setup = chatSetup();
		addSection(setup.registry, "preamble", () => "p", { tag: false });
		setup.faux.setResponses([ERROR_503, fauxAssistantMessage("recovered")]);
		setup.settings.retry = { enabled: true, maxRetries: 3, baseDelayMs: 1 };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const values = livePublications(harness);
		harness.resume();
		const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
		expect(settled.status).toBe("done");
		const entries = await allEntries(root);
		expect(entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.system", "pi.assistant", "pi.assistant"]);
		expect((entries[2]!.model![0] as AssistantMessage).stopReason).toBe("error");
		expect(values.some((value) => value.generation?.retry?.error === "503 Service Unavailable")).toBe(true);
		expect(values.some((value) => value.generation?.attempt === 2)).toBe(true);
		expect(await live(harness, root)).toEqual({});
		await harness.close(context);
	});

	it("fails with model_error once retries are exhausted", async () => {
		const setup = chatSetup();
		setup.faux.setResponses([ERROR_503, ERROR_503, fauxAssistantMessage("never")]);
		setup.settings.retry = { enabled: true, maxRetries: 1, baseDelayMs: 1 };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
		expect(settled).toMatchObject({ status: "unanswered", reason: "model_error", detail: "503 Service Unavailable" });
		expect((await allEntries(root)).map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.assistant"]);
		expect(setup.faux.getPendingResponseCount()).toBe(1);
		await harness.close(context);
	});

	it("fails a retryable error without retrying when the retry policy is disabled", async () => {
		const setup = chatSetup();
		setup.faux.setResponses([ERROR_503, fauxAssistantMessage("never")]);
		setup.settings.retry = { enabled: false };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
		expect(settled).toMatchObject({ status: "unanswered", reason: "model_error" });
		expect(setup.faux.state.callCount).toBe(1);
		await harness.close(context);
	});

	it("lets a selected onRetryExhausted hook grant one extra retry after exhausted provider failures, keeping the original submission, generation, and completed tool effect", async () => {
		const setup = chatSetup();
		let effectRuns = 0;
		addTool(
			setup.registry,
			defineTool({
				name: "record_effect",
				description: "Records a completed side effect",
				parameters: obj({}),
				execute: async () => {
					effectRuns++;
					return { output: [{ type: "text", text: "effect-done" }] };
				},
			}),
		);
		const seen: Array<{ attempt: number; reason: "model_error" | "interrupted"; taskId: TaskId }> = [];
		addHooks(
			setup.registry,
			GenerationTask,
			{
				onRetryExhausted: ({ attempt, reason }, api) => {
					seen.push({ attempt, reason, taskId: api.taskId });
					return attempt === 2 ? { retry: true } : undefined;
				},
			},
			"retry-recovery",
		);
		setup.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("record_effect", {}, { id: "c1" })], { stopReason: "toolUse" }),
			ERROR_503,
			ERROR_503,
			fauxAssistantMessage("recovered"),
		]);
		setup.settings.retry = { enabled: true, maxRetries: 1, baseDelayMs: 1 };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.configure({ maxTurns: 2 }, context);
		const values = livePublications(harness);
		harness.resume();
		const settled = await (await root.submit({ type: "input", content: "finish the job" }, context)).wait(context);
		if (settled.status !== "done" || settled.type !== "input") {
			throw new Error(`Unexpected ${settled.status}`);
		}
		const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		expect(textOf(answer?.model?.[0])).toBe("recovered");
		expect(effectRuns).toBe(1);
		expect(seen).toEqual([{ attempt: 2, reason: "model_error", taskId: expect.any(Number) }]);
		expect((await allEntries(root)).filter((entry) => UserEntry.is(entry))).toHaveLength(1);
		const generations = (await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 20), context)).items
			.filter((task) => task.kind === GenerationTask.definition.name)
			.sort((a, b) => a.id - b.id);
		expect(generations).toHaveLength(2);
		expect(generations[1]!.id).toBe(seen[0]!.taskId);
		expect(generations[1]!.state).toEqual({
			status: "terminal",
			outcome: { status: "completed", result: { entryId: settled.answer } },
		});
		expect(values.some((value) => value.generation?.attempt === 2 && value.generation.retry !== undefined)).toBe(
			true,
		);
		expect(values.some((value) => value.generation?.attempt === 3 && value.run?.turns === 1)).toBe(true);
		expect(await live(harness, root)).toEqual({});
		await harness.close(context);
	});

	it("gates onRetryExhausted on extension selection, positive enabled retries, retryable errors, decline, and abort", async () => {
		const calls: Array<{ attempt: number; reason: "model_error" | "interrupted" }> = [];
		const optIn = defineExtension({
			name: "opt-in-retry",
			hooks: [
				hook(GenerationTask, {
					onRetryExhausted: ({ attempt, reason }) => {
						calls.push({ attempt, reason });
						return { retry: true };
					},
				}),
			],
		});

		const scenarios = [
			{
				extensions: [] as Extension[],
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
				responses: [ERROR_503, ERROR_503, fauxAssistantMessage("never")],
				expectedCalls: 2,
			},
			{
				retry: { enabled: false, maxRetries: 1, baseDelayMs: 1 },
				responses: [ERROR_503, fauxAssistantMessage("never")],
				expectedCalls: 1,
			},
			{
				retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 },
				responses: [ERROR_503, fauxAssistantMessage("never")],
				expectedCalls: 1,
			},
			{
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
				responses: [fauxAssistantMessage([], { stopReason: "error", errorMessage: "Invalid request" })],
				expectedCalls: 1,
			},
			{
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
				responses: [
					fauxAssistantMessage([], {
						stopReason: "error",
						errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
					}),
				],
				expectedCalls: 1,
			},
		];
		for (const scenario of scenarios) {
			const setup = chatSetup();
			setup.registry.install(optIn);
			setup.settings.retry = scenario.retry;
			setup.settings.compaction = { enabled: false };
			setup.faux.setResponses([...scenario.responses]);
			const { harness, root } = await openChat(new MemoryStorage(), setup);
			if (scenario.extensions !== undefined) await root.configure({ extensions: scenario.extensions }, context);
			harness.resume();
			expect(await (await root.submit({ type: "input", content: "hi" }, context)).wait(context)).toMatchObject({
				status: "unanswered",
				reason: "model_error",
			});
			expect(setup.faux.state.callCount).toBe(scenario.expectedCalls);
			await harness.close(context);
		}
		expect(calls).toEqual([]);

		const setup = chatSetup();
		let reachedHook!: () => void;
		const inHook = new Promise<void>((resolve) => {
			reachedHook = resolve;
		});
		addHooks(setup.registry, GenerationTask, {
			onRetryExhausted: ({ attempt, reason }, _api, hookContext) => {
				calls.push({ attempt, reason });
				if (calls.length === 1) return undefined;
				reachedHook();
				return new Promise<{ readonly retry: true }>((done) => {
					hookContext.abortSignal?.addEventListener("abort", () => done({ retry: true }), { once: true });
				});
			},
		});
		setup.settings.retry = { enabled: true, maxRetries: 1, baseDelayMs: 1 };
		setup.faux.setResponses([ERROR_503, ERROR_503, ERROR_503, ERROR_503, fauxAssistantMessage("never")]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		expect(await (await root.submit({ type: "input", content: "decline" }, context)).wait(context)).toMatchObject({
			status: "unanswered",
			reason: "model_error",
		});
		const pending = await root.submit({ type: "input", content: "abort" }, context);
		await inHook;
		await harness.abortTask(await runTask(harness, root), context);
		expect(await pending.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(calls).toEqual([
			{ attempt: 2, reason: "model_error" },
			{ attempt: 2, reason: "model_error" },
		]);
		expect(setup.faux.getPendingResponseCount()).toBe(1);
		await harness.close(context);
	});

	it("reports section wrapper failures while preparing", async () => {
		const setup = chatSetup();
		addSection(setup.registry, "cwd", () => "/repo");
		setup.registry.install(
			defineExtension({
				name: "broken",
				wraps: [
					wrapSection("cwd", () => {
						throw new Error("wrapper failed");
					}),
				],
			}),
		);
		setup.faux.setResponses([fauxAssistantMessage("ok")]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		expect((await (await root.submit({ type: "input", content: "hi" }, context)).wait(context)).status).toBe("done");
		expect(setup.reports).toContainEqual(new Error("wrapper failed"));
		// The failed section is absent, so nothing was rendered.
		expect((await allEntries(root)).map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
		await harness.close(context);
	});

	it("fails a non-retryable error without retrying", async () => {
		const setup = chatSetup();
		setup.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "Invalid request" }),
			fauxAssistantMessage("never"),
		]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
		expect(settled).toMatchObject({ status: "unanswered", reason: "model_error", detail: "Invalid request" });
		const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 10), context);
		expect(tasks.items[0]!.state).toMatchObject({
			outcome: { status: "failed", error: { message: "Invalid request", detail: { reason: "model_error" } } },
		});
		await harness.close(context);
	});

	it("polls a deferred response until it is ready", async () => {
		const setup = chatSetup({ deferred: { pendingFetches: 1, pollAfterMs: 1 } });
		setup.faux.setResponses([fauxAssistantMessage("deferred answer")]);
		setup.settings.stream = { deferred: true };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const values = livePublications(harness);
		harness.resume();
		const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
		if (settled.status !== "done" || settled.type !== "input") throw new Error(`Unexpected ${settled.status}`);
		expect(setup.faux.state.deferredFetchCount).toBe(2);
		const pollTimes = values.flatMap((value) =>
			value.generation?.deferred === undefined ? [] : [value.generation.deferred.pollAt],
		);
		expect(pollTimes.length).toBe(2);
		expect(pollTimes[1]!).toBeGreaterThan(pollTimes[0]!);
		const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		expect(textOf(answer?.model?.[0])).toBe("deferred answer");
		await harness.close(context);
	});

	it("converts the committed partial when aborted during streaming", async () => {
		const setup = chatSetup({ tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } });
		setup.faux.setResponses([fauxAssistantMessage("x".repeat(400))]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		const taskId = await runTask(harness, root);
		await waitFor(async () => textOf((await live(harness, root))?.generation?.message as Message) !== undefined);
		const partial = (await live(harness, root))!.generation!.message!;
		expect(await harness.abortTask(taskId, context)).toBe("marked");
		expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		const entries = await allEntries(root);
		expect(entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
		const converted = entries[1]!.model![0] as AssistantMessage;
		expect(converted.stopReason).toBe("aborted");
		expect(textOf(converted)!.startsWith(textOf(partial as Message)!)).toBe(true);
		expect(await live(harness, root)).toEqual({
			runFailure: { taskId, inputs: [submission.id], reason: "aborted", first: expect.any(Number) },
		});
		expect((await harness.waitForTask(taskId, context)).state.outcome).toEqual({ status: "aborted" });
		await harness.close(context);
	});

	it("cancels a deferred response when aborted during polling", async () => {
		const setup = chatSetup({ deferred: { pendingFetches: 100, pollAfterMs: 60_000 } });
		setup.faux.setResponses([fauxAssistantMessage("never")]);
		setup.settings.stream = { deferred: true };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		const taskId = await runTask(harness, root);
		await waitFor(async () => (await live(harness, root))?.generation?.deferred !== undefined);
		await harness.abortTask(taskId, context);
		expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(setup.faux.state.cancelledDeferred).toHaveLength(1);
		expect(await live(harness, root)).toEqual({
			runFailure: { taskId, inputs: [submission.id], reason: "aborted", first: expect.any(Number) },
		});
		await harness.close(context);
	});

	it("reports a failed deferred cancellation and still ends the run aborted", async () => {
		const base = chatSetup({ deferred: { pendingFetches: 100, pollAfterMs: 60_000 } });
		base.faux.setResponses([fauxAssistantMessage("never")]);
		const models = new Proxy(base.models, {
			get(target, property) {
				if (property === "cancelDeferred") return async () => Promise.reject(new Error("cancel failed"));
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const setup: ChatSetup = { ...base, models };
		setup.settings.stream = { deferred: true };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		const taskId = await runTask(harness, root);
		await waitFor(async () => (await live(harness, root))?.generation?.deferred !== undefined);
		await harness.abortTask(taskId, context);
		expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(setup.reports).toContainEqual(new Error("cancel failed"));
		expect(await live(harness, root)).toEqual({
			runFailure: { taskId, inputs: [submission.id], reason: "aborted", first: expect.any(Number) },
		});
		await harness.close(context);
	});

	it("forwards stream options and the thinking level", async () => {
		const setup = chatSetup();
		const seen: (SimpleStreamOptions | undefined)[] = [];
		setup.faux.setResponses([
			(_context, options) => {
				seen.push(options);
				return fauxAssistantMessage("a");
			},
			(_context, options) => {
				seen.push(options);
				return fauxAssistantMessage("b");
			},
		]);
		setup.settings.stream = {
			timeoutMs: 1234,
			headers: { "x-test": "1" },
			websocketConnectTimeoutMs: 5678,
			thinkingBudgets: { minimal: 128, low: 512, medium: 2048, high: 8192 },
		};
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.configure({ thinkingLevel: "high" }, context);
		harness.resume();
		await (await root.submit({ type: "input", content: "one" }, context)).wait(context);
		// Both are read at the next preparation: the thinking level from pi.agent, the stream options live from settings.
		await root.configure({ thinkingLevel: null }, context);
		setup.settings.stream = { timeoutMs: 99 };
		await (await root.submit({ type: "input", content: "two" }, context)).wait(context);
		const sessionId = (await harness.snapshot(ProviderDoc, root.id, context))!.sessionId;
		expect(seen[0]).toMatchObject({
			timeoutMs: 1234,
			headers: { "x-test": "1" },
			reasoning: "high",
			sessionId,
			websocketConnectTimeoutMs: 5678,
			thinkingBudgets: { minimal: 128, low: 512, medium: 2048, high: 8192 },
		});
		expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
		expect(seen[1]!.reasoning).toBeUndefined();
		expect(seen[1]).toMatchObject({ timeoutMs: 99, sessionId });
		expect(seen[1]!.headers).toBeUndefined();
		expect(seen[1]!.websocketConnectTimeoutMs).toBeUndefined();
		expect(seen[1]!.thinkingBudgets).toBeUndefined();
		await harness.close(context);
	});

	it("records the requested thinking level on answers, streamed and polled", async () => {
		const setup = chatSetup({ deferred: { pendingFetches: 1, pollAfterMs: 1 } });
		setup.faux.setResponses([fauxAssistantMessage("streamed"), fauxAssistantMessage("polled")]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		harness.resume();
		const answer = async (content: string) => {
			const settled = await (await root.submit({ type: "input", content }, context)).wait(context);
			if (settled.status !== "done" || settled.type !== "input") throw new Error(`Unexpected ${settled.status}`);
			return (await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context))?.model?.[0];
		};
		await root.configure({ thinkingLevel: "high" }, context);
		expect(await answer("one")).toMatchObject({ thinkingLevel: "high" });
		setup.settings.stream = { deferred: true };
		expect(await answer("two")).toMatchObject({ thinkingLevel: "high" });
		expect(setup.faux.state.deferredFetchCount).toBe(2);
		await harness.close(context);
	});

	it("attributes model requests to pi by default and merges the Harness identity over it", async () => {
		const seen: (SimpleStreamOptions["identity"] | undefined)[] = [];
		const capture = (_context: unknown, options?: SimpleStreamOptions) => {
			seen.push(options?.identity);
			return fauxAssistantMessage("ok");
		};
		const acme = { name: "acme", url: "https://acme.example" };
		for (const identity of [undefined, { userAgent: "short" as const, attribution: acme }]) {
			const setup = chatSetup();
			setup.identity = identity;
			setup.faux.setResponses([capture]);
			const { harness, root } = await openChat(new MemoryStorage(), setup);
			harness.resume();
			await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
			await harness.close(context);
		}
		expect(seen).toEqual([
			{ attribution: PI_ATTRIBUTION, client: "pi-durable" },
			{ attribution: acme, client: "pi-durable", userAgent: "short" },
		]);
	});

	// Regression coverage for #10424.
	it("keeps provider session IDs request-local across concurrent conversations", async () => {
		const setup = chatSetup();
		const seen = new Map<string, string[]>();
		const capture = (request: { messages: readonly Message[] }, options?: SimpleStreamOptions) => {
			const message = request.messages.findLast((candidate) => candidate.role === "user");
			const content = message?.role === "user" ? message.content : undefined;
			const text = typeof content === "string" ? content : "";
			const values = seen.get(text) ?? [];
			values.push(options?.sessionId ?? "");
			seen.set(text, values);
			return fauxAssistantMessage(`answer:${text}`);
		};
		setup.faux.setResponses([capture, capture, capture, capture]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const child = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			},
			context,
		);
		harness.resume();
		await Promise.all(
			[root, child].map(async (conversation, index) => {
				await (await conversation.submit({ type: "input", content: `first-${index}` }, context)).wait(context);
			}),
		);
		await Promise.all(
			[root, child].map(async (conversation, index) => {
				await (await conversation.submit({ type: "input", content: `second-${index}` }, context)).wait(context);
			}),
		);
		const rootId = (await harness.snapshot(ProviderDoc, root.id, context))!.sessionId;
		const childId = (await harness.snapshot(ProviderDoc, child.id, context))!.sessionId;
		expect(rootId).not.toBe(childId);
		expect(seen.get("first-0")).toEqual([rootId]);
		expect(seen.get("second-0")).toEqual([rootId]);
		expect(seen.get("first-1")).toEqual([childId]);
		expect(seen.get("second-1")).toEqual([childId]);
		await harness.close(context);
	});

	// Regression coverage for #10424.
	it("creates and persists provider state before a legacy conversation's request", async () => {
		const setup = chatSetup();
		let sent: string | undefined;
		setup.faux.setResponses([
			(_request, options) => {
				sent = options?.sessionId;
				return fauxAssistantMessage("ok");
			},
		]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.commit((tx) => tx.retireDoc(ProviderDoc, root.id), context);
		expect(await harness.snapshot(ProviderDoc, root.id, context)).toBeUndefined();
		harness.resume();
		await (await root.submit({ type: "input", content: "legacy" }, context)).wait(context);
		const stored = await harness.snapshot(ProviderDoc, root.id, context);
		expect(stored?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
		expect(sent).toBe(stored?.sessionId);
		await harness.close(context);
	});

	it("reads settings through getters at every decision", async () => {
		const setup = chatSetup();
		let timeoutMs = 111;
		const seen: (number | undefined)[] = [];
		setup.faux.setResponses([
			(_context, options) => {
				seen.push(options?.timeoutMs);
				// The user changes the setting while the first attempt runs.
				timeoutMs = 222;
				return ERROR_503;
			},
			(_context, options) => {
				seen.push(options?.timeoutMs);
				return fauxAssistantMessage("ok");
			},
		]);
		const settings: HarnessSettings = {
			get stream() {
				return { timeoutMs };
			},
			retry: { baseDelayMs: 1 },
		};
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models: setup.models, registry: setup.registry, settings },
			context,
		);
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		expect((await (await root.submit({ type: "input", content: "hi" }, context)).wait(context)).status).toBe("done");
		// The retry prepares again, so it resolves the settings again and sends the new timeout.
		expect(seen).toEqual([111, 222]);
		await harness.close(context);
	});

	it("resolves settings over the built-in defaults", () => {
		expect(resolveSettings(undefined)).toEqual({
			stream: {},
			retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 },
			compaction: {
				providerSummary: "off",
				pruneSearchTools: true,
				enabled: true,
				reserveTokens: 16384,
				keepRecentTokens: 20000,
				backgroundTokens: 32768,
			},
			progress: { partialIntervalMs: 100, outputIntervalMs: 100, persistWithinMs: 1000 },
			toolExecution: "parallel",
			steeringMode: "one-at-a-time",
			followUpMode: "one-at-a-time",
			contextRetentionMs: 600_000,
			documentRetentionMs: expect.any(Number),
			afterFailedRun: "keep",
			restartLimit: 5,
		});
		expect(resolveSettings({ restartLimit: 0 }).restartLimit).toBe(5);
		expect(resolveSettings({ restartLimit: Number.POSITIVE_INFINITY }).restartLimit).toBe(Number.POSITIVE_INFINITY);
		expect(resolveSettings({ retry: { enabled: false }, compaction: { backgroundTokens: 0 } })).toMatchObject({
			retry: { enabled: false, maxRetries: 3, baseDelayMs: 2000 },
			compaction: { enabled: true, backgroundTokens: 0 },
		});
		expect(resolveSettings({ progress: { outputIntervalMs: 500 } }).progress).toEqual({
			partialIntervalMs: 100,
			outputIntervalMs: 500,
			persistWithinMs: 1000,
		});
		// Not a number of milliseconds, 0 or more: the default.
		expect(resolveSettings({ progress: { persistWithinMs: -1 } }).progress.persistWithinMs).toBe(1000);
		expect(resolveSettings({ progress: { persistWithinMs: 0 } }).progress.persistWithinMs).toBe(0);
	});

	it("rejects invalid softReminder bands and accepts valid ones", () => {
		const hook = () => undefined;
		const settingsWithBand = (band: unknown): HarnessSettings => {
			return { compaction: { softReminder: { threshold: 0.7, band, hook } } } as unknown as HarnessSettings;
		};
		const invalidBands: readonly unknown[] = [
			{ maxTokens: -1, fraction: 0.1 },
			{ maxTokens: 0, fraction: 0.1 },
			{ maxTokens: 1.5, fraction: 0.1 },
			{ maxTokens: 10, fraction: 0 },
			{ maxTokens: 10, fraction: 1.5 },
			{ maxTokens: 10, fraction: Number.NaN },
			{ maxTokens: 10, fraction: Number.POSITIVE_INFINITY },
			{ maxTokens: "10", fraction: 0.5 },
			null,
			1,
			[],
		];
		for (const band of invalidBands) {
			expect(() => resolveSettings(settingsWithBand(band))).toThrow(RangeError);
			expect(() => resolveSettings(settingsWithBand(band))).toThrow("softReminder.band");
		}
		for (const band of [
			{ maxTokens: 1, fraction: 1 },
			{ maxTokens: 32000, fraction: 0.7 },
		]) {
			const settings = resolveSettings(settingsWithBand(band));
			expect(settings.compaction.softReminder?.band).toEqual(band);
		}
		// An omitted band and the threshold bounds are still validated as before.
		const withoutBand = resolveSettings({ compaction: { softReminder: { threshold: 0.7, hook } } });
		expect(withoutBand.compaction.softReminder).toEqual({ threshold: 0.7, hook });
		expect(() => resolveSettings({ compaction: { softReminder: { threshold: 1, hook } } })).toThrow(RangeError);
	});

	it("commits partials no more often than progress.partialIntervalMs", async () => {
		const shortStream = (): ReturnType<Models["streamSimple"]> => {
			const events = async function* () {
				yield { type: "start", partial: fauxAssistantMessage("partial", { stopReason: "pending" }) };
				// Longer than the default 100 ms, shorter than the configured interval.
				await new Promise((resolve) => setTimeout(resolve, 300));
			};
			const final = fauxAssistantMessage("final");
			return { [Symbol.asyncIterator]: events, result: async () => final } as unknown as ReturnType<
				Models["streamSimple"]
			>;
		};
		const publishedPartial = async (settings: ChatSetup["settings"]): Promise<boolean> => {
			const base = chatSetup();
			const setup: ChatSetup = { ...base, settings, models: withStream(base.models, shortStream) };
			const { harness, root } = await openChat(new MemoryStorage(), setup);
			const values = livePublications(harness);
			harness.resume();
			const submission = await root.submit({ type: "input", content: "hi" }, context);
			expect(await submission.wait(context)).toMatchObject({ status: "done" });
			await harness.close(context);
			return values.some((value) => textOf(value.generation?.message as Message) === "partial");
		};
		expect(await publishedPartial({})).toBe(true);
		expect(await publishedPartial({ progress: { partialIntervalMs: 5000 } })).toBe(false);
	});

	it("renders sections that read conversation documents through input.read", async () => {
		const Agent = defineDoc<{ cwd: string; kind: string }>({
			checkpointWhen: () => false,
			kind: "test.agent",
			version: 1,
			scope: "conversation",
			history: "latest",
			fork: "current",
			initial: () => ({ cwd: "/", kind: "main" }),
		});
		const setup = chatSetup();
		addSection(
			setup.registry,
			"cwd",
			async (input, ctx) => (await input.read.snapshot(Agent, input.conversationId, ctx))?.cwd,
		);
		addSection(setup.registry, "agents", async (input, ctx) =>
			(await input.read.snapshot(Agent, input.conversationId, ctx))?.kind === "sub" ? undefined : "Read AGENTS.md",
		);
		setup.faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		await root.commit(async (tx) => {
			(await tx.doc(Agent, root.id)).cwd = "/repo";
		}, context);
		const sub = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { model: { provider: "faux", modelId: "faux-1" } },
				init: async (tx, id) => {
					const agent = await tx.doc(Agent, id);
					agent.kind = "sub";
					agent.cwd = "/sub";
				},
			},
			context,
		);
		harness.resume();
		await (await root.submit({ type: "input", content: "one" }, context)).wait(context);
		await (await sub.submit({ type: "input", content: "two" }, context)).wait(context);
		const sections = async (conversation: Conversation) =>
			(await allEntries(conversation)).find((entry) => entry.kind === "pi.system")?.model?.[0];
		expect(await sections(root)).toMatchObject({
			sections: { cwd: "<cwd>\n/repo\n</cwd>", agents: "<agents>\nRead AGENTS.md\n</agents>" },
		});
		expect((await sections(sub)) as SystemMessage).toEqual({
			role: "system",
			content: "",
			sections: { cwd: "<cwd>\n/sub\n</cwd>" },
			timestamp: expect.any(Number),
		});
		await harness.close(context);
	});

	it("commits no partial for a response that turns deferred after an empty start event", async () => {
		const base = chatSetup();
		const handle = { provider: "faux", modelId: "faux-1", api: "faux", id: "handle-1", pollAfterMs: 60_000 };
		const deferredStream = (): ReturnType<Models["streamSimple"]> => {
			const events = async function* () {
				yield { type: "start", partial: fauxAssistantMessage([], { stopReason: "pending" }) };
				// Longer than the partial throttle: an empty partial would be committed here.
				await new Promise((resolve) => setTimeout(resolve, 300));
			};
			const final = fauxAssistantMessage([], { stopReason: "deferred", deferred: handle });
			return { [Symbol.asyncIterator]: events, result: async () => final } as unknown as ReturnType<
				Models["streamSimple"]
			>;
		};
		const setup: ChatSetup = { ...base, models: withStream(base.models, deferredStream) };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const values = livePublications(harness);
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		await waitFor(async () => (await live(harness, root))?.generation?.deferred !== undefined);
		expect(values.some((value) => value.generation?.message !== undefined)).toBe(false);
		await harness.abortTask((await live(harness, root))!.run!.taskId, context);
		expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect((await allEntries(root)).map((entry) => entry.kind)).toEqual(["pi.user"]);
		await harness.close(context);
	});

	it("faults a run task, settling its inputs and converting the committed partial", async () => {
		const base = chatSetup();
		const setup: ChatSetup = { ...base, models: withStream(base.models, invalidFinalStream) };
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const values = livePublications(harness);
		harness.resume();
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		expect(await submission.wait(context)).toMatchObject({
			status: "unanswered",
			reason: "faulted",
			detail: expect.stringContaining("non-JSON function"),
		});
		expect(values.some((value) => textOf(value.generation?.message as Message) === "partial")).toBe(true);
		const entries = await allEntries(root);
		expect(entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
		expect(entries[1]!.model![0]).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(textOf(entries[1]!.model![0])).toBe("partial");
		expect(await live(harness, root)).toEqual({
			runFailure: {
				taskId: expect.any(Number),
				inputs: [submission.id],
				reason: "faulted",
				detail: expect.stringContaining("non-JSON function"),
				first: expect.any(Number),
			},
		});
		const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 10), context);
		expect(tasks.items[0]!.state).toMatchObject({ status: "terminal", outcome: { status: "faulted" } });
		await harness.close(context);
	});

	it("orphans a blocked run task with full run cleanup", async () => {
		const setup = chatSetup();
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		// A run whose task was stored by a newer generation definition this process cannot run.
		const { taskId, submissionId } = await (harness as unknown as SessionImpl).commitWith(async (tx) => {
			const entry = await tx.appendEntry(UserEntry, root.id, {
				model: [{ role: "user", content: "hi", timestamp: 1 }],
			});
			const submission = await tx.createSubmission({
				conversationId: root.id,
				type: "input",
				status: "placed",
				entry: entry.id,
			});
			const taskId = await tx.createTask(
				{ definition: { ...GenerationTask.definition, version: GenerationTask.definition.version + 1 } },
				{},
				{ ownership: { kind: "conversation" }, conversationId: root.id },
			);
			(await tx.doc(LiveDoc, root.id)).run = { taskId, inputs: [submission.id], turns: 0 };
			return { taskId, submissionId: submission.id };
		}, context);
		harness.resume();
		await expect(root.submit({ type: "input", content: "busy", whenBusy: "reject" }, context)).rejects.toThrow(
			"is busy",
		);
		expect(await harness.abortTask(taskId, context)).toBe("marked");
		expect((await harness.waitForTask(taskId, context)).state.outcome).toEqual({
			status: "orphaned",
			reason: "task_too_old",
		});
		expect(await (await harness.submission(submissionId, context))!.status(context)).toMatchObject({
			status: "unanswered",
			reason: "task_too_old",
		});
		expect(await live(harness, root)).toEqual({
			runFailure: { taskId, inputs: [submissionId], reason: "orphaned", detail: "task_too_old" },
		});
		await harness.close(context);
	});

	it("rejects a registry without the built-in tasks", async () => {
		const empty = createRegistry().snapshot();
		const snapshot: RegistrySnapshot = {
			installed: () => [],
			extension: () => undefined,
			tools: () => [],
			sections: () => [],
			tasks: () => empty.tasks().filter((task) => task.definition.name !== "pi.generation"),
			task: (name) => (name === "pi.generation" ? undefined : empty.task(name)),
		};
		await expect(
			Harness.open(
				new MemoryStorage(),
				{ models: chatSetup().models, registry: { snapshot: () => snapshot, subscribe: () => () => {} } },
				context,
			),
		).rejects.toThrow("Registry lacks built-in tasks pi.generation");
	});

	it("emits Anthropic fast-mode header + payload and custom beforeProviderHeaders on the real HTTP wire", async () => {
		const captured: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
		const mockFetch: typeof fetch = async (_input, init) => {
			const rawHeaders = new Headers(init?.headers);
			const headers: Record<string, string> = {};
			rawHeaders.forEach((value, key) => {
				headers[key.toLowerCase()] = value;
			});
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			captured.push({ headers, body });
			const sse = [
				`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })}\n\n`,
				`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
				`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fast wire ok" } })}\n\n`,
				`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
				`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })}\n\n`,
				`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
			].join("");
			return new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};

		const models = createModels({
			credentials: {
				read: async (provider) => (provider === "anthropic" ? { type: "api_key", key: "sk-ant-test" } : undefined),
				list: async () => [],
				modify: async (_provider, update) => update(undefined),
				delete: async () => undefined,
			},
		});
		models.setProvider(anthropicProvider());
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "anthropic-fast-wire",
				hooks: [
					hook(GenerationTask, {
						beforeProviderHeaders: ({ headers }) => ({
							headers: { ...headers, "x-durable-trace": "fast-wire" },
						}),
						beforeProviderRequest: ({ payload }) => ({
							payload: { ...(payload as Record<string, unknown>), speed: "fast" },
						}),
					}),
				],
			}),
		);
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models,
				registry,
				settings: {
					stream: { headers: { "x-base": "1" } },
				},
			},
			context,
		);
		vi.stubGlobal("fetch", mockFetch);
		try {
			harness.resume();
			const root = await harness.root(context, {
				agent: { model: { provider: "anthropic", modelId: "claude-opus-4-6" } },
			});
			const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
			expect(settled.status).toBe("done");
			expect(captured).toHaveLength(1);
			expect(captured[0]!.body.speed).toBe("fast");
			expect(captured[0]!.headers["anthropic-beta"]).toContain("fast-mode-2026-02-01");
			expect(captured[0]!.headers["x-durable-trace"]).toBe("fast-wire");
			expect(captured[0]!.headers["x-base"]).toBe("1");
		} finally {
			vi.unstubAllGlobals();
			await harness.close(context);
		}
	});

	it("subtracts provider recoveryDurationMs from the scheduled retry backoff", async () => {
		const setup = chatSetup();
		let now = 10_000;
		const scheduledAt: number[] = [];
		setup.settings.retry = { enabled: true, maxRetries: 2, baseDelayMs: 5000, maxAgentDelayMs: 10_000 };
		setup.faux.setResponses([
			{
				...fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage: "429 Too Many Requests",
				}),
				recoveryDurationMs: 2500,
			},
			fauxAssistantMessage("recovered"),
		]);
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models: setup.models,
				registry: setup.registry,
				settings: setup.settings,
				now: () => now,
				setTimer: (callback, delayMs, timerOptions) => {
					if (timerOptions.background) return undefined;
					scheduledAt.push(delayMs);
					now += delayMs;
					queueMicrotask(callback);
					return () => {};
				},
			},
			context,
		);
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(scheduledAt).toContain(2500);
		expect(scheduledAt).not.toContain(5000);
		await harness.close(context);
	});

	it("applies atomic { payload, headers } from beforeProviderRequest across 503 SDK retries while preserving Anthropic OAuth betas and surviving Request+init.headers", async () => {
		const captured: { body: Record<string, unknown>; headers: Record<string, string> }[] = [];
		const mockFetch: typeof globalThis.fetch = async (input, init) => {
			const req = input instanceof Request ? input : new Request(input, init);
			const bodyText = await req.clone().text();
			const headers: Record<string, string> = {};
			req.headers.forEach((value, key) => {
				headers[key.toLowerCase()] = value;
			});
			captured.push({ body: JSON.parse(bodyText) as Record<string, unknown>, headers });
			if (captured.length === 1) {
				return new Response(
					JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "retry" } }),
					{
						status: 503,
						headers: { "content-type": "application/json", "retry-after": "0" },
					},
				);
			}
			const sse = [
				'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-4-6","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
				'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
				'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
				'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
				'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n',
				'event: message_stop\ndata: {"type":"message_stop"}\n\n',
			].join("");
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		};

		const models = createModels({
			credentials: {
				read: async (provider) =>
					provider === "anthropic" ? { type: "api_key", key: "sk-ant-oat-test-token" } : undefined,
				list: async () => [],
				modify: async (_provider, update) => update(undefined),
				delete: async () => undefined,
			},
		});
		models.setProvider(anthropicProvider());
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "atomic-request-headers",
				hooks: [
					hook(GenerationTask, {
						beforeProviderRequest: ({ payload }) => ({
							payload: { ...(payload as Record<string, unknown>), speed: "fast" },
							headers: {
								"anthropic-beta": "fast-mode-2026-02-01,extra-beta-1",
								"x-atomic-hook": "applied",
								"x-drop-me": null,
							},
						}),
					}),
				],
			}),
		);
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models,
				registry,
				settings: {
					stream: {
						maxRetries: 1,
						maxRetryDelayMs: 1,
						headers: { "x-drop-me": "initial", "x-keep": "yes" },
					},
				},
			},
			context,
		);
		vi.stubGlobal("fetch", mockFetch);
		try {
			harness.resume();
			const root = await harness.root(context, {
				agent: { model: { provider: "anthropic", modelId: "claude-opus-4-6" } },
			});
			const settled = await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
			expect(settled.status).toBe("done");
			// Both the initial 503 attempt and the SDK transport retry (without re-running onPayload) keep exact headers.
			expect(captured).toHaveLength(2);
			for (const attempt of captured) {
				expect(attempt.body.speed).toBe("fast");
				const betas = attempt.headers["anthropic-beta"]?.split(",") ?? [];
				expect(betas).toContain("oauth-2025-04-20");
				expect(betas).toContain("extra-beta-1");
				expect(betas.filter((b) => b === "fast-mode-2026-02-01")).toHaveLength(1);
				expect(attempt.headers["x-atomic-hook"]).toBe("applied");
				expect(attempt.headers["x-keep"]).toBe("yes");
				expect(attempt.headers["x-drop-me"]).toBeUndefined();
			}
		} finally {
			vi.unstubAllGlobals();
			await harness.close(context);
		}

		// Also verify Request + init.headers preservation and custom streamOptions.fetch preservation
		// both when beforeProviderRequest returns payload-only and when it returns { payload, headers }.
		const seenByCustomFetch: Headers[] = [];
		const customFetch: typeof globalThis.fetch = async (input, init) => {
			const req = new Request(input, init);
			seenByCustomFetch.push(req.headers);
			return new Response("{}", { status: 200 });
		};
		const globalFetchSpy = vi.fn<typeof globalThis.fetch>(async () => {
			throw new Error("globalThis.fetch must not be called when streamOptions.fetch is provided");
		});
		vi.stubGlobal("fetch", globalFetchSpy);
		try {
			const models2 = createModels();
			let returnHeaders = false;
			const reqSetup = chatSetup();
			reqSetup.registry.install(
				defineExtension({
					name: "req-init-headers",
					hooks: [
						hook(GenerationTask, {
							beforeProviderRequest: ({ payload }) =>
								returnHeaders ? { payload, headers: { "x-added": "1", "x-drop": null } } : { payload },
						}),
					],
				}),
			);
			const customModel = {
				id: "req-model",
				name: "req-model",
				api: "custom-req-api" as const,
				provider: "custom-req",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text" as const],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 1024,
			};
			const streamCustom = (model: Model<Api>, _ctx: unknown, options: ModelsSimpleStreamOptions | undefined) => {
				const s = createAssistantMessageEventStream();
				void (async () => {
					await options?.onPayload?.({ hello: 1 }, model);
					const req = new Request("https://example.invalid/v1", {
						method: "POST",
						headers: { "x-drop": "from-request", "x-keep": "ok" },
					});
					await (options?.fetch ?? globalThis.fetch)(req, {
						headers: { "x-drop": "from-init", "x-keep": "ok" },
					});
					const msg = fauxAssistantMessage("done");
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				})();
				return s;
			};
			models2.setProvider({
				id: "custom-req",
				name: "Custom Req",
				auth: { apiKey: { name: "Custom", resolve: async () => ({ auth: { apiKey: "custom-key" } }) } },
				getModels: () => [customModel as unknown as Model<Api>],
				stream: streamCustom as never,
				streamSimple: streamCustom as never,
			});
			const h2 = await Harness.open(
				new MemoryStorage(),
				{
					models: models2,
					registry: reqSetup.registry,
					settings: { stream: { fetch: customFetch } as unknown as NonNullable<HarnessSettings["stream"]> },
				},
				context,
			);
			try {
				h2.resume();
				const r2 = await h2.root(context, { agent: { model: { provider: "custom-req", modelId: "req-model" } } });
				// 1) payload-only return still routes through custom streamOptions.fetch
				returnHeaders = false;
				const s1 = await (await r2.submit({ type: "input", content: "go-1" }, context)).wait(context);
				expect(s1.status).toBe("done");
				expect(seenByCustomFetch).toHaveLength(1);
				expect(seenByCustomFetch[0]?.get("x-drop")).toBe("from-init");
				expect(seenByCustomFetch[0]?.get("x-added")).toBeNull();
				// 2) { payload, headers } return routes through custom streamOptions.fetch and drops x-drop on Request+init
				returnHeaders = true;
				const s2 = await (await r2.submit({ type: "input", content: "go-2" }, context)).wait(context);
				expect(s2.status).toBe("done");
				expect(seenByCustomFetch).toHaveLength(2);
				expect(seenByCustomFetch[1]?.get("x-added")).toBe("1");
				expect(seenByCustomFetch[1]?.get("x-keep")).toBe("ok");
				expect(seenByCustomFetch[1]?.get("x-drop")).toBeNull();
				expect(globalFetchSpy).not.toHaveBeenCalled();
			} finally {
				await h2.close(context);
			}
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
