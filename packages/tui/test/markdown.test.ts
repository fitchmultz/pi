import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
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

function stripAnsi(line: string): string {
	return line.replace(/\x1b\[[0-9;]*m/g, "");
}

function renderPlain(text: string, width = 80, theme: MarkdownTheme = defaultMarkdownTheme): string[] {
	return new Markdown(text, 0, 0, theme).render(width).map((line) => stripAnsi(line).trimEnd());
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
			const calls: string[] = [];
			const markdown = new Markdown("```ts\nx\n```", 0, 0, countingTheme(calls));
			markdown.render(80);
			await new Promise((resolve) => setImmediate(resolve));
			runInNewContext("gc()");
			markdown.render(40);
			assert.deepStrictEqual(calls, ["ts:x", "ts:x"]);
		});

		it("renders a block again when following spacing or reference link definitions change", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const heading = new Markdown("# Title", 0, 0, defaultMarkdownTheme);
			heading.render(80);
			heading.setText("# Title\nfoo");
			assert.deepStrictEqual(
				heading.render(80).map((line) => stripAnsi(line).trim()),
				["Title", "", "foo"],
			);

			const ref = new Markdown("[a][x]\n\n[x]: https://one.example", 0, 0, defaultMarkdownTheme);
			ref.render(80);
			ref.setText("[a][x]\n\n[x]: https://two.example");
			assert.ok(stripAnsi(ref.render(80).join("\n")).includes("https://two.example"));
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
				assert.deepStrictEqual(renderPlain(source, 4000), [
					`${Array(40).fill(word).join(" ")} has ${expectedMath}.`,
				]);
				assert.ok(lexedCharacters <= source.length * 3, `${lexedCharacters} characters lexed for ${source.length}`);
			}
		});

		it("renders every streamed prefix as a fresh render does", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const texts = [
				"# Title\n\nSee issue\n#6665 for details.\n\n- one\n- two\n  - nested *em*\n\n1. Both\n+++ answers\n",
				"Intro.\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| *x* | `y` |\n\n> quote **bold**\n> more\n\nEnd.\n",
				"One.\n\n<!-- c1 -->\n\n- item\n  <!-- c2 -->\n\nTwo $x^2$.\n\n$$\n\\frac{1}{2}\n$$\n\nThree.\n",
				"A <a href=x>open\n\nwww.example.com\n\n</a> www.example.org\n\nB <pre>raw\n\n*not em*\n\n</pre> *em*\n",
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

		it("handles orphaned inline queue entries, equal-length inline-link edits, and unclosed <code> tags", () => {
			setCapabilities({ images: null, trueColor: false, hyperlinks: false });
			const prefix = "www.example.com\n\n> - <a href=x>open\nlazy";
			const full = `${prefix}\n\nwww.example.com\n\nEnd`;
			const orphaned = new Markdown(prefix, 1, 0, defaultMarkdownTheme);
			orphaned.render(60);
			orphaned.setText(full);
			assert.deepStrictEqual(orphaned.render(60), new Markdown(full, 1, 0, defaultMarkdownTheme).render(60));

			const before = "start XXXXXXXXXX\n\nwww.example.com";
			const after = "start <a href=x>\n\nwww.example.com";
			const edited = new Markdown(before, 1, 0, defaultMarkdownTheme);
			const initialLines = edited.render(60);
			assert.deepStrictEqual(initialLines, new Markdown(before, 1, 0, defaultMarkdownTheme).render(60));
			edited.setText(after);
			assert.deepStrictEqual(edited.render(60), new Markdown(after, 1, 0, defaultMarkdownTheme).render(60));
			edited.setText(before);
			assert.deepStrictEqual(edited.render(60), initialLines);

			const lexed: string[] = [];
			const inlineTokens = Lexer.prototype.inlineTokens;
			Lexer.prototype.inlineTokens = function (this: Lexer, src: string, tokens?: Token[]) {
				lexed.push(src);
				return inlineTokens.call(this, src, tokens);
			};
			try {
				const base = "start <code>xx\n\nMiddle **one**.\n\nMiddle **two**.\n\nTail";
				const rawBlock = new Markdown(base, 0, 0, defaultMarkdownTheme);
				rawBlock.render(80);
				lexed.length = 0;
				rawBlock.setText(`${base}!`);
				rawBlock.render(80);
				assert.deepStrictEqual(lexed, ["Tail!"]);
			} finally {
				Lexer.prototype.inlineTokens = inlineTokens;
			}
		});
	});

	describe("Images", () => {
		afterEach(() => resetCapabilitiesCache());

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
		it("renders nested, ordered, mixed, loose, and task lists", () => {
			const cases: Array<[string, string, string[]]> = [
				[
					"simple nested",
					"- Item 1\n  - Nested 1.1\n  - Nested 1.2\n- Item 2",
					["- Item 1", "    - Nested 1.1", "    - Nested 1.2", "- Item 2"],
				],
				[
					"deeply nested",
					"- Level 1\n  - Level 2\n    - Level 3\n      - Level 4",
					["- Level 1", "    - Level 2", "        - Level 3", "            - Level 4"],
				],
				[
					"ordered nested",
					"1. First\n   1. Nested first\n   2. Nested second\n2. Second",
					["1. First", "    1. Nested first", "    2. Nested second", "2. Second"],
				],
				["normalized ordered markers", "1. alpha\n1. beta\n1. gamma", ["1. alpha", "2. beta", "3. gamma"]],
				[
					"mixed ordered and unordered",
					"1. Ordered item\n   - Unordered nested\n   - Another nested\n2. Second ordered\n   - More nested",
					[
						"1. Ordered item",
						"    - Unordered nested",
						"    - Another nested",
						"2. Second ordered",
						"    - More nested",
					],
				],
				[
					"blank lines between loose items",
					"1. Lorem ipsum dolor sit amet.\n\n   Ut enim ad minim veniam.\n\n2. Duis aute irure dolor.\n\n   Excepteur sint occaecat cupidatat.\n\n3. Beep boop",
					[
						"1. Lorem ipsum dolor sit amet.",
						"",
						"   Ut enim ad minim veniam.",
						"",
						"2. Duis aute irure dolor.",
						"",
						"   Excepteur sint occaecat cupidatat.",
						"",
						"3. Beep boop",
					],
				],
				["task list markers", "- [ ] beep\n- [x] boop", ["- [ ] beep", "- [x] boop"]],
			];
			for (const [name, source, expected] of cases) {
				assert.deepStrictEqual(renderPlain(source), expected, name);
			}
		});

		it("preserves source list markers when configured", () => {
			const markdown = new Markdown(
				"  4. forth\n  3. third\n\n10) ten\n7) seven\n\n+ plus\n* star\n- minus\n+",
				0,
				0,
				defaultMarkdownTheme,
				undefined,
				{ preserveOrderedListMarkers: true },
			);
			assert.deepStrictEqual(
				markdown.render(80).map((line) => stripAnsi(line).trimEnd()),
				["4. forth", "3. third", "", "10) ten", "7) seven", "", "+ plus", "* star", "- minus", "+"],
			);
		});

		it("maintains numbering when code blocks are not indented (LLM output)", () => {
			const lines = renderPlain(
				"1. First item\n\n```typescript\n// code block\n```\n\n2. Second item\n\n```typescript\n// another\n```\n\n3. Third item",
			);
			const numbered = lines.map((line) => line.trim()).filter((line) => /^\d+\./.test(line));
			assert.deepStrictEqual(numbered, ["1. First item", "2. Second item", "3. Third item"]);
		});

		it("indents wrapped list lines, nested lists, blockquotes, and code blocks inside list items", () => {
			const cases: Array<[string, number, string[]]> = [
				["- alpha beta gamma delta epsilon", 20, ["- alpha beta gamma", "  delta epsilon"]],
				["1. alpha beta gamma delta epsilon", 20, ["1. alpha beta gamma", "   delta epsilon"]],
				["10. alpha beta gamma delta epsilon", 21, ["10. alpha beta gamma", "    delta epsilon"]],
				[
					"- parent\n  - alpha beta gamma delta epsilon",
					24,
					["- parent", "    - alpha beta gamma", "      delta epsilon"],
				],
				[
					"1. parent\n   - alpha beta gamma delta epsilon",
					24,
					["1. parent", "    - alpha beta gamma", "      delta epsilon"],
				],
				["- > alpha beta gamma delta epsilon zeta", 24, ["- │ alpha beta gamma", "  │ delta epsilon zeta"]],
				[
					"- ```ts\n  alpha beta gamma delta epsilon zeta\n  ```",
					24,
					["- ```ts", "    alpha beta gamma", "  delta epsilon zeta", "  ```"],
				],
			];
			for (const [source, width, expected] of cases) {
				assert.deepStrictEqual(renderPlain(source, width), expected, source);
			}
		});

		it("keeps the quote color after list bullets inside blockquotes", async () => {
			const quoteColor = 0x123456;
			const theme: MarkdownTheme = {
				...defaultMarkdownTheme,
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
					assert.strictEqual(terminal.getCell(row, col).getFgColor(), quoteColor, `Wrong color for ${word}`);
				}
			} finally {
				tui.stop();
				resetCapabilitiesCache();
			}
		});
	});

	describe("Combined features", () => {
		it("renders headings, lists, and tables together", () => {
			const plainLines = renderPlain(
				"# Test Document\n\n- Item 1\n  - Nested item\n- Item 2\n\n| Col1 | Col2 |\n| --- | --- |\n| A | B |",
			);
			assert.ok(plainLines.some((line) => line.includes("Test Document")));
			assert.ok(plainLines.some((line) => line.includes("- Item 1")));
			assert.ok(plainLines.some((line) => line.includes("    - Nested item")));
			assert.ok(plainLines.some((line) => line.includes("Col1") && line.includes("│")));
		});
	});

	describe("Escapes and character references", () => {
		it("normalizes escaped punctuation by default and preserves escapes when configured", () => {
			assert.deepStrictEqual(renderPlain(String.raw`"\"`), [`""`]);
			const preserved = new Markdown(String.raw`"\"`, 0, 0, defaultMarkdownTheme, undefined, {
				preserveBackslashEscapes: true,
			});
			assert.deepStrictEqual(
				preserved.render(80).map((line) => stripAnsi(line).trimEnd()),
				[String.raw`"\"`],
			);
		});

		// Marked #4141: decoding these references makes the terminal interpret them instead of displaying them.
		it("renders numeric character references as literal text", () => {
			assert.deepStrictEqual(renderPlain("Literal &#27; and **&#x1b; and &#65;**."), [
				"Literal &#27; and &#x1b; and &#65;.",
			]);
		});
	});

	describe("Pre-styled text (thinking traces)", () => {
		it("preserves gray italic styling after inline code and bold text", () => {
			const codeOut = new Markdown(
				"This is thinking with `inline code` and more text after",
				1,
				0,
				defaultMarkdownTheme,
				{ color: (text) => chalk.gray(text), italic: true },
			)
				.render(80)
				.join("\n");
			assert.ok(codeOut.includes("inline code") && codeOut.includes("\x1b[90m") && codeOut.includes("\x1b[3m"));
			assert.ok(codeOut.includes("\x1b[33m"), "Should style inline code");

			const boldOut = new Markdown(
				"This is thinking with **bold text** and more after",
				1,
				0,
				defaultMarkdownTheme,
				{ color: (text) => chalk.gray(text), italic: true },
			)
				.render(80)
				.join("\n");
			assert.ok(boldOut.includes("bold text") && boldOut.includes("\x1b[90m") && boldOut.includes("\x1b[3m"));
			assert.ok(boldOut.includes("\x1b[1m"), "Should have bold code");
		});

		it("does not leak styles into following lines when rendered in TUI", async () => {
			const markdown = new Markdown("This is thinking with `inline code`", 1, 0, defaultMarkdownTheme, {
				color: (text) => chalk.gray(text),
				italic: true,
			});
			let markdownLineCount = 0;
			const component: Component = {
				render(width) {
					const lines = markdown.render(width);
					markdownLineCount = lines.length;
					return [...lines, "INPUT"];
				},
				invalidate() {
					markdown.invalidate();
				},
			};

			const terminal = new VirtualTerminal(80, 6);
			const tui = new TuiMainScreen(terminal);
			tui.addChild(component);
			tui.start();
			try {
				await terminal.waitForRender(tui);
				assert.ok(markdownLineCount > 0);
				assert.strictEqual(terminal.getCell(markdownLineCount, 0).isItalic(), 0);
			} finally {
				tui.stop();
			}
		});
	});

	describe("Block spacing", () => {
		it("keeps a single blank code row before the closing fence with or without highlighting", () => {
			const highlightCode = (code: string) => code.split("\n");
			for (const theme of [defaultMarkdownTheme, { ...defaultMarkdownTheme, highlightCode }]) {
				assert.deepStrictEqual(renderPlain("```js\nconst n = 1;\n\n```", 80, theme), [
					"```js",
					"  const n = 1;",
					"",
					"```",
				]);
			}
		});

		it("normalizes paragraph and code block spacing to one blank line", () => {
			const expected = ["hello this is text", "", "```", "  code block", "```", "", "more text"];
			for (const text of [
				"hello this is text\n```\ncode block\n```\nmore text",
				"hello this is text\n\n```\ncode block\n```\n\nmore text",
			]) {
				assert.deepStrictEqual(renderPlain(text), expected);
			}
		});

		it("separates code blocks, dividers, headings, and blockquotes from following paragraphs with one blank line and omits trailing blanks", () => {
			const betweenCases: Array<[string, string, (line: string) => boolean]> = [
				[
					"code block",
					'hello world\n\n```js\nconst hello = "world";\n```\n\nagain, hello world',
					(l) => l === "```",
				],
				["divider", "hello world\n\n---\n\nagain, hello world", (l) => l.includes("─")],
				["heading", "# Hello\n\nThis is a paragraph", (l) => l.includes("Hello")],
				[
					"blockquote",
					"hello world\n\n> This is a quote\n\nagain, hello world",
					(l) => l.includes("This is a quote"),
				],
			];
			for (const [name, source, findBlockEnd] of betweenCases) {
				const plainLines = renderPlain(source);
				const idx = plainLines.findIndex(findBlockEnd);
				assert.notStrictEqual(idx, -1, `${name}: block end not found`);
				assert.strictEqual(
					plainLines.slice(idx + 1).findIndex((l) => l !== ""),
					1,
					`${name}: expected 1 blank line`,
				);
			}

			for (const lastBlock of [
				"```js\nconst hello = 'world';\n```",
				"hello world\n\n```js\nconst hello = 'world';\n```",
				"---",
				"# Hello",
				"> This is a quote",
			]) {
				assert.notStrictEqual(renderPlain(lastBlock).at(-1), "", `trailing blank for ${JSON.stringify(lastBlock)}`);
			}
		});
	});

	describe("Setext headings and large lines", () => {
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

			const cellWidth = (row: string): number => {
				let width = 0;
				for (const char of row) {
					if (char === "🙂") width += 2;
					else if (char === "ï" || char === "é" || (char >= " " && char <= "~")) width += 1;
					else assert.fail(`Unexpected character ${JSON.stringify(char)} in ${JSON.stringify(row)}`);
				}
				return width;
			};

			const lines = new Markdown(source, 1, 0, defaultMarkdownTheme).render(100).map(stripAnsi);
			const wrongWidthRow = lines.findIndex((line) => cellWidth(line) !== 100);
			assert.strictEqual(wrongWidthRow, -1, `Row ${wrongWidthRow}: ${JSON.stringify(lines[wrongWidthRow])}`);
			const rendered = lines.map((line) => line.trim()).join(" ");
			if (rendered !== source) {
				let index = 0;
				while (rendered[index] === source[index]) index++;
				assert.fail(
					`Rendered text diverges at ${index}: ${JSON.stringify(rendered.slice(Math.max(0, index - 40), index + 40))} != ${JSON.stringify(source.slice(Math.max(0, index - 40), index + 40))}`,
				);
			}
		});
	});

	describe("Blockquotes", () => {
		// Regression test for https://github.com/earendil-works/pi/issues/11272
		it("renders quotes nested deeper than the width allows without exploding", () => {
			const plainLines = new Markdown(`${">".repeat(60)}x`, 1, 0, defaultMarkdownTheme)
				.render(80)
				.map((line) => stripAnsi(line).trimEnd());
			assert.strictEqual(plainLines.length, 1);
			assert.ok(plainLines[0].endsWith("x"));
		});

		it("applies consistent quote italic without leaking default message color across lazy, explicit, HTML, and LaTeX blockquotes", () => {
			for (const [source, color, forbiddenAnsi] of [
				[">Foo\nbar", (text: string) => chalk.magenta(text), "\x1b[35m"],
				[">Foo\n>bar", (text: string) => chalk.cyan(text), "\x1b[36m"],
			] as const) {
				const lines = new Markdown(source, 0, 0, defaultMarkdownTheme, { color }).render(80);
				assert.strictEqual(lines.map(stripAnsi).filter((l) => l.startsWith("│ ")).length, 2);
				for (const word of ["Foo", "bar"]) {
					const line = lines.find((candidate) => candidate.includes(word));
					assert.ok(line?.includes("\x1b[3m"), `${word} should have italic`);
					assert.ok(!line?.includes(forbiddenAnsi), `${word} should not use default color`);
				}
			}

			// #12663
			const htmlLatex = new Markdown(
				"> <div>html</div>\n\n> $$\n> latex\n> $$",
				0,
				0,
				defaultMarkdownTheme,
				{ color: (text) => chalk.magenta(text) },
				{ renderLatex: false },
			).render(80);
			for (const word of ["html", "latex"]) {
				const line = htmlLatex.find((candidate) => candidate.includes(word));
				assert.ok(line?.includes("\x1b[3m") && !line?.includes("\x1b[35m"), word);
			}
		});

		it("renders lists, inline formatting, and wrapped lines inside blockquotes", () => {
			const listLines = renderPlain("> 1. bla bla\n> - nested bullet").filter((l) => l.startsWith("│ "));
			assert.ok(listLines.some((l) => l.includes("1. bla bla")));
			assert.ok(listLines.some((l) => l.includes("- nested bullet")));

			const wrapped = renderPlain(
				"> This is a very long blockquote line that should wrap to multiple lines when rendered",
				30,
			).filter((l) => l.length > 0);
			assert.ok(wrapped.length > 1);
			for (const line of wrapped) assert.ok(line.startsWith("│ "), line);
			const allWrapped = wrapped.join(" ");
			assert.ok(
				allWrapped.includes("very long") && allWrapped.includes("blockquote") && allWrapped.includes("multiple"),
			);

			const styledWrapped = new Markdown(
				"> This is styled text that is long enough to wrap",
				0,
				0,
				defaultMarkdownTheme,
				{ color: (text) => chalk.yellow(text), italic: true },
			).render(25);
			for (const line of styledWrapped.map((l) => stripAnsi(l).trimEnd()).filter((l) => l.length > 0)) {
				assert.ok(line.startsWith("│ "));
			}
			const styledAll = styledWrapped.join("\n");
			assert.ok(styledAll.includes("\x1b[3m") && !styledAll.includes("\x1b[33m"));

			const formatted = new Markdown("> Quote with **bold** and `code`", 0, 0, defaultMarkdownTheme).render(80);
			const formattedOut = formatted.join("\n");
			assert.ok(
				formattedOut.includes("\x1b[1m") && formattedOut.includes("\x1b[33m") && formattedOut.includes("\x1b[3m"),
			);
		});
	});

	describe("Heading with inline code and bold", () => {
		it("preserves heading styling after inline code and bold text", () => {
			const cases: Array<[string, string, string[]]> = [
				["### Why `sourceInfo` should not be optional", "should not be optional", ["\x1b[1m", "\x1b[36m"]],
				["# Title with `code` inside", "inside", ["\x1b[1m", "\x1b[36m", "\x1b[4m"]],
				["## Heading with **bold** and more", "and more", ["\x1b[1m", "\x1b[36m"]],
			];
			for (const [source, tail, requiredCodes] of cases) {
				const joined = new Markdown(source, 0, 0, defaultMarkdownTheme).render(80).join("\n");
				const idx = joined.indexOf(tail);
				assert.ok(idx > 0, `Missing tail ${tail}`);
				const chunk = joined.slice(Math.max(0, idx - 40), idx);
				for (const code of requiredCodes) {
					assert.ok(chunk.includes(code), `Missing ${JSON.stringify(code)} before ${tail}: ${chunk}`);
				}
			}
		});

		it("does not leak h1 underline into padding when inline code is the last token", async () => {
			const markdown = new Markdown("# Important distinction from `open()`", 0, 0, defaultMarkdownTheme);
			const terminal = new VirtualTerminal(80, 4);
			const tui = new TuiMainScreen(terminal);
			tui.addChild(markdown);
			tui.start();
			try {
				await terminal.waitForRender(tui);
				const contentWidth = stripAnsi(markdown.render(80)[0] ?? "").trimEnd().length;
				assert.ok(contentWidth > 0);
				for (let col = contentWidth; col < 80; col++) {
					assert.strictEqual(terminal.getCell(0, col).isUnderline(), 0, `Underline leaked at col ${col}`);
				}
			} finally {
				tui.stop();
			}
		});
	});

	describe("Inline styling and CJK emphasis", () => {
		it("renders ~~text~~ as strikethrough and keeps ~text~ plain", () => {
			const struck = new Markdown("Use ~~strikethrough~~ here", 0, 0, defaultMarkdownTheme).render(80).join("\n");
			assert.ok(struck.includes("\x1b[9m") && stripAnsi(struck).includes("strikethrough"));
			assert.ok(!stripAnsi(struck).includes("~~"));

			const plain = new Markdown("Use ~strikethrough~ literally", 0, 0, defaultMarkdownTheme).render(80).join("\n");
			assert.ok(stripAnsi(plain).includes("~strikethrough~") && !plain.includes("\x1b[9m"));
		});

		// #10925
		it("does not start the next line with a space or carry styles into padding at wrap boundary", () => {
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

		// #10154
		it("renders CJK emphasis next to punctuation while preserving CommonMark flanking for non-CJK", () => {
			const tagTheme: MarkdownTheme = {
				...defaultMarkdownTheme,
				bold: (text) => `<b>${text}</b>`,
				italic: (text) => `<i>${text}</i>`,
			};
			const cases: Array<[string, string]> = [
				["**这是测试。**后面", "<b>这是测试。</b>后面"],
				["**一句话说清：**一台机器", "<b>一句话说清：</b>一台机器"],
				["**要点到此为止。**20 小时", "<b>要点到此为止。</b>20 小时"],
				["字**「引用」**字", "字<b>「引用」</b>字"],
				["*斜体。*后面", "<i>斜体。</i>后面"],
				["**end.**Then next", "**end.**Then next"],
			];
			for (const [source, expected] of cases) {
				assert.deepStrictEqual(
					new Markdown(source, 0, 0, tagTheme).render(80).map((line) => line.trimEnd()),
					[expected],
					source,
				);
			}
		});
	});

	describe("HTML tags and comments", () => {
		it("renders HTML-like tags in prose and HTML in code blocks", () => {
			const prose = renderPlain("This is text with <thinking>hidden content</thinking> that should be visible").join(
				" ",
			);
			assert.ok(prose.includes("hidden content") || prose.includes("<thinking>"));

			const code = renderPlain("```html\n<div>Some HTML</div>\n```").join("\n");
			assert.ok(code.includes("<div>") && code.includes("</div>"));
		});

		// #11710
		it("hides block, inline, multiline, unclosed, and nested HTML comments without extra spacing", () => {
			const cases: Array<[string, string[]]> = [
				[
					"## [1.0.0]\n\n<!-- release-notes:start -->\nFixed a bug.\n\nSee <!-- todo: link --> the docs.",
					renderPlain("## [1.0.0]\n\nFixed a bug.\n\nSee the docs.", 60),
				],
				[
					"<!-- start -->\n\n## [1.0.0]\n\n<!-- a -->\n\n- item\n\n<!-- b -->\n\n## [0.9.0]\n\n<!-- end -->",
					renderPlain("## [1.0.0]\n\n- item\n\n## [0.9.0]", 60),
				],
				["<!--\nmulti\nline\n-->\ntext", renderPlain("text", 60)],
				["text\n\n<!-- streaming", renderPlain("text", 60)],
				[
					"> q\n>\n> <!-- c -->\n>\n> r\n\n- a\n\n  <!-- c -->\n\n  b\n- <!-- c --> item",
					renderPlain("> q\n>\n> r\n\n- a\n\n  b\n- item", 60),
				],
				["with <tag> markers", ["with <tag> markers"]],
				["<!-- c --> trailing text", ["trailing text"]],
				["<div>\n<!-- c -->a</div>", ["<div>", "a</div>"]],
			];
			for (const [source, expected] of cases) {
				assert.deepStrictEqual(renderPlain(source, 60), expected, source);
			}
		});
	});

	describe("Streaming code fences", () => {
		it("stabilizes partial closing fence rendering", () => {
			const cases = [
				{ input: "```ts\nconst x = 1;\n``", expected: ["```ts", "  const x = 1;", "```"] },
				{
					input: "```md\nnot a closing fence:\n``\n```",
					expected: ["```md", "  not a closing fence:", "  ``", "```"],
				},
				{ input: "```ts\n``", expected: ["```ts", "", "```"] },
				{ input: "````\n```", expected: ["```", "", "```"] },
				{ input: "~~~~~\n~~~~", expected: ["```", "", "```"] },
				{
					input: "```md\nnot a closing fence:\n``\n```\n\nafter",
					expected: ["```md", "  not a closing fence:", "  ``", "```", "", "after"],
				},
			];
			for (const { input, expected } of cases) {
				assert.deepStrictEqual(renderPlain(input), expected, input);
			}
			const partial = new Markdown("```ts\nconst x = 1;\n``", 0, 0, defaultMarkdownTheme);
			const complete = new Markdown("```ts\nconst x = 1;\n```", 0, 0, defaultMarkdownTheme);
			assert.strictEqual(partial.render(80).length, complete.render(80).length);
		});
	});
});
