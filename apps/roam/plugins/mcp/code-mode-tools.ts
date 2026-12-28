// How an MCP server's tools, resources, and script-saved media look in code mode on a session's worker, for server
// things and `mcp.json` servers alike. Media above the inline threshold (and all video and document payloads) are
// persisted into Durable's `MediaBlobStore` as `StoredMedia` so raw base64 is never duplicated across tool outputs or
// `NestedCallDoc`, and Durable code mode issues opaque per-run attachment handles for scripts.

import { createHash } from "node:crypto";
import {
	arr,
	type Context,
	described,
	type JsonObject,
	type JsonValue,
	num,
	obj,
	oneOf,
	opt,
	str,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import {
	assertSupportedMedia,
	type CallToolResult,
	createMcpResultSchema,
	detectMediaMime,
	documentFilename,
	type ExecutionEnv,
	isStoredMedia,
	type McpClient,
	MEDIA_INLINE_MAX_BYTES,
	type MediaBlobDescriptor,
	type MediaBlobRef,
	type MediaBlobStore,
	type MediaKind,
	mcpServerSummary,
	mediaPlaceholder,
	mediaReader,
	normalizeMcpInputSchema,
	type PersistedContent,
	type StoredMedia,
	type ToolExecutionApi,
	type ToolNamespace,
	toMcpModelContent,
} from "@earendil-works/pi-roam/v1/worker";
import { type CodeModeTool, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import type { McpTool } from "./contract.ts";

/** Code-mode tool name for persisting script-produced media/output as a blob-backed attachment. */
export const SAVE_MCP_OUTPUT_TOOL = "save_mcp_output";

/** Code-mode tool name for listing MCP resources across connected servers without downloading bytes. */
export const LIST_MCP_RESOURCES_TOOL = "list_mcp_resources";

/** Code-mode tool name for reading an MCP resource with byte sniffing and blob-backed media projection. */
export const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";

/** One MCP resource entry returned by `McpClient.listResources` / `listResourcesPage`. */
export type McpResource = Awaited<ReturnType<McpClient["listResources"]>>[number];

/** One page returned by `McpClient.listResourcesPage`. */
export type McpListResourcesResult = Awaited<ReturnType<McpClient["listResourcesPage"]>>;

/** Result returned by `McpClient.readResource`. */
export type McpReadResourceResult = Awaited<ReturnType<McpClient["readResource"]>>;

/** A connected MCP server capable of listing and reading resources. */
export type McpResourceServer = {
	readonly name: string;
	readonly part?: string;
	listResources(cursor: string | undefined, all: boolean, context: Context): Promise<McpListResourcesResult>;
	readResource(uri: string, context: Context): Promise<McpReadResourceResult>;
};

/** Attachment summary attached to tool `details.attachments` for transcript cards (never carries `blobRef`). */
export type McpAttachmentDetail = {
	readonly handle: string;
	readonly mimeType: string;
	readonly filename?: string;
};

/** Options for converting an MCP `CallToolResult` into code-mode output and structured output. */
export type AnswerOfOptions = {
	readonly media?: MediaBlobStore;
	readonly readResourceTool?: string;
	readonly saveToFile?: (name: string, bytes: Uint8Array) => Promise<string | undefined>;
	readonly issueHandle?: (media: StoredMedia) => string;
};

/** Options for `saveMcpOutputTool` and `readMcpResourceTool`. */
export type McpMediaToolOptions = {
	readonly issueHandle?: (media: StoredMedia) => string;
};

/**
 * A server's name as a name part: everything but letters and digits as `_`, as pi names MCP tools, one `_` at most in
 * a row and none at the ends (a `__` would read as the namespace's end), at most `MAX_PART` characters (a tool's name
 * keeps its namespace whole when pi-mcp shortens it to 64).
 */
export function namePart(name: string): string {
	const part = name
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_|_$/g, "")
		.slice(0, MAX_PART)
		.replace(/_$/, "");
	return part === "" ? "server" : part;
}

/** The longest server part of a tool's name. */
const MAX_PART = 30;

/**
 * `plain` with a short hash of `seed` after it (6 hex digits, 2 more while that is in `taken`), added to `taken`: a
 * part no other server has, stable whatever else is held.
 */
export function hashedPart(plain: string, seed: string, taken: Set<string>): string {
	const hash = createHash("sha256").update(seed).digest("hex");
	let length = 6;
	while (taken.has(`${plain}_${hash.slice(0, length)}`)) length += 2;
	const part = `${plain}_${hash.slice(0, length)}`;
	taken.add(part);
	return part;
}

/** The longest summary a server's namespace shows, as in pi. */
const MAX_SUMMARY_CHARS = 250;

/**
 * The namespace of server `name` whose tools' names start with `part`: `mcp__<part>`, its name and one-line summary
 * (from `description`, what its configuration says of it, `""`: nothing, else its instructions), and its instructions.
 */
export function namespaceOf(part: string, name: string, description: string, instructions: string): ToolNamespace {
	const summary = [...mcpServerSummary(description === "" ? undefined : description, instructions)];
	const line =
		summary.length <= MAX_SUMMARY_CHARS
			? summary.join("")
			: `${summary
					.slice(0, MAX_SUMMARY_CHARS - 1)
					.join("")
					.trimEnd()}…`;
	return {
		name: `mcp__${part}`,
		description: line === "" ? `The MCP server "${name}".` : `The MCP server "${name}": ${line}`,
		...(instructions === "" ? {} : { instructions }),
	};
}

/** Whether `value`, a server's JSON, is a JSON object (trust boundary: what the server listed). */
export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Tool `tool` of server `server` as code mode declares it: its description, its input schema (`schema`) as its
 * parameters, and the schema of its structured output (its own output schema, `output`, types `structuredContent`).
 */
export function toolShape(server: string, tool: McpTool, schema: Record<string, unknown>, output: unknown) {
	return {
		description: tool.description.trim() || tool.title.trim() || `The MCP tool ${tool.name} of ${server}.`,
		parameters: normalizeMcpInputSchema(schema),
		structuredOutputSchema: createMcpResultSchema(isObject(output) ? output : undefined),
	};
}

/**
 * Verifies a single `PersistedContent` part against `media`, turning missing or corrupt blobs into deterministic
 * placeholders (`[<Kind> unavailable: missing|corrupt blob <ref>]`).
 */
export async function projectMediaPart(part: PersistedContent, media: MediaBlobStore): Promise<PersistedContent> {
	if (!isStoredMedia(part)) return part;
	const state = await media.verify(part.blobRef);
	if (state.kind === "present") return part;
	return mediaPlaceholder(part.type, part.blobRef, state.kind);
}

/** Verifies every `StoredMedia` part in `content`, replacing missing or corrupt blobs with deterministic placeholders. */
export function projectMediaContent(
	content: readonly PersistedContent[],
	media: MediaBlobStore,
): Promise<PersistedContent[]> {
	return Promise.all(content.map((part) => projectMediaPart(part, media)));
}

/**
 * The answer of tool `tool` of server `server` to a script: `called`, the server's result, as code mode takes it.
 * When `options.media` is provided, video/document and oversized image/audio payloads are persisted into Durable blobs
 * and raw base64 is removed from both `output` and `structuredOutput` (avoiding duplication in `NestedCallDoc`).
 */
export async function answerOf(
	server: string,
	tool: string,
	called: unknown,
	options: AnswerOfOptions = {},
): Promise<
	{
		readonly output: PersistedContent[];
		readonly structuredOutput: JsonValue;
		readonly details?: JsonValue;
	} & ({ readonly isError: true } | { readonly isError: false })
> {
	// The server's answer to `tools/call`, as pi-mcp's client gave it (its result schema checked it).
	const result = called as CallToolResult;
	if (options.media === undefined) {
		const content = await toMcpModelContent(server, result, {
			...(options.readResourceTool === undefined ? {} : { readResourceTool: options.readResourceTool }),
		});
		if (result.isError === true && !content.some((block) => block.type === "text" && block.text.trim() !== "")) {
			content.push({ type: "text", text: `The MCP tool ${server}/${tool} failed.` });
		}
		const { _meta: _dropped, ...whole } = result;
		return {
			output: content,
			isError: result.isError === true,
			// The result arrived as JSON; its types are interfaces, without the index signature `JsonValue` asks for.
			structuredOutput: whole as unknown as JsonValue,
		};
	}

	const output: PersistedContent[] = [];
	const sanitizedContent: JsonValue[] = [];
	const attachments: McpAttachmentDetail[] = [];

	if (result.content.length === 0) {
		if (result.structuredContent !== undefined) {
			output.push({ type: "text", text: JSON.stringify(result.structuredContent, null, 2) });
		}
	} else {
		for (const block of result.content) {
			if (block.type === "text") {
				output.push({ type: "text", text: block.text });
				sanitizedContent.push({ type: "text", text: block.text });
				continue;
			}
			if (block.type === "resource_link") {
				const text = formatResourceLink(server, block, options.readResourceTool);
				output.push({ type: "text", text });
				const { _meta: _m, ...link } = block;
				sanitizedContent.push(link as unknown as JsonValue);
				continue;
			}
			if (block.type === "image" || block.type === "audio") {
				const bytes = decodeBase64(block.data);
				const projected = await ingestBinaryPayload(bytes, {
					declaredMimeType: block.mimeType,
					media: options.media,
					forceExternalize: false,
					issueHandle: options.issueHandle,
				});
				output.push(projected.output);
				sanitizedContent.push(projected.structured);
				if (projected.attachment !== undefined) attachments.push(projected.attachment);
				continue;
			}
			if (block.type === "resource") {
				const resource = block.resource;
				if ("text" in resource) {
					output.push({ type: "text", text: resource.text });
					const { _meta: _m, ...kept } = resource;
					sanitizedContent.push({ type: "resource", resource: kept as unknown as JsonValue });
					continue;
				}
				const projected = await ingestResourceBlob(resource, {
					media: options.media,
					saveToFile: options.saveToFile,
					issueHandle: options.issueHandle,
				});
				output.push(projected.output);
				sanitizedContent.push({ type: "resource", resource: projected.structured });
				if (projected.attachment !== undefined) attachments.push(projected.attachment);
				continue;
			}
			const fallback = {
				type: "text",
				text: `[unsupported MCP content ${(block as { type: string }).type}]`,
			} as const;
			output.push(fallback);
			sanitizedContent.push(fallback);
		}
	}

	if (result.isError === true && !output.some((block) => block.type === "text" && block.text.trim() !== "")) {
		output.push({ type: "text", text: `The MCP tool ${server}/${tool} failed.` });
	}

	const structured: JsonObject = {
		content: sanitizedContent,
		...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent as JsonValue }),
		...(result.isError === undefined ? {} : { isError: result.isError }),
	};

	return {
		output,
		isError: result.isError === true,
		structuredOutput: structured,
		...(attachments.length > 0 ? { details: { attachments } as JsonValue } : {}),
	};
}

