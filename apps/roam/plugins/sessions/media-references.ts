// Media as references on the feed (a window of 50 entries with screenshots in it weighs 38 MB).
// An entry with nothing to redact or reference is sent as the same object; other entries are mapped once, so
// a commit costs one identity comparison per unchanged entry, and a view whose entries or queue didn't change reuses
// their last mapping whole. What is never drawn stays off the feed: a queued write goes as its id and mode, context
// edits are kept with system prompts and raw media redacted so the page's context estimate mirrors Durable's without
// leaking bytes, and mentions' expansions (up to 200 KB per input) go as empty blocks that keep their place
// (`saidParts` reads by position) and say what they held, so the page's context estimate counts what the model got.
// System prompts are visible only with Configure in Session Info; the transcript carries their character count instead.

import { invalid } from "@earendil-works/pi-roam/v1";
import { inputMentions } from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationView,
	CorruptMediaError,
	type EntryRecord,
	getSystemMessageText,
	isStoredMedia,
	type LiveState,
	type MediaBlobRef,
	type MediaBlobState,
	type MediaBlobStore,
	type MediaRange,
	type PersistedContent,
} from "@earendil-works/pi-roam/v1/worker";
import type { MediaChunk, MediaInfo, MediaMetadata, MediaRef, MediaReference } from "./contract.ts";
import { imageSize } from "./image-size.ts";

type MediaPart = Exclude<PersistedContent, { type: "text" }>;
type Reader = Pick<MediaBlobStore, "verify" | "stat" | "read">;

/** A message's content as entries and inputs hold it: a text, or parts. */
type Call = { readonly name?: string; readonly arguments?: Readonly<Record<string, unknown>> };
type Part = Call & { readonly type: string; readonly text?: string };
type Content = string | readonly Part[];

/**
 * A queued item of Durable's `pi.inbox` document, as far as the feed reads it: an input (with content, and the entry
 * it is placed as) or a write.
 */
type Queued = {
	readonly id: number;
	readonly mode: string;
	readonly content?: Content;
	readonly entry?: { readonly kind: string; readonly data?: unknown };
};

/** Durable's `pi.inbox` document, as far as the feed reads it. */
type Inbox = { readonly items?: readonly Queued[] };
type Aliases = Map<string, MediaRef>;

/** Durable's view has no submission IDs on entries. Only pair a newly placed input with a unique removed
 * input from the same boundary. A match affects presentation only: the RPC checks the actual submission. */
function takePlacement(removed: Queued[], entry: EntryRecord): number | undefined {
	const message = entry.model?.[0];
	if (removed.length === 0 || message?.role !== "user" || typeof message.content === "string") {
		return undefined;
	}
	const parts = message.content;
	const matches = removed.filter((item) => {
		const content = item.content;
		if (
			content === undefined ||
			typeof content === "string" ||
			content.length !== parts.length ||
			(item.entry?.kind ?? "pi.user") !== entry.kind
		) {
			return false;
		}
		return content.every((part, index) => {
			const placed = parts[index];
			if (placed.type !== part.type) {
				return false;
			}
			if (placed.type === "text") {
				return part.text === placed.text;
			}
			return (
				isMedia(part) &&
				(isStoredMedia(placed) ? isStoredMedia(part) && part.blobRef === placed.blobRef : part.data === placed.data)
			);
		});
	});
	return matches.length === 1 ? removed.splice(removed.indexOf(matches[0]), 1)[0].id : undefined;
}

/** A view's mapper: the view with media as references, unchanged entries and documents kept as they were. */
export type ViewMapper = (view: ConversationView) => { readonly entries: readonly unknown[]; readonly docs: object };

