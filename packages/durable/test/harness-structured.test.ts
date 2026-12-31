import { defineTask, type JoinPolicy, type TaskId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { waitFor } from "./chat-support.ts";
import {
	end,
	type NodeRuntime,
	OWN_CONVERSATION,
	outcomeOf,
	owned,
	scriptedTasks,
	state,
	Unregistered,
	waitOn,
} from "./harness-structured-support.ts";
import { addTask } from "./harness-support.ts";
import { context } from "./session-support.ts";
import { deferred, settled } from "./task-support.ts";

describe("waiting", () => {
	it("resumes once every awaited task is terminal and reads their outcomes in order (allSettled)", async () => {
		const { open, script, log, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const found = { ids: [] as TaskId[], outcomes: [] as string[] };
		script("parent", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					for (const name of ["ok", "fails", "throws", "aborted"])
						found.ids.push(await spawn(tx, runtime.taskId, name));
					found.ids.push(await tx.createTask(Unregistered, { name: "orphan" }, owned(runtime.taskId)));
					return waitOn(found.ids, "allSettled");
				}, ctx),
			resume: async (runtime, ctx) => {
				found.outcomes = (await runtime.outcomes(found.ids, ctx)).map((outcome) => outcome.status);
				await runtime.commit(() => end("completed", "parent"), ctx);
			},
		});
		const parent = await start(root, "parent");
		await waitFor(() => found.ids.length === 5);
		await waitFor(async () => (await state(harness, parent)).status === "waiting");
		open("ok");
		open("fails", "failed");
		open("throws", "throw");
		await harness.abortTask(found.ids[3]!, context);
		expect(await harness.abortTask(found.ids[4]!, context)).toBe("marked");
		expect(await outcomeOf(harness, parent)).toBe("completed");
		expect(found.outcomes).toEqual(["completed", "failed", "faulted", "aborted", "orphaned"]);
		// allSettled never marks siblings.
		expect(log.filter((line) => line.startsWith("abort:"))).toEqual(["abort:aborted"]);
	});

	for (const ending of ["failed", "throw"] as const) {
		it(`fails fast when a child ends ${ending === "throw" ? "faulted" : "failed"}: its live siblings are aborted, the parent is not`, async () => {
			const { open, log, start, openNodes, parentOf } = scriptedTasks();
			const { harness, root } = await openNodes();
			const found = parentOf("checkout", ["p1", "p2", "p3", "p4"], "failFast");
			const parent = await start(root, "checkout");
			await waitFor(async () => (await state(harness, parent)).status === "waiting");
			open("p2", ending);
			expect(await outcomeOf(harness, parent)).toBe("completed");
			expect(found.outcomes).toEqual(["aborted", ending === "throw" ? "faulted" : "failed", "aborted", "aborted"]);
			expect((await harness.getTask(parent, context))!.abortRequested).toBe(false);
			expect(log.filter((line) => line.startsWith("abort:")).sort()).toEqual(["abort:p1", "abort:p3", "abort:p4"]);
		});
	}

	it("fails fast on a held failure before the failing child drains", async () => {
		const { gate, open, script, log, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const found = { ids: [] as TaskId[] };
		script("p1", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					await spawn(tx, runtime.taskId, "grandchild");
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
			resume: (runtime, ctx) => runtime.commit(() => end("failed", "p1"), ctx),
		});
		script("grandchild", {
			abort: async (runtime, ctx) => {
				await gate("abort.grandchild").promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		let outside: TaskId | undefined;
		script("parent", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					for (const name of ["p1", "p2"]) found.ids.push(await spawn(tx, runtime.taskId, name));
					outside = await spawn(tx, runtime.taskId, "outside");
					return waitOn(found.ids, "failFast");
				}, ctx),
		});
		const parent = await start(root, "parent");
		await waitFor(() => found.ids.length === 2);
		// p1 holds `failed` while its grandchild's abort handler runs; p2 is already aborted.
		expect(await outcomeOf(harness, found.ids[1]!)).toBe("aborted");
		expect(await state(harness, found.ids[0]!)).toMatchObject({
			status: "completing",
			outcome: { status: "failed" },
		});
		expect((await state(harness, parent)).status).toBe("waiting");
		open("abort.grandchild");
		await waitFor(() => log.includes("resume:parent"));
		// Only the other tasks in `on` are marked: not the failed one, not the parent, not a child outside `on`.
		const marked = async (id: TaskId) => (await harness.getTask(id, context))!.abortRequested;
		expect(await outcomeOf(harness, found.ids[0]!)).toBe("failed");
		expect([await marked(found.ids[0]!), await marked(found.ids[1]!), await marked(outside!)]).toEqual([
			false,
			true,
			false,
		]);
		expect(await marked(parent)).toBe(false);
		expect((await state(harness, outside!)).status).toBe("running");
		// Finished, the parent holds for the child outside `on`.
		await waitFor(async () => (await state(harness, parent)).status === "completing");
		open("outside");
		expect(await outcomeOf(harness, parent)).toBe("completed");
	});

	it("waits with allSettled on tasks it does not own, including already terminal ones", async () => {
		const { open, script, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const done = await start(root, "done");
		open("done");
		await harness.waitForTask(done, context);
		const live = await start(root, "live");
		let outcomes: string[] = [];
		script("parent", {
			run: (runtime, ctx) => runtime.commit(() => waitOn([done, live], "allSettled"), ctx),
			resume: async (runtime, ctx) => {
				outcomes = (await runtime.outcomes([done, live], ctx)).map((outcome) => outcome.status);
				await runtime.commit(() => end("completed", "parent"), ctx);
			},
		});
		const parent = await start(root, "parent");
		await waitFor(async () => (await state(harness, parent)).status === "waiting");
		// A task it does not own is not its work: the parent may finish while it lives, but here it waits for it.
		open("live", "failed");
		expect(await outcomeOf(harness, parent)).toBe("completed");
		expect(outcomes).toEqual(["completed", "failed"]);
	});

	it("rejects waits on itself, its owner, a missing task, and failFast on a task it does not own", async () => {
		const { open, script, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const other = await start(root, "other");
		const cases: [string, (runtime: NodeRuntime) => readonly TaskId[], JoinPolicy, string][] = [
			["self", (runtime) => [runtime.taskId], "allSettled", "is a wait cycle"],
			["missing", () => [999_999 as TaskId], "allSettled", "does not exist"],
			["foreign", () => [other], "failFast", "only on tasks it owns"],
		];
		for (const [name, on, policy, message] of cases) {
			script(name, { run: (runtime, ctx) => runtime.commit(() => waitOn(on(runtime), policy), ctx) });
			const id = await start(root, name);
			expect((await harness.waitForTask(id, context)).state.outcome).toMatchObject({
				status: "faulted",
				error: { message: expect.stringContaining(message) },
			});
		}
		// A child waiting on its owner could never resume.
		let child: TaskId | undefined;
		let parent: TaskId | undefined;
		script("child", { run: (runtime, ctx) => runtime.commit(() => waitOn([parent!], "allSettled"), ctx) });
		script("parent", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					child = await spawn(tx, runtime.taskId, "child");
					return waitOn([child], "allSettled");
				}, ctx),
		});
		parent = await start(root, "parent");
		expect((await harness.waitForTask(parent, context)).state.outcome.status).toBe("completed");
		expect((await harness.waitForTask(child!, context)).state.outcome).toMatchObject({
			status: "faulted",
			error: { message: expect.stringContaining("is a wait cycle") },
		});
		open("other");
	});

	// #10411; this test and the next two are from #10533 by @odysseus0.
	it("rejects the wait that closes a cycle", async () => {
		const { script, Node, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let a: TaskId | undefined;
		let b: TaskId | undefined;
		script("a", { run: (runtime, ctx) => runtime.commit(() => waitOn([b!], "allSettled"), ctx) });
		script("b", { run: (runtime, ctx) => runtime.commit(() => waitOn([a!], "allSettled"), ctx) });
		await root.commit(async (tx) => {
			a = await tx.createTask(Node, { name: "a" }, OWN_CONVERSATION);
			b = await tx.createTask(Node, { name: "b" }, OWN_CONVERSATION);
		}, context);
		// a -> b and b -> a are waits, and whichever comes second closes the cycle.
		const outcomes = await Promise.all([outcomeOf(harness, a!), outcomeOf(harness, b!)]);
		expect(outcomes.sort()).toEqual(["completed", "faulted"]);
	});

	// #10411
	it("rejects the wait that closes a cycle through a held owner", async () => {
		const { script, Node, openNodes, spawnAndFinish } = scriptedTasks();
		const { harness, root } = await openNodes();
		let held: TaskId | undefined;
		let other: TaskId | undefined;
		const child = spawnAndFinish("held", "child");
		script("child", { run: (runtime, ctx) => runtime.commit(() => waitOn([other!], "allSettled"), ctx) });
		script("other", { run: (runtime, ctx) => runtime.commit(() => waitOn([held!], "allSettled"), ctx) });
		await root.commit(async (tx) => {
			held = await tx.createTask(Node, { name: "held" }, OWN_CONVERSATION);
			other = await tx.createTask(Node, { name: "other" }, OWN_CONVERSATION);
		}, context);
		// held -> child is a hold; child -> other -> held are waits, and whichever wait comes second closes the cycle.
		expect(await outcomeOf(harness, held!)).toBe("completed");
		const outcomes = await Promise.all([outcomeOf(harness, child.id!), outcomeOf(harness, other!)]);
		expect(outcomes.sort()).toEqual(["completed", "faulted"]);
	});

	// #10411
	it("rejects a cycle through holds two levels deep", async () => {
		const { script, Node, openNodes, spawnAndFinish } = scriptedTasks();
		const { harness, root } = await openNodes();
		let held: TaskId | undefined;
		let other: TaskId | undefined;
		const child = spawnAndFinish("held", "child");
		const grandchild = spawnAndFinish("child", "grandchild");
		script("grandchild", { run: (runtime, ctx) => runtime.commit(() => waitOn([other!], "allSettled"), ctx) });
		script("other", { run: (runtime, ctx) => runtime.commit(() => waitOn([held!], "allSettled"), ctx) });
		await root.commit(async (tx) => {
			held = await tx.createTask(Node, { name: "held" }, OWN_CONVERSATION);
			other = await tx.createTask(Node, { name: "other" }, OWN_CONVERSATION);
		}, context);
		// held -> child -> grandchild are holds; grandchild -> other -> held are waits.
		await waitFor(() => grandchild.id !== undefined);
		const outcomes = await Promise.all([outcomeOf(harness, grandchild.id!), outcomeOf(harness, other!)]);
		expect(outcomes.sort()).toEqual(["completed", "faulted"]);
		expect(await outcomeOf(harness, child.id!)).toBe("completed");
	});

	// #10411
	it("lets a background task wait on the owner of its conversation", async () => {
		const { open, script, Node, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		let owner: TaskId | undefined;
		script("background", { run: (runtime, ctx) => runtime.commit(() => waitOn([owner!], "allSettled"), ctx) });
		const background = await root.commit(async (tx) => {
			owner = await tx.createTask(Node, { name: "owner" }, OWN_CONVERSATION);
			const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
			const options = { ...OWN_CONVERSATION, conversationId: conversation.id, background: true };
			return tx.createTask(Node, { name: "background" }, options);
		}, context);
		// background -> owner is a wait but owner -> background is no hold, so there is no cycle.
		await waitFor(async () => (await state(harness, background)).status === "waiting");
		open("owner");
		expect(await outcomeOf(harness, background)).toBe("completed");
	});

	// #10411: the issue's orchestrator, worker, and reviewer.
	it("rejects a cycle of a hold and two waits that each look reasonable", async () => {
		const { script, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const ids: Record<string, TaskId> = {};
		const reviewerWaits = deferred();
		// The orchestrator spawns a worker and finishes; the running worker holds it as completing.
		script("orchestrator", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					ids.worker = await spawn(tx, runtime.taskId, "worker");
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx),
		});
		// The reviewer waits for the orchestrator's result.
		script("reviewer", {
			run: async (runtime, ctx) => {
				await runtime.commit(() => waitOn([ids.orchestrator!], "allSettled"), ctx);
				reviewerWaits.resolve();
			},
		});
		// The worker waits for the reviewer, closing the cycle.
		script("worker", {
			run: async (runtime, ctx) => {
				await reviewerWaits.promise;
				await runtime.commit(() => waitOn([ids.reviewer!], "allSettled"), ctx);
			},
		});
		ids.orchestrator = await start(root, "orchestrator");
		await waitFor(async () => (await state(harness, ids.orchestrator!)).status === "completing");
		ids.reviewer = await start(root, "reviewer");
		const outcomes = await Promise.all(
			["orchestrator", "worker", "reviewer"].map((name) => outcomeOf(harness, ids[name]!)),
		);
		expect(outcomes).toEqual(["completed", "faulted", "completed"]);
		const worker = (await harness.waitForTask(ids.worker!, context)).state.outcome;
		expect(JSON.stringify(worker)).toContain(
			`${ids.worker} -> ${ids.reviewer} -> ${ids.orchestrator} -> ${ids.worker} is a wait cycle`,
		);
	});

	// #10411
	it("allows a diamond of waits", async () => {
		const { open, script, Node, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const ids: Record<string, TaskId> = {};
		// A diamond: top waits on left and right, both wait on bottom. No cycle.
		script("top", {
			run: (runtime, ctx) => runtime.commit(() => waitOn([ids.left!, ids.right!], "allSettled"), ctx),
		});
		script("left", { run: (runtime, ctx) => runtime.commit(() => waitOn([ids.bottom!], "allSettled"), ctx) });
		script("right", { run: (runtime, ctx) => runtime.commit(() => waitOn([ids.bottom!], "allSettled"), ctx) });
		await root.commit(async (tx) => {
			ids.bottom = await tx.createTask(Node, { name: "bottom" }, OWN_CONVERSATION);
			ids.left = await tx.createTask(Node, { name: "left" }, OWN_CONVERSATION);
			ids.right = await tx.createTask(Node, { name: "right" }, OWN_CONVERSATION);
			ids.top = await tx.createTask(Node, { name: "top" }, OWN_CONVERSATION);
		}, context);
		open("bottom");
		expect(await outcomeOf(harness, ids.top)).toBe("completed");
	});

	// #10411
	it("follows no wait of an abort-marked task, which waits only for its owned work", async () => {
		const { script, log, Node, spawn, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const ids: Record<string, TaskId> = {};
		const cleanup = deferred();
		// b owns c and waits on a; aborting b leaves c's cleanup pending, so b waits only for c.
		script("b", {
			run: (runtime, ctx) =>
				runtime.commit(async (tx) => {
					ids.c = await spawn(tx, runtime.taskId, "c");
					return waitOn([ids.a!], "allSettled");
				}, ctx),
		});
		script("c", {
			abort: async (runtime, ctx) => {
				await cleanup.promise;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", result: "c" } }), ctx);
			},
		});
		const aWaits = deferred();
		script("a", {
			run: async (runtime, ctx) => {
				await aWaits.promise;
				await runtime.commit(() => waitOn([ids.b!], "allSettled"), ctx);
			},
			resume: (runtime, ctx) => runtime.commit(() => end("completed", "a"), ctx),
		});
		await root.commit(async (tx) => {
			ids.a = await tx.createTask(Node, { name: "a" }, OWN_CONVERSATION);
			ids.b = await tx.createTask(Node, { name: "b" }, OWN_CONVERSATION);
		}, context);
		await waitFor(async () => (await state(harness, ids.b!)).status === "waiting");
		expect(await harness.abortTask(ids.b!, context)).toBe("marked");
		await waitFor(() => log.includes("abort:c"));
		// a -> b would close a -> b -> a through b's stale wait; b now waits only for c.
		aWaits.resolve();
		await waitFor(async () => (await state(harness, ids.a!)).status === "waiting");
		cleanup.resolve();
		expect(await outcomeOf(harness, ids.b!)).toBe("aborted");
		expect(await outcomeOf(harness, ids.a!)).toBe("completed");
	});

	// #10411
	it("rejects a longer cycle of waits", async () => {
		const { script, Node, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const ids: Record<string, TaskId> = {};
		const names = ["x", "y", "z"];
		for (const [index, name] of names.entries()) {
			const next = names[(index + 1) % names.length]!;
			script(name, { run: (runtime, ctx) => runtime.commit(() => waitOn([ids[next]!], "allSettled"), ctx) });
		}
		await root.commit(async (tx) => {
			for (const name of names) ids[name] = await tx.createTask(Node, { name }, OWN_CONVERSATION);
		}, context);
		const outcomes = await Promise.all(names.map((name) => outcomeOf(harness, ids[name]!)));
		expect(outcomes.filter((outcome) => outcome === "faulted")).toHaveLength(1);
		expect(outcomes.filter((outcome) => outcome === "completed")).toHaveLength(2);
	});

	it("resumes at the next pass when it waits on nothing", async () => {
		const { script, log, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		script("parent", { run: (runtime, ctx) => runtime.commit(() => waitOn([], "failFast"), ctx) });
		expect(await outcomeOf(harness, await start(root, "parent"))).toBe("completed");
		expect(log).toEqual(["run:parent", "resume:parent"]);
	});

	it("keeps running phases after spawning and waits on subsets in sequence", async () => {
		const { open, script, log, spawn, start, openNodes } = scriptedTasks();
		const { harness, root } = await openNodes();
		const ids: TaskId[] = [];
		script("parent", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					for (const name of ["a", "b", "c"]) ids.push(await spawn(tx, runtime.taskId, name));
					return { status: "running", checkpoint: { phase: "resume", round: 0 } };
				}, ctx);
			},
			resume: async (runtime, ctx, round) => {
				log.push(`round:${round}`);
				if (round === 0) return runtime.commit(() => waitOn([ids[0]!], "allSettled", 1), ctx);
				if (round === 1) return runtime.commit(() => waitOn([ids[1]!, ids[2]!], "failFast", 2), ctx);
				await runtime.commit(() => end("completed", "parent"), ctx);
			},
		});
		const parent = await start(root, "parent");
		await waitFor(() => log.includes("round:0"));
		await waitFor(async () => (await state(harness, parent)).status === "waiting");
		open("b");
		expect(await settled(harness.waitForTask(ids[1]!, context))).toBe(true);
		expect((await state(harness, parent)).status).toBe("waiting");
		open("a");
		await waitFor(() => log.includes("round:1"));
		open("c");
		expect(await outcomeOf(harness, parent)).toBe("completed");
		expect(log.filter((line) => line.startsWith("round:"))).toEqual(["round:0", "round:1", "round:2"]);
	});
});

