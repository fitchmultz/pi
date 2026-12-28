import assert from "node:assert/strict";
import { it } from "node:test";
import { AltScreenSearchIndex, findAltScreenSearchMatches } from "../src/alt-screen-search.ts";
import { stripTerminalSequences } from "../src/utils.ts";

await it("matches a fresh search after appending, truncating and editing a transcript in place", () => {
	const index = new AltScreenSearchIndex();
	const lines: string[] = [];
	const rows = ["", "   ", "\t", "\x1b[0m", "foo  ", "  BAR", "👩‍💻é", "a界\tb", "\x1b[32mfoo\x1b[0m bar"];
	let seed = 42;
	const random = (limit: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * limit);
	};
	for (let step = 0; step < 400; step++) {
		const row = rows[random(rows.length)];
		const position = random(lines.length + 1);
		switch (random(5)) {
			case 0:
				lines.length = position;
				break;
			case 1:
				lines[position] = row;
				break;
			case 2:
				lines.splice(position, 0, row);
				break;
			default:
				lines.push(row);
		}
		// The whole transcript as a query forces a match across every nonempty join.
		for (const query of [lines.map(stripTerminalSequences).join("\n"), "foo  bar", "👩‍💻", "a界 b", ""]) {
			const { matches } = index.search(lines, query);
			assert.deepEqual(matches, findAltScreenSearchMatches(lines, query), `step ${step}, query ${query}`);
			assert.equal(index.search(lines, query).matches, matches);
		}
	}
});
