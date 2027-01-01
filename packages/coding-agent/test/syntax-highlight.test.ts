// vitest: isolated (first use registers grammars in the shared highlight.js core)
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import hljs from "highlight.js/lib/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getLanguageFromPath, highlightCode } from "../src/core/theme/code.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { getMarkdownTheme } from "../src/core/theme/widgets.ts";
import {
	highlight,
	loadAllHighlightLanguages,
	renderHighlightedHtml,
	supportsLanguage,
} from "../src/utils/syntax-highlight.ts";

const commonLanguages = [
	"python",
	"java",
	"go",
	"javascript",
	"cpp",
	"typescript",
	"php",
	"php8",
	"ruby",
	"c",
	"csharp",
	"nix",
	"bash",
	"rust",
	"scala",
	"kotlin",
	"swift",
	"dart",
	"groovy",
	"perl",
	"lua",
];
const languagesAtImport = hljs.listLanguages();

describe("syntax highlight renderer", () => {
	it("registers common languages synchronously on first use and defers the rest", async () => {
		expect(languagesAtImport).toEqual([]);
		expect(commonLanguages.filter((name) => !supportsLanguage(name))).toEqual([]);
		expect(supportsLanguage("ada")).toBe(false);
		await loadAllHighlightLanguages();
		expect(["ada", "freepascal", "c-like", "mysql", "oracle"].filter((name) => !supportsLanguage(name))).toEqual([]);
	});

	it("maps file extensions of common languages to their language", () => {
		expect(getLanguageFromPath("lib/main.dart")).toBe("dart");
		expect(getLanguageFromPath("flake.nix")).toBe("nix");
		expect(getLanguageFromPath("script.groovy")).toBe("groovy");
		expect(getLanguageFromPath("build.gradle")).toBe("groovy");
		expect(getLanguageFromPath("src/Main.kt")).toBe("kotlin");
	});

	it("renders highlighted spans with the provided theme", () => {
		const rendered = renderHighlightedHtml('<span class="hljs-keyword">const</span> value', {
			keyword: (text) => `[keyword:${text}]`,
		});
		expect(rendered).toBe("[keyword:const] value");
	});

	it("decodes HTML entities emitted by highlight.js", () => {
		const rendered = renderHighlightedHtml("&lt;tag attr=&quot;value&quot;&gt;&amp;#x41;&#65;&lt;/tag&gt;");
		expect(rendered).toBe('<tag attr="value">&#x41;A</tag>');
	});

	it("inherits parent formatting for unmapped nested scopes", () => {
		const interpolation = "$" + "{x}";
		const rendered = renderHighlightedHtml(
			`<span class="hljs-string">a<span class="hljs-subst">${interpolation}</span>b</span>`,
			{
				string: (text) => `[string:${text}]`,
			},
		);
		expect(rendered).toBe(`[string:a][string:${interpolation}][string:b]`);
	});

	it("keeps parent formatting across unscoped nested spans", () => {
		const rendered = renderHighlightedHtml('<span class="hljs-string">a<span class="language-xml">b</span>c</span>', {
			string: (text) => `[string:${text}]`,
		});
		expect(rendered).toBe("[string:a][string:b][string:c]");
	});

	it("highlights code through highlight.js", () => {
		expect(supportsLanguage("typescript")).toBe(true);
		const rendered = highlight("const value = 1", {
			language: "typescript",
			ignoreIllegals: true,
			theme: {
				keyword: (text) => `[keyword:${text}]`,
				number: (text) => `[number:${text}]`,
			},
		});
		expect(rendered).toContain("[keyword:const]");
		expect(rendered).toContain("[number:1]");
	});

	it("defaults ignoreIllegals to true while honoring explicit false", () => {
		const malformedJson = '{ "a": 1, trailing }';
		const testTheme = {
			attr: (text: string) => `[attr:${text}]`,
			number: (text: string) => `[number:${text}]`,
		};

		const defaultHighlighted = highlight(malformedJson, {
			language: "json",
			theme: testTheme,
		});
		expect(defaultHighlighted).toContain('[attr:"a"]');
		expect(defaultHighlighted).toContain("[number:1]");

		const strictHighlighted = highlight(malformedJson, {
			language: "json",
			ignoreIllegals: false,
			theme: testTheme,
		});
		expect(strictHighlighted).toBe(malformedJson);
	});
});

describe("theme syntax highlighting", () => {
	beforeAll(loadAllHighlightLanguages);

	beforeEach(() => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		initTheme("dark");
	});

	afterEach(() => {
		resetCapabilitiesCache();
	});

	// #10143
	it("colors each line of Python docstrings independently", () => {
		const code = '"""\nline one\n\nline two\n"""\nafter';
		const ansi = theme.getFgAnsi("syntaxString");
		const expected = [
			`${ansi}"""\x1b[39m`,
			`${ansi}line one\x1b[39m`,
			"",
			`${ansi}line two\x1b[39m`,
			`${ansi}"""\x1b[39m`,
			`${theme.getFgAnsi("text")}after\x1b[39m`,
		];

		expect(highlightCode(code, "python")).toEqual(expected);
		expect(getMarkdownTheme().highlightCode?.(code, "python")).toEqual(expected);
	});

	// Regression for #11092.
	it("colors unscoped highlighted code with the theme foreground", () => {
		initTheme("light");

		const lines = highlightCode("plainIdentifier\nconst answer = 42;", "typescript");
		const text = theme.getFgAnsi("text");

		expect(lines[0]).toBe(`${text}plainIdentifier\x1b[39m`);
		expect(lines[1]).toContain(`${text} answer = \x1b[39m`);
	});

	it("colors diff additions and deletions in fenced diff blocks", () => {
		const lines = highlightCode("-old\n+new\n", "diff");

		expect(lines[0]).toBe(`${theme.getFgAnsi("toolDiffRemoved")}-old\x1b[39m`);
		expect(lines[1]).toBe(`${theme.getFgAnsi("toolDiffAdded")}+new\x1b[39m`);
	});

	it("colors Bash options separately from quoted arguments", () => {
		const [line] = highlightCode("grep --color=auto '--literal' demo.txt", "bash");
		expect(line).toContain(theme.fg("syntaxVariable", "--color"));
		expect(line).toContain(theme.fg("syntaxString", "'--literal'"));
	});

	it("keeps cli-highlight default styled scopes mapped to theme styles", () => {
		expect(highlightCode("const re = /foo+/gi;", "javascript")[0]).toContain(
			`${theme.getFgAnsi("syntaxString")}/foo+/gi\x1b[39m`,
		);
		expect(highlightCode("@decorator", "python")[0]).toBe(`${theme.getFgAnsi("muted")}@decorator\x1b[39m`);
		expect(highlightCode("<div></div>", "html")[0]).toContain(`${theme.getFgAnsi("syntaxKeyword")}div\x1b[39m`);
	});
});
