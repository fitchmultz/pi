import assert from "node:assert";
import { describe, it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

function stripAnsi(line: string): string {
	return line.replace(/\x1b\[[0-9;]*m/g, "");
}

function renderPlain(source: string, width = 80): string[] {
	return new Markdown(source, 0, 0, defaultMarkdownTheme).render(width).map((line) => stripAnsi(line).trimEnd());
}

await describe("Markdown LaTeX math", async () => {
	await it("renders the same with and without unused shell and math extensions, including across edits", () => {
		const markdown = new Markdown("", 0, 0, defaultMarkdownTheme);
		for (const text of [
			"Styled **text** and *emphasis* with `code` and ~~deletions~~.",
			String.raw`Escaped \* and \(x^2\) plus \[y^3\].`,
			'Shell "$HOME/bin/$USER" and math $x^2$.',
			String.raw`Both "$HOME" and \(x^2\).`,
			"Styled **text** and *emphasis* with `code` and ~~deletions~~.",
		]) {
			markdown.setText(text);
			const full = new Markdown(`${text}\n\n<!-- $ \\ -->`, 0, 0, defaultMarkdownTheme);
			for (const width of [12, 80]) {
				assert.deepStrictEqual(markdown.render(width), full.render(width));
			}
		}
	});

	await it("renders inline and display delimiters, matrices, limits, lists, and tables", () => {
		assert.deepStrictEqual(
			renderPlain(
				String.raw`A map $\mathbb{C}^3 \to \mathbb{C}^3$, $xy$, $x-y$, $-x$, $\frac{1}{2}$, $\rightarrow$, and \(s \to \infty\).`,
			),
			["A map ℂ³ → ℂ³, xy, x-y, -x, 1/2, →, and s → ∞."],
		);

		assert.deepStrictEqual(renderPlain(`Before\n\n${String.raw`$$\{3x+2y,\; x \in \{0, \pm 1\}\}$$`}\n\nafter`), [
			"Before",
			"",
			"{3x+2y, x ∈ {0, ± 1}}",
			"",
			"after",
		]);

		assert.deepStrictEqual(
			renderPlain(`Before\n\n\\[\n${String.raw`E \approx \frac{0.1\ \text{lux}}{100\ \text{lm/W}}`}\n\\]\n\nafter`),
			["Before", "", "    0.1 lux", "E ≈ ────────", "    100 lm/W", "", "after"],
		);

		assert.deepStrictEqual(
			renderPlain(
				"Consider the matrix\n\n\\[\nA=\n\\begin{pmatrix}\n\\pi & 0\\\\\n0 & \\frac{1}{\\pi}\n\\end{pmatrix}.\n\\]",
			),
			["Consider the matrix", "", "A = ⎛ π │ 0   ⎞", "    ⎝ 0 │ 1/π ⎠."],
		);

		assert.deepStrictEqual(
			renderPlain("\\[\n\\lim_{x\\to 0}\\frac{\\frac{\\sin x}{x}-1}{\\frac{e^x-1}{x}-1}=0\n\\]"),
			["     (sin x)/x-1", "lim  ─────────── = 0", "x→0  (eˣ-1)/x-1"],
		);

		const listTable = renderPlain(
			`- Formula: $F_1 = u^2$\n\n| Value |\n| --- |\n| ${String.raw`$\mathbb{C}^3$`} |`,
		).join("\n");
		assert.ok(listTable.includes("- Formula: F₁ = u²"));
		assert.ok(listTable.includes("│ ℂ³"));
	});

	await it("keeps math inside quotes and immediately before identifiers", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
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
			[String.raw`The expression "$x^2 + \text{"yes"}$" is supported.`, 'The expression "x² + "yes"" is supported.'],
		];
		for (const [source, expected] of cases) {
			assert.deepStrictEqual(renderPlain(source, 160), [expected], source);
		}
	});

	await it("keeps document reference links from suppressing formatting after shell words", () => {
		const commands = [
			['"$(echo [label $HOME][ref])"', "[ref]: x"],
			['"$(echo [label $HOME][])"', "[label $HOME]: x"],
			['"$(echo [label $HOME])"', "[label $HOME]: x"],
		] as const;
		const tails = [
			[String.raw`has \(x^2\).`, "has x²."],
			["is **bold**.", "is bold."],
		] as const;
		for (const [command, definition] of commands) {
			for (const [tail, expectedTail] of tails) {
				const source = `Output from ${command} ${tail}\n\n${definition}`;
				assert.strictEqual(
					renderPlain(source, 160).join("\n").trimEnd(),
					`Output from ${command} ${expectedTail}`,
					source,
				);
			}
		}
	});

	await it("does not treat currency, shell variables, or code spans as math", () => {
		assert.deepStrictEqual(renderPlain(`Costs $5 and $10 or $8k–$12k; use \`$x$\`, $HOME, and \${PATH}.`), [
			`Costs $5 and $10 or $8k–$12k; use $x$, $HOME, and \${PATH}.`,
		]);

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
			assert.deepStrictEqual(renderPlain(shellSource, 160), [shellSource], shellSource);
		}
	});

	await it("preserves quoted shell expansions while streaming and wrapping", () => {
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

	await it("handles unclosed currency, unsupported/incomplete LaTeX, escapes, disabled mode, and streamed closing", () => {
		const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
			["Costs +$50 for **this** option.", ["Costs +$50 for this option."]],
			["**A:** costs +$50 (once).\n**B:** next.", ["A: costs +$50 (once).", "B: next."]],
			["**A:** costs $x + y\n**B:** next.", ["A: costs $x + y", "B: next."]],
			[String.raw`Unknown $x + \unknown{y}$ after`, [String.raw`Unknown $x + \unknown{y}$ after`]],
			[String.raw`Streaming $\mathbb{C}^3`, [String.raw`Streaming $\mathbb{C}^3`]],
			[String.raw`Map \(\mathbb{C}^3`, [String.raw`Map \(\mathbb{C}^3`]],
			["\\[\nx^2", ["\\[", "x^2"]],
			[
				[String.raw`Escaped \$x-y\$.`, "", "```text", String.raw`$\mathbb{C}^3$`, "```"].join("\n"),
				["Escaped $x-y$.", "", "```text", "  $\\mathbb{C}^3$", "```"],
			],
		];
		for (const [source, expected] of cases) {
			assert.deepStrictEqual(renderPlain(source), expected, source);
		}

		const disabled = new Markdown(
			`$$\n${String.raw`\widetilde Y_{sf}`}\n=\n${String.raw`(1-w_{sf})\mu_{sf}^{\mathrm{MAR}}`}\n$$\n\n${String.raw`Inline \(A_{sf}\)`}`,
			0,
			0,
			defaultMarkdownTheme,
			undefined,
			{ renderLatex: false },
		);
		assert.deepStrictEqual(
			disabled.render(80).map((line) => stripAnsi(line).trimEnd()),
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

		const streamed = new Markdown(String.raw`Map $\mathbb{C}^3`, 0, 0, defaultMarkdownTheme);
		assert.deepStrictEqual(
			streamed.render(80).map((line) => stripAnsi(line).trimEnd()),
			[String.raw`Map $\mathbb{C}^3`],
		);
		streamed.setText(String.raw`Map $\mathbb{C}^3$`);
		assert.deepStrictEqual(
			streamed.render(80).map((line) => stripAnsi(line).trimEnd()),
			["Map ℂ³"],
		);
	});

	// Regression test for https://github.com/earendil-works/pi/issues/11483
	await it("falls back to raw source when display math is wider than the content width", () => {
		const source = [
			"\\[",
			String.raw`\frac{\partial^2 u}{\partial x^2} + \frac{\partial^2 u}{\partial y^2} = \sum_{i=1}^{n} \frac{1}{i^2} + \int_0^1 f(x)\,dx`,
			"\\]",
		].join("\n");

		assert.deepStrictEqual(renderPlain(source, 40), [
			"∂² u   ∂² u   n   1   1",
			"──── + ──── = ∑   ── +∫ f(x) dx",
			"∂ x²   ∂ y²  i=1  i²  0",
		]);

		const narrow = renderPlain(source, 30);
		assert.strictEqual(narrow[0], "\\[");
		assert.strictEqual(narrow.at(-1), "\\]");
		assert.ok(!narrow.some((line) => line.includes("─")));
		assert.ok(narrow.every((line) => line.length <= 30));
	});

	// Regression tests for https://github.com/earendil-works/pi/issues/11159
	await it("handles unclosed display math openers before tables (#11159)", () => {
		const table = ["| A | B |", "|---|---|", "| 1 | 2 |"];
		const renderedTable = ["┌───┬───┐", "│ A │ B │", "├───┼───┤", "│ 1 │ 2 │", "└───┴───┘"];
		const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
			[
				"orphan $$",
				["Intro", "", "$$", "", ...table, "", "After"].join("\n"),
				["Intro", "", "$$", "", ...renderedTable, "", "After"],
			],
			["orphan $$ with math", ["$$", "x = 1", "", ...table].join("\n"), ["$$", "x = 1", "", ...renderedTable]],
			[
				"does not pair unclosed $$ across table",
				["Intro", "", "$$", "x = 1", "", ...table, "", "$$", "y^2", "$$"].join("\n"),
				["Intro", "", "$$", "x = 1", "", ...renderedTable, "", "y²"],
			],
			[
				"single-col pipe-free delimiter after orphan $$",
				["$$", "", "| A |", ":---:", "| 1 |"].join("\n"),
				["$$", "", "┌───┐", "│ A │", "├───┤", "│ 1 │", "└───┘"],
			],
			["orphan \\[", ["\\\\[", "x^2", "", ...table].join("\n"), ["", "\\[", "x^2", "", ...renderedTable]],
			[
				"does not pair unclosed \\[ across table",
				["\\\\[", "x = 1", "", ...table, "", "\\\\[", "y^2", "\\\\]"].join("\n"),
				["", "\\[", "x = 1", "", ...renderedTable, "", "\\", "", "\\[", "y^2", "\\\\]"],
			],
			[
				"pipe-free header after orphan $$",
				["$$", "x^2", "", "Value", "| --- |", "1"].join("\n"),
				["$$", "x^2", "", "┌───────┐", "│ Value │", "├───────┤", "│ 1     │", "└───────┘"],
			],
			[
				"closed multi-line $$ before table",
				["$$", "a", "+ b", "$$", "", ...table].join("\n"),
				["a + b", "", ...renderedTable],
			],
		];
		for (const [name, source, expected] of cases) {
			assert.deepStrictEqual(renderPlain(source), expected, name);
		}
	});
});
