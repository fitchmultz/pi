import {
	type ConversationId,
	defineDoc,
	type Harness,
	type MemoryStorage,
	type StorageWrite,
	type TaskId,
	type TaskOptions,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { idFromNumber } from "../src/ids.ts";
import { waitFor } from "./chat-support.ts";
import {
	end,
	OWN_CONVERSATION,
	outcomeOf,
	owned,
	scriptedTasks,
	state,
	Unregistered,
	waitOn,
} from "./harness-structured-support.ts";
import { ControlledStorage, context, refusingAt } from "./session-support.ts";
import { aborted, required, settled } from "./task-support.ts";

const TaskNotes = defineDoc<{ text: string }>({
	checkpointWhen: () => false,
	kind: "test.task-notes",
	version: 1,
	scope: "task",
	initial: () => ({ text: "" }),
});

describe("task ownership", () => {
	it("creates a child in its owner's conversation with its owner recorded", async () => {
		const { open, script, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let child: TaskId | undefined;
		script("parent", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					child = await spawn(tx, runtime.taskId, "child");
					return waitOn([child], "allSettled");
				}, ctx),
		});
		const parent = await start(root, "parent");
		await waitFor(() => child !== undefined);
		const record = required(await harness.getTask(required(child), context));
		expect(record).toMatchObject({ owner: parent, conversationId: root.id, background: false });
		expect(required(await harness.getTask(parent, context)).owner).toBeUndefined();
		open("child");
		expect(await outcomeOf(harness, parent)).toBe("completed");
	});

	it("rejects a missing owner, a child in another conversation, and a background child", async () => {
		const { open, Node, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const parent = await start(root, "parent");
		const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		const create = (options: TaskOptions) =>
			root.commit((tx) => tx.createTask(Node, { name: "x" }, options), context);
		await expect(create(owned(idFromNumber<TaskId>(999_999)))).rejects.toThrow("does not exist");
		await expect(create({ ...owned(parent), conversationId: other.id })).rejects.toThrow("owner's conversation");
		await expect(create({ ...owned(parent), background: true })).rejects.toThrow("cannot be background");
		// The owner's conversation is the default, even from a commit bound to another conversation.
		const child = await other.commit((tx) => spawn(tx, parent, "child"), context);
		expect(required(await harness.getTask(child, context)).conversationId).toBe(root.id);
		open("parent");
		open("child");
		await harness.waitForTask(parent, context);
	});

	it("rejects new owned work below an owner that is completing, terminal, or abort-marked", async () => {
		const { gate, open, script, log, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		script("parent", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					await spawn(tx, runtime.taskId, "child");
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
		});
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "completing");
		const createChild = () => root.commit((tx) => spawn(tx, parent, "late"), context);
		const createConversation = () =>
			root.commit((tx) => tx.createConversation({ ownership: { kind: "task", taskId: parent } }), context);
		await expect(createChild()).rejects.toThrow("is completing");
		await expect(createConversation()).rejects.toThrow("is completing");
		open("child");
		await harness.waitForTask(parent, context);
		await expect(createChild()).rejects.toThrow("is terminal");
		await expect(createConversation()).rejects.toThrow("is terminal");

		script("slow", {
			abort: async (runtime, ctx) => {
				await gate("abort.slow").promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		const slow = await start(root, "slow");
		await waitFor(() => log.includes("run:slow"));
		await harness.abortTask(slow, context);
		await expect(root.commit((tx) => spawn(tx, slow, "late"), context)).rejects.toThrow("is abort-marked");
		open("abort.slow");
		expect(await outcomeOf(harness, slow)).toBe("aborted");
	});

	it("cannot create a child in its finishing commit, but work it starts in an owned conversation holds it", async () => {
		const { open, script, Node, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		script("eager", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					await spawn(tx, runtime.taskId, "never");
					return end("completed", "eager");
				}, ctx),
		});
		const eager = await start(root, "eager");
		expect((await harness.waitForTask(eager, context)).state.outcome).toMatchObject({
			status: "faulted",
			error: { message: expect.stringContaining("is completing") as unknown },
		});
		// The rejected commit wrote nothing.
		const nodes = await harness.commit((tx) => tx.scanTasks({ kind: "test.node" }, 20), context);
		expect(nodes.items.map((task) => task.input)).toEqual([{ name: "eager" }]);

		let child: ConversationId | undefined;
		script("host", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					child = (await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } })).id;
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx),
			resume: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					await tx.createTask(Node, { name: "inner" }, { ...OWN_CONVERSATION, conversationId: required(child) });
					return end("completed", "host");
				}, ctx),
		});
		const host = await start(root, "host");
		await waitFor(async () => (await state(harness, host)).status === "completing");
		expect(await settled(harness.waitForTask(host, context))).toBe(false);
		open("inner");
		expect(await outcomeOf(harness, host)).toBe("completed");
	});
});

