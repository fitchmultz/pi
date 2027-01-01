import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	Harness,
	LiveDoc,
	MemoryStorage,
	type Registry,
	type Storage,
	type Task,
	type TaskId,
	type TaskRuntime,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { NOOP_TELEMETRY_CONTEXT, type TelemetryContext } from "@earendil-works/pi-telemetry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addressId } from "../src/documents.ts";
import { ToolTask } from "../src/harness/tool.ts";
import { ALL_KEYS, documentKey, ownedKey, taskKey } from "../src/session/keys.ts";
import type { SessionImpl } from "../src/session/session.ts";
import type { Transaction } from "../src/session/transaction.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { addTask, addTool } from "./harness-support.ts";
import { ControlledStorage, context, flush } from "./session-support.ts";
import { aborted, abortedWith, completed, countingReader, deferred, eventually, openTasks } from "./task-support.ts";

const directories = new Set<string>();

async function sqlitePath(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "pi-durable-tasks-"));
	directories.add(directory);
	return join(directory, "session.sqlite");
}

afterEach(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
	directories.clear();
});

type OpenHarness = Awaited<ReturnType<typeof openTasks>>["harness"];

async function createIn<S extends { phase: string }, R>(
	harness: OpenHarness,
	task: Task<null, S, R, object>,
): Promise<TaskId<R>> {
	const root = await harness.root(context);
	return root.commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" } }), context);
}

/** Fake external service whose operations are idempotent by request key. */
class TransferService {
	readonly applied = new Map<string, number>();
	calls = 0;

	async apply(key: string, amount: number): Promise<number> {
		this.calls++;
		if (!this.applied.has(key)) this.applied.set(key, amount * 10);
		return this.applied.get(key)!;
	}
}

type TransferState = { phase: "prepare" } | { phase: "apply"; key: string };

/**
 * Intent/effect/outcome task: `prepare` commits the intent, `apply` performs the effect and commits the outcome.
 * While `interrupt.first` is set, the first `apply` blocks after the effect until the invocation is signalled.
 */
function transferTask(service: TransferService, interrupt: { first: boolean }) {
	return defineTask<{ amount: number }, TransferState, { receipt: number }>({
		name: "test.transfer",
		version: 1,
		initial: () => ({ phase: "prepare" }),
		phases: {
			prepare: async (task, runtime, ctx) => {
				await runtime.memo("requested", task.input.amount, ctx);
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "apply", key: `transfer-${task.id}` } }),
					ctx,
				);
			},
			apply: async (task, runtime, ctx) => {
				const receipt = await service.apply(task.state.checkpoint.key, task.input.amount);
				if (interrupt.first) {
					interrupt.first = false;
					await aborted(runtime.signal);
				}
				await runtime.commit(() => completed({ receipt }), ctx);
			},
		},
		abort: async (_task, runtime, ctx) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});
}

type Step = { phase: "run" };

/** A versioned one-phase task that completes with `result`, optionally migrating older records. */
function versioned(
	version: number,
	result: string,
	migrate?: (input: JsonValue, checkpoint: JsonValue, fromVersion: number) => { input: null; checkpoint: Step },
) {
	return defineTask<null, Step, JsonValue>({
		name: "test.versioned",
		version,
		initial: () => ({ phase: "run" }),
		phases: { run: (_task, runtime, ctx) => runtime.commit(() => completed(result), ctx) },
		abort: (_task, runtime, ctx) => runtime.commit(() => abortedWith(result), ctx),
		...(migrate === undefined ? {} : { migrate }),
	});
}

/** Hold the next real Storage commit before it writes, optionally failing the one after it. */
function holdNextCommit(storage: Storage, failFollowing?: Error) {
	const entered = deferred();
	const release = deferred();
	const commit = storage.commit.bind(storage);
	storage.commit = async (...args) => {
		storage.commit =
			failFollowing === undefined
				? commit
				: async () => {
						throw failFollowing;
					};
		entered.resolve();
		await release.promise;
		return commit(...args);
	};
	return { entered: entered.promise, release: () => release.resolve() };
}

