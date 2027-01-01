import core from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import dart from "highlight.js/lib/languages/dart";
import go from "highlight.js/lib/languages/go";
import groovy from "highlight.js/lib/languages/groovy";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import lua from "highlight.js/lib/languages/lua";
import nix from "highlight.js/lib/languages/nix";
import perl from "highlight.js/lib/languages/perl";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scala from "highlight.js/lib/languages/scala";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import { decodeHtmlEntityAt } from "./html.ts";

const commonLanguages = {
	python,
	java,
	go,
	javascript,
	json,
	cpp,
	typescript,
	php,
	ruby,
	c,
	csharp,
	nix,
	bash,
	rust,
	scala,
	kotlin,
	swift,
	dart,
	groovy,
	perl,
	lua,
};

// Importing the SDK exposes synchronous renderers, but an RPC host may never use one.
let highlighter: typeof core | undefined;
function getHighlighter(): typeof core {
	if (!highlighter) {
		for (const [name, language] of Object.entries(commonLanguages)) {
			core.registerLanguage(name, language);
		}
		core.registerAliases(["php3", "php4", "php5", "php6", "php7", "php8"], { languageName: "php" });
		highlighter = core;
	}
	return highlighter;
}

let allLanguagesPromise: Promise<void> | undefined;
const highlightLanguagesLoadedListeners = new Set<() => void>();

export function onHighlightLanguagesLoaded(listener: () => void): () => void {
	// Prepare common grammars when the TUI attaches, before its first highlighted frame.
	getHighlighter();
	highlightLanguagesLoadedListeners.add(listener);
	return () => {
		highlightLanguagesLoadedListeners.delete(listener);
	};
}

export function loadAllHighlightLanguages(): Promise<void> {
	if (!allLanguagesPromise) {
		const hljs = getHighlighter();
		allLanguagesPromise = new Promise((resolve) => {
			setImmediate(() => {
				void import("highlight.js").then(
					() => {
						hljs.registerAliases(["freepascal", "lazarus", "lpr", "lfm"], { languageName: "delphi" });
						// Highlight.js 11 removed these grammars and recommends cpp and sql instead.
						hljs.registerAliases("c-like", { languageName: "cpp" });
						hljs.registerAliases(["sql_more", "mysql", "oracle"], { languageName: "sql" });
						for (const listener of highlightLanguagesLoadedListeners) {
							try {
								listener();
							} catch {
								// Ignore listener errors while finishing grammar load.
							}
						}
						resolve();
					},
					() => {
						// Common languages and plaintext fallback remain available.
						resolve();
					},
				);
			});
		});
	}
	return allLanguagesPromise;
}

export type HighlightFormatter = (text: string) => string;
export type HighlightTheme = Partial<Record<string, HighlightFormatter>>;

export interface HighlightOptions {
	language?: string;
	ignoreIllegals?: boolean;
	languageSubset?: string[];
	theme?: HighlightTheme;
}

const SPAN_CLOSE = "</span>";
const HIGHLIGHT_CLASS_PREFIX = "hljs-";

function getScopeFromSpanTag(tag: string): string | undefined {
	const match = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
	const classValue = match?.[1] ?? match?.[2];
	if (!classValue) {
		return undefined;
	}

	for (const className of classValue.split(/\s+/)) {
		if (className.startsWith(HIGHLIGHT_CLASS_PREFIX)) {
			return className.slice(HIGHLIGHT_CLASS_PREFIX.length);
		}
	}

	return undefined;
}

function getScopeFormatter(scope: string, theme: HighlightTheme): HighlightFormatter | undefined {
	const exact = theme[scope];
	if (exact) {
		return exact;
	}

	const dotIndex = scope.indexOf(".");
	if (dotIndex !== -1) {
		const prefixFormatter = theme[scope.slice(0, dotIndex)];
		if (prefixFormatter) {
			return prefixFormatter;
		}
	}

	const dashIndex = scope.indexOf("-");
	if (dashIndex !== -1) {
		const prefixFormatter = theme[scope.slice(0, dashIndex)];
		if (prefixFormatter) {
			return prefixFormatter;
		}
	}

	return undefined;
}

