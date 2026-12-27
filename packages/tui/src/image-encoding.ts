// Shared encoder results outlive component invalidation; LRUCache#fetch coalesces identical in-flight jobs.
import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { SixelEncodeRequest } from "./terminal-image.ts";

/** Encode a display PNG, optionally fitting it within a pixel box without upscaling. */
export type ImageTranscoder = (
	base64Data: string,
	mimeType: string,
	maxWidthPx?: number,
	maxHeightPx?: number,
	contentKey?: string,
) => string | null;
export type AsyncImageTranscoder = (...args: Parameters<ImageTranscoder>) => Promise<string | null>;
export type AsyncSixelImageEncoder = (request: SixelEncodeRequest) => Promise<string | null>;

type Result = string | null;
interface EncodedResult {
	value: Result;
}
type Waiter = (key: string, value: Result) => void;
const listeners = new Set<() => void>();

// Sized for downscaled display PNGs (~213-553 KB base64 at 60-100 cells): holds 128 at 60-80c (~27-44 MiB) and ~118 at 100c.
export const MAX_ENCODED_IMAGE_ENTRIES = 128;
export const MAX_ENCODED_IMAGE_CHARS = 64 * 1024 * 1024;

/** Subscribe to completed image jobs, after the waiting components have invalidated their lines. */
export function onAsyncImageReady(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Schedule a render notification when a deferred component resolves synchronously from cache. */
export function notifyAsyncImageReady(): void {
	queueMicrotask(() => {
		for (const listener of listeners) {
			listener();
		}
	});
}

/** SHA-256 content hash for compact, allocation-free cache keys on repeated renders. */
export function createImageContentKey(base64Data: string): string {
	return createHash("sha256").update(base64Data).digest("base64url");
}

class ImageEncoding<Args extends unknown[]> {
	private readonly cache: LRUCache<string, EncodedResult, { args: Args }>;
	private readonly inflight = new Set<Promise<boolean>>();
	generation = 0;
	sync?: (...args: Args) => Result;
	async?: (...args: Args) => Promise<Result>;

	constructor(maxChars: number) {
		this.cache = new LRUCache<string, EncodedResult, { args: Args }>({
			// Encoders have no abort signal. Eviction must not settle fetch before the actual work.
			ignoreFetchAbort: true,
			max: MAX_ENCODED_IMAGE_ENTRIES,
			maxSize: maxChars,
			sizeCalculation: (entry, key) => Math.max(1, key.length + (entry.value?.length ?? 0)),
			fetchMethod: async (_key, _staleValue, { context }) => {
				if (!this.async) {
					return { value: null };
				}
				try {
					return { value: await this.async(...context.args) };
				} catch {
					return { value: null };
				}
			},
		});
	}

	reset(): void {
		this.generation++;
		this.cache.clear();
	}

	hasPending(): boolean {
		return this.inflight.size > 0;
	}

	async flush(): Promise<void> {
		while (this.inflight.size > 0) {
			await Promise.all(this.inflight);
		}
	}

	peek(key: string): Result | undefined {
		const cached = this.cache.peek(key);
		return cached === undefined ? undefined : cached.value;
	}

	encode(key: string, waiter: Waiter, ...args: Args): Result | undefined {
		const cached = this.cache.get(key);
		if (cached !== undefined) {
			return cached.value;
		}
		if (!this.async) {
			if (!this.sync) {
				return null;
			}
			const value = this.sync(...args);
			this.cache.set(key, { value });
			return value;
		}
		const generation = this.generation;
		const status: LRUCache.Status<string, EncodedResult, { args: Args }> = {};
		const promise = this.cache.fetch(key, { context: { args }, status });
		const tracked: { promise?: Promise<boolean> } = {};
		const settled = promise.then(
			(entry) => {
				if (tracked.promise !== undefined) {
					this.inflight.delete(tracked.promise);
				}
				if (this.generation !== generation) {
					return false;
				}
				waiter(key, entry?.value ?? null);
				return true;
			},
			() => {
				if (tracked.promise !== undefined) {
					this.inflight.delete(tracked.promise);
				}
				return false;
			},
		);
		tracked.promise = settled;
		this.inflight.add(settled);
		if (status.fetch !== "inflight") {
			void promise.then(
				() => {
					if (this.generation !== generation) {
						return;
					}
					// Notify after every coalesced waiter attached to this fetch has invalidated its lines.
					queueMicrotask(() => {
						if (this.generation !== generation) {
							return;
						}
						for (const listener of listeners) {
							listener();
						}
					});
				},
				() => undefined,
			);
		}
		return undefined;
	}
}

export const pngEncoding = new ImageEncoding<Parameters<ImageTranscoder>>(MAX_ENCODED_IMAGE_CHARS);
export const sixelEncoding = new ImageEncoding<[SixelEncodeRequest]>(MAX_ENCODED_IMAGE_CHARS);

export function setImageTranscoder(transcoder: ImageTranscoder | undefined): void {
	pngEncoding.sync = transcoder;
	pngEncoding.reset();
}

export function setAsyncImageTranscoder(transcoder: AsyncImageTranscoder | undefined): void {
	pngEncoding.async = transcoder;
	pngEncoding.reset();
}

export function setAsyncSixelEncoder(encoder: AsyncSixelImageEncoder | undefined): void {
	sixelEncoding.async = encoder;
	sixelEncoding.reset();
}

export function hasImageTranscoder(): boolean {
	return Boolean(pngEncoding.sync || pngEncoding.async);
}

export function hasSixelEncoder(): boolean {
	return Boolean(sixelEncoding.sync || sixelEncoding.async);
}

/** Returns true if any async display PNG or Sixel encode is currently in flight. */
export function hasPendingImageEncodings(): boolean {
	return pngEncoding.hasPending() || sixelEncoding.hasPending();
}

/** Wait for all in-flight async display PNG and Sixel encodes (and their waiters) to settle. */
export async function flushPendingImageEncodings(): Promise<void> {
	while (hasPendingImageEncodings()) {
		await Promise.all([pngEncoding.flush(), sixelEncoding.flush()]);
	}
}