describe("task recovery", () => {
	// PIF-492
	it.each(["conversation", "task"] as const)(
		"does not fault or report a restart-limited task when close seals during reservation termination (%s)",
		async (ownedKind) => {
			const path = await sqlitePath();
			let runs = 0;
			const CutOff = defineTask<null, Step, string>({
				name: "test.close-during-cutoff-terminate",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: {
					run: async (_task, runtime, ctx) => {
						runs++;
						await runtime.commit(() => completed("ran"), ctx);
					},
				},
				abort: async () => {},
			});
			const Child = defineTask<null, Step, null>({
				name: "test.close-during-cutoff-child",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: { run: async (_task, runtime, ctx) => runtime.commit(() => completed(null), ctx) },
				abort: async () => {},
			});
			const first = await openTasks(await openNodeSqliteStorage(path), [CutOff, Child]);
			const parentId = await createIn(first.harness, CutOff);
			await (first.harness as unknown as SessionImpl).commitWith(async (tx) => {
				const record = await tx.task(parentId);
				assert(record?.state.status === "pending");
				tx.setTask({ ...record, restarts: 5 });
			}, context);
			await first.harness.close(context);

			const storage = await openNodeSqliteStorage(path);
			const { harness, infos } = await openTasks(storage, [CutOff, Child]);
			const root = await harness.root(context);
			const session = harness as unknown as SessionImpl;
			const held = holdNextCommit(storage);
			const conflicting =
				ownedKind === "conversation"
					? harness.createConversation({ ownership: { kind: "task", taskId: parentId } }, context)
					: root.commit(
							(tx) => tx.createTask(Child, null, { ownership: { kind: "task", taskId: parentId } }),
							context,
						);
			let closing: Promise<void> | undefined;
			try {
				await Promise.race([held.entered, conflicting]);
				const hitOwned = deferred();
				const touch = session.touch.bind(session);
				const probe = vi.spyOn(session, "touch").mockImplementation((key) => {
					const gate = touch(key);
					if (key === ownedKey(parentId) && gate !== undefined) {
						probe.mockRestore();
						closing = harness.close(context);
						hitOwned.resolve();
					}
					return gate;
				});
				harness.resume();
				await hitOwned.promise;
			} finally {
				held.release();
				await Promise.all([conflicting, closing ?? harness.close(context)]);
			}

			expect(infos).toEqual([]);
			const disk = await openNodeSqliteStorage(path);
			try {
				expect(await disk.task(parentId, context)).toMatchObject({
					restarts: 5,
					state: { status: "pending", checkpoint: { phase: "run" } },
				});
			} finally {
				await disk.close(context);
			}

			// Reopening with a higher restart limit still runs the task because close did not fault it.
			const reopened = await openTasks(await openNodeSqliteStorage(path), [CutOff, Child], {
				settings: { restartLimit: 6 },
			});
			try {
				reopened.harness.resume();
				expect((await reopened.harness.waitForTask(parentId, context)).state.outcome).toEqual({
					status: "completed",
					result: "ran",
				});
				expect(runs).toBe(1);
			} finally {
				await reopened.harness.close(context);
			}
		},
	);

	// PIF-492
	it("does not admit an orphan reservation when close seals in the microtask after membershipKeys resolves", async () => {
		const path = await sqlitePath();
		const Orphan = versioned(1, "orphan");
		const storage = await openNodeSqliteStorage(path);
		const { harness, registry } = await openTasks(storage, []);
		const ext = defineExtension({ name: "orphan-ext", tasks: [Orphan] });
		registry.install(ext);
		const taskId = await createIn(harness, Orphan);
		await harness.abortTask(taskId, context);
		registry.uninstall(ext);
		await harness.inspect(context);

		const committedBatches: unknown[] = [];
		const originalCommit = storage.commit.bind(storage);
		storage.commit = async (batches, receive, ctx) => {
			for (const batch of batches) committedBatches.push(batch);
			return originalCommit(batches, receive, ctx);
		};

		type MembershipHost = {
			membershipKeys(tx: Transaction): readonly string[] | Promise<readonly string[]>;
		};
		const host = harness as unknown as MembershipHost;
		const originalMembership = host.membershipKeys.bind(host);
		const sealed = deferred();
		let closing: Promise<void> | undefined;
		host.membershipKeys = (tx) => {
			const keys = originalMembership(tx);
			if (keys instanceof Promise && closing === undefined) {
				host.membershipKeys = originalMembership;
				void keys.then(() => {
					closing = harness.close(context);
					sealed.resolve();
				});
			}
			return keys;
		};

		try {
			harness.resume();
			await sealed.promise;
		} finally {
			await (closing ?? harness.close(context));
		}

		expect(committedBatches).toEqual([]);
		const disk = await openNodeSqliteStorage(path);
		try {
			expect(await disk.task(taskId, context)).toMatchObject({
				abortRequested: true,
				state: { status: "pending" },
			});
		} finally {
			await disk.close(context);
		}
	});

	// PIF-492
	it("rolls back a restart-limited built-in tool fault and slot cleanup when close seals during settleOutcome", async () => {
		const path = await sqlitePath();
		const first = await openTasks(await openNodeSqliteStorage(path), []);
		const root1 = await first.harness.root(context);
		const assistant = await root1.commit((tx) => tx.appendEntry(root1.id, { kind: "test.assistant" }), context);
		const toolId = await root1.commit(
			(tx) =>
				tx.createTask(
					ToolTask,
					{ kind: "model", assistant: assistant.id, callId: "call-1" },
					{ ownership: { kind: "conversation" } },
				),
			context,
		);
		await (first.harness as unknown as SessionImpl).commitWith(async (tx) => {
			const record = await tx.task(toolId);
			assert(record?.state.status === "pending");
			tx.setTask({ ...record, abortRequested: true, restarts: 5 });
			const live = await tx.doc(LiveDoc, root1.id);
			live.tools = [{ callId: "call-1", name: "echo", status: "running", taskId: toolId }];
		}, context);
		await first.harness.close(context);

		const storage = await openNodeSqliteStorage(path);
		const { harness, infos } = await openTasks(storage, []);
		const root = await harness.root(context);
		const session = harness as unknown as SessionImpl;
		const liveKey = documentKey(
			addressId({ kind: "pi.live", scope: { kind: "conversation", conversationId: root.id } }),
		);
		const held = holdNextCommit(storage);
		const touchLive = root.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, root.id);
			live.tools = [{ callId: "call-1", name: "echo", status: "running", taskId: toolId, output: "busy" }];
		}, context);
		let closing: Promise<void> | undefined;
		try {
			await Promise.race([held.entered, touchLive]);
			const hitLive = deferred();
			const touch = session.touch.bind(session);
			const probe = vi.spyOn(session, "touch").mockImplementation((key) => {
				const gate = touch(key);
				if (key === liveKey && gate !== undefined) {
					probe.mockRestore();
					closing = harness.close(context);
					hitLive.resolve();
				}
				return gate;
			});
			harness.resume();
			await hitLive.promise;
		} finally {
			held.release();
			await Promise.all([touchLive, closing ?? harness.close(context)]);
		}

		expect(infos).toEqual([]);
		const disk = await openNodeSqliteStorage(path);
		try {
			expect(await disk.task(toolId, context)).toMatchObject({
				abortRequested: true,
				restarts: 5,
				state: { status: "pending" },
			});
		} finally {
			await disk.close(context);
		}

		const reopened = await openTasks(await openNodeSqliteStorage(path), []);
		try {
			const liveBefore = await reopened.harness.snapshot(LiveDoc, root.id, context);
			expect(liveBefore?.tools?.[0]?.status).toBe("running");
			reopened.harness.resume();
			expect((await reopened.harness.waitForTask(toolId, context)).state.outcome).toMatchObject({
				status: "faulted",
				error: { detail: { reason: "restart_limit" } },
			});
			const liveAfter = await reopened.harness.snapshot(LiveDoc, root.id, context);
			expect(liveAfter?.tools?.[0]?.status).toBe("done");
		} finally {
			await reopened.harness.close(context);
		}
	});

	// PIF-492
	it("rolls back partial finalize writes when close seals during settleOutcome", async () => {
		const Parent = defineTask<null, Step, null>({
			name: "test.reconcile-rollback-parent",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: { run: async () => {} },
			abort: async (_task, runtime, ctx) => runtime.commit(() => abortedWith("parent"), ctx),
		});
		const Child = defineTask<null, Step, null>({
			name: "test.reconcile-rollback-child",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: { run: async () => {} },
			abort: async (_task, runtime, ctx) => runtime.commit(() => abortedWith("child"), ctx),
		});

		const path1 = await sqlitePath();
		const storage1 = await openNodeSqliteStorage(path1);
		const first = await openTasks(storage1, [Parent, Child]);
		const root1 = await first.harness.root(context);
		const assistant = await root1.commit((tx) => tx.appendEntry(root1.id, { kind: "test.assistant" }), context);
		const t1 = await root1.commit(
			(tx) =>
				tx.createTask(
					ToolTask,
					{ kind: "model", assistant: assistant.id, callId: "call-fin" },
					{ ownership: { kind: "conversation" } },
				),
			context,
		);
		const t2 = await root1.commit(
			(tx) => tx.createTask(Parent, null, { ownership: { kind: "conversation" } }),
			context,
		);
		const c1 = await root1.commit(
			(tx) => tx.createTask(Child, null, { ownership: { kind: "task", taskId: t1 } }),
			context,
		);
		const c2 = await root1.commit(
			(tx) => tx.createTask(Child, null, { ownership: { kind: "task", taskId: t2 } }),
			context,
		);
		const session1 = first.harness as unknown as SessionImpl;
		await session1.commitWith(async (tx) => {
			const r1 = await tx.task(t1);
			const r2 = await tx.task(t2);
			assert(r1 && r2);
			const { memos: _m1, ...rest1 } = r1;
			const { memos: _m2, ...rest2 } = r2;
			tx.setTask({
				...rest1,
				state: { status: "completing", outcome: { status: "faulted", error: { message: "cut" } } },
			});
			tx.setTask({
				...rest2,
				state: { status: "completing", outcome: { status: "completed", result: null } },
			});
			const live = await tx.doc(LiveDoc, root1.id);
			live.tools = [{ callId: "call-fin", name: "echo", status: "running", taskId: t1 }];
		}, context);
		// Let the cascade reconcile from t1's held fault finish before ending c1 and c2.
		await first.harness.inspect(context);

		const liveKey = documentKey(
			addressId({ kind: "pi.live", scope: { kind: "conversation", conversationId: root1.id } }),
		);
		const hitLive = deferred();
		let closing1: Promise<void> | undefined;
		let touchLive: Promise<unknown> | undefined;
		let held1: ReturnType<typeof holdNextCommit> | undefined;
		let armed1 = false;
		const touch1 = session1.touch.bind(session1);
		const probe1 = vi.spyOn(session1, "touch").mockImplementation((key) => {
			const gate = touch1(key);
			if (armed1 && key === liveKey && gate !== undefined) {
				probe1.mockRestore();
				closing1 = first.harness.close(context);
				hitLive.resolve();
			}
			return gate;
		});
		const unsub1 = session1.followCommits((pub) => {
			if (
				pub.kind === "stored" &&
				pub.changes.some(
					(change) => change.type === "task" && change.value.id === c1 && change.value.state.status === "terminal",
				)
			) {
				unsub1();
				held1 = holdNextCommit(storage1);
				touchLive = session1.commitWith(async (tx) => {
					const live = await tx.doc(LiveDoc, root1.id);
					live.tools = [{ callId: "call-fin", name: "echo", status: "running", taskId: t1, output: "busy" }];
				}, context);
				armed1 = true;
			}
		});
		try {
			await session1.commitWith(async (tx) => {
				const records = [await tx.task(c1), await tx.task(c2)];
				for (const record of records) {
					assert(record);
					const { memos: _memos, ...rest } = record;
					tx.setTask({ ...rest, state: { status: "terminal", outcome: { status: "completed", result: null } } });
				}
			}, context);
			await hitLive.promise;
		} finally {
			held1?.release();
			await Promise.all([touchLive, closing1 ?? first.harness.close(context)]);
		}

		const disk1 = await openNodeSqliteStorage(path1);
		try {
			expect((await disk1.task(t1, context))?.state.status).toBe("completing");
			expect((await disk1.task(t2, context))?.state.status).toBe("completing");
		} finally {
			await disk1.close(context);
		}
		const viewer1 = await Harness.open(
			await openNodeSqliteStorage(path1),
			{ models: createModels(), registry: createRegistry(), readOnly: true },
			context,
		);
		try {
			expect((await viewer1.snapshot(LiveDoc, root1.id, context))?.tools?.[0]?.status).toBe("running");
		} finally {
			await viewer1.close(context);
		}
		const reopen1 = await openTasks(await openNodeSqliteStorage(path1), [Parent, Child]);
		try {
			expect((await reopen1.harness.waitForTask(t1, context)).state.outcome).toEqual({
				status: "faulted",
				error: { message: "cut" },
			});
			expect((await reopen1.harness.waitForTask(t2, context)).state.outcome).toEqual({
				status: "completed",
				result: null,
			});
			expect((await reopen1.harness.snapshot(LiveDoc, root1.id, context))?.tools?.[0]?.status).toBe("done");
		} finally {
			await reopen1.harness.close(context);
		}
	});

	// PIF-492
	it.each(["cold-inbox", "settle-submission"] as const)(
		"rolls back reconcile inbox withdrawal when close seals during %s",
		async (phase) => {
			const Parent = defineTask<null, Step, null>({
				name: "test.reconcile-withdraw-parent",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: { run: async (_task, runtime) => aborted(runtime.signal) },
				abort: async (_task, runtime, ctx) => runtime.commit(() => abortedWith("parent"), ctx),
			});
			const Child = defineTask<null, Step, null>({
				name: "test.reconcile-withdraw-child",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: { run: async (_task, runtime) => aborted(runtime.signal) },
				abort: async (_task, runtime, ctx) => runtime.commit(() => abortedWith("child"), ctx),
			});

			const path2 = await sqlitePath();
			const seed = await openTasks(await openNodeSqliteStorage(path2), [Parent, Child]);
			const rootSeed = await seed.harness.root(context);
			const parent2 = await rootSeed.commit(
				(tx) => tx.createTask(Parent, null, { ownership: { kind: "conversation" } }),
				context,
			);
			const child2 = await rootSeed.commit(
				(tx) => tx.createTask(Child, null, { ownership: { kind: "task", taskId: parent2 } }),
				context,
			);
			const ownedConv = await seed.harness.createConversation(
				{ ownership: { kind: "task", taskId: parent2 } },
				context,
			);
			await ownedConv.commit(async (tx) => {
				(await tx.doc(LiveDoc, ownedConv.id)).run = { taskId: child2, inputs: [], turns: 0 };
			}, context);
			const queuedInput = await ownedConv.submit({ type: "input", content: "queued" }, context);
			expect((await queuedInput.status(context)).status).toBe("queued");
			if (phase === "settle-submission") await seed.harness.abortTask(child2, context);
			await seed.harness.close(context);

			const storage2 = await openNodeSqliteStorage(path2);
			const waitEntered = deferred();
			const releaseWait = deferred();
			let closing2: Promise<void> | undefined;
			const second = await openTasks(storage2, [Parent, Child]);
			// Let open()'s initial reconcile finish so abortTask(parent2) drives one cascade pass.
			await second.harness.inspect(context);
			if (phase === "cold-inbox") {
				const originalFind = storage2.findDocument.bind(storage2);
				storage2.findDocument = async (address, at, ctx) => {
					if (
						address.kind === "pi.inbox" &&
						address.scope.kind === "conversation" &&
						address.scope.conversationId === ownedConv.id
					) {
						storage2.findDocument = originalFind;
						closing2 = second.harness.close(context);
						waitEntered.resolve();
						await releaseWait.promise;
					}
					return originalFind(address, at, ctx);
				};
			} else {
				// Pre-marked child leaves a withdrawal-only commit (NO_KEYS) that reads the submission in tx.settleSuccess().
				const originalSubmission = storage2.submission.bind(storage2);
				storage2.submission = async (id, ctx) => {
					if (id === queuedInput.id) {
						storage2.submission = originalSubmission;
						closing2 = second.harness.close(context);
						waitEntered.resolve();
						await releaseWait.promise;
					}
					return originalSubmission(id, ctx);
				};
			}
			try {
				await second.harness.abortTask(parent2, context);
				await waitEntered.promise;
			} finally {
				releaseWait.resolve();
				await (closing2 ?? second.harness.close(context));
			}

			const disk2 = await openNodeSqliteStorage(path2);
			try {
				expect((await disk2.task(child2, context))?.abortRequested).toBe(phase === "settle-submission");
				expect((await disk2.submission(queuedInput.id, context))?.status).toBe("queued");
			} finally {
				await disk2.close(context);
			}
			const reopen2 = await openTasks(await openNodeSqliteStorage(path2), [Parent, Child]);
			try {
				reopen2.harness.resume();
				expect((await reopen2.harness.waitForTask(child2, context)).state.outcome).toEqual(
					abortedWith("child").outcome,
				);
				expect((await reopen2.harness.waitForTask(parent2, context)).state.outcome).toEqual(
					abortedWith("parent").outcome,
				);
				const diskAfter = await openNodeSqliteStorage(path2);
				try {
					expect(await diskAfter.submission(queuedInput.id, context)).toMatchObject({
						status: "unanswered",
						reason: "aborted",
					});
				} finally {
					await diskAfter.close(context);
				}
			} finally {
				await reopen2.harness.close(context);
			}
		},
	);

	// PIF-492
	it("does not cascade abort marks or finalize completing tasks when close seals during reconcile waits", async () => {
		const path = await sqlitePath();
		const Parent = defineTask<null, Step, null>({
			name: "test.reconcile-close-parent",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: { run: async () => {} },
			abort: async (_task, runtime, ctx) => runtime.commit(() => abortedWith("parent"), ctx),
		});
		const Child = defineTask<null, Step, null>({
			name: "test.reconcile-close-child",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: { run: async () => {} },
			abort: async (_task, runtime, ctx) => runtime.commit(() => abortedWith("child"), ctx),
		});

		// Part 1: close seals while #reconcile waits on ALL_KEYS during cascade scope loading.
		const storage1 = await openNodeSqliteStorage(path);
		const first = await openTasks(storage1, [Parent, Child]);
		const root1 = await first.harness.root(context);
		const p1 = await root1.commit(
			(tx) => tx.createTask(Parent, null, { ownership: { kind: "conversation" } }),
			context,
		);
		const c1 = await root1.commit(
			(tx) => tx.createTask(Child, null, { ownership: { kind: "task", taskId: p1 } }),
			context,
		);
		const session1 = first.harness as unknown as SessionImpl;
		const hitAll = deferred();
		let closing1: Promise<void> | undefined;
		let unrelated: Promise<unknown> | undefined;
		let held1: ReturnType<typeof holdNextCommit> | undefined;
		let armed1 = false;
		const touch1 = session1.touch.bind(session1);
		const probe1 = vi.spyOn(session1, "touch").mockImplementation((key) => {
			const gate = touch1(key);
			if (armed1 && key === ALL_KEYS && gate !== undefined) {
				probe1.mockRestore();
				closing1 = first.harness.close(context);
				hitAll.resolve();
			}
			return gate;
		});
		const unsub1 = session1.followCommits((pub) => {
			if (
				pub.kind === "stored" &&
				pub.changes.some(
					(change) => change.type === "task" && change.value.id === p1 && change.value.abortRequested,
				)
			) {
				unsub1();
				held1 = holdNextCommit(storage1);
				unrelated = root1.commit((tx) => tx.appendEntry(root1.id, { kind: "unrelated" }), context);
				armed1 = true;
			}
		});
		try {
			await first.harness.abortTask(p1, context);
			await hitAll.promise;
		} finally {
			held1?.release();
			await Promise.all([unrelated, closing1 ?? first.harness.close(context)]);
		}
		const disk1 = await openNodeSqliteStorage(path);
		try {
			expect((await disk1.task(c1, context))?.abortRequested).toBe(false);
		} finally {
			await disk1.close(context);
		}

		// Part 2: close seals while #finalize waits on owned:<parent> for a completing parent.
		const path2 = await sqlitePath();
		const storage2 = await openNodeSqliteStorage(path2);
		const second = await openTasks(storage2, [Parent, Child]);
		const root2 = await second.harness.root(context);
		const p2 = await root2.commit(
			(tx) => tx.createTask(Parent, null, { ownership: { kind: "conversation" } }),
			context,
		);
		const c2a = await root2.commit(
			(tx) => tx.createTask(Child, null, { ownership: { kind: "task", taskId: p2 } }),
			context,
		);
		const c2b = await root2.commit(
			(tx) => tx.createTask(Child, null, { ownership: { kind: "task", taskId: p2 } }),
			context,
		);
		const session2 = second.harness as unknown as SessionImpl;
		await session2.commitWith(async (tx) => {
			const record = await tx.task(p2);
			assert(record);
			const { memos: _memos, ...rest } = record;
			tx.setTask({ ...rest, state: { status: "completing", outcome: { status: "completed", result: null } } });
		}, context);

		const hitOwned = deferred();
		let closing2: Promise<void> | undefined;
		let endC2b: Promise<unknown> | undefined;
		let held2: ReturnType<typeof holdNextCommit> | undefined;
		let armed2 = false;
		const touch2 = session2.touch.bind(session2);
		const probe2 = vi.spyOn(session2, "touch").mockImplementation((key) => {
			const gate = touch2(key);
			if (armed2 && key === ownedKey(p2) && gate !== undefined) {
				probe2.mockRestore();
				closing2 = second.harness.close(context);
				hitOwned.resolve();
			}
			return gate;
		});
		const unsub2 = session2.followCommits((pub) => {
			if (
				pub.kind === "stored" &&
				pub.changes.some(
					(change) =>
						change.type === "task" && change.value.id === c2a && change.value.state.status === "terminal",
				)
			) {
				unsub2();
				held2 = holdNextCommit(storage2);
				endC2b = session2.commitWith(async (tx) => {
					const record = await tx.task(c2b);
					assert(record);
					const { memos: _memos, ...rest } = record;
					tx.setTask({ ...rest, state: { status: "terminal", outcome: { status: "completed", result: null } } });
				}, context);
				armed2 = true;
			}
		});
		try {
			await session2.commitWith(async (tx) => {
				const record = await tx.task(c2a);
				assert(record);
				const { memos: _memos, ...rest } = record;
				tx.setTask({ ...rest, state: { status: "terminal", outcome: { status: "completed", result: null } } });
			}, context);
			await hitOwned.promise;
		} finally {
			held2?.release();
			await Promise.all([endC2b, closing2 ?? second.harness.close(context)]);
		}
		const disk2 = await openNodeSqliteStorage(path2);
		try {
			expect((await disk2.task(p2, context))?.state.status).toBe("completing");
		} finally {
			await disk2.close(context);
		}

		// Reopen still recovers both: cascade aborts c1 and finalization completes p2.
		const reopen1 = await openTasks(await openNodeSqliteStorage(path), [Parent, Child]);
		try {
			reopen1.harness.resume();
			expect((await reopen1.harness.waitForTask(c1, context)).state.outcome).toEqual(abortedWith("child").outcome);
			expect((await reopen1.harness.waitForTask(p1, context)).state.outcome).toEqual(abortedWith("parent").outcome);
		} finally {
			await reopen1.harness.close(context);
		}
		const reopen2 = await openTasks(await openNodeSqliteStorage(path2), [Parent, Child]);
		try {
			expect((await reopen2.harness.waitForTask(p2, context)).state.outcome).toEqual({
				status: "completed",
				result: null,
			});
		} finally {
			await reopen2.harness.close(context);
		}
	});

	// PIF-492
	it("settles already-admitted orphan and completion commits when close seals during owned-work waits", async () => {
		// Control 1: caller-admitted abortTask() on a blocked task must still orphan it.
		const path1 = await sqlitePath();
		const Ghost = versioned(1, "ghost");
		const storage1 = await openNodeSqliteStorage(path1);
		const first = await openTasks(storage1, []);
		const ghostId = await createIn(first.harness, Ghost);
		const session1 = first.harness as unknown as SessionImpl;
		const held1 = holdNextCommit(storage1);
		const conv1 = first.harness.createConversation({ ownership: { kind: "task", taskId: ghostId } }, context);
		let closing1: Promise<void> | undefined;
		let aborting: Promise<"marked" | "terminal"> | undefined;
		try {
			await Promise.race([held1.entered, conv1]);
			const hitOwned1 = deferred();
			const touch1 = session1.touch.bind(session1);
			const probe1 = vi.spyOn(session1, "touch").mockImplementation((key) => {
				const gate = touch1(key);
				if (key === ownedKey(ghostId) && gate !== undefined) {
					probe1.mockRestore();
					closing1 = first.harness.close(context);
					hitOwned1.resolve();
				}
				return gate;
			});
			aborting = first.harness.abortTask(ghostId, context);
			await hitOwned1.promise;
		} finally {
			held1.release();
			await Promise.all([conv1, closing1 ?? first.harness.close(context)]);
		}
		expect(await aborting).toBe("marked");
		const disk1 = await openNodeSqliteStorage(path1);
		try {
			expect((await disk1.task(ghostId, context))?.state).toEqual({
				status: "terminal",
				outcome: { status: "orphaned", reason: "missing_task" },
			});
		} finally {
			await disk1.close(context);
		}

		// Control 2: already-admitted runtime.commit(() => completed(...)) must not lose terminal state.
		const path2 = await sqlitePath();
		const reached = deferred();
		const proceed = deferred();
		const Finisher = defineTask<null, Step, string>({
			name: "test.close-preserves-completed",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async (_task, runtime, ctx) => {
					reached.resolve();
					await proceed.promise;
					await runtime.commit(() => completed("done"), ctx);
				},
			},
			abort: async () => {},
		});
		const storage2 = await openNodeSqliteStorage(path2);
		const second = await openTasks(storage2, [Finisher]);
		const finishId = await createIn(second.harness, Finisher);
		second.harness.resume();
		await reached.promise;
		const session2 = second.harness as unknown as SessionImpl;
		const held2 = holdNextCommit(storage2);
		const conv2 = second.harness.createConversation({ ownership: { kind: "task", taskId: finishId } }, context);
		let closing2: Promise<void> | undefined;
		try {
			await Promise.race([held2.entered, conv2]);
			const hitOwned2 = deferred();
			const touch2 = session2.touch.bind(session2);
			const probe2 = vi.spyOn(session2, "touch").mockImplementation((key) => {
				const gate = touch2(key);
				if (key === ownedKey(finishId) && gate !== undefined) {
					probe2.mockRestore();
					closing2 = second.harness.close(context);
					hitOwned2.resolve();
				}
				return gate;
			});
			proceed.resolve();
			await hitOwned2.promise;
		} finally {
			held2.release();
			await Promise.all([conv2, closing2 ?? second.harness.close(context)]);
		}
		const disk2 = await openNodeSqliteStorage(path2);
		try {
			expect((await disk2.task(finishId, context))?.state).toEqual({
				status: "terminal",
				outcome: { status: "completed", result: "done" },
			});
		} finally {
			await disk2.close(context);
		}
	});

	// PIF-490
	it.each(["with", "without"] as const)(
		"does not spend the restart budget when close seals a reservation %s a preceding SQLite commit",
		async (preceding) => {
			const path = await sqlitePath();
			let runs = 0;
			const Task = defineTask<null, Step, null>({
				name: "test.close-at-reservation",
				version: 1,
				initial: () => ({ phase: "run" }),
				phases: {
					run: async (_task, runtime, ctx) => {
						runs++;
						await runtime.commit(() => completed(null), ctx);
					},
				},
				abort: async () => {
					runs++;
				},
			});
			const first = await openTasks(await openNodeSqliteStorage(path), [Task]);
			const id = await createIn(first.harness, Task);
			await first.harness.close(context);

			const persisted: { status: string | undefined; restarts: number | undefined }[] = [];
			for (let cycle = 0; cycle < 6; cycle++) {
				const storage = await openNodeSqliteStorage(path);
				const { harness } = await openTasks(storage, [Task]);
				const session = harness as unknown as SessionImpl;
				const held = preceding === "with" ? holdNextCommit(storage) : undefined;
				let committing: Promise<void> | undefined;
				let closing: Promise<void> | undefined;
				try {
					if (held !== undefined) {
						// Use the ordinary commit path to publish a newer image of the same task.
						committing = session.commitWith(async (tx) => {
							const record = await tx.task(id);
							assert(record?.state.status === "pending", "Expected a pending task before resuming");
							tx.setTask({ ...record, state: record.state, memos: { ...record.memos, cycle } });
						}, context);
						await Promise.race([held.entered, committing]);
					}
					const planning = deferred<boolean>();
					const touch = session.touch.bind(session);
					const probe = vi.spyOn(session, "touch").mockImplementation((key) => {
						const gate = touch(key);
						if (key === taskKey(id)) {
							probe.mockRestore();
							// With no writer to wait for, seal before the reservation's async planning resumes.
							if (gate === undefined) closing = harness.close(context);
							planning.resolve(gate !== undefined);
						}
						return gate;
					});
					harness.resume();
					expect(await planning.promise).toBe(preceding === "with");
					closing ??= harness.close(context);
				} finally {
					held?.release();
					await Promise.all([committing, closing ?? harness.close(context)]);
				}

				// Inspect the actual disk state before Harness.open can reconcile it.
				const disk = await openNodeSqliteStorage(path);
				try {
					const record = await disk.task(id, context);
					persisted.push({ status: record?.state.status, restarts: record?.restarts });
				} finally {
					await disk.close(context);
				}
			}
			expect(runs).toBe(0);
			const { harness } = await openTasks(await openNodeSqliteStorage(path), [Task]);
			try {
				harness.resume();
				expect((await harness.waitForTask(id, context)).state.outcome).toEqual({
					status: "completed",
					result: null,
				});
				expect(runs).toBe(1);
				expect(persisted).toEqual(Array.from({ length: 6 }, () => ({ status: "pending", restarts: undefined })));
			} finally {
				await harness.close(context);
			}
		},
	);

	// PIF-490
	it.each(["successful", "failed"] as const)(
		"settles a migrated reservation before a %s shutdown requeue",
		async (requeue) => {
			const path = await sqlitePath();
			const old = versioned(1, "old");
			const first = await openTasks(await openNodeSqliteStorage(path), [old]);
			const id = await createIn(first.harness, old);
			await first.harness.close(context);

			let migrations = 0;
			const next = versioned(2, "new", () => {
				migrations++;
				return { input: null, checkpoint: { phase: "run" } };
			});
			const storage = await openNodeSqliteStorage(path);
			const { harness, reports } = await openTasks(storage, [next]);
			const failure = new Error("shutdown requeue failed");
			const held = holdNextCommit(storage, requeue === "failed" ? failure : undefined);

			harness.resume();
			await held.entered;
			const closing = harness.close(context);
			held.release();
			await closing;
			expect(await harness.closed).toEqual(
				requeue === "failed" ? { kind: "failed", error: failure } : { kind: "closed" },
			);
			expect(reports).toEqual(requeue === "failed" ? [failure] : []);

			const disk = await openNodeSqliteStorage(path);
			const stored = await disk.task(id, context);
			expect(stored).toMatchObject({
				version: 2,
				state: { status: requeue === "failed" ? "running" : "pending", checkpoint: { phase: "run" } },
			});
			expect(stored?.restarts).toBeUndefined();
			const reopened = await openTasks(disk, [next]);
			try {
				expect((await reopened.harness.getTask(id, context))?.restarts).toBe(requeue === "failed" ? 1 : undefined);
				reopened.harness.resume();
				expect((await reopened.harness.waitForTask(id, context)).state.outcome).toEqual({
					status: "completed",
					result: "new",
				});
				expect(migrations).toBe(1);
			} finally {
				await reopened.harness.close(context);
			}
		},
	);

	// PIF-490
	it("requeues a marked task when close starts as its run invocation retires", async () => {
		const path = await sqlitePath();
		const reached = deferred();
		const Task = defineTask<null, Step, null>({
			name: "test.close-on-retirement",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async (_task, runtime) => {
					runtime.setTimer(() => {}, 60_000);
					reached.resolve();
					await aborted(runtime.signal);
				},
			},
			abort: async (_task, runtime, ctx) => runtime.commit(() => abortedWith("marked"), ctx),
		});
		let closing: Promise<void> | undefined;
		const { harness } = await openTasks(await openNodeSqliteStorage(path), [Task], {
			setTimer: (callback, ms, { background }) => {
				if (background) return undefined;
				const timer = setTimeout(callback, ms);
				return () => {
					clearTimeout(timer);
					// Runtime timer cleanup runs after the invocation leaves the scheduler's index.
					closing = harness.close(context);
				};
			},
		});
		const id = await createIn(harness, Task);
		harness.resume();
		await reached.promise;
		await harness.abortTask(id, context);
		expect(closing).toBeDefined();
		await closing;

		const reopened = await openTasks(await openNodeSqliteStorage(path), [Task]);
		try {
			const record = await reopened.harness.getTask(id, context);
			expect(record?.restarts).toBeUndefined();
			expect(record).toMatchObject({ abortRequested: true, state: { status: "pending" } });
			reopened.harness.resume();
			expect((await reopened.harness.waitForTask(id, context)).state.outcome).toEqual(abortedWith("marked").outcome);
		} finally {
			await reopened.harness.close(context);
		}
	});

	// PIF-490
	it("does not enter a reserved phase if close seals while its telemetry callback is pending", async () => {
		const entered = deferred();
		const release = deferred();
		let runs = 0;
		const Task = defineTask<null, Step, null>({
			name: "test.close-before-phase",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async () => {
					runs++;
				},
			},
			abort: async () => {},
		});
		const telemetry: TelemetryContext = {
			...NOOP_TELEMETRY_CONTEXT,
			async startSpan(options, callback) {
				if (options.name === "pi.durable.phase") {
					entered.resolve();
					await release.promise;
				}
				return NOOP_TELEMETRY_CONTEXT.startSpan(options, callback);
			},
		};
		const { harness } = await openTasks(await openNodeSqliteStorage(await sqlitePath()), [Task], { telemetry });
		await createIn(harness, Task);
		harness.resume();
		await entered.promise;
		const closing = harness.close(context);
		release.resolve();
		await closing;
		expect(runs).toBe(0);
	});

	it("resumes an intent/effect/outcome task interrupted after its intent across close and reopen", async () => {
		const path = await sqlitePath();
		const service = new TransferService();
		const Transfer = transferTask(service, { first: true });

		const first = await openTasks(await openNodeSqliteStorage(path), [Transfer]);
		const root = await first.harness.root(context);
		const id = await root.commit(
			(tx) => tx.createTask(Transfer, { amount: 7 }, { ownership: { kind: "conversation" } }),
			context,
		);
		first.harness.resume();
		await eventually(() => service.calls === 1);
		await first.harness.close(context);

		const second = await openTasks(await openNodeSqliteStorage(path), [Transfer]);
		// Open reconciled `running` to `pending` and kept the checkpoint and memos; nothing ran yet.
		expect(await second.harness.getTask(id, context)).toMatchObject({
			abortRequested: false,
			memos: { requested: 7 },
			state: { status: "pending", checkpoint: { phase: "apply", key: `transfer-${id}` } },
		});
		expect(service.calls).toBe(1);
		second.harness.resume();
		const receipt = await second.harness.waitForTask(id, context);
		expect(receipt.state.outcome).toEqual({ status: "completed", result: { receipt: 70 } });
		expect(service.calls).toBe(2);
		expect(service.applied.size).toBe(1);
		await second.harness.close(context);

		const third = await openTasks(await openNodeSqliteStorage(path), [Transfer]);
		expect(await third.harness.getTask(id, context)).toEqual(receipt);
		await third.harness.close(context);
	});

	// #10549
	it("keeps a task's startedAt across close and reopen and stamps endedAt when it settles", async () => {
		const path = await sqlitePath();
		const service = new TransferService();
		const Transfer = transferTask(service, { first: true });
		let clock = 2_000;
		const now = () => clock;

		const first = await openTasks(await openNodeSqliteStorage(path), [Transfer], { now });
		const root = await first.harness.root(context);
		const id = await root.commit(
			(tx) => tx.createTask(Transfer, { amount: 7 }, { ownership: { kind: "conversation" } }),
			context,
		);
		first.harness.resume();
		await eventually(() => service.calls === 1);
		clock = 3_000;
		await first.harness.close(context);

		clock = 9_000;
		const second = await openTasks(await openNodeSqliteStorage(path), [Transfer], { now });
		const reopened = await second.harness.getTask(id, context);
		expect([reopened?.state.status, reopened?.startedAt, reopened?.endedAt]).toEqual(["pending", 2_000, undefined]);
		second.harness.resume();
		const receipt = await second.harness.waitForTask(id, context);
		expect([receipt.startedAt, receipt.endedAt]).toEqual([2_000, 9_000]);
		await second.harness.close(context);
	});

	it("resumes abort work after close at every direct-task abort stage", async () => {
		const path = await sqlitePath();
		const log: string[] = [];
		const abortGate = { block: true };
		const abortReached = deferred();
		const runRelease = deferred();
		const Abortable = defineTask<null, Step, null>({
			name: "test.abortable",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async () => {
					log.push("run");
					// Ignores the abort signal until released, so the mark is durable while the run is active.
					await runRelease.promise;
				},
			},
			abort: async (_task, runtime, ctx) => {
				log.push("abort");
				if (abortGate.block) {
					abortReached.resolve();
					await aborted(runtime.signal);
				}
				await runtime.commit(() => abortedWith("stop"), ctx);
			},
		});

		// Stage 1: the mark is committed while the run invocation is still active.
		let opened = await openTasks(await openNodeSqliteStorage(path), [Abortable]);
		const id = await createIn(opened.harness, Abortable);
		opened.harness.resume();
		await eventually(() => log.length === 1);
		const aborting = opened.harness.abortTask(id, context);
		while (!(await opened.harness.getTask(id, context))?.abortRequested) await flush();
		const closing = opened.harness.close(context);
		runRelease.resolve();
		await closing;
		expect(await aborting).toBe("marked");
		expect(log).toEqual(["run"]);

		// Stage 2: reopen dispatches the abort invocation, never the run; close while it is active.
		opened = await openTasks(await openNodeSqliteStorage(path), [Abortable]);
		expect(await opened.harness.getTask(id, context)).toMatchObject({
			abortRequested: true,
			state: { status: "pending" },
		});
		opened.harness.resume();
		await abortReached.promise;
		await opened.harness.close(context);
		expect(log).toEqual(["run", "abort"]);

		// Stage 3: a fresh abort invocation settles the task.
		abortGate.block = false;
		opened = await openTasks(await openNodeSqliteStorage(path), [Abortable]);
		opened.harness.resume();
		expect((await opened.harness.waitForTask(id, context)).state.outcome).toEqual({
			status: "aborted",
			reason: "stop",
		});
		await opened.harness.close(context);
		expect(log).toEqual(["run", "abort", "abort"]);

		// Stage 4: the terminal receipt survives reopen and nothing runs again.
		opened = await openTasks(await openNodeSqliteStorage(path), [Abortable]);
		opened.harness.resume();
		await flush();
		expect(await opened.harness.abortTask(id, context)).toBe("terminal");
		await opened.harness.close(context);
		expect(log).toEqual(["run", "abort", "abort"]);
	});
});

