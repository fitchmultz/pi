/**
 * Adapts MCP tools to pi tool definitions.
 *
 * Results map onto pi's model-facing content (text, images, audio and video). Text over 20KB keeps its start and
 * end with the middle cut out, like Codex does, and the full text is saved to a temp file the model
 * can read. Binary resources other than images are saved to temp files too, and resource links name
 * the `read_mcp_resource` tool. Codemode scripts receive the whole `CallToolResult` without `_meta`
 * (`content` blocks as sent by the server, `structuredContent`, `isError`), never truncated: it is
 * the tool's `structuredContent`, and every MCP tool declares a `CallToolResult` output schema. MCP
 * errors (`isError`) are error results for the model, but scripts still resolve to the result.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { DocumentAttachment, InputContent, JsonValue, TextContent, VideoContent } from "@earendil-works/pi-ai";
import {
	type CallToolResult,
	createMcpResultSchema,
	limitMcpContent,
	type McpOutputSaver,
	type McpRequestOptions,
	type Tool as McpTool,
	normalizeMcpInputSchema,
	toMcpModelContent,
} from "@earendil-works/pi-mcp";
import { Container, Text } from "@earendil-works/pi-tui/primitives";
import type { TSchema } from "typebox";
import type {
	ToolAnnotations,
	ToolDefinition,
	ToolExposure,
	ToolNamespace,
	ToolRenderers,
} from "../../core/extensions/types.ts";
import { READ_MCP_RESOURCE_TOOL } from "../../core/mcp-servers.ts";
import { appendToolOutputPreview, formatToolCallWithArgs, getTextOutput } from "../../core/tools/render-utils.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import type { McpExposure } from "./config.ts";

/**
 * Tool exposure of an MCP exposure. `codemode` and `deferred` both leave tools undeclared, with only
 * their namespace in the `codemode` section; they differ only in which tool the MCP extension
 * activates to reach them.
 */
export function toToolExposure(exposure: McpExposure): ToolExposure {
	return exposure === "codemode" ? "deferred" : exposure;
}

/** Visual (wrapped) result lines shown before the output is expanded. */
const OUTPUT_PREVIEW_LINES = 5;
/** Tool that reads the resources named by resource links. */
export { READ_MCP_RESOURCE_TOOL };

export interface McpToolDetails {
	server: string;
	tool: string;
	/** Temp file with the full text output, when the model-facing text was truncated. */
	fullOutputPath?: string;
}

/** Saves the full text of a truncated result, or a binary resource, to a temp file and returns its path. */
export function saveToTempFile(data: string | Uint8Array, extension: string): Promise<string> {
	return writeOutputFile("pi-mcp", extension, data);
}

export interface McpToolCaller {
	callTool(name: string, args: Record<string, unknown>, options: McpRequestOptions): Promise<CallToolResult>;
}