/** Schema of one attachment returned by `save_mcp_output`. */
const SAVE_OUTPUT_RESULT = union([
	obj({
		type: oneOf("image", "audio", "video", "document"),
		handle: opt(str()),
		blobRef: opt(str()),
		sha256: opt(str()),
		mimeType: str(),
		size: num(),
		filename: opt(str()),
		path: opt(str()),
		note: opt(str()),
	}),
	obj({
		path: str(),
		size: num(),
		filename: opt(str()),
		note: opt(str()),
	}),
]);

/** Arguments accepted by `save_mcp_output` / `saveOutputMedia`. */
export type SaveOutputArgs = {
	readonly data: string | readonly number[];
	readonly encoding?: "base64" | "utf8";
	readonly mimeType?: string;
	readonly filename?: string;
	readonly name?: string;
	readonly path?: string;
	readonly note?: string;
};

/** Persists a script-produced media payload or output file into `media` (and optional `env` path). */
export async function saveOutputMedia(
	args: SaveOutputArgs,
	options: {
		readonly media: MediaBlobStore;
		readonly env?: ExecutionEnv;
		readonly context: Context;
		readonly issueHandle?: (media: StoredMedia) => string;
	},
) {
	const filename = normalizeOptionalString(args.filename ?? args.name);
	const note = normalizeOptionalString(args.note);
	let requestedPath: string | undefined;
	if (args.path !== undefined) {
		if (args.path.trim() === "") {
			throw new TypeError("save_mcp_output: path must be a non-empty file path");
		}
		requestedPath = args.path;
	}
	const decoded = decodeSaveOutputData(args.data, args.encoding, normalizeOptionalString(args.mimeType));
	if (requestedPath !== undefined && options.env === undefined) {
		throw new Error(`save_mcp_output: cannot write ${requestedPath}: no execution environment available`);
	}

	const detected = await sniffOrValidateMedia(decoded.bytes, decoded.declaredMimeType, filename);
	let savedPath: string | undefined;
	if (requestedPath !== undefined && options.env !== undefined) {
		const written = await options.env.writeFile(requestedPath, decoded.bytes, options.context);
		if (!written.ok) throw new Error(`save_mcp_output: could not write ${requestedPath}: ${written.error.message}`);
		savedPath = requestedPath;
	}

	if (detected === undefined) {
		if (savedPath === undefined && options.env !== undefined) {
			const temp = await options.env.createTempDir("pi-mcp-output-", options.context);
			if (!temp.ok) throw new Error(`save_mcp_output: could not create output directory: ${temp.error.message}`);
			const leaf = sanitizeLeaf(filename ?? "output.bin");
			const target = `${temp.value}/${leaf}`;
			const written = await options.env.writeFile(target, decoded.bytes, options.context);
			if (!written.ok) throw new Error(`save_mcp_output: could not write ${target}: ${written.error.message}`);
			savedPath = target;
		}
		if (savedPath === undefined) {
			throw new TypeError(
				`${filename ?? "save_mcp_output"}: unsupported media format and no execution environment to save raw file`,
			);
		}
		const filePayload = {
			path: savedPath,
			size: decoded.bytes.byteLength,
			...(filename === undefined ? {} : { filename }),
			...(note === undefined ? {} : { note }),
		};
		return {
			output: [
				{
					type: "text" as const,
					text: note ?? `Saved output to ${savedPath} (${formatSize(decoded.bytes.byteLength)}).`,
				},
			],
			structuredOutput: filePayload,
		};
	}

	const kind = assertSupportedMedia(detected);
	const resolvedName = filename ?? (kind === "document" ? defaultFilename(detected) : undefined);
	const descriptor = await options.media.put(decoded.bytes, {
		mimeType: detected,
		...(resolvedName === undefined ? {} : { filename: resolvedName }),
	});
	const stored = toStoredMedia(kind, descriptor, resolvedName);
	const handle = options.issueHandle?.(stored);

	const output: PersistedContent[] = [stored];
	if (note !== undefined) output.push({ type: "text", text: note });
	else if (savedPath !== undefined) {
		output.push({
			type: "text",
			text: `Saved ${resolvedName ?? kind} (${detected}, ${formatSize(descriptor.size)}) to ${savedPath}.`,
		});
	}

	const structured =
		handle !== undefined
			? {
					type: stored.type,
					handle,
					mimeType: stored.mimeType,
					size: stored.size,
					...(resolvedName === undefined ? {} : { filename: resolvedName }),
					...(savedPath === undefined ? {} : { path: savedPath }),
					...(note === undefined ? {} : { note }),
				}
			: {
					type: stored.type,
					blobRef: stored.blobRef,
					sha256: stored.sha256,
					mimeType: stored.mimeType,
					size: stored.size,
					...(resolvedName === undefined ? {} : { filename: resolvedName }),
					...(savedPath === undefined ? {} : { path: savedPath }),
					...(note === undefined ? {} : { note }),
				};

	return {
		output,
		structuredOutput: structured,
		...(handle === undefined
			? {}
			: {
					details: {
						attachments: [
							{
								handle,
								mimeType: stored.mimeType,
								...(resolvedName === undefined ? {} : { filename: resolvedName }),
							},
						],
					} as JsonValue,
				}),
	};
}

