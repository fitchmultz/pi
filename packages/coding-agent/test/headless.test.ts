// vitest: isolated (the full SDK, interactive widgets and HTML export replace the headless renderer at module load)
import { expect, test, vi } from "vitest";
import { loadHtmlExport } from "../src/core/export-html.lazy.ts";
import { CodeHighlighter } from "../src/core/theme/code.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import * as headless from "../src/headless.ts";
import type * as FullSdk from "../src/index.ts";

test("headless tools start with plain lines and switch to full syntax colors for HTML exports", async () => {
	const code = "const answer = 42;\n";
	expect(headless.highlightCode(code, "ts")).toEqual(["const answer = 42;", ""]);
	initTheme("dark");
	const highlighter = new CodeHighlighter();
	expect(highlighter.highlight(code, "ts")).toEqual(code.split("\n"));
	await loadHtmlExport();
	const highlighted = highlighter.highlight(code, "ts");
	expect(highlighted[0]).toContain(theme.fg("syntaxKeyword", "const"));
	expect(highlighted[0]).toContain(theme.fg("syntaxNumber", "42"));
	expect(headless.highlightCode(code, "ts")).toEqual(highlighted);
});

test("headless hosts share the full SDK's Git package resolver", async () => {
	// Loading the full SDK at startup would enable syntax highlighting before the preview test.
	const fullSdk = await vi.importActual<typeof FullSdk>("../src/index.ts");
	expect(headless.resolveGitPackagePath).toBe(fullSdk.resolveGitPackagePath);
});
