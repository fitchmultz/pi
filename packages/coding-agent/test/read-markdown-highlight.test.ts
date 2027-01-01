// vitest: isolated (installs the syntax renderer in module state)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { resetCapabilitiesCache, setCapabilities, TuiAltScreen } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { setCodeRenderer } from "../src/core/theme/code.ts";
import { syntaxRenderer } from "../src/core/theme/highlight.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createReadToolDefinition, type ReadToolInput } from "../src/core/tools/read.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { loadAllHighlightLanguages } from "../src/utils/syntax-highlight.ts";

const tui = new TuiAltScreen(new VirtualTerminal(160));
const frontmatter = '---\nname: example\n# Metadata\ndescription: "A <skill> & source"\n---';
const body = "# Example\n\n[Guide](./guide.md)";

describe("Markdown read highlighting", () => {
	let cwd: string;

	beforeAll(async () => {
		await loadAllHighlightLanguages();
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		initTheme("dark");
		setCodeRenderer(syntaxRenderer);
		cwd = mkdtempSync(join(tmpdir(), "pi-read-markdown-"));
	});

	afterAll(() => {
		resetCapabilitiesCache();
		rmSync(cwd, { recursive: true, force: true });
	});

	async function renderRead(source: string, args: ReadToolInput) {
		writeFileSync(join(cwd, args.path), source);
		const tool = createReadToolDefinition(cwd);
		const result = await wrapToolDefinition(tool).execute("read", args);
		const card = new ToolExecutionComponent("read", "read", args, {}, tool, tui, cwd);
		card.updateResult({ ...result, isError: false }, false);
		card.setExpanded(true);
		return { rendered: card.render(160).join("\n"), content: result.content };
	}

	it.each(["SKILL.md", "guide.markdown"])(
		"colors the YAML and Markdown in %s without changing source text",
		async (path) => {
			const source = `${frontmatter}\n\n${body}\n`;
			const { rendered, content } = await renderRead(source, { path, offset: 1 });
			expect(content).toEqual([{ type: "text", text: source }]);
			expect(rendered).toContain(`${theme.getFgAnsi("syntaxVariable")}name:`);
			expect(rendered).toContain(`${theme.getFgAnsi("syntaxComment")}# Metadata`);
			expect(rendered).toContain(`${theme.getFgAnsi("syntaxString")}"A <skill> & source"`);
			expect(rendered).toContain(`${theme.getFgAnsi("syntaxString")}Guide`);
			expect(
				stripVTControlCharacters(rendered)
					.split("\n")
					.map((line) => line.trim())
					.join("\n"),
			).toContain(source.trimEnd());
		},
	);

	it("colors the opening delimiter the same with a byte order mark", async () => {
		const args = { path: "SKILL.md", offset: 1 };
		const source = "---\nname: example\n---\n\n# Heading";
		const plain = await renderRead(source, args);
		const withBom = await renderRead(`\uFEFF${source}`, args);
		const mutedDelimiter = `${theme.getFgAnsi("muted")}---`;
		expect(plain.rendered.split("\n").find((line) => line.includes("---"))).toContain(mutedDelimiter);
		expect(withBom.content).toEqual([{ type: "text", text: `\uFEFF${source}` }]);
		expect(withBom.rendered).toContain("\uFEFF");
		expect(withBom.rendered.replace("\uFEFF", "")).toBe(plain.rendered);
	});

	it("only switches grammar when a page includes the complete header at the start of the file", async () => {
		const source = `${frontmatter}\n\n${body}`;
		const completeHeader = await renderRead(source, { path: "SKILL.md", limit: 5 });
		const coloredKey = `${theme.getFgAnsi("syntaxVariable")}name:`;
		expect(completeHeader.rendered).toContain(coloredKey);
		expect(stripVTControlCharacters(completeHeader.rendered)).toContain("Use offset=6");

		const incompleteHeader = await renderRead(source, { path: "SKILL.md", limit: 4 });
		expect(incompleteHeader.rendered).not.toContain(coloredKey);
		expect(stripVTControlCharacters(incompleteHeader.rendered)).toContain("Use offset=5");

		const interior = await renderRead(`Intro\n\n${source}`, { path: "SKILL.md", offset: 3 });
		expect(interior.rendered).not.toContain(coloredKey);
		expect(interior.rendered).toContain(`${theme.getFgAnsi("syntaxString")}Guide`);
	});

	it("keeps Markdown between opening and closing thematic breaks", async () => {
		const source = `---\n\n${body}\n\n---\n`;
		const { rendered } = await renderRead(source, { path: "guide.md" });
		expect(rendered).toContain(`${theme.getFgAnsi("syntaxString")}Guide`);
		expect(rendered).not.toContain(`${theme.getFgAnsi("syntaxComment")}# Example`);
	});
});

describe("grep call display", () => {
	it("shows the default directory without an omitted limit", () => {
		initTheme("dark");
		const cwd = process.cwd();
		const tool = createGrepToolDefinition(cwd);
		const args = { pattern: "[Ee]ditor|[Vv]iewport", path: null, limit: null };
		const card = new ToolExecutionComponent("grep", "grep", args, {}, tool, tui, cwd);
		expect(stripVTControlCharacters(card.render(80).join("\n")).trim()).toBe("grep /[Ee]ditor|[Vv]iewport/ in .");
	});
});
