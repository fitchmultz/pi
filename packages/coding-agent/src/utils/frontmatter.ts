import { parse } from "yaml";
import { stripBom } from "./text.ts";

type ParsedFrontmatter<T extends Record<string, unknown>> = {
	frontmatter: T;
	body: string;
};

const normalizeNewlines = (value: string): string => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const extractFrontmatter = (content: string): { yamlString: string | null; body: string } => {
	const normalized = normalizeNewlines(stripBom(content));

	if (!normalized.startsWith("---\n")) {
		return { yamlString: null, body: normalized };
	}

	let searchFrom = 3;
	while (true) {
		const endIndex = normalized.indexOf("\n---", searchFrom);
		if (endIndex === -1) {
			return { yamlString: null, body: normalized };
		}
		const afterClose = endIndex + 4;
		if (afterClose === normalized.length || normalized[afterClose] === "\n") {
			return {
				yamlString: normalized.slice(4, endIndex),
				body: normalized.slice(afterClose).trim(),
			};
		}
		searchFrom = afterClose;
	}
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