/**
 * Code-mode tool `save_mcp_output`: persists a script-produced PDF, video, audio, image, or document into Durable's
 * `MediaBlobStore` and returns a blob-backed attachment (projected by Durable code mode to an opaque handle plus
 * metadata and optional saved path).
 */
export function saveMcpOutputTool(options: McpMediaToolOptions = {}): CodeModeTool {
	return defineTool({
		name: SAVE_MCP_OUTPUT_TOOL,
		description:
			"Save media as an attachment or write a file. Pass one object: tools.save_mcp_output({ data, path?, filename?, encoding? }). Writes path verbatim in the execution environment; use the saveOutput global for the run output directory. Media results include a handle for this run.",
		parameters: obj({
			data: described(
				union([str(), arr(num())]),
				'Payload bytes as a base64 string, data:<mime>;base64,... URI, byte array (0-255), or UTF-8 string when encoding is "utf8".',
			),
			encoding: opt(described(oneOf("base64", "utf8"), 'Encoding of string data (default "base64").')),
			mimeType: opt(described(str(), "Optional declared MIME type, verified against sniffed bytes.")),
			filename: opt(described(str(), "Filename for the saved output (e.g. report.pdf, clip.mp4).")),
			name: opt(described(str(), "Alias for filename.")),
			path: opt(
				described(
					str(),
					"Exact destination in the execution environment, relative or absolute. Omit to store media without writing a file.",
				),
			),
			note: opt(described(str(), "Optional note to include with the attachment.")),
		}),
		structuredOutputSchema: SAVE_OUTPUT_RESULT,
		execute: (args, api, context) =>
			saveOutputMedia(args, {
				media: api.media,
				env: api.env,
				context,
				issueHandle: options.issueHandle,
			}),
	});
}

