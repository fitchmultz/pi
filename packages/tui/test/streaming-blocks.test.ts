import assert from "node:assert/strict";
import { it, test } from "node:test";
import { Box } from "../src/components/box.ts";
import { Markdown } from "../src/components/markdown.ts";
import { Text } from "../src/components/text.ts";
import { stripSelectionMetadata } from "../src/selection-markers.ts";
import { copySelectionSource, renderForSelectionReader } from "../src/selection-source.ts";
import { Container } from "../src/tui.ts";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../src/utils.ts";
import { defaultMarkdownTheme as theme } from "./test-themes.ts";

await it("reuses padded child rows even when a streaming sibling moves them", () => {
	const head = new Text("start", 0, 0);
	let reads = 0;
	const stable = ["stable", "rows"];
	Object.defineProperty(stable, 0, {
		get: () => {
			reads++;
			return "stable";
		},
	});
	const nested = new Container();
	nested.addChild({ render: () => stable, invalidate: () => undefined });
	const box = new Box(1, 0);
	box.addChild(head);
	box.addChild(nested);
	const before = box.render(20);
	reads = 0;
	head.setText("first\nsecond");
	const after = box.render(20);
	assert.deepEqual(after.slice(2), before.slice(1));
	assert.equal(reads, 0);
	box.setPaddingX(2);
	assert.equal(box.render(20)[2], "  stable".padEnd(20));
	assert.equal(box.render(14)[2], "  stable".padEnd(14));
	assert.equal(reads, 2);
});

await it("paints each occurrence of shared child lines in a Box with custom row styling", () => {
	class NumberedBox extends Box {
		row = 0;
		protected override renderPaddedLine(line: string): string {
			return `${++this.row}: ${line}`;
		}
	}
	const box = new NumberedBox(0, 0);
	const repeated = ["same"];
	const child = { render: () => repeated, invalidate: () => undefined };
	box.addChild(child);
	box.addChild(child);
	assert.deepEqual(box.render(12), ["1: same", "2: same"]);
});

await test("growing Markdown blocks", async (suite) => {
	await suite.test("keeps the original four arguments and output for custom highlighters", () => {
		const calls: unknown[][] = [];
		const custom = {
			...theme,
			highlightCode: (...args: unknown[]) => {
				calls.push(args);
				return ["custom empty code"];
			},
		};
		const md = new Markdown("```t", 1, 0, custom, undefined, { isStreaming: () => true });
		assert.match(md.render(32)[1], /custom empty code/);
		assert.deepEqual(calls, [["", "t", undefined, true]]);
		md.setText("```ts\nlet x\n```");
		md.render(32);
		assert.deepEqual(calls[1], ["let x", "ts", ["custom empty code"], false]);
	});

	await suite.test("wraps and paints only changed fence rows, but repaints on resize and invalidation", () => {
		let paints = 0;
		const style = {
			bgColor: (line: string) => {
				paints++;
				return `\x1b[44m${line}\x1b[49m`;
			},
		};
		const prefix = `\`\`\`text\n${"wide content with spaces ".repeat(10)}\nlast`;
		const md = new Markdown(prefix, 1, 0, theme, style);
		const before = md.render(22);
		assert.equal(paints, before.length);
		md.setText(`${prefix}!`);
		paints = 0;
		const after = md.render(22);
		assert.equal(paints, 1);
		assert.deepEqual(after, new Markdown(`${prefix}!`, 1, 0, theme, style).render(22));
		paints = 0;
		assert.equal(md.render(16).length, paints);
		md.invalidate();
		paints = 0;
		assert.equal(md.render(16).length, paints);
	});

	await suite.test("reuses completed table cells and reflows them if a partial cell changes column widths", () => {
		const seen: string[] = [];
		const counting = {
			...theme,
			code(text: string) {
				seen.push(text);
				return theme.code(text);
			},
		};
		let source = "| Left | Right |\n|---|---|\n| `complete` | a long word here |\n| x | y";
		const md = new Markdown(source, 1, 0, counting);
		md.render(31);
		assert.deepEqual(seen, ["complete"]);
		for (const chunk of [
			"z",
			" |\n| **long",
			"er than the entire column** | ",
			"漢字\\|🦊 |",
			"\n| [ref][a] | 5 |",
			"\n\n[a]: https://example.org",
		]) {
			source += chunk;
			md.setText(source);
			for (const width of [31, 13, 6, 31]) {
				assert.deepEqual(md.render(width), new Markdown(source, 1, 0, theme).render(width));
			}
			if (chunk === "z") {
				assert.deepEqual(seen, ["complete"]);
			}
		}
	});

	for (const [kind, chunks] of [
		["code", ["```ts\nconst x = 'some very wide code';\nco", "nst y = 5;", "\n\t// 終", "\n```"]],
		[
			"table",
			[
				"| A | B |\n|---|---|\n| **bold** | `cell` |\n| item | xy",
				"z",
				" |\n| more | long enough to wrap |",
				"\n| escaped\\|pipe | a |",
			],
		],
	] as const) {
		await suite.test(`binds cached ${kind} rows to the current selection source`, () => {
			const md = new Markdown("", 1, 0, theme);
			let source = "";
			for (const chunk of chunks) {
				source += chunk;
				md.setText(source);
				const rows = renderForSelectionReader(() => md.render(22));
				const fresh = renderForSelectionReader(() => new Markdown(source, 1, 0, theme).render(22));
				assert.deepEqual(rows.map(stripSelectionMetadata), fresh.map(stripSelectionMetadata));
				const all = rows.map((_, row) => ({ row, start: 0, end: 22 }));
				assert.equal(copySelectionSource(rows, all), source);
				for (const range of all) {
					const part = [{ ...range, start: 2, end: 12 }];
					assert.equal(copySelectionSource(rows, part), copySelectionSource(fresh, part));
				}
			}
		});
	}
});

await it("keeps nested Box padding identical to full row measurement across resizes and source changes", () => {
	const text = new Text("", 0, 0);
	const group = new Container();
	group.addChild(text);
	const bg = (line: string) => `\x1b[44m${line}\x1b[49m`;
	const box = new Box(1, 0, bg);
	box.addChild(group);
	for (const source of [
		"\x1b[31mfirst\nsecond\x1b[39m",
		"x 漢字 é 🦊",
		"\x1b]8;;https://a.io\x07an extremely long link\x1b]8;;\x07",
		"\u0301a\tend",
	]) {
		text.setText(source);
		for (const width of [42, 19, 3, 2, 1, 0, 11, 42]) {
			const paddingX = Math.min(1, Math.max(0, Math.floor((width - 1) / 2)));
			const inner = Math.max(1, width - paddingX * 2);
			const leftPad = " ".repeat(paddingX);
			const expected = wrapTextWithAnsi(source.replace(/\t/g, "   "), inner).map((row) => {
				const child = row + " ".repeat(Math.max(0, inner - visibleWidth(row)));
				const raw = `${leftPad}${child}`;
				const fitted = visibleWidth(raw) > width ? truncateToWidth(raw, width, "") : raw;
				return bg(`${fitted}${" ".repeat(Math.max(0, width - visibleWidth(fitted)))}`);
			});
			const rendered = box.render(width);
			for (const line of rendered) {
				assert.ok(visibleWidth(line) <= width, `overflow at width=${width}: ${JSON.stringify(line)}`);
			}
			assert.deepEqual(rendered, expected);
			assert.deepEqual(renderForSelectionReader(() => box.render(width)).map(stripSelectionMetadata), expected);
		}
	}
});
