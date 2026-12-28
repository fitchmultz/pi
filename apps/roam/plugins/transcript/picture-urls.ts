// A transcript's pictures, players, and documents as blob URLs, one store per transcript and per steps view.
// Each picture is asked of the feed once while something holds it, with its size: the viewer lays a picture out before
// it loads. The viewer holds the gallery it shows while open, so a grid the list unmounts meanwhile takes no picture
// from it. A picture no one holds is let go (its load cancelled, its URL released) after the holds of the current task:
// a grid drawn again releases and holds in one commit. Bytes are asked through the `overlap` of the first holder, so
// the pictures load together.

import { isChordError, reportError, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	type ImageReference,
	MEDIA_CHUNK_BYTES,
	type MediaRef,
	type MediaReference,
} from "@earendil-works/pi-roam/v1/sessions";
import type { FeedRef, Run } from "./conversation-model.ts";

export type AttachmentIntent = "play" | "preview" | "download";

function position(ref: MediaRef): string {
	return ref.kind === "queued" ? `queued:${ref.item}:${ref.part}` : `${ref.entry}:${ref.message}:${ref.part}`;
}

/** An action belongs to one message's part, even when other messages use the same stored bytes. */
export function occurrence(item: MediaReference): string {
	return item.queuedAs === undefined ? position(item.ref) : `queued:${item.queuedAs}:${item.ref.part}`;
}

/** The worker aliases stored bytes by their first position on this feed, never by publishing a storage address. */
function transfer(item: MediaReference): string {
	const key = item.sharedWith === undefined ? occurrence(item) : position(item.sharedWith);
	return `${item.type}:${item.mimeType}:${key}`;
}

/** A picture as the store has it: loading, loaded with its URL and size, or failed. */
export type PictureState =
	| { readonly kind: "loading" }
	| { readonly kind: "loaded"; readonly src: string; readonly width: number; readonly height: number }
	| { readonly kind: "media"; readonly src: string }
	| { readonly kind: "failed"; readonly placeholder?: string };

/** One picture's entry: its state, its holders, the abort of its load. */
type Entry = { state: PictureState; readonly holders: Map<MediaRef, number>; readonly abort: AbortController };

/** A withdrawn queue position can disappear between ranges. Resume at the same offset with another
 * holder of these bytes, never retrying the same position or an authorization or integrity failure. */
function reader(entry: Entry, initial: MediaRef) {
	let source = initial;
	const withdrawn = new Set<string>();
	function switchSource(): boolean {
		if (source.kind !== "queued" || entry.abort.signal.aborted) return false;
		withdrawn.add(position(source));
		for (const ref of entry.holders.keys()) {
			if (withdrawn.has(position(ref))) continue;
			source = ref;
			return true;
		}
		return false;
	}
	return async <T extends { readonly state: string }>(read: (ref: MediaRef) => Promise<T>): Promise<T> => {
		for (;;) {
			try {
				const result = await read(source);
				if (result.state !== "missing" || !switchSource()) return result;
			} catch (error) {
				if (!isChordError(error, "invalid") || error.reason !== "args" || !switchSource()) throw error;
			}
		}
	};
}

/** A transcript's pictures' URLs. */
export class PictureUrls {
	readonly #feed: Pick<FeedRef, "mediaInfo" | "media">;
	readonly #entries = new Map<string, Entry>();
	readonly #pending = new Map<string, { intent: AttachmentIntent }>();
	readonly #listeners = new Set<() => void>();
	readonly #states = new WeakMap<readonly ImageReference[], readonly PictureState[]>();
	#gallery: (() => void) | undefined;

	constructor(feed: Pick<FeedRef, "mediaInfo" | "media">) {
		this.#feed = feed;
	}

	/**
	 * The states of `images`, in order: the same array while none of them changed (a grid's snapshot, so it renders
	 * again only for its own pictures).
	 */
	readonly statesOf = (images: readonly ImageReference[]): readonly PictureState[] => {
		const cached = this.#states.get(images);
		if (cached?.every((state, index) => state === this.state(images[index]!))) return cached;
		const states = images.map((image) => this.state(image));
		this.#states.set(images, states);
		return states;
	};

	/** Calls `listener` at each change of a picture's state; answers the undo. */
	readonly subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	/** `image`'s state now (loading while nothing asked for it yet). */
	state(image: MediaReference): PictureState {
		return this.#entries.get(transfer(image))?.state ?? LOADING;
	}

	/** A same-commit replacement may resume its predecessor's unfinished click. */
	pending(item: MediaReference): AttachmentIntent | undefined {
		return this.#pending.get(occurrence(item))?.intent;
	}

