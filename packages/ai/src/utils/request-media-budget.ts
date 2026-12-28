// Break-only request projection. Runtimes supply image codecs and may defer loading stored payloads.
import type {
	AssistantMessage,
	ImageContent,
	InputContent,
	Message,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	TranscriptContext,
	UserMessage,
} from "../types.ts";
import { videoOmission } from "./media.ts";
import { GOOGLE_MAX_REQUEST_BYTES } from "./request-limits.ts";

/** Retain one full inline Google request so a single turn does not evict its own transformed prefix. */
export const DEFAULT_IMAGE_FIT_CACHE_MAX_BYTES = GOOGLE_MAX_REQUEST_BYTES;

const encoder = new TextEncoder();
const OMITTED_PER_MESSAGE_TEXT = "[Image omitted: exceeds model per-message image limit.]";
const OMITTED_PER_REQUEST_TEXT = "[Image omitted: exceeds model per-request image limit.]";
export const OMITTED_PER_IMAGE_LIMIT_TEXT = "[Image omitted: exceeds model per-image limit.]";
export const OMITTED_WEBP_UNSUPPORTED_TEXT = "[Image omitted: could not convert WebP image for this model.]";

function requestSizeOmission(part: InputContent, role: "user" | "toolResult"): string {
	if (part.type === "video" && role === "toolResult") {
		return videoOmission(role, "exceeds model request size limit").text;
	}
	const label = part.type.charAt(0).toUpperCase() + part.type.slice(1);
	return `[${label} omitted: exceeds model request size limit.]`;
}

type MediaBearingMessage = (Omit<UserMessage, "content"> & { content: InputContent[] }) | ToolResultMessage;

export function isMediaBearingMessage(message: Message): message is MediaBearingMessage {
	return (message.role === "user" || message.role === "toolResult") && typeof message.content !== "string";
}

function jsonBytes(value: unknown): number {
	return encoder.encode(JSON.stringify(value)).byteLength;
}

/** Size a transcript before allocating local media payloads. URI and client references stay references. */
export function measureInlineRequestBytes(messages: readonly Message[]): number {
	let bytes = 2 + Math.max(0, messages.length - 1);
	for (const message of messages) {
		bytes += measureWireMessageBytes(message);
	}
	return bytes;
}

/** Array delimiters are already counted in the empty envelope. */
function inputBytes(content: InputContent[]): number {
	let bytes = Math.max(0, content.length - 1);
	for (const part of content) {
		bytes += slotSerializedBytes(part);
	}
	return bytes;
}

/** Measure only the wire-serialized portion of a message (excludes local toolResult details/usage/nestedCalls). */
function measureWireMessageBytes(message: Message): number {
	switch (message.role) {
		case "system":
			return jsonBytes({
				role: message.role,
				content: message.content,
				...(message.sections ? { sections: message.sections } : {}),
				...(message.toolsAdded ? { toolsAdded: message.toolsAdded } : {}),
				...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved } : {}),
				...(message.providerSummary ? { providerSummary: message.providerSummary } : {}),
			});
		case "user":
			if (Array.isArray(message.content)) {
				return jsonBytes({ role: message.role, content: [] }) + inputBytes(message.content);
			}
			return jsonBytes({ role: message.role, content: message.content });
		case "assistant":
			return jsonBytes({ role: message.role, content: message.content });
		case "toolResult":
			return (
				jsonBytes({
					role: message.role,
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					isError: message.isError,
					content: [],
				}) + inputBytes(message.content)
			);
	}
}

function systemChars(message: SystemMessage): number {
	let nonMediaChars = 0;
	if (typeof message.content === "string") {
		nonMediaChars += message.content.length;
	} else {
		for (const part of message.content) {
			nonMediaChars += part.text.length + 32;
		}
	}
	if (message.sections) {
		nonMediaChars += JSON.stringify(message.sections).length;
	}
	if (message.toolsAdded) {
		nonMediaChars += JSON.stringify(message.toolsAdded).length;
	}
	if (message.toolsRemoved) {
		nonMediaChars += message.toolsRemoved.length * 40;
	}
	if (message.providerSummary) {
		nonMediaChars += JSON.stringify(message.providerSummary).length;
	}
	return nonMediaChars;
}

function assistantChars(message: AssistantMessage): number {
	let nonMediaChars = 0;
	for (const part of message.content) {
		switch (part.type) {
			case "text":
				nonMediaChars += part.text.length + (part.textSignature?.length ?? 0) + 48;
				break;
			case "thinking":
				nonMediaChars += part.thinking.length + (part.thinkingSignature?.length ?? 0) + 48;
				break;
			case "toolCall":
				nonMediaChars +=
					part.name.length +
					part.id.length +
					(part.thoughtSignature?.length ?? 0) +
					JSON.stringify(part.arguments).length +
					64;
				break;
		}
	}
	return nonMediaChars;
}