const LIST_RESOURCES_RESULT = obj({
	server: opt(str()),
	resources: arr(
		obj({
			server: str(),
			uri: str(),
			name: str(),
			title: opt(str()),
			description: opt(str()),
			mimeType: opt(str()),
			size: opt(num()),
		}),
	),
	nextCursor: opt(str()),
	errors: opt(arr(obj({ server: str(), error: str() }))),
});

/** Lists MCP resources across `servers` without downloading any resource bytes. */
export async function listMcpResources(
	args: { readonly server?: string; readonly cursor?: string },
	servers: readonly McpResourceServer[],
	context: Context,
) {
	const serverName = normalizeOptionalString(args.server);
	// Cursors are strictly opaque MCP pagination tokens; never trim or normalize whitespace.
	const cursor = args.cursor;

	if (serverName !== undefined) {
		const target = findResourceServer(servers, serverName);
		const page = await target.listResources(cursor, false, context);
		const resources = page.resources.filter(isVisibleResource).map((item) => toListedResource(target.name, item));
		const payload = {
			server: target.name,
			resources,
			...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
		};
		return {
			output: [{ type: "text" as const, text: JSON.stringify(payload) }],
			structuredOutput: payload,
		};
	}

	if (cursor !== undefined) {
		throw new Error("cursor can only be used when a server is specified");
	}

	const ordered = [...servers].sort((a, b) => a.name.localeCompare(b.name));
	const settled = await Promise.allSettled(ordered.map((server) => server.listResources(undefined, true, context)));
	const resources: ListedResourceRow[] = [];
	const errors: { server: string; error: string }[] = [];
	settled.forEach((result, index) => {
		const server = ordered[index]!;
		if (result.status === "fulfilled") {
			resources.push(
				...result.value.resources.filter(isVisibleResource).map((item) => toListedResource(server.name, item)),
			);
		} else {
			errors.push({ server: server.name, error: errorMessage(result.reason) });
		}
	});
	const payload = {
		resources,
		...(errors.length > 0 ? { errors } : {}),
	};
	return {
		output: [{ type: "text" as const, text: JSON.stringify(payload) }],
		structuredOutput: payload,
	};
}

