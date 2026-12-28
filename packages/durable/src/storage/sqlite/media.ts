// Content-addressed SQLite media, with raw chunks small enough for Durable Object bindings and result rows.
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import {
	DEFAULT_MEDIA_GC_GRACE_MS,
	type MediaBlobDescriptor,
	type MediaBlobRef,
	MissingClaimBlobError,
} from "../../media/contract.ts";
import { type BlobChunk, ChunkedMediaStore } from "../../media/store.ts";
import type { SqliteSchema } from "./schema.ts";
import { insertRows, readRows, runForEach } from "./statements.ts";

export const SQLITE_MEDIA_CHUNK_BYTES = 256 * 1024;

type DescriptorRow = Omit<MediaBlobDescriptor, "filename"> & { filename: string | null };

/** Publishes all chunks and their descriptor in the same transaction, including on repair. */
export class SqliteMediaStore extends ChunkedMediaStore {
	protected readonly chunkSize = SQLITE_MEDIA_CHUNK_BYTES;
	readonly #tables: SqliteSchema["tables"];
	readonly #run: <T>(operation: (db: SqliteDatabase) => Promise<T>) => Promise<T>;

	constructor(tables: SqliteSchema["tables"], run: <T>(operation: (db: SqliteDatabase) => Promise<T>) => Promise<T>) {
		super();
		this.#tables = tables;
		this.#run = run;
	}

	protected renew({ ref, createdAt }: MediaBlobDescriptor): Promise<void> {
		return this.#run(async (db) => {
			await db.run(`UPDATE ${this.#tables.mediaBlobs} SET created_at = ? WHERE ref = ?`, createdAt, ref);
		});
	}
	protected publish(descriptor: MediaBlobDescriptor, chunks: AsyncIterable<BlobChunk>): Promise<void> {
		const { mediaBlobs, mediaBlobChunks } = this.#tables;
		const { ref, sha256, size, mimeType, filename, createdAt } = descriptor;
		// An external reader may use this very database (another prefix on the same Durable Object).
		// Pulling a chunk inside the transaction would deadlock its queue. Stage under a non-blob key.
		const staging = `stage:${crypto.randomUUID()}`;
		return this.#run(async (db) => {
			try {
				let index = 0;
				for await (const chunk of chunks) {
					await db.run(
						`INSERT INTO ${mediaBlobChunks} (ref, chunk_index, bytes, sha256) VALUES (?, ?, ?, ?)`,
						staging,
						index++,
						chunk.bytes,
						chunk.sha256,
					);
				}
				await db.transaction(async (tx) => {
					await tx.run(`DELETE FROM ${mediaBlobChunks} WHERE ref = ?`, ref);
					const moved = await tx.runCounted(`UPDATE ${mediaBlobChunks} SET ref = ? WHERE ref = ?`, ref, staging);
					if (moved !== index) {
						throw new Error("Incomplete media upload");
					}
					await tx.run(
						`INSERT OR REPLACE INTO ${mediaBlobs} (ref, sha256, size, mime_type, filename, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
						ref,
						sha256,
						size,
						mimeType,
						filename ?? null,
						createdAt,
					);
				});
			} catch (error) {
				await db.run(`DELETE FROM ${mediaBlobChunks} WHERE ref = ?`, staging);
				throw error;
			}
		});
	}

	async stat(ref: MediaBlobRef): Promise<MediaBlobDescriptor | undefined> {
		const row = await this.#run((db) =>
			db.get<DescriptorRow>(
				`SELECT ref, sha256, size, mime_type AS mimeType, filename, created_at AS createdAt FROM ${this.#tables.mediaBlobs} WHERE ref = ?`,
				ref,
			),
		);
		if (!row) {
			return undefined;
		}
		const { filename, ...descriptor } = row;
		return filename === null ? descriptor : { ...descriptor, filename };
	}

	protected chunk(ref: MediaBlobRef, index: number): Promise<BlobChunk | undefined> {
		return this.#run((db) =>
			db.get<BlobChunk>(
				`SELECT bytes, sha256 FROM ${this.#tables.mediaBlobChunks} WHERE ref = ? AND chunk_index = ?`,
				ref,
				index,
			),
		);
	}

	protected override chunkCount(ref: MediaBlobRef): Promise<number> {
		return this.#count(this.#tables.mediaBlobChunks, ref);
	}

	claim(refs: readonly MediaBlobRef[], owner: string): Promise<void> {
		const writes = new MediaRefWrites();
		writes.claim(refs, owner);
		return this.#run((db) =>
			db.transaction(async (tx) => {
				const missing = await missingBlobs(tx, this.#tables.mediaBlobs, refs);
				const first = missing.values().next().value;
				if (first !== undefined) {
					throw new MissingClaimBlobError(first);
				}
				await writes.flush(tx, this.#tables.mediaBlobRefs);
			}),
		);
	}

	release(owner: string): Promise<void> {
		return this.#run((db) => db.run(`DELETE FROM ${this.#tables.mediaBlobRefs} WHERE owner = ?`, owner));
	}

	refCount(ref: MediaBlobRef): Promise<number> {
		return this.#count(this.#tables.mediaBlobRefs, ref);
	}

	async #count(table: string, ref: MediaBlobRef): Promise<number> {
		const row = await this.#run((db) =>
			db.get<{ count: number }>(`SELECT count(*) AS count FROM ${table} WHERE ref = ?`, ref),
		);
		return row?.count ?? 0;
	}

	gc({ olderThanMs = DEFAULT_MEDIA_GC_GRACE_MS } = {}): Promise<number> {
		const { mediaBlobs, mediaBlobChunks, mediaBlobRefs } = this.#tables;
		const unclaimed = `created_at <= ? AND ref NOT IN (SELECT value FROM json_each(?))
			AND NOT EXISTS (SELECT 1 FROM ${mediaBlobRefs} WHERE ref = ${mediaBlobs}.ref)`;
		const cutoff = Date.now() - olderThanMs;
		return this.#run((db) =>
			db.transaction(async (tx) => {
				const publishing = JSON.stringify([...this.publishingRefs()]);
				await tx.run(
					`DELETE FROM ${mediaBlobChunks} WHERE ref IN (SELECT ref FROM ${mediaBlobs} WHERE ${unclaimed})`,
					cutoff,
					publishing,
				);
				return tx.runCounted(`DELETE FROM ${mediaBlobs} WHERE ${unclaimed}`, cutoff, publishing);
			}),
		);
	}
}