	holdAttachment(item: MediaReference, run: Run, intent: AttachmentIntent): () => void {
		const release = this.hold([item], run);
		const key = occurrence(item);
		const pending = { intent };
		this.#pending.set(key, pending);
		return () => {
			release();
			queueMicrotask(() => {
				if (this.#pending.get(key) === pending) this.#pending.delete(key);
			});
		};
	}

	performed(item: MediaReference): void {
		this.#pending.delete(occurrence(item));
	}

	/** Holds `images`, loading each not held yet through `run`; answers the release. */
	hold(images: readonly MediaReference[], run: Run): () => void {
		for (const image of images) {
			const entry = this.#entries.get(transfer(image));
			if (entry !== undefined) {
				entry.holders.set(image.ref, (entry.holders.get(image.ref) ?? 0) + 1);
				continue;
			}
			this.#start(image, new Map([[image.ref, 1]]), run);
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			for (const image of images) {
				const entry = this.#entries.get(transfer(image));
				const holders = entry?.holders;
				const count = holders?.get(image.ref);
				if (holders === undefined || count === undefined) continue;
				if (count === 1) holders.delete(image.ref);
				else holders.set(image.ref, count - 1);
			}
			// After the task: a grid drawn again releases and holds again in one commit.
			queueMicrotask(() => this.#sweep(images));
		};
	}

	/** Asks for `image` again through `run` after its load failed (the reader's Retry), for those holding it. */
	retry(image: MediaReference, run: Run): void {
		const entry = this.#entries.get(transfer(image));
		if (entry?.state.kind !== "failed") return;
		this.#start(image, entry.holders, run);
		this.#changed();
	}

	/** Holds `images` (each not held yet loaded through `run`) as the open viewer's gallery, letting the previous one go. */
	showing(images: readonly ImageReference[], run: Run): void {
		const before = this.#gallery;
		this.#gallery = this.hold(images, run);
		before?.();
	}

	/** Lets the gallery go: the viewer closed. */
	closeGallery(): void {
		const before = this.#gallery;
		this.#gallery = undefined;
		before?.();
	}

	/** Lets every picture go. */
	close(): void {
		for (const entry of this.#entries.values()) drop(entry);
		this.#entries.clear();
		this.#pending.clear();
		this.#listeners.clear();
	}

	/** Loads `image` through `run` on behalf of its current holders. */
	#start(image: MediaReference, holders: Entry["holders"], run: Run): void {
		const made: Entry = { state: LOADING, holders, abort: new AbortController() };
		this.#entries.set(transfer(image), made);
		this.#load(image, made, run).catch((error: unknown) => this.#failed(made, error));
	}

	async #load(image: MediaReference, entry: Entry, run: Run): Promise<void> {
		const signal = entry.abort.signal;
		const result = await run(async (context) => {
			const ctx = withAbortSignal(signal, context);
			const read = reader(entry, image.ref);
			const info = await read((ref) => this.#feed.mediaInfo(ref, ctx));
			if (info.state !== "present") return info;
			const parts: BlobPart[] = [];
			let offset = 0;
			while (offset < info.size) {
				signal.throwIfAborted();
				const chunk = await read((ref) => this.#feed.media({ ref, offset, length: MEDIA_CHUNK_BYTES }, ctx));
				if (chunk.state !== "present") return chunk;
				if (
					chunk.offset !== offset ||
					chunk.total !== info.size ||
					chunk.next !== offset + chunk.bytes.length ||
					chunk.next <= offset ||
					chunk.next > info.size ||
					chunk.eof !== (chunk.next === info.size)
				)
					throw new Error("transcript: inconsistent attachment range");
				// Chord binary values use ordinary ArrayBuffers, not SharedArrayBuffers.
				parts.push(chunk.bytes as Uint8Array<ArrayBuffer>);
				offset = chunk.next;
			}
			return { state: "present" as const, blob: new Blob(parts, { type: info.mimeType }) };
		});
		if (signal.aborted) return;
		if (result.kind === "failed") return this.#failed(entry, result.error);
		if (result.value.state !== "present") {
			entry.state = { kind: "failed", placeholder: result.value.placeholder };
			return this.#changed();
		}
		const src = URL.createObjectURL(result.value.blob);
		if (image.type !== "image") {
			entry.state = { kind: "media", src };
			return this.#changed();
		}
		let size: { width: number; height: number };
		try {
			size =
				image.width != null && image.height != null
					? { width: image.width, height: image.height }
					: await measure(src);
		} catch (error) {
			URL.revokeObjectURL(src);
			throw error;
		}
		if (signal.aborted) {
			URL.revokeObjectURL(src);
			return;
		}
		entry.state = { kind: "loaded", src, ...size };
		this.#changed();
	}

	/** Marks `entry`'s picture failed (`error`: why) unless its load was cancelled. */
	#failed(entry: Entry, error: unknown): void {
		if (entry.abort.signal.aborted) return;
		entry.state = FAILED;
		this.#changed();
		reportError("transcript: attachment bytes", error);
	}

	/** Lets go each of `images` no one holds any more. */
	#sweep(images: readonly MediaReference[]): void {
		for (const image of images) {
			const entry = this.#entries.get(transfer(image));
			if (entry === undefined || entry.holders.size > 0) continue;
			drop(entry);
			this.#entries.delete(transfer(image));
		}
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}
}

/** Nothing loaded yet. */
const LOADING: PictureState = { kind: "loading" };

/** The picture's bytes could not be had. */
const FAILED: PictureState = { kind: "failed" };

/** Cancels an entry's load and releases its URL. */
function drop(entry: Entry): void {
	entry.abort.abort();
	if (entry.state.kind === "loaded" || entry.state.kind === "media") URL.revokeObjectURL(entry.state.src);
}

/** A picture's size as its decoded bytes have it. */
async function measure(src: string): Promise<{ width: number; height: number }> {
	const picture = new Image();
	picture.src = src;
	await picture.decode();
	return { width: picture.naturalWidth, height: picture.naturalHeight };
}