/**
 * Code-mode tool `list_mcp_resources`: lists resource URI, name, MIME type, and size from connected MCP servers
 * without downloading any resource bytes.
 */
export function listMcpResourcesTool(
	resolveServers: (
		api: ToolExecutionApi,
		context: Context,
		targetServer?: string,
	) => readonly McpResourceServer[] | Promise<readonly McpResourceServer[]>,
): CodeModeTool {
	return defineTool({
		name: LIST_MCP_RESOURCES_TOOL,
		description:
			"Lists resources exposed by connected MCP servers (URI, name, MIME type, and size) without downloading resource bytes.",
		parameters: obj({
			server: opt(described(str(), "MCP server name. Omit to list every connected server with resources.")),
			cursor: opt(described(str(), "Opaque pagination cursor from a previous call with the same server.")),
		}),
		structuredOutputSchema: LIST_RESOURCES_RESULT,
		execute: async (args, api, context) =>
			listMcpResources(args, await resolveServers(api, context, normalizeOptionalString(args.server)), context),
	});
}

const READ_RESOURCE_RESULT = obj({
	server: str(),
	uri: str(),
	contents: arr(unknown()),
});

/** Reads one MCP resource from `servers`, validating MIME from bytes and persisting media into `media`. */
export async function readMcpResource(
	args: { readonly server: string; readonly uri: string },
	servers: readonly McpResourceServer[],
	options: {
		readonly media: MediaBlobStore;
		readonly context: Context;
		readonly issueHandle?: (media: StoredMedia) => string;
	},
) {
	const target = findResourceServer(servers, args.server.trim());
	const result = await target.readResource(args.uri, options.context);

	const output: PersistedContent[] = [];
	const contents: JsonValue[] = [];
	const attachments: McpAttachmentDetail[] = [];

	for (const item of result.contents) {
		if ("text" in item) {
			output.push({ type: "text", text: item.text });
			contents.push({
				uri: item.uri,
				...(item.mimeType === undefined ? {} : { mimeType: item.mimeType }),
				text: item.text,
			});
			continue;
		}
		const projected = await ingestResourceBlob(item, {
			media: options.media,
			issueHandle: options.issueHandle,
		});
		output.push(projected.output);
		contents.push(projected.structured);
		if (projected.attachment !== undefined) attachments.push(projected.attachment);
	}

	const verifiedOutput = await projectMediaContent(output, options.media);
	const payload = {
		server: target.name,
		uri: args.uri,
		contents,
	};
	return {
		output: verifiedOutput,
		structuredOutput: payload,
		...(attachments.length > 0 ? { details: { attachments } as JsonValue } : {}),
	};
}

/**
 * Code-mode tool `read_mcp_resource`: fetches an MCP resource, sniffs returned bytes, validates declared MIME, and
 * projects images/audio/video/documents into inline (<=32 KiB image/audio) or blob-backed `StoredMedia` blocks.
 * Never emits base64 PDFs/videos or `[Document unavailable]` placeholders.
 */
export function readMcpResourceTool(
	resolveServers: (
		api: ToolExecutionApi,
		context: Context,
		targetServer?: string,
	) => readonly McpResourceServer[] | Promise<readonly McpResourceServer[]>,
	options: McpMediaToolOptions = {},
): CodeModeTool {
	return defineTool({
		name: READ_MCP_RESOURCE_TOOL,
		description:
			"Reads a specific MCP resource by server and URI, validating MIME from bytes and projecting PDFs, videos, audio, and images into blob-backed handles or small inline media.",
		parameters: obj({
			server: described(
				str({ min: 1 }),
				"MCP server name matching the 'server' field returned by list_mcp_resources.",
			),
			uri: described(str({ min: 1 }), "Resource URI to read matching a 'uri' returned by list_mcp_resources."),
		}),
		structuredOutputSchema: READ_RESOURCE_RESULT,
		execute: async (args, api, context) =>
			readMcpResource(args, await resolveServers(api, context, args.server.trim()), {
				media: api.media,
				context,
				issueHandle: options.issueHandle,
			}),
	});
}

