import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import { MAX_STORE_TOTAL_CHARS } from "@earendil-works/pi-codemode/store-limits";
import {
	AssistantEntry,
	InboxDoc,
	LiveDoc,
	StorageCapacityError,
	type SubmissionDraft,
} from "@earendil-works/pi-durable";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { describe, expect, it } from "vitest";
import { applyCodemodeStoreWrites, readCodemodeStore } from "../src/codemode/store.ts";
import { admitSubmission } from "../src/harness/submissions.ts";
import { appendToolResult } from "../src/harness/tool.ts";
import { openDurableObjectSqliteStorage } from "../src/storage/sqlite/cloudflare.ts";
import {
	applySqliteMigrationsForSchema,
	createSqliteMigrations,
	CURRENT_SQLITE_SCHEMA_VERSION,
} from "../src/storage/sqlite/migrations.ts";
import { createSqliteSchema } from "../src/storage/sqlite/schema.ts";
import { toBase64 } from "../src/tools/image-processor.ts";
import type { TestSession } from "./worker.ts";

const context = BACKGROUND_CONTEXT;
const fresh = () => env.SESSIONS.get(env.SESSIONS.newUniqueId());

let suite = 0;
registerStorageConformance({ describe, expect, it }, "SqliteStorage on Durable Object SQLite in workerd", (use) =>
	runInDurableObject(fresh(), async (_instance, state) => {
		// Tables of their own, next to the ones the object's Harness opened.
		await use(await openDurableObjectSqliteStorage(state.storage, { prefix: `conformance${suite++}_` }));
	}),
);

describe("Durable Object SQLite admission", () => {
	it.each(["input", "write"] as const)(
		"catches an oversized idle %s inside a commit without staging Native effects",
		async (type) => {
			await runInDurableObject(fresh(), async (instance: TestSession, state) => {
				const root = await instance.root();
				const database = new DurableObjectSqliteDatabase(state.storage);
				// This input-only row fits pinned workerd; its complete Native entry exceeds the real SQLite limit.
				const content = "x".repeat(8 * 1024 * 1024 - (type === "input" ? 64 : 0));
				await database.exec("CREATE TABLE input_only (record TEXT NOT NULL)");
				await database.run("INSERT INTO input_only VALUES (?)", JSON.stringify(content));
				expect(await database.get("SELECT length(record) AS length FROM input_only")).toEqual({
					length: content.length + 2,
				});
				await database.exec("DROP TABLE input_only");

				const draft: SubmissionDraft =
					type === "input"
						? { type, content, requestId: "oversized" }
						: { type, entry: { kind: "test.write", head: "self", data: content }, requestId: "oversized" };
				const diagnostic = await root.commit(async (tx) => {
					try {
						await admitSubmission(tx, root.id, draft, instance.now(), {
							steeringMode: "one-at-a-time",
							followUpMode: "one-at-a-time",
						});
					} catch (error) {
						if (!(error instanceof StorageCapacityError)) throw error;
						return tx.appendEntry(root.id, { kind: "test.correction-required" });
					}
					throw new Error("Expected capacity refusal before Native admission");
				}, context);

				expect((await root.entries({}, 10, undefined, context)).items).toEqual([diagnostic]);
				expect(await root.commit((tx) => tx.submissionByRequest(root.id, "oversized"), context)).toBeUndefined();
				expect((await root.commit((tx) => tx.scanTasks({ conversationId: root.id }, 10), context)).items).toEqual(
					[],
				);
				expect(await instance.harness.snapshot(LiveDoc, root.id, context)).toEqual({});
				expect(await instance.harness.snapshot(InboxDoc, root.id, context)).toEqual({ items: [] });

				instance.script(["accepted"]);
				const valid = await root.submit({ type: "input", content: "valid", requestId: "valid" }, context);
				const settled = await valid.wait(context);
				if (settled.type !== "input" || settled.status !== "done") throw new Error(`Unexpected ${settled.status}`);
				const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
				expect(answer?.model?.[0]?.content).toEqual([{ type: "text", text: "accepted" }]);
			});
		},
	);
});

