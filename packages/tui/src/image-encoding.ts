// Shared encoder results outlive component invalidation; pending work is shared by source and pixel box.
import type { SixelEncodeRequest } from "./terminal-image.ts";

export type ImageTranscoder = (base64Data: string, mimeType: string) => string | null;
export type AsyncImageTranscoder = (base64Data: string, mimeType: string) => Promise<string | null>;
export type AsyncSixelImageEncoder = (request: SixelEncodeRequest) => Promise<string | null>;

type Result = string | null;
type Waiter = (key: string, value: Result) => void;
const listeners = new Set<() => void>();

/** Subscribe to completed image jobs, after the waiting components have invalidated their lines. */
export function onAsyncImageReady(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

class ImageEncoding<Args extends unknown[]> {
	private readonly entries = new Map<string, Result>();
	private readonly pending = new Map<string, Set<Waiter>>();
	private readonly maxChars: number;
	private chars = 0;
	generation = 0;
	sync?: (...args: Args) => Result;
	async?: (...args: Args) => Promise<Result>;

	constructor(maxChars: number) {
		this.maxChars = maxChars;
	}

	reset(): void {
		this.generation++;
		this.entries.clear();
		this.pending.clear();
		this.chars = 0;
	}

	encode(key: string, waiter: Waiter, ...args: Args): Result | undefined {
		const cached = this.entries.get(key);
		if (cached !== undefined) {
			this.entries.delete(key);
			this.entries.set(key, cached);
			return cached;
		}
		const encode = this.async;
		if (!encode) {
			if (!this.sync) return null;
			const value = this.sync(...args);
			this.store(key, value);
			return value;
		}
		const pending = this.pending.get(key);
		if (pending) {
			pending.add(waiter);
		} else {
			const waiters = new Set([waiter]);
			this.pending.set(key, waiters);
			const generation = this.generation;
			void Promise.resolve()
				.then(() => encode(...args))
				.catch(() => null)
				.then((value) => {
					if (this.generation !== generation) return;
					this.pending.delete(key);
					this.store(key, value);
					for (const ready of waiters) ready(key, value);
					for (const listener of listeners) listener();
				});
		}
		return undefined;
	}

	private store(key: string, value: Result): void {
		const chars = key.length + (value?.length ?? 0);
		if (chars > this.maxChars) return;
		this.entries.set(key, value);
		this.chars += chars;
		while (this.entries.size > 32 || this.chars > this.maxChars) {
			const oldest = this.entries.entries().next();
			if (oldest.done) break;
			const [source, encoded] = oldest.value;
			this.chars -= source.length + (encoded?.length ?? 0);
			this.entries.delete(source);
		}
	}
}

export const pngEncoding = new ImageEncoding<Parameters<ImageTranscoder>>(16 * 1024 * 1024);
export const sixelEncoding = new ImageEncoding<[SixelEncodeRequest]>(32 * 1024 * 1024);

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
