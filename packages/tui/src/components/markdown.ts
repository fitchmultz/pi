import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import {
	Lexer,
	Marked,
	type Token,
	Tokenizer,
	type TokenizerExtension,
	type TokenizerThis,
	type Tokens,
	type TokensList,
} from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { renderLatex } from "../latex.ts";
import { SELECTION_METADATA, SELECTION_SOURCE_END } from "../selection-markers.ts";
import { alignSourceText, isRenderingForSelectionReader, SelectionDocument, SourceText } from "../selection-source.ts";
import { getCapabilities, hyperlink, isImageLine } from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import {
	applyBackgroundToLine,
	cjkPunctuationRegex,
	extractAnsiCode,
	flattenLines,
	LinePadding,
	paddedLineWidths,
	parseOsc8Hyperlink,
	visibleWidth,
	visitWrappedLines,
	wrapTextWithAnsi,
} from "../utils.ts";
import { MarkdownSource } from "./markdown-source.ts";

const STRICT_STRIKETHROUGH_REGEX = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;

// Terminals regex-match links within one row, so a wrapped path or URL is only clickable as an OSC 8 hyperlink.
const LINKABLE_TEXT_REGEX = new RegExp(
	`(?<=^|[\\s(["'<=\\x60]|${cjkPunctuationRegex.source})(?:(?:https?|file):\\/\\/|~?\\/)(?:(?!${cjkPunctuationRegex.source})[^\\s"'<>\\x60])*(?:(?!${cjkPunctuationRegex.source})[^\\s"'<>\\x60.,;:!?)\\]}])`,
	"gu",
);