describe("Durable Object SQLite schema", () => {
	it("stores a tool attachment larger than one real SQLite row and keeps accepting commits", async () => {
		await runInDurableObject(fresh(), async (instance: TestSession) => {
			const root = await instance.root();
			const bytes = new Uint8Array(3 * 1024 * 1024);
			bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
			const entry = await root.commit(
				(tx) =>
					appendToolResult(
						tx,
						root.id,
						{ type: "toolCall", id: "file", name: "read", arguments: {} },
						{
							output: [
								{
									type: "document",
									filename: "result.pdf",
									mimeType: "application/pdf",
									data: toBase64(bytes),
								},
							],
						},
						{ timestamp: instance.now() },
					),
				context,
			);
			const message = entry.model?.[0];
			if (message?.role !== "toolResult") throw new Error("Expected tool result");
			const part = message.content[0];
			if (part?.type !== "document" || !("blobRef" in part)) throw new Error("Expected external document");
			expect((await instance.harness.media.verify(part.blobRef)).kind).toBe("present");
			expect(await instance.harness.media.refCount(part.blobRef)).toBe(1);
			const next = await root.commit((tx) => tx.appendEntry(root.id, { kind: "test.next" }), context);
			expect(next.id).toBeGreaterThan(entry.id);
		});
	});
	it("migrates a version 1 schema to admit sleeping tasks and plain kinds, keeping tasks and indexes", async () => {
		await runInDurableObject(fresh(), async (_instance, state) => {
			const database = new DurableObjectSqliteDatabase(state.storage);
			const schema = createSqliteSchema("legacy_");
			const tasks = schema.tables.tasks;
			const insert = (id: number, status: string) =>
				database.run(
					`INSERT INTO ${tasks} (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, 1, '"test"', ?, 0, 0, '{}')`,
					id,
					status,
				);
			// A database written by a version that knew schema version 1 only.
			await applySqliteMigrationsForSchema(database, schema, createSqliteMigrations(schema).slice(0, 1));
			await insert(5, "waiting");
			await expect(insert(6, "sleeping")).rejects.toThrow();

			await openDurableObjectSqliteStorage(state.storage, { prefix: "legacy_" });
			expect(await database.get(`SELECT version FROM ${schema.tables.durableSchema}`)).toEqual({
				version: CURRENT_SQLITE_SCHEMA_VERSION,
			});
			expect(await database.get(`SELECT kind, status FROM ${tasks} WHERE id = 5`)).toEqual({
				kind: "test",
				status: "waiting",
			});
			await insert(6, "sleeping");
			const indexes = await database.all<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name`,
				tasks,
			);
			expect(indexes.map(({ name }) => name)).toEqual([
				schema.indexes.tasksByAbortRequested,
				schema.indexes.tasksByBackground,
				schema.indexes.tasksByConversation,
				schema.indexes.tasksByKind,
				schema.indexes.tasksByStatus,
			]);
		});
	});
});

describe("Durable Object SQLite driver in workerd", () => {
	it("stores and deletes a maximum-budget key without exceeding the SQLite row limit", async () => {
		await runInDurableObject(fresh(), async (instance: TestSession) => {
			const root = await instance.root();
			const key = "\0".repeat(MAX_STORE_TOTAL_CHARS - 1);
			await root.commit(
				(tx) => applyCodemodeStoreWrites(tx, root.id, { set: { [key]: 1 }, delete: [] }),
				context,
			);
			expect((await readCodemodeStore(instance.harness, root.id, context))[key]).toBe(1);
			await root.commit(
				(tx) => applyCodemodeStoreWrites(tx, root.id, { set: {}, delete: [key] }),
				context,
			);
			expect(Object.keys(await readCodemodeStore(instance.harness, root.id, context))).toHaveLength(0);
		});
	});

	it("reads the Codemode store's revisions at the selected snapshot via the native cursor", async () => {
		await runInDurableObject(fresh(), async (instance: TestSession) => {
			const root = await instance.root();
			await root.commit(
				(tx) => applyCodemodeStoreWrites(tx, root.id, { set: { updated: 1, deleted: 2 }, delete: [] }),
				context,
			);
			const cutoff = await root.commit(async (tx) => {
				await applyCodemodeStoreWrites(tx, root.id, { set: { updated: 3 }, delete: [] });
				return (await tx.appendEntry(root.id, { kind: "test.store-cutoff" })).id;
			}, context);
			await root.commit(
				(tx) => applyCodemodeStoreWrites(tx, root.id, { set: { updated: 4, new: 5 }, delete: ["deleted"] }),
				context,
			);
			expect(await readCodemodeStore(instance.harness, root.id, context, cutoff)).toEqual({ updated: 3, deleted: 2 });
			expect(await readCodemodeStore(instance.harness, root.id, context)).toEqual({ updated: 4, new: 5 });
		});
	});

	// The cursor's `rowsWritten` counts index writes too (3 for this insert, 20 for the bulk update); `runCounted` must not.
	it("reports the rows a statement changed, without index writes", async () => {
		await runInDurableObject(fresh(), async (_instance, state) => {
			const database = new DurableObjectSqliteDatabase(state.storage);
			await database.exec("CREATE TABLE probe (id TEXT PRIMARY KEY, path TEXT NOT NULL, n INTEGER NOT NULL) STRICT, WITHOUT ROWID");
			await database.exec("CREATE INDEX probe_path ON probe (path, id)");
			await database.exec("CREATE INDEX probe_n ON probe (n, id)");
			for (let i = 0; i < 10; i++) await database.run("INSERT INTO probe VALUES (?, ?, ?)", `k${i}`, `a/${i}`, i);
			// Outside the bulk statements' range below.
			expect(await database.runCounted("INSERT INTO probe VALUES (?, ?, ?)", "x", "b/x", 99)).toBe(1);
			expect(await database.runCounted("UPDATE probe SET n = 0 WHERE id = ?", "absent")).toBe(0);
			expect(
				await database.runCounted("UPDATE probe SET path = 'c/' || substr(path, 3) WHERE path >= 'a/' AND path < 'a0'"),
			).toBe(10);
			expect(await database.runCounted("DELETE FROM probe WHERE path >= 'c/' AND path < 'c0'")).toBe(10);
		});
	});
});
