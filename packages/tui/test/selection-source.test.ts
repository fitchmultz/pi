import assert from "node:assert/strict";
import { it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import {
	alignSourceText,
	copySelectionSource,
	renderForSelectionReader,
	SelectionSource,
	SourceText,
} from "../src/selection-source.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

await it("maps normalized Markdown line breaks to the original CR, CRLF and LF even across blank lines", () => {
	const original = `before${"\r\r\n\n".repeat(8)}after`;
	const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
	const aligned = alignSourceText(original, normalize(original));
	assert.ok(aligned);
	assert.deepEqual(
		aligned.slice(6, 9).spans.map(({ sourceStart, sourceEnd }) => original.slice(sourceStart, sourceEnd)),
		["\r", "\r\n", "\n"],
	);
	const md = new Markdown(original, 0, 0, defaultMarkdownTheme, undefined, { transform: normalize });
	const rows = renderForSelectionReader(() => md.render(40));
	const all = rows.map((_, row) => ({ row, start: 0, end: 40 }));
	assert.equal(copySelectionSource(rows, all), original);
	assert.equal(copySelectionSource(rows, [{ row: rows.length - 1, start: 1, end: 4 }]), "fte");
});

await it("keeps mixed line endings anchored when a transform also inserts and styles text", () => {
	const original = "before\r\r\n\nafter";
	const md = new Markdown(original, 0, 0, defaultMarkdownTheme, undefined, {
		transform: () => "Banner\n\n\x1b[34mbefore\x1b[0m\n\n\nafter",
	});
	const rows = renderForSelectionReader(() => md.render(40));
	const body = [2, 3, 4].map((row) => ({ row, start: 0, end: 40 }));
	assert.equal(copySelectionSource(rows, body), original);
});

await it("falls back to displayed text when normalization also omits a paragraph", () => {
	const original = "Alpha.\r\n\r\nRemove this paragraph.\r\n\r\nGamma.";
	assert.equal(alignSourceText(original, "Alpha.\n\nGamma."), undefined);
});

await it("slices only the intersecting spans without changing atomic replacements or unmapped gaps", () => {
	const raw = new SourceText("```\r\n\tone\r\n\ttwo\r\n```").replace(/\r\n/g, "\n").replace(/\t/g, "   ");
	const code = raw.lines("   one\n   two", 1);
	assert.deepEqual(code.slice(5, 8).spans, [
		{ start: 0, end: 1, sourceStart: 8, sourceEnd: 9 },
		{ start: 1, end: 2, sourceStart: 9, sourceEnd: 11, atomic: true },
		{ start: 2, end: 3, sourceStart: 11, sourceEnd: 12, atomic: true },
	]);
	const decorated = alignSourceText("one two", "one \x1b[31mtwo\x1b[0m");
	assert.ok(decorated);
	assert.deepEqual(decorated.slice(4, 9).spans, []);
	assert.deepEqual(decorated.slice(9, 10).spans, [{ start: 0, end: 1, sourceStart: 4, sourceEnd: 5 }]);
});

await it("retains the original order when callers supply unordered spans", () => {
	const spans = [
		{ start: 3, end: 5, sourceStart: 0, sourceEnd: 2 },
		{ start: 0, end: 2, sourceStart: 3, sourceEnd: 5 },
	];
	assert.deepEqual(new SourceText("ab cd", spans).slice(0, 2).spans, [spans[1]]);
});

await it("keeps replacement text as unmapped when the replaced match has no source span", () => {
	const source = new SourceText("a\nb", [{ start: 0, end: 1, sourceStart: 0, sourceEnd: 1 }]);
	const replaced = source.replace(/b/g, "X");
	assert.equal(replaced.text, "a\nX");
	assert.deepEqual(replaced.spans, [{ start: 0, end: 1, sourceStart: 0, sourceEnd: 1 }]);
});

await it("copies ASCII ranges like equivalent one-cell Unicode graphemes", () => {
	// Substitute single-unit, single-cell letters and nonbreaking spaces in the display only.
	// This forces grapheme iteration with identical source offsets and selection columns.
	const encode = (text: string) =>
		text.replaceAll(" ", "\u00a0").replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 256));
	const decode = (text: string) =>
		text.replaceAll("\u00a0", " ").replace(/[\u0121-\u017e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 256));
	const render = (display: (text: string) => string) => {
		const source = new SelectionSource("[label][ref]");
		const label = new SourceText(source.text).slice(1, 6);
		const link = source.wrap([
			source.generatedPrefix(display("> ")) +
				source.annotate(`${display("la")}\x1b[1m${display("bel")}\x1b[0m`, label) +
				source.atomic(display(" (https://example.test)"), label, "generated"),
		])[0];
		const code = new SelectionSource("a\tbcdef");
		const mapped = code.wrap([
			code.annotate(display("a   bcdef"), new SourceText(code.text).replace(/\t/g, "   ")),
		])[0];
		return [
			link,
			mapped,
			`${display("plain")}\x1b[31m${display(" text ")}\x1b[0m`,
			`${display("before")}\x1b[0m\t界👩‍💻é\u{10eeee}\u0305\x1b[0m${display("after")}`,
			`${mapped} ${link}`,
		];
	};
	const ascii = render(String);
	const unicode = render(encode);
	for (let row = 0; row < ascii.length; row++) {
		for (let start = 0; start < 40; start++) {
			for (const end of [start, start + 1, start + 5, 50]) {
				const selection = [{ row, start, end }];
				assert.equal(copySelectionSource(ascii, selection), decode(copySelectionSource(unicode, selection)));
				if (row + 1 < ascii.length) {
					selection.push({ row: row + 1, start: 0, end });
					assert.equal(copySelectionSource(ascii, selection), decode(copySelectionSource(unicode, selection)));
				}
			}
		}
	}
});

await it("preserves original source for unclosed single-line fenced code blocks", () => {
	for (const original of ["```", "```ts", "   ```ts", "~~~py"]) {
		const md = new Markdown(original, 0, 0, defaultMarkdownTheme);
		const rows = renderForSelectionReader(() => md.render(40));
		assert.equal(copySelectionSource(rows, [{ row: 0, start: 0, end: 40 }]), original);
	}
});
