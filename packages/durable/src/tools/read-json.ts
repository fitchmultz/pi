import { arr, obj, opt, type Static, str } from "@earendil-works/pi-schema";

export const readJsonSchema = obj(
	{
		path: opt(
			str({
				description:
					'JSON Pointer to select (default: "" for the root). Use /rows/0 for an array element; escape ~ as ~0 and / as ~1.',
			}),
		),
		fields: opt(
			arr(str(), {
				description:
					"Literal immediate keys to keep on the selected object or every object in the selected array. Absent fields are omitted.",
			}),
		),
	},
	{
		description:
			"Select and pretty-print JSON before applying offset, limit, and output caps. Use {} for the whole document.",
	},
);

export type ReadJsonOptions = Static<typeof readJsonSchema>;

function isWhitespace(character: string): boolean {
	return character === " " || character === "\t" || character === "\r" || character === "\n";
}

function findCommentEnd(text: string, index: number): number | undefined {
	const next = text.charAt(index + 1);
	if (next === "/") {
		let end = index + 2;
		while (end < text.length && text.charAt(end) !== "\r" && text.charAt(end) !== "\n") {
			end++;
		}
		return end;
	}
	if (next === "*") {
		const closing = text.indexOf("*/", index + 2);
		if (closing === -1) {
			throw new SyntaxError("Unterminated block comment");
		}
		return closing + 2;
	}
	return undefined;
}

function findStringEnd(text: string, openQuote: number): number {
	let cursor = openQuote;
	while (true) {
		cursor = text.indexOf('"', cursor + 1);
		if (cursor === -1) {
			return -1;
		}
		let slashes = cursor;
		while (text.charAt(slashes - 1) === "\\") {
			slashes--;
		}
		if ((cursor - slashes) % 2 === 0) {
			return cursor;
		}
	}
}

function canPrecedeTrailingComma(previous: string): boolean {
	return previous !== "" && !"[{,:".includes(previous);
}

function isClosingDelimiter(character: string): boolean {
	return character === "]" || character === "}";
}

/**
 * Blank JSONC comments (`//` and `/* ... *\/`) and trailing commas outside string literals
 * while preserving line and column offsets for `JSON.parse` diagnostics.
 */
export function stripJsonComments(text: string): string {
	const parts: string[] = [];
	let start = 0;
	let previous = "";
	let commaIdx = -1;
	let commaPart = -1;
	for (let i = 0; i < text.length; i++) {
		const character = text.charAt(i);
		if (isWhitespace(character)) {
			continue;
		}
		const commentEnd = character === "/" ? findCommentEnd(text, i) : undefined;
		if (commentEnd !== undefined) {
			// Only a comment can force us to flush a comma before we know whether it's trailing.
			if (commaIdx !== -1) {
				parts.push(text.slice(start, commaIdx), ",");
				commaPart = parts.length - 1;
				start = commaIdx + 1;
				commaIdx = -1;
			}
			parts.push(text.slice(start, i), text.slice(i, commentEnd).replace(/[^\r\n]/g, " "));
			start = commentEnd;
			i = commentEnd - 1;
			continue;
		}
		if (isClosingDelimiter(character)) {
			if (commaIdx !== -1) {
				parts.push(text.slice(start, commaIdx), " ");
				start = commaIdx + 1;
			} else if (commaPart !== -1) {
				parts[commaPart] = " ";
			}
		}
		commaIdx = -1;
		commaPart = -1;
		// A trailing comma needs a preceding value; don't mask missing values or a second comma.
		if (character === "," && canPrecedeTrailingComma(previous)) {
			commaIdx = i;
		}
		if (character === '"') {
			i = findStringEnd(text, i);
			if (i === -1) {
				return parts.length > 0 ? parts.join("") + text.slice(start) : text;
			}
		}
		previous = character;
	}
	if (parts.length === 0) {
		return text;
	}
	parts.push(text.slice(start));
	return parts.join("");
}

/** Parse standard JSON fast, falling back to position-preserving JSONC normalization on syntax errors. */
export function parseJsonc(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
	}
	return JSON.parse(stripJsonComments(text));
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object";
}

function pointerFragments(path: string): string[] {
	if (path === "") {
		return [];
	}
	return path
		.slice(1)
		.split("/")
		.map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function selectJsonValue(root: unknown, path: string): unknown {
	let value = root;
	for (const key of pointerFragments(path)) {
		if (!isJsonObject(value) || (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) || !Object.hasOwn(value, key)) {
			throw new Error(
				`JSON selection: json.path ${JSON.stringify(path)} does not exist. Use an existing object key or array index.`,
			);
		}
		value = value[key];
	}
	return value;
}

export function extractReadJson(text: string, { path = "", fields }: ReadJsonOptions): string {
	if ((path !== "" && !path.startsWith("/")) || /~(?:[^01]|$)/.test(path)) {
		throw new Error(
			'JSON selection: json.path must be a JSON Pointer ("" for the root, /rows/0 for an array element; escape ~ as ~0 and / as ~1).',
		);
	}

	let value: unknown;
	try {
		value = parseJsonc(text.replace(/^\uFEFF/, ""));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const separator = reason.endsWith(".") ? " " : ". ";
		throw new Error(
			`JSON selection requires valid JSON or JSONC: ${reason}${separator}Omit json to read plain text or code files.`,
			{ cause: error },
		);
	}

	value = selectJsonValue(value, path);
	if (fields !== undefined) {
		const pickFields = (item: unknown): Record<string, unknown> => {
			if (!isJsonObject(item) || Array.isArray(item)) {
				throw new Error(
					"JSON selection: json.fields requires an object or an array containing only objects. Narrow json.path to an object or omit json.fields.",
				);
			}
			return Object.fromEntries(fields.filter((key) => Object.hasOwn(item, key)).map((key) => [key, item[key]]));
		};
		value = Array.isArray(value) ? value.map(pickFields) : pickFields(value);
	}

	return JSON.stringify(value, null, 2);
}
