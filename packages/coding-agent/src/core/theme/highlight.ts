import {
	getHighlightLanguageCount,
	highlight,
	highlightMarkdown,
	loadAllHighlightLanguages,
	supportsLanguage,
} from "../../utils/syntax-highlight.ts";
import { getGlobalTheme, type Theme } from "./theme.ts";

export const syntaxRenderer = {
	highlight: Object.assign(highlightLines, {
		// Known grammars return no spans for empty input; plaintext still has the code-block color.
		emptyLine: (lang?: string) =>
			lang && supportsLanguage(lang) ? "" : (getGlobalTheme()?.fg("mdCodeBlock", "") ?? ""),
	}),
	languageCount: getHighlightLanguageCount,
};

type CliHighlightTheme = Record<string, (s: string) => string>;

let cachedHighlightThemeFor: Theme | undefined;
let cachedCliHighlightTheme: CliHighlightTheme | undefined;

function buildCliHighlightTheme(t: Theme): CliHighlightTheme {
	return {
		default: (s: string) => t.fg("text", s),
		keyword: (s: string) => t.fg("syntaxKeyword", s),
		built_in: (s: string) => t.fg("syntaxType", s),
		literal: (s: string) => t.fg("syntaxNumber", s),
		number: (s: string) => t.fg("syntaxNumber", s),
		regexp: (s: string) => t.fg("syntaxString", s),
		string: (s: string) => t.fg("syntaxString", s),
		subst: (s: string) => t.fg("text", s),
		comment: (s: string) => t.fg("syntaxComment", s),
		doctag: (s: string) => t.fg("syntaxComment", s),
		meta: (s: string) => t.fg("muted", s),
		function: (s: string) => t.fg("syntaxFunction", s),
		title: (s: string) => t.fg("syntaxFunction", s),
		class: (s: string) => t.fg("syntaxType", s),
		type: (s: string) => t.fg("syntaxType", s),
		tag: (s: string) => t.fg("syntaxPunctuation", s),
		name: (s: string) => t.fg("syntaxKeyword", s),
		attr: (s: string) => t.fg("syntaxVariable", s),
		variable: (s: string) => t.fg("syntaxVariable", s),
		params: (s: string) => t.fg("syntaxVariable", s),
		operator: (s: string) => t.fg("syntaxOperator", s),
		punctuation: (s: string) => t.fg("syntaxPunctuation", s),
		emphasis: (s: string) => t.italic(s),
		strong: (s: string) => t.bold(s),
		link: (s: string) => t.underline(s),
		addition: (s: string) => t.fg("toolDiffAdded", s),
		deletion: (s: string) => t.fg("toolDiffRemoved", s),
	};
}

function getCliHighlightTheme(t: Theme): CliHighlightTheme {
	if (cachedHighlightThemeFor !== t || !cachedCliHighlightTheme) {
		cachedHighlightThemeFor = t;
		cachedCliHighlightTheme = buildCliHighlightTheme(t);
	}
	return cachedCliHighlightTheme;
}

function highlightLines(
	code: string,
	lang?: string,
	previous?: readonly string[],
	provisional?: boolean,
	openingLineComplete = true,
): string[] {
	const theme = getGlobalTheme();
	if (!theme) return code.split("\n");
	// Validate language before highlighting to avoid stderr spam from cli-highlight
	const validLang = lang && supportsLanguage(lang) ? lang : undefined;
	// Skip highlighting when no valid language is specified. cli-highlight's
	// auto-detection is unreliable and can misidentify prose as AppleScript,
	// LiveCodeServer, etc., coloring random English words as keywords.
	if (!validLang) {
		// Load the extended highlight.js grammar pack lazily the first time an uncommon
		// language is actually rendered, rather than stalling startup after initial paint.
		if (lang && (!provisional || (openingLineComplete && code)) && /^[a-z0-9_+.#-]+$/i.test(lang)) {
			void loadAllHighlightLanguages();
		}
		return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
	}
	const colors = getCliHighlightTheme(theme);
	try {
		if (previous || provisional) return highlightMarkdown(code, validLang, colors, previous, provisional);
		return highlight(code, { language: validLang, ignoreIllegals: true, theme: colors }).split("\n");
	} catch {
		return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
	}
}
