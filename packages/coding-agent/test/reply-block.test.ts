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

	test("keeps an intro and each answer separate from all quoted passages", () => {
		const text = "Intro\n\nReplying to:\n> Alpha\n\nA\n\nReplying to:\n> Beta\n>\n> Gamma\n\nB";
		expect(parseReplyBlock(text)).toEqual({
			quote: "Alpha\n\nBeta\n\nGamma",
			reply: "Intro\n\nA\n\nB",
			parts: [
				{ quote: null, reply: "Intro" },
				{ quote: "Alpha", reply: "A" },
				{ quote: "Beta\n\nGamma", reply: "B" },
			],
		});
	});

	test("keeps a later unanswered quote out of owner words, including after submission", () => {
		const text = "Replying to:\n> Alpha\n\nA\n\nReplying to:\n> Beta";
		for (const draft of [text, `${text}\n\n`]) {
			expect(parseReplyBlock(draft)).toEqual({
				quote: "Alpha\n\nBeta",
				reply: "A",
				parts: [
					{ quote: "Alpha", reply: "A" },
					{ quote: "Beta", reply: "" },
				],
			});
		}
	});

	test("keeps ordinary headers and unquoted lines intact before a valid block", () => {
		const intro = "Example:\nReplying to:\n> text\n\nReplying to:\nnot a quote";
		expect(parseReplyBlock(`${intro}\n\nReplying to:\n> actual\n\n  yes`)).toEqual({
			quote: "actual",
			reply: `${intro}\n\n  yes`,
			parts: [
				{ quote: null, reply: intro },
				{ quote: "actual", reply: "  yes" },
			],
		});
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
