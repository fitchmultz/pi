import { isMap, parse, parseDocument } from "yaml";
import { stripBom } from "./text.ts";

type ParsedFrontmatter<T extends Record<string, unknown>> = {
	frontmatter: T;
	body: string;
};

const normalizeNewlines = (value: string): string => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

function findFrontmatter(content: string): { start: number; closing: number; end: number } | undefined {
	const opening = /^\uFEFF?---(?:\r\n?|\n)/.exec(content);
	if (!opening) return undefined;
	const start = opening[0].length;
	const delimiter = /(?<=[\r\n])---(?=[\r\n]|$)/g;
	delimiter.lastIndex = start;
	const closing = delimiter.exec(content);
	return closing ? { start, closing: closing.index, end: delimiter.lastIndex } : undefined;
}

/** End of a leading YAML metadata mapping, in the original source coordinates. */
export function findYamlFrontmatterEnd(content: string): number | undefined {
	const range = findFrontmatter(content);
	if (!range) return undefined;
	// Ordinary Markdown can begin with a thematic break and include another one later.
	const document = parseDocument(content.slice(range.start, range.closing));
	return document.errors.length === 0 && isMap(document.contents) ? range.end : undefined;
}

const extractFrontmatter = (content: string): { yamlString: string | null; body: string } => {
	const normalized = normalizeNewlines(content);
	const range = findFrontmatter(normalized);
	return range
		? {
				yamlString: normalized.slice(range.start, range.closing - 1),
				body: normalized.slice(range.end).trim(),
			}
		: { yamlString: null, body: stripBom(normalized) };
};

export const parseFrontmatter = <T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
): ParsedFrontmatter<T> => {
	const { yamlString, body } = extractFrontmatter(content);
	if (!yamlString) {
		return { frontmatter: {} as T, body };
	}
	const parsed = parse(yamlString);
	return { frontmatter: (parsed ?? {}) as T, body };
};

export const stripFrontmatter = (content: string): string => parseFrontmatter(content).body;