// Ghostty expects a hostless file URI. URL normalizes localhost and preserves existing percent escapes.
function localFileUrl(text: string): string | undefined {
	if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(text) || /[?#]/.test(text)) return undefined;
	return URL.parse(text)?.href;
}

function linkTarget(text: string, following?: string, pathExists?: (path: string) => boolean): string | undefined {
	if (/^https?:\/\//.test(text)) {
		return text;
	}
	if (text.startsWith("file://")) {
		// The matcher trims trailing punctuation, including an empty query.
		return following === "?" ? undefined : localFileUrl(text);
	}
	// Require two segments so slash commands like /model stay plain; drop editor-style :line[:column] suffixes.
	const path = text.replace(/(?::\d+){1,2}$/, "");
	if (!/^(?:~|\/[^/]+)\/[^/]/.test(path)) {
		return undefined;
	}
	const resolved = path.startsWith("~/") ? homedir() + path.slice(1) : path;
	if (pathExists && !pathExists(resolved)) {
		return undefined;
	}
	return pathToFileURL(resolved).href;
}

function isSingleCodespanLink(text: string): boolean {
	if (/[\r\n"'<>`]|^$/.test(text) || cjkPunctuationRegex.test(text)) {
		return false;
	}
	if (!/\s/.test(text)) {
		return /^(?:(?:https?|file):\/\/|~?\/)/.test(text);
	}
	if (
		!/^~?\//.test(text) ||
		/[|;&$]/.test(text) ||
		/\s-[A-Za-z0-9-]/.test(text) ||
		/\s(?:~?\/|(?:https?|file):\/\/)/.test(text)
	) {
		return false;
	}
	const pathWithoutPosition = text.replace(/(?::\d+){1,2}$/, "");
	return (
		pathWithoutPosition.lastIndexOf(" ") < pathWithoutPosition.lastIndexOf("/") ||
		/\.[A-Za-z0-9]{1,16}$/.test(pathWithoutPosition)
	);
}

class MarkdownTokenizer extends Tokenizer {
	override inlineText(src: string): Tokens.Text | undefined {
		const token = super.inlineText(src);
		// Keep character references visible instead of decoding them into terminal control bytes.
		if (token) token.text = token.raw;
		return token;
	}

	override fences(src: string): Tokens.Code | undefined {
		const token = super.fences(src);
		// The newline before the closing border ends a code row; it doesn't start one.
		if (token?.text.endsWith("\n")) token.text = token.text.slice(0, -1);
		return token;
	}

	override url(src: string): Tokens.Link | undefined {
		const token = super.url(src);
		if (!token) return undefined;

		// Bare URLs stop at CJK punctuation; explicit links and angle autolinks
		// use separate tokenizers and can still contain these characters.
		const punctuationIndex = token.raw.search(cjkPunctuationRegex);
		return punctuationIndex < 0 ? token : super.url(token.raw.slice(0, punctuationIndex));
	}

	override del(src: string): Tokens.Del | undefined {
		const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
		if (!match) {
			return undefined;
		}

		const text = match[2];
		return {
			type: "del",
			raw: match[0],
			text,
			tokens: this.lexer.inlineTokens(text),
		};
	}

	// A setext heading needs a newline. Marked's setext regex overflows the native RegExp stack on very long single lines.
	override lheading(src: string): Tokens.Heading | undefined {
		return src.includes("\n") ? super.lheading(src) : undefined;
	}
}

interface LatexToken extends Tokens.Generic {
	type: "latex" | "latexBlock";
	text: string;
	pending?: boolean;
}

function isEscaped(source: string, index: number): boolean {
	let backslashes = 0;
	for (let position = index - 1; position >= 0 && source[position] === "\\"; position--) {
		backslashes++;
	}
	return backslashes % 2 === 1;
}

function findClosingDelimiter(source: string, closing: string, start: number): number {
	let index = source.indexOf(closing, start);
	while (index >= 0 && isEscaped(source, index)) {
		index = source.indexOf(closing, index + closing.length);
	}
	return index;
}

function looksLikePendingDollarMath(source: string): boolean {
	return /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);
}

function hasQuotedMathSyntax(text: string): boolean {
	if (text.startsWith("(") || text.startsWith("{")) return false;
	const quote = findClosingDelimiter(text, '"', 0);
	const beforeQuote = quote < 0 ? text : text.slice(0, quote);
	if (findClosingDelimiter(beforeQuote, "_{", 0) >= 0 || findClosingDelimiter(beforeQuote, "^{", 0) >= 0) {
		return true;
	}
	const prime = /\w+'/.exec(beforeQuote);
	if (prime && prime.index + prime[0].length - 1 === findClosingDelimiter(beforeQuote, "'", 0)) {
		const tail = beforeQuote.slice(prime.index + prime[0].length);
		if (/^[(_^]/.test(tail) || findClosingDelimiter(tail, "'", 0) >= 0) {
			return true;
		}
	}
	const command = /\\[A-Za-z]+/.exec(beforeQuote);
	if (!command) return false;
	if (findClosingDelimiter(beforeQuote, "{", command.index + command[0].length) >= 0) return true;
	let quotes = 0;
	for (let index = quote; index >= 0; index = findClosingDelimiter(text, '"', index + 1)) {
		quotes++;
	}
	return quotes % 2 === 0;
}

const SHELL_EXPANSION_START_REGEX = /^[A-Za-z_({0-9@*#?$!-]/;
const SHELL_PARAMETER_BEFORE_QUOTE_REGEX = /^[0-9@*#?$!-]["']$/;

interface QuotedShellSpans {
	sourceLength: number;
	spans: { start: number; end: number }[];
	next: number;
}

const quotedShellSpans = new WeakMap<Token[], QuotedShellSpans>();

function tokenizeQuotedShellWord(this: TokenizerThis, source: string, tokens: Token[]): Tokens.Text | undefined {
	if ((source[0] !== '"' && source[0] !== "'") || source[1] !== "$") {
		return undefined;
	}
	let cached = quotedShellSpans.get(tokens);
	if (!cached) {
		cached = planQuotedShellSpans(source, tokens, this);
		quotedShellSpans.set(tokens, cached);
	}
	const offset = cached.sourceLength - source.length;
	while (cached.spans[cached.next]?.end <= offset) {
		cached.next++;
	}
	const span = cached.spans[cached.next];
	if (span?.start !== offset) {
		return undefined;
	}
	const raw = source.slice(0, span.end - offset);
	return { type: "text", raw, text: raw };
}

function planQuotedShellSpans(source: string, prefix: readonly Token[], context: TokenizerThis): QuotedShellSpans {
	const lexer = new shellMathParser.Lexer(shellMathParser.defaults);
	lexer.tokens.links = context.lexer.tokens.links;
	lexer.state = { ...context.lexer.state };
	// Native math may have consumed a word's opener before this extension's first callback.
	const fullSource = prefix.map((token) => token.raw).join("") + source;
	const native = [];
	const formatStarts = new Map<number, Token>();
	let offset = 0;
	for (const token of [...prefix, ...lexer.inlineTokens(source)]) {
		const end = offset + token.raw.length;
		native.push({ start: offset, end, token });
		if (
			token.type !== "text" &&
			token.type !== "escape" &&
			!(token.type === "latex" && (token.pending || SHELL_PARAMETER_BEFORE_QUOTE_REGEX.test(token.text)))
		) {
			formatStarts.set(offset, token);
		}
		offset = end;
	}
	const spans: QuotedShellSpans["spans"] = [];
	const candidates = /["']\$/g;
	let nativeIndex = 0;
	for (let match = candidates.exec(fullSource); match; match = candidates.exec(fullSource)) {
		const start = match.index;
		while (native[nativeIndex]?.end <= start) {
			nativeIndex++;
		}
		const parent = native[nativeIndex];
		const previous = spans[spans.length - 1];
		// An untouched native token owns its contents. A preserved opener exposes later words in that token.
		if (
			parent &&
			parent.start < start &&
			parent.token.type !== "text" &&
			(!previous || previous.end <= parent.start)
		) {
			candidates.lastIndex = parent.end;
			if (parent.token.type === "latex" && parent.end === start + 2) {
				// A native math prime does not own the next quoted word's opener.
				const word = scanQuotedShellWord(fullSource.slice(start), start, formatStarts, "native-prefix");
				if (word && !word.quote) {
					const closingQuote = findClosingDelimiter(fullSource, fullSource[start], start + 2);
					if (closingQuote >= 0) candidates.lastIndex = closingQuote + 1;
				}
			}
			continue;
		}
		const wordSource = fullSource.slice(start);
		const quote = wordSource[0];
		const math = tokenizeInlineLatex(wordSource.slice(1));
		const quotedPid = wordSource.startsWith(`${quote}$$${quote}`);
		const nestedExpansion = wordSource[2] === "(" || wordSource[2] === "{";
		let dollarIndex = nativeIndex;
		while (native[dollarIndex]?.end <= start + 1) {
			dollarIndex++;
		}
		const dollar = native[dollarIndex]?.token;
		if ((math?.pending && dollar?.type === "latex" && dollar.pending) || (!math && !quotedPid && !nestedExpansion)) {
			const closingQuote = findClosingDelimiter(wordSource, quote, 2);
			if (closingQuote >= 0) candidates.lastIndex = start + closingQuote + 1;
			continue;
		}
		if (math && !quotedPid && !math.pending) {
			const mathEnd = math.raw.length + 1;
			const closingQuote = findClosingDelimiter(wordSource, quote, mathEnd);
			let quotes = 0;
			for (
				let index = findClosingDelimiter(math.text, quote, 0);
				index >= 0;
				index = findClosingDelimiter(math.text, quote, index + 1)
			) {
				quotes++;
			}
			const endsAtQuotedWord = math.text.endsWith(quote) && quotes % 2 === 0;
			if (
				closingQuote >= 0 &&
				!endsAtQuotedWord &&
				!(
					(nestedExpansion || math.text.endsWith(quote)) &&
					SHELL_EXPANSION_START_REGEX.test(wordSource.slice(mathEnd))
				) &&
				((quotes > 0 && !SHELL_EXPANSION_START_REGEX.test(wordSource.slice(mathEnd))) ||
					math.raw.startsWith("$$") ||
					/^\p{P}*$/u.test(wordSource.slice(mathEnd, closingQuote)))
			) {
				candidates.lastIndex = start + closingQuote + 1;
				continue;
			}
		}
		const word = scanQuotedShellWord(wordSource, start, formatStarts, "shell-word");
		if (!word) continue;
		// An unmatched single quote can be a math prime, not an unfinished shell word.
		if (
			math &&
			quote === "'" &&
			word.quote &&
			math.text.endsWith("'") &&
			!SHELL_PARAMETER_BEFORE_QUOTE_REGEX.test(math.text)
		)
			continue;
		const wordEnd = start + word.end;
		let end = wordEnd;
		for (let index = nativeIndex; native[index]?.start < wordEnd; index++) {
			const span = native[index];
			if (span.start >= start && span.token.type === "latex") end = Math.max(end, span.end);
		}
		if (previous && previous.end >= start) previous.end = Math.max(previous.end, end);
		else spans.push({ start, end });
		// Visit actual word boundaries even when a native math token reaches into the following word.
		candidates.lastIndex = wordEnd;
	}
	return { sourceLength: fullSource.length, spans, next: 0 };
}

function scanQuotedShellWord(
	source: string,
	sourceOffset: number,
	formatStarts: ReadonlyMap<number, Token>,
	ownership: "native-prefix" | "shell-word" | "quoted-expansion",
): { end: number; quote: string | undefined } | undefined {
	const quote = source[0];
	let activeQuote: string | undefined = quote;
	const expansions: { closing: ")" | "}"; quote: string | undefined }[] = [];
	let hasExpansion = false;
	let primeMathStart: number | undefined;
	let index = 1;
	for (; index < source.length; index++) {
		const character = source[index];
		const next = source[index + 1];
		if (!activeQuote && expansions.length === 0 && /\s/.test(character)) break;
		if (character === "\n") return undefined;
		if (character === "\\" && activeQuote !== "'") {
			index++;
			continue;
		}
		if (character === activeQuote) {
			activeQuote = undefined;
			if (expansions.length === 0) {
				if (ownership === "quoted-expansion") {
					index++;
					break;
				}
				const format = formatStarts.get(sourceOffset + index + 1);
				if (format) {
					const continuationStart = index + format.raw.length - 1;
					const continuation =
						ownership === "shell-word" && format.type === "latex" && /["']\$$/.test(format.raw)
							? scanQuotedShellWord(
									source.slice(continuationStart),
									sourceOffset + continuationStart,
									formatStarts,
									"quoted-expansion",
								)
							: undefined;
					if (
						ownership === "shell-word" &&
						!(continuation && !continuation.quote) &&
						(format.type !== "latex" ||
							!SHELL_EXPANSION_START_REGEX.test(format.text) ||
							!/["']/.test(format.text) ||
							hasQuotedMathSyntax(format.text))
					) {
						index++;
						break;
					}
					// A cross-word math token can contain shell quotes; an unmatched single quote can still be a prime.
					if (format.type === "latex" && findClosingDelimiter(format.text, "'", 0) >= 0) {
						primeMathStart ??= index + 1;
					}
				}
			}
			continue;
		}
		if (!activeQuote) {
			if (character === '"' || character === "'") {
				activeQuote = character;
				continue;
			}
			const expansion = expansions[expansions.length - 1];
			if (expansion && character === expansion.closing) {
				expansions.pop();
				activeQuote = expansion.quote;
				continue;
			}
			if (character === "(" && expansion?.closing === ")") {
				expansions.push({ closing: ")", quote: undefined });
				continue;
			}
		}
		if (character !== "$") continue;
		if (expansions.length === 0 && activeQuote === quote) {
			if (next === undefined) continue;
			if (!SHELL_EXPANSION_START_REGEX.test(next)) return undefined;
			hasExpansion = true;
			if (next === "$") {
				index++;
				continue;
			}
		}
		if (activeQuote !== "'" && (next === "(" || next === "{")) {
			expansions.push({ closing: next === "(" ? ")" : "}", quote: activeQuote });
			activeQuote = undefined;
			index++;
		}
	}
	if (activeQuote === "'" && primeMathStart !== undefined) {
		return { end: primeMathStart, quote: undefined };
	}
	return hasExpansion ? { end: index, quote: activeQuote } : undefined;
}

function tokenizeInlineLatex(source: string): LatexToken | undefined {
	let opening = "";
	let closing = "";
	if (source.startsWith("$$")) {
		opening = "$$";
		closing = "$$";
	} else if (source.startsWith("\\(")) {
		opening = "\\(";
		closing = "\\)";
	} else if (source.startsWith("\\[")) {
		opening = "\\[";
		closing = "\\]";
	} else if (source.startsWith("$") && !/^\$\s/.test(source)) {
		opening = "$";
		closing = "$";
	} else {
		return undefined;
	}

	const closingIndex = findClosingDelimiter(source, closing, opening.length);
	if (
		closingIndex >= 0 &&
		opening === "$" &&
		(/\s$/.test(source.slice(opening.length, closingIndex)) ||
			/^\d/.test(source.slice(closingIndex + 1)) ||
			(/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(source.slice(opening.length, closingIndex)) &&
				/^[A-Za-z_][A-Za-z0-9_]*/.test(source.slice(closingIndex + 1))) ||
			source.slice(opening.length, closingIndex).includes("`"))
	) {
		return undefined;
	}

	if (closingIndex < 0) {
		const pendingSource = source.slice(opening.length);
		// A closed dollar formula cannot span lines, and "$" before a digit is usually currency: neither can
		// be a formula still streaming, so leave the rest of the paragraph to Markdown.
		if (
			opening.startsWith("\\") ||
			(!/^\d/.test(pendingSource) && !pendingSource.includes("\n") && looksLikePendingDollarMath(pendingSource))
		) {
			return { type: "latex", raw: source, text: pendingSource, pending: true };
		}
		return undefined;
	}

	const text = source.slice(opening.length, closingIndex);
	if (!text || text.includes("\n")) {
		return undefined;
	}

	const raw = source.slice(0, closingIndex + closing.length);
	return { type: "latex", raw, text };
}

const TABLE_DELIMITER_ROW_REGEX = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

// A GFM table starts with a header row followed by a delimiter row such as "|---|---|" or "| --- |".
// The header needs a "|" only when the delimiter has none: a pipe-free delimiter without a pipe in the
// header is a thematic break, not a table.
function containsTableStart(source: string): boolean {
	const lines = source.split("\n");
	for (let index = 0; index < lines.length - 1; index++) {
		const delimiterRow = lines[index + 1];
		if ((delimiterRow.includes("|") || lines[index].includes("|")) && TABLE_DELIMITER_ROW_REGEX.test(delimiterRow)) {
			return true;
		}
	}
	return false;
}

function tokenizeBlockLatex(source: string): LatexToken | undefined {
	// Display math never spans a table. Without this check, an unclosed "$$" or "\[" pairs with a later
	// opener or stays pending, swallowing the table. See https://github.com/earendil-works/pi/issues/11159.
	const dollarMatch = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source);
	if (dollarMatch?.[1] && !containsTableStart(dollarMatch[1])) {
		return { type: "latexBlock", raw: dollarMatch[0], text: dollarMatch[1].trim() };
	}

	const bracketMatch = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
	if (bracketMatch?.[1] && !containsTableStart(bracketMatch[1])) {
		return { type: "latexBlock", raw: bracketMatch[0], text: bracketMatch[1].trim() };
	}

	const pendingBracket = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingBracket?.[1] && !containsTableStart(pendingBracket[1])) {
		return { type: "latexBlock", raw: pendingBracket[0], text: pendingBracket[1], pending: true };
	}
	const pendingDollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingDollar?.[1] && looksLikePendingDollarMath(pendingDollar[1]) && !containsTableStart(pendingDollar[1])) {
		return { type: "latexBlock", raw: pendingDollar[0], text: pendingDollar[1], pending: true };
	}
	return undefined;
}

const LATEX_MARKDOWN_EXTENSIONS: readonly TokenizerExtension[] = [
	{
		name: "quotedShellWord",
		level: "inline",
		start(source) {
			const match = /["']\$/.exec(source);
			return match?.index;
		},
		tokenizer: tokenizeQuotedShellWord,
	},
	{
		name: "latexBlock",
		level: "block",
		start(source) {
			// marked asks before every paragraph, passing the rest of the text, and cuts the paragraph at the result. A
			// paragraph ends at a blank line, so a start after it changes nothing; searching only up to it keeps a lex
			// linear instead of rescanning the rest of the text per paragraph.
			const blankLine = /\n[ \t]*\n/.exec(source);
			const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(blankLine ? source.slice(0, blankLine.index) : source);
			return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
		},
		tokenizer: tokenizeBlockLatex,
	},
	{
		name: "latex",
		level: "inline",
		start(source) {
			return /\$|\\[([]/.exec(source)?.index;
		},
		tokenizer: tokenizeInlineLatex,
	},
];

function trimPartialClosingFences(tokens: readonly Token[]): void {
	const token = tokens[tokens.length - 1];
	if (token?.type === "list") {
		trimPartialClosingFences(token.items[token.items.length - 1]?.tokens ?? []);
		return;
	}
	if (token?.type === "blockquote") {
		trimPartialClosingFences(token.tokens ?? []);
		return;
	}
	if (token?.type !== "code") {
		return;
	}

	// Trim streamed partial closing fences so code blocks do not shrink/flicker
	// when the final fence character arrives. See https://github.com/earendil-works/pi/issues/5825.
	const marker = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw)?.[1];
	const lastLine = token.raw.slice(token.raw.lastIndexOf("\n") + 1);
	if (!marker || !lastLine || lastLine.length >= marker.length || lastLine !== marker[0]?.repeat(lastLine.length)) {
		return;
	}

	token.text = token.text.slice(0, -lastLine.length).replace(/\n$/, "");
}

function closingFence(raw: string): RegExpExecArray | undefined {
	const opening = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
	const closing = /\n {0,3}(`{3,}|~{3,})[ \t]*\n?$/.exec(raw);
	return opening && closing?.[1].startsWith(opening) ? closing : undefined;
}

// An unclosed comment runs to the end of an HTML block, as in CommonMark, so streamed comments stay hidden.
const HTML_COMMENT_REGEX = /<!--[\s\S]*?(?:-->|$)/g;

function stripHtmlComments(html: string): string {
	return html.replace(HTML_COMMENT_REGEX, "");
}

/** A top-level Markdown block permanently paired with its source offset and render-cache eligibility. */
interface IndexedMarkdownBlock {
	readonly token: Token;
	readonly offset: number;
	readonly reusable: boolean;
}

/**
 * Remove block HTML tokens that hold only comments, including inside nested containers (lists, blockquotes).
 * Works on both bare nested `Token[]` and top-level `IndexedMarkdownBlock[]` via `getToken` so paired offsets
 * and reuse metadata stay in sync without duplicating the cleanup rules.
 * See https://github.com/earendil-works/pi/issues/11710.
 */
function removeHtmlCommentBlocks<T>(items: T[], getToken: (item: T) => Token): void {
	for (let i = items.length - 1; i >= 0; i--) {
		const token = getToken(items[i]);
		if (token.type === "list") {
			for (const item of token.items) removeHtmlCommentBlocks<Token>(item.tokens, (nested) => nested);
		} else if (token.type === "blockquote") {
			removeHtmlCommentBlocks<Token>(token.tokens ?? [], (nested) => nested);
		} else if (token.type === "html" && stripHtmlComments(token.raw).trim() === "") {
			items.splice(i, 1);
			if (
				i < items.length &&
				getToken(items[i]).type === "space" &&
				(i === 0 || getToken(items[i - 1]).type === "space")
			) {
				items.splice(i, 1);
			} else if (i === items.length && i > 0 && getToken(items[i - 1]).type === "space") {
				items.splice(--i, 1);
			}
		}
	}
}

function createMarkdownParser(extensions: readonly TokenizerExtension[]): Marked {
	const parser = new Marked();
	parser.setOptions({
		tokenizer: new MarkdownTokenizer(),
	});
	parser.use({
		// Keep CJK emphasis without letting the extension replace Pi's double-tilde strikethrough rule.
		tokenizer: { emStrong: markedCjkFriendly().tokenizer?.emStrong },
		extensions: [...extensions],
	});
	return parser;
}

const shellMathParser = createMarkdownParser(
	LATEX_MARKDOWN_EXTENSIONS.filter((extension) => extension.name !== "quotedShellWord"),
);
const markdownParser = createMarkdownParser(LATEX_MARKDOWN_EXTENSIONS);
const plainMarkdownParser = createMarkdownParser([]);

/** Blocks and last-table cells a later lex may take its inline tokens from. */
interface InlineCache {
	blocks: Map<string, Token>;
	cells: Map<number, { src: string; tokens: Token[] }>;
}

interface LexResult {
	tokens: TokensList;
	/** Top-level blocks by source; undefined when the source defines reference links. */
	reusable: InlineCache | undefined;
	/** Parallel to `tokens`: true only when lexed with no reference links and clear incoming inline link state. */
	blockReusable: boolean[];
}

/**
 * Lex `source` as `markdownParser.lexer` does, but take a top-level block from `previous` when its source is unchanged.
 *
 * marked lexes in two passes: a block pass over the whole source that finds the blocks and queues their inline text,
 * then an inline pass over the queue, which takes most of the time. While a message streams, only its last block
 * changes, so re-running the block pass keeps every boundary exact (a full lex decides each one) and only the inline
 * pass is skipped for unchanged blocks. Marked resets `inRawBlock` before every queue entry, so cross-block inline
 * state is governed by `inLink` plus document-wide reference link definitions; blocks are reused and recorded only
 * when there are no definitions and `inLink` is clear before (and, for lex reuse, after) them. The last block is never
 * reused as a whole: trimPartialClosingFences rewrites it in place.
 */
function lexReusingInline(source: string, previous: InlineCache | undefined): LexResult {
	// Marked scans the remaining text for each extension before every inline text token. Quoted shell
	// words need a dollar; without one, only backslash-delimited math can still match.
	const parser = source.includes("$") ? markdownParser : source.includes("\\") ? shellMathParser : plainMarkdownParser;
	const lexer = new Lexer(parser.defaults);
	const tokens = lexer.tokens;
	// lex() normalizes line endings before its block pass; blockTokens() does not.
	lexer.blockTokens(source.replace(/\r\n?/g, "\n"), tokens);
	// Detach inlineQueue from the lexer immediately so drained entries cannot remain retained via the shared tokenizer.
	const queue = lexer.inlineQueue;
	lexer.inlineQueue = [];
	const lexQueueEntry = (entry: { src: string; tokens: Token[] }): void => {
		// Mirror marked's Lexer.lex() which resets inRawBlock before every inline queue entry.
		lexer.state.inRawBlock = false;
		lexer.inlineTokens(entry.src, entry.tokens);
	};

	// Map every token array inside each top-level block to its block index so orphaned queue entries
	// left behind by marked backtracking (e.g. a discarded list item inside a blockquote) are still
	// lexed in exact FIFO order and never stall or misattribute inline link state.
	const blockOfArray = new Map<Token[], number>();
	for (let i = 0; i < tokens.length; i++) {
		collectTokenArrays(tokens[i], blockOfArray, i);
	}
	const blockEnd = new Int32Array(tokens.length).fill(-1);
	let lastOwner = -1;
	let monotonic = true;
	for (let q = 0; q < queue.length; q++) {
		const owner = blockOfArray.get(queue[q].tokens);
		if (owner === undefined) continue;
		if (owner < lastOwner) {
			monotonic = false;
			break;
		}
		lastOwner = owner;
		blockEnd[owner] = q + 1;
	}
	const blockReusable = new Array<boolean>(tokens.length).fill(false);
	if (!monotonic) {
		for (const entry of queue) lexQueueEntry(entry);
		return { tokens, reusable: undefined, blockReusable };
	}

	const reusable: InlineCache | undefined =
		Object.keys(tokens.links).length === 0 ? { blocks: new Map(), cells: new Map() } : undefined;
	const inlineStateClear = () => !lexer.state.inLink;
	let next = 0;
	for (let i = 0; i < tokens.length; i++) {
		// Flush any orphaned queue entries emitted before block `i` so lexer.state matches Lexer.lex().
		while (next < queue.length && !blockOfArray.has(queue[next].tokens)) {
			lexQueueEntry(queue[next]);
			next++;
		}
		const end = blockEnd[i] > next ? blockEnd[i] : next;
		let pureSpan = true;
		for (let q = next; q < end; q++) {
			if (blockOfArray.get(queue[q].tokens) !== i) {
				pureSpan = false;
				break;
			}
		}
		const isLast = i === tokens.length - 1;
		const clearBefore = inlineStateClear();
		blockReusable[i] = Boolean(reusable && pureSpan && clearBefore);
		const cached = reusable && pureSpan && clearBefore && !isLast ? previous?.blocks.get(tokens[i].raw) : undefined;
		if (cached) {
			tokens[i] = cached;
		} else if (isLast && reusable && pureSpan && tokens[i].type === "table") {
			// Marked queues one inline parse per cell. Only skip entries with clear link state on both sides.
			for (let q = next; q < end; q++) {
				const entry = queue[q];
				const clear = inlineStateClear();
				const cell = clear ? previous?.cells.get(q) : undefined;
				if (cell?.src === entry.src) {
					for (const token of cell.tokens) entry.tokens.push(token);
				} else {
					lexQueueEntry(entry);
				}
				if (clear && inlineStateClear()) reusable.cells.set(q, entry);
			}
		} else {
			for (let q = next; q < end; q++) lexQueueEntry(queue[q]);
		}
		next = end;
		if (reusable && pureSpan && clearBefore && !isLast && inlineStateClear())
			reusable.blocks.set(tokens[i].raw, tokens[i]);
	}
	// Trailing unowned entries: lex them in exact FIFO order as lex() would.
	for (; next < queue.length; next++) lexQueueEntry(queue[next]);
	return { tokens, reusable, blockReusable };
}

/** Record every token array inside top-level block `blockIndex` in `into`. */
function collectTokenArrays(token: Token, into: Map<Token[], number>, blockIndex: number): void {
	const add = (tokens: Token[] | undefined) => {
		if (!tokens) return;
		into.set(tokens, blockIndex);
		for (const child of tokens) collectTokenArrays(child, into, blockIndex);
	};
	switch (token.type) {
		case "list":
			for (const item of token.items) add(item.tokens);
			break;
		case "table":
			for (const cell of token.header) add(cell.tokens);
			for (const row of token.rows) for (const cell of row) add(cell.tokens);
			break;
		case "blockquote":
		case "heading":
		case "paragraph":
		case "text":
			add(token.tokens);
			break;
	}
}

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface DefaultTextStyle {
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	heading: (text: string) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	/** Highlighted lines of a code block. A Markdown component reuses the result for the same code until invalidate(). */
	highlightCode?: {
		(
			code: string,
			lang?: string,
			previous?: readonly string[],
			provisional?: boolean,
			openingLineComplete?: boolean,
		): string[];
		/** Supply empty-fence ANSI and opt into the openingLineComplete argument. */
		emptyLine?: (lang?: string) => string;
	};
	/** Prefix applied to each rendered code block line (default: "  ") */
	codeBlockIndent?: string;
	/**
	 * URL a terminal can open for a link href, or undefined when the link points nowhere and renders as plain text
	 * (default: keeps http, https, mailto and file URLs).
	 */
	resolveLink?: (href: string) => string | undefined;
	/** Print link targets after the link text also when the terminal makes links clickable (default: false). */
	showLinkUrls?: boolean;
}

export interface MarkdownOptions {
	/** Allow provisional colors in a growing open fence. Call setText when streaming ends, even for unchanged text. */
	isStreaming?: () => boolean;
	/** Preserve source list markers instead of normalizing them. */
	preserveOrderedListMarkers?: boolean;
	/** Preserve source backslash escapes instead of normalizing escaped punctuation. */
	preserveBackslashEscapes?: boolean;
	/** Transform source Markdown before parsing, with the exact width available for content. */
	transform?: (markdown: string, availableWidth: number) => string;
	/** Create display-only decorators on first render and after invalidate(), in priority order. */
	decorators?: () => readonly MarkdownRenderDecorator[];
	/** Render supported LaTeX math expressions as Unicode text (default: true). */
	renderLatex?: boolean;
}

/** Inline context in the source, before wrapping or inserting any decoration. */
export interface MarkdownInlineContext {
	/** Any preceding text on this source line, excluding blockquote and list markers. */
	linePrefix: string;
	/** Zero outside a heading. */
	headingLevel: number;
	inQuote: boolean;
	inItalic: boolean;
	inStrong: boolean;
}

export interface MarkdownStrongSpan extends MarkdownInlineContext {
	text: string;
	/** True if this strong span contains only a single plain text token. */
	plain: boolean;
}

export interface MarkdownTextSpan extends MarkdownInlineContext {
	kind: "text" | "escape";
	text: string;
	/** True when the renderer owns an implicit link target for this span. Explicit links are skipped. */
	linked: boolean;
}

export interface MarkdownTextDecoration {
	/** Terminal escapes to open and close the style of the span's non-blank content. */
	style?: { open: string; close: string };
	/** Sorted, nonoverlapping UTF-16 ranges in the span. Each replacement copies its original source atomically. */
	replacements?: readonly { start: number; end: number; text: string }[];
}

/** Display-only hooks called while rendering uncached blocks; the first result for each span wins. */
export interface MarkdownRenderDecorator {
	/** Generated text to display before a heading title, in the heading's style. */
	headingPrefix?(text: string, level: number): string | undefined;
	/** Generated text (optionally styled) to display inside a strong span before its contents. */
	strongPrefix?(span: MarkdownStrongSpan): string | undefined;
	/** Decorate one line of text. Return terminal styling here, never Markdown to reparse. */
	text?(span: MarkdownTextSpan): MarkdownTextDecoration | undefined;
}

const ROOT_INLINE_CONTEXT: MarkdownInlineContext = {
	linePrefix: "",
	headingLevel: 0,
	inQuote: false,
	inItalic: false,
	inStrong: false,
};

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
	inQuote?: boolean;
}

/** A top-level block of the last render, keyed by its source, reused by the next render. */
interface RenderedBlock {
	/** Width and type of the following block (which decides the spacing) that the lines were rendered for. */
	width: number;
	nextTokenType: string | undefined;
	lines: string[];
	exactWidth?: boolean;
	/** Highlighted lines of the block's code, keyed by language and source; they survive a resize or new spacing. */
	highlightedCode: Map<string, string[]>;
	source?: MarkdownSource;
}

interface TableRow {
	raw: string;
	cells: { text: string; width: number; word: number }[];
	ranges?: ReturnType<MarkdownSource["rangesSince"]>;
	lines?: string[];
}

/** Only the last top-level fence or table can grow. Retain one frame, not every version of its source. */
interface GrowingBlock {
	raw: string;
	width: number;
	selection: boolean;
	highlighted?: string[];
	linked?: string[];
	rows: TableRow[];
	columns?: number[];
	wrapped: { text: string; lines: string[] }[];
}

/** Keeps hrefs a terminal can open; relative paths and placeholders need a resolver that knows the base. */
function defaultLinkUrl(href: string): string | undefined {
	return /^(https?|mailto|file):/i.test(href) ? href : undefined;
}

export class Markdown implements Component {
	private text: string;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private defaultTextStyle?: DefaultTextStyle;
	private theme: MarkdownTheme;
	private options: MarkdownOptions;
	private defaultStylePrefix?: string;
	private renderingLinkText = false;
	private decorators?: readonly MarkdownRenderDecorator[];

	// Cache for rendered output
	private cachedText?: string;
	private cachedWidth?: number;
	private cachedLines?: string[];
	// The lines and every block of the last frame share one set of link capabilities.
	private hyperlinks = false;
	private inlineUrls = false;
	// Whether the cached lines carry selection sources. Only a selection reader's render gets such lines.
	private cachedForSelectionReader = false;
	// Parsed top-level blocks paired with their source offsets survive theme and width invalidation. Held weakly: a
	// token tree is about ten times the size of its source, and every message of a long transcript keeps a Markdown
	// component. The blocks survive a burst of re-renders, such as a theme preview, and are collected afterwards.
	private cachedBlocks?: WeakRef<{
		source: string;
		blocks: readonly IndexedMarkdownBlock[];
		hasReferenceLinks: boolean;
	}>;
	// The last lex's top-level blocks by source, so the next lex runs the inline pass only for changed blocks (see
	// lexReusingInline). Held weakly like the tokens, which hold the same blocks.
	private lexedBlocks?: WeakRef<InlineCache>;
	// The last render's top-level blocks. While a message streams only its last block changes, so a render styles and
	// wraps only that block. Each render keeps only the blocks it used, which drops a streamed block's earlier versions.
	// Held weakly like the tokens: the blocks repeat the source in their keys and the code in their highlighting, and
	// only a burst of renders, such as streaming or a resize, needs them.
	private blocks?: WeakRef<Map<string, RenderedBlock>>;
	// Highlighted code of the block being rendered, only set while renderBlock runs.
	private blockHighlightedCode?: Map<string, string[]>;
	private growing?: WeakRef<GrowingBlock>;
	// Keep the open fence alive across GC between stream deltas, never for completed history.
	private streamingFence?: GrowingBlock;
	// Memoizes code-block path existence across append-only streaming renders so growing fences stay O(N).
	private readonly existingPaths = new Map<string, boolean>();
	private blockSource?: MarkdownSource;
	// The document of the last render for a selection reader; it holds that frame's sources. Other renders leave it
	// alone: that frame may still be selected.
	private selectionDocument?: SelectionDocument;

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		options?: MarkdownOptions,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.theme = theme;
		this.defaultTextStyle = defaultTextStyle;
		this.options = options ? { ...options } : {};
	}

	setText(text: string): void {
		if (!text.startsWith(this.text)) {
			this.existingPaths.clear();
		}
		this.text = text;
		this.clearRenderCache();
	}

	invalidate(): void {
		this.clearRenderCache();
		// The theme may have changed, which changes every styled line and the default style's prefix.
		this.blocks = undefined;
		this.growing = undefined;
		this.streamingFence = undefined;
		this.existingPaths.clear();
		this.defaultStylePrefix = undefined;
		this.decorators = undefined;
	}

	private clearRenderCache(): void {
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): readonly string[] {
		const forSelectionReader = isRenderingForSelectionReader();
		const { hyperlinks, inlineUrls = false } = getCapabilities();
		const linksChanged = this.hyperlinks !== hyperlinks || this.inlineUrls !== inlineUrls;
		// Check cache
		if (
			!linksChanged &&
			this.cachedLines &&
			this.cachedText === this.text &&
			this.cachedWidth === width &&
			this.cachedForSelectionReader === forSelectionReader
		) {
			return this.cachedLines;
		}
		this.hyperlinks = hyperlinks;
		this.inlineUrls = inlineUrls;

		// Calculate available width for content (subtract horizontal padding)
		const contentWidth = Math.max(1, width - this.paddingX * 2);
		const text = this.options.transform?.(this.text, contentWidth) ?? this.text;
		if (forSelectionReader) this.selectionDocument ??= new SelectionDocument();
		const selectionDocument = forSelectionReader ? this.selectionDocument : undefined;
		if (selectionDocument) {
			selectionDocument.sources.length = 0;
			selectionDocument.text = this.text;
		}

		// Don't render anything if there's no actual text
		if (!text || text.trim() === "") {
			this.blocks = undefined;
			this.streamingFence = undefined;
			const result: string[] = [];
			// Update cache
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			this.cachedForSelectionReader = forSelectionReader;
			return result;
		}

		// Replace tabs with 3 spaces for consistent rendering
		const alignedSource = selectionDocument ? alignSourceText(this.text, text) : undefined;
		const mapSource = alignedSource !== undefined;
		const transformedSource = alignedSource ?? new SourceText(text);
		const normalizedSource = transformedSource.replace(/\r\n?/g, "\n").replace(/\t/g, "   ");
		const normalizedText = normalizedSource.text;

		// Parse markdown to HTML-like tokens paired atomically with their normalized source offsets
		this.decorators ??= this.options.decorators?.();
		const cached = this.cachedBlocks?.deref();
		let parsedBlocks = cached?.source === normalizedText ? cached.blocks : undefined;
		let hasReferenceLinks = cached?.source === normalizedText ? cached.hasReferenceLinks : false;
		if (!parsedBlocks) {
			const lexed = lexReusingInline(normalizedText, this.lexedBlocks?.deref());
			const tokens = lexed.tokens;
			this.lexedBlocks = lexed.reusable && new WeakRef(lexed.reusable);
			trimPartialClosingFences(tokens);
			const indexed: IndexedMarkdownBlock[] = [];
			let cursor = 0;
			for (let i = 0; i < tokens.length; i++) {
				const token = tokens[i];
				const offset = normalizedText.indexOf(token.raw, cursor);
				indexed.push({ token, offset, reusable: lexed.blockReusable[i] ?? false });
				if (offset >= 0) cursor = offset + token.raw.length;
			}
			removeHtmlCommentBlocks(indexed, (block) => block.token);
			hasReferenceLinks = Object.keys(tokens.links).length > 0;
			parsedBlocks = indexed;
			this.cachedBlocks = new WeakRef({ source: normalizedText, blocks: parsedBlocks, hasReferenceLinks });
		}

		// A reference link resolves through a definition anywhere in the text, so blocks with the same source can render
		// differently; such texts are rare in practice and render without reusing blocks.
		const reuseBlocks = !hasReferenceLinks;
		const previousBlocks = this.blocks?.deref();
		const previousTail = this.streamingFence ?? this.growing?.deref();
		this.streamingFence = undefined;
		this.growing = undefined;
		const blocks = new Map<string, RenderedBlock>();
		this.blocks = new WeakRef(blocks);
		const contentLines: string[] = [];
		let exactWidth = true;
		for (let i = 0; i < parsedBlocks.length; i++) {
			const { token, offset: tokenOffset, reusable: blockReusable } = parsedBlocks[i];
			const mapped =
				tokenOffset >= 0
					? normalizedSource.slice(tokenOffset, tokenOffset + token.raw.length)
					: new SourceText(token.raw, []);
			const hasSpans = tokenOffset >= 0 && mapped.spans.length > 0;
			const originalStart = hasSpans ? mapped.spans[0].sourceStart : 0;
			const originalEnd = hasSpans ? mapped.spans[mapped.spans.length - 1].sourceEnd : 0;
			const original = hasSpans ? this.text.slice(originalStart, originalEnd) : token.raw;
			const nextTokenType = parsedBlocks[i + 1]?.token.type;
			const blockKey = `${hasSpans ? originalStart : `unmapped:${i}`}\0${token.raw}\0${original}`;
			const canReuseBlock = reuseBlocks && blockReusable;
			const reused = canReuseBlock && !blocks.has(blockKey) ? previousBlocks?.get(blockKey) : undefined;
			const block: RenderedBlock = reused ?? { width: -1, nextTokenType, lines: [], highlightedCode: new Map() };
			if (
				linksChanged ||
				block.width !== width ||
				block.nextTokenType !== nextTokenType ||
				!!block.source !== mapSource ||
				(block.source && block.source.offset !== originalStart)
			) {
				this.blockSource =
					mapSource && selectionDocument
						? new MarkdownSource(
								original,
								new SourceText(
									mapped.text,
									mapped.spans.map((span) => ({
										...span,
										sourceStart: span.sourceStart - originalStart,
										sourceEnd: span.sourceEnd - originalStart,
									})),
									mapped.allowUnmappedDecorations,
								),
								token,
								selectionDocument,
								originalStart,
							)
						: undefined;
				let tail: GrowingBlock | undefined;
				if (
					canReuseBlock &&
					!nextTokenType &&
					(token.type === "code" || token.type === "table") &&
					!token.raw.includes("\x1b]pi:")
				) {
					tail =
						previousTail &&
						!linksChanged &&
						previousTail.selection === mapSource &&
						token.raw.startsWith(previousTail.raw)
							? previousTail
							: { raw: token.raw, width, selection: mapSource, rows: [], wrapped: [] };
					tail.raw = token.raw;
					this.growing = new WeakRef(tail);
				}
				this.renderBlock(block, token, nextTokenType, width, contentWidth, tail);
				block.source = this.blockSource;
				this.blockSource = undefined;
			} else if (!nextTokenType && previousTail?.raw === token.raw) {
				this.growing = new WeakRef(previousTail);
			}
			if (block.source) selectionDocument?.sources.push(block.source);
			if (!block.exactWidth) exactWidth = false;
			// A final update can have exactly the same source, especially after cancellation.
			if (canReuseBlock && !this.streamingFence) blocks.set(blockKey, block);
			for (const line of block.lines) {
				contentLines.push(line);
			}
		}

		// Add top/bottom padding (empty lines)
		const bgFn = this.defaultTextStyle?.bgColor;
		const emptyLine = " ".repeat(width);
		const emptyLines: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			const line = bgFn ? applyBackgroundToLine(emptyLine, width, bgFn) : emptyLine;
			emptyLines.push(line);
		}
		flattenLines(emptyLines);

		// Combine top padding, content, and bottom padding
		const result = emptyLines.concat(contentLines, emptyLines);
		if (exactWidth) paddedLineWidths.set(result, width);

		// Update cache
		this.cachedText = this.text;
		this.cachedWidth = width;
		this.cachedLines = result;
		this.cachedForSelectionReader = forSelectionReader;

		return result.length > 0 ? result : [""];
	}

	/** Render one top-level block to output lines: wrapped, with margins, and padded or backgrounded to the width. */
	private renderBlock(
		block: RenderedBlock,
		token: Token,
		nextTokenType: string | undefined,
		width: number,
		contentWidth: number,
		tail?: GrowingBlock,
	): void {
		this.blockHighlightedCode = block.highlightedCode;
		const padding = new LinePadding(width, this.paddingX, this.defaultTextStyle?.bgColor);
		const lines: string[] = [];
		const source = this.blockSource;
		if (tail) source?.useLocalRuns();
		block.exactWidth = !tail;
		// Image lines skip wrapping, so split them here: hard breaks after an image must stay separate rows.
		const tokenLines = this.renderToken(token, contentWidth, nextTokenType, undefined, tail).flatMap((line) =>
			isImageLine(line) ? line.split("\n") : [line],
		);
		const wrapped = tail?.wrapped;
		for (let index = 0; index < tokenLines.length; index++) {
			const line = tokenLines[index];
			if (isImageLine(line)) {
				block.exactWidth = false;
				lines.push(line);
				continue;
			}
			const cached = wrapped?.[index];
			if (cached && tail?.width === width && cached.text === line) {
				for (const row of cached.lines) lines.push(row);
				continue;
			}
			const start = lines.length;
			visitWrappedLines(line, contentWidth, (row, cells) => {
				lines.push(padding.pad(source ? row + SELECTION_SOURCE_END : row, cells));
			});
			if (wrapped) wrapped[index] = { text: line, lines: lines.slice(start) };
		}
		if (tail) {
			tail.width = width;
			tail.wrapped.length = tokenLines.length;
		}
		block.exactWidth &&= padding.exactWidth;
		this.blockHighlightedCode = undefined;
		flattenLines(lines);
		block.lines = lines.some(isImageLine)
			? lines.map((line) => line.replace(SELECTION_METADATA, ""))
			: (this.blockSource?.wrap(lines) ?? lines);
		block.width = width;
		block.nextTokenType = nextTokenType;
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	private applyDefaultStyle(text: string): string {
		if (!this.defaultTextStyle) {
			return text;
		}

		let styled = text;

		// Apply foreground color (NOT background - that's applied at padding stage)
		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		// Apply text decorations using this.theme
		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		return styled;
	}

	private getDefaultStylePrefix(): string {
		if (!this.defaultTextStyle) {
			return "";
		}

		if (this.defaultStylePrefix !== undefined) {
			return this.defaultStylePrefix;
		}

		const sentinel = "\u0000";
		let styled = sentinel;

		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		const sentinelIndex = styled.indexOf(sentinel);
		this.defaultStylePrefix = sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
		return this.defaultStylePrefix;
	}

	/** Style plain block text with the enclosing context (e.g. a blockquote's), else the default text style. */
	private applyBlockTextStyle(text: string, styleContext?: InlineStyleContext): string {
		return styleContext ? styleContext.applyText(text) : this.applyDefaultStyle(text);
	}

	private getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	private getDefaultInlineStyleContext(): InlineStyleContext {
		return {
			applyText: (text: string) => this.applyDefaultStyle(text),
			stylePrefix: this.getDefaultStylePrefix(),
		};
	}

	private readonly hasExistingPath = (path: string): boolean => {
		const cached = this.existingPaths.get(path);
		if (cached !== undefined) return cached;
		const exists = existsSync(path);
		this.existingPaths.set(path, exists);
		return exists;
	};

	/** Wrap local paths and URLs in OSC 8 hyperlinks so every wrapped row stays clickable. */
	private linkifyText(
		text: string,
		render?: (start: number, end: number, linked: boolean) => string,
		pathExists?: (path: string) => boolean,
	): string {
		if (this.renderingLinkText || !this.hyperlinks) {
			return render?.(0, text.length, false) ?? text;
		}
		let result = "";
		let start = 0;
		for (const match of text.matchAll(LINKABLE_TEXT_REGEX)) {
			const end = match.index + match[0].length;
			const target = linkTarget(match[0], text[end], pathExists);
			if (!target) {
				continue;
			}
			if (match.index > start) {
				result += render?.(start, match.index, false) ?? text.slice(start, match.index);
			}
			start = end;
			result += hyperlink(render?.(match.index, start, true) ?? match[0], target);
		}
		if (start === 0) {
			return render?.(0, text.length, false) ?? text;
		}
		return start < text.length ? result + (render?.(start, text.length, false) ?? text.slice(start)) : result;
	}

	/** Match across syntax colors, but wrap the original bytes between the first and last visible characters. */
	private linkifyAnsiLine(line: string, pathExists?: (path: string) => boolean): string {
		if (!line.includes("/")) return line;
		if (!line.includes("\x1b")) return this.linkifyText(line, undefined, pathExists);

		// Regex indices are UTF-16 offsets. Mark cells inside existing links so even partial overlaps are skipped.
		const offsets = new Int32Array(line.length);
		let visible = "";
		let linked = false;
		for (let i = 0; i < line.length; ) {
			const ansi = extractAnsiCode(line, i);
			if (ansi) {
				const link = parseOsc8Hyperlink(ansi.code);
				if (link !== undefined) linked = link !== null;
				i += ansi.length;
			} else {
				offsets[visible.length] = linked ? -1 : i;
				visible += line[i++];
			}
		}

		let result = "";
		let cursor = 0;
		for (const match of visible.matchAll(LINKABLE_TEXT_REGEX)) {
			const end = match.index + match[0].length;
			if (offsets.subarray(match.index, end).includes(-1)) continue;
			const target = linkTarget(match[0], visible[end], pathExists);
			if (!target) continue;
			const from = offsets[match.index];
			const to = offsets[end - 1] + 1;
			result += line.slice(cursor, from) + hyperlink(line.slice(from, to), target);
			cursor = to;
		}
		return result + line.slice(cursor);
	}

	private firstDecoration<T>(visit: (decorator: MarkdownRenderDecorator) => T | undefined): T | undefined {
		for (const decorator of this.decorators ?? []) {
			try {
				const value = visit(decorator);
				if (value !== undefined) return value;
			} catch {
				// A display-only extension must not interrupt rendering the reply.
			}
		}
		return undefined;
	}

	private renderDecoratedText(
		text: string,
		mapped: SourceText | undefined,
		context: MarkdownInlineContext,
		kind: MarkdownTextSpan["kind"],
		applyText: (text: string) => string,
		linkPaths: boolean,
	): string {
		const source = this.blockSource;
		const renderLine = (line: string, start: number, linePrefix: string): string => {
			const renderSpan = (from: number, to: number, linked: boolean): string => {
				const spanText = line.slice(from, to);
				if (!spanText) return "";
				const renderOriginal = (left: number, right: number) => {
					const original = spanText.slice(left, right);
					const offset = start + from;
					return source && mapped && original
						? source.annotate(original, mapped.slice(offset + left, offset + right))
						: original;
				};
				const decoration = this.firstDecoration((decorator) =>
					decorator.text?.({
						...context,
						kind,
						text: spanText,
						linePrefix: linePrefix + line.slice(0, from),
						linked,
					}),
				);
				const edits = decoration?.replacements ?? [];
				const style = decoration?.style;
				const spanEnd = style
					? Math.max(spanText.trimEnd().length, edits[edits.length - 1]?.end ?? 0)
					: spanText.length;
				let cursor = style
					? Math.min(spanText.length - spanText.trimStart().length, edits[0]?.start ?? spanEnd)
					: 0;
				let rendered = renderOriginal(0, cursor) + (style && cursor < spanEnd ? style.open : "");
				for (const edit of edits) {
					rendered += renderOriginal(cursor, edit.start);
					const offset = start + from;
					rendered +=
						source && mapped
							? source.atomic(edit.text, mapped.slice(offset + edit.start, offset + edit.end))
							: edit.text;
					cursor = edit.end;
				}
				rendered += renderOriginal(cursor, spanEnd);
				if (style && spanEnd > 0) rendered += style.close;
				return rendered + renderOriginal(spanEnd, spanText.length);
			};
			return applyText(linkPaths ? this.linkifyText(line, renderSpan) : renderSpan(0, line.length, false));
		};

		let result = "";
		let offset = 0;
		for (const line of text.split("\n")) {
			if (offset > 0) result += "\n";
			result += renderLine(line, offset, offset === 0 ? context.linePrefix : "");
			offset += line.length + 1;
		}
		return result;
	}

	private renderStrongPrefix(token: Tokens.Strong, context: MarkdownInlineContext): string {
		const { text, tokens } = token;
		const child = tokens[0];
		const plain = tokens.length === 1 && child?.type === "text" && !child.tokens?.length;
		const prefix = this.firstDecoration((decorator) => decorator.strongPrefix?.({ ...context, text, plain })) ?? "";
		return this.blockSource?.generatedPrefix(prefix) ?? prefix;
	}

	private renderCodespan(text: string): string {
		if (this.renderingLinkText || !this.hyperlinks) {
			return this.theme.code(text);
		}
		if (isSingleCodespanLink(text)) {
			const target = linkTarget(text);
			if (target) {
				return this.theme.code(hyperlink(text, target));
			}
		}
		return this.theme.code(this.linkifyText(text));
	}

	private renderToken(
		token: Token,
		width: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		tail?: GrowingBlock,
	): string[] {
		const lines: string[] = [];
		const source = this.blockSource;

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingPrefix = `${"#".repeat(headingLevel)} `;

				// Build a heading-specific style context so inline tokens (codespan, bold, etc.)
				// restore heading styling after their own ANSI resets instead of falling back to
				// the default text style.
				let headingStyleFn: (text: string) => string;
				if (headingLevel === 1) {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(this.theme.underline(text)));
				} else {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(text));
				}

				const headingStyleContext: InlineStyleContext = {
					applyText: headingStyleFn,
					stylePrefix: this.getStylePrefix(headingStyleFn),
				};

				let decoration = "";
				let context: MarkdownInlineContext | undefined;
				if (this.decorators?.length) {
					context = {
						...ROOT_INLINE_CONTEXT,
						headingLevel,
						linePrefix: headingPrefix,
						inQuote: styleContext?.inQuote ?? false,
						inItalic: styleContext?.inQuote ?? false,
					};
					const prefix = this.firstDecoration((decorator) => decorator.headingPrefix?.(token.text, headingLevel));
					if (prefix) {
						const styled = headingStyleFn(prefix);
						decoration = source?.generatedPrefix(styled) ?? styled;
					}
				}
				const headingText = decoration + this.renderInlineTokens(token.tokens || [], headingStyleContext, context);
				const styledHeading = headingLevel >= 3 ? headingStyleFn(headingPrefix) + headingText : headingText;
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "paragraph": {
				const paragraphText = this.renderInlineTokens(token.tokens || [], styleContext);
				lines.push(paragraphText);
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "text":
				lines.push(this.renderInlineTokens([token], styleContext));
				break;

			case "latexBlock": {
				const latexToken = token as LatexToken;
				let rendered =
					!latexToken.pending && this.options.renderLatex !== false
						? renderLatex(latexToken.text, { display: true })
						: undefined;
				// A 2D layout cannot be wrapped row by row; fall back to the raw source when it does not fit.
				if (rendered === undefined || rendered.split("\n").some((line) => visibleWidth(line) > width)) {
					rendered = latexToken.raw.trim();
				}
				for (const line of rendered.split("\n")) {
					const styled = this.applyBlockTextStyle(line, styleContext);
					lines.push(source?.atomic(styled, source.raw(token)) ?? styled);
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "code": {
				const indent = this.theme.codeBlockIndent ?? "  ";
				const raw = source?.raw(token);
				const code = source?.content(token);
				const fenced = token.codeBlockStyle !== "indented";
				const fence = fenced ? closingFence(token.raw) : undefined;
				const opening = this.theme.codeBlockBorder(`\`\`\`${token.lang || ""}`);
				lines.push(
					source && raw && fenced ? source.atomic(opening, raw.slice(0, raw.text.indexOf("\n"))) : opening,
				);
				let codeLines: string[];
				if (this.theme.highlightCode) {
					const key = `${token.lang ?? ""}\0${token.text}`;
					let highlighted = this.blockHighlightedCode?.get(key);
					if (!highlighted) {
						const provisional = !!(tail && fenced && !fence && this.options.isStreaming?.());
						if (provisional) this.streamingFence = tail;
						// Marked already emits a code token for a partial language tag such as ```t.
						// Don't resolve that tag as a language until the opening line and some code arrive.
						if (!this.theme.highlightCode.emptyLine) {
							highlighted = this.theme.highlightCode(token.text, token.lang, tail?.highlighted, provisional);
						} else if (provisional && token.text === "") {
							highlighted = [this.theme.highlightCode.emptyLine(token.lang)];
						} else {
							highlighted = this.theme.highlightCode(
								token.text,
								token.lang,
								tail?.highlighted,
								provisional,
								!provisional || token.raw.includes("\n"),
							);
						}
						this.blockHighlightedCode?.set(key, highlighted);
					}
					codeLines = highlighted;
				} else {
					codeLines = token.text.split("\n").map((line: string) => this.theme.codeBlock(line));
				}
				const linkPaths = !this.renderingLinkText && this.hyperlinks;
				const previousLinks = tail?.linked;
				const linked: string[] | undefined = tail && linkPaths ? [] : undefined;
				let codeOffset = 0;
				for (let i = 0; i < codeLines.length; i++) {
					const line = codeLines[i];
					// In code blocks, require bare paths to exist on disk so routes, imports, and regexes stay plain.
					const linkedLine = !linkPaths
						? line
						: previousLinks && tail?.highlighted?.[i] === line
							? previousLinks[i]
							: this.linkifyAnsiLine(line, this.hasExistingPath);
					linked?.push(linkedLine);
					const end = code?.text.indexOf("\n", codeOffset) ?? -1;
					const mapped = code?.slice(codeOffset, end < 0 ? code.text.length : end);
					lines.push(indent + (source && mapped ? source.annotate(linkedLine, mapped) : linkedLine));
					codeOffset = end + 1;
				}
				if (tail) {
					tail.highlighted = codeLines;
					tail.linked = linked;
				}
				const closing = this.theme.codeBlockBorder("```");
				lines.push(source && raw && fence ? source.atomic(closing, raw.slice(fence.index + 1)) : closing);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				break;
			}

			case "list": {
				const listLines = this.renderList(token as Tokens.List, 0, width, styleContext);
				lines.push(...listLines);
				// Don't add spacing after lists if a space token follows
				// (the space token will handle it)
				break;
			}

			case "table": {
				const tableLines = this.renderTable(token as Tokens.Table, width, nextTokenType, styleContext, tail);
				lines.push(...tableLines);
				break;
			}

			case "blockquote": {
				const quoteStyle = (text: string) => this.theme.quote(this.theme.italic(text));
				const quoteStylePrefix = this.getStylePrefix(quoteStyle);
				const applyQuoteStyle = (line: string): string => {
					if (!quoteStylePrefix) {
						return quoteStyle(line);
					}
					const lineWithReappliedStyle = line.replace(/\x1b\[0m/g, `\x1b[0m${quoteStylePrefix}`);
					return quoteStyle(lineWithReappliedStyle);
				};

				// With no room for another border ("│ " plus at least one content column), render the
				// nested content without one. Otherwise each extra level re-wraps every child line at
				// width 1 and the output grows exponentially with nesting depth.
				if (width < 3) {
					const quoteTokens = token.tokens || [];
					for (let i = 0; i < quoteTokens.length; i++) {
						for (const line of this.renderToken(quoteTokens[i], width, quoteTokens[i + 1]?.type, styleContext)) {
							lines.push(line);
						}
					}
					break;
				}

				// Calculate available width for quote content (subtract border "│ " = 2 chars)
				const quoteContentWidth = width - 2;

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children with renderToken() instead of renderInlineTokens().
				// Default message style should not apply inside blockquotes.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: (text: string) => text,
					stylePrefix: quoteStylePrefix,
					inQuote: true,
				};
				const quoteTokens = token.tokens || [];
				const renderedQuoteLines: string[] = [];
				for (let i = 0; i < quoteTokens.length; i++) {
					const quoteToken = quoteTokens[i];
					const nextQuoteToken = quoteTokens[i + 1];
					for (const line of this.renderToken(
						quoteToken,
						quoteContentWidth,
						nextQuoteToken?.type,
						quoteInlineStyleContext,
					)) {
						renderedQuoteLines.push(line);
					}
				}

				// Avoid rendering an extra empty quote line before the outer blockquote spacing.
				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
				}

				for (const quoteLine of renderedQuoteLines) {
					const styledLine = applyQuoteStyle(quoteLine);
					const wrappedLines = wrapTextWithAnsi(styledLine, quoteContentWidth);
					for (const wrappedLine of wrappedLines) {
						lines.push(this.theme.quoteBorder("│ ") + wrappedLine);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
				}
				break;
			}

			case "hr":
				{
					const styled = this.theme.hr("─".repeat(Math.min(width, 80)));
					lines.push(source?.atomic(styled, source.raw(token)) ?? styled);
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html":
				// Render HTML as plain text (escaped for terminal), without its comments
				if ("raw" in token && typeof token.raw === "string") {
					const styled = this.applyBlockTextStyle(stripHtmlComments(token.raw).trim(), styleContext);
					lines.push(source?.annotate(styled, source.content(token).trim()) ?? styled);
				}
				break;

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		return lines;
	}

	private renderInlineTokens(
		tokens: Token[],
		styleContext?: InlineStyleContext,
		context?: MarkdownInlineContext,
	): string {
		let result = "";
		const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		const applyTextWithNewlines = (text: string): string => {
			const segments: string[] = text.split("\n");
			return segments.map((segment: string) => applyText(segment)).join("\n");
		};
		if (!context && this.decorators?.length && !this.renderingLinkText) {
			context = resolvedStyleContext.inQuote
				? { ...ROOT_INLINE_CONTEXT, inQuote: true, inItalic: true }
				: ROOT_INLINE_CONTEXT;
		}
		let linePrefix = context?.linePrefix ?? "";

		// After a skipped HTML comment, drop the next text's leading space if the text before ended with one,
		// so "a <!-- c --> b" renders as "a b".
		let dropLeadingSpace = false;
		for (let i = 0; i < tokens.length; i++) {
			let token = tokens[i];
			const source = this.blockSource;
			let contentSource = source?.content(token);
			const tokenContext = context && { ...context, linePrefix };
			if (context) {
				const newline = token.raw.lastIndexOf("\n");
				linePrefix = newline < 0 ? linePrefix + token.raw : token.raw.slice(newline + 1);
			}
			if (dropLeadingSpace && token.type === "text" && !token.tokens?.length && /^[ \t]/.test(token.text)) {
				contentSource = contentSource?.slice(token.text.length - token.text.trimStart().length);
				token = { ...token, text: token.text.replace(/^[ \t]+/, "") };
			}
			dropLeadingSpace = false;
			switch (token.type) {
				case "latex": {
					const latexToken = token as LatexToken;
					const rendered =
						!latexToken.pending && this.options.renderLatex !== false
							? (renderLatex(latexToken.text) ?? latexToken.raw)
							: latexToken.raw;
					const styled = applyTextWithNewlines(rendered);
					result += source?.atomic(styled, source.raw(token)) ?? styled;
					break;
				}

				case "escape": {
					const text = this.options.preserveBackslashEscapes ? token.raw : token.text;
					const mapped = this.options.preserveBackslashEscapes ? source?.raw(token) : contentSource;
					if (tokenContext) {
						result += this.renderDecoratedText(text, mapped, tokenContext, "escape", applyText, false);
					} else {
						const styled = applyTextWithNewlines(text);
						result += source && mapped ? source.annotate(styled, mapped) : styled;
					}
					break;
				}

				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						result += this.renderInlineTokens(token.tokens, resolvedStyleContext, tokenContext);
					} else if (tokenContext) {
						result += this.renderDecoratedText(token.text, contentSource, tokenContext, "text", applyText, true);
					} else {
						const styled = applyTextWithNewlines(this.linkifyText(token.text));
						result += source && contentSource ? source.annotate(styled, contentSource) : styled;
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					result += this.renderInlineTokens(token.tokens || [], resolvedStyleContext, tokenContext);
					break;

				case "strong": {
					const boldContext = tokenContext && { ...tokenContext, inStrong: true };
					const prefix = boldContext ? this.renderStrongPrefix(token as Tokens.Strong, boldContext) : "";
					const boldContent = this.renderInlineTokens(
						token.tokens || [],
						resolvedStyleContext,
						boldContext && { ...boldContext, linePrefix: `${boldContext.linePrefix}${token.raw.slice(0, 2)}` },
					);
					result += this.theme.bold(prefix + boldContent) + stylePrefix;
					break;
				}

				case "em": {
					const italicContent = this.renderInlineTokens(
						token.tokens || [],
						resolvedStyleContext,
						tokenContext && {
							...tokenContext,
							inItalic: true,
							linePrefix: `${tokenContext.linePrefix}${token.raw[0]}`,
						},
					);
					result += this.theme.italic(italicContent) + stylePrefix;
					break;
				}

				case "codespan": {
					const styled = this.renderCodespan(token.text);
					result += (source && contentSource ? source.annotate(styled, contentSource) : styled) + stylePrefix;
					break;
				}

				case "link": {
					this.renderingLinkText = true;
					const linkText = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					this.renderingLinkText = false;
					const resolved = this.theme.resolveLink
						? this.theme.resolveLink(token.href)
						: defaultLinkUrl(token.href);
					const url = resolved && /^file:\/\//i.test(resolved) ? localFileUrl(resolved) : resolved;
					const clickable = url !== undefined && this.hyperlinks;
					// Link styling would promise a click that leads nowhere for an unresolved target.
					const label = url === undefined ? linkText : this.theme.link(this.theme.underline(linkText));
					result += clickable ? hyperlink(label, url) : label;
					// Autolinked emails omit the mailto: prefix in their label.
					const sameText = token.text === token.href || `mailto:${token.text}` === token.href;
					if ((!clickable || this.inlineUrls || this.theme.showLinkUrls) && !sameText) {
						const raw = source?.raw(token);
						const start = raw?.text.lastIndexOf(token.href) ?? -1;
						const target =
							source && raw && contentSource
								? start >= 0
									? source.annotate(token.href, raw.slice(start, start + token.href.length))
									: source.atomic(token.href, contentSource, "generated")
								: token.href;
						result += this.theme.linkUrl(` (${clickable ? hyperlink(target, url) : target})`);
					}
					result += stylePrefix;
					break;
				}

				case "br":
					result += "\n";
					break;

				case "del": {
					const delContent = this.renderInlineTokens(
						token.tokens || [],
						resolvedStyleContext,
						tokenContext && { ...tokenContext, linePrefix: `${tokenContext.linePrefix}~~` },
					);
					result += this.theme.strikethrough(delContent) + stylePrefix;
					break;
				}

				case "html":
					// Render inline HTML as plain text; comments are hidden
					if (token.raw.startsWith("<!--")) {
						dropLeadingSpace = i === 0 || /[ \t]$/.test(tokens[i - 1].raw);
					} else {
						const styled = applyTextWithNewlines(token.raw);
						result += source && contentSource ? source.annotate(styled, contentSource) : styled;
					}
					break;

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						const styled = applyTextWithNewlines(token.text);
						result += source?.atomic(styled, source.raw(token)) ?? styled;
					}
			}
		}

		while (stylePrefix && result.endsWith(stylePrefix)) {
			result = result.slice(0, -stylePrefix.length);
		}

		return result;
	}

	private getOrderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = /^(?: {0,3})(\d{1,9}[.)])[ \t]+/.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	private getUnorderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = /^(?: {0,3})([-+*])(?:[ \t]+|(?=\r?\n|$))/.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	/**
	 * Render a list with proper nesting support
	 */
	private renderList(token: Tokens.List, depth: number, width: number, styleContext?: InlineStyleContext): string[] {
		const lines: string[] = [];
		const indent = "    ".repeat(depth);
		// Use the list's start property (defaults to 1 for ordered lists)
		const startNumber = typeof token.start === "number" ? token.start : 1;

		for (let i = 0; i < token.items.length; i++) {
			const item = token.items[i];
			const isLastItem = i === token.items.length - 1;
			const bullet = token.ordered
				? this.options.preserveOrderedListMarkers
					? (this.getOrderedListMarker(item) ?? `${startNumber + i}. `)
					: `${startNumber + i}. `
				: this.options.preserveOrderedListMarkers
					? (this.getUnorderedListMarker(item) ?? "- ")
					: "- ";
			const taskMarker = item.task ? `[${item.checked ? "x" : " "}] ` : "";
			const marker = bullet + taskMarker;
			let firstPrefix = indent + this.theme.listBullet(marker);
			const source = this.blockSource;
			if (source) {
				const raw = source.raw(item);
				const prefix = /^(?: {0,3})(?:\d{1,9}[.)]|[-+*])(?:[ \t]+|$)(?:\[[ xX]\][ \t]+)?/.exec(raw.text);
				if (prefix) firstPrefix = source.atomic(firstPrefix, raw.slice(0, prefix[0].length));
			}
			firstPrefix += styleContext?.stylePrefix ?? "";
			const continuationPrefix = indent + " ".repeat(visibleWidth(marker));
			const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
			let renderedAnyLine = false;

			for (const itemToken of item.tokens) {
				if (itemToken.type === "list") {
					lines.push(...this.renderList(itemToken as Tokens.List, depth + 1, width, styleContext));
					renderedAnyLine = true;
					continue;
				}

				const itemLines = this.renderToken(itemToken, itemWidth, undefined, styleContext);
				for (const line of itemLines) {
					for (const wrappedLine of wrapTextWithAnsi(line, itemWidth)) {
						const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
						lines.push(linePrefix + wrappedLine);
						renderedAnyLine = true;
					}
				}
			}

			if (!renderedAnyLine) {
				lines.push(firstPrefix);
			}

			if (token.loose && !isLastItem) {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Get the visible width of the longest word in a string.
	 */
	private getLongestWordWidth(text: string, maxWidth?: number): number {
		const words = text.split(/\s+/).filter((word) => word.length > 0);
		let longest = 0;
		for (const word of words) {
			longest = Math.max(longest, visibleWidth(word));
		}
		if (maxWidth === undefined) {
			return longest;
		}
		return Math.min(longest, maxWidth);
	}

	/**
	 * Wrap a table cell to fit into a column.
	 *
	 * Delegates to wrapTextWithAnsi() so ANSI codes + long tokens are handled
	 * consistently with the rest of the renderer.
	 */
	private wrapCellText(text: string, maxWidth: number, stylePrefix = ""): string[] {
		const lines = wrapTextWithAnsi(text, Math.max(1, maxWidth));
		return lines.map((line, index) => {
			// Reset text styles after each non-final fragment, then restore the surrounding style before padding and borders.
			const styleReset = index < lines.length - 1 ? "\x1b[22;23;24;25;27;28;29;39m" : "";
			return `${line}${styleReset}${stylePrefix}`;
		});
	}

	/** The narrow table still shows its Markdown syntax. Only decorate text owned by parsed cells. */
	private renderRawTable(token: Tokens.Table, styleContext?: InlineStyleContext): string {
		const source = this.blockSource;
		const raw = source?.raw(token);
		let offset = 0;
		return token.raw
			.split("\n")
			.map((line, index) => {
				const mapped = raw?.slice(offset, offset + line.length);
				offset += line.length + 1;
				const cells = index === 0 ? token.header : token.rows[index - 2];
				if (!cells) return source && mapped ? source.annotate(line, mapped) : line;

				// Marked removes backslashes before pipes inside cells. Keep them visible in the raw fallback.
				const normalized = new SourceText(line).replace(/\\(?=\|)/g, "");
				const quote = styleContext?.inQuote ?? false;
				let result = "";
				let cursor = 0;
				const appendTo = (end: number) => {
					if (end <= cursor) return;
					const text = line.slice(cursor, end);
					result += source && mapped ? source.annotate(text, mapped.slice(cursor, end)) : text;
					cursor = end;
				};
				const walk = (tokens: readonly Token[], start: number, limit: number, context: MarkdownInlineContext) => {
					for (const inline of tokens) {
						const at = normalized.text.indexOf(inline.raw, start);
						const end = at + inline.raw.length;
						if (at < 0 || end > limit) continue;
						start = end;
						if (inline.type === "strong" || inline.type === "em" || inline.type === "del") {
							const delimiter = (inline.raw.length - inline.text.length) / 2;
							const innerStart = at + delimiter;
							const innerEnd = end - delimiter;
							if (inline.type === "strong") {
								const span = normalized.slice(at, end).spans[0];
								const inner = normalized.slice(innerStart, innerEnd).spans[0];
								if (span && inner) {
									const prefix = this.renderStrongPrefix(inline as Tokens.Strong, {
										...context,
										inStrong: true,
										linePrefix: line.slice(0, span.sourceStart),
									});
									if (prefix) {
										appendTo(inner.sourceStart);
										result += prefix;
									}
								}
							}
							walk(inline.tokens ?? [], innerStart, innerEnd, {
								...context,
								inStrong: context.inStrong || inline.type === "strong",
								inItalic: context.inItalic || inline.type === "em",
							});
						} else if (inline.type === "text" || inline.type === "escape") {
							const spans = normalized.slice(at, end).spans;
							if (!spans.length) continue;
							const from = spans[0].sourceStart;
							const to = spans[spans.length - 1].sourceEnd;
							appendTo(from);
							result += this.renderDecoratedText(
								line.slice(from, to),
								mapped?.slice(from, to),
								{ ...context, linePrefix: line.slice(0, from) },
								inline.type,
								(text) => text,
								false,
							);
							cursor = to;
						}
					}
				};
				let cellOffset = /^\s*\|/.exec(normalized.text)?.[0].length ?? 0;
				for (const cell of cells) {
					if (!cell.text) continue;
					const start = normalized.text.indexOf(cell.text, cellOffset);
					if (start < 0) continue;
					const end = start + cell.text.length;
					walk(cell.tokens, start, end, { ...ROOT_INLINE_CONTEXT, inQuote: quote, inItalic: quote });
					cellOffset = end;
				}
				appendTo(line.length);
				return result;
			})
			.join("\n");
	}

	/**
	 * Render a table with width-aware cell wrapping.
	 * Cells that don't fit are wrapped to multiple lines.
	 */
	private renderTable(
		token: Tokens.Table,
		availableWidth: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		tail?: GrowingBlock,
	): string[] {
		const lines: string[] = [];
		const numCols = token.header.length;

		if (numCols === 0) {
			return lines;
		}

		// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
		// = 2 + (n-1) * 3 + 2 = 3n + 1
		const borderOverhead = 3 * numCols + 1;
		const availableForCells = availableWidth - borderOverhead;
		if (availableForCells < numCols) {
			// Too narrow to render a stable table. Fall back to raw markdown.
			const raw = this.decorators?.length
				? this.renderRawTable(token, styleContext)
				: (this.blockSource?.annotate(token.raw, this.blockSource.raw(token)) ?? token.raw);
			const fallbackLines = raw ? wrapTextWithAnsi(raw, availableWidth) : [];
			if (nextTokenType && nextTokenType !== "space") {
				fallbackLines.push("");
			}
			return fallbackLines;
		}

		const maxUnbrokenWordWidth = 30;
		const renderCell = (cell: Tokens.TableCell, atLineStart: boolean): string =>
			this.renderInlineTokens(
				cell.tokens,
				styleContext,
				this.decorators?.length
					? {
							...ROOT_INLINE_CONTEXT,
							linePrefix: atLineStart ? "" : "|",
							inQuote: styleContext?.inQuote ?? false,
							inItalic: styleContext?.inQuote ?? false,
						}
					: undefined,
			);
		const rawRows = tail || this.decorators?.length ? token.raw.split("\n") : undefined;
		const sourceRows = this.decorators?.length ? rawRows : undefined;

		// A growing last row may change every column. Reuse the cell work independently of the layout.
		const naturalWidths = new Array<number>(numCols).fill(0);
		const minWordWidths = new Array<number>(numCols).fill(1);
		const measureRow = (cells: Tokens.TableCell[], index: number): TableRow => {
			const prior = tail?.rows[index];
			const sourceIndex = index === 0 ? 0 : index + 1;
			const raw = rawRows?.[sourceIndex] ?? "";
			const source = this.blockSource;
			let row: TableRow;
			if (
				prior &&
				prior.raw === raw &&
				prior.cells.length === cells.length &&
				(!source || (prior.ranges && source.text === token.raw))
			) {
				row = prior;
				if (source && prior.ranges) source.includeRanges(prior.ranges);
			} else {
				const start = source?.rangeCount ?? 0;
				const atStart = !sourceRows?.[sourceIndex]?.trimStart().startsWith("|");
				row = {
					raw,
					cells: cells.map((cell, i) => {
						const text = renderCell(cell, i === 0 && atStart);
						return {
							text,
							width: visibleWidth(text),
							word: this.getLongestWordWidth(text, maxUnbrokenWordWidth),
						};
					}),
					ranges: source && source.text === token.raw ? source.rangesSince(start) : undefined,
				};
			}
			if (tail) tail.rows[index] = row;
			for (let i = 0; i < row.cells.length; i++) {
				naturalWidths[i] = Math.max(naturalWidths[i], row.cells[i].width);
				minWordWidths[i] = Math.max(minWordWidths[i], row.cells[i].word);
			}
			return row;
		};
		const header = measureRow(token.header, 0);
		const rows = token.rows.map((cells, i) => measureRow(cells, i + 1));
		if (tail) tail.rows.length = rows.length + 1;

		let minColumnWidths = minWordWidths;
		let minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);

		if (minCellsWidth > availableForCells) {
			minColumnWidths = new Array(numCols).fill(1);
			const remaining = availableForCells - numCols;

			if (remaining > 0) {
				const totalWeight = minWordWidths.reduce((total, width) => total + Math.max(0, width - 1), 0);
				const growth = minWordWidths.map((width) => {
					const weight = Math.max(0, width - 1);
					return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
				});

				for (let i = 0; i < numCols; i++) {
					minColumnWidths[i] += growth[i] ?? 0;
				}

				const allocated = growth.reduce((total, width) => total + width, 0);
				let leftover = remaining - allocated;
				for (let i = 0; leftover > 0 && i < numCols; i++) {
					minColumnWidths[i]++;
					leftover--;
				}
			}

			minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);
		}

		// Calculate column widths that fit within available width
		const totalNaturalWidth = naturalWidths.reduce((a, b) => a + b, 0) + borderOverhead;
		let columnWidths: number[];

		if (totalNaturalWidth <= availableWidth) {
			// Everything fits naturally
			columnWidths = naturalWidths.map((width, index) => Math.max(width, minColumnWidths[index]));
		} else {
			// Need to shrink columns to fit
			const totalGrowPotential = naturalWidths.reduce((total, width, index) => {
				return total + Math.max(0, width - minColumnWidths[index]);
			}, 0);
			const extraWidth = Math.max(0, availableForCells - minCellsWidth);
			columnWidths = minColumnWidths.map((minWidth, index) => {
				const naturalWidth = naturalWidths[index];
				const minWidthDelta = Math.max(0, naturalWidth - minWidth);
				let grow = 0;
				if (totalGrowPotential > 0) {
					grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
				}
				return minWidth + grow;
			});

			// Adjust for rounding errors - distribute remaining space
			const allocated = columnWidths.reduce((a, b) => a + b, 0);
			let remaining = availableForCells - allocated;
			while (remaining > 0) {
				let grew = false;
				for (let i = 0; i < numCols && remaining > 0; i++) {
					if (columnWidths[i] < naturalWidths[i]) {
						columnWidths[i]++;
						remaining--;
						grew = true;
					}
				}
				if (!grew) {
					break;
				}
			}
		}

		const sameLayout = tail?.columns?.length === numCols && columnWidths.every((w, i) => w === tail.columns?.[i]);
		if (tail) tail.columns = columnWidths;
		const appendRow = (row: TableRow) => {
			if (!sameLayout || !row.lines) {
				const wrapped = row.cells.map(({ text }, i) =>
					this.wrapCellText(text, columnWidths[i], styleContext?.stylePrefix),
				);
				const height = Math.max(...wrapped.map((cell) => cell.length));
				row.lines = [];
				for (let j = 0; j < height; j++) {
					const parts = wrapped.map((cell, i) => {
						const text = cell[j] ?? "";
						const padded = text + " ".repeat(Math.max(0, columnWidths[i] - visibleWidth(text)));
						return row === header ? this.theme.bold(padded) : padded;
					});
					row.lines.push(`│ ${parts.join(" │ ")} │`);
				}
			}
			for (const line of row.lines) lines.push(line);
		};
		const border = columnWidths.map((w) => "─".repeat(w));
		const separator = `├─${border.join("─┼─")}─┤`;
		lines.push(`┌─${border.join("─┬─")}─┐`);
		appendRow(header);
		lines.push(separator);
		for (let i = 0; i < rows.length; i++) {
			if (i) lines.push(separator);
			appendRow(rows[i]);
		}
		lines.push(`└─${border.join("─┴─")}─┘`);

		if (nextTokenType && nextTokenType !== "space") {
			lines.push(""); // Add spacing after table
		}
		return lines;
	}
}
