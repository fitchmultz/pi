import type { ChatCompletionContentPart } from "openai/resources/chat/completions.js";
import type { DocumentAttachment, TextContent } from "../types.ts";
import { documentFilename, documentOmission } from "../utils/document.ts";

/** Both OpenAI APIs require a filename and a complete data URL for inline files. */
export function openAIFile(
	document: DocumentAttachment,
	role: "user" | "toolResult",
): ChatCompletionContentPart.File | TextContent {
	if (document.data === undefined) {
		return documentOmission(role, "model requires inline document data");
	}
	return {
		type: "file",
		file: {
			filename: documentFilename(document.filename),
			file_data: `data:${document.mimeType};base64,${document.data}`,
		},
	};
}