export function roughWireUpperBoundBytes(messages: readonly Message[]): number {
	let mediaBytes = 0;
	let nonMediaChars = 0;
	for (const message of messages) {
		if (message.role === "system") {
			nonMediaChars += systemChars(message);
			continue;
		}
		if (message.role === "assistant") {
			nonMediaChars += assistantChars(message);
			continue;
		}
		if (message.role === "toolResult") {
			nonMediaChars += message.toolCallId.length + message.toolName.length + 64;
		}
		if (typeof message.content === "string") {
			nonMediaChars += message.content.length;
			continue;
		}
		// JSON array separators sit between parts, outside each part's own serialization.
		mediaBytes += Math.max(0, message.content.length - 1);
		for (const part of message.content) {
			if (part.type === "text") {
				nonMediaChars += part.text.length + 32;
			} else {
				mediaBytes += slotSerializedBytes(part);
			}
		}
	}
	// UTF-8 multi-byte + JSON escaping worst-case multiplier for non-base64 text.
	return mediaBytes + nonMediaChars * 6 + messages.length * 128;
}

/** Measure a single part for incremental updates to the inline request size. */
export function slotSerializedBytes(part: InputContent, notePart?: TextContent): number {
	// Base64 is ASCII and needs no JSON escaping. Never stringify whole attachments to measure them.
	let bytes: number;
	if ((part.type === "video" || part.type === "document") && part.source?.kind === "file") {
		bytes = jsonBytes({ ...part, source: undefined, data: "" }) + Math.ceil(part.source.size / 3) * 4;
	} else if (part.type !== "text" && part.data !== undefined) {
		bytes = jsonBytes({ ...part, data: "" }) + part.data.length;
	} else {
		bytes = jsonBytes(part);
	}
	return bytes + (notePart ? jsonBytes(notePart) + 1 : 0);
}

interface MediaSlot<T extends InputContent = InputContent> {
	readonly messageIndex: number;
	readonly partIndex: number;
	readonly sizeOmission: string;
	original: T;
	currentPart: InputContent;
	notePart: TextContent | undefined;
	currentBytes: number;
	dropped: boolean;
	exhausted: boolean;
}

export type ImageSlot = MediaSlot<ImageContent>;

function slotOf<T extends InputContent>(
	part: T,
	role: "user" | "toolResult",
	messageIndex: number,
	partIndex: number,
): MediaSlot<T> {
	return {
		messageIndex,
		partIndex,
		sizeOmission: requestSizeOmission(part, role),
		original: part,
		currentPart: part,
		currentBytes: 0,
		notePart: undefined,
		dropped: false,
		exhausted: false,
	};
}

function buildUpdatedMessages(messages: readonly Message[], slots: readonly MediaSlot[]): Message[] {
	const slotsByMessage = Map.groupBy(slots, (slot) => slot.messageIndex);
	const nextMessages = [...messages];
	for (const [messageIndex, messageSlots] of slotsByMessage) {
		const original = messages[messageIndex];
		if (!isMediaBearingMessage(original)) {
			continue;
		}
		if (!messageSlots.some((slot) => slot.currentPart !== original.content[slot.partIndex])) {
			continue;
		}
		const byPart = new Map(messageSlots.map((slot) => [slot.partIndex, slot]));

		const nextContent: InputContent[] = [];
		for (let i = 0; i < original.content.length; i++) {
			const slot = byPart.get(i);
			if (!slot) {
				nextContent.push(original.content[i]);
				continue;
			}
			nextContent.push(slot.currentPart);
			if (!slot.dropped && slot.notePart) {
				nextContent.push(slot.notePart);
			}
		}
		nextMessages[messageIndex] = { ...original, content: nextContent };
	}
	return nextMessages;
}

/** One projection per request. Count and reserve media in message order, never editing the original transcript. */
export abstract class RequestMediaBudget {
	protected readonly slots: MediaSlot[] = [];
	protected readonly images: ImageSlot[] = [];
	protected readonly imagesByMessage: ImageSlot[][] = [];
	protected totalBytes = 0;
	protected changed = false;

