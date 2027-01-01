import { describe, expect, it } from "vitest";
import { CodemodeJournalDoc, CodemodeRunDoc } from "../src/codemode/codemode.ts";
import { readCodemodeStore } from "../src/codemode/index.ts";
import { applyCodemodeStoreWrites, CodemodeStoreValueDoc } from "../src/codemode/store.ts";
import { NestedCallDoc } from "../src/harness/tool.ts";
import { context, createConversation, openTestSession } from "./session-support.ts";

describe("built-in document checkpoint policies", () => {
	it("keeps task-scoped documents as deltas until their task retires", () => {
		const info = { deltasSinceBase: 1000 };
		expect(NestedCallDoc.definition.checkpointWhen({}, [], info)).toBe(false);
		expect(CodemodeRunDoc.definition.checkpointWhen({}, [], info)).toBe(false);
		expect(CodemodeJournalDoc.definition.checkpointWhen({ entries: [] }, [], info)).toBe(false);
	});

	it("checkpoints the codemode store after 64 deltas without changing historical reads or forks", async () => {
		const { session, storage } = openTestSession();
		try {
			const conversationId = await createConversation(session);
			let cutoff = await session.commit(async (tx) => {
				await applyCodemodeStoreWrites(tx, conversationId, { set: { counter: 0 }, delete: [] });
				return (await tx.appendEntry(conversationId, { kind: "test.counter" })).id;
			}, context);
			const { items } = await storage.scanDocuments(
				{
					kind: CodemodeStoreValueDoc.definition.kind,
					scope: { kind: "conversation", conversationId },
					at: "current",
				},
				2,
				undefined,
				context,
			);
			expect(items).toHaveLength(1);
			const record = items.at(0);
			if (record === undefined) {
				throw new Error("Expected codemode store");
			}
			for (let counter = 1; counter <= 64; counter++) {
				const entry = await session.commit(async (tx) => {
					await applyCodemodeStoreWrites(tx, conversationId, { set: { counter }, delete: [] });
					return (await tx.appendEntry(conversationId, { kind: "test.counter" })).id;
				}, context);
				if (counter === 32) {
					cutoff = entry;
				}
			}
			expect((await storage.document(record.id, "current", context))?.deltasSinceBase).toBe(64);
			await session.commit(async (tx) => {
				await applyCodemodeStoreWrites(tx, conversationId, { set: { counter: 65 }, delete: [] });
			}, context);
			expect((await storage.document(record.id, "current", context))?.deltasSinceBase).toBe(0);
			expect(storage.commits.at(-1)).toContainEqual({
				type: "document.change",
				id: record.id,
				content: { kind: "base", version: 1, value: { value: 65 } },
			});
			expect(await readCodemodeStore(session, conversationId, context, cutoff)).toEqual({ counter: 32 });
			const fork = await session.commit(
				(tx) => tx.forkConversation(conversationId, cutoff, { ownership: { kind: "ownerless" } }),
				context,
			);
			expect(await readCodemodeStore(session, fork.id, context)).toEqual({ counter: 32 });
			await session.commit(async (tx) => {
				await applyCodemodeStoreWrites(tx, conversationId, { set: { counter: 66 }, delete: [] });
			}, context);
			expect((await storage.document(record.id, "current", context))?.deltasSinceBase).toBe(1);
		} finally {
			await session.close(context);
		}
	});
});
