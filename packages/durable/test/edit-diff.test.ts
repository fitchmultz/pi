import { applyPatch } from "diff";
import { describe, expect, it } from "vitest";
import { applyEditsToNormalizedContent, generateEditDiff, normalizeForFuzzyMatch } from "../src/tools/edit-diff.ts";

describe("fuzzy edit matching", () => {
	it("keeps normalization across combining characters and trims only at LF or EOF", () => {
		const clean = "const x = 1;\n".repeat(6000);
		const longLine = `ﬃ${"x".repeat(65535)}e\u0301`;
		expect(normalizeForFuzzyMatch(`${clean}${longLine} \t\nline \r\n${clean}“end”\u2028`)).toBe(
			`${clean}ffi${"x".repeat(65535)}é\nline \r\n${clean}"end"`,
		);
	});

	it("counts non-overlapping fuzzy duplicates even for exact matches and literal metacharacters", () => {
		const edits = [
			{ oldText: "[.]", newText: "first" },
			{ oldText: "aaa", newText: "second" },
		];
		expect(() => applyEditsToNormalizedContent("[.]aaaaaaaａａ", edits, "f")).toThrow(
			"Found 3 occurrences of edits[1] in f.",
		);
		expect(applyEditsToNormalizedContent("[.]aaaa", edits, "f").newContent).toBe("firstseconda");
	});

	it("finds overlapping targets independently and reports normalization errors in edit order", () => {
		const edits = [
			{ oldText: "ab", newText: "A" },
			{ oldText: "bc", newText: "B" },
		];
		expect(() => applyEditsToNormalizedContent("abc", edits, "f")).toThrow("edits[0] and edits[1] overlap");
		expect(() => applyEditsToNormalizedContent("abc", [...edits, { oldText: "abc", newText: "C" }], "f")).toThrow(
			"edits[0] and edits[2] overlap",
		);
		expect(() => applyEditsToNormalizedContent("ﬃ", [{ oldText: "fi", newText: "I" }, ...edits], "f")).toThrow(
			"Cannot split a Unicode normalization expansion",
		);
	});

	it("matches replacements too large for a combined regular expression", () => {
		const prefix = "a".repeat(65536);
		const edits = [
			{ oldText: `${prefix}X`, newText: "1" },
			{ oldText: `${prefix}Y`, newText: "2" },
		];
		expect(applyEditsToNormalizedContent(`${prefix}Y${prefix}X`, edits, "f").newContent).toBe("21");
	});

	it("maps out-of-order edits sharing long prefixes through trimmed and expanded lines", () => {
		const prefix = "a long shared prefix: ";
		const gap = "ﬃ  \n".repeat(100);
		const original = `${prefix}“one”  \n${gap}${prefix}“two”  \n`;
		const edits = [
			{ oldText: `${prefix}"two"`, newText: "2" },
			{ oldText: `${prefix}"one"\n`, newText: "1\n" },
		];
		const { newContent, replacements } = applyEditsToNormalizedContent(original, edits, "f");
		expect(newContent).toBe(`1\n${gap}2  \n`);
		expect(applyPatch(original, generateEditDiff("f", original, newContent, replacements).patch)).toBe(newContent);
	});

	it("preserves baseline whitespace-only oldText behavior when absent or literally matched", () => {
		expect(() => applyEditsToNormalizedContent("ab", [{ oldText: "   ", newText: "X" }], "f")).toThrow(
			"Could not find the exact text in f.",
		);
		expect(() => applyEditsToNormalizedContent(" ", [{ oldText: "   ", newText: "X" }], "f")).toThrow(
			"Could not find the exact text in f.",
		);
		expect(() => applyEditsToNormalizedContent("hello", [{ oldText: "   ", newText: "X" }], "f")).toThrow(
			"Could not find the exact text in f.",
		);
		expect(applyEditsToNormalizedContent("   ", [{ oldText: "   ", newText: "X" }], "f").newContent).toBe("X");
		expect(() => applyEditsToNormalizedContent("a   b", [{ oldText: "   ", newText: "X" }], "f")).toThrow(
			"Found 4 occurrences of the text in f.",
		);
	});

	it("counts repetitive and multi-edit duplicates via bounded indexOf without rescanning", () => {
		const content = `${"0".repeat(1024 * 1024)}end\nalpha\nbeta\ngamma\ndelta`;
		const zeros = "0".repeat(4096);
		expect(() =>
			applyEditsToNormalizedContent(
				content,
				[
					{ oldText: zeros, newText: "Z" },
					{ oldText: "end", newText: "END" },
				],
				"zeros.txt",
			),
		).toThrow("Found 256 occurrences of edits[0] in zeros.txt.");
		expect(() =>
			applyEditsToNormalizedContent(
				content,
				[
					{ oldText: "alpha", newText: "ALPHA" },
					{ oldText: "beta", newText: "BETA" },
					{ oldText: "gamma", newText: "GAMMA" },
					{ oldText: "delta", newText: "DELTA" },
					{ oldText: "end", newText: "END" },
					{ oldText: zeros, newText: "Z" },
				],
				"zeros.txt",
			),
		).toThrow("Found 256 occurrences of edits[5] in zeros.txt.");

		const manyDuplicates = Array.from({ length: 512 }, (_, index) => ({
			oldText: `item${1000 + index}`,
			newText: `next${1000 + index}`,
		}));
		const repeatedItems =
			`${manyDuplicates.map((edit) => edit.oldText).join(" ")} `.repeat(2) + "x".repeat(4 * 1024 * 1024);
		expect(() => applyEditsToNormalizedContent(repeatedItems, manyDuplicates, "items.txt")).toThrow(
			"Found 2 occurrences of edits[0] in items.txt.",
		);
	});
});
