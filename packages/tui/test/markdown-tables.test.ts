import assert from "node:assert";
import { afterEach, describe, it } from "node:test";
import { Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function stripAnsi(line: string): string {
	return line.replace(/\x1b\[[0-9;]*m/g, "");
}

function renderPlain(source: string, width = 80, paddingX = 0): string[] {
	return new Markdown(source, paddingX, 0, defaultMarkdownTheme)
		.render(width)
		.map((line) => stripAnsi(line).trimEnd());
}

await describe("Markdown tables", async () => {
	afterEach(() => {
		resetCapabilitiesCache();
	});

	await it("renders simple tables with borders, row dividers, natural fit, and no trailing blank line", () => {
		const simple = renderPlain("| Name | Age |\n| --- | --- |\n| Alice | 30 |\n| Bob | 25 |");
		for (const expected of ["Name", "Age", "Alice", "Bob", "│", "─"]) {
			assert.ok(
				simple.some((line) => line.includes(expected)),
				`missing ${expected}`,
			);
		}
		assert.strictEqual(simple.filter((line) => line.includes("┼")).length, 2, "Expected header + row divider");
		assert.notStrictEqual(simple.at(-1), "", "Table must not end with trailing blank line");

		const natural = renderPlain("| A | B |\n| --- | --- |\n| 1 | 2 |");
		assert.ok(natural.some((line) => line.includes("A") && line.includes("B") && line.includes("│")));
		assert.ok(natural.some((line) => line.includes("├") && line.includes("┼")));
		assert.ok(natural.some((line) => line.includes("1") && line.includes("2")));
	});

	await it("handles alignment, varying column widths, and keeps column width at least the longest word", () => {
		const aligned = renderPlain(
			"| Left | Center | Right |\n| :--- | :---: | ---: |\n| A | B | C |\n| Long text | Middle | End |",
		);
		for (const text of ["Left", "Center", "Right", "Long text"]) {
			assert.ok(
				aligned.some((line) => line.includes(text)),
				`missing ${text}`,
			);
		}

		const varying = renderPlain(
			"| Short | Very long column header |\n| --- | --- |\n| A | This is a much longer cell content |\n| B | Short |",
		);
		assert.ok(varying.some((line) => line.includes("Very long column header")));
		assert.ok(varying.some((line) => line.includes("This is a much longer cell content")));

		const longestWord = "superlongword";
		const minWidthLines = renderPlain(
			`| Column One | Column Two |\n| --- | --- |\n| ${longestWord} short | otherword |\n| small | tiny |`,
			32,
		);
		const dataLine = minWidthLines.find((line) => line.includes(longestWord));
		assert.ok(dataLine !== undefined, "Expected data row containing longest word");
		const segments = dataLine.split("│").slice(1, -1);
		assert.ok(segments.length >= 1);
		const [firstSegment] = segments;
		assert.ok(firstSegment.length - 2 >= longestWord.length);
	});

	await it("wraps table cells, unbroken URLs, styled inline code, narrow widths, and respects paddingX", () => {
		const wrapped = renderPlain(
			"| Command | Description | Example |\n| --- | --- |\n| npm install | Install all dependencies | npm install |\n| npm run build | Build the project | npm run build |",
			50,
		);
		for (const line of wrapped) {
			assert.ok(line.length <= 50, `Line exceeded width 50: ${line}`);
		}
		const allWrapped = wrapped.join(" ");
		for (const token of ["Command", "Description", "npm install", "Install"]) {
			assert.ok(allWrapped.includes(token), `missing ${token}`);
		}

		const multiRow = renderPlain("| Header |\n| --- |\n| This is a very long cell content that should wrap |", 25);
		const dataRows = multiRow.filter((line) => line.startsWith("│") && !line.includes("─"));
		assert.ok(dataRows.length > 2, `Expected wrapped rows, got ${dataRows.length}`);
		const allMulti = multiRow.join(" ");
		assert.ok(
			allMulti.includes("very long") && allMulti.includes("cell content") && allMulti.includes("should wrap"),
		);

		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		const url = "https://example.com/this/is/a/very/long/url/that/should/wrap";
		const urlLines = renderPlain(`| Value |\n| --- |\n| prefix ${url} |`, 30);
		for (const line of urlLines) {
			assert.ok(line.length <= 30);
		}
		const urlTableLines = urlLines.filter((line) => line.startsWith("│"));
		assert.ok(urlTableLines.length > 0);
		for (const line of urlTableLines) {
			assert.strictEqual(line.split("│").length - 1, 2);
		}
		const extracted = urlLines.join("").replace(/[│├┤─\s]/g, "");
		assert.ok(extracted.includes("prefix") && extracted.includes(url));

		const codeMd = new Markdown(
			"| Code |\n| --- |\n| `averyveryveryverylongidentifier` |",
			0,
			0,
			defaultMarkdownTheme,
		);
		const codeLines = codeMd.render(20);
		assert.ok(codeLines.join("\n").includes("\x1b[33m"), "Inline code should be styled");
		const codePlain = codeLines.map((line) => stripAnsi(line).trimEnd());
		for (const line of codePlain) {
			assert.ok(line.length <= 20);
			if (line.startsWith("│")) {
				assert.strictEqual(line.split("│").length - 1, 2);
			}
		}

		const narrow = renderPlain("| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |", 15);
		assert.ok(narrow.length > 0);
		for (const line of narrow) {
			assert.ok(line.length <= 15);
		}

		const padded = renderPlain("| Column One | Column Two |\n| --- | --- |\n| Data 1 | Data 2 |", 40, 2);
		for (const line of padded) {
			assert.ok(line.length <= 40);
		}
		const paddedRow = padded.find((line) => line.includes("│"));
		assert.strictEqual(paddedRow?.startsWith("  "), true);
	});

	await it("does not leak wrapped link styles into table borders or plain cells", async () => {
		const source =
			"| Link | Plain |\n| --- | --- |\n| [**one two three four five six**](https://example.com) | normal text |";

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
				assert.notStrictEqual(row, -1);
				const line = viewport[row] ?? "";
				const linkCol = line.indexOf("one");
				const separatorCol = line.indexOf("│", linkCol);
				const plainCol = line.indexOf("norm");
				assert.ok(linkCol >= 0 && separatorCol > linkCol && plainCol > separatorCol);
				assert.strictEqual(terminal.getCell(row, linkCol).isFgDefault(), false);
				assert.strictEqual(terminal.getCell(row, separatorCol).isFgDefault(), true);
				assert.strictEqual(terminal.getCell(row, plainCol).isFgDefault(), true);
				assert.notStrictEqual(terminal.getCell(row, linkCol).isBold(), 0);
				assert.strictEqual(terminal.getCell(row, separatorCol).isBold(), 0);
				assert.strictEqual(terminal.getCell(row, plainCol).isBold(), 0);

				if (!hyperlinks) {
					const urlRow = viewport.findIndex((viewportLine) => viewportLine.includes("https"));
					assert.notStrictEqual(urlRow, -1);
					const urlLine = viewport[urlRow] ?? "";
					const urlCol = urlLine.indexOf("https");
					const urlSeparatorCol = urlLine.indexOf("│", urlCol);
					const urlBorderCol = urlLine.lastIndexOf("│");
					assert.ok(urlCol >= 0 && urlSeparatorCol > urlCol && urlBorderCol > urlSeparatorCol);
					assert.notStrictEqual(terminal.getCell(urlRow, urlCol).isDim(), 0);
					assert.strictEqual(terminal.getCell(urlRow, urlSeparatorCol).isDim(), 0);
					assert.strictEqual(terminal.getCell(urlRow, urlBorderCol).isDim(), 0);
				}
			} finally {
				tui.stop();
			}
		}
	});

	await it("restores the enclosing style after a wrapped table link", async () => {
		const quoteColor = 0x123456;
		const theme: MarkdownTheme = {
			...defaultMarkdownTheme,
			quote: (text) => `\x1b[38;2;18;52;86m${text}\x1b[39m`,
			link: (text) => `\x1b[38;2;129;162;190m${text}\x1b[39m`,
		};
		const source =
			"> | Link | Plain |\n> | --- | --- |\n> | [one two three four five six](https://example.com) | normal text |";

		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const terminal = new VirtualTerminal(28, 10);
		const tui = new TuiMainScreen(terminal);
		tui.addChild(new Markdown(source, 0, 0, theme));
		tui.start();
		try {
			await terminal.waitForRender(tui);
			const viewport = terminal.getViewport();
			const row = viewport.findIndex((line) => line.includes("one") && line.includes("normal"));
			assert.notStrictEqual(row, -1);
			const line = viewport[row] ?? "";
			const linkCol = line.indexOf("one");
			const separatorCol = line.indexOf("│", linkCol);
			const plainCol = line.indexOf("normal");
			assert.ok(linkCol >= 0 && separatorCol > linkCol && plainCol > separatorCol);

			assert.notStrictEqual(terminal.getCell(row, linkCol).getFgColor(), quoteColor);
			assert.strictEqual(terminal.getCell(row, separatorCol).getFgColor(), quoteColor);
			assert.strictEqual(terminal.getCell(row, plainCol).getFgColor(), quoteColor);

			const finalRow = viewport.findIndex((candidate) => candidate.includes("five six"));
			assert.notStrictEqual(finalRow, -1);
			const finalLine = viewport[finalRow] ?? "";
			const finalLinkCol = finalLine.indexOf("five six");
			const finalSeparatorCol = finalLine.indexOf("│", finalLinkCol);
			const finalBorderCol = finalLine.lastIndexOf("│");
			assert.ok(finalLinkCol >= 0 && finalSeparatorCol > finalLinkCol && finalBorderCol > finalSeparatorCol);
			assert.strictEqual(terminal.getCell(finalRow, finalSeparatorCol).getFgColor(), quoteColor);
			assert.strictEqual(terminal.getCell(finalRow, finalBorderCol).getFgColor(), quoteColor);
		} finally {
			tui.stop();
		}
	});
});
