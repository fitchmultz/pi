import { expect, test } from "vitest";
import { loadHtmlExport } from "../src/core/export-html.lazy.ts";
import { CodeHighlighter } from "../src/core/theme/code.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { highlightCode } from "../src/headless.ts";

test("headless tools start with plain lines and switch to full syntax colors for HTML exports", async () => {
	const code = "const answer = 42;\n";
	expect(highlightCode(code, "ts")).toEqual(["const answer = 42;", ""]);
	initTheme("dark");
	const highlighter = new CodeHighlighter();
	expect(highlighter.highlight(code, "ts")).toEqual(code.split("\n"));
	await loadHtmlExport();
	const highlighted = highlighter.highlight(code, "ts");
	expect(highlighted[0]).toContain(theme.fg("syntaxKeyword", "const"));
	expect(highlighted[0]).toContain(theme.fg("syntaxNumber", "42"));
	expect(highlightCode(code, "ts")).toEqual(highlighted);
});
