import { type ImageContent, isDocumentAttachment, isVideoContent, type MediaContent } from "@earendil-works/pi-ai";
import { isMessageOrigin } from "@earendil-works/pi-ai/utils/message-origin";
import type { QueuedPrompt } from "./agent-session.ts";

export interface PromptAttachments {
	/** Ordered media. When supplied, replaces `images` rather than adding to it. */
	attachments?: MediaContent[];
	/** Image-only input, or the image subset of a mixed input event. */
	images?: ImageContent[];
}

function hasInlineData(value: object): boolean {
	return (
		"mimeType" in value && typeof value.mimeType === "string" && "data" in value && typeof value.data === "string"
	);
}

/** Validate an attachment from an RPC command or a saved draft. */
export function isMediaContent(value: unknown): value is MediaContent {
	if (value === null || typeof value !== "object" || !("type" in value)) {
		return false;
	}
	if (value.type === "document") {
		return isDocumentAttachment(value);
	}
	if (value.type === "video") {
		return isVideoContent(value);
	}
	return (value.type === "image" || value.type === "audio") && hasInlineData(value);
}

function isOptionalMedia(value: unknown, imagesOnly: boolean): boolean {
	return (
		value === undefined ||
		(Array.isArray(value) &&
			value.every((part: unknown) => isMediaContent(part) && (!imagesOnly || part.type === "image")))
	);
}

/** Validate a prompt restored from an interactive or print working session. */
export function isQueuedPrompt(value: unknown): value is QueuedPrompt {
	return (
		value !== null &&
		typeof value === "object" &&
		"text" in value &&
		typeof value.text === "string" &&
		(!("origin" in value) || value.origin === undefined || isMessageOrigin(value.origin)) &&
		(!("images" in value) || isOptionalMedia(value.images, true)) &&
		(!("attachments" in value) || isOptionalMedia(value.attachments, false))
	);
}

/** Keep image-only queues and RPC messages in their original shape. */
export function promptAttachments(attachments?: MediaContent[]): PromptAttachments {
	return !attachments || attachments.every((part) => part.type === "image")
		? { images: attachments }
		: { attachments };
}

/** Existing input handlers should see only images in `images`. */
export function eventAttachments(attachments?: MediaContent[]): PromptAttachments {
	const fields = promptAttachments(attachments);
	if (!fields.attachments) {
		return fields;
	}
	const images = fields.attachments.filter((part) => part.type === "image");
	return images.length > 0 ? { attachments, images } : fields;
}

/** An image-only transform replaces image slots without dropping or moving other media. */
export function replacePromptImages(attachments: MediaContent[] | undefined, images: ImageContent[]): MediaContent[] {
	if (!attachments || attachments.every((part) => part.type === "image")) {
		return images;
	}
	const result: MediaContent[] = [];
	let index = 0;
	for (const part of attachments) {
		if (part.type !== "image") {
			result.push(part);
		} else if (index < images.length) {
			result.push(images[index++]);
		}
	}
	result.push(...images.slice(index));
	return result;
}
