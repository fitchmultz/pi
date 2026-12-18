import { hash } from "node:crypto";
import type { InputContent, Message, TextContent, TranscriptContext, VideoContent } from "@earendil-works/pi-ai";
import { videoOmission } from "@earendil-works/pi-ai/utils/transform-messages";

type Projection = VideoContent | TextContent | string;

/** Project newest clips first so older files cannot exhaust the inline budget. Preserve transcript order. */
export async function prepareVideos(
	context: TranscriptContext,
	project: (video: VideoContent, role: "user" | "toolResult") => Projection | Promise<Projection>,
): Promise<TranscriptContext> {
	let messages: Message[] | undefined;
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) continue;
		let content: InputContent[] | undefined;
		for (let j = message.content.length - 1; j >= 0; j--) {
			const part = message.content[j];
			if (part.type !== "video") continue;
			const replacement = await project(part, message.role);
			if (replacement === part) continue;
			content ??= message.content.slice();
			content[j] = typeof replacement === "string" ? videoOmission(message.role, replacement) : replacement;
		}
		if (!content) continue;
		messages ??= context.messages.slice();
		messages[i] = { ...message, content };
	}
	return messages ? { ...context, messages } : context;
}

/** Interactions hashes the original clip identity, independent of the uploaded URI or inline fit. */
export function canonicalVideoContext(context: TranscriptContext): Promise<TranscriptContext> {
	return prepareVideos(context, (video) => {
		if (video.source?.kind !== "file") return video;
		const identity = hash("sha256", JSON.stringify([video.source, video.mimeType, video.options]));
		return { type: "text", text: `[Video ${identity}]` };
	});
}
