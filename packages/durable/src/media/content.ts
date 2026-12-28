// Transcripts carry ordinary text and small inline media, or immutable content addresses.
import type {
	AudioContent,
	DocumentAttachment,
	ImageContent,
	InputContent,
	MediaContent,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
	VideoContent,
} from "@earendil-works/pi-ai";
import { imageDimensions } from "../tools/image.ts";
import { fromBase64 } from "../tools/image-processor.ts";
import type { EntryDraft } from "../types.ts";
import {
	MEDIA_INLINE_MAX_BYTES,
	MEDIA_REF,
	type MediaBlobRef,
	type MediaBlobStore,
	type MediaKind,
	mediaReader,
} from "./contract.ts";
import { assertSupportedMedia, documentMetadata } from "./mime.ts";

// The display name belongs to this occurrence, even when two recordings share a blob.
type NamedContent<T extends InputContent> = T extends AudioContent | VideoContent ? T & { filename?: string } : T;

export type DeferredMedia<T extends MediaContent> = T extends MediaContent
	? Omit<NamedContent<T>, "data" | "source"> & {
			data?: never;
			source?: never;
			blobRef: MediaBlobRef;
			sha256: string;
			size: number;
		}
	: never;
export type StoredMedia = DeferredMedia<MediaContent>;
export type PersistedImage = ImageContent | DeferredMedia<ImageContent>;
export type PersistedAudio = NamedContent<AudioContent> | DeferredMedia<AudioContent>;
export type PersistedDocument = DeferredMedia<DocumentAttachment>;
export type PersistedVideo = DeferredMedia<VideoContent>;
export type PersistedContent = NamedContent<InputContent> | StoredMedia;
export type PersistedMessage =
	| Exclude<Message, UserMessage | ToolResultMessage>
	| (Omit<UserMessage, "content"> & { content: string | PersistedContent[] })
	| (Omit<ToolResultMessage, "content"> & { content: PersistedContent[] });

export function isStoredMedia(part: PersistedContent): part is StoredMedia {
	// `type` is shared with pi-ai; the frozen wire format uses blobRef to distinguish external data.
	return "blobRef" in part;
}

export function mediaKindOf(part: PersistedContent): MediaKind | undefined {
	return part.type === "text" ? undefined : part.type;
}

export function shouldExternalizeMedia(part: PersistedContent): boolean {
	if (part.type === "text" || isStoredMedia(part)) {
		return false;
	}
	if (part.type === "video" || part.type === "document") {
		return true;
	}
	const padding = Number(part.data.endsWith("==")) + Number(part.data.endsWith("="));
	return Math.floor((part.data.length * 3) / 4) - padding > MEDIA_INLINE_MAX_BYTES;
}

export function mediaPlaceholder(
	kind: MediaKind,
	ref: MediaBlobRef,
	reason: "missing" | "corrupt" = "missing",
): TextContent {
	return {
		type: "text",
		text: `[${kind.charAt(0).toUpperCase()}${kind.slice(1)} unavailable: ${reason} blob ${ref}]`,
	};
}

export function mediaRefsInContent(content: readonly PersistedContent[]): MediaBlobRef[] {
	return content.filter(isStoredMedia).map((part) => part.blobRef);
}

export function persistedMessageRefs(messages: readonly PersistedMessage[]): MediaBlobRef[] {
	return messages.flatMap((message) =>
		(message.role === "user" || message.role === "toolResult") && typeof message.content !== "string"
			? mediaRefsInContent(message.content)
			: [],
	);
}

export function entryMediaRefs(entry: EntryDraft): MediaBlobRef[] {
	return [
		...new Set([
			...persistedMessageRefs(entry.model ?? []),
			...(entry.edits ?? []).flatMap((edit) => persistedMessageRefs(edit.messages ?? [])),
		]),
	];
}

function validateReference(part: StoredMedia): void {
	if (
		!MEDIA_REF.test(part.blobRef) ||
		part.blobRef !== `sha256-${part.sha256}` ||
		!Number.isSafeInteger(part.size) ||
		part.size < 0 ||
		assertSupportedMedia(part.mimeType) !== part.type
	) {
		throw new TypeError("Invalid media reference");
	}
}
export async function externalizeContent(
	content: readonly PersistedContent[],
	blobs: MediaBlobStore,
	force = false,
): Promise<PersistedContent[]> {
	const result: PersistedContent[] = [];
	for (const part of content) {
		if (isStoredMedia(part)) {
			validateReference(part);
			result.push(part);
		} else if (part.type === "text" || (!force && !shouldExternalizeMedia(part))) {
			result.push(part);
		} else if (part.data === undefined) {
			if (part.source.kind === "file") {
				throw new TypeError("Ingest local media bytes before storage");
			}
			result.push(part);
		} else {
			const { data, ...metadata } = part;
			const bytes = fromBase64(data);
			const dimensions = part.type === "image" ? imageDimensions(bytes, part.mimeType) : undefined;
			const info = await blobs.put(bytes, {
				mimeType: part.mimeType,
				...(part.type !== "image" && part.filename !== undefined ? { filename: part.filename } : {}),
			});
			if (assertSupportedMedia(info.mimeType) !== part.type) {
				throw new TypeError(`Invalid ${part.type} MIME type`);
			}
			result.push({
				...dimensions,
				...(part.type === "document" && part.pageCount === undefined
					? await documentMetadata(mediaReader(bytes), info.mimeType)
					: {}),
				...metadata,
				mimeType: info.mimeType,
				blobRef: info.ref,
				sha256: info.sha256,
				size: info.size,
			});
		}
	}
	return result;
}

async function externalizeMessages(
	messages: readonly PersistedMessage[],
	blobs: MediaBlobStore,
): Promise<PersistedMessage[]> {
	const result: PersistedMessage[] = [];
	for (const message of messages) {
		if ((message.role === "user" || message.role === "toolResult") && typeof message.content !== "string") {
			result.push({ ...message, content: await externalizeContent(message.content, blobs) });
		} else {
			result.push(message);
		}
	}
	return result;
}

export async function externalizeEntry(entry: EntryDraft, blobs: MediaBlobStore): Promise<EntryDraft> {
	const model = entry.model && (await externalizeMessages(entry.model, blobs));
	const edits = [];
	for (const edit of entry.edits ?? []) {
		edits.push(
			edit.action === "omit" ? edit : { ...edit, messages: await externalizeMessages(edit.messages, blobs) },
		);
	}
	return { ...entry, ...(model ? { model } : {}), ...(entry.edits ? { edits } : {}) };
}
