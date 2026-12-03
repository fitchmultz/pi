import assert from "node:assert";
import { describe, it } from "node:test";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "../src/utils.ts";

describe("visibleWidth", () => {
	it("measures styled ASCII without counting escape sequences", () => {
		assert.strictEqual(visibleWidth("\x1b[38;5;4mhello\x1b[39m world"), 11);
		assert.strictEqual(visibleWidth("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), 4);
		assert.strictEqual(visibleWidth("\x1b]133;A\x1b\\prompt"), 6);
		assert.strictEqual(visibleWidth("\x1b_pi:c\x07cursor"), 6);
	});

	it("parses full ECMA-48 CSI final bytes without swallowing visible text", () => {
		assert.strictEqual(visibleWidth("\x1b[?25lHello mom!"), 10);
		assert.strictEqual(stripTerminalSequences("\x1b[?25lHello mom!\x1b[?25h"), "Hello mom!");
		assert.strictEqual(sliceByColumn("\x1b[?25lHello mom!\x1b[?25h", 0, 5, true), "\x1b[?25lHello");
		assert.strictEqual(visibleWidth("\x1b[2 qHello\x1b[0 q"), 5);
		assert.strictEqual(visibleWidth("\x1b[200~pasted\x1b[201~"), 6);
		assert.strictEqual(visibleWidth("\x1b[@insert"), 6);
	});

	it("does not swallow visible text after malformed CSI bytes", () => {
		assert.strictEqual(stripTerminalSequences("\x1b[31\nHello"), "\x1b[31\nHello");
		assert.strictEqual(visibleWidth("\x1b[31\x7fHello"), 8);
		assert.strictEqual(stripTerminalSequences("\x1b[31\x1b[32mHello\x1b[0m"), "\x1b[31Hello");
	});

	it("counts tabs as three columns in styled text", () => {
		assert.strictEqual(visibleWidth("\x1b[1ma\tb\x1b[22m"), 5);
	});

	it("measures styled non-ASCII text", () => {
		assert.strictEqual(visibleWidth("\x1b[31m日本\x1b[39m ok"), 7);
		assert.strictEqual(visibleWidth("\x1b[31m─→\x1b[39m"), 2);
	});

	it("treats unterminated escape sequences as zero-width control characters", () => {
		assert.strictEqual(visibleWidth("\x1b[31"), 3);
		assert.strictEqual(visibleWidth("a\x1b"), 1);
	});
});
