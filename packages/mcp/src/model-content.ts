/**
 * The model-facing content of an MCP result as pi's coding agent shows it: text and media, embedded text resources
 * as text, binary resources saved where the model can read them, and resource links that name the tool reading them.
 */

import type { McpOutputSaver } from "./output-limit.ts";
import {
	blockToLlmContent,
	type CallToolResult,
	type ContentBlock,
	type LlmContent,
	toLlmContent,
} from "./protocol/content.ts";

/** How {@link toMcpModelContent} handles what the model cannot read inline. */
export interface McpModelContentOptions {
	/** Saves binary resources other than images. Audio and video also stay inline, even without a saver. */
	saveOutput?: McpOutputSaver;
	/** The tool that reads the server's resources, which resource links then name. */
	readResourceTool?: string;
}

/**
 * Model-facing content of `server`'s result, before the output limit ({@link limitMcpContent}). A result without
 * content blocks becomes its structured content as JSON, as in {@link toLlmContent}.
 */
export async function toMcpModelContent(
	server: string,
	result: Pick<CallToolResult, "content" | "structuredContent">,
	options: McpModelContentOptions = {},
): Promise<LlmContent[]> {
	if (result.content.length === 0) return toLlmContent(result);
	return (await Promise.all(result.content.map((block) => blockToContent(server, block, options)))).flat();
}

/** Model-facing content of one block of `server`'s result. */
async function blockToContent(
	server: string,
	block: ContentBlock,
	options: McpModelContentOptions,
): Promise<LlmContent[]> {
	if (block.type === "resource_link") {
		const details = [block.mimeType, block.size === undefined ? undefined : formatSize(block.size)].filter(Boolean);
		const read = options.readResourceTool ? `. Read it with ${options.readResourceTool} (server "${server}")` : "";
		const description = block.description ? `: ${block.description}` : "";
		return [
			{
				type: "text",
				text: `[Resource ${block.uri} "${block.title ?? block.name}"${details.length > 0 ? ` (${details.join(", ")})` : ""}${description}${read}]`,
			},
		];
	}
	const inline = blockToLlmContent(block);
	if (block.type === "resource" && "blob" in block.resource && inline.type !== "image") {
		const { uri, mimeType, blob } = block.resource;
		if (isTextMimeType(mimeType)) return [{ type: "text", text: Buffer.from(blob, "base64").toString("utf8") }];
		if (!options.saveOutput) return [inline];
		const data = Buffer.from(blob, "base64");
		const kind = `${mimeType ?? "unknown type"}, ${formatSize(data.length)}`;
		let status: string;
		try {
			const path = await options.saveOutput(data, extensionOf(uri));
			status = `saved to ${path}`;
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			status = `could not be saved: ${reason}`;
		}
		const notice: LlmContent = { type: "text", text: `[Binary resource ${uri} (${kind}) ${status}]` };
		return inline.type === "text" ? [notice] : [notice, inline];
	}
	return [inline];
}

/** A byte count as pi's coding agent shows sizes: `512B`, `2.0KB`, `1.5MB`. */
function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Blobs of these types are shown as text. */
function isTextMimeType(mimeType: string | undefined): boolean {
	if (!mimeType) return false;
	const type = mimeType.split(";", 1)[0].trim().toLowerCase();
	return type.startsWith("text/") || type === "application/json" || type.endsWith("+json") || type.endsWith("+xml");
}

/** File extension for a saved binary resource: the one its URI ends in, else `.bin`. */
function extensionOf(uri: string): string {
	const path = URL.canParse(uri) ? new URL(uri).pathname : uri;
	return /\.[A-Za-z0-9]{1,8}$/.exec(path)?.[0] ?? ".bin";
}