/** A mapper of one conversation's views (see `ViewMapper`), its cache living as long as it does. */
export function viewMapper(): ViewMapper {
	// Chord's mapShared requires mutable JsonValue; Durable's entry arrays are readonly.
	const cache = new WeakMap<EntryRecord, object>();
	const aliases: Aliases = new Map();
	// The last entries and queue mapped, and their mappings: a commit that changed neither does no media work.
	let lastEntries: readonly EntryRecord[] | undefined;
	let mappedEntries: object[] = [];
	let lastInbox: Inbox | undefined;
	let mappedInbox: Inbox | undefined;
	return (view) => {
		const inbox = view.docs["pi.inbox"] as Inbox | undefined;
		// Each key is kept once its mapping is made: a mapping that threw is made again at the next view, never skipped.
		if (view.entries !== lastEntries) {
			const removed =
				lastInbox?.items?.filter(
					(item) =>
						item.mode !== "write" &&
						hasMedia(item.content) &&
						inbox?.items?.some((current) => current.id === item.id) !== true,
				) ?? [];
			mappedEntries = view.entries.map((entry) => {
				const cached = cache.get(entry);
				if (cached !== undefined) {
					return cached;
				}
				const shown = shownEntry(entry, aliases, takePlacement(removed, entry));
				cache.set(entry, shown);
				return shown;
			});
			lastEntries = view.entries;
		}
		if (inbox !== lastInbox) {
			mappedInbox = inbox === undefined ? undefined : shownInbox(inbox, aliases);
			lastInbox = inbox;
		}
		const live = view.docs["pi.live"] as LiveState | undefined;
		const shown = shownLive(live);
		const docs =
			mappedInbox === inbox && shown === live
				? view.docs
				: {
						...view.docs,
						...(mappedInbox === inbox ? {} : { "pi.inbox": mappedInbox }),
						...(shown === live ? {} : { "pi.live": shown }),
					};
		// The view is plain JSON (Durable's own calls carry it in their ops); typed readonly, as Durable keeps it.
		return { ...view, entries: mappedEntries, docs };
	};
}

/** Neither read's committed arguments nor its live preview needs the internal storage key on the page. */
function readsBlob(call: Call): boolean {
	return call.name === "read" && call.arguments?.blobRef !== undefined;
}

function shownCall<T extends Call>(call: T) {
	if (!readsBlob(call)) {
		return call;
	}
	const { blobRef: _ref, ...args } = call.arguments ?? {};
	return { ...call, arguments: args };
}

function shownLive(live: LiveState | undefined) {
	const generation = live?.generation;
	const message = generation?.message;
	const partial = message?.content.some((part) => part.type === "toolCall" && readsBlob(part)) === true;
	const nested = live?.nestedTools;
	const changed = nested?.some(readsBlob) === true;
	if (!partial && !changed) {
		return live;
	}
	const content = partial
		? message.content.map((part) => (part.type === "toolCall" ? shownCall(part) : part))
		: undefined;
	return {
		...live,
		...(partial ? { generation: { ...generation, message: { ...message, content } } } : {}),
		...(changed ? { nestedTools: nested.map(shownCall) } : {}),
	};
}

/** Only Durable's whole mediaPlaceholder block in a tool result, never quoted text or user messages. */
const PLACEHOLDER = /^\[(Image|Audio|Video|Document) unavailable: (missing|corrupt) blob sha256-[0-9a-f]{64}\]$/;

function isPlaceholder(part: Part, role: string): part is Part & { text: string } {
	return role === "toolResult" && part.type === "text" && part.text !== undefined && PLACEHOLDER.test(part.text);
}

/** The queue with its inputs' media as references and its writes as their id and mode: itself when neither applies. */
function shownInbox(inbox: Inbox, aliases: Aliases): Inbox {
	const items = inbox.items;
	const changes = (item: Queued) => item.mode === "write" || hasMedia(item.content) || expansions(item.entry) > 0;
	if (items === undefined || !items.some(changes)) {
		return inbox;
	}
	return {
		...inbox,
		items: items.map((item) =>
			item.mode === "write" ? { id: item.id, mode: item.mode } : shownQueued(item, aliases),
		),
	};
}

/**
 * `entry` with its media as references, its mentions' expansions and system prompts emptied, and its context edits
 * sanitized for client-side context estimation: `entry` itself when nothing needs projection.
 */