	protected collect(messages: readonly Message[]): void {
		for (const [messageIndex, message] of messages.entries()) {
			if (!isMediaBearingMessage(message)) {
				continue;
			}
			const images: ImageSlot[] = [];
			for (const [partIndex, part] of message.content.entries()) {
				if (part.type === "text") {
					continue;
				}
				if (part.type === "image") {
					const slot = slotOf(part, message.role, messageIndex, partIndex);
					images.push(slot);
					this.images.push(slot);
					this.slots.push(slot);
				} else {
					this.slots.push(slotOf(part, message.role, messageIndex, partIndex));
				}
			}
			if (images.length > 0) {
				this.imagesByMessage.push(images);
			}
		}
	}

	protected project(context: TranscriptContext): TranscriptContext {
		return this.changed ? { ...context, messages: buildUpdatedMessages(context.messages, this.slots) } : context;
	}

	protected replace(
		slot: MediaSlot,
		currentPart: ImageContent | TextContent,
		notePart?: TextContent,
		requireSmaller = false,
	): void {
		// Deferred inputs may be fitted individually before the first exact measurement.
		if (slot.currentBytes !== 0) {
			const currentBytes = slotSerializedBytes(currentPart, notePart);
			if (requireSmaller && currentBytes >= slot.currentBytes) {
				return;
			}
			this.totalBytes += currentBytes - slot.currentBytes;
			slot.currentBytes = currentBytes;
		}
		slot.currentPart = currentPart;
		slot.notePart = notePart;
		slot.dropped = currentPart.type === "text";
		this.changed = true;
	}

	protected drop(slot: MediaSlot, text: string): void {
		this.replace(slot, { type: "text", text });
	}

	private dropExcess(images: MediaSlot[], max: number, text: string): void {
		for (let i = 0; i < images.length - max; i++) {
			this.drop(images[i], text);
		}
	}

	// Drop oldest images per message, then oldest remaining images across the request.
	protected enforceCounts(maxImagesPerMessage?: number, maxImagesPerRequest?: number): void {
		if (maxImagesPerMessage !== undefined) {
			for (const group of this.imagesByMessage) {
				this.dropExcess(group, maxImagesPerMessage, OMITTED_PER_MESSAGE_TEXT);
			}
		}
		if (maxImagesPerRequest !== undefined) {
			this.dropExcess(
				this.images.filter((slot) => !slot.dropped),
				maxImagesPerRequest,
				OMITTED_PER_REQUEST_TEXT,
			);
		}
	}

	private measureFixedMedia() {
		let nonMediaBytes = this.totalBytes;
		const fixedMedia: { slot: MediaSlot; extraBytes: number }[] = [];
		for (const slot of this.slots) {
			if (slot.dropped) {
				continue;
			}
			const omittedBytes = slotSerializedBytes({ type: "text", text: slot.sizeOmission });
			const extraBytes = Math.max(0, slot.currentBytes - omittedBytes);
			nonMediaBytes -= extraBytes;
			if (slot.currentPart.type !== "image") {
				fixedMedia.push({ slot, extraBytes });
			}
		}
		return { nonMediaBytes, fixedMedia };
	}

	// Reserve space for the newest recordings and documents that fit with every image omitted.
	// Impossible attachments should not drive unrelated images through the resize tiers.
	private reserveFixedMedia(maxBytes: number): boolean {
		const { nonMediaBytes, fixedMedia } = this.measureFixedMedia();
		if (nonMediaBytes > maxBytes) {
			return false;
		}
		let availableBytes = maxBytes - nonMediaBytes;
		for (const { slot, extraBytes } of fixedMedia.reverse()) {
			if (extraBytes <= availableBytes) {
				availableBytes -= extraBytes;
			} else {
				this.drop(slot, slot.sizeOmission);
			}
		}
		return true;
	}

	protected async enforceRequestLimit(
		maxBytes: number,
		configured: number,
		resizeTier?: (tier?: number) => Promise<void>,
	): Promise<void> {
		const reserved = this.reserveFixedMedia(maxBytes);
		if (reserved && resizeTier) {
			// Stable model-only tiers let later turns reuse earlier encodings.
			await resizeTier();
			for (
				let tier = Math.floor(configured / 2);
				tier >= 1 && this.totalBytes > maxBytes;
				tier = Math.floor(tier / 2)
			) {
				if (tier < maxBytes) {
					await resizeTier(tier);
				}
			}
		}
		// The fixed media already fit with all images omitted. Keep those reservations.
		for (const slot of this.slots) {
			if (this.totalBytes <= maxBytes) {
				break;
			}
			if (!slot.dropped && (!reserved || slot.currentPart.type === "image")) {
				this.drop(slot, slot.sizeOmission);
			}
		}
	}
}
