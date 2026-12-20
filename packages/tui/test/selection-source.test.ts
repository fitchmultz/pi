import assert from "node:assert/strict";
import { it } from "node:test";
import { alignSourceText, copySelectionSource, SelectionSource, SourceText } from "../src/selection-source.ts";

it("slices only the intersecting spans without changing atomic replacements or unmapped gaps", () => {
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

it("retains the original order when callers supply unordered spans", () => {
	const spans = [
		{ start: 3, end: 5, sourceStart: 0, sourceEnd: 2 },
		{ start: 0, end: 2, sourceStart: 3, sourceEnd: 5 },
	];
	assert.deepEqual(new SourceText("ab cd", spans).slice(0, 2).spans, [spans[1]]);
});

it("copies ASCII ranges like equivalent one-cell Unicode graphemes", () => {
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
