import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import { Chalk } from "chalk";
import { Lexer, type Token } from "marked";
import { Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { copySelectionSource, renderForSelectionReader } from "../src/selection-source.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import type { Component } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { getOsc8LinkAtColumn, stripTerminalSequences } from "../src/utils.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

// Force full color in CI so ANSI assertions are deterministic
const chalk = new Chalk({ level: 3 });

function getCell(terminal: VirtualTerminal, row: number, col: number) {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	const buffer = xterm.buffer.active;
	const line = buffer.getLine(buffer.viewportY + row);
	assert.ok(line, `Missing buffer line at row ${row}`);
	const cell = line.getCell(col);
	assert.ok(cell, `Missing cell at row ${row} col ${col}`);
	return cell;
}

function stripAnsi(line: string): string {
	return line.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("Markdown component", () => {
	describe("Transforms", () => {
		it("caches transformed Markdown by source and available width", () => {
			const calls: Array<{ source: string; availableWidth: number }> = [];
			const markdown = new Markdown("source", 2, 0, defaultMarkdownTheme, undefined, {
				transform: (source, availableWidth) => {
					calls.push({ source, availableWidth });
					return `${source} ${availableWidth}`;
				},
			});

			assert.deepStrictEqual(
				markdown.render(80).map((line) => stripAnsi(line).trim()),
				["source 76"],
			);
			markdown.render(80);
			assert.deepStrictEqual(
				markdown.render(60).map((line) => stripAnsi(line).trim()),
				["source 56"],
			);
			assert.deepStrictEqual(calls, [
				{ source: "source", availableWidth: 76 },
				{ source: "source", availableWidth: 56 },
			]);

			markdown.setText("updated");
			assert.deepStrictEqual(
				markdown.render(60).map((line) => stripAnsi(line).trim()),
				["updated 56"],
			);
			assert.deepStrictEqual(calls.at(-1), { source: "updated", availableWidth: 56 });

			markdown.invalidate();
			markdown.render(60);
			assert.deepStrictEqual(calls.at(-1), { source: "updated", availableWidth: 56 });
			assert.strictEqual(calls.length, 4);
		});
	});

	describe("Render decorators", () => {
		afterEach(() => resetCapabilitiesCache());

		it("decorates only changed blocks while streaming and recreates styles after invalidation", () => {
			let style = "dark";
			let factories = 0;
			const decorated: string[] = [];
			const markdown = new Markdown("Keep\n\nPartial", 0, 0, defaultMarkdownTheme, undefined, {
				decorators: () => {
					factories++;
					const prefix = style;
					return [
						{
							text({ text }) {
								decorated.push(text);
								return { replacements: [{ start: 0, end: text.length, text: `${prefix}:${text}` }] };
							},
						},
					];
				},
			});

			assert.match(markdown.render(80)[0], /dark:Keep/);
			markdown.setText("Keep\n\nPartial reply");
			assert.match(markdown.render(80)[2], /dark:Partial reply/);
			assert.deepStrictEqual(decorated, ["Keep", "Partial", "Partial reply"]);
			assert.strictEqual(factories, 1);

			style = "light";
			markdown.invalidate();
			assert.match(markdown.render(80)[0], /light:Keep/);
			assert.strictEqual(factories, 2);
		});

		it("keeps implicit path targets intact when their text is styled, including inside strong spans", () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const path = "/tmp/name→part";
			const markdown = new Markdown(`See ${path} and **${path}**.`, 0, 0, defaultMarkdownTheme, undefined, {
				decorators: () => [
					{
						text({ text, linked }) {
							if (!linked) return;
							const start = text.indexOf("→");
							return { replacements: [{ start, end: start + 1, text: chalk.cyan("→") }] };
						},
					},
				],
			});
			const targets = [
				...markdown
					.render(80)
					.join("\n")
					.matchAll(/\x1b\]8;;(file:[^\x1b]+)\x1b\\/g),
			];
			assert.deepStrictEqual(
				targets.map((match) => match[1]),
				[pathToFileURL(path).href, pathToFileURL(path).href],
			);
			assert.match(markdown.render(80)[0], /\x1b\[36m→/);
		});
	});

	describe("Block reuse", () => {
		afterEach(() => resetCapabilitiesCache());

		function countingTheme(calls: string[]): MarkdownTheme {
			return {
				...defaultMarkdownTheme,
				highlightCode: (code, lang) => {
					calls.push(`${lang}:${code}`);
					return code.split("\n").map((line) => chalk.green(line));
				},
			};
		}

		it("highlights a code block once across streamed text and resizes, and again after invalidate", () => {
			const calls: string[] = [];
			const markdown = new Markdown("```ts\nx\n```", 0, 0, countingTheme(calls));
			markdown.render(80);
			markdown.setText("```ts\nx\n```\n\nafter");
			markdown.render(40);
			assert.deepStrictEqual(calls, ["ts:x"]);
			markdown.invalidate();
			markdown.render(40);
			assert.deepStrictEqual(calls, ["ts:x", "ts:x"]);
		});

		it("refreshes links and inline URLs when terminal capabilities change without re-highlighting", () => {
			const caps = { images: null, trueColor: true, hyperlinks: false };
			setCapabilities(caps);
			const dir = mkdtempSync(join(tmpdir(), "pi-md-caps-"));
			try {
				const testFile = join(dir, "test.png");
				writeFileSync(testFile, "");
				const calls: string[] = [];
				const source = `[label](https://x.io)\n\n\`\`\`ts\n${testFile}\n\`\`\``;
				const markdown = new Markdown(source, 0, 0, countingTheme(calls));
				const initial = markdown.render(120);
				assert.strictEqual(stripTerminalSequences(initial[0]).trim(), "label (https://x.io)");
				assert.ok(!initial.join("").includes("\x1b]8;"));

				setCapabilities({ ...caps, hyperlinks: true });
				const linked = markdown.render(120);
				assert.strictEqual(getOsc8LinkAtColumn(linked[0], 0), "https://x.io");
				assert.strictEqual(stripTerminalSequences(linked[0]).trim(), "label");
				assert.strictEqual(getOsc8LinkAtColumn(linked.at(-2)!, 2), pathToFileURL(testFile).href);

				setCapabilities({ ...caps, hyperlinks: true, inlineUrls: true });
				assert.strictEqual(getOsc8LinkAtColumn(markdown.render(120)[0], 7), "https://x.io");
				setCapabilities(caps);
				markdown.setText(`${source}\n\nMore`);
				assert.ok(!markdown.render(120).join("").includes("\x1b]8;"));
				assert.deepStrictEqual(calls, [`ts:${testFile}`]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("holds rendered blocks weakly, so a full garbage collection releases them", async () => {
			setFlagsFromString("--expose-gc");
			const gc = runInNewContext("gc") as () => void;
			const calls: string[] = [];
			const markdown = new Markdown("```ts\nx\n```", 0, 0, countingTheme(calls));
			markdown.render(80);
			// A WeakRef keeps its target alive until the current job ends.
			await new Promise((resolve) => setImmediate(resolve));
			gc();
			markdown.render(40);
			assert.deepStrictEqual(calls, ["ts:x", "ts:x"]);
		});

		it("renders a block again when the block after it changes its spacing", () => {
			const markdown = new Markdown("# Title", 0, 0, defaultMarkdownTheme);
			markdown.render(80);
			markdown.setText("# Title\nfoo");
			assert.deepStrictEqual(
				markdown.render(80).map((line) => stripAnsi(line).trim()),
				["Title", "", "foo"],
			);
		});

		it("follows changed reference link definitions", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const markdown = new Markdown("[a][x]\n\n[x]: https://one.example", 0, 0, defaultMarkdownTheme);
			markdown.render(80);
			markdown.setText("[a][x]\n\n[x]: https://two.example");
			assert.ok(stripAnsi(markdown.render(80).join("\n")).includes("https://two.example"));
		});

		it("reuses repeated identical blocks while streaming for a selection reader", () => {
			let hrCalls = 0;
			let boldCalls = 0;
			const theme: MarkdownTheme = {
				...defaultMarkdownTheme,
				hr: (text) => {
					hrCalls++;
					return defaultMarkdownTheme.hr(text);
				},
				bold: (text) => {
					boldCalls++;
					return defaultMarkdownTheme.bold(text);
				},
			};
			const prefix = "---\n\n**repeat**\n\n---\n\n**repeat**\n\n";
			const markdown = new Markdown(`${prefix}stream`, 0, 0, theme);
			renderForSelectionReader(() => markdown.render(80));
			assert.strictEqual(hrCalls, 2);
			assert.strictEqual(boldCalls, 2);

			markdown.setText(`${prefix}stream more`);
			renderForSelectionReader(() => markdown.render(80));
			assert.strictEqual(hrCalls, 2);
			assert.strictEqual(boldCalls, 2);

			markdown.setText(`${prefix}stream more tokens`);
			const lines = renderForSelectionReader(() => markdown.render(80));
			assert.strictEqual(hrCalls, 2);
			assert.strictEqual(boldCalls, 2);

			// The second repeated bold block keeps its own source offset when copied with the trailing paragraph.
			const secondBoldRow = lines.findLastIndex((line) => line.includes("repeat"));
			const lastRow = lines.findIndex((line) => line.includes("stream more tokens"));
			assert.ok(secondBoldRow >= 0 && lastRow > secondBoldRow);
			const copied = copySelectionSource(lines, [
				{ row: secondBoldRow, start: 0, end: 6 },
				{ row: secondBoldRow + 1, start: 0, end: 1 },
				{ row: lastRow, start: 0, end: 18 },
			]);
			assert.strictEqual(copied, "**repeat**\n\nstream more tokens");
		});
	});

	// #6665: a streaming message re-lexed its whole text on every frame.
	describe("Streaming lex", () => {
		afterEach(() => resetCapabilitiesCache());

		function streamed(text: string, step: number): readonly string[] {
			const markdown = new Markdown("", 1, 0, defaultMarkdownTheme);
			for (let end = step; end < text.length; end += step) {
				markdown.setText(text.slice(0, end));
				const lines = markdown.render(60);
				const fresh = new Markdown(text.slice(0, end), 1, 0, defaultMarkdownTheme).render(60);
				assert.deepStrictEqual(lines, fresh, `prefix ${JSON.stringify(text.slice(0, end))}`);
			}
			markdown.setText(text);
			return markdown.render(60);
		}

		it("runs the inline pass only for blocks that changed", () => {
			const lexed: string[] = [];
			const inlineTokens = Lexer.prototype.inlineTokens;
			Lexer.prototype.inlineTokens = function (this: Lexer, src: string, tokens?: Token[]) {
				lexed.push(src);
				return inlineTokens.call(this, src, tokens);
			};
			try {
				const markdown = new Markdown("First **one**.\n\nSecond", 0, 0, defaultMarkdownTheme);
				markdown.render(80);
				lexed.length = 0;
				markdown.setText("First **one**.\n\nSecond grows.\n\nThird");
				markdown.render(80);
				assert.deepStrictEqual(lexed, ["Second grows.", "Third"]);
			} finally {
				Lexer.prototype.inlineTokens = inlineTokens;
			}
		});

		it("renders every streamed prefix as a fresh render does", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const texts = [
				"# Title\n\nSee issue\n#6665 for details.\n\n- one\n- two\n  - nested *em*\n\n1. Both\n+++ answers\n",
				"Intro.\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| *x* | `y` |\n\n> quote **bold**\n> more\n\nEnd.\n",
				"One.\n\n<!-- c1 -->\n\n- item\n  <!-- c2 -->\n\nTwo $x^2$.\n\n$$\n\\frac{1}{2}\n$$\n\nThree.\n",
				// An unclosed inline tag changes how later blocks lex: no autolinks inside <a>, no emphasis inside <pre>.
				"A <a href=x>open\n\nwww.example.com\n\n</a> www.example.org\n\nB <pre>raw\n\n*not em*\n\n</pre> *em*\n",
				// Reference definitions resolve links in earlier blocks.
				"See [foo].\n\nMore [foo].\n\n[foo]: https://a.example\n\nTail [foo].\n",
				"CRLF **one**\r\n\r\n- a\r\n- b\r\n\r\nTwo\r\n",
			];
			for (const text of texts) {
				for (const step of [1, 5]) {
					assert.deepStrictEqual(streamed(text, step), new Markdown(text, 1, 0, defaultMarkdownTheme).render(60));
				}
			}
		});

		it("keeps distinct fullscreen selection offsets when streamed blocks reuse identical tokens", () => {
			const markdown = new Markdown(
				"Repeated **block**.\n\nMiddle.\n\nRepeated **block**.\n\nTail",
				0,
				0,
				defaultMarkdownTheme,
			);
			renderForSelectionReader(() => markdown.render(80));
			markdown.setText("Repeated **block**.\n\nMiddle.\n\nRepeated **block**.\n\nTail grows.");
			const lines = renderForSelectionReader(() => markdown.render(80));
			const firstRow = lines.findIndex((line) => line.includes("Repeated"));
			const secondRow = lines.findIndex((line, index) => index > firstRow && line.includes("Repeated"));
			assert.ok(firstRow >= 0 && secondRow > firstRow);
			const selected = copySelectionSource(lines, [
				{ row: firstRow, start: 0, end: 15 },
				{ row: firstRow + 1, start: 0, end: 1 },
				{ row: firstRow + 2, start: 0, end: 7 },
				{ row: firstRow + 3, start: 0, end: 1 },
				{ row: secondRow, start: 0, end: 15 },
			]);
			assert.strictEqual(selected, "Repeated **block**.\n\nMiddle.\n\nRepeated **block**.");
		});

		it("matches a fresh render when marked leaves an orphaned inline queue entry from a discarded list item", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const prefix = "www.example.com\n\n> - <a href=x>open\nlazy";
			const full = `${prefix}\n\nwww.example.com\n\nEnd`;
			const markdown = new Markdown(prefix, 1, 0, defaultMarkdownTheme);
			markdown.render(60);
			markdown.setText(full);
			assert.deepStrictEqual(markdown.render(60), new Markdown(full, 1, 0, defaultMarkdownTheme).render(60));
		});

		it("does not reuse rendered block lines when an equal-length preceding edit opens an inline link", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const before = "start XXXXXXXXXX\n\nwww.example.com";
			const after = "start <a href=x>\n\nwww.example.com";
			const markdown = new Markdown(before, 1, 0, defaultMarkdownTheme);
			const initialLines = markdown.render(60);
			assert.deepStrictEqual(initialLines, new Markdown(before, 1, 0, defaultMarkdownTheme).render(60));
			markdown.setText(after);
			assert.deepStrictEqual(markdown.render(60), new Markdown(after, 1, 0, defaultMarkdownTheme).render(60));
			// And transitioning back to clean link state renders the autolink again.
			markdown.setText(before);
			assert.deepStrictEqual(markdown.render(60), initialLines);
		});

		it("resets raw-block state per inline queue entry so an unclosed <code> does not force later paragraphs to re-lex", () => {
			const lexed: string[] = [];
			const inlineTokens = Lexer.prototype.inlineTokens;
			Lexer.prototype.inlineTokens = function (this: Lexer, src: string, tokens?: Token[]) {
				lexed.push(src);
				return inlineTokens.call(this, src, tokens);
			};
			try {
				const base = "start <code>xx\n\nMiddle **one**.\n\nMiddle **two**.\n\nTail";
				const markdown = new Markdown(base, 0, 0, defaultMarkdownTheme);
				markdown.render(80);
				lexed.length = 0;
				markdown.setText(`${base}!`);
				markdown.render(80);
				assert.deepStrictEqual(lexed, ["Tail!"]);
			} finally {
				Lexer.prototype.inlineTokens = inlineTokens;
			}
		});
	});

	describe("Images", () => {
		it("keeps hard breaks after an inline image as separate rows", () => {
			setCapabilities({ images: "kitty", trueColor: false, hyperlinks: false });
			const image = "\x1b_Ga=T,f=100,q=2,c=20,r=3,C=1;AAAA\x1b\\";
			const markdown = new Markdown(`\`${image}\`  \n\` \`  \n\` \`\n\n- one`, 0, 0, defaultMarkdownTheme);
			const lines = markdown.render(80);
			assert.ok(lines.every((line) => !line.includes("\n")));
			assert.ok(lines[0].includes(image));
			assert.deepStrictEqual(
				lines.slice(1).map((line) => stripAnsi(line).trim()),
				["", "", "", "- one"],
			);
		});
	});

	describe("Lists", () => {
		it("should render simple nested list", () => {
			const markdown = new Markdown(
				`- Item 1
  - Nested 1.1
  - Nested 1.2
- Item 2`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);

			// Check that we have content
			assert.ok(lines.length > 0);

			// Strip ANSI codes for checking
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			// Check structure
			assert.ok(plainLines.some((line) => line.includes("- Item 1")));
			assert.ok(plainLines.some((line) => line.includes("    - Nested 1.1")));
			assert.ok(plainLines.some((line) => line.includes("    - Nested 1.2")));
			assert.ok(plainLines.some((line) => line.includes("- Item 2")));
		});

		it("should render deeply nested list", () => {
			const markdown = new Markdown(
				`- Level 1
  - Level 2
    - Level 3
      - Level 4`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			// Check proper indentation
			assert.ok(plainLines.some((line) => line.includes("- Level 1")));
			assert.ok(plainLines.some((line) => line.includes("    - Level 2")));
			assert.ok(plainLines.some((line) => line.includes("        - Level 3")));
			assert.ok(plainLines.some((line) => line.includes("            - Level 4")));
		});

		it("should render ordered nested list", () => {
			const markdown = new Markdown(
				`1. First
   1. Nested first
   2. Nested second
2. Second`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			assert.ok(plainLines.some((line) => line.includes("1. First")));
			assert.ok(plainLines.some((line) => line.includes("    1. Nested first")));
			assert.ok(plainLines.some((line) => line.includes("    2. Nested second")));
			assert.ok(plainLines.some((line) => line.includes("2. Second")));
		});

		it("should normalize ordered list markers by default", () => {
			const markdown = new Markdown("1. alpha\n1. beta\n1. gamma", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["1. alpha", "2. beta", "3. gamma"]);
		});

		it("should preserve source list markers when configured", () => {
			const markdown = new Markdown(
				"  4. forth\n  3. third\n\n10) ten\n7) seven\n\n+ plus\n* star\n- minus\n+",
				0,
				0,
				defaultMarkdownTheme,
				undefined,
				{
					preserveOrderedListMarkers: true,
				},
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, [
				"4. forth",
				"3. third",
				"",
				"10) ten",
				"7) seven",
				"",
				"+ plus",
				"* star",
				"- minus",
				"+",
			]);
		});

		it("should render mixed ordered and unordered nested lists", () => {
			const markdown = new Markdown(
				`1. Ordered item
   - Unordered nested
   - Another nested
2. Second ordered
   - More nested`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			assert.ok(plainLines.some((line) => line.includes("1. Ordered item")));
			assert.ok(plainLines.some((line) => line.includes("    - Unordered nested")));
			assert.ok(plainLines.some((line) => line.includes("2. Second ordered")));
		});

		it("should render blank lines between loose list items", () => {
			const markdown = new Markdown(
				`1. Lorem ipsum dolor sit amet.

   Ut enim ad minim veniam.

2. Duis aute irure dolor.

   Excepteur sint occaecat cupidatat.

3. Beep boop`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, [
				"1. Lorem ipsum dolor sit amet.",
				"",
				"   Ut enim ad minim veniam.",
				"",
				"2. Duis aute irure dolor.",
				"",
				"   Excepteur sint occaecat cupidatat.",
				"",
				"3. Beep boop",
			]);
		});

		it("should render task list markers", () => {
			const markdown = new Markdown("- [ ] beep\n- [x] boop", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["- [ ] beep", "- [x] boop"]);
		});

		it("should maintain numbering when code blocks are not indented (LLM output)", () => {
			// When code blocks aren't indented, marked parses each item as a separate list.
			// We use token.start to preserve the original numbering.
			const markdown = new Markdown(
				`1. First item

\`\`\`typescript
// code block
\`\`\`

2. Second item

\`\`\`typescript
// another code block
\`\`\`

3. Third item`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim());

			// Find all lines that start with a number and period
			const numberedLines = plainLines.filter((line) => /^\d+\./.test(line));

			// Should have 3 numbered items
			assert.strictEqual(numberedLines.length, 3, `Expected 3 numbered items, got: ${numberedLines.join(", ")}`);

			// Check the actual numbers
			assert.ok(numberedLines[0].startsWith("1."), `First item should be "1.", got: ${numberedLines[0]}`);
			assert.ok(numberedLines[1].startsWith("2."), `Second item should be "2.", got: ${numberedLines[1]}`);
			assert.ok(numberedLines[2].startsWith("3."), `Third item should be "3.", got: ${numberedLines[2]}`);
		});

		it("should indent wrapped unordered list lines", () => {
			const markdown = new Markdown("- alpha beta gamma delta epsilon", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(20).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["- alpha beta gamma", "  delta epsilon"]);
		});

		it("should indent wrapped ordered list lines", () => {
			const markdown = new Markdown("1. alpha beta gamma delta epsilon", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(20).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["1. alpha beta gamma", "   delta epsilon"]);
		});

		it("should indent wrapped ordered list lines with multi-digit markers", () => {
			const markdown = new Markdown("10. alpha beta gamma delta epsilon", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(21).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["10. alpha beta gamma", "    delta epsilon"]);
		});

		it("should indent wrapped nested list lines", () => {
			const markdown = new Markdown(`- parent\n  - alpha beta gamma delta epsilon`, 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(24).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["- parent", "    - alpha beta gamma", "      delta epsilon"]);
		});

		it("should indent wrapped nested list lines under ordered parents", () => {
			const markdown = new Markdown(`1. parent\n   - alpha beta gamma delta epsilon`, 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(24).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["1. parent", "    - alpha beta gamma", "      delta epsilon"]);
		});

		it("should render and wrap blockquotes inside list items", () => {
			const markdown = new Markdown("- > alpha beta gamma delta epsilon zeta", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(24).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["- │ alpha beta gamma", "  │ delta epsilon zeta"]);
		});

		it("should keep the quote color after list bullets inside blockquotes", async () => {
			const quoteColor = 0x123456;
			const theme: MarkdownTheme = {
				...defaultMarkdownTheme,
				// Use basic wrappers that do not automatically reopen the outer color after nested resets.
				quote: (text) => `\x1b[38;2;18;52;86m${text}\x1b[39m`,
				listBullet: (text) => `\x1b[38;2;129;162;190m${text}\x1b[39m`,
			};

			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			const terminal = new VirtualTerminal(30, 10);
			const tui = new TuiMainScreen(terminal);
			tui.addChild(new Markdown("> - alpha beta gamma delta epsilon\n> 1. one two", 0, 0, theme));
			tui.start();

			try {
				await terminal.waitForRender(tui);
				const viewport = terminal.getViewport();
				for (const word of ["alpha", "delta", "one"]) {
					const row = viewport.findIndex((line) => line.includes(word));
					assert.notStrictEqual(row, -1, `Missing ${word}: ${JSON.stringify(viewport)}`);
					const col = viewport[row].indexOf(word);
					assert.strictEqual(getCell(terminal, row, col).getFgColor(), quoteColor, `Wrong color for ${word}`);
				}
			} finally {
				tui.stop();
				resetCapabilitiesCache();
			}
		});

		it("should render and wrap code blocks inside list items", () => {
			const markdown = new Markdown(
				"- ```ts\n  alpha beta gamma delta epsilon zeta\n  ```",
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(24).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["- ```ts", "    alpha beta gamma", "  delta epsilon zeta", "  ```"]);
		});
	});

	describe("Tables", () => {
		it("should render simple table", () => {
			const markdown = new Markdown(
				`| Name | Age |
| --- | --- |
| Alice | 30 |
| Bob | 25 |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			// Check table structure
			assert.ok(plainLines.some((line) => line.includes("Name")));
			assert.ok(plainLines.some((line) => line.includes("Age")));
			assert.ok(plainLines.some((line) => line.includes("Alice")));
			assert.ok(plainLines.some((line) => line.includes("Bob")));
			// Check for table borders
			assert.ok(plainLines.some((line) => line.includes("│")));
			assert.ok(plainLines.some((line) => line.includes("─")));
		});

		it("should render row dividers between data rows", () => {
			const markdown = new Markdown(
				`| Name | Age |
| --- | --- |
| Alice | 30 |
| Bob | 25 |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const dividerLines = plainLines.filter((line) => line.includes("┼"));

			assert.strictEqual(dividerLines.length, 2, "Expected header + row divider");
		});

		it("should keep column width at least the longest word", () => {
			const longestWord = "superlongword";
			const markdown = new Markdown(
				`| Column One | Column Two |
| --- | --- |
| ${longestWord} short | otherword |
| small | tiny |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(32);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const dataLine = plainLines.find((line) => line.includes(longestWord));
			assert.ok(dataLine, "Expected data row containing longest word");

			const segments = dataLine.split("│").slice(1, -1);
			const [firstSegment] = segments;
			assert.ok(firstSegment, "Expected first column segment");
			const firstColumnWidth = firstSegment.length - 2;

			assert.ok(
				firstColumnWidth >= longestWord.length,
				`Expected first column width >= ${longestWord.length}, got ${firstColumnWidth}`,
			);
		});

		it("should render table with alignment", () => {
			const markdown = new Markdown(
				`| Left | Center | Right |
| :--- | :---: | ---: |
| A | B | C |
| Long text | Middle | End |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			// Check headers
			assert.ok(plainLines.some((line) => line.includes("Left")));
			assert.ok(plainLines.some((line) => line.includes("Center")));
			assert.ok(plainLines.some((line) => line.includes("Right")));
			// Check content
			assert.ok(plainLines.some((line) => line.includes("Long text")));
		});

		it("should handle tables with varying column widths", () => {
			const markdown = new Markdown(
				`| Short | Very long column header |
| --- | --- |
| A | This is a much longer cell content |
| B | Short |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);

			// Should render without errors
			assert.ok(lines.length > 0);

			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			assert.ok(plainLines.some((line) => line.includes("Very long column header")));
			assert.ok(plainLines.some((line) => line.includes("This is a much longer cell content")));
		});

		it("should wrap table cells when table exceeds available width", () => {
			const markdown = new Markdown(
				`| Command | Description | Example |
| --- | --- | --- |
| npm install | Install all dependencies | npm install |
| npm run build | Build the project | npm run build |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			// Render at narrow width that forces wrapping
			const lines = markdown.render(50);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			// All lines should fit within width
			for (const line of plainLines) {
				assert.ok(line.length <= 50, `Line exceeds width 50: "${line}" (length: ${line.length})`);
			}

			// Content should still be present (possibly wrapped across lines)
			const allText = plainLines.join(" ");
			assert.ok(allText.includes("Command"), "Should contain 'Command'");
			assert.ok(allText.includes("Description"), "Should contain 'Description'");
			assert.ok(allText.includes("npm install"), "Should contain 'npm install'");
			assert.ok(allText.includes("Install"), "Should contain 'Install'");
		});

		it("should not leak wrapped link styles into table borders or plain cells", async () => {
			const source = `| Link | Plain |
| --- | --- |
| [**one two three four five six**](https://example.com) | normal text |`;

			try {
				for (const hyperlinks of [true, false]) {
					setCapabilities({ images: null, trueColor: false, hyperlinks });
					const terminal = new VirtualTerminal(24, 16);
					const tui = new TuiMainScreen(terminal);
					tui.addChild(new Markdown(source, 0, 0, defaultMarkdownTheme));
					tui.start();

					try {
						await terminal.waitForRender(tui);
						const viewport = terminal.getViewport();
						const row = viewport.findIndex((line) => line.includes("one") && line.includes("norm"));
						assert.notStrictEqual(row, -1, `Missing wrapped table row: ${JSON.stringify(viewport)}`);
						const line = viewport[row];
						const linkCol = line.indexOf("one");
						const separatorCol = line.indexOf("│", linkCol);
						const plainCol = line.indexOf("norm");
						assert.ok(linkCol >= 0 && separatorCol > linkCol && plainCol > separatorCol);
						assert.strictEqual(getCell(terminal, row, linkCol).isFgDefault(), false);
						assert.strictEqual(getCell(terminal, row, separatorCol).isFgDefault(), true);
						assert.strictEqual(getCell(terminal, row, plainCol).isFgDefault(), true);
						assert.notStrictEqual(getCell(terminal, row, linkCol).isBold(), 0);
						assert.strictEqual(getCell(terminal, row, separatorCol).isBold(), 0);
						assert.strictEqual(getCell(terminal, row, plainCol).isBold(), 0);

						if (!hyperlinks) {
							const urlRow = viewport.findIndex((viewportLine) => viewportLine.includes("https"));
							assert.notStrictEqual(urlRow, -1, `Missing fallback URL row: ${JSON.stringify(viewport)}`);
							const urlLine = viewport[urlRow];
							const urlCol = urlLine.indexOf("https");
							const urlSeparatorCol = urlLine.indexOf("│", urlCol);
							const urlBorderCol = urlLine.lastIndexOf("│");
							assert.ok(urlCol >= 0 && urlSeparatorCol > urlCol && urlBorderCol > urlSeparatorCol);
							assert.notStrictEqual(getCell(terminal, urlRow, urlCol).isDim(), 0);
							assert.strictEqual(getCell(terminal, urlRow, urlSeparatorCol).isDim(), 0);
							assert.strictEqual(getCell(terminal, urlRow, urlBorderCol).isDim(), 0);
						}
					} finally {
						tui.stop();
					}
				}
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("should restore the enclosing style after a wrapped table link", async () => {
			const quoteColor = 0x123456;
			const theme: MarkdownTheme = {
				...defaultMarkdownTheme,
				// Use a basic wrapper that does not automatically reopen itself after nested resets.
				quote: (text) => `\x1b[38;2;18;52;86m${text}\x1b[39m`,
				link: (text) => `\x1b[38;2;129;162;190m${text}\x1b[39m`,
			};
			const source = `> | Link | Plain |
> | --- | --- |
> | [one two three four five six](https://example.com) | normal text |`;

			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const terminal = new VirtualTerminal(28, 10);
			const tui = new TuiMainScreen(terminal);
			tui.addChild(new Markdown(source, 0, 0, theme));
			tui.start();

			try {
				await terminal.waitForRender(tui);
				const viewport = terminal.getViewport();
				const row = viewport.findIndex((line) => line.includes("one") && line.includes("normal"));
				assert.notStrictEqual(row, -1, `Missing wrapped blockquote table row: ${JSON.stringify(viewport)}`);
				const line = viewport[row];
				const linkCol = line.indexOf("one");
				const separatorCol = line.indexOf("│", linkCol);
				const plainCol = line.indexOf("normal");
				assert.ok(linkCol >= 0 && separatorCol > linkCol && plainCol > separatorCol);

				assert.notStrictEqual(getCell(terminal, row, linkCol).getFgColor(), quoteColor);
				assert.strictEqual(getCell(terminal, row, separatorCol).getFgColor(), quoteColor);
				assert.strictEqual(getCell(terminal, row, plainCol).getFgColor(), quoteColor);

				const finalRow = viewport.findIndex((line) => line.includes("five six"));
				assert.notStrictEqual(finalRow, -1, `Missing final wrapped link row: ${JSON.stringify(viewport)}`);
				const finalLine = viewport[finalRow];
				const finalLinkCol = finalLine.indexOf("five six");
				const finalSeparatorCol = finalLine.indexOf("│", finalLinkCol);
				const finalBorderCol = finalLine.lastIndexOf("│");
				assert.ok(finalLinkCol >= 0 && finalSeparatorCol > finalLinkCol && finalBorderCol > finalSeparatorCol);
				assert.strictEqual(getCell(terminal, finalRow, finalSeparatorCol).getFgColor(), quoteColor);
				assert.strictEqual(getCell(terminal, finalRow, finalBorderCol).getFgColor(), quoteColor);
			} finally {
				tui.stop();
				resetCapabilitiesCache();
			}
		});

		it("should wrap long cell content to multiple lines", () => {
			const markdown = new Markdown(
				`| Header |
| --- |
| This is a very long cell content that should wrap |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			// Render at width that forces the cell to wrap
			const lines = markdown.render(25);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			// Should have multiple data rows due to wrapping
			const dataRows = plainLines.filter((line) => line.startsWith("│") && !line.includes("─"));
			assert.ok(dataRows.length > 2, `Expected wrapped rows, got ${dataRows.length} rows`);

			// All content should be preserved (may be split across lines)
			const allText = plainLines.join(" ");
			assert.ok(allText.includes("very long"), "Should preserve 'very long'");
			assert.ok(allText.includes("cell content"), "Should preserve 'cell content'");
			assert.ok(allText.includes("should wrap"), "Should preserve 'should wrap'");
		});

		it("should wrap long unbroken tokens inside table cells (not only at line start)", () => {
			// Pin to no-hyperlinks so width checks work on plain text without OSC 8 sequences.
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const url = "https://example.com/this/is/a/very/long/url/that/should/wrap";
			const markdown = new Markdown(
				`| Value |
| --- |
| prefix ${url} |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const width = 30;
			const lines = markdown.render(width);
			resetCapabilitiesCache();
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			for (const line of plainLines) {
				assert.ok(line.length <= width, `Line exceeds width ${width}: "${line}" (length: ${line.length})`);
			}

			// Borders should stay intact (exactly 2 vertical borders for a 1-col table)
			const tableLines = plainLines.filter((line) => line.startsWith("│"));
			assert.ok(tableLines.length > 0, "Expected table rows to render");
			for (const line of tableLines) {
				const borderCount = line.split("│").length - 1;
				assert.strictEqual(borderCount, 2, `Expected 2 borders, got ${borderCount}: "${line}"`);
			}

			// Strip box drawing characters + whitespace so we can assert the URL is preserved
			// even if it was split across multiple wrapped lines.
			const extracted = plainLines.join("").replace(/[│├┤─\s]/g, "");
			assert.ok(extracted.includes("prefix"), "Should preserve 'prefix'");
			assert.ok(extracted.includes(url), "Should preserve URL");
		});

		it("should wrap styled inline code inside table cells without breaking borders", () => {
			const markdown = new Markdown(
				`| Code |
| --- |
| \`averyveryveryverylongidentifier\` |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const width = 20;
			const lines = markdown.render(width);
			const joinedOutput = lines.join("\n");
			assert.ok(joinedOutput.includes("\x1b[33m"), "Inline code should be styled (yellow)");

			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
			for (const line of plainLines) {
				assert.ok(line.length <= width, `Line exceeds width ${width}: "${line}" (length: ${line.length})`);
			}

			const tableLines = plainLines.filter((line) => line.startsWith("│"));
			for (const line of tableLines) {
				const borderCount = line.split("│").length - 1;
				assert.strictEqual(borderCount, 2, `Expected 2 borders, got ${borderCount}: "${line}"`);
			}
		});

		it("should handle extremely narrow width gracefully", () => {
			const markdown = new Markdown(
				`| A | B | C |
| --- | --- | --- |
| 1 | 2 | 3 |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			// Very narrow width
			const lines = markdown.render(15);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			// Should not crash and should produce output
			assert.ok(lines.length > 0, "Should produce output");

			// Lines should not exceed width
			for (const line of plainLines) {
				assert.ok(line.length <= 15, `Line exceeds width 15: "${line}" (length: ${line.length})`);
			}
		});

		it("should render table correctly when it fits naturally", () => {
			const markdown = new Markdown(
				`| A | B |
| --- | --- |
| 1 | 2 |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			// Wide width where table fits naturally
			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			// Should have proper table structure
			const headerLine = plainLines.find((line) => line.includes("A") && line.includes("B"));
			assert.ok(headerLine, "Should have header row");
			assert.ok(headerLine?.includes("│"), "Header should have borders");

			const separatorLine = plainLines.find((line) => line.includes("├") && line.includes("┼"));
			assert.ok(separatorLine, "Should have separator row");

			const dataLine = plainLines.find((line) => line.includes("1") && line.includes("2"));
			assert.ok(dataLine, "Should have data row");
		});

		it("should respect paddingX when calculating table width", () => {
			const markdown = new Markdown(
				`| Column One | Column Two |
| --- | --- |
| Data 1 | Data 2 |`,
				2, // paddingX = 2
				0,
				defaultMarkdownTheme,
			);

			// Width 40 with paddingX=2 means contentWidth=36
			const lines = markdown.render(40);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			// All lines should respect width
			for (const line of plainLines) {
				assert.ok(line.length <= 40, `Line exceeds width 40: "${line}" (length: ${line.length})`);
			}

			// Table rows should have left padding
			const tableRow = plainLines.find((line) => line.includes("│"));
			assert.ok(tableRow?.startsWith("  "), "Table should have left padding");
		});

		it("should not add a trailing blank line when table is the last rendered block", () => {
			const markdown = new Markdown(
				`| Name |
| --- |
| Alice |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			assert.notStrictEqual(
				plainLines.at(-1),
				"",
				`Expected table to end without a blank line: ${JSON.stringify(plainLines)}`,
			);
		});
	});

	describe("Combined features", () => {
		it("should render lists and tables together", () => {
			const markdown = new Markdown(
				`# Test Document

- Item 1
  - Nested item
- Item 2

| Col1 | Col2 |
| --- | --- |
| A | B |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			// Check heading
			assert.ok(plainLines.some((line) => line.includes("Test Document")));
			// Check list
			assert.ok(plainLines.some((line) => line.includes("- Item 1")));
			assert.ok(plainLines.some((line) => line.includes("    - Nested item")));
			// Check table
			assert.ok(plainLines.some((line) => line.includes("Col1")));
			assert.ok(plainLines.some((line) => line.includes("│")));
		});
	});

	describe("LaTeX math", () => {
		it("renders inline dollar and parenthesis delimiters", () => {
			const markdown = new Markdown(
				String.raw`A map $\mathbb{C}^3 \to \mathbb{C}^3$, $xy$, $x-y$, $-x$, $\frac{1}{2}$, $\rightarrow$, and \(s \to \infty\).`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["A map ℂ³ → ℂ³, xy, x-y, -x, 1/2, →, and s → ∞."]);
		});

		it("keeps math inside quotes and immediately before identifiers", () => {
			const cases = [
				[
					String.raw`"$x/y$" and "$$x^2$$", $x/y$z, $a:b$c, $\text{"yes"}$bar, $\frac{a}{b}$x.`,
					'"x/y" and "x²", x/yz, a:bc, "yes"bar, a/bx.',
				],
				["The derivative is '$f'(x) = x^2$'.", "The derivative is 'f'(x) = x²'."],
				["The derivative is '$f'(x) = x^2$.'", "The derivative is 'f'(x) = x².'"],
				["The derivative is '$f'(x) = x^2$!'", "The derivative is 'f'(x) = x²!'"],
				["The derivative is '$f'$!' and $y^2$", "The derivative is 'f'!' and y²"],
				["'$f'$?' and **bold**", "'f'?' and bold"],
				["The derivative is $f'$; '$HOME'$x^2$", "The derivative is f'; '$HOME'x²"],
				["Math $f''$; '$HOME'$x^2$!", "Math f''; '$HOME'x²!"],
				["Math $f'$!; '$HOME'$x^2$", "Math f'!; '$HOME'x²"],
				["Math $f'$!; '$HOME/bin/$USER'$x^2$", "Math f'!; '$HOME/bin/$USER'x²"],
				["Math $f'$x; '$HOME'$x^2$", "Math f'x; '$HOME'x²"],
				["echo $A x'$B'$f'$x", "echo A x'B'f'x"],
				['"$HOME"$f\'$x', '"$HOME"f\'x'],
				["'$HOME'$f'$x", "'$HOME'f'x"],
				['"$HOME"$x^2$', '"$HOME"x²'],
				['"$HOME"$x^2$!', '"$HOME"x²!'],
				['x"$PREFIX"$x^2$', 'x"$PREFIX"x²'],
				['"$ZZ" "$HOME"$x^2$', '"$ZZ" "$HOME"x²'],
				['echo "$HOME" "$PREFIX"$x^2$', 'echo "$HOME" "$PREFIX"x²'],
				['cmd "$VAR1" "$VAR2"$x^2$!', 'cmd "$VAR1" "$VAR2"x²!'],
				["' $A' '$B'$x^2$", "' A' 'B'x²"],
				['echo $A "$B"$x^2$', 'echo A "B"x²'],
				['"$A""$B"$x^2$', '"$A""$B"x²'],
				['"$A""$B"$x^2$!', '"$A""$B"x²!'],
				['"$A""$B"$f\'(x)$', '"$A""$B"f\'(x)'],
				['"$A""$B"$f\'\'(x)$', '"$A""$B"f\'\'(x)'],
				['"$A""$B"$x\'_i$', '"$A""$B"x\'ᵢ'],
				['"$a"$*"b"$f\'(x)$', '"$a"$*"b"f\'(x)'],
				['"$(dirname "$X")"$f\'(x)$', '"$(dirname "$X")"f\'(x)'],
				['echo "$A""$B"$f\'(x)$ and $y^2$', 'echo "$A""$B"f\'(x) and y²'],
				['"$A""$B"$f\'(x)$ and **bold**', '"$A""$B"f\'(x) and bold'],
				['"$A""$B"$f\'(x)$y', '"$A""$B"f\'(x)y'],
				['"$A""$B"$f\'\'(x)$y', '"$A""$B"f\'\'(x)y'],
				[String.raw`"$A""$B"$x^2+\text{"yes"}$`, '"$A""$B"x²+"yes"'],
				[String.raw`"$A""$B"$a = \text{6"}$`, '"$A""$B"a = 6"'],
				[String.raw`"$A""$B"$x = \text{6"} + y"$`, '"$A""$B"x = 6" + y"'],
				[String.raw`"$A""$B"$r = \frac{1}{2}"$`, '"$A""$B"r = 1/2"'],
				[String.raw`"$A""$B"$x_{i} = \alpha"$`, '"$A""$B"xᵢ = α"'],
				[String.raw`"$A""$B"$x^{2} = \alpha"$`, '"$A""$B"x² = α"'],
				[String.raw`"$A""$B"$x_{i} = \alpha"$ and $z^2$`, '"$A""$B"xᵢ = α" and z²'],
				[String.raw`"$A""$B"$x+\text{6"}$`, '"$A""$B"x+6"'],
				[String.raw`"$a"$*"b"$a = \text{6"}$`, '"$a"$*"b"a = 6"'],
				[String.raw`"$(echo "$N")"$a = \text{6"}$`, '"$(echo "$N")"a = 6"'],
				[String.raw`"$A""$B"$a = \text{6"}$ and $y^2$`, '"$A""$B"a = 6" and y²'],
				['"$A""$B"$g(x)+f\'(x)+g\'$', '"$A""$B"g(x)+f\'(x)+g\''],
				['"$A""$B"$g(x)+f\'+g\'$', '"$A""$B"g(x)+f\'+g\''],
				['"$(echo "$N")"$g(x)+f\'+g\'$', '"$(echo "$N")"g(x)+f\'+g\''],
				['"$A""$B"$a\' + b\'$', '"$A""$B"a\' + b\''],
				['"$A""$B"$f\', g\'$', '"$A""$B"f\', g\''],
				['"$A""$B"$u\'v\'$', '"$A""$B"u\'v\''],
				['"$a"$*"b"$a\' + b\'$', '"$a"$*"b"a\' + b\''],
				['"$(echo "$N")"$a\' + b\'$', '"$(echo "$N")"a\' + b\''],
				['"$A""$B"$a\' + b\'$ and $y^2$', '"$A""$B"a\' + b\' and y²'],
				['"$A""$B"$a\' + b\'$ and **bold**', '"$A""$B"a\' + b\' and bold'],
				['"$(echo "$NESTED")"$x^2$', '"$(echo "$NESTED")"x²'],
				['"$A""$B"**bold**', '"$A""$B"bold'],
				['"$a"$*"b"**bold**', '"$a"$*"b"bold'],
				['Output from "$a"$*"b" "$DIR" "$DIR/*" has \\(x^2\\).', 'Output from "$a"$*"b" "$DIR" "$DIR/*" has x².'],
				['Output from "$a"$*"b" "$DIR" "$DIR/*" has **bold**.', 'Output from "$a"$*"b" "$DIR" "$DIR/*" has bold.'],
				['The response was "$x^2$!"', 'The response was "x²!"'],
				['The response was "$x$?"', 'The response was "x?"'],
				['Output from "$(echo `echo $HOME`)" has \\(x^2\\).', 'Output from "$(echo `echo $HOME`)" has x².'],
				['Output from "$(echo `echo $HOME`)" is **bold**.', 'Output from "$(echo `echo $HOME`)" is bold.'],
				['Output from "$(echo [label $HOME](x))" has \\(x^2\\).', 'Output from "$(echo [label $HOME](x))" has x².'],
				[
					String.raw`The derivative is '$f'(x)=\frac{x^2}{2}$ for $x>0$'.`,
					"The derivative is 'f'(x) = x²/2 for x > 0'.",
				],
				[
					String.raw`The expression "$x^2 + \text{"yes"}$" is supported.`,
					'The expression "x² + "yes"" is supported.',
				],
			];
			for (const [source, expected] of cases) {
				const lines = new Markdown(source, 0, 0, defaultMarkdownTheme)
					.render(160)
					.map((line) => stripAnsi(line).trimEnd());
				assert.deepStrictEqual(lines, [expected], source);
			}
		});

		it("keeps document reference links from suppressing formatting after shell words", () => {
			const commands = [
				['"$(echo [label $HOME][ref])"', "[ref]: x"],
				['"$(echo [label $HOME][])"', "[label $HOME]: x"],
				['"$(echo [label $HOME])"', "[label $HOME]: x"],
			];
			const tails = [
				[String.raw`has \(x^2\).`, "has x²."],
				["is **bold**.", "is bold."],
			];
			for (const [command, definition] of commands) {
				for (const [tail, expectedTail] of tails) {
					const source = `Output from ${command} ${tail}\n\n${definition}`;
					const output = new Markdown(source, 0, 0, defaultMarkdownTheme)
						.render(160)
						.map((line) => stripAnsi(line).trimEnd())
						.join("\n")
						.trimEnd();
					assert.strictEqual(output, `Output from ${command} ${expectedTail}`, source);
				}
			}
		});

		it("renders display dollar delimiters without Markdown escape corruption", () => {
			const markdown = new Markdown(
				String.raw`Before

$$\{3x+2y,\; x \in \{0, \pm 1\}\}$$

after`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["Before", "", "{3x+2y, x ∈ {0, ± 1}}", "", "after"]);
		});

		it("renders display bracket delimiters", () => {
			const markdown = new Markdown(
				String.raw`Before

\[
E \approx \frac{0.1\ \text{lux}}{100\ \text{lm/W}}
\]

after`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["Before", "", "    0.1 lux", "E ≈ ────────", "    100 lm/W", "", "after"]);
		});

		it("aligns matrix rows with the opening delimiter", () => {
			const markdown = new Markdown(
				String.raw`Consider the matrix

\[
A=
\begin{pmatrix}
\pi & 0\\
0 & \frac{1}{\pi}
\end{pmatrix}.
\]`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["Consider the matrix", "", "A = ⎛ π │ 0   ⎞", "    ⎝ 0 │ 1/π ⎠."]);
		});

		it("renders lower limits beneath display operators", () => {
			const markdown = new Markdown(
				String.raw`\[
\lim_{x\to 0}\frac{\frac{\sin x}{x}-1}{\frac{e^x-1}{x}-1}=0
\]`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["     (sin x)/x-1", "lim  ─────────── = 0", "x→0  (eˣ-1)/x-1"]);
		});

		it("renders math inside lists and tables", () => {
			const markdown = new Markdown(
				String.raw`- Formula: $F_1 = u^2$

| Value |
| --- |
| $\mathbb{C}^3$ |`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());
			const output = lines.join("\n");

			assert.ok(output.includes("- Formula: F₁ = u²"));
			assert.ok(output.includes("│ ℂ³"));
		});

		it("does not treat currency, shell variables, or code spans as math", () => {
			const source = "Costs $5 and $10 or $8k–$12k; use `$x$`, $HOME, and $" + "{PATH}.";
			const markdown = new Markdown(source, 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["Costs $5 and $10 or $8k–$12k; use $x$, $HOME, and $" + "{PATH}."]);

			const shellSources = [
				"Paths: $HOME/$USER and $XDG_CONFIG_HOME/$APP_CONFIG",
				'"$PREFIX/bin/node" "$HOME/.local/bin/pi" --model local-glm/glm-5.3-flash --thinking high',
				'export PATH="$HOME/.local/bin:$PATH"',
				'echo "$HOME/bin/$USER"',
				'echo "$HOME" "$USER"',
				`echo "\${HOME}/bin:\${PATH}"`,
				'echo "$HOME" and "$PATH"',
				'echo "$HOME" && echo "$PWD"',
				'echo "$(pwd)" "$(whoami)"',
				'echo "$prefix/bin/node" "$home/.local/bin/pi"',
				'printf "%s\\n" "$HOME" "$PATH" "$SHELL"',
				'echo "$?" "$$"',
				'echo "$$" "$$"',
				'echo "$$" "$HOME"',
				'echo "$$" "$?"',
				'printf "%s\\n" "$@" "$#"',
				'echo "$!" "$-" "$*"',
				`echo "\${PATH/"$HOME"/$PWD}"`,
				`echo "$(printf '%s\\n' "$HOME")" "$PATH"`,
				'echo "$(echo "$HOME")" "$PATH"',
				'echo "$(dirname "$HOME/bin")" "$PATH"',
				'echo "$(echo "$?")" "$PATH"',
				'echo "$(echo $HOME)" "$PATH"',
				'echo "$(echo $HOME)" */*.txt',
				'echo "$(echo $HOME)" `cmd`',
				`echo "\${A/"$B"/$C}" */*.txt`,
				'echo "$a"$b"$c"',
				'echo "$DIR" "$a"$b"$c"',
				String.raw`echo "$DIR" "$a"$b\alpha"$c"`,
				String.raw`echo "$A""$B"$b{x,y}\alpha"$c"`,
				String.raw`echo "$DIR" "$a"$b{x,y}\text"$c"`,
				String.raw`echo "$A""$B"$b_{x,y}\alpha"$c"`,
				'echo "$A""$B"$b_{1..3}"$c"',
				String.raw`echo "$A""$B"$b^{x,y}\alpha"$c"`,
				"echo '$A''$B'$b_{1..3}'$c'",
				"echo '$DIR' '$a'$b_{1..3}'$c'",
				"echo '$(echo '$N')'$b_{1..3}'$c'",
				'echo "$A" "$B"$*"C" "$D"',
				`echo "$DIR" "$a"\${b}"$c"`,
				'echo "$DIR" "$a"$(echo b)"$c"',
				"echo '$DIR' '$a'$b'$c'",
				"echo '$A' '$B'$*'C' '$D'",
				'echo "$DIR" "$a"$b" "$c',
				`echo "$DIR" "$a"\${b}" "$c`,
				'echo "$pre"$mid"$suf"',
				'echo "$a"$@"$b"',
				'echo "$a"$*"$b"',
				'echo "$a"$#"$b"',
				'echo "$a"$!"$b"',
				'echo "$a"$-"$b"',
				'echo "$a"$?"$b"',
				"echo '$@'$*'$#'",
				'"$(find . -name "*.ts" -o -name "*.js")"',
				'echo "$(basename "`pwd`")"',
				'echo "$(echo "**bold**")"',
				'echo "$(echo "[x](y)")"',
				'echo "$HOME"/\\$USER',
				'echo "$HOME"/\\*',
				'find "$HOME" -name "*.ts" -o -name "*.js"',
				'case "$X" in *linux*) echo linux ;; esac',
				'ls "$HOME" */*.txt',
			];
			for (const shellSource of shellSources) {
				const shellLines = new Markdown(shellSource, 0, 0, defaultMarkdownTheme)
					.render(160)
					.map((line) => stripAnsi(line).trimEnd());
				assert.deepStrictEqual(shellLines, [shellSource], shellSource);
			}
		});

		it("preserves quoted shell expansions while streaming and wrapping", () => {
			const sources = [
				'"$PREFIX/bin/node" "$HOME/.local/bin/pi" --model local-glm/glm-5.3-flash --thinking high',
				'echo "$$" "$HOME"',
				'echo "$a"$@"$b"',
				'echo "$DIR" "$a"$b"$c"',
				String.raw`echo "$DIR" "$a"$b\alpha"$c"`,
				String.raw`echo "$A""$B"$b{x,y}\alpha"$c"`,
				'echo "$A" "$B"$*"C" "$D"',
				"echo '$@'$*'$#'",
				'echo "$(echo $HOME)" */*.txt',
				'echo "$(echo $HOME)" `cmd`',
				`echo "\${A/"$B"/$C}" */*.txt`,
			];
			for (const source of sources) {
				const markdown = new Markdown("", 0, 0, defaultMarkdownTheme);
				for (let end = 1; end <= source.length; end++) {
					const prefix = source.slice(0, end);
					markdown.setText(prefix);
					assert.deepStrictEqual(
						markdown.render(160).map((line) => stripAnsi(line).trimEnd()),
						[prefix.trimEnd()],
					);
				}
				for (const width of [20, 40, 80]) {
					const text = markdown
						.render(width)
						.map((line) => stripAnsi(line).trimEnd())
						.join("");
					assert.strictEqual(text.replace(/\s/g, ""), source.replace(/\s/g, ""));
				}
			}
		});

		it("does not re-lex the remaining paragraph for each quoted shell word", (t) => {
			const inlineTokens = Lexer.prototype.inlineTokens;
			let lexedCharacters = 0;
			t.mock.method(
				Lexer.prototype,
				"inlineTokens",
				function (this: Lexer, source: string, tokens: Parameters<typeof inlineTokens>[1]) {
					lexedCharacters += source.length;
					return inlineTokens.call(this, source, tokens);
				},
			);
			for (const [word, expectedMath] of [
				['"$(echo `echo $HOME`)"', "x²"],
				["'$@'$*'$#'", "\\(x^2\\)"],
			]) {
				const source = `${Array(40).fill(word).join(" ")} has \\(x^2\\).`;
				lexedCharacters = 0;
				const output = new Markdown(source, 0, 0, defaultMarkdownTheme)
					.render(4000)
					.map((line) => stripAnsi(line).trimEnd());
				assert.deepStrictEqual(output, [`${Array(40).fill(word).join(" ")} has ${expectedMath}.`]);
				// One native analysis, one actual run, and native emphasis children fit within three input lengths.
				assert.ok(lexedCharacters <= source.length * 3, `${lexedCharacters} characters lexed for ${source.length}`);
			}
		});

		it("keeps Markdown after an unclosed currency dollar sign", () => {
			const cases = [
				["Costs +$50 for **this** option.", ["Costs +$50 for this option."]],
				["**A:** costs +$50 (once).\n**B:** next.", ["A: costs +$50 (once).", "B: next."]],
				["**A:** costs $x + y\n**B:** next.", ["A: costs $x + y", "B: next."]],
			] as const;

			for (const [source, expected] of cases) {
				const lines = new Markdown(source, 0, 0, defaultMarkdownTheme)
					.render(80)
					.map((line) => stripAnsi(line).trimEnd());
				assert.deepStrictEqual(lines, expected);
			}
		});

		it("preserves unsupported and incomplete LaTeX exactly", () => {
			const cases = [String.raw`Unknown $x + \unknown{y}$ after`, String.raw`Streaming $\mathbb{C}^3`];

			for (const source of cases) {
				const markdown = new Markdown(source, 0, 0, defaultMarkdownTheme);
				const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());
				assert.deepStrictEqual(lines, [source]);
			}
		});

		it("preserves incomplete backslash delimiters while streaming", () => {
			const inline = new Markdown(String.raw`Map \(\mathbb{C}^3`, 0, 0, defaultMarkdownTheme);
			assert.deepStrictEqual(
				inline.render(80).map((line) => stripAnsi(line).trimEnd()),
				[String.raw`Map \(\mathbb{C}^3`],
			);

			const display = new Markdown("\\[\nx^2", 0, 0, defaultMarkdownTheme);
			assert.deepStrictEqual(
				display.render(80).map((line) => stripAnsi(line).trimEnd()),
				["\\[", "x^2"],
			);
		});

		it("does not render LaTeX inside escaped delimiters or code fences", () => {
			const source = [String.raw`Escaped \$x-y\$.`, "", "```text", String.raw`$\mathbb{C}^3$`, "```"].join("\n");
			const markdown = new Markdown(source, 0, 0, defaultMarkdownTheme);
			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, ["Escaped $x-y$.", "", "```text", "  $\\mathbb{C}^3$", "```"]);
		});

		it("allows LaTeX rendering to be disabled", () => {
			const markdown = new Markdown(
				String.raw`$$
\widetilde Y_{sf}
=
(1-w_{sf})\mu_{sf}^{\mathrm{MAR}}
$$

Inline \(A_{sf}\)`,
				0,
				0,
				defaultMarkdownTheme,
				undefined,
				{
					renderLatex: false,
				},
			);

			assert.deepStrictEqual(
				markdown.render(80).map((line) => stripAnsi(line).trimEnd()),
				[
					"$$",
					String.raw`\widetilde Y_{sf}`,
					"=",
					String.raw`(1-w_{sf})\mu_{sf}^{\mathrm{MAR}}`,
					"$$",
					"",
					String.raw`Inline \(A_{sf}\)`,
				],
			);
		});

		// Regression test for https://github.com/earendil-works/pi/issues/11483
		it("falls back to raw source when display math is wider than the content width", () => {
			const source = [
				"\\[",
				String.raw`\frac{\partial^2 u}{\partial x^2} + \frac{\partial^2 u}{\partial y^2} = \sum_{i=1}^{n} \frac{1}{i^2} + \int_0^1 f(x)\,dx`,
				"\\]",
			].join("\n");
			const render = (width: number) =>
				new Markdown(source, 0, 0, defaultMarkdownTheme).render(width).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(render(40), [
				"∂² u   ∂² u   n   1   1",
				"──── + ──── = ∑   ── +∫ f(x) dx",
				"∂ x²   ∂ y²  i=1  i²  0",
			]);

			const narrow = render(30);
			assert.strictEqual(narrow[0], "\\[");
			assert.strictEqual(narrow[narrow.length - 1], "\\]");
			assert.ok(!narrow.some((line) => line.includes("─")));
			assert.ok(narrow.every((line) => line.length <= 30));
		});

		// Regression tests for https://github.com/earendil-works/pi/issues/11159
		describe("unclosed display math before tables (#11159)", () => {
			const table = ["| A | B |", "|---|---|", "| 1 | 2 |"];
			const renderedTable = ["┌───┬───┐", "│ A │ B │", "├───┼───┤", "│ 1 │ 2 │", "└───┴───┘"];
			const render = (source: string) =>
				new Markdown(source, 0, 0, defaultMarkdownTheme).render(80).map((line) => stripAnsi(line).trimEnd());

			it("renders a table after an orphan $$ opener", () => {
				const source = ["Intro", "", "$$", "", ...table, "", "After"].join("\n");
				assert.deepStrictEqual(render(source), ["Intro", "", "$$", "", ...renderedTable, "", "After"]);
			});

			it("renders a table after an orphan $$ opener with math-like content", () => {
				const source = ["$$", "x = 1", "", ...table].join("\n");
				assert.deepStrictEqual(render(source), ["$$", "x = 1", "", ...renderedTable]);
			});

			it("does not pair an unclosed $$ with a later $$ across a table", () => {
				const source = ["Intro", "", "$$", "x = 1", "", ...table, "", "$$", "y^2", "$$"].join("\n");
				assert.deepStrictEqual(render(source), ["Intro", "", "$$", "x = 1", "", ...renderedTable, "", "y²"]);
			});

			it("renders a single-column table with a pipe-free aligned delimiter after an orphan $$", () => {
				const source = ["$$", "", "| A |", ":---:", "| 1 |"].join("\n");
				assert.deepStrictEqual(render(source), ["$$", "", "┌───┐", "│ A │", "├───┤", "│ 1 │", "└───┘"]);
			});

			it("renders a table after an orphan \\[ opener", () => {
				const source = ["\\\\[", "x^2", "", ...table].join("\n");
				assert.deepStrictEqual(render(source), ["", "\\[", "x^2", "", ...renderedTable]);
			});

			it("does not pair an unclosed \\[ with a later \\[ across a table", () => {
				const source = ["\\\\[", "x = 1", "", ...table, "", "\\\\[", "y^2", "\\\\]"].join("\n");
				assert.deepStrictEqual(render(source), [
					"",
					"\\[",
					"x = 1",
					"",
					...renderedTable,
					"",
					"\\",
					"",
					"\\[",
					"y^2",
					"\\\\]",
				]);
			});

			it("renders a table with a pipe-free header after an orphan $$", () => {
				const source = ["$$", "x^2", "", "Value", "| --- |", "1"].join("\n");
				assert.deepStrictEqual(render(source), [
					"$$",
					"x^2",
					"",
					"┌───────┐",
					"│ Value │",
					"├───────┤",
					"│ 1     │",
					"└───────┘",
				]);
			});

			it("still renders closed multi-line display math followed by a table", () => {
				const source = ["$$", "a", "+ b", "$$", "", ...table].join("\n");
				assert.deepStrictEqual(render(source), ["a + b", "", ...renderedTable]);
			});
		});

		it("switches from raw to rendered math when a streamed delimiter closes", () => {
			const markdown = new Markdown(String.raw`Map $\mathbb{C}^3`, 0, 0, defaultMarkdownTheme);
			assert.deepStrictEqual(
				markdown.render(80).map((line) => stripAnsi(line).trimEnd()),
				[String.raw`Map $\mathbb{C}^3`],
			);

			markdown.setText(String.raw`Map $\mathbb{C}^3$`);

			assert.deepStrictEqual(
				markdown.render(80).map((line) => stripAnsi(line).trimEnd()),
				["Map ℂ³"],
			);
		});
	});

	describe("Backslash escapes", () => {
		it("should normalize escaped punctuation by default", () => {
			const markdown = new Markdown(String.raw`"\"`, 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, [`""`]);
		});

		it("should preserve source backslash escapes when configured", () => {
			const markdown = new Markdown(String.raw`"\"`, 0, 0, defaultMarkdownTheme, undefined, {
				preserveBackslashEscapes: true,
			});

			const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

			assert.deepStrictEqual(lines, [String.raw`"\"`]);
		});
	});

	// Marked #4141: decoding these references makes the terminal interpret them instead of displaying them.
	it("renders numeric character references as literal text", () => {
		const markdown = new Markdown("Literal &#27; and **&#x1b; and &#65;**.", 0, 0, defaultMarkdownTheme);

		assert.deepStrictEqual(
			markdown.render(80).map((line) => stripAnsi(line).trimEnd()),
			["Literal &#27; and &#x1b; and &#65;."],
		);
	});

	describe("Pre-styled text (thinking traces)", () => {
		it("should preserve gray italic styling after inline code", () => {
			// This replicates how thinking content is rendered in assistant-message.ts
			const markdown = new Markdown(
				"This is thinking with `inline code` and more text after",
				1,
				0,
				defaultMarkdownTheme,
				{
					color: (text) => chalk.gray(text),
					italic: true,
				},
			);

			const lines = markdown.render(80);
			const joinedOutput = lines.join("\n");

			// Should contain the inline code block
			assert.ok(joinedOutput.includes("inline code"));

			// The output should have ANSI codes for gray (90) and italic (3)
			assert.ok(joinedOutput.includes("\x1b[90m"), "Should have gray color code");
			assert.ok(joinedOutput.includes("\x1b[3m"), "Should have italic code");

			// Verify that inline code is styled (theme uses yellow)
			const hasCodeColor = joinedOutput.includes("\x1b[33m");
			assert.ok(hasCodeColor, "Should style inline code");
		});

		it("should preserve gray italic styling after bold text", () => {
			const markdown = new Markdown(
				"This is thinking with **bold text** and more after",
				1,
				0,
				defaultMarkdownTheme,
				{
					color: (text) => chalk.gray(text),
					italic: true,
				},
			);

			const lines = markdown.render(80);
			const joinedOutput = lines.join("\n");

			// Should contain bold text
			assert.ok(joinedOutput.includes("bold text"));

			// The output should have ANSI codes for gray (90) and italic (3)
			assert.ok(joinedOutput.includes("\x1b[90m"), "Should have gray color code");
			assert.ok(joinedOutput.includes("\x1b[3m"), "Should have italic code");

			// Should have bold codes (1 or 22 for bold on/off)
			assert.ok(joinedOutput.includes("\x1b[1m"), "Should have bold code");
		});

		it("should not leak styles into following lines when rendered in TUI", async () => {
			class MarkdownWithInput implements Component {
				public markdownLineCount = 0;
				private readonly markdown: Markdown;

				constructor(markdown: Markdown) {
					this.markdown = markdown;
				}

				render(width: number): string[] {
					const lines = this.markdown.render(width);
					this.markdownLineCount = lines.length;
					return [...lines, "INPUT"];
				}

				invalidate(): void {
					this.markdown.invalidate();
				}
			}

			const markdown = new Markdown("This is thinking with `inline code`", 1, 0, defaultMarkdownTheme, {
				color: (text) => chalk.gray(text),
				italic: true,
			});

			const terminal = new VirtualTerminal(80, 6);
			const tui = new TuiMainScreen(terminal);
			const component = new MarkdownWithInput(markdown);
			tui.addChild(component);
			tui.start();
			await terminal.waitForRender(tui);

			assert.ok(component.markdownLineCount > 0);
			const inputRow = component.markdownLineCount;
			assert.strictEqual(getCell(terminal, inputRow, 0).isItalic(), 0);
			tui.stop();
		});
	});

	describe("Spacing after code blocks", () => {
		it("keeps a single blank code row before the closing fence with or without highlighting", () => {
			const highlightCode = (code: string) => code.split("\n");
			for (const theme of [defaultMarkdownTheme, { ...defaultMarkdownTheme, highlightCode }]) {
				const markdown = new Markdown("```js\nconst n = 1;\n\n```", 0, 0, theme);

				assert.deepStrictEqual(
					markdown.render(80).map((line) => stripAnsi(line).trimEnd()),
					["```js", "  const n = 1;", "", "```"],
				);
			}
		});

		it("should have only one blank line between code block and following paragraph", () => {
			const markdown = new Markdown(
				`hello world

\`\`\`js
const hello = "world";
\`\`\`

again, hello world`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			const closingBackticksIndex = plainLines.indexOf("```");
			assert.ok(closingBackticksIndex !== -1, "Should have closing backticks");

			const afterBackticks = plainLines.slice(closingBackticksIndex + 1);
			const emptyLineCount = afterBackticks.findIndex((line) => line !== "");

			assert.strictEqual(
				emptyLineCount,
				1,
				`Expected 1 empty line after code block, but found ${emptyLineCount}. Lines after backticks: ${JSON.stringify(afterBackticks.slice(0, 5))}`,
			);
		});

		it("should normalize paragraph and code block spacing to one blank line", () => {
			const cases = [
				`hello this is text
\`\`\`
code block
\`\`\`
more text`,
				`hello this is text

\`\`\`
code block
\`\`\`

more text`,
			];
			const expectedLines = ["hello this is text", "", "```", "  code block", "```", "", "more text"];

			for (const text of cases) {
				const markdown = new Markdown(text, 0, 0, defaultMarkdownTheme);
				const lines = markdown.render(80);
				const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

				assert.deepStrictEqual(
					plainLines,
					expectedLines,
					`Unexpected spacing for markdown: ${JSON.stringify(text)}`,
				);
			}
		});

		it("should not add a trailing blank line when code block is the last rendered block", () => {
			const cases = ["```js\nconst hello = 'world';\n```", "hello world\n\n```js\nconst hello = 'world';\n```"];

			for (const text of cases) {
				const markdown = new Markdown(text, 0, 0, defaultMarkdownTheme);
				const lines = markdown.render(80);
				const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

				assert.notStrictEqual(
					plainLines.at(-1),
					"",
					`Expected code block to end without a blank line: ${JSON.stringify(plainLines)}`,
				);
			}
		});
	});

	describe("Spacing after dividers", () => {
		it("should have only one blank line between divider and following paragraph", () => {
			const markdown = new Markdown(
				`hello world

---

again, hello world`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			const dividerIndex = plainLines.findIndex((line) => line.includes("─"));
			assert.ok(dividerIndex !== -1, "Should have divider");

			const afterDivider = plainLines.slice(dividerIndex + 1);
			const emptyLineCount = afterDivider.findIndex((line) => line !== "");

			assert.strictEqual(
				emptyLineCount,
				1,
				`Expected 1 empty line after divider, but found ${emptyLineCount}. Lines after divider: ${JSON.stringify(afterDivider.slice(0, 5))}`,
			);
		});

		it("should not add a trailing blank line when divider is the last rendered block", () => {
			const markdown = new Markdown("---", 0, 0, defaultMarkdownTheme);
			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			assert.notStrictEqual(
				plainLines.at(-1),
				"",
				`Expected divider to end without a blank line: ${JSON.stringify(plainLines)}`,
			);
		});
	});

	describe("Spacing after headings", () => {
		it("should have only one blank line between heading and following paragraph", () => {
			const markdown = new Markdown(
				`# Hello

This is a paragraph`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			const headingIndex = plainLines.findIndex((line) => line.includes("Hello"));
			assert.ok(headingIndex !== -1, "Should have heading");

			const afterHeading = plainLines.slice(headingIndex + 1);
			const emptyLineCount = afterHeading.findIndex((line) => line !== "");

			assert.strictEqual(
				emptyLineCount,
				1,
				`Expected 1 empty line after heading, but found ${emptyLineCount}. Lines after heading: ${JSON.stringify(afterHeading.slice(0, 5))}`,
			);
		});

		it("should not add a trailing blank line when heading is the last rendered block", () => {
			const markdown = new Markdown("# Hello", 0, 0, defaultMarkdownTheme);
			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			assert.notStrictEqual(
				plainLines.at(-1),
				"",
				`Expected heading to end without a blank line: ${JSON.stringify(plainLines)}`,
			);
		});
	});

	describe("Setext headings", () => {
		it("renders setext headings and leaves single-line underline text as a paragraph", () => {
			const cases = [
				{ source: "Title\n=====", expected: ["Title"], underline: true },
				{ source: "Subtitle\n---", expected: ["Subtitle"], underline: false },
				{ source: "Line one\nline two\n===", expected: ["Line one", "line two"], underline: true },
				{ source: "Title\n=====\n\nbody", expected: ["Title", "", "body"], underline: true },
				{ source: "Title =====", expected: ["Title ====="], underline: false },
			];

			for (const { source, expected, underline } of cases) {
				const lines = new Markdown(source, 0, 0, defaultMarkdownTheme).render(80);
				assert.deepStrictEqual(
					lines.map((line) => stripAnsi(line).trimEnd()),
					expected,
					JSON.stringify(source),
				);
				assert.strictEqual(lines[0]?.includes("\x1b[4m"), underline, JSON.stringify(source));
			}
		});

		it("renders a newline-free 20M-unit Unicode line completely, in order and within width", () => {
			const length = 20_000_000;
			const start = "PCM40-START ";
			const end = " PCM40-END";
			const parts = [start];
			let size = start.length;
			for (let i = 0; ; i++) {
				// Numbered words make any dropped, repeated or reordered row detectable.
				const word = `t${i} naïve café 🙂 `;
				if (size + word.length > length - end.length) {
					break;
				}
				parts.push(word);
				size += word.length;
			}
			parts.push("z".repeat(length - end.length - size), end);
			const source = parts.join("");
			assert.strictEqual(source.length, length);

			// The fixture alphabet is printable ASCII, the one-cell "ï" and "é", and the two-cell "🙂".
			const cellWidth = (row: string): number => {
				let width = 0;
				for (const char of row) {
					if (char === "🙂") {
						width += 2;
					} else if (char === "ï" || char === "é" || (char >= " " && char <= "~")) {
						width += 1;
					} else {
						assert.fail(`Unexpected character ${JSON.stringify(char)} in ${JSON.stringify(row)}`);
					}
				}
				return width;
			};

			const lines = new Markdown(source, 1, 0, defaultMarkdownTheme).render(100).map(stripAnsi);

			const wrongWidthRow = lines.findIndex((line) => cellWidth(line) !== 100);
			assert.strictEqual(wrongWidthRow, -1, `Row ${wrongWidthRow}: ${JSON.stringify(lines[wrongWidthRow])}`);
			const rendered = lines.map((line) => line.trim()).join(" ");
			if (rendered !== source) {
				let index = 0;
				while (rendered[index] === source[index]) {
					index++;
				}
				assert.fail(
					`Rendered text diverges at ${index}: ${JSON.stringify(rendered.slice(Math.max(0, index - 40), index + 40))} != ${JSON.stringify(source.slice(Math.max(0, index - 40), index + 40))}`,
				);
			}
		});
	});

	describe("Spacing after blockquotes", () => {
		it("should have only one blank line between blockquote and following paragraph", () => {
			const markdown = new Markdown(
				`hello world

> This is a quote

again, hello world`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			const quoteIndex = plainLines.findIndex((line) => line.includes("This is a quote"));
			assert.ok(quoteIndex !== -1, "Should have blockquote");

			const afterQuote = plainLines.slice(quoteIndex + 1);
			const emptyLineCount = afterQuote.findIndex((line) => line !== "");

			assert.strictEqual(
				emptyLineCount,
				1,
				`Expected 1 empty line after blockquote, but found ${emptyLineCount}. Lines after quote: ${JSON.stringify(afterQuote.slice(0, 5))}`,
			);
		});

		it("should not add a trailing blank line when blockquote is the last rendered block", () => {
			const markdown = new Markdown("> This is a quote", 0, 0, defaultMarkdownTheme);
			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			assert.notStrictEqual(
				plainLines.at(-1),
				"",
				`Expected blockquote to end without a blank line: ${JSON.stringify(plainLines)}`,
			);
		});
	});

	describe("Deeply nested blockquotes", () => {
		// Regression test for https://github.com/earendil-works/pi/issues/11272
		it("should render quotes nested deeper than the width allows without exploding", () => {
			const markdown = new Markdown(`${">".repeat(60)}x`, 1, 0, defaultMarkdownTheme);
			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			assert.strictEqual(plainLines.length, 1, `Expected a single line: ${JSON.stringify(plainLines)}`);
			assert.ok(plainLines[0].endsWith("x"), `Expected content to be kept: ${JSON.stringify(plainLines)}`);
		});
	});

	describe("Blockquotes with multiline content", () => {
		it("should apply consistent styling to all lines in lazy continuation blockquote", () => {
			// Markdown "lazy continuation" - second line without > is still part of the quote
			const markdown = new Markdown(
				`>Foo
bar`,
				0,
				0,
				defaultMarkdownTheme,
				{
					color: (text) => chalk.magenta(text), // This should NOT be applied to blockquotes
				},
			);

			const lines = markdown.render(80);

			// Both lines should have the quote border
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const quotedLines = plainLines.filter((line) => line.startsWith("│ "));
			assert.strictEqual(quotedLines.length, 2, `Expected 2 quoted lines, got: ${JSON.stringify(plainLines)}`);

			// Both lines should have italic (from theme.quote styling)
			const fooLine = lines.find((line) => line.includes("Foo"));
			const barLine = lines.find((line) => line.includes("bar"));
			assert.ok(fooLine, "Should have Foo line");
			assert.ok(barLine, "Should have bar line");

			// Check that both have italic (\x1b[3m) - blockquotes use theme styling, not default message color
			assert.ok(fooLine?.includes("\x1b[3m"), `Foo line should have italic: ${fooLine}`);
			assert.ok(barLine?.includes("\x1b[3m"), `bar line should have italic: ${barLine}`);

			// Blockquotes should NOT have the default message color (magenta)
			assert.ok(!fooLine?.includes("\x1b[35m"), `Foo line should NOT have magenta color: ${fooLine}`);
			assert.ok(!barLine?.includes("\x1b[35m"), `bar line should NOT have magenta color: ${barLine}`);
		});

		// Regression test for https://github.com/earendil-works/pi/issues/12663
		it("should not apply the default message color to HTML and LaTeX blocks inside blockquotes", () => {
			const markdown = new Markdown(
				"> <div>html</div>\n\n> $$\n> latex\n> $$",
				0,
				0,
				defaultMarkdownTheme,
				{ color: (text) => chalk.magenta(text) },
				{ renderLatex: false },
			);

			const lines = markdown.render(80);
			for (const word of ["html", "latex"]) {
				const line = lines.find((candidate) => candidate.includes(word));
				assert.ok(line, `Missing ${word} line: ${JSON.stringify(lines)}`);
				assert.ok(line.includes("\x1b[3m"), `${word} line should have the quote italic: ${line}`);
				assert.ok(!line.includes("\x1b[35m"), `${word} line should NOT have magenta color: ${line}`);
			}
		});

		it("should apply consistent styling to explicit multiline blockquote", () => {
			const markdown = new Markdown(
				`>Foo
>bar`,
				0,
				0,
				defaultMarkdownTheme,
				{
					color: (text) => chalk.cyan(text), // This should NOT be applied to blockquotes
				},
			);

			const lines = markdown.render(80);

			// Both lines should have the quote border
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const quotedLines = plainLines.filter((line) => line.startsWith("│ "));
			assert.strictEqual(quotedLines.length, 2, `Expected 2 quoted lines, got: ${JSON.stringify(plainLines)}`);

			// Both lines should have italic (from theme.quote styling)
			const fooLine = lines.find((line) => line.includes("Foo"));
			const barLine = lines.find((line) => line.includes("bar"));
			assert.ok(fooLine?.includes("\x1b[3m"), `Foo line should have italic: ${fooLine}`);
			assert.ok(barLine?.includes("\x1b[3m"), `bar line should have italic: ${barLine}`);

			// Blockquotes should NOT have the default message color (cyan)
			assert.ok(!fooLine?.includes("\x1b[36m"), `Foo line should NOT have cyan color: ${fooLine}`);
			assert.ok(!barLine?.includes("\x1b[36m"), `bar line should NOT have cyan color: ${barLine}`);
		});

		it("should render list content inside blockquotes", () => {
			const markdown = new Markdown(
				`> 1. bla bla
> - nested bullet`,
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const quotedLines = plainLines.filter((line) => line.startsWith("│ "));

			assert.ok(
				quotedLines.some((line) => line.includes("1. bla bla")),
				`Missing ordered list item: ${JSON.stringify(quotedLines)}`,
			);
			assert.ok(
				quotedLines.some((line) => line.includes("- nested bullet")),
				`Missing unordered list item: ${JSON.stringify(quotedLines)}`,
			);
		});

		it("should wrap long blockquote lines and add border to each wrapped line", () => {
			const longText = "This is a very long blockquote line that should wrap to multiple lines when rendered";
			const markdown = new Markdown(`> ${longText}`, 0, 0, defaultMarkdownTheme);

			// Render at narrow width to force wrapping
			const lines = markdown.render(30);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			// Filter to non-empty lines (exclude trailing blank line after blockquote)
			const contentLines = plainLines.filter((line) => line.length > 0);

			// Should have multiple lines due to wrapping
			assert.ok(contentLines.length > 1, `Expected multiple wrapped lines, got: ${JSON.stringify(contentLines)}`);

			// Every content line should start with the quote border
			for (const line of contentLines) {
				assert.ok(line.startsWith("│ "), `Wrapped line should have quote border: "${line}"`);
			}

			// All content should be preserved
			const allText = contentLines.join(" ");
			assert.ok(allText.includes("very long"), "Should preserve 'very long'");
			assert.ok(allText.includes("blockquote"), "Should preserve 'blockquote'");
			assert.ok(allText.includes("multiple"), "Should preserve 'multiple'");
		});

		it("should properly indent wrapped blockquote lines with styling", () => {
			const markdown = new Markdown(
				"> This is styled text that is long enough to wrap",
				0,
				0,
				defaultMarkdownTheme,
				{
					color: (text) => chalk.yellow(text), // This should NOT be applied to blockquotes
					italic: true,
				},
			);

			const lines = markdown.render(25);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

			// Filter to non-empty lines
			const contentLines = plainLines.filter((line) => line.length > 0);

			// All lines should have the quote border
			for (const line of contentLines) {
				assert.ok(line.startsWith("│ "), `Line should have quote border: "${line}"`);
			}

			// Check that italic is applied (from theme.quote)
			const allOutput = lines.join("\n");
			assert.ok(allOutput.includes("\x1b[3m"), "Should have italic");

			// Blockquotes should NOT have the default message color (yellow)
			assert.ok(!allOutput.includes("\x1b[33m"), "Should NOT have yellow color from default style");
		});

		it("should render inline formatting inside blockquotes and reapply quote styling after", () => {
			const markdown = new Markdown("> Quote with **bold** and `code`", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

			// Should have the quote border
			assert.ok(
				plainLines.some((line) => line.startsWith("│ ")),
				"Should have quote border",
			);

			// Content should be preserved
			const allPlain = plainLines.join(" ");
			assert.ok(allPlain.includes("Quote with"), "Should preserve 'Quote with'");
			assert.ok(allPlain.includes("bold"), "Should preserve 'bold'");
			assert.ok(allPlain.includes("code"), "Should preserve 'code'");

			const allOutput = lines.join("\n");

			// Should have bold styling (\x1b[1m)
			assert.ok(allOutput.includes("\x1b[1m"), "Should have bold styling");

			// Should have code styling (yellow = \x1b[33m from defaultMarkdownTheme)
			assert.ok(allOutput.includes("\x1b[33m"), "Should have code styling (yellow)");

			// Should have italic from quote styling (\x1b[3m)
			assert.ok(allOutput.includes("\x1b[3m"), "Should have italic from quote styling");
		});
	});

	describe("Heading with inline code", () => {
		it("should preserve heading styling after inline code", () => {
			const markdown = new Markdown("### Why `sourceInfo` should not be optional", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joinedOutput = lines.join("\n");

			// The heading theme is bold+cyan. After the yellow inline code, the heading
			// styling (bold+cyan) must be restored so subsequent text is styled correctly.
			// bold = \x1b[1m, cyan = \x1b[36m, yellow = \x1b[33m
			assert.ok(joinedOutput.includes("\x1b[33m"), "Should have yellow for inline code");

			// Find the position of "should not be optional" in the raw output.
			// It must be preceded by heading style codes (bold+cyan), not appear unstyled.
			const afterCodeIndex = joinedOutput.indexOf("should not be optional");
			assert.ok(afterCodeIndex > 0, "Should contain text after inline code");

			// Look at the ANSI codes between the code span end and "should not be optional".
			// There should be bold (\x1b[1m) and cyan (\x1b[36m) re-applied.
			const precedingChunk = joinedOutput.slice(Math.max(0, afterCodeIndex - 40), afterCodeIndex);
			assert.ok(
				precedingChunk.includes("\x1b[1m"),
				`Should re-apply bold before text after code: ${precedingChunk}`,
			);
			assert.ok(
				precedingChunk.includes("\x1b[36m"),
				`Should re-apply cyan before text after code: ${precedingChunk}`,
			);
		});

		it("should preserve heading styling after inline code for h1", () => {
			const markdown = new Markdown("# Title with `code` inside", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joinedOutput = lines.join("\n");

			const afterCodeIndex = joinedOutput.indexOf("inside");
			assert.ok(afterCodeIndex > 0, "Should contain text after inline code");

			const precedingChunk = joinedOutput.slice(Math.max(0, afterCodeIndex - 40), afterCodeIndex);
			// H1 uses heading + bold + underline
			assert.ok(precedingChunk.includes("\x1b[1m"), `Should re-apply bold for h1: ${precedingChunk}`);
			assert.ok(precedingChunk.includes("\x1b[36m"), `Should re-apply cyan for h1: ${precedingChunk}`);
			assert.ok(precedingChunk.includes("\x1b[4m"), `Should re-apply underline for h1: ${precedingChunk}`);
		});

		it("should not leak h1 underline into padding when inline code is the last token", async () => {
			const markdown = new Markdown("# Important distinction from `open()`", 0, 0, defaultMarkdownTheme);
			const terminal = new VirtualTerminal(80, 4);
			const tui = new TuiMainScreen(terminal);
			tui.addChild(markdown);
			tui.start();
			await terminal.waitForRender(tui);

			const renderedLine = markdown.render(80)[0];
			assert.ok(renderedLine, "Should render heading line");
			const contentWidth = renderedLine.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().length;
			assert.ok(contentWidth > 0, "Should have visible heading content");

			for (let col = contentWidth; col < 80; col++) {
				assert.strictEqual(
					getCell(terminal, 0, col).isUnderline(),
					0,
					`Expected no underline in padding at col ${col}`,
				);
			}

			tui.stop();
		});

		it("should preserve heading styling after bold text", () => {
			const markdown = new Markdown("## Heading with **bold** and more", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joinedOutput = lines.join("\n");

			const afterBoldIndex = joinedOutput.indexOf("and more");
			assert.ok(afterBoldIndex > 0, "Should contain text after bold");

			const precedingChunk = joinedOutput.slice(Math.max(0, afterBoldIndex - 40), afterBoldIndex);
			assert.ok(precedingChunk.includes("\x1b[1m"), `Should re-apply bold for h2: ${precedingChunk}`);
			assert.ok(precedingChunk.includes("\x1b[36m"), `Should re-apply cyan for h2: ${precedingChunk}`);
		});
	});

	describe("Strikethrough syntax", () => {
		it("should render ~~text~~ as strikethrough", () => {
			const markdown = new Markdown("Use ~~strikethrough~~ here", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joinedOutput = lines.join("\n");
			const joinedPlain = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")).join(" ");

			assert.ok(joinedOutput.includes("\x1b[9m"), "Should apply strikethrough styling");
			assert.ok(joinedPlain.includes("strikethrough"), "Should include struck text content");
			assert.ok(!joinedPlain.includes("~~strikethrough~~"), "Should not render delimiters as text");
		});

		it("should keep ~text~ as plain text", () => {
			const markdown = new Markdown("Use ~strikethrough~ literally", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joinedOutput = lines.join("\n");
			const joinedPlain = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")).join(" ");

			assert.ok(joinedPlain.includes("~strikethrough~"), "Single-tilde delimiters should remain visible");
			assert.ok(!joinedOutput.includes("\x1b[9m"), "Single-tilde text should not use strikethrough styling");
		});
	});

	// #10925
	describe("styled words at the wrap boundary", () => {
		it("should not start the next line with a space or carry styles into padding", () => {
			const markdown = new Markdown("aaaa **bold** next ~~strk~~ more words", 1, 0, defaultMarkdownTheme, {
				bgColor: (text) => `\x1b[44m${text}\x1b[49m`,
			});

			assert.deepStrictEqual(markdown.render(11), [
				"\x1b[44m aaaa \x1b[1mbold\x1b[22m \x1b[49m",
				"\x1b[44m next \x1b[9mstrk\x1b[29m \x1b[49m",
				"\x1b[44m more      \x1b[49m",
				"\x1b[44m words     \x1b[49m",
			]);
		});
	});

	// #10154
	describe("CJK emphasis", () => {
		const tagTheme: MarkdownTheme = {
			...defaultMarkdownTheme,
			bold: (text) => `<b>${text}</b>`,
			italic: (text) => `<i>${text}</i>`,
		};
		const render = (text: string) => new Markdown(text, 0, 0, tagTheme).render(80).map((line) => line.trimEnd());

		it("renders emphasis delimited next to CJK punctuation", () => {
			assert.deepStrictEqual(render("**这是测试。**后面"), ["<b>这是测试。</b>后面"]);
			assert.deepStrictEqual(render("**一句话说清：**一台机器"), ["<b>一句话说清：</b>一台机器"]);
			assert.deepStrictEqual(render("**要点到此为止。**20 小时"), ["<b>要点到此为止。</b>20 小时"]);
			assert.deepStrictEqual(render("字**「引用」**字"), ["字<b>「引用」</b>字"]);
			assert.deepStrictEqual(render("*斜体。*后面"), ["<i>斜体。</i>后面"]);
		});

		it("keeps CommonMark flanking rules for non-CJK text", () => {
			assert.deepStrictEqual(render("**end.**Then next"), ["**end.**Then next"]);
		});
	});

	describe("Links", () => {
		afterEach(() => {
			resetCapabilitiesCache();
		});

		it("preserves plain and styled text bytes when no path or URL can match", () => {
			const markdown = "# 日本語\n\n**plain** and *styled*, with ~~text~~ and an `@` sign.";
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			const plain = new Markdown(markdown, 1, 0, defaultMarkdownTheme).render(23);
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			assert.deepStrictEqual(new Markdown(markdown, 1, 0, defaultMarkdownTheme).render(23), plain);
		});

		it("limits a multiline label's clickable area to the label on each row", () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const lines = new Markdown("[label\nnext](https://x.io)", 2, 0, defaultMarkdownTheme).render(20);
			assert.strictEqual(lines.length, 2);
			for (const [row, label] of ["label", "next"].entries()) {
				for (let col = 0; col < 20; col++) {
					const target = col >= 2 && col < 2 + label.length ? "https://x.io" : undefined;
					assert.strictEqual(getOsc8LinkAtColumn(lines[row], col), target, `row ${row}, col ${col}`);
				}
			}
		});

		it("links literal local file URIs without changing labels or double-encoding paths", () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			for (const uri of ["file:///tmp/a%20b.png", "file://localhost/tmp/a%20b.png"]) {
				for (const source of [uri, `\`${uri}\``, `<${uri}>`, `[${uri}](${uri})`]) {
					const [line] = new Markdown(source, 0, 0, defaultMarkdownTheme).render(80);
					assert.strictEqual(stripAnsi(line).trim(), `\x1b]8;;file:///tmp/a%20b.png\x1b\\${uri}\x1b]8;;\x1b\\`);
				}
			}
		});

		it("does not link remote or qualified file URIs or path suffixes of other schemes", () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			for (const uri of [
				"file://server/tmp/report.html",
				"file:///tmp/report.html?",
				"file:///tmp/report.html?download=1",
				"file://localhost/tmp/report.html#section",
				"ssh://host/a/b",
				"s3://bucket/key",
			]) {
				for (const source of [uri, `\`${uri}\``, `<${uri}>`, `\`\`\`\n${uri}\n\`\`\``]) {
					const lines = new Markdown(source, 0, 0, defaultMarkdownTheme).render(80);
					assert.ok(!lines.join("").includes("\x1b]8;"), source);
				}
			}
		});

		const splitColors = (code: string) =>
			code.split("\n").map((line) => `\x1b[31m${line.replaceAll("/", "/\x1b[0m\x1b[34m")}\x1b[39m`);

		for (const highlightCode of [undefined, splitColors]) {
			const theme = { ...defaultMarkdownTheme, highlightCode, codeBlockIndent: "" };
			const kind = highlightCode ? "highlighted" : "plain";
			it(`links existing paths and URLs in ${kind} code without changing styling or linking delimiters`, () => {
				setCapabilities({ images: null, trueColor: true, hyperlinks: true });
				const dir = mkdtempSync(join(tmpdir(), "pi-md-code-"));
				const homeDir = mkdtempSync(join(homedir(), ".pi-md-code-"));
				try {
					const png = join(dir, "image.png");
					const html = join(dir, "report.html");
					const subdir = `${join(dir, "logs")}/`;
					const homeApp = join(homeDir, "app.ts");
					writeFileSync(png, "");
					writeFileSync(html, "");
					mkdirSync(subdir);
					writeFileSync(homeApp, "");
					const tildePath = `~/${basename(homeDir)}/app.ts:12:3`;
					const paths = [
						[png, pathToFileURL(png).href],
						[html, pathToFileURL(html).href],
						[subdir, pathToFileURL(subdir).href],
						[tildePath, pathToFileURL(homeApp).href],
						["https://x.io/a?x=2", "https://x.io/a?x=2"],
						["file:///tmp/file.png", "file:///tmp/file.png"],
						["file://localhost/tmp/b", "file:///tmp/b"],
					];
					const code = paths.map(([path]) => `open \`${path}\` and "${path}"`).join("\n");
					const lines = new Markdown(`\`\`\`js\n${code}\n\`\`\``, 0, 0, theme).render(200).slice(1, -1);
					const styled = highlightCode ? highlightCode(code) : code.split("\n").map(theme.codeBlock);
					assert.deepStrictEqual(
						lines.map((line) => line.trimEnd().replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")),
						styled,
					);
					for (const [index, [path, url]] of paths.entries()) {
						const linked = `\x1b]8;;${url}\x1b\\${path}\x1b]8;;\x1b\\`;
						assert.strictEqual(stripAnsi(lines[index]).trimEnd(), `open \`${linked}\` and "${linked}"`);
					}
				} finally {
					rmSync(dir, { recursive: true, force: true });
					rmSync(homeDir, { recursive: true, force: true });
				}
			});

			it(`links every wrapped row in ${kind} code to the full path and copies the original source`, () => {
				setCapabilities({ images: null, trueColor: true, hyperlinks: true });
				const dir = mkdtempSync(join(tmpdir(), "pi-md-wrap-"));
				try {
					const nested = join(dir, "long-directory-name");
					mkdirSync(nested);
					const path = join(nested, "report-for-today.html");
					writeFileSync(path, "");
					const source = `\`\`\`sh\n${path}\nopen\t~/notes/a.md\n\`\`\``;
					const markdown = new Markdown(source, 1, 0, theme);
					const lines = renderForSelectionReader(() => markdown.render(18));
					const expectedRows = Math.ceil(path.length / 16);
					const rows = lines.slice(1, 1 + expectedRows);
					assert.strictEqual(rows.map((line) => stripTerminalSequences(line).trim()).join(""), path);
					for (const row of rows) {
						assert.strictEqual(getOsc8LinkAtColumn(row, 1), pathToFileURL(path).href);
						assert.strictEqual(getOsc8LinkAtColumn(row, 17), undefined);
					}
					const selection = lines.map((_, row) => ({ row, start: 0, end: 18 }));
					assert.strictEqual(copySelectionSource(lines, selection.slice(1, 1 + expectedRows)), path);
					assert.strictEqual(copySelectionSource(lines, selection), source);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			});
		}

		it("keeps existing code links intact, including partial overlaps, and links adjacent existing paths", () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const dir = mkdtempSync(join(tmpdir(), "pi-md-existing-"));
			try {
				const three = join(dir, "three.ts");
				writeFileSync(three, "");
				const open = "\x1b]8;id=code;https://x.io\x07";
				const close = "\x1b]8;;\x07";
				const styled = `${open}/tmp/one${close} /tmp/${open}two${close}.ts ${three}`;
				const theme = { ...defaultMarkdownTheme, highlightCode: () => [styled] };
				const line = new Markdown(`\`\`\`ts\n/tmp/one /tmp/two.ts ${three}\n\`\`\``, 0, 0, theme).render(160)[1];
				const expected = styled.replace(three, `\x1b]8;;${pathToFileURL(three).href}\x1b\\${three}\x1b]8;;\x1b\\`);
				assert.strictEqual(line.trim(), expected);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("memoizes code-block path existence across append-only streams and clears on replacement or invalidate", () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const dir = mkdtempSync(join(tmpdir(), "pi-md-stream-"));
			try {
				const file = join(dir, "later.png");
				const markdown = new Markdown(`\`\`\`sh\n${file}`, 0, 0, defaultMarkdownTheme);
				assert.ok(!markdown.render(120).join("").includes("\x1b]8;"));

				// Creating the file mid-stream does not re-probe the cached miss on an append-only update.
				writeFileSync(file, "");
				markdown.setText(`\`\`\`sh\n${file}\nmore\n\`\`\``);
				assert.ok(!markdown.render(120).join("").includes("\x1b]8;"));

				// invalidate() clears the existence cache and re-probes.
				markdown.invalidate();
				assert.strictEqual(getOsc8LinkAtColumn(markdown.render(120)[1], 2), pathToFileURL(file).href);

				// Non-append replacement also clears the existence cache.
				rmSync(file);
				markdown.setText(`\`\`\`sh\n${file}\n\`\`\``);
				assert.ok(!markdown.render(120).join("").includes("\x1b]8;"));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("leaves routes, imports, regexes, slash commands, relative paths, and oversized URLs plain in code", () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const code = [
				`fetch("/api/v1/users")`,
				`app.get('/api/v1/users', handler)`,
				`import x from "/src/lib/util"`,
				`<a href="/docs/getting-started">`,
				`GET /api/v1/users HTTP/1.1`,
				`const re = /^\\/api\\/v1\\/users$/;`,
				`if (/foo\\/bar/.test(x)) {}`,
				`str.replace(/\\/+$/, "")`,
				`const g = /\\w+\\/\\w+/g;`,
				`/model src/foo.ts`,
				`const pattern = /foo/;`,
				`/foo/.test(x);`,
				`https://x.io/${"a".repeat(20_000)}`,
			].join("\n");
			const lines = new Markdown(`\`\`\`js\n${code}\n\`\`\``, 0, 0, defaultMarkdownTheme).render(120);
			assert.ok(!lines.join("").includes("\x1b]8;"));
		});

		it("should stop bare URLs at CJK punctuation and preserve the following text", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			for (const punctuation of "。，；：！？、“”‘’（）【】《》「」『』…—·・〈〉［］｛｝．｡｢｣､･") {
				for (const url of ["https://example.com", "https://example.com/中文?q=搜索#片段", "www.example.com"]) {
					const source = `${url}${punctuation}后面的中文`;
					const output = new Markdown(source, 0, 0, defaultMarkdownTheme).render(160).join("");
					const href = url.startsWith("www.") ? `http://${url}` : url;
					assert.ok(output.includes(`\x1b]8;;${href}\x1b\\`), source);
					assert.ok(stripAnsi(output).includes(`\x1b]8;;\x1b\\${punctuation}后面的中文`), source);
					assert.strictEqual(stripAnsi(output.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")).trimEnd(), source);
				}
			}
		});

		it("should preserve Chinese characters without punctuation in bare URLs", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			for (const url of [
				"https://example.com紧接着中文",
				"https://example.com/中文?q=搜索#片段",
				"https://example.com/テストー한글",
			]) {
				const output = new Markdown(url, 0, 0, defaultMarkdownTheme).render(160).join("");
				assert.ok(output.includes(`\x1b]8;;${url}\x1b\\`));
			}
		});

		it("should preserve CJK punctuation in explicit links and angle autolinks", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const url = "https://example.com/中文，路径·テスト・한글…—。";
			for (const source of [`[文档](${url})`, `<${url}>`]) {
				const output = new Markdown(source, 0, 0, defaultMarkdownTheme).render(160).join("");
				assert.ok(output.includes(`\x1b]8;;${url}\x1b\\`), source);
			}
		});

		it("should preserve English punctuation trimming before Chinese punctuation", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const source = "https://example.com.，后面的中文";
			const output = new Markdown(source, 0, 0, defaultMarkdownTheme).render(160).join("");
			assert.ok(output.includes("\x1b]8;;https://example.com\x1b\\"));
			assert.ok(stripAnsi(output).includes("\x1b]8;;\x1b\\.，后面的中文"));
		});

		it("should not hyperlink a bare URL that runs into a very long line", () => {
			// A bare URL ends only at whitespace, so it can swallow a long base64 line. Wrapping re-opens
			// a hyperlink on every line with the full URL, which made the output quadratic in its length.
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const url = `https://example.com/path,data:${"x".repeat(20_000)}`;
			const output = new Markdown(url, 0, 0, defaultMarkdownTheme).render(80).join("");
			assert.ok(!output.includes("\x1b]8;"));
			assert.ok(output.length < 3 * url.length);
			assert.strictEqual(stripAnsi(output).replace(/\s/g, ""), url);
		});

		it("should not duplicate URL for autolinked emails", () => {
			// Hyperlinks capability does not affect the mailto: display check.
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const markdown = new Markdown("Contact user@example.com for help", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const joinedPlain = plainLines.join(" ");

			// Should contain the email once, not duplicated with mailto:
			assert.ok(joinedPlain.includes("user@example.com"), "Should contain email");
			assert.ok(!joinedPlain.includes("mailto:"), "Should not show mailto: prefix for autolinked emails");
		});

		it("should not duplicate URL for bare URLs", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const markdown = new Markdown("Visit https://example.com for more", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const joinedPlain = plainLines.join(" ");

			// URL should appear only once
			const urlCount = (joinedPlain.match(/https:\/\/example\.com/g) || []).length;
			assert.strictEqual(urlCount, 1, "URL should appear exactly once");
		});

		it("should show URL in parentheses when hyperlinks are not supported", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const markdown = new Markdown("[click here](https://example.com)", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const joinedPlain = plainLines.join(" ");

			assert.ok(joinedPlain.includes("click here"), "Should contain link text");
			assert.ok(joinedPlain.includes("(https://example.com)"), "Should show URL in parentheses");
		});

		it("should show mailto URL in parentheses when hyperlinks are not supported", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const markdown = new Markdown("[Email me](mailto:test@example.com)", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const joinedPlain = plainLines.join(" ");

			assert.ok(joinedPlain.includes("Email me"), "Should contain link text");
			assert.ok(joinedPlain.includes("(mailto:test@example.com)"), "Should show mailto URL in parentheses");
		});

		it("should emit OSC 8 hyperlink sequence when terminal supports hyperlinks", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const markdown = new Markdown("[click here](https://example.com)", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joined = lines.join("");

			// OSC 8 open: ESC ] 8 ; ; <url> ESC \
			assert.ok(joined.includes("\x1b]8;;https://example.com\x1b\\"), "Should contain OSC 8 open sequence");
			// OSC 8 close: ESC ] 8 ; ; ESC \
			assert.ok(joined.includes("\x1b]8;;\x1b\\"), "Should contain OSC 8 close sequence");
			// Visible text is present
			const plainLines = lines.map((line) => line.replace(/\x1b[^a-zA-Z]*[a-zA-Z]|\x1b\].*?\x1b\\/g, ""));
			assert.ok(plainLines.join("").includes("click here"), "Should contain link text");
			// URL is NOT printed inline as plain text
			const rawPlain = lines.map((line) =>
				line.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, ""),
			);
			assert.ok(!rawPlain.join("").includes("(https://example.com)"), "URL should not appear inline in parentheses");
		});

		it("should use OSC 8 for mailto links when terminal supports hyperlinks", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const markdown = new Markdown("[Email me](mailto:test@example.com)", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joined = lines.join("");

			assert.ok(
				joined.includes("\x1b]8;;mailto:test@example.com\x1b\\"),
				"Should contain OSC 8 open with mailto URL",
			);
			assert.ok(joined.includes("\x1b]8;;\x1b\\"), "Should contain OSC 8 close sequence");
		});

		it("should render links without an openable target as plain text with the target", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const theme = { ...defaultMarkdownTheme, link: (text: string) => `<${text}>` };
			const output = new Markdown("[notes](_trash/notes.md) and [\u2026](\u2026)", 0, 0, theme).render(80).join("");

			assert.ok(!output.includes("\x1b]8;;"), "Should not emit a hyperlink");
			assert.ok(!output.includes("<"), "Should not style as link");
			assert.strictEqual(stripAnsi(output).trimEnd(), "notes (_trash/notes.md) and \u2026");
		});

		it("should hyperlink the URL returned by resolveLink", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const theme = { ...defaultMarkdownTheme, resolveLink: (href: string) => `file:///repo/${href}` };
			const output = new Markdown("[notes](notes.md)", 0, 0, theme).render(80).join("");

			assert.ok(output.includes("\x1b]8;;file:///repo/notes.md\x1b\\"));
			assert.strictEqual(stripAnsi(output.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")).trimEnd(), "notes");
		});

		it("opens the resolved URL from the inline target but copies its original Markdown path", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true, inlineUrls: true });
			const theme = {
				...defaultMarkdownTheme,
				resolveLink: (href: string) => `file:///repo/${href}`,
				showLinkUrls: false,
			};
			const markdown = new Markdown("[notes](notes.md)", 0, 0, theme);
			const lines = renderForSelectionReader(() => markdown.render(80));

			// notes (notes.md)
			assert.strictEqual(getOsc8LinkAtColumn(lines[0]!, 1), "file:///repo/notes.md");
			assert.strictEqual(getOsc8LinkAtColumn(lines[0]!, 8), "file:///repo/notes.md");
			assert.strictEqual(copySelectionSource(lines, [{ row: 0, start: 7, end: 15 }]), "notes.md");
		});

		it("should print link targets next to clickable links when showLinkUrls is set", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const theme = { ...defaultMarkdownTheme, showLinkUrls: true };
			const output = new Markdown("[Pi](https://pi.dev/) https://example.com", 0, 0, theme).render(80).join("");

			assert.ok(output.includes("\x1b]8;;https://pi.dev/\x1b\\"));
			assert.strictEqual(
				stripAnsi(output.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")).trimEnd(),
				"Pi (https://pi.dev/) https://example.com",
			);
		});

		it("should use OSC 8 for bare URLs when terminal supports hyperlinks", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const markdown = new Markdown("Visit https://example.com for more", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const joined = lines.join("");

			assert.ok(joined.includes("\x1b]8;;https://example.com\x1b\\"), "Should contain OSC 8 hyperlink");
			// URL should not also appear as raw parenthetical text
			const rawPlain = lines.map((line) =>
				line.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, ""),
			);
			assert.ok(!rawPlain.join("").includes("(https://example.com)"), "URL should not appear twice");
		});

		it("should link every wrapped row of a long local path to its full file URL", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const path = "/Users/me/Projects/jobs-new/careeros/briefs/career-trajectory-workos-vs-cursor-sa-2026-10.html";
			const lines = new Markdown(`\`${path}\``, 0, 0, defaultMarkdownTheme).render(30);
			const open = `\x1b]8;;file://${path}\x1b\\`;
			const visible = lines.map((line) => stripAnsi(line.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")));

			assert.ok(lines.length > 2, `Expected the path to wrap: ${JSON.stringify(visible)}`);
			for (const line of lines) {
				assert.ok(line.includes(open), `Wrapped row lacks the full file URL: ${JSON.stringify(line)}`);
			}
			assert.strictEqual(visible.map((line) => line.trimEnd()).join(""), path);
		});

		it("should link local paths in plain text without their line suffix and leave slash commands plain", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const joined = new Markdown("Run /model, then edit ~/notes/todo.md:12.", 0, 0, defaultMarkdownTheme)
				.render(80)
				.join("");

			const url = pathToFileURL(join(homedir(), "notes/todo.md")).href;
			assert.ok(joined.includes(`\x1b]8;;${url}\x1b\\~/notes/todo.md:12`), JSON.stringify(joined));
			assert.strictEqual(joined.match(/\x1b\]8;;file:/g)?.length, 1, "Only the path should be linked");
		});

		it("should link full inline codespan paths containing spaces or closing punctuation without linking command flags", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const spacedPath = "~/Library/Application Support/pi/settings.json";
			const spacedUrl = pathToFileURL(join(homedir(), "Library/Application Support/pi/settings.json")).href;
			const spacedJoined = new Markdown(`\`${spacedPath}:14\``, 0, 0, defaultMarkdownTheme).render(120).join("");
			assert.ok(spacedJoined.includes(`\x1b]8;;${spacedUrl}\x1b\\`), JSON.stringify(spacedJoined));

			const routeGroupPath = "/app/(dashboard)/[id]/page.tsx";
			const routeGroupUrl = pathToFileURL(routeGroupPath).href;
			const routeGroupJoined = new Markdown(
				`\`${routeGroupPath}\` and \`/tmp/report(final)\``,
				0,
				0,
				defaultMarkdownTheme,
			)
				.render(120)
				.join("");
			assert.ok(routeGroupJoined.includes(`\x1b]8;;${routeGroupUrl}\x1b\\`), JSON.stringify(routeGroupJoined));
			assert.ok(
				routeGroupJoined.includes(`\x1b]8;;${pathToFileURL("/tmp/report(final)").href}\x1b\\`),
				JSON.stringify(routeGroupJoined),
			);

			const commandJoined = new Markdown("`/bin/echo hello`", 0, 0, defaultMarkdownTheme).render(120).join("");
			assert.ok(
				commandJoined.includes(`\x1b]8;;${pathToFileURL("/bin/echo").href}\x1b\\`),
				JSON.stringify(commandJoined),
			);
			assert.ok(!commandJoined.includes("echo%20hello"), JSON.stringify(commandJoined));
		});

		it("should stop prose paths and inline-code URLs/paths before CJK punctuation", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const pathUrl = pathToFileURL("/Users/me/file.ts").href;
			const cjkPathUrl = pathToFileURL("/Users/me/中文/file.ts").href;
			for (const punctuation of "。，；：！？）」】…—") {
				const proseSource = `Edit /Users/me/file.ts${punctuation}后面`;
				const proseOut = new Markdown(proseSource, 0, 0, defaultMarkdownTheme).render(120).join("");
				assert.ok(
					proseOut.includes(`\x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\${punctuation}后面`),
					proseSource,
				);

				const codeUrlSource = `\`https://example.com${punctuation}后面\``;
				const codeUrlOut = new Markdown(codeUrlSource, 0, 0, defaultMarkdownTheme).render(120).join("");
				assert.ok(
					stripAnsi(codeUrlOut).includes(
						`\x1b]8;;https://example.com\x1b\\https://example.com\x1b]8;;\x1b\\${punctuation}后面`,
					),
					codeUrlSource,
				);

				const codePathSource = `\`/Users/me/file.ts${punctuation}后面\``;
				const codePathOut = new Markdown(codePathSource, 0, 0, defaultMarkdownTheme).render(120).join("");
				assert.ok(
					stripAnsi(codePathOut).includes(
						`\x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\${punctuation}后面`,
					),
					codePathSource,
				);
			}

			// Paths preceded by CJK punctuation and containing CJK letters remain linked cleanly.
			const cjkProseOut = new Markdown("路径：/Users/me/中文/file.ts。后面", 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("");
			assert.ok(
				cjkProseOut.includes(`路径：\x1b]8;;${cjkPathUrl}\x1b\\/Users/me/中文/file.ts\x1b]8;;\x1b\\。后面`),
				JSON.stringify(cjkProseOut),
			);

			// Trailing ASCII punctuation before CJK punctuation is also trimmed.
			const mixedPunctOut = new Markdown("`https://example.com.，后面`", 0, 0, defaultMarkdownTheme)
				.render(120)
				.join("");
			assert.ok(
				stripAnsi(mixedPunctOut).includes(
					"\x1b]8;;https://example.com\x1b\\https://example.com\x1b]8;;\x1b\\.，后面",
				),
				JSON.stringify(mixedPunctOut),
			);

			// Inline-code URLs and paths with CJK letters (no CJK punctuation) stay linked in full.
			const fullCjkUrl = "https://example.com/中文?q=搜索#片段";
			const fullCjkUrlOut = new Markdown(`\`${fullCjkUrl}\``, 0, 0, defaultMarkdownTheme).render(120).join("");
			assert.ok(fullCjkUrlOut.includes(`\x1b]8;;${fullCjkUrl}\x1b\\`), JSON.stringify(fullCjkUrlOut));

			const fullCjkPath = "/Users/me/中文/file.ts";
			const fullCjkPathOut = new Markdown(`\`${fullCjkPath}\``, 0, 0, defaultMarkdownTheme).render(120).join("");
			assert.ok(fullCjkPathOut.includes(`\x1b]8;;${cjkPathUrl}\x1b\\`), JSON.stringify(fullCjkPathOut));
		});

		it("should invoke theme.code once per codespan when hyperlinking paths and URLs", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const pathUrl = pathToFileURL("/Users/me/file.ts").href;

			// Delimiter-wrapping theme.code must not duplicate delimiters across link segments.
			let delimiterCalls = 0;
			const delimiterTheme: MarkdownTheme = {
				...defaultMarkdownTheme,
				code: (text) => {
					delimiterCalls++;
					return `\`${text}\``;
				},
			};

			const multiSegment = new Markdown("`edit /Users/me/file.ts now`", 0, 0, delimiterTheme)
				.render(120)
				.join("")
				.trimEnd();
			assert.strictEqual(delimiterCalls, 1);
			assert.strictEqual(multiSegment, `\`edit \x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\ now\``);

			delimiterCalls = 0;
			const singleLink = new Markdown("`/Users/me/file.ts`", 0, 0, delimiterTheme).render(120).join("").trimEnd();
			assert.strictEqual(delimiterCalls, 1);
			assert.strictEqual(singleLink, `\`\x1b]8;;${pathUrl}\x1b\\/Users/me/file.ts\x1b]8;;\x1b\\\``);

			delimiterCalls = 0;
			const cjkCodeUrl = new Markdown("`https://example.com。后面`", 0, 0, delimiterTheme)
				.render(120)
				.join("")
				.trimEnd();
			assert.strictEqual(delimiterCalls, 1);
			assert.strictEqual(cjkCodeUrl, "`\x1b]8;;https://example.com\x1b\\https://example.com\x1b]8;;\x1b\\。后面`");

			// ANSI-only theme.code is also called once and preserves styling across wrapped hyperlink rows.
			let ansiCalls = 0;
			const ansiTheme: MarkdownTheme = {
				...defaultMarkdownTheme,
				code: (text) => {
					ansiCalls++;
					return chalk.yellow(text);
				},
			};
			const ansiLines = new Markdown("`edit /Users/me/file.ts now`", 0, 0, ansiTheme).render(16);
			assert.strictEqual(ansiCalls, 1);
			const joined = ansiLines.join("");
			assert.ok(joined.includes(`\x1b]8;;${pathUrl}\x1b\\`), JSON.stringify(ansiLines));
			assert.ok(
				ansiLines.every((line) => line.includes("\x1b[33m")),
				JSON.stringify(ansiLines),
			);
		});
	});

	describe("HTML-like tags in text", () => {
		it("should render content with HTML-like tags as text", () => {
			// When the model emits something like <thinking>content</thinking> in regular text,
			// marked might treat it as HTML and hide the content
			const markdown = new Markdown(
				"This is text with <thinking>hidden content</thinking> that should be visible",
				0,
				0,
				defaultMarkdownTheme,
			);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const joinedPlain = plainLines.join(" ");

			// The content inside the tags should be visible
			assert.ok(
				joinedPlain.includes("hidden content") || joinedPlain.includes("<thinking>"),
				"Should render HTML-like tags or their content as text, not hide them",
			);
		});

		it("should render HTML tags in code blocks correctly", () => {
			const markdown = new Markdown("```html\n<div>Some HTML</div>\n```", 0, 0, defaultMarkdownTheme);

			const lines = markdown.render(80);
			const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
			const joinedPlain = plainLines.join("\n");

			// HTML in code blocks should be visible
			assert.ok(
				joinedPlain.includes("<div>") && joinedPlain.includes("</div>"),
				"Should render HTML in code blocks",
			);
		});
	});

	describe("HTML comments", () => {
		// Regression tests for https://github.com/earendil-works/pi/issues/11710
		function renderPlain(text: string): string[] {
			return new Markdown(text, 0, 0, defaultMarkdownTheme).render(60).map((line) => stripAnsi(line).trimEnd());
		}

		it("hides block and inline comments without extra spacing", () => {
			assert.deepStrictEqual(
				renderPlain(
					"## [1.0.0]\n\n<!-- release-notes:start -->\nFixed a bug.\n\nSee <!-- todo: link --> the docs.",
				),
				renderPlain("## [1.0.0]\n\nFixed a bug.\n\nSee the docs."),
			);
		});

		it("drops one blank line around comment-only blocks", () => {
			assert.deepStrictEqual(
				renderPlain(
					"<!-- start -->\n\n## [1.0.0]\n\n<!-- a -->\n\n- item\n\n<!-- b -->\n\n## [0.9.0]\n\n<!-- end -->",
				),
				renderPlain("## [1.0.0]\n\n- item\n\n## [0.9.0]"),
			);
		});

		it("hides multi-line and unclosed comments", () => {
			assert.deepStrictEqual(renderPlain("<!--\nmulti\nline\n-->\ntext"), renderPlain("text"));
			assert.deepStrictEqual(renderPlain("text\n\n<!-- streaming"), renderPlain("text"));
		});

		it("hides comments in blockquotes and list items", () => {
			assert.deepStrictEqual(
				renderPlain("> q\n>\n> <!-- c -->\n>\n> r\n\n- a\n\n  <!-- c -->\n\n  b\n- <!-- c --> item"),
				renderPlain("> q\n>\n> r\n\n- a\n\n  b\n- item"),
			);
		});

		it("keeps other HTML and the text after a comment in a block", () => {
			assert.deepStrictEqual(renderPlain("with <tag> markers"), ["with <tag> markers"]);
			assert.deepStrictEqual(renderPlain("<!-- c --> trailing text"), ["trailing text"]);
			assert.deepStrictEqual(renderPlain("<div>\n<!-- c -->a</div>"), ["<div>", "a</div>"]);
		});
	});

	describe("Streaming code fences", () => {
		it("stabilizes partial closing fence rendering", () => {
			const cases = [
				{
					input: "```ts\nconst x = 1;\n``",
					expected: ["```ts", "  const x = 1;", "```"],
				},
				{
					input: "```md\nnot a closing fence:\n``\n```",
					expected: ["```md", "  not a closing fence:", "  ``", "```"],
				},
				{
					input: "```ts\n``",
					expected: ["```ts", "", "```"],
				},
				{
					input: "````\n```",
					expected: ["```", "", "```"],
				},
				{
					input: "~~~~~\n~~~~",
					expected: ["```", "", "```"],
				},
				{
					input: "```md\nnot a closing fence:\n``\n```\n\nafter",
					expected: ["```md", "  not a closing fence:", "  ``", "```", "", "after"],
				},
			];

			for (const { input, expected } of cases) {
				const markdown = new Markdown(input, 0, 0, defaultMarkdownTheme);
				const lines = markdown.render(80).map((line) => stripAnsi(line).trimEnd());

				assert.deepStrictEqual(lines, expected);
			}

			const partial = new Markdown("```ts\nconst x = 1;\n``", 0, 0, defaultMarkdownTheme);
			const complete = new Markdown("```ts\nconst x = 1;\n```", 0, 0, defaultMarkdownTheme);

			assert.strictEqual(partial.render(80).length, complete.render(80).length);
		});
	});
});
