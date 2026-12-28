/// <reference lib="dom" />

import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { IDBKeyRange as FakeIDBKeyRange, IDBObjectStore as FakeIDBObjectStore, IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { durableObjectStorage } from "../../chord/test/sqlite/helpers.ts";
import { CorruptMediaError } from "../src/media/store.ts";
import { IndexedDbStorage } from "../src/storage/indexeddb.ts";
import { DurableObjectSqliteDatabase, openDurableObjectSqliteStorage } from "../src/storage/sqlite/cloudflare.ts";
import { applySqliteMigrations, SQLITE_MIGRATIONS } from "../src/storage/sqlite/migrations.ts";
import { commitWrites } from "../src/testing/commit-writes.ts";
import { type EntryId, ROOT_CONVERSATION_ID, type Storage } from "../src/types.ts";

const chunk = 256 * 1024;
const info = { mimeType: "application/pdf", filename: "report.pdf" };

function pdf(size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
	for (let i = chunk; i < size; i += chunk) {
		bytes[i] = i / chunk;
	}
	return bytes;
}

async function checkClaims(storage: Storage): Promise<void> {
	const { media } = storage;
	const { ref } = await media.put(pdf(50), info);
	const second = await media.put(pdf(51), info);
	const owner = "inbox:1";
	await media.claim([ref], owner);
	await media.claim([second.ref], owner);
	expect(await media.refCount(ref)).toBe(1);
	expect(await media.refCount(second.ref)).toBe(1);
	const commit = await storage.commit(
		[
			[{ type: "media.claim", refs: [second.ref], owner }],
			[
				{ type: "media.release", owner },
				{ type: "media.claim", refs: [ref, ref], owner },
				{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
			],
			[
				{ type: "media.release", owner },
				{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
			],
		],
		() => {},
		context,
	);
	expect(commit).toMatchObject({ kind: "refused", stored: 2 });
	expect(await media.refCount(ref)).toBe(1);
	expect(await media.refCount(second.ref)).toBe(0);
	expect(await media.gc({ olderThanMs: 0 })).toBe(1);
	expect(await media.verify(second.ref)).toEqual({ kind: "missing" });
	await commitWrites(storage, [{ type: "media.release", owner }], context);
	expect(await media.gc({ olderThanMs: 0 })).toBe(1);
}

describe("SQLite media", () => {
	it("upgrades v3 and recovers interrupted uploads without changing committed chunks", async () => {
		const sqlite = new DatabaseSync(":memory:");
		const host = durableObjectStorage(sqlite);
		await applySqliteMigrations(new DurableObjectSqliteDatabase(host), SQLITE_MIGRATIONS.slice(0, 3));
		sqlite
			.prepare("INSERT INTO conversations (id, record) VALUES (?, ?)")
			.run(ROOT_CONVERSATION_ID, JSON.stringify({ id: ROOT_CONVERSATION_ID }));
		const storage = await openDurableObjectSqliteStorage(host);
		const descriptor = await storage.media.put(pdf(100), info);
		await storage.close(context);
		sqlite.exec("INSERT INTO media_blob_chunks VALUES ('stage:incomplete', 0, zeroblob(100), 'incomplete')");
		const reopened = await openDurableObjectSqliteStorage(host);
		try {
			expect(await reopened.conversation(ROOT_CONVERSATION_ID, context)).toEqual({ id: ROOT_CONVERSATION_ID });
			expect(await reopened.media.verify(descriptor.ref)).toEqual({ kind: "present", descriptor });
			expect(sqlite.prepare("SELECT count(*) AS n FROM media_blob_chunks").get()).toEqual({ n: 1 });
		} finally {
			await reopened.close(context);
			sqlite.close();
		}
	});

	it("bounds Durable Object bindings and reads only the intersecting BLOBs", async () => {
		const sqlite = new DatabaseSync(":memory:");
		const host = durableObjectStorage(sqlite);
		const exec = host.sql.exec.bind(host.sql);
		const selected: number[] = [];
		const inserted: number[] = [];
		vi.spyOn(host.sql, "exec").mockImplementation((sql, ...bindings) => {
			for (const binding of bindings) {
				if (binding instanceof ArrayBuffer) {
					inserted.push(binding.byteLength);
				}
				if (
					(binding instanceof ArrayBuffer && binding.byteLength > 2 ** 21) ||
					(typeof binding === "string" && binding.length > 2 ** 21)
				) {
					throw new Error("string or blob too big: SQLITE_TOOBIG");
				}
			}
			if (sql.startsWith("SELECT bytes, sha256 FROM pi_media_blob_chunks")) {
				selected.push(Number(bindings[1]));
			}
			return exec(sql, ...bindings);
		});
		const storage = await openDurableObjectSqliteStorage(host, { prefix: "pi_" });
		try {
			// Node-compatible readers may return Buffer slices backed by the whole file.
			const bytes = Buffer.from(pdf(9 * chunk + 17));
			const descriptor = await storage.media.putReader(
				{
					size: bytes.length,
					read: async (offset, length) => {
						expect(length).toBeLessThanOrEqual(chunk);
						return bytes.subarray(offset, offset + length);
					},
				},
				bytes.length,
				info,
			);
			expect(inserted).toEqual([...Array<number>(9).fill(chunk), 17]);
			const offset = 6 * chunk - 4;
			expect(await storage.media.read(descriptor.ref, { offset, length: 8 })).toEqual(
				new Uint8Array(bytes.subarray(offset, offset + 8)),
			);
			expect(selected).toEqual([5, 6]);
			expect(await storage.media.verify(descriptor.ref)).toEqual({ kind: "present", descriptor });
			expect(
				await storage.checkAdmission([{ type: "media.claim", refs: [descriptor.ref], owner: "inbox:1" }], context),
			).toBe(true);
			expect(await storage.media.refCount(descriptor.ref)).toBe(0);
			const id = await storage.mintId<EntryId>();
			expect(
				await storage.checkAdmission(
					[
						{
							type: "entry",
							value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "text", data: "x".repeat(bytes.length) },
						},
					],
					context,
				),
			).toBe(false);
		} finally {
			await storage.close(context);
			sqlite.close();
		}
	});

	it("rolls failed repairs back and copies between prefixes sharing one operation queue", async () => {
		const sqlite = new DatabaseSync(":memory:");
		const host = durableObjectStorage(sqlite);
		const source = await openDurableObjectSqliteStorage(host);
		const target = await openDurableObjectSqliteStorage(host, { prefix: "copy_" });
		try {
			const bytes = pdf(chunk + 1);
			const { ref } = await source.media.put(bytes, info);
			sqlite.exec("UPDATE media_blob_chunks SET bytes = zeroblob(1) WHERE chunk_index = 1");
			await expect(source.media.read(ref, { offset: chunk, length: 1 })).rejects.toThrow(CorruptMediaError);
			expect(await source.media.verify(ref)).toEqual({ kind: "corrupt" });
			sqlite.exec(
				"CREATE TRIGGER refuse BEFORE INSERT ON media_blobs BEGIN SELECT RAISE(ABORT, 'descriptor failed'); END",
			);
			await expect(source.media.put(bytes, info)).rejects.toThrow("descriptor failed");
			expect(sqlite.prepare("SELECT count(*) AS n FROM media_blob_chunks").get()).toEqual({ n: 2 });
			expect(await source.media.verify(ref)).toEqual({ kind: "corrupt" });
			sqlite.exec("DROP TRIGGER refuse");
			await source.media.put(bytes, info);
			const descriptor = await source.media.copyTo(ref, target.media, "fork:2");
			expect(await target.media.verify(ref)).toEqual({ kind: "present", descriptor });
			expect(await target.media.refCount(ref)).toBe(1);
		} finally {
			await source.close(context);
			await target.close(context);
			sqlite.close();
		}
	});

	it("flushes only the accepted prefix of claim and release writes", async () => {
		const sqlite = new DatabaseSync(":memory:");
		const storage = await openDurableObjectSqliteStorage(durableObjectStorage(sqlite));
		try {
			await checkClaims(storage);
			expect(sqlite.prepare("SELECT count(*) AS n FROM media_blob_chunks").get()).toEqual({ n: 0 });
		} finally {
			await storage.close(context);
			sqlite.close();
		}
	});
});

function result<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.addEventListener("success", () => resolve(request.result), { once: true });
		request.addEventListener("error", () => reject(request.error ?? new Error("IndexedDB request failed")), {
			once: true,
		});
	});
}

