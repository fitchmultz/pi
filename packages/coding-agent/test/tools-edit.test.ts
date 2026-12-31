import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyPatch } from "diff";
import { describe, expect, it } from "vitest";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	computeEditsDiff,
	normalizeToLF,
} from "../src/core/tools/edit-diff.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { getTextOutput, useToolDirectory } from "./tools.test-fixtures.ts";

const editTool = wrapToolDefinition(createEditToolDefinition(process.cwd()));

let testDir: string;
useToolDirectory((cwd) => {
	testDir = cwd;
});

describe("edit tool", () => {
	it("should replace text in file", async () => {
		const testFile = join(testDir, "edit-test.txt");
		const originalContent = "Hello, world!";
		writeFileSync(testFile, originalContent);

		const result = await editTool.execute("test-call-5", {
			path: testFile,
			edits: [{ oldText: "world", newText: "testing" }],
		});

		expect(getTextOutput(result)).toContain("Successfully replaced");
		expect(readFileSync(testFile, "utf8")).toBe("Hello, testing!");
		expect(result.details?.diff).toContain("testing");
		expect(result.details?.patch).toContain("--- ");
		expect(result.details?.patch).toContain("+++ ");
		expect(result.details?.patch).toContain("@@");
		expect(result.details?.patch).toContain("-Hello, world!");
		expect(result.details?.patch).toContain("+Hello, testing!");
		expect(applyPatch(originalContent, result.details?.patch ?? "")).toBe("Hello, testing!");
	});

	it("should fail if text not found", async () => {
		const testFile = join(testDir, "edit-test.txt");
		const originalContent = "Hello, world!";
		writeFileSync(testFile, originalContent);

		await expect(
			editTool.execute("test-call-6", {
				path: testFile,
				edits: [{ oldText: "nonexistent", newText: "testing" }],
			}),
		).rejects.toThrow(/Could not find the exact text/);
	});

	it("should include ENOENT when the edit target does not exist", async () => {
		const missingFile = join(testDir, "missing.txt");

		await expect(
			editTool.execute("test-call-6b", {
				path: missingFile,
				edits: [{ oldText: "hello", newText: "world" }],
			}),
		).rejects.toThrow(`Could not edit file: ${missingFile}. Error code: ENOENT.`);
	});

	it("should fail if text appears multiple times", async () => {
		const testFile = join(testDir, "edit-test.txt");
		const originalContent = "foo foo foo";
		writeFileSync(testFile, originalContent);

		await expect(
			editTool.execute("test-call-7", {
				path: testFile,
				edits: [{ oldText: "foo", newText: "bar" }],
			}),
		).rejects.toThrow(/Found 3 occurrences/);
	});

	it("should replace multiple disjoint regions in one call", async () => {
		const testFile = join(testDir, "edit-multi.txt");
		writeFileSync(testFile, "alpha\nbeta\ngamma\ndelta\n");

		const result = await editTool.execute("test-call-8", {
			path: testFile,
			edits: [
				{ oldText: "alpha\n", newText: "ALPHA\n" },
				{ oldText: "gamma\n", newText: "GAMMA\n" },
			],
		});

		expect(getTextOutput(result)).toContain("Successfully replaced 2 block(s)");
		expect(readFileSync(testFile, "utf-8")).toBe("ALPHA\nbeta\nGAMMA\ndelta\n");
		expect(result.details?.diff).toContain("ALPHA");
		expect(result.details?.diff).toContain("GAMMA");
	});

	it("should collapse large unchanged gaps in multi-edit diffs", async () => {
		const testFile = join(testDir, "edit-multi-large-gap.txt");
		const lines = Array.from({ length: 600 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
		writeFileSync(testFile, `${lines.join("\n")}\n`);

		const result = await editTool.execute("test-call-8b", {
			path: testFile,
			edits: [
				{ oldText: "line 100\n", newText: "LINE 100\n" },
				{ oldText: "line 300\n", newText: "LINE 300\n" },
				{ oldText: "line 500\n", newText: "LINE 500\n" },
			],
		});

		const diff = result.details?.diff ?? "";
		expect(diff).toContain("LINE 100");
		expect(diff).toContain("LINE 300");
		expect(diff).toContain("LINE 500");
		expect(diff).toContain("...");
		expect(diff).not.toContain("line 250");
		expect(diff.split("\n").length).toBeLessThan(50);
	});

	it("should match edits against the original file, not incrementally", async () => {
		const testFile = join(testDir, "edit-multi-original.txt");
		writeFileSync(testFile, "foo\nbar\nbaz\n");

		await editTool.execute("test-call-9", {
			path: testFile,
			edits: [
				{ oldText: "foo\n", newText: "foo bar\n" },
				{ oldText: "bar\n", newText: "BAR\n" },
			],
		});

		expect(readFileSync(testFile, "utf-8")).toBe("foo bar\nBAR\nbaz\n");
	});

	it("should fail when edits is empty", async () => {
		const testFile = join(testDir, "edit-empty-edits.txt");
		writeFileSync(testFile, "hello\nworld\n");

		await expect(
			editTool.execute("test-call-11", {
				path: testFile,
				edits: [],
			}),
		).rejects.toThrow(/edits must contain at least one replacement/);
	});

	it("should fail when multi-edit regions overlap", async () => {
		const testFile = join(testDir, "edit-overlap.txt");
		writeFileSync(testFile, "one\ntwo\nthree\n");

		await expect(
			editTool.execute("test-call-12", {
				path: testFile,
				edits: [
					{ oldText: "one\ntwo\n", newText: "ONE\nTWO\n" },
					{ oldText: "two\nthree\n", newText: "TWO\nTHREE\n" },
				],
			}),
		).rejects.toThrow(/overlap/);
	});

	it("should not partially apply edits when one edit fails", async () => {
		const testFile = join(testDir, "edit-no-partial.txt");
		const originalContent = "alpha\nbeta\ngamma\n";
		writeFileSync(testFile, originalContent);

		await expect(
			editTool.execute("test-call-13", {
				path: testFile,
				edits: [
					{ oldText: "alpha\n", newText: "ALPHA\n" },
					{ oldText: "missing\n", newText: "MISSING\n" },
				],
			}),
		).rejects.toThrow(/Could not find/);

		expect(readFileSync(testFile, "utf-8")).toBe(originalContent);
	});

	it("should include EACCES for read-only files", async () => {
		const testFile = join(testDir, "edit-readonly.txt");
		writeFileSync(testFile, "hello\n");
		chmodSync(testFile, 0o444);

		await expect(
			editTool.execute("test-call-14", {
				path: testFile,
				edits: [{ oldText: "hello", newText: "world" }],
			}),
		).rejects.toThrow(`Could not edit file: ${testFile}. Error code: EACCES.`);
	});

	it("should include the original error message for unknown edit access errors", async () => {
		const genericFailureTool = wrapToolDefinition(
			createEditToolDefinition(testDir, {
				operations: {
					access: async () => {
						throw new Error("disk offline");
					},
					readFile: async () => Buffer.from("hello\n", "utf-8"),
					writeFile: async () => {},
				},
			}),
		);

		await expect(
			genericFailureTool.execute("test-call-16", {
				path: "broken.txt",
				edits: [{ oldText: "hello", newText: "world" }],
			}),
		).rejects.toThrow("Could not edit file: broken.txt. Error: disk offline.");
	});

	it("should include ENOENT in diff preview for missing files", async () => {
		const missingFile = join(testDir, "missing-preview.txt");
		const result = await computeEditsDiff(missingFile, [{ oldText: "hello", newText: "world" }], testDir);

		expect(result).toEqual({ error: `Could not edit file: ${missingFile}. Error code: ENOENT.` });
	});

	it("should include EACCES in diff preview for unreadable files", async () => {
		const unreadableFile = join(testDir, "unreadable-preview.txt");
		writeFileSync(unreadableFile, "hello\n");
		chmodSync(unreadableFile, 0o222);

		const result = await computeEditsDiff(unreadableFile, [{ oldText: "hello", newText: "world" }], testDir);

		expect(result).toEqual({ error: `Could not edit file: ${unreadableFile}. Error code: EACCES.` });
	});
});

describe("edit tool fuzzy matching", () => {
	it.each([
		[
			"trailing whitespace",
			"line one   \nline two  \nline three\n",
			"line one\nline two\n",
			"replaced\n",
			"replaced\nline three\n",
		],
		[
			"fullwidth punctuation",
			"你好，世界\n你好（世界）\n",
			"你好,世界\n你好(世界)\n",
			"你好，pi\n你好(pi)\n",
			"你好，pi\n你好(pi)\n",
		],
		[
			"compatibility-equivalent forms",
			"ＡＢＣ１２３\ncafe\u0301\n",
			"ABC123\ncafé\n",
			"XYZ789\ncoffee\n",
			"XYZ789\ncoffee\n",
		],
		[
			"smart single quotes",
			"console.log(\u2018hello\u2019);\n",
			"console.log('hello');",
			"console.log('world');",
			"console.log('world');\n",
		],
		[
			"smart double quotes",
			"const msg = \u201CHello World\u201D;\n",
			'const msg = "Hello World";',
			'const msg = "Goodbye";',
			'const msg = "Goodbye";\n',
		],
		[
			"Unicode dashes",
			"range: 1\u20135\nbreak\u2014here\n",
			"range: 1-5\nbreak-here",
			"range: 10-50\nbreak--here",
			"range: 10-50\nbreak--here\n",
		],
		["non-breaking space", "hello\u00A0world\n", "hello world", "hello universe", "hello universe\n"],
	])("matches %s", async (_name, original, oldText, newText, expected) => {
		const path = join(testDir, "fuzzy.txt");
		writeFileSync(path, original);
		await editTool.execute("fuzzy-edit", { path, edits: [{ oldText, newText }] });
		expect(readFileSync(path, "utf8")).toBe(expected);
	});

	it("should prefer exact match over fuzzy match", async () => {
		const testFile = join(testDir, "exact-preferred.txt");
		// File has both exact and fuzzy-matchable content
		writeFileSync(testFile, "const x = 'exact';\nconst x = \u2018exact\u2019;\n");

		const result = await editTool.execute("test-fuzzy-6", {
			path: testFile,
			edits: [{ oldText: "const x = 'exact';", newText: "const x = 'changed';" }],
		});

		expect(getTextOutput(result)).toContain("Successfully replaced");
		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("const x = 'changed';\nconst x = \u2018exact\u2019;\n");
	});

	it("should detect duplicates after fuzzy normalization", async () => {
		const testFile = join(testDir, "fuzzy-dups.txt");
		// Two lines that are identical after trailing whitespace is stripped
		writeFileSync(testFile, "hello world   \nhello world\n");

		await expect(
			editTool.execute("test-fuzzy-8", {
				path: testFile,
				edits: [{ oldText: "hello world", newText: "replaced" }],
			}),
		).rejects.toThrow(/Found 2 occurrences/);
	});

	it("should support fuzzy matching in multi-edit mode", async () => {
		const testFile = join(testDir, "fuzzy-multi.txt");
		writeFileSync(testFile, "console.log(\u2018hello\u2019);\nhello\u00A0world\n");

		await editTool.execute("test-fuzzy-9", {
			path: testFile,
			edits: [
				{ oldText: "console.log('hello');\n", newText: "console.log('world');\n" },
				{ oldText: "hello world\n", newText: "hello universe\n" },
			],
		});

		expect(readFileSync(testFile, "utf-8")).toBe("console.log('world');\nhello universe\n");
	});

	it("should preserve the correct occurrence when fuzzy replacement equals a nearby line", async () => {
		const testFile = join(testDir, "fuzzy-preserve-duplicate-line.txt");
		const originalContent = ["replace me\u0020\u0020\u0020", "after\u0020\u0020\u0020", ""].join("\n");
		writeFileSync(testFile, originalContent);

		const result = await editTool.execute("test-fuzzy-preserve-duplicate-line", {
			path: testFile,
			edits: [{ oldText: "replace me\n", newText: "after\n" }],
		});

		const expectedContent = ["after", "after\u0020\u0020\u0020", ""].join("\n");
		expect(readFileSync(testFile, "utf-8")).toBe(expectedContent);
		expect(applyPatch(originalContent, result.details?.patch ?? "")).toBe(expectedContent);
	});

	it("should preserve untouched lines and produce an applicable patch for fuzzy multi-edits", async () => {
		const testFile = join(testDir, "fuzzy-preserve-multi.txt");
		const originalContent = [
			"keep before\u0020\u0020",
			"first target\u0020\u0020",
			"first after",
			"keep middle\u0020\u0020\u0020",
			"second target\u0020\u0020",
			"second after",
			"keep after\u0020\u0020",
			"",
		].join("\n");
		writeFileSync(testFile, originalContent);

		const result = await editTool.execute("test-fuzzy-preserve-multi", {
			path: testFile,
			edits: [
				{ oldText: "first target\nfirst after", newText: "FIRST\nFIRST2" },
				{ oldText: "second target\nsecond after", newText: "SECOND\nSECOND2" },
			],
		});

		const expectedContent = [
			"keep before\u0020\u0020",
			"FIRST",
			"FIRST2",
			"keep middle\u0020\u0020\u0020",
			"SECOND",
			"SECOND2",
			"keep after\u0020\u0020",
			"",
		].join("\n");
		expect(readFileSync(testFile, "utf-8")).toBe(expectedContent);
		expect(applyPatch(originalContent, result.details?.patch ?? "")).toBe(expectedContent);
	});
});

describe("edit tool CRLF handling", () => {
	it.each([
		{ ending: "\n", bom: "" },
		{ ending: "\r\n", bom: "" },
		{ ending: "\r\n", bom: "\uFEFF" },
	])("preserves line endings and BOM for %j", async ({ ending, bom }) => {
		const path = join(testDir, "line-endings.txt");
		writeFileSync(path, bom + ["first", "second", "third", ""].join(ending));
		await editTool.execute("preserve-endings", { path, edits: [{ oldText: "second\n", newText: "REPLACED\n" }] });
		expect(readFileSync(path, "utf8")).toBe(bom + ["first", "REPLACED", "third", ""].join(ending));
	});

	it("should detect duplicates across CRLF/LF variants", async () => {
		const testFile = join(testDir, "mixed-endings.txt");

		writeFileSync(testFile, "hello\r\nworld\r\n---\r\nhello\nworld\n");

		await expect(
			editTool.execute("test-crlf-dup", {
				path: testFile,
				edits: [{ oldText: "hello\nworld\n", newText: "replaced\n" }],
			}),
		).rejects.toThrow(/Found 2 occurrences/);
	});

	it("should preserve CRLF line endings and BOM in multi-edit mode", async () => {
		const testFile = join(testDir, "bom-crlf-multi.txt");
		writeFileSync(testFile, "\uFEFFfirst\r\nsecond\r\nthird\r\nfourth\r\n");

		await editTool.execute("test-crlf-multi", {
			path: testFile,
			edits: [
				{ oldText: "second\n", newText: "SECOND\n" },
				{ oldText: "fourth\n", newText: "FOURTH\n" },
			],
		});

		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("\uFEFFfirst\r\nSECOND\r\nthird\r\nFOURTH\r\n");
	});

	it.each(["\r\n", "\n"])("uses the original %j line ending for inserted lines", async (ending) => {
		const path = join(testDir, "inserted-lines.txt");
		writeFileSync(path, ["first", "second", "third"].join(ending));
		await editTool.execute("insert-lines", {
			path,
			edits: [{ oldText: "second\nthird", newText: "2a\r\n2b\nthird!" }],
		});
		expect(readFileSync(path, "utf8")).toBe(["first", "2a", "2b", "third!"].join(ending));
	});

	// #8544
	it("should keep CRLF lines when the first line ends with LF", async () => {
		const testFile = join(testDir, "mixed-lf-first.txt");
		writeFileSync(testFile, "a\nb\r\nX = 1\r\n");

		await editTool.execute("test-mixed-lf-first", {
			path: testFile,
			edits: [{ oldText: "X = 1", newText: "X = 2" }],
		});

		expect(readFileSync(testFile).equals(Buffer.from("a\nb\r\nX = 2\r\n"))).toBe(true);
	});

	// #8544
	it("should keep LF lines when the first line ends with CRLF", async () => {
		const testFile = join(testDir, "mixed-crlf-first.txt");
		writeFileSync(testFile, "a\r\nb\nc");

		await editTool.execute("test-mixed-crlf-first", { path: testFile, edits: [{ oldText: "c", newText: "C" }] });

		expect(readFileSync(testFile).equals(Buffer.from("a\r\nb\nC"))).toBe(true);
	});

	// #8544
	it("should keep a lone CR in an untouched line", async () => {
		const testFile = join(testDir, "lone-cr.txt");
		writeFileSync(testFile, "a\rb\nX = 1\n");

		await editTool.execute("test-lone-cr", { path: testFile, edits: [{ oldText: "X = 1", newText: "X = 2" }] });

		expect(readFileSync(testFile).equals(Buffer.from("a\rb\nX = 2\n"))).toBe(true);
	});

	// #8544
	it("should give inserted lines the line ending of the line they replace in multi-edit mode", async () => {
		const testFile = join(testDir, "mixed-multi.txt");
		writeFileSync(testFile, "lf1\nlf2\ncr1\r\ncr2\r\n");

		await editTool.execute("test-mixed-multi", {
			path: testFile,
			edits: [
				{ oldText: "lf1\n", newText: "A\nB\n" },
				{ oldText: "cr1\n", newText: "C\nD\n" },
			],
		});

		expect(readFileSync(testFile).equals(Buffer.from("A\nB\nlf2\nC\r\nD\r\ncr2\r\n"))).toBe(true);
	});

	// #8544
	it("should keep untouched line endings when fuzzy matching widens the edit to whole lines", async () => {
		const testFile = join(testDir, "mixed-fuzzy.txt");
		writeFileSync(testFile, "a\r\nfoo   \r\nb\n");

		await editTool.execute("test-mixed-fuzzy", { path: testFile, edits: [{ oldText: "foo\n", newText: "FOO\n" }] });

		expect(readFileSync(testFile).equals(Buffer.from("a\r\nFOO\r\nb\n"))).toBe(true);
	});

	// A kept CR and an LF meeting at a splice seam must not merge into one CRLF line break.
	it("should not merge a kept lone CR with a line feed after it", async () => {
		const cases = [
			// Inserted text starting with LF after a kept lone CR.
			{ edit: { oldText: "b", newText: "\nB" }, written: "a\r\n\nB\nc", diffed: "a\n\nB\nc" },
			// Deleted text between a kept lone CR and a kept LF.
			{ edit: { oldText: "b", newText: "" }, written: "a\r\n\nc", diffed: "a\n\nc" },
		];
		for (const [index, { edit, written, diffed }] of cases.entries()) {
			const testFile = join(testDir, `cr-seam-${index}.txt`);
			writeFileSync(testFile, "a\rb\nc");

			const result = await editTool.execute("test-cr-seam", { path: testFile, edits: [edit] });

			expect(readFileSync(testFile).equals(Buffer.from(written))).toBe(true);
			expect(applyPatch("a\nb\nc", result.details?.patch ?? "")).toBe(diffed);
		}
	});

	it("should write content that normalizes to the diffed content for random mixed line endings", () => {
		let seed = 1;
		const random = (n: number): number => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			// The high bits: the low bits of this generator repeat with a short period.
			return Math.floor((seed / 0x80000000) * n);
		};
		const endings = ["\n", "\r\n", "\r", ""];
		for (let run = 0; run < 3000; run++) {
			let original = "";
			for (let line = random(12) + 1; line > 0; line--) {
				original += `w${random(100)}${random(5) === 0 ? "  " : ""}${endings[random(4)]}`;
			}
			const normalized = normalizeToLF(original);
			const start = random(normalized.length);
			const oldText = normalized.slice(start, start + 1 + random(12));
			const newText = ["", "\n", "X\n", "\nY", "\r", "Z"][random(6)];
			let applied: ReturnType<typeof applyEditsToNormalizedContent>;
			try {
				applied = applyEditsToNormalizedContent(normalized, [{ oldText, newText }], "f.txt");
			} catch {
				continue; // duplicate, not found or no change
			}

			expect(normalizeToLF(applyReplacementsToOriginal(original, applied.replacements))).toBe(applied.newContent);
		}
	});
});
