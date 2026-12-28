import { hash } from "node:crypto";
import type {
	DocumentAttachment,
	InputContent,
	Message,
	TextContent,
	TranscriptContext,
	VideoContent,
} from "@earendil-works/pi-ai";
import { documentOmission } from "@earendil-works/pi-ai/utils/document";
import { videoOmission } from "@earendil-works/pi-ai/utils/transform-messages";

export type FileMedia = DocumentAttachment | VideoContent;
type Projection = FileMedia | TextContent | string;

export function fileOmission(part: FileMedia, role: "user" | "toolResult", reason: string): TextContent {
	return part.type === "video" ? videoOmission(role, reason) : documentOmission(role, reason);
}

async function projectMessageContent(
	message: Extract<Message, { role: "user" | "toolResult" }>,
	project: (part: FileMedia, role: "user" | "toolResult") => Projection | Promise<Projection>,
): Promise<InputContent[] | undefined> {
	if (!Array.isArray(message.content)) {
		return undefined;
	}
	let content: InputContent[] | undefined;
	for (let j = message.content.length - 1; j >= 0; j--) {
		const part = message.content[j];
		if (part.type !== "video" && part.type !== "document") {
			continue;
		}
		const replacement = await project(part, message.role);
		if (replacement === part) {
			continue;
		}
		content ??= message.content.slice();
		content[j] = typeof replacement === "string" ? fileOmission(part, message.role, replacement) : replacement;
	}
	return content;
}

/** Consider newest files first without changing the order of user or tool-result content. */
export async function prepareFileMedia(
	context: TranscriptContext,
	project: (part: FileMedia, role: "user" | "toolResult") => Projection | Promise<Projection>,
): Promise<TranscriptContext> {
	let messages: Message[] | undefined;
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if (message.role !== "user" && message.role !== "toolResult") {
			continue;
		}
		const content = await projectMessageContent(message, project);
		if (!content) {
			continue;
		}
		messages ??= context.messages.slice();
		messages[i] = { ...message, content };
	}
	return messages ? { ...context, messages } : context;
}

/** Interactions hashes the saved identity, independent of the request-only bytes or upload URI. */
export function canonicalFileContext(context: TranscriptContext): Promise<TranscriptContext> {
	return prepareFileMedia(context, (part) => {
		if (part.source?.kind !== "file") {
			return part;
		}
		const identity = [part.source, part.mimeType, part.options];
		if (part.type === "document") {
			identity.push(part.filename);
		}
		const digest = hash("sha256", JSON.stringify(identity));
		return { type: "text", text: `[${part.type === "video" ? "Video" : "Document"} ${digest}]` };
	});
}
