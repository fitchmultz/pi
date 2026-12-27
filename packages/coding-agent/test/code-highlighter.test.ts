// vitest: isolated (loading every highlight grammar must change the output: no other file loaded them yet, module-level)
import { Markdown, type TUI } from "@earendil-works/pi-tui";
import hljs from "highlight.js/lib/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeHighlighter, highlightCode } from "../src/core/theme/code.ts";
import { initTheme } from "../src/core/theme/theme.ts";
import { getMarkdownTheme } from "../src/core/theme/widgets.ts";
import { writeRenderers } from "../src/core/tools/renderers/write.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";

const tui = { requestRender: () => {} } as unknown as TUI;

describe("CodeHighlighter", () => {
	beforeEach(() => initTheme("dark"));
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("waits for code before loading grammars for a streamed fence tag", () => {
		const load = vi.spyOn(syntaxHighlight, "loadAllHighlightLanguages").mockResolvedValue();
		const theme = getMarkdownTheme();
		theme.highlightCode!("", "t", undefined, true);
		theme.highlightCode!("select", "sql", undefined, true, false);
		expect(load).not.toHaveBeenCalled();
		const highlight = vi.spyOn(theme, "highlightCode");
		let streaming = true;
		const markdown = new Markdown("", 1, 0, theme, undefined, { isStreaming: () => streaming });
		for (const tag of ["t", "ty", "ts", "typescript", "typescript\n", "sql\n"]) {
			const source = `\`\`\`${tag}`;
			markdown.setText(source);
			const lines = markdown.render(36);
			expect(load).not.toHaveBeenCalled();
			expect(highlight).not.toHaveBeenCalled();
			expect(lines).toEqual(new Markdown(source, 1, 0, getMarkdownTheme()).render(36));
			load.mockClear();
		}
		markdown.setText("```sql\nselect");
		markdown.render(36);
		expect(load).toHaveBeenCalledOnce();
		markdown.setText("```sql");
		markdown.render(36);
		streaming = false;
		markdown.setText("```sql");
		markdown.render(36);
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("reuses its last result until the code, the theme or the grammars change", async () => {
		const code = 'const page = html`<div class="x">ok</div>`;';
		const highlighter = new CodeHighlighter();
		const first = highlighter.highlight(code, "javascript");
		expect(highlighter.highlight(code, "javascript")).toBe(first);
		expect(highlighter.highlight("const a = 1;", "javascript")).not.toBe(first);

		initTheme("light");
		expect(highlighter.highlight(code, "javascript")).toEqual(highlightCode(code, "javascript"));
		const light = highlighter.highlight(code, "javascript");
		await syntaxHighlight.loadAllHighlightLanguages();
		expect(highlighter.highlight(code, "javascript")).not.toEqual(light);
	});

	it("restarts a streaming fence at a verified statement, not inside a comment or template literal", () => {
		const markdown = new Markdown("", 1, 0, getMarkdownTheme());
		const parse = vi.spyOn(hljs, "highlight");
		let source = "```ts\nconst first = 'keep';\nconst second = 2;\nlet";
		for (const chunk of [
			"",
			" x = 3;",
			"\n/abc/g.test(name);",
			"\n/* start;",
			"\nconst notCode = 1;",
			"\nend */\nconst template = `first;",
			"\n${",
			"name.toUpperCase()",
			"}\ntext`;",
			"\nconst f = (x = 'a;",
			"\nb') => x;",
			"\nconst node = <T>",
			"\nvalue</T>;",
			"\n```",
		]) {
			source += chunk;
			parse.mockClear();
			markdown.setText(source);
			const rendered = markdown.render(19);
			if (chunk === "\n/abc/g.test(name);") {
				expect(parse).toHaveBeenCalled();
				expect(parse.mock.calls.every(([text]) => !text.includes("first"))).toBe(true);
			}
			const fresh = new Markdown(source, 1, 0, { ...getMarkdownTheme(), highlightCode });
			expect(rendered).toEqual(fresh.render(19));
			expect(markdown.render(49)).toEqual(fresh.render(49));
		}
		initTheme("light");
		markdown.invalidate();
		expect(markdown.render(39)).toEqual(
			new Markdown(source, 1, 0, { ...getMarkdownTheme(), highlightCode }).render(39),
		);
	});

	it.each(["js", "ts"])("resumes %s after statements with trailing and standalone comments", (lang) => {
		const markdown = new Markdown("", 1, 0, getMarkdownTheme());
		const parse = vi.spyOn(hljs, "highlight");
		let source = `\`\`\`${lang}\nconst first = 1; // example\nfoo(); // TODO: next\n// note\n\n`;
		for (const chunk of ["// more", "\n\n// last\n", "/abc/g.test(name); // ok", "\n(x) => x;"]) {
			source += chunk;
			parse.mockClear();
			markdown.setText(source);
			const lines = markdown.render(80);
			if (chunk.startsWith("/abc")) {
				expect(parse).toHaveBeenCalled();
				expect(parse.mock.calls.some(([text]) => /first|note|more/.test(text))).toBe(false);
			}
			expect(lines).toEqual(new Markdown(source, 1, 0, { ...getMarkdownTheme(), highlightCode }).render(80));
		}
	});

	it("keeps grammars without statement checkpoints on the full highlighter", () => {
		const markdown = new Markdown("", 1, 0, getMarkdownTheme());
		let source = "```py\nmessage = '''first;";
		for (const chunk of ["", "\nif True: pass;", "\nend'''", "\nprint(message)"]) {
			source += chunk;
			markdown.setText(source);
			expect(markdown.render(24)).toEqual(
				new Markdown(source, 1, 0, { ...getMarkdownTheme(), highlightCode }).render(24),
			);
		}
	});

	it("codemode highlights the script once across progress, timer ticks, expanding and completion", () => {
		vi.useFakeTimers();
		const highlight = vi.spyOn(syntaxHighlight, "highlight");
		const row = new ToolExecutionComponent(
			"codemode",
			"c",
			{ code: "await tools.read({});" },
			{},
			codemodeRenderers,
			tui,
			"/",
		);
		row.setArgsComplete();
		row.markExecutionStarted();
		row.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
		vi.advanceTimersByTime(2_000);
		row.setExpanded(true);
		row.updateResult({ content: [{ type: "text", text: "done" }], details: { calls: [] }, isError: false }, false);
		row.render(80);
		expect(highlight).toHaveBeenCalledTimes(1);
	});

	it("write highlights unchanged first lines and a complete file only once", () => {
		const content = Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`).join("\n");
		const row = new ToolExecutionComponent("write", "w", { path: "a.ts", content }, {}, writeRenderers, tui, "/");
		row.updateArgs({ path: "a.ts", content: `${content} //` });
		row.render(80);
		const highlight = vi.spyOn(syntaxHighlight, "highlight");
		// Only the changed last line is highlighted again.
		row.updateArgs({ path: "a.ts", content: `${content} // more` });
		row.render(80);
		expect(highlight).toHaveBeenCalledTimes(1);

		row.setArgsComplete();
		row.setExpanded(true);
		row.setExpanded(false);
		row.render(80);
		expect(highlight).toHaveBeenCalledTimes(2);
	});
});