export function shownEntry(entry: EntryRecord, aliases?: Aliases, queuedAs?: number): object {
	const blocks = expansions(entry);
	const messages = withoutPrompts(entry.model);
	const edits = shownEdits(entry.edits);
	const media = messages?.some((message) => hasMedia(message.content, message.role)) === true;
	if (!media && blocks === 0 && messages === entry.model && edits === entry.edits) {
		return entry;
	}
	const kept = edits === entry.edits ? entry : { ...entry, edits };
	if (messages === undefined) {
		return kept;
	}
	const model = messages.map((message, index) => {
		const content = message.content;
		if (typeof content === "string" || (!hasMedia(content, message.role) && (index !== 0 || blocks === 0))) {
			return message;
		}
		const parts = shownParts(
			content,
			index === 0 ? blocks : 0,
			(part) => ({
				kind: "entry",
				entry: entry.id,
				message: index,
				part,
			}),
			message.role,
			aliases,
			index === 0 ? queuedAs : undefined,
		);
		return Object.assign({}, message, { content: parts });
	});
	return { ...kept, model };
}

/** Projects context edits so context estimation matches Durable's without leaking system prompts, blob refs, or raw media. */
function shownEdits(edits: EntryRecord["edits"]): EntryRecord["edits"] {
	if (edits === undefined) {
		return undefined;
	}
	const mapped = edits.map((edit) => {
		if (edit.action !== "replace") {
			return edit;
		}
		const messages = withoutPrompts(edit.messages) ?? edit.messages;
		const media = messages.some((message) => hasMedia(message.content, message.role));
		if (messages === edit.messages && !media) {
			return edit;
		}
		const safeMessages = messages.map((message) => {
			const content = message.content;
			if (typeof content === "string" || !hasMedia(content, message.role)) {
				return message;
			}
			const parts = content.map((part) => {
				if (message.role === "assistant" && part.type === "toolCall") {
					return shownCall(part);
				}
				if (isPlaceholder(part, message.role)) {
					return Object.assign({}, part, { text: part.text.replace(PLACEHOLDER, "[$1 unavailable: $2 data]") });
				}
				return isMedia(part) ? emptied(part) : part;
			});
			return Object.assign({}, message, { content: parts });
		});
		return Object.assign({}, edit, { messages: safeMessages });
	});
	return mapped.some((edit, index) => edit !== edits[index]) ? mapped : edits;
}

/** How many content blocks the mentions of input `entry` added (none for any other entry). */
function expansions(entry: { readonly kind: string; readonly data?: unknown } | undefined): number {
	let blocks = 0;
	for (const mention of inputMentions(entry)) {
		blocks += mention.blocks;
	}
	return blocks;
}

/** The character count in place of a system prompt or a text expansion. */
type EmptiedText = { readonly type: "text"; readonly chars: number };

/** A mention's expansion block as the feed sends it: empty text with its former length or media estimation hints. */
type Emptied = {
	readonly type: "text";
	readonly text: "";
	readonly emptied: EmptiedText | Omit<MediaReference, "ref">;
};

/** Redact system content and sections of every entry kind, keeping its tools and the length the model sees. */
function withoutPrompts(model: EntryRecord["model"]): EntryRecord["model"] {
	if (model?.some((message) => message.role === "system") !== true) {
		return model;
	}
	return model.map((message) => {
		if (message.role !== "system") {
			return message;
		}
		const { content: _content, sections: _sections, ...kept } = message;
		const count: EmptiedText = { type: "text", chars: getSystemMessageText(message).length };
		return { ...kept, content: "", emptied: count };
	});
}

/** `part`, an expansion block, emptied (see `Emptied`). */
function emptied(part: Part): Emptied {
	const held: Emptied["emptied"] = isMedia(part)
		? { type: part.type, ...metadata(part) }
		: { type: "text", chars: part.text?.length ?? 0 };
	return { type: "text", text: "", emptied: held };
}

