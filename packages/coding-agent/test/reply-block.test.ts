import { describe, expect, test } from "vitest";
import { parseReplyBlock } from "../src/headless.ts";
import { formatReplyBlock } from "../src/index.ts";

describe("reply blocks", () => {
	test("quotes blank lines, indentation and nested quotes without rewriting the reply", () => {
		const quote = "測試\n\n  const n = 1;\n> existing quote";
		const reply = "  nice\n\n> my own quote\n";
		const text = formatReplyBlock(quote, reply);
		expect(text).toBe(`Replying to:\n> 測試\n>\n>   const n = 1;\n> > existing quote\n\n${reply}`);
		expect(parseReplyBlock(text)).toEqual({ quote, reply });
	});

	test("recognizes an empty draft body before and after submission trims the separator", () => {
		const draft = formatReplyBlock("earlier sentence", "");
		expect(draft).toBe("Replying to:\n> earlier sentence\n\n");
		for (const text of [draft, draft.trim()]) {
			expect(parseReplyBlock(text)).toEqual({ quote: "earlier sentence", reply: "" });
		}
	});

	test.each([
		"> quote\n\nnice",
		"Example:\nReplying to:\n> text\n\nnice",
		"Replying to: your question",
		"Replying to:\n> sentence\nnot quoted\n\nnice",
		"Replying to:\n>no space\n\nnice",
		"Replying to:\n>\n\nnice",
	])("leaves ordinary or incomplete text alone: %j", (text) => {
		expect(parseReplyBlock(text)).toBeNull();
	});
});
