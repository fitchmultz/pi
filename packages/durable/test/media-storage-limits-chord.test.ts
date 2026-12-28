// Exercise real Chord transactions and their serialized outbox commits under the link's 1 MiB limit.
import { applyBatch, openStore, type StoreWrite, sqliteBackend } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context, withTelemetry } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";
import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { CorruptMediaError } from "../src/media/store.ts";
import { StoreStorage } from "../src/storage/store/index.ts";
import { commitWrites } from "../src/testing/commit-writes.ts";
import { type EntryId, ROOT_CONVERSATION_ID, type StorageWrite } from "../src/types.ts";

const CHUNK = 128 * 1024;
const info = { mimeType: "application/pdf", filename: "report.pdf" };

function pdf(size: number): Uint8Array {
	const bytes = Uint8Array.from({ length: size }, (_, i) => i % 251);
	bytes.set(new TextEncoder().encode("%PDF-1.7"));
	return bytes;
}

async function open() {
	const db = await openNodeSqliteDatabase(":memory:");
	const store = await openStore(sqliteBackend(db), context, { outbox: true });
	onTestFinished(() => store.close(context));
	const storage = await StoreStorage.open(store, "test", context);
	onTestFinished(() => storage.close(context));
	const { outbox } = store;
	assert.isDefined(outbox);
	return { db, store, storage, media: storage.media, outbox };
}