/** Resolve only a part of the message or inbox item the caller was admitted to read. */
export function mediaPart(content: Content | undefined, part: number): MediaPart {
	const found = typeof content === "string" ? undefined : content?.[part];
	if (found === undefined || !isMedia(found)) {
		throw invalid("args", "sessions: no media there");
	}
	return found;
}

/** Durable's appendInput places a queued input as the entry's first model message. */
export function entryContent(entry: EntryRecord | undefined, ref: MediaRef): Content | undefined {
	return entry?.model?.[ref.kind === "entry" ? ref.message : 0]?.content;
}

/** A queued input with its mentions' expansions emptied and its media as references. */
function shownQueued(item: Queued, aliases: Aliases): Queued {
	const { content } = item;
	if (content === undefined || typeof content === "string") {
		return item;
	}
	const blocks = expansions(item.entry);
	if (!hasMedia(content) && blocks === 0) {
		return item;
	}
	return {
		...item,
		content: shownParts(content, blocks, (part) => ({ kind: "queued", item: item.id, part }), "user", aliases),
	};
}

/** Keep every index, even for expansion blocks whose contents are never drawn. */
function shownParts(
	parts: readonly Part[],
	blocks: number,
	refOf: (part: number) => MediaRef,
	role: string,
	aliases?: Aliases,
	queuedAs?: number,
) {
	return parts.map((part, index) => {
		if (index >= parts.length - blocks) {
			return emptied(part);
		}
		if (role === "assistant" && part.type === "toolCall") {
			return shownCall(part);
		}
		if (isPlaceholder(part, role)) {
			return { ...part, text: part.text.replace(PLACEHOLDER, "[$1 unavailable: $2 data]") };
		}
		if (!isMedia(part)) {
			return part;
		}
		const ref = refOf(index);
		// A signed address carries its occurrence's filename, so identical bytes with another name cannot share one.
		const filename = part.filename === undefined ? "" : `:${part.filename}`;
		const key = isStoredMedia(part) ? `${part.type}:${part.mimeType}:${part.blobRef}${filename}` : undefined;
		const sharedWith = key === undefined ? undefined : aliases?.get(key);
		if (key !== undefined && sharedWith === undefined) {
			aliases?.set(key, ref);
		}
		return {
			type: part.type,
			ref,
			...metadata(part),
			...(sharedWith === undefined ? {} : { sharedWith }),
			...(queuedAs === undefined ? {} : { queuedAs }),
		} satisfies MediaReference;
	});
}

function hasMedia(content: Content | undefined, role = "user"): boolean {
	return (
		typeof content !== "string" &&
		content !== undefined &&
		content.some(
			(part) =>
				isMedia(part) ||
				(role === "assistant" && part.type === "toolCall" && readsBlob(part)) ||
				isPlaceholder(part, role),
		)
	);
}

function isMedia(part: { readonly type: string }): part is MediaPart {
	return part.type === "image" || part.type === "audio" || part.type === "video" || part.type === "document";
}

/** Legacy inputs can wrap base64 lines. Size and byte ranges count only the encoded quads. */
function inlineData(part: MediaPart): string | undefined {
	return part.data?.replace(/[\t\n\f\r ]+/g, "");
}

function inlineSize(data: string | undefined): number {
	if (data === undefined) {
		return 0;
	}
	const padding = Number(data.endsWith("=")) + Number(data.endsWith("=="));
	return Math.floor(((data.length - padding) * 3) / 4);
}

function imageDimensions(part: Extract<MediaPart, { type: "image" }>, data: string | undefined) {
	const pixels = data === undefined ? undefined : imageSize(data, part.mimeType);
	return { width: pixels?.width ?? part.width ?? null, height: pixels?.height ?? part.height ?? null };
}

