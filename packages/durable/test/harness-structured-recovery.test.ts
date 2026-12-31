import assert from "node:assert/strict";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { type ConversationId, createSession, type TaskId, type TaskState } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { Transaction } from "../src/session/transaction.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { waitFor } from "./chat-support.ts";
import { OWN_CONVERSATION, outcomeOf, owned, scriptedTasks, state } from "./harness-structured-support.ts";
import { context } from "./session-support.ts";
import { openTasks, required, settled } from "./task-support.ts";
import { temporaryDirectory } from "./temp-support.ts";

async function sqlitePath(): Promise<string> {
	return join(await temporaryDirectory("pi-durable-structured-"), "session.sqlite");
}

type Seeded = { parent: TaskId; children: TaskId[] };
type SeedState = TaskState<JsonValue, JsonValue>;
type TaskPatch = { abortRequested?: true } & (
	| { state: Extract<SeedState, { status: "waiting" }> }
	| { state: Extract<SeedState, { status: "terminal" | "completing" }> }
);

/**
 * Write records a crash could leave, without a Harness: `parent` with children named `children`, then `edit` replaces
 * states through the internal task write.
 */
async function seed(
	Node: ReturnType<typeof scriptedTasks>["Node"],
	path: string,
	children: readonly string[],
	edit: (set: (id: TaskId, patch: TaskPatch) => Promise<void>, seeded: Seeded) => Promise<void>,
): Promise<Seeded> {
	const session = createSession(await openNodeSqliteStorage(path));
	const seeded = await session.commit(async (tx) => {
		const root = await tx.createConversation({ ownership: { kind: "ownerless" } });
		const parent = await tx.createTask(Node, { name: "parent" }, { ...OWN_CONVERSATION, conversationId: root.id });
		const ids: TaskId[] = [];
		for (const name of children) {
			ids.push(await tx.createTask(Node, { name }, owned(parent)));
		}
		return { parent, children: ids };
	}, context);
	await edit(async (id, patch) => {
		await session.commit(async (tx) => {
			assert(tx instanceof Transaction);
			const { memos: _memos, ...record } = required(await tx.task(id));
			tx.setTask({ ...record, ...patch });
		}, context);
	}, seeded);
	await session.close(context);
	return seeded;
}

const COMPLETED = { status: "terminal", outcome: { status: "completed", result: "done" } } as const;
const FAILED = { status: "terminal", outcome: { status: "failed", error: { message: "declined" } } } as const;

describe("recovery", () => {
	it("resumes a parent whose awaited children finished before the crash", async () => {
		const { log, Node, openNodes } = scriptedTasks();
		const path = await sqlitePath();
		const { parent } = await seed(
			Node,
			path,
			["c1"],
			async (set, { parent: savedParent, children: savedChildren }) => {
				await set(savedChildren[0], { state: COMPLETED });
				await set(savedParent, {
					state: {
						status: "waiting",
						checkpoint: { phase: "resume", round: 1 },
						on: savedChildren,
						policy: "allSettled",
					},
				});
			},
		);
		const { harness } = await openNodes(await openNodeSqliteStorage(path));
		expect(await outcomeOf(harness, parent)).toBe("completed");
		expect(log).toEqual(["resume:parent"]);
	});

	it("marks failFast siblings a crash left unmarked", async () => {
		const { log, Node, openNodes } = scriptedTasks();
		const path = await sqlitePath();
		const { parent, children } = await seed(
			Node,
			path,
			["c1", "c2"],
			async (set, { parent: savedParent, children: savedChildren }) => {
				await set(savedChildren[0], { state: FAILED });
				await set(savedParent, {
					state: {
						status: "waiting",
						checkpoint: { phase: "resume", round: 1 },
						on: savedChildren,
						policy: "failFast",
					},
				});
			},
		);
		const { harness } = await openNodes(await openNodeSqliteStorage(path));
		expect(await outcomeOf(harness, children[1])).toBe("aborted");
		expect(await outcomeOf(harness, parent)).toBe("completed");
		expect(log).not.toContain("run:c2");
	});

	it("finalizes a held outcome whose work drained before the crash, and keeps one whose work lives", async () => {
		const { open, log, Node, openNodes } = scriptedTasks();
		const path = await sqlitePath();
		const held = { status: "completing", outcome: { status: "completed", result: "parent" } } as const;
		const { parent, children } = await seed(Node, path, ["c1"], async (set, { parent: savedParent }) => {
			await set(savedParent, { state: held });
		});
		let opened = await openNodes(await openNodeSqliteStorage(path));
		await waitFor(() => log.includes("run:c1"));
		expect(await state(opened.harness, parent)).toEqual(held);
		await opened.harness.close(context);

		opened = await openNodes(await openNodeSqliteStorage(path));
		open("c1");
		expect(await outcomeOf(opened.harness, children[0])).toBe("completed");
		expect(await outcomeOf(opened.harness, parent)).toBe("completed");
		await opened.harness.close(context);

		const drained = await sqlitePath();
		const second = await seed(
			Node,
			drained,
			["c1"],
			async (set, { parent: savedParent, children: savedChildren }) => {
				await set(savedChildren[0], { state: COMPLETED });
				await set(savedParent, { state: held });
			},
		);
		opened = await openNodes(await openNodeSqliteStorage(drained));
		expect(await outcomeOf(opened.harness, second.parent)).toBe("completed");
	});

	it("resumes a bottom-up abort a crash interrupted before the cascade", async () => {
		const { log, Node, openNodes } = scriptedTasks();
		const path = await sqlitePath();
		const { parent, children } = await seed(
			Node,
			path,
			["c1"],
			async (set, { parent: savedParent, children: savedChildren }) => {
				await set(savedParent, {
					abortRequested: true,
					state: {
						status: "waiting",
						checkpoint: { phase: "resume", round: 1 },
						on: savedChildren,
						policy: "allSettled",
					},
				});
			},
		);
		const { harness } = await openNodes(await openNodeSqliteStorage(path));
		expect(await outcomeOf(harness, parent)).toBe("aborted");
		expect(await outcomeOf(harness, children[0])).toBe("aborted");
		expect(log.filter((line) => line.startsWith("abort:"))).toEqual(["abort:c1", "abort:parent"]);
	});

	it("reopens a checkout waiting on live payments and finishes it", async () => {
		const { open, log, start, openNodes, parentOf } = scriptedTasks();
		const path = await sqlitePath();
		const found = parentOf("checkout", ["p1", "p2"], "failFast");
		let opened = await openNodes(await openNodeSqliteStorage(path));
		const parent = await start(opened.root, "checkout");
		await waitFor(async () => (await state(opened.harness, parent)).status === "waiting");
		await waitFor(() => log.includes("run:p1") && log.includes("run:p2"));
		await opened.harness.close(context);

		opened = await openNodes(await openNodeSqliteStorage(path));
		expect(await state(opened.harness, parent)).toMatchObject({ status: "waiting", on: found.ids });
		open("p1");
		open("p2");
		expect(await outcomeOf(opened.harness, parent)).toBe("completed");
		expect(found.outcomes).toEqual(["completed", "completed"]);
	});
});

