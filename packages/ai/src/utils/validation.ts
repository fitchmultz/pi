import {
	arr,
	type CoercingValidator,
	compile,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	parseJsonPointer,
	type Static,
	str,
	union,
	type Validator,
} from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { DocumentAttachment, Tool, ToolCall, VideoContent } from "../types.ts";

const FileSourceSchema = obj({ kind: lit("file"), path: str(), size: num(), mtimeMs: num() });
const UriSourceSchema = obj({ kind: lit("uri"), uri: str() });
const MEDIA_PAYLOAD_ALTERNATIVES = [{ required: ["data"] }, { required: ["source"] }];

const VideoOptionsSchema = obj({
	startSec: opt(num()),
	endSec: opt(num()),
	fps: opt(num()),
	resolution: opt(oneOf(["low", "high"])),
	layers: opt(arr(oneOf(["frames", "audio", "transcript"]))),
	processing: opt(oneOf(["auto", "static", "agentic"])),
});

const VideoSourceSchema = union([FileSourceSchema, UriSourceSchema, obj({ kind: lit("client"), videoId: str() })]);

export type VideoOptions = Static<typeof VideoOptionsSchema>;
export type VideoSource = Static<typeof VideoSourceSchema>;

export const VideoContentSchema = {
	type: "object",
	properties: {
		type: lit("video"),
		mimeType: str(),
		data: str(),
		source: VideoSourceSchema,
		durationSec: num({ minimum: 0 }),
		options: VideoOptionsSchema,
	},
	required: ["type", "mimeType"],
	oneOf: MEDIA_PAYLOAD_ALTERNATIVES,
};

let videoValidator: Validator | undefined;

/** Check an untyped attachment without coercion. Deferred journal previews can have empty data. */
export function isVideoContent(value: unknown): value is VideoContent {
	videoValidator ??= compile(VideoContentSchema);
	return videoValidator.check(value);
}

const DocumentOptionsSchema = obj({
	startPage: opt(int({ minimum: 1 })),
	endPage: opt(int({ minimum: 1 })),
});
const DocumentSourceSchema = union([FileSourceSchema, UriSourceSchema]);

export type DocumentOptions = Static<typeof DocumentOptionsSchema>;
export type DocumentSource = Static<typeof DocumentSourceSchema>;

export const DocumentAttachmentSchema = {
	type: "object",
	properties: {
		type: lit("document"),
		filename: str(),
		mimeType: str(),
		data: str(),
		source: DocumentSourceSchema,
		pageCount: num({ minimum: 0 }),
		resolution: oneOf(["low", "medium", "high"]),
		options: DocumentOptionsSchema,
	},
	required: ["type", "filename", "mimeType"],
	oneOf: MEDIA_PAYLOAD_ALTERNATIVES,
};

let documentValidator: Validator | undefined;

/** Validate document input at untyped boundaries, including deferred inline data. */
export function isDocumentAttachment(value: unknown): value is DocumentAttachment {
	documentValidator ??= compile(DocumentAttachmentSchema);
	return documentValidator.check(value);
}

// Match the provider error body budget without loading the HTTP error handlers in the validator.
const MAX_ARGUMENT_ECHO_CHARS = 4000;

// One compiled validator per schema object: tool schemas are long-lived, so the WeakMap drops entries with their tools.
const validatorCache = new WeakMap<object, CoercingValidator>();

function getValidator(schema: Tool["parameters"]): CoercingValidator {
	const cached = validatorCache.get(schema);
	if (cached) {
		return cached;
	}
	// A $ref that names nothing (a dangling definition in an MCP server's schema) rejects only values at its place,
	// instead of making every call of the tool fail.
	const validator = compile(schema, { formats, coerce: true, unresolvedRefs: "reject" });
	validatorCache.set(schema, validator);
	return validator;
}

/** A pi-schema error path (a JSON Pointer) as the dotted path the model sees: `/edits/0/oldText` -> `edits.0.oldText`. */
function formatValidationPath(pointer: string): string {
	return parseJsonPointer(pointer).join(".") || "root";
}

/**
 * Finds a tool by name and validates the tool call arguments against its JSON Schema
 * @param tools Array of tool definitions
 * @param toolCall The tool call from the LLM
 * @returns The validated arguments
 * @throws Error if tool is not found or validation fails
 */
export function validateToolCall(tools: Tool[], toolCall: ToolCall): any {
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		throw new Error(`Tool "${toolCall.name}" not found`);
	}
	return validateToolArguments(tool, toolCall);
}

/**
 * Validates tool call arguments against the tool's JSON Schema (any JSON Schema: pi-schema's builders, TypeBox, plain
 * objects). The arguments are coerced first (pi-schema's `parse()`): models often send `"42"` for a number, a single
 * value for an array, or `null` for an omitted optional property.
 * @param tool The tool definition with its JSON Schema
 * @param toolCall The tool call from the LLM
 * @returns The validated (and potentially coerced) arguments
 * @throws Error with formatted message if validation fails
 */
export function validateToolArguments(tool: Tool, toolCall: ToolCall): any {
	if (toolCall.argumentsError) {
		throw new Error(`Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}`);
	}
	// A copy, so tools that modify their arguments never modify the tool call in the transcript.
	const result = getValidator(tool.parameters).parse(structuredClone(toolCall.arguments));
	if (result.ok) {
		return result.value;
	}

	const errors = result.errors.map((error) => `  - ${formatValidationPath(error.path)}: ${error.message}`).join("\n");

	const message = `Validation failed for tool "${toolCall.name}":\n${errors}`;
	// The transcript already contains the call. Omit only the duplicate arguments, never the field errors.
	const received = JSON.stringify(toolCall.arguments, null, 2);
	throw new Error(
		received.length > MAX_ARGUMENT_ECHO_CHARS ? message : `${message}\n\nReceived arguments:\n${received}`,
	);
}
