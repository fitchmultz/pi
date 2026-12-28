// Chord media: chunks are individual outbox commits; only the final descriptor makes them readable.
import type { ChordStore, OwnerTable, SeriesCommit, StagedWrite, Step, WhereNode } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { toError } from "../../env/index.ts";
import {
	DEFAULT_MEDIA_GC_GRACE_MS,
	type MediaBlobDescriptor,
	type MediaBlobRef,
	MissingClaimBlobError,
} from "../../media/contract.ts";
import { type BlobChunk, ChunkedMediaStore, CorruptMediaError } from "../../media/store.ts";
import { fromBase64, toBase64 } from "../../tools/image-processor.ts";

export type MediaTables = {
	readonly mediaBlobs: OwnerTable;
	readonly mediaBlobChunks: OwnerTable;
	readonly mediaBlobRefs: OwnerTable;
};

type DescriptorRow = { sha256: string; size: number; mime_type: string; filename: string; created_at: number };
type ChunkRow = { data_base64: string; byte_length: number; sha256: string };
type StorageCall = <T>(run: () => Promise<T>) => Promise<T>;

// 174,764 base64 characters leave room for the commit envelope under Chord's 1 MiB link limit.
const CHORD_MEDIA_CHUNK_BYTES = 128 * 1024;
// One parameter per ref in each delete: https://developers.cloudflare.com/durable-objects/platform/limits/
const GC_PAGE = 100;

/** Storage calls hold the table claims through the entire publication, including the gaps between commits. */
export class StoreMedia extends ChunkedMediaStore {
	protected readonly chunkSize = CHORD_MEDIA_CHUNK_BYTES;
	readonly #store: ChordStore;
	readonly #tables: MediaTables;
	readonly #call: StorageCall;

	constructor(store: ChordStore, tables: MediaTables, call: StorageCall) {
		super();
		this.#store = store;
		this.#tables = tables;
		this.#call = call;
	}

	protected renew(descriptor: MediaBlobDescriptor): Promise<void> {
		return this.#call(() => this.#commit([this.#descriptor(descriptor)]));
	}