describe("completing", () => {
	it("holds a finished task until its owned work drains; waiters and task documents wait for the final commit", async () => {
		const { open, script, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let child: TaskId | undefined;
		script("parent", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					(await tx.doc(TaskNotes, runtime.taskId)).text = "notes";
					child = await spawn(tx, runtime.taskId, "child");
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
		});
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "completing");
		expect(await state(harness, parent)).toEqual({
			status: "completing",
			outcome: { status: "completed", result: "parent" },
		});
		const waiter = harness.waitForTask(parent, context);
		expect(await settled(waiter)).toBe(false);
		expect(await harness.snapshot(TaskNotes, parent, context)).toEqual({ text: "notes" });
		expect((await harness.inspect(context)).tasks.find((task) => task.record.id === parent)?.state).toEqual({
			kind: "completing",
		});
		expect(await settled(root.waitForIdle(context))).toBe(false);
		open("child");
		expect((await waiter).state.outcome).toEqual({ status: "completed", result: "parent" });
		expect(await harness.snapshot(TaskNotes, parent, context)).toBeUndefined();
		await root.waitForIdle(context);
		expect(child).toBeDefined();
	});

	it("keeps holding for ordinary work created during the hold", async () => {
		const { open, script, log, Node, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let conversation: ConversationId | undefined;
		script("parent", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					conversation = (await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } })).id;
					await tx.createTask(Node, { name: "first" }, { ...OWN_CONVERSATION, conversationId: conversation });
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
		});
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "completing");
		const child = required(await harness.conversation(required(conversation), context));
		await start(child, "second");
		open("first");
		await waitFor(() => log.includes("run:second"));
		expect((await state(harness, parent)).status).toBe("completing");
		open("second");
		expect(await outcomeOf(harness, parent)).toBe("completed");
	});

	for (const [label, ending] of [
		["a held failure", "failed"],
		["a held scheduler fault", "throw"],
	] as const) {
		it(`aborts the work below ${label}, then finishes with the held outcome`, async () => {
			const { script, spawn, start, openNodes } = scriptedTasks();
			const { harness, root } = await openNodes();
			let child: TaskId | undefined;
			script("parent", {
				run: async (runtime, ctx) => {
					await runtime.commit(async (tx) => {
						child = await spawn(tx, runtime.taskId, "child");
						return { status: "running", checkpoint: { phase: "resume", round: 1 } };
					}, ctx);
				},
				resume: async (runtime, ctx) => {
					if (ending === "throw") {
						throw new Error("parent threw");
					}
					await runtime.commit(() => end("failed", "parent"), ctx);
				},
			});
			const parent = await start(root, "parent");
			await waitFor(() => child !== undefined);
			expect(await outcomeOf(harness, required(child))).toBe("aborted");
			expect(await outcomeOf(harness, parent)).toBe(ending === "throw" ? "faulted" : "failed");
		});
	}

	it("only marks a completing task when aborted: the work below is aborted, the held outcome stays", async () => {
		const { script, log, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let child: TaskId | undefined;
		script("parent", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					child = await spawn(tx, runtime.taskId, "child");
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
		});
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "completing");
		expect(await harness.abortTask(parent, context)).toBe("marked");
		expect(await outcomeOf(harness, required(child))).toBe("aborted");
		const settledParent = await harness.waitForTask(parent, context);
		expect(settledParent.state.outcome).toEqual({ status: "completed", result: "parent" });
		expect(settledParent.abortRequested).toBe(true);
		expect(log).not.toContain("abort:parent");
		expect(await harness.abortTask(parent, context)).toBe("terminal");
	});
});