/**
 * Crash simulation: the crashed Harness is abandoned without close, its held storage commit never lands, and its
 * blocked handlers never return. A new Harness then opens the same storage.
 */
describe("task crash recovery", () => {
	type Log = string[];

	/** A task whose run ignores its signal and whose abort handler blocks while `blockAbort` is set. */
	function crashTask(log: Log, options: { blockAbort: boolean }) {
		return defineTask<null, Step, null>({
			name: "test.crash",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async () => {
					log.push("run");
					await new Promise(() => {});
				},
			},
			abort: async (_task, runtime, ctx) => {
				log.push("abort");
				if (options.blockAbort) await new Promise(() => {});
				await runtime.commit(() => abortedWith("recovered"), ctx);
			},
		});
	}

	async function recover(storage: ControlledStorage, log: Log): Promise<{ harness: OpenHarness; id: TaskId }> {
		storage.crash();
		const { harness } = await openTasks(storage, [crashTask(log, { blockAbort: false })]);
		const page = await harness.commit((tx) => tx.scanTasks({ kind: "test.crash" }, 1), context);
		return { harness, id: page.items[0]!.id };
	}

	async function crashedRun(log: Log): Promise<{ storage: ControlledStorage; harness: OpenHarness; id: TaskId }> {
		const storage = new ControlledStorage();
		const { harness } = await openTasks(storage, [crashTask(log, { blockAbort: true })]);
		const id = await createIn(harness, crashTask(log, { blockAbort: true }));
		harness.resume();
		await eventually(() => log.length === 1);
		return { storage, harness, id };
	}

	it("crash while the mark commit is in storage: the run resumes", async () => {
		const log: Log = [];
		const { storage, harness, id } = await crashedRun(log);
		const held = storage.holdCommits();
		void harness.abortTask(id, context);
		await held.entered;
		const recovered = await recover(storage, log);
		expect(await recovered.harness.getTask(id, context)).toMatchObject({
			abortRequested: false,
			state: { status: "pending" },
		});
		recovered.harness.resume();
		await eventually(() => log.length === 2);
		expect(log).toEqual(["run", "run"]);
	});

	it("crash after the mark before the run joins: only the abort handler runs", async () => {
		const log: Log = [];
		const { storage, harness, id } = await crashedRun(log);
		// The run ignores its signal, so abortTask never finishes joining it.
		let joined = false;
		void harness.abortTask(id, context).then(() => {
			joined = true;
		});
		while (!(await harness.getTask(id, context))?.abortRequested) await flush();
		await flush();
		expect(joined).toBe(false);
		const recovered = await recover(storage, log);
		expect(await recovered.harness.getTask(id, context)).toMatchObject({
			abortRequested: true,
			state: { status: "pending" },
		});
		recovered.harness.resume();
		expect((await recovered.harness.waitForTask(id, context)).state.outcome).toEqual({
			status: "aborted",
			reason: "recovered",
		});
		expect(log).toEqual(["run", "abort"]);
		await recovered.harness.close(context);
	});

	it("crash while the abort handler runs: a fresh abort invocation settles the task", async () => {
		const log: Log = [];
		const storage = new ControlledStorage();
		const Crash = crashTask(log, { blockAbort: true });
		const { harness } = await openTasks(storage, [Crash]);
		const id = await createIn(harness, Crash);
		await harness.abortTask(id, context);
		harness.resume();
		await eventually(() => log.length === 1);
		expect(log).toEqual(["abort"]);
		expect(await harness.getTask(id, context)).toMatchObject({ state: { status: "running" } });
		const recovered = await recover(storage, log);
		recovered.harness.resume();
		expect((await recovered.harness.waitForTask(id, context)).state.outcome).toEqual({
			status: "aborted",
			reason: "recovered",
		});
		expect(log).toEqual(["abort", "abort"]);
		await recovered.harness.close(context);
	});

	it("crash while the abort outcome is in storage: the abort handler runs again", async () => {
		const log: Log = [];
		const storage = new ControlledStorage();
		const reached = deferred();
		const proceed = deferred();
		const Crash = defineTask<null, Step, null>({
			name: "test.crash",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: { run: async () => {} },
			abort: async (_task, runtime, ctx) => {
				log.push("abort");
				reached.resolve();
				await proceed.promise;
				await runtime.commit(() => abortedWith("lost"), ctx);
			},
		});
		const { harness } = await openTasks(storage, [Crash]);
		const id = await createIn(harness, Crash);
		await harness.abortTask(id, context);
		harness.resume();
		await reached.promise;
		const held = storage.holdCommits();
		proceed.resolve();
		await held.entered;
		const recovered = await recover(storage, log);
		recovered.harness.resume();
		expect((await recovered.harness.waitForTask(id, context)).state.outcome).toEqual({
			status: "aborted",
			reason: "recovered",
		});
		expect(log).toEqual(["abort", "abort"]);
		await recovered.harness.close(context);
	});

	it("crash after the terminal outcome: nothing runs again", async () => {
		const log: Log = [];
		const storage = new ControlledStorage();
		const Crash = crashTask(log, { blockAbort: false });
		const { harness } = await openTasks(storage, [Crash]);
		const id = await createIn(harness, Crash);
		await harness.abortTask(id, context);
		harness.resume();
		await harness.waitForTask(id, context);
		const recovered = await recover(storage, log);
		recovered.harness.resume();
		await flush();
		expect(log).toEqual(["abort"]);
		expect((await recovered.harness.getTask(id, context))?.state).toEqual({
			status: "terminal",
			outcome: { status: "aborted", reason: "recovered" },
		});
		await recovered.harness.close(context);
	});

	it("crash while the reservation commit is in storage: the task is still pending", async () => {
		const log: Log = [];
		const storage = new ControlledStorage();
		const Crash = crashTask(log, { blockAbort: false });
		const { harness } = await openTasks(storage, [Crash]);
		const id = await createIn(harness, Crash);
		const held = storage.holdCommits();
		harness.resume();
		await held.entered;
		const recovered = await recover(storage, log);
		expect((await recovered.harness.getTask(id, context))?.state.status).toBe("pending");
		expect(log).toEqual([]);
		await recovered.harness.abortTask(id, context);
		recovered.harness.resume();
		await recovered.harness.waitForTask(id, context);
		expect(log).toEqual(["abort"]);
		await recovered.harness.close(context);
	});
});

