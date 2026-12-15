import assert from "node:assert";
import { describe, it } from "node:test";
import { SELECTION_SOURCE_END, selectionRunMarker } from "../src/selection-markers.ts";
import { extractSegments, sliceByColumn, sliceWithWidth } from "../src/utils.ts";

// https://github.com/earendil-works/pi/issues/10169
describe("sliceByColumn ANSI order regression", () => {
	it("keeps a reset at the slice start after earlier style codes", () => {
		const line = "\x1b[32mfoo\x1b[39m bar";
		assert.strictEqual(sliceByColumn(line, 3, 4, true), "\x1b[32m\x1b[39m bar");
	});

	it("does not leak color into text after a highlighted token", () => {
		const line = "Another \x1b[35malpha\x1b[39m line with \x1b[35mbeta\x1b[39m later.";
		const after = sliceByColumn(line, 13, 100, true);
		assert.strictEqual(after, "\x1b[35m\x1b[39m line with \x1b[35mbeta\x1b[39m later.");
	});
});

describe("OSC 8 column boundaries", () => {
	it("closes links opened inside or inherited by a slice, including at the exact label width", () => {
		for (const terminator of ["\x07", "\x1b\\"]) {
			const open = `\x1b]8;id=label;https://x.io${terminator}`;
			const close = `\x1b]8;;${terminator}`;
			const line = `${open}abcdef${close}`;
			const slices = [
				[0, 3, "abc"],
				[2, 2, "cd"],
				[3, 3, "def"],
				[0, 6, "abcdef"],
			] as const;
			for (const [start, length, label] of slices) {
				const text = `${open}${label}${close}`;
				assert.strictEqual(sliceByColumn(line, start, length), text);
				assert.deepStrictEqual(sliceWithWidth(line, start, length), { text, width: length });
			}
			assert.strictEqual(sliceByColumn(`${line}!`, 0, 7), `${line}!`);
			assert.strictEqual(sliceByColumn(line, 9, 2), "");
			assert.strictEqual(sliceByColumn(`${open}a界b${close}`, 1, 2, true), `${open}界${close}`);
		}
	});

	it("closes a clipped link before ending selection metadata", () => {
		const marker = selectionRunMarker({ kind: "identity", id: 3, offset: 0 });
		const line = `${marker}\x1b]8;;https://x.io\x07abcdef\x1b]8;;\x07${SELECTION_SOURCE_END}`;
		assert.ok(sliceByColumn(line, 1, 3).endsWith(`bcd\x1b]8;;\x07${SELECTION_SOURCE_END}`));
	});

	it("closes links independently on both sides of an overlay", () => {
		const open = "\x1b]8;id=overlay;https://x.io\x07";
		const close = "\x1b]8;;\x07";
		assert.deepStrictEqual(extractSegments(`${open}abcdef${close}`, 2, 4, 2), {
			before: `${open}ab${close}`,
			beforeWidth: 2,
			after: `${open}ef${close}`,
			afterWidth: 2,
		});
		assert.strictEqual(extractSegments(`${open}ab${close}界cd`, 3, 4, 2).before, `${open}ab${close}`);
	});
});