/** Explicit projection: neither the inline payload, provider source, digest, nor storage key crosses the feed. */
function metadata(part: MediaPart): MediaMetadata & { size: number } {
	const data = inlineData(part);
	const size = isStoredMedia(part) ? part.size : inlineSize(data);
	const base = { mimeType: part.mimeType, size, ...(part.filename === undefined ? {} : { filename: part.filename }) };
	switch (part.type) {
		case "image":
			return { ...base, ...imageDimensions(part, data) };
		case "audio":
		case "video":
			return {
				...base,
				durationSec: part.durationSec ?? null,
				...(part.type === "video" && part.options !== undefined ? { options: part.options } : {}),
			};
		case "document":
			return {
				...base,
				pageCount: part.pageCount ?? null,
				...(part.options === undefined ? {} : { options: part.options }),
			};
	}
}

function unavailable(part: MediaPart, state: "missing" | "corrupt") {
	const placeholder = `[${part.type.charAt(0).toUpperCase()}${part.type.slice(1)} unavailable: ${state} data]`;
	return { state, placeholder };
}

/** Check existence and descriptor integrity without hashing the file before playback. */
async function seekInfo(blobs: Reader, ref: MediaBlobRef): Promise<MediaBlobState> {
	try {
		const descriptor = await blobs.stat(ref);
		return descriptor === undefined ? { kind: "missing" } : { kind: "present", descriptor };
	} catch (error) {
		if (error instanceof CorruptMediaError) {
			return { kind: "corrupt" };
		}
		throw error;
	}
}

/** Explicit integrity checks verify all bytes. Playback only needs the persisted descriptor. */
export async function mediaInfo(part: MediaPart, blobs: Reader, purpose: "open" | "seek" = "open"): Promise<MediaInfo> {
	const { options: _, ...fields } = metadata(part);
	const info = { kind: part.type, ...fields };
	if (isStoredMedia(part)) {
		const state = purpose === "open" ? await blobs.verify(part.blobRef) : await seekInfo(blobs, part.blobRef);
		if (state.kind !== "present") {
			return { ...info, ...unavailable(part, state.kind) };
		}
		if (state.descriptor.size !== part.size || state.descriptor.sha256 !== part.sha256) {
			return { ...info, ...unavailable(part, "corrupt") };
		}
	} else {
		const data = inlineData(part);
		if (data === undefined) {
			return { ...info, ...unavailable(part, "missing") };
		}
		// atob accepts unpadded base64. Validate the alphabet and final quad without decoding the full attachment.
		if (
			data.length === 0 ||
			data.length % 4 === 1 ||
			/[^A-Za-z0-9+/=]/.test(data) ||
			(data.includes("=") && (data.length % 4 !== 0 || data.indexOf("=") !== Math.ceil((info.size * 4) / 3)))
		) {
			return { ...info, ...unavailable(part, "corrupt") };
		}
	}
	return { ...info, state: "present" };
}

/** A bounded range, including for old inline screenshots: decode only the overlapping base64 quads. */
export async function mediaBytes(part: MediaPart, range: MediaRange, blobs: Reader): Promise<MediaChunk> {
	const { offset, length } = range;
	const data = inlineData(part);
	const total = isStoredMedia(part) ? part.size : inlineSize(data);
	const count = Math.min(length, Math.max(0, total - offset));
	let bytes: Uint8Array;
	try {
		if (isStoredMedia(part)) {
			const read = await blobs.read(part.blobRef, range);
			if (read === undefined) {
				return unavailable(part, "missing");
			}
			bytes = read;
		} else {
			if (data === undefined) {
				return unavailable(part, "missing");
			}
			const start = Math.floor(offset / 3) * 4;
			const end = Math.ceil((offset + count) / 3) * 4;
			const binary = atob(data.slice(start, end)).slice(offset % 3, (offset % 3) + count);
			bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		}
	} catch (error) {
		if (isStoredMedia(part) && !(error instanceof CorruptMediaError)) {
			throw error;
		}
		return unavailable(part, "corrupt");
	}
	if (bytes.length !== count) {
		return unavailable(part, "corrupt");
	}
	const next = offset + bytes.length;
	return { state: "present", bytes, offset, total, next, eof: next >= total };
}
