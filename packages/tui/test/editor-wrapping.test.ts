import assert from "node:assert/strict";
import { it } from "node:test";
import { wordWrapLine } from "../src/components/editor.ts";
import { getGraphemeSegmenter } from "../src/utils.ts";

it("wraps ASCII at exactly the same offsets as pre-segmented graphemes", () => {
	const check = (line: string) => {
		const segments = [...getGraphemeSegmenter().segment(line)];
		for (let width = 1; width <= line.length + 1; width++) {
			assert.deepEqual(wordWrapLine(line, width), wordWrapLine(line, width, segments), `${width}: '${line}'`);
		}
	};
	// Every placement of leading, internal and trailing spaces in up to nine cells.
	for (let length = 1; length <= 9; length++) {
		for (let bits = 0; bits < 1 << length; bits++) {
			check(Array.from({ length }, (_, i) => (bits & (1 << i) ? " " : "x")).join(""));
		}
	}
	check(`   one   ${"abc~".repeat(64)}  two    `);
});
