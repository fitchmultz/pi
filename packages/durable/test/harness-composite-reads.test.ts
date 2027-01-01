import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAbortSignal } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import { recordUsage, type TaskId, UsageDoc } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { idFromNumber } from "../src/ids.ts";
import { openNodeSqliteStorage } from "../src/storage/sqlite/node.ts";
import { ControlledStorage, context } from "./session-support.ts";
import { deferred, openTasks, required, settled } from "./task-support.ts";

const spend: Usage = {
	input: 10,
	output: 3,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 13,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("composite reads queued at the close seal", () => {
	it.each(["loaded", "reopened"] as const)("finishes usage and agent reads on %s SQLite", async (mode) => {
		const dir = await mkdtemp(join(tmpdir(), "durable-composite-"));
		const path = join(dir, "session.sqlite");
		const open = async () => (await openTasks(await openNodeSqliteStorage(path), [])).harness;
		let harness = await open();
		try {
			const root = await harness.root(context, { agent: { thinkingLevel: "low" } });
			const child = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
			await root.commit(async (tx) => {
				await recordUsage(tx, root.id, "models", "test/model", spend);
				await recordUsage(tx, child.id, "models", "test/model", spend);
			}, context);
			if (mode === "reopened") {
				await harness.close(context);
				harness = await open();
			}
			const conversation = required(await harness.conversation(root.id, context));
			const usage = harness.usage(context);
			const agent = conversation.agent(context);
			const entries = conversation.context(context);
			const closing = harness.close(context);
			const outcomes = await Promise.allSettled([usage, agent, entries]);
			await expect(harness.usage(context)).rejects.toThrow("Session is closed");
			await expect(conversation.agent(context)).rejects.toThrow("Session is closed");
			await closing;
			expect(outcomes).toMatchObject([
				{ status: "fulfilled", value: { models: { "test/model": { totalTokens: 26 } }, tools: {} } },
				{ status: "fulfilled", value: { thinkingLevel: "low" } },
				{ status: "fulfilled", value: { entries: [] } },
			]);
		} finally {
			try {
				await harness.close(context);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		}
	});

	it("finishes context scans still behind the delivery fence when close seals", async () => {
		const marker = deferred();
		const firstPage = deferred();
		const secondScan = deferred();
		const releasePage = deferred();
		let scans = 0;
		class FencedStorage extends ControlledStorage {
			override async scanEntries(...args: Parameters<ControlledStorage["scanEntries"]>) {
				if (args[1] === 2) {
					marker.resolve();
				}
				if (args[1] > 2 && args[2] === undefined) {
					scans++;
					if (scans === 1) {
						firstPage.resolve();
						await releasePage.promise;
					} else {
						secondScan.resolve();
					}
				}
				return super.scanEntries(...args);
			}
		}
		const storage = new FencedStorage();
		const { harness } = await openTasks(storage, []);
		const root = await harness.root(context);
		const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		await root.commit(async (tx) => {
			for (let i = 0; i < 300; i++) {
				await tx.appendEntry(root.id, { kind: "note" });
			}
		}, context);

		const held = storage.holdCommits();
		const commit = other.commit((tx) => tx.appendEntry(other.id, { kind: "unrelated" }), context);
		await held.entered;
		const first = root.context(context);
		const second = root.context(context);
		const reads = Promise.all([first, second]);
		reads.catch(() => {});
		const afterBounds = root.entries({}, 2, undefined, context);
		try {
			// This storage call following both captures reached the line, but its delivery is still fenced by `commit`.
			await marker.promise;
			expect(scans).toBe(0);
			const closing = harness.close(context);
			held.release();
			await Promise.race([Promise.all([firstPage.promise, secondScan.promise]), reads]);
			expect(await settled(closing)).toBe(false);
			releasePage.resolve();
			expect((await reads).map(({ entries }) => entries.length)).toEqual([300, 300]);
			await closing;
		} finally {
			held.release();
			releasePage.resolve();
			await Promise.allSettled([reads, afterBounds, commit, harness.close(context)]);
		}
	});

	it.each([false, true])("hands off usage before its per-document reads (close: %s)", async (seal) => {
		const events: string[] = [];
		class UsageStorage extends ControlledStorage {
			override findDocument(...args: Parameters<ControlledStorage["findDocument"]>) {
				if (args[0].kind === UsageDoc.definition.kind) {
					events.push("usage");
				}
				return super.findDocument(...args);
			}
			override task(...args: Parameters<ControlledStorage["task"]>) {
				events.push("task");
				return super.task(...args);
			}
		}
		const storage = new UsageStorage();
		const opened = await openTasks(storage, []);
		await opened.harness.root(context);
		await opened.harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		await opened.harness.close(context);
		const { harness } = await openTasks(storage.reopen(), []);
		events.length = 0;

		const held = storage.holdFindDocument();
		const reading = harness.usage(context);
		reading.catch(() => {});
		try {
			await held.entered;
			const middle = harness.getTask(idFromNumber<TaskId>(1), context);
			const closing = seal ? harness.close(context) : undefined;
			held.release();
			await middle;
			expect(await Promise.allSettled([reading])).toMatchObject(
				seal
					? [{ status: "rejected", reason: { message: "Session is closed" } }]
					: [{ status: "fulfilled", value: { models: {}, tools: {} } }],
			);
			expect(events).toEqual(seal ? ["usage", "task"] : ["usage", "task", "usage"]);
			await closing;
		} finally {
			held.release();
			await Promise.allSettled([reading, harness.close(context)]);
		}
	});

	it.each(["failed", "cancelled"] as const)("preserves %s read errors while close drains a scan", async (mode) => {
		const entered = deferred();
		const release = deferred();
		const error = new Error(mode);
		class InterruptedStorage extends ControlledStorage {
			override async scanEntries(...args: Parameters<ControlledStorage["scanEntries"]>) {
				if (args[1] > 1) {
					entered.resolve();
					await release.promise;
					if (mode === "failed") {
						throw error;
					}
					args[3].abortSignal?.throwIfAborted();
				}
				return super.scanEntries(...args);
			}
		}
		const { harness, reports } = await openTasks(new InterruptedStorage(), []);
		const root = await harness.root(context);
		await root.commit((tx) => tx.appendEntry(root.id, { kind: "note" }), context);
		const controller = new AbortController();
		const read = root.context(withAbortSignal(controller.signal, context));
		const closing = harness.close(context);
		try {
			// If a regression refuses the scan, surface it rather than waiting for a call that never reached Storage.
			await Promise.race([
				entered.promise,
				read.then(() => {
					throw new Error("The read returned before reaching Storage");
				}),
			]);
			if (mode === "cancelled") {
				controller.abort(error);
			}
			release.resolve();
			await expect(read).rejects.toBe(error);
			await closing;
			expect(await harness.closed).toEqual(mode === "failed" ? { kind: "failed", error } : { kind: "closed" });
			expect(reports).toEqual(mode === "failed" ? [error] : []);
		} finally {
			release.resolve();
			await Promise.allSettled([read, closing]);
		}
	});
});
