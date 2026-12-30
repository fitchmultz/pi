// The selected passage's Markdown, without a browser.

import assert from "node:assert/strict";
import { it } from "node:test";
import { messageParts, plainText, selectionMarkdown } from "../quote-text.ts";

await Promise.allSettled([
	it("drops outer whitespace and keeps the paragraph breaks in a selected passage", () => {
		assert.equal(
			selectionMarkdown(" \r\nFirst paragraph.\r\n\r\nSecond paragraph. \t", "text"),
			"First paragraph.\n\nSecond paragraph.",
		);
		assert.equal(selectionMarkdown("\n \t ", "code"), "");
	}),
	it("fences selected code without losing indentation or closing on backticks within it", () => {
		const code = selectionMarkdown("\nif (ready) {\r\n  print('```');\r\n}\n", "code");
		assert.equal(code, "````\nif (ready) {\n  print('```');\n}\n````");
		assert.equal(
			selectionMarkdown("\r\n    for x in items:\r\n        print(x)\r\n", "code"),
			"```\n    for x in items:\n        print(x)\n```",
		);
	}),
	it("round-trips widened code fences through blockquotes and keeps shorter and mismatched fences as code", () => {
		const markdown = selectionMarkdown("    let x = true;\n```\n~~~~\n# **not prose**", "code");
		const sent = markdown
			.split("\n")
			.map((line) => `> ${line}`)
			.join("\n");
		const quote = messageParts(sent).at(0);
		assert.equal(quote?.kind, "quote");
		assert.equal(quote.text, "````\n    let x = true;\n```\n~~~~\n# **not prose**\n````");
		assert.equal(plainText(quote.text), "let x = true; ``` ~~~~ # **not prose**");
	}),
]);
