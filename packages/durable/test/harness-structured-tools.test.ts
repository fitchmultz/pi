import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type Models,
} from "@earendil-works/pi-ai";
import {
	type ConversationView,
	defineTool,
	GenerationTask,
	type JsonObject,
	LiveDoc,
	MemoryStorage,
	type StorageWrite,
	type TaskId,
	type ToolRegistration,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { allEntries, chatSetup, openChat, waitFor } from "./chat-support.ts";
import { OWN_CONVERSATION, outcomeOf, owned, scriptedTasks, state } from "./harness-structured-support.ts";
import { addHooks, addTask, addTool } from "./harness-support.ts";
import { generations, graphHistory, slotsOf, viewHistory } from "./live-support.ts";
import { ControlledStorage, context, refusingAt } from "./session-support.ts";
import { aborted, deferred, required, settled } from "./task-support.ts";

function blockingTool(name: string): { started: Promise<void>; registration: ToolRegistration } {
	const started = deferred();
	return {
		started: started.promise,
		registration: defineTool({
			name,
			description: `The ${name} tool`,
			parameters: obj({}),
			executionMode: "sequential",
			execute: async (_args, api, callContext) => {
				api.output("partial");
				started.resolve();
				return aborted(required(callContext.abortSignal));
			},
		}),
	};
}

function toolCalls(...ids: readonly [string, string][]) {
	return fauxAssistantMessage(
		ids.map(([name, id]) => fauxToolCall(name, {}, { id })),
		{ stopReason: "toolUse" },
	);
}

describe("tool rounds", () => {
	it("owns its tool tasks, waits for them, and hands the run to a conversation-owned generation", async () => {
		const setup = chatSetup();
		addTool(
			setup.registry,
			defineTool({
				name: "noop",
				description: "Does nothing",
				parameters: obj({}),
				execute: async () => ({ output: [] }),
			}),
		);
		setup.faux.setResponses([toolCalls(["noop", "c1"], ["noop", "c2"]), fauxAssistantMessage([fauxText("done")])]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		expect((await (await root.submit({ type: "input", content: "go" }, context)).wait(context)).status).toBe("done");
		const tasks = (await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 20), context)).items;
		const [first, second] = tasks.filter((task) => task.kind === "pi.generation");
		expect(tasks.filter((task) => task.kind === "pi.tool").map((task) => task.owner)).toEqual([first.id, first.id]);
		expect(first.owner).toBeUndefined();
		expect(second.owner).toBeUndefined();
		const assistant = required((await allEntries(root)).find((entry) => entry.kind === "pi.assistant"));
		expect(first.state).toEqual({
			status: "terminal",
			outcome: { status: "completed", result: { entryId: assistant.id } },
		});
		await harness.close(context);
	});

	it("aborts a parallel round with its generation: tools first, then the generation, with every result written", async () => {
		const setup = chatSetup();
		const one = blockingTool("one");
		const two = blockingTool("two");
		addTool(setup.registry, defineTool({ ...one.registration, executionMode: "parallel" }));
		addTool(setup.registry, defineTool({ ...two.registration, executionMode: "parallel" }));
		setup.faux.setResponses([toolCalls(["one", "c1"], ["two", "c2"])]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const submission = await root.submit({ type: "input", content: "go" }, context);
		await Promise.all([one.started, two.started]);
		const generation = required(required(await harness.snapshot(LiveDoc, root.id, context)).run).taskId;
		await harness.abortTask(generation, context);
		expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		const results = (await allEntries(root)).filter((entry) => ToolResultEntry.is(entry));
		expect(
			results.map((entry) => (entry.model?.[0]?.role === "toolResult" ? entry.model[0].toolCallId : undefined)),
		).toEqual(["c1", "c2"]);
		expect(await harness.snapshot(LiveDoc, root.id, context)).toEqual({
			runFailure: {
				taskId: generation,
				inputs: [submission.id],
				reason: "aborted",
				first: expect.any(Number) as unknown,
			},
		});
		expect((await harness.waitForTask(generation, context)).state.outcome.status).toBe("aborted");
		await harness.close(context);
	});

	it("hands run control to the successor while the generation holds, and keeps it in the graph until it ends", async () => {
		const { open, Node } = scriptedTasks();
		const setup = chatSetup();
		addTask(setup.registry, Node);
		addTool(
			setup.registry,
			defineTool({
				name: "noop",
				description: "Does nothing",
				parameters: obj({}),
				execute: async () => ({ output: [] }),
			}),
		);
		// An extension's hook starts work owned by the generation, which holds it while the next turn runs.
		addHooks(setup.registry, GenerationTask, {
			afterTools: async (_assistant, _results, api, callContext) => {
				await harness.commit((tx) => tx.createTask(Node, { name: "hooked" }, owned(api.taskId)), callContext);
			},
		});
		setup.faux.setResponses([toolCalls(["noop", "c1"]), fauxAssistantMessage([fauxText("done")])]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const graph = await graphHistory(harness);
		const history = await viewHistory(harness, root.id);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		const first = (await harness.commit((tx) => tx.scanTasks({ kind: "pi.generation" }, 1), context)).items[0];
		expect((await state(harness, first.id)).status).toBe("completing");
		const late = await graphHistory(harness);
		expect(generations(late.graphs[0])).toMatchObject([{ id: first.id, state: { status: "completing" } }]);
		// The first generation's outcome is committed at its hold: the successor already runs the run, and the graph shows
		// the first one completing beside it.
		const handed = required(graph.graphs.find((value) => generations(value).length === 2));
		const [held, successor] = generations(handed);
		expect(held).toMatchObject({ id: first.id, state: { status: "completing" } });
		expect(successor.state.status).not.toBe("completing");
		expect(history.live().some((live) => live.run?.taskId === successor.id)).toBe(true);
		open("hooked");
		expect(await outcomeOf(harness, first.id)).toBe("completed");
		await waitFor(() => !Object.hasOwn(required(graph.graphs.at(-1)).tasks, String(first.id)));
		expect(generations(required(late.graphs.at(-1)))).toEqual([]);
		late.detach();
		graph.detach();
		history.detach();
		await harness.close(context);
	});

	it("keeps run control with a faulted generation until its owned work drains, and fails the Harness on a failed final commit", async () => {
		const { gate, open, script, log, Node } = scriptedTasks();
		const setup = chatSetup();
		vi.spyOn(setup.models, "streamSimple").mockImplementation(invalidFinalStream);
		// The partial is stored at once, so the failed final commit leaves it for the reopened run to convert; held, it would
		// be lost with the failed Session.
		setup.settings.progress = { persistWithinMs: 0 };
		addTask(setup.registry, Node);
		addHooks(setup.registry, GenerationTask, {
			beforeRequest: async (_request, api, callContext) => {
				await harness.commit((tx) => tx.createTask(Node, { name: "hooked" }, owned(api.taskId)), callContext);
				return;
			},
		});
		script("hooked", {
			abort: async (runtime, ctx) => {
				await gate("abort.hooked").promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		let reject: TaskId | undefined;
		const failure = new Error("disk gone");
		class Failing extends ControlledStorage {
			override commit(
				batches: Parameters<MemoryStorage["commit"]>[0],
				receive: Parameters<MemoryStorage["commit"]>[1],
				ctx: Parameters<MemoryStorage["commit"]>[2],
			) {
				const refuses = (writes: readonly StorageWrite[]): boolean => {
					const finalizes = writes.some(
						(write) =>
							write.type === "task" && write.value.id === reject && write.value.state.status === "terminal",
					);
					if (finalizes) {
						reject = undefined;
					}
					return finalizes;
				};
				return refusingAt((...args) => super.commit(...args), batches, receive, ctx, refuses, failure);
			}
		}
		const storage = new Failing();
		const { harness, root } = await openChat(storage, setup);
		const submission = await root.submit({ type: "input", content: "hi" }, context);
		await waitFor(async () => {
			const generation = (await harness.snapshot(LiveDoc, root.id, context))?.run?.taskId;
			return generation !== undefined && (await state(harness, generation)).status === "completing";
		});
		const generation = required(required(await harness.snapshot(LiveDoc, root.id, context)).run).taskId;
		expect(await state(harness, generation)).toMatchObject({ status: "completing", outcome: { status: "faulted" } });
		expect(await settled(submission.wait(context))).toBe(false);
		expect(required(await harness.snapshot(LiveDoc, root.id, context)).run?.taskId).toBe(generation);
		// The faulted outcome is cancellation intent: the hooked work is aborted, then the run settles.
		await waitFor(() => log.includes("abort:hooked"));
		reject = generation;
		open("abort.hooked");
		// The final commit, with the run's cleanup, fails: nothing of the cleanup lands, and the Harness fails.
		expect(await harness.closed).toEqual({ kind: "failed", error: failure });
		await expect(submission.wait(context)).rejects.toMatchObject({ name: "SessionFailed", cause: failure });
		await harness.close(context);
		// Reopening finalizes the run; the partial becomes one aborted entry.
		const reopened = await openChat(storage.reopen(), setup);
		const again = required(await reopened.harness.submission(submission.id, context));
		expect(await again.wait(context)).toMatchObject({ status: "unanswered", reason: "faulted" });
		expect(await reopened.harness.snapshot(LiveDoc, reopened.root.id, context)).toEqual({
			runFailure: {
				taskId: expect.any(Number) as unknown,
				inputs: [submission.id],
				reason: "faulted",
				detail: "Value contains a non-JSON function; expected strict JSON",
				first: expect.any(Number) as unknown,
			},
		});
		expect((await allEntries(reopened.root)).map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
		await reopened.harness.close(context);
	});
});

/** A stream whose final message is not strict JSON, so the classification commit throws and the task faults. */
function invalidFinalStream(): ReturnType<Models["streamSimple"]> {
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "start", partial: fauxAssistantMessage("partial", { stopReason: "pending" }) });
	const final = { ...fauxAssistantMessage("final"), invalid: () => {} };
	setTimeout(() => stream.end(final), 300);
	return stream;
}

describe("tool rounds as the view shows them", () => {
	/** The tool result entries of a view, by call ID, in transcript order. */
	function resultsOf(view: ConversationView): string[] {
		return view.entries.flatMap((entry) => {
			const message = entry.model?.[0];
			return message?.role === "toolResult" ? [message.toolCallId] : [];
		});
	}

	it("ends an aborted sequential round's unstarted calls with their result entries, right before them", async () => {
		const setup = chatSetup();
		const one = blockingTool("one");
		addTool(setup.registry, one.registration);
		addTool(setup.registry, defineTool({ ...blockingTool("two").registration, name: "two" }));
		setup.faux.setResponses([toolCalls(["one", "c1"], ["two", "c2"], ["two", "c3"])]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const history = await viewHistory(harness, root.id);
		const submission = await root.submit({ type: "input", content: "go" }, context);
		await one.started;
		expect(
			required(required(await harness.snapshot(LiveDoc, root.id, context)).tools).map(
				(slot) => slot.taskId !== undefined,
			),
		).toEqual([true, false, false]);
		await harness.abortTask(
			required(required(await harness.snapshot(LiveDoc, root.id, context)).run).taskId,
			context,
		);
		expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		history.detach();
		// The started call ends with its result entry; the commit that ends the run appends the unstarted calls' results,
		// in call order, and removes the round.
		const states = history.live();
		const c1Done = slotsOf(states, "c1").find((slot) => slot?.status === "done");
		const last = required(history.views.at(-1));
		const results = last.entries.flatMap((entry) => {
			const message = entry.model?.[0];
			return message?.role === "toolResult" ? [message] : [];
		});
		expect(results.map(({ toolCallId, isError }) => [toolCallId, isError])).toEqual([
			["c1", true],
			["c2", true],
			["c3", true],
		]);
		expect(results[1]?.content).toEqual([
			{ type: "text", text: "<harness>\n[error] Tool two was aborted\n</harness>" },
		]);
		const { items: tools } = await harness.commit(
			(tx) => tx.scanTasks({ conversationId: root.id, kind: "pi.tool" }, 20),
			context,
		);
		expect(tools).toHaveLength(1);
		const c1Result = last.entries.find(
			(entry) => entry.model?.[0]?.role === "toolResult" && entry.model[0].toolCallId === "c1",
		);
		expect(c1Done?.entry).toBe(c1Result?.id);
		const ending = history.views.findIndex((view) => resultsOf(view).includes("c2"));
		expect(resultsOf(history.views[ending])).toEqual(["c1", "c2", "c3"]);
		expect(states[ending].run).toBeUndefined();
		expect(states[ending].tools).toBeUndefined();
		expect(states[ending - 1].tools?.map((slot) => [slot.callId, slot.status])).toEqual([
			["c1", "done"],
			["c2", "pending"],
			["c3", "pending"],
		]);
		await harness.close(context);
	});

	it("lets a tool that owns live work finish its call at the hold while the generation waits for its final commit", async () => {
		const { open, Node } = scriptedTasks();
		const setup = chatSetup();
		addTask(setup.registry, Node);
		addTool(
			setup.registry,
			defineTool({
				name: "delegate",
				description: "Starts work in a conversation it owns",
				parameters: obj({}),
				execute: async (_args, api, callContext) => {
					await api.commit(async (tx) => {
						const child = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
						await tx.createTask(Node, { name: "sub" }, { ...OWN_CONVERSATION, conversationId: child.id });
					}, callContext);
					return { output: [{ type: "text", text: "started" }] };
				},
			}),
		);
		setup.faux.setResponses([toolCalls(["delegate", "c1"]), fauxAssistantMessage([fauxText("done")])]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const submission = await root.submit({ type: "input", content: "go" }, context);
		await waitFor(async () => (await harness.snapshot(LiveDoc, root.id, context))?.tools?.[0]?.status === "done");
		const live = required(await harness.snapshot(LiveDoc, root.id, context));
		const tool = required(required(live.tools)[0].taskId);
		expect(required(live.tools)[0].entry).toBeDefined();
		expect((await state(harness, tool)).status).toBe("completing");
		expect((await state(harness, required(live.run).taskId)).status).toBe("waiting");
		expect(await settled(submission.wait(context))).toBe(false);
		open("sub");
		expect((await submission.wait(context)).status).toBe("done");
		expect(await outcomeOf(harness, tool)).toBe("completed");
		await harness.close(context);
	});

	it("holds a faulted tool's slot and its graph node until the work it owns drained", async () => {
		const { gate, open, script, log, Node } = scriptedTasks();
		const setup = chatSetup();
		addTask(setup.registry, Node);
		script("held", {
			abort: async (runtime, ctx) => {
				await gate("abort.held").promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		addTool(
			setup.registry,
			defineTool({
				name: "broken",
				description: "Starts owned work, then returns a result that is not strict JSON",
				parameters: obj({}),
				execute: async (_args, api, callContext) => {
					await api.commit((tx) => tx.createTask(Node, { name: "held" }, owned(api.taskId)), callContext);
					const details: JsonObject = {};
					Object.assign(details, { fn: () => 1 });
					return { output: [], details };
				},
			}),
		);
		setup.faux.setResponses([toolCalls(["broken", "c1"]), fauxAssistantMessage([fauxText("done")])]);
		const { harness, root } = await openChat(new MemoryStorage(), setup);
		const history = await viewHistory(harness, root.id);
		const graph = await graphHistory(harness);
		const submission = await root.submit({ type: "input", content: "go" }, context);
		await waitFor(() => log.includes("abort:held"));
		const live = required(await harness.snapshot(LiveDoc, root.id, context));
		const tool = required(required(live.tools)[0].taskId);
		expect(await state(harness, tool)).toMatchObject({ status: "completing", outcome: { status: "faulted" } });
		expect(required(live.tools)[0].status).not.toBe("done");
		// The graph shows the held fault; the task is not terminal yet.
		expect(required(graph.graphs.at(-1)).tasks[String(tool)]?.state).toEqual({
			status: "completing",
			outcome: "faulted",
		});
		open("abort.held");
		expect((await submission.wait(context)).status).toBe("done");
		expect(await outcomeOf(harness, tool)).toBe("faulted");
		await waitFor(() => !Object.hasOwn(required(graph.graphs.at(-1)).tasks, String(tool)));
		// The slot ends done without a result entry.
		const done = slotsOf(history.live(), "c1").find((slot) => slot?.status === "done");
		expect(done).toBeDefined();
		expect(done).not.toHaveProperty("entry");
		history.detach();
		graph.detach();
		await harness.close(context);
	});
});