function textOf(content: readonly InputContent[]): string {
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

export interface ConvertMcpResultOptions {
	/** Saves truncated text and binary resources. Default: a temp file. */
	saveOutput?: McpOutputSaver;
	/** Whether the server's resources can be read with `read_mcp_resource`, which resource links then name. */
	readableResources?: boolean;
}

/** Project an MCP blob only when the tool also delivered the corresponding native attachment. */
export function projectMcpResource(
	value: unknown,
	content: readonly InputContent[],
	issue: (attachment: VideoContent | DocumentAttachment) => object,
): unknown {
	// Structured tool output is arbitrary JSON. An embedded resource authorizes bytes, never a local path.
	if (!value || typeof value !== "object" || !("blob" in value) || !("mimeType" in value)) return value;
	const { blob, ...metadata } = value;
	if (typeof blob !== "string") return value;
	const attachment = content.find(
		(item): item is VideoContent | DocumentAttachment =>
			(item.type === "video" || item.type === "document") && item.data === blob && item.mimeType === value.mimeType,
	);
	return attachment ? { ...metadata, ...issue(attachment) } : value;
}

/** Convert an MCP result. `isError` results become error results that keep the structured result. */
export async function convertMcpResult(
	server: string,
	tool: string,
	result: CallToolResult,
	options: ConvertMcpResultOptions = {},
): Promise<AgentToolResult<McpToolDetails>> {
	const saveOutput = options.saveOutput ?? saveToTempFile;
	const converted = await toMcpModelContent(server, result, {
		saveOutput,
		...(options.readableResources ? { readResourceTool: READ_MCP_RESOURCE_TOOL } : {}),
	});
	if (result.isError && textOf(converted) === "") {
		converted.push({ type: "text", text: `MCP tool ${server}/${tool} returned an error` });
	}
	const { content, fullOutputPath } = await limitMcpContent(converted, saveOutput);
	const { _meta: _ignored, ...scriptResult } = result;
	return {
		content,
		details: { server, tool, ...(fullOutputPath ? { fullOutputPath } : {}) },
		structuredContent: scriptResult as unknown as JsonValue,
		...(result.isError ? { isError: true } : {}),
	};
}

const ANNOTATION_HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

/** The boolean hints of an MCP tool's annotations, or undefined when it has none. */
function toToolAnnotations(tool: McpTool): ToolAnnotations | undefined {
	const annotations: ToolAnnotations = {};
	for (const hint of ANNOTATION_HINTS) {
		const value = tool.annotations?.[hint];
		if (typeof value === "boolean") annotations[hint] = value;
	}
	return Object.keys(annotations).length > 0 ? annotations : undefined;
}

export function createMcpToolDefinition(options: {
	server: string;
	tool: McpTool;
	name: string;
	exposure: ToolExposure;
	namespace: ToolNamespace;
	timeoutMs: number;
	getClient: () => Promise<McpToolCaller>;
	/** Whether `read_mcp_resource` can read the server's resources. */
	readableResources?: () => boolean;
}): ToolDefinition<TSchema, McpToolDetails> {
	const { server, tool } = options;
	const title = tool.title ?? tool.annotations?.title;
	const annotations = toToolAnnotations(tool);
	const label = `${server}/${tool.name}`;
	return {
		name: options.name,
		label,
		description: tool.description?.trim() || title || `MCP tool ${tool.name} from server ${server}`,
		// An object schema, which is what TypeBox schemas are at runtime.
		parameters: normalizeMcpInputSchema(tool.inputSchema) as unknown as TSchema,
		// A JSON schema object, which is what TypeBox schemas are at runtime.
		outputSchema: createMcpResultSchema(tool.outputSchema) as unknown as TSchema,
		exposure: options.exposure,
		namespace: options.namespace,
		...(annotations ? { annotations } : {}),
		...createMcpToolRenderers(label),
		async execute(_toolCallId, params, signal, onUpdate) {
			const client = await options.getClient();
			const result = await client.callTool(tool.name, (params ?? {}) as Record<string, unknown>, {
				signal,
				timeoutMs: options.timeoutMs,
				onProgress: (progress) => {
					const total = progress.total === undefined ? "" : `/${progress.total}`;
					const text = progress.message ?? `Progress ${progress.progress}${total}`;
					onUpdate?.({ content: [{ type: "text", text }], details: { server, tool: tool.name } });
				},
			});
			return convertMcpResult(server, tool.name, result, { readableResources: options.readableResources?.() });
		},
	};
}

/** Renderers of calls to an MCP tool, labeled `server/tool`, also used before the tool is registered. */
export function createMcpToolRenderers(label: string): ToolRenderers {
	return {
		renderCall(args, theme, context) {
			const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			component.setText(formatToolCallWithArgs(label, args, theme, context));
			return component;
		},
		renderResult(result, options, theme, context) {
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			component.clear();
			appendToolOutputPreview(component, getTextOutput(result, context.showImages).trim(), {
				expanded: options.expanded,
				isError: context.isError,
				maxVisualLines: OUTPUT_PREVIEW_LINES,
				fullOutputPath: (result.details as McpToolDetails | undefined)?.fullOutputPath,
				theme,
				keyHint: context.keyHint,
			});
			return component;
		},
	};
}