/** Projects a `StoredMedia` block for `structuredOutput` (with opaque `handle` when provided, never raw base64). */
export function projectStructuredMedia(
	stored: StoredMedia,
	extra: {
		readonly uri?: string;
		readonly filename?: string;
		readonly path?: string;
		readonly note?: string;
		readonly handle?: string;
	} = {},
): JsonObject {
	const filename = extra.filename ?? (stored.type === "document" ? stored.filename : undefined);
	if (extra.handle !== undefined) {
		return {
			type: stored.type,
			handle: extra.handle,
			mimeType: stored.mimeType,
			size: stored.size,
			...(filename === undefined ? {} : { filename }),
			...(extra.path === undefined ? {} : { path: extra.path }),
			...(extra.note === undefined ? {} : { note: extra.note }),
			...(extra.uri === undefined ? {} : { uri: extra.uri }),
		};
	}
	return {
		type: stored.type,
		blobRef: stored.blobRef,
		sha256: stored.sha256,
		size: stored.size,
		mimeType: stored.mimeType,
		...(filename === undefined ? {} : { filename }),
		...(extra.path === undefined ? {} : { path: extra.path }),
		...(extra.note === undefined ? {} : { note: extra.note }),
		...(extra.uri === undefined ? {} : { uri: extra.uri }),
	};
}

type ListedResourceRow = {
	readonly server: string;
	readonly uri: string;
	readonly name: string;
	readonly title?: string;
	readonly description?: string;
	readonly mimeType?: string;
	readonly size?: number;
};

type ProjectedPayload = {
	readonly output: PersistedContent;
	readonly structured: JsonValue;
	readonly stored?: StoredMedia;
	readonly attachment?: McpAttachmentDetail;
};

async function ingestResourceBlob(
	resource: { readonly uri: string; readonly mimeType?: string; readonly blob: string },
	options: {
		readonly media: MediaBlobStore;
		readonly saveToFile?: (name: string, bytes: Uint8Array) => Promise<string | undefined>;
		readonly issueHandle?: (media: StoredMedia) => string;
	},
): Promise<ProjectedPayload> {
	const bytes = decodeBase64(resource.blob);
	// Sniff magic bytes before honoring text-like MIME declarations so binary media (PDF, image, audio, video)
	// mislabeled as `text/plain` is detected and stored as media rather than decoded into garbled UTF-8 text.
	const sniffed = await detectMediaMime(mediaReader(bytes));
	if (sniffed === undefined && isTextMimeType(resource.mimeType)) {
		const text = new TextDecoder().decode(bytes);
		return {
			output: { type: "text", text },
			structured: {
				uri: resource.uri,
				...(resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }),
				text,
			},
		};
	}

	const filename = filenameFromUri(resource.uri);
	const declaredMimeType = sniffed !== undefined && isTextMimeType(resource.mimeType) ? undefined : resource.mimeType;
	return ingestBinaryPayload(bytes, {
		declaredMimeType,
		filename,
		uri: resource.uri,
		originalBlob: resource.blob,
		media: options.media,
		forceExternalize: false,
		saveToFile: options.saveToFile,
		issueHandle: options.issueHandle,
	});
}

async function ingestBinaryPayload(
	bytes: Uint8Array,
	options: {
		readonly declaredMimeType?: string;
		readonly filename?: string;
		readonly uri?: string;
		readonly originalBlob?: string;
		readonly media: MediaBlobStore;
		readonly forceExternalize: boolean;
		readonly saveToFile?: (name: string, bytes: Uint8Array) => Promise<string | undefined>;
		readonly issueHandle?: (media: StoredMedia) => string;
	},
): Promise<ProjectedPayload> {
	const detected = await sniffOrValidateMedia(bytes, options.declaredMimeType, options.filename ?? options.uri);
	if (detected === undefined) {
		const mime = options.declaredMimeType ?? "application/octet-stream";
		const label = options.uri ?? options.filename ?? "binary";
		let savedPath: string | undefined;
		if (options.saveToFile !== undefined) {
			savedPath = await options.saveToFile(options.filename ?? `resource${extensionOf(label)}`, bytes);
		}
		const text =
			savedPath === undefined
				? `[Binary resource ${label} (${mime}, ${formatSize(bytes.byteLength)}) omitted]`
				: `[Binary resource ${label} (${mime}, ${formatSize(bytes.byteLength)}) saved to ${savedPath}]`;
		return {
			output: { type: "text", text },
			structured: {
				...(options.uri === undefined ? {} : { uri: options.uri }),
				...(options.declaredMimeType === undefined ? {} : { mimeType: options.declaredMimeType }),
				...(savedPath === undefined
					? { blob: options.originalBlob ?? encodeBase64(bytes) }
					: { size: bytes.byteLength, path: savedPath }),
			},
		};
	}

	const kind = assertSupportedMedia(detected);
	const shouldStore =
		options.forceExternalize || kind === "video" || kind === "document" || bytes.byteLength > MEDIA_INLINE_MAX_BYTES;
	if (!shouldStore && (kind === "image" || kind === "audio")) {
		const inline = { type: kind, data: encodeBase64(bytes), mimeType: detected } as const;
		const label = options.uri ?? options.filename;
		// Keep the single inline base64 payload in `structuredOutput` (for script byte access and `show()` projection),
		// and a concise text summary in `output` so raw base64 is never duplicated.
		return {
			output: {
				type: "text",
				text: `[Inline ${kind}${label === undefined ? "" : ` ${label}`} (${detected}, ${formatSize(bytes.byteLength)})]`,
			},
			structured: {
				...inline,
				...(options.uri === undefined ? {} : { uri: options.uri }),
			},
		};
	}

	const resolvedName = options.filename ?? (kind === "document" ? defaultFilename(detected, options.uri) : undefined);
	const descriptor = await options.media.put(bytes, {
		mimeType: detected,
		...(resolvedName === undefined ? {} : { filename: resolvedName }),
	});
	const stored = toStoredMedia(kind, descriptor, resolvedName);
	const handle = options.issueHandle?.(stored);
	return {
		output: stored,
		stored,
		structured: projectStructuredMedia(stored, {
			...(options.uri === undefined ? {} : { uri: options.uri }),
			...(resolvedName === undefined ? {} : { filename: resolvedName }),
			...(handle === undefined ? {} : { handle }),
		}),
		...(handle === undefined
			? {}
			: {
					attachment: {
						handle,
						mimeType: stored.mimeType,
						...(resolvedName === undefined ? {} : { filename: resolvedName }),
					},
				}),
	};
}

