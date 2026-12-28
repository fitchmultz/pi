// A transcript or steps view holds signed addresses, never file bytes. Grids and the open viewer share
// their addresses, as do duplicate attachments. A same-commit remount keeps a pending load alive.

import { type Context, isChordError, reportError, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ImageReference, MediaAddress, MediaRef, MediaReference } from "@earendil-works/pi-roam/v1/sessions";
import type { Owned } from "@earendil-works/pi-roam/v1/web";
import type { Run } from "./conversation-model.ts";

type Addresses = { open(ref: MediaRef, context: Context): Promise<MediaAddress> };

// SessionMedia.open requests SignIns.urlToken with lasts: "hour". Renew on demand, never on a timer.
const ADDRESS_LIFETIME_MS = 60 * 60_000;

export type AttachmentIntent = "play" | "preview" | "download";

function position(ref: MediaRef): string {
	return ref.kind === "queued" ? `queued:${ref.item}:${ref.part}` : `${ref.entry}:${ref.message}:${ref.part}`;
}

/** An action belongs to one message's part, even when other messages use the same stored bytes. */
export function occurrence(item: MediaReference): string {
	return item.queuedAs === undefined ? position(item.ref) : `queued:${item.queuedAs}:${item.ref.part}`;
}

/** The worker aliases stored bytes by their first position when filenames agree, never by publishing a storage address. */
function transfer(item: MediaReference): string {
	const key = item.sharedWith === undefined ? occurrence(item) : position(item.sharedWith);
	return `${item.type}:${item.mimeType}:${key}${item.filename === undefined ? "" : `:${item.filename}`}`;
}

/** A picture as the store has it: loading, loaded with its URL and size, or failed. */
export type PictureState =
	| { readonly kind: "loading" }
	| { readonly kind: "loaded"; readonly src: string; readonly width: number; readonly height: number }
	| { readonly kind: "media"; readonly src: string }
	| { readonly kind: "failed"; readonly placeholder?: string };

type Holder = { item: MediaReference; run: Run };
type Entry = {
	state: PictureState;
	source: MediaRef;
	opening: boolean;
	renewAt: number;
	generation: number;
	readonly holders: Set<Holder>;
	readonly attempted: Set<string>;
	readonly abort: AbortController;
};

/** A queued position follows placement, but withdrawal must not strand the other holders. */
function alternative(entry: Entry): Holder | undefined {
	if (entry.source.kind !== "queued") return undefined;
	for (const holder of entry.holders) {
		if (!entry.attempted.has(position(holder.item.ref))) return holder;
	}
	return undefined;
}

async function addressOf(addresses: Addresses, entry: Entry, context: Context): Promise<MediaAddress> {
	for (;;) {
		context.abortSignal?.throwIfAborted();
		try {
			const result = await addresses.open(entry.source, context);
			const alternate = result.state === "missing" ? alternative(entry) : undefined;
			if (!alternate) return result;
			entry.source = alternate.item.ref;
		} catch (error) {
			const alternate = isChordError(error, "invalid") && error.reason === "args" ? alternative(entry) : undefined;
			if (!alternate) throw error;
			entry.source = alternate.item.ref;
		}
		entry.attempted.add(position(entry.source));
	}
}

/** A transcript's pictures' URLs. */
export class PictureUrls {
	readonly #addresses: Addresses | undefined | null;
	readonly owner: Owned | undefined;
	readonly #entries = new Map<string, Entry>();
	readonly #pending = new Map<string, { intent: AttachmentIntent }>();
	readonly #listeners = new Set<() => void>();
	readonly #states = new WeakMap<readonly ImageReference[], readonly PictureState[]>();
	#gallery: (() => void) | undefined;