describe("recovery through ownership edges", () => {
	it("shows an abort-marked owner waiting for work in its owned conversation before resume after reopen", async () => {
		const { log, Node } = scriptedTasks();
		const path = await sqlitePath();
		const session = createSession(await openNodeSqliteStorage(path));
		const tree = await session.commit(async (tx) => {
			const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const owner = await tx.createTask(
				Node,
				{ name: "owner" },
				{ ...OWN_CONVERSATION, conversationId: conversation.id },
			);
			const child = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
			const inner = await tx.createTask(Node, { name: "inner" }, { ...OWN_CONVERSATION, conversationId: child.id });
			return { owner, inner };
		}, context);
		await session.commit(async (tx) => {
			const record = required(await tx.task(tree.owner));
			assert(tx instanceof Transaction);
			tx.setTask({ ...record, abortRequested: true });
		}, context);
		await session.close(context);

		const { harness } = await openTasks(await openNodeSqliteStorage(path), [Node]);
		const inspected = (await harness.inspect(context)).tasks.find((task) => task.record.id === tree.owner);
		expect(inspected?.state).toEqual({ kind: "waiting", on: [tree.inner] });
		harness.resume();
		expect(await outcomeOf(harness, tree.owner)).toBe("aborted");
		expect(log.filter((line) => line.startsWith("abort:"))).toEqual(["abort:inner", "abort:owner"]);
		await harness.close(context);
	});

	it("keeps the root busy after reopen for work below a child task's owned conversation", async () => {
		const { open, script, log, Node, start, openNodes, parentOf } = scriptedTasks();
		const path = await sqlitePath();
		script("child", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					const conversation = await tx.createConversation({
						ownership: { kind: "task", taskId: runtime.taskId },
					});
					await tx.createTask(Node, { name: "inner" }, { ...OWN_CONVERSATION, conversationId: conversation.id });
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
		});
		parentOf("parent", ["child"], "allSettled");
		let opened = await openNodes(await openNodeSqliteStorage(path));
		const parent = await start(opened.root, "parent");
		await waitFor(() => log.includes("run:inner"));
		await opened.harness.close(context);

		opened = await openNodes(await openNodeSqliteStorage(path));
		expect(await settled(opened.root.waitForIdle(context))).toBe(false);
		open("inner");
		await opened.root.waitForIdle(context);
		expect(await outcomeOf(opened.harness, parent)).toBe("completed");
	});

	it("keeps a finished background ancestor a boundary after reopen, which { background: true } crosses", async () => {
		const { script, log, start, openNodes, parentOf } = scriptedTasks();
		const path = await sqlitePath();
		let conversation: ConversationId | undefined;
		script("child", {
			run: async (runtime, ctx) => {
				await runtime.commit(async (tx) => {
					conversation = (await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } })).id;
					return { status: "running", checkpoint: { phase: "resume", round: 1 } };
				}, ctx);
			},
		});
		parentOf("background", ["child"], "allSettled");
		let opened = await openNodes(await openNodeSqliteStorage(path));
		const background = await start(opened.root, "background", { ...OWN_CONVERSATION, background: true });
		await opened.harness.waitForTask(background, context);
		await opened.harness.close(context);

		opened = await openNodes(await openNodeSqliteStorage(path));
		const below = await start(required(await opened.harness.conversation(required(conversation), context)), "below");
		await waitFor(() => log.includes("run:below"));
		await opened.root.waitForIdle(context);
		await opened.root.abort(context);
		expect((await state(opened.harness, below)).status).toBe("running");
		await opened.root.abort(context, { background: true });
		expect(await outcomeOf(opened.harness, below)).toBe("aborted");
	});
});