/**
 * Sniffs bytes and validates any declared media MIME type.
 * Accurate non-media MIME declarations (e.g. `text/plain`, `application/json`, `application/gzip`) on non-media bytes
 * return `undefined` without throwing so callers can route to text/file/binary fallbacks, while any contradiction
 * against sniffed media or declared supported media types still rejects via `detectMediaMime`.
 */
async function sniffOrValidateMedia(
	bytes: Uint8Array,
	declaredMimeType: string | undefined,
	filename: string | undefined,
): Promise<string | undefined> {
	const reader = mediaReader(bytes);
	const sniffed = await detectMediaMime(reader);
	if (sniffed !== undefined) {
		return detectMediaMime(reader, declaredMimeType, filename);
	}
	if (declaredMimeType !== undefined && isDeclaredSupportedMedia(declaredMimeType)) {
		return detectMediaMime(reader, declaredMimeType, filename);
	}
	return undefined;
}

const DECLARED_MEDIA_ALIASES: Record<string, string> = {
	"image/jpg": "image/jpeg",
	"audio/wave": "audio/wav",
	"audio/vnd.wave": "audio/wav",
	"audio/x-wav": "audio/wav",
	"audio/mp3": "audio/mpeg",
	"audio/x-mp3": "audio/mpeg",
	"audio/x-flac": "audio/flac",
	"audio/m4a": "audio/mp4",
	"audio/x-m4a": "audio/mp4",
	"application/ogg": "audio/ogg",
	"video/mov": "video/quicktime",
	"video/m4v": "video/x-m4v",
	"application/x-zip-compressed": "application/zip",
};

function isDeclaredSupportedMedia(declaredMimeType: string): boolean {
	const base = declaredMimeType.split(";", 1)[0]!.trim().toLowerCase();
	if (base === "" || base === "application/octet-stream") return false;
	const canonical = DECLARED_MEDIA_ALIASES[base] ?? base;
	try {
		assertSupportedMedia(canonical);
		return true;
	} catch {
		return false;
	}
}

function toStoredMedia(kind: MediaKind, descriptor: MediaBlobDescriptor, filename?: string): StoredMedia {
	if (kind === "document") {
		return {
			type: "document",
			mimeType: descriptor.mimeType,
			filename: descriptor.filename ?? filename ?? "document",
			blobRef: descriptor.ref,
			sha256: descriptor.sha256,
			size: descriptor.size,
		};
	}
	return {
		type: kind,
		mimeType: descriptor.mimeType,
		blobRef: descriptor.ref,
		sha256: descriptor.sha256,
		size: descriptor.size,
	};
}

function decodeSaveOutputData(
	data: string | readonly number[],
	encoding: "base64" | "utf8" | undefined,
	declaredMimeType: string | undefined,
): { readonly bytes: Uint8Array; readonly declaredMimeType?: string } {
	if (typeof data !== "string") {
		const bytes = new Uint8Array(data.length);
		for (let i = 0; i < data.length; i++) {
			const value = data[i]!;
			if (!Number.isInteger(value) || value < 0 || value > 255) {
				throw new TypeError(`save_mcp_output: byte array value at index ${i} must be an integer 0..255`);
			}
			bytes[i] = value;
		}
		return { bytes, ...(declaredMimeType === undefined ? {} : { declaredMimeType }) };
	}

	if (encoding === "utf8") {
		return {
			bytes: new TextEncoder().encode(data),
			...(declaredMimeType === undefined ? {} : { declaredMimeType }),
		};
	}

	if (data.slice(0, 5).toLowerCase() === "data:") {
		const comma = data.indexOf(",");
		if (comma === -1) throw new TypeError("save_mcp_output: invalid data URI");
		const meta = data.slice(5, comma);
		const parts = meta.split(";").map((part) => part.trim());
		if (!parts.slice(1).some((part) => part.toLowerCase() === "base64")) {
			throw new TypeError("save_mcp_output: data URI must be base64-encoded");
		}
		const uriMime = parts[0] === "" ? undefined : parts[0];
		const mime = declaredMimeType ?? uriMime;
		return {
			bytes: decodeStrictBase64(data.slice(comma + 1)),
			...(mime === undefined ? {} : { declaredMimeType: mime }),
		};
	}

	return {
		bytes: decodeStrictBase64(data),
		...(declaredMimeType === undefined ? {} : { declaredMimeType }),
	};
}