describe("blocked tasks", () => {
	it("keeps a task with a missing definition pending, and live for idle waits, until registration", async () => {
		const V1 = versioned(1, "v1");
		const { harness, registry } = await openTasks(new MemoryStorage(), []);
		const id = await createIn(harness, V1);
		harness.resume();
		await flush();
		expect((await harness.getTask(id, context))?.state.status).toBe("pending");
		const idle = harness.waitForIdle(context);
		await flush();
		addTask(registry, V1);
		await idle;
		expect((await harness.getTask(id, context))?.state).toEqual({
			status: "terminal",
			outcome: { status: "completed", result: "v1" },
		});
		await harness.close(context);
	});

	it("keeps a task stored by a newer version pending until a fitting definition is registered", async () => {
		const registry = createRegistry();
		addTask(registry, versioned(1, "old"));
		const { harness } = await openTasks(new MemoryStorage(), [], { registry });
		const id = await createIn(harness, versioned(2, "new"));
		harness.resume();
		await flush();
		expect((await harness.getTask(id, context))?.state.status).toBe("pending");
		// The same extension name replaces the old one in place.
		addTask(registry, versioned(2, "new"));
		expect((await harness.waitForTask(id, context)).state.outcome).toEqual({ status: "completed", result: "new" });
		await harness.close(context);
	});

	it("migrates at reservation, leaves the record unchanged when migration fails, and retries only for a new definition", async () => {
		const path = await sqlitePath();
		let opened = await openTasks(await openNodeSqliteStorage(path), []);
		const id = await createIn(opened.harness, versioned(1, "v1"));
		await opened.harness.close(context);

		const registry: Registry = createRegistry();
		let failures = 0;
		addTask(
			registry,
			versioned(2, "v2", () => {
				failures++;
				throw new Error("cannot migrate");
			}),
		);
		opened = await openTasks(await openNodeSqliteStorage(path), [], { registry });
		opened.harness.resume();
		await eventually(() => opened.reports.length === 1);
		// An unrelated registry change wakes the scheduler without retrying the same failed definition.
		addTool(
			registry,
			defineTool({
				name: "unrelated",
				description: "unrelated",
				parameters: obj({}),
				execute: async () => ({}),
			}),
		);
		await flush();
		expect(failures).toBe(1);
		expect(opened.reports).toHaveLength(1);
		expect(String(opened.reports[0])).toContain("cannot migrate");
		expect(await opened.harness.getTask(id, context)).toMatchObject({
			version: 1,
			state: { status: "pending", checkpoint: { phase: "run" } },
		});

		const migrations: number[] = [];
		// The same extension name replaces the old one in place.
		addTask(
			registry,
			versioned(2, "v2", (_input, checkpoint, fromVersion) => {
				migrations.push(fromVersion);
				return { input: null, checkpoint: checkpoint as Step };
			}),
		);
		const receipt = await opened.harness.waitForTask(id, context);
		expect(receipt).toMatchObject({ version: 2, state: { outcome: { status: "completed", result: "v2" } } });
		expect(migrations).toEqual([1]);
		await opened.harness.close(context);
	});

	it("blocks an older record whose newer definition has no migration", async () => {
		const path = await sqlitePath();
		let opened = await openTasks(await openNodeSqliteStorage(path), []);
		const id = await createIn(opened.harness, versioned(1, "v1"));
		await opened.harness.close(context);
		opened = await openTasks(await openNodeSqliteStorage(path), [versioned(2, "v2")]);
		opened.harness.resume();
		await eventually(() => opened.reports.length === 1);
		expect(String(opened.reports[0])).toContain("has no migration from 1");
		expect(await opened.harness.getTask(id, context)).toMatchObject({ version: 1, state: { status: "pending" } });
		await opened.harness.close(context);
	});

	it("settles an aborted blocked task as orphaned and retires its documents", async () => {
		const Scratch = defineDoc<{ n: number }>({
			checkpointWhen: () => false,
			kind: "test.orphan-scratch",
			version: 1,
			scope: "task",
			initial: () => ({ n: 0 }),
		});
		const { harness } = await openTasks(new MemoryStorage(), []);
		const root = await harness.root(context);
		const id = await root.commit(async (tx) => {
			const created = await tx.createTask(versioned(1, "x"), null, { ownership: { kind: "conversation" } });
			(await tx.doc(Scratch, created)).n = 1;
			return created;
		}, context);
		// Before resume: the marking commit settles the blocked task directly.
		expect(await harness.abortTask(id, context)).toBe("marked");
		expect((await harness.getTask(id, context))?.state).toEqual({
			status: "terminal",
			outcome: { status: "orphaned", reason: "missing_task" },
		});
		expect(await harness.snapshot(Scratch, id, context)).toBeUndefined();
		await harness.close(context);
	});

	it("orphans a marked task whose definition disappeared while its run was active", async () => {
		const reached = deferred();
		const Running = defineTask<null, Step, null>({
			name: "test.vanishing",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async (_task, runtime) => {
					reached.resolve();
					await aborted(runtime.signal);
				},
			},
			abort: async () => {
				throw new Error("must not run");
			},
		});
		const registry = createRegistry();
		const registration = addTask(registry, Running);
		const { harness } = await openTasks(new MemoryStorage(), [], { registry });
		const id = await createIn(harness, Running);
		harness.resume();
		await reached.promise;
		registration.dispose();
		// An active run means the mark does not orphan directly; the scheduler orphans once the run has ended.
		expect(await harness.abortTask(id, context)).toBe("marked");
		expect((await harness.waitForTask(id, context)).state.outcome).toEqual({
			status: "orphaned",
			reason: "missing_task",
		});
		await harness.close(context);
	});

	it("orphans a reopened abort-marked task without a definition once scheduling resumes", async () => {
		const path = await sqlitePath();
		let opened = await openTasks(await openNodeSqliteStorage(path), [versioned(1, "x")]);
		const id = await createIn(opened.harness, versioned(1, "x"));
		expect(await opened.harness.abortTask(id, context)).toBe("marked");
		await opened.harness.close(context);

		opened = await openTasks(await openNodeSqliteStorage(path), []);
		expect(await opened.harness.getTask(id, context)).toMatchObject({
			abortRequested: true,
			state: { status: "pending" },
		});
		const idle = opened.harness.waitForIdle(context);
		opened.harness.resume();
		await idle;
		expect((await opened.harness.getTask(id, context))?.state).toEqual({
			status: "terminal",
			outcome: { status: "orphaned", reason: "missing_task" },
		});
		await opened.harness.close(context);
	});
});

