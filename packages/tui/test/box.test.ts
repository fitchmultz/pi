import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { Text } from "../src/components/text.ts";
import type { TuiMouseEvent } from "../src/tui.ts";
import { paddedLineWidths, stripTerminalSequences, visibleWidth } from "../src/utils.ts";

function mousePress(x: number, y: number, width: number, height: number): TuiMouseEvent {
	return {
		type: "press",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

await describe("Box narrow widths", async () => {
	await it("clamps horizontal padding and truncates lines so widths 0, 1, and 2 never overflow", () => {
		const bg = (line: string) => `\x1b[44m${line}\x1b[49m`;
		for (const paddingX of [1, 2, 4]) {
			for (const paddingY of [0, 1]) {
				for (const bgFn of [undefined, bg]) {
					const box = new Box(paddingX, paddingY, bgFn);
					box.addChild(new Text("hello 漢字", 0, 0));
					for (const width of [0, 1, 2, 3, 4]) {
						const lines = box.render(width);
						assert.ok(lines.length > 0);
						for (const line of lines) {
							assert.ok(
								visibleWidth(line) <= width,
								`overflow at width=${width} paddingX=${paddingX}: ${JSON.stringify(line)}`,
							);
							assert.equal(visibleWidth(line), width);
						}
					}
				}
			}
		}
	});

	await it("truncates overflowing child lines and preserves paddedLineWidths fast-path consistency", () => {
		const wideChildLines = ["abcdef", "漢字"];
		paddedLineWidths.set(wideChildLines, 6);
		const box = new Box(2, 0);
		box.addChild({ render: () => wideChildLines, invalidate: () => undefined });

		for (const width of [0, 1, 2, 3]) {
			const lines = box.render(width);
			assert.equal(lines.length, 2);
			for (const line of lines) {
				assert.equal(visibleWidth(line), width);
			}
		}

		// Calling twice hits the cache cleanly and returns identical bounded rows.
		assert.deepEqual(box.render(2).map(stripTerminalSequences), ["ab", "漢"]);
		assert.deepEqual(box.render(1).map(stripTerminalSequences), ["a", " "]);
		assert.deepEqual(box.render(0).map(stripTerminalSequences), ["", ""]);
	});

	await it("keeps handleMouse geometry consistent with clamped horizontal padding at narrow widths", () => {
		const hits: Array<[number, number, number]> = [];
		const region = new MouseRegion(new Text("ab", 0, 0), (event) => {
			hits.push([event.x, event.y, event.width]);
			return { handled: true };
		});
		const box = new Box(1, 1);
		box.addChild(region);

		// At width 2, paddingX=1 clamps to 0 so columns 0 and 1 are content.
		assert.equal(box.render(2).length, 3);
		assert.equal(box.handleMouse(mousePress(0, 1, 2, 3))?.handled, true);
		assert.equal(box.handleMouse(mousePress(1, 1, 2, 3))?.handled, true);

		// At width 1, paddingX=1 clamps to 0 so column 0 is content.
		assert.equal(box.render(1).length, 4);
		assert.equal(box.handleMouse(mousePress(0, 1, 1, 4))?.handled, true);

		// At width 0, nothing is clickable.
		assert.equal(box.render(0).length, 4);
		assert.equal(box.handleMouse(mousePress(0, 1, 0, 4)), undefined);

		assert.deepEqual(hits, [
			[0, 0, 2],
			[1, 0, 2],
			[0, 0, 1],
		]);
	});
});