function decodeStrictBase64(value: string): Uint8Array {
	const cleaned = value.replace(/\s+/g, "");
	if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
		throw new TypeError("save_mcp_output: invalid base64 payload");
	}
	return decodeBase64(cleaned);
}

function decodeBase64(value: string): Uint8Array {
	const buf = Buffer.from(value, "base64");
	return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function encodeBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function isTextMimeType(mimeType: string | undefined): boolean {
	if (mimeType === undefined) return false;
	const type = mimeType.split(";", 1)[0]!.trim().toLowerCase();
	return type.startsWith("text/") || type === "application/json" || type.endsWith("+json") || type.endsWith("+xml");
}

function isVisibleResource(item: McpResource): boolean {
	return !item.uri.startsWith("ui://") && !/;\s*profile\s*=\s*"?mcp-app"?/i.test(item.mimeType ?? "");
}

function toListedResource(server: string, item: McpResource): ListedResourceRow {
	return {
		server,
		uri: item.uri,
		name: item.name,
		...(item.title === undefined ? {} : { title: item.title }),
		...(item.description === undefined ? {} : { description: item.description }),
		...(item.mimeType === undefined ? {} : { mimeType: item.mimeType }),
		...(item.size === undefined ? {} : { size: item.size }),
	};
}

function findResourceServer(servers: readonly McpResourceServer[], requested: string): McpResourceServer {
	const exact = servers.find((server) => server.name === requested);
	if (exact !== undefined) return exact;
	const byPart = servers.find((server) => server.part !== undefined && server.part === requested);
	if (byPart !== undefined) return byPart;
	const available = servers.map((server) => server.name).join(", ");
	throw new Error(
		`MCP server "${requested}" has no resources${available === "" ? "" : `. Servers with resources: ${available}`}`,
	);
}

function formatResourceLink(
	server: string,
	block: {
		readonly uri: string;
		readonly name: string;
		readonly title?: string;
		readonly description?: string;
		readonly mimeType?: string;
		readonly size?: number;
	},
	readResourceTool: string | undefined,
): string {
	const details = [block.mimeType, block.size === undefined ? undefined : formatSize(block.size)].filter(Boolean);
	const read = readResourceTool ? `. Read it with ${readResourceTool} (server "${server}")` : "";
	const description = block.description ? `: ${block.description}` : "";
	return `[Resource ${block.uri} "${block.title ?? block.name}"${details.length > 0 ? ` (${details.join(", ")})` : ""}${description}${read}]`;
}

function filenameFromUri(uri: string): string {
	const path = URL.canParse(uri) ? new URL(uri).pathname : uri;
	const name = documentFilename(path);
	return name === "" ? "document" : name;
}

function defaultFilename(mimeType: string, uri?: string): string {
	if (uri !== undefined) {
		const fromUri = filenameFromUri(uri);
		if (fromUri !== "document") return fromUri;
	}
	const extensions: Record<string, string> = {
		"application/pdf": "document.pdf",
		"application/zip": "archive.zip",
		"application/epub+zip": "book.epub",
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "document.docx",
		"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "spreadsheet.xlsx",
		"application/vnd.openxmlformats-officedocument.presentationml.presentation": "presentation.pptx",
		"application/vnd.oasis.opendocument.text": "document.odt",
		"application/vnd.oasis.opendocument.spreadsheet": "spreadsheet.ods",
		"application/vnd.oasis.opendocument.presentation": "presentation.odp",
	};
	return extensions[mimeType] ?? "document";
}

function extensionOf(uri: string): string {
	const path = URL.canParse(uri) ? new URL(uri).pathname : uri;
	return /\.[A-Za-z0-9]{1,8}$/.exec(path)?.[0] ?? ".bin";
}

function sanitizeLeaf(name: string): string {
	const leaf = documentFilename(name).replace(/[^A-Za-z0-9._-]/g, "_");
	return leaf === "" || leaf === "." || leaf === ".." ? "output.bin" : leaf;
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed === "" ? undefined : trimmed;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Helper to check whether a string is a valid blob ref in cache lookups. */
export type McpBlobRef = MediaBlobRef;
