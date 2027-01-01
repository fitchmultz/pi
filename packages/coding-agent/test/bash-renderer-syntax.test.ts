import { type TUI, TuiAltScreen, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { setCodeRenderer } from "../src/core/theme/code.ts";
import { syntaxRenderer } from "../src/core/theme/highlight.ts";
import { initTheme, theme } from "../src/core/theme/theme.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { loadAllHighlightLanguages } from "../src/utils/syntax-highlight.ts";

const renderers = createAllToolRenderers();
const footageCommand = `printf 'Terminal: %s (%s)\\n' "\${TERM_PROGRAM:-unspecified}"`;

function shellTool(ui: TUI, command: unknown, name: "bash" | "powershell" = "bash", timeout?: number) {
	return new ToolExecutionComponent(
		name,
		"shell",
		{ command, timeout },
		{ compactView: true },
		renderers[name],
		ui,
		process.cwd(),
	);
}

function trackHighlights(): string[] {
	const commands: string[] = [];
	setCodeRenderer({
		highlight: (code, language, startsAtFirstLine) => {
			commands.push(code);
			return syntaxRenderer.highlight(code, language, startsAtFirstLine);
		},
		languageCount: syntaxRenderer.languageCount,
	});
	return commands;
}

describe("shell command rendering", () => {
	beforeEach(() => {
		initTheme("dark", false);
		setCodeRenderer(syntaxRenderer);
	});

	afterEach(() => setCodeRenderer(syntaxRenderer));

	it("colors the Fold8 command on dark and light cards, leaving raw output unhighlighted", () => {
		const ui = new TuiMainScreen(new VirtualTerminal(80));
		const component = shellTool(ui, footageCommand);
		const rawOutput = `if true; then echo "not shell"; fi`;
		component.updateResult({ content: [{ type: "text", text: rawOutput }], isError: false });

		for (const name of ["dark", "light"]) {
			initTheme(name, false);
			component.invalidate();
			component.setExpanded(false);
			const [header, output] = component.render(80);
			expect(stripAnsi(header).trim()).toBe(`$ ${footageCommand}`);
			expect(header).toContain(theme.fg("toolTitle", theme.bold("$")));
			expect(header).toContain(theme.fg("syntaxType", "printf"));
			expect(header).toContain(theme.fg("syntaxString", "'Terminal: %s (%s)\\n'"));
			expect(header).toContain(theme.fg("syntaxVariable", `\${TERM_PROGRAM:-unspecified}`));
			expect(header.startsWith(theme.getBgAnsi("toolSuccessBg"))).toBe(true);
			expect(header.endsWith("\x1b[49m")).toBe(true);
			expect(header).not.toContain("\x1b[0m");
			expect(output).toContain(theme.fg("toolOutput", rawOutput));
			component.setExpanded(true);
			expect(component.render(80)).toContain(header);
		}
	});

	it.each([
		{ kind: "tool", command: `for f in a b; do\n\tprintf '%s\\n' "$f"\ndone`, end: "done" },
		{ kind: "interactive", command: `echo '${"a".repeat(4_300)}' last`, end: "last" },
	])("copies the full expanded $kind command without formatting", async ({ kind, command, end }) => {
		const terminal = new VirtualTerminal(100, 60);
		let copied: string | undefined;
		const ui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied = text;
				return true;
			},
		});
		const component = kind === "tool" ? shellTool(ui, command) : new BashExecutionComponent(command, ui);
		if (component instanceof BashExecutionComponent) {
			component.setComplete(0, false);
		}
		component.setExpanded(true);
		const rendered = component.render(100).join("\n");
		expect(rendered).toContain(`${theme.getFgAnsi("syntaxString")}${kind === "tool" ? "'%s\\n'" : "'aaa"}`);
		ui.addChild(component);
		ui.start();
		try {
			await terminal.waitForRender(ui);
			const viewport = terminal.getViewport();
			const first = viewport.findIndex((line) => line.includes("$ "));
			const last = viewport.findIndex((line) => line.trimEnd().endsWith(end));
			expect(first).toBeGreaterThanOrEqual(0);
			expect(last).toBeGreaterThan(first);
			const startCol = viewport[first].indexOf("$") + 1;
			const endCol = viewport[last].indexOf(end) + end.length;
			terminal.sendInput(`\x1b[<0;${startCol};${first + 1}M`);
			terminal.sendInput(`\x1b[<32;${endCol};${last + 1}M`);
			terminal.sendInput(`\x1b[<0;${endCol};${last + 1}m`);
			await terminal.waitForRender(ui);
			expect(copied).toBe(`$ ${command}`);
		} finally {
			ui.stop();
		}
	});

	it("keeps interactive comment coloring local and reuses command highlighting on output updates", () => {
		const ui = new TuiMainScreen(new VirtualTerminal(80));
		const commands = trackHighlights();
		const script = `if true; then\n  # inspect\n  echo "ok $USER"\nfi`;
		const bang = new BashExecutionComponent(script, ui, true, 1, true);
		try {
			bang.appendOutput("first\n");
			bang.appendOutput("second\n");
			bang.setComplete(0, false);
			const [compact, output] = bang.render(80);
			expect(stripAnsi(output).trim()).toBe("second");
			expect(compact).toContain(theme.fg("dim", theme.bold("$")));
			expect(compact).toContain(theme.fg("syntaxKeyword", "if"));
			expect(compact).toContain(theme.fg("syntaxComment", "# inspect"));
			expect(compact).toContain(theme.fg("syntaxType", "echo"));
			expect(compact).toContain(theme.fg("syntaxVariable", "$USER"));
			bang.setExpanded(true);
			expect(bang.render(80).find((line) => stripAnsi(line).includes("echo"))).toContain(
				theme.fg("syntaxType", "echo"),
			);
			expect(bang.getCommand()).toBe(script);
			expect(commands).toEqual([script]);

			initTheme("light", false);
			bang.invalidate();
			bang.setExpanded(false);
			expect(bang.render(80)[0]).toContain(theme.fg("syntaxType", "echo"));
			expect(commands).toEqual([script, script]);
		} finally {
			bang.setComplete(0, false);
		}
	});

	it("reuses command parses across tool redraws and still strips literal ANSI", () => {
		const ui = new TuiMainScreen(new VirtualTerminal(80));
		const commands = trackHighlights();
		const tool = shellTool(ui, footageCommand);
		for (const output of ["first", "second"]) {
			tool.updateResult({ content: [{ type: "text", text: output }], isError: false }, true);
			tool.invalidate();
			tool.render(80);
		}
		tool.setExpanded(true);

		for (const raw of ["echo \x1b[31mred\x1b[0m", "echo \u009b31mred"]) {
			const [row] = shellTool(ui, raw).render(80);
			expect(stripAnsi(row).trim()).toBe("$ echo red");
			expect(row).not.toContain("\x1b[31m");
			expect(row).not.toContain("\u009b");
		}
		expect(commands).toEqual([footageCommand]);
	});

	it("highlights long single-line, multiline, and narrow non-ASCII commands", () => {
		const ui = new TuiMainScreen(new VirtualTerminal(80));
		const longArg = shellTool(ui, `echo --flag ${"a".repeat(3_000)} 'tail'`);
		const [longArgCompact] = longArg.render(64);
		expect(longArgCompact).toContain(theme.fg("syntaxType", "echo"));
		expect(longArgCompact).toContain(theme.fg("syntaxVariable", "--flag"));
		longArg.setExpanded(true);
		const longArgExpanded = longArg.render(80).join("\n");
		expect(longArgExpanded).toContain(theme.fg("syntaxString", "'tail'"));

		const sparse = new BashExecutionComponent(`printf${" ".repeat(5_000)}'kept'`, ui, false, 1, true);
		sparse.setComplete(0, false);
		const [sparseHeader] = sparse.render(80);
		expect(sparseHeader).toContain(theme.fg("syntaxType", "printf"));
		expect(sparseHeader).toContain(theme.fg("syntaxString", "'kept'"));
		expect(stripAnsi(sparseHeader).trim()).toBe("$ printf 'kept'");

		const longScript = Array.from(
			{ length: 300 },
			(_, i) => `# step ${i}\ncurl --silent "https://example.test/${i}" && echo "ok ${i}"`,
		).join("\n");
		const longTool = shellTool(ui, longScript);
		expect(longTool.render(64)[0]).toContain(theme.fg("syntaxComment", "# step 0"));
		longTool.setExpanded(true);
		const longExpanded = longTool.render(80).join("\n");
		expect(longExpanded).toContain(theme.fg("syntaxVariable", "--silent"));
		expect(stripAnsi(longExpanded)).toContain("ok 299");

		const nonAscii = `echo --label="日本語テスト 🚀" 'café' # コメント`;
		const nonAsciiTool = shellTool(ui, nonAscii);
		for (const expanded of [false, true]) {
			nonAsciiTool.setExpanded(expanded);
			for (const row of nonAsciiTool.render(38)) {
				expect(visibleWidth(row)).toBeLessThanOrEqual(38);
			}
		}
		const nonAsciiExpanded = nonAsciiTool.render(80).join("\n");
		expect(nonAsciiExpanded).toContain(theme.fg("syntaxString", '"日本語テスト 🚀"'));
		expect(stripAnsi(nonAsciiExpanded)).toContain(nonAscii);
	});

	it("uses the PowerShell grammar and keeps the shell prompt, timeout, and input states", async () => {
		await loadAllHighlightLanguages();
		const ui = new TuiMainScreen(new VirtualTerminal(100));
		const [ps] = shellTool(ui, `Get-ChildItem | Where-Object { $_.Length -gt 1 }`, "powershell", 15).render(100);
		expect(ps).toContain(theme.fg("toolTitle", theme.bold("PS>")));
		expect(ps).toContain(theme.fg("syntaxType", "Get-ChildItem"));
		expect(ps).toContain(theme.fg("syntaxVariable", "$_"));
		expect(ps).toContain(theme.fg("muted", " (timeout 15s)"));
		expect(shellTool(ui, 123).render(80)[0]).toContain(theme.fg("error", "[invalid arg]"));
		expect(shellTool(ui, undefined).render(80)[0]).toContain(theme.fg("toolOutput", "..."));
	});
});
