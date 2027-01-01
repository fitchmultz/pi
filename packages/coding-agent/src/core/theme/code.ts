import { getGlobalTheme, type Theme } from "./theme.ts";

export type { Theme };

// Tool definitions expose synchronous renderers in every host. Use plain text until the interactive
// theme, HTML export or the full SDK supplies the syntax engine. Its language count invalidates old rows.
interface CodeRenderer {
	highlight: (code: string, language?: string, startsAtFirstLine?: boolean) => string[];
	languageCount: () => number;
}

let renderer: CodeRenderer = {
	highlight: (code) => code.split("\n"),
	languageCount: () => 0,
};

export function setCodeRenderer(value: CodeRenderer): void {
	renderer = value;
}

export function highlightCode(code: string, language?: string): string[] {
	return renderer.highlight(code, language);
}

/**
 * Highlights code for one owner, such as a tool row, and reuses the last result while the code, the language, the
 * theme and the registered grammars stay the same. Each owner keeps its own highlighter, so cached results live as long
 * as the code they show instead of in a process-wide cache.
 */
export class CodeHighlighter {
	private last?: {
		code: string;
		lang: string | undefined;
		startsAtFirstLine: boolean;
		theme: Theme | undefined;
		languageCount: number;
		lines: readonly string[];
	};

	/** Like {@link highlightCode}. The result is shared with later calls, so callers must not modify it. */
	highlight(code: string, lang: string | undefined, startsAtFirstLine = false): readonly string[] {
		// Renderers cannot tell a theme change from any other redraw, so the highlighter checks what its result depends on.
		const currentTheme = getGlobalTheme();
		const languageCount = renderer.languageCount();
		const last = this.last;
		if (
			last?.code === code &&
			last.lang === lang &&
			last.startsAtFirstLine === startsAtFirstLine &&
			last.theme === currentTheme &&
			last.languageCount === languageCount
		) {
			return last.lines;
		}
		const lines = renderer.highlight(code, lang, startsAtFirstLine);
		this.last = { code, lang, startsAtFirstLine, theme: currentTheme, languageCount, lines };
		return lines;
	}
}

/**
 * Get language identifier from file path extension.
 */
export function getLanguageFromPath(filePath: string): string | undefined {
	const ext = filePath.split(".").pop()?.toLowerCase();
	if (ext === undefined || ext === "") {
		return undefined;
	}

	const extToLang: Record<string, string> = {
		ts: "typescript",
		tsx: "typescript",
		js: "javascript",
		jsx: "javascript",
		mjs: "javascript",
		cjs: "javascript",
		py: "python",
		rb: "ruby",
		rs: "rust",
		go: "go",
		java: "java",
		kt: "kotlin",
		swift: "swift",
		dart: "dart",
		groovy: "groovy",
		gradle: "groovy",
		nix: "nix",
		c: "c",
		h: "c",
		cpp: "cpp",
		cc: "cpp",
		cxx: "cpp",
		hpp: "cpp",
		cs: "csharp",
		php: "php",
		sh: "bash",
		bash: "bash",
		zsh: "bash",
		fish: "fish",
		ps1: "powershell",
		sql: "sql",
		html: "html",
		htm: "html",
		css: "css",
		scss: "scss",
		sass: "sass",
		less: "less",
		json: "json",
		yaml: "yaml",
		yml: "yaml",
		toml: "toml",
		xml: "xml",
		md: "markdown",
		markdown: "markdown",
		dockerfile: "dockerfile",
		makefile: "makefile",
		cmake: "cmake",
		lua: "lua",
		perl: "perl",
		r: "r",
		scala: "scala",
		clj: "clojure",
		ex: "elixir",
		exs: "elixir",
		erl: "erlang",
		hs: "haskell",
		ml: "ocaml",
		vim: "vim",
		graphql: "graphql",
		proto: "protobuf",
		tf: "hcl",
		hcl: "hcl",
	};

	return extToLang[ext];
}