/** A waiter of its own kind, so its definition can be removed or replaced. */
function versioned(version: 1 | 2) {
	return defineTask<{ on: TaskId[] }, { phase: "wait" } | { phase: "resume" } | { phase: "migrated" }, string>({
		name: "test.versioned",
		version,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: (task, runtime, ctx) =>
				runtime.commit(
					() => ({ status: "waiting", checkpoint: { phase: "resume" }, on: task.input.on, policy: "allSettled" }),
					ctx,
				),
			resume: (_task, runtime, ctx) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: "v1" } }), ctx),
			migrated: (_task, runtime, ctx) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: "v2" } }), ctx),
		},
		abort: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
		...(version === 2
			? {
					migrate: (input: unknown) => ({
						input: input as { on: TaskId[] },
						checkpoint: { phase: "migrated" as const },
					}),
				}
			: {}),
	});
}

describe("definitions and waits", () => {
	it("keeps a waiting task blocked without its definition and resumes it migrated under a newer one", async () => {
		const { open, start, openNodes } = scriptedTasks();
		const { harness, root, registry } = await openNodes();
		const registration = addTask(registry, versioned(1));
		const other = await start(root, "other");
		const waiter = await root.commit((tx) => tx.createTask(versioned(1), { on: [other] }, OWN_CONVERSATION), context);
		await waitFor(async () => (await state(harness, waiter)).status === "waiting");
		registration.dispose();
		open("other");
		await harness.waitForTask(other, context);
		const inspected = async () =>
			(await harness.inspect(context)).tasks.find((task) => task.record.id === waiter)?.state;
		expect(await inspected()).toEqual({ kind: "blocked", reason: "missing_task" });
		expect((await state(harness, waiter)).status).toBe("waiting");
		addTask(registry, versioned(2));
		expect((await harness.waitForTask(waiter, context)).state.outcome).toEqual({ status: "completed", result: "v2" });
	});

	it("orphans an aborted waiting task without its definition at once, leaving the task it waits on running", async () => {
		const { open, start, openNodes } = scriptedTasks();
		const { harness, root, registry } = await openNodes();
		const registration = addTask(registry, versioned(1));
		const other = await start(root, "other");
		const waiter = await root.commit((tx) => tx.createTask(versioned(1), { on: [other] }, OWN_CONVERSATION), context);
		await waitFor(async () => (await state(harness, waiter)).status === "waiting");
		registration.dispose();
		expect(await harness.abortTask(waiter, context)).toBe("marked");
		expect((await state(harness, waiter)).outcome).toEqual({ status: "orphaned", reason: "missing_task" });
		expect((await state(harness, other)).status).toBe("running");
		open("other");
	});

	it("never migrates a held outcome: a newer definition leaves it and its version alone", async () => {
		const { open, spawn, openNodes } = scriptedTasks();
		const { harness, root, registry, reports } = await openNodes();
		const holder = (version: number) =>
			defineTask<null, { phase: "run" }, string>({
				name: "test.holder",
				version,
				initial: () => ({ phase: "run" }),
				phases: {
					run: async (task, runtime, ctx) => {
						await runtime.commit(async (tx) => {
							await spawn(tx, task.id, "child");
							return undefined;
						}, ctx);
						await runtime.commit(
							() => ({ status: "terminal", outcome: { status: "completed", result: "held" } }),
							ctx,
						);
					},
				},
				abort: (_task, runtime, ctx) =>
					runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
				migrate: () => {
					throw new Error("never migrates");
				},
			});
		addTask(registry, holder(1));
		const parent = await root.commit((tx) => tx.createTask(holder(1), null, OWN_CONVERSATION), context);
		await waitFor(async () => (await state(harness, parent)).status === "completing");
		// The same extension name replaces the old one in place.
		addTask(registry, holder(2));
		open("child");
		const settledParent = await harness.waitForTask(parent, context);
		expect(settledParent.state.outcome).toEqual({ status: "completed", result: "held" });
		expect(settledParent.version).toBe(1);
		expect(reports).toEqual([]);
	});

	it("treats a held task as live: outcomes() rejects, and a task waiting on it resumes at its final commit", async () => {
		const { open, script, log, start, openNodes, spawnAndFinish } = scriptedTasks();
		const { harness, root } = await openNodes();
		spawnAndFinish("held", "child");
		const held = await start(root, "held");
		await waitFor(async () => (await state(harness, held)).status === "completing");
		let rejection = "";
		script("reader", {
			run: async (runtime, ctx) => {
				rejection = await runtime.outcomes([held], ctx).then(
					() => "resolved",
					(error: Error) => error.message,
				);
				await runtime.commit(() => waitOn([held], "allSettled"), ctx);
			},
		});
		const reader = await start(root, "reader");
		await waitFor(async () => (await state(harness, reader)).status === "waiting");
		expect(rejection).toBe(`Task ${held} is not terminal`);
		open("child");
		expect(await outcomeOf(harness, reader)).toBe("completed");
		expect(log.indexOf("resume:reader")).toBeGreaterThan(-1);
	});
});