function getActiveFormatter(scopes: Array<string | undefined>, theme: HighlightTheme): HighlightFormatter | undefined {
	for (let i = scopes.length - 1; i >= 0; i--) {
		const scope = scopes[i];
		if (!scope) {
			continue;
		}
		const formatter = getScopeFormatter(scope, theme);
		if (formatter) {
			return formatter;
		}
	}
	return theme.default;
}

function isSpanOpenTagStart(html: string, index: number): boolean {
	if (!html.startsWith("<span", index)) {
		return false;
	}
	const nextChar = html[index + "<span".length];
	return nextChar === ">" || nextChar === " " || nextChar === "\t" || nextChar === "\n" || nextChar === "\r";
}

export function renderHighlightedHtml(html: string, theme: HighlightTheme = {}): string {
	let output = "";
	let textBuffer = "";
	const scopes: Array<string | undefined> = [];

	const flushText = () => {
		if (!textBuffer) {
			return;
		}
		const formatter = getActiveFormatter(scopes, theme);
		output += formatter
			? textBuffer
					.split("\n")
					.map((line) => (line ? formatter(line) : line))
					.join("\n")
			: textBuffer;
		textBuffer = "";
	};

	let index = 0;
	while (index < html.length) {
		if (isSpanOpenTagStart(html, index)) {
			const tagEndIndex = html.indexOf(">", index + 5);
			if (tagEndIndex !== -1) {
				flushText();
				const tag = html.slice(index, tagEndIndex + 1);
				const scope = getScopeFromSpanTag(tag);
				scopes.push(scope);
				index = tagEndIndex + 1;
				continue;
			}
		}

		if (html.startsWith(SPAN_CLOSE, index)) {
			flushText();
			if (scopes.length > 0) {
				scopes.pop();
			}
			index += SPAN_CLOSE.length;
			continue;
		}

		if (html[index] === "&") {
			const decoded = decodeHtmlEntityAt(html, index);
			if (decoded) {
				textBuffer += decoded.text;
				index += decoded.length;
				continue;
			}
		}

		textBuffer += html[index];
		index++;
	}

	flushText();
	return output;
}

export function highlight(code: string, options: HighlightOptions = {}): string {
	const hljs = getHighlighter();
	const html = options.language
		? hljs.highlight(code, {
				language: options.language,
				ignoreIllegals: options.ignoreIllegals ?? true,
			}).value
		: hljs.highlightAuto(code, options.languageSubset).value;
	return renderHighlightedHtml(html, options.theme);
}

interface HighlightPrefix {
	language: string;
	theme: HighlightTheme;
	languageCount: number;
	source: string;
	kind: "statement" | "streaming" | "tail";
	rows: number;
}

// Only Markdown's previous frame owns a checkpoint. Do not keep an entire streaming reply alive here.
const prefixes = new WeakMap<readonly string[], HighlightPrefix>();

/**
 * Highlight.js 11 exposes the final mode but cannot resume arbitrary modes. Restart only at a root-level
 * statement boundary in the JS/TS grammars. Even at root, JSX can look ahead to a closing tag, tagged
 * templates retain sublanguage continuations, and function/arrow lookahead can span unmatched parentheses.
 * In those cases keep parsing from the previous checkpoint, including the entire unfinished construct.
 */
