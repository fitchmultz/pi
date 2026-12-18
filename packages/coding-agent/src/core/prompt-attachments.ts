import type { ImageContent, MediaContent } from "@earendil-works/pi-ai";

export interface PromptAttachments {
	/** Ordered media. When supplied, replaces `images` rather than adding to it. */
	attachments?: MediaContent[];
	/** Image-only input, or the image subset of a mixed input event. */
	images?: ImageContent[];
}

/** Keep image-only queues and RPC messages in their original shape. */
export function promptAttachments(attachments?: MediaContent[]): PromptAttachments {
	return !attachments || attachments.every((part) => part.type === "image")
		? { images: attachments }
		: { attachments };
}

/** Existing input handlers should see only images in `images`, never audio. */
export function eventAttachments(attachments?: MediaContent[]): PromptAttachments {
	const fields = promptAttachments(attachments);
	if (!fields.attachments) return fields;
	const images = fields.attachments.filter((part) => part.type === "image");
	return images.length ? { attachments, images } : fields;
}

/** An image-only transform replaces image slots without dropping or moving audio. */
export function replacePromptImages(attachments: MediaContent[] | undefined, images: ImageContent[]): MediaContent[] {
	if (!attachments?.some((part) => part.type === "audio")) return images;
	const result: MediaContent[] = [];
	let index = 0;
	for (const part of attachments) {
		if (part.type !== "image") result.push(part);
		else if (index < images.length) result.push(images[index++]);
	}
	result.push(...images.slice(index));
	return result;
}
