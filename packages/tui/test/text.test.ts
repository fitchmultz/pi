import assert from "node:assert";
import { describe, it } from "node:test";
import { Text } from "../src/components/text.ts";
import { stripSelectionMetadata } from "../src/selection-markers.ts";
import { copySelectionSource, renderForSelectionReader } from "../src/selection-source.ts";

describe("Text", () => {
	it("keeps its wrapped lines when the same text is set again", () => {
		const text = new Text("hello world", 0, 0);
		const lines = text.render(5);
		text.setText("hello world");
		assert.strictEqual(text.render(5), lines);
	});

	it("formats only retained rows while counting wrapped rows past the preview", () => {
		let calls = 0;
		const text = new Text("first\nsecond\nabcdefghijk", 0, 0, (line) => {
			calls++;
			return line;
		});
		const narrow = text.renderPrefix(5, 1);
		assert.deepStrictEqual(narrow.lines, ["first"]);
		assert.strictEqual(narrow.total, 6);
		assert.strictEqual(text.renderPrefix(10, 1).total, 4);
		assert.strictEqual(calls, 2);
	});

	it("matches full wrapping and counts hidden rows across resizes and selection readers", () => {
		const input =
			"\x1b[31mred\r\n\x1b]8;;https://example.org\x07a\tb 👩‍🔬\n链接\x1b]8;;\x07\n\nverylongword\x1b[0m  ";
		const preview = new Text(input, 1, 1);
		const full = new Text(input, 1, 1);
		for (const limit of [0, 3, 6, 100]) {
			for (const width of [12, 4, 20, 1, 12]) {
				const expected = full.render(width);
				const result = preview.renderPrefix(width, limit);
				assert.strictEqual(result.total, expected.length);
				assert.deepStrictEqual(result.lines.map(stripSelectionMetadata), expected.slice(0, limit));
				assert.strictEqual(preview.renderPrefix(width, limit).lines, result.lines);
			}
		}
		renderForSelectionReader(() => {
			const result = preview.renderPrefix(12, 3);
			assert.ok(result.lines[1]?.includes("\x1b]pi:"));
			const resized = preview.renderPrefix(20, 3);
			assert.strictEqual(copySelectionSource(resized.lines, [{ row: 2, start: 1, end: 6 }]), "a\tb");
		});
		assert.deepStrictEqual(preview.renderPrefix(20, 3).lines, full.render(20).slice(0, 3));
		assert.deepStrictEqual(preview.render(20), full.render(20));
		preview.setText("next");
		assert.deepStrictEqual(preview.renderPrefix(6, 2).lines, ["      ", " next "]);
		assert.deepStrictEqual(preview.render(6), ["      ", " next ", "      "]);
	});
});
