// Shared integrity and range semantics; a backend publishes a descriptor only after consuming the verified stream.
import {
	DEFAULT_MEDIA_GC_GRACE_MS,
	MEDIA_REF,
	type MediaBlobDescriptor,
	type MediaBlobInfo,
	type MediaBlobRef,
	type MediaBlobState,
	type MediaBlobStore,
	type MediaByteReader,
	type MediaRange,
	mediaReader,
	readMediaRange,
} from "./contract.ts";
import { detectMediaMime } from "./mime.ts";
import { mediaHash, sha256Hex } from "./sha256.ts";

export class CorruptMediaError extends Error {
	constructor(ref: MediaBlobRef) {
		super(`Corrupt media blob ${ref}`);
	}
}

/** Ranges authenticate the complete stored chunk before exposing any slice of it. */
export type BlobChunk = { readonly bytes: Uint8Array; readonly sha256: string };

export abstract class ChunkedMediaStore implements MediaBlobStore {
	readonly #publishing = new Map<MediaBlobRef, Promise<MediaBlobDescriptor>>();
	readonly #progress = new Map<MediaBlobRef, Set<() => void>>();
	protected publishingRefs(): Iterable<MediaBlobRef> {
		return this.#publishing.keys();
	}
	protected isPublishing(ref: MediaBlobRef): boolean {
		return this.#publishing.has(ref);
	}
	protected abstract renew(descriptor: MediaBlobDescriptor): Promise<void>;
	protected abstract readonly chunkSize: number;
	protected chunkCount?(ref: MediaBlobRef): Promise<number>;
	protected abstract publish(descriptor: MediaBlobDescriptor, chunks: AsyncIterable<BlobChunk>): Promise<void>;
	protected abstract chunk(ref: MediaBlobRef, index: number): Promise<BlobChunk | undefined>;
	abstract stat(ref: MediaBlobRef): Promise<MediaBlobDescriptor | undefined>;
	abstract claim(refs: readonly MediaBlobRef[], owner: string): Promise<void>;
	abstract release(owner: string): Promise<void>;
	abstract refCount(ref: MediaBlobRef): Promise<number>;
	abstract gc(options?: { olderThanMs?: number }): Promise<number>;

	put(bytes: Uint8Array, info: MediaBlobInfo): Promise<MediaBlobDescriptor> {
		return this.putReader(mediaReader(bytes), bytes.length, info);
	}

	async putReader(reader: MediaByteReader, size: number, info: MediaBlobInfo): Promise<MediaBlobDescriptor> {
		if (!Number.isSafeInteger(size) || size < 0 || size !== reader.size) {
			throw new RangeError("Invalid media size");
		}
		const hash = mediaHash();
		const digests: string[] = [];
		for (let offset = 0; offset < size; offset += this.chunkSize) {
			const chunk = await readMediaRange(reader, offset, this.chunkSize);
			hash.update(chunk);
			digests.push(sha256Hex(chunk));
			info.onProgress?.();
		}
		const sha256 = hash.digest();
		const ref: MediaBlobRef = `sha256-${sha256}`;
		const snapshot = checkedReader(reader, this.chunkSize, digests, info.onProgress);
		const mimeType = await detectMediaMime(snapshot, info.mimeType, info.filename);
		if (mimeType === undefined) {
			throw new TypeError("Unknown media format");
		}
		const pending = this.#publishing.get(ref);
		if (pending) {
			const listeners = this.#progress.get(ref);
			const onProgress = info.onProgress;
			if (onProgress !== undefined && listeners !== undefined) {
				listeners.add(onProgress);
				try {
					return await pending;
				} finally {
					listeners.delete(onProgress);
				}
			}
			return pending;
		}
		const descriptor: MediaBlobDescriptor = {
			ref,
			sha256,
			size,
			mimeType,
			createdAt: Date.now(),
			...(info.filename === undefined ? {} : { filename: info.filename }),
		};
		const listeners = new Set<() => void>();
		if (info.onProgress !== undefined) {
			listeners.add(info.onProgress);
		}
		const notifyProgress = (): void => {
			for (const listener of listeners) {
				listener();
			}
		};
		const writing = this.#store(snapshot, descriptor, digests, notifyProgress);
		this.#publishing.set(ref, writing);
		this.#progress.set(ref, listeners);
		try {
			return await writing;
		} finally {
			this.#publishing.delete(ref);
			this.#progress.delete(ref);
		}
	}