	constructor(addresses: Addresses | undefined | null, owner?: Owned) {
		this.#addresses = addresses;
		this.owner = owner;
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
		return this.#addresses === null ? FAILED : (this.#entries.get(transfer(image))?.state ?? LOADING);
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
		const holders = images.map((item) => ({ item, run }));
		for (const holder of holders) {
			const entry = this.#entries.get(transfer(holder.item));
			if (entry === undefined) this.#start(holder, new Set([holder]));
			else {
				entry.holders.add(holder);
				this.#refresh(entry);
			}
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			for (const holder of holders) this.#entries.get(transfer(holder.item))?.holders.delete(holder);
			// After the task: a grid drawn again releases and holds again in one commit.
			queueMicrotask(() => this.#sweep(images));
		};
	}

	/** Asks for `image` again through `run` after its load failed (the reader's Retry), for those holding it. */
	retry(image: MediaReference, run: Run): void {
		const entry = this.#entries.get(transfer(image));
		if (entry?.state.kind !== "failed") return;
		entry.abort.abort();
		this.#start({ item: image, run }, entry.holders);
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
		for (const entry of this.#entries.values()) entry.abort.abort();
		this.#entries.clear();
		this.#pending.clear();
		this.#listeners.clear();
	}

	/** A link must wait for a replacement before navigating: unlike a player, it cannot retry on error. */
	refreshLink(item: MediaReference): boolean {
		const entry = this.#entries.get(transfer(item));
		return (
			entry !== undefined &&
			entry.state.kind !== "failed" &&
			(entry.opening || entry.state.kind === "loading" || this.#renewExpired(entry))
		);
	}

	/** Renew a withdrawn or expired address. A picture the browser still cannot decode needs a manual Retry. */
	recover(image: MediaReference, src: string): boolean {
		const entry = this.#entries.get(transfer(image));
		if (!entry || (entry.state.kind !== "loaded" && entry.state.kind !== "media")) return false;
		if (entry.state.src !== src || entry.opening || this.#refresh(entry, true) || this.#renewExpired(entry))
			return true;
		if (entry.state.kind === "loaded") {
			entry.state = FAILED;
			this.#changed();
		}
		return false;
	}

	#renewExpired(entry: Entry): boolean {
		if (Date.now() < entry.renewAt) return false;
		const holder =
			[...entry.holders].find(({ item }) => position(item.ref) === position(entry.source)) ??
			entry.holders.values().next().value;
		if (!holder) return false;
		this.#open(entry, holder);
		return true;
	}

	#refresh(entry: Entry, failed = false): boolean {
		if (entry.opening || entry.source.kind !== "queued") return false;
		if (!failed && [...entry.holders].some(({ item }) => occurrence(item) === position(entry.source))) return false;
		const next = alternative(entry);
		if (!next) return false;
		this.#open(entry, next);
		return true;
	}

	#start(holder: Holder, holders: Set<Holder>): void {
		const entry: Entry = {
			state: LOADING,
			source: holder.item.ref,
			holders,
			attempted: new Set(),
			opening: false,
			renewAt: 0,
			generation: 0,
			abort: new AbortController(),
		};
		this.#entries.set(transfer(holder.item), entry);
		this.#open(entry, holder);
	}

	#open(entry: Entry, { item, run }: Holder): void {
		entry.source = item.ref;
		entry.attempted.add(position(entry.source));
		entry.opening = true;
		entry.renewAt = Date.now() + ADDRESS_LIFETIME_MS;
		const generation = ++entry.generation;
		if (entry.state.kind === "loaded") {
			entry.state = LOADING;
			this.#changed();
		}
		this.#load(item, entry, run, generation).catch((error: unknown) => {
			if (entry.generation === generation) {
				entry.opening = false;
				this.#failed(entry, error);
			}
		});
	}

	async #load(image: MediaReference, entry: Entry, run: Run, generation: number): Promise<void> {
		const signal = entry.abort.signal;
		const addresses = this.#addresses;
		if (!addresses) return;
		const result = await run((context) => addressOf(addresses, entry, withAbortSignal(signal, context)));
		if (signal.aborted || entry.generation !== generation) return;
		entry.opening = false;
		if (result.kind === "failed") return this.#failed(entry, result.error);
		if (this.#refresh(entry)) return;
		if (result.value.state !== "present") {
			entry.state = { kind: "failed", placeholder: result.value.placeholder };
			return this.#changed();
		}
		const src = result.value.url;
		if (image.type !== "image") {
			entry.state = { kind: "media", src };
			return this.#changed();
		}
		const size =
			image.width != null && image.height != null
				? { width: image.width, height: image.height }
				: await measure(src, signal);
		if (signal.aborted || entry.generation !== generation) return;
		entry.state = { kind: "loaded", src, ...size };
		this.#changed();
	}

	/** Marks `entry`'s picture failed (`error`: why) unless its load was cancelled. */
	#failed(entry: Entry, error: unknown): void {
		if (entry.abort.signal.aborted) return;
		entry.state = FAILED;
		this.#changed();
		reportError("transcript: attachment address", error);
	}

	/** Lets go each of `images` no one holds any more. */
	#sweep(images: readonly MediaReference[]): void {
		for (const image of images) {
			const entry = this.#entries.get(transfer(image));
			if (!entry) continue;
			if (entry.holders.size > 0) {
				this.#refresh(entry);
				continue;
			}
			entry.abort.abort();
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

/** A picture without declared dimensions needs a decode before opening the gallery. */
async function measure(src: string, signal: AbortSignal): Promise<{ width: number; height: number }> {
	const picture = new Image();
	const stop = () => picture.removeAttribute("src");
	signal.addEventListener("abort", stop, { once: true });
	try {
		picture.src = src;
		await picture.decode();
		return { width: picture.naturalWidth, height: picture.naturalHeight };
	} finally {
		signal.removeEventListener("abort", stop);
	}
}
