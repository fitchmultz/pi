import assert from "node:assert/strict";
import { it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

await it("renders the same with and without unused shell and math extensions, including across edits", () => {
	const markdown = new Markdown("", 0, 0, defaultMarkdownTheme);
	for (const text of [
		"Styled **text** and *emphasis* with `code` and ~~deletions~~.",
		String.raw`Escaped \* and \(x^2\) plus \[y^3\].`,
		`Shell "$HOME/bin/$USER" and math $x^2$.`,
		String.raw`Both "$HOME" and \(x^2\).`,
		"Styled **text** and *emphasis* with `code` and ~~deletions~~.",
	]) {
		markdown.setText(text);
		// The trailing comment activates all extensions, then is removed before rendering.
		const full = new Markdown(`${text}\n\n<!-- $ \\ -->`, 0, 0, defaultMarkdownTheme);
		for (const width of [12, 80]) {
			assert.deepEqual(markdown.render(width), full.render(width));
		}
	}
});
