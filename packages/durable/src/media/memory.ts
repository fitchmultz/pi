// Detached binary records, with claims applied synchronously by MemoryStorage's commit.
import type { StorageWrite } from "../types.ts";
import {
	DEFAULT_MEDIA_GC_GRACE_MS,
	type MediaBlobDescriptor,
	type MediaBlobRef,
	MissingClaimBlobError,
} from "./contract.ts";
import { type BlobChunk, ChunkedMediaStore } from "./store.ts";

export class MemoryMediaStore extends ChunkedMediaStore {
	protected readonly chunkSize = 256 * 1024;
	readonly #blobs = new Map<MediaBlobRef, { descriptor: MediaBlobDescriptor; chunks: BlobChunk[] }>();
	readonly #owners = new Map<string, Set<MediaBlobRef>>();

	protected async renew(descriptor: MediaBlobDescriptor): Promise<void> {
		const blob = this.#blobs.get(descriptor.ref);
		if (blob) {
			blob.descriptor = { ...descriptor };
		}
	}
	protected async publish(descriptor: MediaBlobDescriptor, stream: AsyncIterable<BlobChunk>): Promise<void> {
		const chunks: BlobChunk[] = [];
		for await (const chunk of stream) {
			chunks.push(chunk);
		}
		this.#blobs.set(descriptor.ref, { descriptor: { ...descriptor }, chunks });
	}
	protected async chunk(ref: MediaBlobRef, index: number): Promise<BlobChunk | undefined> {
		const chunk = this.#blobs.get(ref)?.chunks[index];
		return chunk && { bytes: chunk.bytes.slice(), sha256: chunk.sha256 };
	}
	async stat(ref: MediaBlobRef): Promise<MediaBlobDescriptor | undefined> {
		const blob = this.#blobs.get(ref);
		return blob ? { ...blob.descriptor } : undefined;
	}
	checkClaim(refs: readonly MediaBlobRef[]): void {
		for (const ref of refs) {
			if (!this.#blobs.has(ref)) {
				throw new MissingClaimBlobError(ref);
			}
		}
	}
	apply(write: Extract<StorageWrite, { type: "media.claim" | "media.release" }>): void {
		if (write.type === "media.release") {
			this.#owners.delete(write.owner);
		} else {
			const refs = this.#owners.get(write.owner) ?? new Set<MediaBlobRef>();
			for (const ref of write.refs) {
				refs.add(ref);
			}
			this.#owners.set(write.owner, refs);
		}
	}
	async claim(refs: readonly MediaBlobRef[], owner: string): Promise<void> {
		this.checkClaim(refs);
		this.apply({ type: "media.claim", refs, owner });
	}
	async release(owner: string): Promise<void> {
		this.apply({ type: "media.release", owner });
	}
	async refCount(ref: MediaBlobRef): Promise<number> {
		let count = 0;
		for (const refs of this.#owners.values()) {
			if (refs.has(ref)) {
				count++;
			}
		}
		return count;
	}
	async gc(options?: { olderThanMs?: number }): Promise<number> {
		const cutoff = Date.now() - (options?.olderThanMs ?? DEFAULT_MEDIA_GC_GRACE_MS);
		const claimed = new Set<MediaBlobRef>();
		for (const refs of this.#owners.values()) {
			for (const ref of refs) {
				claimed.add(ref);
			}
		}
		let count = 0;
		for (const [ref, { descriptor }] of this.#blobs) {
			if (descriptor.createdAt <= cutoff && !claimed.has(ref) && !this.isPublishing(ref)) {
				this.#blobs.delete(ref);
				count++;
			}
		}
		return count;
	}
}