	#descriptor({ ref, sha256, size, mimeType, filename, createdAt }: MediaBlobDescriptor): StagedWrite {
		return put(this.#tables.mediaBlobs, {
			ref,
			sha256,
			size,
			mime_type: mimeType,
			filename: filename ?? "",
			created_at: createdAt,
		});
	}

	protected publish(descriptor: MediaBlobDescriptor, chunks: AsyncIterable<BlobChunk>): Promise<void> {
		return this.#call(async () => {
			const { mediaBlobs, mediaBlobChunks } = this.#tables;
			const { ref, createdAt } = descriptor;
			const publish = this.#descriptor(descriptor);
			// Remove a corrupt descriptor and any stale tail in the first chunk's transaction, retaining its claims.
			const where: WhereNode = { eq: ["ref", ref] };
			let writes = [remove(mediaBlobs, where), remove(mediaBlobChunks, where)];
			let index = 0;
			try {
				for await (const { bytes, sha256 } of chunks) {
					writes.push(
						put(mediaBlobChunks, {
							ref,
							chunk_index: index,
							sha256,
							data_base64: toBase64(bytes),
							byte_length: bytes.length,
							created_at: createdAt,
						}),
					);
					await this.#commit(writes);
					writes = [];
					index++;
				}
			} catch (error) {
				if (index > 0) {
					await this.#commit([remove(mediaBlobChunks, where)]);
				}
				throw error;
			}
			// Publish only once the verified stream has ended and all its chunks have committed.
			writes.push(publish);
			await this.#commit(writes);
		});
	}

	async stat(ref: MediaBlobRef): Promise<MediaBlobDescriptor | undefined> {
		const row = await this.#call(() =>
			this.#store.read((db) => db.get<DescriptorRow>(this.#tables.mediaBlobs.sql.get, ref), BACKGROUND_CONTEXT),
		);
		if (!row) {
			return undefined;
		}
		return {
			ref,
			sha256: row.sha256,
			size: row.size,
			mimeType: row.mime_type,
			createdAt: row.created_at,
			...(row.filename === "" ? {} : { filename: row.filename }),
		};
	}

	protected async chunk(ref: MediaBlobRef, index: number): Promise<BlobChunk | undefined> {
		const row = await this.#call(() =>
			this.#store.read(
				(db) => db.get<ChunkRow>(this.#tables.mediaBlobChunks.sql.get, ref, index),
				BACKGROUND_CONTEXT,
			),
		);
		if (!row) {
			return undefined;
		}
		// Decode outside the store guard: corrupt base64 is a bad blob, not a failed database.
		let bytes: Uint8Array;
		try {
			bytes = fromBase64(row.data_base64);
		} catch {
			throw new CorruptMediaError(ref);
		}
		if (bytes.length !== row.byte_length) {
			throw new CorruptMediaError(ref);
		}
		return { bytes, sha256: row.sha256 };
	}

	protected override chunkCount(ref: MediaBlobRef): Promise<number> {
		return this.#count(this.#tables.mediaBlobChunks, ref);
	}

	claim(refs: readonly MediaBlobRef[], owner: string): Promise<void> {
		return this.#call(() =>
			this.#commit(mediaClaims(this.#tables.mediaBlobRefs, refs, owner), (step) =>
				checkMediaClaims(step, this.#tables.mediaBlobs, refs),
			),
		);
	}

	release(owner: string): Promise<void> {
		return this.#call(() => this.#commit([mediaRelease(this.#tables.mediaBlobRefs, owner)]));
	}

	refCount(ref: MediaBlobRef): Promise<number> {
		return this.#count(this.#tables.mediaBlobRefs, ref);
	}

	gc({ olderThanMs = DEFAULT_MEDIA_GC_GRACE_MS } = {}): Promise<number> {
		return this.#call(async () => {
			const { mediaBlobs, mediaBlobChunks, mediaBlobRefs } = this.#tables;
			const cutoff = Date.now() - olderThanMs;
			// A crash can leave a prefix of chunks without a descriptor. All rows of one upload share its timestamp.
			const candidates = `SELECT ref FROM "${mediaBlobs.sql.table}" b WHERE ref > ? AND created_at <= ?
				AND NOT EXISTS (SELECT 1 FROM "${mediaBlobRefs.sql.table}" r WHERE r.ref = b.ref)
				UNION
				SELECT ref FROM "${mediaBlobChunks.sql.table}" c WHERE ref > ? AND created_at <= ?
				AND NOT EXISTS (SELECT 1 FROM "${mediaBlobs.sql.table}" b WHERE b.ref = c.ref)
				ORDER BY ref LIMIT ${GC_PAGE}`;
			let after = "";
			let deleted = 0;
			while (true) {
				// Decide inside the same transaction as both deletes, so no claim can slip in between.
				const writes: StagedWrite[] = [];
				let count = 0;
				await this.#commit(writes, async (step) => {
					const rows = await step.all<{ ref: MediaBlobRef }>(candidates, after, cutoff, after, cutoff);
					count = rows.length;
					if (count === 0) {
						return;
					}
					after = rows[count - 1].ref;
					const refs = rows.map((row) => row.ref).filter((ref) => !this.isPublishing(ref));
					if (refs.length === 0) {
						return;
					}
					const where: WhereNode = { inArray: ["ref", refs] };
					writes.push(remove(mediaBlobChunks, where), remove(mediaBlobs, where));
					deleted += refs.length;
				});
				if (count < GC_PAGE) {
					return deleted;
				}
			}
		});
	}

	async #count(table: OwnerTable, ref: MediaBlobRef): Promise<number> {
		const { sql, params } = table.sql.count({ eq: ["ref", ref] });
		const row = await this.#call(() =>
			this.#store.read((db) => db.get<{ count: number }>(sql, ...params), BACKGROUND_CONTEXT),
		);
		return row?.count ?? 0;
	}

	async #commit(writes: StagedWrite[], check: SeriesCommit["check"] = () => Promise.resolve()): Promise<void> {
		const result = await this.#store.commitSeries([{ writes, check }], () => undefined, BACKGROUND_CONTEXT);
		if (result.kind === "refused") {
			throw toError(result.refused);
		}
	}
}

/** Check the descriptors in the same step that writes ownership, before any rows change. */
export async function checkMediaClaims(step: Step, table: OwnerTable, refs: Iterable<MediaBlobRef>): Promise<void> {
	const claimed = [...refs];
	if (claimed.length === 0) {
		return;
	}
	const missing = await step.all<{ ref: MediaBlobRef }>(
		`SELECT value AS ref FROM json_each(?) AS wanted
		 WHERE NOT EXISTS (SELECT 1 FROM "${table.sql.table}" WHERE ref = wanted.value) LIMIT 1`,
		JSON.stringify(claimed),
	);
	if (missing.length > 0) {
		throw new MissingClaimBlobError(missing[0].ref);
	}
}

/** A standalone claim and a Durable record commit stage the same idempotent owner/ref rows. */
export function mediaClaims(table: OwnerTable, refs: readonly MediaBlobRef[], owner: string): StagedWrite[] {
	return refs.map((ref) => put(table, { owner, ref }));
}

/** Release every claim of one owner without reading its rows into the client. */
export function mediaRelease(table: OwnerTable, owner: string): StagedWrite {
	return remove(table, { eq: ["owner", owner] });
}

function put(table: OwnerTable, row: object): StagedWrite {
	const encoded = table.encode(row);
	return { order: "write", apply: async (step) => [await table.put(step, encoded)] };
}

/** Record the predicate and affected count, so a replica can replay even a multi-chunk delete in one statement. */
function remove(table: OwnerTable, where: WhereNode): StagedWrite {
	const { sql, params } = table.sql.deleteWhere(where);
	return {
		order: "write",
		apply: async (step) => {
			const count = await step.runCounted(sql, ...params);
			step.rows += count;
			return [{ kind: "deleteWhere", table: table.sql.table, where, count }];
		},
	};
}