describe("IndexedDB media", () => {
	it("adds the three v2 stores to a v1 database, retaining conversations and ID allocation", async () => {
		const indexedDB = new IDBFactory();
		const request = indexedDB.open("upgrade", 1);
		request.addEventListener("upgradeneeded", () => {
			const db = request.result;
			db.createObjectStore("meta", { keyPath: "key" }).add({ key: "state", nextId: 42, nextSeq: 5 });
			db.createObjectStore("conversations", { keyPath: "id" }).add({
				id: ROOT_CONVERSATION_ID,
				record: { id: ROOT_CONVERSATION_ID },
			});
		});
		(await result(request)).close();
		const storage = await IndexedDbStorage.open("upgrade", { indexedDB });
		const db = await result(indexedDB.open("upgrade"));
		try {
			expect(db.version).toBe(2);
			expect([...db.objectStoreNames]).toEqual(
				expect.arrayContaining(["media_blobs", "media_blob_chunks", "media_blob_refs"]),
			);
			expect(await storage.conversation(ROOT_CONVERSATION_ID, context)).toEqual({ id: ROOT_CONVERSATION_ID });
			expect(await storage.mintId<EntryId>()).toBe(42);
		} finally {
			db.close();
			await storage.close(context);
		}
	});

	it("commits chunks as they arrive and collects a partial upload only after its writer disappears", async () => {
		vi.stubGlobal("IDBKeyRange", FakeIDBKeyRange);
		const indexedDB = new IDBFactory();
		const storage = await IndexedDbStorage.open("interrupted", { indexedDB });
		const db = await result(indexedDB.open("interrupted"));
		const count = (store: string) => result(db.transaction(store).objectStore(store).count());
		try {
			const bytes = pdf(3 * chunk);
			let secondChunkReads = 0;
			let staged: { chunks: number; descriptors: number; collected: number } | undefined;
			const upload = storage.media.putReader(
				{
					size: bytes.length,
					read: async (offset, length) => {
						// The first pass hashes the source. Interrupt the upload as it asks for its next chunk.
						if (offset === chunk && ++secondChunkReads === 2) {
							staged = {
								chunks: await count("media_blob_chunks"),
								descriptors: await count("media_blobs"),
								collected: await storage.media.gc({ olderThanMs: 0 }),
							};
							await storage.close(context);
						}
						return bytes.subarray(offset, offset + length);
					},
				},
				bytes.length,
				info,
			);
			await expect(upload).rejects.toThrow("IndexedDbStorage is closed");
			expect(staged).toEqual({ chunks: 1, descriptors: 0, collected: 0 });
			expect(await count("media_blob_chunks")).toBe(1);
			const reopened = await IndexedDbStorage.open("interrupted", { indexedDB });
			try {
				expect(await reopened.media.gc({ olderThanMs: 60_000 })).toBe(0);
				expect(await reopened.media.gc({ olderThanMs: 0 })).toBe(1);
				expect(await count("media_blob_chunks")).toBe(0);
			} finally {
				await reopened.close(context);
			}
		} finally {
			await storage.close(context);
			db.close();
		}
	});

	it("reclaims an abandoned repair of a claimed blob without losing its owner", async () => {
		vi.stubGlobal("IDBKeyRange", FakeIDBKeyRange);
		const indexedDB = new IDBFactory();
		const storage = await IndexedDbStorage.open("repair", { indexedDB });
		const db = await result(indexedDB.open("repair"));
		const chunkCount = () => result(db.transaction("media_blob_chunks").objectStore("media_blob_chunks").count());
		try {
			const bytes = pdf(chunk + 1);
			const { ref } = await storage.media.put(bytes, info);
			await storage.media.claim([ref], "entry:1");
			await result(
				db.transaction("media_blob_chunks", "readwrite").objectStore("media_blob_chunks").delete([ref, 1]),
			);
			expect(await storage.media.verify(ref)).toEqual({ kind: "corrupt" });
			// Fail publication after the repair has committed both chunks.
			const put = vi.spyOn(FakeIDBObjectStore.prototype, "put").mockImplementationOnce(() => {
				throw new DOMException("Quota exceeded", "QuotaExceededError");
			});
			await expect(storage.media.put(bytes, info)).rejects.toThrow("Quota exceeded");
			put.mockRestore();
			expect(await storage.media.stat(ref)).toBeUndefined();
			expect(await chunkCount()).toBe(2);
			expect(await storage.media.gc({ olderThanMs: 60_000 })).toBe(0);
			expect(await storage.media.gc({ olderThanMs: 0 })).toBe(1);
			expect(await chunkCount()).toBe(0);
			expect(await storage.media.refCount(ref)).toBe(1);
			await storage.media.put(bytes, info);
			expect(await storage.media.gc({ olderThanMs: 0 })).toBe(0);
			expect((await storage.media.verify(ref)).kind).toBe("present");
		} finally {
			db.close();
			await storage.close(context);
		}
	});

	it("keeps delayed reads outside write transactions, reads ranges by key, and repairs corrupt bytes", async () => {
		vi.stubGlobal("IDBKeyRange", FakeIDBKeyRange);
		const indexedDB = new IDBFactory();
		const storage = await IndexedDbStorage.open("media", { indexedDB });
		const db = await result(indexedDB.open("media"));
		try {
			const bytes = pdf(3 * chunk + 1);
			const { ref } = await storage.media.putReader(
				{
					size: bytes.length,
					read: async (offset, length) => {
						await setImmediate();
						return bytes.subarray(offset, offset + length);
					},
				},
				bytes.length,
				info,
			);
			const get = vi.spyOn(FakeIDBObjectStore.prototype, "get");
			expect(await storage.media.read(ref, { offset: 2 * chunk, length: 3 })).toEqual(
				bytes.slice(2 * chunk, 2 * chunk + 3),
			);
			expect(get.mock.calls.filter(([key]) => Array.isArray(key))).toEqual([[[ref, 2]]]);
			get.mockRestore();
			const chunks = db.transaction("media_blob_chunks", "readwrite").objectStore("media_blob_chunks");
			const row: unknown = await result(chunks.get([ref, 2]));
			expect(row).toMatchObject({ ref, index: 2, bytes: bytes.slice(2 * chunk, 3 * chunk).buffer });
			if (typeof row !== "object" || row === null) {
				throw new Error("Missing chunk");
			}
			await result(chunks.put({ ...row, bytes: new ArrayBuffer(chunk) }));
			await expect(storage.media.read(ref, { offset: 2 * chunk, length: 1 })).rejects.toThrow(CorruptMediaError);
			expect(await storage.media.verify(ref)).toEqual({ kind: "corrupt" });
			await storage.media.put(bytes, info);
			expect((await storage.media.verify(ref)).kind).toBe("present");
			const stale = db.transaction("media_blob_chunks", "readwrite").objectStore("media_blob_chunks");
			await result(stale.add({ ref, index: 4, bytes: new ArrayBuffer(1) }));
			expect(await storage.media.verify(ref)).toEqual({ kind: "corrupt" });
			await storage.media.put(bytes, info);
			expect(await result(db.transaction("media_blob_chunks").objectStore("media_blob_chunks").count())).toBe(4);
		} finally {
			db.close();
			await storage.close(context);
		}
	});

	it("commits media references with the accepted records", async () => {
		vi.stubGlobal("IDBKeyRange", FakeIDBKeyRange);
		const indexedDB = new IDBFactory();
		const storage = await IndexedDbStorage.open("claims", { indexedDB });
		const db = await result(indexedDB.open("claims"));
		try {
			await checkClaims(storage);
			expect(await result(db.transaction("media_blob_chunks").objectStore("media_blob_chunks").count())).toBe(0);
		} finally {
			db.close();
			await storage.close(context);
		}
	});
});
