// Provider-only projection. No transcript entry is rewritten when a blob cannot be recovered.
import type { InputContent, Message } from "@earendil-works/pi-ai";
import { toBase64 } from "../tools/image-processor.ts";
import { isStoredMedia, mediaPlaceholder, type PersistedContent, type PersistedMessage } from "./content.ts";
import type { MediaBlobStore } from "./contract.ts";
import { CorruptMediaError } from "./store.ts";

export async function materializeContent(
	content: readonly PersistedContent[],
	blobs: MediaBlobStore,
): Promise<InputContent[]> {
	const result: InputContent[] = [];
	for (const part of content) {
		if (!isStoredMedia(part)) {
			result.push(part);
			continue;
		}
		const { blobRef, size, sha256, ...metadata } = part;
		try {
			const bytes = await blobs.read(blobRef);
			if (!bytes) {
				result.push(mediaPlaceholder(part.type, blobRef));
			} else if (bytes.length !== size || blobRef !== `sha256-${sha256}`) {
				result.push(mediaPlaceholder(part.type, blobRef, "corrupt"));
			} else {
				result.push({ ...metadata, data: toBase64(bytes) });
			}
		} catch (error) {
			if (!(error instanceof CorruptMediaError)) {
				throw error;
			}
			result.push(mediaPlaceholder(part.type, blobRef, "corrupt"));
		}
	}
	return result;
}

export async function materializeMessages(
	messages: readonly PersistedMessage[],
	blobs: MediaBlobStore,
): Promise<Message[]> {
	const result: Message[] = [];
	for (const message of messages) {
		if (message.role === "user" || message.role === "toolResult") {
			if (typeof message.content === "string") {
				result.push({ ...message, role: "user", content: message.content });
			} else {
				result.push({ ...message, content: await materializeContent(message.content, blobs) });
			}
		} else {
			result.push(message);
		}
	}
	return result;
}