describe("Chord media", () => {
	it("commits one bounded chunk per request, then its descriptor, and reads only intersecting rows", async () => {
		const { db, store, media, outbox } = await open();
		const bytes = pdf(2 * 1024 * 1024 + 37);
		const series = store.commitSeries.bind(store);
		const frames: Extract<StoreWrite, { kind: "put" }>[] = [];
		const send = vi.spyOn(store, "commitSeries").mockImplementation(async (...args) => {
			const after = store.lastSeq;
			const result = await series(...args);
			const commits = await outbox.read(after, 100, context);
			expect(commits).toHaveLength(1);
			expect(Buffer.byteLength(JSON.stringify({ commits }))).toBeLessThan(1024 * 1024);
			const puts = commits.flatMap((commit) => commit.writes).filter((write) => write.kind === "put");
			expect(puts).toHaveLength(1);
			frames.push(puts[0]);
			return result;
		});
		const descriptor = await media.put(bytes, info);
		expect(frames.pop()?.table).toBe("test:media_blobs");
		expect(frames).toHaveLength(Math.ceil(bytes.length / CHUNK));
		for (const [index, { table, row }] of frames.entries()) {
			expect(table).toBe("test:media_blob_chunks");
			expect(row.chunk_index).toBe(index);
			if (typeof row.data_base64 !== "string") {
				throw new Error("Expected encoded chunk bytes");
			}
			const chunk = Buffer.from(row.data_base64, "base64");
			expect(row.byte_length).toBe(chunk.length);
			expect(chunk.length).toBe(Math.min(CHUNK, bytes.length - index * CHUNK));
		}
		expect(await media.stat(descriptor.ref)).toEqual(descriptor);
		const reads = vi.spyOn(db, "get");
		const offset = 6 * CHUNK - 3;
		expect(await media.read(descriptor.ref, { offset, length: 10 })).toEqual(bytes.slice(offset, offset + 10));
		expect(reads.mock.calls.filter(([sql]) => sql.includes("media_blob_chunks")).map(([, , index]) => index)).toEqual(
			[5, 6],
		);
		send.mockClear();
		expect(await media.put(bytes, info)).toEqual(descriptor);
		expect(send).not.toHaveBeenCalled();
	});

	it("checks the entire touched chunk before serving even a one-byte seek", async () => {
		const { db, media } = await open();
		const bytes = pdf(CHUNK + 11);
		const descriptor = await media.put(bytes, info);
		const { ref } = descriptor;
		const tail = Buffer.from(bytes.subarray(CHUNK));
		tail[10] ^= 1;
		await db.run(
			'UPDATE "test:media_blob_chunks" SET data_base64 = ? WHERE chunk_index = 1',
			tail.toString("base64"),
		);
		expect(await media.stat(ref)).toEqual(descriptor);
		expect(await media.read(ref, { offset: 0, length: 1 })).toEqual(bytes.slice(0, 1));
		await expect(media.readStream(ref, { offset: CHUNK, length: 1 })[Symbol.asyncIterator]().next()).rejects.toThrow(
			CorruptMediaError,
		);
		await media.put(bytes, info);
		expect(await media.read(ref, { offset: CHUNK, length: 1 })).toEqual(bytes.slice(CHUNK, CHUNK + 1));
	});

	it("unpublishes corrupt media before repair, clears stale chunks, and never exposes a failed upload", async () => {
		const { db, media } = await open();
		const bytes = pdf(CHUNK + 11);
		const { ref } = await media.put(bytes, info);
		await media.claim([ref], "entry:1");
		await db.run('UPDATE "test:media_blob_chunks" SET chunk_index = 99 WHERE chunk_index = 0');
		expect(await media.verify(ref)).toEqual({ kind: "corrupt" });
		await db.run(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON "test:media_blob_chunks"
			WHEN NEW.chunk_index = 1 BEGIN SELECT RAISE(ABORT, 'interrupted upload'); END`);
		await expect(media.put(bytes, info)).rejects.toThrow("interrupted upload");
		expect(await media.stat(ref)).toBeUndefined();
		expect(await db.get('SELECT 1 FROM "test:media_blob_chunks"')).toBeUndefined();
		await db.run("DROP TRIGGER interrupt");
		await media.put(bytes, info);
		expect(await media.verify(ref)).toMatchObject({ kind: "present" });
		expect(await media.refCount(ref)).toBe(1);
	});

	it("refuses claims on abandoned chunks and collects them after their grace period", async () => {
		const { store, media, outbox } = await open();
		const series = store.commitSeries.bind(store);
		vi.spyOn(store, "commitSeries").mockImplementationOnce(async (...args) => {
			const result = await series(...args);
			expect(await media.gc({ olderThanMs: 0 })).toBe(0);
			return result;
		});
		const { ref } = await media.put(pdf(CHUNK + 11), info);
		expect(await media.verify(ref)).toMatchObject({ kind: "present" });

		// Replay exactly the state a crash before the descriptor commit would leave on disk.
		const db = await openNodeSqliteDatabase(":memory:");
		const recovered = await openStore(sqliteBackend(db), context);
		onTestFinished(() => recovered.close(context));
		await applyBatch(recovered, await outbox.read(0, store.lastSeq - 1, context), context);
		const storage = await StoreStorage.open(recovered, "test", context);
		onTestFinished(() => storage.close(context));
		const chunks = () => db.get('SELECT count(*) AS n FROM "test:media_blob_chunks"');
		expect(await storage.media.stat(ref)).toBeUndefined();
		expect(await storage.media.gc({ olderThanMs: 60_000 })).toBe(0);
		await expect(storage.media.claim([ref], "entry:1")).rejects.toThrow(`Cannot claim missing media blob ${ref}`);
		expect(await storage.media.gc()).toBe(0);
		expect(await chunks()).toEqual({ n: 2 });
		expect(await storage.media.gc({ olderThanMs: 0 })).toBe(1);
		expect(await storage.media.refCount(ref)).toBe(0);
		expect(await chunks()).toEqual({ n: 0 });
	});

	it("checks all claimed descriptors together, adding only the owner write for another blob", async () => {
		const { storage, media } = await open();
		const first = await media.put(pdf(40), info);
		const second = await media.put(pdf(41), info);
		const telemetry = new InMemoryTelemetryContext();
		const span = await telemetry.startSpan({ name: "claims" }, (each) => each);
		const metered = withTelemetry(span, context);
		const statements = () =>
			telemetry
				.getMetrics()
				.filter(({ name }) => name === "chord.store.statements")
				.reduce((total, { value }) => total + value, 0);
		await commitWrites(storage, [{ type: "media.claim", refs: [first.ref], owner: "one" }], metered);
		const single = statements();
		await commitWrites(storage, [{ type: "media.claim", refs: [first.ref, second.ref], owner: "two" }], metered);
		expect(statements() - single).toBe(single + 1);
	});

	it("transfers claims in the entry commit, rolls back refused transfers, and collects only released blobs", async () => {
		const { db, storage, media } = await open();
		const { ref } = await media.put(pdf(40), info);
		const id = await storage.mintId<EntryId>();
		const entry: StorageWrite = { type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "m" } };
		const owner = `entry:${id}`;
		await media.claim([ref], "inbox:1");
		await commitWrites(
			storage,
			[entry, { type: "media.release", owner: "inbox:1" }, { type: "media.claim", refs: [ref], owner }],
			context,
		);
		expect(await media.refCount(ref)).toBe(1);
		await expect(commitWrites(storage, [{ type: "media.release", owner }, entry], context)).rejects.toThrow(
			"already belongs",
		);
		expect(await media.gc({ olderThanMs: 0 })).toBe(0);
		await media.release(owner);
		expect(await media.gc({ olderThanMs: 0 })).toBe(1);
		expect(await media.stat(ref)).toBeUndefined();
		expect(await db.get('SELECT 1 FROM "test:media_blob_chunks"')).toBeUndefined();
	});
});