describe("abort order", () => {
	it("runs abort handlers bottom-up across three levels, each after the level below is terminal", async () => {
		const { script, log, spawn, start, openNodes } = scriptedTasks();
		/** Script `name` to spawn `child` and wait on it; its abort handler records the child's status first. */
		function chain(harness: () => Harness, name: string, child: string): { id?: TaskId } {
			const found: { id?: TaskId } = {};
			script(name, {
				run: (runtime, ctx) =>
					runtime.commit(async (tx) => {
						found.id = await spawn(tx, runtime.taskId, child);
						return waitOn([found.id], "allSettled");
					}, ctx),
				abort: async (runtime, ctx) => {
					log.push(`${name} saw ${required(await harness().getTask(required(found.id), context)).state.status}`);
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
				},
			});
			return found;
		}
		const b = chain(() => opened.harness, "a", "b");
		const c = chain(() => required(opened).harness, "b", "c");
		const opened = await openNodes();
		const { harness, root } = opened;
		const a = await start(root, "a");
		await waitFor(() => log.includes("run:c"));
		await waitFor(async () => (await state(harness, required(c.id))).status === "running");
		expect(await harness.abortTask(a, context)).toBe("marked");
		expect(await outcomeOf(harness, a)).toBe("aborted");
		expect(log.filter((line) => line.startsWith("abort:") || line.includes(" saw "))).toEqual([
			"abort:c",
			"abort:b",
			"b saw terminal",
			"abort:a",
			"a saw terminal",
		]);
		expect(b.id).toBeDefined();
	});

	it("does not wait for a task it waits on but does not own", async () => {
		const { open, script, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const other = await start(root, "other");
		script("parent", { run: (runtime, ctx) => runtime.commit(() => waitOn([other], "allSettled"), ctx) });
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "waiting");
		await harness.abortTask(parent, context);
		expect(await outcomeOf(harness, parent)).toBe("aborted");
		expect((await state(harness, other)).status).toBe("running");
		open("other");
	});

	it("reports an abort-marked task as waiting for its live owned work", async () => {
		const { gate, open, script, log, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let child: TaskId | undefined;
		script("child", {
			abort: async (runtime, ctx) => {
				await gate("abort.child").promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		script("parent", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					child = await spawn(tx, runtime.taskId, "child");
					return waitOn([child], "allSettled");
				}, ctx),
		});
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "waiting");
		await harness.abortTask(parent, context);
		await waitFor(() => log.includes("abort:child"));
		const inspected = (await harness.inspect(context)).tasks.find((task) => task.record.id === parent);
		expect(inspected?.state).toEqual({ kind: "waiting", on: [child] });
		open("abort.child");
		expect(await outcomeOf(harness, parent)).toBe("aborted");
	});

	it("faults an abort handler that tries to wait", async () => {
		const { script, log, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		script("parent", { abort: (runtime, ctx) => runtime.commit(() => waitOn([], "allSettled"), ctx) });
		const parent = await start(root, "parent");
		await waitFor(() => log.includes("run:parent"));
		await harness.abortTask(parent, context);
		expect((await harness.waitForTask(parent, context)).state.outcome).toMatchObject({
			status: "faulted",
			error: { message: expect.stringContaining("cannot wait") as unknown },
		});
	});

	it("orphans a blocked task only after its owned work drained", async () => {
		const { log, spawn, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const { owner, child } = await root.commit(async (tx) => {
			const id = await tx.createTask(Unregistered, { name: "owner" }, OWN_CONVERSATION);
			return { owner: id, child: await spawn(tx, id, "child") };
		}, context);
		await waitFor(() => log.includes("run:child"));
		expect(await harness.abortTask(owner, context)).toBe("marked");
		expect(await outcomeOf(harness, child)).toBe("aborted");
		expect((await harness.waitForTask(owner, context)).state.outcome).toEqual({
			status: "orphaned",
			reason: "missing_task",
		});
	});

	it("cascades through task and conversation edges, bottom-up", async () => {
		const { script, log, Node, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let b: TaskId | undefined;
		let x: TaskId | undefined;
		script("a", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					b = await spawn(tx, runtime.taskId, "b");
					return waitOn([b], "allSettled");
				}, ctx),
		});
		script("b", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					const conversation = await tx.createConversation({
						ownership: { kind: "task", taskId: runtime.taskId },
					});
					x = await tx.createTask(Node, { name: "x" }, { ...OWN_CONVERSATION, conversationId: conversation.id });
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
			resume: async (runtime) => {
				await aborted(runtime.signal);
			},
		});
		const a = await start(root, "a");
		await waitFor(() => log.includes("run:x"));
		await harness.abortTask(a, context);
		expect(await outcomeOf(harness, a)).toBe("aborted");
		expect(await outcomeOf(harness, required(x))).toBe("aborted");
		expect(log.filter((line) => line.startsWith("abort:"))).toEqual(["abort:x", "abort:b", "abort:a"]);
	});
});

