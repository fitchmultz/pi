/**
 * The output schema of an MCP tool for programs that call it: the whole `CallToolResult`, with the tool's own output
 * schema as `structuredContent`.
 */

// Kept inline because scripts/check-entry-graphs.mjs forbids @earendil-works/pi-mcp "." from reaching pi-schema.
const DEFAULT_ROOT_BASE = "https://json-schema.invalid/root.json";

/**
 * MCP content blocks as one compact type with the fields of text and image blocks, which scripts
 * read most. Rendered into every MCP tool's declaration.
 */
const CONTENT_BLOCK_SCHEMA = {
	// Code mode's `api()` declares a titled type once per answer instead of repeating it in every signature.
	title: "McpContent",
	type: "object",
	properties: {
		type: { enum: ["text", "image", "audio", "resource_link", "resource"] },
		text: { type: "string" },
		data: { type: "string" },
		mimeType: { type: "string" },
	},
	required: ["type"],
	additionalProperties: true,
};

/**
 * Output schema of an MCP tool: the `CallToolResult` programs receive (without `_meta`, which callers drop), with the
 * tool's own output schema as `structuredContent`. Without one, structured content may be any JSON value.
 */
export function createMcpResultSchema(
	structuredContentSchema: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const { hoistedId, structuredContent } = structuredContentSchema
		? relocateRootSchema(structuredContentSchema, "#/properties/structuredContent")
		: { hoistedId: undefined, structuredContent: {} };
	return {
		...(hoistedId !== undefined ? { $id: hoistedId } : {}),
		type: "object",
		properties: {
			content: { type: "array", items: CONTENT_BLOCK_SCHEMA },
			structuredContent,
			isError: { type: "boolean" },
		},
		required: ["content"],
		// Fields newer protocol versions add.
		additionalProperties: true,
	};
}

/** Keywords whose values are data, so a `$ref` key in them is not a reference. */
const SCHEMA_DATA_KEYWORDS: ReadonlySet<string> = new Set(["const", "enum", "default", "examples"]);

/** Keywords whose values map names to schemas, so their keys are names, not keywords. */
const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
	"properties",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
	"$defs",
	"definitions",
]);

/**
 * `schema` as a subschema at the JSON pointer `pointer` (`#/properties/structuredContent`) of
 * another schema: a root document `$id` is hoisted to the outer result schema so JSON Pointer
 * references into the root resource (`#`, `#/$defs/Item`, or same-document URI pointers) can be
 * rewritten below `pointer` (required by consumers like codemode's root-pointer `resolveSchemaRef`),
 * while nested subschema `$id` resource boundaries stay intact.
 */
function relocateRootSchema(
	schema: Record<string, unknown>,
	pointer: string,
): { hoistedId: string | undefined; structuredContent: unknown } {
	let hoistedId: string | undefined;
	let rootDoc = DEFAULT_ROOT_BASE;
	let rootAnchor: string | undefined;
	if (typeof schema.$id === "string") {
		if (schema.$id.startsWith("#")) {
			rootAnchor = decodeAnchorFragment(schema.$id.slice(1));
		} else {
			const resolved = resolveUri(schema.$id, DEFAULT_ROOT_BASE);
			rootDoc = documentOf(resolved);
			const hash = schema.$id.indexOf("#");
			hoistedId = hash < 0 ? schema.$id : schema.$id.slice(0, hash);
			if (resolved.length > rootDoc.length + 1) {
				rootAnchor = decodeAnchorFragment(resolved.slice(rootDoc.length + 1));
			}
		}
	}
	return {
		hoistedId,
		structuredContent: relocateSchema(schema, rootDoc, rootDoc, pointer, true, rootAnchor),
	};
}

function relocateSchema(
	schema: unknown,
	base: string,
	rootDoc: string,
	pointer: string,
	isRoot: boolean,
	hoistedAnchor?: string,
): unknown {
	// The server's schema is wire input of any JSON shape.
	if (Array.isArray(schema)) return schema.map((item) => relocateSchema(item, base, rootDoc, pointer, false));
	if (typeof schema !== "object" || schema === null) return schema;
	const node = schema as Record<string, unknown>;
	let nextBase = base;
	let fragmentAnchor = hoistedAnchor;
	if (!isRoot && typeof node.$id === "string") {
		if (node.$id.startsWith("#")) {
			const anchor = decodeAnchorFragment(node.$id.slice(1));
			if (anchor !== undefined) fragmentAnchor = anchor;
		} else {
			nextBase = documentOf(resolveUri(node.$id, base));
		}
	}
	const relocated: Record<string, unknown> = {};
	if (fragmentAnchor !== undefined && typeof node.$anchor !== "string") {
		relocated.$anchor = fragmentAnchor;
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === "$id" && (isRoot || (typeof value === "string" && value.startsWith("#")))) {
			continue;
		}
		if ((key === "$ref" || key === "$dynamicRef") && typeof value === "string") {
			relocated[key] = relocateRef(value, nextBase, rootDoc, pointer);
		} else if (SCHEMA_DATA_KEYWORDS.has(key)) {
			relocated[key] = value;
		} else if (SCHEMA_MAP_KEYWORDS.has(key) && typeof value === "object" && value !== null && !Array.isArray(value)) {
			relocated[key] = Object.fromEntries(
				Object.entries(value).map(([name, subschema]) => [
					name,
					relocateSchema(subschema, nextBase, rootDoc, pointer, false),
				]),
			);
		} else {
			relocated[key] = relocateSchema(value, nextBase, rootDoc, pointer, false);
		}
	}
	return relocated;
}

function relocateRef(value: string, base: string, rootDoc: string, pointer: string): string {
	const resolved = resolveUri(value, base);
	const doc = documentOf(resolved);
	if (doc !== rootDoc) return value;
	const rawFragment = resolved.length > doc.length ? resolved.slice(doc.length + 1) : "";
	if (rawFragment !== "" && !rawFragment.startsWith("/")) return value;
	const relocatedFragment = `${pointer.slice(1)}${rawFragment}`;
	if (value.startsWith("#")) return `#${relocatedFragment}`;
	const hash = value.indexOf("#");
	const prefix = hash < 0 ? value : value.slice(0, hash);
	return `${prefix}#${relocatedFragment}`;
}

function resolveUri(ref: string, base: string): string {
	try {
		return new URL(ref, base).href;
	} catch {
		return ref.startsWith("#") ? documentOf(base) + ref : ref;
	}
}

function documentOf(uri: string): string {
	const hash = uri.indexOf("#");
	return hash < 0 ? uri : uri.slice(0, hash);
}

function decodeAnchorFragment(raw: string): string | undefined {
	if (raw.length === 0 || raw.startsWith("/")) return undefined;
	try {
		return decodeURIComponent(raw);
	} catch {
		return undefined;
	}
}