/** Find missing descriptors in bulk inside the transaction that will publish the claims. */
export async function missingBlobs(
	executor: SqliteExecutor,
	table: string,
	refs: readonly MediaBlobRef[],
): Promise<Set<MediaBlobRef>> {
	const rows = await readRows<{ ref: MediaBlobRef }>(
		executor,
		`SELECT value AS ref FROM json_each(?) AS wanted WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE ref = wanted.value)`,
		refs,
	);
	return new Set(rows.map(({ ref }) => ref));
}

/** Coalesce claims across accepted batches, keeping only claims after each owner's last release. */
export class MediaRefWrites {
	readonly #released = new Set<string>();
	readonly #claims = new Map<string, Set<MediaBlobRef>>();

	claim(refs: readonly MediaBlobRef[], owner: string): void {
		const claims = this.#claims.get(owner) ?? new Set<MediaBlobRef>();
		for (const ref of refs) {
			claims.add(ref);
		}
		this.#claims.set(owner, claims);
	}

	release(owner: string): void {
		this.#released.add(owner);
		this.#claims.delete(owner);
	}

	async flush(tx: SqliteExecutor, table: string): Promise<void> {
		if (this.#released.size === 0 && this.#claims.size === 0) {
			return;
		}
		await runForEach(tx, `DELETE FROM ${table} WHERE owner IN (SELECT value FROM json_each(?))`, [...this.#released]);
		const rows: string[][] = [];
		for (const [owner, refs] of this.#claims) {
			for (const ref of refs) {
				rows.push([owner, ref]);
			}
		}
		await insertRows(tx, table, ["owner", "ref"], rows, "ON CONFLICT(owner, ref) DO NOTHING");
		this.#released.clear();
		this.#claims.clear();
	}
}
