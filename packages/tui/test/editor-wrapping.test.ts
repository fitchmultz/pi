import assert from "node:assert/strict";
import { it } from "node:test";
import { wordWrapLine } from "../src/components/editor.ts";
import { getGraphemeSegmenter, LinePadding, visibleWidth } from "../src/utils.ts";

await it("wraps terminal glyphs like the grapheme path, including middle-dot CJK breaks", (t) => {
	const simple = "a·b▸cd → hello—world  ┌─│┘•▾ ↑↓ “yes” …";
	const segmenter = getGraphemeSegmenter();
	for (const line of [simple, `${simple}→️👩🏽‍💻éक्‍ष🇯🇵漢字`, "·a·ab·c  d", "a→\u20dd •\u0300 ▸\u200d🌈"]) {
		const segments = [...segmenter.segment(line)];
		for (let width = 4; width <= line.length + 1; width++) {
			assert.deepEqual(wordWrapLine(line, width), wordWrapLine(line, width, segments));
		}
	}
	const calls = t.mock.method(segmenter, "segment");
	wordWrapLine(simple, 8);
	assert.equal(calls.mock.callCount(), 0);
});

await it("passes exact widths through styled glyph rows but measures grapheme boundaries with margins", () => {
	for (const [line, simple] of [
		["\x1b[31m· • → ▸ — ▾ ─\x1b[0m", true],
		["\u0301·→\uFE0F🧑‍💻", false],
		["\u0600", false],
	] as const) {
		const padding = new LinePadding(32, 1);
		const expected = ` ${line} `;
		assert.equal(padding.pad(line, visibleWidth(line)), expected + " ".repeat(32 - visibleWidth(expected)));
		assert.equal(padding.exactWidth, simple);
	}
});

await it("wraps ASCII at exactly the same offsets as pre-segmented graphemes", () => {
	const check = (line: string) => {
		const segments = [...getGraphemeSegmenter().segment(line)];
		for (let width = 1; width <= line.length + 1; width++) {
			assert.deepEqual(wordWrapLine(line, width), wordWrapLine(line, width, segments), `${width}: '${line}'`);
		}
	};
	// Every placement of leading, internal and trailing spaces in up to nine cells.
	for (let length = 1; length <= 9; length++) {
		for (let bits = 0; bits < 1 << length; bits++) {
			check(Array.from({ length }, (_, i) => ((bits & (1 << i)) !== 0 ? " " : "x")).join(""));
		}
	}
	check(`   one   ${"abc~".repeat(64)}  two    `);
});

await it("emits single graphemes wider than maxWidth as their own chunks without infinite recursion", () => {
	const segmenter = getGraphemeSegmenter();
	for (const [line, expected] of [
		["漢", [{ text: "漢", startIndex: 0, endIndex: 1 }]],
		[
			"漢字",
			[
				{ text: "漢", startIndex: 0, endIndex: 1 },
				{ text: "字", startIndex: 1, endIndex: 2 },
			],
		],
		[
			"a漢b",
			[
				{ text: "a", startIndex: 0, endIndex: 1 },
				{ text: "漢", startIndex: 1, endIndex: 2 },
				{ text: "b", startIndex: 2, endIndex: 3 },
			],
		],
		["😀", [{ text: "😀", startIndex: 0, endIndex: 2 }]],
		[
			"a👨‍👩‍👧‍👦b",
			[
				{ text: "a", startIndex: 0, endIndex: 1 },
				{ text: "👨‍👩‍👧‍👦", startIndex: 1, endIndex: 12 },
				{ text: "b", startIndex: 12, endIndex: 13 },
			],
		],
	] as const) {
		assert.deepEqual(wordWrapLine(line, 1), expected);
		assert.deepEqual(wordWrapLine(line, 1, [...segmenter.segment(line)]), expected);
	}
});
