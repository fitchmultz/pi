// Content-addressed binary attachments shared by Durable storage implementations.
/** Give publication and the owning commit five minutes to converge. Reuse refreshes the age at half this interval. */
export const DEFAULT_MEDIA_GC_GRACE_MS = 5 * 60 * 1000;
/** Keep small audio and images inline to avoid a blob lookup, limiting base64 growth per inline part to ~43 KiB. */
export const MEDIA_INLINE_MAX_BYTES = 32 * 1024;
export type MediaBlobRef = `sha256-${string}`;

export class MissingClaimBlobError extends Error {
	constructor(ref: MediaBlobRef) {
		super(`Cannot claim missing media blob ${ref}`);
		this.name = "MissingClaimBlobError";
	}
}

export const MEDIA_REF = /^sha256-[0-9a-f]{64}$/;
export function isMediaBlobRef(value: string): value is MediaBlobRef {
	return MEDIA_REF.test(value);
}
export type MediaKind = "image" | "audio" | "video" | "document";

export type MediaBlobInfo = { mimeType: string; filename?: string; readonly onProgress?: () => void };

export type MediaBlobDescriptor = {
	ref: MediaBlobRef;
	sha256: string;
	size: number;
	mimeType: string;
	filename?: string;
	createdAt: number;
};

export type MediaRange = { offset: number; length: number }; // offset >= 0, length >= 0

export type MediaBlobState =
	| { kind: "present"; descriptor: MediaBlobDescriptor }
	| { kind: "missing" }
	| { kind: "corrupt" };

export type MediaByteReader = {
	readonly size: number;
	read: (offset: number, length: number) => Promise<Uint8Array>;
};

export interface MediaBlobStore {
	put: (bytes: Uint8Array, info: MediaBlobInfo) => Promise<MediaBlobDescriptor>;
	putReader: (reader: MediaByteReader, size: number, info: MediaBlobInfo) => Promise<MediaBlobDescriptor>;
	stat: (ref: MediaBlobRef) => Promise<MediaBlobDescriptor | undefined>;
	read: (ref: MediaBlobRef, range?: MediaRange) => Promise<Uint8Array | undefined>;
	readStream: (ref: MediaBlobRef, range?: MediaRange) => AsyncIterable<Uint8Array>;
	verify: (ref: MediaBlobRef) => Promise<MediaBlobState>;
	claim: (refs: readonly MediaBlobRef[], owner: string) => Promise<void>;
	release: (owner: string) => Promise<void>;
	refCount: (ref: MediaBlobRef) => Promise<number>;
	copyTo: (ref: MediaBlobRef, target: MediaBlobStore, owner: string) => Promise<MediaBlobDescriptor>;
	gc: (options?: { olderThanMs?: number }) => Promise<number>;
}

/** Random access to already resident bytes, with the same EOF semantics as a remote file. */
export function mediaReader(bytes: Uint8Array): MediaByteReader {
	return { size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) };
}

/** Remote environments can return a short successful read before EOF. */
export async function readMediaRange(reader: MediaByteReader, offset: number, length: number): Promise<Uint8Array> {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
		throw new RangeError("Invalid media range");
	}
	const count = Math.max(0, Math.min(length, reader.size - offset));
	if (count === 0) {
		return new Uint8Array();
	}
	const first = await reader.read(offset, count);
	if (first.length === count) {
		return first;
	}
	const bytes = new Uint8Array(count);
	bytes.set(first);
	let position = first.length;
	while (position < count) {
		const chunk = await reader.read(offset + position, count - position);
		if (chunk.length === 0) {
			throw new Error("Unexpected end of media");
		}
		bytes.set(chunk, position);
		position += chunk.length;
	}
	return bytes;
}