describe("definition handover", () => {
	type Handover = { phase: "a" } | { phase: "b" } | { phase: "c" };
	type Gates = { readonly a?: Promise<void>; readonly b?: Promise<void>; readonly onEnd?: () => void };

	function handoverTask(
		label: string,
		version: number,
		log: string[],
		options: { readonly gates?: Gates; readonly migrate?: () => { input: null; checkpoint: Handover } } = {},
	) {
		const advance =
			(phase: "a" | "b", next: Handover) =>
			async (_task: unknown, runtime: TaskRuntime<null, Handover, null, object>, ctx: Context) => {
				log.push(`${label}:${phase} start`);
				await options.gates?.[phase];
				await runtime.commit(() => ({ status: "running", checkpoint: next }), ctx);
				// Leave room for a wrongly dispatched successor before this invocation ends.
				await flush();
				options.gates?.onEnd?.();
				log.push(`${label}:${phase} end`);
			};
		return defineTask<null, Handover, null>({
			name: "test.handover",
			version,
			initial: () => ({ phase: "a" }),
			phases: {
				a: advance("a", { phase: "b" }),
				b: advance("b", { phase: "c" }),
				c: async (_task, runtime, ctx) => {
					log.push(`${label}:c`);
					await runtime.commit(() => completed(null), ctx);
				},
			},
			abort: async (_task, runtime, ctx) => {
				log.push(`${label}:abort`);
				await runtime.commit(() => abortedWith(label), ctx);
			},
			...(options.migrate === undefined ? {} : { migrate: options.migrate }),
		});
	}

	async function startHandover(log: string[], gates: Gates, storage = new MemoryStorage(), version = 1) {
		const registry = createRegistry();
		const old = addTask(registry, handoverTask("old", version, log, { gates }));
		const opened = await openTasks(storage, [], { registry });
		const id = await createIn(opened.harness, handoverTask("old", version, log));
		opened.harness.resume();
		await eventually(() => log.length === 1);
		return { ...opened, old, id };
	}

	it("hands over at the next phase boundary to a same-version replacement without overlap", async () => {
		const log: string[] = [];
		const gate = deferred();
		const { harness, registry, id } = await startHandover(log, { a: gate.promise });
		// The same extension name replaces the old one in place.
		addTask(registry, handoverTask("new", 1, log));
		gate.resolve();
		await harness.waitForTask(id, context);
		expect(log).toEqual(["old:a start", "old:a end", "new:b start", "new:b end", "new:c"]);
		await harness.close(context);
	});

	it("keeps the memos across a handover", async () => {
		type Memoed = { phase: "a" } | { phase: "b" };
		const log: string[] = [];
		const gate = deferred();
		const reached = deferred();
		const memoTask = (label: string) =>
			defineTask<null, Memoed, string>({
				name: "test.handover-memo",
				version: 1,
				initial: () => ({ phase: "a" }),
				phases: {
					a: async (_task, runtime, ctx) => {
						await runtime.memo("picked", label, ctx);
						reached.resolve();
						await gate.promise;
						await runtime.commit(() => ({ status: "running", checkpoint: { phase: "b" } }), ctx);
					},
					b: async (_task, runtime, ctx) => {
						// The candidate loses to the memo the old definition stored.
						const picked = await runtime.memo("picked", label, ctx);
						log.push(`${label}:b ${picked}`);
						await runtime.commit(() => completed(picked), ctx);
					},
				},
				abort: async () => {},
			});
		const registry = createRegistry();
		addTask(registry, memoTask("old"));
		const { harness } = await openTasks(new MemoryStorage(), [], { registry });
		const id = await createIn(harness, memoTask("old"));
		harness.resume();
		await reached.promise;
		addTask(registry, memoTask("new"));
		gate.resolve();
		const receipt = await harness.waitForTask(id, context);
		expect(receipt.state.outcome).toEqual({ status: "completed", result: "old" });
		expect(log).toEqual(["new:b old"]);
		await harness.close(context);
	});

	it("hands over to a newer version with a migration", async () => {
		const log: string[] = [];
		const gate = deferred();
		const { harness, registry, id } = await startHandover(log, { a: gate.promise });
		// The same extension name replaces the old one in place.
		addTask(registry, handoverTask("v2", 2, log, { migrate: () => ({ input: null, checkpoint: { phase: "c" } }) }));
		gate.resolve();
		const receipt = await harness.waitForTask(id, context);
		expect(receipt.version).toBe(2);
		expect(log).toEqual(["old:a start", "old:a end", "v2:c"]);
		await harness.close(context);
	});

	it("hands over to a newer version whose migration fails and leaves the task blocked", async () => {
		const log: string[] = [];
		const gate = deferred();
		const { harness, registry, id, infos } = await startHandover(log, { a: gate.promise });
		// The same extension name replaces the old one in place.
		addTask(
			registry,
			handoverTask("broken", 2, log, {
				migrate: () => {
					throw new Error("broken migration");
				},
			}),
		);
		gate.resolve();
		await eventually(() => infos.length === 1);
		expect(infos).toMatchObject([{ kind: "migration_failed", task: { id } }]);
		await flush();
		expect(await harness.getTask(id, context)).toMatchObject({
			version: 1,
			state: { status: "pending", checkpoint: { phase: "b" } },
		});
		expect(log).toEqual(["old:a start", "old:a end"]);
		await harness.close(context);
	});

	it("keeps running under the old definition when the replacement is missing or cannot take the task", async () => {
		const log: string[] = [];
		const gateA = deferred();
		const gateB = deferred();
		const { harness, registry, old, id, infos } = await startHandover(log, { a: gateA.promise, b: gateB.promise });
		old.dispose();
		gateA.resolve();
		await eventually(() => log.includes("old:b start"));
		// A newer definition without a migration cannot take the task either.
		addTask(registry, handoverTask("unmigratable", 2, log));
		gateB.resolve();
		await harness.waitForTask(id, context);
		expect(log).toEqual(["old:a start", "old:a end", "old:b start", "old:b end", "old:c"]);
		expect(infos).toMatchObject([
			{ kind: "task_outdated", task: { id }, reason: "missing_task" },
			{ kind: "task_outdated", task: { id }, reason: "migration_failed" },
		]);
		await harness.close(context);
	});

	it("reports a replacement older than the running task as `task_too_old` and keeps the old definition", async () => {
		const log: string[] = [];
		const gate = deferred();
		const { harness, registry, id, infos } = await startHandover(log, { a: gate.promise }, new MemoryStorage(), 2);
		// The same extension name replaces the running definition with an older version.
		addTask(registry, handoverTask("older", 1, log));
		gate.resolve();
		await harness.waitForTask(id, context);
		expect(log).toEqual(["old:a start", "old:a end", "old:b start", "old:b end", "old:c"]);
		expect(infos).toMatchObject([{ kind: "task_outdated", task: { id }, reason: "task_too_old" }]);
		await harness.close(context);
	});

	it("rejects a runtime commit of the old invocation queued behind its handover commit", async () => {
		const log: string[] = [];
		const gate = deferred();
		const storage = new ControlledStorage();
		let held: ReturnType<ControlledStorage["holdCommits"]> | undefined;
		let oldRuntime: TaskRuntime<null, Handover, null, object> | undefined;
		let harnessRef: OpenHarness | undefined;
		const registry = createRegistry();
		const Old = defineTask<null, Handover, null>({
			name: "test.handover",
			version: 1,
			initial: () => ({ phase: "a" }),
			phases: {
				a: async (task, runtime, ctx) => {
					oldRuntime = runtime;
					await gate.promise;
					await runtime.commit(() => ({ status: "running", checkpoint: { phase: "b" } }), ctx);
					// Hold the line with an unrelated commit so the handover commit queues behind it.
					held = storage.holdCommits();
					void harnessRef!.commit(async (tx) => {
						await tx.appendEntry(task.conversationId, { kind: "blocker" });
					}, ctx);
				},
				b: async () => {},
				c: async () => {},
			},
			abort: async () => {},
		});
		addTask(registry, Old);
		const { harness } = await openTasks(storage, [], { registry });
		harnessRef = harness;
		const id = await createIn(harness, Old);
		harness.resume();
		await eventually(() => oldRuntime !== undefined);
		// The same extension name replaces the old one in place.
		addTask(registry, handoverTask("new", 1, log));
		gate.resolve();
		await eventually(() => held !== undefined);
		await held!.entered;
		await flush();
		// Queued behind the handover commit while the invocation has not ended yet.
		const late = oldRuntime!.commit(() => completed(null), context);
		held!.release();
		await expect(late).rejects.toThrow("invocation has ended");
		await harness.waitForTask(id, context);
		expect(log).toEqual(["new:b start", "new:b end", "new:c"]);
		await harness.close(context);
	});

	it("preserves an abort mark that races the handover commit; the new definition aborts", async () => {
		const log: string[] = [];
		const gate = deferred();
		const storage = new ControlledStorage();
		let held: ReturnType<ControlledStorage["holdCommits"]> | undefined;
		// The progress commit landed; hold the next commit, the handover, and queue the abort mark behind it.
		const gates: Gates = {
			a: gate.promise,
			onEnd: () => {
				held ??= storage.holdCommits();
			},
		};
		const { harness, registry, id } = await startHandover(log, gates, storage);
		// The same extension name replaces the old one in place.
		addTask(registry, handoverTask("new", 1, log));
		gate.resolve();
		await eventually(() => held !== undefined);
		await held!.entered;
		const aborting = harness.abortTask(id, context);
		held!.release();
		expect(await aborting).toBe("marked");
		expect((await harness.waitForTask(id, context)).state.outcome).toEqual({ status: "aborted", reason: "new" });
		const states = storage.commits.flatMap((writes) =>
			writes.flatMap((write) =>
				write.type === "task" && write.value.id === id
					? [`${write.value.state.status}${write.value.abortRequested ? "+mark" : ""}`]
					: [],
			),
		);
		// created, reserved, progress, handover, mark, abort reservation, aborted
		expect(states).toEqual([
			"pending",
			"running",
			"running",
			"pending",
			"pending+mark",
			"running+mark",
			"terminal+mark",
		]);
		expect(log).toEqual(["old:a start", "old:a end", "new:abort"]);
		await harness.close(context);
	});
});

describe("Harness open", () => {
	it("releases its registry subscription and closes the Session when open fails", async () => {
		const storage = new ControlledStorage();
		const log: string[] = [];
		const Stuck = defineTask<null, Step, null>({
			name: "test.stuck",
			version: 1,
			initial: () => ({ phase: "run" }),
			phases: {
				run: async () => {
					log.push("run");
					await new Promise(() => {});
				},
			},
			abort: async () => {},
		});
		// Leave a running task behind so open has a reconciliation commit to fail.
		const first = await openTasks(storage, [Stuck]);
		await createIn(first.harness, Stuck);
		first.harness.resume();
		await eventually(() => log.length === 1);

		const registry = createRegistry();
		const reader = countingReader(registry);
		storage.failNextCommit(new Error("disk full"));
		await expect(Harness.open(storage, { models: createModels(), registry: reader }, context)).rejects.toThrow(
			"disk full",
		);
		expect(reader.subscriptions()).toBe(0);
		await expect(storage.task(1 as TaskId, context)).rejects.toThrow();
	});
});