function canEndStatement(source: string): boolean {
	if (/<|(?:html|css|gql)`/.test(source)) return false;
	let open = 0;
	for (let i = 0; i < source.length; i++) {
		if (source[i] === "(") open++;
		else if (source[i] === ")" && open) open--;
	}
	return open === 0;
}

// A line comment leaves the same JS value context as whitespace. Verify the semicolon in Highlight.js's
// output too: a semicolon in a string or comment has a closing span after it, not a statement separator.
const STATEMENT_END = /;[ \t]*(?:\/\/[^\n]*)?\n(?:[ \t]*(?:\/\/[^\n]*)?\n)*/g;
const HIGHLIGHTED_END =
	/;[ \t]*(?:<span class="hljs-comment">\/\/[^\n]*<\/span>)?\n(?:[ \t]*(?:<span class="hljs-comment">\/\/[^\n]*<\/span>)?\n)*$/;

export function highlightMarkdown(
	code: string,
	language: string,
	theme: HighlightTheme,
	previous?: readonly string[],
	provisional = false,
): string[] {
	const hljs = getHighlighter();
	const grammar = hljs.getLanguage(language);
	const languageCount = getHighlightLanguageCount();
	const last = previous && prefixes.get(previous);
	const full = () => highlight(code, { language, ignoreIllegals: true, theme }).split("\n");
	if (last && last.kind !== "statement" && !provisional) return full();
	const reuse =
		last &&
		last.language === language &&
		last.theme === theme &&
		last.languageCount === languageCount &&
		code.startsWith(last.source);
	const lines = reuse ? previous.slice(0, last.rows) : [];
	let start = reuse ? last.source.length : 0;
	let rows = lines.length;
	const statements = grammar === hljs.getLanguage("javascript") || grammar === hljs.getLanguage("typescript");
	const tailOnly = reuse && last.kind === "tail";
	if (statements && !tailOnly) {
		// Replay the separator: it opens the value context for a following regexp or arrow, and prevents a
		// shebang at the beginning of a suffix being mistaken for the beginning of the file.
		const parse = (end: number) =>
			hljs.highlight((start ? ";\n" : "") + code.slice(start, end), { language, ignoreIllegals: true });
		const append = (html: string) => {
			const rows = renderHighlightedHtml(start ? html.slice(2) : html, theme).split("\n");
			for (const row of rows) lines.push(row);
		};
		const suffix = code.slice(start);
		let end = start;
		if (start) end += /^(?:[ \t]*(?:\/\/[^\n]*)?\n)*/.exec(suffix)![0].length;
		for (const match of suffix.matchAll(STATEMENT_END)) end = start + match.index + match[0].length;
		if (end > start && canEndStatement(code.slice(start, end))) {
			const result = parse(end);
			// Highlight.js 11.13 returns a mode stack containing only the grammar at root.
			const stack = result._top;
			if (
				grammar !== undefined &&
				Array.isArray(stack) &&
				stack.length === 1 &&
				stack[0] === grammar &&
				HIGHLIGHTED_END.test(result.value) &&
				!result.errorRaised
			) {
				append(result.value.slice(0, -1));
				start = end;
			}
		}
		rows = lines.length;
		const tail = parse(code.length);
		if (tail.errorRaised) return full();
		append(tail.value);
	} else {
		if (!provisional) return full();
		for (const row of highlight(code.slice(start), { language, theme }).split("\n")) lines.push(row);
	}

	// Keep short constructs exact. Beyond that, replay just the last (possibly partial) row.
	// Never promote a provisional parse to a verified JS/TS checkpoint.
	if (provisional && (tailOnly || lines.length - rows > 32)) {
		prefixes.set(lines, {
			kind: "tail",
			language,
			theme,
			languageCount,
			source: code.slice(0, code.lastIndexOf("\n") + 1),
			rows: lines.length - 1,
		});
	} else if (start || provisional) {
		prefixes.set(lines, {
			kind: provisional ? "streaming" : "statement",
			language,
			theme,
			languageCount,
			source: code.slice(0, start),
			rows,
		});
	}
	return lines;
}

export function supportsLanguage(name: string): boolean {
	return getHighlighter().getLanguage(name) !== undefined;
}

/**
 * Number of registered grammars. It grows when the deferred grammars load, which can change the highlighting of
 * code that embeds another language, such as HTML in a JavaScript template literal.
 */
export function getHighlightLanguageCount(): number {
	return getHighlighter().listLanguages().length;
}
