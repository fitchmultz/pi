import assert from "node:assert";
import { describe, it } from "node:test";
import {
	getGraphemeSegmenter,
	hasVisibleText,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
} from "../src/utils.ts";

describe("hasVisibleText", () => {
	const invisible = [
		"",
		" \t\r\n",
		"\u00a0",
		"\u3000",
		"\u0000\u0007\u001f\u007f\u0085",
		"\x1b",
		"\t\x1b[32m \u200d\x1b[0m",
		"\ufeff",
		"\u00ad",
		"\u034f",
		"\u180e",
		"\u061c",
		"\uffa0",
		"\u115f",
		"\u1160",
		"\u3164",
		"\u{e0001}\u{e0061}\u{e007f}",
		"\u200b \u200b",
		"\u200b\u00a0\u200b",
		" \u200d",
		" \ufe0f",
		"\u00a0\u0301",
		"\x1b[31m\x1b[0m",
		"\x1b[31m \x1b[0m",
		"\x1b]8;;https://example.com\x07\x1b]8;;\x07",
		"\x1b]8;;https://example.com\x1b\\ \x1b]8;;\x1b\\",
	];
	for (const [start, end] of [
		[0x200b, 0x200f],
		[0x2028, 0x202f],
		[0x2060, 0x206f],
	]) {
		for (let code = start; code <= end; code++) invisible.push(String.fromCodePoint(code));
	}
	for (const text of invisible) {
		const codes = Array.from(text, (char) => `U+${char.codePointAt(0)!.toString(16)}`).join(" ");
		it(`ignores ${codes || "empty text"}`, () => assert.strictEqual(hasVisibleText(text), false));
	}

	for (const text of [
		"hello",
		"\x1b[31",
		"\x00\x1b[31m界\x1b[0m",
		"!",
		"---",
		"界",
		"👨‍👩‍👧‍👦",
		"❤️",
		"🇨🇦",
		"👩🏾‍💻",
		"\u093e",
		"e\u0301",
		"\u2800",
		"\u200ba\u200b",
		"\x1b[31m x \x1b[0m",
		"\x1b]8;;https://example.com\x07link\x1b]8;;\x07",
	]) {
		it(`finds visible text in ${JSON.stringify(text)}`, () => assert.strictEqual(hasVisibleText(text), true));
	}

	it("stops at the first visible ASCII character without segmenting the rest of a styled message", (t) => {
		const segment = t.mock.method(getGraphemeSegmenter(), "segment");
		assert.strictEqual(hasVisibleText("\t\x1b[1m e\u0301\x1b[0m"), true);
		assert.strictEqual(segment.mock.callCount(), 0);
	});
});

describe("visibleWidth", () => {
	it("does not rescan an unterminated string tail for each ANSI introducer", () => {
		const malformed = "\x1b]a\x1b_b\x1bPc".repeat(4000);
		const charCodeAt = String.prototype.charCodeAt;
		let reads = 0;
		String.prototype.charCodeAt = function (this: string, index: number) {
			if (this === malformed && ++reads > malformed.length * 8) {
				throw new Error("ANSI scanning revisited the unterminated tail");
			}
			return charCodeAt.call(this, index);
		};
		try {
			assert.equal(stripTerminalSequences(malformed), malformed);
			assert.equal(visibleWidth(malformed), 24_000);
		} finally {
			String.prototype.charCodeAt = charCodeAt;
		}
	});

	it("keeps finding valid CSI and OSC after unterminated control strings", () => {
		const prefix = "\x1b]a\x1b_b\x1bPc";
		for (const terminator of ["\x07", "\x1b\\"]) {
			const link = `\x1b]8;;https://example.com${terminator}`;
			const text = `${prefix}\x1b[31mX${link}Y`;
			assert.equal(stripTerminalSequences(text), `${prefix}XY`);
			assert.equal(visibleWidth(text), 8);
			assert.ok(sliceByColumn(text, 7, 1).includes(`${link}Y`));
		}
		assert.equal(stripTerminalSequences("A\x1bPtmux;\x1b\x1b_Gf=100;data\x1b\x1b\\\x1b\\Z"), "AZ");
	});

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

describe("visibleWidth of framed lines", () => {
	it("measures distinct framed rows without grapheme segmentation", (t) => {
		// Regression for #12869: framed transcripts exceed the whole-line width cache.
		const segment = t.mock.method(getGraphemeSegmenter(), "segment");
		for (let i = 0; i < 1024; i++) {
			assert.strictEqual(visibleWidth(`\x1b[31m│ row ${String(i).padStart(4, "0")} │\x1b[0m`), 12);
		}
		assert.strictEqual(segment.mock.callCount(), 0);
	});

	it("measures distinct rows with standalone non-ASCII text without grapheme segmentation", (t) => {
		// #12869: one non-box character (é, →, CJK) must not send the whole line to Intl.Segmenter.
		const segment = t.mock.method(getGraphemeSegmenter(), "segment");
		for (let i = 0; i < 1024; i++) {
			assert.strictEqual(visibleWidth(`\x1b[31m│ café → 日本 ${String(i).padStart(4, "0")} │\x1b[0m`), 20);
		}
		assert.strictEqual(segment.mock.callCount(), 0);
	});

	it("counts every box drawing and block element as one column", () => {
		let blocks = "";
		for (let code = 0x2500; code <= 0x259f; code++) blocks += String.fromCharCode(code);
		assert.strictEqual(visibleWidth(blocks), 160);
		assert.strictEqual(visibleWidth("╭─╮\t█░"), 8);
		assert.strictEqual(visibleWidth("\x1b]8;;https://example.com\x07│link│\x1b]8;;\x07"), 6);
	});

	it("keeps complex graphemes on the Unicode width path", () => {
		assert.strictEqual(visibleWidth("│\u0301│"), 2);
		assert.strictEqual(visibleWidth("─\u093e"), 2);
		assert.strictEqual(visibleWidth("│日本│"), 6);
		assert.strictEqual(visibleWidth("│👩‍💻│"), 4);
		assert.strictEqual(visibleWidth("│❤️│"), 4);
		assert.strictEqual(visibleWidth("café e\u0301 →"), 8);
	});
});