	async #store(
		reader: MediaByteReader,
		candidate: MediaBlobDescriptor,
		digests: readonly string[],
		onProgress?: () => void,
	): Promise<MediaBlobDescriptor> {
		let descriptor = candidate;
		const existing = await this.#verify(descriptor.ref, onProgress);
		if (existing.kind === "present") {
			descriptor = existing.descriptor;
		} else {
			onProgress?.();
			await this.publish(descriptor, this.#verifiedChunks(reader, digests, onProgress));
			onProgress?.();
		}
		// Refresh stale deduplicated objects and long uploads before the caller starts its owning commit.
		const now = Date.now();
		if (now - descriptor.createdAt >= DEFAULT_MEDIA_GC_GRACE_MS / 2) {
			descriptor = { ...descriptor, createdAt: now };
			await this.renew(descriptor);
			onProgress?.();
		}
		return descriptor;
	}

	async *#verifiedChunks(
		reader: MediaByteReader,
		digests: readonly string[],
		onProgress?: () => void,
	): AsyncIterable<BlobChunk> {
		for (const [index, sha256] of digests.entries()) {
			const bytes = await readMediaRange(reader, index * this.chunkSize, this.chunkSize);
			onProgress?.();
			yield { bytes, sha256 };
		}
	}

	async read(ref: MediaBlobRef, range?: MediaRange): Promise<Uint8Array | undefined> {
		const descriptor = await this.stat(ref);
		if (!descriptor) {
			return undefined;
		}
		const { offset, length } = rangeOf(ref, descriptor, range);
		const bytes = new Uint8Array(length);
		let at = 0;
		for await (const chunk of this.#read(ref, descriptor.size, offset, length)) {
			bytes.set(chunk, at);
			at += chunk.length;
		}
		return bytes;
	}

	async *readStream(ref: MediaBlobRef, range?: MediaRange): AsyncIterable<Uint8Array> {
		const descriptor = await this.stat(ref);
		if (!descriptor) {
			return;
		}
		const { offset, length } = rangeOf(ref, descriptor, range);
		yield* this.#read(ref, descriptor.size, offset, length);
	}

	async *#read(ref: MediaBlobRef, size: number, offset: number, length: number): AsyncIterable<Uint8Array> {
		const hash = length === size ? mediaHash() : undefined;
		if (hash && this.chunkCount && (await this.chunkCount(ref)) !== Math.ceil(size / this.chunkSize)) {
			throw new CorruptMediaError(ref);
		}
		const end = offset + length;
		if (length === 0 && size !== 0) {
			return;
		}
		for (let start = offset - (offset % this.chunkSize); start < end; start += this.chunkSize) {
			const chunk = await this.chunk(ref, start / this.chunkSize);
			if (
				!chunk ||
				chunk.bytes.length !== Math.min(this.chunkSize, size - start) ||
				sha256Hex(chunk.bytes) !== chunk.sha256
			) {
				throw new CorruptMediaError(ref);
			}
			const { bytes } = chunk;
			hash?.update(bytes);
			yield bytes.subarray(Math.max(offset - start, 0), end - start);
		}
		if (hash && `sha256-${hash.digest()}` !== ref) {
			throw new CorruptMediaError(ref);
		}
	}

	async verify(ref: MediaBlobRef): Promise<MediaBlobState> {
		return this.#verify(ref);
	}

	async #verify(ref: MediaBlobRef, onProgress?: () => void): Promise<MediaBlobState> {
		try {
			const descriptor = await this.stat(ref);
			if (!descriptor) {
				return { kind: "missing" };
			}
			const { length } = rangeOf(ref, descriptor);
			for await (const _chunk of this.#read(ref, descriptor.size, 0, length)) {
				// Drain to verify each chunk and the aggregate digest, without collecting the file.
				onProgress?.();
			}
			return { kind: "present", descriptor };
		} catch (error) {
			if (error instanceof CorruptMediaError) {
				return { kind: "corrupt" };
			}
			throw error;
		}
	}

	async copyTo(ref: MediaBlobRef, target: MediaBlobStore, owner: string): Promise<MediaBlobDescriptor> {
		const state = await this.verify(ref);
		if (state.kind !== "present") {
			throw new Error(`Cannot copy ${state.kind} blob ${ref}`);
		}
		const { descriptor } = state;
		const { size } = descriptor;
		const copy =
			target === this
				? descriptor
				: await target.putReader(
						{
							size,
							read: async (offset, length) => {
								const bytes = await this.read(ref, { offset, length });
								if (!bytes) {
									throw new Error(`Missing blob ${ref}`);
								}
								return bytes;
							},
						},
						size,
						descriptor,
					);
		if (copy.ref !== ref) {
			throw new CorruptMediaError(ref);
		}
		await target.claim([ref], owner);
		return copy;
	}
}

// Tie arbitrary detector ranges and publication to the same hashed chunks, retaining only one chunk of bytes.
function checkedReader(
	source: MediaByteReader,
	chunkSize: number,
	digests: readonly string[],
	onProgress?: () => void,
): MediaByteReader {
	let last = -1;
	let cached = new Uint8Array();
	return {
		size: source.size,
		async read(offset, length) {
			const index = Math.floor(offset / chunkSize);
			const start = index * chunkSize;
			if (last !== index) {
				const chunk = new Uint8Array(await readMediaRange(source, start, chunkSize));
				if (sha256Hex(chunk) !== digests[index]) {
					throw new Error("Media changed while reading");
				}
				cached = chunk;
				last = index;
			}
			onProgress?.();
			return cached.subarray(offset - start, offset - start + length);
		},
	};
}

function rangeOf(ref: MediaBlobRef, descriptor: MediaBlobDescriptor, range?: MediaRange): MediaRange {
	const { size } = descriptor;
	if (
		!MEDIA_REF.test(ref) ||
		descriptor.ref !== ref ||
		`sha256-${descriptor.sha256}` !== ref ||
		!Number.isSafeInteger(size) ||
		size < 0
	) {
		throw new CorruptMediaError(ref);
	}
	if (!range) {
		return { offset: 0, length: size };
	}
	const { offset, length } = range;
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
		throw new RangeError("Invalid media range");
	}
	return { offset, length: Math.max(0, Math.min(size - offset, length)) };
}