describe("boundaries", () => {
	it("keeps background work through Conversation.abort(); { background: true } aborts it and waits", async () => {
		const { script, log, Node, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const foreground = await start(root, "foreground");
		let child: TaskId | undefined;
		let below: TaskId | undefined;
		script("background", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					child = await spawn(tx, runtime.taskId, "child");
					const conversation = await tx.createConversation({
						ownership: { kind: "task", taskId: runtime.taskId },
					});
					below = await tx.createTask(
						Node,
						{ name: "below" },
						{ ...OWN_CONVERSATION, conversationId: conversation.id },
					);
					return waitOn([child], "allSettled");
				}, ctx);
			},
		});
		const background = await start(root, "background", { ...OWN_CONVERSATION, background: true });
		await waitFor(() => log.includes("run:below") && log.includes("run:child"));
		await root.abort(context);
		expect(await outcomeOf(harness, foreground)).toBe("aborted");
		for (const id of [background, required(child), required(below)]) {
			expect((await state(harness, id)).status).not.toBe("terminal");
		}
		await root.abort(context, { background: true });
		for (const id of [background, required(child), required(below)]) {
			expect((await state(harness, id)).status).toBe("terminal");
		}
	});

	it("never cascades from a terminal owner: an aborted subagent's conversation runs new work normally", async () => {
		const { open, script, log, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let conversation: ConversationId | undefined;
		script("agent", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					conversation = (await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } })).id;
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
			resume: async (runtime) => {
				await aborted(runtime.signal);
			},
		});
		const agent = await start(root, "agent");
		await waitFor(() => log.includes("resume:agent"));
		await harness.abortTask(agent, context);
		expect(await outcomeOf(harness, agent)).toBe("aborted");
		const child = required(await harness.conversation(required(conversation), context));
		const question = await start(child, "question");
		open("question");
		expect(await outcomeOf(harness, question)).toBe("completed");
	});
});

describe("conversation abort and boundaries", () => {
	it("marks a held completed task with Conversation.abort(): the work below is aborted, the outcome stays", async () => {
		const { start, openNodes, spawnAndFinish } = scriptedTasks();
		const { harness, root } = await openNodes();
		const child = spawnAndFinish("held", "child");
		const held = await start(root, "held");
		await waitFor(async () => (await state(harness, held)).status === "completing");
		await root.abort(context);
		expect(await outcomeOf(harness, required(child.id))).toBe("aborted");
		const record = await harness.waitForTask(held, context);
		expect(record.state.outcome.status).toBe("completed");
		expect(record.abortRequested).toBe(true);
	});

	it("marks and awaits only the background work reached when { background: true } is admitted", async () => {
		const { gate, open, script, log, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		script("first", {
			abort: async (runtime, ctx) => {
				await gate("abort.first").promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		const background = { ...OWN_CONVERSATION, background: true };
		const first = await start(root, "first", background);
		await waitFor(() => log.includes("run:first"));
		const aborting = root.abort(context, { background: true });
		await waitFor(async () => required(await harness.getTask(first, context)).abortRequested);
		const later = await start(root, "later", background);
		open("abort.first");
		await aborting;
		expect((await state(harness, later)).status).not.toBe("terminal");
		expect(required(await harness.getTask(later, context)).abortRequested).toBe(false);
		await harness.abortTask(later, context);
	});

	it("stops a cascade at an unmarked background task, but not at a marked one", async () => {
		const { gate, open, script, log, Node, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		script("owner", {
			abort: async (runtime, ctx) => {
				await gate("abort.owner").promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		const tree = await root.commit(async (tx) => {
			const owner = await tx.createTask(Node, { name: "owner" }, OWN_CONVERSATION);
			const outer = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
			const background = await tx.createTask(
				Node,
				{ name: "background" },
				{ ...OWN_CONVERSATION, conversationId: outer.id, background: true },
			);
			const inner = await tx.createConversation({ ownership: { kind: "task", taskId: background } });
			return { owner, outer: outer.id, background, inner: inner.id };
		}, context);
		await waitFor(() => log.includes("run:owner") && log.includes("run:background"));
		// The owner's abort handler starts at once: background work is not its ordinary owned work.
		await harness.abortTask(tree.owner, context);
		await waitFor(() => log.includes("abort:owner"));
		const inner = required(await harness.conversation(tree.inner, context));
		const outer = required(await harness.conversation(tree.outer, context));
		const shielded = await start(inner, "shielded");
		const exposed = await start(outer, "exposed");
		expect(await outcomeOf(harness, exposed)).toBe("aborted");
		expect(required(await harness.getTask(shielded, context)).abortRequested).toBe(false);
		// Marked directly, the background task cascades into its own subtree.
		await harness.abortTask(tree.background, context);
		expect(await outcomeOf(harness, shielded)).toBe("aborted");
		expect(await outcomeOf(harness, tree.background)).toBe("aborted");
		open("abort.owner");
		expect(await outcomeOf(harness, tree.owner)).toBe("aborted");
	});

	it("fails the Harness on a failed finalization, which reopening applies", async () => {
		const { open, start, openNodes, spawnAndFinish } = scriptedTasks();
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
		const { harness, root, reports } = await openNodes(storage);
		spawnAndFinish("parent", "child");
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "completing");
		reject = parent;
		open("child");
		expect(await harness.closed).toEqual({ kind: "failed", error: failure });
		expect(reports).toEqual([failure]);
		await harness.close(context);
		const reopened = await openNodes(storage.reopen());
		expect(await outcomeOf(reopened.harness, parent)).toBe("completed");
	});
});
